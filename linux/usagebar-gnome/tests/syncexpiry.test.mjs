import test from 'node:test';
import assert from 'node:assert/strict';

import {expiryNotice, planExpiryNotification} from '../usagebar@felipearosr.github.io/syncexpiry.js';

const HOUR = 3600 * 1000;
const DAY = 24 * HOUR;
// Local noon, so the expected dates hold in any time zone.
const EXPIRY = new Date(2026, 11, 28, 12).getTime();
const EXPIRES_AT = new Date(EXPIRY).toISOString();
const GARBAGE = [undefined, null, '', 'soon', 'sync 5', '2026-13-45T00:00:00Z', 5, {}];

test('the notice counts the days left, rounded up, from 7 days on', () => {
    const cases = [
        [7 * DAY + 1, null],
        [7 * DAY, 'Sync ends in 7 days (Dec 28)'],
        [6 * DAY + 1, 'Sync ends in 7 days (Dec 28)'],
        [3 * DAY + 1, 'Sync ends in 4 days (Dec 28)'],
        [3 * DAY, 'Sync ends in 3 days (Dec 28)'],
        [DAY + 1, 'Sync ends in 2 days (Dec 28)'],
        [DAY, 'Sync ends in 1 day (Dec 28)'],
        [1, 'Sync ends in 1 day (Dec 28)'],
    ];
    for (const [left, text] of cases)
        assert.equal(expiryNotice(EXPIRES_AT, EXPIRY - left), text, `${left} ms left`);
});

test('an ended Sync Group is read-only for 30 days, then just ended', () => {
    const until = 'Sync has ended, data is read-only until Jan 27';
    // Still 2026: the end of the 30 days is in another year.
    assert.equal(expiryNotice(EXPIRES_AT, EXPIRY), `${until}, 2027`);
    assert.equal(expiryNotice(EXPIRES_AT, EXPIRY + DAY), `${until}, 2027`);
    assert.equal(expiryNotice(EXPIRES_AT, EXPIRY + 10 * DAY), until);
    assert.equal(expiryNotice(EXPIRES_AT, EXPIRY + 30 * DAY - 1), until);
    assert.equal(expiryNotice(EXPIRES_AT, EXPIRY + 30 * DAY), 'Sync has ended');
    assert.equal(expiryNotice(EXPIRES_AT, EXPIRY + 300 * DAY), 'Sync has ended');
});

test('the notice names the year only when it is another one', () => {
    const at = new Date(2027, 0, 2, 12).getTime();
    const expiresAt = new Date(at).toISOString();
    assert.equal(expiryNotice(expiresAt, at - 4 * DAY), 'Sync ends in 4 days (Jan 2, 2027)');
    assert.equal(expiryNotice(expiresAt, at - DAY), 'Sync ends in 1 day (Jan 2)');
});

test('no expiry or an unreadable one says and announces nothing', () => {
    for (const expiresAt of GARBAGE) {
        assert.equal(expiryNotice(expiresAt, EXPIRY), null);
        assert.deepEqual(planExpiryNotification({expiresAt, memo: 'kept', now: EXPIRY}),
            {notification: null, memo: 'kept'});
    }
});

// Runs the planner over `times`, persisting the memo like the extension does.
function announce(times, {expiresAt = EXPIRES_AT, memo = ''} = {}) {
    const sent = [];
    for (const now of times) {
        const plan = planExpiryNotification({expiresAt, memo, now});
        if (plan.notification)
            sent.push({now, ...plan.notification});
        else
            assert.equal(plan.memo, memo);
        memo = plan.memo;
    }
    return {sent, memo};
}

function every(step, from, to) {
    return Array.from({length: Math.floor((to - from) / step) + 1}, (_, i) => from + i * step);
}

test('exactly two notifications fire from 8 days before to after the expiry', () => {
    const {sent} = announce(every(HOUR / 4, EXPIRY - 8 * DAY, EXPIRY + 2 * DAY));
    const body = 'This Sync Group expires on Dec 28. After that, its data is read-only.';
    assert.deepEqual(sent, [
        {now: EXPIRY - 3 * DAY, title: 'Sync ends in 3 days', body},
        {now: EXPIRY - DAY, title: 'Sync ends in 1 day', body},
    ]);
});

test('notification thresholds hold on both sides', () => {
    const fires = left => announce([EXPIRY - left]).sent.length;
    assert.equal(fires(3 * DAY + 1), 0);
    assert.equal(fires(3 * DAY), 1);
    assert.equal(fires(1), 1);
    assert.equal(fires(0), 0);
    assert.equal(fires(-1), 0);
    // After the 3-day one, the next waits for the last day.
    const {memo} = announce([EXPIRY - 3 * DAY]);
    assert.equal(announce([EXPIRY - DAY - 1], {memo}).sent.length, 0);
    assert.equal(announce([EXPIRY - DAY], {memo}).sent.length, 1);
});

test('first seen on the last day sends one notification only', () => {
    const {sent, memo} = announce(every(HOUR, EXPIRY - DAY / 2, EXPIRY + DAY));
    assert.deepEqual(sent.map(n => n.title), ['Sync ends in 1 day']);
    // Not even when the clock is set back.
    assert.equal(announce([EXPIRY - 2 * DAY], {memo}).sent.length, 0);
});

test('a renewed Sync Group starts over', () => {
    const {memo} = announce([EXPIRY - DAY]);
    const renewed = EXPIRY + 60 * DAY;
    const {sent} = announce(every(HOUR, EXPIRY - DAY, renewed),
        {memo, expiresAt: new Date(renewed).toISOString()});
    assert.deepEqual(sent.map(n => n.title), ['Sync ends in 3 days', 'Sync ends in 1 day']);
});

test('the same instant written differently is not a renewal', () => {
    const at = Date.parse('2026-12-28T12:00:00Z');
    const {memo} = announce([at - DAY], {expiresAt: '2026-12-28T12:00:00Z'});
    for (const expiresAt of ['2026-12-28T12:00:00.000Z', '2026-12-28T14:00:00+02:00'])
        assert.equal(announce([at - DAY], {expiresAt, memo}).sent.length, 0);
});

test('a garbage memo counts as nothing sent yet', () => {
    for (const memo of [undefined, null, '', 'x', '|', `${EXPIRY}`, `${EXPIRY}|`, `${EXPIRY}|0`, `${EXPIRY}|x`]) {
        const plan = planExpiryNotification({expiresAt: EXPIRES_AT, memo, now: EXPIRY - 2 * DAY});
        assert.equal(plan.notification?.title, 'Sync ends in 2 days');
        assert.equal(plan.memo, announce([EXPIRY - 2 * DAY]).memo);
    }
});
