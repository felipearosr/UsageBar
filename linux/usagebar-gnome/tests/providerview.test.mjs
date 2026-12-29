import test from 'node:test';
import assert from 'node:assert/strict';

import {buildCards} from '../usagebar@felipearosr.github.io/accounts.js';
import {
    idleSwitch, startSwitch, switchAnswered, switchRefreshed, switchTimedOut,
} from '../usagebar@felipearosr.github.io/accountswitch.js';
import {MODEL_PALETTE} from '../usagebar@felipearosr.github.io/modelprefs.js';
import {colorHex, readMetrics} from '../usagebar@felipearosr.github.io/panelmetrics.js';
import {
    cardChanges,
    COMPACT_TRACK_WIDTH,
    compactRowView,
    nextControl,
    providerCardView,
    quotaSections,
    sameStructure,
    statusPageUrl,
} from '../usagebar@felipearosr.github.io/providerview.js';
import {stringsFor} from '../usagebar@felipearosr.github.io/quotatext.js';
import {SpendView} from '../usagebar@felipearosr.github.io/spendview.js';

const NOW = Date.parse('2026-11-10T12:00:00Z');
const PERSONAL = 'token:6f0c2a9e-1b4d-4c8a-9e2f-0a1b2c3d4e5f';
const WORK = 'token:0d9e8f7a-6b5c-4d3e-8f1a-2b3c4d5e6f70';
const WINDOWS = [['first', 'primary'], ['second', 'secondary'], ['third', 'tertiary']];
const TODAY = '2026-11-10';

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
        {accountRows: true});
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

const cardContext = ({display = {}, accounts = {}, ...context} = {}) => ({
    now: NOW,
    strings: stringsFor('en'),
    names: {},
    thresholds: {warn: 60, crit: 85},
    accountCard: undefined,
    status: null,
    feedHealth: null,
    retrying: false,
    today: TODAY,
    spend: {report: null, kpis: null, note: null},
    ...context,
    accounts: {kinds: null, lists: new Map(), capabilities: null, switchState: null, ...accounts},
    display: {
        absoluteResets: false,
        barsShowUsed: false,
        showExtras: true,
        hidePersonalInfo: false,
        hiddenWindows: new Set(),
        hiddenModels: new Set(),
        modelColors: {},
        knownModels: [],
        ...display,
    },
});

const SECTIONS = [
    'head', 'headActions', 'switchLines', 'status', 'error', 'windows', 'accounts', 'divider', 'credits', 'spend',
    'chart', 'spendHint',
];

function cardViewOf(row, context) {
    const view = providerCardView(row, cardContext(context));
    // Plain data, always the same sections, each with both halves or neither.
    assert.deepEqual(JSON.parse(JSON.stringify(view)), view);
    assert.deepEqual(view.sections.map(({id}) => id), SECTIONS);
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
    const [head, windows] = ['head', 'windows'].map(id => view.sections.find(section => section.id === id));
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

// cardChanges' answer: 'same' but for the sections named.
const changed = (others = {}) => ({...Object.fromEntries(SECTIONS.map(id => [id, 'same'])), ...others});
const changing = (percent = 25, rest = {}) =>
    rowOf('claude', [quota(percent, 300, 3 * 3600)], [], {source: 'oauth', ...rest});
for (const [name, before, after, expected] of [
    ['nothing changed', [changing()], [changing()],
        changed()],
    ['only a countdown', [changing()], [changing(), {now: NOW + 600000}],
        changed({windows: 'text'})],
    ['only a percentage', [changing(25)], [changing(26)],
        changed({head: 'text', windows: 'text'})],
    ['a new badge', [changing()], [changing(25, {source: 'statusline'})],
        changed({head: 'rebuild'})],
    ['an error that comes', [changing()], [changing(25, THROTTLED)],
        changed({error: 'rebuild'})],
    ['an error that goes', [changing(25, THROTTLED)], [changing()],
        changed({error: 'rebuild'})],
    ['a retry that starts', [changing(25, THROTTLED)], [changing(25, THROTTLED), {retrying: true}],
        changed({error: 'rebuild'})],
]) {
    test(`detail changes: ${name}`, () => {
        assert.deepEqual(cardChanges(cardViewOf(...before), cardViewOf(...after)), expected);
    });
}

test('detail changes: everything is built the first time, and a section only one side has', () => {
    const view = cardViewOf(changing());
    assert.deepEqual(cardChanges(null, view),
        Object.fromEntries(SECTIONS.map(id => [id, 'rebuild'])));
    const without = {sections: view.sections.filter(({id}) => id !== 'windows')};
    const expected = changed({windows: 'rebuild'});
    assert.deepEqual(cardChanges(view, without), expected);
    assert.deepEqual(cardChanges(without, view), expected);
});

// ---------- Provider Accounts ----------

const KINDS = new Map([['claude', {kind: 'key', rename: true, remove: true}]]);
const CAPABILITIES = new Set(['providerAccountRename', 'providerAccountRemove', 'providerAccountSwitch']);
const ACTIONS = {kinds: KINDS, capabilities: CAPABILITIES};
const SLOT = n => `claude-swap:${n}`;

const tokenRow = (accountId, accountLabel, active, rest = {}) =>
    claudeRow({account: accountLabel, accountId, accountSource: 'token', accountLabel, active, ...rest});
const slotRow = (n, accountLabel, rest = {}) =>
    claudeRow({accountId: SLOT(n), accountSource: 'claude-swap', accountLabel, active: false, ...rest});
function cardFor(rows, options = {}) {
    const [card] = buildCards(rows, {accountRows: true, ...options});
    return card;
}
// The view of a card from buildCards, and one of its sections. As in the
// extension, only a card with several accounts is passed on.
const viewOfCard = (card, context) =>
    cardViewOf(card.row, {accountCard: card.multi ? card : undefined, ...context});
const cardSection = (id, card, context) => viewOfCard(card, context).sections.find(section => section.id === id);
// The accounts of a card as [{structure, text}].
function accountsOf(card, context) {
    const {structure, text} = cardSection('accounts', card, context);
    assert.equal(text.accounts.length, structure.accounts.length);
    return structure.accounts.map((account, i) => {
        const says = text.accounts[i];
        for (const part of ['actions', 'switchLines', 'error', 'windows'])
            assert.equal(account[part] === null, says[part] === null);
        assert.deepEqual([account.plan, account.updated], [!!says.plan, !!says.updated]);
        return {structure: account, text: says};
    });
}

const personalAndWork = (personal = {}, work = {}) =>
    cardFor([tokenRow(PERSONAL, 'Personal', false, personal), tokenRow(WORK, 'Work', true, work)]);

test('detail accounts: none on a card with one account', () => {
    assert.deepEqual(cardSection('accounts', cardFor([claudeRow()])), EMPTY('accounts'));
});

test('detail accounts: one of two failing has its own error, without Quota', () => {
    const card = cardFor([
        tokenRow(PERSONAL, 'Personal', false, {usage: undefined, pace: undefined, ...EXPIRED}),
        tokenRow(WORK, 'Work', true, {planDisplayName: 'Max 5x'}),
    ]);
    const [failing, fine] = accountsOf(card, {accounts: ACTIONS});
    assert.deepEqual(failing, {
        structure: {
            key: PERSONAL, active: false, stale: false, plan: false, updated: false,
            actions: {key: PERSONAL, id: PERSONAL, rename: true, remove: true, switch: null},
            switchLines: null,
            error: {action: 'signIn', argv: ['claude', 'auth', 'login'], retrying: false, hint: false},
            windows: null,
        },
        text: {
            label: 'Personal', plan: '', status: '', updated: '',
            actions: {label: 'Personal', switch: null},
            switchLines: null,
            error: {
                label: 'Sign-in expired', tone: 'error', urgent: true, hint: '',
                summary: 'Your Claude session expired. Sign in again to resume tracking.',
            },
            windows: null,
        },
    });
    assert.deepEqual([fine.structure.active, fine.structure.plan, fine.structure.error], [true, true, null]);
    assert.deepEqual([fine.text.label, fine.text.plan, fine.text.status, fine.text.updated],
        ['Work', 'Max 5x', 'Active', 'updated 60s ago']);
    assert.deepEqual(fine.text.windows.windows.map(w => w.percent),
        ['70% remaining', '50% remaining', '30% remaining']);
});

test('detail accounts: active, stale, both or neither', () => {
    const statuses = (personal, work) =>
        accountsOf(personalAndWork(personal, work)).map(({structure, text}) =>
            [structure.active, structure.stale, text.status, text.windows.windows[0].severity]);
    assert.deepEqual(statuses({stale: true}),
        [[false, true, 'Stale', 'stale'], [true, false, 'Active', 'ok']]);
    assert.deepEqual(statuses({}, {stale: true}),
        [[false, false, '', 'ok'], [true, true, 'Active · Stale', 'stale']]);
});

test('detail accounts: an account without a label goes by its number', () => {
    const card = personalAndWork();
    card.accounts[0].label = null;
    const [{text, structure}] = accountsOf(card, {accounts: ACTIONS});
    assert.equal(text.label, `Account ${card.accounts[0].ordinal}`);
    // The dialogs get the label as it is.
    assert.equal(text.actions.label, null);
    assert.equal(structure.key, PERSONAL);
});

test('detail accounts: Hide Personal Info leaves no label or email in the view', () => {
    const rows = [
        slotRow(1, 'ana@example.com', {canSwitch: true, error: {message: 'No access for ana@example.com'}}),
        slotRow(2, 'Secret Client', {active: true}),
    ];
    for (const row of rows) {
        row.account = row.accountLabel;
        row.usage.identity = {providerID: 'claude', accountEmail: 'ana@example.com', accountOrganization: 'Secret Org'};
    }
    let switchState = startSwitch(idleSwitch(), {provider: 'claude', accountId: SLOT(1)});
    switchState = switchAnswered(switchState, switchState.seq, {error: 'ana@example.com was refused'});
    const context = {accounts: {...ACTIONS, switchState}};
    const personal = /ana|example\.com|Secret/;
    assert.match(JSON.stringify(viewOfCard(cardFor(rows), context)), personal);

    const hidden = {...context, display: {hidePersonalInfo: true}};
    const card = cardFor(rows, {hidePersonalInfo: true});
    assert.doesNotMatch(JSON.stringify(viewOfCard(card, hidden)), personal);
    const [first, second] = accountsOf(card, hidden);
    assert.deepEqual([first.text.label, second.text.label], ['Account 1', 'Account 2']);
    assert.equal(first.text.actions.switch.name, 'Switch Claude Code to Account 1');
    assert.equal(first.text.switchLines.error, '[email] was refused');

    // A single account too, whichever kind it is.
    const slot = cardFor([rows[1]], {hidePersonalInfo: true});
    assert.doesNotMatch(JSON.stringify(viewOfCard(slot, hidden)), personal);
    const key = cardFor([claudeRow({usage: rows[0].usage})], {hidePersonalInfo: true});
    const lists = new Map([['claude', [{accountId: WORK, accountLabel: 'Secret Client'}]]]);
    const view = viewOfCard(key, {...hidden, accounts: {...ACTIONS, lists}});
    assert.doesNotMatch(JSON.stringify(view), personal);
    assert.equal(view.sections.find(({id}) => id === 'headActions').text.label, 'Account 1');
});

// Slot 1 is active; the others can be switched to.
const slots = () => cardFor([
    slotRow(1, 'Home', {active: true}), slotRow(2, 'Work', {canSwitch: true}), slotRow(3, 'Lab', {canSwitch: true}),
]);
const toWork = startSwitch(idleSwitch(), {provider: 'claude', accountId: SLOT(2)});
const SWITCHES = {
    idle: idleSwitch(),
    switching: toWork,
    refreshing: switchAnswered(toWork, toWork.seq),
    still: switchTimedOut(toWork, toWork.seq),
    failing: switchAnswered(toWork, toWork.seq, {error: 'The slot is locked'}),
};
SWITCHES.failed = switchRefreshed(SWITCHES.failing, toWork.seq);

for (const [phase, enabled, lines] of [
    ['idle', true, null],
    ['switching', false, {progress: 'Switching account…', error: ''}],
    ['refreshing', false, {progress: 'Refreshing account status…', error: ''}],
    ['still', false, {progress: 'Still switching…', error: ''}],
    ['failing', false, {progress: 'Refreshing account status…', error: 'The slot is locked'}],
    ['failed', true, {progress: '', error: 'The slot is locked'}],
]) {
    test(`detail accounts: a switch that is ${phase} shows on its own row and holds every button`, () => {
        const [home, work, lab] = accountsOf(slots(), {accounts: {...ACTIONS, switchState: SWITCHES[phase]}});
        assert.deepEqual([home.structure.actions, home.structure.switchLines], [null, null]);
        for (const [account, id, name] of [[work, SLOT(2), 'Work'], [lab, SLOT(3), 'Lab']]) {
            assert.deepEqual(account.structure.actions,
                {key: id, id, rename: false, remove: false, switch: 'switch'});
            assert.deepEqual(account.text.actions,
                {label: name, switch: {enabled, name: `Switch Claude Code to ${name}`}});
        }
        assert.deepEqual(work.text.switchLines, lines);
        assert.deepEqual(work.structure.switchLines,
            lines && {progress: !!lines.progress, error: !!lines.error});
        assert.equal(lab.structure.switchLines, null);
    });
}

test('detail accounts: the active slot with the wrong login offers to re-authenticate', () => {
    const card = cardFor([
        slotRow(1, 'Home', {active: true, canReauthenticate: true}), slotRow(2, 'Work'),
    ]);
    const [home, work] = accountsOf(card, {accounts: ACTIONS});
    assert.equal(home.structure.actions.switch, 'reauthenticate');
    assert.equal(home.text.actions.switch.name, 'Re-authenticate Home in Claude Code');
    assert.equal(work.structure.actions, null);
});

const soleList = new Map([['claude', [{accountId: WORK, accountLabel: 'Work'}]]]);
const soleKey = (accounts = {}) => ({accounts: {...ACTIONS, lists: soleList, ...accounts}});

test('detail head: a single key account can be renamed and removed', () => {
    const card = cardFor([claudeRow()]);
    assert.deepEqual(cardSection('headActions', card, soleKey()), {
        id: 'headActions',
        structure: {key: WORK, id: WORK, rename: true, remove: true, switch: null},
        text: {label: 'Work', switch: null},
    });
    assert.deepEqual(cardSection('switchLines', card, soleKey()), EMPTY('switchLines'));
    // Each only where the provider allows it.
    const kinds = new Map([['claude', {kind: 'key', rename: true, remove: false}]]);
    const {rename, remove} = cardSection('headActions', card, soleKey({kinds})).structure;
    assert.deepEqual([rename, remove], [true, false]);
    // Which of two accounts the row belongs to isn't known.
    const lists = new Map([['claude', [...soleList.get('claude'), {accountId: PERSONAL, accountLabel: 'Personal'}]]]);
    assert.deepEqual(cardSection('headActions', card, soleKey({lists})), EMPTY('headActions'));
});

test('detail head: a single claude-swap slot can be re-authenticated', () => {
    const card = cardFor([slotRow(1, 'Home', {active: true, canReauthenticate: true})]);
    assert.deepEqual(cardSection('headActions', card, {accounts: ACTIONS}), {
        id: 'headActions',
        structure: {key: SLOT(1), id: SLOT(1), rename: false, remove: false, switch: 'reauthenticate'},
        text: {label: 'Home', switch: {enabled: true, name: 'Re-authenticate Home in Claude Code'}},
    });
    const switchState = startSwitch(idleSwitch(), {provider: 'claude', accountId: SLOT(1), reauthenticate: true});
    const busy = {accounts: {...ACTIONS, switchState}};
    assert.equal(cardSection('headActions', card, busy).text.switch.enabled, false);
    assert.deepEqual(cardSection('switchLines', card, busy), {
        id: 'switchLines',
        structure: {progress: true, error: false},
        text: {progress: 'Switching account…', error: ''},
    });
    const unnamed = cardFor([claudeRow({accountId: SLOT(1), active: true, canReauthenticate: true})]);
    assert.deepEqual(cardSection('headActions', unnamed, {accounts: ACTIONS}).text,
        {label: null, switch: {enabled: true, name: 'Re-authenticate this account in Claude Code'}});
});

test('detail: with several accounts the head has no actions', () => {
    const switchState = SWITCHES.switching;
    for (const id of ['headActions', 'switchLines'])
        assert.deepEqual(cardSection(id, slots(), soleKey({switchState})), EMPTY(id));
});

test('detail: no actions without the capability', () => {
    for (const capabilities of [null, new Set()]) {
        const context = soleKey({capabilities});
        for (const card of [personalAndWork(), slots()]) {
            for (const {structure} of accountsOf(card, context))
                assert.equal(structure.actions, null);
        }
        for (const row of [claudeRow(), slotRow(1, 'Home', {active: true, canReauthenticate: true})])
            assert.deepEqual(cardSection('headActions', cardFor([row]), context), EMPTY('headActions'));
    }
});

// ---------- credits and Spend ----------

const resetCredits = (expiries, rest = {}) => ({
    credits: expiries.map(at => ({status: 'available', expires_at: at})),
    ...rest,
});
function codexRow(codexResetCredits, rest = {}) {
    const row = rowOf('codex', [quota(25, 300)], [], rest);
    row.usage.codexResetCredits = codexResetCredits;
    return row;
}
const drawn = (row, context) => cardViewOf(row, context).sections
    .filter(({structure}) => structure !== null).map(({id}) => id);

test('detail credits: how many resets are available and when the next expires', () => {
    const later = '2026-11-13T12:00:00Z';
    const creditsOf = credits => sectionOf('credits', codexRow(credits));
    assert.deepEqual(creditsOf(resetCredits([later])), {
        id: 'credits',
        structure: {reset: true, expiry: true, balance: false},
        text: {reset: '1 reset available', expiry: 'Next expires in 3d 0h', balance: ''},
    });
    assert.deepEqual(creditsOf(resetCredits([later, '2026-11-10T14:00:00Z'])).text,
        {reset: '2 resets available', expiry: 'Next expires in 2h 0m', balance: ''});
    assert.equal(creditsOf(resetCredits(['2026-11-10T11:00:00Z'])).text.expiry, 'Next expires now');
    // The provider's own count goes first, and a used credit doesn't expire.
    const counted = creditsOf({availableCount: 3, credits: [{status: 'used', expires_at: later}]});
    assert.deepEqual(counted.structure, {reset: true, expiry: false, balance: false});
    assert.equal(counted.text.reset, '3 resets available');
});

test('detail credits: none available draws nothing', () => {
    for (const credits of [undefined, {}, {availableCount: 0}, {credits: [{status: 'used'}]}]) {
        const row = codexRow(credits);
        assert.deepEqual(sectionOf('credits', row), EMPTY('credits'));
        assert.deepEqual(sectionOf('divider', row), EMPTY('divider'));
    }
});

test('detail credits: a balance has no divider of its own', () => {
    const row = rowOf('cursor', [quota(25, 300)], [], {credits: {remaining: 5}});
    assert.deepEqual(sectionOf('credits', row), {
        id: 'credits',
        structure: {reset: false, expiry: false, balance: true},
        text: {reset: '', expiry: '', balance: '$5.00'},
    });
    assert.deepEqual(drawn(row), ['head', 'windows', 'credits']);
    // Nothing left is still a balance.
    assert.equal(sectionOf('credits', {...row, credits: {remaining: 0}}).text.balance, '$0.00');
    const both = codexRow(resetCredits(['2026-11-13T12:00:00Z']), {credits: {remaining: 12.5}});
    assert.deepEqual(drawn(both), ['head', 'windows', 'divider', 'credits']);
    assert.deepEqual(sectionOf('credits', both).structure, {reset: true, expiry: true, balance: true});
});

test('detail credits: the extras setting hides them all, divider included', () => {
    const row = codexRow(resetCredits(['2026-11-13T12:00:00Z']), {credits: {remaining: 5}});
    assert.deepEqual(drawn(row, {display: {showExtras: false}}), ['head', 'windows']);
});

const LAPTOP = 'laptopAAAAAAAAAAAAAAAA'; // this Machine
const DESK = 'deskAAAAAAAAAAAAAAAAAA';
const costDay = (date, models) => ({
    date,
    totalCost: Object.values(models).reduce((sum, cost) => sum + cost, 0),
    totalTokens: 1000,
    modelBreakdowns: Object.entries(models).map(([modelName, cost]) => ({modelName, cost, totalTokens: 500})),
});
const claudeReport = (today = {'claude-sonnet-4-5': 1, 'claude-opus-4-5': 3}) => ({
    provider: 'claude',
    last30DaysCostUSD: 6,
    daily: [costDay('2026-11-09', {'claude-sonnet-4-5': 2}), costDay(TODAY, today)],
});
// What SpendView answers for a provider: desk has synced days for claude, and
// gemini in its 30-day split only.
function spendOf(provider, {picked = 'all', reports = [claudeReport()], paired = true} = {}) {
    const spend = (costUSD, totalTokens) => ({costUSD, costIncomplete: false, totalTokens, requests: 3});
    const coverage = {from: '2026-08-01', to: TODAY};
    const view = new SpendView({today: () => TODAY, now: () => NOW});
    view.setReports(reports);
    view.setSync(paired ? {
        paired: true,
        refreshedAt: '2026-11-10T11:59:00Z',
        status: {machines: [
            {machineId: LAPTOP, displayName: 'laptop', isThisMachine: true, models: [], daily: [], coverage},
            {
                machineId: DESK, displayName: 'desk', isThisMachine: false, coverage,
                models: [
                    {provider: 'claude', model: 'claude-haiku-4-5', spend: spend(0.5, 500)},
                    {provider: 'gemini', model: 'gemini-2.5-pro', spend: spend(2, 1500)},
                ],
                daily: [{date: TODAY, providers: [{provider: 'claude', ...costDay(TODAY, {'claude-haiku-4-5': 0.5})}]}],
            },
        ]},
    } : null, null);
    view.pick(picked);
    return view.provider(provider);
}
const plainRow = provider => rowOf(provider, [quota(25, 300)]);
const SPEND_SECTIONS = ['head', 'windows', 'divider', 'spend', 'chart', 'spendHint'];
const kpiValues = section => section.text.kpis.map(({value}) => value);
const legendOf = section => section.structure.legend.map(({name, value}) => [name, value]);

test('detail Spend: this Machine and All Machines have KPIs, a chart and a hint', () => {
    for (const [picked, cost, legend] of [
        ['this', '$6.00', [['sonnet-4-5', '$3.00'], ['opus-4-5', '$3.00']]],
        ['all', '$6.50', [['sonnet-4-5', '$3.00'], ['opus-4-5', '$3.00'], ['haiku-4-5', '$0.50']]],
    ]) {
        const context = {spend: spendOf('claude', {picked})};
        const row = plainRow('claude');
        assert.deepEqual(drawn(row, context), SPEND_SECTIONS);
        const spend = sectionOf('spend', row, context);
        assert.deepEqual(spend.structure, {kpis: 4, note: false});
        assert.equal(spend.text.note, '');
        assert.equal(kpiValues(spend)[1], cost);
        const chart = sectionOf('chart', row, context);
        assert.equal(chart.structure.bars.length, 30);
        assert.deepEqual(chart.text, {});
        assert.deepEqual(legendOf(chart), legend);
        assert.deepEqual(sectionOf('spendHint', row, context), {
            id: 'spendHint', structure: {}, text: {text: 'Estimated from local logs · may differ from your bill'},
        });
    }
});

test('detail Spend: another Machine is named, with its synced days', () => {
    const context = {spend: spendOf('claude', {picked: DESK})};
    assert.deepEqual(drawn(plainRow('claude'), context), SPEND_SECTIONS);
    const spend = sectionOf('spend', plainRow('claude'), context);
    assert.deepEqual(spend.structure, {kpis: 4, note: true});
    assert.equal(spend.text.note, 'desk · synced spend');
    assert.equal(kpiValues(spend)[0], '$0.50');
    assert.deepEqual(legendOf(sectionOf('chart', plainRow('claude'), context)), [['haiku-4-5', '$0.50']]);
});

test('detail Spend: another Machine without synced days has KPIs but no chart or hint', () => {
    const context = {spend: spendOf('gemini', {picked: DESK})};
    assert.deepEqual(drawn(plainRow('gemini'), context), ['head', 'windows', 'divider', 'spend']);
    const spend = sectionOf('spend', plainRow('gemini'), context);
    assert.equal(kpiValues(spend)[0], '$2.00');
    assert.equal(spend.text.note, 'desk · synced spend');
});

test('detail Spend: none without a cost report', () => {
    for (const picked of ['this', 'all'])
        assert.deepEqual(drawn(plainRow('cursor'), {spend: spendOf('cursor', {picked})}), ['head', 'windows']);
});

test('detail Spend: only the providers priced from local logs have a hint', () => {
    const hintOf = provider => {
        const reports = [{...claudeReport(), provider}];
        const spend = spendOf(provider, {reports, paired: false});
        return sectionOf('spendHint', plainRow(provider), {spend}).text?.text;
    };
    assert.equal(hintOf('codex'), 'Estimated from local Codex logs for the selected account.');
    assert.equal(hintOf('openrouter'), undefined);
});

test('detail chart: hidden models leave it, and overrides color the rest', () => {
    const chartOf = display =>
        sectionOf('chart', plainRow('claude'), {spend: spendOf('claude', {picked: 'this'}), display}).structure;
    const knownModels = [{p: 'claude', m: 'claude-opus-4-5', c: 3}, {p: 'claude', m: 'claude-sonnet-4-5', c: 3}];
    const ranked = chartOf({knownModels});
    assert.deepEqual(ranked.legend.map(({name, color}) => [name, color]),
        [['sonnet-4-5', MODEL_PALETTE[0]], ['opus-4-5', '#cc7c5e']]);
    // Smallest first, as they are stacked.
    assert.deepEqual(ranked.bars.at(-1).slices,
        [{color: MODEL_PALETTE[0], value: 1}, {color: '#cc7c5e', value: 3}]);

    const chosen = chartOf({
        knownModels,
        modelColors: {'claude:claude-sonnet-4-5': '#ff0000', 'codex:claude-opus-4-5': '#00ff00'},
        hiddenModels: new Set(['claude:claude-opus-4-5', 'codex:claude-sonnet-4-5']),
    });
    assert.deepEqual(chosen.legend, [{name: 'sonnet-4-5', color: '#ff0000', value: '$3.00', pct: 100}]);
    assert.equal(chosen.bars.at(-1).value, 1);
    assert.deepEqual(chosen.bars.at(-1).slices, [{color: '#ff0000', value: 1}]);
});

test('detail chart: a provider without a model split has plain bars and no legend', () => {
    const report = {provider: 'claude', daily: [{date: TODAY, totalCost: 2, totalTokens: 100}]};
    const context = {spend: spendOf('claude', {reports: [report], paired: false})};
    const {bars, legend} = sectionOf('chart', plainRow('claude'), context).structure;
    assert.equal(legend, null);
    assert.deepEqual(bars.at(-1), {value: 2, tooltip: 'Nov 10 · no usage', color: '#cc7c5e', slices: []});
    // The KPIs still put the divider above it, but a chart alone doesn't.
    assert.deepEqual(drawn(plainRow('claude'), context), SPEND_SECTIONS);
    assert.deepEqual(drawn(plainRow('claude'), {spend: {...context.spend, kpis: null}}),
        ['head', 'windows', 'chart', 'spendHint']);
});

// ---------- what a refresh redraws ----------

// Between them, these two draw every section.
function fullViews(now) {
    const status = {intervals: [incident('Slow logins', 1)]};
    const spend = spendOf('claude', {picked: DESK});
    const several = cardFor([
        slotRow(1, 'Home', {active: true, planDisplayName: 'Max 5x', ...THROTTLED}),
        slotRow(2, 'Work', {canSwitch: true}),
    ]);
    const single = cardFor([slotRow(1, 'Home', {
        active: true, canReauthenticate: true, credits: {remaining: 5}, ...THROTTLED,
    })]);
    single.row.usage.codexResetCredits = resetCredits(['2026-11-13T12:00:00Z']);
    const switchState = startSwitch(idleSwitch(), {provider: 'claude', accountId: SLOT(1), reauthenticate: true});
    return {
        several: viewOfCard(several, {now, status, spend, accounts: ACTIONS}),
        single: viewOfCard(single, {now, status, spend, accounts: {...ACTIONS, switchState}}),
    };
}

test('detail changes: time alone only updates the text that mentions it', () => {
    const before = fullViews(NOW);
    const all = Object.values(before).flatMap(view => view.sections.filter(s => s.structure).map(s => s.id));
    assert.deepEqual(SECTIONS.filter(id => !all.includes(id)), []);
    const later = fullViews(NOW + 600000);
    assert.deepEqual(cardChanges(before.several, later.several), changed({accounts: 'text'}));
    assert.deepEqual(cardChanges(before.single, later.single), changed({windows: 'text', credits: 'text'}));
    const again = fullViews(NOW);
    assert.deepEqual(cardChanges(before.several, again.several), changed());
    assert.deepEqual(cardChanges(before.single, again.single), changed());
});

const switchingTo = switchState => viewOfCard(slots(), {accounts: {...ACTIONS, switchState}});
const withDay = today => cardViewOf(plainRow('claude'),
    {spend: spendOf('claude', {reports: [claudeReport(today)], paired: false})});
for (const [name, before, after, expected] of [
    ['a switch that starts', switchingTo(SWITCHES.idle), switchingTo(SWITCHES.switching), {accounts: 'rebuild'}],
    ["a switch's next phase", switchingTo(SWITCHES.switching), switchingTo(SWITCHES.refreshing), {accounts: 'text'}],
    ['an account that starts failing', viewOfCard(personalAndWork()), viewOfCard(personalAndWork(THROTTLED)),
        {accounts: 'rebuild'}],
    ["an account's new label", viewOfCard(personalAndWork(), {accounts: ACTIONS}),
        viewOfCard(personalAndWork({accountLabel: 'Private'}), {accounts: ACTIONS}), {accounts: 'text'}],
    ["today's new cost", withDay({'claude-opus-4-5': 1}), withDay({'claude-opus-4-5': 2}),
        {spend: 'text', chart: 'rebuild'}],
    ['a new day, which moves the bars', cardViewOf(plainRow('claude'), {spend: spendOf('claude')}),
        cardViewOf(plainRow('claude'), {spend: spendOf('claude'), today: '2026-11-11'}), {chart: 'rebuild'}],
    ['a reset credit used', cardViewOf(codexRow({availableCount: 2})), cardViewOf(codexRow({availableCount: 1})),
        {credits: 'text'}],
]) {
    test(`detail changes: ${name}`, () => {
        assert.deepEqual(cardChanges(before, after), changed(expected));
    });
}

// The view of a row on its own, and of the same row as one of two accounts.
const oneRow = change => {
    const row = claudeRow({planDisplayName: 'Max 5x'});
    change(row);
    return cardViewOf(row);
};
const oneAccount = change => {
    const row = tokenRow(PERSONAL, 'Personal', false, {planDisplayName: 'Max 5x'});
    change(row);
    return viewOfCard(cardFor([row, tokenRow(WORK, 'Work', true)]));
};
for (const [kind, viewWith, plan, windows, error] of [
    ['single-account row', oneRow, 'head', 'windows', 'error'],
    ['Provider Account row', oneAccount, 'accounts', 'accounts', 'accounts'],
]) {
    const changesOf = change => cardChanges(viewWith(() => {}), viewWith(change));

    test(`${kind}: a plan label that changes is text, and one that goes is not`, () => {
        assert.deepEqual(changesOf(row => { row.planDisplayName = 'Max 20x'; }), changed({[plan]: 'text'}));
        assert.deepEqual(changesOf(row => { delete row.planDisplayName; }), changed({[plan]: 'rebuild'}));
    });

    test(`${kind}: an error that appears is redrawn`, () => {
        assert.deepEqual(changesOf(row => { row.error = {code: 1, kind: 'provider', message: 'The request failed'}; }),
            changed({[error]: 'rebuild'}));
    });

    for (const [position, slot] of WINDOWS) {
        test(`${kind}: the ${position} window's percent and pace are redrawn`, () => {
            assert.equal(changesOf(row => { row.usage[slot].usedPercent += 1; })[windows], 'text');
            for (const [field, value, how] of [
                ['summary', 'Pace: On pace | Lasts until reset', 'text'],
                ['stage', 'onTrack', 'rebuild'],
                ['expectedUsedPercent', 25, 'text'],
            ]) {
                assert.deepEqual(changesOf(row => { row.pace[slot][field] = value; }), changed({[windows]: how}));
            }
        });
    }
}

test("detail changes: the feed badge follows the active account's source", () => {
    const viewFrom = source => viewOfCard(personalAndWork({}, {source}));
    assert.deepEqual(cardChanges(viewFrom('oauth'), viewFrom('statusline')), changed({head: 'rebuild'}));
    assert.deepEqual(cardChanges(viewFrom('statusline'), viewFrom('t3code')), changed({head: 'text'}));
});

test('the focus stays on its control, else moves to the closest one left', () => {
    const before = ['a', 'b', 'c', 'd'];
    assert.equal(nextControl(before, 'b', ['d', 'b']), 'b');
    // The first one after it, before any that came earlier.
    assert.equal(nextControl(before, 'b', ['a', 'd', 'c']), 'c');
    assert.equal(nextControl(before, 'b', ['a', 'd']), 'd');
    assert.equal(nextControl(before, 'd', ['a', 'b', 'x']), 'b');
    assert.equal(nextControl(before, 'b', ['x', 'y']), 'x');
    assert.equal(nextControl(before, 'gone', ['c', 'a']), 'c');
    assert.equal(nextControl(before, 'b', []), null);
});
