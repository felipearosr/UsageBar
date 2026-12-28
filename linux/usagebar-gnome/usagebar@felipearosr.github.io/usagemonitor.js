// The Quota rows of /usage, each provider's key Provider Accounts and the kinds
// of account it can add, plus when to ask serve for them again.
//
// On the first poll after serve (re)starts, with no capability report known
// yet, /usage waits for /health so it asks for the right rows once
// (accounts=all or plain) instead of plain rows now and account rows a moment
// later. The wait is one fixed window from the first /usage that waits. Only
// a good /health or the end of that window lets /usage go. A failed /health
// (serve reports its port before it listens, so the first ones are often
// refused) is retried while the window is open; retries never move it.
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

export class UsageMonitor {
    // addTimeout(secs, cb)  runs cb once after `secs` (fractions allowed);
    //                       returns an id that is never 0
    // removeTimeout(id)     drops a timer that hasn't run
    // onPoll()              the poll timer ran; /usage goes out after it
    // onUsage()             new rows are in `state`; throwing makes the fetch
    //                       count as failed
    // onAccounts()          `state` has new account lists or kinds
    // onError(error)        a fetch failed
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
        // Only the monitor writes it.
        this.state = {
            rows: [], // merged /usage rows, labels as served
            accountRows: false, // did the last good /usage ask for account rows?
            accountLists: new Map(), // provider → readAccounts()
            accountKinds: null, // readKinds(), or null before the first answer
            retrying: false, // a fetch the user asked for hasn't landed yet
            lastFetchAt: 0,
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
}

function settle(waiting) {
    for (const resolve of waiting)
        resolve();
}
