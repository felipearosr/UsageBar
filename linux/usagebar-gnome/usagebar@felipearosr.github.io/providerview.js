// Pure views of a provider: what its row on the All tab says, and what its
// detail says. No gi:// imports, so node can test them.

import {rowActions, soleAccount} from './accountactions.js';
import {ordinalLabel} from './accountlabels.js';
import {agoText} from './accounts.js';
import {rowSwitchView, soleSwitchAccount} from './accountswitch.js';
import {chartModelColors, withoutHiddenModels} from './modelprefs.js';
import {colorHex, defaultColor} from './panelmetrics.js';
import {
    antigravityOverviewExtras, barKey, extraWindowsOf, feedBadge, paceOf, paceSplitOf, windowLabel, windowsOf,
    worstPercent,
} from './payload.js';
import {planLabel} from './planlabel.js';
import {describeIssue} from './providerissues.js';
import {PROVIDER_META} from './providermeta.js';
import {
    compactWindowLabel, firstResetText, humanizeSecs, resetText, severity, shortResetText,
} from './quotatext.js';
import {providerDisplayName} from './renderstate.js';
import {chartPoints, fmtUSD, trendView} from './spendview.js';
import {STATUS_DAYS, statusSummary} from './statusfeeds.js';
import {feedHint, suggestFeed} from './statuslinefeed.js';

// Width in px of the All tab's mini bars.
export const COMPACT_TRACK_WIDTH = 24;

// How many windows fit on one line of the All tab; the rest are its "+N".
const MAX_LINE_WINDOWS = 4;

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

// Where the Spend of the providers priced from local logs comes from.
const COST_HINTS = {
    codex: 'Estimated from local Codex logs for the selected account.',
    claude: 'Estimated from local logs · may differ from your bill',
};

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

// An account's rename, remove and Switch or Re-authenticate buttons, as
// {structure, text}, both null without any. `key` tells its controls from
// another account's on the same card.
function actionsView(account, provider, switchView, {accounts}) {
    const {kinds, capabilities} = accounts;
    const {rename, remove} = rowActions(account, {provider, kinds, capabilities});
    if (!rename && !remove && !switchView.button)
        return {structure: null, text: null};
    const name = account.label ?? 'this account';
    const label = account.label ?? null;
    return {
        structure: {
            key: account.id ?? account.ordinal ?? '',
            id: account.id ?? null,
            rename,
            remove,
            switch: switchView.button ? switchView.reauthenticate ? 'reauthenticate' : 'switch' : null,
        },
        text: {
            label,
            switch: switchView.button ? {
                enabled: switchView.enabled,
                name: switchView.reauthenticate
                    ? `Re-authenticate ${name} in Claude Code` : `Switch Claude Code to ${name}`,
            } : null,
        },
    };
}

// The progress and error of an account's switch, as {structure, text}, both
// null for neither.
function switchLinesView({progress, error}) {
    if (!progress && !error)
        return {structure: null, text: null};
    return {
        structure: {progress: !!progress, error: !!error},
        text: {progress: progress ?? '', error: error ?? ''},
    };
}

// What can be done with one account ({id, ordinal, label, active, row}), and
// how its switch is going.
function accountControls(account, provider, context) {
    const {capabilities, switchState} = context.accounts;
    const switchView = rowSwitchView(account,
        {provider, state: switchState, capabilities, hidePersonalInfo: context.display.hidePersonalInfo});
    return {
        actions: actionsView(account, provider, switchView, context),
        switchLines: switchLinesView(switchView),
    };
}

// On a single-account card the only account has no block of its own: a key
// account's rename and remove, or a lone claude-swap slot's Re-authenticate,
// sit at the end of the head, and the switch's lines below it.
function headControlSections(row, context) {
    const multi = !!context.accountCard?.multi;
    const account = multi ? null
        : soleAccount(row, multi, context.accounts.lists?.get(row.provider),
            {hidePersonalInfo: context.display.hidePersonalInfo}) ?? soleSwitchAccount(row);
    if (!account)
        return [emptySection('headActions'), emptySection('switchLines')];
    const {actions, switchLines} = accountControls(account, row.provider, context);
    return [{id: 'headActions', ...actions}, {id: 'switchLines', ...switchLines}];
}

// One Provider Account's block on a card with several: its label, plan and
// freshness, then its own actions, error and Quota.
function accountView(account, provider, context) {
    const {actions, switchLines} = accountControls(account, provider, context);
    const [error, windows] = quotaSections(account.row, context);
    const plan = planLabel(account.row, providerDisplayName(provider, context.names),
        PROVIDER_META[provider]?.planLabels);
    const updated = account.updatedAt === null
        ? '' : `updated ${agoText(Math.max(0, context.now - account.updatedAt) / 1000)}`;
    return {
        structure: {
            key: account.id ?? account.ordinal ?? '',
            active: !!account.active,
            stale: !!account.stale,
            plan: !!plan,
            updated: !!updated,
            actions: actions.structure,
            switchLines: switchLines.structure,
            error: error.structure,
            windows: windows.structure,
        },
        text: {
            label: account.label ?? ordinalLabel(account.ordinal ?? 1),
            plan: plan ?? '',
            status: [account.active && 'Active', account.stale && 'Stale'].filter(Boolean).join(' · '),
            updated,
            actions: actions.text,
            switchLines: switchLines.text,
            error: error.text,
            windows: windows.text,
        },
    };
}

function accountsSection(row, context) {
    if (!context.accountCard?.multi)
        return emptySection('accounts');
    const views = context.accountCard.accounts.map(account => accountView(account, row.provider, context));
    return {
        id: 'accounts',
        structure: {accounts: views.map(({structure}) => structure)},
        text: {accounts: views.map(({text}) => text)},
    };
}

// Codex limit-reset credits (usage.codexResetCredits, oauth source only): how
// many are available and when the next one expires. Null when there are none.
function resetCreditsText(row, {now, strings}) {
    const resetCredits = row.usage?.codexResetCredits;
    if (!resetCredits)
        return null;
    const available = (resetCredits.credits ?? []).filter(credit => credit.status === 'available');
    const count = resetCredits.availableCount ?? available.length;
    if (!count)
        return null;
    const expiries = available.map(credit => Date.parse(credit.expires_at)).filter(at => !Number.isNaN(at));
    let expiry = '';
    if (expiries.length) {
        const secs = (Math.min(...expiries) - now) / 1000;
        expiry = secs <= 0 ? 'Next expires now' : `Next expires in ${humanizeSecs(secs, strings)}`;
    }
    return {reset: count === 1 ? '1 reset available' : `${count} resets available`, expiry};
}

// The reset credits and the generic credits balance (row.credits.remaining:
// Cursor's on-demand budget and the like), which are unrelated.
function creditsSection(row, context) {
    if (!context.display.showExtras)
        return emptySection('credits');
    const resetCredits = resetCreditsText(row, context);
    const remaining = row.credits?.remaining ?? null;
    if (!resetCredits && remaining === null)
        return emptySection('credits');
    const text = {
        reset: resetCredits?.reset ?? '',
        expiry: resetCredits?.expiry ?? '',
        balance: remaining === null ? '' : fmtUSD(remaining),
    };
    return {
        id: 'credits',
        structure: {reset: !!text.reset, expiry: !!text.expiry, balance: !!text.balance},
        text,
    };
}

function spendSection({kpis, note}) {
    if (!kpis && !note)
        return emptySection('spend');
    return {
        id: 'spend',
        structure: {kpis: kpis?.length ?? 0, note: !!note},
        text: {kpis: (kpis ?? []).map(({title, value}) => ({title, value})), note: note ?? ''},
    };
}

// The daily trend, without the hidden models. The drawing is made of its data,
// so all of it is structure: new data rebuilds the chart.
function chartSection({provider}, {today, spend, display}) {
    const points = withoutHiddenModels(chartPoints(spend.report, today), provider, display.hiddenModels);
    if (!points)
        return emptySection('chart');
    const brand = PROVIDER_META[provider]?.color ?? null;
    const colors = chartModelColors(provider,
        {points, catalog: display.knownModels, overrides: display.modelColors, brand});
    return {id: 'chart', structure: trendView(points, colors, brand), text: {}};
}

// Credits and Spend in the picked Machine scope, below a divider. A balance
// or a chart without a legend has never had the divider on its own.
function spendSections(row, context) {
    const credits = creditsSection(row, context);
    const chart = chartSection(row, context);
    const divided = credits.structure?.reset || context.spend.kpis || chart.structure?.legend;
    const hint = context.spend.report ? COST_HINTS[row.provider] : null;
    return [
        divided ? {id: 'divider', structure: {}, text: {}} : emptySection('divider'),
        credits,
        spendSection(context.spend),
        chart,
        hint ? {id: 'spendHint', structure: {}, text: {text: hint}} : emptySection('spendHint'),
    ];
}

// Everything a provider's detail says, as sections in the order they are
// drawn; the ids are always the same. `structure` and `text` split as in
// compactRowView, per section. With several Provider Accounts the errors and
// windows are in the 'accounts' section instead, one entry per account.
// Whatever the detail draws must be in here: it is only redrawn when its view
// changes.
export function providerCardView(row, context) {
    const quota = context.accountCard?.multi
        ? [emptySection('error'), emptySection('windows')] : quotaSections(row, context);
    return {
        sections: [
            headSection(row, context),
            ...headControlSections(row, context),
            statusSection(row, context),
            ...quota,
            accountsSection(row, context),
            ...spendSections(row, context),
        ],
    };
}

// What to do with each section of an open detail drawn from `previous` (null
// for none) so it shows `next`: nothing ('same'), update its text ('text'), or
// build it again ('rebuild'). This alone decides what is redrawn.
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

// Which control gets the focus after a rebuild. `before` and `after` are the
// card's control ids in order, `id` the one that had the focus: itself if it
// is still there, else the next one that is, else the closest one before it,
// else the first. Null when no control is left.
export function nextControl(before, id, after) {
    if (after.includes(id))
        return id;
    const index = before.indexOf(id);
    const left = other => after.includes(other);
    const next = index < 0 ? undefined
        : before.slice(index + 1).find(left) ?? before.slice(0, index).findLast(left);
    return next ?? after[0] ?? null;
}
