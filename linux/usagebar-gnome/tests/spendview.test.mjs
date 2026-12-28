import test from 'node:test';
import assert from 'node:assert/strict';

import {
    chartPoints,
    costKpis,
    costOverview,
    fmtTokens,
    fmtUSD,
    isPricedReport,
    TREND_CHART_DAYS,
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
