// Spend for the cards and the dashboard: SpendView, which answers for the
// picked Machine scope, and the pure helpers it builds on. No gi:// imports,
// and SpendView is handed its clock, so node can test all of it. `today` is
// always a local day, 'YYYY-MM-DD'.

import {
    cardCostReport,
    costScopeLabel,
    costSyncNotice,
    scopedCostReports,
    scopedProviderKpis,
    scopedSpend,
} from './machinesync.js';
import {PROVIDER_META} from './providermeta.js';
import {
    buildCostDateRange,
    buildDailyCostRows,
    formatSummaryUSD,
    isPricedReport,
    sameValues,
    summarizeCostRange,
} from './renderstate.js';
import {COST_HISTORY_DAYS} from './usagemonitor.js';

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

// The color of a model that has none.
const NEUTRAL_COLOR = '#9a9996';

function modelName(name) {
    return name.replace(/^claude-/, '');
}

function trendTooltip(point) {
    const day = new Date(`${point.date}T12:00:00`)
        .toLocaleDateString('en-US', {month: 'short', day: 'numeric'});
    if (!point.models.length)
        return `${day} · no usage`;
    const lines = point.models.map(([name, v]) =>
        `${modelName(name)} ${point.cost !== null ? (fmtUSD(v) ?? '$0.00') : fmtTokens(v)}`);
    return [day, ...lines].join('\n');
}

// One row per model, largest first, with its total and share. Null when no
// day carries a model breakdown.
function trendLegend(points, colors) {
    const totals = new Map();
    for (const point of points) {
        for (const [name, v] of point.models)
            totals.set(name, (totals.get(name) ?? 0) + v);
    }
    if (!totals.size)
        return null;
    const useCost = points.some(point => point.cost !== null);
    const total = [...totals.values()].reduce((sum, v) => sum + v, 0);
    return [...totals.entries()].sort((a, b) => b[1] - a[1]).map(([name, value]) => ({
        name: modelName(name),
        color: colors.get(name) ?? NEUTRAL_COLOR,
        value: useCost ? fmtUSD(value) : `${fmtTokens(value)} tok`,
        pct: total > 0 ? value / total * 100 : 0,
    }));
}

// What the mini bar chart of chartPoints' `points` and its legend draw, as
// plain data. `colors` is a Map from model name to color. A bar's slices are
// in drawing order, the smallest on top; a bar without any is drawn whole in
// `color`, or in the theme's color when that is null.
export function trendView(points, colors, brand = null) {
    return {
        bars: points.map(point => ({
            value: point.value,
            tooltip: trendTooltip(point),
            color: brand || null,
            slices: point.models.filter(([, v]) => v > 0).reverse()
                .map(([name, value]) => ({color: colors.get(name) ?? brand ?? NEUTRAL_COLOR, value})),
        })),
        legend: trendLegend(points, colors),
    };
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

// Spend in the picked Machine scope, as one value derived from this Machine's
// cost reports, the last Machine Sync payload and the pick. The scoping rules
// are machinesync.js's; this holds the inputs and remembers the answers.
//
// An answer is the same object until its content changes, so render keys can
// compare answers by identity. Asking never changes the scope: a pick that no
// longer holds falls back in setSync() and pick() only.
export class SpendView {
    constructor({today, now = Date.now}) {
        this._today = today;
        this._now = now;
        this._reports = [];
        this._payload = null;
        this._fetchError = null;
        this._picked = 'all';
        this._scopedMemo = null; // scopedCostReports' result, null when out of date
        this._answers = new Map(); // question and argument → {inputs, value}
    }

    // This Machine's cost reports. A new array on change: the same one again
    // is taken as unchanged, and so is the same payload in setSync().
    setReports(reports) {
        if (reports === this._reports)
            return;
        this._reports = reports ?? [];
        this._scopedMemo = null;
    }

    setSync(payload, fetchError) {
        this._fetchError = fetchError ?? null;
        if (payload === this._payload)
            return;
        this._payload = payload ?? null;
        this._scopedMemo = null;
        this._settlePick();
    }

    // `scope` is 'all', 'this' or a Machine id.
    pick(scope) {
        if (scope === this._picked)
            return;
        this._picked = scope;
        this._scopedMemo = null;
        this._settlePick();
    }

    // The scope the answers are for, which is 'this' while unpaired or before
    // the first status read, whatever is picked.
    get scope() {
        return this._scoped().scope;
    }

    get label() {
        return costScopeLabel(this._payload, this.scope);
    }

    overview(days) {
        const {reports} = this._scoped();
        const today = this._today();
        return this._answer(`overview:${days}`, [reports, today], () => costOverview(reports, today, days));
    }

    // This Machine alone, whatever is picked.
    localOverview(days) {
        const reports = this._reports;
        const today = this._today();
        return this._answer(`localOverview:${days}`, [reports, today], () => costOverview(reports, today, days));
    }

    // A provider card's cost report, KPIs and note. Another Machine without
    // synced days for the provider still has its 30-day Spend, so the KPIs
    // come from that; `report` is null then.
    provider(id) {
        const scoped = this._scoped();
        const today = this._today();
        return this._answer(`provider:${id}`, [scoped, today], () => {
            const machineSpend = this._picksMachine() ? scopedSpend(this._payload, this._picked) : null;
            const report = cardCostReport(
                scoped.reports.find(r => r.provider === id),
                this._reports.find(r => r.provider === id),
                {historyDays: COST_HISTORY_DAYS, today});
            return {
                report,
                kpis: machineSpend && !report
                    ? scopedProviderKpis(machineSpend.providers.find(p => p.provider === id))
                    : costKpis(report, today),
                note: machineSpend ? `${machineSpend.name} · synced spend` : null,
            };
        });
    }

    // Evaluated on every call, as the banner says how old the data is.
    notice(days) {
        return this._keep(`notice:${days}`, null, costSyncNotice(this._payload, this._scoped(), {
            now: this._now(),
            fetchError: this._fetchError,
            rangeDays: days,
            today: this._today(),
        }));
    }

    _picksMachine() {
        return this._picked !== 'all' && this._picked !== 'this';
    }

    // Puts a picked Machine that isn't in the Sync Group back to 'all'. Kept
    // while paired without a status: nothing says yet that it left.
    _settlePick() {
        if (!this._picksMachine() || (this._payload?.paired && !this._payload.status))
            return;
        const machines = this._payload?.paired ? this._payload.status.machines ?? [] : [];
        const machine = machines.find(m => m.machineId === this._picked);
        if (!machine)
            this._picked = 'all';
        else if (machine.isThisMachine)
            this._picked = 'this';
    }

    _scoped() {
        this._scopedMemo ??= scopedCostReports(this._reports, this._payload, this._picked);
        return this._scopedMemo;
    }

    _answer(key, inputs, compute) {
        const entry = this._answers.get(key);
        return entry && sameValues(entry.inputs, inputs) ? entry.value : this._keep(key, inputs, compute());
    }

    // Remembers `value`, or the previous answer when it reads the same.
    _keep(key, inputs, value) {
        const previous = this._answers.get(key);
        const kept = previous && JSON.stringify(previous.value) === JSON.stringify(value) ? previous.value : value;
        this._answers.set(key, {inputs, value: kept});
        return kept;
    }
}
