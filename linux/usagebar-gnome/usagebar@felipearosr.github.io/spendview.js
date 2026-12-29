// Pure Spend helpers for the cards and the dashboard: no gi:// imports and no
// clock, so node can test them. `today` is always a local day, 'YYYY-MM-DD'.

import {PROVIDER_META} from './providermeta.js';
import {
    buildCostDateRange,
    buildDailyCostRows,
    formatSummaryUSD,
    summarizeCostRange,
} from './renderstate.js';

export const TREND_CHART_DAYS = 30; // mini chart window, matching the macOS inline dashboard

// Codex counts cache reads inside inputTokens; the other priced providers
// (claude) report fresh input only.
const INPUT_INCLUDES_CACHE = new Set(['codex']);

// The `days` local days ending on `today`, oldest first. Noon keeps the parse
// in local time: a bare 'YYYY-MM-DD' would be read as UTC.
function datesEnding(today, days) {
    return buildCostDateRange(days, new Date(`${today}T12:00:00`));
}

export function fmtTokens(n) {
    if (n === null || n === undefined)
        return null;
    if (n >= 1e9)
        return `${(n / 1e9).toFixed(1)}B`;
    if (n >= 1e6)
        return `${(n / 1e6).toFixed(1)}M`;
    if (n >= 1e3)
        return `${(n / 1e3).toFixed(1)}K`;
    return String(n);
}

// All dollar amounts share formatSummaryUSD's rule: cents under $10,
// whole dollars (truncated) otherwise. Null-safe for the "—" placeholders.
export function fmtUSD(v) {
    return v === null || v === undefined ? null : formatSummaryUSD(v);
}

// Whether the report carries a dollar figure; zero is one.
export function isPricedReport(report) {
    return typeof (report?.last30DaysCostUSD ?? report?.totals?.totalCost) === 'number';
}

// Cost as a 2x2 label-over-value grid, like the macOS inline dashboard:
// Today | Last Nd Cost / Last Nd tokens | Latest tokens. Values the report
// doesn't carry render as "—", as on macOS (a provider may have no pricing,
// and a fresh install has no history yet).
export function costKpis(report, today) {
    if (!report)
        return null;
    const daily = report.daily ?? [];
    // Dollar values arrive under the upstream key "totalCost".
    const entry = daily.find(d => d.date === today);
    const latest = daily.length ? daily[daily.length - 1] : null;
    const totals = report.totals ?? {};
    const days = report.historyDays ?? 30;
    return [
        {title: 'Today', value: fmtUSD(entry?.totalCost) ?? '—'},
        {title: `Last ${days} days Cost`, value: fmtUSD(report.last30DaysCostUSD ?? totals.totalCost) ?? '—'},
        {title: `Last ${days} days tokens`, value: fmtTokens(report.last30DaysTokens ?? totals.totalTokens) ?? '—'},
        {title: 'Latest tokens', value: fmtTokens(latest?.totalTokens) ?? '—'},
    ];
}

// Daily trend values for the mini bar chart (port of the macOS inline
// dashboard): a continuous series of the last `limit` days ending today —
// days without usage are zero (1px stub) so the rightmost bar is always
// today. The macOS inline dashboard caps this at 30 days; the cost report
// carries more (up to 90) for the dashboard's range selector. Dollars when
// the report is priced, tokens otherwise. Null when there is no history.
export function chartPoints(report, today, limit = TREND_CHART_DAYS) {
    const daily = report?.daily ?? [];
    if (!daily.length)
        return null;
    const byDate = new Map(daily.map(d => [d.date, d]));
    const useCost = daily.some(d => typeof d.totalCost === 'number');
    const days = Math.min(report.historyDays ?? TREND_CHART_DAYS, limit);
    // buildCostDateRange never returns fewer than one day.
    const dates = days >= 1 ? datesEnding(today, days) : [];
    return dates.map(date => {
        const entry = byDate.get(date);
        return {
            value: entry ? ((useCost ? entry.totalCost : entry.totalTokens) ?? 0) : 0,
            date,
            cost: entry?.totalCost ?? null,
            tokens: entry?.totalTokens ?? null,
            // Per-model slices of the day in the chart's metric — the stacked
            // bar segments and the colored legend below the chart both read
            // these.
            models: entry ? (entry.modelBreakdowns ?? [])
                .map(m => [m.modelName, useCost ? m.cost : (m.totalTokens ?? 0)])
                .filter(([name, v]) => name && typeof v === 'number' && v > 0)
                .sort((a, b) => b[1] - a[1])
                : [],
        };
    });
}

// Cross-provider rollup of every priced cost report: total, per-provider
// split with a daily cost series each, token KPIs and a per-model
// breakdown. Null when no report carries a dollar figure.
export function costOverview(reports, today, rangeDays = 30) {
    const priced = (reports ?? []).filter(isPricedReport);
    if (!priced.length)
        return null;
    const dates = datesEnding(today, rangeDays);
    const active = new Set();
    const models = new Map();
    const providers = priced.map(r => {
        const range = summarizeCostRange(r.daily ?? [], dates);
        const daily = range.daily;
        const cached = range.cached;
        const input = range.input;
        const byDate = new Map();
        const tokensByDate = new Map();
        for (const d of daily) {
            byDate.set(d.date, d.totalCost ?? 0);
            tokensByDate.set(d.date, d.totalTokens ?? 0);
            if ((d.totalTokens ?? 0) > 0)
                active.add(d.date);
            for (const m of d.modelBreakdowns ?? []) {
                if (!m.modelName)
                    continue;
                const e = models.get(m.modelName) ??
                    {name: m.modelName, provider: r.provider, cost: 0, tokens: 0};
                e.cost += m.cost ?? 0;
                e.tokens += m.totalTokens ?? 0;
                models.set(m.modelName, e);
            }
        }
        return {
            provider: r.provider,
            color: PROVIDER_META[r.provider]?.color ?? '#9a9996',
            cost: range.cost,
            tokens: range.tokens,
            cached,
            uncached: INPUT_INCLUDES_CACHE.has(r.provider) ? Math.max(0, input - cached) : input,
            writes: range.writes,
            output: range.output,
            series: dates.map(d => byDate.get(d) ?? 0),
            tokenSeries: dates.map(d => tokensByDate.get(d) ?? 0),
        };
    }).sort((a, b) => b.cost - a.cost);
    const sum = key => providers.reduce((a, p) => a + p[key], 0);
    return {
        dates,
        providers,
        cost: sum('cost'),
        tokens: sum('tokens'),
        cached: sum('cached'),
        uncached: sum('uncached'),
        writes: sum('writes'),
        output: sum('output'),
        activeDays: active.size,
        models: [...models.values()].sort((a, b) => b.cost - a.cost || b.tokens - a.tokens),
        dailyRows: buildDailyCostRows(dates, providers),
    };
}
