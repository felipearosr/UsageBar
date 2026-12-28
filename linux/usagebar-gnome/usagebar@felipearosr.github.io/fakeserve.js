// A stand-in for `codexbar serve`: a ServeClient transport (serveclient.js)
// that answers from canned payloads, optionally in front of a real transport.
// The Node tests and the UI smoke (uismoke.js) share it. It does not ship:
// no module of a build imports it.
//
// Keys are 'GET /sync/status' (any query) or 'GET /sync/status?refresh=1'
// (that request only, and it wins over the key without a query).

import {ServeClient} from './serveclient.js';

export class FakeServe {
    // real: the transport for everything not canned; without one that's a 404.
    constructor(real = null) {
        this._real = real;
        this._answers = new Map(); // key → (request, cb) => void
        this._held = new Map(); // key → requests waiting for release()
        this.requests = []; // 'GET /path?query', in order
        this.transport = this._send.bind(this);
    }

    // payload: what serve answers as JSON, or a function of the request.
    answer(key, payload, {status = 200} = {}) {
        this._answers.set(key, (request, cb) => cb({
            status,
            body: JSON.stringify(typeof payload === 'function' ? payload(request) : payload),
        }));
    }

    // GET /cost answers with the asked provider's own report, [] without one.
    answerCosts(reports) {
        this.answer('GET /cost', ({url}) => {
            // GJS has no URLSearchParams.
            const provider = decodeURIComponent(/[?&]provider=([^&]*)/.exec(url)?.[1] ?? '');
            return reports.filter(report => report.provider === provider);
        });
    }

    // No HTTP answer at all, as when serve is down.
    fail(key, message = 'Connection refused') {
        this._answers.set(key, (_request, cb) => cb(null, new Error(message)));
    }

    // Requests wait until release(), which answers them as canned by then.
    hold(key) {
        if (!this._held.has(key))
            this._held.set(key, []);
    }

    release(key) {
        const waiting = this._held.get(key) ?? [];
        this._held.delete(key);
        for (const [request, cb] of waiting)
            this._answer(request, cb);
    }

    // Back to `real` (or 404) for everything, held requests included.
    clear() {
        this._answers.clear();
        for (const key of [...this._held.keys()])
            this.release(key);
    }

    // port: a number, or a function like ServeClient's own.
    client({port = 42001} = {}) {
        return new ServeClient({
            transport: this.transport,
            port: typeof port === 'function' ? port : () => port,
        });
    }

    _send(request, cb) {
        this.requests.push(requestKey(request));
        const key = matchingKey(request, k => this._held.has(k) || this._answers.has(k));
        if (this._held.has(key))
            this._held.get(key).push([request, cb]);
        else
            this._answer(request, cb);
    }

    _answer(request, cb) {
        const canned = this._answers.get(matchingKey(request, k => this._answers.has(k)));
        if (canned)
            canned(request, cb);
        else if (this._real)
            this._real(request, cb);
        else
            cb({status: 404, body: '{"error":"Not found"}'});
    }
}

function requestKey({method, url}) {
    return `${method} ${url.replace(/^\w+:\/\/[^/]+/, '')}`;
}

// The most exact key for this request that `known` accepts, if any.
function matchingKey(request, known) {
    const key = requestKey(request);
    return [key, key.split('?')[0]].find(known);
}
