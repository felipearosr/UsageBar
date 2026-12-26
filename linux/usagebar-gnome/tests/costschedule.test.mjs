import test from 'node:test';
import assert from 'node:assert/strict';
import {
    COST_RETRY_MAX_SECS, COST_TTL_SECS, CostSchedule, isCostTimeout,
} from '../usagebar@felipearosr.github.io/costschedule.js';
import {ServeError} from '../usagebar@felipearosr.github.io/serveclient.js';

const START = 1_000_000;

// Ends a request at `now` and checks that the next is due after exactly `secs`.
// Returns the time it is due.
function assertDelay(schedule, provider, {timedOut, now}, secs) {
    schedule.finished(provider, {timedOut, now});
    const dueAt = now + secs * 1000;
    assert.equal(schedule.due(provider, now), false);
    assert.equal(schedule.due(provider, dueAt - 1), false, `due before ${secs} s`);
    assert.equal(schedule.due(provider, dueAt), true, `not due after ${secs} s`);
    return dueAt;
}

test('a provider never asked is due, one that answered is due after the TTL', () => {
    const schedule = new CostSchedule();
    assert.equal(schedule.due('claude', START), true);
    const now = assertDelay(schedule, 'claude', {timedOut: false, now: START}, COST_TTL_SECS);
    assertDelay(schedule, 'claude', {timedOut: false, now}, COST_TTL_SECS);
});

test('timeouts in a row double the delay up to the maximum', () => {
    const schedule = new CostSchedule();
    let now = START;
    for (const secs of [240, 480, COST_RETRY_MAX_SECS, COST_RETRY_MAX_SECS, COST_RETRY_MAX_SECS])
        now = assertDelay(schedule, 'claude', {timedOut: true, now}, secs);
});

test('an answer that is not a timeout starts the delays again', () => {
    const schedule = new CostSchedule();
    let now = START;
    for (const secs of [240, 480])
        now = assertDelay(schedule, 'claude', {timedOut: true, now}, secs);
    now = assertDelay(schedule, 'claude', {timedOut: false, now}, COST_TTL_SECS);
    assertDelay(schedule, 'claude', {timedOut: true, now}, 240);
});

test('timeouts of one provider do not delay another', () => {
    const schedule = new CostSchedule();
    for (let i = 0; i < 3; i++)
        schedule.finished('claude', {timedOut: true, now: START});
    assert.equal(schedule.due('codex', START), true);
    const now = assertDelay(schedule, 'codex', {timedOut: false, now: START}, COST_TTL_SECS);
    assert.equal(schedule.due('claude', now), false);
});

test('providers that timed out are asked one at a time, after the working ones', () => {
    const schedule = new CostSchedule();
    const all = ['claude', 'codex', 'gemini'];
    assert.deepEqual(schedule.next(all, START), all);
    // Claude's scan took all the time; Codex's never started.
    schedule.finished('claude', {timedOut: true, now: START});
    schedule.finished('codex', {timedOut: true, now: START + 1});
    schedule.finished('gemini', {timedOut: false, now: START});
    let now = START + 300 * 1000;
    assert.deepEqual(schedule.next(all, now), ['gemini']);
    schedule.finished('gemini', {timedOut: false, now});
    assert.deepEqual(schedule.next(all, now), ['claude']);
    schedule.finished('claude', {timedOut: true, now});
    assert.deepEqual(schedule.next(all, now), ['codex']);
    schedule.finished('codex', {timedOut: false, now});
    assert.deepEqual(schedule.next(all, now), []);
    // Fewest timeouts first, however long the other has waited.
    now += 1000 * 1000;
    schedule.finished('codex', {timedOut: true, now});
    now += 100 * 1000;
    assert.deepEqual(schedule.next(['claude', 'codex'], now), ['claude']);
    now += 300 * 1000;
    assert.deepEqual(schedule.next(['claude', 'codex'], now), ['codex']);
});

test('a provider that timed out gets its turn while others are due at every poll', () => {
    const schedule = new CostSchedule();
    const quick = ['codex', 'copilot', 'gemini'];
    schedule.finished('claude', {timedOut: true, now: START});
    // Until Claude gets a turn, each poll finds another quick provider due.
    quick.forEach((provider, i) => schedule.finished(provider, {timedOut: false, now: START + i * 55_000}));
    const asked = [];
    for (let now = START + 165_000; now <= START + 1200_000; now += 55_000) {
        const providers = schedule.next(['claude', ...quick], now);
        if (providers.includes('claude')) {
            assert.deepEqual(providers, ['claude']);
            asked.push((now - START) / 1000);
        }
        for (const provider of providers)
            schedule.finished(provider, {timedOut: provider === 'claude', now});
    }
    // Due after 240 s, then 480 s later, and asked at most 120 s and one poll after that.
    assert.equal(asked.length, 2);
    assert.ok(asked[0] <= 240 + 175, `first at ${asked[0]} s`);
    assert.ok(asked[1] - asked[0] <= 480 + 175, `second after ${asked[1] - asked[0]} s`);
});

test('a clock that went backwards makes the provider due', () => {
    const schedule = new CostSchedule();
    schedule.finished('claude', {timedOut: true, now: START});
    assert.equal(schedule.due('claude', START - 1), true);
});

test('reset makes every provider due and forgets the timeouts', () => {
    const schedule = new CostSchedule();
    schedule.finished('claude', {timedOut: true, now: START});
    schedule.finished('codex', {timedOut: false, now: START});
    schedule.reset();
    assert.equal(schedule.due('claude', START), true);
    assert.equal(schedule.due('codex', START), true);
    assertDelay(schedule, 'claude', {timedOut: true, now: START}, 240);
});

test('a request that ran out of time and a 504 are timeouts', () => {
    assert.equal(isCostTimeout(null, new ServeError('No answer.', {timedOut: true})), true);
    assert.equal(isCostTimeout(null, new ServeError('Serve answered HTTP 504.', {status: 504})), true);
    assert.equal(isCostTimeout(null, new ServeError('Serve answered HTTP 500.', {status: 500})), false);
    assert.equal(isCostTimeout(null, new ServeError('serve not running')), false);
});

test('a report whose refresh timed out is a timeout, with or without a last good report', () => {
    const timeout = {code: 1, message: 'claude cost refresh timed out', kind: 'provider'};
    assert.equal(isCostTimeout({provider: 'claude', error: timeout}, null), true);
    assert.equal(isCostTimeout({provider: 'claude', daily: [{totalCost: 1}], refreshError: timeout}, null), true);
});

test('other reports and odd shapes are not timeouts', () => {
    for (const report of [
        null, undefined, 'timed out', [], {}, {provider: 'claude', daily: []},
        {error: null}, {error: 'timed out'}, {error: {}}, {error: {message: 504}},
        {error: {message: 'timed out reading, then failed'}}, {refreshError: {message: 'no logs'}},
    ])
        assert.equal(isCostTimeout(report, null), false, JSON.stringify(report));
});
