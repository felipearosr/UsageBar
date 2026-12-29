import test from 'node:test';
import assert from 'node:assert/strict';

import {
    buildCostDateRange,
    buildDailyCostRows,
    BAR_GAP,
    buildSummaryBarSegments,
    costChartMetricOptions,
    costRangeOptions,
    formatSummaryUSD,
    isPricedReport,
    LifetimeLookupCache,
    reconcileKeyed,
    RenderScheduler,
    moveProviderOrder,
    providerDisplayName,
    resolveProviderOrder,
    sameValues,
    selectCostChartProviders,
    sortProviderRows,
    SUMMARY_BAR_MIN_SEGMENT,
    summarizeCostRange,
    windowBarLayout,
} from '../usagebar@felipearosr.github.io/renderstate.js';

test('provider display order preserves configured entries and appends new providers', () => {
    assert.deepEqual(
        resolveProviderOrder(['claude', 'codex', 'gemini'], ['codex', 'claude']),
        ['codex', 'claude', 'gemini']);
    assert.deepEqual(
        resolveProviderOrder(
            ['claude', 'codex', 'gemini'],
            [],
            {claude: 'Claude', codex: 'Codex', gemini: 'Gemini'}),
        ['claude', 'codex', 'gemini']);
});

test('a provider is titled by the sent name, the generated one, or its id', () => {
    assert.equal(providerDisplayName('zai', {zai: 'My z.ai'}), 'My z.ai');
    assert.equal(providerDisplayName('aiand', {}), 'ai&');
    assert.equal(providerDisplayName('fictional', {}), 'Fictional');
});

test('alphabetical order uses the shown name of a provider missing from the names', () => {
    // "hyper" is titled "Charm Hyper", so it goes before Codex and not after it.
    assert.deepEqual(resolveProviderOrder(['codex', 'hyper'], [], {codex: 'Codex'}), ['hyper', 'codex']);
    assert.deepEqual(resolveProviderOrder(['hyper', 'fictional', 'codex'], ['codex'], {codex: 'Zed'}),
        ['hyper', 'fictional', 'codex']);
});

test('provider rows follow the saved order, unsaved providers last as they came', () => {
    const rows = ['gemini', 'claude', 'cursor', 'codex', 'gemini'].map((provider, index) => ({provider, index}));
    const before = structuredClone(rows);
    const indexes = options => sortProviderRows(rows, options).map(row => row.index);
    assert.deepEqual(indexes({providerOrder: ['codex', 'claude']}), [3, 1, 0, 2, 4]);
    assert.deepEqual(indexes({providerOrder: []}), [0, 1, 2, 3, 4]);
    assert.deepEqual(rows, before);
    assert.notEqual(sortProviderRows(rows, {}), rows);
    assert.equal(sortProviderRows(rows, {})[0], rows[0]);
});

test('alphabetical provider rows ignore the saved order', () => {
    const rows = [{provider: 'gemini'}, {provider: 'codex'}, {provider: 'claude'}];
    assert.deepEqual(
        sortProviderRows(rows, {
            providerOrder: ['gemini', 'codex', 'claude'],
            sortAlphabetical: true,
            names: {claude: 'Zed'},
        }).map(row => row.provider),
        ['codex', 'gemini', 'claude']);
});

test('provider display order moves only within its bounds', () => {
    assert.deepEqual(moveProviderOrder(['claude', 'codex', 'gemini'], 'codex', -1),
        ['codex', 'claude', 'gemini']);
    assert.deepEqual(moveProviderOrder(['claude', 'codex'], 'claude', -1),
        ['claude', 'codex']);
});

test('cost chart uses at most four eligible providers', () => {
    const providers = [
        {provider: 'claude', cost: 50},
        {provider: 'codex', cost: 40},
        {provider: 'opencode', cost: 30},
        {provider: 'gemini', cost: 20},
        {provider: 'cursor', cost: 10},
        {provider: 'amp', cost: 5},
    ];

    assert.deepEqual(
        selectCostChartProviders(providers, ['codex']).map(provider => provider.provider),
        ['claude', 'opencode', 'gemini', 'cursor']);
    assert.deepEqual(selectCostChartProviders(providers, [], 2), providers.slice(0, 2));
});

test('cost chart metric control selects matching series and title', () => {
    assert.deepEqual(costChartMetricOptions('tokens'), [
        {
            metric: 'cost',
            label: 'COST',
            title: 'Daily cost',
            seriesKey: 'series',
            edge: 'left',
            selected: false,
        },
        {
            metric: 'tokens',
            label: 'TOKENS',
            title: 'Daily tokens',
            seriesKey: 'tokenSeries',
            edge: 'right',
            selected: true,
        },
    ]);
});

test('cost range control exposes all tabs and selects thirty days by default', () => {
    assert.deepEqual(costRangeOptions(30), [
        {days: 1, label: 'TODAY', edge: 'left', selected: false},
        {days: 7, label: '7 DAYS', edge: null, selected: false},
        {days: 30, label: '30 DAYS', edge: null, selected: true},
        {days: 90, label: '90 DAYS', edge: 'right', selected: false},
    ]);
});

test('cost date ranges end today and include the requested number of local days', () => {
    const today = new Date(2026, 8, 12, 12);
    assert.deepEqual(buildCostDateRange(1, today), ['2026-09-12']);
    assert.deepEqual(buildCostDateRange(7, today), [
        '2026-09-06',
        '2026-09-07',
        '2026-09-08',
        '2026-09-09',
        '2026-09-10',
        '2026-09-11',
        '2026-09-12',
    ]);
});

test('cost range totals include only selected dates', () => {
    const summary = summarizeCostRange([
        {date: '2026-09-05', totalCost: 20, totalTokens: 200},
        {date: '2026-09-11', totalCost: 7, totalTokens: 70, cacheReadTokens: 30},
        {date: '2026-09-12', totalCost: 3, totalTokens: 30, cacheReadTokens: 10},
    ], ['2026-09-11', '2026-09-12']);

    assert.deepEqual(summary.daily.map(day => day.date), ['2026-09-11', '2026-09-12']);
    assert.equal(summary.cost, 10);
    assert.equal(summary.tokens, 100);
    assert.equal(summary.cached, 40);
});

test('spend summary omits cents from values of at least ten dollars', () => {
    assert.equal(formatSummaryUSD(9.99), '$9.99');
    assert.equal(formatSummaryUSD(10), '$10');
    assert.equal(formatSummaryUSD(8936.45), '$8,936');
});

test('spend summary bar reserves gaps between rounded provider pieces', () => {
    assert.deepEqual(buildSummaryBarSegments([
        {cost: 30},
        {cost: 20},
        {cost: 0},
    ], 50, 103), [
        {width: 60, radius: '2px'},
        {width: 40, radius: '2px'},
    ]);
    assert.deepEqual(buildSummaryBarSegments([{cost: 10}], 10, 101), [
        {width: 101, radius: '2px'},
    ]);
});

test('spend summary bar keeps a tiny provider share visible', () => {
    // $17 of $9,854 is under 0.2% of the bar; it still gets the minimum piece.
    const [claude, codex] = buildSummaryBarSegments([{cost: 9837}, {cost: 17}], 9854, 403);
    assert.equal(codex.width, SUMMARY_BAR_MIN_SEGMENT);
    assert.equal(claude.width + codex.width, 403 - BAR_GAP);
    // The tiny share can sit first too.
    const [small, big] = buildSummaryBarSegments([{cost: 1}, {cost: 999}], 1000, 403);
    assert.equal(small.width, SUMMARY_BAR_MIN_SEGMENT);
    assert.equal(big.width, 400 - SUMMARY_BAR_MIN_SEGMENT);
    // A bar too narrow for the minimum shares what it has.
    assert.deepEqual(buildSummaryBarSegments([{cost: 1}, {cost: 1}], 2, 9).map(s => s.width), [3, 3]);
});

test('window bar is one track without a pace split', () => {
    assert.deepEqual(windowBarLayout(400, 22, null), [{x: 0, width: 400, fill: 88, pastPace: false}]);
    // An empty window still shows a sliver of fill, as before.
    assert.deepEqual(windowBarLayout(400, 0, null), [{x: 0, width: 400, fill: 3, pastPace: false}]);
    assert.deepEqual(windowBarLayout(400, null, null), [{x: 0, width: 400, fill: 3, pastPace: false}]);
});

test('window bar splits at the pace point with a gap', () => {
    // Under pace: usage 10%, expected 35% — the fill stays in the first piece.
    assert.deepEqual(windowBarLayout(400, 10, {at: 35, pastPace: false}), [
        {x: 0, width: 139, fill: 40, pastPace: false},
        {x: 142, width: 258, fill: 0, pastPace: true},
    ]);
    const [first, second] = windowBarLayout(400, 22, {at: 15, deficit: true});
    // Over pace: the first piece is full and the overshoot fills the second.
    assert.equal(first.fill, first.width);
    assert.equal(second.x - first.width, BAR_GAP);
    assert.equal(second.fill, 88 - second.x);
    // A deficit of a single point still shows.
    assert.ok(windowBarLayout(400, 16, {at: 15, deficit: true})[1].fill >= 2);
});

test('daily cost rows combine providers, omit idle dates, and sort newest first', () => {
    const rows = buildDailyCostRows(
        ['2026-09-10', '2026-09-11', '2026-09-12'],
        [
            {series: [10, 0, 4.5], tokenSeries: [100, 0, 45]},
            {series: [20, 2.5, 0], tokenSeries: [200, 25, 0]},
        ]);

    assert.deepEqual(rows, [
        {date: '2026-09-12', costs: [4.5, 0], totalCost: 4.5, totalTokens: 45},
        {date: '2026-09-11', costs: [0, 2.5], totalCost: 2.5, totalTokens: 25},
        {date: '2026-09-10', costs: [10, 20], totalCost: 30, totalTokens: 300},
    ]);
});

test('daily cost rows retain token-only days', () => {
    const rows = buildDailyCostRows(
        ['2026-09-11', '2026-09-12'],
        [{series: [0, 0], tokenSeries: [0, 42]}]);

    assert.deepEqual(rows, [
        {date: '2026-09-12', costs: [0], totalCost: 0, totalTokens: 42},
    ]);
});

test('RenderScheduler coalesces a burst and can be cancelled', () => {
    const queued = [];
    const cancelled = [];
    let renders = 0;
    const scheduler = new RenderScheduler(
        callback => {
            queued.push(callback);
            return queued.length;
        },
        id => cancelled.push(id),
        () => renders++
    );

    assert.equal(scheduler.request(), true);
    assert.equal(scheduler.request(), false);
    assert.equal(scheduler.pending, true);
    assert.equal(queued.length, 1);
    queued.shift()();
    assert.equal(renders, 1);
    assert.equal(scheduler.pending, false);

    assert.equal(scheduler.request(), true);
    assert.equal(scheduler.cancel(), true);
    assert.deepEqual(cancelled, [1]);
    assert.equal(scheduler.pending, false);
    assert.equal(scheduler.cancel(), false);
});

test('render keys are the same only when every value is identical', () => {
    const answer = {cost: 1};
    assert.equal(sameValues([], []), true);
    assert.equal(sameValues([1, 'a', null, NaN, answer], [1, 'a', null, NaN, answer]), true);
    assert.equal(sameValues([answer], [{cost: 1}]), false);
    assert.equal(sameValues([1, 2], [2, 1]), false);
    assert.equal(sameValues([1], [1, undefined]), false);
    assert.equal(sameValues([null], [undefined]), false);
});

test('a render key that is not an array never matches', () => {
    assert.equal(sameValues(null, []), false);
    assert.equal(sameValues([], undefined), false);
    assert.equal(sameValues(null, null), false);
    assert.equal(sameValues('ab', 'ab'), false);
});

test('a report is priced by either cost field, and a zero cost is priced', () => {
    assert.equal(isPricedReport({last30DaysCostUSD: 3}), true);
    assert.equal(isPricedReport({totals: {totalCost: 3}}), true);
    assert.equal(isPricedReport({last30DaysCostUSD: null, totals: {totalCost: 3}}), true);
    assert.equal(isPricedReport({last30DaysCostUSD: 0}), true);
    assert.equal(isPricedReport({totals: {totalCost: 0}}), true);
});

test('a report with a null or missing cost is not priced', () => {
    assert.equal(isPricedReport({last30DaysCostUSD: null, totals: {totalCost: null}}), false);
    assert.equal(isPricedReport({totals: {totalTokens: 100}}), false);
    assert.equal(isPricedReport({}), false);
    assert.equal(isPricedReport(null), false);
    assert.equal(isPricedReport(undefined), false);
});

test('keyed state seam reuses value/countdown actors across updates and handles order', () => {
    let builds = 0;
    const removed = [];
    const make = item => ({
        id: item.id,
        builds: ++builds,
        updates: [],
        valueActor: {text: item.value},
        countdownActor: {text: `reset-${item.value}`},
    });
    const update = (state, item) => {
        state.updates.push(item.value);
        state.valueActor.text = item.value;
        state.countdownActor.text = `reset-${item.value}`;
    };
    const drop = state => removed.push(state.id);
    let views = new Map();

    views = reconcileKeyed(views, [
        {id: 'codex', value: 10},
        {id: 'claude', value: 20},
    ], item => item.id, make, update, drop);
    const codex = views.get('codex');
    const claude = views.get('claude');
    const codexValueActor = codex.valueActor;
    const codexCountdownActor = codex.countdownActor;

    views = reconcileKeyed(views, [
        {id: 'claude', value: 21},
        {id: 'codex', value: 11},
        {id: 'gemini', value: 30},
    ], item => item.id, make, update, drop);
    assert.equal(builds, 3);
    assert.equal(views.get('codex'), codex);
    assert.equal(views.get('claude'), claude);
    assert.equal(views.get('codex').valueActor, codexValueActor);
    assert.equal(views.get('codex').countdownActor, codexCountdownActor);
    assert.equal(views.get('codex').valueActor.text, 11);
    assert.equal(views.get('codex').countdownActor.text, 'reset-11');
    assert.deepEqual([...views.keys()], ['claude', 'codex', 'gemini']);

    views = reconcileKeyed(views, [{id: 'gemini', value: 31}], item => item.id,
        make, update, drop);
    assert.deepEqual(removed.sort(), ['claude', 'codex']);
    assert.deepEqual(views.get('gemini').updates, [30, 31]);
});

test('keyed state seam leaves warm reopen at zero builds and invalidates shape changes', () => {
    let builds = 0;
    let views = new Map();
    const create = item => ({provider: item.provider, shape: item.shape, actor: {}, builds: ++builds});
    const update = (state, item) => {
        if (state.shape !== item.shape)
            return create(item);
        state.value = item.value;
    };
    const remove = () => {};
    const render = items => {
        views = reconcileKeyed(views, items, item => item.provider,
            create, update, remove);
    };
    render([{provider: 'codex', shape: 'bars', value: 10},
        {provider: 'claude', shape: 'bars', value: 20}]);
    const codexActor = views.get('codex').actor;
    assert.equal(builds, 2);

    // The same provider set on a warm reopen only updates values.
    render([{provider: 'codex', shape: 'bars', value: 11},
        {provider: 'claude', shape: 'bars', value: 21}]);
    assert.equal(builds, 2);
    assert.equal(views.get('codex').actor, codexActor);

    // A display setting that changes the row shape replaces only that row.
    render([{provider: 'codex', shape: 'bars-with-extras', value: 12},
        {provider: 'claude', shape: 'bars', value: 22}]);
    assert.equal(builds, 3);
    assert.notEqual(views.get('codex').actor, codexActor);
});

test('LifetimeLookupCache caches both existing and missing icons', () => {
    let lookups = 0;
    const cache = new LifetimeLookupCache(name => {
        lookups++;
        return name === 'codex' ? {name} : null;
    });
    assert.deepEqual(cache.get('codex'), {name: 'codex'});
    assert.equal(cache.get('codex'), cache.get('codex'));
    assert.equal(cache.get('missing'), null);
    assert.equal(cache.get('missing'), null);
    assert.equal(lookups, 2);
});
