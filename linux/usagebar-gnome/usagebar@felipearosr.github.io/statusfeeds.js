// Provider status: the public status-page incident feeds → impact intervals
// for the status strips (the serve API doesn't carry status), and the fetcher
// that reads them through an injected transport (serveclient.js describes
// it), so the Node tests can exercise it without GJS.

import {InFlight} from './inflight.js';

// How many days back the status dot's tooltip counts incidents.
export const STATUS_DAYS = 45;

// Both feeds normalize to impact intervals {rank, name, start, end,
// ongoing}: rank 1 → yellow, 2/3 → red (matching the usage-bar palette),
// plus `covered` — the feed is a bounded page, so when it looks truncated,
// days wholly before its oldest entry are unknown, not a clean green.
const STATUSPAGE_IMPACT_RANK = {minor: 1, major: 2, critical: 3};
const INCIDENTIO_STATUS_RANK = {
    degraded_performance: 1,
    partial_outage: 2,
    full_outage: 3,
};

function feedCoverage(incidents, dateOf) {
    const starts = (incidents ?? []).map(dateOf).filter(t => !Number.isNaN(t));
    return (incidents ?? []).length >= 20 && starts.length
        ? Math.min(...starts) : 0;
}

// Classic Atlassian Statuspage /api/v2/incidents.json.
//
// 'Everything': one interval per incident, spanning its whole lifetime,
// ranked by page-level impact — the page's overall incident history.
//
// Component scope (name prefix, case-insensitive — 'Claude API' matches
// 'Claude API (api.anthropic.com)'): reconstruct that component's outage
// windows from the per-update status transitions, exactly what the page's
// per-component uptime bars show. Like those bars, degraded_performance
// does NOT color a day (an incident can sit at "degraded" for weeks —
// e.g. a model-access notice — while the page stays green),
// partial_outage colors it yellow and major_outage red.
const STATUSPAGE_COMPONENT_RANK = {partial_outage: 1, major_outage: 3};

export function statuspageIntervals(incidents, scope, now = Date.now()) {
    const covered = feedCoverage(incidents, inc => Date.parse(inc.created_at));
    if (!scope || scope === 'Everything') {
        return {
            covered,
            intervals: (incidents ?? [])
                .map(inc => ({
                    rank: STATUSPAGE_IMPACT_RANK[inc.impact] ?? 0,
                    name: inc.name ?? 'incident',
                    start: Date.parse(inc.started_at ?? inc.created_at),
                    end: inc.resolved_at ? Date.parse(inc.resolved_at) : now,
                    ongoing: !inc.resolved_at,
                }))
                .filter(inc => !Number.isNaN(inc.start) && inc.rank > 0),
        };
    }
    const lower = scope.toLowerCase();
    const intervals = [];
    for (const inc of incidents ?? []) {
        const updates = [...(inc.incident_updates ?? [])]
            .sort((a, b) => Date.parse(a.created_at) - Date.parse(b.created_at));
        let open = null; // {rank, start}
        for (const u of updates) {
            const ac = (u.affected_components ?? []).find(c =>
                (c.name ?? '').toLowerCase().startsWith(lower));
            if (!ac)
                continue;
            const t = Date.parse(u.created_at);
            if (Number.isNaN(t))
                continue;
            const rank = STATUSPAGE_COMPONENT_RANK[ac.new_status] ?? 0;
            if (open && rank !== open.rank) {
                intervals.push({...open, name: inc.name ?? 'incident',
                    end: t, ongoing: false});
                open = null;
            }
            if (rank && !open)
                open = {rank, start: t};
        }
        if (open) {
            // Never transitioned back in the feed: closed at resolution,
            // or genuinely still open.
            intervals.push({...open, name: inc.name ?? 'incident',
                end: inc.resolved_at ? Date.parse(inc.resolved_at) : now,
                ongoing: !inc.resolved_at});
        }
    }
    return {intervals, covered};
}

// Resolve an incident.io scope to component ids: the members of the
// structure group named like it, plus any component whose own name
// contains it (catches "Codex in ChatGPT Desktop" living in the ChatGPT
// group). 'Everything' — or a scope matching nothing — is all components.
export function incidentIoScopeIds(summary, scope) {
    const all = (summary?.components ?? []).map(c => c.id);
    if (!scope || scope === 'Everything')
        return new Set(all);
    const lower = scope.toLowerCase();
    const ids = new Set();
    for (const item of summary?.structure?.items ?? []) {
        if ((item.group?.name ?? '').toLowerCase() === lower) {
            for (const c of item.group.components ?? [])
                ids.add(c.component_id);
        }
    }
    for (const c of summary?.components ?? []) {
        if ((c.name ?? '').toLowerCase().includes(lower))
            ids.add(c.id);
    }
    return ids.size ? ids : new Set(all);
}

// incident.io native feed (<base>/incidents): one interval per
// component_impact window on a matching component — the same data the
// page's per-component uptime bars are drawn from.
export function incidentIoIntervals(incidents, componentIds, now = Date.now()) {
    const intervals = [];
    for (const inc of incidents ?? []) {
        for (const imp of inc.component_impacts ?? []) {
            if (!componentIds.has(imp.component_id))
                continue;
            const rank = INCIDENTIO_STATUS_RANK[imp.status] ?? 0;
            const start = Date.parse(imp.start_at);
            if (!rank || Number.isNaN(start))
                continue;
            intervals.push({
                rank,
                name: inc.name ?? 'incident',
                start,
                end: imp.end_at ? Date.parse(imp.end_at) : now,
                ongoing: !imp.end_at,
            });
        }
    }
    return {
        intervals,
        covered: feedCoverage(incidents, inc => Date.parse(inc.published_at)),
    };
}

// The current state, from still-open impact intervals.
function currentStatus(intervals) {
    let worst = 0;
    for (const iv of intervals ?? []) {
        if (iv.ongoing)
            worst = Math.max(worst, iv.rank);
    }
    return [
        {text: 'Operational', sev: 'ok'},
        {text: 'Minor incident', sev: 'warn'},
        {text: 'Major incident', sev: 'crit'},
        {text: 'Critical incident', sev: 'crit'},
    ][worst];
}

// What a provider card says about its status page: the current state
// (from still-open impact intervals), the worst ongoing incident's name, and
// how many distinct incidents touched the last `days` days.
export function statusSummary(intervals, now, days = STATUS_DAYS) {
    const since = now - days * 86400000;
    const recent = (intervals ?? []).filter(iv => iv.end >= since);
    const ongoing = (intervals ?? []).filter(iv => iv.ongoing)
        .sort((a, b) => b.rank - a.rank);
    return {
        now: currentStatus(intervals),
        incident: ongoing[0]?.name ?? null,
        count: new Set(recent.map(iv => iv.name)).size,
    };
}

// A page that lost its list is an unknown state, not a clean green one.
function listOf(value) {
    if (!Array.isArray(value))
        throw new Error('unexpected status feed');
    return value;
}

export class StatusPages {
    constructor(transport) {
        this._transport = transport;
        this._inFlight = new InFlight();
    }

    // `feed` is a provider's {kind, base} from providermeta.js. cb(result) with
    // {intervals, covered}, or null when the page couldn't be read.
    fetch(feed, scope, cb) {
        this._inFlight.run(JSON.stringify([feed.base, scope ?? null]), cb, settle => {
            if (feed.kind === 'statuspage') {
                this._getJSON(`${feed.base}/api/v2/incidents.json`, settle, data =>
                    settle(statuspageIntervals(listOf(data.incidents), scope)));
                return;
            }
            // incident.io: the component/group structure lives in the
            // summary document, the impact windows in /incidents.
            this._getJSON(feed.base, settle, data => {
                listOf(data.summary.components);
                const ids = incidentIoScopeIds(data.summary, scope);
                this._getJSON(`${feed.base}/incidents`, settle, history =>
                    settle(incidentIoIntervals(listOf(history.incidents), ids)));
            });
        });
    }

    // No callback fires after this, and later calls do nothing.
    close() {
        this._inFlight.close();
    }

    // read(data) for the first answer; settle(null) when anything about it is
    // wrong, including what read makes of it.
    _getJSON(url, settle, read) {
        let answered = false;
        const answer = (response, error) => {
            if (answered || this._inFlight.closed)
                return;
            answered = true;
            try {
                if (error || response.status !== 200)
                    settle(null);
                else
                    read(JSON.parse(response.body));
            } catch {
                settle(null);
            }
        };
        try {
            this._transport({method: 'GET', url, headers: null, body: null, timeoutSecs: null}, answer);
        } catch (e) {
            answer(null, e);
        }
    }
}
