// The client for `codexbar serve`: one method per route the extension asks
// for usage, cost, health, Machine Sync and accounts. It owns the URLs, reads
// the JSON answers, and turns every failure into a ServeError. The HTTP itself
// is an injected transport (httptransport.js), so the Node tests can exercise
// all of this without GJS.
//
// transport(request, cb): request is {method, url, headers, body, timeoutSecs},
// where headers is an object or null, body a string or null, and timeoutSecs a
// number or null for the transport's default. It answers cb({status, body})
// for any HTTP answer, or cb(null, error) when none came; error.timedOut says
// the wait ran out.

import {ACTION_TOKEN_HEADER} from './accountactions.js';
import {readReport} from './clicompat.js';

export class ServeError extends Error {
    // status: the HTTP error status, or null when no HTTP error came back.
    // reason: serve's machine-readable `reason`, or null.
    constructor(message, {status = null, reason = null, timedOut = false} = {}) {
        super(message);
        this.name = 'ServeError';
        this.status = status;
        this.reason = reason;
        this.timedOut = timedOut;
    }
}

// Calls a consumer once. What it throws is its own bug: reported here, never
// handed back to it as a failed request.
function callConsumer(cb, outcome) {
    try {
        cb(...outcome);
    } catch (e) {
        console.error('usagebar: a request callback failed:', e);
    }
}

// Requests that are out, by key: a call whose key is already waiting joins it
// instead of sending again. Also used by statusfeeds.js.
export class InFlight {
    constructor() {
        this._waiting = new Map();
        this.closed = false;
    }

    // send(settle) starts the request; settle(...outcome) ends it. Only the
    // first settle counts. The key is free again before the callbacks run, so
    // one of them can start a new request.
    run(key, cb, send) {
        if (this.closed)
            return;
        const waiting = this._waiting.get(key);
        if (waiting) {
            waiting.push(cb);
            return;
        }
        const callbacks = [cb];
        this._waiting.set(key, callbacks);
        let settled = false;
        send((...outcome) => {
            if (settled || this.closed)
                return;
            settled = true;
            this._waiting.delete(key);
            for (const callback of callbacks) {
                // A callback may close the client; the rest then stay silent.
                if (this.closed)
                    return;
                callConsumer(callback, outcome);
            }
        });
    }

    close() {
        this.closed = true;
        this._waiting.clear();
    }
}

function nonBlank(value) {
    return typeof value === 'string' && value.trim() ? value : null;
}

function transportError(error) {
    return new ServeError(nonBlank(error?.message) ?? 'The request to serve failed.',
        {timedOut: error?.timedOut === true});
}

// One transport answer → [result, error].
function readAnswer(response, error, read) {
    if (error || !response)
        return [null, transportError(error)];
    let payload = null;
    let isJSON = true;
    try {
        payload = JSON.parse(response.body);
    } catch {
        isJSON = false;
    }
    if (response.status !== 200) {
        return [null, new ServeError(
            nonBlank(payload?.error) ?? `Serve answered HTTP ${response.status}.`,
            {status: response.status, reason: typeof payload?.reason === 'string' ? payload.reason : null})];
    }
    if (!isJSON)
        return [null, new ServeError('Serve’s answer wasn’t valid JSON.')];
    return [read(payload), null];
}

const raw = payload => payload;
const rows = payload => Array.isArray(payload) ? payload : [];

export class ServeClient {
    // port(): the port serve listens on, or 0/undefined while it isn't running.
    // Every method ends with cb(result, error), one of the two null.
    constructor({transport, port}) {
        this._transport = transport;
        this._port = port;
        this._inFlight = new InFlight();
    }

    // accountRows only for a serve that advertised ACCOUNT_ROWS_CAPABILITY.
    usage({accountRows = false} = {}, cb) {
        this._request({path: accountRows ? '/usage?accounts=all' : '/usage', read: rows}, cb);
    }

    cost({provider, days}, cb) {
        this._request({path: `/cost?provider=${encodeURIComponent(provider)}&days=${days}`, read: rows}, cb);
    }

    // The capability report. A CLI that sends none is a success with a null
    // result, so test the error, not the result.
    health(cb) {
        this._request({path: '/health', read: readReport}, cb);
    }

    // refresh pulls new blobs first; without it serve answers from its cache.
    syncStatus({refresh = false} = {}, cb) {
        this._request({path: refresh ? '/sync/status?refresh=1' : '/sync/status'}, cb);
    }

    syncPush(cb) {
        this._request({method: 'POST', path: '/sync/push'}, cb);
    }

    accountKinds(cb) {
        this._request({path: '/accounts/kinds'}, cb);
    }

    // `request` comes from accountactions.js and its neighbours. Its body can
    // hold a key and the header holds serve's secret: neither is ever logged,
    // and two actions are always two requests.
    accountAction({method, path, body = null}, {actionToken = null, timeoutSecs = null} = {}, cb) {
        this._request({
            method,
            path,
            headers: actionToken ? {[ACTION_TOKEN_HEADER]: actionToken} : null,
            body: body === null ? null : JSON.stringify(body),
            timeoutSecs,
            shared: false,
        }, cb);
    }

    // No callback fires after this, and later calls do nothing.
    close() {
        this._inFlight.close();
    }

    _request({method = 'GET', path, headers = null, body = null, timeoutSecs = null, read = raw, shared = true}, cb) {
        if (this._inFlight.closed)
            return;
        const port = this._port();
        if (!port) {
            callConsumer(cb, [null, new ServeError('serve not running')]);
            return;
        }
        const key = shared ? `${port} ${method} ${path}` : Symbol('unshared');
        const url = `http://127.0.0.1:${port}${path}`;
        this._inFlight.run(key, cb, settle => {
            try {
                this._transport({method, url, headers, body, timeoutSecs},
                    (response, error) => settle(...readAnswer(response, error, read)));
            } catch (e) {
                settle(null, transportError(e));
            }
        });
    }
}
