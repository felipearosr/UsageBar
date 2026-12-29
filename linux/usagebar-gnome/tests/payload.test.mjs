import test from 'node:test';
import assert from 'node:assert/strict';
import {antigravityOverviewExtras, extraWindowsOf, feedBadge, isLongWindow, isStaleSource, isStatusLineSource,
    overviewResetWindows, paceOf, paceSplitOf, quotaWindowsOf, resetSecs, unknownExtrasOf, windowLabel, windowsOf,
    worstPercent, worstWindow}
    from '../usagebar@felipearosr.github.io/payload.js';

const NOW = Date.parse('2026-10-12T12:00:00Z');

test('standard windows filter placeholders and missing percentages without renumbering slots', () => {
    const tertiary = {usedPercent: 0};
    assert.deepEqual(windowsOf({usage: {primary: {usedPercent: 80, isSyntheticPlaceholder: true},
        secondary: {usedPercent: null}, tertiary}}), [{w: tertiary, slot: 2}]);
    assert.deepEqual(windowsOf({usage: {primary: {}, secondary: null}}), []);
    assert.deepEqual(windowsOf({}), []);
});

test('extra windows discard entries without a window', () => {
    const extra = {id: 'fixture', window: {usedPercent: 90}};
    assert.deepEqual(extraWindowsOf({usage: {extraRateWindows: [null, {}, extra]}}), [extra]);
    assert.deepEqual(extraWindowsOf({}), []);
});

test('pace includes tertiary and uses null for missing slots', () => {
    const tertiary = {willLastToReset: false};
    assert.equal(paceOf({pace: {tertiary}}, 2), tertiary);
    assert.equal(paceOf({pace: {tertiary}}, 0), null);
    assert.equal(paceOf({}, 2), null);
    assert.equal(paceOf({pace: {}}, 8), null);
});

test('reset seconds use the injected time and tolerate absent or invalid dates', () => {
    assert.equal(resetSecs({resetsAt: '2026-10-12T13:00:00Z'}, NOW), 3600);
    assert.equal(resetSecs({resetsAt: '2026-10-12T11:00:00Z'}, NOW), -3600);
    assert.equal(resetSecs({resetsAt: 'invalid'}, NOW), null);
    assert.equal(resetSecs({}, NOW), null);
    assert.equal(resetSecs(null, NOW), null);
});

test('long windows prefer duration and otherwise use the reset horizon', () => {
    assert.equal(isLongWindow({windowMinutes: 1440}, NOW), true);
    assert.equal(isLongWindow({windowMinutes: 300, resetsAt: '2026-10-15T12:00:00Z'}, NOW), false);
    assert.equal(isLongWindow({resetsAt: '2026-10-14T12:00:00Z'}, NOW), true);
    assert.equal(isLongWindow({resetsAt: '2026-10-13T12:00:00Z'}, NOW), false);
    assert.equal(isLongWindow({}, NOW), false);
});

test('window labels preserve the full duration ladder', () => {
    for (const [minutes, slot, expected] of [[null, 0, 'Session'], [null, 1, 'Weekly'],
        [null, 2, 'Monthly'], [null, 4, 'Window'], [40000, 2, 'Monthly'],
        [9000, 1, 'Weekly'], [2880, 1, '2-day'], [300, 0, 'Session (5h)'],
        [90, 1, '2h'], [30, 1, '30m']])
        assert.equal(windowLabel(minutes, slot), expected);
});

test('only the stale feed and claude-swap sources count as stale as served', () => {
    assert.equal(isStaleSource({provider: 'claude', source: 'statusline-stale'}), true);
    assert.equal(isStaleSource({provider: 'claude', source: 't3code-stale'}), true);
    assert.equal(isStaleSource({provider: 'claude', source: 'orca-stale'}), true);
    assert.equal(isStaleSource({provider: 'claude', source: 'orca-dev-stale'}), true);
    assert.equal(isStaleSource({provider: 'claude', source: 't3code'}), false);
    assert.equal(isStaleSource({provider: 'claude', source: 'oauth-stale'}), false);
    assert.equal(isStaleSource({provider: 'claude', source: 'claude-swap-stale'}), true);
    assert.equal(isStaleSource({provider: 'claude', source: 'claude-swap'}), false);
    assert.equal(isStaleSource({provider: 'claude', source: 'statusline'}), false);
    assert.equal(isStaleSource({provider: 'claude', source: 'oauth'}), false);
    assert.equal(isStaleSource({}), false);
    assert.equal(isStaleSource(null), false);
});

test('every feed source is labelled with the record it read, other sources are not', () => {
    assert.equal(isStatusLineSource({source: 'statusline'}), true);
    assert.equal(isStatusLineSource({source: 'statusline-stale'}), true);
    assert.equal(isStatusLineSource({source: 't3code'}), true);
    assert.equal(isStatusLineSource({source: 'orca-dev-stale'}), true);
    assert.equal(isStatusLineSource({source: 'oauth'}), false);
    assert.equal(isStatusLineSource({source: 'claude-swap-stale'}), false);
    assert.equal(isStatusLineSource({source: 'constructor'}), false);
    assert.equal(isStatusLineSource(null), false);
    assert.equal(feedBadge({source: 'statusline-stale'}), 'statusLine');
    assert.equal(feedBadge({source: 't3code'}), 'T3 Code');
    assert.equal(feedBadge({source: 'orca'}), 'Orca');
    assert.equal(feedBadge({source: 'orca-dev-stale'}), 'Orca dev');
    assert.equal(feedBadge({source: 'oauth'}), null);
});

test('pace splits the bar at the expected usage unless on track', () => {
    assert.deepEqual(paceSplitOf({stage: 'behind', expectedUsedPercent: 15, deltaPercent: 7}, 22),
        {at: 15, deficit: true});
    assert.deepEqual(paceSplitOf({stage: 'ahead', expectedUsedPercent: 35, deltaPercent: -25}, 10),
        {at: 35, deficit: false});
    // Older payloads without a delta fall back to comparing usage.
    assert.deepEqual(paceSplitOf({expectedUsedPercent: 15}, 22), {at: 15, deficit: true});
    assert.equal(paceSplitOf({stage: 'onTrack', expectedUsedPercent: 40, deltaPercent: 0}, 40), null);
    assert.equal(paceSplitOf({summary: '7% in deficit'}, 22), null);
    assert.equal(paceSplitOf({expectedUsedPercent: 0}, 5), null);
    assert.equal(paceSplitOf({expectedUsedPercent: 100}, 5), null);
    assert.equal(paceSplitOf(null, 5), null);
});

// Serve's Antigravity row: four named windows, and primary/secondary repeating the fullest of each family.
function antigravityRow() {
    const named = (id, title, usedPercent, windowMinutes) => ({
        id: `antigravity-quota-summary-${id}`, title,
        window: {usedPercent, windowMinutes, resetsAt: '2026-10-12T15:00:00Z'},
    });
    const extras = [
        named('gemini-5h', 'Gemini 5-hour', 10, 300),
        named('gemini-weekly', 'Gemini weekly', 40, 10080),
        named('3p-5h', 'Claude/GPT 5-hour', 70, 300),
        named('3p-weekly', 'Claude/GPT weekly', 30, 10080),
    ];
    return {provider: 'antigravity', usage: {primary: {...extras[1].window}, secondary: {...extras[2].window},
        extraRateWindows: extras}};
}

test('Antigravity\'s named windows replace the primary and secondary that repeat them', () => {
    const row = antigravityRow();
    const extras = row.usage.extraRateWindows;
    assert.deepEqual(windowsOf(row), []);
    assert.deepEqual(extraWindowsOf(row), extras);
    assert.deepEqual(quotaWindowsOf(row), extras.map(x => x.window));
    assert.equal(worstWindow(row), extras[2].window);
    assert.equal(worstPercent(row), 70);
    // Only the named windows are the row's own Quota, and only with a percent.
    extras[0].window.usedPercent = null;
    extras.push({id: 'gemini-3.1-pro-high', title: 'Gemini 3.1 Pro', window: {usedPercent: 5}});
    assert.deepEqual(quotaWindowsOf(row), extras.slice(1, 4).map(x => x.window));
});

test('an Antigravity window with unknown usage is left out', () => {
    const row = antigravityRow();
    const [unknown, ...known] = row.usage.extraRateWindows;
    unknown.usageKnown = false;
    unknown.window.usedPercent = 0;
    assert.deepEqual(extraWindowsOf(row), known);
    assert.deepEqual(unknownExtrasOf(row), [unknown]);
    assert.deepEqual(quotaWindowsOf(row), known.map(x => x.window));
    // With none known, the row has no Quota, rather than falling back to the slots.
    for (const x of known)
        x.usageKnown = false;
    assert.deepEqual(windowsOf(row), []);
    assert.deepEqual(quotaWindowsOf(row), []);
    assert.equal(worstPercent(row), null);
});

test('an Antigravity row without named windows keeps its standard slots', () => {
    const row = antigravityRow();
    const {primary, secondary} = row.usage;
    row.usage.extraRateWindows = [{id: 'gemini-3.1-pro-high', title: 'Gemini 3.1 Pro', window: {usedPercent: 5}}];
    assert.deepEqual(windowsOf(row), [{w: primary, slot: 0}, {w: secondary, slot: 1}]);
    assert.deepEqual(quotaWindowsOf(row), [primary, secondary]);
    delete row.usage.extraRateWindows;
    assert.deepEqual(windowsOf(row), [{w: primary, slot: 0}, {w: secondary, slot: 1}]);
});

test('Antigravity extras split by family, by id first and then by title', () => {
    const row = antigravityRow();
    const extras = row.usage.extraRateWindows;
    assert.deepEqual(antigravityOverviewExtras(row, true), extras.slice(0, 2));
    assert.deepEqual(antigravityOverviewExtras(row, false), extras.slice(2));
    const window = {usedPercent: 5};
    const byId = {id: 'GEMINI-3.1-pro-high', title: 'Pro', window};
    const thirdParty = {id: 'third-party-5h', title: 'Not Gemini', window};
    const byTitle = {title: 'Gemini Pro', window};
    const otherTitle = {id: 'claude-model', title: 'Claude', window};
    const bare = {window};
    row.usage.extraRateWindows = [byId, thirdParty, byTitle, otherTitle, bare];
    assert.deepEqual(antigravityOverviewExtras(row, true), [byId, byTitle]);
    assert.deepEqual(antigravityOverviewExtras(row, false), [thirdParty, otherTitle, bare]);
});

test('an All-tab reset text reads only the Antigravity family shown', () => {
    const row = antigravityRow();
    const windows = row.usage.extraRateWindows.map(x => x.window);
    assert.deepEqual(overviewResetWindows(row, true), windows.slice(0, 2));
    assert.deepEqual(overviewResetWindows(row, false), windows.slice(2));
    const {primary, secondary} = row.usage;
    row.usage.extraRateWindows = [];
    assert.deepEqual(overviewResetWindows(row, false), [primary, secondary]);
    assert.deepEqual(overviewResetWindows({provider: 'fixture', usage: {primary}}, false), [primary]);
});

test('other providers ignore usageKnown and Antigravity\'s id prefix', () => {
    const row = {...antigravityRow(), provider: 'fixture'};
    const {primary, secondary, extraRateWindows} = row.usage;
    extraRateWindows[0].usageKnown = false;
    assert.deepEqual(windowsOf(row), [{w: primary, slot: 0}, {w: secondary, slot: 1}]);
    assert.deepEqual(extraWindowsOf(row), extraRateWindows);
    assert.deepEqual(unknownExtrasOf(row), []);
    assert.deepEqual(quotaWindowsOf(row), [primary, secondary]);
});
