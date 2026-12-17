// A bounded multipart decoder lets the browser observe actual JPEG arrivals.
// Native <img src=mjpeg> does not reliably signal a stream ending or stalling.
class CameraMultipartDecoder {
    constructor(contentType) {
        const match = /boundary\s*=\s*(?:"([^"]+)"|([^;\s]+))/i.exec(contentType || '');
        if (!/^multipart\/x-mixed-replace\b/i.test(contentType || '') || !match) throw new Error('Camera did not return MJPEG');
        const boundary = match[1] || match[2];
        if (boundary.length > 200) throw new Error('Invalid camera boundary');
        this.boundary = new TextEncoder().encode('--'+boundary);
        this.buffer = new Uint8Array();
        this.headers = false;
        this.length = null;
    }
    indexOf(needle, start = 0) {
        outer: for(let i=start;i<=this.buffer.length-needle.length;i++) {
            for(let j=0;j<needle.length;j++) if(this.buffer[i+j]!==needle[j]) continue outer;
            return i;
        }
        return -1;
    }
    push(chunk) {
        const max = 10*1024*1024;
        if (this.buffer.length+chunk.length > max+65536) throw new Error('Camera frame too large');
        const joined = new Uint8Array(this.buffer.length+chunk.length);
        joined.set(this.buffer);joined.set(chunk,this.buffer.length);this.buffer=joined;
        const frames=[];
        for(;;) {
            if(!this.headers) {
                const start=this.indexOf(this.boundary);
                if(start<0) {
                    // Only retain a possible split boundary, never an endless preamble.
                    this.buffer=this.buffer.slice(-this.boundary.length);
                    break;
                }
                const end=this.indexOf(new Uint8Array([13,10,13,10]),start+this.boundary.length);
                if(end<0) { if(this.buffer.length>16384) throw new Error('Camera headers too large'); break; }
                const headers=new TextDecoder().decode(this.buffer.slice(start+this.boundary.length,end));
                const length=/\bcontent-length:\s*(\d+)/i.exec(headers);
                this.length=length?Number(length[1]):null;
                if(this.length!==null && (this.length<4 || this.length>max)) throw new Error('Invalid camera frame length');
                this.buffer=this.buffer.slice(end+4);this.headers=true;
            }
            let end=this.length;
            if(end===null) {
                end=this.indexOf(this.boundary);
                if(end<0) break;
                if(end>=2 && this.buffer[end-2]===13 && this.buffer[end-1]===10) end-=2;
            }
            if(this.buffer.length<end) break;
            const frame=this.buffer.slice(0,end);
            if(frame.length<4 || frame[0]!==255 || frame[1]!==216 || frame[frame.length-2]!==255 || frame[frame.length-1]!==217) throw new Error('Incomplete camera JPEG');
            frames.push(frame);this.buffer=this.buffer.slice(end);this.headers=false;
        }
        return frames;
    }
}

const liveCameras = new Map();
const CAMERA_STALL_MS = 15000;
let dashboardCamerasPaused = false;

function dashboardCameraRequestsPaused() { return dashboardCamerasPaused; }

function setDashboardCameraRequestsPaused(paused) {
    if (dashboardCamerasPaused === paused) return;
    dashboardCamerasPaused = paused;
    // Abort streams and their watchdog/retry timers before settings API requests.
    refreshLiveCameras();
    if (paused) {
        document.querySelectorAll('#dashboard .webcam-img, #dashboard .thumb-beside img, #dashboard .webcam-print-thumb').forEach(img => img.removeAttribute('src'));
    } else if (typeof refreshSnapshots === 'function') {
        // Refresh SNAP/PLATE immediately; LIVE was restarted above. Saved modes
        // are never changed, so each printer returns to its previous view.
        refreshSnapshots();
    }
}


function cameraReconnectIndicator(record, visible) {
    const badge=record.img.parentElement?.querySelector('.camera-reconnecting');
    if(badge) badge.hidden=!visible;
}

function stopLiveCamera(id) {
    const record=liveCameras.get(id);
    liveCameras.delete(id);
    if(!record) return;
    clearTimeout(record.retryTimer);clearTimeout(record.watchdog);
    record.controller?.abort();
    if(record.url) URL.revokeObjectURL(record.url);
}

function refreshLiveCameras() {
    const images=new Map();
    if(!document.hidden && !dashboardCamerasPaused) document.querySelectorAll('.webcam-img[data-live="true"]').forEach(img=>{
        const id=Number(img.closest('[data-printer-id]')?.dataset.printerId);
        if(id) images.set(id,img);
    });
    for(const [id,record] of liveCameras) if(images.get(id)!==record.img) stopLiveCamera(id);
    for(const [id,img] of images) if(!liveCameras.has(id)) {
        const record={id,img,attempt:0,url:null,controller:null,retryTimer:null,watchdog:null};
        liveCameras.set(id,record);connectLiveCamera(record);
    }
}

async function connectLiveCamera(record) {
    if(liveCameras.get(record.id)!==record) return;
    const controller=new AbortController();record.controller=controller;
    let reader;
    const armWatchdog=()=>{
        clearTimeout(record.watchdog);
        record.watchdog=setTimeout(()=>controller.abort('No complete camera frame for 15 seconds'),CAMERA_STALL_MS);
    };
    cameraReconnectIndicator(record,true);armWatchdog();
    try {
        const response=await fetch(`/api/webcam/${record.id}?transport=fetch&t=${Date.now()}`,{signal:controller.signal,cache:'no-store'});
        if(!response.ok || !response.body) throw new Error('Camera unavailable');
        const decoder=new CameraMultipartDecoder(response.headers.get('X-PrintWatcher-Stream-Type') || response.headers.get('Content-Type'));
        reader=response.body.getReader();
        for(;;) {
            const {value,done}=await reader.read();
            if(done) throw new Error('Camera stream ended');
            if(liveCameras.get(record.id)!==record || controller.signal.aborted) return;
            for(const frame of decoder.push(value)) {
                armWatchdog();record.attempt=0;
                if(typeof cameraRestartRecovered==='function') cameraRestartRecovered(record.id);
                const previous=record.url;
                record.url=URL.createObjectURL(new Blob([frame],{type:'image/jpeg'}));
                record.img.src=record.url;
                if(previous) URL.revokeObjectURL(previous);
                cameraReconnectIndicator(record,false);
            }
        }
    } catch(error) {
        if(liveCameras.get(record.id)!==record) return;
        cameraReconnectIndicator(record,true);
        const delay=Math.min(30000,2000*2**Math.min(record.attempt++,4));
        console.debug(`[camera:${record.id}] Reconnecting in ${delay/1000}s`,controller.signal.reason || error.message);
        record.retryTimer=setTimeout(()=>connectLiveCamera(record),delay);
    } finally {
        clearTimeout(record.watchdog);controller.abort();
        if(reader) { try { await reader.cancel(); } catch(e) {} }
    }
}

document.addEventListener('visibilitychange',refreshLiveCameras);
window.addEventListener('pageshow',refreshLiveCameras);
window.addEventListener('online',()=>{
    for(const id of liveCameras.keys()) stopLiveCamera(id);
    refreshLiveCameras();
});
window.addEventListener('pagehide',()=>{
    for(const id of liveCameras.keys()) stopLiveCamera(id);
});
