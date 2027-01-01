const {test} = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');

function dashboard() {
    const elements = new Map(), classes = new Set(), played = [], fetched = [];
    const element = id => {
        if (!elements.has(id)) elements.set(id, {hidden: false, textContent: '', setAttribute() {}, appendChild() {}, focus() {}});
        return elements.get(id);
    };
    const wrapper = {classList: {add: v => classes.add(v), remove: v => classes.delete(v)}, querySelector: selector => element(selector.includes('overlay') ? 'overlay-remaining' : 'remaining')};
    const cards = new Map();
    const replaceCard = id => {
        const names = new Set();
        const card = {names, classList:{add(v){names.add(v);classes.add(v);},remove(v){names.delete(v);classes.delete(v);}},
            querySelector: () => element(`zoom-${id}`)};
        cards.set(id,card);return card;
    };
    [1,2].forEach(replaceCard);
    const classList = {add: v => classes.add(v), remove: v => classes.delete(v)};
    let now = 100000;
    class Context {
        constructor() { this.state = 'running'; this.destination = {}; this.sampleRate = 48000; }
        addEventListener() {}
        resume() { return Promise.resolve(); }
        createBuffer() { return {silence: true}; }
        decodeAudioData(data) { return Promise.resolve({sound: data}); }
        createBufferSource() {
            const source = {connect() {}, disconnect() {}, stop() { this.stopped = true; }, start() { if (!this.buffer.silence) played.push(this); }};
            return source;
        }
    }
    const ctx = {
        hidePrinterWhenUnreachable: false, dashboardCamerasArePaused:()=>false,
        window: {AudioContext: Context, addEventListener() {}},
        document: {
            body: {classList}, getElementById: element,
            querySelector: selector => {
                if (selector.includes('.webcam-wrapper')) return wrapper;
                if (selector.includes('data-diagnostic')) return element(selector);
                const zoom=selector.match(/^\[data-printer-zoom="(\d+)"\]$/);
                if(zoom) return element(`zoom-${zoom[1]}`);
                const card=selector.match(/^\[data-printer-id="(\d+)"\]$/);
                return card ? cards.get(Number(card[1])) : {focus() {}};
            },
            querySelectorAll: selector => selector === '.camera-focused' && classes.has('camera-focused') ? [wrapper] : selector === '.printer-zoomed' ? [...cards.values()].filter(card=>card.names.has('printer-zoomed')) : [],
            addEventListener() {}, createElement: () => ({setAttribute() {}})
        },
        printers: [1, 2].map(id => ({config: {id, enabled: true, notification_sound: id === 1 ? 'Cuckoo.mp3' : 'RedAlert.mp3'}, status: {state: 'printing', job: {remaining_secs: 600}}})),
        refreshLiveCameras() {}, refreshCameraRestartButtons() {}, cameraRestartRecovered() {}, getWebcamMode: () => 'live', formatTime: value => `${value}s`,
        Date: {now: () => now, parse: Date.parse}, setInterval() {}, AbortController, setTimeout() {}, clearTimeout() {},
        fetch: async url => { fetched.push(url); return {ok: true, arrayBuffer: async () => url}; }
    };
    vm.createContext(ctx);
    const app = fs.readFileSync(__dirname + '/app.js', 'utf8');
    vm.runInContext(app.slice(app.indexOf('// Per-printer connection diagnostics'), app.indexOf('// Initialize')), ctx);
    return {ctx, played, fetched, classes, element, cards, replaceCard, advance: n => {now += n;}, pending: id => vm.runInContext(`printerAlerts.get(${id}).pending`, ctx)};
}

const settle = () => new Promise(resolve => setImmediate(resolve));

test('single camera activation toggles focus and retains live remaining time', () => {
    const d = dashboard();
    d.ctx.toggleCameraFocus(1);
    assert(d.classes.has('camera-focused'));
    assert.equal(d.element('remaining').textContent, '600s');
    d.ctx.printers[0].status.job.remaining_secs = 400;
    d.ctx.refreshCameraFocus();
    assert.equal(d.element('remaining').textContent, '400s');
    d.ctx.toggleCameraFocus(1);
    assert(!d.classes.has('camera-focused'));
    d.ctx.getWebcamMode = () => 'snapshot';
    d.ctx.toggleCameraFocus(1);
    assert(!d.classes.has('camera-focused'));
});

test('baseline and disconnections do not alert; errors repeat until acknowledged', async () => {
    const d = dashboard();
    d.ctx.syncPrinterAlerts();
    await d.ctx.enableAlertSounds(); await settle();
    assert.equal(d.played.length, 0);
    const p = d.ctx.printers[0];
    p.status.state = 'offline'; d.ctx.observePrinterAlert(p);
    assert(!d.pending(1));
    p.status.state = 'error'; d.ctx.observePrinterAlert(p);
    await d.ctx.tickPrinterAlerts();
    assert.equal(d.fetched[0], '/sounds/Cuckoo.mp3');
    assert(d.pending(1));
    d.played[0].onended();
    d.advance(59999); await d.ctx.tickPrinterAlerts();
    assert.equal(d.played.length, 1);
    d.advance(1); await d.ctx.tickPrinterAlerts();
    assert.equal(d.played.length, 2);
    d.ctx.acknowledgePrinterAlert(1);
    assert(!d.pending(1)); assert(d.played[1].stopped);
    p.status.state = 'idle'; d.ctx.observePrinterAlert(p);
    assert(!d.pending(1));
});

test('printer mute is independent; unmute retains pending and acknowledgement is independent', async () => {
    const d = dashboard(); d.ctx.syncPrinterAlerts();
    await d.ctx.enableAlertSounds(); await settle();
    for (const p of d.ctx.printers) { p.status.state = 'error'; d.ctx.observePrinterAlert(p); }
    d.ctx.toggleAlertMute(1); await settle();
    assert.equal(d.played.length, 1);
    assert.deepEqual(d.fetched, ['/sounds/RedAlert.mp3']);
    d.played[0].onended();
    d.ctx.acknowledgePrinterAlert(2);
    assert(d.pending(1)); assert(!d.pending(2));
    d.ctx.toggleAlertMute(1); await settle();
    assert.equal(d.played.length, 2);
    assert.equal(d.fetched[1], '/sounds/Cuckoo.mp3');
    d.ctx.printers[0].config.notification_sound = '';
    d.ctx.syncPrinterAlerts();
    assert(d.played[1].stopped);
});

test('acknowledge during a sound download prevents late playback', async () => {
    const d = dashboard(); d.ctx.syncPrinterAlerts();
    await d.ctx.enableAlertSounds(); await settle();
    d.ctx.printers[0].status.state = 'error'; d.ctx.observePrinterAlert(d.ctx.printers[0]);
    let resolveFetch;
    d.ctx.fetch = () => new Promise(resolve => {resolveFetch = resolve;});
    const play = d.ctx.tickPrinterAlerts();
    d.ctx.acknowledgePrinterAlert(1);
    resolveFetch({ok: true, arrayBuffer: async () => 'sound'});
    await play;
    assert.equal(d.played.length, 0);
});


test('errors, pauses, filament requests and confirmed completion trigger new alerts', () => {
    const d = dashboard(); d.ctx.syncPrinterAlerts();
    const p = d.ctx.printers[0];
    for (const state of ['printing','busy','idle','offline','disconnected','printing']) {
        p.status = {state, job: {job_state: state.toUpperCase()}};
        d.ctx.observePrinterAlert(p); assert(!d.pending(1), state);
    }
    p.status = {state:'idle', job:{job_state:'STOPPED',progress:100}};
    d.ctx.observePrinterAlert(p); assert(!d.pending(1));
    p.status = {state:'printing',job:{job_state:'PRINTING'}}; d.ctx.observePrinterAlert(p);
    p.status = {state:'idle',job:{job_state:'FINISHED'}}; d.ctx.observePrinterAlert(p);
    assert(d.pending(1)); d.ctx.acknowledgePrinterAlert(1);
    d.ctx.observePrinterAlert(p); assert(!d.pending(1), 'finished must not rearm every poll');
    p.status = {state:'paused',state_message:'Change filament (M600)',job:{job_state:'PAUSED'}};
    d.ctx.observePrinterAlert(p); assert(d.pending(1));
    d.ctx.acknowledgePrinterAlert(1); d.ctx.observePrinterAlert(p); assert(!d.pending(1));
    p.status = {state:'printing',job:{job_state:'PRINTING'}}; d.ctx.observePrinterAlert(p);
    p.status = {state:'paused',state_message:'Filament runout'}; d.ctx.observePrinterAlert(p); assert(d.pending(1));
});

test('initial finished status and clearing an incomplete print do not alert', () => {
    const d = dashboard(), p = d.ctx.printers[0];
    p.status = {state:'idle',job:{job_state:'FINISHED'}}; d.ctx.syncPrinterAlerts(); assert(!d.pending(1));
    p.status = {state:'printing',job:{job_state:'PRINTING',progress:75}}; d.ctx.observePrinterAlert(p);
    p.status = {state:'idle',job:null}; d.ctx.observePrinterAlert(p); assert(!d.pending(1));
});

test('printer-specific file type validation blocks Klipper BGCODE before sending a request', async () => {
    const d = dashboard();
    const app=fs.readFileSync(__dirname+'/app.js','utf8');
    vm.runInContext(app.slice(app.indexOf('function uploadFileError('),app.indexOf('function hideTestResult(')),d.ctx);
    const u1={config:{id:1,type:'snapmaker-u1'}}, prusa={config:{id:2,type:'prusalink'}};
    d.ctx.printers=[u1,prusa];
    assert.equal(d.ctx.uploadFileError(u1,'test.GCODE'),'');
    assert.match(d.ctx.uploadFileError(u1,'test.bgcode'), /gcode files only/);
    for (const name of ['test.gcode','test.BGCODE']) assert.equal(d.ctx.uploadFileError(prusa,name),'');
    d.element('upload-printer').value='1';d.ctx.updateUploadFileTypes();assert.equal(d.element('upload-file').accept,'.gcode');
    d.element('upload-file').files=[{name:'wrong.bgcode'}];d.element('upload-result').style={};
    await d.ctx.submitUpload({preventDefault(){}});assert.equal(d.fetched.length,0);assert.match(d.element('upload-result').textContent,/gcode files only/);
    d.element('upload-printer').value='2';d.ctx.updateUploadFileTypes();assert.equal(d.element('upload-file').accept,'.gcode,.bgcode');
});

test('a single activation enters mobile video-only mode and the next returns', () => {
    const d = dashboard(); d.ctx.navigator = {userAgent:'iPhone'};
    d.ctx.toggleCameraFocus(1);assert(d.classes.has('camera-mobile'));
    assert.equal(d.element('overlay-remaining').textContent,'600s');
    d.ctx.printers[0].status.job.remaining_secs=420;
    d.ctx.refreshCameraFocus();assert.equal(d.element('overlay-remaining').textContent,'420s');
    d.ctx.toggleCameraFocus(1);assert(!d.classes.has('camera-focused'));assert(!d.classes.has('camera-mobile'));
    const source=fs.readFileSync(__dirname+'/app.js','utf8');
    assert(source.includes('onclick="toggleCameraFocus(${cfg.id})"'));
    assert(!source.includes('ondblclick='));
    assert(!source.includes('onpointerup='));
});

test('mobile requests native fullscreen and landscape then releases both on return', async () => {
    const d=dashboard();d.ctx.navigator={userAgent:'Android'};
    let locks=0,unlocks=0,exits=0;
    const root={requestFullscreen(){d.ctx.document.fullscreenElement=root;return Promise.resolve();}};
    d.ctx.document.documentElement=root;
    d.ctx.document.exitFullscreen=()=>{exits++;d.ctx.document.fullscreenElement=null;return Promise.resolve();};
    d.ctx.window.screen={orientation:{lock(orientation){assert.equal(orientation,'landscape');locks++;return Promise.resolve();},unlock(){unlocks++;}}};
    d.ctx.toggleCameraFocus(1);await settle();assert.equal(locks,1);assert(d.classes.has('camera-mobile'));
    d.ctx.closeCameraFocus();assert.equal(exits,1);assert.equal(unlocks,1);assert(!d.classes.has('camera-focused'));
});

test('unsupported fullscreen or orientation locking retains the landscape fallback', async () => {
    const d=dashboard();d.ctx.navigator={userAgent:'iPhone'};
    d.ctx.document.documentElement={requestFullscreen(){return Promise.reject(Error('unsupported'));}};
    d.ctx.toggleCameraFocus(1);await settle();assert(d.classes.has('camera-mobile'));
    d.ctx.closeCameraFocus();assert(!d.classes.has('camera-focused'));
});

test('native fullscreen exit restores the dashboard', async () => {
    const d=dashboard();d.ctx.navigator={userAgent:'Android'};
    const root={requestFullscreen(){d.ctx.document.fullscreenElement=root;return Promise.resolve();}};
    d.ctx.document.documentElement=root;
    d.ctx.toggleCameraFocus(1);await settle();
    d.ctx.document.fullscreenElement=null;d.ctx.cameraFullscreenChanged();assert(!d.classes.has('camera-mobile'));assert(!d.classes.has('camera-focused'));
});

test('a late fullscreen request cannot reopen a camera after return', async () => {
    const d=dashboard();d.ctx.navigator={userAgent:'Android'};
    let resolveRequest;
    const root={requestFullscreen(){return new Promise(resolve=>{resolveRequest=resolve;});}};
    d.ctx.document.documentElement=root;
    d.ctx.document.exitFullscreen=()=>{d.ctx.document.fullscreenElement=null;return Promise.resolve();};
    d.ctx.toggleCameraFocus(1);d.ctx.closeCameraFocus();
    d.ctx.document.fullscreenElement=root;resolveRequest();await settle();
    assert.equal(d.ctx.document.fullscreenElement,null);assert(!d.classes.has('camera-focused'));
});

test('orientation lock rejection keeps video-only mode and returns cleanly', async () => {
    const d=dashboard();d.ctx.navigator={userAgent:'Android'};
    const root={requestFullscreen(){d.ctx.document.fullscreenElement=root;return Promise.resolve();}};
    d.ctx.document.documentElement=root;
    d.ctx.window.screen={orientation:{lock(){return Promise.reject(Error('not allowed'));},unlock(){}}};
    d.ctx.document.exitFullscreen=()=>{d.ctx.document.fullscreenElement=null;return Promise.resolve();};
    d.ctx.toggleCameraFocus(1);await settle();assert(d.classes.has('camera-mobile'));
    d.ctx.closeCameraFocus();assert.equal(d.ctx.document.fullscreenElement,null);
});

test('a late fullscreen request is adopted by a newly focused mobile camera', async () => {
    const d=dashboard();d.ctx.navigator={userAgent:'Android'};
    let resolveRequest, requests=0;
    const root={requestFullscreen(){if(requests++)return Promise.reject(Error('already pending'));return new Promise(resolve=>{resolveRequest=resolve;});}};
    d.ctx.document.documentElement=root;
    d.ctx.document.exitFullscreen=()=>{d.ctx.document.fullscreenElement=null;return Promise.resolve();};
    d.ctx.toggleCameraFocus(1);d.ctx.toggleCameraFocus(2);
    d.ctx.document.fullscreenElement=root;resolveRequest();await settle();
    assert(d.classes.has('camera-mobile'));
    d.ctx.closeCameraFocus();assert.equal(d.ctx.document.fullscreenElement,null);
});


test('a recovered camera becomes visible after an earlier failed image request', () => {
    const app=fs.readFileSync(__dirname+'/app.js','utf8');
    const ctx={dashboardCamerasArePaused:()=>false};vm.createContext(ctx);
    vm.runInContext(app.slice(app.indexOf('function webcamRecovered('),app.indexOf('function webcamSrc(')),ctx);
    const placeholder={style:{display:'flex'}}, beside={style:{display:'none'}};
    let uncollapsed=false;
    const container={querySelector:()=>placeholder,classList:{remove(name){uncollapsed=name==='webcam-collapsed';}},closest:()=>({querySelector:()=>beside})};
    for(const mode of ['small','enlarged']) {
        const image={style:{display:'none'},parentElement:container};
        ctx.webcamRecovered(image);
        assert.equal(image.style.display,'',mode);
        assert.equal(placeholder.style.display,'none');
        assert(uncollapsed);assert.equal(beside.style.display,'');
    }
});

test('dashboard fullscreen toggles the whole page and follows native exit', async () => {
    const d=dashboard();let requests=0,exits=0;
    const root={requestFullscreen(){requests++;d.ctx.document.fullscreenElement=root;return Promise.resolve();}};
    d.ctx.document.documentElement=root;
    d.ctx.document.exitFullscreen=()=>{exits++;d.ctx.document.fullscreenElement=null;return Promise.resolve();};
    d.ctx.updateFullscreenButton();assert.equal(d.element('dashboard-fullscreen').hidden,false);
    await d.ctx.toggleDashboardFullscreen();assert.equal(requests,1);assert.equal(d.element('dashboard-fullscreen').textContent,'Exit full screen');
    await d.ctx.toggleDashboardFullscreen();assert.equal(exits,1);assert.equal(d.element('dashboard-fullscreen').textContent,'Full screen');
    await d.ctx.toggleDashboardFullscreen();d.ctx.document.fullscreenElement=null;d.ctx.updateFullscreenButton();
    assert.equal(d.element('dashboard-fullscreen').textContent,'Full screen');
});

test('unsupported fullscreen stays hidden and rejected requests report failure', async () => {
    const d=dashboard();d.ctx.updateFullscreenButton();assert.equal(d.element('dashboard-fullscreen').hidden,true);
    let notice='';d.ctx.alert=text=>{notice=text;};
    d.ctx.document.documentElement={requestFullscreen(){return Promise.reject(Error('blocked'));}};
    await d.ctx.toggleDashboardFullscreen();assert.match(notice,/unavailable/);
});


test('printer Zoom fills the viewport with the same card and Unzoom restores it', () => {
    const d=dashboard(), original=d.cards.get(1);
    d.ctx.togglePrinterZoom(1);
    assert(d.classes.has('printer-zoom-open'));assert(original.names.has('printer-zoomed'));
    assert.equal(d.element('zoom-1').textContent,'Unzoom');
    assert.equal(d.cards.get(1),original);assert.equal(d.fetched.length,0);
    d.ctx.togglePrinterZoom(1);
    assert(!d.classes.has('printer-zoom-open'));assert(!original.names.has('printer-zoomed'));
    assert.equal(d.element('zoom-1').textContent,'Zoom');
});

test('printer zoom survives a card rebuild and exits if the printer is removed', () => {
    const d=dashboard();d.ctx.togglePrinterZoom(1);
    const rebuilt=d.replaceCard(1);d.ctx.refreshPrinterZoom();assert(rebuilt.names.has('printer-zoomed'));
    assert.equal(d.element('zoom-1').textContent,'Unzoom');
    d.ctx.printers=d.ctx.printers.filter(p=>p.config.id!==1);d.ctx.refreshPrinterZoom();
    assert(!d.classes.has('printer-zoom-open'));assert.equal(d.element('zoom-1').textContent,'Zoom');
});

test('native fullscreen exit also restores the printer zoom view', async () => {
    const d=dashboard();const root={requestFullscreen(){d.ctx.document.fullscreenElement=root;return Promise.resolve();}};
    d.ctx.document.documentElement=root;
    d.ctx.togglePrinterZoom(1);await settle();assert(d.classes.has('printer-zoom-open'));
    d.ctx.document.fullscreenElement=null;d.ctx.printerZoomFullscreenChanged();
    assert(!d.classes.has('printer-zoom-open'));assert.equal(d.element('zoom-1').textContent,'Zoom');
});

test('rejected fullscreen retains full-card zoom and a late request cannot reopen it', async () => {
    const d=dashboard();d.ctx.document.documentElement={requestFullscreen(){return Promise.reject(Error('unsupported'));}};
    d.ctx.togglePrinterZoom(1);await settle();assert(d.classes.has('printer-zoom-open'));d.ctx.closePrinterZoom();
    let resolve;const root={requestFullscreen(){return new Promise(r=>{resolve=r;});}};
    d.ctx.document.documentElement=root;d.ctx.document.exitFullscreen=()=>{d.ctx.document.fullscreenElement=null;return Promise.resolve();};
    d.ctx.togglePrinterZoom(1);d.ctx.closePrinterZoom();d.ctx.document.fullscreenElement=root;resolve();await settle();
    assert.equal(d.ctx.document.fullscreenElement,null);assert(!d.classes.has('printer-zoom-open'));
});


test('diagnostics compact format separates loss from successful latency', () => {
    const d = dashboard();
    const samples = Array.from({length:8}, (_,i)=>({ms:18+i%3})).concat([{error:'No ping reply'},{error:'Host unreachable'}]);
    assert.equal(d.ctx.formatDiagnosticSamples('Printer', samples), 'Printer: 19 ms avg · 18–20 ms · 2/10 lost');
    assert.equal(d.ctx.formatDiagnosticSamples('Camera', [{ms:10.4},{ms:15.6}]), 'Camera: 13 ms avg · 10–16 ms');
    assert.equal(d.ctx.formatDiagnosticSamples('Camera', [{same_host:true}]), 'Camera: Same host');
    assert.equal(d.ctx.formatDiagnosticSamples('Printer', Array(10).fill({error:'Host unreachable'})), 'Printer: Host unreachable · 10/10 lost');
});

test('diagnostics repeats ten-sample batches and stops requests independently', async () => {
    const d = dashboard(), timers = [], requests = [];
    d.ctx.setTimeout = callback => {timers.push(callback); return timers.length;};
    d.ctx.fetch = async (url, options) => {requests.push({url,signal:options.signal}); return {ok:true,json:async()=>({printer:{ms:20},camera:{same_host:true}})};};
    d.ctx.toggleDiagnostics(1); await settle();
    for(let i=1;i<10;i++){timers.shift()();await settle();}
    assert.equal(requests.length,10);
    assert.equal(vm.runInContext('printerDiagnostics.get(1).result',d.ctx),'Printer: 20 ms avg · 20–20 ms | Camera: Same host');
    timers.shift()();await settle();
    assert.equal(requests.length,11);
    d.ctx.toggleDiagnostics(2);await settle();
    d.ctx.toggleDiagnostics(1);
    assert(requests[0].signal.aborted);
    assert(!requests.at(-1).signal.aborted);
    assert(!vm.runInContext('printerDiagnostics.has(1)',d.ctx));
    d.ctx.printers=[];d.ctx.refreshDiagnostics();
    assert(requests.at(-1).signal.aborted);
});

test('turning diagnostics off ignores late replies and schedules no more pings', async () => {
    const d = dashboard(); let resolveFetch, scheduled=0;
    d.ctx.setTimeout=()=>{scheduled++;};
    d.ctx.fetch=()=>new Promise(resolve=>{resolveFetch=resolve;});
    d.ctx.toggleDiagnostics(1);d.ctx.toggleDiagnostics(1);
    resolveFetch({ok:true,json:async()=>({printer:{ms:20}})});await settle();
    assert.equal(scheduled,0);
    assert(!vm.runInContext('printerDiagnostics.has(1)',d.ctx));
});


test('sound limit stops repeats without clearing acknowledgement and resets for a new alert',async()=>{
 const d=dashboard();d.ctx.printers[0].config.notification_sound_limit=1;
 d.ctx.syncPrinterAlerts();await d.ctx.enableAlertSounds();await settle();
 const p=d.ctx.printers[0];p.status.state='error';d.ctx.observePrinterAlert(p);
 await d.ctx.tickPrinterAlerts();assert.equal(d.played.length,1);d.played[0].onended();
 d.advance(120000);await d.ctx.tickPrinterAlerts();assert.equal(d.played.length,1);assert(d.pending(1));
 d.ctx.toggleAlertMute(1);d.ctx.toggleAlertMute(1);await settle();assert.equal(d.played.length,1);
 d.ctx.acknowledgePrinterAlert(1);assert(!d.pending(1));
 p.status.state='printing';d.ctx.observePrinterAlert(p);p.status.state='error';d.ctx.observePrinterAlert(p);
 await d.ctx.tickPrinterAlerts();assert.equal(d.played.length,2);assert(d.pending(1));
});

test('each printer has its own sound limit, and zero keeps repeating',async()=>{
 const d=dashboard();d.ctx.printers[0].config.notification_sound_limit=2;
 d.ctx.syncPrinterAlerts();await d.ctx.enableAlertSounds();await settle();
 for(const p of d.ctx.printers){p.status.state='error';d.ctx.observePrinterAlert(p);}
 for(let round=0;round<4;round++){
  for(let i=0;i<2;i++){const before=d.played.length;await d.ctx.tickPrinterAlerts();if(d.played.length>before)d.played.at(-1).onended();}
  d.advance(60000);
 }
 assert.equal(d.played.filter(s=>s.buffer.sound==='/sounds/Cuckoo.mp3').length,2);
 assert.equal(d.played.filter(s=>s.buffer.sound==='/sounds/RedAlert.mp3').length,4);
 assert(d.pending(1));assert(d.pending(2));
});


test('AI or manual pauses alert once per transition and respect the sound limit',async()=>{
 const d=dashboard(),p=d.ctx.printers[0];p.config.notification_sound_limit=1;
 d.ctx.syncPrinterAlerts();await d.ctx.enableAlertSounds();await settle();
 p.status={state:'paused',state_message:'AI detected a print issue',job:{job_state:'PAUSED'}};
 d.ctx.observePrinterAlert(p);assert(d.pending(1));
 assert.equal(vm.runInContext('printerAlerts.get(1).reason',d.ctx),'Print paused');
 await d.ctx.tickPrinterAlerts();assert.equal(d.played.length,1);d.played[0].onended();
 d.ctx.observePrinterAlert(p);d.advance(120000);await d.ctx.tickPrinterAlerts();assert.equal(d.played.length,1);assert(d.pending(1));
 d.ctx.acknowledgePrinterAlert(1);d.ctx.observePrinterAlert(p);assert(!d.pending(1));
 p.status={state:'printing',job:{job_state:'PRINTING'}};d.ctx.observePrinterAlert(p);
 p.status={state:'paused',job:{job_state:'PAUSED'}};d.ctx.observePrinterAlert(p);
 await d.ctx.tickPrinterAlerts();assert.equal(d.played.length,2);
});

test('initial paused status establishes baseline; PAUSED job state is recognized',()=>{
 const d=dashboard(),p=d.ctx.printers[0];p.status={state:'paused',job:{job_state:'PAUSED'}};
 d.ctx.syncPrinterAlerts();assert(!d.pending(1));
 p.status={state:'printing',job:{job_state:'PRINTING'}};d.ctx.observePrinterAlert(p);
 p.status={state:'busy',job:{job_state:'PAUSED'}};d.ctx.observePrinterAlert(p);assert(d.pending(1));
});


test('pending alert highlights only its card until acknowledged despite mute, sound cap, or recovery',async()=>{
 const d=dashboard(),p=d.ctx.printers[0];p.config.notification_sound_limit=1;
 d.ctx.syncPrinterAlerts();await d.ctx.enableAlertSounds();await settle();
 p.status={state:'paused',job:{job_state:'PAUSED'}};d.ctx.observePrinterAlert(p);d.ctx.renderBrowserAlerts();
 assert(d.cards.get(1).names.has('card-alert-pending'));assert(!d.cards.get(2).names.has('card-alert-pending'));
 await d.ctx.tickPrinterAlerts();d.played.at(-1).onended();d.advance(60000);await d.ctx.tickPrinterAlerts();
 d.ctx.toggleAlertMute(1);assert(d.cards.get(1).names.has('card-alert-pending'));
 p.status={state:'printing',job:{job_state:'PRINTING'}};d.ctx.observePrinterAlert(p);d.replaceCard(1);d.ctx.renderBrowserAlerts();
 assert(d.cards.get(1).names.has('card-alert-pending'));
 d.ctx.acknowledgePrinterAlert(1);assert(!d.cards.get(1).names.has('card-alert-pending'));
});


test('slicer print target options include PrusaLink and U1/Klipper printers',()=>{
 const d=dashboard();d.ctx.esc=value=>String(value);
 d.ctx.printers=[{config:{id:1,name:'Core One',type:'prusalink'}},{config:{id:2,name:'U1',type:'snapmaker-u1'}},{config:{id:3,name:'Other',type:'octoprint'}}];
 const app=fs.readFileSync(__dirname+'/app.js','utf8');
 vm.runInContext(app.slice(app.indexOf('function populateIngestKeyPrinterOptions'),app.indexOf('function openAddIngestKeyModal')),d.ctx);
 d.ctx.populateIngestKeyPrinterOptions(2);
 const html=d.element('ingestkey-printer').innerHTML;
 assert.match(html,/value="1"/);assert.match(html,/value="2" selected/);assert(!html.includes('Other'));
});


test('remaining and ETA include filament change only when supplied, and clear on update',()=>{
 const app=fs.readFileSync(__dirname+'/app.js','utf8');
 const el={innerHTML:''};const ctx={Date,Number,formatTime:null};vm.createContext(ctx);
 vm.runInContext(app.slice(app.indexOf('function formatTime('),app.indexOf('function esc(')),ctx);
 const job={remaining_secs:2220,filament_change_in:1200};
 assert.match(ctx.jobTimeReading(job,false),/^37m <span[^>]*>\(20m\)<\/span>$/);
 assert(ctx.jobTimeReading(job,true).includes(`(${ctx.computeETA(1200,true)})`));
 for(const value of [undefined,null,-1]){job.filament_change_in=value;assert.equal(ctx.jobTimeReading(job,false),'37m');}
 job.filament_change_in=0;assert(ctx.jobTimeReading(job,false).includes('(0m)'));assert(!ctx.jobTimeReading(job,true).includes('(--') );
 job.filament_change_in=1200;ctx.setJobTimeReading({querySelector:()=>el},'remaining',job,false);assert(el.innerHTML.includes('(20m)'));
 delete job.filament_change_in;ctx.setJobTimeReading({querySelector:()=>el},'remaining',job,false);assert.equal(el.innerHTML,'37m');
});


test('CC2 settings use serial number and LAN code and restore other printer forms',()=>{
 const d=dashboard();const app=fs.readFileSync(__dirname+'/app.js','utf8');
 for(const id of ['printer-type','cc2-hint','username-label','printer-username','username-group','apikey-label','printer-apikey','printer-url']){d.element(id).style={};}
 vm.runInContext(app.slice(app.indexOf('function onPrinterTypeChange()'),app.indexOf('function openAddModal(')),d.ctx);
 d.element('printer-type').value='elegoo-cc2';d.element('printer-username').value='maker';d.ctx.onPrinterTypeChange();
 assert.equal(d.element('username-label').textContent,'Printer serial number (optional)');assert.equal(d.element('printer-username').required,false);
 assert.equal(d.element('printer-username').value,'');assert.equal(d.element('apikey-label').textContent,'LAN access code');
 assert.equal(d.element('cc2-hint').hidden,false);assert.equal(d.element('username-group').style.display,'');
 d.element('printer-type').value='snapmaker-u1';d.ctx.onPrinterTypeChange();
 assert.equal(d.element('printer-username').required,false);assert.equal(d.element('cc2-hint').hidden,true);assert.equal(d.element('username-group').style.display,'none');
});


test('CC2 connection test accepts a blank serial and fills discovered identity for saving',async()=>{
 const d=dashboard();const app=fs.readFileSync(__dirname+'/app.js','utf8');
 vm.runInContext(app.slice(app.indexOf('async function testConnection()'),app.indexOf('// General settings')),d.ctx);
 for(const [id,value] of Object.entries({'printer-url':'http://printer.local','printer-apikey':'code','printer-type':'elegoo-cc2','printer-username':'','printer-name':''})){d.element(id).value=value;}
 d.element('test-result').style={};
 d.ctx.fetch=async(_url,request)=>{const data=JSON.parse(request.body);assert.equal(data.username,'');return {json:async()=>({success:true,serial_number:'AUTO_SN',name:'CC2'})};};
 await d.ctx.testConnection();assert.equal(d.element('printer-username').value,'AUTO_SN');assert.equal(d.element('printer-name').value,'CC2');assert.match(d.element('test-result').textContent,/discovered/);
});


test('hidden printers leave the dashboard but remain available in settings', () => {
 const d=dashboard(),app=fs.readFileSync(__dirname+'/app.js','utf8');
 d.ctx.printers[0].config.enabled=false;
 Object.assign(d.ctx,{prevPrinterIDs:[],syncPrinterAlerts(){},updatePowerControls(){},renderIngestBanners(){},refreshCameraFocus(){},refreshPrinterZoom(){},refreshDiagnostics(){},renderBrowserAlerts(){},renderPrinterCard:p=>`card-${p.config.id}`});
 vm.runInContext(app.slice(app.indexOf('function updateDashboard()'),app.indexOf('function renderMaintenanceCard(')),d.ctx);
 d.ctx.updateDashboard();assert.equal(d.element('printer-list').innerHTML,'card-2');assert.equal(d.ctx.printers.length,2);
 d.ctx.printers[1].config.enabled=false;d.ctx.updateDashboard();assert.match(d.element('printer-list').innerHTML,/All printers are hidden/);
 d.ctx.printers[0].config.enabled=true;d.ctx.updateDashboard();assert.equal(d.element('printer-list').innerHTML,'card-1');
});

test('hiding a printer stops its running diagnostics',()=>{
 const d=dashboard();d.ctx.toggleDiagnostics(1);d.ctx.printers[0].config.enabled=false;d.ctx.refreshDiagnostics();
 assert.equal(vm.runInContext('printerDiagnostics.has(1)',d.ctx),false);
});


test('small plate previews retry after failure and hide broken-image text',()=>{
 const app=fs.readFileSync(__dirname+'/app.js','utf8');
 const preview={src:'',closest:()=>({dataset:{printerId:'3'}})};
 const ctx={dashboardCamerasArePaused:()=>false,pollCounter:0,document:{querySelectorAll:selector=>selector==='.thumb-beside img'?[preview]:[]}};
 vm.createContext(ctx);vm.runInContext(app.slice(app.indexOf('function refreshSnapshots()'),app.indexOf('// Webcam mode -')),ctx);
 ctx.refreshSnapshots();assert.equal(preview.src,'/api/thumbnail/3?t=1');
 ctx.refreshSnapshots();assert.equal(preview.src,'/api/thumbnail/3?t=2');
 const template=app.slice(app.indexOf('function renderPrintingStats('),app.indexOf('function renderIdleStats('));
 assert.match(template,/alt="" onload="this.parentElement.style.display='flex'" onerror="this.parentElement.style.display='none'"/);
});


test('CC2 upload accepts only gcode and sends the selected printer and print option',async()=>{
 const d=dashboard(),app=fs.readFileSync(__dirname+'/app.js','utf8');
 vm.runInContext(app.slice(app.indexOf('function uploadFileError('),app.indexOf('function hideTestResult(')),d.ctx);
 const cc2={config:{id:3,type:'elegoo-cc2'}};d.ctx.printers=[cc2];
 assert.equal(d.ctx.uploadFileError(cc2,'plate.GCODE'),'');assert.match(d.ctx.uploadFileError(cc2,'plate.bgcode'),/gcode files only/);
 d.element('upload-printer').value='3';d.ctx.updateUploadFileTypes();assert.equal(d.element('upload-file').accept,'.gcode');assert.match(d.element('upload-file-hint').textContent,/CC2/);
 d.element('upload-result').style={};d.element('upload-file').files=[{name:'plate.bgcode'}];d.element('upload-print-now').checked=true;
 await d.ctx.submitUpload({preventDefault(){}});assert.equal(d.fetched.length,0);
 d.element('upload-file').files=[{name:'plate + 1.gcode'}];d.ctx.closeModal=()=>{};d.ctx.refreshFileManagerIfShowing=()=>{};
 for(const printNow of [false,true]){
  d.element('upload-print-now').checked=printNow;
  d.ctx.fetch=async(url,request)=>{assert.equal(url,`/api/printers/3/upload?filename=plate%20%2B%201.gcode&print_now=${printNow}`);assert.equal(request.body.name,'plate + 1.gcode');return {ok:true,json:async()=>({success:true})};};
  await d.ctx.submitUpload({preventDefault(){}});
 }
});

test('upload menu groups the CC2 by model and excludes hidden printers',()=>{
 const d=dashboard(),app=fs.readFileSync(__dirname+'/app.js','utf8');
 vm.runInContext(app.slice(app.indexOf('function openUploadModal()'),app.indexOf('function hideTestResult(')),d.ctx);
 const make=()=>({options:[],appendChild(child){this.options.push(child);}});
 d.ctx.document.createElement=make;const select=d.element('upload-printer');select.options=[];select.appendChild=child=>select.options.push(child);
 d.element('upload-result').style={};d.element('upload-modal').classList={add(){}};
 d.ctx.printers=[{config:{id:3,name:'CC2',model:'Centauri Carbon 2',type:'elegoo-cc2'}},{config:{id:4,name:'Hidden',type:'elegoo-cc2',enabled:false}}];
 d.ctx.openUploadModal();assert.equal(select.options.length,1);assert.equal(select.options[0].label,'Centauri Carbon 2');assert.equal(select.options[0].options[0].value,3);
});


test('CC2 Files displays previews, Print and Delete while omitting unsupported Download',async()=>{
 const d=dashboard(),app=fs.readFileSync(__dirname+'/app.js','utf8');
 vm.runInContext(app.slice(app.indexOf('let fileManagerReq ='),app.indexOf('// Loads thumbnails only')),d.ctx);
 d.ctx.fileManagerPrinterId=3;d.ctx.printers=[{config:{id:3,type:'elegoo-cc2'}}];
 Object.assign(d.ctx,{esc:String,formatDate:String,toolsJoin:String,observeLazyThumbs(){},fileManagerThumbObserver:{}});
 d.ctx.fetch=async()=>({ok:true,json:async()=>[{file_name:'part.gcode',path:'part.gcode',origin:'local',uploaded_at:1,thumbnail_path:'/__printwatcher_cc2_thumbnail?file_name=part.gcode&storage_media=local'}]});
 await d.ctx.loadFileManagerFiles(3);let html=d.element('filemanager-list').innerHTML;
 assert.match(html,/file-thumbnail\/3/);assert.match(html,/startReprint/);assert.match(html,/deleteManagedFile/);assert(!html.includes('title="Download"'));
 d.ctx.printers[0].config.type='prusalink';await d.ctx.loadFileManagerFiles(3);assert.match(d.element('filemanager-list').innerHTML,/title="Download"/);
 assert(!app.includes("const filesHTML = cfg.type === 'elegoo-cc2' ? ''"));
});


test('card Hide uses the saved visibility endpoint and preserves settings',async()=>{
 const d=dashboard(),app=fs.readFileSync(__dirname+'/app.js','utf8');
 vm.runInContext(app.slice(app.indexOf('function printerHideButton('),app.indexOf('function renderMaintenanceCard(')),d.ctx);
 let updated=0,refetched=0;d.ctx.updateDashboard=()=>{updated++;};d.ctx.fetchPrinters=async()=>{refetched++;};d.ctx.checkOk=async response=>response.ok;
 d.ctx.printers[0].config.name='Keep settings';const button={disabled:false};
 d.ctx.fetch=async(url,options)=>{assert.equal(url,'/api/printers/1/hide');assert.equal(options.method,'POST');assert.equal(button.disabled,true);return {ok:true};};
 await d.ctx.hidePrinter(1,button);
 assert.equal(d.ctx.printers[0].config.enabled,false);assert.equal(d.ctx.printers[0].config.name,'Keep settings');assert.equal(d.ctx.printers.length,2);assert.equal(updated,1);assert.equal(refetched,1);assert.equal(button.disabled,false);
 assert(app.replace(/\r/g,'').includes('${historyHTML}\n                ${printerHideButton(cfg.id)}\n                ${printerZoomButton(cfg.id)}'));
});

test('failed Hide leaves the printer visible and releases the button',async()=>{
 const d=dashboard(),app=fs.readFileSync(__dirname+'/app.js','utf8');
 vm.runInContext(app.slice(app.indexOf('function printerHideButton('),app.indexOf('function renderMaintenanceCard(')),d.ctx);
 d.ctx.fetch=async()=>({ok:false});d.ctx.checkOk=async response=>response.ok;d.ctx.updateDashboard=()=>assert.fail('failed Hide changed dashboard');
 const button={disabled:false};await d.ctx.hidePrinter(1,button);assert.equal(d.ctx.printers[0].config.enabled,true);assert.equal(button.disabled,false);
});


function restartDashboard(){
 const d=dashboard(),app=fs.readFileSync(__dirname+'/app.js','utf8');
 d.ctx.document.querySelector=selector=>{const m=selector.match(/data-camera-restart="(\d+)"/);return m?d.element('restart-'+m[1]):null;};
 vm.runInContext(app.slice(app.indexOf('// Optional Buddy camera restart;'),app.indexOf('// Per-printer connection diagnostics')),d.ctx);
 d.ctx.printers[0].camera_restart_configured=true;
 return d;
}

test('camera restart button requires server eligibility and configured credentials; frames hide it',async()=>{
 const d=restartDashboard();d.ctx.fetch=async url=>{d.fetched.push(url);return {ok:true,json:async()=>({eligible:true})};};
 await d.ctx.refreshCameraRestartButtons();assert.equal(d.fetched.length,1);assert.equal(d.fetched[0],'/api/printers/1/camera-restart-status');
 assert.match(d.element('restart-1').innerHTML,/Camera Restart/);assert.equal(d.element('restart-2').innerHTML,'');
 d.ctx.cameraRestartRecovered(1);assert.equal(d.element('restart-1').innerHTML,'');
 d.advance(15000);d.ctx.printers[0].config.enabled=false;await d.ctx.refreshCameraRestartButtons();assert.equal(d.fetched.length,1);assert.equal(d.element('restart-1').innerHTML,'');
});

test('late restart eligibility cannot replace a recovered camera with a restart button',async()=>{
 const d=restartDashboard();let resolve;
 d.ctx.fetch=()=>new Promise(r=>{resolve=r;});const pending=d.ctx.refreshCameraRestartButtons();
 d.ctx.cameraRestartRecovered(1);resolve({ok:true,json:async()=>({eligible:true})});await pending;
 assert.equal(d.element('restart-1').innerHTML,'');
});

test('camera restart is manual and uses only the selected printer camera endpoint',async()=>{
 const d=restartDashboard();d.ctx.checkOk=async response=>response.ok;const methods=[];
 d.ctx.fetch=async(url,options)=>{methods.push([url,options.method]);return {ok:true,json:async()=>({eligible:true})};};
 await d.ctx.refreshCameraRestartButtons();assert.equal(methods.length,1);
 await d.ctx.restartBuddyCamera(1,{disabled:false});assert(methods.some(([url,method])=>url==='/api/printers/1/camera-restart'&&method==='POST'));
 assert(!methods.some(([url])=>url.includes('/control')||url.includes('/power')));
});

test('camera credential fields open blank and preserve saved values by default',()=>{
 const d=dashboard(),app=fs.readFileSync(__dirname+'/app.js','utf8');
 vm.runInContext(app.slice(app.indexOf('function resetPrusaCameraFields('),app.indexOf('function openAddCameraModal(')),d.ctx);
 d.element('camera-prusa-token').value='old';d.element('camera-prusa-access').value='old';d.element('camera-prusa-clear').checked=true;
 d.ctx.resetPrusaCameraFields(true);assert.equal(d.element('camera-prusa-token').value,'');assert.equal(d.element('camera-prusa-access').value,'');assert.equal(d.element('camera-prusa-clear').checked,false);assert.match(d.element('camera-prusa-access').placeholder,/leave blank to keep/);
});


test('Diagnostics never includes an unconditional camera restart control',()=>{
 const d=restartDashboard();
 assert(!d.ctx.printerDiagnosticsControls(1).includes('Camera Restart'));
});

test('saved refresh credentials open blank without implying an access token is saved',()=>{
 const d=dashboard(),app=fs.readFileSync(__dirname+'/app.js','utf8');
 vm.runInContext(app.slice(app.indexOf('function resetPrusaCameraFields('),app.indexOf('function openAddCameraModal(')),d.ctx);
 d.element('camera-prusa-refresh').value='old-secret';
 d.ctx.resetPrusaCameraFields(true,true,false);
 assert.equal(d.element('camera-prusa-refresh').value,'');assert.match(d.element('camera-prusa-refresh').placeholder,/Saved/);assert.equal(d.element('camera-prusa-access').placeholder,'Optional token');
});

test('camera settings send the optional refresh token and preserve clear-all behavior',async()=>{
 const d=dashboard(),app=fs.readFileSync(__dirname+'/app.js','utf8');
 vm.runInContext(app.slice(app.indexOf('async function saveCamera('),app.indexOf('async function saveCameraOrientation(')),d.ctx);
 for(const [id,value] of Object.entries({'camera-id':'1','camera-printer':'','camera-url':'rtsp://10.0.0.51/live','camera-name':'Buddy','camera-prusa-token':'','camera-prusa-access':'','camera-prusa-refresh':'new-refresh'}))d.element(id).value=value;
 d.element('camera-prusa-clear').checked=false;d.ctx.location={hash:'#/settings/camera/1'};d.ctx.settingsSaveButton=()=>null;d.ctx.settingsEditorSaved=()=>false;d.ctx.checkOk=async()=>true;d.ctx.closeModal=()=>{};d.ctx.loadCameras=async()=>{};d.ctx.openSettings=()=>{};
 d.ctx.fetch=async(url,request)=>{const body=JSON.parse(request.body);assert.equal(url,'/api/cameras/1');assert.equal(body.prusa_refresh_token,'new-refresh');assert.equal(body.prusa_connect_access_token,'');assert.equal(body.clear_prusa_connect,false);return {ok:true};};
 await d.ctx.saveCamera({preventDefault(){}});
});


test('global unreachable-card hiding preserves individual visibility and restores cards on status recovery',()=>{
 const d=dashboard(),app=fs.readFileSync(__dirname+'/app.js','utf8');
 Object.assign(d.ctx,{hidePrinterWhenUnreachable:true,prevPrinterIDs:[],statusCache:{},observePrinterAlert(){},syncPrinterAlerts(){},updatePowerControls(){},renderIngestBanners(){},refreshCameraFocus(){},refreshPrinterZoom(){},refreshDiagnostics(){},renderBrowserAlerts(){},updateCard(){},renderPrinterCard:p=>`card-${p.config.id}`});
 vm.runInContext(app.slice(app.indexOf('function updateDashboard()'),app.indexOf('function renderMaintenanceCard(')),d.ctx);
 vm.runInContext(app.slice(app.indexOf('function applyStatusUpdate('),app.indexOf('function showConnectionBanner(')),d.ctx);
 d.ctx.printers[0].status={state:'offline'};
 d.ctx.printers[1].config.enabled=false;
 d.ctx.updateDashboard();assert.match(d.element('printer-list').innerHTML,/No reachable printers/);
 assert.equal(d.ctx.printers[0].config.enabled,true);
 d.ctx.applyStatusUpdate(1,{state:'printing',last_updated:'2026-12-17T16:00:01Z'});
 assert.equal(d.element('printer-list').innerHTML,'card-1');
 d.ctx.applyStatusUpdate(1,{state:'disconnected',last_updated:'2026-12-17T16:00:02Z'});
 assert.match(d.element('printer-list').innerHTML,/No reachable printers/);
 // Older SSE data cannot restore an unreachable card.
 d.ctx.applyStatusUpdate(1,{state:'idle',last_updated:'2026-12-17T16:00:01Z'});
 assert.match(d.element('printer-list').innerHTML,/No reachable printers/);
 d.ctx.applyStatusUpdate(2,{state:'idle'});assert.equal(d.ctx.isPrinterCardVisible(d.ctx.printers[1]),false);
 d.ctx.hidePrinterWhenUnreachable=false;d.ctx.prevPrinterIDs=[];d.ctx.updateDashboard();
 assert.equal(d.element('printer-list').innerHTML,'card-1');
});

test('unreachable-card hiding defaults off and keeps reachable error/paused/idle states visible',()=>{
 const d=dashboard(),app=fs.readFileSync(__dirname+'/app.js','utf8');
 vm.runInContext(app.slice(app.indexOf('function isPrinterCardVisible('),app.indexOf('function printerHideButton(')),d.ctx);
 const printer=d.ctx.printers[0];
 for(const state of ['offline','disconnected','idle','printing','paused','error','attention']){
  printer.status={state};d.ctx.hidePrinterWhenUnreachable=false;assert.equal(d.ctx.isPrinterCardVisible(printer),true);
  d.ctx.hidePrinterWhenUnreachable=true;assert.equal(d.ctx.isPrinterCardVisible(printer),!['offline','disconnected'].includes(state));
 }
 printer.status=null;assert.equal(d.ctx.isPrinterCardVisible(printer),false);
 printer.config.enabled=false;printer.status={state:'idle'};assert.equal(d.ctx.isPrinterCardVisible(printer),false);
});


test('settings pause prevents periodic snapshot and thumbnail requests',()=>{
 const d=dashboard(),app=fs.readFileSync(__dirname+'/app.js','utf8');
 vm.runInContext(app.slice(app.indexOf('function dashboardCamerasArePaused('),app.indexOf('// Webcam mode -')),d.ctx);
 let scans=0;d.ctx.document.querySelectorAll=()=>{scans++;return [];};
 d.ctx.pollCounter=0;d.ctx.dashboardCameraRequestsPaused=()=>true;
 d.ctx.refreshSnapshots();assert.equal(scans,0);assert.equal(d.ctx.pollCounter,0);
 d.ctx.dashboardCameraRequestsPaused=()=>false;
 d.ctx.refreshSnapshots();assert(scans>0);assert.equal(d.ctx.pollCounter,1);
});


test('status-driven thumbnail rebuilds do not issue image requests while settings is open',()=>{
 const app=fs.readFileSync(__dirname+'/app.js','utf8');
 const ctx={dashboardCamerasArePaused:()=>true,formatTime:()=>'',jobTimeReading:()=>'',temperatureReading:()=>'',totalWatts:()=>0,esc:String,pollCounter:0};vm.createContext(ctx);
 vm.runInContext(app.slice(app.indexOf('function renderPrintingStats('),app.indexOf('function renderIdleStats(')),ctx);
 const cfg={id:1},status={job:{file_name:'part.gcode'},temps:{hotend_actual:0,hotend_target:0,bed_actual:0,bed_target:0}};
 assert(!ctx.renderPrintingStats(cfg,status,true).includes('src="/api/thumbnail/'));
 ctx.dashboardCamerasArePaused=()=>false;
 assert(ctx.renderPrintingStats(cfg,status,true).includes('src="/api/thumbnail/1'));
});

function compactFixture(saved = null) {
    const calls = [], classes = new Set(), button = {setAttribute(k,v){this[k]=v;}};
    const ctx = {lsGet:()=>saved, lsSet:(...args)=>calls.push(args),
        document:{getElementById:id=>id==='dashboard-view'?button:{classList:{toggle(k,on){if(on)classes.add(k);else classes.delete(k);}}}},
        closeCameraFocus:()=>calls.push('camera closed'),closePrinterZoom:()=>calls.push('zoom closed'),
        updateDashboard:()=>calls.push('render'),togglePrinterZoom:id=>calls.push(['zoom',id]),
        esc:v=>String(v).replaceAll('<','&lt;').replaceAll('"','&quot;'),
        stateCardClass:state=>'printer-card card-'+state,formatTime:s=>s+'s',computeETA:()=> '10:15 AM',
        stateIdleMsgText:state=>state==='idle'?'Ready for next job':'Unable to reach printer',prevPrinterIDs:[1]};
    vm.createContext(ctx);
    const app=fs.readFileSync(__dirname+'/app.js','utf8');
    vm.runInContext(app.slice(app.indexOf('// View preference belongs'),app.indexOf('function renderPrinterCard(')),ctx);
    vm.runInContext(app.slice(app.indexOf('function printerHideButton('),app.indexOf('async function hidePrinter(')),ctx);
    return {ctx,calls,classes,button};
}
test('compact view remembers a device-local selection and switches back to normal',()=>{
    const d=compactFixture('compact');d.ctx.syncDashboardView();
    assert.equal(d.button.textContent,'Normal view');assert.equal(d.button['aria-pressed'],'true');
    assert(d.classes.has('compact-printer-list'));
    d.ctx.toggleDashboardView();
    assert.equal(d.button.textContent,'Compact view');assert.equal(d.calls.at(-1),'render');
    assert(d.calls.some(c=>Array.isArray(c)&&c[0]==='printwatcher-dashboard-view'&&c[1]==='normal'));
    d.ctx.toggleDashboardView();assert.equal(d.button.textContent,'Normal view');
    const fresh=compactFixture('invalid');fresh.ctx.syncDashboardView();assert.equal(fresh.button.textContent,'Compact view');
});
test('compact cards show live job timing and progress without loading cameras or thumbnails',()=>{
    const d=compactFixture();
    const p={config:{id:1,name:'<Printer>',enabled:true},status:{state:'printing',job:{remaining_secs:120,progress:42,filament_change_in:30}}};
    const html=d.ctx.renderCompactPrinterCard(p);
    assert.match(html,/&lt;Printer>/);assert.match(html,/120s/);assert.match(html,/10:15 AM/);
    assert.match(html, /&lt;Printer><\/span><button[^>]*class="btn btn-sm btn-hide"/);
    assert.match(html, /hidePrinter\(1,this\)/);
    assert.doesNotMatch(html, /View printer|viewCompactPrinter/);
    assert.match(html,/42%/);assert.match(html,/Filament change: 30s/);assert.match(html,/data-alert-printer="1"/);
    assert.doesNotMatch(html,/<img|<video|<canvas|\/api\/webcam|\/api\/snapshot|\/api\/thumbnail/);
    p.status.state='paused';assert.match(d.ctx.renderCompactPrinterCard(p),/Paused/);
    p.status.state='idle';assert.doesNotMatch(d.ctx.renderCompactPrinterCard(p),/120s|compact-readings/);
    p.status.state='offline';assert.match(d.ctx.renderCompactPrinterCard(p),/Unable to reach printer/);
    p.config.maintenance=true;assert.match(d.ctx.renderCompactPrinterCard(p),/polling paused/);
    p.config.enabled=false;assert.equal(d.ctx.renderCompactPrinterCard(p),'');
});

test('Core One end progress followed by cleared idle job alerts independently of Pushover overrides', async () => {
 const d=dashboard(),p=d.ctx.printers[0];
 p.config.notification_overrides={enabled:true,events:{notify_on_complete:'0'}};
 d.ctx.syncPrinterAlerts();await d.ctx.enableAlertSounds();
 for(const progress of [99,99.9,100]) {
  p.status={state:'printing',job:{job_state:'PRINTING',progress,remaining_secs:0}};
  d.ctx.observePrinterAlert(p);assert(!d.pending(1),'progress alone must not alert');
 }
 p.status={state:'offline'};d.ctx.observePrinterAlert(p);assert(!d.pending(1));
 p.status={state:'idle',job:null};d.ctx.observePrinterAlert(p);assert(d.pending(1));
 await d.ctx.tickPrinterAlerts();assert.equal(d.played.length,1);
 d.ctx.acknowledgePrinterAlert(1);d.ctx.observePrinterAlert(p);assert(!d.pending(1),'idle must not rearm');
});
test('end-progress fallback rejects cancellations and resets for a new incomplete print',()=>{
 for(const terminal of ['STOPPED','CANCELLED','CANCELED','ERROR']) {
  const d=dashboard(),p=d.ctx.printers[0];d.ctx.syncPrinterAlerts();
  p.status={state:'printing',job:{job_state:'PRINTING',progress:100}};d.ctx.observePrinterAlert(p);
  p.status={state:'idle',job:{job_state:terminal,progress:100}};d.ctx.observePrinterAlert(p);
  d.ctx.acknowledgePrinterAlert(1);
  p.status={state:'idle',job:null};d.ctx.observePrinterAlert(p);assert(!d.pending(1),terminal);
 }
 const d=dashboard(),p=d.ctx.printers[0];d.ctx.syncPrinterAlerts();
 for(const progress of [100,1]) {p.status={state:'printing',job:{progress}};d.ctx.observePrinterAlert(p);}
 p.status={state:'idle',job:null};d.ctx.observePrinterAlert(p);assert(!d.pending(1));
});

test('lagging printing state with FINISHED job cannot rearm completion on repeated polls',()=>{
 const d=dashboard(),p=d.ctx.printers[0];d.ctx.syncPrinterAlerts();
 p.status={state:'printing',job:{job_state:'FINISHED',progress:100}};
 d.ctx.observePrinterAlert(p);assert(d.pending(1));d.ctx.acknowledgePrinterAlert(1);
 for(let i=0;i<3;i++){d.ctx.observePrinterAlert(p);assert(!d.pending(1));}
});

test('history delete targets the row owner, refreshes the current list and summary, and preserves rejected rows',async()=>{
 const app=fs.readFileSync(__dirname+'/app.js','utf8'),requests=[],calls=[];
 const ctx={historyPrinterId:3,checkOk:async r=>r.ok,fetch:async(url,options)=>{requests.push({url,method:options.method});return {ok:true};},
  loadHistoryPage:async()=>calls.push('list'),loadHistorySummaryLine:async id=>calls.push(id),netFail:()=>assert.fail('unexpected error')};
 vm.createContext(ctx);vm.runInContext(app.slice(app.indexOf('async function deleteHistoryEntry('),app.indexOf('function historyPrevPage(')),ctx);
 const button={};await ctx.deleteHistoryEntry(3,42,button);
 assert.deepEqual(requests,[{url:'/api/printers/3/history/42',method:'DELETE'}]);assert.deepEqual(calls,['list',3]);assert.equal(button.disabled,false);
 calls.length=0;ctx.fetch=async()=>({ok:false});await ctx.deleteHistoryEntry(3,42,button);assert.deepEqual(calls,[]);assert.equal(button.disabled,false);
 ctx.fetch=async()=>{ctx.historyPrinterId=4;return {ok:true};};await ctx.deleteHistoryEntry(3,42,button);assert.deepEqual(calls,[]);
});

test('history deletion backs up from an empty last page and each row has a scoped confirm button',async()=>{
 const app=fs.readFileSync(__dirname+'/app.js','utf8'),nodes=new Map(),offsets=[];
 const ctx={historyPrinterId:2,historyPage:1,historyReq:0,historyHasMore:false,HISTORY_PAGE_SIZE:20,
  document:{getElementById:id=>{if(!nodes.has(id))nodes.set(id,{});return nodes.get(id);}},
  fetch:async url=>{offsets.push(url);return {json:async()=>({entries:offsets.length===1?[]:[{id:8}],has_more:false})};},
  historyRowHTML:()=>'<row>',observeLazyThumbs(){},historyThumbObserver:{}};
 vm.createContext(ctx);vm.runInContext(app.slice(app.indexOf('async function loadHistoryPage('),app.indexOf('// toolsJoin renders')),ctx);
 await ctx.loadHistoryPage();assert.equal(ctx.historyPage,0);assert.equal(offsets.length,2);assert.match(offsets[1],/offset=0/);assert.equal(nodes.get('history-page-label').textContent,'Page 1');
 ctx.esc=String;ctx.formatDuration=()=> '1h';ctx.formatHistoryDate=()=> 'today';
 vm.runInContext(app.slice(app.indexOf('function historyRowHTML('),app.indexOf('function formatHistoryDate(')),ctx);
 const html=ctx.historyRowHTML({id:8,printer_id:2,filename:'test.gcode',duration_secs:3600});
 assert.match(html,/confirmAction\(this, \(\) => deleteHistoryEntry\(2,8,this\)\)/);assert.match(html,/>Delete<\/button>/);
});
