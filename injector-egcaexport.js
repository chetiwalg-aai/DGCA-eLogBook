// Runs on https://iamatc.aai.aero/atc/egca-export (isolated world).
//
// The portal's own "Send to Extension" button does all the work: row
// selection, building the full rows on the server, validation and error
// highlighting. egca-bridge-main.js (MAIN world) answers the portal's
// extension messages and forwards the rows here via window.postMessage.
// This script only:
//   - receives those rows and writes them to the shared DGCA queue
//     (replacing the queue, as before),
//   - refuses when a fill session is running or the queue belongs to a
//     different portal user,
//   - shows a small panel with the queue size and a Clear button.
(function () {
    'use strict';

    if (!window.DGCA) {
        console.error('[dgca-injector] window.DGCA is not defined — this script must load ' +
            'AFTER the shared DGCA content script on this page. Check manifest.json load order.');
        return;
    }
    const { sortQueue } = window.DGCA;

    const REQ = 'DGCA_EGCA_PUSH_ROWS';
    const RES = 'DGCA_EGCA_PUSH_RESULT';

    // ── Row helpers ──────────────────────────────────────────────────────
    function normaliseEgcaDate(dateStr) {
        const s = String(dateStr || '').trim();
        if (/^\d{2}-\d{2}-\d{4}$/.test(s)) return s;
        if (/^\d{2}\/\d{2}\/\d{4}$/.test(s)) return s.replace(/\//g, '-');
        return s;
    }

    function rowId(date, station, timeFrom, timeTo, dutyType) {
        return `${date}|${station}|${timeFrom}|${timeTo}|${dutyType}`;
    }

    // Server rows are keyed by internal names (FROM_DATE, ICAO_CODE, ...).
    function normaliseServerRow(r) {
        const raw = Object.assign({}, r);
        const date = normaliseEgcaDate(raw.FROM_DATE);
        raw.FROM_DATE = date;
        if (raw.TO_DATE) raw.TO_DATE = normaliseEgcaDate(raw.TO_DATE);
        const station = String(raw.ICAO_CODE || '').trim().toUpperCase();
        return {
            id: rowId(date, station, raw.START_TIME || '', raw.END_TIME || '', raw.TYPE_OF_DUTY || ''),
            date, ...raw
        };
    }

    // ── Portal user ──────────────────────────────────────────────────────
    function getAaiUser() {
        try {
            // Top-bar menu header: name, then "E2 • EMP 10024131".
            const head = document.querySelector(
                'ul[aria-labelledby="topbarExtraMenu"] li.border-bottom');
            if (!head) return null;
            const divs = head.querySelectorAll('div');
            const name = (divs[0]?.textContent || '').replace(/\s+/g, ' ').trim();
            const sub = (divs[1]?.textContent || '').replace(/\s+/g, ' ').trim();
            const m = sub.match(/EMP\s*(\d+)/i);
            const loginId = m ? 'EMP ' + m[1] : sub;
            if (!loginId && !name) return null;
            return { name: name || loginId, loginId: loginId || name };
        } catch (_) { return null; }
    }

    function isUserMismatch(currentUser, queueUser, existingRowCount) {
        return !!(existingRowCount > 0 && queueUser && currentUser &&
            queueUser.loginId && currentUser.loginId &&
            queueUser.loginId !== currentUser.loginId);
    }

    // ── Queue ────────────────────────────────────────────────────────────
    async function importRowsToQueue(serverRows) {
        if (!Array.isArray(serverRows) || serverRows.length === 0) return { status: 'no_rows' };
        const newRows = serverRows
            .filter(r => r && typeof r === 'object')
            .map(normaliseServerRow);
        if (newRows.length === 0) return { status: 'no_rows' };

        const currentUser = getAaiUser();
        const data = await chrome.storage.local.get([
            'dgca_pending_rows', 'dgca_queue_user', 'dgca_session_running'
        ]);
        const existing = data?.dgca_pending_rows || [];
        const queueUser = data?.dgca_queue_user || null;

        if (data?.dgca_session_running) return { status: 'session_running' };
        if (isUserMismatch(currentUser, queueUser, existing.length)) {
            return {
                status: 'user_mismatch',
                queueUserName: queueUser.name,
                currentUserName: currentUser.name
            };
        }

        // Overwrite: each send replaces the whole queue.
        const { rows: sorted, statuses: sortedStatus, errors: sortedErrors } =
            sortQueue(newRows, newRows.map(() => 'pending'), {});

        await chrome.storage.local.set({
            dgca_pending_rows: sorted,
            dgca_row_status: sortedStatus,
            dgca_row_errors: sortedErrors,
            dgca_row_timings: {},
            dgca_session_ts: Date.now(),
            dgca_queue_user: currentUser || queueUser || null,
        });
        return { status: 'ok', count: sorted.length };
    }

    function toPortalResponse(result) {
        switch (result.status) {
            case 'ok':
                return { ok: true, count: result.count };
            case 'no_rows':
                return { ok: false, error: 'No rows were received.' };
            case 'session_running':
                return { ok: false, error: 'A fill session is running on the DGCA tab — wait for it to finish or abort it there.' };
            case 'user_mismatch':
                return { ok: false, error: `The queue is for ${result.queueUserName} — clear it (🗑 Clear, bottom-left) before adding as ${result.currentUserName}.` };
            default:
                return { ok: false, error: 'Unexpected result while saving rows.' };
        }
    }

    // The MAIN-world bridge posts {type: REQ, id, rows}; reply with RES.
    window.addEventListener('message', async function (e) {
        if (e.source !== window || !e.data || e.data.type !== REQ) return;
        const id = e.data.id;
        let response;
        try {
            response = toPortalResponse(await importRowsToQueue(e.data.rows));
        } catch (err) {
            console.error('[DGCA] Failed to queue rows:', err);
            response = { ok: false, error: 'Failed to save rows to the queue: ' + (err && err.message || err) };
        }
        window.postMessage({ type: RES, id, response }, window.location.origin);
        refreshPanel();
    });

    async function clearQueue() {
        try {
            const data = await chrome.storage.local.get(['dgca_session_running']);
            if (data?.dgca_session_running) {
                showStatus('A fill session is running on the DGCA tab — wait for it to finish or abort it there.', 'error');
                return;
            }
        } catch (_) { }
        if (!confirm('Clear the entire DGCA queue?')) return;
        try {
            await chrome.storage.local.remove([
                'dgca_pending_rows', 'dgca_row_status', 'dgca_row_errors',
                'dgca_row_timings', 'dgca_session_ts', 'dgca_queue_user',
            ]);
        } catch (err) {
            console.error('[DGCA] Failed to clear queue:', err);
            showStatus('Failed to clear queue. Please try again.', 'error');
        }
    }

    // ── Panel: queue size + Clear ────────────────────────────────────────
    function injectStyle() {
        if (document.getElementById('dgca-panel-style')) return;
        const style = document.createElement('style');
        style.id = 'dgca-panel-style';
        style.textContent = `
            /* Portal elements we hide: the page header card (title, help,
               CSV button) and the "official extension only" notice. */
            .egca-head, .dgca-hide { display: none !important; }
            .alert:has(> i.bi-shield-check) { display: none !important; }
            .dgca-panel {
                position: fixed; left: 16px; bottom: 16px; z-index: 999997;
                width: 210px; max-width: calc(100vw - 32px);
                font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif;
                font-size: 11px; color: #e0e0e0;
                background: linear-gradient(165deg, #1c2a4f, #131b34);
                border: 1px solid #2a3a5e; border-radius: 12px;
                box-shadow: 0 12px 32px rgba(0,0,0,.4);
                padding: 8px; display: flex; flex-direction: column; gap: 6px;
            }
            .dgca-panel--hidden { display: none !important; }
            .dgca-panel-title { font-weight: 700; }
            .dgca-queue-count { color: #8bc34a; font-weight: 600; }
            .dgca-queue-user { color: #aab0c0; }
            .dgca-clear-queue-btn {
                border: 1px solid #4a4a6e; border-radius: 6px; padding: 5px 6px;
                font-size: 10px; font-weight: 600; cursor: pointer;
                background: #23233a; color: #cfd3e0;
            }
            .dgca-clear-queue-btn:disabled { opacity: .4; cursor: not-allowed; }
            .dgca-status-msg {
                font-size: 10px; font-weight: 600; line-height: 1.3;
                padding: 5px 6px; border-radius: 6px; display: none;
            }
            .dgca-status-msg--error { background: #3a1f1f; border: 1px solid #6b2e2e; color: #f28b82; display: block; }
        `;
        document.head.appendChild(style);
    }

    function buildPanel() {
        if (document.getElementById('dgca-panel')) return;
        const panel = document.createElement('div');
        panel.id = 'dgca-panel';
        panel.className = 'dgca-panel dgca-panel--hidden';
        panel.innerHTML = `
            <span class="dgca-panel-title">✈ eLogBook Assist Extension</span>
            <span id="dgca-queue-count" class="dgca-queue-count"></span>
            <span id="dgca-queue-user" class="dgca-queue-user"></span>
            <button type="button" id="dgca-clear-queue-btn" class="dgca-clear-queue-btn" disabled>🗑 Clear</button>
            <span id="dgca-status" class="dgca-status-msg"></span>
        `;
        document.body.appendChild(panel);
        panel.querySelector('#dgca-clear-queue-btn').addEventListener('click', clearQueue);
    }

    function showStatus(text, kind) {
        const el = document.getElementById('dgca-status');
        if (!el) return;
        el.textContent = text;
        el.className = `dgca-status-msg dgca-status-msg--${kind}`;
        clearTimeout(showStatus._t);
        showStatus._t = setTimeout(() => { el.className = 'dgca-status-msg'; }, 8000);
    }

    async function refreshPanel() {
        try {
            const panel = document.getElementById('dgca-panel');
            if (!panel) return;
            const data = await chrome.storage.local.get([
                'dgca_pending_rows', 'dgca_queue_user', 'dgca_session_running'
            ]);
            const n = (data?.dgca_pending_rows || []).length;
            const running = !!data?.dgca_session_running;
            const queueUser = data?.dgca_queue_user || null;
            panel.classList.toggle('dgca-panel--hidden', n === 0);
            panel.querySelector('#dgca-queue-count').textContent =
                `${n} row${n === 1 ? '' : 's'} in queue`;
            const mismatch = isUserMismatch(getAaiUser(), queueUser, n);
            panel.querySelector('#dgca-queue-user').textContent = queueUser
                ? (mismatch ? `⚠ Queue is for ${queueUser.name}` : queueUser.name) : '';
            const btn = panel.querySelector('#dgca-clear-queue-btn');
            btn.disabled = n === 0 || running;
            btn.title = running ? 'Cannot clear while a fill session is running on the DGCA tab' : '';
        } catch (_) { }
    }

    // Fallback for browsers without :has() support: tag the notice by text.
    function hidePortalNotice() {
        document.querySelectorAll('.alert').forEach(el => {
            if (/official iAMATC eGCA Autofill extension/i.test(el.textContent))
                el.classList.add('dgca-hide');
        });
    }

    // The portal rewrites the dock title ("Extension v… connected", "Checking
    // for the extension…") on every state change, so keep it pinned.
    const DOCK_TITLE = 'DGCA eLogBook Assist Extension';
    function pinDockTitle() {
        const el = document.getElementById('egcaDockTitle');
        if (!el) return;
        const apply = () => { if (el.textContent !== DOCK_TITLE) el.textContent = DOCK_TITLE; };
        apply();
        // Setting textContent inside the callback re-triggers it once; the
        // equality check above stops the loop.
        new MutationObserver(apply).observe(el, { childList: true, characterData: true, subtree: true });
    }

    function setup() {
        injectStyle();
        hidePortalNotice();
        pinDockTitle();
        buildPanel();
        refreshPanel();
        chrome.storage.local.onChanged.addListener((changes, area) => {
            if (area === 'local' &&
                (changes.dgca_pending_rows || changes.dgca_queue_user || changes.dgca_session_running)) {
                refreshPanel();
            }
        });
    }

    if (document.readyState === 'loading')
        document.addEventListener('DOMContentLoaded', setup);
    else setup();
})();
