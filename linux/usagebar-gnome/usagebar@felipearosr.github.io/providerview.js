// Pure views of a provider: what its row on the All tab says, and what its
// detail says. No gi:// imports, so node can test them.

import {colorHex, defaultColor} from './panelmetrics.js';
import {
    antigravityOverviewExtras, barKey, extraWindowsOf, feedBadge, paceOf, paceSplitOf, windowLabel, windowsOf,
    worstPercent,
} from './payload.js';
import {planLabel} from './planlabel.js';
import {describeIssue} from './providerissues.js';
import {PROVIDER_META} from './providermeta.js';
import {compactWindowLabel, firstResetText, resetText, severity, shortResetText} from './quotatext.js';
import {providerDisplayName} from './renderstate.js';
import {STATUS_DAYS, statusSummary} from './statusfeeds.js';
import {feedHint, suggestFeed} from './statuslinefeed.js';

// Width in px of the All tab's mini bars.
export const COMPACT_TRACK_WIDTH = 24;

// How many windows fit on one line of the All tab; the rest are its "+N".
const MAX_LINE_WINDOWS = 4;

// What the detail's credits draw from a row, as one string: they are rebuilt
// when this changes.
export function detailCreditsKey(row) {
    const resetCredits = row.usage?.codexResetCredits;
    return JSON.stringify({
        resetCredits: resetCredits ? {
            availableCount: resetCredits.availableCount,
            credits: (resetCredits.credits ?? []).map(c => ({
                status: c.status,
                expiresAt: c.expires_at,
            })),
        } : null,
        creditsRemaining: row.credits?.remaining,
    });
}

// What a Provider Account's block on the detail draws from its row, as one
// string: the blocks are rebuilt when this changes. It only keys those blocks:
// the rest of the detail goes by providerCardView and detailCreditsKey.
// Anything a block starts to draw from the row must be added here, or it only
// shows up at the next countdown step.
export function detailPayloadKey(row) {
    const usage = row.usage ?? {};
    const windowKey = window => window ? {
        usedPercent: window.usedPercent,
        resetsAt: window.resetsAt,
        resetDescription: window.resetDescription,
        windowMinutes: window.windowMinutes,
        isSyntheticPlaceholder: !!window.isSyntheticPlaceholder,
    } : null;
    const paceKey = pace => pace ? {
        summary: pace.summary,
        stage: pace.stage,
        expectedUsedPercent: pace.expectedUsedPercent,
        deltaPercent: pace.deltaPercent,
    } : null;
    return JSON.stringify({
        provider: row.provider,
        planDisplayName: row.planDisplayName,
        feedBadge: feedBadge(row),
        stale: !!row.stale,
        error: row.error ? {
            kind: row.error.kind,
            message: row.error.message,
            code: row.error.code,
        } : null,
        usage: {
            loginMethod: usage.loginMethod,
            identityLoginMethod: usage.identity?.loginMethod,
            primary: windowKey(usage.primary),
            secondary: windowKey(usage.secondary),
            tertiary: windowKey(usage.tertiary),
            extras: extraWindowsOf(row).map(x => ({
                id: x.id,
                title: x.title,
                window: windowKey(x.window),
            })),
        },
        pace: [0, 1, 2].map(slot => paceKey(paceOf(row, slot))),
        credits: detailCreditsKey(row),
    });
}

// Whether an Antigravity line shows its Gemini windows or its Claude/GPT ones.
function showsGemini(display) {
    return display.antigravityOverviewGemini !== false;
}

// The extra windows a provider's line shows next to its standard ones
// (`slots`), as [{label, w}] split into those that lead the line and those
// that follow.
function lineExtras(row, slots, display) {
    // Antigravity has one set of extras per model family: show one family.
    const shown = row.provider === 'antigravity'
        ? antigravityOverviewExtras(row, showsGemini(display)) : extraWindowsOf(row);
    const extras = shown
        .filter(x => !display.hiddenWindows.has(barKey(row.provider, {extra: x})))
        .map(x => ({id: x.id, title: x.title, label: compactWindowLabel(x.title ?? x.id), w: x.window}));
    switch (row.provider) {
    case 'antigravity':
        return {before: [], after: extras};
    case 'codex': {
        // A 5-hour extra stands in for a missing session window, so it goes first.
        const has5h = slots.some(item => item.label === '5h');
        const standsIn = x => !has5h && x.label === '5h';
        return {
            before: extras.filter(standsIn).reverse(),
            after: display.showExtras ? extras.filter(x => !standsIn(x)) : [],
        };
    }
    case 'claude': {
        const isRoutine = x => x.id?.includes('routine') || x.title?.toLowerCase().includes('routine');
        return {
            before: [],
            after: extras.filter(x => !isRoutine(x) && (x.label === 'Fable' || display.showExtras)),
        };
    }
    default:
        return {before: [], after: display.showExtras ? extras : []};
    }
}

// The windows on a row's line and how many didn't fit. Windows with distinct
// labels go first; repeated labels only fill the places left.
function lineWindows(row, display) {
    const slots = windowsOf(row)
        .filter(({slot}) => !display.hiddenWindows.has(barKey(row.provider, {slot})))
        .map(({w, slot}) => ({label: compactWindowLabel(windowLabel(w.windowMinutes, slot)), w}));
    const {before, after} = lineExtras(row, slots, display);
    const all = [...before, ...slots, ...after];
    const firstOfLabel = all.filter((item, index) =>
        all.findIndex(other => other.label === item.label) === index);
    const repeated = all.filter(item => !firstOfLabel.includes(item));
    const windows = [...firstOfLabel, ...repeated].slice(0, MAX_LINE_WINDOWS);
    return {windows, hidden: all.length - windows.length};
}

function windowText(w, stale, {strings, thresholds, display}) {
    const known = w.usedPercent !== null && w.usedPercent !== undefined;
    const used = known ? Math.max(0, Math.min(100, Math.round(w.usedPercent))) : 0;
    return {
        percent: known ? `${display.barsShowUsed ? used : 100 - used}%` : strings.unavailable,
        // The bar always fills with the used percent, even when the text says what is left.
        bar: used > 0 ? Math.max(2, Math.round(COMPACT_TRACK_WIDTH * used / 100)) : 0,
        severity: severity(used, stale || !known, thresholds),
    };
}

// The rows behind a compact row's lines: the row's own, or on a multi-account
// card one per Provider Account (the popover's row standing in for the primary
// account), each with its account's dot color: the color of the account's
// first tag on the panel chip (panelmetrics.js), else its default color.
function compactLines(row, card, panelMetrics) {
    if (!card?.multi)
        return [{row, dot: null}];
    return card.accounts.map(account => {
        const tags = panelMetrics.filter(metric => metric.p === row.provider && metric.a === (account.id ?? ''));
        const tag = tags.find(metric => metric.on && metric.letter) ?? tags[0];
        return {
            row: account.row === card.row ? row : account.row,
            dot: colorHex(tag?.color ?? defaultColor(account.ordinal ?? 1)),
        };
    });
}

// One line's {structure, text}. Null for a row without windows whose card has
// one Provider Account: its subtitle already says what's wrong. On a card with
// several, each line says it itself and ends with its own reset, since they
// reset at different times.
function lineView({row, dot}, context, resetOptions) {
    const {windows, hidden} = lineWindows(row, context.display);
    if (!windows.length && !dot)
        return null;
    const more = hidden > 0 ? `+${hidden}` : '';
    const note = windows.length ? ''
        : describeIssue(row, row.provider)?.label ?? context.strings.unavailable;
    const reset = dot && windows.length ? shortResetText(row, resetOptions) : '';
    return {
        structure: {dot, windows: windows.map(({label}) => label), more: !!more, note: !!note, reset: !!reset},
        text: {windows: windows.map(({w}) => windowText(w, row.stale, context)), more, note, reset},
    };
}

// Everything a provider's row on the All tab says. `structure` is which
// widgets it has: when it changes the row is rebuilt. `text` is what an open
// row updates in place, so percents, countdowns and wording belong there.
export function compactRowView(row, context) {
    const {now, strings, names, display, accountCard} = context;
    const resetOptions = {now, strings, absoluteResets: display.absoluteResets, gemini: showsGemini(display)};
    const name = providerDisplayName(row.provider, names);
    const issue = describeIssue(row, name);
    const subtitle = issue?.label ?? (accountCard?.multi ? '' : firstResetText(row, resetOptions));
    const lines = compactLines(row, accountCard, display.panelMetrics)
        .map(line => lineView(line, context, resetOptions))
        .filter(line => line !== null);
    return {
        structure: {
            provider: row.provider,
            subtitle: !!subtitle,
            lines: lines.map(line => line.structure),
        },
        text: {
            name,
            plan: planLabel(row, name, PROVIDER_META[row.provider]?.planLabels),
            // Rows waiting on the user fade back so the banner leads.
            faded: issue?.group === 'action',
            subtitle,
            subtitleTone: issue?.tone ?? null,
            lines: lines.map(line => line.text),
        },
    };
}

// Whether a row drawn from view `a` can show view `b` by updating its text.
export function sameStructure(a, b) {
    return JSON.stringify(a.structure) === JSON.stringify(b.structure);
}

// ---------- the provider detail ----------

// Providers whose extra windows are core Quota: "show extras" doesn't hide them.
const CORE_EXTRAS = new Set(['antigravity', 'codex', 'claude']);

// A provider's public status page, or null.
export function statusPageUrl(provider) {
    const meta = PROVIDER_META[provider];
    return meta?.statusPage ?? meta?.statusLink ?? null;
}

// A section that draws nothing keeps its place, with neither structure nor text.
function emptySection(id) {
    return {id, structure: null, text: null};
}

// The status dot's tooltip and color. Null until the feed has been fetched.
function statusDotText(status, name, now) {
    if (!status)
        return null;
    const {now: current, count} = statusSummary(status.intervals, now);
    const scope = status.scope && status.scope !== 'Everything' ? status.scope : name;
    const incidents = count === 1 ? '1 incident' : `${count} incidents`;
    return {
        text: `${scope} · ${current.text} · ${incidents} in ${STATUS_DAYS} days`,
        severity: current.sev,
    };
}

function headSection(row, {now, thresholds, names, accountCard, status}) {
    const name = providerDisplayName(row.provider, names);
    const multi = !!accountCard?.multi;
    const worst = worstPercent(row);
    // With several Provider Accounts each account's block names its own plan;
    // one in the head would read as the provider's, so it is left out. The
    // head's percent is one account's (the card's row): say which.
    const plan = multi ? '' : planLabel(row, name, PROVIDER_META[row.provider]?.planLabels);
    const headAccount = multi && worst !== null
        ? accountCard.accounts.find(account => account.row === row || (account.id && account.id === row.accountId))
        : null;
    const text = {
        name,
        plan,
        status: statusDotText(status, name, now),
        badge: feedBadge(row) ?? '',
        account: headAccount?.label ?? '',
        percent: worst !== null ? `${Math.round(worst)}%` : '',
        severity: worst !== null ? severity(worst, row.stale, thresholds) : null,
    };
    return {
        id: 'head',
        structure: {
            provider: row.provider,
            plan: !!text.plan,
            status: !!text.status,
            stale: !!row.stale,
            badge: !!text.badge,
            account: !!text.account,
            percent: !!text.percent,
        },
        text,
    };
}

// The banner of an ongoing incident, which opens the status page.
function statusSection(row, {now, status}) {
    if (!status)
        return emptySection('status');
    const {now: current, incident} = statusSummary(status.intervals, now);
    if (current.sev === 'ok')
        return emptySection('status');
    return {
        id: 'status',
        structure: {url: statusPageUrl(row.provider)},
        text: {
            label: incident ? `${current.text} · ${incident}` : current.text,
            severity: current.sev,
        },
    };
}

function errorSection(row, {names, feedHealth, retrying}) {
    const issue = describeIssue(row, providerDisplayName(row.provider, names));
    if (!issue)
        return emptySection('error');
    const hint = suggestFeed(row, issue.state, feedHealth) ? feedHint(feedHealth) : '';
    return {
        id: 'error',
        structure: {
            action: issue.login ? 'signIn' : 'retry',
            argv: issue.login ?? null,
            // Signing in has no busy state.
            retrying: !issue.login && !!retrying,
            hint: !!hint,
        },
        text: {
            label: issue.label,
            tone: issue.tone,
            urgent: issue.group === 'action',
            summary: issue.summary,
            hint,
        },
    };
}

// The backend summary is "<verdict> | Expected N% used | <eta>" (older builds
// use " · " and omit the middle). The ETA joins the verdict only when it runs
// out before reset ("Lasts until reset" is the normal case and is left out).
function paceText(pace) {
    if (!pace?.summary)
        return '';
    const parts = pace.summary.replace(/^Pace:\s*/, '').split(/\s+[|·]\s+/);
    const eta = parts.length > 1 ? parts[parts.length - 1] : '';
    return /^runs out/i.test(eta)
        ? `${parts[0]} · ${eta.charAt(0).toLowerCase()}${eta.slice(1)}` : parts[0];
}

// The windows of a row's detail, as [{label, w, pace}]: the standard ones, then
// the extra named limits (per-model bars and the like), which have no pace.
function detailWindows(row, display) {
    const shown = key => !display.hiddenWindows.has(barKey(row.provider, key));
    const slots = windowsOf(row)
        .filter(({slot}) => shown({slot}))
        .map(({w, slot}) => ({label: windowLabel(w.windowMinutes, slot), w, pace: paceOf(row, slot)}));
    if (!display.showExtras && !CORE_EXTRAS.has(row.provider))
        return slots;
    const extras = extraWindowsOf(row)
        .filter(x => shown({extra: x}))
        .map(x => ({label: x.title ?? x.id, w: x.window, pace: null}));
    return [...slots, ...extras];
}

function detailWindowText({w, pace}, stale, {now, strings, thresholds, display}) {
    const known = w.usedPercent !== null && w.usedPercent !== undefined;
    const used = known ? Math.min(100, Math.max(0, w.usedPercent)) : 0;
    const rounded = Math.round(used);
    const split = known ? paceSplitOf(pace, used) : null;
    let percent = strings.unavailable;
    if (known)
        percent = display.barsShowUsed ? strings.used(rounded) : strings.remaining(100 - rounded);
    return {
        percent,
        // The bar always fills with the used percent, even when the text says what is left.
        used,
        severity: severity(used, stale || !known, thresholds),
        split,
        pace: paceText(pace),
        deficit: !!split?.deficit && !stale,
        reset: resetText(w, {now, strings, absoluteResets: display.absoluteResets}),
    };
}

function windowsSection(row, context) {
    const windows = detailWindows(row, context.display);
    if (!windows.length)
        return emptySection('windows');
    const texts = windows.map(item => detailWindowText(item, row.stale, context));
    return {
        id: 'windows',
        structure: {
            windows: windows.map(({label}, i) => ({
                label,
                split: !!texts[i].split,
                foot: !!(texts[i].pace || texts[i].reset),
                reset: !!texts[i].reset,
            })),
        },
        text: {windows: texts},
    };
}

// One row's error banner and Quota windows, as sections: the detail's own, or
// those of a Provider Account's block.
export function quotaSections(row, context) {
    return [errorSection(row, context), windowsSection(row, context)];
}

// What a provider's detail says, down to its Quota windows, as sections in the
// order they are drawn. `structure` and `text` split as in compactRowView, per
// section. With several Provider Accounts the errors and windows are in the
// account blocks instead.
export function providerCardView(row, context) {
    const quota = context.accountCard?.multi
        ? [emptySection('error'), emptySection('windows')] : quotaSections(row, context);
    return {sections: [headSection(row, context), statusSection(row, context), ...quota]};
}

// What to do with each section of an open detail drawn from `previous` (null
// for none) so it shows `next`: nothing, update its text, or rebuild it.
export function cardChanges(previous, next) {
    const before = new Map((previous?.sections ?? []).map(section => [section.id, section]));
    const after = new Map(next.sections.map(section => [section.id, section]));
    const change = (a, b) => {
        if (!a || !b || !sameStructure(a, b))
            return 'rebuild';
        return JSON.stringify(a.text) === JSON.stringify(b.text) ? 'same' : 'text';
    };
    return Object.fromEntries([...new Set([...after.keys(), ...before.keys()])]
        .map(id => [id, change(before.get(id), after.get(id))]));
}
