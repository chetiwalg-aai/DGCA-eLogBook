// MAIN-world content script. Runs on https://iamatc.aai.aero/atc/egca-export
// at document_start, BEFORE the portal's own script.
//
// The portal's "Send to Extension" button talks to the official extension via
//   chrome.runtime.sendMessage(EXTENSION_ID, {action: "ping"})
//   chrome.runtime.sendMessage(EXTENSION_ID, {action: "pushRows", rows})
// Our extension has a different ID, so the portal would report "Extension not
// detected" and hide the button. This script answers those two messages
// itself and hands the rows to the isolated-world injector (via
// window.postMessage), which writes them to the DGCA queue.
//
// Chrome / Edge: the portal uses chrome.runtime.sendMessage (shimmed below).
// Firefox: the portal instead looks for window.iamatcEgcaBridge with a
// `version` and pushRows(jsonString, callback(jsonString)) (also defined
// below). Both paths share the same push() helper. Defining both is harmless:
// each browser's code path on the portal ignores the other one.
(function () {
    'use strict';

    // The portal refuses extensions older than its MIN_VERSION (currently
    // 3.0.0). Report a high version so a future bump doesn't break this.
    var BRIDGE_VERSION = '99.0.0';
    var REQ = 'DGCA_EGCA_PUSH_ROWS';
    var RES = 'DGCA_EGCA_PUSH_RESULT';
    var pending = {};
    var seq = 0;

    window.addEventListener('message', function (e) {
        if (e.source !== window || !e.data || e.data.type !== RES) return;
        var cb = pending[e.data.id];
        if (!cb) return;
        delete pending[e.data.id];
        cb(e.data.response);
    });

    function push(rows, callback) {
        var id = ++seq;
        pending[id] = callback;
        window.postMessage({ type: REQ, id: id, rows: rows }, window.location.origin);
    }

    function sendMessage(extensionId, message, callback) {
        // Support sendMessage(id, msg) and sendMessage(msg, cb) call shapes.
        if (typeof extensionId !== 'string') {
            callback = message; message = extensionId;
        }
        if (typeof callback !== 'function') callback = function () { };
        var action = message && message.action;

        if (action === 'ping') {
            setTimeout(function () { callback({ ok: true, version: BRIDGE_VERSION }); }, 0);
            return;
        }
        if (action === 'pushRows') {
            push(message.rows, callback);
            return;
        }
        setTimeout(function () { callback({ ok: false, error: 'Unsupported action.' }); }, 0);
    }

    var runtime = { sendMessage: sendMessage, id: 'dgca-egca-bridge', lastError: undefined };
    try {
        if (!window.chrome) window.chrome = {};
        Object.defineProperty(window.chrome, 'runtime', {
            value: runtime, configurable: true, writable: true, enumerable: true
        });
    } catch (e) {
        try { window.chrome.runtime = runtime; } catch (_) {
            console.warn('[dgca-bridge] could not install chrome.runtime shim', e);
        }
    }

    // ── Firefox bridge ───────────────────────────────────────────────────
    try {
        Object.defineProperty(window, 'iamatcEgcaBridge', {
            configurable: true,
            value: {
                version: BRIDGE_VERSION,
                pushRows: function (rowsJson, callback) {
                    var rows;
                    try { rows = JSON.parse(rowsJson); } catch (e) {
                        callback(JSON.stringify({ ok: false, error: 'Invalid rows payload.' }));
                        return;
                    }
                    push(rows, function (response) { callback(JSON.stringify(response)); });
                }
            }
        });
    } catch (e) {
        console.warn('[dgca-bridge] could not install Firefox bridge', e);
    }
})();
