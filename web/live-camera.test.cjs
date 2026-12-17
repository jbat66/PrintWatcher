const {test}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const vm=require('node:vm');
const settle=()=>new Promise(resolve=>setImmediate(resolve));
function fixture() {
    const timers=new Map(),events={},revoked=[],badges=[{hidden:true},{hidden:true}];let timerID=0;
    const images=badges.map((badge,i)=>({src:'',removeAttribute(name){if(name==='src')this.src='';},parentElement:{querySelector:()=>badge},closest:()=>({dataset:{printerId:String(i+1)}})}));
    const ctx={TextEncoder,TextDecoder,Uint8Array,Blob,AbortController,Date,console:{debug(){}},
        URL:{createObjectURL:()=>`blob:${++timerID}`,revokeObjectURL:url=>revoked.push(url)},
        setTimeout:(callback,delay)=>{const id=++timerID;timers.set(id,{callback,delay});return id;},clearTimeout:id=>timers.delete(id),
        document:{hidden:false,querySelectorAll:()=>images,addEventListener:(name,fn)=>events[name]=fn},
        window:{addEventListener:(name,fn)=>events[name]=fn},fetch:async()=>{throw Error('offline');}};
    vm.createContext(ctx);vm.runInContext(fs.readFileSync(__dirname+'/live-camera.js','utf8'),ctx);
    const decoder=contentType=>vm.runInContext(`new CameraMultipartDecoder(${JSON.stringify(contentType)})`,ctx);
    return {ctx,decoder,timers,events,images,badges,revoked,records:()=>vm.runInContext('liveCameras',ctx)};
}
const jpeg=new Uint8Array([255,216,42,255,217]);
function part(length=true) {return Buffer.concat([Buffer.from(`--test\r\nContent-Type: image/jpeg\r\n${length?'Content-Length: 5\r\n':''}\r\n`),jpeg,Buffer.from('\r\n')]);}

test('multipart decoding handles split boundaries/headers/JPEG and unchanged frames',()=>{
    const f=fixture(),decoder=f.decoder('multipart/x-mixed-replace; boundary="test"');
    const wire=Buffer.concat([part(),part()]);const frames=[];
    for(const byte of wire) frames.push(...decoder.push(new Uint8Array([byte])));
    assert.equal(frames.length,2);assert.deepEqual([...frames[0]],[...jpeg]);assert.deepEqual([...frames[1]],[...jpeg]);
    const noLength=f.decoder('multipart/x-mixed-replace; boundary=test');
    assert.equal(noLength.push(Buffer.concat([part(false),Buffer.from('--test\r\n')])).length,1);
    assert.throws(()=>f.decoder('text/html'),/MJPEG/);
    assert.throws(()=>f.decoder('multipart/x-mixed-replace; boundary=test').push(Buffer.from('--test\r\nContent-Length: 999999999\r\n\r\n')),/length/);
});

test('a stalled first frame aborts and retries with bounded exponential backoff',async()=>{
    const f=fixture();let signal;
    f.ctx.fetch=(_url,options)=>new Promise((_resolve,reject)=>{signal=options.signal;signal.addEventListener('abort',()=>reject(Error('aborted')));});
    // Only one active camera for this test.
    f.ctx.document.querySelectorAll=()=>[f.images[0]];f.ctx.refreshLiveCameras();
    const watchdog=[...f.timers.values()].find(t=>t.delay===15000);assert(watchdog);watchdog.callback();await settle();
    assert(signal.aborted);assert(f.badges[0].hidden===false);
    for(const delay of [2000,4000,8000,16000,30000,30000]) {
        const retry=[...f.timers.entries()].find(([,t])=>t.delay===delay);assert(retry,`retry ${delay}`);
        f.timers.delete(retry[0]);retry[1].callback();
        [...f.timers.values()].find(t=>t.delay===15000).callback();await settle();
    }
    f.ctx.stopLiveCamera(1);assert.equal(f.records().size,0);assert.equal(f.timers.size,0);
});

test('frames reset the watchdog; EOF reconnects independently and cleanup revokes images',async()=>{
    const f=fixture();let calls=0;
    f.ctx.fetch=async()=>{calls++;let read=0;return {ok:true,headers:{get:()=> 'multipart/x-mixed-replace; boundary=test'},body:{getReader:()=>({read:async()=>++read===1?{value:part(),done:false}:{done:true},cancel:async()=>{}})}};};
    f.ctx.refreshLiveCameras();await settle();
    assert.equal(calls,2);assert(f.images.every(img=>img.src.startsWith('blob:')));
    assert.equal([...f.timers.values()].filter(t=>t.delay===2000).length,2);
    f.ctx.stopLiveCamera(1);assert.equal(f.records().size,1);assert.equal(f.revoked.length,1);
    f.ctx.document.hidden=true;f.events.visibilitychange();assert.equal(f.records().size,0);assert.equal(f.revoked.length,2);
    f.ctx.document.hidden=false;f.events.visibilitychange();await settle();assert.equal(calls,4);
    f.events.pagehide();assert.equal(f.records().size,0);
});

test('late stream responses after a mode change cannot write to detached images',async()=>{
    const f=fixture();let resolve;
    f.ctx.document.querySelectorAll=()=>[f.images[0]];
    f.ctx.fetch=()=>new Promise(r=>resolve=r);f.ctx.refreshLiveCameras();f.ctx.stopLiveCamera(1);
    resolve({ok:true,headers:{get:()=> 'multipart/x-mixed-replace; boundary=test'},body:{getReader:()=>({read:async()=>({value:part()}),cancel:async()=>{}})}});
    await settle();assert.equal(f.images[0].src,'');assert.equal(f.records().size,0);assert.equal(f.timers.size,0);
});


test('fetch camera transport decodes binary responses using the explicit framing header',async()=>{
    const f=fixture();let calls=0;
    f.ctx.document.querySelectorAll=()=>[f.images[0]];
    f.ctx.fetch=async url=>{
        assert.match(url,/transport=fetch/);calls++;
        let read=0;
        return {ok:true,headers:{get:name=>name==='X-PrintWatcher-Stream-Type'?'multipart/x-mixed-replace; boundary=test':'application/octet-stream'},
            body:{getReader:()=>({read:async()=>++read===1?{value:part(),done:false}:{done:true},cancel:async()=>{}})}};
    };
    f.ctx.refreshLiveCameras();await settle();
    assert.equal(calls,1);assert.match(f.images[0].src,/^blob:/);
    assert.equal([...f.timers.values()].filter(t=>t.delay===2000).length,1);
    f.ctx.stopLiveCamera(1);
});


test('settings aborts streams and retries; lifecycle events cannot restart them until dashboard return',async()=>{
 const f=fixture();const signals=[];let snapshotRefreshes=0;
 f.ctx.refreshSnapshots=()=>snapshotRefreshes++;
 f.ctx.fetch=(_url,options)=>{signals.push(options.signal);return new Promise((_resolve,reject)=>options.signal.addEventListener('abort',()=>reject(Error('aborted'))));};
 f.ctx.refreshLiveCameras();assert.equal(signals.length,2);
 f.ctx.setDashboardCameraRequestsPaused(true);await settle();
 assert(signals.every(s=>s.aborted));assert.equal(f.records().size,0);assert.equal(f.timers.size,0);
 f.events.pageshow();f.events.online();f.events.visibilitychange();f.ctx.refreshLiveCameras();
 assert.equal(signals.length,2);assert.equal(snapshotRefreshes,0);
 f.ctx.setDashboardCameraRequestsPaused(false);assert.equal(signals.length,4);assert.equal(f.records().size,2);assert.equal(snapshotRefreshes,1);
 // Repeated routing within the same view must not duplicate streams.
 f.ctx.setDashboardCameraRequestsPaused(false);assert.equal(signals.length,4);assert.equal(snapshotRefreshes,1);
 f.ctx.setDashboardCameraRequestsPaused(true);await settle();assert.equal(f.timers.size,0);
});

test('settings pause clears pending retry timers without starting more requests',async()=>{
 const f=fixture();f.ctx.refreshLiveCameras();await settle();
 assert([...f.timers.values()].some(t=>t.delay===2000));
 f.ctx.setDashboardCameraRequestsPaused(true);assert.equal(f.timers.size,0);assert.equal(f.records().size,0);
 f.ctx.refreshLiveCameras();assert.equal(f.records().size,0);
});
