// The client for `codexbar serve`: one method per route the extension asks
// for usage, cost, health, Machine Sync and accounts. It owns the URLs, reads
// the JSON answers, and turns every failure into a ServeError. The HTTP itself
// is an injected transport (httptransport.js), so the Node tests can exercise
// all of this without GJS.
//
// The client also knows what this serve can do: the last capability report
// (/health) and, for a CLI that sends none, what GET /sync/status told. While
// Machine Sync isn't supported, no /sync/* request leaves here.
//
// transport(request, cb): request is {method, url, headers, body, timeoutSecs},
// where headers is an object or null, body a string or null, and timeoutSecs a
// number or null for the transport's default. It answers cb({status, body})
// for any HTTP answer, or cb(null, error) when none came; error.timedOut says
// the wait ran out.

import {ACTION_TOKEN_HEADER} from './accountactions.js';
import {featureState, readReport, syncProbeFromHttpStatus} from './clicompat.js';
import {InFlight, callConsumer} from './inflight.js';

// ServeError reasons this client gives itself; every other one is serve's.
// This serve has no Machine Sync.
export const REASON_UNSUPPORTED = 'unsupported';
// This Machine isn't in a Sync Group. Serve can send it too.
export const REASON_NOT_PAIRED = 'not_paired';

export class ServeError extends Error {
    // status: the HTTP error status, or null when no HTTP error came back.
    // reason: serve's machine-readable `reason`, one of the constants above, or null.
    constructor(message, {status = null, reason = null, timedOut = false} = {}) {
        super(message);
        this.name = 'ServeError';
        this.status = status;
        this.reason = reason;
        this.timedOut = timedOut;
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

function withReason(error, reason) {
    return new ServeError(error.message, {status: error.status, reason, timedOut: error.timedOut});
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
        this._epoch = 0; // counts serve's restarts
        this._actions = 0; // account actions still waiting for an answer
        this._report = null;
        this._syncProbe = null;
    }

    get running() {
        return !!this._port();
    }

    // Whether serve may be in the middle of an account action.
    get actionPending() {
        return this._actions > 0;
    }

    // The last capability report, or null (none yet, or a CLI that sends none).
    get report() {
        return this._report;
    }

    // 'available', 'needs-upgrade' or 'unknown' (serve hasn't answered yet).
    get syncSupport() {
        return featureState('machineSync', {report: this._report, probe: this._syncProbe}).state;
    }

    // Serve (re)started, maybe as another CLI version. The last report stays
    // until the new one arrives, so a restart doesn't flip the cards. Answers
    // to older requests still reach their callers but say nothing about this
    // serve, and later calls never join those requests.
    serveRestarted() {
        this._epoch++;
        this._syncProbe = null;
    }

    // accountRows only for a serve that advertised ACCOUNT_ROWS_CAPABILITY.
    usage({accountRows = false}, cb) {
        this._request({path: accountRows ? '/usage?accounts=all' : '/usage', read: rows}, cb);
    }

    cost({provider, days}, cb) {
        this._request({path: `/cost?provider=${encodeURIComponent(provider)}&days=${days}`, read: rows}, cb);
    }

    // The capability report. A CLI that sends none is a success with a null
    // result, so test the error, not the result.
    health(cb) {
        this._request({
            path: '/health',
            read: readReport,
            settled: (report, error, current) => {
                if (!error && current)
                    this._report = report;
                return error;
            },
        }, cb);
    }

    // refresh pulls new blobs first; without it serve answers from its cache.
    syncStatus({refresh = false}, cb) {
        this._syncRequest({
            path: refresh ? '/sync/status?refresh=1' : '/sync/status',
            settled: (_payload, error, current) => {
                const probe = syncProbeFromHttpStatus(error ? error.status : 200);
                if (probe === null || !current)
                    return error;
                this._syncProbe = probe;
                return error && this.syncSupport === 'needs-upgrade'
                    ? withReason(error, REASON_UNSUPPORTED) : error;
            },
        }, cb);
    }

    syncPush(cb) {
        this._syncRequest({
            method: 'POST',
            path: '/sync/push',
            // A 409 without a reason is an older CLI saying "not paired".
            settled: (_result, error) => error?.status === 409 && !error.reason
                ? withReason(error, REASON_NOT_PAIRED) : error,
        }, cb);
    }

    accountKinds(cb) {
        this._request({path: '/accounts/kinds'}, cb);
    }

    // One provider's token accounts (accountactions.js readAccounts). Never
    // shared: a call after an account change must not get an answer that was
    // requested before it.
    accounts(provider, cb) {
        this._request({path: `/accounts?provider=${encodeURIComponent(provider)}`, shared: false}, cb);
    }

    // `request` comes from accountactions.js and its neighbours. Its body can
    // hold a key and the header holds serve's secret: neither is ever logged,
    // and two actions are always two requests.
    accountAction({method, path, body = null}, {actionToken = null, timeoutSecs = null}, cb) {
        if (this.running && !this._inFlight.closed)
            this._actions++;
        this._request({
            method,
            path,
            headers: actionToken ? {[ACTION_TOKEN_HEADER]: actionToken} : null,
            body: body === null ? null : JSON.stringify(body),
            timeoutSecs,
            shared: false,
            settled: (_result, error) => {
                this._actions--;
                return error;
            },
        }, cb);
    }

    // No callback fires after this, and later calls do nothing.
    close() {
        this._inFlight.close();
    }

    _syncRequest(request, cb) {
        if (this._inFlight.closed)
            return;
        if (this.syncSupport === 'needs-upgrade') {
            callConsumer(cb, [null, new ServeError('This codexbar has no Machine Sync.',
                {reason: REASON_UNSUPPORTED})]);
            return;
        }
        this._request(request, cb);
    }

    // settled(result, error, current) sees the first answer before any caller
    // does and returns the error they get; `current` is false when serve
    // restarted after the request went out.
    _request({
        method = 'GET', path, headers = null, body = null, timeoutSecs = null,
        read = raw, shared = true, settled = (_result, error) => error,
    }, cb) {
        if (this._inFlight.closed)
            return;
        const port = this._port();
        if (!port) {
            callConsumer(cb, [null, new ServeError('serve not running')]);
            return;
        }
        const epoch = this._epoch;
        const key = shared ? `${epoch} ${port} ${method} ${path}` : Symbol('unshared');
        const url = `http://127.0.0.1:${port}${path}`;
        this._inFlight.run(key, cb, settle => {
            let answered = false;
            const answer = (result, error) => {
                if (answered || this._inFlight.closed)
                    return;
                answered = true;
                settle(result, settled(result, error, epoch === this._epoch));
            };
            try {
                this._transport({method, url, headers, body, timeoutSecs},
                    (response, error) => answer(...readAnswer(response, error, read)));
            } catch (e) {
                answer(null, transportError(e));
            }
        });
    }
}
