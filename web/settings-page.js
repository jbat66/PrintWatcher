// Settings navigation only: existing forms and API handlers stay in app.js.
const SETTINGS_SECTIONS = ['printers', 'devices', 'general', 'notifications', 'integrations', 'account'];
let settingsPageActive = false;
let settingsPageRequest = 0;
let dashboardScrollBeforeSettings = 0;

function settingsSectionFromHash(hash) {
    const match = /^#\/settings(?:\/([^/?]+))?\/?$/.exec(hash);
    if (!match) return null;
    return SETTINGS_SECTIONS.includes(match[1]) ? match[1] : 'printers';
}

function openSettings() {
    if (settingsPageActive) return reloadSettingsPage();
    location.hash = '#/settings/printers';
}

function settingsPageSaved() {
    document.getElementById('settings-save-status').textContent = 'Saved.';
}

async function reloadSettingsPage() {
    const request = ++settingsPageRequest;
    const panels = document.getElementById('settings-panels');
    const status = document.getElementById('settings-load-status');
    const retry = document.getElementById('settings-retry');
    panels.hidden = true;
    retry.hidden = true;
    status.textContent = 'Loading settings…';
    document.getElementById('settings-save-status').textContent = '';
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
    const section = settingsSectionFromHash(location.hash);
    const wasActive = settingsPageActive;
    settingsPageActive = section !== null;
    closeModal();
    document.getElementById('dashboard').hidden = settingsPageActive;
    document.getElementById('settings-page').hidden = !settingsPageActive;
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
    document.getElementById('settings-save-status').textContent = '';
    window.scrollTo(0, 0);
    document.getElementById('settings-heading').focus({preventScroll: true});
    // Switching tabs preserves edits in the existing forms; only entering or
    // returning from a saved edit dialog reloads their server values.
    if (!wasActive) reloadSettingsPage();
}

window.addEventListener('hashchange', routeSettingsPage);
routeSettingsPage();
