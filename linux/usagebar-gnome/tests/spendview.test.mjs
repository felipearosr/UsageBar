import test from 'node:test';
import assert from 'node:assert/strict';

import {
    chartPoints,
    costKpis,
    costOverview,
    fmtTokens,
    fmtUSD,
    SpendView,
    TREND_CHART_DAYS,
    trendView,
} from '../usagebar@felipearosr.github.io/spendview.js';

const TODAY = '2026-03-02';

// Three days to 2026-03-02. Costs are binary fractions, so sums are exact.
function claudeReport() {
    return {
        provider: 'claude',
        last30DaysCostUSD: 6.5,
        daily: [
            {
                date: '2026-02-28', totalCost: 2, totalTokens: 1000,
                inputTokens: 100, cacheReadTokens: 700, cacheCreationTokens: 150, outputTokens: 50,
                modelBreakdowns: [{modelName: 'claude-sonnet-4-5', cost: 2, totalTokens: 1000}],
            },
            {
                date: '2026-03-02', totalCost: 4.5, totalTokens: 3000,
                inputTokens: 200, cacheReadTokens: 2500, cacheCreationTokens: 200, outputTokens: 100,
                modelBreakdowns: [
                    {modelName: 'claude-sonnet-4-5', cost: 0.5, totalTokens: 500},
                    {modelName: 'claude-opus-4-5', cost: 4, totalTokens: 2500},
                ],
            },
        ],
    };
}

function codexReport() {
    return {
        provider: 'codex',
        totals: {totalCost: 8.25},
        daily: [
            {
                date: '2026-03-01', totalCost: 8, totalTokens: 5000,
                inputTokens: 4000, cacheReadTokens: 3000, outputTokens: 1000,
                modelBreakdowns: [{modelName: 'gpt-5', cost: 8, totalTokens: 5000}],
            },
            {
                date: '2026-03-02', totalCost: 0.25, totalTokens: 400,
                inputTokens: 300, cacheReadTokens: 100, outputTokens: 100,
                modelBreakdowns: [{modelName: 'gpt-5', cost: 0.25, totalTokens: 400}],
            },
        ],
    };
}

test('token counts are shortened at each thousand and stay null when missing', () => {
    assert.equal(fmtTokens(null), null);
    assert.equal(fmtTokens(undefined), null);
    assert.equal(fmtTokens(0), '0');
    assert.equal(fmtTokens(999), '999');
    assert.equal(fmtTokens(1000), '1.0K');
    assert.equal(fmtTokens(2500000), '2.5M');
    assert.equal(fmtTokens(1250000000), '1.3B');
});

test('dollar amounts show cents under ten dollars and stay null when missing', () => {
    assert.equal(fmtUSD(null), null);
    assert.equal(fmtUSD(undefined), null);
    assert.equal(fmtUSD(0), '$0.00');
    assert.equal(fmtUSD(9.5), '$9.50');
    assert.equal(fmtUSD(1234.9), '$1,234');
});

test('the overview adds up several providers and orders them by cost', () => {
    const overview = costOverview([claudeReport(), codexReport()], TODAY, 3);
    assert.deepEqual(overview, {
        dates: ['2026-02-28', '2026-03-01', '2026-03-02'],
        providers: [
            {
                provider: 'codex', color: '#49a3b0', cost: 8.25, tokens: 5400,
                cached: 3100, uncached: 1200, writes: 0, output: 1100,
                series: [0, 8, 0.25], tokenSeries: [0, 5000, 400],
            },
            {
                provider: 'claude', color: '#cc7c5e', cost: 6.5, tokens: 4000,
                cached: 3200, uncached: 300, writes: 350, output: 150,
                series: [2, 0, 4.5], tokenSeries: [1000, 0, 3000],
            },
        ],
        cost: 14.75,
        tokens: 9400,
        cached: 6300,
        uncached: 1500,
        writes: 350,
        output: 1250,
        activeDays: 3,
        models: [
            {name: 'gpt-5', provider: 'codex', cost: 8.25, tokens: 5400},
            {name: 'claude-opus-4-5', provider: 'claude', cost: 4, tokens: 2500},
            {name: 'claude-sonnet-4-5', provider: 'claude', cost: 2.5, tokens: 1500},
        ],
        dailyRows: [
            {date: '2026-03-02', costs: [0.25, 4.5], totalCost: 4.75, totalTokens: 3400},
            {date: '2026-03-01', costs: [8, 0], totalCost: 8, totalTokens: 5000},
            {date: '2026-02-28', costs: [0, 2], totalCost: 2, totalTokens: 1000},
        ],
    });
});

test('the overview leaves out an unpriced provider', () => {
    const unpriced = {
        provider: 'openrouter',
        totals: {totalTokens: 700},
        daily: [{
            date: '2026-03-01', totalTokens: 700,
            modelBreakdowns: [{modelName: 'gpt-5-mini', totalTokens: 700}],
        }],
    };
    const overview = costOverview([unpriced, claudeReport(), null], TODAY, 3);
    assert.deepEqual(overview.providers.map(p => p.provider), ['claude']);
    assert.equal(overview.tokens, 4000);
    assert.equal(overview.activeDays, 2);
    assert.deepEqual(overview.models.map(m => m.name), ['claude-opus-4-5', 'claude-sonnet-4-5']);
});

test('the overview gives a provider without a color the neutral one', () => {
    const overview = costOverview([{provider: 'fictional', last30DaysCostUSD: 0}], TODAY, 1);
    assert.equal(overview.providers[0].color, '#9a9996');
    assert.deepEqual(overview.providers[0].series, [0]);
});

test('a range longer than the history is filled with zeros', () => {
    const overview = costOverview([claudeReport()], TODAY, 7);
    assert.deepEqual(overview.dates, [
        '2026-02-24', '2026-02-25', '2026-02-26', '2026-02-27', '2026-02-28', '2026-03-01', '2026-03-02',
    ]);
    assert.deepEqual(overview.providers[0].series, [0, 0, 0, 0, 2, 0, 4.5]);
    assert.deepEqual(overview.providers[0].tokenSeries, [0, 0, 0, 0, 1000, 0, 3000]);
    assert.equal(overview.cost, 6.5);
});

test('the overview covers thirty days unless told otherwise', () => {
    const {dates} = costOverview([claudeReport()], TODAY);
    assert.equal(dates.length, 30);
    assert.equal(dates[0], '2026-02-01');
    assert.equal(dates[29], '2026-03-02');
});

test('days without Spend are neither active nor listed', () => {
    const report = {
        provider: 'claude',
        last30DaysCostUSD: 1,
        daily: [
            {date: '2026-02-28', totalCost: 1, totalTokens: 10},
            {date: '2026-03-01', totalCost: 0, totalTokens: 0},
            {date: '2026-03-02', totalCost: null, totalTokens: null},
        ],
    };
    const overview = costOverview([report], TODAY, 3);
    assert.equal(overview.activeDays, 1);
    assert.deepEqual(overview.providers[0].series, [1, 0, 0]);
    assert.deepEqual(overview.dailyRows, [
        {date: '2026-02-28', costs: [1], totalCost: 1, totalTokens: 10},
    ]);
});

test('days outside the range are not counted', () => {
    const overview = costOverview([claudeReport()], TODAY, 2);
    assert.deepEqual(overview.dates, ['2026-03-01', '2026-03-02']);
    assert.equal(overview.cost, 4.5);
    assert.equal(overview.tokens, 3000);
    assert.equal(overview.cached, 2500);
    assert.equal(overview.uncached, 200);
    assert.equal(overview.activeDays, 1);
    assert.deepEqual(overview.models, [
        {name: 'claude-opus-4-5', provider: 'claude', cost: 4, tokens: 2500},
        {name: 'claude-sonnet-4-5', provider: 'claude', cost: 0.5, tokens: 500},
    ]);

    // A day after `today` is outside the range as well.
    const earlier = costOverview([claudeReport()], '2026-03-01', 2);
    assert.equal(earlier.cost, 2);
});

test('cached input is part of the input for codex only', () => {
    const day = {date: TODAY, totalCost: 1, totalTokens: 100, inputTokens: 80, cacheReadTokens: 60};
    const report = provider => ({provider, last30DaysCostUSD: 1, daily: [day]});
    const uncached = provider => costOverview([report(provider)], TODAY, 1).uncached;
    assert.equal(uncached('codex'), 20);
    assert.equal(uncached('claude'), 80);
    assert.equal(uncached('openrouter'), 80);
});

test('uncached codex input never goes below zero', () => {
    const overview = costOverview([{
        provider: 'codex',
        last30DaysCostUSD: 1,
        daily: [{date: TODAY, totalCost: 1, totalTokens: 100, inputTokens: 40, cacheReadTokens: 60}],
    }], TODAY, 1);
    assert.equal(overview.uncached, 0);
    assert.equal(overview.cached, 60);
});

test('models are merged by name across days and providers, by cost and then tokens', () => {
    const overview = costOverview([
        {
            provider: 'codex',
            last30DaysCostUSD: 3,
            daily: [
                {date: '2026-03-01', modelBreakdowns: [
                    {modelName: 'gpt-5', cost: 1, totalTokens: 100},
                    {modelName: 'gpt-5-mini', cost: 0.5, totalTokens: 10},
                ]},
                {date: '2026-03-02', modelBreakdowns: [
                    {modelName: 'gpt-5', cost: 1, totalTokens: 200},
                    {modelName: null, cost: 9, totalTokens: 900},
                    {modelName: '', cost: 9, totalTokens: 900},
                    {cost: 9, totalTokens: 900},
                ]},
            ],
        },
        {
            provider: 'openrouter',
            last30DaysCostUSD: 2,
            daily: [{date: '2026-03-02', modelBreakdowns: [
                {modelName: 'gpt-5', cost: 0.5, totalTokens: 50},
                {modelName: 'claude-sonnet-4-5', cost: 0.5, totalTokens: 20},
                {modelName: 'claude-haiku-4-5'},
            ]}],
        },
    ], TODAY, 2);
    assert.deepEqual(overview.models, [
        {name: 'gpt-5', provider: 'codex', cost: 2.5, tokens: 350},
        {name: 'claude-sonnet-4-5', provider: 'openrouter', cost: 0.5, tokens: 20},
        {name: 'gpt-5-mini', provider: 'codex', cost: 0.5, tokens: 10},
        {name: 'claude-haiku-4-5', provider: 'openrouter', cost: 0, tokens: 0},
    ]);
});

test('an active day shared by two providers counts once', () => {
    const report = provider => ({
        provider,
        last30DaysCostUSD: 1,
        daily: [{date: TODAY, totalCost: 1, totalTokens: 10}],
    });
    assert.equal(costOverview([report('claude'), report('codex')], TODAY, 3).activeDays, 1);
});

test('there is no overview without a priced report', () => {
    assert.equal(costOverview([{provider: 'openrouter', totals: {totalTokens: 5}, daily: []}], TODAY), null);
    assert.equal(costOverview([], TODAY), null);
    assert.equal(costOverview(null, TODAY), null);
    assert.equal(costOverview(undefined, TODAY), null);
});

test('the KPIs show the entry of today, the totals and the latest tokens', () => {
    assert.deepEqual(costKpis({
        last30DaysCostUSD: 123.9,
        last30DaysTokens: 4500000,
        daily: [
            {date: '2026-03-01', totalCost: 3, totalTokens: 900},
            {date: '2026-03-02', totalCost: 4.5, totalTokens: 1500},
        ],
    }, TODAY), [
        {title: 'Today', value: '$4.50'},
        {title: 'Last 30 days Cost', value: '$123'},
        {title: 'Last 30 days tokens', value: '4.5M'},
        {title: 'Latest tokens', value: '1.5K'},
    ]);
});

test('without an entry for today the KPIs still show the latest tokens', () => {
    const kpis = costKpis({
        last30DaysCostUSD: 3,
        last30DaysTokens: 900,
        daily: [{date: '2026-03-01', totalCost: 3, totalTokens: 900}],
    }, TODAY);
    assert.deepEqual(kpis.map(k => k.value), ['—', '$3.00', '900', '900']);
});

test('without a price the KPIs show a dash for the costs', () => {
    const kpis = costKpis({
        totals: {totalTokens: 2000},
        daily: [{date: TODAY, totalTokens: 2000}],
    }, TODAY);
    assert.deepEqual(kpis.map(k => k.value), ['—', '—', '2.0K', '2.0K']);
});

test('the KPIs prefer the thirty-day values over the totals', () => {
    const totals = {totalCost: 7, totalTokens: 70};
    const values = report => costKpis(report, TODAY).map(k => k.value);
    assert.deepEqual(values({last30DaysCostUSD: 5, last30DaysTokens: 50, totals}), ['—', '$5.00', '50', '—']);
    assert.deepEqual(values({last30DaysCostUSD: 0, last30DaysTokens: 0, totals}), ['—', '$0.00', '0', '—']);
    assert.deepEqual(values({totals}), ['—', '$7.00', '70', '—']);
});

test('the KPI titles carry the history length', () => {
    assert.deepEqual(costKpis({historyDays: 90, daily: []}, TODAY), [
        {title: 'Today', value: '—'},
        {title: 'Last 90 days Cost', value: '—'},
        {title: 'Last 90 days tokens', value: '—'},
        {title: 'Latest tokens', value: '—'},
    ]);
});

test('there are no KPIs without a report', () => {
    assert.equal(costKpis(null, TODAY), null);
    assert.equal(costKpis(undefined, TODAY), null);
});

test('the daily series crosses a month boundary and ends today', () => {
    const report = {daily: [
        {date: '2026-02-28', totalCost: 2, totalTokens: 20},
        {date: '2026-03-02', totalCost: 3, totalTokens: 30},
    ]};
    assert.deepEqual(chartPoints(report, TODAY, 4), [
        {value: 0, date: '2026-02-27', cost: null, tokens: null, models: []},
        {value: 2, date: '2026-02-28', cost: 2, tokens: 20, models: []},
        {value: 0, date: '2026-03-01', cost: null, tokens: null, models: []},
        {value: 3, date: '2026-03-02', cost: 3, tokens: 30, models: []},
    ]);
});

test('the daily series includes the leap day', () => {
    const report = {daily: [{date: '2028-02-29', totalCost: 1, totalTokens: 10}]};
    const points = chartPoints(report, '2028-03-01', 3);
    assert.deepEqual(points.map(p => p.date), ['2028-02-28', '2028-02-29', '2028-03-01']);
    assert.deepEqual(points.map(p => p.value), [0, 1, 0]);
});

test('the daily series is in tokens when no day has a price', () => {
    const report = {daily: [
        {date: '2026-02-28', totalTokens: 10},
        {date: '2026-03-02', totalCost: null, totalTokens: 30},
    ]};
    assert.deepEqual(chartPoints(report, TODAY, 3), [
        {value: 10, date: '2026-02-28', cost: null, tokens: 10, models: []},
        {value: 0, date: '2026-03-01', cost: null, tokens: null, models: []},
        {value: 30, date: '2026-03-02', cost: null, tokens: 30, models: []},
    ]);
});

test('one priced day puts the whole daily series in dollars', () => {
    const report = {daily: [
        {date: '2026-03-01', totalTokens: 10},
        {date: '2026-03-02', totalCost: 3, totalTokens: 30},
    ]};
    assert.deepEqual(chartPoints(report, TODAY, 2).map(p => p.value), [0, 3]);
});

test('the daily series is as long as the shorter of its limit and the history', () => {
    const dates = (historyDays, limit) => chartPoints(
        {historyDays, daily: [{date: TODAY, totalCost: 1}]}, TODAY, limit).map(p => p.date);
    assert.equal(TREND_CHART_DAYS, 30);
    assert.equal(dates(undefined, undefined).length, 30);
    assert.equal(dates(90, undefined).length, 30);
    assert.equal(dates(90, 60).length, 60);
    assert.deepEqual(dates(90, 2), ['2026-03-01', '2026-03-02']);
    assert.deepEqual(dates(3, undefined), ['2026-02-28', '2026-03-01', '2026-03-02']);
});

test('model slices are sorted by cost, without the zero and nameless ones', () => {
    const report = {daily: [{date: TODAY, totalCost: 6, totalTokens: 600, modelBreakdowns: [
        {modelName: 'claude-haiku-4-5', cost: 1, totalTokens: 500},
        {modelName: 'claude-sonnet-4-5', cost: 5, totalTokens: 100},
        {modelName: 'claude-opus-4-5', cost: 0, totalTokens: 50},
        {modelName: 'gpt-5', totalTokens: 50},
        {modelName: null, cost: 2, totalTokens: 50},
        {modelName: '', cost: 2, totalTokens: 50},
    ]}]};
    assert.deepEqual(chartPoints(report, TODAY, 1)[0].models, [
        ['claude-sonnet-4-5', 5],
        ['claude-haiku-4-5', 1],
    ]);
});

test('model slices are in tokens when the daily series is', () => {
    const report = {daily: [{date: TODAY, totalTokens: 600, modelBreakdowns: [
        {modelName: 'gpt-5-mini', totalTokens: 200},
        {modelName: 'gpt-5', totalTokens: 400},
        {modelName: 'claude-sonnet-4-5', totalTokens: 0},
        {modelName: 'claude-haiku-4-5'},
        {totalTokens: 50},
    ]}]};
    assert.deepEqual(chartPoints(report, TODAY, 1)[0].models, [['gpt-5', 400], ['gpt-5-mini', 200]]);
});

test('there is no daily series without history', () => {
    assert.equal(chartPoints(null, TODAY), null);
    assert.equal(chartPoints({}, TODAY), null);
    assert.equal(chartPoints({daily: []}, TODAY), null);
});

test('a history of zero days gives an empty daily series', () => {
    assert.deepEqual(chartPoints({historyDays: 0, daily: [{date: TODAY, totalCost: 1}]}, TODAY), []);
});

const COLORS = new Map([['claude-opus-4-5', '#111111'], ['claude-sonnet-4-5', '#222222']]);

test('the trend stacks the slices smallest first and lists the models largest first', () => {
    const points = chartPoints(claudeReport(), TODAY, 3);
    assert.deepEqual(trendView(points, COLORS, '#cc7c5e'), {
        bars: [
            {
                value: 2, tooltip: 'Feb 28\nsonnet-4-5 $2.00', color: '#cc7c5e',
                slices: [{color: '#222222', value: 2}],
            },
            {value: 0, tooltip: 'Mar 1 · no usage', color: '#cc7c5e', slices: []},
            {
                value: 4.5, tooltip: 'Mar 2\nopus-4-5 $4.00\nsonnet-4-5 $0.50', color: '#cc7c5e',
                slices: [{color: '#222222', value: 0.5}, {color: '#111111', value: 4}],
            },
        ],
        legend: [
            {name: 'opus-4-5', color: '#111111', value: '$4.00', pct: 4 / 6.5 * 100},
            {name: 'sonnet-4-5', color: '#222222', value: '$2.50', pct: 2.5 / 6.5 * 100},
        ],
    });
});

test('the trend is worded in tokens without a price', () => {
    const report = {daily: [{date: TODAY, totalTokens: 2000, modelBreakdowns: [
        {modelName: 'gpt-5', totalTokens: 1500}, {modelName: 'gpt-5-mini', totalTokens: 500},
    ]}]};
    const {bars, legend} = trendView(chartPoints(report, TODAY, 1), new Map());
    assert.equal(bars[0].tooltip, 'Mar 2\ngpt-5 1.5K\ngpt-5-mini 500');
    assert.deepEqual(legend.map(({value, pct}) => [value, pct]), [['1.5K tok', 75], ['500 tok', 25]]);
});

test('a model without a color takes the brand color in its bar, else the neutral one', () => {
    const points = chartPoints(codexReport(), TODAY, 1);
    const colorsWith = brand => {
        const {bars: [bar], legend: [entry]} = trendView(points, new Map(), brand);
        return [bar.color, bar.slices[0].color, entry.color];
    };
    assert.deepEqual(colorsWith('#49a3b0'), ['#49a3b0', '#49a3b0', '#9a9996']);
    assert.deepEqual(colorsWith(undefined), [null, '#9a9996', '#9a9996']);
});

test('the trend has no legend without a model split, and leaves out zero slices', () => {
    const point = {value: 1, date: TODAY, cost: 1, tokens: 10};
    assert.equal(trendView([{...point, models: []}], COLORS).legend, null);
    assert.deepEqual(trendView([], COLORS), {bars: [], legend: null});
    const zero = trendView([{...point, models: [['claude-opus-4-5', 0]]}], COLORS);
    assert.deepEqual(zero.bars[0].slices, []);
    assert.equal(zero.legend[0].pct, 0);
});

// ---------- SpendView ----------

const NOW = Date.parse('2026-03-02T12:30:00Z');
const LAPTOP = 'laptopAAAAAAAAAAAAAAAA'; // this Machine
const DESK = 'deskAAAAAAAAAAAAAAAAAA';

function syncedDay(provider, totalCost, totalTokens) {
    return {
        provider, totalCost, totalTokens,
        modelBreakdowns: [{modelName: `${provider}-model`, cost: totalCost, totalTokens}],
    };
}

function modelSpend(provider, costUSD, totalTokens) {
    return {
        provider, model: `${provider}-model`,
        spend: {costUSD, costIncomplete: false, totalTokens, requests: 3},
    };
}

// laptop's synced copy of claude is older than claudeReport(): $5, not $6.50.
// desk has synced days for claude and codex, and gemini in its 30-day split only.
function syncPayload(overrides = {}) {
    return {
        paired: true,
        refreshedAt: '2026-03-02T12:29:00Z',
        status: {
            machines: [
                {
                    machineId: LAPTOP, displayName: 'laptop', isThisMachine: true,
                    models: [modelSpend('claude', 5, 3500)],
                    daily: [{date: '2026-03-02', providers: [syncedDay('claude', 5, 3500)]}],
                    coverage: {from: '2025-12-01', to: '2026-03-02'},
                },
                {
                    machineId: DESK, displayName: 'desk', isThisMachine: false,
                    models: [modelSpend('claude', 0.5, 50), modelSpend('codex', 1, 100), modelSpend('gemini', 2, 1500)],
                    daily: [
                        {date: '2026-03-01', providers: [syncedDay('codex', 1, 100)]},
                        {date: '2026-03-02', providers: [syncedDay('claude', 0.5, 50)]},
                    ],
                    coverage: {from: '2026-02-20', to: '2026-03-02'},
                },
            ],
        },
        ...overrides,
    };
}

// The same payload after desk left the Sync Group.
function withoutDesk() {
    const payload = syncPayload();
    payload.status.machines.pop();
    return payload;
}

function spendView({reports = [claudeReport()], payload = syncPayload(), picked = 'all'} = {}) {
    const clock = {today: TODAY, now: NOW};
    const view = new SpendView({today: () => clock.today, now: () => clock.now});
    view.setReports(reports);
    view.setSync(payload, null);
    view.pick(picked);
    return {view, clock};
}

const QUESTIONS = {
    overview: view => view.overview(30),
    localOverview: view => view.localOverview(30),
    provider: view => view.provider('claude'),
    notice: view => view.notice(30),
};

const costs = overview => overview.providers.map(p => [p.provider, p.cost]);

test('All Machines counts this Machine once, from its own reports', () => {
    const {view} = spendView();
    assert.equal(view.scope, 'all');
    assert.equal(view.label, 'all Machines');
    // $6.50 here and desk's $0.50 and $1; laptop's synced $5 is skipped.
    assert.equal(view.overview(30).cost, 8);
    assert.deepEqual(costs(view.overview(30)), [['claude', 7], ['codex', 1]]);
    const {report, kpis, note} = view.provider('claude');
    assert.equal(report.last30DaysCostUSD, 7);
    assert.equal(report.historyDays, 90);
    assert.deepEqual(kpis.map(k => k.value), ['$5.00', '$7.00', '4.0K', '3.0K']);
    assert.equal(note, null);
});

test('one Machine alone shows only its synced Spend', () => {
    const {view} = spendView({picked: DESK});
    assert.equal(view.scope, DESK);
    assert.equal(view.label, 'desk');
    assert.equal(view.overview(30).cost, 1.5);
    assert.deepEqual(costs(view.overview(30)), [['codex', 1], ['claude', 0.5]]);
    const {report, kpis, note} = view.provider('claude');
    assert.equal(report.last30DaysCostUSD, 0.5);
    assert.deepEqual(kpis.map(k => k.value), ['$0.50', '$0.50', '50', '50']);
    assert.equal(note, 'desk · synced spend');
});

test('this Machine is its own reports, picked as this or by its id', () => {
    for (const picked of ['this', LAPTOP]) {
        const reports = [claudeReport()];
        const {view} = spendView({reports, picked});
        assert.equal(view.scope, 'this');
        assert.equal(view.label, 'laptop');
        assert.equal(view.overview(30).cost, 6.5);
        assert.equal(view.provider('claude').report, reports[0]);
        assert.equal(view.provider('claude').note, null);
    }
});

test('unpaired or before the first status read, Spend is this Machine without a label', () => {
    for (const payload of [null, {paired: false}, {paired: true, status: null}]) {
        for (const picked of ['all', DESK]) {
            const {view} = spendView({payload, picked});
            assert.equal(view.scope, 'this');
            assert.equal(view.label, null);
            assert.equal(view.overview(30).cost, 6.5);
            assert.equal(view.provider('claude').report.last30DaysCostUSD, 6.5);
            assert.equal(view.provider('claude').note, null);
        }
    }
});

test('a view that was told nothing has no Spend', () => {
    const view = new SpendView({today: () => TODAY});
    assert.equal(view.scope, 'this');
    assert.equal(view.overview(30), null);
    assert.deepEqual(view.provider('claude'), {report: null, kpis: null, note: null});
    view.setReports(null);
    assert.equal(view.localOverview(30), null);
});

test('a picked Machine that leaves changes every answer together', () => {
    const {view} = spendView({picked: DESK});
    assert.equal(view.scope, DESK);
    assert.equal(view.label, 'desk');
    assert.equal(view.overview(30).cost, 1.5);
    assert.equal(view.provider('claude').report.last30DaysCostUSD, 0.5);
    assert.equal(view.provider('claude').note, 'desk · synced spend');

    view.setSync(withoutDesk(), null);
    assert.equal(view.provider('claude').note, null);
    assert.equal(view.provider('claude').report.last30DaysCostUSD, 6.5);
    assert.equal(view.overview(30).cost, 6.5);
    assert.equal(view.label, 'all Machines');
    assert.equal(view.scope, 'all');

    // It fell back for good: the Machine coming back isn't picked again.
    view.setSync(syncPayload(), null);
    assert.equal(view.scope, 'all');
});

test('picking a Machine that already left gives All Machines', () => {
    const {view} = spendView({payload: withoutDesk(), picked: DESK});
    assert.equal(view.scope, 'all');
    view.setSync(syncPayload(), null);
    assert.equal(view.scope, 'all');
});

test('a picked Machine is kept while paired without a status, and dropped once unpaired', () => {
    const {view} = spendView({picked: DESK});
    view.setSync({paired: true, status: null}, null);
    assert.equal(view.scope, 'this');
    assert.equal(view.overview(30).cost, 6.5);
    view.setSync(syncPayload(), null);
    assert.equal(view.scope, DESK);

    for (const unpaired of [{paired: false}, null]) {
        view.pick(DESK);
        view.setSync(unpaired, null);
        assert.equal(view.scope, 'this');
        view.setSync(syncPayload(), null);
        assert.equal(view.scope, 'all');
    }
});

test('a pick kept without a status becomes this Machine once the status says so', () => {
    const {view} = spendView({payload: {paired: true, status: null}, picked: LAPTOP});
    view.setSync(syncPayload(), null);
    assert.equal(view.scope, 'this');
    assert.equal(view.provider('claude').note, null);
});

test('the pick of this Machine outlives unpairing', () => {
    const {view} = spendView({picked: 'this'});
    view.setSync(null, null);
    view.setSync(syncPayload(), null);
    assert.equal(view.scope, 'this');
});

test('there is no overview when nothing is priced', () => {
    const unpriced = {
        provider: 'openrouter',
        totals: {totalTokens: 700},
        daily: [{date: TODAY, totalTokens: 700}],
    };
    const payload = syncPayload();
    payload.status.machines[1].daily = [{date: TODAY, providers: [syncedDay('openrouter', null, 70)]}];
    const {view} = spendView({reports: [unpriced], payload});
    assert.equal(view.overview(30), null);
    assert.equal(view.localOverview(30), null);
    const {report} = view.provider('openrouter');
    assert.equal(report.last30DaysCostUSD, null);
    assert.equal(report.last30DaysTokens, 770);

    // Next to priced Spend, the unpriced provider is left out.
    view.setReports([unpriced, claudeReport()]);
    assert.deepEqual(costs(view.overview(30)), [['claude', 6.5]]);
});

test('a failed local scan uses the synced copy of this Machine', () => {
    const {view} = spendView({reports: [{provider: 'claude', error: 'scan failed'}], picked: 'this'});
    assert.equal(view.overview(30).cost, 5);
    assert.equal(view.provider('claude').report.last30DaysCostUSD, 5);
    assert.equal(view.localOverview(30), null);
    view.pick('all');
    assert.deepEqual(costs(view.overview(30)), [['claude', 5.5], ['codex', 1]]);
});

test('the overview moves on with the local day and stays the same within one', () => {
    const {view, clock} = spendView();
    const before = view.overview(2);
    assert.deepEqual(before.dates, ['2026-03-01', '2026-03-02']);
    assert.equal(before.cost, 6);
    clock.now += 3600 * 1000;
    assert.equal(view.overview(2), before);

    clock.today = '2026-03-03';
    const after = view.overview(2);
    assert.notEqual(after, before);
    assert.deepEqual(after.dates, ['2026-03-02', '2026-03-03']);
    assert.equal(after.cost, 5);
    assert.equal(view.overview(2), after);
    assert.equal(view.provider('claude').kpis[0].value, '—'); // no Spend yet today
});

test('each range has its own overview', () => {
    const {view} = spendView();
    const day = view.overview(1);
    const month = view.overview(30);
    assert.equal(day.cost, 5);
    assert.equal(month.cost, 8);
    assert.equal(view.overview(1), day);
    assert.equal(view.overview(30), month);
});

for (const [name, ask] of Object.entries(QUESTIONS)) {
    test(`${name} gives the same object until its content changes`, () => {
        for (const picked of ['all', 'this', DESK]) {
            const {view} = spendView({picked});
            const first = ask(view);
            assert.ok(first);
            assert.equal(ask(view), first);
            view.setSync(syncPayload({refreshedAt: '2026-03-02T12:30:00Z'}), null);
            assert.equal(ask(view), first);
            view.setReports([claudeReport()]);
            assert.equal(ask(view), first);
        }
    });
}

test('a real change gives new answers', () => {
    const {view} = spendView();
    const before = Object.values(QUESTIONS).map(ask => ask(view));
    const report = claudeReport();
    report.last30DaysCostUSD = 7.5;
    report.daily[1].totalCost = 5.5;
    const payload = syncPayload();
    payload.status.machines[1].coverage.from = '2026-02-21';
    view.setReports([report]);
    view.setSync(payload, null);
    Object.values(QUESTIONS).forEach((ask, index) => assert.notEqual(ask(view), before[index]));
    assert.equal(view.overview(30).cost, 9);
    assert.equal(view.localOverview(30).cost, 7.5);
    assert.equal(view.provider('claude').report.last30DaysCostUSD, 8);
});

test('asking never changes the scope, in any order', () => {
    const asks = [...Object.values(QUESTIONS), view => view.label];
    const payloads = [syncPayload(), {paired: true, status: null}, {paired: false}];
    for (const payload of payloads) {
        for (const picked of ['all', 'this', DESK]) {
            for (const order of [asks, [...asks].reverse()]) {
                const {view} = spendView({payload, picked});
                const {view: unasked} = spendView({payload, picked});
                const {scope} = unasked;
                for (const ask of order) {
                    ask(view);
                    assert.equal(view.scope, scope);
                }
                // Nor the pick behind it, which shows once there is a status.
                view.setSync(syncPayload(), null);
                unasked.setSync(syncPayload(), null);
                assert.equal(view.scope, unasked.scope);
            }
        }
    }
});

test('a provider the picked Machine has no synced days for shows its 30-day Spend', () => {
    const {view} = spendView({picked: DESK});
    assert.deepEqual(view.provider('gemini'), {
        report: null,
        kpis: [
            {title: 'Last 30 days Cost', value: '$2.00'},
            {title: 'Last 30 days tokens', value: '1.5K'},
            {title: 'Requests · 30 days', value: '3'},
            {title: 'Models · 30 days', value: '1'},
        ],
        note: 'desk · synced spend',
    });
    // Never this Machine's report, even for a provider only it has.
    view.setReports([claudeReport(), {...codexReport(), provider: 'openrouter'}]);
    const {report, kpis} = view.provider('openrouter');
    assert.equal(report, null);
    assert.equal(kpis[1].value, '0');
});

test('the notice names a Machine whose Coverage is shorter than the range', () => {
    const {view} = spendView();
    assert.deepEqual(view.notice(30), {
        short: [{id: DESK, name: 'desk', from: '2026-02-20'}],
        note: "desk's synced history starts Feb 20; its earlier days are missing, not $0.",
        banner: null,
        stale: false,
    });
    assert.equal(view.notice(7).note, null);
});

test('the notice says how old stale data is as the clock moves', () => {
    const {view, clock} = spendView();
    const fresh = view.notice(7);
    clock.now = NOW + 60 * 1000;
    assert.equal(view.notice(7), fresh);
    clock.now = NOW + 5 * 60 * 1000;
    const stale = view.notice(7);
    assert.equal(stale.banner, 'Machine data is out of date. Showing data from 6 min ago.');
    assert.equal(stale.stale, true);
    clock.now += 1000;
    assert.equal(view.notice(7), stale); // still 6 min
    clock.now += 60 * 1000;
    assert.equal(view.notice(7).banner, 'Machine data is out of date. Showing data from 7 min ago.');
});

test('the notice says when serve is not answering, for the same payload', () => {
    const payload = syncPayload();
    const {view} = spendView({payload});
    assert.equal(view.notice(7).banner, null);
    view.setSync(payload, {status: 0});
    assert.equal(view.notice(7).banner, "codexbar serve isn't answering. Showing data from 1 min ago.");
    assert.equal(view.notice(7).stale, true);
    view.setSync(payload, null);
    assert.equal(view.notice(7).banner, null);
});

test('there is no notice for this Machine or while unpaired', () => {
    const none = {short: [], note: null, banner: null, stale: false};
    for (const options of [{picked: 'this'}, {payload: null}, {payload: {paired: false}}]) {
        const {view, clock} = spendView(options);
        clock.now += 3600 * 1000;
        assert.deepEqual(view.notice(90), none);
        assert.equal(view.notice(90), view.notice(90));
    }
});

test('the local overview ignores the synced Machines', () => {
    const {view} = spendView();
    const local = view.localOverview(30);
    assert.deepEqual(costs(local), [['claude', 6.5]]);
    view.pick(DESK);
    assert.equal(view.localOverview(30), local);
    view.setSync(null, null);
    assert.equal(view.localOverview(30), local);
});
