import test from 'node:test';
import assert from 'node:assert/strict';

import {FakeServe} from '../usagebar@felipearosr.github.io/fakeserve.js';
import {SyncMonitor} from '../usagebar@felipearosr.github.io/syncmonitor.js';
import {UsageMonitor} from '../usagebar@felipearosr.github.io/usagemonitor.js';

const HEALTH = 'GET /health';
const PLAIN = 'GET /usage';
const ROWS = 'GET /usage?accounts=all';
const KINDS = 'GET /accounts/kinds';
const LIST = 'GET /accounts?provider=openrouter';
const COST = 'GET /cost';
const START = Date.parse('2026-09-24T12:00:00Z');
const PERSONAL = 'token:11111111-1111-1111-1111-111111111111';
const WORK = 'token:22222222-2222-2222-2222-222222222222';
const SPARE = 'token:33333333-3333-3333-3333-333333333333';
// An older CLI: with no report to keep, a restart waits again.
const NO_REPORT = {status: 'ok'};
const NO_ROWS = {status: 'ok', capabilities: []};
const WITH_ROWS = {status: 'ok', capabilities: ['providerAccountRows']};
const WITH_ACCOUNTS = {
    status: 'ok',
    capabilities: ['providerAccountRows', 'providerAccountKinds', 'providerAccountList', 'providerAccountRename'],
};
const ONE_ACCOUNT = [{accountId: PERSONAL, accountLabel: 'Personal', active: true}];

const usage = usedPercent => ({primary: {usedPercent, windowMinutes: 300}});
const row = (accountId = undefined) => ({provider: 'openrouter', accountId, usage: usage(20)});

// A UsageMonitor on a real ServeClient and SyncMonitor over a FakeServe that
// answers at once. Time stands still until advance(), which runs due timers.
// real: what the FakeServe asks for everything not canned.
function harness({health = NO_ROWS, hooks = {}, start = true, localCosts = {}, real = null} = {}) {
    const fake = new FakeServe(real);
    const h = {fake, now: START, timers: new Map(), log: [], errors: [], changed: []};
    let lastId = 0;
    fake.answer(HEALTH, health);
    fake.answer(PLAIN, () => [row()]);
    fake.answer(KINDS, {providers: {openrouter: {kind: 'key', rename: true}}});
    fake.answer('GET /accounts', ONE_ACCOUNT);
    h.serve = fake.client();
    h.sync = new SyncMonitor({serve: h.serve, now: () => h.now, onHealth: ok => h.monitor.healthAnswered(ok)});
    const hook = name => (...args) => {
        h.log.push(name);
        hooks[name]?.(h, ...args);
    };
    h.monitor = new UsageMonitor({
        serve: h.serve,
        sync: h.sync,
        addTimeout: (secs, cb) => {
            h.timers.set(++lastId, {at: h.now + secs * 1000, cb});
            return lastId;
        },
        removeTimeout: id => assert.ok(h.timers.delete(id), 'removed a timer that is gone'),
        now: () => h.now,
        onPoll: hook('poll'),
        onUsage: hook('usage'),
        onAccounts: hook('accounts'),
        onError: (...args) => {
            h.errors.push(args[0].message);
            hook('error')(...args);
        },
        onCosts: providers => {
            h.changed.push(providers);
            hook('costs')(providers);
        },
        localCosts,
    });
    h.advance = secs => {
        const end = h.now + secs * 1000;
        for (;;) {
            const due = [...h.timers].filter(([, timer]) => timer.at <= end).sort((a, b) => a[1].at - b[1].at)[0];
            if (!due)
                break;
            h.timers.delete(due[0]);
            h.now = Math.max(h.now, due[1].at);
            due[1].cb();
        }
        h.now = end;
    };
    const requests = act => {
        const before = fake.requests.length;
        act();
        return fake.requests.slice(before);
    };
    // The requests `act` sends, without Machine Sync's own and those for cost.
    h.sent = act => requests(act).filter(request => !request.includes('/sync/') && !request.startsWith(COST));
    // The providers whose cost `act` asks serve for.
    h.asked = act => requests(act).filter(request => request.startsWith(COST))
        .map(request => decodeURIComponent(/provider=([^&]*)/.exec(request)[1]));
    // Seconds until each timer that is set.
    h.due = () => [...h.timers.values()].map(timer => (timer.at - h.now) / 1000);
    // Serve is up and the first /usage has landed.
    h.poll = () => {
        h.monitor.serveRestarted();
        h.advance(2);
    };
    if (start)
        h.monitor.start();
    return h;
}

// Has the promise resolved by now?
async function settled(promise) {
    let done = false;
    promise.then(() => {
        done = true;
    });
    await new Promise(setImmediate);
    return done;
}

function muted(t, ...methods) {
    return methods.map(method => t.mock.method(console, method, () => {}).mock);
}

test('the first poll waits for /health and sends /usage once', () => {
    const h = harness({health: WITH_ROWS});
    h.fake.hold(HEALTH);
    assert.deepEqual(h.sent(() => h.monitor.serveRestarted()), []);
    assert.deepEqual(h.sent(() => h.advance(1.9)), []);
    assert.deepEqual(h.sent(() => h.advance(0.1)), [HEALTH]);
    assert.deepEqual(h.log, ['poll']);
    h.advance(1);
    assert.deepEqual(h.sent(() => h.fake.release(HEALTH)), [ROWS]);
    assert.deepEqual(h.log, ['poll', 'usage']);
    assert.equal(h.monitor.state.accountRows, true);
    assert.equal(h.monitor.state.rows.length, 1);
    assert.equal(h.monitor.state.lastFetchAt, h.now);
    assert.deepEqual(h.due(), [55]);
    assert.deepEqual(h.sent(() => h.advance(55)), [ROWS]);
});

test('onPoll runs before /usage, and may ask /health itself', () => {
    const h = harness({health: WITH_ROWS, hooks: {poll: ({sync}) => sync.tick()}});
    h.fake.hold(PLAIN); // out for a while, as a real one is
    assert.deepEqual(h.sent(() => h.poll()), [HEALTH, ROWS]);
    h.fake.release(PLAIN);
    assert.deepEqual(h.log, ['poll', 'usage']);
});

test('a failing /health is retried on a bounded cadence until the window closes', () => {
    const h = harness({hooks: {poll: ({sync}) => sync.tick()}});
    h.fake.fail(HEALTH);
    const first = h.sent(() => h.poll());
    assert.deepEqual([...new Set(first)], [HEALTH]);
    const waiting = h.sent(() => h.advance(1.999));
    assert.deepEqual([...new Set(waiting)], [HEALTH]);
    assert.ok(waiting.length >= 2 && waiting.length <= 8, `sent ${waiting.length} /health`);
    assert.deepEqual(h.sent(() => h.advance(0.001)), [PLAIN]);
    assert.deepEqual(h.due(), [55]);
});

test('a /health that never answers lets /usage go at the end of the window', () => {
    const h = harness();
    h.fake.hold(HEALTH);
    assert.deepEqual(h.sent(() => h.poll()), [HEALTH]);
    assert.deepEqual(h.sent(() => h.advance(1.999)), []);
    assert.deepEqual(h.sent(() => h.advance(0.001)), [PLAIN]);
});

test('a /health that works after retries lets /usage go at once', () => {
    const h = harness({health: WITH_ROWS});
    h.fake.fail(HEALTH);
    h.poll();
    assert.deepEqual(h.sent(() => h.advance(0.3)), [HEALTH]);
    h.fake.answer(HEALTH, WITH_ROWS);
    assert.deepEqual(h.sent(() => h.advance(0.2)), [HEALTH, ROWS]);
    assert.deepEqual(h.due(), [55]);
});

test('several waiting refreshes send one /usage, and later ones go straight', () => {
    const h = harness();
    h.fake.hold(HEALTH);
    h.poll();
    assert.deepEqual(h.sent(() => {
        h.monitor.refresh();
        h.monitor.refresh();
    }), []);
    assert.deepEqual(h.sent(() => h.fake.release(HEALTH)), [PLAIN]);
    assert.deepEqual(h.sent(() => h.monitor.refresh()), [PLAIN]);
});

test('plain rows first, then account rows as soon as the report arrives', () => {
    const h = harness({health: WITH_ROWS});
    h.fake.hold(HEALTH);
    h.poll();
    assert.deepEqual(h.sent(() => h.advance(2)), [PLAIN]);
    assert.equal(h.monitor.state.accountRows, false);
    assert.deepEqual(h.sent(() => h.fake.release(HEALTH)), [ROWS]);
    assert.equal(h.monitor.state.accountRows, true);
});

test('a report that arrives while plain /usage is out brings the next poll forward', () => {
    const h = harness({health: WITH_ROWS});
    h.fake.hold(HEALTH);
    h.fake.hold(PLAIN);
    h.poll();
    h.advance(2);
    assert.deepEqual(h.sent(() => h.fake.release(HEALTH)), []);
    assert.deepEqual(h.sent(() => h.fake.release(PLAIN)), []);
    assert.deepEqual(h.due(), [1]);
    assert.deepEqual(h.sent(() => h.advance(1)), [ROWS]);
    assert.deepEqual(h.due(), [55]);
});

test('an account removed while a fetch is out stays gone from its answer', () => {
    const h = harness({health: WITH_ROWS});
    h.fake.answer(PLAIN, () => [row(PERSONAL), row(WORK), row(SPARE)]);
    h.poll();
    h.fake.hold(PLAIN);
    h.monitor.refresh();
    h.monitor.accountRemoved('openrouter', WORK, {sole: false});
    const ids = () => h.monitor.state.rows.map(({accountId}) => accountId);
    assert.deepEqual(ids(), [PERSONAL, SPARE]);
    h.fake.release(PLAIN);
    assert.deepEqual(ids(), [PERSONAL, SPARE]);
    // Only that fetch could predate the removal.
    h.monitor.refresh();
    assert.deepEqual(ids(), [PERSONAL, WORK, SPARE]);
});

test('an account removed while a failing fetch is out is forgotten with that fetch', () => {
    const h = harness();
    h.poll();
    h.fake.hold(PLAIN);
    h.monitor.refresh();
    h.monitor.accountRemoved('openrouter', PERSONAL, {sole: true});
    h.fake.fail(PLAIN);
    h.fake.release(PLAIN);
    assert.deepEqual(h.monitor.state.rows, []);
    assert.deepEqual(h.errors, ['Connection refused']);
    // Its Quota isn't lent to an error row either.
    h.fake.answer(PLAIN, [{provider: 'openrouter', error: {message: 'odd'}}]);
    h.advance(10);
    assert.equal(h.monitor.state.rows[0].usage, undefined);
    h.fake.answer(PLAIN, [row()]);
    h.monitor.refresh();
    assert.equal(h.monitor.state.rows.length, 1);
});

test('a failed fetch keeps the rows and polls again in 10 s', () => {
    const h = harness();
    h.poll();
    h.fake.answer(PLAIN, {error: 'busy'}, {status: 503});
    assert.deepEqual(h.sent(() => h.advance(55)), [PLAIN]);
    assert.deepEqual([h.errors, h.due(), h.monitor.state.rows.length], [['busy'], [10], 1]);
    assert.equal(h.monitor.state.lastFetchAt, h.now - 55000);
});

// A landing holds the next /usage, so every fetch stays out until released.
const HOLD_NEXT = {usage: ({fake}) => fake.hold(PLAIN), error: ({fake}) => fake.hold(PLAIN)};

test('two changes during one fetch give one more fetch, which both wait for', async () => {
    const h = harness({hooks: HOLD_NEXT});
    h.poll();
    h.monitor.refresh();
    const promises = [];
    assert.deepEqual(h.sent(() => {
        promises.push(h.monitor.refreshAfterChange(), h.monitor.refreshAfterChange());
    }), []);
    // The fetch that was out may have read the old config.
    assert.deepEqual(h.sent(() => h.fake.release(PLAIN)), [PLAIN]);
    assert.deepEqual(await Promise.all(promises.map(settled)), [false, false]);
    assert.deepEqual(h.sent(() => h.fake.release(PLAIN)), []);
    assert.deepEqual(await Promise.all(promises.map(settled)), [true, true]);
});

test('a later change does not delay an earlier caller', async () => {
    const h = harness({hooks: HOLD_NEXT});
    h.poll();
    const first = h.monitor.refreshAfterChange();
    const second = h.monitor.refreshAfterChange();
    assert.deepEqual(h.sent(() => h.fake.release(PLAIN)), [PLAIN]);
    assert.deepEqual([await settled(first), await settled(second)], [true, false]);
    // A fetch that fails settles its callers too.
    h.fake.fail(PLAIN);
    h.fake.release(PLAIN);
    assert.equal(await settled(second), true);
});

test('refreshAfterChange resolves at once when no fetch can start', async () => {
    const idle = harness({start: false});
    assert.deepEqual(idle.sent(() => {
        idle.monitor.refresh();
        idle.monitor.retry();
    }), []);
    assert.equal(await settled(idle.monitor.refreshAfterChange()), true);
    assert.deepEqual([idle.fake.requests, idle.due(), idle.monitor.state.retrying], [[], [], false]);

    const gated = harness();
    gated.fake.hold(HEALTH);
    gated.poll();
    assert.equal(await settled(gated.monitor.refreshAfterChange()), true);
    assert.deepEqual(gated.sent(() => gated.fake.release(HEALTH)), [PLAIN]);
});

test('a change asks for the kinds and lists again', () => {
    const h = harness({health: WITH_ACCOUNTS});
    h.poll();
    assert.equal(h.monitor.state.accountKinds.get('openrouter').rename, true);
    assert.equal(h.monitor.state.accountLists.get('openrouter')[0].accountId, PERSONAL);
    const sent = h.sent(() => h.monitor.refreshAfterChange());
    assert.equal(sent.filter(request => request === KINDS).length, 1);
    assert.equal(sent.filter(request => request === ROWS).length, 1);
    assert.equal(sent.at(-1), LIST);
});

test('a throwing onUsage counts as a failed fetch, and polling goes on', async t => {
    const h = harness({hooks: {
        usage: () => {
            throw new Error('render bug');
        },
    }});
    const [logged] = muted(t, 'error');
    h.poll();
    assert.equal(logged.callCount(), 1);
    assert.deepEqual([h.errors, h.due()], [['render bug'], [10]]);
    assert.equal(await settled(h.monitor.refreshAfterChange()), true);
    assert.deepEqual(h.sent(() => h.advance(10)), [PLAIN]);
});

test('throwing onPoll, onError and onAccounts never stop polling', t => {
    const fail = () => {
        throw new Error('listener bug');
    };
    const h = harness({health: WITH_ACCOUNTS, hooks: {poll: fail, error: fail, accounts: fail}});
    muted(t, 'error');
    h.poll();
    assert.deepEqual([h.errors, h.due()], [[], [55]]);
    h.fake.fail(PLAIN);
    assert.deepEqual(h.sent(() => h.advance(55)), [ROWS]);
    assert.deepEqual(h.sent(() => h.advance(10)), [ROWS]);
    assert.deepEqual(h.due(), [10]);
});

test('a late account list from an earlier round is dropped', () => {
    const h = harness({health: WITH_ACCOUNTS});
    h.poll();
    const listed = () => h.monitor.state.accountLists.get('openrouter')?.map(({accountId}) => accountId);
    assert.deepEqual(listed(), [PERSONAL]);
    h.fake.hold('GET /accounts');
    h.monitor.refresh();
    h.monitor.refresh();
    // The older round is answered first, and differently.
    const answers = [WORK, SPARE];
    h.fake.answer('GET /accounts', () => [{accountId: answers.shift()}]);
    h.log.length = 0;
    h.fake.release('GET /accounts');
    assert.deepEqual(answers, []);
    assert.deepEqual(listed(), [SPARE]);
    assert.deepEqual(h.log, ['accounts']);
});

test('failed kinds and lists warn and keep what was known', t => {
    const h = harness({health: WITH_ACCOUNTS});
    h.poll();
    const [warned] = muted(t, 'warn');
    h.fake.fail(KINDS);
    h.fake.fail('GET /accounts');
    h.log.length = 0;
    h.monitor.refreshAfterChange();
    assert.ok(warned.callCount() >= 2);
    assert.equal(h.log.includes('accounts'), false);
    assert.equal(h.monitor.state.accountKinds.size, 1);
    assert.equal(h.monitor.state.accountLists.size, 1);
    h.monitor.accountRemoved('openrouter', PERSONAL, {sole: true});
    assert.equal(h.monitor.state.accountLists.size, 0);
});

test('a restarted serve is asked for /health and /usage again', () => {
    const h = harness();
    h.fake.hold(HEALTH);
    h.poll();
    // Restarted while /usage waits: the old window and answer are gone.
    h.monitor.serveRestarted();
    assert.deepEqual(h.due(), [2]);
    assert.deepEqual(h.sent(() => h.fake.release(HEALTH)), []);
    h.fake.hold(HEALTH);
    assert.deepEqual(h.sent(() => h.advance(2)), [HEALTH]);
    assert.deepEqual(h.sent(() => h.advance(1.999)), []);
    assert.deepEqual(h.sent(() => h.advance(0.001)), [PLAIN]);
});

test('a restart waits for /health again after an earlier one let /usage go', () => {
    const h = harness({health: NO_REPORT});
    h.poll();
    h.fake.hold(HEALTH);
    assert.deepEqual(h.sent(() => h.poll()), [HEALTH]);
    assert.deepEqual(h.sent(() => h.fake.release(HEALTH)), [PLAIN]);
});

test('a /health that fails while no /usage waits does not skip the wait', () => {
    const h = harness();
    h.fake.fail(HEALTH);
    h.monitor.serveRestarted();
    h.sync.tick(); // the menu was opened before the first poll
    assert.deepEqual(h.due(), [2]);
    assert.deepEqual(h.sent(() => h.advance(2)), [HEALTH]);
});

test('a restart keeps the last report, so /usage does not wait', () => {
    const h = harness({health: WITH_ROWS});
    h.poll();
    h.fake.hold(HEALTH);
    assert.deepEqual(h.sent(() => h.poll()), [ROWS]);
});

test('a change queued behind a fetch waits for a restarted serve', async () => {
    const h = harness({health: NO_REPORT});
    h.poll();
    h.fake.hold(PLAIN);
    h.monitor.refresh();
    h.monitor.serveRestarted();
    h.fake.hold(HEALTH);
    const refreshed = h.monitor.refreshAfterChange();
    assert.deepEqual(h.sent(() => h.fake.release(PLAIN)), [HEALTH]);
    assert.equal(await settled(refreshed), false);
    assert.deepEqual(h.sent(() => h.fake.release(HEALTH)), [PLAIN]);
    assert.equal(await settled(refreshed), true);
});

test('a fetch that is out when serve restarts stays out', () => {
    const h = harness();
    h.poll();
    h.fake.hold(PLAIN);
    h.monitor.refresh();
    h.monitor.serveRestarted();
    assert.deepEqual(h.sent(() => h.advance(2)), []);
    h.fake.release(PLAIN);
    assert.deepEqual(h.due(), [55]);
    assert.deepEqual(h.sent(() => h.advance(55)), [PLAIN]);
});

test('retrying ends when a fetch lands, whether it works or not', () => {
    const h = harness();
    h.poll();
    for (const settle of [() => {}, () => h.fake.fail(PLAIN)]) {
        h.fake.hold(PLAIN);
        assert.deepEqual(h.sent(() => h.monitor.retry()), [PLAIN]);
        // With a fetch out, that one ends it.
        assert.deepEqual(h.sent(() => h.monitor.retry()), []);
        assert.equal(h.monitor.state.retrying, true);
        settle();
        h.fake.release(PLAIN);
        assert.equal(h.monitor.state.retrying, false);
    }
    assert.deepEqual(h.errors, ['Connection refused']);
});

test('stop() leaves no timer, callback or settled promise', async () => {
    const h = harness({health: WITH_ACCOUNTS});
    h.poll();
    for (const key of [PLAIN, KINDS, 'GET /accounts'])
        h.fake.hold(key);
    const waiting = [h.monitor.refreshAfterChange(), h.monitor.refreshAfterChange()];
    assert.deepEqual(h.due(), [55]);
    h.monitor.stop();
    h.log.length = 0;
    assert.deepEqual(h.sent(() => {
        for (const key of [PLAIN, KINDS, 'GET /accounts'])
            h.fake.release(key);
        h.monitor.refresh();
        h.monitor.retry();
        h.monitor.serveRestarted();
        h.monitor.healthAnswered(true);
        h.advance(120);
    }), []);
    assert.deepEqual([h.due(), h.log], [[], []]);
    assert.deepEqual(await Promise.all(waiting.map(settled)), [false, false]);
});

test('stop() while /usage waits for /health drops the window and the retry', () => {
    const h = harness();
    h.fake.fail(HEALTH);
    h.poll();
    assert.equal(h.due().length, 2);
    h.monitor.stop();
    assert.deepEqual(h.due(), []);
});

test('stop() inside any callback ends everything there', async () => {
    for (const name of ['poll', 'usage', 'accounts', 'error']) {
        const h = harness({health: WITH_ACCOUNTS, hooks: {[name]: ({monitor}) => monitor.stop()}});
        if (name === 'error')
            h.fake.fail(PLAIN);
        h.poll();
        assert.equal(h.log.at(-1), name);
        assert.deepEqual(h.due(), [], name);
        assert.equal(await settled(h.monitor.refreshAfterChange()), false);
    }
});

// ---------- Cost ----------

const MINUTE = 60;
const TIMED_OUT = {code: 1, message: 'claude cost refresh timed out', kind: 'provider'};

const cost = (provider, totalCost = 1) => ({provider, daily: [{date: '2026-09-24', totalCost}]});
const costKey = provider => `${COST}?provider=${provider}&days=90`;
const timeOut = (h, key = COST) => h.fake.answer(key, {error: 'busy'}, {status: 504});
const refreshCosts = h => h.asked(() => h.monitor.refreshCosts());
const nextTurn = () => new Promise(setImmediate);

// A harness whose /usage has a row for each of `providers`.
function costHarness(providers, options = {}) {
    const h = harness(options);
    h.fake.answer(PLAIN, () => providers.map(provider => ({provider, usage: usage(20)})));
    return h;
}

// The next /usage never lands, so only refreshCosts() asks for cost.
function stopPolls(h) {
    h.fake.hold(PLAIN);
}

// `providers` are asked again exactly `secs` from now, and nothing before.
function assertNextAsked(h, providers, secs, message) {
    assert.deepEqual(h.asked(() => {
        h.monitor.refreshCosts();
        h.advance(secs - 0.5);
        h.monitor.refreshCosts();
    }), [], message);
    h.now += 500; // not advance(): a poll due right now would ask first
    assert.deepEqual(refreshCosts(h), providers, message);
}

test('cost is asked right after /usage, and again after 2 minutes', () => {
    // Two Provider Accounts of a provider are one request.
    const h = costHarness(['claude', 'codex', 'claude']);
    h.fake.answerCosts([cost('claude')]);
    h.poll();
    assert.deepEqual(h.fake.requests.slice(-3), [PLAIN, costKey('claude'), costKey('codex')]);
    assert.deepEqual(h.monitor.state.costs, [cost('claude')]);
    assertNextAsked(h, ['claude', 'codex'], 2 * MINUTE);
    assertNextAsked(h, ['claude', 'codex'], 2 * MINUTE);
});

test('polling alone asks for cost at the first /usage after 2 minutes', () => {
    const h = costHarness(['claude']);
    h.fake.answerCosts([]);
    h.poll();
    assert.deepEqual([1, 2, 3].map(() => h.asked(() => h.advance(55))), [[], [], ['claude']]);
});

test('no cost is asked before start(), without rows or after a failed /usage', () => {
    const idle = costHarness(['claude'], {start: false});
    assert.deepEqual(refreshCosts(idle), []);
    const h = costHarness([]);
    assert.deepEqual(h.asked(() => h.poll()), []);
    assert.deepEqual(refreshCosts(h), []);
    h.fake.fail(PLAIN);
    assert.deepEqual(h.asked(() => h.advance(55)), []);
});

test('timeouts in a row wait 4, 8, then 10 minutes, and a success starts again', () => {
    const h = costHarness(['claude']);
    timeOut(h);
    h.poll();
    for (const minutes of [4, 8, 10, 10])
        assertNextAsked(h, ['claude'], minutes * MINUTE);
    h.fake.answerCosts([]);
    assertNextAsked(h, ['claude'], 10 * MINUTE);
    timeOut(h);
    assertNextAsked(h, ['claude'], 2 * MINUTE);
    assertNextAsked(h, ['claude'], 4 * MINUTE);
});

test('timeouts of one provider do not delay another', () => {
    const h = costHarness(['claude', 'codex']);
    h.fake.answerCosts([]);
    timeOut(h, costKey('claude'));
    assert.deepEqual(h.asked(() => h.poll()), ['claude', 'codex']);
    assertNextAsked(h, ['codex'], 2 * MINUTE);
    assertNextAsked(h, ['codex'], 2 * MINUTE);
    assert.deepEqual(refreshCosts(h), ['claude']);
    assertNextAsked(h, ['codex'], 2 * MINUTE);
});

test('providers that timed out are asked one at a time, after the working ones', () => {
    const h = costHarness(['claude', 'codex', 'gemini']);
    h.fake.answerCosts([]);
    // Claude's scan took all the time; Codex's never started.
    timeOut(h, costKey('claude'));
    timeOut(h, costKey('codex'));
    h.fake.hold(costKey('codex'));
    assert.deepEqual(h.asked(() => h.poll()), ['claude', 'codex', 'gemini']);
    h.advance(1);
    h.fake.release(costKey('codex'));
    stopPolls(h);
    h.advance(300);
    assert.deepEqual(refreshCosts(h), ['gemini']);
    assert.deepEqual(refreshCosts(h), ['claude']);
    h.fake.answer(costKey('codex'), []);
    assert.deepEqual(refreshCosts(h), ['codex']);
    assert.deepEqual(refreshCosts(h), []);
    timeOut(h, costKey('codex'));
    h.advance(2 * MINUTE);
    assert.deepEqual(refreshCosts(h), ['codex', 'gemini']);
    // Fewest timeouts first, however long the other has waited.
    h.advance(8 * MINUTE);
    assert.deepEqual(refreshCosts(h), ['codex']);
    assert.deepEqual(refreshCosts(h), ['claude']);
    assert.deepEqual(refreshCosts(h), ['gemini']);
    assert.deepEqual(refreshCosts(h), []);
});

test('a provider that timed out gets its turn while others are due at every poll', () => {
    const h = costHarness(['claude', 'codex', 'copilot', 'gemini']);
    h.fake.answerCosts([]);
    timeOut(h, costKey('claude'));
    // The quick ones answer one poll apart. Until Claude gets a turn, each
    // later poll finds another of them due.
    h.fake.hold(costKey('copilot'));
    h.fake.hold(costKey('gemini'));
    h.poll();
    const timedOutAt = h.now;
    for (const provider of ['copilot', 'gemini']) {
        assert.deepEqual(h.asked(() => h.advance(55)), []);
        h.fake.release(costKey(provider));
    }
    const turns = [];
    while (h.now - timedOutAt < 20 * MINUTE * 1000) {
        const asked = h.asked(() => h.advance(55));
        if (!turns.length)
            assert.equal(asked.length, 1);
        if (asked.includes('claude')) {
            assert.deepEqual(asked, ['claude']);
            turns.push((h.now - timedOutAt) / 1000);
        }
    }
    // Due after 240 s, then 480 s later, and asked at most 120 s and one poll after that.
    assert.equal(turns.length, 2);
    assert.ok(turns[0] <= 240 + 175, `first at ${turns[0]} s`);
    assert.ok(turns[1] - turns[0] <= 480 + 175, `second after ${turns[1] - turns[0]} s`);
});

test('a clock set back makes a provider due', () => {
    const h = costHarness(['claude']);
    timeOut(h);
    h.poll();
    assert.deepEqual(refreshCosts(h), []);
    h.now -= 1;
    assert.deepEqual(refreshCosts(h), ['claude']);
});

test('what counts as a timeout', () => {
    const answers = (...reports) => h => h.fake.answer(COST, reports);
    const claude = fields => answers({provider: 'claude', ...fields});
    const cases = [
        ['HTTP 504', h => timeOut(h), true],
        ['HTTP 500', h => h.fake.answer(COST, {error: 'busy'}, {status: 500}), false],
        ['no connection', h => h.fake.fail(COST), false],
        ['a refresh without a last good report', claude({error: TIMED_OUT}), true],
        ['a refresh with one', claude({daily: [{totalCost: 1}], refreshError: TIMED_OUT}), true],
        ['no report', answers(), false],
        ['a null report', answers(null), false],
        ['a string', answers('timed out'), false],
        ['a list', answers([]), false],
        ['an empty report', answers({}), false],
        ['a report without a provider', answers({error: TIMED_OUT}), false],
        ['another provider’s report', answers({provider: 'codex', error: TIMED_OUT}), false],
        ['no days', claude({daily: []}), false],
        ['a null error', claude({error: null}), false],
        ['an error that is a string', claude({error: 'timed out'}), false],
        ['an error without a message', claude({error: {}}), false],
        ['a message that is a number', claude({error: {message: 504}}), false],
        ['"timed out" not at the end', claude({error: {message: 'timed out reading, then failed'}}), false],
        ['another refresh error', claude({refreshError: {message: 'no logs'}}), false],
    ];
    for (const [name, arrange, timedOut] of cases) {
        const h = costHarness(['claude']);
        h.fake.answerCosts([]); // data first: every later failure is recorded
        h.poll();
        arrange(h);
        assertNextAsked(h, ['claude'], 2 * MINUTE, name);
        assertNextAsked(h, ['claude'], (timedOut ? 4 : 2) * MINUTE, name);
    }
});

test('a failure before any cost data is asked again at the next poll', () => {
    const h = costHarness(['claude']);
    h.fake.fail(COST);
    assert.deepEqual(h.asked(() => h.poll()), ['claude']);
    assert.deepEqual(h.asked(() => h.advance(55)), ['claude']);
    assert.deepEqual(h.monitor.state.costs, []);
});

test('a failure after any answer, even an empty one, waits 2 minutes', () => {
    const h = costHarness(['claude']);
    h.fake.answerCosts([]);
    h.poll();
    h.fake.fail(COST);
    assertNextAsked(h, ['claude'], 2 * MINUTE);
    assertNextAsked(h, ['claude'], 2 * MINUTE);
});

test('a request that ran out of time before any cost data waits 4 minutes', () => {
    const real = (_request, cb) => cb(null, Object.assign(new Error('No answer.'), {timedOut: true}));
    const h = costHarness(['claude'], {real});
    assert.deepEqual(h.asked(() => h.poll()), ['claude']);
    assertNextAsked(h, ['claude'], 4 * MINUTE);
});

test('a failed refresh keeps the last report that had days', () => {
    const h = costHarness(['claude']);
    h.fake.answerCosts([cost('claude')]);
    h.poll();
    h.fake.answerCosts([{provider: 'claude', daily: [], error: {message: 'no logs'}}]);
    assertNextAsked(h, ['claude'], 2 * MINUTE);
    assert.deepEqual(h.monitor.state.costs, [cost('claude')]);
    assert.deepEqual(h.changed, [['claude']]);
});

test('a failed report shows when there was none with days', () => {
    const h = costHarness(['claude']);
    const failed = message => ({provider: 'claude', error: {message}});
    for (const message of ['no logs', 'no access']) {
        h.fake.answerCosts([failed(message)]);
        if (message === 'no logs')
            h.poll();
        else
            assertNextAsked(h, ['claude'], 2 * MINUTE);
        assert.deepEqual(h.monitor.state.costs, [failed(message)]);
    }
});

test('state.costs is a new array only when a report changed', () => {
    const h = costHarness(['claude', 'codex']);
    h.fake.answerCosts([cost('claude'), cost('codex')]);
    h.poll();
    const {costs} = h.monitor.state;
    assert.deepEqual(h.changed, [['claude'], ['codex']]);
    h.changed.length = 0;
    assertNextAsked(h, ['claude', 'codex'], 2 * MINUTE);
    h.fake.answerCosts([]);
    assertNextAsked(h, ['claude', 'codex'], 2 * MINUTE);
    assert.equal(h.monitor.state.costs, costs);
    assert.deepEqual(h.changed, []);
    h.fake.answerCosts([cost('claude'), cost('codex', 2)]);
    assertNextAsked(h, ['claude', 'codex'], 2 * MINUTE);
    assert.notEqual(h.monitor.state.costs, costs);
    assert.deepEqual(h.monitor.state.costs, [cost('claude'), cost('codex', 2)]);
    assert.deepEqual(costs, [cost('claude'), cost('codex')]);
    assert.deepEqual(h.changed, [['codex']]);
});

test('an answer with several reports gives one onCosts, without the odd ones', () => {
    const h = costHarness(['claude']);
    h.fake.answer(COST, [null, 'odd', {daily: []}, {provider: 7}, cost('claude'), cost('codex')]);
    h.poll();
    assert.deepEqual(h.changed, [['claude', 'codex']]);
    assert.deepEqual(h.monitor.state.costs, [cost('claude'), cost('codex')]);
});

test('reports are applied one at a time, with one round out', () => {
    const h = costHarness(['claude', 'codex']);
    h.fake.answerCosts([cost('claude'), cost('codex')]);
    h.fake.hold(costKey('claude'));
    h.fake.hold(costKey('codex'));
    h.poll();
    h.fake.release(costKey('codex'));
    assert.deepEqual(h.monitor.state.costs, [cost('codex')]);
    // Codex is due again by then, but Claude's request is still out.
    assert.deepEqual(h.asked(() => h.advance(3 * MINUTE)), []);
    assert.deepEqual(refreshCosts(h), []);
    h.fake.release(costKey('claude'));
    assert.deepEqual(h.monitor.state.costs, [cost('codex'), cost('claude')]);
    assert.deepEqual(h.changed, [['codex'], ['claude']]);
    assert.deepEqual(refreshCosts(h), ['codex']);
});

test('a cost round that is out when serve restarts stays out, and counts', () => {
    const h = costHarness(['claude']);
    h.fake.answerCosts([cost('claude')]);
    h.fake.hold(COST);
    h.poll();
    h.serve.serveRestarted();
    assert.deepEqual(h.asked(() => h.poll()), []);
    h.fake.release(COST);
    assert.deepEqual(h.monitor.state.costs, [cost('claude')]);
    assertNextAsked(h, ['claude'], 2 * MINUTE);
});

test('the round has ended when its last onCosts runs', () => {
    const h = costHarness(['claude', 'codex'], {hooks: {costs: ({monitor}) => monitor.refreshCosts()}});
    h.fake.answerCosts([cost('codex')]);
    timeOut(h, costKey('claude'));
    h.poll();
    stopPolls(h);
    h.advance(4 * MINUTE);
    h.fake.answerCosts([cost('codex', 2)]);
    assert.deepEqual(refreshCosts(h), ['codex', 'claude']);
});

test('a local provider is read here and never asked of serve', async () => {
    let reads = 0;
    const h = costHarness(['local', 'constructor'], {localCosts: {
        local: async () => cost('local', ++reads),
    }});
    h.fake.answer(COST, []);
    // An odd id is not mistaken for a local one.
    assert.deepEqual(h.asked(() => h.poll()), ['constructor']);
    await nextTurn();
    assert.deepEqual(h.monitor.state.costs, [cost('local', 1)]);
    assert.deepEqual(h.changed, [['local']]);
    assertNextAsked(h, ['constructor'], 2 * MINUTE);
    await nextTurn();
    assert.deepEqual(h.monitor.state.costs, [cost('local', 2)]);
});

test('a local provider with nothing to read, or that fails, waits 2 minutes', async t => {
    const [warned] = muted(t, 'warn');
    const readers = [
        async () => null,
        async () => {
            throw new Error('no database, timed out');
        },
        () => {
            throw new Error('no python');
        },
    ];
    for (const read of readers) {
        let reads = 0;
        const h = costHarness(['local'], {localCosts: {
            local: () => {
                reads++;
                return read();
            },
        }});
        h.poll();
        await nextTurn();
        stopPolls(h);
        h.advance(2 * MINUTE - 0.5);
        h.monitor.refreshCosts();
        assert.equal(reads, 1);
        h.advance(0.5);
        h.monitor.refreshCosts();
        assert.equal(reads, 2);
        await nextTurn();
        assert.deepEqual([h.monitor.state.costs, h.changed], [[], []]);
    }
    assert.deepEqual([...new Set(warned.calls.map(call => call.arguments[0]))], [
        'usagebar: local local cost failed: no database, timed out',
        'usagebar: local local cost failed: no python',
    ]);
});

test('a local report is cost data, nothing to read is not', async () => {
    for (const [report, asked] of [[cost('local'), []], [null, ['claude']]]) {
        const h = costHarness(['local', 'claude'], {localCosts: {local: async () => report}});
        h.fake.fail(COST);
        h.poll();
        await nextTurn();
        // Claude's first failure came before the local report.
        assert.deepEqual(h.asked(() => h.advance(55)), ['claude']);
        assert.deepEqual(h.asked(() => h.advance(55)), asked);
    }
});

test('stop() while a cost round is out drops its answers', async t => {
    const [warned] = muted(t, 'warn');
    const ends = [];
    const pending = () => new Promise((resolve, reject) => ends.push({resolve, reject}));
    const h = costHarness(['claude', 'local', 'other'], {localCosts: {local: pending, other: pending}});
    h.fake.answerCosts([cost('claude')]);
    h.fake.hold(COST);
    h.poll();
    const {costs} = h.monitor.state;
    h.monitor.stop();
    assert.deepEqual(h.asked(() => {
        h.fake.release(COST);
        h.advance(3 * MINUTE);
        h.monitor.refreshCosts();
    }), []);
    ends[0].resolve(cost('local'));
    ends[1].reject(new Error('cancelled'));
    await nextTurn();
    assert.equal(h.monitor.state.costs, costs);
    assert.deepEqual([costs, h.changed, warned.callCount(), ends.length], [[], [], 0, 2]);
});

test('stop() inside onCosts sends no more of the round', async () => {
    let reads = 0;
    const h = costHarness(['claude', 'codex', 'local'], {
        hooks: {costs: ({monitor}) => monitor.stop()},
        localCosts: {local: async () => cost('local', ++reads)},
    });
    h.fake.answerCosts([cost('claude'), cost('codex')]);
    assert.deepEqual(h.asked(() => h.poll()), ['claude']);
    await nextTurn();
    assert.deepEqual([h.monitor.state.costs, h.changed, reads], [[cost('claude')], [['claude']], 0]);
    assert.deepEqual(h.due(), []);
});

test('a throwing onCosts stops neither the round nor polling', t => {
    const h = costHarness(['claude', 'codex'], {hooks: {
        costs: () => {
            throw new Error('render bug');
        },
    }});
    const [logged] = muted(t, 'error');
    h.fake.answerCosts([cost('claude'), cost('codex')]);
    assert.deepEqual(h.asked(() => h.poll()), ['claude', 'codex']);
    assert.equal(logged.callCount(), 2);
    assert.equal(h.monitor.state.costs.length, 2);
    assert.deepEqual([h.errors, h.due()], [[], [55]]);
    assertNextAsked(h, ['claude', 'codex'], 2 * MINUTE);
});

test('an onUsage that throws or stops the monitor asks for no cost', t => {
    muted(t, 'error');
    const fail = () => {
        throw new Error('render bug');
    };
    for (const usageHook of [fail, ({monitor}) => monitor.stop()]) {
        const h = costHarness(['claude'], {hooks: {usage: usageHook}});
        assert.deepEqual(h.asked(() => h.poll()), []);
    }
});
