// When to ask serve for each provider's cost again. A cost scan that timed out
// is heavy, and asking for it every two minutes keeps the disk busy most of the
// time, so repeated timeouts wait longer and longer. Each provider has its own
// wait: one slow scan must not hold back the others.
// Dependency-free and clock-free (the caller passes `now` in ms) so the Node
// tests drive it.

export const COST_TTL_SECS = 120;
export const COST_RETRY_MAX_SECS = 1800;

function saysTimedOut(error) {
    return typeof error?.message === 'string' && error.message.endsWith('timed out');
}

// Takes one provider's /cost report and the ServeError (serveclient.js), either
// may be null. `refreshError` comes with the last good report, which serve
// sends again when the refresh failed.
export function isCostTimeout(report, error) {
    return error?.timedOut === true || error?.status === 504 ||
        saysTimedOut(report?.error) || saysTimedOut(report?.refreshError);
}

export class CostSchedule {
    constructor() {
        this.reset();
    }

    // Every provider is due again.
    reset() {
        this._last = new Map(); // provider → {at, timeouts}, timeouts in a row
    }

    due(provider, now) {
        const last = this._last.get(provider);
        // A clock set back would otherwise block the provider until it catches up.
        if (!last || now < last.at)
            return true;
        const delaySecs = Math.min(COST_TTL_SECS * 2 ** last.timeouts, COST_RETRY_MAX_SECS);
        return now - last.at >= delaySecs * 1000;
    }

    // The provider's request ended, with an answer or a failure.
    finished(provider, {timedOut, now}) {
        const timeouts = timedOut ? (this._last.get(provider)?.timeouts ?? 0) + 1 : 0;
        this._last.set(provider, {at: now, timeouts});
    }
}
