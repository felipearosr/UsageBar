// Request sharing and call-once callbacks for serveclient.js and
// statusfeeds.js. Dependency-free so the Node tests can exercise it without GJS.

// Calls a consumer once. What it throws is its own bug: reported here, never
// handed back to it as a failed request.
export function callConsumer(cb, outcome) {
    try {
        cb(...outcome);
    } catch (e) {
        console.error('usagebar: a request callback failed:', e);
    }
}

// Requests that are out, by key: a call whose key is already waiting joins it
// instead of sending again.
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
