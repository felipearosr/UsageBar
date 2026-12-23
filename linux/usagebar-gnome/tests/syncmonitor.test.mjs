import test from 'node:test';
import assert from 'node:assert/strict';

import {FakeServe} from '../usagebar@felipearosr.github.io/fakeserve.js';
import {machinesView, SYNC_PUSH_SECS} from '../usagebar@felipearosr.github.io/machinesync.js';
import {SyncMonitor} from '../usagebar@felipearosr.github.io/syncmonitor.js';

const HEALTH = 'GET /health';
const STATUS = 'GET /sync/status';
const REFRESH = 'GET /sync/status?refresh=1';
const PUSH = 'POST /sync/push';
const START = Date.parse('2026-09-24T12:00:00Z');
const WITH_SYNC = {status: 'ok', capabilities: ['machineSync']};
const WITHOUT_SYNC = {status: 'ok', capabilities: []};

// A monitor on a real ServeClient and a FakeServe that answers at once. The
// clock stands still until advance(); random 0.5 means a push every 150 s.
function harness({hooks = {}, paired = true} = {}) {
    const fake = new FakeServe();
    const h = {fake, now: START, port: 42001, tabVisible: false, health: [], changes: 0, catalogs: 0, pushErrors: []};
    h.refreshedAt = null;
    h.status = () => ({paired: true, refreshedAt: h.refreshedAt, status: {machines: []}});
    h.goodReads = () => {
        fake.answer(STATUS, () => h.status());
        fake.answer(REFRESH, () => {
            h.refreshedAt = new Date(h.now).toISOString();
            return h.status();
        });
    };
    h.pair = () => {
        h.goodReads();
        fake.answer(PUSH, {ok: true});
    };
    fake.answer(HEALTH, WITH_SYNC);
    if (paired)
        h.pair();
    else
        fake.answer(STATUS, {paired: false});
    h.serve = fake.client({port: () => h.port});
    h.monitor = new SyncMonitor({
        serve: h.serve,
        tabVisible: () => h.tabVisible,
        now: () => h.now,
        random: () => 0.5,
        onHealth: ok => {
            h.health.push(ok);
            hooks.onHealth?.(h, ok);
        },
        onChange: () => {
            h.changes++;
            hooks.onChange?.(h);
        },
        onCatalog: () => h.catalogs++,
        onPushError: (...args) => h.pushErrors.push(args),
    });
    // The requests one tick sends, `secs` later.
    h.tick = (secs = 0) => {
        h.now += secs * 1000;
        fake.requests.length = 0;
        h.monitor.tick();
        return [...fake.requests];
    };
    h.view = () => machinesView(h.monitor.payload, {now: h.now, fetchError: h.monitor.fetchError});
    return h;
}

test('paired: health, a cheap read, then a push and a refresh right away', () => {
    const h = harness();
    assert.deepEqual(h.tick(), [HEALTH, STATUS, PUSH, REFRESH]);
    assert.deepEqual([h.monitor.paired, h.monitor.support, h.monitor.reportChecked], [true, 'available', true]);
    assert.equal(h.monitor.report.capabilities.has('machineSync'), true);
    assert.deepEqual(h.health, [true]);
    assert.ok(h.changes > 0);
    assert.equal(h.catalogs, 2);
    assert.equal(h.view().stale, false);
});

test('pushes keep their cadence and refreshes wait for old data or the open tab', () => {
    const h = harness();
    h.tick();
    assert.deepEqual(h.tick(15), [STATUS]);
    assert.deepEqual(h.tick(SYNC_PUSH_SECS - 16), [STATUS]);
    assert.deepEqual(h.tick(1), [PUSH, STATUS]);
    // Five minutes after the last refresh the data is old.
    assert.deepEqual(h.tick(SYNC_PUSH_SECS), [PUSH, REFRESH]);
    // With the tab open, reads follow the push cadence.
    h.tabVisible = true;
    assert.deepEqual(h.tick(SYNC_PUSH_SECS), [PUSH, REFRESH]);
});

test('a read that brings nothing new keeps the payload object', () => {
    const h = harness();
    h.tick();
    const {payload} = h.monitor;
    const {catalogs} = h;
    h.tick(15);
    assert.equal(h.monitor.payload, payload);
    assert.equal(h.catalogs, catalogs);
    h.refreshedAt = new Date(h.now).toISOString();
    h.tick(15);
    assert.equal(h.monitor.payload.refreshedAt, h.refreshedAt);
    assert.equal(h.catalogs, catalogs + 1);
});

test('unpaired: only the cheap read, and pairing done in Settings is noticed', () => {
    const h = harness({paired: false});
    h.tabVisible = true;
    assert.deepEqual(h.tick(), [HEALTH, STATUS]);
    for (let i = 0; i < 3; i++)
        assert.deepEqual(h.tick(400), [STATUS]);
    assert.deepEqual([h.monitor.paired, h.monitor.payload], [false, null]);
    h.pair();
    assert.deepEqual(h.tick(15), [STATUS, PUSH, REFRESH]);
    assert.equal(h.monitor.paired, true);
});

test('leaving the Sync Group clears everything, and pairing again pushes at once', () => {
    const h = harness();
    h.fake.answer(PUSH, {error: 'offline'}, {status: 502});
    h.tick();
    assert.equal(h.monitor.pushError, 'offline');
    h.fake.answer(STATUS, {paired: false});
    assert.deepEqual(h.tick(15), [STATUS]);
    const {paired, payload, fetchError, pushError} = h.monitor;
    assert.deepEqual([paired, payload, fetchError, pushError], [false, null, null, null]);
    h.refreshedAt = null; // another Sync Group: serve has read nothing yet
    h.pair();
    assert.deepEqual(h.tick(15), [STATUS, PUSH, REFRESH]);
});

test('failed refreshes in a row keep the last good data until a read works again', () => {
    const h = harness();
    h.tick();
    const good = h.monitor.payload;
    h.tabVisible = true;
    h.fake.fail(REFRESH, 'timed out');
    for (let i = 0; i < 4; i++) {
        assert.deepEqual(h.tick(SYNC_PUSH_SECS), [PUSH, REFRESH]);
        assert.equal(h.monitor.payload, good);
        assert.equal(h.monitor.fetchError.message, 'timed out');
        assert.equal(h.view().stale, true);
        assert.match(h.view().banner, /^codexbar serve isn't answering\. Showing data from \d+ min ago\.$/);
    }
    h.goodReads();
    h.tick(SYNC_PUSH_SECS);
    assert.equal(h.monitor.fetchError, null);
    assert.deepEqual([h.view().stale, h.view().banner], [false, null]);
});

test('a Sync Server error and its reason outlive cheap reads until a refresh works', () => {
    const h = harness();
    h.tick();
    h.tabVisible = true;
    h.fake.answer(REFRESH, () => ({...h.status(), error: 'Too many requests', reason: 'rate_limited'}));
    assert.deepEqual(h.tick(SYNC_PUSH_SECS), [PUSH, REFRESH]);
    const banner = 'The Sync Server is getting too many requests. Showing data from 2 min ago.';
    assert.equal(h.view().banner, banner);
    for (let i = 0; i < 2; i++) {
        assert.deepEqual(h.tick(5), [STATUS]);
        assert.deepEqual([h.monitor.payload.error, h.monitor.payload.reason], ['Too many requests', 'rate_limited']);
        assert.equal(h.view().banner, banner);
    }
    // Something else (another client of serve) refreshed: the error is over.
    h.refreshedAt = new Date(h.now).toISOString();
    h.tick(5);
    assert.equal('error' in h.monitor.payload, false);
    assert.equal(h.view().banner, null);
});

test('serve failing sets fetchError on a cheap read too, and one good read clears it', () => {
    const h = harness();
    h.tick();
    h.fake.answer(STATUS, {error: 'cache unreadable'}, {status: 500});
    h.tick(15);
    assert.deepEqual([h.monitor.paired, h.monitor.fetchError.status], [true, 500]);
    assert.equal(h.view().stale, true);
    h.goodReads();
    h.tick(15);
    assert.deepEqual([h.monitor.fetchError, h.view().stale], [null, false]);
});

test('a report without machineSync means no sync request at all', () => {
    const h = harness();
    h.fake.answer(HEALTH, WITHOUT_SYNC);
    assert.deepEqual(h.tick(), [HEALTH]);
    assert.deepEqual([h.tick(15), h.tick(400)], [[], []]);
    assert.deepEqual([h.monitor.support, h.monitor.payload], ['needs-upgrade', null]);
    assert.ok(h.changes > 0);
});

test('without a report one 404 ends the probing', () => {
    const h = harness();
    h.fake.answer(HEALTH, {status: 'ok'});
    h.fake.answer(STATUS, {error: 'Not found'}, {status: 404});
    assert.deepEqual(h.tick(), [HEALTH, STATUS]);
    assert.deepEqual([h.tick(15), h.tick(400)], [[], []]);
    const {support, paired, payload, fetchError} = h.monitor;
    assert.deepEqual([support, paired, payload, fetchError], ['needs-upgrade', false, null, null]);
});

test('a push answered not_paired unpairs, and sends no refresh', () => {
    const h = harness();
    h.tick();
    h.fake.answer(PUSH, {error: 'Machine Sync is off.'}, {status: 409});
    h.fake.answer(STATUS, {paired: false});
    // The refresh is due as well, but not any more once the push is answered.
    assert.deepEqual(h.tick(400), [PUSH, STATUS]);
    assert.deepEqual([h.monitor.paired, h.monitor.payload, h.monitor.pushError], [false, null, null]);
    assert.deepEqual(h.pushErrors, []);
});

test('a read sent before the push found out does not pair again', () => {
    const h = harness();
    h.tick();
    h.fake.hold(PUSH);
    h.fake.hold(REFRESH);
    assert.deepEqual(h.tick(400), [PUSH, REFRESH]);
    h.fake.answer(PUSH, {error: 'Off.', reason: 'not_paired'}, {status: 409});
    h.fake.release(PUSH);
    assert.equal(h.monitor.paired, false);
    h.fake.release(REFRESH);
    assert.equal(h.monitor.paired, false);
    h.fake.answer(STATUS, {paired: false});
    assert.deepEqual(h.tick(15), [STATUS]);
});

test('a read answered not_paired unpairs', () => {
    const h = harness();
    h.tick();
    h.fake.answer(STATUS, {error: 'Off.', reason: 'not_paired'}, {status: 409});
    h.tick(15);
    assert.deepEqual([h.monitor.paired, h.monitor.payload, h.monitor.fetchError], [false, null, null]);
});

test('a push error is told once until it changes or a push works', () => {
    const h = harness();
    const push = (payload, status) => {
        h.fake.answer(PUSH, payload, {status});
        h.tick(SYNC_PUSH_SECS);
    };
    h.tick();
    push({error: 'offline'}, 502);
    push({error: 'offline'}, 502);
    push({error: 'too big'}, 502);
    push({ok: true}, 200);
    assert.equal(h.monitor.pushError, null);
    push({error: 'too big'}, 502);
    assert.deepEqual(h.pushErrors, [['offline'], ['too big'], ['too big']]);
});

test('health is asked again on every tick until it answers', () => {
    const h = harness();
    h.fake.fail(HEALTH);
    assert.deepEqual([h.tick(), h.tick(15)], [[HEALTH], [HEALTH]]);
    assert.deepEqual([h.health, h.monitor.healthInFlight, h.monitor.reportChecked], [[false, false], false, false]);
    h.fake.answer(HEALTH, WITH_SYNC);
    assert.deepEqual(h.tick(15), [HEALTH, STATUS, PUSH, REFRESH]);
    h.port = 0;
    assert.deepEqual(h.tick(400), []);
});

test('only one health and one read are out at a time', () => {
    const h = harness();
    h.fake.hold(HEALTH);
    assert.deepEqual(h.tick(), [HEALTH]);
    assert.equal(h.monitor.healthInFlight, true);
    h.monitor.fetchReport();
    assert.deepEqual(h.tick(15), []);
    h.fake.hold(STATUS);
    h.fake.release(HEALTH);
    assert.equal(h.monitor.healthInFlight, false);
    assert.deepEqual(h.tick(15), []);
    h.fake.release(STATUS);
    assert.equal(h.monitor.paired, true);
});

test('reset during a hung health: the new serve is asked, the old answer dropped', () => {
    const h = harness();
    h.fake.hold(HEALTH);
    h.tick();
    h.monitor.reset();
    assert.equal(h.monitor.healthInFlight, false);
    assert.deepEqual(h.tick(), [HEALTH]);
    // Both wait on the same key; the old one is answered first.
    h.fake.release(HEALTH);
    assert.deepEqual(h.health, [true]);
    assert.equal(h.monitor.paired, true);
});

test('reset during a hung read and push keeps the screen and starts over', () => {
    const h = harness();
    h.tick();
    const good = h.monitor.payload;
    h.fake.hold(REFRESH);
    h.fake.hold(PUSH);
    assert.deepEqual(h.tick(400), [PUSH, REFRESH]);
    h.monitor.reset();
    assert.deepEqual([h.monitor.paired, h.monitor.payload, h.monitor.reportChecked], [true, good, false]);
    assert.deepEqual(h.tick(15), [HEALTH, STATUS]);
    const {payload} = h.monitor;
    h.fake.answer(PUSH, {error: 'Off.'}, {status: 409});
    h.fake.fail(REFRESH);
    h.fake.release(PUSH);
    h.fake.release(REFRESH);
    assert.deepEqual([h.monitor.paired, h.monitor.payload, h.monitor.fetchError], [true, payload, null]);
});

test('support returns when serve restarts as a CLI that has Machine Sync', () => {
    for (const health of [WITHOUT_SYNC, {status: 'ok'}]) {
        const h = harness();
        h.fake.answer(HEALTH, health);
        h.fake.answer(STATUS, {error: 'Not found'}, {status: 404});
        h.tick();
        assert.equal(h.monitor.support, 'needs-upgrade');
        h.fake.answer(HEALTH, WITH_SYNC);
        h.goodReads();
        h.monitor.reset();
        assert.deepEqual(h.tick(), [HEALTH, STATUS, PUSH, REFRESH]);
        assert.deepEqual([h.monitor.support, h.monitor.paired], ['available', true]);
    }
});

test('hooks that call back in, and hooks that throw, neither recurse nor get anything stuck', t => {
    t.mock.method(console, 'error', () => {});
    const again = h => {
        h.monitor.tick();
        h.monitor.fetchReport();
        throw new Error('render bug');
    };
    const h = harness({hooks: {onHealth: again, onChange: h => {
        h.monitor.tick();
        throw new Error('render bug');
    }}});
    h.fake.fail(HEALTH);
    assert.deepEqual(h.tick(), [HEALTH]);
    h.fake.answer(HEALTH, WITH_SYNC);
    assert.deepEqual(h.tick(15), [HEALTH, STATUS, PUSH, REFRESH]);
    assert.deepEqual(h.tick(15), [STATUS]);
    // The same when the answer comes later, outside any tick.
    h.fake.hold(STATUS);
    assert.deepEqual(h.tick(15), [STATUS]);
    h.fake.release(STATUS);
    assert.deepEqual(h.fake.requests, [STATUS, STATUS]);
    assert.deepEqual(h.tick(15), [STATUS]);
});

test('onHealth can reset the monitor', () => {
    let resets = 0;
    const h = harness({hooks: {onHealth: ({monitor}) => {
        if (!resets++) {
            monitor.reset();
            monitor.tick();
        }
    }}});
    assert.deepEqual(h.tick(), [HEALTH, HEALTH, STATUS, PUSH, REFRESH]);
    assert.deepEqual(h.tick(15), [STATUS]);
});

// ---------- FakeServe ----------

test('FakeServe: exact keys win, the rest goes to the real transport or 404', () => {
    const answers = [];
    const get = (fake, path) => fake.transport({method: 'GET', url: `http://127.0.0.1:1${path}`},
        (response, error) => answers.push(error ? error.message : `${response.status} ${response.body}`));
    const fake = new FakeServe((_request, cb) => cb({status: 200, body: 'real'}));
    fake.answer('GET /a', request => request.method);
    fake.answer('GET /a?x=1', 2, {status: 500});
    for (const path of ['/a', '/a?y=1', '/a?x=1', '/b'])
        get(fake, path);
    fake.hold('GET /a');
    get(fake, '/a');
    fake.fail('GET /a', 'refused');
    assert.equal(answers.length, 4);
    fake.release('GET /a');
    fake.clear();
    get(fake, '/a?x=1');
    get(new FakeServe(), '/a');
    assert.deepEqual(answers, ['200 "GET"', '200 "GET"', '500 2', '200 real', 'refused', '200 real',
        '404 {"error":"Not found"}']);
    assert.deepEqual(fake.requests, ['GET /a', 'GET /a?y=1', 'GET /a?x=1', 'GET /b', 'GET /a', 'GET /a?x=1']);
});
