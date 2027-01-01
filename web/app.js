let printers = [];
let pollCounter = 0;
let prevPrinterIDs = [];
let eventSource = null;
let statusCache = {};

// State → card border / idle-message styling and default text, keyed once
// instead of re-hand-written at every call site (render, incremental update).
const STATE_META = {
    error:        {cardClass: 'card-error', msgClass: 'msg-error', defaultMsg: 'Printer reported an error'},
    attention:    {cardClass: 'card-attention', msgClass: 'msg-attention', defaultMsg: 'Printer needs attention'},
    offline:      {cardClass: 'card-offline', msgClass: 'msg-offline', defaultMsg: 'Unable to reach printer'},
    disconnected: {cardClass: 'card-disconnected', msgClass: 'msg-disconnected', defaultMsg: 'Printer disconnected', ignoreDetail: true},
    busy:         {cardClass: 'card-busy', msgClass: 'msg-busy', defaultMsg: 'Printer busy', ignoreDetail: true},
};

function stateCardClass(state) {
    return `printer-card ${STATE_META[state] ? STATE_META[state].cardClass : ''}`;
}

function stateIdleMsgClass(state) {
    return STATE_META[state] ? `idle-message ${STATE_META[state].msgClass}` : 'idle-message';
}

function stateIdleMsgText(state, detailMsg) {
    const meta = STATE_META[state];
    if (!meta) return 'Ready for next job';
    return meta.ignoreDetail ? meta.defaultMsg : (detailMsg || meta.defaultMsg);
}

// Failed-request helpers. checkOk alerts the server's own error (or
// fallback) for a non-2xx response and returns whether resp was ok;
// netFail is the catch-all for a request that never got a response.
async function checkOk(resp, fallback) {
    if (resp.ok) return true;
    const data = await resp.json().catch(() => ({}));
    alert(data.error || fallback);
    return false;
}

function netFail(fallback) {
    alert(`${fallback} (network error)`);
}

// localStorage throws in Safari private browsing and when storage is
// blocked/full - a preference must never take the dashboard down with it.
function lsGet(key) {
    try { return localStorage.getItem(key); } catch (e) { return null; }
}

function lsSet(key, value) {
    try { localStorage.setItem(key, value); } catch (e) {}
}

// SSE connection

let sseRetryDelay = 2000;

// EventSource retries on its own for network drops, but a non-2xx or
// wrong-content-type response (expired session, proxy error page) closes it
// for good. Find out why, then either go sign in again or retry with backoff.
async function recoverSSE() {
    try {
        const resp = await fetch('/api/printers', {redirect: 'manual'});
        if (resp.status === 401 || resp.type === 'opaqueredirect') {
            location.href = '/login';
            return;
        }
    } catch (e) {}
    setTimeout(connectSSE, sseRetryDelay);
    sseRetryDelay = Math.min(sseRetryDelay * 2, 30000);
}

function connectSSE() {
    if (eventSource) eventSource.close();

    eventSource = new EventSource('/api/events');

    eventSource.addEventListener('init', (e) => {
        printers = JSON.parse(e.data);
        printers.forEach(p => { if (p.status) statusCache[p.config.id] = p.status; });
        printersSig = JSON.stringify(printers.map(p => ({...p, status: null})));
        prevPrinterIDs = [];
        updateDashboard();
        loadIngestJobs();
        showConnectionBanner(false);
        sseRetryDelay = 2000;
    });

    eventSource.addEventListener('status', (e) => {
        const msg = JSON.parse(e.data);
        applyStatusUpdate(msg.printer_id, msg.status);
        showConnectionBanner(false);
        sseRetryDelay = 2000;
    });

    eventSource.addEventListener('refresh', () => {
        fetchPrinters();
        loadIngestJobs();
    });

    eventSource.addEventListener('error', (e) => {
        console.warn(`[sse] connection error at ${new Date().toISOString()}, readyState=${eventSource.readyState}`, e);
        showConnectionBanner(true);
        if (eventSource.readyState === EventSource.CLOSED) recoverSSE();
    });
}

// Applies a fresh PrinterStatus to printers[]/statusCache and patches the
// card - shared by the SSE 'status' listener and any action (print/pause/
// cancel/resume) whose own response already carries the post-repoll status,
// so those don't need to wait on a separate, unordered SSE round-trip to
// reflect what just happened.
function applyStatusUpdate(printerId, status) {
    // An action's own response can arrive after a newer SSE update - applying
    // it would roll the card back (e.g. flip to "Printing" after a pause).
    const cur = statusCache[printerId];
    if (cur && cur.last_updated && status.last_updated && Date.parse(status.last_updated) < Date.parse(cur.last_updated)) return;
    statusCache[printerId] = status;
    const printer = printers.find(p => p.config.id === printerId);
    if (printer) {
        const wasVisible = isPrinterCardVisible(printer);
        printer.status = status;
        observePrinterAlert(printer);
        if (wasVisible !== isPrinterCardVisible(printer)) {
            updateDashboard();
            return;
        }
        const card = document.querySelector(`[data-printer-id="${printerId}"]`);
        if (card) updateCard(card, printer);
    }
    updatePowerControls();
    refreshCameraFocus();
    refreshPrinterZoom();
    refreshDiagnostics();
    refreshLiveCameras();
    renderBrowserAlerts();
}

function showConnectionBanner(show) {
    const banner = document.getElementById('connection-banner');
    if (banner) banner.style.display = show ? 'flex' : 'none';
}

function updatePowerControls() {
    const hasPower = printers?.some(p => p.config.enabled !== false && p.status?.power?.length > 0);
    document.getElementById('power-controls').style.display = hasPower ? 'inline-flex' : 'none';
}

// Power control

async function startReprint(btn) {
    const printerId = btn.dataset.printer;
    const origin = btn.dataset.origin;
    const path = btn.dataset.path;
    try {
        const resp = await fetch(`/api/printers/${printerId}/print`, {
            method: 'POST',
            headers: {'Content-Type': 'application/json'},
            body: JSON.stringify({origin, path}),
        });
        const data = await resp.json().catch(() => ({}));
        if (resp.ok) {
            if (data.status) applyStatusUpdate(parseInt(printerId), data.status);
        } else {
            alert(data.error || 'Failed to start print.');
        }
    } catch (e) { netFail('Failed to start print.'); }
}

// File manager - replaces the old per-card "Recent files" dropdown. Same
// row look (thumbnail, print-history status badge), but every file, and
// reachable regardless of printer state.
let fileManagerPrinterId = null;

async function openFileManager(printerId) {
    fileManagerPrinterId = printerId;
    document.getElementById('filemanager-modal-title').textContent = `Files — ${esc(printerName(printerId))}`;
    document.getElementById('filemanager-modal').classList.add('active');
    await loadFileManagerFiles(printerId);
}

function refreshFileManagerIfShowing(printerId) {
    if (fileManagerPrinterId === printerId && document.getElementById('filemanager-modal').classList.contains('active')) {
        loadFileManagerFiles(printerId);
    }
}

let fileManagerReq = 0;

async function loadFileManagerFiles(printerId) {
    const list = document.getElementById('filemanager-list');
    const req = ++fileManagerReq; // a slower earlier response must not overwrite a newer one
    list.innerHTML = '<div class="settings-empty">Loading…</div>';
    try {
        const resp = await fetch(`/api/printers/${printerId}/recent?all=1`);
        const files = await resp.json();
        if (req !== fileManagerReq) return;
        if (!resp.ok) {
            list.innerHTML = `<div class="settings-empty">${esc((files && files.error) || 'Failed to load files.')}</div>`;
            return;
        }
        if (!files || !files.length) {
            list.innerHTML = '<div class="settings-empty">No files found.</div>';
            return;
        }
        list.innerHTML = files.map(f => {
            // Every file gets a thumbnail attempt now, not just ones PrusaLink
            // already renders a live thumb for (f.thumbnail_path) - cached
            // .gcode thumbnails have nothing to show there but still resolve
            // via the cache. Files with genuinely nothing still 404 and hide
            // via onerror, same as before.
            const thumb = `<img class="recent-thumb lazy-thumb" data-src="/api/file-thumbnail/${printerId}?path=${encodeURIComponent(f.path)}&uploaded_at=${f.uploaded_at}${f.thumbnail_path ? '&thumb=' + encodeURIComponent(f.thumbnail_path) : ''}" alt="" onerror="this.style.display='none'">`;
            const toolsHTML = f.tools && f.tools.length > 0 ? ` &middot; <span class="recent-tools">${toolsJoin(f.tools)}</span>` : '';
            let status = 'New';
            let statusClass = 'recent-status-new';
            if (f.success_count > 0 && f.last_success !== false) {
                status = `${f.success_count}x printed`;
                statusClass = 'recent-status-success';
            } else if (f.last_success === false) {
                status = 'Failed';
                statusClass = 'recent-status-failed';
            }
            const canDownload = printers.find(p => p.config.id === printerId)?.config.type !== 'elegoo-cc2';
            const btnLabel = f.success_count > 0 ? '&#8634; Reprint' : '<span class="icon-play"></span> Print';
            return `<div class="recent-item">
                ${thumb}
                <div class="recent-item-info">
                    <span class="recent-name" title="${esc(f.file_name)}">${esc(f.file_name)}</span>
                    <span class="recent-meta"><span class="${statusClass}">${status}</span> &middot; ${formatDate(f.uploaded_at)}${toolsHTML}</span>
                </div>
                <div class="recent-actions">
                    <button class="btn btn-sm btn-reprint" data-printer="${printerId}" data-origin="${esc(f.origin)}" data-path="${esc(f.path)}" onclick="confirmAction(this, () => startReprint(this))" title="Print">${btnLabel}</button>
                    ${canDownload ? `<a class="btn btn-sm" href="/api/printers/${printerId}/download?origin=${encodeURIComponent(f.origin)}&path=${encodeURIComponent(f.path)}&filename=${encodeURIComponent(f.file_name)}" title="Download">&#8595; Download</a>` : ''}
                    <button class="btn btn-sm btn-danger" data-printer="${printerId}" data-origin="${esc(f.origin)}" data-path="${esc(f.path)}" onclick="confirmAction(this, () => deleteManagedFile(this))">Delete</button>
                </div>
            </div>`;
        }).join('');
        observeLazyThumbs(list, fileManagerThumbObserver);
    } catch (e) {
        list.innerHTML = '<div class="settings-empty">Failed to load files.</div>';
    }
}

// Loads thumbnails only as they scroll into view, instead of firing every
// row's thumbnail request the instant a modal opens - matters once a list
// has more than a handful of entries. root is the list's own scroll
// container (not the viewport/null), since both File Manager and History
// scroll internally within a fixed-height modal - each needs its own
// observer instance since IntersectionObserver's root is fixed at
// construction time.
function makeLazyThumbObserver(rootId) {
    const observer = new IntersectionObserver(entries => {
        for (const entry of entries) {
            if (!entry.isIntersecting) continue;
            const img = entry.target;
            img.src = img.dataset.src;
            observer.unobserve(img);
        }
    }, {root: document.getElementById(rootId), rootMargin: '200px'});
    return observer;
}
const fileManagerThumbObserver = makeLazyThumbObserver('filemanager-list');
const historyThumbObserver = makeLazyThumbObserver('history-list');

function observeLazyThumbs(container, observer) {
    container.querySelectorAll('.lazy-thumb').forEach(img => observer.observe(img));
}

// PrusaLink raw API debug view - every raw endpoint response, refreshed by
// plain polling while the modal's open (no standing state to push via SSE
// for a view nobody has open most of the time).
let prusalinkDebugTimer = null;
const PRUSALINK_DEBUG_POLL_MS = 5000;

async function openPrusalinkDebug(printerId) {
    document.getElementById('prusalink-debug-modal-title').textContent = `Raw API — ${esc(printerName(printerId))}`;
    document.getElementById('prusalink-debug-modal').classList.add('active');
    await loadPrusalinkDebug(printerId);
    if (prusalinkDebugTimer) clearInterval(prusalinkDebugTimer);
    prusalinkDebugTimer = setInterval(() => loadPrusalinkDebug(printerId), PRUSALINK_DEBUG_POLL_MS);
}

function stopPrusalinkDebugPoll() {
    if (prusalinkDebugTimer) {
        clearInterval(prusalinkDebugTimer);
        prusalinkDebugTimer = null;
    }
}

async function loadPrusalinkDebug(printerId) {
    const body = document.getElementById('prusalink-debug-body');
    try {
        const resp = await fetch(`/api/printers/${printerId}/debug`);
        if (!resp.ok) {
            body.innerHTML = `<div class="settings-empty">${esc((await resp.json().catch(() => ({}))).error || 'Failed to load.')}</div>`;
            return;
        }
        const dump = await resp.json();
        body.innerHTML = Object.keys(dump).sort().map(key => `
            <div class="prusalink-debug-section">
                <h3>${esc(key)}</h3>
                <pre>${esc(JSON.stringify(dump[key], null, 2))}</pre>
            </div>`).join('');
    } catch (e) {
        body.innerHTML = '<div class="settings-empty">Failed to load.</div>';
    }
}

// Print history - separate from the file manager (that's what's on the
// printer now; this is what's ever been printed, one row per completed job).
let historyPrinterId = null;
let historyPage = 0;
let historyHasMore = false;
let historyReq = 0;
const HISTORY_PAGE_SIZE = 20;

async function openPrintHistory(printerId) {
    historyPrinterId = printerId;
    historyPage = 0;
    document.getElementById('history-modal-title').textContent = `History — ${esc(printerName(printerId))}`;
    document.getElementById('history-modal').classList.add('active');
    loadHistorySummaryLine(printerId);
    await loadHistoryPage();
}

async function loadHistorySummaryLine(printerId) {
    const line = document.getElementById('history-summary-line');
    line.textContent = '';
    try {
        const resp = await fetch(`/api/printers/${printerId}/history`);
        if (!resp.ok) return;
        const summary = await resp.json();
        if (historyPrinterId !== printerId) return;
        if (!summary || summary.count === 0) return;
        line.textContent = `${summary.total_hours.toFixed(1)}h printed · ${summary.success_rate}% success`;
    } catch (e) {}
}

async function deleteHistoryEntry(printerId, entryId, button) {
    button.disabled = true;
    try {
        const response = await fetch(`/api/printers/${printerId}/history/${entryId}`, {method: 'DELETE'});
        if (!await checkOk(response, 'Failed to delete history entry.')) return;
        if (historyPrinterId !== printerId) return;
        await loadHistoryPage();
        if (historyPrinterId === printerId) await loadHistorySummaryLine(printerId);
    } catch (error) { netFail('Failed to delete history entry.'); }
    finally { button.disabled = false; }
}

function historyPrevPage() {
    if (historyPage === 0) return;
    historyPage--;
    loadHistoryPage();
}

function historyNextPage() {
    if (!historyHasMore) return;
    historyPage++;
    loadHistoryPage();
}

async function loadHistoryPage() {
    const list = document.getElementById('history-list');
    const prevBtn = document.getElementById('history-prev');
    const nextBtn = document.getElementById('history-next');
    const label = document.getElementById('history-page-label');
    list.innerHTML = '<div class="settings-empty">Loading…</div>';
    prevBtn.disabled = true;
    nextBtn.disabled = true;
    const req = ++historyReq; // latest request wins
    try {
        const offset = historyPage * HISTORY_PAGE_SIZE;
        const resp = await fetch(`/api/printers/${historyPrinterId}/history/list?limit=${HISTORY_PAGE_SIZE}&offset=${offset}`);
        const data = await resp.json();
        if (req !== historyReq) return;
        const entries = data.entries || [];
        if (!entries.length && historyPage > 0) {
            historyPage--;
            return loadHistoryPage();
        }
        if (!entries.length) {
            list.innerHTML = `<div class="settings-empty">${historyPage === 0 ? 'No print history yet.' : 'No more entries.'}</div>`;
        } else {
            list.innerHTML = entries.map(historyRowHTML).join('');
            observeLazyThumbs(list, historyThumbObserver);
        }
        historyHasMore = !!data.has_more;
        label.textContent = `Page ${historyPage + 1}`;
        prevBtn.disabled = historyPage === 0;
        nextBtn.disabled = !historyHasMore;
    } catch (e) {
        list.innerHTML = '<div class="settings-empty">Failed to load history.</div>';
    }
}

// toolsJoin renders "{material} (T{n})" pairs, comma-separated - shared by
// History (always shown, even for a single tool) and File Manager (only
// shown for 2+ tools, gated by the caller).
function toolsJoin(tools) {
    return tools.map(t => `${esc(t.material)} (T${t.tool_index + 1})`).join(', ');
}

function historyRowHTML(h) {
    let status = 'Completed';
    let statusClass = 'recent-status-success';
    if (h.result === 'failed') {
        status = 'Failed';
        statusClass = 'recent-status-failed';
    } else if (h.result === 'cancelled') {
        status = 'Cancelled';
        statusClass = 'recent-status-cancelled';
    }

    const filament = h.filament_used_g
        ? (h.filament_cost ? `${h.filament_used_g.toFixed(0)}g ($${h.filament_cost.toFixed(2)})` : `${h.filament_used_g.toFixed(0)}g`)
        : '';
    const durationStr = formatDuration(h.duration_secs);
    const estStr = h.estimated_secs ? ` <span class="history-est">(est. ${formatDuration(h.estimated_secs)})</span>` : '';

    // Material always reads "{material} (T{n})" whether it's a single-tool
    // or multi-tool print - h.tools (only present for 2+ tools) just adds
    // more of the same pairing, not a different format.
    const tools = (h.tools && h.tools.length) ? h.tools : (h.material ? [{material: h.material, tool_index: h.tool_index}] : []);
    const materialStr = tools.length ? toolsJoin(tools) : '';

    const details = [
        materialStr ? `Material: ${materialStr}` : '',
        h.layer_height_mm ? `Layer: ${h.layer_height_mm}mm` : '',
        h.fill_density ? `Fill: ${esc(h.fill_density)}` : '',
        filament ? `Filament: ${filament}` : '',
        h.tool_changes ? `${h.tool_changes} tool changes` : '',
    ].filter(Boolean).join(' - ');

    // Own copy, stored directly on this history row - looked up by the
    // row's own id alone, independent of whatever's still on the printer.
    // Omitted entirely when has_thumbnail is false (no MetadataDownloader
    // support, the file had no embedded thumbnail, or this row predates
    // the thumbnail column).
    const thumb = h.has_thumbnail ? `<img class="recent-thumb lazy-thumb" data-src="/api/history-thumbnail/${h.id}" alt="" onerror="this.style.display='none'">` : '';

    return `<div class="recent-item history-item">
        ${thumb}
        <div class="recent-item-info">
            <span class="recent-name" title="${esc(h.filename)}">${esc(h.filename)}</span>
            <span class="recent-meta"><span class="${statusClass}">${status}</span> - ${formatHistoryDate(h.completed_at)} - Duration: ${durationStr}${estStr}</span>
            ${details ? `<span class="recent-meta">${details}</span>` : ''}
        </div>
        <button class="btn btn-sm btn-danger history-delete" title="Delete this PrintWatcher history entry only; keeps the file on the printer" aria-label="Delete history entry: ${esc(h.filename)}" onclick="confirmAction(this, () => deleteHistoryEntry(${h.printer_id},${h.id},this))">Delete</button>
    </div>`;
}

function formatHistoryDate(isoStr) {
    if (!isoStr) return '';
    const d = new Date(isoStr);
    return d.toLocaleDateString(undefined, {year: 'numeric', month: 'short', day: 'numeric'});
}

function formatDuration(secs) {
    if (!secs) return '0m';
    const h = Math.floor(secs / 3600);
    const m = Math.round((secs % 3600) / 60);
    return h > 0 ? `${h}h${m}m` : `${m}m`;
}

async function deleteManagedFile(btn) {
    const printerId = btn.dataset.printer;
    const origin = btn.dataset.origin;
    const path = btn.dataset.path;
    try {
        const resp = await fetch(`/api/printers/${printerId}/recent?origin=${encodeURIComponent(origin)}&path=${encodeURIComponent(path)}`, {
            method: 'DELETE',
        });
        if (await checkOk(resp, 'Failed to delete file.')) loadFileManagerFiles(printerId);
    } catch (e) { netFail('Failed to delete file.'); }
}

function totalWatts(power) {
    if (!power || !power.length) return 0;
    return power.reduce((sum, p) => sum + (p.watts || 0), 0);
}

function formatDate(unixTs) {
    if (!unixTs) return '';
    const d = new Date(unixTs * 1000);
    const now = new Date();
    const diff = now - d;
    if (diff < 86400000) return 'today';
    if (diff < 172800000) return 'yesterday';
    if (diff < 604800000) return `${Math.floor(diff / 86400000)}d ago`;
    return d.toLocaleDateString();
}

// Print control

async function controlPrint(printerId, action) {
    try {
        const resp = await fetch(`/api/printers/${printerId}/control`, {
            method: 'POST',
            headers: {'Content-Type': 'application/json'},
            body: JSON.stringify({action}),
        });
        const data = await resp.json().catch(() => ({}));
        if (resp.ok) {
            if (data.status) applyStatusUpdate(printerId, data.status);
        } else {
            alert(data.error || 'Print command failed.');
        }
    } catch (e) { netFail('Print command failed.'); }
}

// Power control

async function setPower(printerId, action, plugId) {
    try {
        const resp = await fetch(`/api/printers/${printerId}/power`, {
            method: 'POST',
            headers: {'Content-Type': 'application/json'},
            body: JSON.stringify({action, plug_id: plugId}),
        });
        if (!resp.ok) {
            const data = await resp.json().catch(() => ({}));
            alert(data.error || 'Failed to change power state.');
        }
    } catch (e) {
        alert('Failed to change power state.');
    }
}

async function bulkPower(action) {
    try {
        const resp = await fetch('/api/printers/power', {
            method: 'POST',
            headers: {'Content-Type': 'application/json'},
            body: JSON.stringify({action}),
        });
        await checkOk(resp, 'Failed to change power state.');
    } catch (e) { netFail('Failed to change power state.'); }
}

function dashboardCamerasArePaused() {
    return typeof dashboardCameraRequestsPaused === 'function' && dashboardCameraRequestsPaused();
}

function refreshSnapshots() {
    if (dashboardCamerasArePaused()) return;
    pollCounter++;
    document.querySelectorAll('.webcam-img').forEach(img => {
        const id = img.closest('[data-printer-id]')?.dataset.printerId;
        if (!id) return;
        const mode = getWebcamMode(parseInt(id));
        if (mode === 'live') return; // Frame watchdog owns live recovery.
        // A hidden (errored) img only gets retried when a real camera is
        // assigned - a camera-less printer's img has nothing to reconnect
        // to, it's just sitting there permanently failed by design. Plate
        // mode is the exception: thumbnail availability can change the
        // moment a print starts regardless of camera assignment, so it's
        // always worth retrying.
        if (mode === 'plate' || img.style.display !== 'none' || img.dataset.hasCamera === 'true') {
            img.src = mode === 'plate' ? `/api/thumbnail/${id}?t=${pollCounter}` : `/api/snapshot/${id}?t=${pollCounter}`;
        }
    });
    // The print-thumbnail fallback (see webcamError()) is a one-shot attempt
    // that can lose the race against PrusaLink exposing the thumbnail ref
    // moments after a print starts - retry it here too, same as the webcam
    // img above, as long as it's still sitting in its failed (hidden) state.
    // Reassigning .src re-fires the onload/onerror handlers webcamError()
    // already attached to this element, no need to re-set them. Skipped
    // entirely for plate mode - the main img above already retries the
    // thumbnail directly, this fallback element never gets shown there.
    document.querySelectorAll('.thumb-beside img').forEach(img => {
        const id = img.closest('[data-printer-id]')?.dataset.printerId;
        if (id) img.src = `/api/thumbnail/${id}?t=${pollCounter}`;
    });
    document.querySelectorAll('.webcam-print-thumb').forEach(thumb => {
        const placeholder = thumb.closest('.webcam-placeholder');
        const printerId = thumb.closest('[data-printer-id]')?.dataset.printerId;
        if (!printerId || getWebcamMode(parseInt(printerId)) === 'plate') return;
        if (placeholder && placeholder.style.display !== 'none' && thumb.style.display === 'none') {
            thumb.src = `/api/thumbnail/${printerId}?t=${pollCounter}`;
        }
    });
}

// Webcam mode - snapshot/live/plate, client-side only (localStorage),
// same as the previous snapshot/live toggle just extended to a third
// option. Buttons live under the image rather than on it (see
// renderPrinterCard) so a full card re-render on click is simplest and
// correct - it naturally handles LIVE being disabled, the corner
// thumb-beside box appearing/disappearing for plate mode, etc, all through
// the same render path the regular poll tick already uses.

function getWebcamMode(printerId) {
    const mode = lsGet(`webcam-mode-${printerId}`);
    return mode === 'snapshot' || mode === 'live' ? mode : 'plate';
}

function setWebcamMode(printerId, mode) {
    if (focusedPrinterID === printerId && mode !== 'live') closeCameraFocus();
    lsSet(`webcam-mode-${printerId}`, mode);
    const printer = printers.find(p => p.config.id === printerId);
    const card = document.querySelector(`[data-printer-id="${printerId}"]`);
    if (!printer || !card) return;
    card.outerHTML = renderPrinterCard(printer);
    renderIngestBanners();
    refreshCameraFocus();
    refreshPrinterZoom();
    refreshDiagnostics();
    refreshLiveCameras();
    renderBrowserAlerts();
}

function webcamError(img, isPrinting, tryThumb, hasCamera, mode) {
    if (dashboardCamerasArePaused()) return;
    const container = img.parentElement;
    img.style.display = 'none';
    container.querySelector('.webcam-placeholder').style.display = 'flex';

    const text = container.querySelector('.webcam-placeholder-text');
    if (mode === 'plate') {
        // Plate mode only ever attempts the thumbnail - nothing left to
        // fall back to if that itself fails. This only fires when tryThumb
        // was already true (idle or printing - see camAttempt), so the two
        // real cases are "idle, nothing's ever been loaded" and the rarer
        // "printing, but this file has no embedded thumbnail". Never
        // collapses - keeps the box at its normal size instead of the
        // layout jumping around every time the current job/thumbnail
        // changes.
        text.textContent = isPrinting ? 'No plate thumbnail available' : 'No job running';
        text.style.display = 'block';
        container.classList.remove('webcam-collapsed');
        return;
    }

    // No camera assigned - fall back to the print thumbnail (current job, or
    // last loaded file) rather than collapsing the space immediately, but
    // only when idle/printing - a decorative plate render doesn't belong
    // next to an error/attention/offline card, it just competes with the
    // actual message for space. Only collapse (when idle) once the
    // thumbnail also fails to load. Collapsing the container (not the
    // mode-button row below it) keeps SNAP/LIVE/PLATE always reachable
    // regardless of whether the current attempt succeeded.
    //
    // A printer WITH an assigned camera never auto-collapses on failure,
    // even when idle - the "Camera unreachable" text is a real diagnostic
    // signal about hardware you deliberately configured, not a decorative
    // fallback, and collapsing right after showing it made it effectively
    // unseeable outside of active prints.
    const thumb = container.querySelector('.webcam-print-thumb');
    const card = container.closest('[data-printer-id]');
    const printerId = card?.dataset.printerId;
    if (tryThumb && printerId) {
        thumb.onload = () => {
            thumb.style.display = 'block';
            text.style.display = 'none';
            container.classList.remove('webcam-collapsed');
            // The corner thumb-beside box (printer-stats) shows the same
            // plate render this fallback just filled the main webcam slot
            // with - would otherwise duplicate it whenever an assigned
            // camera goes unreachable mid-print.
            const beside = card?.querySelector('.thumb-beside');
            if (beside) beside.style.display = 'none';
        };
        thumb.onerror = () => {
            thumb.style.display = 'none';
            text.style.display = 'block';
            if (!isPrinting && !hasCamera) container.classList.add('webcam-collapsed');
        };
        thumb.src = `/api/thumbnail/${printerId}?t=${pollCounter}`;
    } else if (!isPrinting && !hasCamera) {
        container.classList.add('webcam-collapsed');
    }
}

// Reverses webcamError()'s fallback state when a retried camera load
// actually succeeds - fires on every successful load, including the normal
// non-error case, where it's a harmless no-op (everything's already in the
// state it's setting).
function webcamRecovered(img) {
    if (dashboardCamerasArePaused()) return;
    // A failed request hides this image. Restoring only the placeholder leaves
    // a recovered stream invisible in both the card and enlarged view.
    img.style.display = '';
    const container = img.parentElement;
    const id=Number(container.closest('[data-printer-id]')?.dataset?.printerId);
    if(id&&getWebcamMode(id)!=='plate')cameraRestartRecovered(id);
    container.querySelector('.webcam-placeholder').style.display = 'none';
    container.classList.remove('webcam-collapsed');
    const beside = container.closest('[data-printer-id]')?.querySelector('.thumb-beside');
    if (beside) beside.style.display = '';
}

function webcamSrc(printerId, mode) {
    if (mode === 'plate') return `/api/thumbnail/${printerId}?t=${pollCounter}`;
    if (mode === 'live') return `/api/webcam/${printerId}`;
    return `/api/snapshot/${printerId}?t=${pollCounter}`;
}

// Fetch full printer list
let fetchPrintersReq = 0;
let printersSig = '';

async function fetchPrinters() {
    const req = ++fetchPrintersReq;
    try {
        const resp = await fetch('/api/printers');
        if (!resp.ok) return;
        const data = await resp.json();
        if (req !== fetchPrintersReq) return; // a newer fetch superseded this one
        printers = data;
        // Rebuild the cards only when their static data changed. A forced
        // rebuild on every call (SSE 'refresh' fires on any plug/camera/
        // settings change) restarts every webcam stream for nothing; live
        // status travels separately via SSE, so it's excluded from the compare.
        const sig = JSON.stringify(printers.map(p => ({...p, status: null})));
        if (sig !== printersSig) {
            printersSig = sig;
            prevPrinterIDs = [];
        }
        updateDashboard();
    } catch (e) {}
}

function updateDashboard() {
    syncPrinterAlerts();
    const list = document.getElementById('printer-list');
    const visiblePrinters = (printers || []).filter(isPrinterCardVisible);

    if (visiblePrinters.length === 0) {
        const waitingForReachable = printers.some(p => p.config.enabled !== false);
        updatePowerControls();
        list.innerHTML = `
            <div class="empty-state">
                <h2>${waitingForReachable ? 'No reachable printers' : printers.length ? 'All printers are hidden' : 'No printers configured'}</h2>
                <p>${waitingForReachable ? 'Printer cards will return automatically when their connections recover.' : printers.length ? 'Open settings to show a printer again.' : 'Open settings to add your first printer.'}</p>
                <button class="btn btn-primary" onclick="openSettings()">Open settings</button>
            </div>`;
        prevPrinterIDs = [];
        refreshCameraFocus();
        refreshPrinterZoom();
        refreshDiagnostics();
        refreshLiveCameras();
        renderBrowserAlerts();
        refreshCameraRestartButtons();
        return;
    }

    updatePowerControls();

    const currentIDs = visiblePrinters.map(p => `${p.config.id}:${p.has_camera}:${p.has_snapshot_live}:${p.config.maintenance}`);
    const structureChanged = JSON.stringify(currentIDs) !== JSON.stringify(prevPrinterIDs);

    if (structureChanged) {
        list.innerHTML = visiblePrinters.map(p => renderPrinterCard(p)).join('');
        prevPrinterIDs = currentIDs;
        renderIngestBanners();
    }
    refreshCameraFocus();
    refreshPrinterZoom();
    refreshDiagnostics();
    refreshLiveCameras();
    renderBrowserAlerts();
    refreshCameraRestartButtons();
}

function isPrinterCardVisible(printer) {
    if (printer.config.enabled === false) return false;
    const state = printer.status?.state || 'offline';
    return !hidePrinterWhenUnreachable || !['offline', 'disconnected'].includes(state);
}

function printerHideButton(id) {
    return `<button class="btn btn-sm btn-hide" title="Hide printer and stop polling; restore it in Settings" onclick="event.stopPropagation();hidePrinter(${id},this)">Hide</button>`;
}

async function hidePrinter(id, button) {
    button.disabled = true;
    try {
        const response = await fetch(`/api/printers/${id}/hide`, {method: 'POST'});
        if (!await checkOk(response, 'Failed to hide printer.')) return;
        const printer = printers.find(p => p.config.id === id);
        if (printer) printer.config.enabled = false;
        updateDashboard();
        await fetchPrinters();
    } catch (e) { netFail('Failed to hide printer.'); }
    finally { button.disabled = false; }
}

function renderMaintenanceCard(printer) {
    const cfg = printer.config;
    return `
        <div class="printer-card card-maintenance" data-printer-id="${cfg.id}" data-state="maintenance">
            <div class="printer-header">
                <span class="printer-name">${esc(cfg.name)}</span>
                <span class="printer-state state-maintenance">Maintenance</span>
                ${printerHideButton(cfg.id)}
                ${printerZoomButton(cfg.id)}
                <span data-camera-restart="${cfg.id}" hidden></span>
                ${printerDiagnosticsControls(cfg.id)}
            </div>
            <div class="printer-body">
                <div class="idle-message" data-field="idle-msg">In maintenance — polling paused</div>
            </div>
        </div>`;
}

// View preference belongs to this browser/device, not the shared server settings.
let dashboardView = lsGet('printwatcher-dashboard-view') === 'compact' ? 'compact' : 'normal';

function syncDashboardView() {
    const compact = dashboardView === 'compact';
    document.getElementById('printer-list').classList.toggle('compact-printer-list', compact);
    const button = document.getElementById('dashboard-view');
    button.textContent = compact ? 'Normal view' : 'Compact view';
    button.setAttribute('aria-pressed', String(compact));
    button.title = compact ? 'Switch to normal dashboard' : 'Switch to compact dashboard';
}

function toggleDashboardView() {
    closeCameraFocus();
    closePrinterZoom();
    dashboardView = dashboardView === 'compact' ? 'normal' : 'compact';
    lsSet('printwatcher-dashboard-view', dashboardView);
    prevPrinterIDs = [];
    syncDashboardView();
    updateDashboard();
}

function renderCompactPrinterCard(printer) {
    const cfg = printer.config, status = printer.status;
    if (cfg.enabled === false) return '';
    const state = cfg.maintenance ? 'maintenance' : status?.state || 'offline';
    const job = ['printing', 'paused'].includes(state) ? status?.job : null;
    const label = state === 'disconnected' ? 'Disconnected' : state.charAt(0).toUpperCase() + state.slice(1);
    const progress = Math.max(0, Math.min(100, Math.round(job?.progress || 0)));
    const change = job?.filament_change_in;
    const filament = Number.isFinite(change) && change >= 0 ? `<div class="compact-filament">Filament change: ${change === 0 ? '0m' : formatTime(change)} · ${computeETA(change, true)}</div>` : '';
    return `<article class="${stateCardClass(state)} compact-printer-card" data-printer-id="${cfg.id}" data-state="${state}">
        <div class="compact-header"><span class="compact-printer-identity"><span class="printer-name">${esc(cfg.name)}</span>${printerHideButton(cfg.id)}</span><span class="printer-state state-${state}">${esc(label)}</span></div>
        ${job ? `<div class="compact-readings"><div class="stat-box stat-box-remaining"><div class="stat-label">Remaining</div><div class="compact-time">${formatTime(job.remaining_secs)}</div></div><div class="stat-box"><div class="stat-label">ETA</div><div class="compact-eta">${computeETA(job.remaining_secs)}</div></div></div>
        ${filament}<div class="compact-progress"><div class="progress-bar" role="progressbar" aria-label="Print progress" aria-valuemin="0" aria-valuemax="100" aria-valuenow="${progress}"><div class="progress-fill" style="width:${progress}%"></div></div><span>${progress}%</span></div>` : `<div class="compact-idle">${esc(cfg.maintenance ? 'In maintenance — polling paused' : stateIdleMsgText(state, status?.state_message || ''))}</div>`}
        <div class="compact-actions"><span class="printer-alert" data-alert-printer="${cfg.id}"></span></div>
    </article>`;
}

function renderPrinterCard(printer) {
    if (typeof dashboardView !== 'undefined' && dashboardView === 'compact') return renderCompactPrinterCard(printer);
    const cameraRequestsActive = !dashboardCamerasArePaused();
    const cfg = printer.config;
    if (cfg.enabled === false) return '';
    if (cfg.maintenance) return renderMaintenanceCard(printer);
    const status = printer.status;
    const state = status ? status.state : 'offline';
    const stateClass = `state-${state}`;
    let stateLabel;
    if (state === 'error' && status && status.state_message) {
        stateLabel = `Error: ${status.state_message}`;
    } else if (state === 'disconnected') {
        stateLabel = 'Printer disconnected';
    } else {
        stateLabel = state.charAt(0).toUpperCase() + state.slice(1);
    }
    // !! coerces to a real boolean - status.job is an object, and && returns
    // the last truthy operand rather than true, which broke the onerror
    // attribute string built below (${isPrinting} interpolated an object as
    // literal "[object Object]", invalid JS, silently killing the handler).
    const isPrinting = !!((state === 'printing' || state === 'paused') && status && status.job);
    // A print-thumbnail fallback only makes sense on idle/printing (a
    // decorative plate render doesn't belong on an error/attention/offline/
    // disconnected card - see webcamError()).
    const tryThumb = state === 'idle' || isPrinting;
    // Live streaming needs either a plugin-reported webcam stream URL or an
    // assigned camera (snapshot-only plugins like PrusaLink report no
    // webcam URL of their own).
    const hasCamera = printer.has_camera || printer.has_snapshot_live;
    const supportsLive = printer.has_webcam || hasCamera;
    let wcMode = getWebcamMode(cfg.id);
    if (wcMode === 'live' && !supportsLive) wcMode = 'snapshot';
    const isPlate = wcMode === 'plate';
    // An assigned camera is a separate device, independent of the
    // printer's own connectivity - still worth attempting even when the
    // printer itself is offline. Without one, this column's own
    // print-thumbnail fallback (see webcamError()) is what fills the camera
    // spot on idle/printing - only skip the attempt entirely (collapse up
    // front) when there's no camera assigned *and* the state wouldn't show
    // a thumbnail anyway. Plate mode never attempts the camera at all, so
    // it's gated on tryThumb alone.
    const camAttempt = isPlate ? tryThumb : (tryThumb || hasCamera);
    const cardClass = stateCardClass(state);
    // hideWebcamWhenUnreachable only kicks in for a genuinely unreachable
    // printer - not a blanket hide for every card regardless of state.
    const sectionHidden = hideWebcamWhenUnreachable && (state === 'offline' || state === 'disconnected');

    let powerHTML = '';
    if (status && status.power && status.power.length > 0) {
        const isBusy = state === 'printing' || state === 'paused' || state === 'busy';
        const singlePlug = status.power.length === 1;
        powerHTML = status.power.map(ps => {
            const onClass = ps.on ? 'power-btn-active power-on' : '';
            const offClass = !ps.on ? 'power-btn-active power-off' : '';
            const isPrinterPlug = singlePlug || (ps.label && ps.label.toLowerCase().includes('printer'));
            const autoTitle = autoOffTooltip(ps.source);
            const offDisabled = isBusy && isPrinterPlug ? 'disabled title="Cannot turn off printer while printing"' : (autoTitle ? `title="${esc(autoTitle)}"` : '');
            const onTitle = autoTitle ? ` title="${esc(autoTitle)}"` : '';
            const label = esc(plugLabel(ps));
            return `<span class="power-btn-group" data-field="power" data-plug-id="${esc(ps.id)}"><button class="power-toggle-btn ${onClass}" onclick="event.stopPropagation();setPower(${cfg.id},'on',this.closest('[data-plug-id]').dataset.plugId)"${onTitle}>${label}&#9889; On</button><button class="power-toggle-btn ${offClass}" onclick="event.stopPropagation();setPower(${cfg.id},'off',this.closest('[data-plug-id]').dataset.plugId)" ${offDisabled}>Off</button></span>`;
        }).join('');
    }

    let controlHTML = '';
    if (state === 'printing') {
        controlHTML = `<span class="print-controls" data-field="print-controls"><button class="btn btn-sm" onclick="event.stopPropagation();confirmAction(this, () => controlPrint(${cfg.id},'pause'))">&#10074;&#10074; Pause</button><button class="btn btn-sm btn-danger" onclick="event.stopPropagation();confirmAction(this, () => controlPrint(${cfg.id},'cancel'))"><span class="icon-stop"></span> Cancel</button></span>`;
    } else if (state === 'paused') {
        controlHTML = `<span class="print-controls" data-field="print-controls"><button class="btn btn-sm btn-primary" onclick="event.stopPropagation();confirmAction(this, () => controlPrint(${cfg.id},'resume'))"><span class="icon-play"></span> Resume</button><button class="btn btn-sm btn-danger" onclick="event.stopPropagation();confirmAction(this, () => controlPrint(${cfg.id},'cancel'))"><span class="icon-stop"></span> Cancel</button></span>`;
    }

    const filesHTML = `<button class="btn btn-sm btn-files" onclick="event.stopPropagation();openFileManager(${cfg.id})">Files</button>`;
    const historyHTML = `<button class="btn btn-sm btn-history" onclick="event.stopPropagation();openPrintHistory(${cfg.id})">History</button>`;

    return `
        <div class="${cardClass}" data-printer-id="${cfg.id}" data-state="${state}">
            <div class="printer-header">
                <span class="printer-name">${esc(cfg.name)}</span>
                ${cfg.model && !cfg.hide_model ? `<span class="printer-model">${esc(cfg.model)}</span>` : ''}
                <span class="printer-state ${stateClass}" data-field="state">${esc(stateLabel)}</span>
                ${powerHTML}
                ${controlHTML}
                ${filesHTML}
                ${historyHTML}
                ${printerHideButton(cfg.id)}
                ${printerZoomButton(cfg.id)}
                <span data-camera-restart="${cfg.id}" hidden></span>
                <span class="printer-alert" data-alert-printer="${cfg.id}"></span>
                ${printerDiagnosticsControls(cfg.id)}
            </div>
            <div class="printer-body">
                ${sectionHidden ? '' : `
                <div class="webcam-wrapper${focusedPrinterID === cfg.id ? ' camera-focused' : ''}">
                    <div class="webcam-container ${camAttempt ? (isPlate || isPrinting || hasCamera ? '' : 'webcam-idle') : 'webcam-collapsed'}">
                        <img class="webcam-img" onclick="toggleCameraFocus(${cfg.id})" onkeydown="cameraFocusKey(event,${cfg.id})" tabindex="${wcMode === 'live' ? 0 : -1}" role="${wcMode === 'live' ? 'button' : 'img'}" aria-label="${wcMode === 'live' ? 'Expand live camera; click or tap to toggle' : 'Webcam'}" data-has-camera="${!!hasCamera}" data-live="${wcMode === 'live' && camAttempt}" ${cameraRequestsActive && camAttempt && wcMode !== 'live' ? `src="${webcamSrc(cfg.id, wcMode)}"` : ''} alt="Webcam" onerror="webcamError(this,${isPrinting},${tryThumb},${!!hasCamera},'${wcMode}')" onload="webcamRecovered(this)">
                        <div class="webcam-placeholder" style="display:none">
                            <img class="webcam-print-thumb" style="display:none" alt="">
                            <span class="webcam-placeholder-text" data-field="webcam-placeholder-text">${(state === 'offline' && !hasCamera) ? 'No camera' : 'Camera Unreachable'}</span>
                        </div>
                        <span class="camera-reconnecting" hidden>Reconnecting camera…</span>
                        <div class="camera-remaining-overlay">Remaining: <span data-camera-overlay-remaining>${cameraRemaining(printer)}</span></div>
                    </div>
                    <div class="camera-focus-caption">
                        <span class="camera-focus-label" title="Time Remaining for ${esc(cfg.name)}">Time Remaining for ${esc(cfg.name)}</span>
                        <strong data-camera-remaining>${cameraRemaining(printer)}</strong>
                        <div class="camera-focus-actions">
                            <button class="btn btn-sm" onclick="closeCameraFocus()">Return to dashboard</button>
                            <span class="printer-alert" data-alert-printer="${cfg.id}"></span>
                        </div>
                    </div>
                    <div class="webcam-mode-row">
                        <button class="webcam-mode-btn ${isPlate ? 'active' : ''}" ${!tryThumb ? 'disabled' : ''} onclick="event.stopPropagation();setWebcamMode(${cfg.id},'plate')">PLATE</button>
                        <button class="webcam-mode-btn ${wcMode === 'snapshot' ? 'active' : ''}" onclick="event.stopPropagation();setWebcamMode(${cfg.id},'snapshot')">SNAP</button>
                        <button class="webcam-mode-btn ${wcMode === 'live' ? 'active' : ''}" ${!supportsLive ? 'disabled' : ''} onclick="event.stopPropagation();setWebcamMode(${cfg.id},'live')">LIVE</button>
                    </div>
                </div>`}
                <div class="printer-stats">
                    ${isPrinting ? renderPrintingStats(cfg, status, !sectionHidden && !isPlate && supportsLive) : renderIdleStats(status, state)}
                </div>
            </div>
        </div>`;
}

function renderPrintingStats(cfg, status, hasRealCam) {
    const cameraRequestsActive = !dashboardCamerasArePaused();
    const job = status.job;
    const progress = Math.round(job.progress || 0);
    const elapsed = formatTime(job.elapsed_secs);
    const remaining = jobTimeReading(job, false);
    const eta = jobTimeReading(job, true);
    const temps = status.temps;

    const tempCells = [];
    tempCells.push(`<div class="stat-box stat-box-reading"><div class="stat-label">Hotend</div><div class="stat-value" data-field="hotend">${temperatureReading(temps.hotend_actual, `${Math.round(temps.hotend_target)}°C`)}</div></div>`);
    tempCells.push(`<div class="stat-box stat-box-reading"><div class="stat-label">Bed</div><div class="stat-value" data-field="bed">${temperatureReading(temps.bed_actual, `${Math.round(temps.bed_target)}°C`)}</div></div>`);
    if (temps.has_chamber) {
        tempCells.push(`<div class="stat-box stat-box-reading"><div class="stat-label">Chamber</div><div class="stat-value" data-field="chamber">${temperatureReading(temps.chamber_actual, `${temps.chamber_target > 0 ? Math.round(temps.chamber_target) + '°C' : 'off'}`)}</div></div>`);
    }

    let layerCell = '';
    if (job.total_layers > 0) {
        layerCell = `<div class="stat-box"><div class="stat-label">Layer</div><div class="stat-value" data-field="layer">${job.current_layer} <span class="stat-unit">/ ${job.total_layers}</span></div></div>`;
    }

    if (totalWatts(status.power) > 0) {
        tempCells.push(`<div class="stat-box"><div class="stat-label">Power</div><div class="stat-value" data-field="watts">${Math.round(totalWatts(status.power))}<span class="stat-unit">W</span></div></div>`);
    }

    return `
        <div class="file-and-thumb">
            <div class="file-and-progress">
                <div class="print-filename" data-field="filename" title="${esc(job.file_name)}">${esc(job.file_name)}</div>
                <div>
                    <div class="progress-row">
                        <span class="progress-label">Progress</span>
                        <span class="progress-value" data-field="progress-text">${progress}%</span>
                    </div>
                    <div class="progress-bar">
                        <div class="progress-fill" data-field="progress-bar" style="width: ${progress}%"></div>
                    </div>
                </div>
            </div>
            ${hasRealCam ? `<div class="thumb-beside">
                <img ${cameraRequestsActive ? `src="/api/thumbnail/${cfg.id}?t=${pollCounter}"` : ''} alt="" onload="this.parentElement.style.display='flex'" onerror="this.parentElement.style.display='none'">
            </div>` : ''}
        </div>
        <div class="stat-rows">
            <div class="stat-grid stat-grid-auto">
                <div class="stat-box stat-box-reading"><div class="stat-label">Elapsed</div><div class="stat-value" data-field="elapsed">${elapsed}</div></div>
                <div class="stat-box stat-box-reading stat-box-remaining"><div class="stat-label">Remaining</div><div class="stat-value" data-field="remaining">${remaining}</div></div>
                <div class="stat-box stat-box-reading"><div class="stat-label">ETA</div><div class="stat-value" data-field="eta">${eta}</div></div>
                ${layerCell}
            </div>
            <div class="stat-grid stat-grid-auto">${tempCells.join('')}</div>
        </div>`;
}

function renderIdleStats(status, state) {
    const temps = status ? status.temps : null;
    const detailMsg = status && status.state_message ? status.state_message : '';
    const stateMsg = stateIdleMsgText(state, detailMsg);

    let tempsHTML = '';
    if (temps && state !== 'offline' && state !== 'disconnected') {
        const cells = [];
        cells.push(`<div class="stat-box stat-box-reading"><div class="stat-label">Hotend</div><div class="stat-value" data-field="hotend">${temperatureReading(temps.hotend_actual, `${temps.hotend_target > 0 ? Math.round(temps.hotend_target) + '°C' : 'off'}`)}</div></div>`);
        cells.push(`<div class="stat-box stat-box-reading"><div class="stat-label">Bed</div><div class="stat-value" data-field="bed">${temperatureReading(temps.bed_actual, `${temps.bed_target > 0 ? Math.round(temps.bed_target) + '°C' : 'off'}`)}</div></div>`);
        if (temps.has_chamber) {
            cells.push(`<div class="stat-box stat-box-reading"><div class="stat-label">Chamber</div><div class="stat-value" data-field="chamber">${temperatureReading(temps.chamber_actual, `${temps.chamber_target > 0 ? Math.round(temps.chamber_target) + '°C' : 'off'}`)}</div></div>`);
        }
        if (totalWatts(status.power) > 0) {
            cells.push(`<div class="stat-box"><div class="stat-label">Power</div><div class="stat-value" data-field="watts">${Math.round(totalWatts(status.power))}<span class="stat-unit">W</span></div></div>`);
        }
        tempsHTML = `<div class="stat-grid stat-grid-auto">${cells.join('')}</div>`;
    }

    if (state === 'disconnected') {
        return '';
    }

    return `<div class="${stateIdleMsgClass(state)}" data-field="idle-msg">${esc(stateMsg)}</div>${tempsHTML}`;
}

function updateCard(card, printer) {
    if (typeof dashboardView !== 'undefined' && dashboardView === 'compact') {
        card.outerHTML = renderCompactPrinterCard(printer);
        return;
    }
    const cfg = printer.config;
    const status = printer.status;
    const state = status ? status.state : 'offline';
    const prevState = card.dataset.state;
    // !! coerces to a real boolean - status.job is an object, and && returns
    // the last truthy operand rather than true, which broke the onerror
    // attribute string built below (${isPrinting} interpolated an object as
    // literal "[object Object]", invalid JS, silently killing the handler).
    const isPrinting = !!((state === 'printing' || state === 'paused') && status && status.job);
    const wasPrinting = (prevState === 'printing' || prevState === 'paused');

    const wasDown = prevState === 'offline' || prevState === 'disconnected';
    const isDown = state === 'offline' || state === 'disconnected';

    const hadPower = !!card.querySelector('[data-field="power"]');
    const hasPower = status && status.power && status.power.length > 0;

    // Whether the webcam-failure fallback tries a print thumbnail is baked
    // into the onerror handler at render time (see renderPrinterCard) - it
    // needs a full re-render whenever that eligibility flips, or a stale
    // thumbnail attempt from a prior idle/printing state keeps firing (e.g.
    // idle -> error still showing the old thumbnail instead of the error
    // placeholder).
    const wasThumbEligible = prevState === 'idle' || wasPrinting;
    const isThumbEligible = state === 'idle' || isPrinting;

    // An assigned camera's camAttempt is always true regardless of
    // printer state (see renderPrinterCard), so the offline/online boundary
    // never actually changes anything about its webcam element - forcing a
    // full rebuild here would only tear down and reconnect an already-fine
    // camera feed, showing a blank gap while it reloads for no reason.
    // Camera-less printers still need it, to toggle the collapsed
    // placeholder and its "No camera"/"Camera unreachable" text. That
    // optimization only holds when hideWebcamWhenUnreachable is off though -
    // with it on, the whole section's presence depends on this exact
    // boundary even for a camera-equipped printer.
    const downTransitionNeedsRebuild = (wasDown !== isDown) && (!printer.has_camera || hideWebcamWhenUnreachable);

    // Pause/Resume swaps controlHTML's button set (Pause/Cancel <->
    // Resume/Cancel), but isPrinting is true for both printing and paused -
    // that transition alone wouldn't otherwise cross any of the rebuild
    // triggers above, leaving stale buttons after a pause or resume.
    const pausedChanged = (prevState === 'paused') !== (state === 'paused');

    if ((isPrinting && !wasPrinting) || (!isPrinting && wasPrinting) || pausedChanged || downTransitionNeedsRebuild || (hasPower && !hadPower) || (wasThumbEligible !== isThumbEligible)) {
        card.outerHTML = renderPrinterCard(printer);
        renderIngestBanners();
        return;
    }

    card.dataset.state = state;

    // Update card border class on state change
    if (prevState !== state) {
        card.className = stateCardClass(state);
        const idleMsg = card.querySelector('[data-field="idle-msg"]');
        if (idleMsg) {
            const detailMsg = status && status.state_message ? status.state_message : '';
            idleMsg.className = stateIdleMsgClass(state);
            idleMsg.textContent = stateIdleMsgText(state, detailMsg);
        }
        setText(card, 'webcam-placeholder-text', (state === 'offline' && !printer.has_camera && !printer.has_snapshot_live) ? 'No camera' : 'Camera Unreachable');
    }

    const stateEl = card.querySelector('[data-field="state"]');
    if (stateEl) {
        let stateLabel;
        if (state === 'error' && status && status.state_message) {
            stateLabel = `Error: ${status.state_message}`;
        } else if (state === 'disconnected') {
            stateLabel = 'Printer disconnected';
        } else {
            stateLabel = state.charAt(0).toUpperCase() + state.slice(1);
        }
        stateEl.textContent = stateLabel;
        stateEl.className = `printer-state state-${state}`;
    }

    // Update power buttons
    if (status && status.power && status.power.length > 0) {
        const isBusy = state === 'printing' || state === 'paused' || state === 'busy';
        const singlePlug = status.power.length === 1;
        status.power.forEach(ps => {
            // Same physical plug can appear more than once (e.g. auto-detected
            // by a plugin AND separately assigned as a direct smart plug) --
            // both share the same data-plug-id, so update every match.
            const groups = card.querySelectorAll(`[data-field="power"][data-plug-id="${ps.id}"]`);
            const isPrinterPlug = singlePlug || (ps.label && ps.label.toLowerCase().includes('printer'));
            const label = plugLabel(ps);
            const autoTitle = autoOffTooltip(ps.source);
            groups.forEach(group => {
                const btns = group.querySelectorAll('.power-toggle-btn');
                if (btns[0]) {
                    btns[0].className = `power-toggle-btn ${ps.on ? 'power-btn-active power-on' : ''}`;
                    btns[0].textContent = `${label}⚡ On`;
                    btns[0].title = autoTitle;
                }
                if (btns[1]) {
                    btns[1].className = `power-toggle-btn ${!ps.on ? 'power-btn-active power-off' : ''}`;
                    btns[1].disabled = isBusy && isPrinterPlug;
                    btns[1].title = isBusy && isPrinterPlug ? 'Cannot turn off printer while printing' : autoTitle;
                }
            });
        });
    }

    if (isPrinting && status.job) {
        const job = status.job;
        const progress = Math.round(job.progress || 0);
        const temps = status.temps;

        setText(card, 'filename', job.file_name);
        setText(card, 'progress-text', `${progress}%`);
        const bar = card.querySelector('[data-field="progress-bar"]');
        if (bar) bar.style.width = `${progress}%`;
        setText(card, 'elapsed', formatTime(job.elapsed_secs));
        setJobTimeReading(card, 'remaining', job, false);
        setJobTimeReading(card, 'eta', job, true);
        setTemperature(card, 'hotend', temps.hotend_actual, `${Math.round(temps.hotend_target)}°C`);
        setTemperature(card, 'bed', temps.bed_actual, `${Math.round(temps.bed_target)}°C`);
        if (temps.has_chamber) {
            setTemperature(card, 'chamber', temps.chamber_actual, `${temps.chamber_target > 0 ? Math.round(temps.chamber_target) + '°C' : 'off'}`);
        }
        if (job.total_layers > 0) {
            setStatValue(card, 'layer', job.current_layer, `/ ${job.total_layers}`);
        }
        if (totalWatts(status.power) > 0) {
            setStatValue(card, 'watts', Math.round(totalWatts(status.power)), 'W');
        }
    } else if (status && status.temps) {
        const temps = status.temps;
        setTemperature(card, 'hotend', temps.hotend_actual, `${temps.hotend_target > 0 ? Math.round(temps.hotend_target) + '°C' : 'off'}`);
        setTemperature(card, 'bed', temps.bed_actual, `${temps.bed_target > 0 ? Math.round(temps.bed_target) + '°C' : 'off'}`);
        if (temps.has_chamber) {
            setTemperature(card, 'chamber', temps.chamber_actual, `${temps.chamber_target > 0 ? Math.round(temps.chamber_target) + '°C' : 'off'}`);
        }
        if (totalWatts(status.power) > 0) {
            setStatValue(card, 'watts', Math.round(totalWatts(status.power)), 'W');
        }
    }
}

function setText(card, field, value) {
    const el = card.querySelector(`[data-field="${field}"]`);
    if (el) el.textContent = value;
}

// Convert the unrounded sensor value, rounding each display independently.
function temperatureReading(celsius, target) {
    return `${Math.round(celsius)}<span class="stat-unit">&deg;C</span> <span class="stat-fahrenheit">(${Math.round(celsius * 9 / 5 + 32)}&deg;F)</span><span class="stat-unit"> / ${target}</span>`;
}

function setTemperature(card, field, celsius, target) {
    const el = card.querySelector(`[data-field="${field}"]`);
    if (el) el.innerHTML = temperatureReading(celsius, target);
}

function setStatValue(card, field, main, unit) {
    const el = card.querySelector(`[data-field="${field}"]`);
    if (!el) return;
    el.textContent = '';
    el.appendChild(document.createTextNode(main));
    const span = document.createElement('span');
    span.className = 'stat-unit';
    span.textContent = unit;
    el.appendChild(span);
}

// Settings modal with printer management

const NOTIFY_TYPES = ['start', 'complete', 'failed', 'error', 'checkpoint1', 'checkpoint2'];
const PUSHOVER_SOUNDS = ['pushover', 'bike', 'bugle', 'cashregister', 'classical', 'cosmic', 'falling', 'gamelan',
    'incoming', 'intermission', 'magic', 'mechanical', 'pianobar', 'siren', 'spacealarm', 'tugboat', 'alien',
    'climb', 'persistent', 'echo', 'updown', 'vibrate', 'none'];

// Per-type placeholder/hint text for the Customize panel. 'start' is the
// only type that defaults to a thumbnail-only image (see poller.go's
// sendNotification) - everything else defaults to camera-with-fallback.
const NOTIFY_CUSTOMIZE = {
    start:       {titlePh: 'Print started', messagePh: '{printer}: {file}', hint: 'Placeholders: {printer} {file}', imageDefault: 'Default (thumbnail)'},
    complete:    {titlePh: 'Print complete', messagePh: '{printer}: {file} ({material}, {filament_g}g) - {duration}', hint: 'Placeholders: {printer} {file} {material} {filament_g} {duration}', imageDefault: 'Default (camera, fallback to thumbnail)'},
    failed:      {titlePh: 'Print failed', messagePh: '{printer}: {file} ({material}, {filament_g}g) - {duration}', hint: 'Placeholders: {printer} {file} {material} {filament_g} {duration}', imageDefault: 'Default (camera, fallback to thumbnail)'},
    error:       {titlePh: '{printer}: error', messagePh: '{message}', hint: 'Placeholders: {printer} {message}', imageDefault: 'Default (camera, fallback to thumbnail)'},
    checkpoint1: {titlePh: 'Print checkpoint', messagePh: '{printer}: {file} reached {percent}%', hint: 'Placeholders: {printer} {file} {percent}', imageDefault: 'Default (camera, fallback to thumbnail)'},
    checkpoint2: {titlePh: 'Print checkpoint', messagePh: '{printer}: {file} reached {percent}%', hint: 'Placeholders: {printer} {file} {percent}', imageDefault: 'Default (camera, fallback to thumbnail)'},
};

function notifySoundOptionsHTML() {
    return '<option value="">App default</option>' +
        PUSHOVER_SOUNDS.map(s => `<option value="${s}">${s}</option>`).join('');
}

function notifyCustomizeHTML(t) {
    const c = NOTIFY_CUSTOMIZE[t];
    return `
        <details class="settings-customize">
            <summary>Customize</summary>
            <div class="form-group">
                <label for="setting-notify-${t}-title">Title</label>
                <input type="text" id="setting-notify-${t}-title" placeholder="${esc(c.titlePh)}">
            </div>
            <div class="form-group">
                <label for="setting-notify-${t}-message">Message</label>
                <input type="text" id="setting-notify-${t}-message" placeholder="${esc(c.messagePh)}">
            </div>
            <div class="form-hint">${esc(c.hint)}</div>
            <div class="form-group">
                <label for="setting-notify-${t}-sound">Sound</label>
                <select id="setting-notify-${t}-sound">${notifySoundOptionsHTML()}</select>
            </div>
            <div class="form-group">
                <label for="setting-notify-${t}-image">Image</label>
                <select id="setting-notify-${t}-image">
                    <option value="">${esc(c.imageDefault)}</option>
                    <option value="camera">Camera (fallback to thumbnail)</option>
                    <option value="thumbnail">Thumbnail only</option>
                    <option value="none">None</option>
                </select>
            </div>
            ${t.startsWith('checkpoint') ? `<div class="form-group">
                <label for="setting-notify-${t}-delay">Delay (seconds)</label>
                <input type="number" id="setting-notify-${t}-delay" min="0" max="86400" step="1" value="0">
                <div class="form-hint">The image is captured after the delay. Enter 0 to send immediately.</div>
            </div>` : ''}
            <div class="form-group">
                <label style="display:flex;align-items:center;gap:0.5rem;font-weight:normal">
                    <input type="checkbox" role="switch" id="setting-notify-${t}-high-priority" style="width:auto">
                    High priority
                </label>
            </div>
        </details>`;
}

document.querySelectorAll('.notify-customize').forEach(el => {
    el.innerHTML = notifyCustomizeHTML(el.dataset.type);
});

function loadSettingsForm(isCurrent = () => true) {
    return fetch('/api/settings').then(r => { if (!r.ok) throw new Error(r.status); return r.json(); }).then(settings => {
        if (!isCurrent()) return;
        document.getElementById('setting-snapshot-interval').value = settings.snapshot_interval || '10';
        document.getElementById('setting-hide-webcam').checked = settings.hide_webcam_when_unreachable === '1';
        document.getElementById('setting-hide-unreachable-printers').checked = settings.hide_printer_when_unreachable === '1';
        document.getElementById('setting-poll-interval').value = settings.poll_interval || '';
        document.getElementById('setting-history-retention').value = settings.history_retention_days || '';
        document.getElementById('setting-print-control-timeout').value = settings.print_control_timeout_secs || '15';
        document.getElementById('setting-prusalink-ping-interval').value = settings.prusalink_ping_interval || '';
        document.getElementById('setting-auto-off-idle').value = settings.auto_off_idle_minutes || '';
        document.getElementById('setting-auto-off-cooldown').value = settings.auto_off_cooldown_temp || '40';
        document.getElementById('setting-thermal-max-bed').value = settings.thermal_max_bed_temp || '';
        document.getElementById('setting-thermal-max-extruder').value = settings.thermal_max_extruder_temp || '';
        document.getElementById('setting-debug-logging').checked = settings.debug_logging === '1';
        document.getElementById('setting-pushover-user-key').value = settings.pushover_user_key || '';
        document.getElementById('setting-pushover-app-token').value = settings.pushover_app_token || '';
        const mqttURL = settings.mqtt_broker_url || '';
        document.getElementById('setting-mqtt-tls').checked = mqttURL.startsWith('ssl://');
        document.getElementById('setting-mqtt-broker-url').value = mqttURL.replace(/^(tcp|ssl):\/\//, '');
        document.getElementById('setting-mqtt-username').value = settings.mqtt_username || '';
        document.getElementById('setting-mqtt-password').value = settings.mqtt_password || '';
        document.getElementById('setting-mqtt-publish-enabled').checked = settings.mqtt_publish_enabled === '1';
        document.getElementById('setting-mqtt-publish-topic').value = settings.mqtt_publish_topic || '';
        document.getElementById('setting-status-api-key').value = settings.status_api_key || '';
        document.getElementById('setting-notify-start').checked = settings.notify_on_start === '1';
        document.getElementById('setting-notify-complete').checked = settings.notify_on_complete === '1';
        document.getElementById('setting-notify-failed').checked = settings.notify_on_failed === '1';
        document.getElementById('setting-notify-error').checked = settings.notify_on_error === '1';
        document.getElementById('setting-notify-checkpoint1-enabled').checked = settings.notify_checkpoint1_enabled === '1';
        document.getElementById('setting-notify-checkpoint1-percent').value = settings.notify_checkpoint1_percent || '5';
        document.getElementById('setting-notify-checkpoint2-enabled').checked = settings.notify_checkpoint2_enabled === '1';
        document.getElementById('setting-notify-checkpoint2-percent').value = settings.notify_checkpoint2_percent || '50';
        NOTIFY_TYPES.forEach(t => {
            document.getElementById(`setting-notify-${t}-title`).value = settings[`notify_${t}_title`] || '';
            document.getElementById(`setting-notify-${t}-message`).value = settings[`notify_${t}_message`] || '';
            document.getElementById(`setting-notify-${t}-sound`).value = settings[`notify_${t}_sound`] || '';
            document.getElementById(`setting-notify-${t}-image`).value = settings[`notify_${t}_image`] || '';
            const delay = document.getElementById(`setting-notify-${t}-delay`);
            if (delay) delay.value = settings[`notify_${t}_delay_seconds`] || '0';
            document.getElementById(`setting-notify-${t}-high-priority`).checked = settings[`notify_${t}_high_priority`] === '1';
        });
        renderSettingsPrinterList();
        loadUsers();
        loadSmartPlugs();
        loadCameras();
        loadIngestKeys();

    }).catch(() => {
        // Opening with the form's HTML defaults would let a Save overwrite the real config.
        throw new Error('Failed to load settings.');
    });
}

// Smart plugs (direct Tasmota, managed independently of printers)

let smartPlugs = [];

async function loadSmartPlugs() {
    try {
        const resp = await fetch('/api/smartplugs');
        if (!resp.ok) return;
        smartPlugs = (await resp.json()) || [];
        renderSettingsSmartPlugList(smartPlugs);
    } catch (e) {}
}

function renderSettingsSmartPlugList(plugs) {
    const list = document.getElementById('settings-smartplug-list');
    if (!plugs.length) {
        list.innerHTML = '<div class="settings-empty">No smart plugs configured yet.</div>';
        return;
    }
    list.innerHTML = plugs.map(p => {
        const conn = p.mqtt_topic ? `MQTT: ${esc(p.mqtt_topic)}:${esc(p.idx)}` : `${esc(p.ip)}:${esc(p.idx)}`;
        return `
        <div class="settings-printer-row">
            <div class="settings-printer-info">
                <span class="settings-printer-name">${esc(p.label || p.ip || p.mqtt_topic)}</span>
                <span class="settings-printer-url">${conn} — ${p.printer_name ? esc(p.printer_name) : 'Unassigned'}${p.hide_label ? ' — label hidden' : ''}</span>
            </div>
            <div class="settings-printer-actions">
                <button class="btn btn-sm" onclick="closeModal();openEditSmartPlugModal(${p.id})" title="Edit">&#9998; Edit</button>
                <button class="btn btn-sm btn-danger" onclick="confirmAction(this, () => deleteSmartPlug(${p.id}))">Delete</button>
            </div>
        </div>`;
    }).join('');
}

function togglePlugMode() {
    const mqtt = document.getElementById('plug-mode').value === 'mqtt';
    document.getElementById('plug-ip-group').style.display = mqtt ? 'none' : '';
    document.getElementById('plug-mqtt-topic-group').style.display = mqtt ? '' : 'none';
    document.getElementById('plug-ip').required = !mqtt;
}

function populatePlugPrinterOptions(selectedId) {
    const select = document.getElementById('plug-printer');
    select.innerHTML = '<option value="">Unassigned</option>' + printers
        .map(p => `<option value="${p.config.id}" ${p.config.id === selectedId ? 'selected' : ''}>${esc(p.config.name)}</option>`)
        .join('');
}

function openAddSmartPlugModal(fromSettingsRoute = false) {
    if (!fromSettingsRoute) return openSettingsEditor('plug', 'new');
    document.getElementById('smartplug-modal-title').textContent = 'Add smart plug';
    document.getElementById('plug-id').value = '';
    document.getElementById('plug-mode').value = 'http';
    document.getElementById('plug-ip').value = '';
    document.getElementById('plug-mqtt-topic').value = '';
    document.getElementById('plug-idx').value = '1';
    document.getElementById('plug-label').value = '';
    document.getElementById('plug-hide-label').checked = false;
    togglePlugMode();
    populatePlugPrinterOptions(null);
    document.getElementById('smartplug-modal').classList.add('active');
}

function openEditSmartPlugModal(id, fromSettingsRoute = false) {
    if (!fromSettingsRoute) return openSettingsEditor('plug', id);
    const plug = smartPlugs.find(p => p.id === id);
    if (!plug) return;
    document.getElementById('smartplug-modal-title').textContent = 'Edit smart plug';
    document.getElementById('plug-id').value = plug.id;
    document.getElementById('plug-mode').value = plug.mqtt_topic ? 'mqtt' : 'http';
    document.getElementById('plug-ip').value = plug.ip;
    document.getElementById('plug-mqtt-topic').value = plug.mqtt_topic || '';
    document.getElementById('plug-idx').value = plug.idx;
    document.getElementById('plug-label').value = plug.label;
    document.getElementById('plug-hide-label').checked = !!plug.hide_label;
    togglePlugMode();
    populatePlugPrinterOptions(plug.printer_id);
    document.getElementById('smartplug-modal').classList.add('active');
}

async function saveSmartPlug(e) {
    e.preventDefault();
    const saveButton = settingsSaveButton(e);
    const saveRoute = location.hash;
    if (saveButton) saveButton.disabled = true;
    const id = document.getElementById('plug-id').value;
    const printerIdStr = document.getElementById('plug-printer').value;
    const mqtt = document.getElementById('plug-mode').value === 'mqtt';
    const data = {
        ip: mqtt ? '' : document.getElementById('plug-ip').value,
        mqtt_topic: mqtt ? document.getElementById('plug-mqtt-topic').value : '',
        idx: document.getElementById('plug-idx').value || '1',
        label: document.getElementById('plug-label').value,
        hide_label: document.getElementById('plug-hide-label').checked,
        printer_id: printerIdStr ? parseInt(printerIdStr) : null,
    };

    try {
        const resp = id
            ? await fetch(`/api/smartplugs/${id}`, {method: 'PUT', headers: {'Content-Type': 'application/json'}, body: JSON.stringify(data)})
            : await fetch('/api/smartplugs', {method: 'POST', headers: {'Content-Type': 'application/json'}, body: JSON.stringify(data)});
        if (await checkOk(resp, 'Failed to save smart plug.')) {
            const savedID = id || (await resp.json()).id;
            await loadSmartPlugs();
            const stayed = settingsEditorSaved('plug', savedID, saveButton, saveRoute);
        }
    } catch (e) { netFail('Failed to save smart plug.'); }
    finally { if (saveButton) saveButton.disabled = false; }
}

async function deleteSmartPlug(id) {
    try {
        const resp = await fetch(`/api/smartplugs/${id}`, {method: 'DELETE'});
        await checkOk(resp, 'Failed to delete smart plug.');
        loadSmartPlugs();
    } catch (e) { netFail('Failed to delete smart plug.'); }
}

// Slicer print-host targets (ingest keys) — one per printer model bucket

let ingestKeys = [];

async function loadIngestKeys() {
    try {
        const resp = await fetch('/api/ingest-keys');
        if (!resp.ok) return;
        ingestKeys = (await resp.json()) || [];
        renderSettingsIngestKeyList(ingestKeys);
    } catch (e) {}
}

function renderSettingsIngestKeyList(targets) {
    const list = document.getElementById('settings-ingestkey-list');
    if (!targets.length) {
        list.innerHTML = '<div class="settings-empty">No slicer print targets configured yet.</div>';
        return;
    }
    list.innerHTML = targets.map(t => `
        <div class="settings-printer-row">
            <div class="settings-printer-info">
                <span class="settings-printer-name">${esc(t.label || printerName(t.printer_id) || 'Untitled')}</span>
                <span class="settings-printer-url">Printer: ${esc(printerName(t.printer_id) || `#${t.printer_id}`)} — Host: ${esc(location.origin)}/ingest/${esc(t.label || t.id)}</span>
            </div>
            <div class="settings-printer-actions">
                <button class="btn btn-sm" onclick="closeModal();openEditIngestKeyModal(${t.id})" title="Edit">&#9998; Edit</button>
                <button class="btn btn-sm btn-danger" onclick="confirmAction(this, () => deleteIngestKey(${t.id}))">Delete</button>
            </div>
        </div>`).join('');
}

function printerName(printerID) {
    const p = printers.find(p => p.config.id === printerID);
    return p ? p.config.name : '';
}

function populateIngestKeyPrinterOptions(selectedId) {
    const select = document.getElementById('ingestkey-printer');
    select.innerHTML = printers
        .filter(p => ['prusalink', 'snapmaker-u1'].includes(p.config.type))
        .map(p => `<option value="${p.config.id}" ${p.config.id === selectedId ? 'selected' : ''}>${esc(p.config.name)}</option>`)
        .join('');
}

function openAddIngestKeyModal(fromSettingsRoute = false) {
    if (!fromSettingsRoute) return openSettingsEditor('target', 'new');
    document.getElementById('ingestkey-modal-title').textContent = 'Add slicer print target';
    document.getElementById('ingestkey-id').value = '';
    populateIngestKeyPrinterOptions(null);
    document.getElementById('ingestkey-label').value = '';
    const result = document.getElementById('ingestkey-result');
    result.style.display = 'none';
    result.textContent = '';
    document.getElementById('ingestkey-modal').classList.add('active');
}

function openEditIngestKeyModal(id, fromSettingsRoute = false) {
    if (!fromSettingsRoute) return openSettingsEditor('target', id);
    const target = ingestKeys.find(t => t.id === id);
    if (!target) return;
    document.getElementById('ingestkey-modal-title').textContent = 'Edit slicer print target';
    document.getElementById('ingestkey-id').value = target.id;
    populateIngestKeyPrinterOptions(target.printer_id || null);
    document.getElementById('ingestkey-label').value = target.label;
    const result = document.getElementById('ingestkey-result');
    result.className = 'test-result success';
    result.style.display = 'block';
    result.innerHTML = `Host: <code>${esc(location.origin)}/ingest/${esc(target.label || target.id)}</code><br>API key: <code>${esc(target.api_key)}</code>`;
    document.getElementById('ingestkey-modal').classList.add('active');
}

async function saveIngestKey(e) {
    e.preventDefault();
    const saveButton = settingsSaveButton(e);
    const saveRoute = location.hash;
    if (saveButton) saveButton.disabled = true;
    const id = document.getElementById('ingestkey-id').value;
    const data = {
        printer_id: parseInt(document.getElementById('ingestkey-printer').value),
        label: document.getElementById('ingestkey-label').value.trim().toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, ''),
    };
    try {
        const resp = id
            ? await fetch(`/api/ingest-keys/${id}`, {method: 'PUT', headers: {'Content-Type': 'application/json'}, body: JSON.stringify(data)})
            : await fetch('/api/ingest-keys', {method: 'POST', headers: {'Content-Type': 'application/json'}, body: JSON.stringify(data)});
        if (!resp.ok) {
            const err = await resp.json().catch(() => ({}));
            const result = document.getElementById('ingestkey-result');
            result.className = 'test-result error';
            result.style.display = 'block';
            result.textContent = err.error || 'Failed to save.';
            return;
        }
        await loadIngestKeys();
        if (location.hash !== saveRoute) return;
        if (!id) {
            const created = await resp.json();
            const result = document.getElementById('ingestkey-result');
            result.className = 'test-result success';
            result.style.display = 'block';
            result.innerHTML = `Host: <code>${esc(location.origin)}/ingest/${esc(data.label || created.id)}</code><br>API key: <code>${esc(created.api_key)}</code><br>Paste these into the slicer's Physical Printer dialog (PrusaLink, API key auth).`;
            settingsEditorSaved('target', created.id, saveButton, saveRoute);
            return;
        }
        settingsEditorSaved('target', id, saveButton, saveRoute);
    } catch (e) { netFail('Failed to save slicer print target.'); }
    finally { if (saveButton) saveButton.disabled = false; }
}

async function deleteIngestKey(id) {
    try {
        const resp = await fetch(`/api/ingest-keys/${id}`, {method: 'DELETE'});
        await checkOk(resp, 'Failed to delete ingest key.');
        loadIngestKeys();
    } catch (e) { netFail('Failed to delete ingest key.'); }
}

// Cameras (HTTP or RTSP, managed independently of printers)

let cameras = [];

async function loadCameras() {
    try {
        const resp = await fetch('/api/cameras');
        if (!resp.ok) return;
        cameras = (await resp.json()) || [];
        renderSettingsCameraList(cameras);
    } catch (e) {}
}

function cameraDisplayURL(raw) {
    try {
        const url = new URL(raw);
        if (url.password) url.password = '***';
        return url.href;
    } catch { return raw; }
}

function renderSettingsCameraList(cams) {
    const list = document.getElementById('settings-camera-list');
    if (!cams.length) {
        list.innerHTML = '<div class="settings-empty">No cameras configured yet.</div>';
        return;
    }
    list.innerHTML = cams.map(c => `
        <div class="settings-printer-row">
            <div class="settings-printer-info">
                <span class="settings-printer-name">${esc(c.name || cameraDisplayURL(c.url))}</span>
                <span class="settings-printer-url">${esc(cameraDisplayURL(c.url))} — ${c.printer_name ? esc(c.printer_name) : 'Unassigned'}</span>
            </div>
            <div class="settings-printer-actions">
                <button class="btn btn-sm" onclick="closeModal();openEditCameraModal(${c.id})" title="Edit">&#9998; Edit</button>
                <button class="btn btn-sm btn-danger" onclick="confirmAction(this, () => deleteCamera(${c.id}))">Delete</button>
            </div>
        </div>`).join('');
}

function populateCameraPrinterOptions(selectedId) {
    const select = document.getElementById('camera-printer');
    select.innerHTML = '<option value="">Unassigned</option>' + printers
        .map(p => `<option value="${p.config.id}" ${p.config.id === selectedId ? 'selected' : ''}>${esc(p.config.name)}</option>`)
        .join('');
}

function resetPrusaCameraFields(saved,refreshSaved=false,accessSaved=saved) {
    for (const [id,stored] of [['camera-prusa-token',saved],['camera-prusa-access',accessSaved],['camera-prusa-refresh',refreshSaved]]) {
        const field=document.getElementById(id);field.value='';field.placeholder=stored?'Saved; leave blank to keep':'Optional token';
    }
    document.getElementById('camera-prusa-clear').checked=false;
}

function openAddCameraModal(fromSettingsRoute = false) {
    if (!fromSettingsRoute) return openSettingsEditor('camera', 'new');
    document.getElementById('camera-modal-title').textContent = 'Add camera';
    document.getElementById('camera-id').value = '';
    document.getElementById('camera-url').value = '';
    document.getElementById('camera-name').value = '';
    resetPrusaCameraFields(false);
    document.getElementById('camera-orientation-group').style.display = 'none';
    populateCameraPrinterOptions(null);
    document.getElementById('camera-modal').classList.add('active');
}

function openEditCameraModal(id, fromSettingsRoute = false) {
    if (!fromSettingsRoute) return openSettingsEditor('camera', id);
    const cam = cameras.find(c => c.id === id);
    if (!cam) return;
    document.getElementById('camera-modal-title').textContent = 'Edit camera';
    document.getElementById('camera-id').value = cam.id;
    document.getElementById('camera-url').value = cam.url;
    document.getElementById('camera-name').value = cam.name;
    resetPrusaCameraFields(cam.has_prusa_connect,cam.has_prusa_refresh,cam.has_prusa_access);
    populateCameraPrinterOptions(cam.printer_id);
    const isRTSP = /^rtsp:/i.test(cam.url);
    document.getElementById('camera-orientation-group').style.display = isRTSP ? 'none' : 'block';
    document.getElementById('camera-web-link').href = safeUrl(cam.url);
    document.getElementById('camera-hmirror').checked = false;
    document.getElementById('camera-vflip').checked = false;
    if (!isRTSP) fetch(`/api/cameras/${id}/settings`).then(r => r.ok ? r.json() : null).then(s => {
        if (!s || String(document.getElementById('camera-id').value) !== String(id)) return;
        document.getElementById('camera-hmirror').checked = !!s.hmirror;
        document.getElementById('camera-vflip').checked = !!s.vflip;
        if (s.resolution !== undefined) document.getElementById('camera-resolution').value = s.resolution;
        if (s.quality !== undefined) {
            document.getElementById('camera-quality').value = s.quality;
            document.getElementById('camera-quality-val').textContent = s.quality;
        }
    }).catch(() => {});
    document.getElementById('camera-modal').classList.add('active');
}

async function saveCamera(e) {
    e.preventDefault();
    const saveButton = settingsSaveButton(e);
    const saveRoute = location.hash;
    if (saveButton) saveButton.disabled = true;
    const id = document.getElementById('camera-id').value;
    const printerIdStr = document.getElementById('camera-printer').value;
    const data = {
        url: document.getElementById('camera-url').value,
        name: document.getElementById('camera-name').value,
        prusa_camera_token: document.getElementById('camera-prusa-token').value,
        prusa_connect_access_token: document.getElementById('camera-prusa-access').value,
        prusa_refresh_token: document.getElementById('camera-prusa-refresh').value,
        clear_prusa_connect: document.getElementById('camera-prusa-clear').checked,
        printer_id: printerIdStr ? parseInt(printerIdStr) : null,
    };

    try {
        const resp = id
            ? await fetch(`/api/cameras/${id}`, {method: 'PUT', headers: {'Content-Type': 'application/json'}, body: JSON.stringify(data)})
            : await fetch('/api/cameras', {method: 'POST', headers: {'Content-Type': 'application/json'}, body: JSON.stringify(data)});
        if (await checkOk(resp, 'Failed to save camera.')) {
            const savedID = id || (await resp.json()).id;
            await loadCameras();
            const stayed = settingsEditorSaved('camera', savedID, saveButton, saveRoute);
            if (stayed) {
                const saved = cameras.find(camera => camera.id === Number(savedID));
                if (saved) resetPrusaCameraFields(saved.has_prusa_connect, saved.has_prusa_refresh, saved.has_prusa_access);
            }
        }
    } catch (e) { netFail('Failed to save camera.'); }
    finally { if (saveButton) saveButton.disabled = false; }
}

async function saveCameraOrientation() {
    const id = document.getElementById('camera-id').value;
    if (!id) return;
    const data = {
        hmirror: document.getElementById('camera-hmirror').checked,
        vflip: document.getElementById('camera-vflip').checked,
        resolution: parseInt(document.getElementById('camera-resolution').value, 10),
        quality: parseInt(document.getElementById('camera-quality').value, 10),
    };
    try {
        const resp = await fetch(`/api/cameras/${id}/settings`, {method: 'PUT', headers: {'Content-Type': 'application/json'}, body: JSON.stringify(data)});
        await checkOk(resp, 'Failed to save camera settings.');
    } catch (e) { netFail('Failed to save camera settings.'); }
}

async function deleteCamera(id) {
    try {
        const resp = await fetch(`/api/cameras/${id}`, {method: 'DELETE'});
        await checkOk(resp, 'Failed to delete camera.');
        loadCameras();
    } catch (e) { netFail('Failed to delete camera.'); }
}

// Account

async function changePassword(e) {
    e.preventDefault();
    const current_password = document.getElementById('current-password').value;
    const new_password = document.getElementById('new-password').value;
    try {
        const resp = await fetch('/api/account/password', {
            method: 'POST',
            headers: {'Content-Type': 'application/json'},
            body: JSON.stringify({current_password, new_password}),
        });
        if (await checkOk(resp, 'Failed to change password.')) {
            document.getElementById('current-password').value = '';
            document.getElementById('new-password').value = '';
            alert('Password changed.');
        }
    } catch (e) { netFail('Failed to change password.'); }
}

// Users

async function loadUsers() {
    try {
        const resp = await fetch('/api/users');
        if (!resp.ok) return;
        const users = await resp.json();
        renderSettingsUserList(users || []);
    } catch (e) {}
}

function renderSettingsUserList(users) {
    const list = document.getElementById('settings-user-list');
    list.innerHTML = users.map(u => `
        <div class="settings-printer-row">
            <div class="settings-printer-info">
                <span class="settings-printer-name">${esc(u.username)}</span>
            </div>
            <div class="settings-printer-actions">
                <button class="btn btn-sm btn-danger" onclick="confirmAction(this, () => deleteUser(${u.id}))">Delete</button>
            </div>
        </div>`).join('');
}

async function addUser(e) {
    e.preventDefault();
    const username = document.getElementById('new-user-username').value;
    const password = document.getElementById('new-user-password').value;
    try {
        const resp = await fetch('/api/users', {
            method: 'POST',
            headers: {'Content-Type': 'application/json'},
            body: JSON.stringify({username, password}),
        });
        if (await checkOk(resp, 'Failed to add user.')) {
            document.getElementById('new-user-username').value = '';
            document.getElementById('new-user-password').value = '';
            loadUsers();
        }
    } catch (e) { netFail('Failed to add user.'); }
}

async function deleteUser(id) {
    try {
        const resp = await fetch(`/api/users/${id}`, {method: 'DELETE'});
        if (await checkOk(resp, 'Failed to delete user.')) loadUsers();
    } catch (e) { netFail('Failed to delete user.'); }
}

function renderSettingsPrinterList() {
    const list = document.getElementById('settings-printer-list');
    if (!printers || printers.length === 0) {
        list.innerHTML = '<div class="settings-empty">No printers configured yet.</div>';
        return;
    }
    list.innerHTML = printers.map((p, idx) => {
        const cfg = p.config;
        const isFirst = idx === 0;
        const isLast = idx === printers.length - 1;
        return `
            <div class="settings-printer-row">
                <div class="settings-printer-reorder">
                    <button class="reorder-btn" onclick="movePrinter(${cfg.id},-1)" ${isFirst ? 'disabled' : ''} title="Move up">&#9650;</button>
                    <button class="reorder-btn" onclick="movePrinter(${cfg.id},1)" ${isLast ? 'disabled' : ''} title="Move down">&#9660;</button>
                </div>
                <div class="settings-printer-info">
                    <span class="settings-printer-name">${esc(cfg.name)}${cfg.enabled === false ? ' (Hidden)' : ''}</span>
                    <span class="settings-printer-url">${esc(cfg.url)} (${esc(p.display_name)})</span>
                </div>
                <div class="settings-printer-actions">
                    <button class="btn btn-sm" onclick="closeModal();openEditModal(${cfg.id})" title="Edit">&#9998; Edit</button>
                    ${cfg.type === 'prusalink' ? `<button class="btn btn-sm" onclick="closeModal();openPrusalinkDebug(${cfg.id})" title="Raw API debug view">Raw API</button>` : ''}
                    <a class="printer-link" href="${esc(safeUrl(cfg.url))}" target="_blank" rel="noopener" title="Open ${esc(p.display_name)}">${esc(p.display_name)} &#8599;</a>
                    <button class="btn btn-sm btn-maintenance ${cfg.maintenance ? 'active' : ''}" onclick="toggleMaintenance(${cfg.id},${!cfg.maintenance})" title="${cfg.maintenance ? 'End maintenance' : 'Mark as in maintenance'}">Maintenance</button>
                    <button class="btn btn-sm btn-danger" onclick="confirmAction(this, () => deletePrinter(${cfg.id}))">Delete</button>
                </div>
            </div>`;
    }).join('');
}

async function toggleMaintenance(id, maintenance) {
    try {
        const resp = await fetch(`/api/printers/${id}/maintenance`, {
            method: 'POST',
            headers: {'Content-Type': 'application/json'},
            body: JSON.stringify({maintenance}),
        });
        await checkOk(resp, 'Failed to change maintenance mode.');
        await fetchPrinters();
        renderSettingsPrinterList();
    } catch (e) { netFail('Failed to change maintenance mode.'); }
}

// Printer reordering

async function movePrinter(id, direction) {
    const idx = printers.findIndex(p => p.config.id === id);
    if (idx < 0) return;
    const newIdx = idx + direction;
    if (newIdx < 0 || newIdx >= printers.length) return;

    [printers[idx], printers[newIdx]] = [printers[newIdx], printers[idx]];
    const ids = printers.map(p => p.config.id);

    prevPrinterIDs = [];
    updateDashboard();
    renderSettingsPrinterList();

    // The optimistic swap above is only true if the server agrees - on any
    // failure, reload the real order so the UI never shows an unsaved one.
    try {
        const resp = await fetch('/api/printers/reorder', {
            method: 'POST',
            headers: {'Content-Type': 'application/json'},
            body: JSON.stringify({ids}),
        });
        if (await checkOk(resp, 'Failed to reorder printers.')) return;
    } catch (e) { netFail('Failed to reorder printers.'); }
    await fetchPrinters();
    renderSettingsPrinterList();
}

// Add/Edit printer modals

function onPrinterTypeChange() {
    const type = document.getElementById('printer-type').value;
    const isPrusalink = type === 'prusalink';
    const isU1 = type === 'snapmaker-u1';
    const isCC2 = type === 'elegoo-cc2';
    document.getElementById('cc2-hint').hidden = !isCC2;
    document.getElementById('username-label').textContent = isCC2 ? 'Printer serial number (optional)' : 'Username';
    document.getElementById('printer-username').required = false;
    document.getElementById('printer-username').placeholder = isCC2 ? 'Leave blank to discover automatically' : 'maker';
    if (isCC2 && document.getElementById('printer-username').value === 'maker') document.getElementById('printer-username').value = '';
    document.getElementById('username-group').style.display = (isPrusalink || isCC2) ? '' : 'none';
    document.getElementById('apikey-label').textContent = isCC2 ? 'LAN access code' : isPrusalink ? 'Password' : 'API key';
    document.getElementById('printer-apikey').placeholder = isCC2 ? 'LAN access code' : isPrusalink ? 'Your PrusaLink password' : 'API key';
    document.getElementById('printer-url').placeholder = isU1 ? 'http://printer-address:7125' : 'http://192.168.1.40';
    if (isPrusalink && !document.getElementById('printer-username').value) {
        document.getElementById('printer-username').value = 'maker';
    }
}

function openAddModal(fromSettingsRoute = false) {
    if (!fromSettingsRoute) return openSettingsEditor('printer', 'new');
    editModalReq++;
    document.getElementById('modal-title').textContent = 'Add printer';
    document.getElementById('printer-id').value = '';
    document.getElementById('printer-name').value = '';
    document.getElementById('printer-model').value = '';
    document.getElementById('printer-hide-model').checked = false;
    document.getElementById('printer-hide').checked = false;
    document.getElementById('printer-type').value = 'octoprint';
    document.getElementById('printer-url').value = '';
    document.getElementById('printer-username').value = 'maker';
    document.getElementById('printer-apikey').value = '';
    document.getElementById('printer-poll').value = '10';
    document.getElementById('printer-idle-timeout').value = '0';
    document.getElementById('printer-max-bed-temp').value = '0';
    document.getElementById('printer-max-extruder-temp').value = '0';
    document.getElementById('printer-notification-sound').value = '';
    document.getElementById('printer-notification-sound-limit').value = '0';
    document.getElementById('test-btn').style.display = 'inline-flex';
    onPrinterTypeChange();
    hideTestResult();
    document.getElementById('printer-modal').classList.add('active');
}

let editModalReq = 0;

async function openEditModal(id, fromSettingsRoute = false) {
    if (!fromSettingsRoute) return openSettingsEditor('printer', id);
    const req = ++editModalReq;
    const printer = printers.find(p => p.config.id === id);
    if (!printer) return;
    const cfg = printer.config;

    document.getElementById('modal-title').textContent = 'Edit printer';
    document.getElementById('printer-id').value = cfg.id;
    document.getElementById('printer-name').value = cfg.name;
    document.getElementById('printer-model').value = cfg.model || '';
    document.getElementById('printer-hide-model').checked = !!cfg.hide_model;
    document.getElementById('printer-hide').checked = cfg.enabled === false;
    document.getElementById('printer-type').value = cfg.type;
    document.getElementById('printer-url').value = cfg.url;
    document.getElementById('printer-apikey').value = '';
    document.getElementById('printer-username').value = cfg.username || 'maker';
    document.getElementById('printer-poll').value = cfg.poll_interval;
    document.getElementById('printer-idle-timeout').value = cfg.idle_timeout_minutes || '0';
    document.getElementById('printer-max-bed-temp').value = cfg.max_bed_temp || '0';
    document.getElementById('printer-max-extruder-temp').value = cfg.max_extruder_temp || '0';
    document.getElementById('printer-notification-sound').value = cfg.notification_sound || '';
    document.getElementById('printer-notification-sound-limit').value = cfg.notification_sound_limit || 0;
    document.getElementById('test-btn').style.display = 'inline-flex';
    onPrinterTypeChange();
    hideTestResult();
    document.getElementById('printer-modal').classList.add('active');

    try {
        const resp = await fetch(`/api/printers/${cfg.id}`);
        if (resp.ok) {
            const data = await resp.json();
            // Modal may have been closed/reopened for another printer (or
            // switched to Add) while this was in flight - writing the key
            // now would plant this printer's credential in the wrong form.
            if (req !== editModalReq) return;
            document.getElementById('printer-apikey').value = data.api_key || '';
            if (data.username) document.getElementById('printer-username').value = data.username;
        }
    } catch (e) {}
}

function closeModal() {
    editModalReq++;
    document.querySelectorAll('.modal-overlay').forEach(m => m.classList.remove('active'));
    stopPrusalinkDebugPoll();
}

// Click once to arm, click again within the window to actually run - avoids
// native confirm() popups for any action that benefits from a confirm step
// (delete, print, pause/cancel/resume, discard).
function confirmAction(btn, action) {
    if (btn.dataset.armed === '1') {
        clearTimeout(btn._confirmTimer);
        const original = btn.dataset.confirmOriginal;
        btn.disabled = true;
        btn.textContent = 'Working…';
        const restore = () => {
            // Most callers replace this button entirely once the action's
            // effect shows up (a reload, a card rebuild), in which case
            // this is a no-op on an already-detached element. This clears
            // it for callers that don't (or on failure) - as soon as our
            // request actually completes, not a guessed delay. For an
            // action like print-cancel, that's well before the real printer
            // finishes physically stopping - the button going back to
            // normal only means "the command was sent", the card's own
            // fields catching up moments later is what reflects the rest.
            if (btn.isConnected && btn.textContent === 'Working…') {
                btn.disabled = false;
                btn.textContent = original;
                btn.dataset.armed = '0';
            }
        };
        const result = action();
        if (result && typeof result.finally === 'function') {
            result.finally(restore);
        } else {
            restore();
        }
        return;
    }
    btn.dataset.armed = '1';
    btn.dataset.confirmOriginal = btn.textContent;
    btn.textContent = 'Sure?';
    btn._confirmTimer = setTimeout(() => {
        btn.textContent = btn.dataset.confirmOriginal;
        btn.dataset.armed = '0';
    }, 3000);
}

function openUploadModal() {
    const select = document.getElementById('upload-printer');
    select.innerHTML = '';

    const groups = Object.create(null);
    const ungrouped = [];
    for (const p of printers) {
        if (p.config.enabled === false || !['prusalink', 'snapmaker-u1', 'elegoo-cc2'].includes(p.config.type)) continue;
        if (p.config.model) {
            (groups[p.config.model] = groups[p.config.model] || []).push(p);
        } else {
            ungrouped.push(p);
        }
    }

    for (const p of ungrouped) {
        const opt = document.createElement('option');
        opt.value = p.config.id;
        opt.textContent = p.config.name;
        select.appendChild(opt);
    }
    for (const model of Object.keys(groups).sort()) {
        const optgroup = document.createElement('optgroup');
        optgroup.label = model;
        for (const p of groups[model]) {
            const opt = document.createElement('option');
            opt.value = p.config.id;
            opt.textContent = p.config.name;
            optgroup.appendChild(opt);
        }
        select.appendChild(optgroup);
    }

    if (!select.options.length) {
        const opt = document.createElement('option');
        opt.value = '';
        opt.textContent = 'No PrusaLink, Klipper, or CC2 printers configured';
        select.appendChild(opt);
    }

    document.getElementById('upload-file').value = '';
    document.getElementById('upload-print-now').checked = false;
    updateUploadFileTypes();
    const result = document.getElementById('upload-result');
    result.style.display = 'none';
    result.className = 'test-result';
    result.textContent = '';

    document.getElementById('upload-modal').classList.add('active');
}

function uploadFileError(printer, filename) {
    if (!printer || !['prusalink', 'snapmaker-u1', 'elegoo-cc2'].includes(printer.config.type)) return 'Select a PrusaLink, Klipper, or CC2 printer.';
    const extension = filename.slice(filename.lastIndexOf('.')).toLowerCase();
    if (printer.config.type === 'elegoo-cc2') return extension === '.gcode' ? '' : 'CC2 printers accept .gcode files only.';
    if (printer.config.type === 'snapmaker-u1') return extension === '.gcode' ? '' : 'U1/Klipper printers accept .gcode files only.';
    return ['.gcode', '.bgcode'].includes(extension) ? '' : 'PrusaLink printers accept .gcode or .bgcode files.';
}

function updateUploadFileTypes() {
    const id = Number(document.getElementById('upload-printer').value);
    const printer = printers.find(p => p.config.id === id);
    const klipper = printer?.config.type === 'snapmaker-u1';
    const cc2 = printer?.config.type === 'elegoo-cc2';
    document.getElementById('upload-file').accept = (klipper || cc2) ? '.gcode' : '.gcode,.bgcode';
    document.getElementById('upload-file-hint').textContent = cc2 ? 'CC2: .gcode files only; uploaded to local storage. Prepare filament on the printer before starting; automatic bed leveling is enabled.' : klipper ? 'U1/Klipper: .gcode files only.' : 'PrusaLink: .gcode or .bgcode files.';
}

async function submitUpload(e) {
    e.preventDefault();
    const id = document.getElementById('upload-printer').value;
    const file = document.getElementById('upload-file').files[0];
    const printNow = document.getElementById('upload-print-now').checked;
    const result = document.getElementById('upload-result');

    if (!id || !file) return;

    result.style.display = 'block';
    result.className = 'test-result';
    const printer = printers.find(p => p.config.id === Number(id));
    const validation = uploadFileError(printer, file.name);
    if (validation) {
        result.className = 'test-result error';
        result.textContent = validation;
        return;
    }
    result.textContent = 'Uploading...';

    try {
        const url = `/api/printers/${id}/upload?filename=${encodeURIComponent(file.name)}&print_now=${printNow}`;
        const resp = await fetch(url, {
            method: 'POST',
            headers: {'Content-Type': 'application/octet-stream'},
            body: file,
        });
        const data = await resp.json();
        if (resp.ok && data.success) {
            closeModal();
            refreshFileManagerIfShowing(id);
        } else {
            result.className = 'test-result error';
            result.textContent = `Upload failed: ${data.error || 'unknown error'}`;
        }
    } catch (e) {
        result.className = 'test-result error';
        result.textContent = 'Upload failed';
    }
}

function hideTestResult() {
    const el = document.getElementById('test-result');
    el.style.display = 'none';
    el.className = 'test-result';
    el.textContent = '';
}

async function savePrinter(e) {
    e.preventDefault();
    const saveButton = settingsSaveButton(e);
    const saveRoute = location.hash;
    if (saveButton) saveButton.disabled = true;
    const id = document.getElementById('printer-id').value;
    const printerType = document.getElementById('printer-type').value;
    const data = {
        name: document.getElementById('printer-name').value,
        type: printerType,
        model: document.getElementById('printer-model').value,
        hide_model: document.getElementById('printer-hide-model').checked,
        url: document.getElementById('printer-url').value.replace(/\/+$/, ''),
        api_key: document.getElementById('printer-apikey').value,
        username: ['prusalink', 'elegoo-cc2'].includes(printerType) ? document.getElementById('printer-username').value : '',
        poll_interval: parseInt(document.getElementById('printer-poll').value) || 10,
        idle_timeout_minutes: parseInt(document.getElementById('printer-idle-timeout').value) || 0,
        max_bed_temp: parseFloat(document.getElementById('printer-max-bed-temp').value) || 0,
        max_extruder_temp: parseFloat(document.getElementById('printer-max-extruder-temp').value) || 0,
        notification_sound: document.getElementById('printer-notification-sound').value,
        notification_sound_limit: Number(document.getElementById('printer-notification-sound-limit').value),
        notification_overrides: readPrinterEventOverrides(),
        enabled: !document.getElementById('printer-hide').checked,
    };

    try {
        let resp;
        if (id) {
            resp = await fetch(`/api/printers/${id}`, {
                method: 'PUT',
                headers: {'Content-Type': 'application/json'},
                body: JSON.stringify(data),
            });
        } else {
            resp = await fetch('/api/printers', {
                method: 'POST',
                headers: {'Content-Type': 'application/json'},
                body: JSON.stringify(data),
            });
        }
        if (await checkOk(resp, 'Failed to save printer.')) {
            const savedID = id || (await resp.json()).id;
            await fetchPrinters();
            const stayed = settingsEditorSaved('printer', savedID, saveButton, saveRoute);
        }
    } catch (e) { netFail('Failed to save printer.'); }
    finally { if (saveButton) saveButton.disabled = false; }
}

async function deletePrinter(id) {
    try {
        const resp = await fetch(`/api/printers/${id}`, {method: 'DELETE'});
        await checkOk(resp, 'Failed to delete printer.');
        await fetchPrinters();
        renderSettingsPrinterList();
    } catch (e) { netFail('Failed to delete printer.'); }
}

async function testConnection() {
    const printerURL = document.getElementById('printer-url').value.replace(/\/+$/, '');
    const apiKey = document.getElementById('printer-apikey').value;
    const printerType = document.getElementById('printer-type').value;

    if (!printerURL || !apiKey) {
        const el = document.getElementById('test-result');
        el.style.display = 'block';
        el.className = 'test-result error';
        el.textContent = 'URL and API key are required';
        return;
    }

    const el = document.getElementById('test-result');
    el.style.display = 'block';
    el.className = 'test-result';
    el.textContent = 'Testing connection...';

    try {
        const testBody = {type: printerType, url: printerURL, api_key: apiKey};
        if (['prusalink', 'elegoo-cc2'].includes(printerType)) {
            testBody.username = document.getElementById('printer-username').value;
        }
        const resp = await fetch('/api/test', {
            method: 'POST',
            headers: {'Content-Type': 'application/json'},
            body: JSON.stringify(testBody),
        });
        const data = await resp.json();
        if (data.success) {
            el.className = 'test-result success';
            el.textContent = 'Connection successful!';
            if (printerType === 'elegoo-cc2' && data.serial_number) {
                document.getElementById('printer-username').value = data.serial_number;
                el.textContent = 'Connection successful! Serial number discovered; save to keep it.';
            }
            const nameField = document.getElementById('printer-name');
            if (!nameField.value && data.name) {
                nameField.value = data.name;
            }
        } else {
            el.className = 'test-result error';
            el.textContent = `Connection failed: ${data.error}`;
        }
    } catch (e) {
        el.className = 'test-result error';
        el.textContent = 'Connection test failed';
    }
}

// General settings

// PUTs settings and reports whether the server accepted them - a rejected
// value (e.g. a bad MQTT URL) must not look like a successful save.
async function putSettings(settings) {
    try {
        const resp = await fetch('/api/settings', {
            method: 'PUT',
            headers: {'Content-Type': 'application/json'},
            body: JSON.stringify(settings),
        });
        return await checkOk(resp, 'Failed to save settings.');
    } catch (e) {
        netFail('Failed to save settings.');
        return false;
    }
}

async function saveSettings(e) {
    e.preventDefault();
    const saveButton = settingsSaveButton(e);
    const settings = {
        snapshot_interval: document.getElementById('setting-snapshot-interval').value,
        hide_webcam_when_unreachable: document.getElementById('setting-hide-webcam').checked ? '1' : '0',
        hide_printer_when_unreachable: document.getElementById('setting-hide-unreachable-printers').checked ? '1' : '0',
        history_retention_days: document.getElementById('setting-history-retention').value || '0',
        print_control_timeout_secs: document.getElementById('setting-print-control-timeout').value || '15',
        prusalink_ping_interval: document.getElementById('setting-prusalink-ping-interval').value || '0',
        auto_off_idle_minutes: document.getElementById('setting-auto-off-idle').value || '0',
        auto_off_cooldown_temp: document.getElementById('setting-auto-off-cooldown').value || '40',
        thermal_max_bed_temp: document.getElementById('setting-thermal-max-bed').value || '0',
        thermal_max_extruder_temp: document.getElementById('setting-thermal-max-extruder').value || '0',
        debug_logging: document.getElementById('setting-debug-logging').checked ? '1' : '0',
    };
    const pollVal = document.getElementById('setting-poll-interval').value;
    if (pollVal) settings.poll_interval = pollVal;
    if (!await putSettings(settings)) return;
    settingsPageSaved(saveButton);
    snapshotInterval = parseInt(settings.snapshot_interval) || 10;
    restartSnapshotTimer();
    hideWebcamWhenUnreachable = settings.hide_webcam_when_unreachable === '1';
    hidePrinterWhenUnreachable = settings.hide_printer_when_unreachable === '1';
    prevPrinterIDs = [];
    updateDashboard();
    closeModal();
}

async function saveNotificationSettings(e) {
    e.preventDefault();
    const saveButton = settingsSaveButton(e);
    const settings = {
        pushover_user_key: document.getElementById('setting-pushover-user-key').value,
        pushover_app_token: document.getElementById('setting-pushover-app-token').value,
        notify_on_start: document.getElementById('setting-notify-start').checked ? '1' : '0',
        notify_on_complete: document.getElementById('setting-notify-complete').checked ? '1' : '0',
        notify_on_failed: document.getElementById('setting-notify-failed').checked ? '1' : '0',
        notify_on_error: document.getElementById('setting-notify-error').checked ? '1' : '0',
        notify_checkpoint1_enabled: document.getElementById('setting-notify-checkpoint1-enabled').checked ? '1' : '0',
        notify_checkpoint1_percent: document.getElementById('setting-notify-checkpoint1-percent').value || '5',
        notify_checkpoint2_enabled: document.getElementById('setting-notify-checkpoint2-enabled').checked ? '1' : '0',
        notify_checkpoint2_percent: document.getElementById('setting-notify-checkpoint2-percent').value || '50',
    };
    NOTIFY_TYPES.forEach(t => {
        settings[`notify_${t}_title`] = document.getElementById(`setting-notify-${t}-title`).value;
        settings[`notify_${t}_message`] = document.getElementById(`setting-notify-${t}-message`).value;
        settings[`notify_${t}_sound`] = document.getElementById(`setting-notify-${t}-sound`).value;
        settings[`notify_${t}_image`] = document.getElementById(`setting-notify-${t}-image`).value;
        const delay = document.getElementById(`setting-notify-${t}-delay`);
        if (delay) settings[`notify_${t}_delay_seconds`] = delay.value || '0';
        settings[`notify_${t}_high_priority`] = document.getElementById(`setting-notify-${t}-high-priority`).checked ? '1' : '0';
    });
    if (!await putSettings(settings)) return;
    settingsPageSaved(saveButton);
    closeModal();
}

async function sendTestNotification() {
    const result = document.getElementById('notify-test-result');
    result.textContent = 'Sending...';
    try {
        const resp = await fetch('/api/notify-test', {method: 'POST'});
        const data = await resp.json();
        result.textContent = data.success ? 'Test notification sent - check your device.' : `Failed: ${data.error}`;
    } catch (e) {
        result.textContent = `Failed: ${e.message}`;
    }
}

async function putMQTTSettings() {
    const hostPort = document.getElementById('setting-mqtt-broker-url').value;
    const tls = document.getElementById('setting-mqtt-tls').checked;
    const settings = {
        mqtt_broker_url: hostPort ? (tls ? 'ssl://' : 'tcp://') + hostPort : '',
        mqtt_username: document.getElementById('setting-mqtt-username').value,
        mqtt_password: document.getElementById('setting-mqtt-password').value,
        mqtt_publish_enabled: document.getElementById('setting-mqtt-publish-enabled').checked ? '1' : '0',
        mqtt_publish_topic: document.getElementById('setting-mqtt-publish-topic').value,
    };
    return putSettings(settings);
}

async function saveMQTTSettings(e) {
    e.preventDefault();
    const saveButton = settingsSaveButton(e);
    if (!await putMQTTSettings()) return;
    settingsPageSaved(saveButton);
    closeModal();
}

function generateStatusAPIKey() {
    document.getElementById('setting-status-api-key').value = Array.from(crypto.getRandomValues(new Uint8Array(16)), b => b.toString(16).padStart(2, '0')).join('');
}

async function saveStatusAPISettings(e) {
    e.preventDefault();
    const saveButton = settingsSaveButton(e);
    if (!await putSettings({status_api_key: document.getElementById('setting-status-api-key').value.trim()})) return;
    settingsPageSaved(saveButton);
    closeModal();
}

async function sendMQTTTest() {
    const result = document.getElementById('mqtt-test-result');
    result.textContent = 'Connecting...';
    try {
        const resp = await fetch('/api/mqtt-test', {method: 'POST'});
        const data = await resp.json();
        result.textContent = data.success ? 'Connected to broker successfully.' : `Failed: ${data.error}`;
    } catch (e) {
        result.textContent = `Failed: ${e.message}`;
    }
}

async function saveAndTestMQTT(event) {
    const saveButton = settingsSaveButton(event);
    const result = document.getElementById('mqtt-test-result');
    result.textContent = 'Saving...';
    if (!await putMQTTSettings()) {
        result.textContent = 'Failed to save settings.';
        return;
    }
    settingsPageSaved(saveButton);
    await sendMQTTTest();
}

let snapshotTimer = null;
let snapshotInterval = 10;
let hideWebcamWhenUnreachable = false;
let hidePrinterWhenUnreachable = false;

function restartSnapshotTimer() {
    if (snapshotTimer) clearInterval(snapshotTimer);
    snapshotTimer = setInterval(refreshSnapshots, snapshotInterval * 1000);
}

// Utilities

function formatTime(totalSecs) {
    if (!totalSecs || totalSecs <= 0) return '--';
    const h = Math.floor(totalSecs / 3600);
    const m = Math.floor((totalSecs % 3600) / 60);
    if (h > 0) return `${h}h ${m}m`;
    return `${m}m`;
}

// Parentheses describe the next reported filament change, not print completion.
function jobTimeReading(job, eta) {
    const main = eta ? computeETA(job.remaining_secs) : formatTime(job.remaining_secs);
    const change = job.filament_change_in;
    if (!Number.isFinite(change) || change < 0) return main;
    const next = eta ? computeETA(change, true) : change === 0 ? '0m' : formatTime(change);
    return `${main} <span class="filament-change-time" title="${eta ? 'ETA for next filament change' : 'Time until next filament change'}">(${next})</span>`;
}

function setJobTimeReading(card, field, job, eta) {
    const el = card.querySelector(`[data-field="${field}"]`);
    if (el) el.innerHTML = jobTimeReading(job, eta);
}

function computeETA(remainingSecs, allowZero = false) {
    if (!Number.isFinite(remainingSecs) || remainingSecs < 0 || (!allowZero && remainingSecs === 0)) return '--';
    const eta = new Date(Date.now() + remainingSecs * 1000);
    return eta.toLocaleTimeString([], {hour: '2-digit', minute: '2-digit'});
}

function esc(str) {
    if (!str) return '';
    return String(str).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

// Only http(s) URLs may become an href; stored config could hold javascript: etc.
function safeUrl(u) {
    return /^https?:\/\//i.test(u) ? u : '#';
}

function plugLabel(ps) {
    return ps.label && !ps.hide_label ? ps.label + ' ' : '';
}

// Distinguishes an automatic power-off from a manual toggle or an
// unexplained outage - only lives for the one broadcast where it fires
// (the next real poll overwrites Source with the plug's normal value).
function autoOffTooltip(source) {
    if (source === 'auto-idle') return 'Turned off automatically after sitting idle';
    if (source === 'auto-thermal') return 'Turned off automatically: thermal runaway protection';
    if (source === 'mqtt-offline') return 'Device unreachable (MQTT offline) - showing as off, last known state unconfirmed';
    return '';
}

// Config export/import

async function exportConfig() {
    try {
        const resp = await fetch('/api/config/export');
        if (!resp.ok) return;
        const blob = await resp.blob();
        const url = URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = url;
        a.download = 'printwatcher-config.yaml';
        a.click();
        URL.revokeObjectURL(url);
    } catch (e) {}
}

async function importConfig(input) {
    const file = input.files[0];
    if (!file) return;
    if (!confirm('Import will add printers and overwrite settings from this file. Continue?')) {
        input.value = '';
        return;
    }
    try {
        const text = await file.text();
        const resp = await fetch('/api/config/import', {
            method: 'POST',
            headers: {'Content-Type': 'application/x-yaml'},
            body: text,
        });
        if (resp.ok) {
            const data = await resp.json().catch(() => ({}));
            let msg = `Import complete: ${data.printers_added} printer(s), ${data.plugs_added} smart plug(s), ${data.cameras_added} camera(s), ${data.ingest_keys_added} ingest key(s) added.`;
            if (data.skipped && data.skipped.length) {
                msg += `\n\nSkipped ${data.skipped.length} item(s):\n- ` + data.skipped.join('\n- ');
            }
            alert(msg);
            await fetchPrinters();
            openSettings();
        } else {
            const data = await resp.json().catch(() => ({}));
            alert(data.error || 'Import failed.');
        }
    } catch (e) { netFail('Import failed.'); }
    input.value = '';
}

// Event listeners
document.querySelectorAll('.modal-overlay').forEach(modal => {
    modal.addEventListener('click', function(e) {
        if (e.target === this) closeModal();
    });
});

document.addEventListener('keydown', function(e) {
    if (e.key === 'Escape') closeModal();
});

// Slicer ingest jobs — files staged by a slicer, awaiting dispatch to a printer

let ingestJobs = [];

async function loadIngestJobs() {
    try {
        const resp = await fetch('/api/ingest-jobs');
        if (!resp.ok) return;
        ingestJobs = (await resp.json()) || [];
        renderIngestBanners();
    } catch (e) {}
}

// Ingest jobs relay automatically (see poller.checkIngestOnline /
// ingest.Handler.upload) - this banner is just visibility into a job that's
// still waiting (printer off, no print_after so no proactive power-on) or
// that failed. Retry only shows on a failed job - a still-waiting job needs
// no action, it'll relay itself once the printer's seen online.
function renderIngestBanners() {
    document.querySelectorAll('.ingest-banner').forEach(b => b.remove());
    if (!ingestJobs.length) return;

    for (const printer of printers) {
        const cfg = printer.config;
        const card = document.querySelector(`[data-printer-id="${cfg.id}"]`);
        if (!card) continue;
        const jobs = ingestJobs.filter(j => j.status !== 'dispatching' && j.pinned_printer_id === cfg.id);
        if (!jobs.length) continue;

        for (const job of jobs) {
            const banner = document.createElement('div');
            banner.className = 'ingest-banner';
            banner.innerHTML = `
                <span>&#128196; ${esc(job.filename)} ${job.error ? `failed to relay — <span class="msg-error">${esc(job.error)}</span>` : `waiting for ${esc(cfg.name)} to come online`}</span>
                <div class="ingest-banner-actions">
                    ${job.error ? `<button class="btn btn-sm btn-primary" onclick="retryIngestJob(${job.id})">Retry</button>` : ''}
                    <button class="btn btn-sm btn-danger" onclick="confirmAction(this, () => discardIngestJob(${job.id}))">Discard</button>
                </div>`;
            card.appendChild(banner);
        }
    }
}

async function retryIngestJob(jobID) {
    try {
        const resp = await fetch(`/api/ingest-jobs/${jobID}/retry`, {method: 'POST'});
        await checkOk(resp, 'Failed to retry job.');
        loadIngestJobs();
    } catch (e) { netFail('Failed to retry job.'); }
}

async function discardIngestJob(jobID) {
    try {
        const resp = await fetch(`/api/ingest-jobs/${jobID}`, {method: 'DELETE'});
        await checkOk(resp, 'Failed to discard job.');
        loadIngestJobs();
    } catch (e) { netFail('Failed to discard job.'); }
}

// Display the viewer's local time independently of printer polling or SSE.
function updateCurrentTime() {
    const clock = document.getElementById('current-time');
    if (!clock) return;
    const now = new Date();
    clock.dateTime = now.toISOString();
    clock.textContent = now.toLocaleTimeString([], {hour: 'numeric', minute: '2-digit', second: '2-digit'});
    clock.title = now.toLocaleDateString([], {dateStyle: 'full'}) + ' · ' + Intl.DateTimeFormat().resolvedOptions().timeZone;
}

updateCurrentTime();
setInterval(updateCurrentTime, 1000);

// Optional Buddy camera restart; credentials and eligibility stay server-side.
const cameraRestartChecks=new Map();
function renderCameraRestartButton(id,eligible) {
    eligible=eligible&&printers.some(p=>p.config.id===id&&p.config.enabled!==false&&p.camera_restart_configured);
    const target=document.querySelector(`[data-camera-restart="${id}"]`);
    if(target) {target.hidden=!eligible;target.innerHTML=eligible?`<button class="btn btn-sm" onclick="event.stopPropagation();restartBuddyCamera(${id},this)">Camera Restart</button>`:'';}
}
async function refreshCameraRestartButtons() {
    if(document.hidden) return;
    const active=new Set();
    for(const printer of printers) {
        const id=printer.config.id;
        if(!printer.camera_restart_configured || printer.config.enabled===false) {renderCameraRestartButton(id,false);continue;}
        active.add(id);
        const record=cameraRestartChecks.get(id)||{next:0,eligible:false,busy:false};cameraRestartChecks.set(id,record);
        renderCameraRestartButton(id,record.eligible&&!record.busy);
        if(record.busy || Date.now()<record.next) continue;
        record.busy=true;record.next=Date.now()+15000;
        const generation=record.generation||0;
        try {
            const response=await fetch(`/api/printers/${id}/camera-restart-status`,{cache:'no-store'});
            const data=response.ok?await response.json():{};record.eligible=data.eligible===true&&(record.generation||0)===generation;
        } catch(e) {record.eligible=false;}
        finally {record.busy=false;renderCameraRestartButton(id,record.eligible);}
    }
    for(const id of cameraRestartChecks.keys()) if(!active.has(id)) cameraRestartChecks.delete(id);
}
function cameraRestartRecovered(id) {
    const record=cameraRestartChecks.get(id);if(!record)return;
    record.generation=(record.generation||0)+1;
    if(record.eligible){record.eligible=false;renderCameraRestartButton(id,false);}
}
async function restartBuddyCamera(id,button) {
    const record=cameraRestartChecks.get(id);
    if(record?.busy)return;
    if(record)record.busy=true;
    button.disabled=true;renderCameraRestartButton(id,false);
    try {
        const response=await fetch(`/api/printers/${id}/camera-restart`,{method:'POST'});
        if(!await checkOk(response,'Camera restart failed.')) return;
        if(record){record.eligible=false;record.next=Date.now()+15000;}
    } catch(e) {netFail('Camera restart failed.');}
    finally {button.disabled=false;if(record){record.busy=false;record.next=0;}refreshCameraRestartButtons();}
}
setInterval(refreshCameraRestartButtons,15000);
document.addEventListener('visibilitychange',refreshCameraRestartButtons);

// Per-printer connection diagnostics. Each browser owns its toggles and
// requests; there is no persistent background ping job on the server.
const printerDiagnostics = new Map();

function printerDiagnosticsControls(id) {
    const active = printerDiagnostics.has(id);
    return `<span class="printer-diagnostics"><span class="diagnostic-results" data-diagnostic-results="${id}" title="ICMP ping from PrintWatcher; does not test the printer API or camera feed"></span><button class="btn btn-sm" data-diagnostics="${id}" aria-pressed="${active}" onclick="event.stopPropagation();toggleDiagnostics(${id})">Diagnostics</button></span>`;
}

function formatDiagnosticSamples(label, samples) {
    if (samples.some(s => s.same_host)) return `${label}: Same host`;
    const values = samples.filter(s => Number.isFinite(s.ms)).map(s => s.ms);
    const lost = samples.length - values.length;
    if (!values.length) {
        const reasons = [...new Set(samples.map(s => s.error).filter(Boolean))];
        const reason = reasons.length === 1 ? reasons[0] : 'No ping replies';
        return `${label}: ${reason || 'No ping replies'} · ${lost}/10 lost`;
    }
    const ms = n => String(Math.round(n));
    const avg = values.reduce((a,b) => a+b,0) / values.length;
    return `${label}: ${ms(avg)} ms avg · ${ms(Math.min(...values))}–${ms(Math.max(...values))} ms${lost ? ` · ${lost}/10 lost` : ''}`;
}

function renderDiagnostics(id, record) {
    const button = document.querySelector(`[data-diagnostics="${id}"]`);
    if (button) button.setAttribute('aria-pressed', String(!!record));
    const result = document.querySelector(`[data-diagnostic-results="${id}"]`);
    if (result) result.textContent = record ? (record.result || `Printer: Testing… ${record.printer.length}/10${record.camera.length ? ' | Camera: Testing… '+record.camera.length+'/10' : ''}`) : '';
}

function stopDiagnostics(id) {
    const record = printerDiagnostics.get(id);
    printerDiagnostics.delete(id);
    if (record) { clearTimeout(record.timer); record.controller.abort(); }
    renderDiagnostics(id, null);
}

function refreshDiagnostics() {
    for (const [id, record] of printerDiagnostics) {
        if (!printers.some(p => p.config.id === id && p.config.enabled !== false)) stopDiagnostics(id);
        else renderDiagnostics(id, record);
    }
}

function toggleDiagnostics(id) {
    if (printerDiagnostics.has(id)) { stopDiagnostics(id); return; }
    if (!printers.some(p => p.config.id === id)) return;
    const record = {controller: new AbortController(), timer: null, printer: [], camera: [], result: ''};
    printerDiagnostics.set(id, record);
    renderDiagnostics(id, record);
    runDiagnosticSample(id, record);
}

async function runDiagnosticSample(id, record) {
    const started = Date.now();
    try {
        const response = await fetch(`/api/printers/${id}/diagnostics`, {signal: record.controller.signal, cache: 'no-store'});
        if (!response.ok) throw new Error('Diagnostics unavailable; retrying…');
        const data = await response.json();
        if (printerDiagnostics.get(id) !== record) return;
        record.printer.push(data.printer);
        if (data.camera) record.camera.push(data.camera);
        if (record.printer.length === 10) {
            record.result = formatDiagnosticSamples('Printer', record.printer);
            if (record.camera.length) record.result += ' | '+formatDiagnosticSamples('Camera', record.camera);
            record.printer = []; record.camera = [];
        }
    } catch (error) {
        if (printerDiagnostics.get(id) !== record) return;
        record.result = 'Diagnostics unavailable; retrying…';
        record.printer = []; record.camera = [];
    }
    if (printerDiagnostics.get(id) !== record) return;
    renderDiagnostics(id, record);
    // Keep sampling continuously, roughly once per second, without overlap.
    record.timer = setTimeout(() => runDiagnosticSample(id, record), Math.max(100, 1000-(Date.now()-started)));
}
window.addEventListener('pagehide', () => {
    for (const id of printerDiagnostics.keys()) stopDiagnostics(id);
});

// Whole-printer zoom reuses the existing card, preserving controls and cameras.
let zoomedPrinterID = null;
let printerZoomOwnsFullscreen = false;

function printerZoomButton(id) {
    const active = zoomedPrinterID === id;
    return `<button class="btn btn-sm" data-printer-zoom="${id}" aria-pressed="${active}" onclick="event.stopPropagation();togglePrinterZoom(${id})">${active ? 'Unzoom' : 'Zoom'}</button>`;
}

function refreshPrinterZoom() {
    if (zoomedPrinterID === null) return;
    const card = document.querySelector(`[data-printer-id="${zoomedPrinterID}"]`);
    if (!printers.some(p => p.config.id === zoomedPrinterID) || !card) { closePrinterZoom(); return; }
    card.classList.add('printer-zoomed');
    document.body.classList.add('printer-zoom-open');
    const button = card.querySelector('[data-printer-zoom]');
    if (button) { button.textContent = 'Unzoom'; button.setAttribute('aria-pressed', 'true'); }
}

function closePrinterZoom() {
    const id = zoomedPrinterID;
    zoomedPrinterID = null;
    document.querySelectorAll('.printer-zoomed').forEach(card => card.classList.remove('printer-zoomed'));
    document.body.classList.remove('printer-zoom-open');
    const button = id === null ? null : document.querySelector(`[data-printer-zoom="${id}"]`);
    if (button) { button.textContent = 'Zoom'; button.setAttribute('aria-pressed', 'false'); button.focus(); }
    if (printerZoomOwnsFullscreen) { printerZoomOwnsFullscreen = false; exitCameraFullscreen(); }
}

function togglePrinterZoom(id) {
    if (zoomedPrinterID === id) { closePrinterZoom(); return; }
    if (!printers.some(p => p.config.id === id)) return;
    closeCameraFocus();
    closePrinterZoom();
    zoomedPrinterID = id;
    refreshPrinterZoom();
    refreshDiagnostics();
    refreshLiveCameras();
    if (!currentCameraFullscreen() && document.documentElement?.requestFullscreen) {
        try {
            const root = document.documentElement;
            Promise.resolve(root.requestFullscreen()).then(() => {
                if (zoomedPrinterID === null) { exitCameraFullscreen(); return; }
                printerZoomOwnsFullscreen = currentCameraFullscreen() === root;
            }).catch(() => {}); // The card still fills the browser when fullscreen is unavailable.
        } catch (e) {}
    }
}

function printerZoomFullscreenChanged() {
    if (printerZoomOwnsFullscreen && !currentCameraFullscreen()) closePrinterZoom();
}
document.addEventListener('fullscreenchange', printerZoomFullscreenChanged);

// Camera focus uses the existing image element so enlarging it keeps the stream.
let focusedPrinterID = null;
let mobileCameraFocus = false;
let cameraOwnsFullscreen = false;
let cameraOrientationRequested = false;

function isMobileCameraDevice() {
    const device = typeof navigator === 'undefined' ? {} : navigator;
    return device.userAgentData?.mobile === true || /Android|iPhone|iPad|iPod|Mobile/i.test(device.userAgent || '') ||
        (device.maxTouchPoints > 0 && (device.platform === 'MacIntel' || window.matchMedia?.('(pointer: coarse)').matches));
}

function updateFullscreenButton() {
    const button = document.getElementById('dashboard-fullscreen');
    if (!button) return;
    const root = document.documentElement;
    button.hidden = !(root?.requestFullscreen || root?.webkitRequestFullscreen);
    const active = !!currentCameraFullscreen();
    button.textContent = active ? 'Exit full screen' : 'Full screen';
    button.setAttribute('aria-pressed', String(active));
}

async function toggleDashboardFullscreen() {
    try {
        if (currentCameraFullscreen()) {
            const exit = document.exitFullscreen || document.webkitExitFullscreen;
            await exit.call(document);
        } else {
            const root = document.documentElement;
            const request = root.requestFullscreen || root.webkitRequestFullscreen;
            await request.call(root);
        }
        updateFullscreenButton();
    } catch (e) { alert('Full screen is unavailable in this browser.'); }
}

document.addEventListener('fullscreenchange', updateFullscreenButton);
document.addEventListener('webkitfullscreenchange', updateFullscreenButton);
updateFullscreenButton();

function currentCameraFullscreen() { return document.fullscreenElement || document.webkitFullscreenElement; }

function exitCameraFullscreen() {
    try {
        const exit = document.exitFullscreen || document.webkitExitFullscreen;
        if (currentCameraFullscreen() && exit) Promise.resolve(exit.call(document)).catch(() => {});
    } catch (e) {}
}

function enterMobileCameraFullscreen() {
    // Fullscreen the stable document root: status updates can replace a card.
    // CSS limits the visible content to its focused camera.
    if (currentCameraFullscreen()) return;
    const root = document.documentElement;
    const request = root?.requestFullscreen;
    if (!request) return; // Video-only CSS landscape remains available.
    try {
        Promise.resolve(request.call(root, {navigationUI: 'hide'})).then(() => {
            // A request can finish after a quick return or switch to another
            // camera. Adopt it only while a mobile camera is still focused.
            if (!mobileCameraFocus) { exitCameraFullscreen(); return; }
            cameraOwnsFullscreen = currentCameraFullscreen() === root;
            if (cameraOwnsFullscreen && !cameraOrientationRequested && window.screen?.orientation?.lock) {
                cameraOrientationRequested = true;
                Promise.resolve(window.screen.orientation.lock('landscape')).catch(() => {});
            }
        }).catch(() => {}); // Unsupported/blocked fullscreen uses the CSS fallback.
    } catch (e) {}
}

function cameraFullscreenChanged() {
    if (cameraOwnsFullscreen && !currentCameraFullscreen()) closeCameraFocus();
}
document.addEventListener('fullscreenchange', cameraFullscreenChanged);
document.addEventListener('webkitfullscreenchange', cameraFullscreenChanged);

function cameraRemaining(printer) {
    const status = printer.status;
    if (!status || status.state === 'offline' || status.state === 'disconnected') return 'Unavailable';
    if (!status.job || !['printing', 'paused'].includes(status.state)) return '—';
    return formatTime(status.job.remaining_secs);
}

function toggleCameraFocus(printerId) {
    if (focusedPrinterID === printerId) { closeCameraFocus(); return; }
    if (getWebcamMode(printerId) !== 'live') return;
    closeCameraFocus();
    focusedPrinterID = printerId;
    mobileCameraFocus = !!isMobileCameraDevice();
    refreshCameraFocus();
    refreshPrinterZoom();
    refreshDiagnostics();
    refreshLiveCameras();
    if (mobileCameraFocus) enterMobileCameraFullscreen();
}

function cameraFocusKey(event, printerId) {
    if (event.key === 'Enter' || event.key === ' ') {
        event.preventDefault();
        toggleCameraFocus(printerId);
    }
}

function closeCameraFocus() {
    const oldID = focusedPrinterID;
    focusedPrinterID = null;
    mobileCameraFocus = false;
    if (cameraOrientationRequested) {
        cameraOrientationRequested = false;
        try { window.screen?.orientation?.unlock?.(); } catch (e) {}
    }
    if (cameraOwnsFullscreen) { cameraOwnsFullscreen = false; exitCameraFullscreen(); }
    document.querySelectorAll('.camera-focused').forEach(el => { el.classList.remove('camera-focused'); el.classList.remove('camera-mobile'); });
    document.body.classList.remove('camera-focus-open');
    if (oldID !== null) document.querySelector(`[data-printer-id="${oldID}"] .webcam-img`)?.focus();
}

function refreshCameraFocus() {
    if (focusedPrinterID === null) return;
    const printer = printers.find(p => p.config.id === focusedPrinterID);
    const wrapper = document.querySelector(`[data-printer-id="${focusedPrinterID}"] .webcam-wrapper`);
    if (!printer || printer.config.enabled === false || printer.config.maintenance || !wrapper || getWebcamMode(focusedPrinterID) !== 'live') {
        closeCameraFocus(); return;
    }
    wrapper.classList.add('camera-focused');
    if (mobileCameraFocus) wrapper.classList.add('camera-mobile');
    else wrapper.classList.remove('camera-mobile');
    document.body.classList.add('camera-focus-open');
    const remaining = cameraRemaining(printer);
    for (const selector of ['[data-camera-remaining]', '[data-camera-overlay-remaining]']) {
        const reading = wrapper.querySelector(selector);
        if (reading) reading.textContent = remaining;
    }
}

document.addEventListener('keydown', event => {
    if (event.key === 'Escape') { closeCameraFocus(); closePrinterZoom(); }
});

// Browser-local state alerts: establish a baseline without sounding, ignore
// connection failures, then repeat each pending printer's own sound until ack.
const printerAlerts = new Map();
const alertBuffers = new Map();
const ALERT_REPEAT_MS = 60000;
let alertAudioContext, activeAlertSource = null, activeAlertPrinter = null;
let alertSoundsEnabled = false, alertAudioLoading = false;
const mutedAlertPrinters = new Set();
let alertAudioNotice = '';

function printerAlertCondition(status) {
    const jobState = (status.job?.job_state || '').toUpperCase();
    const message = status.state_message || '';
    if (['paused', 'attention', 'error'].includes(status.state) && /filament|m600|run[ -]?out/i.test(message)) return 'Change filament';
    if (status.state === 'error' || status.state === 'attention' || jobState === 'ERROR') return 'Printer error';
    if (status.state === 'paused' || jobState === 'PAUSED') return 'Print paused';
    return '';
}

function observePrinterAlert(printer) {
    const cfg = printer.config, status = printer.status;
    if (!cfg.notification_sound || cfg.enabled === false || cfg.maintenance) {
        acknowledgePrinterAlert(cfg.id);
        printerAlerts.delete(cfg.id);
        return;
    }
    if (!status || ['offline', 'disconnected'].includes(status.state)) return;
    const condition = printerAlertCondition(status);
    const active = ['printing', 'paused'].includes(status.state);
    const jobState = (status.job?.job_state || '').toUpperCase();
    const finished = jobState === 'FINISHED';
    const cancelled = ['STOPPED', 'CANCELLED', 'CANCELED', 'ERROR'].includes(jobState);
    let record = printerAlerts.get(cfg.id);
    if (!record) {
        // Initial status establishes the baseline, even if already finished.
        printerAlerts.set(cfg.id, {condition, sawPrinting: active && !finished && !cancelled, reachedEnd: active && !finished && !cancelled && Math.round(status.job?.progress || 0) >= 100, pending: false, lastPlayed: 0, playCount: 0, generation: 0});
        return;
    }
    // Some PrusaLink firmware clears /job on completion before FINISHED is polled.
    // Require observed end-of-job progress as well as idle; never infer completion
    // from zero remaining time, an arbitrary idle transition, or a cancellation.
    const clearedAtEnd = status.state === 'idle' && !condition && !cancelled && record.reachedEnd && (!status.job || ['', 'IDLE', 'READY'].includes(jobState));
    const completed = record.sawPrinting && (finished || clearedAtEnd);
    const reason = condition && condition !== record.condition ? condition : completed ? 'Print finished' : '';
    record.condition = condition;
    if (completed) { record.sawPrinting = false; record.reachedEnd = false; }
    else if (active && !finished) {
        record.sawPrinting = !cancelled;
        record.reachedEnd = !cancelled && Math.round(status.job?.progress || 0) >= 100;
    }
    // Cancelled or cleared jobs end this print cycle without a completion alert.
    else if (!finished) { record.sawPrinting = false; record.reachedEnd = false; }
    if (reason) {
        record.reason = reason;
        record.pending = true;
        record.playCount = 0;
        record.lastPlayed = 0;
        record.generation++;
        if (activeAlertPrinter === cfg.id) stopAlertPlayback();
    }
}

function syncPrinterAlerts() {
    for (const id of printerAlerts.keys()) {
        if (!printers.some(p => p.config.id === id)) {
            acknowledgePrinterAlert(id);
            printerAlerts.delete(id);
            mutedAlertPrinters.delete(id);
        }
    }
    printers.forEach(observePrinterAlert);
    refreshCameraFocus();
    refreshPrinterZoom();
    refreshDiagnostics();
    refreshLiveCameras();
    renderBrowserAlerts();
}

function stopAlertPlayback() {
    const source = activeAlertSource;
    activeAlertSource = null;
    activeAlertPrinter = null;
    if (source) {
        source.onended = null;
        try { source.stop(); } catch (e) {}
        source.disconnect();
    }
}

function acknowledgePrinterAlert(id) {
    const record = printerAlerts.get(id);
    if (record) { record.pending = false; record.generation++; }
    if (activeAlertPrinter === id) stopAlertPlayback();
    renderBrowserAlerts();
}

function toggleAlertMute(id) {
    if (mutedAlertPrinters.has(id)) mutedAlertPrinters.delete(id);
    else mutedAlertPrinters.add(id);
    if (activeAlertPrinter === id) stopAlertPlayback();
    const record = printerAlerts.get(id);
    if (record && !mutedAlertPrinters.has(id)) record.lastPlayed = 0;
    renderBrowserAlerts();
    tickPrinterAlerts();
}

function renderBrowserAlerts() {
    // Pending acknowledgement, not audio playback or current printer state,
    // controls the card highlight. Reapply after incremental/card rebuilds.
    for (const printer of printers) {
        const card = document.querySelector(`[data-printer-id="${printer.config.id}"]`);
        if (!card) continue;
        if (printerAlerts.get(printer.config.id)?.pending) card.classList.add('card-alert-pending');
        else card.classList.remove('card-alert-pending');
    }
    const controls = document.getElementById('browser-alert-controls');
    if (!controls) return;
    controls.hidden = (alertSoundsEnabled && !alertAudioNotice) || !printers.some(p => p.config.notification_sound && p.config.enabled !== false && !p.config.maintenance);
    document.getElementById('enable-alert-sounds').hidden = alertSoundsEnabled;
    document.getElementById('browser-alert-notice').textContent = alertAudioNotice;
    document.querySelectorAll('[data-alert-printer]').forEach(el => {
        const id = Number(el.dataset.alertPrinter), record = printerAlerts.get(id);
        const printer = printers.find(p => p.config.id === id);
        const signature = JSON.stringify([printer?.config.notification_sound, printer?.config.enabled, printer?.config.maintenance,
            printer?.config.name, alertSoundsEnabled, mutedAlertPrinters.has(id), record?.pending, record?.reason]);
        if (el.dataset.alertSignature === signature) return;
        el.dataset.alertSignature = signature;
        el.textContent = '';
        if (!printer?.config.notification_sound || printer.config.enabled === false || printer.config.maintenance) return;
        if (alertSoundsEnabled) {
            const muted = mutedAlertPrinters.has(id);
            const mute = document.createElement('button');
            mute.className = 'btn btn-sm';
            mute.textContent = muted ? 'Unmute' : 'Mute';
            mute.setAttribute('aria-pressed', String(muted));
            mute.setAttribute('aria-label', `${mute.textContent} ${printer.config.name}`);
            mute.onclick = () => toggleAlertMute(id);
            el.appendChild(mute);
            const notice = document.createElement('span');
            notice.className = 'printer-sound-status';
            notice.textContent = muted ? 'Sounds muted' : 'Sounds ready';
            el.appendChild(notice);
        }
        if (record?.pending) {
            const button = document.createElement('button');
            button.className = 'btn btn-sm btn-alert-ack';
            button.textContent = 'Acknowledge Alert';
            button.title = record.reason;
            button.onclick = () => acknowledgePrinterAlert(id);
            el.appendChild(button);
        }
    });
}

async function enableAlertSounds() {
    const button = document.getElementById('enable-alert-sounds');
    button.disabled = true;
    try {
        if (!alertAudioContext || alertAudioContext.state === 'closed') {
            const Context = window.AudioContext || window.webkitAudioContext;
            if (!Context) throw Error('Web Audio unavailable');
            alertAudioContext = new Context();
            alertAudioContext.addEventListener('statechange', () => {
                if (alertSoundsEnabled && alertAudioContext.state !== 'running') {
                    alertSoundsEnabled = false;
                    stopAlertPlayback();
                    alertAudioNotice = 'Audio paused by browser. Tap Enable sounds to resume.';
                    renderBrowserAlerts();
                }
            });
        }
        // Unlock silently during the user's gesture, as on Prusa Print Monitor.
        const resumed = alertAudioContext.resume();
        const silence = alertAudioContext.createBufferSource();
        silence.buffer = alertAudioContext.createBuffer(1, 1, alertAudioContext.sampleRate);
        silence.connect(alertAudioContext.destination);
        silence.onended = () => silence.disconnect();
        silence.start();
        await resumed;
        if (alertAudioContext.state !== 'running') throw Error('Audio suspended');
        alertSoundsEnabled = true;
        alertAudioNotice = '';
        printerAlerts.forEach(record => { record.lastPlayed = 0; });
        renderBrowserAlerts();
        tickPrinterAlerts();
    } catch (e) {
        alertSoundsEnabled = false;
        alertAudioNotice = 'Unable to enable audio. Tap Enable sounds to retry.';
        renderBrowserAlerts();
    } finally { button.disabled = false; }
}

function alertSoundLimitReached(id, record) {
    const limit = printers.find(p => p.config.id === id)?.config.notification_sound_limit || 0;
    return limit > 0 && (record.playCount || 0) >= limit;
}

async function tickPrinterAlerts() {
    if (!alertSoundsEnabled || activeAlertSource || alertAudioLoading) return;
    const now = Date.now();
    const due = [...printerAlerts.entries()].filter(([id, r]) => r.pending && !mutedAlertPrinters.has(id) && !alertSoundLimitReached(id, r) &&
        (r.lastPlayed === 0 || now - r.lastPlayed >= ALERT_REPEAT_MS)).sort((a, b) => a[1].lastPlayed - b[1].lastPlayed);
    for (const [id, record] of due) {
        const printer = printers.find(p => p.config.id === id);
        const sound = printer?.config.notification_sound;
        if (!sound || printer.config.maintenance || printer.config.enabled === false) continue;
        const generation = record.generation;
        alertAudioLoading = true;
        try {
            let buffer = alertBuffers.get(sound);
            if (!buffer) {
                const response = await fetch(`/sounds/${encodeURIComponent(sound)}`);
                if (!response.ok) throw Error('Cannot load sound');
                buffer = await alertAudioContext.decodeAudioData(await response.arrayBuffer());
                alertBuffers.set(sound, buffer);
            }
            // Ack, mute, removal or a newer state can occur while loading.
            if (!alertSoundsEnabled || mutedAlertPrinters.has(id) || !record.pending || record.generation !== generation || alertSoundLimitReached(id, record) ||
                !printers.some(p => p.config.id === id && p.config.notification_sound === sound && !p.config.maintenance && p.config.enabled !== false)) return;
            const source = alertAudioContext.createBufferSource();
            source.buffer = buffer;
            source.connect(alertAudioContext.destination);
            activeAlertSource = source;
            activeAlertPrinter = id;
            source.onended = () => {
                source.disconnect();
                if (activeAlertSource === source) { activeAlertSource = null; activeAlertPrinter = null; }
            };
            source.start();
            record.playCount = (record.playCount || 0) + 1;
            record.lastPlayed = Date.now();
        } catch (e) {
            stopAlertPlayback();
            alertSoundsEnabled = false;
            alertAudioNotice = 'Sound could not play. Tap Enable sounds to retry.';
            renderBrowserAlerts();
        } finally { alertAudioLoading = false; }
        return; // Queue simultaneous printer alerts rather than overlapping audio.
    }
}

setInterval(tickPrinterAlerts, 1000);


// Initialize
syncDashboardView();
fetch('/api/settings').then(r => r.json()).then(settings => {
    snapshotInterval = parseInt(settings.snapshot_interval) || 10;
    hideWebcamWhenUnreachable = settings.hide_webcam_when_unreachable === '1';
    hidePrinterWhenUnreachable = settings.hide_printer_when_unreachable === '1';
    restartSnapshotTimer();
    // This races connectSSE() below, which triggers its own fetchPrinters()
    // as soon as the connection opens - real network, that often resolves
    // before this fetch does, rendering cards with hideWebcamWhenUnreachable
    // still at its default (false). Force a re-render now that the real
    // value is in, so a card built with the wrong default doesn't just sit
    // there until some unrelated state change happens to rebuild it.
    prevPrinterIDs = [];
    updateDashboard();
}).catch(() => {
    restartSnapshotTimer();
});

fetch('/api/version').then(r => r.json()).then(data => {
    const el = document.getElementById('app-version');
    if (el && data.version) el.textContent = data.version.startsWith('v') ? data.version : 'v' + data.version;
}).catch(() => {});

connectSSE();
