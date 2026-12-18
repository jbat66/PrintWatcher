// Settings navigation only: existing forms and API handlers stay in app.js.
const SETTINGS_SECTIONS = ['printers', 'devices', 'general', 'notifications', 'integrations', 'account'];
let settingsPageActive = false;
let settingsPageRequest = 0;
let settingsEditorRouteActive = false;
let dashboardScrollBeforeSettings = 0;
const SETTINGS_EDITORS = {
    printer: {section: 'printers', modal: 'printer-modal', name: 'printer-name', title: 'Printer', add: 'Add printer', load: () => fetchPrinters(), records: () => printers, id: p => p.config.id, create: () => openAddModal(true), edit: id => openEditModal(id, true)},
    plug: {section: 'devices', modal: 'smartplug-modal', name: 'plug-label', title: 'Smart plug', add: 'Add smart plug', load: () => loadSmartPlugs(), records: () => smartPlugs, id: p => p.id, create: () => openAddSmartPlugModal(true), edit: id => openEditSmartPlugModal(id, true)},
    camera: {section: 'devices', modal: 'camera-modal', name: 'camera-name', title: 'Camera', add: 'Add camera', load: () => loadCameras(), records: () => cameras, id: p => p.id, create: () => openAddCameraModal(true), edit: id => openEditCameraModal(id, true)},
    target: {section: 'devices', modal: 'ingestkey-modal', name: 'ingestkey-label', title: 'Slicer print target', add: 'Add slicer print target', load: () => loadIngestKeys(), records: () => ingestKeys, id: p => p.id, create: () => openAddIngestKeyModal(true), edit: id => openEditIngestKeyModal(id, true)},
};

function settingsEditorFromHash(hash) {
    const match = /^#\/settings\/(printer|plug|camera|target)\/(new|[1-9][0-9]*)\/?$/.exec(hash);
    return match ? {kind: match[1], id: match[2]} : null;
}

function settingsSectionFromHash(hash) {
    const editor = settingsEditorFromHash(hash);
    if (editor) return SETTINGS_EDITORS[editor.kind].section;
    const match = /^#\/settings(?:\/([^/?]+))?\/?$/.exec(hash);
    if (!match) return null;
    return SETTINGS_SECTIONS.includes(match[1]) ? match[1] : 'printers';
}

function openSettings() {
    const editor = settingsEditorFromHash(location.hash);
    if (editor) {
        location.hash = '#/settings/' + SETTINGS_EDITORS[editor.kind].section;
        return;
    }
    if (settingsPageActive) return reloadSettingsPage();
    location.hash = '#/settings/printers';
}

function openSettingsEditor(kind, id) {
    location.hash = `#/settings/${kind}/${id}`;
}

function setSettingsBreadcrumb(editor, loading = false) {
    const crumb = document.getElementById('settings-breadcrumb');
    if (!editor) {
        crumb.innerHTML = '<a href="#/">Dashboard</a><span aria-hidden="true">›</span><span aria-current="page">Settings</span>';
        return;
    }
    const config = SETTINGS_EDITORS[editor.kind];
    const sectionName = config.section === 'printers' ? 'Printers' : 'Plugs & Cameras';
    const name = editor.id === 'new' ? config.add : loading ? config.title : document.getElementById(config.name).value || config.title;
    crumb.innerHTML = `<a href="#/settings/printers">Settings</a><span aria-hidden="true">›</span><a href="#/settings/${config.section}">${sectionName}</a><span aria-hidden="true">›</span><span aria-current="page"></span>`;
    crumb.lastElementChild.textContent = name;
}

async function loadSettingsEditor(editor, request) {
    const config = SETTINGS_EDITORS[editor.kind];
    const status = document.getElementById('settings-load-status');
    status.textContent = 'Loading settings…';
    try {
        // Printer assignments and existing record lists are also needed by direct links.
        await fetchPrinters();
        if (request !== settingsPageRequest) return;
        if (editor.kind !== 'printer') await config.load();
        if (request !== settingsPageRequest) return;
        if (editor.id !== 'new' && !config.records().some(p => String(config.id(p)) === editor.id)) throw Error('missing');
        if (editor.id === 'new') config.create(); else await config.edit(Number(editor.id));
        if (request !== settingsPageRequest) return;
        if (editor.kind === 'printer') {
            const printer = printers.find(p => String(p.config.id) === editor.id);
            await loadPrinterEventOverrides(printer?.config, () => request === settingsPageRequest);
            if (request !== settingsPageRequest) return;
        }
        document.getElementById(config.modal).hidden = false;
        document.getElementById('settings-editor').hidden = false;
        status.textContent = '';
        setSettingsBreadcrumb(editor);
        syncSettingsSegments();
        document.getElementById(config.name).focus({preventScroll: true});
    } catch (error) {
        if (request !== settingsPageRequest) return;
        status.textContent = 'Unable to load this item. Return to its settings list and try again.';
        document.getElementById('settings-retry').hidden = false;
    }
}

const settingsSaveFlashes = new WeakMap();

function settingsSaveButton(event) {
    // Capture the submitter before awaiting; currentTarget is cleared after dispatch.
    const target = event?.currentTarget;
    const button = event?.submitter || (target?.tagName === 'BUTTON' ? target : target?.querySelector('button[type="submit"]'));
    const previous = button && settingsSaveFlashes.get(button);
    if (previous) {
        clearTimeout(previous.timer);
        button.innerHTML = previous.html;
        settingsSaveFlashes.delete(button);
    }
    return button;
}

function settingsPageSaved(button) {
    if (!button) return;
    const previous = settingsSaveFlashes.get(button);
    if (previous) clearTimeout(previous.timer);
    const flash = {html: previous ? previous.html : button.innerHTML};
    settingsSaveFlashes.set(button, flash);
    button.textContent = 'Saved ✓';
    flash.timer = setTimeout(() => {
        if (settingsSaveFlashes.get(button) !== flash) return;
        button.innerHTML = flash.html;
        settingsSaveFlashes.delete(button);
    }, 1600);
}

async function reloadSettingsPage() {
    const editor = settingsEditorFromHash(location.hash);
    if (editor) {
        document.getElementById('settings-retry').hidden = true;
        return loadSettingsEditor(editor, ++settingsPageRequest);
    }
    const request = ++settingsPageRequest;
    const panels = document.getElementById('settings-panels');
    const status = document.getElementById('settings-load-status');
    const retry = document.getElementById('settings-retry');
    panels.hidden = true;
    retry.hidden = true;
    status.textContent = 'Loading settings…';
    try {
        await Promise.all([loadSettingsForm(() => request === settingsPageRequest && settingsPageActive), fetchPrinters()]);
        if (request !== settingsPageRequest || !settingsPageActive) return;
        renderSettingsPrinterList();
        status.textContent = '';
        panels.hidden = false;
    } catch (error) {
        if (request !== settingsPageRequest || !settingsPageActive) return;
        status.textContent = 'Failed to load settings. Your saved configuration has not been changed.';
        retry.hidden = false;
    }
}

function routeSettingsPage() {
    const editor = settingsEditorFromHash(location.hash);
    const wasEditor = settingsEditorRouteActive;
    settingsEditorRouteActive = !!editor;
    const section = settingsSectionFromHash(location.hash);
    const wasActive = settingsPageActive;
    settingsPageActive = section !== null;
    closeModal();
    document.getElementById('settings-editor').hidden = true;
    Object.values(SETTINGS_EDITORS).forEach(config => { document.getElementById(config.modal).hidden = true; });
    document.getElementById('settings-retry').hidden = true;
    setSettingsBreadcrumb(editor, true);
    document.getElementById('dashboard').hidden = settingsPageActive;
    document.getElementById('settings-page').hidden = !settingsPageActive;
    setDashboardCameraRequestsPaused(settingsPageActive);
    if (!settingsPageActive) {
        settingsPageRequest++;
        if (wasActive) window.scrollTo(0, dashboardScrollBeforeSettings);
        return;
    }
    if (!wasActive) {
        dashboardScrollBeforeSettings = window.scrollY;
        // Leave native fullscreen/zoom modes before opening a normal settings page.
        closeCameraFocus();
        closePrinterZoom();
    }
    document.querySelectorAll('[data-settings-panel]').forEach(panel => {
        panel.hidden = panel.dataset.settingsPanel !== section;
    });
    document.querySelectorAll('[data-settings-tab]').forEach(link => {
        const active = link.dataset.settingsTab === section;
        link.classList.toggle('active', active);
        if (active) {
            link.setAttribute('aria-current', 'page');
            document.getElementById('settings-heading').textContent = link.textContent;
        } else link.removeAttribute('aria-current');
    });
    window.scrollTo(0, 0);
    document.getElementById('settings-heading').focus({preventScroll: true});
    // Switching tabs preserves edits in the existing forms; only entering or
    // returning from a saved edit dialog reloads their server values.
    if (editor) {
        document.getElementById('settings-panels').hidden = true;
        loadSettingsEditor(editor, ++settingsPageRequest);
    } else if (!wasActive || wasEditor) reloadSettingsPage();
}

function syncSettingsSegments() {
    document.querySelectorAll('[data-settings-select]').forEach(button => {
        const active = document.getElementById(button.dataset.settingsSelect).value === button.dataset.value;
        button.classList.toggle('active', active);
        button.setAttribute('aria-pressed', String(active));
    });
}

function enhanceSettingsControls() {
    // Keep Test connection next to the connection fields, with Save/Cancel below.
    const testButton = document.getElementById('test-btn');
    testButton.classList.add('settings-wide');
    document.getElementById('test-result').after(testButton);

    for (const id of ['printer-type', 'plug-mode']) {
        const select = document.getElementById(id);
        const group = document.createElement('div');
        group.className = 'settings-segments';
        group.setAttribute('role', 'group');
        group.setAttribute('aria-label', id === 'printer-type' ? 'Type' : 'Connection');
        for (const option of select.options) {
            const button = document.createElement('button');
            button.type = 'button';
            button.className = 'btn';
            button.textContent = option.textContent;
            button.dataset.settingsSelect = id;
            button.dataset.value = option.value;
            button.addEventListener('click', () => {
                select.value = option.value;
                select.dispatchEvent(new Event('change', {bubbles: true}));
                syncSettingsSegments();
            });
            group.appendChild(button);
        }
        select.hidden = true;
        select.after(group);
    }
    document.querySelectorAll('#settings-page input[type="checkbox"]').forEach(input => {
        input.setAttribute('role', 'switch');
        const row = input.closest('.form-group');
        if (row) row.classList.add('settings-switch-row');
    });
}

window.addEventListener('hashchange', routeSettingsPage);
enhanceSettingsControls();
routeSettingsPage();


function settingsEditorSaved(kind, id, button, originalRoute) {
    // A slow save must not change a different editor opened in the meantime.
    if (location.hash !== originalRoute) return false;
    const fields = {printer:'printer-id',plug:'plug-id',camera:'camera-id',target:'ingestkey-id'};
    document.getElementById(fields[kind]).value = id;
    // Replace /new without triggering a route reload or losing the visible form.
    if (settingsEditorFromHash(location.hash)?.id === 'new') history.replaceState(null, '', `#/settings/${kind}/${id}`);
    setSettingsBreadcrumb({kind, id:String(id)});
    settingsPageSaved(button);
    return true;
}
