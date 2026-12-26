import test from 'node:test';
import assert from 'node:assert/strict';
import {MEMORY_CHECK_SECS, STUCK_SAMPLES} from '../usagebar@felipearosr.github.io/servememory.js';
import {MEMORY_RESTART_GAP_SECS, ServeSupervisor} from '../usagebar@felipearosr.github.io/servesupervisor.js';

function harness() {
    const timers = new Map();
    const removed = [];
    const states = [];
    const procs = [];
    let clock = 0;
    let nextId = 0;
    let port = 42000;
    const deps = {
        pickPort: () => ++port,
        spawn: (argv, env) => {
            const proc = {
                argv, env, terminated: 0, killed: 0,
                wait(cb) { this.exit = cb; },
                terminate() { this.terminated++; },
                kill() { this.killed++; },
            };
            procs.push(proc);
            return proc;
        },
        addTimeout: (secs, cb) => {
            timers.set(++nextId, {secs, cb});
            return nextId;
        },
        removeTimeout: id => {
            removed.push(id);
            timers.delete(id);
        },
        now: () => clock,
    };
    const supervisor = new ServeSupervisor('/stub', 60, (...args) => states.push(args), deps, 120);
    return {
        supervisor, deps, timers, procs, states, removed,
        advance(ms) { clock += ms; },
        fire(id = timers.keys().next().value) {
            const timer = timers.get(id);
            assert.ok(timer, `timer ${id} exists`);
            timers.delete(id);
            timer.cb();
            return timer.secs;
        },
    };
}

test('start spawns once with the existing serve arguments and reports its port', () => {
    const h = harness();
    h.supervisor.start();
    h.supervisor.start();
    assert.equal(h.procs.length, 1);
    assert.deepEqual(h.procs[0].argv, ['/stub', 'serve', '--port', '42001',
        '--refresh-interval', '60', '--request-timeout', '120']);
    assert.deepEqual(h.states, [[42001, '']]);
});

test('each spawn gets a fresh action token in its environment, cleared when serve goes away', () => {
    const h = harness();
    let n = 0;
    h.deps.actionToken = () => `fake-token-${++n}`;
    h.supervisor.start();
    assert.deepEqual(h.procs[0].env, {USAGEBAR_SERVE_ACTION_TOKEN: 'fake-token-1'});
    assert.equal(h.supervisor.actionToken, 'fake-token-1');
    h.procs[0].exit();
    assert.equal(h.supervisor.actionToken, null);
    h.fire();
    assert.deepEqual(h.procs[1].env, {USAGEBAR_SERVE_ACTION_TOKEN: 'fake-token-2'});
    assert.equal(h.supervisor.actionToken, 'fake-token-2');
    h.supervisor.stop();
    assert.equal(h.supervisor.actionToken, null);
});

test('a token that fails to generate starts serve without one', () => {
    const h = harness();
    h.deps.actionToken = () => { throw new Error('no /dev/urandom'); };
    h.supervisor.start();
    assert.equal(h.procs.length, 1);
    assert.deepEqual(h.procs[0].env, {});
    assert.equal(h.supervisor.actionToken, null);
    assert.deepEqual(h.states, [[42001, '']]);
});

test('without an actionToken dep serve starts with no token', () => {
    const h = harness();
    h.supervisor.start();
    assert.deepEqual(h.procs[0].env, {});
    assert.equal(h.supervisor.actionToken, null);
});

test('late exit after restart cannot clear the replacement or schedule another child', () => {
    const h = harness();
    h.supervisor.start();
    h.supervisor.restart(120);
    h.procs[0].exit();
    assert.equal(h.supervisor.port, 42002);
    assert.deepEqual(h.states, [[42001, ''], [42002, '']]);
    assert.equal(h.timers.size, 0);
    assert.equal(h.procs[1].argv[5], '120');
    h.procs[1].exit();
    assert.equal(h.timers.size, 1);
    assert.match(h.states.at(-1)[1], /exited/);
});

test('crash loops back off at 2, 4, 8, 16 and at most 30 seconds', () => {
    const h = harness();
    h.supervisor.start();
    const delays = [];
    for (let i = 0; i < 7; i++) {
        h.procs.at(-1).exit();
        delays.push(h.fire());
    }
    assert.deepEqual(delays, [2, 4, 8, 16, 30, 30, 30]);
});

test('a child alive for thirty seconds resets the backoff', () => {
    const h = harness();
    h.supervisor.start();
    for (let i = 0; i < 3; i++) {
        h.procs.at(-1).exit();
        h.fire();
    }
    h.advance(31000);
    h.procs.at(-1).exit();
    assert.equal(h.fire(), 2);
});

test('each respawn chooses a fresh port', () => {
    const h = harness();
    h.supervisor.start();
    h.procs[0].exit();
    h.fire();
    assert.deepEqual(h.procs.map(p => p.argv[3]), ['42001', '42002']);
});

test('stop sends SIGTERM before the three second SIGKILL fallback', () => {
    const h = harness();
    h.supervisor.start();
    h.supervisor.stop();
    assert.equal(h.supervisor.port, 0);
    assert.equal(h.procs[0].terminated, 1);
    assert.equal(h.procs[0].killed, 0);
    assert.equal(h.fire(), 3);
    assert.equal(h.procs[0].killed, 1);
    h.procs[0].exit();
    assert.equal(h.timers.size, 0);
});

test('an exit during the grace period removes the kill timer and never restarts', () => {
    const h = harness();
    h.supervisor.start();
    h.supervisor.stop();
    const id = [...h.timers.keys()][0];
    h.procs[0].exit();
    assert.deepEqual(h.removed, [id]);
    assert.equal(h.timers.size, 0);
    assert.equal(h.procs[0].killed, 0);
});

test('port allocation failure reports the error and retries', () => {
    const h = harness();
    h.deps.pickPort = () => { throw new Error('unavailable'); };
    h.supervisor.start();
    assert.deepEqual(h.states, [[null, 'no free loopback port: unavailable']]);
    assert.equal(h.procs.length, 0);
    assert.equal(h.fire(), 2);
    assert.equal(h.fire(), 4);
});

test('spawn failure backs off and stop cancels its pending restart', () => {
    const h = harness();
    h.deps.spawn = () => { throw new Error('not executable'); };
    h.supervisor.start();
    assert.match(h.states[0][1], /failed to start codexbar serve: not executable/);
    assert.equal(h.supervisor.port, 0);
    h.fire();
    assert.equal([...h.timers.values()][0].secs, 4);
    h.supervisor.stop();
    assert.equal(h.timers.size, 0);
});

test('rapid restarts keep independent shutdown timers for all retiring children', () => {
    const h = harness();
    h.supervisor.start();
    h.supervisor.restart(90);
    h.supervisor.restart(120);
    assert.equal(h.timers.size, 2);
    h.procs[0].exit();
    assert.equal(h.timers.size, 1);
    h.fire();
    assert.deepEqual(h.procs.map(p => [p.terminated, p.killed]), [[1, 0], [1, 1], [0, 0]]);
    assert.equal(h.supervisor.port, 42003);
    h.procs[1].exit();
    assert.equal(h.timers.size, 0);
});

test('repeated stop never replaces a pending kill timer', () => {
    const h = harness();
    h.supervisor.start();
    h.supervisor.stop();
    h.supervisor.stop();
    assert.equal(h.procs[0].terminated, 1);
    assert.equal(h.timers.size, 1);
});

// ---------- memory limit ----------

const LIMIT = 1536 * 1024 * 1024;
const STUCK_STATUS = 'codexbar serve is stuck at its memory limit — restarting…';

// A harness whose children answer readMemory through `answers`, oldest first.
function memoryHarness() {
    const h = harness();
    const spawn = h.deps.spawn;
    h.answers = [];
    h.deps.spawn = (...args) => {
        const proc = spawn(...args);
        proc.readMemory = cb => h.answers.push(cb);
        return proc;
    };
    let hits = 0;
    let refaults = 0;
    // Counters grow from one reading to the next, as the kernel's do.
    h.stuck = () => ({limit: LIMIT, limitHits: hits += 1000, fileCache: 1024 * 1024, refaults: refaults += 1e6});
    h.scan = () => ({...h.stuck(), fileCache: LIMIT / 2});
    h.calm = () => ({limit: LIMIT, limitHits: hits, fileCache: 1024 * 1024, refaults});
    // Fires the only timer, which must be the memory check.
    h.check = () => {
        h.advance(MEMORY_CHECK_SECS * 1000);
        assert.equal(h.timers.size, 1);
        assert.equal(h.fire(), MEMORY_CHECK_SECS);
    };
    h.read = memory => {
        h.check();
        h.answers.shift()(memory);
    };
    // The first reading is only the baseline of the first interval.
    h.fillUp = () => {
        for (let i = 0; i <= STUCK_SAMPLES; i++)
            h.read(h.stuck());
    };
    return h;
}

test('a serve stuck at its memory limit is terminated, then replaced once it has exited', () => {
    const h = memoryHarness();
    h.deps.actionToken = () => 'fake-token';
    h.supervisor.start();
    for (let i = 0; i < STUCK_SAMPLES; i++)
        h.read(h.stuck());
    assert.equal(h.procs[0].terminated, 0);
    h.read(h.stuck());
    assert.equal(h.procs[0].terminated, 1);
    assert.equal(h.supervisor.port, 0);
    assert.equal(h.supervisor.actionToken, null);
    assert.deepEqual(h.states, [[42001, ''], [null, STUCK_STATUS]]);
    assert.deepEqual([...h.timers.values()].map(t => t.secs), [3]);
    assert.equal(h.procs.length, 1);

    h.procs[0].exit();
    assert.equal(h.states.length, 2, 'the exit keeps the memory status');
    assert.equal(h.procs.length, 1);
    assert.equal(h.fire(), 2);
    assert.equal(h.procs.length, 2);
    assert.deepEqual(h.states.at(-1), [42002, '']);
    assert.equal(h.timers.size, 1, 'only the memory check of the replacement');
});

test('a stuck serve that ignores SIGTERM is killed, and its exit keeps the memory status', () => {
    const h = memoryHarness();
    h.supervisor.start();
    h.fillUp();
    assert.equal(h.fire(), 3);
    assert.equal(h.procs[0].killed, 1);
    assert.equal(h.timers.size, 0);
    h.procs[0].exit();
    assert.deepEqual(h.states.at(-1), [null, STUCK_STATUS]);
    h.fire();
    assert.equal(h.procs.length, 2);
});

test('an ordinary exit after a memory restart is reported as an exit', () => {
    const h = memoryHarness();
    h.supervisor.start();
    h.fillUp();
    h.procs[0].exit();
    h.fire();
    h.procs[1].exit();
    assert.match(h.states.at(-1)[1], /exited/);
    assert.deepEqual([...h.timers.values()].map(t => t.secs), [4], 'only the respawn, no memory check');
});

test('a short spike at the memory limit does not restart serve', () => {
    const h = memoryHarness();
    h.supervisor.start();
    for (let round = 0; round < 3; round++) {
        for (let i = 0; i < STUCK_SAMPLES - 1; i++)
            h.read(h.stuck());
        h.read(h.calm());
    }
    assert.equal(h.procs[0].terminated, 0);
    assert.deepEqual(h.states, [[42001, '']]);
});

test('a busy scan that keeps plenty of file cache does not restart serve', () => {
    const h = memoryHarness();
    h.supervisor.start();
    for (let i = 0; i < 40; i++)
        h.read(h.scan());
    assert.equal(h.procs[0].terminated, 0);
});

test('null readings and a throwing readMemory never restart serve, and checks go on', () => {
    const h = memoryHarness();
    h.supervisor.start();
    for (let i = 0; i < 10; i++)
        h.read(null);
    for (let i = 0; i < STUCK_SAMPLES; i++)
        h.read(h.stuck());
    const readMemory = h.procs[0].readMemory;
    h.procs[0].readMemory = () => { throw new Error('gone'); };
    h.check();
    h.procs[0].readMemory = readMemory;
    for (let i = 0; i < STUCK_SAMPLES; i++)
        h.read(h.stuck());
    assert.equal(h.procs[0].terminated, 0);
    h.read(h.stuck());
    assert.equal(h.procs[0].terminated, 1);
});

test('without readMemory no memory check is armed', () => {
    const h = harness();
    h.supervisor.start();
    assert.equal(h.timers.size, 0);
});

test('the next memory check waits for the previous answer, which counts once', () => {
    const h = memoryHarness();
    h.supervisor.start();
    h.check();
    assert.equal(h.timers.size, 0);
    const answer = h.answers.shift();
    answer(h.stuck());
    answer(h.stuck());
    assert.equal(h.timers.size, 1);
});

test('a serve that fills up at once is restarted again only after the gap', () => {
    const h = memoryHarness();
    h.supervisor.start();
    h.fillUp();
    const restartedAt = h.deps.now();
    // Neither the respawn nor a settings change resets the gap.
    h.procs[0].exit();
    h.fire();
    h.supervisor.restart(120);
    h.procs[1].exit();
    while (!h.procs[2].terminated) {
        assert.ok(h.deps.now() - restartedAt < MEMORY_RESTART_GAP_SECS * 1000);
        h.read(h.stuck());
    }
    assert.equal(h.deps.now() - restartedAt, MEMORY_RESTART_GAP_SECS * 1000);
    assert.deepEqual(h.states.at(-1), [null, STUCK_STATUS]);
});

test('a serve that recovers inside the gap is not restarted when the gap ends', () => {
    const h = memoryHarness();
    h.supervisor.start();
    h.fillUp();
    h.procs[0].exit();
    h.fire();
    h.fillUp();
    for (let i = 0; i < MEMORY_RESTART_GAP_SECS / MEMORY_CHECK_SECS; i++)
        h.read(h.calm());
    assert.equal(h.procs[1].terminated, 0);
});

test('a stuck serve is restarted only once its account action has ended', () => {
    const h = memoryHarness();
    let busy = true;
    h.deps.busy = () => busy;
    h.supervisor.start();
    h.fillUp();
    h.read(h.stuck());
    assert.equal(h.procs[0].terminated, 0);
    busy = false;
    h.read(h.stuck());
    assert.equal(h.procs[0].terminated, 1);
});

test('late memory answers for a stopped, replaced or exited serve do nothing', () => {
    for (const leave of [
        h => h.supervisor.stop(),
        h => h.supervisor.restart(120),
        h => h.procs[0].exit(),
    ]) {
        const h = memoryHarness();
        h.supervisor.start();
        for (let i = 0; i < STUCK_SAMPLES; i++)
            h.read(h.stuck());
        h.check();
        leave(h);
        const before = [h.timers.size, h.states.length, h.procs.map(p => p.terminated)];
        h.answers.shift()(h.stuck());
        assert.deepEqual([h.timers.size, h.states.length, h.procs.map(p => p.terminated)], before);
    }
});

test('stop during the grace period of a memory restart adds no kill timer and prevents the respawn', () => {
    const h = memoryHarness();
    h.supervisor.start();
    h.fillUp();
    h.supervisor.stop();
    assert.equal(h.procs[0].terminated, 1);
    assert.deepEqual([...h.timers.values()].map(t => t.secs), [3]);
    h.procs[0].exit();
    assert.equal(h.timers.size, 0);
    assert.equal(h.procs.length, 1);
});

test('start after such a stop spawns at once, and the old exit leaves the new serve alone', () => {
    const h = memoryHarness();
    h.supervisor.start();
    h.fillUp();
    h.supervisor.stop();
    h.supervisor.start();
    assert.equal(h.procs.length, 2);
    h.procs[0].exit();
    assert.equal(h.supervisor.port, 42002);
    assert.deepEqual(h.states.at(-1), [42002, '']);
    assert.deepEqual([...h.timers.values()].map(t => t.secs), [MEMORY_CHECK_SECS]);
});

test('stop and restart remove the memory check of the old serve', () => {
    const h = memoryHarness();
    h.supervisor.start();
    h.supervisor.restart(120);
    h.procs[0].exit();
    assert.equal(h.timers.size, 1);
    h.supervisor.stop();
    h.procs[1].exit();
    assert.equal(h.timers.size, 0);
});
