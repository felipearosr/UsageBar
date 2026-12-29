import test from 'node:test';
import assert from 'node:assert/strict';

import {buildCards} from '../usagebar@felipearosr.github.io/accounts.js';
import {colorHex, readMetrics} from '../usagebar@felipearosr.github.io/panelmetrics.js';
import {
    cardChanges,
    COMPACT_TRACK_WIDTH,
    compactRowView,
    detailCreditsKey,
    detailPayloadKey,
    providerCardView,
    quotaSections,
    sameStructure,
    statusPageUrl,
} from '../usagebar@felipearosr.github.io/providerview.js';
import {stringsFor} from '../usagebar@felipearosr.github.io/quotatext.js';

const NOW = Date.parse('2026-11-10T12:00:00Z');
const PERSONAL = 'token:6f0c2a9e-1b4d-4c8a-9e2f-0a1b2c3d4e5f';
const WORK = 'token:0d9e8f7a-6b5c-4d3e-8f1a-2b3c4d5e6f70';
const WINDOWS = [['first', 'primary'], ['second', 'secondary'], ['third', 'tertiary']];

const window = (usedPercent, windowMinutes) =>
    ({usedPercent, windowMinutes, resetsAt: '2026-11-10T15:00:00Z'});
const pace = expectedUsedPercent => ({
    summary: `Pace: 10% in deficit | Expected ${expectedUsedPercent}% used | Lasts until reset`,
    stage: 'ahead',
    expectedUsedPercent,
    deltaPercent: 10,
});

function claudeRow(extra = {}) {
    return {
        provider: 'claude',
        source: 'oauth',
        usage: {
            primary: window(30, 300),
            secondary: window(50, 10080),
            tertiary: window(70, 43200),
            updatedAt: '2026-11-10T11:59:00Z',
        },
        pace: {primary: pace(20), secondary: pace(40), tertiary: pace(60)},
        ...extra,
    };
}

function accountRow() {
    const account = (accountId, accountLabel, active) =>
        claudeRow({account: accountLabel, accountId, accountSource: 'token', accountLabel, active});
    const [card] = buildCards([account(PERSONAL, 'Personal', false), account(WORK, 'Work', true)],
        {accountRows: true, now: NOW});
    assert.equal(card.multi, true);
    return card.accounts.find(({id}) => id === PERSONAL).row;
}

// Changes one thing in a copy of the row; the two keys must differ.
function assertKeyChanges(makeRow, change, prepare = () => {}) {
    const before = makeRow();
    prepare(before);
    const after = structuredClone(before);
    change(after);
    assert.notDeepEqual(after, before);
    assert.notEqual(detailPayloadKey(after), detailPayloadKey(before));
}

for (const [name, makeRow] of [['single-account row', claudeRow], ['Provider Account row', accountRow]]) {
    test(`${name}: an equal row gives the same key`, () => {
        const row = makeRow();
        row.planDisplayName = 'Max 5x';
        assert.equal(detailPayloadKey(structuredClone(row)), detailPayloadKey(row));
    });

    test(`${name}: the key changes when only the plan label appears`, () => {
        assertKeyChanges(makeRow, row => { row.planDisplayName = 'Max 5x'; });
    });

    test(`${name}: the key changes when only the plan label changes`, () => {
        assertKeyChanges(makeRow, row => { row.planDisplayName = 'Max 20x'; },
            row => { row.planDisplayName = 'Max 5x'; });
    });

    for (const [from, to] of [['oauth', 'statusline'], ['statusline', 't3code']]) {
        test(`${name}: the key changes when only the feed source goes from ${from} to ${to}`, () => {
            assertKeyChanges(makeRow, row => { row.source = to; }, row => { row.source = from; });
        });
    }

    for (const [position, slot] of WINDOWS) {
        for (const [field, value] of Object.entries({
            summary: 'Pace: On pace | Lasts until reset',
            stage: 'onTrack',
            expectedUsedPercent: 25,
            deltaPercent: -10,
        })) {
            test(`${name}: the key changes when only the ${position} window's pace ${field} changes`, () => {
                assertKeyChanges(makeRow, row => { row.pace[slot][field] = value; });
            });
        }

        test(`${name}: the key still changes with the ${position} window's percent`, () => {
            assertKeyChanges(makeRow, row => { row.usage[slot].usedPercent += 1; });
        });
    }

    test(`${name}: the key still changes when an error appears`, () => {
        assertKeyChanges(makeRow, row => {
            row.error = {code: 1, kind: 'provider', message: 'The request failed'};
        });
    });
}

// ---------- the All tab's rows ----------

const quota = (usedPercent, windowMinutes = null, resetSecs = null) => ({
    usedPercent,
    windowMinutes,
    resetsAt: resetSecs === null ? null : new Date(NOW + resetSecs * 1000).toISOString(),
});
const extra = (id, title, usedPercent = 10) => ({id, title, window: quota(usedPercent)});
const rowOf = (provider, [primary, secondary, tertiary] = [], extras = [], rest = {}) =>
    ({provider, usage: {primary, secondary, tertiary, extraRateWindows: extras}, ...rest});
const EXPIRED = {error: {message: 'Token expired, log in again'}};
const THROTTLED = {error: {message: '429 rate limited'}};

function viewOf(row, {display = {}, ...context} = {}) {
    const view = compactRowView(row, {
        now: NOW,
        strings: stringsFor('en'),
        names: {},
        thresholds: {warn: 60, crit: 85},
        accountCard: undefined,
        ...context,
        display: {
            absoluteResets: false,
            barsShowUsed: false,
            showExtras: true,
            antigravityOverviewGemini: true,
            hiddenWindows: new Set(),
            panelMetrics: [],
            ...display,
        },
    });
    // Plain data, with the text lined up with the structure.
    assert.deepEqual(JSON.parse(JSON.stringify(view)), view);
    assert.equal(view.text.lines.length, view.structure.lines.length);
    view.structure.lines.forEach((line, i) =>
        assert.equal(view.text.lines[i].windows.length, line.windows.length));
    return view;
}

const labelsOf = (row, display) => viewOf(row, {display}).structure.lines[0]?.windows ?? [];
const firstWindow = (row, context) => viewOf(row, context).text.lines[0].windows[0];

function cardOf(rows) {
    const [card] = buildCards(rows.map((row, i) => ({accountId: `token:${i + 1}`, active: i === 0, ...row})),
        {accountRows: true, now: NOW});
    assert.equal(card.multi, true);
    return card;
}

test('compact row: everything a plain row says', () => {
    const row = rowOf('claude', [quota(25, 300, 3 * 3600), quota(70, 10080, 5 * 86400)], [],
        {planDisplayName: 'Max 5x'});
    assert.deepEqual(viewOf(row), {
        structure: {
            provider: 'claude',
            subtitle: true,
            lines: [{dot: null, windows: ['5h', 'wk'], more: false, note: false, reset: false}],
        },
        text: {
            name: 'Claude',
            plan: 'Max 5x',
            faded: false,
            subtitle: 'Resets in 3h 0m',
            subtitleTone: null,
            lines: [{
                windows: [
                    {percent: '75%', bar: 6, severity: 'ok'},
                    {percent: '30%', bar: 17, severity: 'warn'},
                ],
                more: '',
                note: '',
                reset: '',
            }],
        },
    });
});

test('compact row: Antigravity shows one model family', () => {
    const row = rowOf('antigravity', [], [
        extra('gemini-5h', 'Gemini 5-hour'), extra('gemini-week', 'Gemini Weekly'), extra('3p-5h', 'Claude/GPT 5-hour'),
    ]);
    // The extras setting doesn't apply: these are its only windows.
    assert.deepEqual(labelsOf(row, {showExtras: false}), ['5h', 'wk']);
    assert.deepEqual(labelsOf(row, {antigravityOverviewGemini: false}), ['5h']);
});

test("compact row: Antigravity's named windows give the reset of the family shown", () => {
    const named = (id, title, usedPercent, hours, rest = {}) =>
        ({id: `antigravity-quota-summary-${id}`, title, window: quota(usedPercent, 300, hours * 3600), ...rest});
    // Primary only repeats a named window, and a window without a reading is left out.
    const row = rowOf('antigravity', [quota(10, 300, 3600)], [
        named('gemini-5h', 'Gemini 5-hour', 10, 2), named('3p-5h', 'Claude/GPT 5-hour', 40, 4),
        named('3p-weekly', 'Claude/GPT weekly', 0, 9, {usageKnown: false}),
    ]);
    const gemini = viewOf(row);
    assert.deepEqual(gemini.structure.lines[0].windows, ['5h']);
    assert.equal(gemini.text.lines[0].windows[0].percent, '90%');
    assert.equal(gemini.text.subtitle, 'Resets in 2h 0m');
    const other = viewOf(row, {display: {antigravityOverviewGemini: false}});
    assert.deepEqual(other.structure.lines[0].windows, ['5h']);
    assert.equal(other.text.lines[0].windows[0].percent, '60%');
    assert.equal(other.text.subtitle, 'Resets in 4h 0m');
});

test("compact row: Codex's 5-hour extra stands in for a missing session window", () => {
    const extras = [extra('review', 'Code review'), extra('spark', '5-hour', 40)];
    const weekly = rowOf('codex', [null, quota(20, 10080)], extras);
    assert.deepEqual(labelsOf(weekly), ['5h', 'wk', 'Review']);
    assert.deepEqual(labelsOf(weekly, {showExtras: false}), ['5h', 'wk']);
    assert.equal(firstWindow(weekly).percent, '60%');

    const both = rowOf('codex', [quota(10, 300), quota(20, 10080)], extras);
    assert.deepEqual(labelsOf(both), ['5h', 'wk', 'Review', '5h']);
    assert.deepEqual(labelsOf(both, {showExtras: false}), ['5h', 'wk']);
});

test('compact row: Claude never shows routines and always shows Fable', () => {
    const row = rowOf('claude', [quota(10, 300)], [
        extra('claude-routines', 'Other'), extra('x', 'Daily Routines'),
        extra('sonnet', 'Sonnet'), extra('fable', 'Fable only'),
    ]);
    assert.deepEqual(labelsOf(row), ['5h', 'Sonnet', 'Fable']);
    assert.deepEqual(labelsOf(row, {showExtras: false}), ['5h', 'Fable']);
});

test("compact row: another provider's extras follow the setting", () => {
    const row = rowOf('cursor', [quota(10, 43200)], [extra('api', 'Requests')]);
    assert.deepEqual(labelsOf(row), ['30d', 'req']);
    assert.deepEqual(labelsOf(row, {showExtras: false}), ['30d']);
});

test('compact row: hidden windows are left out', () => {
    const row = rowOf('cursor', [quota(10, 300), quota(20, 10080)], [extra('api', 'Requests'), extra('b', 'Balance')]);
    assert.deepEqual(labelsOf(row, {hiddenWindows: new Set(['cursor:w0', 'cursor:x:api', 'codex:w1'])}), ['wk', 'bal']);
    // With every window hidden there is no line, but the reset is still known.
    const single = rowOf('cursor', [quota(10, 300, 3600)]);
    const view = viewOf(single, {display: {hiddenWindows: new Set(['cursor:w0'])}});
    assert.deepEqual(view.structure.lines, []);
    assert.equal(view.text.subtitle, 'Resets in 1h 0m');
});

test('compact row: windows past the fourth become "+N", repeated labels first', () => {
    const slots = [quota(10, 300), quota(20, 10080)];
    const repeated = extra('r', 'Weekly', 90);
    const row = rowOf('cursor', slots,
        [repeated, extra('a', 'Requests'), extra('b', 'Balance'), extra('c', 'Credits')]);
    const view = viewOf(row);
    assert.deepEqual(view.structure.lines[0].windows, ['5h', 'wk', 'req', 'bal']);
    assert.equal(view.structure.lines[0].more, true);
    assert.equal(view.text.lines[0].more, '+2');
    // With room left, the repeated label fills it, after the distinct ones.
    const roomy = viewOf(rowOf('cursor', slots, [repeated, extra('a', 'Requests')]));
    assert.deepEqual(roomy.structure.lines[0].windows, ['5h', 'wk', 'req', 'wk']);
    assert.equal(roomy.text.lines[0].windows[3].percent, '10%');
    assert.equal(roomy.text.lines[0].more, '');
});

test('compact row: an extra without a known percent', () => {
    const row = rowOf('cursor', [], [extra('a', 'Requests', null)]);
    assert.deepEqual(firstWindow(row), {percent: 'unavailable', bar: 0, severity: 'stale'});
    assert.equal(firstWindow(row, {strings: stringsFor('es')}).percent, 'no disponible');
});

test('compact row: the bar follows the used percent whichever way the text counts', () => {
    const row = rowOf('cursor', [quota(25, 300)]);
    const left = firstWindow(row);
    const used = firstWindow(row, {display: {barsShowUsed: true}});
    assert.deepEqual([left.percent, used.percent], ['75%', '25%']);
    assert.deepEqual([left.bar, used.bar], [6, 6]);
    const bar = percent => firstWindow(rowOf('cursor', [quota(percent, 300)])).bar;
    assert.deepEqual([0, 1, 100, 140].map(bar), [0, 2, COMPACT_TRACK_WIDTH, COMPACT_TRACK_WIDTH]);
});

test('compact row: severity steps at the thresholds and greys out when stale', () => {
    const step = (percent, rest) => firstWindow(rowOf('cursor', [quota(percent, 300)], [], rest)).severity;
    assert.deepEqual([60, 61, 85, 86].map(p => step(p)), ['ok', 'warn', 'warn', 'crit']);
    assert.equal(step(99, {stale: true}), 'stale');
});

test('compact row: the subtitle is the first reset', () => {
    const row = rowOf('cursor', [quota(10, 300, 2 * 86400)]);
    const clock = new Date(NOW + 2 * 86400000)
        .toLocaleString([], {hour: '2-digit', minute: '2-digit', weekday: 'short'});
    assert.equal(viewOf(row).text.subtitle, 'Resets in 2d 0h');
    assert.equal(viewOf(row, {display: {absoluteResets: true}}).text.subtitle, `Resets ${clock}`);
    assert.equal(viewOf(row, {strings: stringsFor('es')}).text.subtitle, 'Se reinicia en 2 d 0 h');
    assert.equal(viewOf(rowOf('cursor', [quota(10, 300, -1)])).text.subtitle, 'Resets now');
    assert.equal(viewOf(rowOf('cursor', [{...quota(10), resetDescription: 'on Friday'}])).text.subtitle,
        'Resets on Friday');
    const none = viewOf(rowOf('cursor', [quota(10, 300)]));
    assert.deepEqual([none.structure.subtitle, none.text.subtitle], [false, '']);
});

test('compact row: an issue takes the subtitle, and only an action fades the row', () => {
    const windows = [quota(10, 300, 3600)];
    const action = viewOf(rowOf('cursor', windows, [], EXPIRED)).text;
    assert.deepEqual([action.subtitle, action.subtitleTone, action.faded], ['Sign-in expired', 'error', true]);
    const retrying = viewOf(rowOf('cursor', windows, [], THROTTLED)).text;
    assert.deepEqual([retrying.subtitle, retrying.subtitleTone, retrying.faded], ['Rate limited', 'warn', false]);
    // Without windows the subtitle says it all: no line.
    const bare = viewOf({provider: 'cursor', ...EXPIRED});
    assert.deepEqual(bare.structure, {provider: 'cursor', subtitle: true, lines: []});
});

test('compact row: name and plan tag', () => {
    const row = {provider: 'claude', usage: {loginMethod: 'Claude Max'}};
    assert.deepEqual([viewOf(row).text.name, viewOf(row).text.plan], ['Claude', 'Max']);
    assert.equal(viewOf(row, {names: {claude: 'My Claude'}}).text.name, 'My Claude');
    assert.equal(viewOf({provider: 'claude', usage: {loginMethod: 'oauth'}}).text.plan, '');
});

test('compact row: a card with several accounts has a line for each', () => {
    const accountCard = cardOf([
        rowOf('claude', [quota(25, 300, 3600)]),
        rowOf('claude', [quota(50, 300, 2 * 86400)]),
        {provider: 'claude'},
        {provider: 'claude', ...EXPIRED},
    ]);
    const panelMetrics = readMetrics([
        // The first tag that shows on the chip gives the dot its color.
        {p: 'claude', a: 'token:2', k: 'w0', on: false, letter: 'S', color: 'rust'},
        {p: 'claude', a: 'token:2', k: 'w1', letter: 'W', color: 'wine'},
        {p: 'codex', a: 'token:1', k: 'w0', letter: 'S', color: 'slate'},
        // None shows on the chip: the first one.
        {p: 'claude', a: 'token:3', k: 'w0', on: false, letter: 'S', color: 'slate'},
    ]);
    // The popover's row stands in for the primary account.
    const row = {...accountCard.row, stale: true};
    const {structure, text} = viewOf(row, {accountCard, display: {panelMetrics}});
    assert.equal(structure.subtitle, false);
    assert.equal(text.subtitle, '');
    assert.deepEqual(structure.lines, [
        {dot: colorHex('navy'), windows: ['5h'], more: false, note: false, reset: true},
        {dot: colorHex('wine'), windows: ['5h'], more: false, note: false, reset: true},
        {dot: colorHex('slate'), windows: [], more: false, note: true, reset: false},
        {dot: colorHex('rust'), windows: [], more: false, note: true, reset: false},
    ]);
    assert.deepEqual(text.lines.map(line => line.reset), ['1h 0m', '2d 0h', '', '']);
    assert.deepEqual(text.lines.map(line => line.note), ['', '', 'unavailable', 'Sign-in expired']);
    assert.deepEqual(text.lines.slice(0, 2).map(line => line.windows[0].severity), ['stale', 'ok']);
});

test("compact row: the primary account's issue still shows on a card with several", () => {
    const accountCard = cardOf([
        rowOf('claude', [quota(25, 300, 3600)], [], THROTTLED),
        rowOf('claude', [quota(50, 300)]),
    ]);
    const {structure, text} = viewOf(accountCard.row, {accountCard});
    assert.equal(structure.subtitle, true);
    assert.equal(text.subtitle, 'Rate limited');
    assert.deepEqual(text.lines.map(line => line.reset), ['1h 0m', '']);
});

test('compact row: new numbers and wording keep the structure', () => {
    const row = rowOf('cursor', [quota(25, 300, 3600)]);
    const view = viewOf(row);
    const later = viewOf(row, {now: NOW + 600000});
    assert.notDeepEqual(later.text, view.text);
    assert.equal(sameStructure(view, later), true);
    const fuller = viewOf(rowOf('cursor', [quota(90, 300, 3600)]));
    assert.notDeepEqual(fuller.text, view.text);
    assert.equal(sameStructure(view, fuller), true);

    const many = count => viewOf(rowOf('cursor', [], Array.from({length: count}, (_, i) => extra(`e${i}`, `E${i}`))));
    assert.deepEqual([many(5), many(6)].map(v => v.text.lines[0].more), ['+1', '+2']);
    assert.equal(sameStructure(many(5), many(6)), true);
    assert.equal(sameStructure(many(4), many(5)), false);

    const noted = error => {
        const accountCard = cardOf([rowOf('claude', [quota(1, 300)]), {provider: 'claude', ...error}]);
        return viewOf(accountCard.row, {accountCard});
    };
    assert.notEqual(noted(EXPIRED).text.lines[1].note, noted({}).text.lines[1].note);
    assert.equal(sameStructure(noted(EXPIRED), noted({})), true);
});

test('compact row: a new window, subtitle or account changes the structure', () => {
    const base = viewOf(rowOf('claude', [quota(25, 300)]));
    assert.equal(sameStructure(base, viewOf(rowOf('claude', [quota(25, 300), quota(5, 10080)]))), false);
    assert.equal(sameStructure(base, viewOf(rowOf('claude', [quota(25, 300, 3600)]))), false);
    const accounts = count => {
        const accountCard = cardOf(Array.from({length: count}, () => rowOf('claude', [quota(25, 300)])));
        return viewOf(accountCard.row, {accountCard});
    };
    assert.equal(sameStructure(base, accounts(2)), false);
    assert.equal(sameStructure(accounts(2), accounts(3)), false);
});

// ---------- the provider detail ----------

const cardContext = ({display = {}, ...context} = {}) => ({
    now: NOW,
    strings: stringsFor('en'),
    names: {},
    thresholds: {warn: 60, crit: 85},
    accountCard: undefined,
    status: null,
    feedHealth: null,
    retrying: false,
    ...context,
    display: {
        absoluteResets: false,
        barsShowUsed: false,
        showExtras: true,
        hiddenWindows: new Set(),
        ...display,
    },
});

function cardViewOf(row, context) {
    const view = providerCardView(row, cardContext(context));
    // Plain data, always the same sections, each with both halves or neither.
    assert.deepEqual(JSON.parse(JSON.stringify(view)), view);
    assert.deepEqual(view.sections.map(({id}) => id), ['head', 'status', 'error', 'windows']);
    for (const {structure, text} of view.sections)
        assert.equal(structure === null, text === null);
    return view;
}

const sectionOf = (id, row, context) => cardViewOf(row, context).sections.find(section => section.id === id);
const EMPTY = id => ({id, structure: null, text: null});
const incident = (name, rank, ongoing = true) =>
    ({name, rank, start: NOW - 7200000, end: ongoing ? NOW : NOW - 3600000, ongoing});
const windowLabelsOf = (row, display) =>
    (sectionOf('windows', row, {display}).structure?.windows ?? []).map(({label}) => label);
// The {structure, text} of the only window of a row with this percent and pace.
function pacedWindow(usedPercent, primaryPace, {stale = false, resetHours = null, ...context} = {}) {
    const row = rowOf('claude', [quota(usedPercent, 300, resetHours === null ? null : resetHours * 3600)], [],
        {pace: {primary: primaryPace}, stale});
    const {structure, text} = sectionOf('windows', row, context);
    assert.equal(structure.windows.length, 1);
    assert.equal(text.windows.length, 1);
    return {structure: structure.windows[0], text: text.windows[0]};
}

test('detail head: everything a plain row says', () => {
    const row = rowOf('claude', [quota(25, 300), quota(69.6, 10080)], [], {planDisplayName: 'Max 5x'});
    assert.deepEqual(sectionOf('head', row), {
        id: 'head',
        structure: {
            provider: 'claude', plan: true, status: false, stale: false, badge: false, account: false, percent: true,
        },
        text: {name: 'Claude', plan: 'Max 5x', status: null, badge: '', account: '', percent: '70%', severity: 'warn'},
    });
});

test('detail head: the feed badge names the record it read', () => {
    const badgeOf = source => {
        const {structure, text} = sectionOf('head', {...claudeRow(), source});
        return [structure.badge, text.badge];
    };
    assert.deepEqual(badgeOf('statusline'), [true, 'statusLine']);
    assert.deepEqual(badgeOf('t3code-stale'), [true, 'T3 Code']);
    assert.deepEqual(badgeOf('oauth'), [false, '']);
});

test('detail: a stale row is stale in the head and the windows', () => {
    const view = cardViewOf(rowOf('claude', [quota(99, 300)], [extra('fable', 'Fable', 99)], {stale: true}));
    const [head, , , windows] = view.sections;
    assert.equal(head.structure.stale, true);
    assert.equal(head.text.severity, 'stale');
    assert.deepEqual(windows.text.windows.map(w => w.severity), ['stale', 'stale']);
});

test('detail head: the status dot says the state and counts the incidents', () => {
    const statusOf = (status, context) => {
        const {structure, text} = sectionOf('head', claudeRow(), {status, ...context});
        assert.equal(structure.status, !!text.status);
        return text.status;
    };
    assert.deepEqual(statusOf({intervals: [incident('A', 1, false), incident('B', 2, false)], scope: 'Everything'}),
        {text: 'Claude · Operational · 2 incidents in 45 days', severity: 'ok'});
    assert.deepEqual(statusOf({intervals: [incident('A', 2)], scope: 'Claude API'}),
        {text: 'Claude API · Major incident · 1 incident in 45 days', severity: 'crit'});
    assert.deepEqual(statusOf({intervals: []}, {names: {claude: 'My Claude'}}),
        {text: 'My Claude · Operational · 0 incidents in 45 days', severity: 'ok'});
    assert.equal(statusOf(undefined), null);
});

test('detail head: severity steps at the thresholds', () => {
    const step = percent => sectionOf('head', rowOf('cursor', [quota(percent, 300)])).text.severity;
    assert.deepEqual([60, 61, 85, 86].map(step), ['ok', 'warn', 'warn', 'crit']);
});

test('detail head: no percent without Quota', () => {
    for (const row of [{provider: 'cursor'}, {provider: 'cursor', ...EXPIRED}]) {
        const {structure, text} = sectionOf('head', row);
        assert.equal(structure.percent, false);
        assert.deepEqual([text.percent, text.severity], ['', null]);
    }
});

test('detail: a card with several accounts names the account and leaves the rest to the blocks', () => {
    const accountCard = cardOf([
        rowOf('claude', [quota(25, 300)], [], {accountLabel: 'Work', planDisplayName: 'Max 5x', ...THROTTLED}),
        rowOf('claude', [quota(50, 300)], [], {accountLabel: 'Personal'}),
    ]);
    const head = sectionOf('head', accountCard.row, {accountCard});
    assert.deepEqual([head.structure.account, head.text.account], [true, 'Work']);
    assert.deepEqual([head.structure.plan, head.text.plan], [false, '']);
    // A newer row of the same account is matched by its id.
    assert.equal(sectionOf('head', {...accountCard.row}, {accountCard}).text.account, 'Work');
    assert.deepEqual(sectionOf('error', accountCard.row, {accountCard}), EMPTY('error'));
    assert.deepEqual(sectionOf('windows', accountCard.row, {accountCard}), EMPTY('windows'));
    // The blocks ask for them per row.
    const [error, windows] = quotaSections(accountCard.row, cardContext({accountCard}));
    assert.equal(error.text.label, 'Rate limited');
    assert.equal(windows.text.windows[0].percent, '75% remaining');
});

test('detail head: no account label without a percent, or on a card with one account', () => {
    const accountCard = cardOf([
        {provider: 'claude', accountLabel: 'Work'},
        rowOf('claude', [quota(50, 300)], [], {accountLabel: 'Personal'}),
    ]);
    const empty = accountCard.accounts.find(({id}) => id === 'token:1').row;
    assert.equal(sectionOf('head', empty, {accountCard}).text.account, '');
    const row = rowOf('claude', [quota(25, 300)], [], {accountLabel: 'Work', accountId: 'token:1'});
    assert.equal(sectionOf('head', row).text.account, '');
});

test('detail status: a banner only during an incident', () => {
    const bannerOf = (provider, status) => sectionOf('status', {provider}, {status});
    assert.deepEqual(bannerOf('claude', null), EMPTY('status'));
    assert.deepEqual(bannerOf('claude', {intervals: [incident('Over', 3, false)]}), EMPTY('status'));
    assert.deepEqual(bannerOf('claude', {intervals: [incident('Slow logins', 1), incident('API down', 3)]}), {
        id: 'status',
        structure: {url: 'https://status.claude.com/'},
        text: {label: 'Critical incident · API down', severity: 'crit'},
    });
    const unnamed = bannerOf('made-up', {intervals: [incident(undefined, 1)]});
    assert.deepEqual(unnamed.structure, {url: null});
    assert.deepEqual(unnamed.text, {label: 'Minor incident', severity: 'warn'});
});

test('the status page is the watched page, else the plain link, else null', () => {
    assert.equal(statusPageUrl('claude'), 'https://status.claude.com/');
    assert.equal(statusPageUrl('groq'), 'https://status.groq.com');
    assert.equal(statusPageUrl('made-up'), null);
});

test('detail error: none without an error', () => {
    assert.deepEqual(sectionOf('error', claudeRow()), EMPTY('error'));
});

test('detail error: an expired sign-in offers to sign in, never to retry', () => {
    assert.deepEqual(sectionOf('error', {provider: 'claude', ...EXPIRED}, {retrying: true, feedHealth: 'off'}), {
        id: 'error',
        structure: {action: 'signIn', argv: ['claude', 'auth', 'login'], retrying: false, hint: false},
        text: {
            label: 'Sign-in expired',
            tone: 'error',
            urgent: true,
            summary: 'Your Claude session expired. Sign in again to resume tracking.',
            hint: '',
        },
    });
    // Urgent too without a login command, but then the button retries.
    const {structure, text} = sectionOf('error', {provider: 'cursor', ...EXPIRED});
    assert.deepEqual([structure.action, structure.argv, text.urgent], ['retry', null, true]);
});

test('detail error: anything else offers a retry, which can be running', () => {
    const row = {provider: 'cursor', ...THROTTLED};
    const idle = sectionOf('error', row);
    assert.deepEqual(idle.structure, {action: 'retry', argv: null, retrying: false, hint: false});
    assert.deepEqual(idle.text, {
        label: 'Rate limited',
        tone: 'warn',
        urgent: false,
        summary: "Cursor's usage endpoint is throttling requests.",
        hint: '',
    });
    const running = sectionOf('error', row, {retrying: true});
    assert.equal(running.structure.retrying, true);
    assert.deepEqual(running.text, idle.text);
});

test('detail error: a rate-limited Claude row points to the feed only when that helps', () => {
    const hintOf = (provider, feedHealth) => {
        const {structure, text} = sectionOf('error', {provider, ...THROTTLED}, {feedHealth});
        assert.equal(structure.hint, !!text.hint);
        return text.hint;
    };
    assert.match(hintOf('claude', 'off'), /^Claude throttles this endpoint/);
    assert.match(hintOf('claude', 'old'), /no recent captures/);
    assert.equal(hintOf('claude', 'fresh'), '');
    assert.equal(hintOf('claude', null), '');
    assert.equal(hintOf('cursor', 'off'), '');
});

test('detail windows: hidden windows are left out', () => {
    const row = rowOf('cursor', [quota(10, 300), quota(20, 10080)], [extra('api', 'Requests'), extra('b', 'Balance')]);
    assert.deepEqual(windowLabelsOf(row), ['Session (5h)', 'Weekly', 'Requests', 'Balance']);
    assert.deepEqual(windowLabelsOf(row, {hiddenWindows: new Set(['cursor:w0', 'cursor:x:api', 'codex:w1'])}),
        ['Weekly', 'Balance']);
    const single = rowOf('cursor', [quota(10, 300)]);
    assert.deepEqual(sectionOf('windows', single, {display: {hiddenWindows: new Set(['cursor:w0'])}}),
        EMPTY('windows'));
});

test('detail windows: the extras setting spares the providers whose extras are core Quota', () => {
    const labels = provider => windowLabelsOf(
        rowOf(provider, [quota(10, 300)], [extra('x', 'Named')]), {showExtras: false});
    assert.deepEqual(labels('cursor'), ['Session (5h)']);
    for (const provider of ['codex', 'claude', 'antigravity'])
        assert.deepEqual(labels(provider), ['Session (5h)', 'Named']);
});

test('detail windows: usage behind pace', () => {
    const behind = {
        summary: 'Pace: 15% in reserve | Expected 40% used | Lasts until reset',
        stage: 'behind',
        expectedUsedPercent: 40,
        deltaPercent: -15,
    };
    assert.deepEqual(pacedWindow(25, behind, {resetHours: 3}), {
        structure: {label: 'Session (5h)', split: true, foot: true, reset: true},
        text: {
            percent: '75% remaining',
            used: 25,
            severity: 'ok',
            split: {at: 40, deficit: false},
            pace: '15% in reserve',
            deficit: false,
            reset: 'Resets in 3h 0m',
        },
    });
});

test('detail windows: usage ahead of pace is in deficit and says when it runs out', () => {
    const ahead = {...pace(40), summary: 'Pace: 10% in deficit | Expected 40% used | Runs out in 1h 5m'};
    const {structure, text} = pacedWindow(50, ahead);
    assert.deepEqual(structure, {label: 'Session (5h)', split: true, foot: true, reset: false});
    assert.deepEqual(text.split, {at: 40, deficit: true});
    assert.equal(text.pace, '10% in deficit · runs out in 1h 5m');
    assert.equal(text.deficit, true);
    // The older summaries' separator.
    assert.equal(pacedWindow(50, {...ahead, summary: '10% in deficit · Runs out in 1h'}).text.pace,
        '10% in deficit · runs out in 1h');
    // On a stale row the line isn't red.
    const stale = pacedWindow(50, ahead, {stale: true}).text;
    assert.deepEqual([stale.split.deficit, stale.deficit], [true, false]);
});

test('detail windows: usage on track has a pace line but no split', () => {
    const {structure, text} = pacedWindow(50,
        {...pace(49), summary: 'Pace: On pace | Lasts until reset', stage: 'onTrack'});
    assert.deepEqual([structure.split, structure.foot], [false, true]);
    assert.deepEqual([text.split, text.pace, text.deficit], [null, 'On pace', false]);
});

test('detail windows: no foot without a pace or a reset', () => {
    const {structure, text} = pacedWindow(50, null);
    assert.deepEqual(structure, {label: 'Session (5h)', split: false, foot: false, reset: false});
    assert.deepEqual([text.pace, text.reset], ['', '']);
});

test('detail windows: an extra without a known percent', () => {
    const row = rowOf('cursor', [], [extra('a', 'Requests', null)]);
    const windowOf = context => sectionOf('windows', row, context).text.windows[0];
    assert.deepEqual(windowOf(), {
        percent: 'unavailable', used: 0, severity: 'stale', split: null, pace: '', deficit: false, reset: '',
    });
    assert.equal(windowOf({strings: stringsFor('es')}).percent, 'no disponible');
});

test('detail windows: the text counts either way and the bar always the used percent', () => {
    const textOf = (percent, barsShowUsed) => pacedWindow(percent, null, {display: {barsShowUsed}}).text;
    assert.deepEqual([textOf(25.4, false).percent, textOf(25.4, true).percent], ['75% remaining', '25% used']);
    assert.deepEqual([textOf(25.4, false).used, textOf(25.4, true).used], [25.4, 25.4]);
    assert.deepEqual([textOf(140, true).percent, textOf(140, true).used], ['100% used', 100]);
});

test('detail windows: the reset counts down or gives the time', () => {
    const resetOf = absoluteResets => pacedWindow(25, null, {resetHours: 48, display: {absoluteResets}}).text.reset;
    const clock = new Date(NOW + 48 * 3600000)
        .toLocaleString([], {hour: '2-digit', minute: '2-digit', weekday: 'short'});
    assert.equal(resetOf(false), 'Resets in 2d 0h');
    assert.equal(resetOf(true), `Resets ${clock}`);
});

const changing = (percent = 25, rest = {}) =>
    rowOf('claude', [quota(percent, 300, 3 * 3600)], [], {source: 'oauth', ...rest});
for (const [name, before, after, expected] of [
    ['nothing changed', [changing()], [changing()],
        {head: 'same', status: 'same', error: 'same', windows: 'same'}],
    ['only a countdown', [changing()], [changing(), {now: NOW + 600000}],
        {head: 'same', status: 'same', error: 'same', windows: 'text'}],
    ['only a percentage', [changing(25)], [changing(26)],
        {head: 'text', status: 'same', error: 'same', windows: 'text'}],
    ['a new badge', [changing()], [changing(25, {source: 'statusline'})],
        {head: 'rebuild', status: 'same', error: 'same', windows: 'same'}],
    ['an error that comes', [changing()], [changing(25, THROTTLED)],
        {head: 'same', status: 'same', error: 'rebuild', windows: 'same'}],
    ['an error that goes', [changing(25, THROTTLED)], [changing()],
        {head: 'same', status: 'same', error: 'rebuild', windows: 'same'}],
    ['a retry that starts', [changing(25, THROTTLED)], [changing(25, THROTTLED), {retrying: true}],
        {head: 'same', status: 'same', error: 'rebuild', windows: 'same'}],
]) {
    test(`detail changes: ${name}`, () => {
        assert.deepEqual(cardChanges(cardViewOf(...before), cardViewOf(...after)), expected);
    });
}

test('detail changes: everything is built the first time, and a section only one side has', () => {
    const view = cardViewOf(changing());
    assert.deepEqual(cardChanges(null, view),
        {head: 'rebuild', status: 'rebuild', error: 'rebuild', windows: 'rebuild'});
    const without = {sections: view.sections.filter(({id}) => id !== 'windows')};
    const expected = {head: 'same', status: 'same', error: 'same', windows: 'rebuild'};
    assert.deepEqual(cardChanges(view, without), expected);
    assert.deepEqual(cardChanges(without, view), expected);
});

test('the credits key changes with a credit, not with a percent', () => {
    const row = rowOf('codex', [quota(25, 300)], [], {credits: {remaining: 5}});
    row.usage.codexResetCredits = {
        availableCount: 1, credits: [{status: 'available', expires_at: '2026-11-20T12:00:00Z'}],
    };
    const keyAfter = change => {
        const copy = structuredClone(row);
        change(copy);
        assert.notDeepEqual(copy, row);
        return detailCreditsKey(copy);
    };
    const key = detailCreditsKey(row);
    assert.equal(keyAfter(r => { r.usage.primary.usedPercent = 26; }), key);
    for (const change of [
        r => { r.credits.remaining = 4; },
        r => { r.usage.codexResetCredits.availableCount = 2; },
        r => { r.usage.codexResetCredits.credits[0].status = 'used'; },
        r => { r.usage.codexResetCredits.credits[0].expires_at = '2026-11-21T12:00:00Z'; },
    ]) {
        assert.notEqual(keyAfter(change), key);
        // The account blocks' key still tells them apart too.
        const copy = structuredClone(row);
        change(copy);
        assert.notEqual(detailPayloadKey(copy), detailPayloadKey(row));
    }
    assert.equal(typeof detailCreditsKey({provider: 'codex'}), 'string');
});
