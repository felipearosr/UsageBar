// Machine Sync as the popover sees it: is this Machine paired, what did the
// Sync Group last look like, and what went wrong. Serve does the work: POST
// /sync/push runs one push cycle (§8.1) and GET /sync/status answers from its
// decrypted cache, pulling new blobs first when asked with ?refresh=1. The
// cheap cache read on every tick is how the popover learns whether this
// Machine is paired at all.
//
// `serve` is a ServeClient. The clock, the jitter and the timer that calls
// tick() belong to the caller, so the Node tests can drive all of it without
// GJS. A transport may answer at once, inside the call that sent the request:
// every state change below is complete before the next request or hook.

import {callConsumer} from './inflight.js';
import {nextPushDelaySecs, planSyncTick} from './machinesync.js';
import {REASON_NOT_PAIRED, REASON_UNSUPPORTED} from './serveclient.js';

export class SyncMonitor {
    // tabVisible()          is the Machines tab on screen?
    // onHealth(ok)          /health answered or failed; runs before the tick
    //                       that follows a good answer
    // onChange()            something a view shows may have changed
    // onCatalog()           a new payload may name new models
    // onPushError(message)  a push failed in a new way
    constructor({
        serve,
        tabVisible = () => false,
        now = Date.now,
        random = Math.random,
        onHealth = () => {},
        onChange = () => {},
        onCatalog = () => {},
        onPushError = () => {},
    }) {
        this._serve = serve;
        this._tabVisible = tabVisible;
        this._now = now;
        this._random = random;
        this._onHealth = onHealth;
        this._onChange = onChange;
        this._onCatalog = onCatalog;
        this._onPushError = onPushError;
        this._epoch = 0; // counts reset(); older answers are dropped
        this._reportChecked = false;
        this._forgetGroup();
        this._forgetRequests();
    }

    // The last good GET /sync/status answer while paired.
    get payload() {
        return this.support === 'needs-upgrade' ? null : this._payload;
    }

    get paired() {
        return this._paired;
    }

    // Why the last read got no answer from serve, or null.
    get fetchError() {
        return this._fetchError;
    }

    // The last push's error message, or null.
    get pushError() {
        return this._pushError;
    }

    get report() {
        return this._serve.report;
    }

    // 'available', 'needs-upgrade' or 'unknown' (serve hasn't answered yet).
    get support() {
        return this._serve.syncSupport;
    }

    // Has this serve answered /health?
    get reportChecked() {
        return this._reportChecked;
    }

    get healthInFlight() {
        return this._healthInFlight;
    }

    tick() {
        if (this._ticking || this._tellingHealth || !this._serve.running)
            return;
        // /health first: a capability report without machineSync means no
        // /sync/* request at all. Without a report, /sync/status probes.
        if (!this._reportChecked) {
            this.fetchReport();
            return;
        }
        if (this._readInFlight || this.support === 'needs-upgrade')
            return;
        const epoch = this._epoch;
        this._ticking = true; // a hook that ticks again must not recurse
        try {
            this._pushAndRead({cheapRead: true});
        } finally {
            if (epoch === this._epoch)
                this._ticking = false;
        }
    }

    // Asks /health unless that is already out. A call from inside onHealth is
    // ignored: the next tick asks again when it has to.
    fetchReport() {
        if (this._healthInFlight || this._tellingHealth)
            return;
        const epoch = this._epoch;
        this._healthInFlight = true;
        this._serve.health((_report, error) => {
            if (epoch !== this._epoch)
                return;
            this._healthInFlight = false;
            if (!error)
                this._reportChecked = true;
            this._tellingHealth = true;
            callConsumer(this._onHealth, [!error]);
            if (epoch !== this._epoch)
                return;
            this._tellingHealth = false;
            if (error)
                return; // not listening yet: the next tick asks again
            if (this.support === 'needs-upgrade')
                this._markUnsupported();
            else
                this.tick();
        });
    }

    // Serve (re)started: ask /health again, and drop the answers of requests
    // the old one still has. What is on screen stays until the new one answers.
    reset() {
        this._epoch++;
        this._serve.serveRestarted();
        this._reportChecked = false;
        this._forgetRequests();
    }

    _forgetRequests() {
        this._healthInFlight = false;
        this._readInFlight = false;
        this._pushInFlight = false;
        this._ticking = false;
        this._tellingHealth = false;
    }

    // Not in a Sync Group, as far as anyone knows. A new `_group` object marks
    // the answers to requests sent before this as outdated.
    _forgetGroup() {
        this._group = {};
        this._paired = false;
        this._payload = null;
        this._fetchError = null;
        this._pushError = null;
        this._nextPushAt = 0;
        this._lastReadAt = 0;
    }

    // Upstream's CLI has no Machine Sync: drop the tab and stop asking.
    _markUnsupported() {
        this._forgetGroup();
        callConsumer(this._onChange, []);
    }

    // Handles an answer that says there is no Machine Sync here, or no Sync
    // Group. True when it did.
    _endedBy(error) {
        if (this.support === 'needs-upgrade' || error?.reason === REASON_UNSUPPORTED) {
            this._markUnsupported();
            return true;
        }
        if (error?.reason === REASON_NOT_PAIRED) {
            this._forgetGroup();
            callConsumer(this._onChange, []);
            return true;
        }
        return false;
    }

    // The push and the refreshing read that are due. cheapRead: read serve's
    // cache when no refresh is due.
    _pushAndRead({cheapRead}) {
        const epoch = this._epoch;
        const plan = planSyncTick({
            now: this._now(),
            paired: this._paired,
            tabVisible: this._tabVisible(),
            nextPushAt: this._nextPushAt,
            pushInFlight: this._pushInFlight,
            lastReadAt: this._lastReadAt,
            refreshedAt: Date.parse(this._payload?.refreshedAt ?? '') || 0,
            readInFlight: this._readInFlight,
        });
        if (plan.push)
            this._push();
        // The push may have been answered already, and changed everything.
        if (epoch !== this._epoch || this._readInFlight || this.support === 'needs-upgrade')
            return;
        const refresh = plan.read && this._paired;
        if (refresh || cheapRead)
            this._fetchStatus(refresh);
    }

    _fetchStatus(refresh) {
        const epoch = this._epoch;
        const group = this._group;
        this._readInFlight = true;
        if (refresh)
            this._lastReadAt = this._now();
        this._serve.syncStatus({refresh}, (payload, error) => {
            if (epoch !== this._epoch)
                return;
            this._readInFlight = false;
            // A push may have found this Machine unpaired since: the next
            // tick's read decides.
            if (this._endedBy(error) || group !== this._group)
                return;
            if (error) {
                // Serve is down or restarting: keep the last good data.
                this._fetchError = error;
                callConsumer(this._onChange, []);
                return;
            }
            if (!payload?.paired) {
                this._forgetGroup();
                callConsumer(this._onChange, []);
                return;
            }
            const justPaired = !this._paired;
            this._paired = true;
            this._fetchError = null;
            const next = refresh ? payload : keepReadError(payload, this._payload);
            // The same data keeps the same object: SpendView works its answers
            // out again for a new one, and most reads bring nothing new.
            if (JSON.stringify(next) !== JSON.stringify(this._payload)) {
                this._payload = next;
                callConsumer(this._onCatalog, []);
            }
            // Just paired (or the extension just started): push and read right away.
            if (justPaired && !refresh && epoch === this._epoch)
                this._pushAndRead({cheapRead: false});
            callConsumer(this._onChange, []);
        });
    }

    _push() {
        const epoch = this._epoch;
        const group = this._group;
        this._nextPushAt = this._now() + nextPushDelaySecs(this._random) * 1000;
        this._pushInFlight = true;
        this._serve.syncPush((_result, error) => {
            if (epoch !== this._epoch)
                return;
            this._pushInFlight = false;
            // Unpaired while it was out: its outcome concerns nobody.
            if (group !== this._group || this._endedBy(error))
                return;
            const message = error ? error.message : null;
            if (message === this._pushError)
                return;
            this._pushError = message;
            if (message)
                callConsumer(this._onPushError, [message]);
            callConsumer(this._onChange, []);
        });
    }
}

// A cache-only read carries no error of its own: keep the one from the last
// failed refresh until serve has read the Sync Server again.
function keepReadError(payload, last) {
    if (!last?.error || payload.error || payload.refreshedAt !== last.refreshedAt)
        return payload;
    const kept = {...payload, error: last.error};
    if (last.reason)
        kept.reason = last.reason;
    return kept;
}
