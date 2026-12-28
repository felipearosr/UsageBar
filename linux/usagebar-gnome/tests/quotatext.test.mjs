import test from 'node:test';
import assert from 'node:assert/strict';

import {
    compactWindowLabel,
    firstResetText,
    humanizeSecs,
    resetText,
    severity,
    shortResetText,
    stringsFor,
} from '../usagebar@felipearosr.github.io/quotatext.js';

const NOW = Date.parse('2026-11-10T12:00:00Z');
const HOUR = 3600;
const DAY = 24 * HOUR;
const en = stringsFor('en');
const es = stringsFor('es');
const relative = {now: NOW, strings: en, absoluteResets: false};
const absolute = {...relative, absoluteResets: true};

const resetsIn = secs => ({usedPercent: 10, resetsAt: new Date(NOW + secs * 1000).toISOString()});
const clock = (secs, opts = {}) => new Date(NOW + secs * 1000)
    .toLocaleString([], {hour: '2-digit', minute: '2-digit', ...opts});
const rowOf = (primary, secondary) => ({provider: 'claude', usage: {primary, secondary}});

test('strings fall back to English for a language without a table', () => {
    assert.equal(es.unavailable, 'no disponible');
    assert.equal(stringsFor('fr'), en);
    assert.equal(stringsFor(undefined), en);
    assert.equal(stringsFor('constructor'), en);
});

test('durations use their two largest units', () => {
    assert.equal(humanizeSecs(5 * DAY + 2 * HOUR + 59, en), '5d 2h');
    assert.equal(humanizeSecs(2 * HOUR + 5 * 60, en), '2h 5m');
    assert.equal(humanizeSecs(61, en), '1m');
    assert.equal(humanizeSecs(59, en), 'under 1m');
    assert.equal(humanizeSecs(2 * HOUR + 5 * 60, es), '2 h 5 min');
    assert.equal(humanizeSecs(59, es), 'menos de 1 min');
});

test('severity steps up only past each threshold', () => {
    const thresholds = {warn: 50, crit: 80};
    assert.deepEqual([50, 51, 80, 81].map(p => severity(p, false, thresholds)), ['ok', 'warn', 'warn', 'crit']);
    assert.equal(severity(99, true, thresholds), 'stale');
});

test('window labels are cut down to fit beside a mini bar', () => {
    for (const [label, short] of [
        ['Session (5h)', '5h'],
        ['Gemini Weekly', 'wk'],
        ['Gemini', 'Gemini'],
        ['Claude/GPT 5-hour', '5h'],
        ['2-hour', '2h'],
        ['Hourly', '1h'],
        ['Weekly', 'wk'],
        ['Monthly', '30d'],
        ['Code review', 'Review'],
        ['Requests', 'req'],
        ['Fable only', 'Fable'],
        ['Tokens', 'Tokens'],
        ['Extraordinary', 'Extraor'],
        [undefined, ''],
    ])
        assert.equal(compactWindowLabel(label), short);
});

test('a reset reads as a countdown, or as a clock time when asked', () => {
    assert.equal(resetText(resetsIn(3 * HOUR), relative), 'Resets in 3h 0m');
    assert.equal(resetText(resetsIn(3 * HOUR), {...relative, strings: es}), 'Se reinicia en 3 h 0 min');
    assert.equal(resetText(resetsIn(3 * HOUR), absolute), `Resets ${clock(3 * HOUR)}`);
    // A day or more away, the time alone would be ambiguous.
    assert.equal(resetText(resetsIn(DAY), absolute), `Resets ${clock(DAY, {weekday: 'short'})}`);
});

test('a past reset, a described one and an unknown one', () => {
    assert.equal(resetText(resetsIn(-5), relative), 'Resets now');
    assert.equal(resetText(resetsIn(0), absolute), 'Resets now');
    assert.equal(resetText({resetDescription: 'on Friday'}, relative), 'Resets on Friday');
    assert.equal(resetText({resetsAt: 'soon'}, relative), '');
    assert.equal(resetText({}, relative), '');
});

test('a row shows the first reset its windows report', () => {
    const row = rowOf({usedPercent: 1}, resetsIn(2 * DAY));
    assert.equal(firstResetText(row, relative), 'Resets in 2d 0h');
    assert.equal(shortResetText(row, relative), '2d 0h');
    assert.equal(shortResetText(row, absolute), clock(2 * DAY, {weekday: 'short'}));
    assert.equal(shortResetText(rowOf(resetsIn(HOUR)), absolute), clock(HOUR));
    assert.equal(shortResetText(rowOf(resetsIn(-1)), {...relative, strings: es}), 'Se reinicia ahora');
    assert.equal(shortResetText(rowOf({usedPercent: 1, resetDescription: 'on Friday'}), relative), 'on Friday');
    assert.equal(firstResetText(rowOf({usedPercent: 1}), relative), '');
    assert.equal(shortResetText({provider: 'claude'}, relative), '');
});
