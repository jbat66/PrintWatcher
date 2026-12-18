// Per-printer Events reuse the global Events controls, never its credentials.
function printerEventKey(id) {
 const suffix=id.replace(/^printer-notify-/, '');
 return ['start','complete','failed','error'].includes(suffix) ? 'notify_on_'+suffix : 'notify_'+suffix.replaceAll('-','_');
}
function togglePrinterEventOverrides() {
 const enabled=document.getElementById('printer-event-override').checked;
 document.getElementById('printer-event-options').hidden=!enabled;
 document.querySelectorAll('#printer-event-options input, #printer-event-options select').forEach(field=>{field.disabled=!enabled;});
}
function initPrinterEvents() {
 const original=document.getElementById('setting-notify-start').closest('.settings-form-card');
 const card=document.createElement('div');card.className='settings-section settings-form-card';
 card.innerHTML='<h3>Notification events</h3><div class="form-group settings-switch-row"><label><input type="checkbox" role="switch" id="printer-event-override" onchange="togglePrinterEventOverrides()">Override Global Notification settings</label><div class="form-hint">Use these Events for this printer only. Pushover credentials stay global. Turn off to use global Events again.</div></div><div id="printer-event-options" hidden>'+original.innerHTML.replaceAll('setting-notify-','printer-notify-')+'</div>';
 document.querySelector('#printer-form > .form-actions').before(card);
}
async function loadPrinterEventOverrides(config, isCurrent = () => true) {
 const response=await fetch('/api/settings');if(!response.ok)throw Error('Could not load notification defaults');
 const global=await response.json();if(!isCurrent())return;const saved=config?.notification_overrides;
 const values=saved?.events || global;
 document.getElementById('printer-event-override').checked=!!saved?.enabled;
 document.querySelectorAll('#printer-event-options input, #printer-event-options select').forEach(field=>{
  let key=printerEventKey(field.id);if(key.endsWith('_delay'))key+='_seconds';const value=values[key];
  if(field.type==='checkbox')field.checked=value==='1';
  else field.value=value ?? (key.endsWith('_percent')?(key.includes('checkpoint1')?'5':'50'):key.endsWith('_delay_seconds')?'0':'');
 });
 togglePrinterEventOverrides();
}
function readPrinterEventOverrides() {
 const events={};
 document.querySelectorAll('#printer-event-options input, #printer-event-options select').forEach(field=>{
  let key=printerEventKey(field.id);if(key.endsWith('_delay'))key+='_seconds';
  events[key]=field.type==='checkbox'?(field.checked?'1':'0'):field.value;
 });
 return {enabled:document.getElementById('printer-event-override').checked,events};
}
initPrinterEvents();
