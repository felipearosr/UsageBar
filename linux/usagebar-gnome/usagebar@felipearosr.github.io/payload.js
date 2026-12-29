// Pure /usage row and window helpers. Times are milliseconds since the epoch.

export function paceOf(row, slot) {
    return row.pace ? [row.pace.primary, row.pace.secondary, row.pace.tertiary][slot] ?? null : null;
}

export function resetSecs(w, now = Date.now()) {
    if (!w?.resetsAt)
        return null;
    const at = Date.parse(w.resetsAt);
    return Number.isNaN(at) ? null : (at - now) / 1000;
}

// Antigravity's named Quota windows (Gemini and Claude/GPT, 5-hour and weekly)
// arrive as extras whose ids start with this.
const ANTIGRAVITY_SUMMARY_PREFIX = 'antigravity-quota-summary-';

function isAntigravitySummary(x) {
    return typeof x?.id === 'string' && x.id.startsWith(ANTIGRAVITY_SUMMARY_PREFIX);
}

function hasAntigravitySummary(row) {
    return row.provider === 'antigravity' && (row.usage?.extraRateWindows ?? []).some(isAntigravitySummary);
}

// The standard slots. Empty for an Antigravity row with named windows even
// though it has Quota: ask quotaWindowsOf whether a row has any.
export function windowsOf(row) {
    const u = row.usage;
    if (!u)
        return [];
    // Primary and secondary only repeat two of the named windows here.
    if (hasAntigravitySummary(row))
        return [];
    return [u.primary, u.secondary, u.tertiary]
        .map((w, slot) => ({w, slot}))
        .filter(({w}) => w && !w.isSyntheticPlaceholder && w.usedPercent !== null &&
                w.usedPercent !== undefined);
}

// The opt-in Claude Code quota feed (docs/claude-statusline-feed.md) answers
// with the label of the record it read: the user's own statusLine, T3 Code's
// provider logs, or Orca (release or dev build). The card names that record.
const FEED_BADGES = {
    'statusline': 'statusLine',
    't3code': 'T3 Code',
    'orca': 'Orca',
    'orca-dev': 'Orca dev',
};

function feedOrigin(source) {
    if (typeof source !== 'string')
        return null;
    const origin = source.endsWith('-stale') ? source.slice(0, -'-stale'.length) : source;
    return Object.hasOwn(FEED_BADGES, origin) ? origin : null;
}

// Rows serve answered from the Claude Code quota feed, fresh or stale.
export function isStatusLineSource(row) {
    return feedOrigin(row?.source) !== null;
}

// The card's badge for a feed row ('statusLine', 'T3 Code', ...); null otherwise.
export function feedBadge(row) {
    const origin = feedOrigin(row?.source);
    return origin === null ? null : FEED_BADGES[origin];
}

// Rows serve answered from an old feed reading while OAuth was rate limited, or from claude-swap's
// last good list (or a slot's last-known usage) while its live numbers were unavailable.
export function isStaleSource(row) {
    const source = row?.source;
    return source === 'claude-swap-stale' ||
        (typeof source === 'string' && source.endsWith('-stale') && feedOrigin(source) !== null);
}

// Antigravity sends a window it has no reading for as 0% with usageKnown false.
function isUnknownExtra(row, x) {
    return row.provider === 'antigravity' && x.usageKnown === false;
}

export function extraWindowsOf(row) {
    return (row.usage?.extraRateWindows ?? []).filter(x => x?.window && !isUnknownExtra(row, x));
}

// The extras extraWindowsOf leaves out because their usage is unknown.
export function unknownExtrasOf(row) {
    return (row.usage?.extraRateWindows ?? []).filter(x => x?.window && isUnknownExtra(row, x));
}

// The windows a stale row keeps its Quota by, and reset texts read: the
// standard slots, or Antigravity's named windows when it sends them. Other
// extras are left out here, though worstWindow counts them.
export function quotaWindowsOf(row) {
    if (!hasAntigravitySummary(row))
        return windowsOf(row).map(({w}) => w);
    return extraWindowsOf(row).filter(isAntigravitySummary).map(x => x.window)
        .filter(w => w.usedPercent !== null && w.usedPercent !== undefined);
}

// The id names the model family; the title decides only when the id does not.
function isGeminiWindow({id, title}) {
    const key = String(id ?? '').toLowerCase();
    if (key.includes('gemini'))
        return true;
    if (key.includes('3p') || key.includes('third-party'))
        return false;
    return String(title ?? '').toLowerCase().includes('gemini');
}

// An Antigravity row's extras of one family: Gemini, or everything else.
export function antigravityOverviewExtras(row, gemini) {
    return extraWindowsOf(row).filter(x => isGeminiWindow(x) === Boolean(gemini));
}

// The windows an All-tab row's reset text may come from: for Antigravity's
// named windows, only the family whose bars the row shows.
export function overviewResetWindows(row, gemini) {
    const windows = quotaWindowsOf(row);
    if (!hasAntigravitySummary(row))
        return windows;
    const shown = antigravityOverviewExtras(row, gemini).map(x => x.window);
    return windows.filter(w => shown.includes(w));
}

// Stable per-bar identity shared by the card renderer and the prefs catalog,
// so a "provider:key" entry in hidden-windows removes the right bar. Standard
// slots key off their slot index; extra windows off their id (fallback title).
export function barKey(provider, {slot, extra} = {}) {
    const key = extra ? `x:${extra.id ?? extra.title}` : `w${slot}`;
    return `${provider}:${key}`;
}

export function isLongWindow(w, now = Date.now()) {
    if (w.windowMinutes !== null && w.windowMinutes !== undefined)
        return w.windowMinutes >= 1440;
    return (resetSecs(w, now) ?? 0) > 86400;
}

export function windowLabel(minutes, slot) {
    if (minutes === null || minutes === undefined)
        return ['Session', 'Weekly', 'Monthly'][slot] ?? 'Window';
    if (minutes >= 40000)
        return 'Monthly';
    if (minutes >= 9000)
        return 'Weekly';
    if (minutes >= 1440)
        return `${Math.ceil(minutes / 1440)}-day`;
    if (slot === 0)
        return `Session (${Math.ceil(minutes / 60)}h)`;
    if (minutes >= 60)
        return `${Math.ceil(minutes / 60)}h`;
    return `${minutes}m`;
}

// The row's most-used window (standard slots and extras alike), or null:
// the window its panel chip shows. windowsOf already drops unknown
// percents; extras need the same filter.
export function worstWindow(row) {
    const wins = [
        ...windowsOf(row).map(({w}) => w),
        ...extraWindowsOf(row).map(x => x.window)
            .filter(w => w.usedPercent !== null && w.usedPercent !== undefined),
    ];
    return wins.reduce((a, b) => !a || b.usedPercent > a.usedPercent ? b : a, null);
}

export function worstPercent(row) {
    return worstWindow(row)?.usedPercent ?? null;
}

// A row of one Provider Account (serve's /usage?accounts=all).
export function hasAccountId(row) {
    return typeof row?.accountId === 'string' && row.accountId !== '';
}

// A copy of one provider's rows in a stable order: rows with an accountId by
// that id, then the rest in row order. Serve keeps account ids across
// refreshes, so neither response order nor Hide Personal Info's ordinal
// sort changes it.
export function byAccountId(rows) {
    return rows.map((row, index) => ({row, index})).sort((a, b) => {
        const x = hasAccountId(a.row) ? a.row.accountId : null;
        const y = hasAccountId(b.row) ? b.row.accountId : null;
        if (x !== null && y !== null && x !== y)
            return x < y ? -1 : 1;
        if ((x === null) !== (y === null))
            return x === null ? 1 : -1;
        return a.index - b.index;
    }).map(entry => entry.row);
}

// The row of one provider's Provider Accounts that the popover, panel chip
// and notifications treat as the provider's own: the active account, else
// the first with Quota (no error), else the first, in byAccountId order.
export function primaryRow(rows) {
    const ordered = byAccountId(rows);
    return ordered.find(row => row.active === true) ?? ordered.find(row => !row.error) ?? ordered[0];
}

// Where a usage window bar splits for pace: at the pace's expected usage, and
// whether usage is past it (in deficit). Null when there is no numeric pace or
// usage is on track, matching the macOS bar, which hides its pace marker then.
export function paceSplitOf(pace, usedPercent) {
    const expected = pace?.expectedUsedPercent;
    if (typeof expected !== 'number' || !Number.isFinite(expected) || expected <= 0 || expected >= 100)
        return null;
    if (pace.stage === 'onTrack')
        return null;
    const deficit = typeof pace.deltaPercent === 'number'
        ? pace.deltaPercent > 0
        : typeof usedPercent === 'number' && usedPercent > expected;
    return {at: expected, deficit};
}
