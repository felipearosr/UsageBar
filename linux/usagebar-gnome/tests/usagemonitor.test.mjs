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
function harness({health = NO_ROWS, hooks = {}, start = true} = {}) {
    const fake = new FakeServe();
    const h = {fake, now: START, timers: new Map(), log: [], errors: []};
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
    // The requests `act` sends, without Machine Sync's own.
    h.sent = act => {
        const before = fake.requests.length;
        act();
        return fake.requests.slice(before).filter(request => !request.includes('/sync/'));
    };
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
