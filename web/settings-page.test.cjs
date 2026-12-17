const {test} = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const source = fs.readFileSync(__dirname + '/settings-page.js', 'utf8');
const settle = () => new Promise(resolve => setImmediate(resolve));

function settings(hash = '#/') {
    const nodes = new Map();
    const node = id => {
        if (!nodes.has(id)) nodes.set(id, {hidden: true, textContent: '', focus() {}, attributes: {},
            setAttribute(k, v) { this.attributes[k] = v; }, removeAttribute(k) { delete this.attributes[k]; },
            classList: {toggle() {}}});
        return nodes.get(id);
    };
    const names = ['printers', 'devices', 'general', 'notifications', 'integrations', 'account'];
    const links = names.map(name => Object.assign(node('link-' + name), {dataset: {settingsTab: name}, textContent: name}));
    const panels = names.map(name => Object.assign(node('panel-' + name), {dataset: {settingsPanel: name}}));
    const listeners = {}, scrolls = [];
    let loads = 0, closes = 0;
    const ctx = {location: {hash}, document: {getElementById: node, querySelectorAll: selector => selector.includes('panel') ? panels : links},
        window: {scrollY: 120, scrollTo(...args) { scrolls.push(args); }, addEventListener(name, fn) { listeners[name] = fn; }},
        closeModal() { closes++; }, closeCameraFocus() {}, closePrinterZoom() {},
        loadSettingsForm: async () => { loads++; }, fetchPrinters: async () => {}, renderSettingsPrinterList() {}};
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
    const groups = {printers: ['settings-printer-list'], devices: ['settings-smartplug-list', 'settings-camera-list', 'settings-ingestkey-list'],
        general: ['setting-snapshot-interval', 'setting-hide-unreachable-printers', 'setting-debug-logging'], notifications: ['setting-pushover-user-key', 'setting-notify-checkpoint2-percent'],
        integrations: ['setting-mqtt-broker-url', 'setting-status-api-key'], account: ['current-password', 'settings-user-list', 'import-file']};
    for (const [group, fields] of Object.entries(groups)) {
        const panel = html.split(`data-settings-panel="${group}"`)[1].split('</section>')[0];
        for (const field of fields) assert(panel.includes(`id="${field}"`), field);
    }
});
