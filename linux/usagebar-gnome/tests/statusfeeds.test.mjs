import test from 'node:test';
import assert from 'node:assert/strict';

import {
    incidentIoIntervals,
    incidentIoScopeIds,
    statuspageIntervals,
    StatusPages,
    statusSummary,
} from '../usagebar@felipearosr.github.io/statusfeeds.js';

const NOW = Date.parse('2026-11-10T12:00:00Z');
const at = time => Date.parse(`2026-11-10T${time}:00Z`);
const update = (time, status, name = 'Claude API (api.anthropic.com)') => ({
    created_at: `2026-11-10T${time}:00Z`,
    affected_components: [{name, new_status: status}],
});

const RESOLVED = {
    name: 'API errors',
    impact: 'major',
    created_at: '2026-11-10T08:00:00Z',
    resolved_at: '2026-11-10T11:00:00Z',
    // Newest first, as the page serves them.
    incident_updates: [
        update('10:30', 'operational'),
        update('10:00', 'partial_outage'),
        update('09:00', 'major_outage'),
        update('08:00', 'degraded_performance'),
    ],
};
const ONGOING = {
    name: 'Login trouble',
    impact: 'minor',
    created_at: '2026-11-10T11:30:00Z',
    resolved_at: null,
    incident_updates: [update('11:30', 'partial_outage', 'claude.ai')],
};
const MAINTENANCE = {name: 'Notice', impact: 'none', created_at: '2026-11-10T07:00:00Z', resolved_at: null};

const SUMMARY = {
    components: [
        {id: 'c1', name: 'Codex CLI'},
        {id: 'c2', name: 'Login'},
        {id: 'c3', name: 'Codex in ChatGPT Desktop'},
        {id: 'c4', name: 'Sora'},
    ],
    structure: {items: [{group: {name: 'Codex', components: [{component_id: 'c1'}, {component_id: 'c2'}]}}]},
};
const IO_INCIDENTS = [
    {
        name: 'Codex down',
        published_at: '2026-11-10T09:00:00Z',
        component_impacts: [
            {
                component_id: 'c1',
                status: 'full_outage',
                start_at: '2026-11-10T09:00:00Z',
                end_at: '2026-11-10T10:00:00Z',
            },
            {component_id: 'c2', status: 'degraded_performance', start_at: '2026-11-10T11:00:00Z'},
            {component_id: 'c4', status: 'full_outage', start_at: '2026-11-10T09:00:00Z'},
            {component_id: 'c1', status: 'operational', start_at: '2026-11-10T10:00:00Z'},
        ],
    },
];

test('Statuspage, Everything: one interval per incident with an impact', () => {
    assert.deepEqual(statuspageIntervals([RESOLVED, ONGOING, MAINTENANCE], 'Everything', NOW), {
        covered: 0,
        intervals: [
            {rank: 2, name: 'API errors', start: at('08:00'), end: at('11:00'), ongoing: false},
            {rank: 1, name: 'Login trouble', start: at('11:30'), end: NOW, ongoing: true},
        ],
    });
});

test('Statuspage, one component: its outage windows from the updates', () => {
    assert.deepEqual(statuspageIntervals([RESOLVED, ONGOING], 'claude api', NOW).intervals, [
        {rank: 3, name: 'API errors', start: at('09:00'), end: at('10:00'), ongoing: false},
        {rank: 1, name: 'API errors', start: at('10:00'), end: at('10:30'), ongoing: false},
    ]);
    assert.deepEqual(statuspageIntervals([RESOLVED, ONGOING], 'claude.ai', NOW).intervals, [
        {rank: 1, name: 'Login trouble', start: at('11:30'), end: NOW, ongoing: true},
    ]);
});

test('a full page of 20 entries only covers days since its oldest one', () => {
    const page = Array.from({length: 20}, () => ONGOING);
    page[19] = RESOLVED;
    assert.equal(statuspageIntervals(page, 'Everything', NOW).covered, at('08:00'));
    assert.equal(statuspageIntervals(page.slice(1), 'Everything', NOW).covered, 0);
    const published = Array.from({length: 20}, () => IO_INCIDENTS[0]);
    assert.equal(incidentIoIntervals(published, new Set(), NOW).covered, at('09:00'));
    assert.equal(incidentIoIntervals(published.slice(1), new Set(), NOW).covered, 0);
});

test('an incident.io scope is its group plus components named like it', () => {
    assert.deepEqual([...incidentIoScopeIds(SUMMARY, 'codex')].sort(), ['c1', 'c2', 'c3']);
    assert.equal(incidentIoScopeIds(SUMMARY, 'Everything').size, 4);
    assert.equal(incidentIoScopeIds(SUMMARY, 'No such thing').size, 4);
});

test('incident.io: one interval per impact on a matching component', () => {
    assert.deepEqual(incidentIoIntervals(IO_INCIDENTS, new Set(['c1', 'c2']), NOW), {
        covered: 0,
        intervals: [
            {rank: 3, name: 'Codex down', start: at('09:00'), end: at('10:00'), ongoing: false},
            {rank: 1, name: 'Codex down', start: at('11:00'), end: NOW, ongoing: true},
        ],
    });
});

// ---------- fetcher ----------

const STATUSPAGE = {kind: 'statuspage', base: 'https://status.example.com'};
const INCIDENTIO = {kind: 'incidentio', base: 'https://status.example.org/proxy/x'};

function harness() {
    const sent = [];
    const pages = new StatusPages((request, cb) => {
        sent.push({
            request,
            raw: cb,
            json: (payload, status = 200) => cb({status, body: JSON.stringify(payload)}),
        });
    });
    const results = [];
    return {sent, pages, results, cb: (...args) => results.push(args)};
}

test('a Statuspage feed is one request', () => {
    const h = harness();
    h.pages.fetch(STATUSPAGE, 'Everything', h.cb);
    assert.deepEqual(h.sent[0].request, {
        method: 'GET',
        url: 'https://status.example.com/api/v2/incidents.json',
        headers: null,
        body: null,
        timeoutSecs: null,
    });
    h.sent[0].json({incidents: [RESOLVED]});
    assert.equal(h.sent.length, 1);
    assert.deepEqual(h.results, [[statuspageIntervals([RESOLVED], 'Everything')]]);
});

test('an incident.io feed reads the summary, then the incidents', () => {
    const h = harness();
    h.pages.fetch(INCIDENTIO, 'Codex', h.cb);
    h.sent[0].json({summary: SUMMARY});
    h.sent[0].json({summary: SUMMARY});
    assert.deepEqual(h.sent.map(({request}) => request.url), [INCIDENTIO.base, `${INCIDENTIO.base}/incidents`]);
    assert.deepEqual(h.results, []);
    h.sent[1].json({incidents: IO_INCIDENTS});
    assert.equal(h.results.length, 1);
    assert.deepEqual(h.results[0][0].intervals.map(iv => iv.rank), [3, 1]);
});

test('the same page and scope share one request; another scope does not', () => {
    const h = harness();
    h.pages.fetch(STATUSPAGE, 'Everything', h.cb);
    h.pages.fetch(STATUSPAGE, 'Everything', h.cb);
    h.pages.fetch(STATUSPAGE, 'claude.ai', h.cb);
    assert.equal(h.sent.length, 2);
    h.sent[0].json({incidents: []});
    assert.deepEqual(h.results, Array.from({length: 2}, () => [{covered: 0, intervals: []}]));
    h.pages.fetch(STATUSPAGE, 'Everything', h.cb);
    assert.equal(h.sent.length, 3);
});

test('any failure is null, once', () => {
    const failures = [
        sent => sent.raw(null, new Error('offline')),
        sent => sent.json({incidents: [], summary: SUMMARY}, 503),
        sent => sent.raw({status: 200, body: '<html>'}),
        sent => sent.json(null),
        sent => sent.json({}),
        sent => sent.json({incidents: [null], summary: {}}),
    ];
    for (const fail of failures) {
        for (const feed of [STATUSPAGE, INCIDENTIO]) {
            const h = harness();
            h.pages.fetch(feed, 'Everything', h.cb);
            fail(h.sent[0]);
            assert.deepEqual(h.results, [[null]]);
            assert.equal(h.sent.length, 1);
        }
        const h = harness();
        h.pages.fetch(INCIDENTIO, 'Everything', h.cb);
        h.sent[0].json({summary: SUMMARY});
        fail(h.sent[1]);
        assert.deepEqual(h.results, [[null]]);
    }
    const throwing = new StatusPages(() => {
        throw new Error('bad transport');
    });
    const results = [];
    throwing.fetch(STATUSPAGE, 'Everything', result => results.push(result));
    assert.deepEqual(results, [null]);
});

test('a throwing callback is called once and the others still get the result', t => {
    const logged = t.mock.method(console, 'error', () => {});
    const h = harness();
    const throwing = t.mock.fn(() => {
        throw new Error('render bug');
    });
    h.pages.fetch(STATUSPAGE, 'Everything', throwing);
    h.pages.fetch(STATUSPAGE, 'Everything', h.cb);
    h.sent[0].json({incidents: []});
    assert.equal(throwing.mock.callCount(), 1);
    assert.equal(h.results.length, 1);
    assert.equal(logged.mock.callCount(), 1);
});

test('nothing is sent or fired after close', () => {
    const h = harness();
    h.pages.fetch(INCIDENTIO, 'Codex', h.cb);
    h.pages.close();
    h.sent[0].json({summary: SUMMARY});
    h.pages.fetch(STATUSPAGE, 'Everything', h.cb);
    assert.equal(h.sent.length, 1);
    assert.deepEqual(h.results, []);
});

const interval = (name, rank, daysAgo, ongoing = false) =>
    ({name, rank, start: NOW - (daysAgo + 1) * 86400000, end: NOW - daysAgo * 86400000, ongoing});

test('status summary: the worst ongoing incident gives the state and the name', () => {
    const summary = statusSummary([
        interval('Slow logins', 1, 0, true),
        interval('API down', 3, 0, true),
        interval('Partial outage', 2, 0, true),
    ], NOW);
    assert.deepEqual(summary, {now: {text: 'Critical incident', sev: 'crit'}, incident: 'API down', count: 3});
    const stateOf = rank => statusSummary([interval('One', rank, 0, true)], NOW).now;
    assert.deepEqual(stateOf(1), {text: 'Minor incident', sev: 'warn'});
    assert.deepEqual(stateOf(2), {text: 'Major incident', sev: 'crit'});
});

test('status summary: counts the distinct names inside the 45 days', () => {
    const intervals = [
        interval('API errors', 1, 1), interval('API errors', 2, 3),
        interval('On the edge', 1, 45), interval('Too old', 3, 46),
    ];
    assert.equal(statusSummary(intervals, NOW).count, 2);
    assert.equal(statusSummary(intervals, NOW, 2).count, 1);
});

test('status summary: operational when nothing is ongoing', () => {
    const operational = {text: 'Operational', sev: 'ok'};
    assert.deepEqual(statusSummary([interval('API errors', 3, 1)], NOW),
        {now: operational, incident: null, count: 1});
    assert.deepEqual(statusSummary(undefined, NOW), {now: operational, incident: null, count: 0});
});
