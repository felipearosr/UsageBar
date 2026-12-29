// Pure views of a provider: what its row on the All tab says, and the key of its
// detail. No gi:// imports, so node can test them.

import {colorHex, defaultColor} from './panelmetrics.js';
import {
    antigravityOverviewExtras, barKey, extraWindowsOf, feedBadge, paceOf, windowLabel, windowsOf,
} from './payload.js';
import {planLabel} from './planlabel.js';
import {describeIssue} from './providerissues.js';
import {PROVIDER_META} from './providermeta.js';
import {compactWindowLabel, firstResetText, severity, shortResetText} from './quotatext.js';
import {providerDisplayName} from './renderstate.js';

// Width in px of the All tab's mini bars.
export const COMPACT_TRACK_WIDTH = 24;

// How many windows fit on one line of the All tab; the rest are its "+N".
const MAX_LINE_WINDOWS = 4;

// What the detail card draws from a row, as one string: an open detail is
// rebuilt when this changes. Anything the card starts to draw from the row
// must be added here, or it only shows up at the next countdown step.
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
    const resetCredits = usage.codexResetCredits;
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
            resetCredits: resetCredits ? {
                availableCount: resetCredits.availableCount,
                credits: (resetCredits.credits ?? []).map(c => ({
                    status: c.status,
                    expiresAt: c.expires_at,
                })),
            } : null,
        },
        pace: [0, 1, 2].map(slot => paceKey(paceOf(row, slot))),
        creditsRemaining: row.credits?.remaining,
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
