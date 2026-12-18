const {test} = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const source = fs.readFileSync(__dirname + '/settings-page.js', 'utf8');
const settle = () => new Promise(resolve => setImmediate(resolve));

function settings(hash = '#/') {
    const nodes = new Map();
    const node = id => {
        if (!nodes.has(id)) nodes.set(id, {hidden: true, textContent: '', value:'', innerHTML:'', lastElementChild:{textContent:''}, options:[], after(){}, appendChild(){}, focus() {}, attributes: {},
            setAttribute(k, v) { this.attributes[k] = v; }, removeAttribute(k) { delete this.attributes[k]; },
            classList: {toggle() {}, add() {}}});
        return nodes.get(id);
    };
    const names = ['printers', 'devices', 'general', 'notifications', 'integrations', 'account'];
    const links = names.map(name => Object.assign(node('link-' + name), {dataset: {settingsTab: name}, textContent: name}));
    const panels = names.map(name => Object.assign(node('panel-' + name), {dataset: {settingsPanel: name}}));
    const listeners = {}, scrolls = [];
    let loads = 0, closes = 0;
    const ctx = {location: {hash}, document: {getElementById: node, createElement: () => node('created'), querySelectorAll: selector => selector === '[data-settings-panel]' ? panels : selector === '[data-settings-tab]' ? links : []},
        window: {scrollY: 120, scrollTo(...args) { scrolls.push(args); }, addEventListener(name, fn) { listeners[name] = fn; }},
        setDashboardCameraRequestsPaused() {}, closeModal() { closes++; }, closeCameraFocus() {}, closePrinterZoom() {},
        loadPrinterEventOverrides:async()=>{}, loadSettingsForm: async () => { loads++; }, fetchPrinters: async () => {}, renderSettingsPrinterList() {},
        printers:[{config:{id:1}}], smartPlugs:[{id:2}], cameras:[{id:3}], ingestKeys:[{id:4}],
        loadSmartPlugs:async()=>{},loadCameras:async()=>{},loadIngestKeys:async()=>{},
        openAddModal:()=>{node('printer-name').value='';},openEditModal:async()=>{node('printer-name').value='Core One +';},
        openAddSmartPlugModal:()=>{},openEditSmartPlugModal:()=>{node('plug-label').value='Plug';},
        openAddCameraModal:()=>{},openEditCameraModal:()=>{node('camera-name').value='Camera';},
        openAddIngestKeyModal:()=>{},openEditIngestKeyModal:()=>{node('ingestkey-label').value='Target';}};
    vm.createContext(ctx);
    vm.runInContext(source, ctx);
    return {ctx, node, links, panels, scrolls, loads: () => loads, closes: () => closes,
        route(hash) { ctx.location.hash = hash; listeners.hashchange(); }};
}

test('gear opens printer settings; sidebar and breadcrumb routes preserve drafts and restore dashboard', async () => {
    const d = settings();
    d.ctx.openSettings();
    assert.equal(d.ctx.location.hash, '#/settings/printers');
    d.route(d.ctx.location.hash);
    await settle();
    assert.equal(d.node('dashboard').hidden, true);
    assert.equal(d.node('settings-page').hidden, false);
    assert.equal(d.node('panel-printers').hidden, false);
    assert.equal(d.node('settings-panels').hidden, false);
    d.node('setting-poll-interval').value = 'draft';
    for (const section of ['devices', 'general', 'notifications', 'integrations', 'account']) {
        d.route('#/settings/' + section);
        assert.equal(d.node('panel-' + section).hidden, false);
        assert.equal(d.links.find(link => link.dataset.settingsTab === section).attributes['aria-current'], 'page');
    }
    assert.equal(d.node('setting-poll-interval').value, 'draft');
    assert.equal(d.loads(), 1);
    d.route('#/');
    assert.equal(d.node('dashboard').hidden, false);
    assert.equal(d.node('settings-page').hidden, true);
    assert.deepEqual(d.scrolls.at(-1), [0, 120]);
});

test('direct links work; failed loads hide editable defaults and can be retried', async () => {
    const d = settings('#/settings/general');
    await settle();
    assert.equal(d.node('panel-general').hidden, false);
    d.ctx.loadSettingsForm = async () => { throw Error('offline'); };
    await d.ctx.reloadSettingsPage();
    assert.equal(d.node('settings-panels').hidden, true);
    assert.equal(d.node('settings-retry').hidden, false);
    assert.match(d.node('settings-load-status').textContent, /Failed to load/);
    d.ctx.loadSettingsForm = async () => {};
    await d.ctx.reloadSettingsPage();
    assert.equal(d.node('settings-panels').hidden, false);
    assert.equal(d.node('settings-retry').hidden, true);
});

test('late settings requests cannot expose forms after returning to dashboard', async () => {
    const d = settings();
    let finish, current;
    d.ctx.loadSettingsForm = check => { current = check; return new Promise(resolve => { finish = resolve; }); };
    d.route('#/settings/integrations');
    d.route('#/');
    assert.equal(current(), false);
    finish();
    await settle();
    assert.equal(d.node('settings-page').hidden, true);
    assert.equal(d.node('settings-panels').hidden, true);
});

test('existing settings retain their forms, gear, and six-section grouping', () => {
    const html = fs.readFileSync(__dirname + '/index.html', 'utf8');
    assert.match(html, /onclick="openSettings\(\)" title="Settings"/);
    assert.match(html, /href="#\/">Dashboard<\/a>/);
    assert(!html.includes('id="settings-modal"'));
    assert(!html.includes('id="settings-save-status"'));
    const groups = {printers: ['settings-printer-list'], devices: ['settings-smartplug-list', 'settings-camera-list', 'settings-ingestkey-list'],
        general: ['setting-snapshot-interval', 'setting-hide-unreachable-printers', 'setting-debug-logging'], notifications: ['setting-pushover-user-key', 'setting-notify-checkpoint2-percent'],
        integrations: ['setting-mqtt-broker-url', 'setting-status-api-key'], account: ['current-password', 'settings-user-list', 'import-file']};
    for (const [group, fields] of Object.entries(groups)) {
        const panel = html.split(`data-settings-panel="${group}"`)[1].split('</section>')[0];
        for (const field of fields) assert(panel.includes(`id="${field}"`), field);
    }
});


test('printer editor is a full page with named breadcrumbs; Cancel returns to Printers', async()=>{
 const d=settings('#/settings/printer/1');await settle();
 assert.equal(d.node('settings-editor').hidden,false);
 assert.equal(d.node('printer-modal').hidden,false);
 assert.equal(d.node('settings-panels').hidden,true);
 assert.match(d.node('settings-breadcrumb').innerHTML,/#\/settings\/printers/);
 assert.equal(d.node('settings-breadcrumb').lastElementChild.textContent,'Core One +');
 d.ctx.openSettings();assert.equal(d.ctx.location.hash,'#/settings/printers');
 d.route(d.ctx.location.hash);await settle();assert.equal(d.node('settings-editor').hidden,true);assert.equal(d.node('settings-panels').hidden,false);
});

test('all existing device editors support direct links and safe breadcrumb names', async()=>{
 for(const [kind,id,modal,name] of [['plug',2,'smartplug-modal','Plug'],['camera',3,'camera-modal','Camera'],['target',4,'ingestkey-modal','Target']]){
  const d=settings(`#/settings/${kind}/${id}`);await settle();
  assert.equal(d.node(modal).hidden,false);assert.equal(d.node('settings-breadcrumb').lastElementChild.textContent,name);
  d.ctx.openSettings();assert.equal(d.ctx.location.hash,'#/settings/devices');
 }
 const d=settings('#/settings/printer/999');await settle();assert.equal(d.node('settings-editor').hidden,true);assert.match(d.node('settings-load-status').textContent,/Unable to load/);
});

test('late editor responses cannot reopen an editor after sidebar navigation',async()=>{
 const d=settings();let finish;
 d.ctx.fetchPrinters=()=>new Promise(resolve=>{finish=resolve;});
 d.route('#/settings/printer/1');
 d.ctx.fetchPrinters=async()=>{};
 d.route('#/settings/general');finish();await settle();
 assert.equal(d.node('settings-editor').hidden,true);
 assert.equal(d.node('settings-panels').hidden,false);
 assert.equal(d.node('panel-general').hidden,false);
});

test('settings checkboxes retain native fields and brand links to dashboard',()=>{
 const html=fs.readFileSync(__dirname+'/index.html','utf8');
 assert.match(html,/<a class="header-home" href="#\/"/);
 for(const id of ['printer-hide','printer-hide-model','setting-hide-unreachable-printers','camera-prusa-clear','plug-hide-label'])
  assert.match(html,new RegExp('<input type="checkbox" role="switch"[^>]*id="'+id+'"'));
 for(const id of ['printer-modal','camera-modal','smartplug-modal','ingestkey-modal'])
  assert.match(html,new RegExp('<section class="settings-editor-panel" id="'+id+'"'));
 assert(html.includes('Snapmaker U1 or other Klipper'));assert(html.includes('Elegoo Centauri Carbon 2'));
});


test('settings pauses camera requests before loading and restores them only on dashboard return',async()=>{
 const d=settings();const calls=[];
 d.ctx.setDashboardCameraRequestsPaused=paused=>calls.push(paused?'pause':'resume');
 d.ctx.loadSettingsForm=async()=>calls.push('load');
 d.route('#/settings/printers');await settle();assert.deepEqual(calls,['pause','load']);
 d.route('#/settings/general');assert.equal(calls.at(-1),'pause');
 d.route('#/settings/printer/1');await settle();assert.equal(calls.at(-1),'pause');
 d.route('#/');assert.equal(calls.at(-1),'resume');
});


function saveFeedbackFixture() {
 const d=settings();const timers=new Map();let next=0;
 d.ctx.setTimeout=(fn,delay)=>{const id=++next;timers.set(id,{fn,delay});return id;};
 d.ctx.clearTimeout=id=>timers.delete(id);
 const button=(initial='Save')=>{let text=initial;return {get innerHTML(){return text;},set innerHTML(value){text=value;},get textContent(){return text;},set textContent(value){text=value;}};};
 return {...d,timers,button};
}

test('successful saves flash Saved check on the correct button and restore its original label',()=>{
 const d=saveFeedbackFixture(),first=d.button(),second=d.button('Save and test');
 d.ctx.settingsPageSaved(first);assert.equal(first.textContent,'Saved ✓');assert.equal(second.textContent,'Save and test');

 const timer=[...d.timers.values()][0];assert.equal(timer.delay,1600);timer.fn();assert.equal(first.textContent,'Save');
 d.ctx.settingsPageSaved(second);assert.equal(second.textContent,'Saved ✓');
 [...d.timers.values()].at(-1).fn();assert.equal(second.textContent,'Save and test');
});

test('a repeated save resets the previous flash without an old timer removing the new confirmation',()=>{
 const d=saveFeedbackFixture(),button=d.button();
 d.ctx.settingsPageSaved(button);const old=[...d.timers.values()][0];
 const captured=d.ctx.settingsSaveButton({submitter:button});assert.equal(captured,button);assert.equal(button.textContent,'Save');
 d.ctx.settingsPageSaved(button);old.fn();assert.equal(button.textContent,'Saved ✓');
 [...d.timers.values()].at(-1).fn();assert.equal(button.textContent,'Save');
});

test('Save flashes only after server acceptance and never for a rejected request',async()=>{
 const d=saveFeedbackFixture(),button=d.button(),app=fs.readFileSync(__dirname+'/app.js','utf8');
 vm.runInContext(app.slice(app.indexOf('async function saveStatusAPISettings('),app.indexOf('async function sendMQTTTest(')),d.ctx);
 d.node('setting-status-api-key').value='';
 let finish;d.ctx.putSettings=()=>new Promise(resolve=>{finish=resolve;});
 const event={preventDefault(){},submitter:button};
 const pending=d.ctx.saveStatusAPISettings(event);assert.equal(button.textContent,'Save');
 event.submitter=null;finish(true);await pending;assert.equal(button.textContent,'Saved ✓');
 d.ctx.putSettings=async()=>false;await d.ctx.saveStatusAPISettings({preventDefault(){},submitter:button});
 assert.equal(button.textContent,'Save');assert.equal(d.timers.size,0);
});


function printerEventsFixture() {
 const fields=[{id:'printer-notify-complete',type:'checkbox',checked:false},{id:'printer-notify-checkpoint1-percent',type:'number',value:''},{id:'printer-notify-checkpoint1-delay',type:'number',value:''},{id:'printer-notify-complete-title',type:'text',value:''}];
 const enabled={checked:false},options={hidden:true};
 const ctx={document:{getElementById:id=>id==='printer-event-override'?enabled:options,querySelectorAll:()=>fields},fetch:async()=>({ok:true,json:async()=>({notify_on_complete:'1',notify_checkpoint1_percent:'98',notify_checkpoint1_delay_seconds:'9',pushover_user_key:'must-not-copy'})})};
 vm.createContext(ctx);const code=fs.readFileSync(__dirname+'/printer-events.js','utf8');vm.runInContext(code.slice(0,code.lastIndexOf('initPrinterEvents();')),ctx);
 return {ctx,fields,enabled,options};
}

test('printer Events start from global values but serialize only Events without Pushover credentials',async()=>{
 const d=printerEventsFixture();await d.ctx.loadPrinterEventOverrides(null);
 assert.equal(d.enabled.checked,false);assert.equal(d.options.hidden,true);assert.equal(d.fields[0].checked,true);assert.equal(d.fields[2].value,'9');
 d.enabled.checked=true;d.ctx.togglePrinterEventOverrides();assert.equal(d.options.hidden,false);
 const saved=d.ctx.readPrinterEventOverrides();assert.equal(saved.enabled,true);assert.equal(saved.events.notify_checkpoint1_delay_seconds,'9');assert.equal(saved.events.notify_on_complete,'1');assert(!('pushover_user_key' in saved.events));
});

test('saved printer Events remain independent of globals and survive disabling the switch',async()=>{
 const d=printerEventsFixture();await d.ctx.loadPrinterEventOverrides({notification_overrides:{enabled:true,events:{notify_on_complete:'0',notify_checkpoint1_percent:'100',notify_checkpoint1_delay_seconds:'12',notify_complete_title:'Specific'}}});
 assert.equal(d.fields[0].checked,false);assert.equal(d.fields[1].value,'100');assert.equal(d.fields[2].value,'12');assert.equal(d.fields[3].value,'Specific');
 d.enabled.checked=false;d.ctx.togglePrinterEventOverrides();assert.equal(d.options.hidden,true);assert.equal(d.ctx.readPrinterEventOverrides().events.notify_complete_title,'Specific');
});

test('late global defaults cannot replace another printer editor values',async()=>{
 const d=printerEventsFixture();d.fields[3].value='Keep';await d.ctx.loadPrinterEventOverrides(null,()=>false);assert.equal(d.fields[3].value,'Keep');
});


test('saved individual editors keep their form and replace new URLs without navigating away',()=>{
 for(const [kind,field] of [['printer','printer-id'],['plug','plug-id'],['camera','camera-id'],['target','ingestkey-id']]){
  const d=saveFeedbackFixture(),button=d.button();d.ctx.location.hash=`#/settings/${kind}/new`;
  d.ctx.history={replaceState(_state,_title,url){d.ctx.location.hash=url;}};
  assert.equal(d.ctx.settingsEditorSaved(kind,42,button,`#/settings/${kind}/new`),true);
  assert.equal(d.node(field).value,42);assert.equal(d.ctx.location.hash,`#/settings/${kind}/42`);assert.equal(button.textContent,'Saved ✓');
  d.ctx.location.hash='#/settings/general';
  assert.equal(d.ctx.settingsEditorSaved(kind,99,button,`#/settings/${kind}/42`),false);assert.equal(d.node(field).value,42);
 }
});

test('printer, plug, camera and slicer target saves stay open, report success, and update newly created items',async()=>{
 const app=fs.readFileSync(__dirname+'/app.js','utf8');
 const cases=[['savePrinter','async function deletePrinter(','printer','printer-id'],['saveSmartPlug','async function deleteSmartPlug(','plug','plug-id'],['saveCamera','async function saveCameraOrientation(','camera','camera-id'],['saveIngestKey','async function deleteIngestKey(','target','ingestkey-id']];
 for(const [fn,end,kind,field] of cases){
  const d=saveFeedbackFixture(),button=d.button();
  d.ctx.location.hash=`#/settings/${kind}/new`;d.ctx.location.origin='http://localhost';
  d.ctx.history={replaceState(_state,_title,url){d.ctx.location.hash=url;}};
  d.ctx.document.getElementById=id=>{const n=d.node(id);if(n.value===undefined)n.value='';if(!n.style)n.style={};return n;};
  d.node(field).value='';d.node('printer-url').value='http://printer';d.node('printer-type').value='prusalink';d.node('printer-notification-sound-limit').value='0';
  d.node('ingestkey-label').value='target';d.node('ingestkey-printer').value='1';
  d.ctx.readPrinterEventOverrides=()=>({enabled:false});d.ctx.checkOk=async r=>r.ok;d.ctx.esc=String;d.ctx.cameras=[];
  d.ctx.loadCameras=async()=>{};d.ctx.loadIngestKeys=async()=>{};d.ctx.loadSmartPlugs=async()=>{};
  d.ctx.netFail=()=>assert.fail('unexpected save failure');d.ctx.openSettings=()=>assert.fail('save left editor');
  const requests=[];d.ctx.fetch=async(url,options)=>{requests.push({url,method:options.method});return {ok:true,json:async()=>({id:42,api_key:'test-key'})};};
  vm.runInContext(app.slice(app.indexOf('async function '+fn+'('),app.indexOf(end)),d.ctx);
  await d.ctx[fn]({preventDefault(){},submitter:button});
  assert.equal(d.ctx.location.hash,`#/settings/${kind}/42`);assert.equal(button.textContent,'Saved ✓');assert.equal(button.disabled,false);assert.equal(requests[0].method,'POST');
  await d.ctx[fn]({preventDefault(){},submitter:button});assert.equal(requests[1].method,'PUT');assert(requests[1].url.endsWith('/42'));
  d.ctx.fetch=async()=>({ok:false,json:async()=>({error:'Rejected'})});
  await d.ctx[fn]({preventDefault(){},submitter:button});assert.equal(button.textContent,'Save');assert.equal(button.disabled,false);assert.equal(d.ctx.location.hash,`#/settings/${kind}/42`);
 }
});
