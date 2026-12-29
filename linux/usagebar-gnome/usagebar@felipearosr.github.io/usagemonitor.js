// The Quota rows of /usage, each provider's key Provider Accounts and the kinds
// of account it can add and each provider's cost, plus when to ask serve for
// them again.
//
// On the first poll after serve (re)starts, with no capability report known
// yet, /usage waits for /health so it asks for the right rows once
// (accounts=all or plain) instead of plain rows now and account rows a moment
// later. The wait is one fixed window from the first /usage that waits. Only
// a good /health or the end of that window lets /usage go. A failed /health
// (serve reports its port before it listens, so the first ones are often
// refused) is retried while the window is open; retries never move it.
//
// Cost has no timer of its own: after each /usage that landed, and whenever
// refreshCosts() is called, the providers that are due (CostSchedule) are asked
// in one round. No other round starts until every request of it has ended.
//
// `serve` is a ServeClient and `sync` the SyncMonitor on it, whose onHealth
// calls healthAnswered(). The clock and the timers belong to the caller, so
// the Node tests can drive all of it without GJS. A transport may answer at
// once, inside the call that sent the request, and a callback may call back
// in: every state change below is complete before the next request or callback.

import {readAccounts, readKinds, wantsAccounts, wantsKinds} from './accountactions.js';
import {ACCOUNT_ROWS_CAPABILITY, buildCards, forgetAccount, mergeStale} from './accounts.js';
import {callConsumer} from './inflight.js';

const FIRST_POLL_SECS = 2; // serve reports its port before it listens
const POLL_OK_SECS = 55; // cache hits between serve refreshes
const POLL_UPGRADE_SECS = 1; // the answer was plain, but serve has account rows
const POLL_RETRY_SECS = 10; // serve starting up / transient failure
const REPORT_WAIT_SECS = 2;
const REPORT_RETRY_SECS = 0.25;
export const COST_HISTORY_DAYS = 90; // how far back cost goes; /cost?days= takes it
const COST_TTL_SECS = 120;
const COST_RETRY_MAX_SECS = 600;

function saysTimedOut(error) {
    return typeof error?.message === 'string' && error.message.endsWith('timed out');
}

// Takes one provider's /cost report and the ServeError (serveclient.js), either
// may be null. `refreshError` comes with the last good report, which serve
// sends again when the refresh failed.
function isCostTimeout(report, error) {
    return error?.timedOut === true || error?.status === 504 ||
        saysTimedOut(report?.error) || saysTimedOut(report?.refreshError);
}

// When to ask serve for each provider's cost again. A cost scan that timed out
// is heavy, and asking for it every two minutes keeps the disk busy most of the
// time, so repeated timeouts wait longer and longer. serve keeps what a cut off
// scan has read, so the wait stays short enough for a long history to get done.
// Each provider has its own wait: one slow scan must not hold back the others.
// The caller passes `now` in ms.
class CostSchedule {
    constructor() {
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

    // The providers to ask now. serve scans one provider's logs at a time and the
    // others' time runs out while they wait, so a provider that timed out isn't
    // asked together with others. The ones that work go first, but only until it
    // has been due for a while: some of them may be due at every poll. Of several
    // that timed out, the one with the fewest timeouts goes first: it may only
    // have waited for another.
    next(providers, now) {
        const due = providers.filter(provider => this.due(provider, now));
        const timeouts = provider => this._last.get(provider)?.timeouts ?? 0;
        const working = due.filter(provider => timeouts(provider) === 0);
        const overdue = due.filter(provider => timeouts(provider) > 0 &&
            this.due(provider, now - COST_TTL_SECS * 1000));
        if (working.length && !overdue.length)
            return working;
        return (overdue.length ? overdue : due).sort((a, b) => timeouts(a) - timeouts(b) ||
            this._last.get(a).at - this._last.get(b).at).slice(0, 1);
    }

    // The provider's request ended, with an answer or a failure.
    finished(provider, {timedOut, now}) {
        const timeouts = timedOut ? (this._last.get(provider)?.timeouts ?? 0) + 1 : 0;
        this._last.set(provider, {at: now, timeouts});
    }
}

export class UsageMonitor {
    // addTimeout(secs, cb)  runs cb once after `secs` (fractions allowed);
    //                       returns an id that is never 0
    // removeTimeout(id)     drops a timer that hasn't run
    // onPoll()              the poll timer ran; /usage goes out after it
    // onUsage()             new rows are in `state`; throwing makes the fetch
    //                       count as failed
    // onAccounts()          `state` has new account lists or kinds
    // onError(error)        a /usage fetch failed
    // onCosts(providers)    these providers' reports in `state.costs` changed
    // localCosts            provider → () => Promise<report or null>, for the
    //                       providers whose cost is read on this computer and
    //                       never asked of serve; null: nothing to read
    constructor({
        serve,
        sync,
        addTimeout,
        removeTimeout,
        now = Date.now,
        onPoll = () => {},
        onUsage = () => {},
        onAccounts = () => {},
        onError = () => {},
        onCosts = () => {},
        localCosts = {},
    }) {
        this._serve = serve;
        this._sync = sync;
        this._addTimeout = addTimeout;
        this._removeTimeout = removeTimeout;
        this._now = now;
        this._onPoll = onPoll;
        this._onUsage = onUsage;
        this._onAccounts = onAccounts;
        this._onError = onError;
        this._onCosts = onCosts;
        this._localCosts = localCosts;
        this._started = false;
        this._stopped = false; // for good, like a closed ServeClient
        this._pollId = 0;
        this._windowId = 0;
        this._retryId = 0;
        this._windowEndsAt = null; // set while a /usage waits for /health
        this._released = false;
        // The /usage that is out, or null: {waiting, removed}, the promises it
        // settles and the accounts removed since it went out.
        this._fetch = null;
        this._next = []; // promises only a fetch that hasn't started can settle
        // From the last fetch that landed, only to tell which ones need their
        // account listed; the extension builds the cards it shows.
        this._cards = [];
        this._listsRound = 0;
        this._kindsInFlight = false;
        this._costSchedule = new CostSchedule();
        this._costsPending = 0; // requests of the cost round that is out
        this._costsAnswered = false; // has any cost data come in yet?
        // Only the monitor writes it.
        this.state = {
            rows: [], // merged /usage rows, labels as served
            accountRows: false, // did the last good /usage ask for account rows?
            accountLists: new Map(), // provider → readAccounts()
            accountKinds: null, // readKinds(), or null before the first answer
            retrying: false, // a fetch the user asked for hasn't landed yet
            lastFetchAt: 0,
            costs: [], // one /cost report per provider; a new array on change
        };
    }

    // Polling begins with the first serveRestarted() after this.
    start() {
        this._started = true;
    }

    // No request, timer or callback after this. Promises stay unsettled.
    stop() {
        this._stopped = true;
        this._clearTimer('_pollId');
        this._closeWindow();
    }

    // Serve (re)started, maybe as another CLI version: ask everything again.
    // A /usage that is out stays out; its answer or failure still counts.
    serveRestarted() {
        if (!this._running)
            return;
        this._sync.reset();
        this._closeWindow();
        this._released = false;
        this._schedulePoll(FIRST_POLL_SECS);
    }

    // /health answered (ok) or failed; a report it carried is in `sync`.
    healthAnswered(ok) {
        if (!this._running)
            return;
        if (ok && wantsKinds(this._capabilities))
            this._fetchKinds();
        this._reportAnswered(ok);
        // The report landed after a plain /usage went out (the window closed
        // first): ask for account rows now, not at the next poll.
        if (ok && this._accountRowsSupported && !this.state.accountRows)
            this.refresh();
    }

    // Asks for /usage unless one is out already.
    refresh() {
        if (!this._running || this._fetch)
            return;
        if (this._gated)
            this._waitForReport();
        else
            this._fetchUsage();
    }

    // A refresh the user asked for: `state.retrying` until a fetch lands.
    retry() {
        if (!this._running)
            return;
        this.state.retrying = true;
        this.refresh();
    }

    // An account changed. Resolves once a /usage that started after this call
    // has landed or failed, since one already out may have read the old
    // config; at once when none can start yet.
    refreshAfterChange() {
        if (this._stopped)
            return new Promise(() => {});
        if (!this._started)
            return Promise.resolve();
        const refreshed = new Promise(resolve => this._next.push(resolve));
        // `replacesCurrent` depends on how many accounts a provider has.
        if (wantsKinds(this._capabilities))
            this._fetchKinds();
        this._fetchLists();
        this.refresh();
        // None could start (still waiting for /health): nothing to wait for.
        if (!this._stopped && !this._fetch)
            settle(this._next.splice(0));
        return refreshed;
    }

    // Serve removed an account: never let a later provider error, or the
    // answer of a /usage that is out, bring it back. sole: see forgetAccount.
    accountRemoved(provider, id, {sole = false} = {}) {
        this.state.rows = forgetAccount(this.state.rows, provider, id, {sole});
        this._fetch?.removed.push({provider, id, sole});
        this.state.accountLists.delete(provider);
    }

    // Asks for the cost of the providers that are due, unless a round is out.
    //
    // One /cost?provider= request per provider, in parallel. Scoped requests
    // skip the per-project breakdown the unscoped /cost builds (unused here,
    // and most of its scan time), and serve runs them concurrently instead
    // of one provider after another. Each report is applied as it lands, so a
    // fast provider's bars don't wait on a slow one's scan.
    refreshCosts() {
        if (!this._running || this._costsPending)
            return;
        const providers = this._costSchedule.next(
            [...new Set(this.state.rows.map(row => row.provider))], this._now());
        this._costsPending = providers.length;
        for (const provider of providers) {
            // Never asked of serve: its answer could overwrite the local report.
            if (Object.hasOwn(this._localCosts, provider))
                this._readLocalCost(provider);
            else
                this._fetchCost(provider);
            // The answer may have come at once, and its callback stopped this.
            if (this._stopped)
                return;
        }
    }

    get _running() {
        return this._started && !this._stopped;
    }

    get _capabilities() {
        return this._sync.report?.capabilities ?? null;
    }

    // Does this serve answer /usage?accounts=all? Only its capability report
    // says so; without one, cards stay single-account.
    get _accountRowsSupported() {
        return !!this._capabilities?.has(ACCOUNT_ROWS_CAPABILITY);
    }

    // ----- Timers -----

    _setTimer(name, secs, run) {
        this._clearTimer(name);
        this[name] = this._addTimeout(secs, () => {
            this[name] = 0;
            run();
        });
    }

    _clearTimer(name) {
        const id = this[name];
        this[name] = 0;
        if (id)
            this._removeTimeout(id);
    }

    _schedulePoll(secs) {
        this._setTimer('_pollId', secs, () => {
            callConsumer(this._onPoll, []);
            this.refresh();
        });
    }

    // ----- The first /usage waits for /health -----

    get _gated() {
        const sync = this._sync;
        return !sync.reportChecked && !sync.report && !this._released && this._serve.running;
    }

    _waitForReport() {
        if (this._windowEndsAt === null) {
            this._windowEndsAt = this._now() + REPORT_WAIT_SECS * 1000;
            this._setTimer('_windowId', REPORT_WAIT_SECS, () => this._release());
        }
        if (!this._retryId)
            this._sync.fetchReport();
    }

    _reportAnswered(ok) {
        if (this._released)
            return;
        if (ok) {
            this._release();
            return;
        }
        // Nothing waits: the next poll asks again.
        if (this._windowEndsAt === null || this._retryId)
            return;
        const leftSecs = (this._windowEndsAt - this._now()) / 1000;
        if (leftSecs <= 0) {
            this._release();
            return;
        }
        this._setTimer('_retryId', Math.min(REPORT_RETRY_SECS, leftSecs), () => {
            if (this._now() >= this._windowEndsAt)
                this._release();
            else
                this._sync.fetchReport();
        });
    }

    // Lets the waiting /usage go, if there is one, and every later one.
    _release() {
        const waiting = this._windowEndsAt !== null;
        this._closeWindow();
        this._released = true;
        if (waiting)
            this.refresh();
    }

    _closeWindow() {
        this._clearTimer('_windowId');
        this._clearTimer('_retryId');
        this._windowEndsAt = null;
    }

    // ----- /usage -----

    _fetchUsage() {
        const accountRows = this._accountRowsSupported;
        const fetch = {waiting: this._next, removed: []};
        this._next = [];
        this._fetch = fetch;
        this._serve.usage({accountRows}, (rows, error) => {
            if (this._stopped)
                return;
            this._fetch = null;
            this.state.retrying = false;
            let failure = error;
            if (!failure) {
                // Rows that can't be applied count as a failed fetch: polling
                // and whoever waits for this one must go on.
                try {
                    this._applyUsage(rows, accountRows, fetch.removed);
                } catch (e) {
                    console.error('usagebar: usage update failed:', e);
                    failure = e;
                }
            }
            if (failure && !this._stopped) {
                this._schedulePoll(POLL_RETRY_SECS);
                callConsumer(this._onError, [failure]);
            }
            if (this._stopped)
                return;
            // Before the next fetch: a later change must not delay these.
            settle(fetch.waiting);
            if (!failure)
                this.refreshCosts();
            // Serve may have restarted meanwhile: then this waits for /health.
            if (this._next.length)
                this.refresh();
        });
    }

    _applyUsage(rows, accountRows, removed) {
        const {state} = this;
        let merged = mergeStale(state.rows, rows);
        // Accounts removed while this fetch was out may be in its answer.
        for (const {provider, id, sole} of removed)
            merged = forgetAccount(merged, provider, id, {sole});
        state.rows = merged;
        state.accountRows = accountRows;
        this._cards = buildCards(merged, {accountRows, now: this._now()});
        state.lastFetchAt = this._now();
        // The report may have come in while this fetch was out. Scheduled
        // before the lists go out, whose callbacks may start another fetch.
        this._schedulePoll(!accountRows && this._accountRowsSupported ? POLL_UPGRADE_SECS : POLL_OK_SECS);
        this._fetchLists();
        // Not callConsumer: a listener that throws is a failed fetch.
        if (!this._stopped)
            this._onUsage();
    }

    // ----- Accounts -----

    // GET /accounts for each single-account card that could offer rename or
    // remove, after every /usage, kinds answer and account change. Only the
    // latest round counts: an earlier one may predate a change.
    _fetchLists() {
        if (this._stopped)
            return;
        const round = ++this._listsRound;
        const options = {kinds: this.state.accountKinds, capabilities: this._capabilities};
        for (const {row, multi} of this._cards) {
            if (!wantsAccounts(row, multi, options))
                continue;
            const {provider} = row;
            this._serve.accounts(provider, (payload, error) => {
                if (this._stopped || round !== this._listsRound)
                    return;
                if (error) {
                    console.warn(`usagebar: accounts of ${provider} unavailable: ${error.message}`);
                    return;
                }
                this.state.accountLists.set(provider, readAccounts(payload));
                callConsumer(this._onAccounts, []);
            });
            // A callback may have stopped this or begun a newer round.
            if (this._stopped || round !== this._listsRound)
                return;
        }
    }

    // GET /accounts/kinds, after each capability report that advertises it.
    _fetchKinds() {
        if (this._kindsInFlight)
            return;
        this._kindsInFlight = true;
        this._serve.accountKinds((payload, error) => {
            if (this._stopped)
                return;
            this._kindsInFlight = false;
            if (error) {
                console.warn(`usagebar: account kinds unavailable: ${error.message}`);
                return;
            }
            this.state.accountKinds = readKinds(payload);
            this._fetchLists();
            if (!this._stopped)
                callConsumer(this._onAccounts, []);
        });
    }

    // ----- Cost -----

    _fetchCost(provider) {
        this._serve.cost({provider, days: COST_HISTORY_DAYS}, (reports, error) => {
            if (this._stopped)
                return;
            if (!error)
                this._costsAnswered = true;
            const report = reports?.find(r => r?.provider === provider);
            const timedOut = isCostTimeout(report, error);
            // Without any cost data yet, serve may just not listen yet: such a
            // failure isn't recorded, so the next poll asks again.
            const recorded = timedOut || this._costsAnswered;
            this._costEnded(provider, reports ?? [], {timedOut, recorded});
        });
    }

    async _readLocalCost(provider) {
        let report = null;
        try {
            report = await this._localCosts[provider]();
        } catch (e) {
            if (!this._stopped)
                console.warn(`usagebar: ${provider} local cost failed: ${e?.message ?? e}`);
        }
        if (this._stopped)
            return;
        if (report)
            this._costsAnswered = true;
        this._costEnded(provider, report ? [report] : []);
    }

    // One request of the round ended, with these reports.
    _costEnded(provider, reports, {timedOut = false, recorded = true} = {}) {
        const changed = this._mergeCosts(reports);
        if (recorded)
            this._costSchedule.finished(provider, {timedOut, now: this._now()});
        this._costsPending--;
        if (changed.length)
            callConsumer(this._onCosts, [changed]);
    }

    // Returns the providers whose report changed.
    _mergeCosts(reports) {
        const before = new Map(this.state.costs.map(report => [report.provider, report]));
        const merged = new Map(before);
        for (const report of reports) {
            if (typeof report?.provider !== 'string')
                continue;
            // A refresh that failed (e.g. a scan timeout) keeps the last
            // report that had days rather than dropping its spend to zero.
            if (report.error && !report.daily?.length && merged.get(report.provider)?.daily?.length)
                continue;
            merged.set(report.provider, report);
        }
        const changed = [...merged.keys()].filter(provider => {
            const [old, report] = [before.get(provider), merged.get(provider)];
            return old !== report && JSON.stringify(old) !== JSON.stringify(report);
        });
        if (changed.length)
            this.state.costs = [...merged.values()];
        return changed;
    }
}

function settle(waiting) {
    for (const resolve of waiting)
        resolve();
}
