// UsageBar — GNOME Shell extension (Linux port of CodexBar).
//
// Panel chips (one per provider, worst-window percent) opening an anchored
// popover with a tab strip ("All" + one tab per provider, each with a mini
// usage bar) above the detail area: all cards stacked on the All tab, a
// single card per provider tab — rate-window progress bars, reset
// countdowns, pace, cost (Today / 30 days, top models), a statuspage-style
// incident-history strip and links.
//
// Self-contained backend: supervises `codexbar serve` on a free loopback
// port (like the Tauri tray in ../codexbar-tray) and polls its usage and
// cost routes (serveclient.js). Payload models mirror Sources/CodexBarCLI/CLIPayloads.swift and
// CLICostCommand.swift; see ../codexbar-tray/fixtures/ for captures.

import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import GObject from 'gi://GObject';
import St from 'gi://St';
import Soup from 'gi://Soup';
import Clutter from 'gi://Clutter';
import Pango from 'gi://Pango';
import Shell from 'gi://Shell';

import {Extension} from 'resource:///org/gnome/shell/extensions/extension.js';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import * as Dialog from 'resource:///org/gnome/shell/ui/dialog.js';
import * as ModalDialog from 'resource:///org/gnome/shell/ui/modalDialog.js';
import * as PanelMenu from 'resource:///org/gnome/shell/ui/panelMenu.js';
import * as PopupMenu from 'resource:///org/gnome/shell/ui/popupMenu.js';

import {notificationTitle, planNotifications} from './notify.js';
import {planExpiryNotification} from './syncexpiry.js';
import {
    ACCOUNT_ROWS_CAPABILITY,
    accountsRenderKey,
    agoText,
    buildCards,
    forgetAccount,
    mergeStale,
    notificationRows,
    panelRows,
    primaryRows,
} from './accounts.js';
import {ordinalLabel} from './accountlabels.js';
import {chipExtras, colorHex, defaultColor, metricCards, metricCatalog, readMetrics} from './panelmetrics.js';
import {
    extraWindowsOf, feedBadge, isStatusLineSource, paceOf, paceSplitOf, resetSecs, windowLabel, windowsOf, worstPercent,
    worstWindow,
} from './payload.js';
import {limitedArgv} from './servelimit.js';
import {readServeMemory} from './servememoryfs.js';
import {ServeSupervisor} from './servesupervisor.js';
import {ServeClient} from './serveclient.js';
import {HttpTransport} from './httptransport.js';
import {ReportGate} from './reportgate.js';
import {CostSchedule, isCostTimeout} from './costschedule.js';
import {SyncMonitor} from './syncmonitor.js';
import {FakeServe} from './fakeserve.js';
import {EnrollmentLinkService} from './enrollmentbus.js';
import {PANEL_POSITIONS, panelPlacement} from './panelposition.js';
import {PROVIDER_META} from './providermeta.js';
import {
    claudeAccountConfigPaths,
    parseClaudeAccountPlan,
    planLabel,
    planOf,
    applyClaudeAccountPlan,
} from './planlabel.js';
import {capName, logoSvgIsWhite, readableBrandColor, recolorWhiteLogoSvg, surfaceColor} from './brandtext.js';
import {loginActionFor, terminalArgv} from './authlogin.js';
import {
    describeIssue,
    formatAge,
    GROUP_TITLES,
    ISSUE_GROUPS,
    issuesReport,
    summarizeIssues,
} from './providerissues.js';
import {
    buildCostDateRange,
    buildDailyCostRows,
    buildSummaryBarSegments,
    costChartMetricOptions,
    CostOverviewCache,
    costRangeOptions,
    formatSummaryUSD,
    LifetimeLookupCache,
    reconcileKeyed,
    RenderScheduler,
    selectCostChartProviders,
    summarizeCostRange,
    BAR_GAP,
    windowBarLayout,
} from './renderstate.js';
import {StatusPages} from './statusfeeds.js';
import {defaultScope, scopeMap} from './statusscopes.js';
import {
    cardCostReport,
    costScopeLabel,
    costScopeOptions,
    costSyncNotice,
    freshExpiresAt,
    machineDetailView,
    machinesView,
    scopedCostReports,
    scopedProviderKpis,
    scopeControlMode,
    scopedSpend,
    spendScopeDetails,
    spendScopeOptions,
} from './machinesync.js';
import {
    decodeCatalog,
    encodeCatalog,
    isModelHidden,
    modelCatalog,
    modelColors,
    withoutHiddenModels,
} from './modelprefs.js';
import {INSTALL_URL, MISSING_CLI} from './onboarding.js';
import {LOGO_PROMPT, wantsLogoPrompt} from './logopack.js';
import {
    downloadLogoPack,
    hasBundledLogos,
    installedLogoPack,
    logoPackDir,
    logoPackVersion,
} from './logoinstall.js';
import {providersVerb, readCliVersion, setEnabledVerb, withClaudeOAuth} from './cli.js';
import {createCliRunner} from './cliprocess.js';
import {
    REPLACES_CURRENT_NOTE,
    actionErrorText,
    addAction,
    addKeyRequest,
    cliLoginArgv,
    keyAccountActions,
    keyFormError,
    readAccounts,
    readKinds,
    removeRequest,
    renameFormError,
    renameRequest,
    rowActions,
    soleAccount,
    wantsAccounts,
    wantsKinds,
} from './accountactions.js';
import {
    claudeSwapConfigKey,
    idleSwitch,
    isBusy,
    rowSwitchView,
    soleSwitchAccount,
    startSwitch,
    switchAnswered,
    switchConfigChanged,
    switchRefreshed,
    switchRenderKey,
    switchRequest,
    switchTimedOut,
} from './accountswitch.js';
import {
    CLAUDE_SWAP_KIND,
    addHelperArgv,
    afterTerminal,
    detectRequest,
    installArgv,
    installConfirmLabel,
    installOfferText,
    nextStep,
    readDetect,
} from './claudeswapadd.js';
import {
    POLL_SECS as TERMINAL_POLL_SECS,
    addExitNotice,
    launchFailureText,
    markerPath,
    readMarker,
    watchState,
} from './terminalwatch.js';
import {feedHint, suggestFeed} from './statuslinefeed.js';
import {readFeedStatus} from './statuslinefeedfs.js';

const REQUEST_TIMEOUT_SECS = 120;
// A claude-swap switch is a credential transaction serve never cancels: its
// POST may wait this long before the row says "Still switching…", and the
// card reloads this long after that.
const SWITCH_TIMEOUT_SECS = 600;
const SWITCH_STILL_RELOAD_SECS = 60;
const FETCH_OK_SECS = 55;          // cache hits between serve refreshes
const FETCH_RETRY_SECS = 10;       // serve starting up / transient failure
const TICK_SECS = 30;              // countdown re-render while the menu is open
const COST_HISTORY_DAYS = 90;
const STATUS_TTL_SECS = 900;   // provider status pages refresh slowly
const STATUS_DAYS = 45;        // incident-count window for the status dot's tooltip
const BAR_WIDTH = 320;
// Height of the usage window bars and the spend summary bar.
const BAR_HEIGHT = 8;
const KPI_COL_WIDTH = 180; // left column of the 2x2 cost grid
const CHART_HEIGHT = 44; // daily cost/token trend bars
const TREND_CHART_DAYS = 30; // mini chart window, matching the macOS inline dashboard
const COST_HINTS = {
    codex: 'Estimated from local Codex logs for the selected account.',
    claude: 'Estimated from local logs · may differ from your bill',
};

// Per-provider dashboard/status URLs, status feeds and branding come from
// providermeta.js, generated out of CodexBarCore's ProviderDescriptors
// (regenerate with linux/usagebar-gnome/tools/gen-provider-meta.py until
// upstream's `config providers --format json` carries them).
//
// The dashboard link prefers the subscription page when the row reports a
// plan (loginMethod) — e.g. claude.ai usage for Max plans vs the API
// console for key users, matching the macOS app.
// Main.panel's box for a panel-position box name (panelposition.js).
function panelBox(name) {
    return {
        left: Main.panel._leftBox,
        center: Main.panel._centerBox,
        right: Main.panel._rightBox,
    }[name];
}

function providerLinks(row) {
    const meta = PROVIDER_META[row.provider];
    if (!meta)
        return null;
    const dashboard = (planOf(row) && meta.subscriptionDashboard) || meta.dashboard;
    const status = meta.statusPage ?? meta.statusLink;
    return dashboard || status ? {dashboard, status} : null;
}

// ---------- payload helpers (ported from codexbar-tray dist/app.js) ----------

// Stable per-bar identity shared by the card renderer and the prefs catalog,
// so a "provider:key" entry in hidden-windows removes the right bar. Standard
// slots key off their slot index; extra windows off their id (fallback title).
function barKey(provider, {slot, extra} = {}) {
    const key = extra ? `x:${extra.id ?? extra.title}` : `w${slot}`;
    return `${provider}:${key}`;
}

function compactWindowLabel(label) {
    const lower = (label || '').toLowerCase();
    if (lower.startsWith('gemini') && (lower.includes('5-hour') || lower.includes('5 hour') || lower.includes('5h') || lower.includes('session')))
        return '5h';
    if (lower.startsWith('gemini') && (lower.includes('weekly') || lower.includes('week') || lower.includes('7-day') || lower.includes('7d') || lower === 'wk'))
        return 'wk';
    if ((lower.includes('claude') || lower.includes('gpt') || lower.includes('3p')) && (lower.includes('5-hour') || lower.includes('5 hour') || lower.includes('5h') || lower.includes('session')))
        return '5h';
    if ((lower.includes('claude') || lower.includes('gpt') || lower.includes('3p')) && (lower.includes('weekly') || lower.includes('week') || lower.includes('7-day') || lower.includes('7d') || lower === 'wk'))
        return 'wk';
    if (lower.startsWith('gemini'))
        return 'Gemini';
    if (lower.includes('5-hour') || lower.includes('5 hour') || lower.includes('5h') || lower.includes('session'))
        return '5h';
    if (lower.includes('2-hour') || lower.includes('2 hour') || lower.includes('2h'))
        return '2h';
    if (lower.includes('hourly') || lower.includes('1-hour') || lower.includes('1 hour') || lower.includes('1h'))
        return '1h';
    if (lower.includes('weekly') || lower.includes('week') || lower.includes('7-day') || lower.includes('7d') || lower === 'wk')
        return 'wk';
    if (lower.includes('monthly') || lower.includes('month') || lower.includes('30-day') || lower.includes('30d'))
        return '30d';
    if (lower.includes('code review'))
        return 'Review';
    if (lower.includes('requests') || lower.includes('request'))
        return 'req';
    if (lower.includes('balance'))
        return 'bal';
    if (lower.includes('credits') || lower.includes('credit'))
        return 'cr';
    if (lower.includes('sonnet'))
        return 'Sonnet';
    if (lower.includes('opus'))
        return 'Opus';
    if (lower.includes('haiku'))
        return 'Haiku';
    if (lower.includes('gpt-oss') || lower.includes('gpt'))
        return 'GPT';
    if (lower.includes('3.7 flash'))
        return '3.7 Fl';
    if (lower.includes('3.6 flash'))
        return '3.6 Fl';
    if (lower.includes('3.5 flash'))
        return '3.5 Fl';
    if (lower.includes('3.1 pro'))
        return '3.1 Pro';
    if (lower.includes('flash'))
        return 'Flash';
    if (lower.includes('pro'))
        return 'Pro';
    const trimmed = (label || '').trim();
    if (trimmed.length <= 8)
        return trimmed;
    const firstWord = trimmed.split(' ')[0];
    if (firstWord.length <= 8)
        return firstWord;
    return trimmed.slice(0, 7);
}

// Enrich Antigravity rows with the 4 core quota summary bars from the local agy server
function enrichAntigravityModels(rows) {
    const agRow = rows.find(r => r.provider === 'antigravity');
    if (!agRow || !agRow.usage)
        return rows;

    try {
        const ports = [];

        // Method 1: ss -tlnp for agy / language_server processes
        try {
            const proc = Gio.Subprocess.new(
                ['ss', '-tlnp'],
                Gio.SubprocessFlags.STDOUT_PIPE | Gio.SubprocessFlags.STDERR_SILENCE
            );
            const [, out] = proc.communicate_utf8(null, null);
            for (const line of (out || '').split('\n')) {
                if (/agy|language_server|antigravity/i.test(line)) {
                    const m = line.match(/127\.0\.0\.1:(\d+)/);
                    if (m) {
                        const p = parseInt(m[1], 10);
                        if (p > 1024) ports.push(p);
                    }
                }
            }
        } catch {
            // fallback
        }

        // Method 2: pgrep agy/language_server + lsof
        if (ports.length === 0) {
            try {
                const proc = Gio.Subprocess.new(
                    ['pgrep', '-f', 'agy|language_server|antigravity'],
                    Gio.SubprocessFlags.STDOUT_PIPE | Gio.SubprocessFlags.STDERR_SILENCE
                );
                const [, out] = proc.communicate_utf8(null, null);
                const pids = (out || '').trim().split('\n').map(s => s.trim()).filter(Boolean);
                if (pids.length > 0) {
                    const lproc = Gio.Subprocess.new(
                        ['lsof', '-nP', '-iTCP', '-sTCP:LISTEN', '-a', '-p', pids.join(',')],
                        Gio.SubprocessFlags.STDOUT_PIPE | Gio.SubprocessFlags.STDERR_SILENCE
                    );
                    const [, lout] = lproc.communicate_utf8(null, null);
                    for (const line of (lout || '').split('\n')) {
                        const m = line.match(/:(\d+)\s+\(LISTEN\)/);
                        if (m) ports.push(parseInt(m[1], 10));
                    }
                }
            } catch {
                // fallback
            }
        }

        const uniquePorts = [...new Set(ports)];
        for (const port of uniquePorts) {
            let handled = false;
            for (const scheme of ['https', 'http']) {
                try {
                    // Try RetrieveUserQuotaSummary first for the 4 core quota summary bars
                    const qProc = Gio.Subprocess.new(
                        ['curl', '-k', '-s', '--connect-timeout', '0.5', '--max-time', '1', '--http1.1', '-X', 'POST',
                         `${scheme}://127.0.0.1:${port}/exa.language_server_pb.LanguageServerService/RetrieveUserQuotaSummary`,
                         '-H', 'Content-Type: application/json', '-d', '{"forceRefresh": true}'],
                        Gio.SubprocessFlags.STDOUT_PIPE | Gio.SubprocessFlags.STDERR_SILENCE
                    );
                    const [, qOut] = qProc.communicate_utf8(null, null);
                    if (qOut && qOut.startsWith('{')) {
                        const qData = JSON.parse(qOut);
                        const groups = qData.response?.groups || [];
                        if (groups.length > 0) {
                            const extras = [];
                            for (const group of groups) {
                                const isGemini = /gemini/i.test(group.displayName || '');
                                const groupPrefix = isGemini ? 'Gemini' : 'Claude/GPT';
                                for (const bucket of (group.buckets || [])) {
                                    const isWeekly = bucket.window === 'weekly' || /weekly/i.test(bucket.displayName || '');
                                    const timeLabel = isWeekly ? 'weekly' : '5-hour';
                                    const title = `${groupPrefix} ${timeLabel}`;
                                    const id = `antigravity-quota-summary-${isGemini ? 'gemini' : '3p'}-${isWeekly ? 'weekly' : '5h'}`;
                                    const frac = bucket.remainingFraction;
                                    const used = (frac !== null && frac !== undefined)
                                        ? Math.max(0, Math.min(100, Math.round((1 - frac) * 100 * 100) / 100))
                                        : 0;
                                    extras.push({
                                        id,
                                        title,
                                        window: {
                                            usedPercent: used,
                                            resetsAt: bucket.resetTime,
                                            windowMinutes: isWeekly ? 10080 : 300,
                                            resetDescription: bucket.description,
                                        },
                                    });
                                }
                            }
                            if (extras.length > 0) {
                                // Sort: Gemini 5-hour, Gemini weekly, Claude/GPT 5-hour, Claude/GPT weekly
                                extras.sort((a, b) => {
                                    const aGem = a.id.includes('gemini') ? 0 : 1;
                                    const bGem = b.id.includes('gemini') ? 0 : 1;
                                    if (aGem !== bGem) return aGem - bGem;
                                    const a5h = a.id.includes('5h') ? 0 : 1;
                                    const b5h = b.id.includes('5h') ? 0 : 1;
                                    return a5h - b5h;
                                });

                                agRow.usage.extraRateWindows = extras;
                                agRow.usage.primary = null;
                                agRow.usage.secondary = null;

                                // Also try to get userTier from GetUserStatus
                                try {
                                    const uProc = Gio.Subprocess.new(
                                        ['curl', '-k', '-s', '--connect-timeout', '0.5', '--max-time', '1', '--http1.1', '-X', 'POST',
                                         `${scheme}://127.0.0.1:${port}/exa.language_server_pb.LanguageServerService/GetUserStatus`,
                                         '-H', 'Content-Type: application/json', '-d', '{}'],
                                        Gio.SubprocessFlags.STDOUT_PIPE | Gio.SubprocessFlags.STDERR_SILENCE
                                    );
                                    const [, uOut] = uProc.communicate_utf8(null, null);
                                    if (uOut && uOut.startsWith('{')) {
                                        const uData = JSON.parse(uOut);
                                        if (uData.userStatus?.userTier?.name)
                                            agRow.usage.loginMethod = uData.userStatus.userTier.name;
                                    }
                                } catch {}

                                handled = true;
                                break;
                            }
                        }
                    }
                } catch {
                    // try next scheme
                }
            }
            if (handled) break;
        }
    } catch {
        // keep existing
    }
    return rows;
}

// Mutable so enable() can overwrite from GSettings (prefs.js edits them).
const THRESHOLDS = {warn: 60, crit: 85};

// Whether an app theme takes the light palette, given the shell's style
// variant ('light' or 'dark'; undefined on GNOME 46).
function appThemeIsLight(theme, shellVariant) {
    if (theme === 'light')
        return true;
    if (theme === 'codexbar')
        return false;
    return shellVariant === 'light';
}

function severity(percent, grey) {
    if (grey)
        return 'stale';
    if (percent > THRESHOLDS.crit)
        return 'crit';
    if (percent > THRESHOLDS.warn)
        return 'warn';
    return 'ok';
}

// ----- Extra percentages on a panel chip (panelmetrics.js) -----

// What a chip's extras look like apart from their numbers: when it changes
// the chip is rebuilt, otherwise only the numbers update.
function extrasKeyOf(chip) {
    return JSON.stringify((chip.extras ?? []).map(extra => [extra.key, extra.letter, extra.color]));
}

function extraValueClass(sev) {
    // ok stays the panel's own text color, like the chip's main percent.
    return sev === 'ok' ? 'usagebar-chip-label usagebar-chip-extra-value'
        : `usagebar-chip-label usagebar-chip-extra-value usagebar-fg-${sev}`;
}

// The panel's own text color at this alpha (0–255): dim tag letters.
const CHIP_TAG_OPACITY = 140;
// Chips at 0% (main and every extra) recede to this opacity.
const CHIP_IDLE_OPACITY = 115;

// One extra percent: a dim tag letter, then its number ("S 9%").
function newChipExtra(extra) {
    const box = new St.BoxLayout({style_class: 'usagebar-chip-extra', y_align: Clutter.ActorAlign.CENTER});
    let tag = null;
    if (extra.letter) {
        tag = new St.Label({
            text: extra.letter,
            style_class: 'usagebar-chip-tag',
            y_align: Clutter.ActorAlign.CENTER,
            opacity: CHIP_TAG_OPACITY,
        });
        tag.clutter_text.ellipsize = Pango.EllipsizeMode.NONE;
        box.add_child(tag);
    }
    const value = new St.Label({
        text: extra.text,
        style_class: extraValueClass(extra.sev),
        y_align: Clutter.ActorAlign.CENTER,
    });
    // Panel labels measure before their theme font applies; a chip
    // number must never collapse to "…".
    value.clutter_text.ellipsize = Pango.EllipsizeMode.NONE;
    box.add_child(value);
    return {box, value, tag};
}

// The chip's own percent: colored by severity when the user's near-limit
// highlight is 'color' (ok keeps the panel's text color).
function chipLabelClass(chip) {
    return chip.sevStyle === 'color' && chip.sev !== 'ok'
        ? `usagebar-chip-label usagebar-fg-${chip.sev}` : 'usagebar-chip-label';
}

// A chip whose numbers are all 0% has nothing to say: it recedes.
function chipIsIdle(chip) {
    return chip.hasUsage && Math.round(chip.percent) === 0 &&
        (chip.extras ?? []).every(extra => extra.text === '0%');
}

// The near-limit dot ('dot' highlight) only shows at warn or crit.
function chipDotVisible(chip) {
    return chip.sevStyle === 'dot' && (chip.sev === 'warn' || chip.sev === 'crit');
}

function updateChipExtra(parts, extra) {
    if (!parts)
        return;
    parts.value.text = extra.text;
    parts.value.style_class = extraValueClass(extra.sev);
}

// Overview rows' mini bars.
const COMPACT_TRACK_WIDTH = 24;

// Locale table for the handful of strings this extension formats itself in the
// usage foot (the % descriptor and the reset countdown). The pace verdict/ETA
// lines already arrive localized from the backend, which follows the system
// locale — mirror that here so the whole foot reads in one language. English is
// the fallback for any locale not listed.
function currentLang() {
    for (const name of GLib.get_language_names()) {
        const code = name.split(/[_.@]/)[0];
        if (code && code !== 'C' && code !== 'POSIX')
            return code;
    }
    return 'en';
}

const STRINGS = {
    en: {
        remaining: p => `${p}% remaining`,
        used: p => `${p}% used`,
        unavailable: 'unavailable',
        resetsIn: dur => `Resets in ${dur}`,
        resetsNow: 'Resets now',
        resetsAt: t => `Resets ${t}`,
        resetsDesc: desc => `Resets ${desc}`,
        dur: {d: n => `${n}d`, h: n => `${n}h`, m: n => `${n}m`, under: 'under 1m'},
    },
    es: {
        remaining: p => `${p}% restante`,
        used: p => `${p}% usado`,
        unavailable: 'no disponible',
        resetsIn: dur => `Se reinicia en ${dur}`,
        resetsNow: 'Se reinicia ahora',
        resetsAt: t => `Se reinicia ${t}`,
        resetsDesc: desc => `Se reinicia ${desc}`,
        dur: {d: n => `${n} d`, h: n => `${n} h`, m: n => `${n} min`, under: 'menos de 1 min'},
    },
};

const T = STRINGS[currentLang()] ?? STRINGS.en;

function humanizeSecs(secs) {
    const d = Math.floor(secs / 86400);
    const h = Math.floor((secs % 86400) / 3600);
    const m = Math.floor((secs % 3600) / 60);
    if (d > 0)
        return `${T.dur.d(d)} ${T.dur.h(h)}`;
    if (h > 0)
        return `${T.dur.h(h)} ${T.dur.m(m)}`;
    if (m > 0)
        return T.dur.m(m);
    return T.dur.under;
}

// Mutable display preferences, refreshed from GSettings on every settings
// change (same pattern as THRESHOLDS) so render paths never hit GSettings.
const DISPLAY = {
    appTheme: 'auto',
    absoluteResets: false,
    barsShowUsed: false,
    sortAlphabetical: false,
    providerOrder: [],
    mergeChips: false,
    resetWhenExhausted: false,
    chipMode: 'ring',
    panelIconSource: 'active',
    // Extra percentages on panel chips (panelmetrics.js).
    panelMetrics: [],
    showExtras: true,
    // Provider Account labels become "Account 1", "Account 2" (accountlabels.js).
    hidePersonalInfo: false,
    antigravityOverviewGemini: true,
    hiddenChips: new Set(),
    hiddenWindows: new Set(),
    hiddenCostChartProviders: new Set(),
    // Per-model chart preferences (modelprefs.js).
    hiddenModels: new Set(),
    modelColors: {},
    machineColors: {},
    knownModels: [],
};

function resetText(w) {
    const secs = resetSecs(w);
    if (secs !== null) {
        if (secs <= 0)
            return T.resetsNow;
        if (DISPLAY.absoluteResets) {
            const when = new Date(Date.parse(w.resetsAt));
            const opts = {hour: '2-digit', minute: '2-digit'};
            if (secs >= 86400)
                opts.weekday = 'short';
            return T.resetsAt(when.toLocaleString([], opts));
        }
        return T.resetsIn(humanizeSecs(secs));
    }
    return w.resetDescription ? T.resetsDesc(w.resetDescription) : '';
}

// The first reset a row's windows report, as resetText words it ('' for none).
function firstResetText(row) {
    for (const {w} of windowsOf(row)) {
        const rt = resetText(w);
        if (rt)
            return rt;
    }
    return '';
}

// resetText without the "Resets" words, for the end of a multi-account card's
// account line: "5d 2h", "Thu 14:00".
function shortResetText(row) {
    for (const {w} of windowsOf(row)) {
        const secs = resetSecs(w);
        if (secs === null) {
            if (w.resetDescription)
                return w.resetDescription;
            continue;
        }
        if (secs <= 0)
            return T.resetsNow;
        if (DISPLAY.absoluteResets) {
            const when = new Date(Date.parse(w.resetsAt));
            const opts = {hour: '2-digit', minute: '2-digit'};
            if (secs >= 86400)
                opts.weekday = 'short';
            return when.toLocaleString([], opts);
        }
        return humanizeSecs(secs);
    }
    return '';
}

function fmtTokens(n) {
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
function fmtUSD(v) {
    return v === null || v === undefined ? null : formatSummaryUSD(v);
}

// Cost as a 2x2 label-over-value grid, like the macOS inline dashboard:
// Today | Last Nd Cost / Last Nd tokens | Latest tokens. Values the report
// doesn't carry render as "—", as on macOS (codex has no pricing, and a
// fresh install has no history yet).
function costKpis(report) {
    if (!report)
        return null;
    const today = new Date().toLocaleDateString('en-CA'); // local YYYY-MM-DD
    const daily = report.daily ?? [];
    // Dollar values arrive under the upstream key "totalCost".
    const entry = daily.find(d => d.date === today);
    const latest = daily.length ? daily[daily.length - 1] : null;
    const totals = report.totals ?? {};
    const days = report.historyDays ?? 30;
    const kpis = [
        {title: 'Today', value: fmtUSD(entry?.totalCost) ?? '—'},
        {title: `Last ${days} days Cost`, value: fmtUSD(report.last30DaysCostUSD ?? totals.totalCost) ?? '—'},
        {title: `Last ${days} days tokens`, value: fmtTokens(report.last30DaysTokens ?? totals.totalTokens) ?? '—'},
        {title: 'Latest tokens', value: fmtTokens(latest?.totalTokens) ?? '—'},
    ];
    return kpis;
}

// Daily trend values for the mini bar chart (port of the macOS inline
// dashboard): a continuous series of the last `limit` days ending today —
// days without usage are zero (1px stub) so the rightmost bar is always
// today. The macOS inline dashboard caps this at 30 days; the cost report
// carries more (up to 90) for the dashboard's range selector. Dollars when
// the report is priced, tokens otherwise. Null when there is no history.
function chartPoints(report, limit = TREND_CHART_DAYS) {
    const daily = report?.daily ?? [];
    if (!daily.length)
        return null;
    const byDate = new Map(daily.map(d => [d.date, d]));
    const useCost = daily.some(d => typeof d.totalCost === 'number');
    const days = Math.min(report.historyDays ?? TREND_CHART_DAYS, limit);
    const now = new Date();
    const points = [];
    for (let i = days - 1; i >= 0; i--) {
        const day = new Date(now.getFullYear(), now.getMonth(), now.getDate() - i)
            .toLocaleDateString('en-CA'); // local YYYY-MM-DD
        const entry = byDate.get(day);
        points.push({
            value: entry ? ((useCost ? entry.totalCost : entry.totalTokens) ?? 0) : 0,
            date: day,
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
        });
    }
    return points;
}

function chartTooltipText(point) {
    const day = new Date(`${point.date}T12:00:00`)
        .toLocaleDateString('en-US', {month: 'short', day: 'numeric'});
    if (!point.models.length)
        return `${day} · no usage`;
    const lines = point.models.map(([name, v]) =>
        `${name.replace(/^claude-/, '')} ${point.cost !== null ? (fmtUSD(v) ?? '$0.00') : fmtTokens(v)}`);
    return [day, ...lines].join('\n');
}

// ---------- local cost reports ----------
//
// The CLI's /cost prices only a few providers. OpenCode records each
// response's billed cost, tokens and model in its SQLite history, so for
// OpenCode Go the same report shape is built from there (read-only, last
// historyDays local days). Needs python3's stdlib sqlite3 only.

const LOCAL_COST_PROVIDERS = new Set(['opencodego']);
const OPENCODE_GO_COST_PY = `
import datetime, json, sqlite3, sys
path, days = sys.argv[1], int(sys.argv[2])
today = datetime.date.today()
start = today - datetime.timedelta(days=days - 1)
start_ms = int(datetime.datetime.combine(start, datetime.time()).timestamp() * 1000)
db = sqlite3.connect("file:" + path + "?mode=ro", uri=True)
db.execute("PRAGMA busy_timeout = 250")
rows = db.execute("""
  SELECT COALESCE(json_extract(data, '$.time.created'), time_created),
         json_extract(data, '$.modelID'), json_extract(data, '$.cost'),
         json_extract(data, '$.tokens.input'), json_extract(data, '$.tokens.output'),
         json_extract(data, '$.tokens.reasoning'), json_extract(data, '$.tokens.cache.read'),
         json_extract(data, '$.tokens.cache.write'), json_extract(data, '$.tokens.total')
  FROM message
  WHERE time_created >= ? AND json_valid(data)
    AND json_extract(data, '$.providerID') = 'opencode-go'
    AND json_extract(data, '$.role') = 'assistant'""", (start_ms,)).fetchall()
keys = ("inputTokens", "outputTokens", "cacheReadTokens", "cacheCreationTokens", "totalTokens")
num = lambda v: v if isinstance(v, (int, float)) else 0
def blank():
    b = {k: 0 for k in keys}
    b["totalCost"] = 0.0
    b["models"] = {}
    return b
daily, totals = {}, blank()
for created, model, cost, inp, out, reasoning, cread, cwrite, total in rows:
    date = datetime.datetime.fromtimestamp(created / 1000).date()
    if date < start:
        continue
    vals = {"inputTokens": num(inp), "outputTokens": num(out) + num(reasoning),
            "cacheReadTokens": num(cread), "cacheCreationTokens": num(cwrite)}
    vals["totalTokens"] = num(total) or sum(vals.values())
    for b in (daily.setdefault(date.isoformat(), blank()), totals):
        b["totalCost"] += num(cost)
        for k in keys:
            b[k] += vals[k]
        m = b["models"].setdefault(model or "unknown", [0.0, 0])
        m[0] += num(cost)
        m[1] += vals["totalTokens"]
def breakdown(b):
    models = sorted(b.pop("models").items(), key=lambda kv: -kv[1][0])
    return [{"modelName": k, "cost": v[0], "totalTokens": v[1]} for k, v in models]
entries = []
for date in sorted(daily):
    b = daily[date]
    mb = breakdown(b)
    entries.append(dict(b, date=date, modelBreakdowns=mb, modelsUsed=[m["modelName"] for m in mb]))
totals.pop("models")
print(json.dumps({
    "provider": "opencodego", "source": "local", "currencyCode": "USD",
    "provenance": "reported", "historyDays": days, "daily": entries, "totals": totals,
    "last30DaysCostUSD": totals["totalCost"], "last30DaysTokens": totals["totalTokens"],
    "sessionCostUSD": daily.get(today.isoformat(), {}).get("totalCost", 0.0),
    "updatedAt": datetime.datetime.now(datetime.timezone.utc).isoformat(),
}))
`;

// ---------- cost overview (All-view summary + hover panel) ----------

const OV_LEFT_WIDTH = 270;
// Entries per column of the dashboard's Machine scope dropdown.
const SCOPE_LIST_ROWS = 6;
const OV_CHART_HEIGHT = 170;
const OV_MAX_MODELS = 12;
const OV_MAX_DAYS = 12;
// Codex counts cache reads inside inputTokens; the other priced providers
// (claude) report fresh input only.
const INPUT_INCLUDES_CACHE = new Set(['codex']);

function hexRGB(hex) {
    const m = /^#?([0-9a-f]{6})$/i.exec(hex ?? '');
    const n = m ? parseInt(m[1], 16) : 0x9a9996;
    return [((n >> 16) & 255) / 255, ((n >> 8) & 255) / 255, (n & 255) / 255];
}

// The text color an actor's theme gives it, as cairo 0-1 RGB: grid lines
// and tracks draw in it faintly, so they show on a light surface too.
function inkRGB(actor) {
    const color = actor.get_theme_node().get_foreground_color();
    return [color.red / 255, color.green / 255, color.blue / 255];
}

// The light palette's logo tint: its near-black text color.
// White-only logos on the light palette are drawn in this text color.
const LIGHT_LOGO_COLOR = '#1f1f1f';

// A small antialiased circle. CSS border-radius on a 5-8px widget renders
// jagged in St, so every dot in the extension draws itself. The fill is
// `color` (a hex string) when given; otherwise the CSS `color` of the dot's
// classes (the .usagebar-round-dot rules), so a class change recolors it;
// with neither, a hollow ring (All Machines).
function roundDot({color = null, size = 8, styleClass = ''} = {}) {
    const dot = new St.DrawingArea({
        width: size,
        height: size,
        style_class: `usagebar-round-dot ${styleClass}`.trim(),
        y_align: Clutter.ActorAlign.CENTER,
    });
    dot._usagebarDotColor = color;
    dot.connect('repaint', area => {
        const cr = area.get_context();
        const [w, h] = area.get_surface_size();
        const r = Math.min(w, h) / 2;
        if (color) {
            const [red, green, blue] = hexRGB(color);
            cr.setSourceRGBA(red, green, blue, 1);
            cr.arc(w / 2, h / 2, r, 0, Math.PI * 2);
            cr.fill();
        } else if (styleClass) {
            const fg = area.get_theme_node().get_foreground_color();
            cr.setSourceRGBA(fg.red / 255, fg.green / 255, fg.blue / 255, fg.alpha / 255);
            cr.arc(w / 2, h / 2, r, 0, Math.PI * 2);
            cr.fill();
        } else {
            cr.setSourceRGBA(0.66, 0.66, 0.68, 0.85);
            cr.setLineWidth(1.2);
            cr.arc(w / 2, h / 2, r - 0.8, 0, Math.PI * 2);
            cr.stroke();
        }
        cr.$dispose();
    });
    return dot;
}

// A Machine's dot in its Machine color.
function scopeDot(color) {
    return roundDot({color});
}

function fmtDay(date) {
    return new Date(`${date}T12:00:00`)
        .toLocaleDateString('en-US', {month: 'short', day: 'numeric'});
}

function localDateKey(date = new Date()) {
    const y = date.getFullYear();
    const m = String(date.getMonth() + 1).padStart(2, '0');
    const d = String(date.getDate()).padStart(2, '0');
    return `${y}-${m}-${d}`;
}

function fmtPct(frac) {
    return `${(Number.isFinite(frac) ? frac * 100 : 0).toFixed(1)}%`;
}

// Round an axis max up to 1, 2, 2.5 or 5 × 10^n.
function niceCeil(v) {
    if (!(v > 0))
        return 1;
    const pow = 10 ** Math.floor(Math.log10(v));
    return [1, 2, 2.5, 5, 10].find(m => m * pow >= v) * pow;
}

// Catmull-Rom through pts as cubic Béziers. Control points are clamped to
// [top, bot], so the curve (inside their convex hull) never dips below the
// baseline around zero days.
function smoothPath(cr, pts, top, bot) {
    const c = y => Math.max(top, Math.min(bot, y));
    cr.moveTo(pts[0][0], pts[0][1]);
    for (let i = 0; i < pts.length - 1; i++) {
        const p0 = pts[Math.max(0, i - 1)];
        const p1 = pts[i];
        const p2 = pts[i + 1];
        const p3 = pts[Math.min(pts.length - 1, i + 2)];
        cr.curveTo(
            p1[0] + (p2[0] - p0[0]) / 6, c(p1[1] + (p2[1] - p0[1]) / 6),
            p2[0] - (p3[0] - p1[0]) / 6, c(p2[1] - (p3[1] - p1[1]) / 6),
            p2[0], p2[1]);
    }
}

function isPricedCostReport(report) {
    return typeof (report?.last30DaysCostUSD ?? report?.totals?.totalCost) === 'number';
}

// Cross-provider rollup of every priced cost report: total, per-provider
// split with a daily cost series each, token KPIs and a per-model
// breakdown. Null when no report carries a dollar figure.
function costOverview(reports, rangeDays = 30) {
    const priced = (reports ?? []).filter(r =>
        typeof (r.last30DaysCostUSD ?? r.totals?.totalCost) === 'number');
    if (!priced.length)
        return null;
    const dates = buildCostDateRange(rangeDays);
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

// ---------- provider status (feeds parsed in statusfeeds.js) ----------

// What a provider card says about its status page: the current state
// (from still-open impact intervals), the worst ongoing incident's name, and
// how many distinct incidents touched the last `days` days.
function statusSummary(intervals, days = STATUS_DAYS) {
    const since = Date.now() - days * 86400000;
    const recent = (intervals ?? []).filter(iv => iv.end >= since);
    const ongoing = (intervals ?? []).filter(iv => iv.ongoing)
        .sort((a, b) => b.rank - a.rank);
    return {
        now: currentStatus(intervals),
        incident: ongoing[0]?.name ?? null,
        count: new Set(recent.map(iv => iv.name)).size,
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

// Codex limit-reset credits (usage.codexResetCredits, oauth source only):
// "N reset(s) available" + countdown to the nearest expiry. Null when the
// provider has none available.
function creditsInfo(row) {
    const rc = row.usage?.codexResetCredits;
    if (!rc)
        return null;
    const avail = (rc.credits ?? []).filter(c => c.status === 'available');
    const count = rc.availableCount ?? avail.length;
    if (!count)
        return null;
    const expiries = avail.map(c => Date.parse(c.expires_at)).filter(t => !Number.isNaN(t));
    let expiryLine = null;
    if (expiries.length) {
        const secs = (Math.min(...expiries) - Date.now()) / 1000;
        expiryLine = secs <= 0 ? 'Next expires now' : `Next expires in ${humanizeSecs(secs)}`;
    }
    return {
        text: count === 1 ? '1 reset available' : `${count} resets available`,
        expiryLine,
    };
}

const LEGEND_COLLAPSED_COUNT = 2;

// Colored legend under the chart: one dot + summed metric per model,
// largest first. Shows the top two in a row (plus a "+N" hint); hovering
// shows a floating table of every model ranked by share of the total
// (onHoverChange(anchor, rows)). Colors match the stacked bar segments
// above it. Null when no day carries a model breakdown.
function buildModelLegend(points, colors, onHoverChange) {
    const totals = new Map();
    for (const p of points) {
        for (const [name, v] of p.models)
            totals.set(name, (totals.get(name) ?? 0) + v);
    }
    if (!totals.size)
        return null;
    const useCost = points.some(p => p.cost !== null);
    const ordered = [...totals.entries()].sort((a, b) => b[1] - a[1]);
    const total = ordered.reduce((sum, [, v]) => sum + v, 0);
    const legend = new St.BoxLayout({
        style_class: 'usagebar-models',
        reactive: true,
        track_hover: true,
    });
    const entries = [];
    for (const [name, value] of ordered) {
        const entry = new St.BoxLayout({style_class: 'usagebar-model-entry'});
        entry.add_child(new St.Widget({
            style: `width: 8px; height: 8px; border-radius: 4px;` +
                `background-color: ${colors.get(name) ?? '#9a9996'};`,
            y_align: Clutter.ActorAlign.CENTER,
        }));
        const shown = useCost
            ? (fmtUSD(value) ?? `$${value.toFixed(1)}`)
            : `${fmtTokens(value)} tok`;
        entry.add_child(new St.Label({
            text: `${name.replace(/^claude-/, '')} ${shown}`,
            style_class: 'usagebar-dim',
            y_align: Clutter.ActorAlign.CENTER,
        }));
        legend.add_child(entry);
        entries.push(entry);
    }
    const hiddenCount = entries.length - LEGEND_COLLAPSED_COUNT;
    if (hiddenCount <= 0)
        return legend;
    const more = new St.Label({
        text: `+${hiddenCount}`,
        style_class: 'usagebar-dim',
        y_align: Clutter.ActorAlign.CENTER,
    });
    legend.add_child(more);
    entries.forEach((e, i) => {
        e.visible = i < LEGEND_COLLAPSED_COUNT;
    });
    const rows = ordered.map(([name, value]) => ({
        name: name.replace(/^claude-/, ''),
        color: colors.get(name) ?? '#9a9996',
        value: useCost
            ? (fmtUSD(value) ?? `$${value.toFixed(1)}`)
            : `${fmtTokens(value)} tok`,
        pct: total > 0 ? value / total * 100 : 0,
    }));
    legend.connect('notify::hover', () => {
        if (legend.hover)
            onHoverChange?.(legend, rows);
        else
            onHoverChange?.(null, null);
    });
    return legend;
}

// ---------- serve supervisor ----------

// Provider CLIs (codex, claude, ...) often live outside GNOME Shell's PATH.
function findLoginBinary(name) {
    const inPath = GLib.find_program_in_path(name);
    if (inPath)
        return inPath;
    const home = GLib.get_home_dir();
    for (const dir of [`${home}/.local/bin`, `${home}/.bun/bin`, `${home}/.npm-global/bin`,
        '/home/linuxbrew/.linuxbrew/bin', '/usr/local/bin']) {
        const p = `${dir}/${name}`;
        if (GLib.file_test(p, GLib.FileTest.IS_EXECUTABLE))
            return p;
    }
    return null;
}

// ---------- subprocess & CLI helpers ----------

const UPSTREAM_URL = 'https://github.com/steipete/CodexBar';

function runAsync(argv, cancellable) {
    return new Promise((resolve, reject) => {
        let proc;
        try {
            proc = Gio.Subprocess.new(argv,
                Gio.SubprocessFlags.STDOUT_PIPE | Gio.SubprocessFlags.STDERR_PIPE);
        } catch (e) {
            reject(e);
            return;
        }
        // Cancelling communicate() leaves the child running — kill it.
        const cancelId = cancellable?.connect(() => proc.force_exit()) ?? 0;
        proc.communicate_utf8_async(null, null, (p, res) => {
            if (cancelId)
                cancellable.disconnect(cancelId);
            try {
                const [, out, err] = p.communicate_utf8_finish(res);
                if (cancellable?.is_cancelled())
                    throw new Error('cancelled');
                if (!p.get_successful()) {
                    const why = (err ?? '').trim() || `exit ${p.get_exit_status()}`;
                    throw new Error(`${GLib.path_get_basename(argv[0])}: ${why}`);
                }
                resolve(out ?? '');
            } catch (e) {
                reject(e);
            }
        });
    });
}

// ---------- provider marks ----------

// Development checkouts carry provider logos in icons/. The build shipped to
// extensions.gnome.org leaves them out (third-party trademarks), and
// USAGEBAR_HIDE_PROVIDER_ICONS=1 simulates that for testing. Either way a
// logo pack the user downloaded (logoinstall.js) fills in.
function providerLogo(dir, provider) {
    if (!dir || !provider)
        return null;
    const bundled = GLib.getenv('USAGEBAR_HIDE_PROVIDER_ICONS') === '1' ? null : dir.get_child('icons');
    for (const icons of [bundled, Gio.File.new_for_path(logoPackDir())]) {
        const file = icons?.get_child(`ProviderIcon-${provider}.svg`);
        try {
            if (file?.query_exists(null))
                return new Gio.FileIcon({file});
        } catch {
            // try the next place
        }
    }
    return null;
}

// The color text on `actor` sits on (see surfaceColor); `fallback` when the
// theme node is not available yet.
function surfaceColorOf(actor, fallback = '#000000') {
    try {
        const node = actor.get_theme_node();
        return surfaceColor(node.get_background_color(), node.get_foreground_color());
    } catch {
        return fallback;
    }
}

// The provider's full name in its brand color, standing in for a missing
// logo where nothing else names the provider. Names past NAME_MAX_CHARS end
// in an ellipsis; shorter ones never shrink, so a crowded panel cannot
// squeeze them down to "…".
function providerNameLabel(provider, name, surface, styleClass) {
    const label = new St.Label({
        text: capName(name),
        style_class: `usagebar-provider-name ${styleClass}`,
        style: providerNameStyle(provider, surface),
        accessible_name: name,
        y_align: Clutter.ActorAlign.CENTER,
    });
    label.clutter_text.ellipsize = Pango.EllipsizeMode.NONE;
    return label;
}

function providerNameStyle(provider, surface) {
    return `color: ${readableBrandColor(PROVIDER_META[provider]?.color, surface)};`;
}

function chipName(chip) {
    return chip.name ?? PROVIDER_META[chip.provider]?.name ?? chip.provider;
}

// ---------- indicator ----------

// The popover body with floating layers over it: the first child (the menu
// box) sets the size and fills it; every other child is laid out where its
// `_usagebarPlace(box)` says ([x, y, width], or null to stay hidden), on
// top, without growing the menu or moving anything under it.
const FloatOverLayout = GObject.registerClass(
class FloatOverLayout extends Clutter.LayoutManager {
    vfunc_get_preferred_width(container, forHeight) {
        return container.get_first_child()?.get_preferred_width(forHeight) ?? [0, 0];
    }

    vfunc_get_preferred_height(container, forWidth) {
        return container.get_first_child()?.get_preferred_height(forWidth) ?? [0, 0];
    }

    vfunc_allocate(container, box) {
        const base = container.get_first_child();
        base?.allocate(box);
        for (const child of container.get_children()) {
            if (child === base)
                continue;
            const place = child.visible ? child._usagebarPlace?.(box) : null;
            const childBox = new Clutter.ActorBox();
            if (place) {
                const [x, y, width] = place;
                const [, height] = child.get_preferred_height(width);
                childBox.set_origin(x, y);
                childBox.set_size(width, height);
            }
            child.allocate(childBox);
        }
    }
});

// `actor`'s allocation origin in `ancestor`'s coordinates.
function offsetIn(actor, ancestor) {
    let x = 0, y = 0;
    for (let a = actor; a && a !== ancestor; a = a.get_parent()) {
        const box = a.get_allocation_box();
        x += box.x1;
        y += box.y1;
    }
    return [x, y];
}

const Indicator = GObject.registerClass(
class UsageBarIndicator extends PanelMenu.Button {
    _init(dir) {
        super._init(0.5, 'UsageBar', false);
        this._dir = dir;
        this._panelEntries = new Map();
        this._panelIconCache = new LifetimeLookupCache(provider => providerLogo(this._dir, provider));

        this._chipBox = new St.BoxLayout({style_class: 'usagebar-panel-box'});
        this.add_child(this._chipBox);
        this._setPanelText([]);

        this.menu.box.add_style_class_name('usagebar-menu');
        // Navigation is the header; the machine source belongs to Spend below.
        const header = new PopupMenu.PopupBaseMenuItem({reactive: false, can_focus: false});
        header.add_style_class_name('usagebar-content-header');
        const tabs = new St.BoxLayout({
            style_class: 'usagebar-content-tabs',
            x_expand: true,
            y_align: Clutter.ActorAlign.CENTER,
        });
        this._tabButtons = new Map();
        this._tabItem = new St.BoxLayout({visible: false});
        for (const [name, label] of [['providers', 'Providers'], ['machines', 'Machines']]) {
            const button = new St.Button({
                label,
                can_focus: true,
                style_class: 'usagebar-content-tab',
            });
            this._tabButtons.set(name, button);
            if (name === 'machines') {
                this._tabItem.add_child(button);
                tabs.add_child(this._tabItem);
            } else {
                tabs.add_child(button);
            }
        }
        // The Machines tab moved into the Spend dropdown, and one tab is no
        // tab: the header is just the refresh status.
        tabs.visible = false;
        header.add_child(tabs);
        // Which Machine's spend every view shows (the extension's
        // _renderScopePicker); empty unless two or more Machines sync.
        this._scopeHost = new St.BoxLayout({y_align: Clutter.ActorAlign.CENTER});
        header.add_child(this._scopeHost);
        header.add_child(new St.Widget({x_expand: true}));
        this._updatedLabel = new St.Label({
            text: '',
            style_class: 'usagebar-dim usagebar-header-updated',
            y_align: Clutter.ActorAlign.CENTER,
        });
        header.add_child(this._updatedLabel);
        this._refreshButton = new St.Button({
            style_class: 'usagebar-btn usagebar-refresh-btn',
            can_focus: true,
            reactive: true,
            y_align: Clutter.ActorAlign.CENTER,
        });
        this._refreshButton.add_child(new St.Icon({
            icon_name: 'view-refresh-symbolic',
            style_class: 'usagebar-btn-icon',
        }));
        header.add_child(this._refreshButton);
        this.menu.addMenuItem(header);

        // The open machine list floats under the header, over the whole
        // menu body: a layer stacked above menu.box (inside the BoxPointer,
        // so it stays in the menu's grab), so opening it moves nothing and
        // the footer rows can't paint over it.
        this._scopeListHost = new St.BoxLayout({vertical: true, visible: false, style_class: 'usagebar-scope-layer'});
        this._scopeListHost._usagebarPlace = () => {
            // Left edge on the toggle's, the right inset the same.
            const stack = this.menu.box.get_parent();
            const [hx, hy] = offsetIn(header, stack);
            const [x] = offsetIn(this._scopeHost, stack);
            const headerBox = header.get_allocation_box();
            const [width, height] = [headerBox.get_width(), headerBox.get_height()];
            const inset = x - hx;
            return [x, hy + height + 2, Math.max(0, width - 2 * inset)];
        };
        const bin = this.menu.box.get_parent();
        if (bin instanceof St.Bin) {
            const stack = new St.Widget({layout_manager: new FloatOverLayout()});
            bin.set_child(null);
            stack.add_child(this.menu.box);
            stack.add_child(this._scopeListHost);
            bin.set_child(stack);
        } else {
            // A shell without the BoxPointer bin: open inline instead.
            const item = new PopupMenu.PopupBaseMenuItem({reactive: false, can_focus: false});
            item.add_child(this._scopeListHost);
            this.menu.addMenuItem(item);
        }

        // Status banner (serve problems, fetch errors).
        this._statusItem = new PopupMenu.PopupBaseMenuItem({reactive: false, can_focus: false});
        this._statusLabel = new St.Label({style_class: 'usagebar-banner', x_expand: true});
        this._statusLabel.clutter_text.line_wrap = true;
        this._statusItem.add_child(this._statusLabel);
        this._statusItem.visible = false;
        this.menu.addMenuItem(this._statusItem);

        // The Sync Group's expiry, on every view and with any number of
        // Machines: the machine picker above needs two.
        this._noticeItem = new PopupMenu.PopupBaseMenuItem({reactive: false, can_focus: false});
        this._noticeLabel = new St.Label({style_class: 'usagebar-banner', x_expand: true});
        this._noticeLabel.clutter_text.line_wrap = true;
        this._noticeItem.add_child(this._noticeLabel);
        this._noticeItem.visible = false;
        this.menu.addMenuItem(this._noticeItem);

        const detailItem = new PopupMenu.PopupBaseMenuItem({reactive: false, can_focus: false});
        detailItem.add_style_class_name('usagebar-detail-item');
        this._detailBox = new St.BoxLayout({vertical: true, x_expand: true});
        detailItem.add_child(this._detailBox);
        this.menu.addMenuItem(detailItem);

        // Floating tooltip for chart-bar hover. Lives in the shell's UI
        // group so it can escape the menu; hidden with the menu and
        // destroyed with the indicator.
        this._tooltip = new St.Label({style_class: 'usagebar-tooltip', visible: false});
        Main.uiGroup.add_child(this._tooltip);
        // Floating model-share table shown while the chart legend is
        // hovered; same lifecycle as the tooltip.
        this._modelTable = new St.BoxLayout({
            vertical: true,
            style_class: 'usagebar-model-table',
            visible: false,
        });
        Main.uiGroup.add_child(this._modelTable);
        // Full cost dashboard shown while the All-view spend row is
        // hovered; same lifecycle as the tooltip.
        // It sits outside the menu, and the menu's grab closes the menu on
        // any press outside it — so while open the panel holds its own grab:
        // presses outside it (or Escape) close just the panel.
        this._costPanel = new St.Bin({visible: false});
        this._costGrab = null;
        Main.uiGroup.add_child(this._costPanel);
        this._costPanel.connect('captured-event', (actor, event) => {
            const type = event.type();
            const outside = (type === Clutter.EventType.BUTTON_PRESS ||
                type === Clutter.EventType.TOUCH_BEGIN) &&
                !actor.contains(global.stage.get_event_actor(event));
            const escape = type === Clutter.EventType.KEY_PRESS &&
                event.get_key_symbol() === Clutter.KEY_Escape;
            if (!outside && !escape)
                return Clutter.EVENT_PROPAGATE;
            this._closeCostPanel();
            return Clutter.EVENT_STOP;
        });
        this.menu.connect('open-state-changed', (_menu, open) => {
            if (!open) {
                this._tooltip?.hide();
                this._modelTable?.hide();
                this._closeCostPanel();
            }
        });
        // PanelMenu.Button's own destroy handler runs first and has already
        // destroyed this.menu with every widget in it (the refresh icon too),
        // so only release sources here and leave menu children alone.
        this.connect('destroy', () => {
            this._tooltip?.destroy();
            this._tooltip = null;
            this._modelTable?.destroy();
            this._modelTable = null;
            this._closeCostPanel();
            this._costPanel?.destroy();
            this._costPanel = null;
            for (const entry of this._panelEntries.values())
                entry.box.destroy();
            this._panelEntries.clear();
            this._panelIconCache.clear();
            this._panelEmptyLabel?.destroy();
            this._panelEmptyLabel = null;
        });

        // The selected provider's links (setLinks), then the footer: plain
        // text rows, like the macOS app menu. Ctrl+, and Ctrl+Q still work.
        this._linksSeparator = new PopupMenu.PopupSeparatorMenuItem();
        this._linksSeparator.visible = false;
        this.menu.addMenuItem(this._linksSeparator);
        this._linksSection = new PopupMenu.PopupMenuSection();
        this.menu.addMenuItem(this._linksSection);
        this._linksKey = null;
        this.menu.addMenuItem(new PopupMenu.PopupSeparatorMenuItem());
        const footerItem = text => {
            const item = new PopupMenu.PopupMenuItem(text);
            item.add_style_class_name('usagebar-footer-item');
            this.menu.addMenuItem(item);
            return item;
        };
        this._settingsItem = footerItem('Settings…');
        this._aboutItem = footerItem('About UsageBar');
        this._quitItem = footerItem('Quit');

        // Accelerators, live while the menu holds the keyboard grab.
        const accels = {
            [Clutter.KEY_r]: event => this._refreshButton.emit('clicked', event),
            [Clutter.KEY_R]: event => this._refreshButton.emit('clicked', event),
            [Clutter.KEY_comma]: event => this._settingsItem.activate(event),
            [Clutter.KEY_q]: event => this._quitItem.activate(event),
            [Clutter.KEY_Q]: event => this._quitItem.activate(event),
        };
        this.menu.actor.connect('key-press-event', (_actor, event) => {
            const activate = accels[event.get_key_symbol()];
            if (!activate || !(event.get_state() & Clutter.ModifierType.CONTROL_MASK))
                return Clutter.EVENT_PROPAGATE;
            activate(event);
            return Clutter.EVENT_STOP;
        });
    }

    // `auto` (default) and `system` follow the shell's light or dark style,
    // `codexbar` stays dark navy and `light` always takes the light palette
    // (usagebar-light, generated at the end of stylesheet.css). `system` also
    // adds usagebar-theme-system for its quieter secondary text. GNOME 46
    // has no light shell, so there `auto` and `system` stay dark.
    setAppTheme(theme) {
        const system = theme === 'system';
        const light = appThemeIsLight(theme, Main.getStyleVariant?.());
        for (const actor of [this.menu.box, this._scopeListHost, this._tooltip, this._costPanel, this._modelTable]) {
            if (!actor)
                continue;
            actor[system ? 'add_style_class_name' : 'remove_style_class_name']('usagebar-theme-system');
            actor[light ? 'add_style_class_name' : 'remove_style_class_name']('usagebar-light');
        }
    }

    _openCostPanel() {
        if (!this._costPanel)
            return;
        this._costPanel.show();
        this._costGrab ??= Main.pushModal(this._costPanel);
    }

    _closeCostPanel() {
        if (this._costGrab) {
            Main.popModal(this._costGrab);
            this._costGrab = null;
        }
        this._costPanel?.hide();
    }

    _panelIcon(provider) {
        return this._panelIconCache.get(provider);
    }

    // Logos appeared or went away: forget the lookups and drop the chips so
    // the next _setPanelText builds them with (or without) a logo.
    resetLogos() {
        this._panelIconCache.clear();
        for (const entry of this._panelEntries.values())
            entry.box.destroy();
        this._panelEntries.clear();
    }

    _newPanelEntry(chip) {
        const entry = {
            provider: chip.provider,
            mode: chip.mode,
            hasText: !!chip.text,
            box: new St.BoxLayout({style_class: 'usagebar-chip'}),
            dot: null,
            name: null,
            ring: null,
            label: null,
            extrasKey: extrasKeyOf(chip),
            sevStyle: chip.sevStyle,
            sevDot: null,
            extras: [],
            state: {percent: chip.percent, sev: chip.sev},
        };
        if (chip.mode === 'dot') {
            entry.dot = roundDot({styleClass: `usagebar-dot usagebar-bg-${chip.sev}`});
            entry.box.add_child(entry.dot);
        } else {
            const gicon = this._panelIcon(chip.provider);
            if (gicon) {
                entry.box.add_child(new St.Icon({
                    gicon,
                    icon_size: 16,
                    style_class: 'usagebar-chip-icon',
                    y_align: Clutter.ActorAlign.CENTER,
                }));
            } else if (chip.mode !== 'name-percent') {
                // No logo in this build: the name stands in for it (the
                // name-percent label already carries it).
                entry.name = providerNameLabel(chip.provider, chipName(chip),
                    surfaceColorOf(Main.panel), 'usagebar-chip-name');
                entry.box.add_child(entry.name);
            }

            if (chip.mode !== 'percent') {
                entry.ring = new St.DrawingArea({
                    style_class: 'usagebar-chip-ring',
                    width: 14,
                    height: 14,
                    y_align: Clutter.ActorAlign.CENTER,
                });
                entry.ring.connect('repaint', area => {
                    const cr = area.get_context();
                    const [w, h] = area.get_surface_size();
                    if (w <= 0 || h <= 0) {
                        cr.$dispose();
                        return;
                    }
                    const xc = w / 2;
                    const yc = h / 2;
                    const lineWidth = 2.0;
                    const radius = Math.max(1, Math.min(w, h) / 2 - lineWidth / 2 - 0.5);

                    cr.arc(xc, yc, radius, 0, 2 * Math.PI);
                    cr.setSourceRGBA(1.0, 1.0, 1.0, 0.22);
                    cr.setLineWidth(lineWidth);
                    cr.stroke();

                    const {percent, sev} = entry.state;
                    if (percent > 0) {
                        const startAngle = -Math.PI / 2;
                        const progressFrac = Math.min(1.0, Math.max(0.0, percent / 100.0));
                        cr.arc(xc, yc, radius, startAngle,
                            startAngle + progressFrac * 2 * Math.PI);

                        let r = 0.18, g = 0.76, b = 0.49; // ok (#2ec27e)
                        if (sev === 'crit') {
                            r = 0.93; g = 0.20; b = 0.23; // crit (#ed333b)
                        } else if (sev === 'warn') {
                            r = 0.96; g = 0.76; b = 0.07; // warn (#f5c211)
                        } else if (sev === 'stale') {
                            r = 0.60; g = 0.60; b = 0.59; // stale (#9a9996)
                        }

                        cr.setSourceRGBA(r, g, b, 1.0);
                        cr.setLineWidth(lineWidth);
                        cr.setLineCap(1); // CAIRO_LINE_CAP_ROUND
                        cr.stroke();
                    }
                    cr.$dispose();
                });
                entry.box.add_child(entry.ring);
            }
        }

        if (chip.text) {
            if (chip.sevStyle === 'dot') {
                entry.sevDot = roundDot({size: 6, styleClass: `usagebar-dot usagebar-bg-${chip.sev}`});
                entry.sevDot.visible = chipDotVisible(chip);
                entry.box.add_child(entry.sevDot);
            }
            entry.label = new St.Label({
                text: chip.text,
                style_class: chipLabelClass(chip),
                y_align: Clutter.ActorAlign.CENTER,
            });
            entry.box.add_child(entry.label);
        }
        for (const extra of chip.extras ?? []) {
            const parts = newChipExtra(extra);
            entry.extras.push(parts);
            entry.box.add_child(parts.box);
        }
        entry.box.opacity = chipIsIdle(chip) ? CHIP_IDLE_OPACITY : 255;
        return entry;
    }

    _setPanelText(chips) {
        if (!chips.length) {
            for (const entry of this._panelEntries.values())
                entry.box.destroy();
            this._panelEntries.clear();
            if (!this._panelEmptyLabel) {
                this._panelEmptyLabel = new St.Label({
                    text: 'UB',
                    style_class: 'usagebar-chip-label',
                    y_align: Clutter.ActorAlign.CENTER,
                });
            }
            for (const child of this._chipBox.get_children())
                this._chipBox.remove_child(child);
            this._chipBox.add_child(this._panelEmptyLabel);
            return;
        }

        if (this._panelEmptyLabel?.get_parent() === this._chipBox)
            this._chipBox.remove_child(this._panelEmptyLabel);
        const wanted = new Set(chips.map(chip => chip.provider));
        for (const [provider, entry] of this._panelEntries) {
            if (!wanted.has(provider)) {
                entry.box.destroy();
                this._panelEntries.delete(provider);
            }
        }

        const ordered = [];
        for (const chip of chips) {
            let entry = this._panelEntries.get(chip.provider);
            const hasText = !!chip.text;
            if (entry && (entry.mode !== chip.mode || entry.hasText !== hasText ||
                entry.sevStyle !== chip.sevStyle || entry.extrasKey !== extrasKeyOf(chip))) {
                entry.box.destroy();
                this._panelEntries.delete(chip.provider);
                entry = null;
            }
            if (!entry) {
                entry = this._newPanelEntry(chip);
                this._panelEntries.set(chip.provider, entry);
            } else {
                entry.state.percent = chip.percent;
                entry.state.sev = chip.sev;
                if (entry.dot)
                    entry.dot.style_class = `usagebar-round-dot usagebar-dot usagebar-bg-${chip.sev}`;
                if (entry.label) {
                    entry.label.text = chip.text;
                    entry.label.style_class = chipLabelClass(chip);
                }
                if (entry.sevDot) {
                    entry.sevDot.style_class = `usagebar-round-dot usagebar-dot usagebar-bg-${chip.sev}`;
                    entry.sevDot.visible = chipDotVisible(chip);
                    entry.sevDot.queue_repaint();
                }
                (chip.extras ?? []).forEach((extra, index) => updateChipExtra(entry.extras[index], extra));
                entry.box.opacity = chipIsIdle(chip) ? CHIP_IDLE_OPACITY : 255;
                if (entry.name) {
                    entry.name.text = capName(chipName(chip));
                    entry.name.accessible_name = chipName(chip);
                    entry.name.set_style(providerNameStyle(chip.provider, surfaceColorOf(Main.panel)));
                }
                entry.ring?.queue_repaint();
            }
            ordered.push(entry.box);
        }

        // Reparenting existing actors keeps their signal handlers and child
        // actors alive while still applying a changed provider order. Skip
        // even that small relayout when the identity/order is unchanged.
        const current = this._chipBox.get_children();
        const same = current.length === ordered.length &&
            current.every((child, i) => child === ordered[i]);
        if (!same) {
            for (const child of current)
                this._chipBox.remove_child(child);
            for (const child of ordered)
                this._chipBox.add_child(child);
        }
    }

    setStatus(message) {
        this._statusItem.visible = !!message;
        this._statusLabel.text = message ? `⚠ ${message}` : '';
    }

    setUpdated(text) {
        this._updatedLabel.text = text.replace(/^updated /i, '').replace(/^just now$/i, 'Just now');
        this._refreshButton.accessible_name = `Refresh usage · ${text}`;
    }

    // Menu rows for a provider's dashboard and status page, or none.
    setLinks(urls) {
        const links = [['Usage Dashboard', urls?.dashboard], ['Status Page', urls?.status]]
            .filter(([, url]) => url);
        const key = JSON.stringify(links);
        if (key === this._linksKey)
            return;
        this._linksKey = key;
        this._linksSection.removeAll();
        for (const [label, url] of links) {
            const item = new PopupMenu.PopupMenuItem(label);
            item.add_style_class_name('usagebar-footer-item');
            item.connect('activate', () => Gio.AppInfo.launch_default_for_uri(url, null));
            this._linksSection.addMenuItem(item);
        }
        this._linksSeparator.visible = links.length > 0;
    }

    // One line under the header, or null for none.
    setNotice(text) {
        this._noticeLabel.text = text ? `⚠ ${text}` : '';
        this._noticeItem.visible = !!text;
    }

    setTabs(visible, selected) {
        this._tabItem.visible = visible;
        for (const [name, button] of this._tabButtons) {
            if (name === selected)
                button.add_style_class_name('selected');
            else
                button.remove_style_class_name('selected');
        }
    }
});

// ---------- extension ----------

export default class UsageBarExtension extends Extension {
    enable() {
        this._generation = (this._generation ?? 0) + 1;
        const generation = this._generation;
        this._rows = [];
        // Every /usage row as served (one per Provider Account), and the
        // provider cards built from them (accounts.js). _rows keeps one row
        // per card for the panel, overview, issues and notifications.
        this._usageRows = [];
        this._accountCards = new Map();
        // Provider → its key accounts as GET /accounts listed them, for the
        // cards whose one row doesn't name its account.
        this._accountLists = new Map();
        this._accountListsRound = 0;
        // Accounts removed while the current /usage fetch is out.
        this._removedAccounts = [];
        this._names = {};
        this._namesVersion = 0;
        this._selectedProvider = null;
        this._selectedMachine = null;
        // Whose spend the Providers tab and the cost dashboard show: null
        // (the default) or 'all' for All Machines, 'this' for this Machine,
        // or another Machine's id (see _costReports and _scopedSpend).
        // Unpaired, it is always this Machine. Back to All Machines each
        // time the menu opens.
        this._spendScope = null;
        this._notified ??= new Map();
        this._costs = null;
        // The cost reports of the spend row and dashboard, by scope; the
        // revision changes whenever they do (see _costReports).
        this._costReportsMemo = null;
        this._costReportsRev = 0;
        this._costVersion = 0;
        this._costProviderVersions = new Map();
        this._costOverviewReports = {};
        this._costOverviewCache = new CostOverviewCache(2);
        this._costSchedule = new CostSchedule();
        this._costInFlight = false;
        this._status = {};
        this._view = 'providers';
        // The first /usage after serve starts waits for /health (reportgate.js).
        this._reportGate = new ReportGate();
        this._machinesRenderKey = null;
        this._lastFetchAt = 0;
        this._fetchId = 0;
        this._tickId = 0;
        this._popupDirty = true;
        this._popupView = null;
        this._detailRenderKey = null;
        this._overviewView = null;
        this._windowCatalogSignature = null;
        this._uiSmokeTimeoutIds = [];
        this._providerIconCache = new LifetimeLookupCache(provider => providerLogo(this.dir, provider));
        // Provider logos: shipped with this install, downloaded on the user's
        // click (logopack.js), or neither.
        this._logos = {
            bundled: hasBundledLogos(this.dir),
            installed: installedLogoPack(),
            version: logoPackVersion(this.metadata),
            busy: false,
            error: null,
        };
        // Serve and the third-party status pages each get their own HTTP
        // sessions, so a slow status page never holds up a serve request.
        const serveTransport = new HttpTransport(REQUEST_TIMEOUT_SECS + 10);
        this._serveTransport = serveTransport;
        this._connectServe(new ServeClient({
            transport: (request, cb) => serveTransport.send(request, cb),
            port: () => this._supervisor?.port,
        }));
        const statusTransport = new HttpTransport(REQUEST_TIMEOUT_SECS + 10);
        this._statusTransport = statusTransport;
        this._statusPages = new StatusPages((request, cb) => statusTransport.send(request, cb));
        this._cancellable = new Gio.Cancellable();
        this._cli = createCliRunner();
        this._renderScheduler = new RenderScheduler(
            callback => GLib.idle_add(GLib.PRIORITY_DEFAULT, () => {
                callback();
                return GLib.SOURCE_REMOVE;
            }),
            sourceId => GLib.source_remove(sourceId),
            () => {
                if (this._generation === generation && this._indicator)
                    this._render();
            });

        this._settings = this.getSettings();
        const applySettings = () => {
            DISPLAY.appTheme = this._settings.get_string('app-theme');
            THRESHOLDS.warn = this._settings.get_int('warn-threshold');
            THRESHOLDS.crit = this._settings.get_int('crit-threshold');
            DISPLAY.absoluteResets = this._settings.get_boolean('absolute-reset-times');
            DISPLAY.barsShowUsed = this._settings.get_boolean('bars-show-used');
            DISPLAY.sortAlphabetical = this._settings.get_boolean('sort-alphabetical');
            DISPLAY.providerOrder = this._settings.get_strv('provider-order');
            DISPLAY.mergeChips = this._settings.get_boolean('merge-chips');
            DISPLAY.resetWhenExhausted = this._settings.get_boolean('show-reset-when-exhausted');
            DISPLAY.chipMode = this._settings.get_string('chip-display-mode');
            DISPLAY.chipSeverity = this._settings.get_string('chip-severity-style');
            DISPLAY.panelIconSource = this._settings.get_string('panel-icon-source');
            DISPLAY.panelMetrics = readMetrics(this._settings.get_strv('panel-metrics'));
            DISPLAY.showExtras = this._settings.get_boolean('show-credits-extras');
            DISPLAY.hidePersonalInfo = this._settings.get_boolean('hide-personal-info');
            DISPLAY.antigravityOverviewGemini = this._settings.get_boolean('antigravity-overview-gemini');
            DISPLAY.hiddenChips = new Set(this._settings.get_strv('hidden-chips'));
            DISPLAY.hiddenWindows = new Set(this._settings.get_strv('hidden-windows'));
            DISPLAY.hiddenCostChartProviders = new Set(
                this._settings.get_strv('hidden-cost-chart-providers'));
            DISPLAY.hiddenModels = new Set(this._settings.get_strv('hidden-models'));
            DISPLAY.modelColors = this._settings.get_value('model-colors').deepUnpack();
            DISPLAY.machineColors = this._settings.get_value('machine-colors').deepUnpack();
            DISPLAY.knownModels = decodeCatalog(this._settings.get_strv('known-models'));
        };
        applySettings();
        this._statusScopes = scopeMap(this._settings);
        // Keys whose change alters what's on screen; the rest (notify-*,
        // refresh knobs, the extension's own known-windows writes) skip the
        // full popover rebuild.
        const DISPLAY_KEYS = new Set([
            'warn-threshold', 'crit-threshold', 'absolute-reset-times',
            'bars-show-used', 'sort-alphabetical', 'provider-order', 'merge-chips',
            'show-reset-when-exhausted', 'chip-display-mode', 'chip-severity-style',
            'panel-icon-source', 'panel-metrics',
            'show-credits-extras', 'antigravity-overview-gemini', 'hidden-chips', 'hidden-windows',
            'hidden-cost-chart-providers', 'hidden-models', 'model-colors', 'known-models',
            'machine-colors', 'hide-personal-info',
            'status-scopes', 'status-checks-enabled', 'logo-prompt-dismissed',
        ]);
        this._settingsChangedId = this._settings.connect('changed', (_s, key) => {
            if (generation !== this._generation)
                return;
            applySettings();
            if (key === 'status-scopes' && this._status) {
                // Drop only rescoped providers' caches so they refetch.
                const next = scopeMap(this._settings);
                for (const p of new Set([...next.keys(), ...this._statusScopes.keys()])) {
                    if (next.get(p) !== this._statusScopes.get(p))
                        delete this._status[p];
                }
                this._statusScopes = next;
                this._fetchStatus();
            }
            if (key === 'account-add-request')
                this._takeAddAccountRequest();
            if (key === 'status-checks-enabled') {
                if (this._settings.get_boolean(key))
                    this._fetchStatus();
                else
                    this._status = {}; // strips hide via the empty cache
            }
            if (key === 'refresh-interval-secs') {
                // The prefs spin row writes on every click — coalesce before
                // bouncing the serve child.
                if (this._restartDebounceId)
                    GLib.source_remove(this._restartDebounceId);
                this._restartDebounceId = GLib.timeout_add_seconds(
                    GLib.PRIORITY_DEFAULT, 2, () => {
                        this._restartDebounceId = 0;
                        if (generation !== this._generation || !this._indicator)
                            return GLib.SOURCE_REMOVE;
                        this._supervisor?.restart(
                            this._settings.get_int('refresh-interval-secs'));
                        return GLib.SOURCE_REMOVE;
                    });
            }
            if (key === 'app-theme')
                this._themeChanged();
            if (key === 'panel-position' && this._indicator)
                this._moveIndicator();
            // Labels live in the cards: rebuild them from the last rows.
            if (key === 'hide-personal-info' && this._usageRows)
                this._buildAccountCards();
            // Settings, or this extension's own download, installed or
            // removed the logo pack.
            if (key === 'logo-pack-version')
                this._logosChanged();
            if (DISPLAY_KEYS.has(key))
                this._requestRender();
        });

        this._indicator = new Indicator(this.dir);
        this._indicator.setAppTheme(DISPLAY.appTheme);
        // The shell restyles itself light or dark (GNOME 47+); follow it.
        this._colorSchemeId = St.Settings.get().connect('notify::color-scheme', () => {
            // The shell swaps its stylesheet on the same notification; read
            // its new style variant once that has run.
            GLib.idle_add(GLib.PRIORITY_DEFAULT, () => {
                this._themeChanged();
                return GLib.SOURCE_REMOVE;
            });
        });
        this._indicator._settingsItem.connect('activate', () => this.openPreferences());
        this._indicator._refreshButton.connect('clicked', () => this._fetchUsage());
        this._indicator._tabButtons.get('providers').connect('clicked', () => {
            this._view = 'providers';
            this._render();
        });
        this._indicator._tabButtons.get('machines').connect('clicked', () => {
            this._view = 'machines';
            this._sync?.tick();
            this._render();
        });
        this._indicator._aboutItem.connect('activate', () => this._showAbout());
        this._indicator._quitItem.connect('activate', () => {
            // Deferred: disabling destroys the menu emitting this signal.
            GLib.idle_add(GLib.PRIORITY_DEFAULT, () => {
                if (generation !== this._generation)
                    return GLib.SOURCE_REMOVE;
                Main.extensionManager.disableExtension(this.uuid);
                return GLib.SOURCE_REMOVE;
            });
        });
        // A press anywhere in the menu outside the picker closes the
        // floating machine list (the list itself sits above menu.box).
        this._indicator.menu.box.connect('captured-event', (_box, event) => {
            const type = event.type();
            if (this._scopeOpen &&
                (type === Clutter.EventType.BUTTON_PRESS || type === Clutter.EventType.TOUCH_BEGIN) &&
                !this._indicator._scopeHost.contains(event.get_source())) {
                this._scopeOpen = false;
                this._render();
            }
            return Clutter.EVENT_PROPAGATE;
        });
        this._indicator.menu.connect('open-state-changed', (_menu, open) => {
            if (open) {
                this._selectedProvider = null; // default to the All tab each open
                this._selectedMachine = null;
                this._spendScope = null; // All Machines while paired
                this._scopeOpen = false;
                this._view = 'providers';
                this._checkForCli();
                this._sync?.tick();
                if (this._settings.get_boolean('refresh-on-open'))
                    this._fetchUsage();
                this._fetchCost();
                this._fetchStatus();
                this._render();
            }
        });
        const {box, index} = panelPlacement(this._settings.get_string('panel-position'));
        Main.panel.addToStatusArea(this.uuid, this._indicator, index, box);

        // prefs.js takes the link itself: `prefs-page` is a file on disk.
        this._enrollmentLinks = new EnrollmentLinkService({
            onOpened: () => this._openPrefsPage('sync-link'),
            onActivate: () => this.openPreferences(),
        });

        const uiSmokeResult = GLib.getenv('USAGEBAR_UI_SMOKE_RESULT');
        if (uiSmokeResult)
            this._scheduleUISmoke(uiSmokeResult);
        // Test-only: a stand-in for xdg-terminal-exec, so the UI smoke runs
        // the add helper without opening a real terminal. Smoke runs only.
        this._smokeTerminal = uiSmokeResult ? GLib.getenv('USAGEBAR_UI_SMOKE_TERMINAL') : null;
        // Test-only: in a smoke run the claude-swap install offer never finds
        // the real uv or pipx, only this stand-in uv (#172).
        this._uiSmoke = Boolean(uiSmokeResult);
        this._smokeInstaller = uiSmokeResult ? GLib.getenv('USAGEBAR_UI_SMOKE_UV') : null;

        const binary = this._cli.binary;
        if (binary)
            this._startCli(binary);
        else
            this._showMissingCli();

        // Countdown/"updated ago" ticker while the menu is open.
        this._tickId = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, TICK_SECS, () => {
            if (this._indicator?.menu.isOpen) {
                // Keeps the Machines tab on the push cadence while it is open.
                this._sync?.tick();
                this._render();
            }
            return GLib.SOURCE_CONTINUE;
        });
    }

    // No CLI yet: the popover shows the install empty state, and every
    // refresh (the timer, the refresh button, opening the menu) looks again.
    _showMissingCli() {
        this._cliMissing = true;
        this._scheduleCliCheck();
        this._render();
    }

    _scheduleCliCheck() {
        if (this._cliCheckId)
            GLib.source_remove(this._cliCheckId);
        const generation = this._generation;
        this._cliCheckId = GLib.timeout_add_seconds(GLib.PRIORITY_LOW,
            this._settings.get_int('refresh-interval-secs'), () => {
                this._cliCheckId = 0;
                if (generation === this._generation && this._indicator)
                    this._checkForCli();
                return GLib.SOURCE_REMOVE;
            });
    }

    _checkForCli() {
        if (!this._cliMissing)
            return;
        const binary = this._cli.binary;
        if (!binary) {
            this._scheduleCliCheck();
            return;
        }
        this._cliMissing = false;
        if (this._cliCheckId) {
            GLib.source_remove(this._cliCheckId);
            this._cliCheckId = 0;
        }
        this._startCli(binary);
        this._render();
    }

    _startCli(binary) {
        const generation = this._generation;
        this._binary = binary;
        this._loadDisplayNames();
        this._bootstrapProviders();

        // Refetch when the CLI config changes — prefs toggles, terminal
        // `codexbar config enable`, hand edits alike. Serve re-reads the
        // config per request, so a fresh fetch is all it takes; display
        // names may be new too. Debounced: writers fire several events.
        try {
            this._configMonitor = Gio.File.new_for_path(GLib.build_filenamev(
                [GLib.get_user_config_dir(), 'codexbar', 'config.json']))
                .monitor_file(Gio.FileMonitorFlags.WATCH_MOVES, null);
            this._configMonitor.connect('changed', () => {
                if (generation !== this._generation || !this._indicator)
                    return;
                if (this._configDebounceId)
                    GLib.source_remove(this._configDebounceId);
                this._configDebounceId = GLib.timeout_add_seconds(
                    GLib.PRIORITY_DEFAULT, 1, () => {
                        this._configDebounceId = 0;
                        if (generation !== this._generation || !this._indicator)
                            return GLib.SOURCE_REMOVE;
                        this._loadDisplayNames();
                        this._claudeSwapConfigChanged();
                        this._fetchUsage();
                        return GLib.SOURCE_REMOVE;
                    });
            });
        } catch {
            // no monitor — the regular poll still picks changes up
        }

        this._supervisor = new ServeSupervisor(binary,
            this._settings.get_int('refresh-interval-secs'), (port, status) => {
                if (generation !== this._generation || !this._indicator)
                    return;
                if (status)
                    this._indicator.setStatus(status);
                if (port) {
                    // A restarted serve may be a different CLI: ask again.
                    this._sync.reset();
                    this._reportGate.reset();
                    this._clearReportGateTimers();
                    this._scheduleFetch(2);
                }
            }, {
                pickPort: () => {
                    const listener = Gio.SocketListener.new();
                    try {
                        return listener.add_any_inet_port(null);
                    } finally {
                        listener.close();
                    }
                },
                // 32 random bytes per serve, for its mutating routes
                // (CLIServeActionGuard.swift). Never logged.
                actionToken: () => {
                    const stream = Gio.File.new_for_path('/dev/urandom').read(null);
                    try {
                        const bytes = stream.read_bytes(32, null).get_data();
                        if (bytes.length !== 32)
                            return null;
                        return Array.from(bytes, b => b.toString(16).padStart(2, '0')).join('');
                    } finally {
                        stream.close(null);
                    }
                },
                spawn: (argv, env = {}) => {
                    const launcher = new Gio.SubprocessLauncher({
                        flags: Gio.SubprocessFlags.STDOUT_SILENCE | Gio.SubprocessFlags.STDERR_SILENCE,
                    });
                    for (const [key, value] of Object.entries(env))
                        launcher.setenv(key, value, true);
                    const proc = launcher.spawnv(limitedArgv(argv));
                    return {
                        wait: cb => proc.wait_async(null, (p, res) => {
                            try {
                                p.wait_finish(res);
                            } catch {
                                // Reaped; the lifecycle callback still needs to run.
                            }
                            cb();
                        }),
                        terminate: () => proc.send_signal(15),
                        kill: () => proc.force_exit(),
                        readMemory: cb => readServeMemory(proc.get_identifier(), this._cancellable, cb),
                    };
                },
                addTimeout: (secs, cb) => GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, secs, () => {
                    cb();
                    return GLib.SOURCE_REMOVE;
                }),
                removeTimeout: id => GLib.source_remove(id),
                now: () => GLib.get_monotonic_time() / 1000,
                // Serve goes on with a switch after its POST timed out here.
                busy: () => !!this._serve?.actionPending || isBusy(this._accountSwitch),
            }, REQUEST_TIMEOUT_SECS);
        this._supervisor.start();
    }

    // Moves the indicator to the panel-position setting's box and slot. Only
    // the container moves: statusArea, the menu manager and the panel's
    // destroy and menu-set handlers stay as addToStatusArea registered them,
    // so disable() cleans up the same way wherever the indicator sits.
    _moveIndicator() {
        const {box, index} = panelPlacement(this._settings.get_string('panel-position'));
        const container = this._indicator.container;
        // The popover is anchored to the old spot; close it rather than leave
        // it pointing at nothing.
        this._indicator.menu.close();
        container.get_parent()?.remove_child(container);
        // -1 (or past the end) appends, as in Panel's own _addToPanelBox.
        panelBox(box).insert_child_at_index(container, index);
    }

    disable() {
        this._generation = (this._generation ?? 0) + 1;
        this._renderScheduler?.cancel();
        this._renderScheduler = null;
        if (this._colorSchemeId) {
            St.Settings.get().disconnect(this._colorSchemeId);
            this._colorSchemeId = 0;
        }
        if (this._settingsChangedId) {
            this._settings.disconnect(this._settingsChangedId);
            this._settingsChangedId = 0;
        }
        this._enrollmentLinks?.destroy();
        this._enrollmentLinks = null;
        this._aboutDialog?.destroy();
        this._aboutDialog = null;
        this._issuesDialog?.destroy();
        this._issuesDialog = null;
        this._accountDialog?.destroy();
        this._accountDialog = null;
        this._issueSince = null;
        this._settings = null;
        if (this._fetchId) {
            GLib.source_remove(this._fetchId);
            this._fetchId = 0;
        }
        this._clearReportGateTimers();
        this._fetchInFlight = false;
        this._retryInFlight = false;
        this._costInFlight = false;
        this._usageRefetchQueued = false;
        this._accountKindsInFlight = false;
        this._accountKinds = null;
        this._accountLists = new Map();
        this._accountListsRound = 0;
        this._removedAccounts = [];
        this._accountSwitch = idleSwitch();
        this._usageWaiters = [];
        if (this._tickId) {
            GLib.source_remove(this._tickId);
            this._tickId = 0;
        }
        if (this._cliCheckId) {
            GLib.source_remove(this._cliCheckId);
            this._cliCheckId = 0;
        }
        this._cliMissing = false;
        if (this._restartDebounceId) {
            GLib.source_remove(this._restartDebounceId);
            this._restartDebounceId = 0;
        }
        for (const id of this._uiSmokeTimeoutIds ?? [])
            GLib.source_remove(id);
        this._uiSmokeTimeoutIds = [];
        if (this._configDebounceId) {
            GLib.source_remove(this._configDebounceId);
            this._configDebounceId = 0;
        }
        this._configMonitor?.cancel();
        this._configMonitor = null;
        this._stopTerminalWatches();
        this._cancellable?.cancel();
        this._cancellable = null;
        this._cli?.close();
        this._cli = null;
        this._serve?.close();
        this._serve = null;
        this._serveTransport?.close();
        this._serveTransport = null;
        this._statusPages?.close();
        this._statusPages = null;
        this._statusTransport?.close();
        this._statusTransport = null;
        this._downloadSession?.abort();
        this._downloadSession = null;
        if (this._switchStillId) {
            GLib.source_remove(this._switchStillId);
            this._switchStillId = 0;
        }
        this._supervisor?.stop();
        this._supervisor = null;
        this._destroyOverviewView();
        this._indicator?.destroy();
        this._indicator = null;
        this._rows = [];
        this._usageRows = [];
        this._accountCards = new Map();
        this._claudeAccountPlan = null;
        // Keep this plain quota memo (strings and numbers/booleans, no actors,
        // signals or sources) across screen locks. The planner prunes old cycles.
        this._costs = null;
        this._costReportsMemo = null;
        this._costOverviewReports = null;
        this._costProviderVersions?.clear();
        this._costProviderVersions = null;
        this._costOverviewCache?.clear();
        this._costOverviewCache = null;
        this._status = null;
        this._sync = null;
        this._spendScope = null;
        this._machinesRenderKey = null;
        this._overviewView = null;
        this._popupView = null;
        this._detailRenderKey = null;
        this._providerIconCache?.clear();
        this._providerIconCache = null;
        this._logos = null;
    }

    _destroyOverviewView() {
        const view = this._overviewView;
        if (!view)
            return;
        this._indicator?._tooltip?.hide();
        this._indicator?._closeCostPanel();
        for (const child of view.rowsBox.get_children())
            view.rowsBox.remove_child(child);
        for (const state of view.rows.values()) {
            state.rowBox.destroy();
            state.separator?.destroy();
        }
        view.rows.clear();
        view.emptyLabel.destroy();
        view.promptHost.destroy_all_children();
        view.summaryHost.destroy_all_children();
        view.container.destroy();
        this._overviewView = null;
    }

    // ----- footer actions -----

    _showAbout() {
        this._aboutDialog?.destroy();
        const dialog = new ModalDialog.ModalDialog({destroyOnClose: true});
        this._aboutDialog = dialog;
        dialog.connect('destroy', () => {
            if (this._aboutDialog === dialog)
                this._aboutDialog = null;
        });
        const version = this.metadata['version-name'] ?? 'dev';
        const describe = cli => `Version ${version} · codexbar CLI ${cli}\n\n` +
            'AI coding-provider usage limits in the GNOME panel. ' +
            'Linux port of CodexBar by Peter Steinberger.';
        const content = new Dialog.MessageDialogContent({
            title: 'UsageBar',
            description: describe(this._binary ? '…' : 'not found'),
        });
        dialog.contentLayout.add_child(content);
        if (this._binary) {
            readCliVersion(this._cli).then(found => {
                if (this._aboutDialog === dialog)
                    content.description = describe(found ?? 'unknown');
            });
        }
        const link = (label, url) => ({
            label,
            action: () => {
                Gio.AppInfo.launch_default_for_uri(url, null);
                dialog.close();
            },
        });
        dialog.addButton(link('CodexBar', UPSTREAM_URL));
        dialog.addButton(link('UsageBar', this.metadata.url));
        dialog.addButton({
            label: 'Close',
            action: () => dialog.close(),
            default: true,
            key: Clutter.KEY_Escape,
        });
        dialog.open();
    }

    // ----- data -----

    // First run for this user: turn on the providers they're already signed
    // in to, and give claude the OAuth source it needs on Linux (the CLI's
    // default source drops per-model limits and the plan badge). Runs once;
    // an existing config keeps its provider choices.
    async _bootstrapProviders() {
        const settings = this._settings;
        const cli = this._cli;
        if (settings.get_boolean('providers-bootstrapped'))
            return;
        const home = GLib.get_home_dir();
        const configPath = GLib.build_filenamev(
            [GLib.get_user_config_dir(), 'codexbar', 'config.json']);
        const credentials = {
            claude: `${GLib.getenv('CLAUDE_CONFIG_DIR') ?? `${home}/.claude`}/.credentials.json`,
            codex: `${GLib.getenv('CODEX_HOME') ?? `${home}/.codex`}/auth.json`,
        };
        try {
            if (!GLib.file_test(configPath, GLib.FileTest.EXISTS)) {
                for (const [provider, path] of Object.entries(credentials)) {
                    if (!GLib.file_test(path, GLib.FileTest.EXISTS))
                        continue;
                    const result = await cli.run(setEnabledVerb(provider, true));
                    if (!result.ok)
                        throw new Error(result.message);
                }
            }
            if (GLib.file_test(configPath, GLib.FileTest.EXISTS)) {
                const [, bytes] = GLib.file_get_contents(configPath);
                const next = withClaudeOAuth(JSON.parse(new TextDecoder().decode(bytes)));
                // 0600 like the CLI: the config can hold API keys.
                if (next) {
                    GLib.file_set_contents_full(configPath,
                        new TextEncoder().encode(`${JSON.stringify(next, null, 2)}\n`),
                        GLib.FileSetContentsFlags.CONSISTENT, 0o600);
                }
            }
            settings.set_boolean('providers-bootstrapped', true);
        } catch (e) {
            console.warn(`usagebar: provider setup failed: ${e.message}`);
        }
    }

    async _loadDisplayNames() {
        const generation = this._generation;
        const entries = await this._cli.run(providersVerb());
        // Names are cosmetic: without a list, ids are shown capitalized.
        if (!entries || generation !== this._generation || !this._indicator)
            return;
        let changed = false;
        for (const entry of entries) {
            if (entry?.displayName && this._names[entry.provider] !== entry.displayName) {
                this._names[entry.provider] = entry.displayName;
                changed = true;
            }
        }
        if (changed)
            this._namesVersion++;
        this._requestRender();
    }

    // ----- Machine Sync -----
    //
    // syncmonitor.js holds the state and decides what to ask serve; the views
    // read it from `_sync`.

    // The serve client every request goes through, and the Machine Sync state
    // read through it. The UI smoke connects its own (fakeserve.js).
    _connectServe(serve) {
        let sync = null;
        const current = act => (...args) => {
            if (this._sync === sync)
                act(...args);
        };
        sync = new SyncMonitor({
            serve,
            tabVisible: () => this._machinesTabVisible(),
            onHealth: current(ok => this._healthAnswered(ok)),
            onChange: current(() => {
                this._maybeNotifySyncExpiry();
                this._requestRender();
            }),
            onCatalog: current(() => this._publishModelCatalog()),
            onPushError: current(message =>
                console.warn(`usagebar: machine sync push failed: ${message}`)),
        });
        this._serve = serve;
        this._sync = sync;
    }

    // Does this serve answer /usage?accounts=all? Only its /health capability
    // report says so; without one, cards stay single-account.
    _accountRowsSupported() {
        return !!this._sync?.report?.capabilities.has(ACCOUNT_ROWS_CAPABILITY);
    }

    // /usage goes through the report gate only while no capability report
    // is known at all, so the first poll asks for the right rows once
    // instead of plain rows now and account rows a moment later.
    _usageGated() {
        const sync = this._sync;
        return !!sync && !sync.reportChecked && !sync.report && !this._reportGate.released &&
            this._serve.running;
    }

    // Runs the report gate's actions (reportgate.js).
    _runReportGate(actions) {
        for (const action of actions) {
            switch (action.type) {
            case 'health':
                this._sync.fetchReport();
                break;
            case 'window':
                this._reportWindowId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, action.ms, () => {
                    this._reportWindowId = 0;
                    this._runReportGate(this._reportGate.windowClosed(Date.now()));
                    return GLib.SOURCE_REMOVE;
                });
                break;
            case 'retry':
                this._reportRetryId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, action.ms, () => {
                    this._reportRetryId = 0;
                    this._runReportGate(this._reportGate.retryDue(Date.now()));
                    return GLib.SOURCE_REMOVE;
                });
                break;
            case 'cancelTimers':
                this._clearReportGateTimers();
                break;
            case 'usage':
                this._fetchUsage();
                break;
            }
        }
    }

    _clearReportGateTimers() {
        for (const key of ['_reportWindowId', '_reportRetryId']) {
            if (this[key]) {
                GLib.source_remove(this[key]);
                this[key] = 0;
            }
        }
    }

    // /health answered (ok) or failed; a report it carried is in `_sync`.
    _healthAnswered(ok) {
        if (ok && wantsKinds(this._accountCapabilities()))
            this._fetchAccountKinds();
        // After a failure (serve not listening yet) a waiting /usage keeps
        // waiting and the gate retries; otherwise the next tick asks again.
        this._runReportGate(this._reportGate.healthResult(ok, Date.now()));
        // The report landed after a plain /usage went out (the gate's window
        // closed first): ask for account rows now, not at the next poll.
        if (ok && this._accountRowsSupported() && !this._usageAccountRows && !this._fetchInFlight)
            this._fetchUsage();
    }

    // Synced spend of another Machine the Providers tab follows
    // (scopedSpend), or null while it shows cost reports: this Machine's, or
    // All Machines' (_costReports). A Machine that left the Sync Group, or a
    // Sync Group that's gone, falls back to the default.
    _scopedSpend() {
        if (!this._spendScope || this._spendScope === 'all' || this._spendScope === 'this')
            return null;
        const payload = this._sync?.payload;
        const spend = scopedSpend(payload, this._spendScope, {colors: DISPLAY.machineColors});
        if (!spend && (!payload?.paired || payload.status))
            this._spendScope = null;
        return spend;
    }

    // `id` is a Machine id, 'all', or 'this' (or null) for this Machine.
    _setSpendScope(id) {
        const thisMachine = (this._sync?.payload?.status?.machines ?? [])
            .find(machine => machine.isThisMachine)?.machineId;
        this._spendScope = !id || id === thisMachine ? 'this' : id;
    }

    // The scope the Machine picker shows as picked: 'this', 'all' or a
    // Machine id.
    _spendScopeId() {
        if (this._spendScope === 'this')
            return 'this';
        const {scope} = this._costReports(); // falls back from a Machine that left
        return scope === 'this' ? 'all' : scope;
    }

    // Cost reports for the spend row and the cost dashboard
    // (scopedCostReports) in the picked scope: All Machines when paired,
    // this Machine, or one other Machine. Unpaired, or before the first
    // status read, this Machine's own reports. A Machine that left the Sync
    // Group puts the scope back to All Machines. Recomputed only when the
    // local reports, the sync payload or the scope change.
    _costReports() {
        const payload = this._sync?.payload;
        const scope = !this._spendScope ? 'all' : this._spendScope;
        const memo = this._costReportsMemo;
        if (memo?.costs === this._costs && memo.payload === payload && memo.scope === scope)
            return memo.value;
        const value = scopedCostReports(this._costs, payload, scope);
        if (!memo || memo.value.reports !== value.reports || memo.value.scope !== value.scope)
            this._costReportsRev++;
        this._costReportsMemo = {costs: this._costs, payload, scope, value};
        if (scope !== 'all' && scope !== 'this' && value.scope === 'all')
            this._spendScope = null; // that Machine left the Sync Group
        return value;
    }

    _machinesTabVisible() {
        return !!(this._indicator?.menu.isOpen && this._view === 'machines' && this._sync?.paired);
    }

    _scheduleFetch(secs) {
        if (this._fetchId)
            GLib.source_remove(this._fetchId);
        const generation = this._generation;
        this._fetchId = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, secs, () => {
            this._fetchId = 0;
            if (generation !== this._generation)
                return GLib.SOURCE_REMOVE;
            // The refresh loop also drives Machine Sync pushes and reads.
            this._sync?.tick();
            this._fetchUsage();
            return GLib.SOURCE_REMOVE;
        });
    }

    _fetchUsage() {
        if (this._cliMissing) {
            this._checkForCli();
            return;
        }
        if (this._fetchInFlight)
            return;
        if (this._usageGated()) {
            this._runReportGate(this._reportGate.request(Date.now()));
            return;
        }
        const generation = this._generation;
        this._fetchInFlight = true;
        // Account rows only once serve advertised them.
        const accountRows = this._accountRowsSupported();
        this._serve.usage({accountRows}, (rows, error) => {
            if (generation !== this._generation || !this._indicator)
                return;
            this._fetchInFlight = false;
            this._retryInFlight = false;
            // Only this fetch may predate them, whether it worked or not.
            const removed = this._removedAccounts.splice(0);
            let failure = error;
            if (!failure) {
                // Rows that can't be applied count as a failed fetch: polling
                // and whoever waits for this refresh must go on.
                try {
                    this._applyUsage(rows, accountRows, removed);
                } catch (e) {
                    console.error(e, 'usagebar: usage update failed');
                    failure = e;
                }
            }
            if (failure) {
                this._indicator.setStatus(`usage fetch failed: ${failure.message}`);
                this._scheduleFetch(FETCH_RETRY_SECS);
            }
            this._requestRender();
            // An account was added, renamed or removed while this fetch
            // was out: its answer may predate the change.
            if (this._usageRefetchQueued) {
                this._usageRefetchQueued = false;
                this._fetchUsage();
            } else {
                this._flushUsageWaiters();
            }
        });
    }

    _applyUsage(rows, accountRows, removed = []) {
        this._usageAccountRows = accountRows;
        this._usageRows = mergeStale(this._usageRows ?? [], rows);
        // Accounts removed while this fetch was out may be in its answer.
        for (const {provider, id, sole} of removed)
            this._usageRows = forgetAccount(this._usageRows, provider, id, {sole});
        this._buildAccountCards();
        this._fetchAccountLists();
        this._loadClaudeAccountPlan();
        this._lastFetchAt = Date.now();
        this._trackIssueSince(this._rows);
        this._indicator.setStatus('');
        // The report came in while this fetch was out: ask for account rows
        // now.
        this._scheduleFetch(!accountRows && this._accountRowsSupported() ? 1 : FETCH_OK_SECS);
        this._maybeNotify();
        this._publishWindowCatalog();
        // Warm the cost scan in the background so the chart is ready before
        // the menu opens (a cold scan takes tens of seconds). TTL-gated, so
        // this is a no-op most polls.
        this._fetchCost();
    }

    // Calls `done` once a /usage fetch that started after now has landed
    // (or failed). A fetch already out may predate the change, so it asks
    // again when that one lands.
    _whenUsageRefreshed(done) {
        (this._usageWaiters ??= []).push(done);
        if (this._fetchInFlight) {
            this._usageRefetchQueued = true;
            return;
        }
        this._fetchUsage();
        // No fetch started (no CLI, or still waiting for /health): nothing to wait for.
        if (!this._fetchInFlight)
            this._flushUsageWaiters();
    }

    _flushUsageWaiters() {
        const waiters = this._usageWaiters ?? [];
        this._usageWaiters = [];
        for (const done of waiters)
            done();
    }

    // Cards and the popover's rows from the merged /usage rows. With Hide
    // Personal Info on, every row they hold is a scrubbed copy (accounts.js);
    // _usageRows keeps the raw rows so turning it off restores the labels.
    _buildAccountCards() {
        // Claude Code's plan label goes on the account row it belongs to
        // (matched by email) before the cards split rows into accounts, so
        // each account panel names its own plan.
        const usageRows = applyClaudeAccountPlan(this._usageRows ?? [], this._claudeAccountPlan);
        const cards = buildCards(usageRows, {
            accountRows: !!this._usageAccountRows,
            hidePersonalInfo: DISPLAY.hidePersonalInfo,
        });
        this._accountCards = new Map(cards.filter(card => card.multi)
            .map(card => [card.provider, card]));
        this._rows = applyClaudeAccountPlan(
            enrichAntigravityModels(primaryRows(cards)), this._claudeAccountPlan);
    }

    // Claude Code caches Anthropic's current plan label in its account
    // config. Read it after each poll (async, local file, no prompt) and
    // re-render only when it changes.
    _loadClaudeAccountPlan() {
        // UI smoke runs over fixtures and must not read the user's Claude config.
        if (GLib.getenv('USAGEBAR_UI_SMOKE_RESULT') || !this._rows.some(row => row.provider === 'claude'))
            return;
        const generation = this._generation;
        const env = {CLAUDE_CONFIG_DIR: GLib.getenv('CLAUDE_CONFIG_DIR') ?? ''};
        const paths = claudeAccountConfigPaths(env, GLib.get_home_dir());
        const apply = next => {
            const prev = this._claudeAccountPlan;
            if (prev?.name === next?.name && prev?.family === next?.family && prev?.email === next?.email)
                return;
            this._claudeAccountPlan = next;
            this._buildAccountCards();
            this._requestRender();
        };
        // Missing or unreadable config: drop any label from an earlier read.
        const tryPath = index => {
            if (index >= paths.length) {
                apply(null);
                return;
            }
            Gio.File.new_for_path(paths[index]).load_contents_async(this._cancellable, (file, res) => {
                if (generation !== this._generation || !this._indicator)
                    return;
                let bytes;
                try {
                    [, bytes] = file.load_contents_finish(res);
                } catch (e) {
                    if (e.matches?.(Gio.IOErrorEnum, Gio.IOErrorEnum.CANCELLED))
                        return;
                    if (e.matches?.(Gio.IOErrorEnum, Gio.IOErrorEnum.NOT_FOUND))
                        tryPath(index + 1);
                    else
                        apply(null);
                    return;
                }
                apply(parseClaudeAccountPlan(new TextDecoder().decode(bytes)));
            });
        };
        tryPath(0);
    }

    _notify(title, body) {
        Main.notify(title, body);
        if (this._settings.get_boolean('notify-sound')) {
            global.display.get_sound_player()
                .play_from_theme('dialog-warning', 'UsageBar alert', null);
        }
    }

    // Quota decisions are pure; only notification presentation lives here.
    _maybeNotify() {
        if (!this._settings.get_boolean('notify-enabled'))
            return;
        const result = planNotifications({
            rows: notificationRows(this._rows, this._accountCards),
            memo: this._notified,
            muted: new Set(this._settings.get_strv('notify-muted-providers')),
            sessionThresholds: this._settings.get_value('notify-session-thresholds').deepUnpack(),
            weeklyThresholds: this._settings.get_value('notify-weekly-thresholds').deepUnpack(),
            paceEnabled: this._settings.get_boolean('notify-pace-enabled'),
            now: Date.now(),
            displayName: p => this._displayName(p),
        });
        for (const notification of result.notifications) {
            const {kind, w, pace} = notification;
            this._notify(notificationTitle(notification), kind === 'threshold'
                ? resetText(w) || 'usage limit approaching'
                : pace.summary ?? 'current pace exceeds the window');
        }
        this._notified = result.memo;
    }

    // The Sync Group ends soon. What was announced is a setting, so a Shell
    // restart doesn't announce it again.
    _maybeNotifySyncExpiry() {
        if (!this._settings.get_boolean('notify-enabled'))
            return;
        const now = Date.now();
        const {notification, memo} = planExpiryNotification({
            expiresAt: freshExpiresAt(this._sync?.payload, now),
            memo: this._settings.get_string('notified-sync-expiry'),
            now,
        });
        if (!notification)
            return;
        this._settings.set_string('notified-sync-expiry', memo);
        this._notify(notification.title, notification.body);
    }

    // One /cost?provider= request per provider, in parallel. Scoped requests
    // skip the per-project breakdown the unscoped /cost builds (unused here,
    // and most of its scan time), and serve runs them concurrently instead
    // of one provider after another. Each report renders as it lands, so a
    // fast provider's bars don't wait on a slow one's scan. Only providers
    // that are due are asked (costschedule.js).
    _fetchCost() {
        if (this._costInFlight || !this._rows.length)
            return;
        const now = Date.now();
        const providers = [...new Set(this._rows.map(r => r.provider))]
            .filter(provider => this._costSchedule.due(provider, now));
        if (!providers.length)
            return;
        const generation = this._generation;
        this._costInFlight = true;
        let pending = providers.length;
        const done = (provider, {timedOut = false, failed = false} = {}) => {
            if (generation !== this._generation)
                return;
            // Without any cost data yet, serve may just not listen yet: such a
            // failure isn't recorded, so the next poll asks again.
            if (timedOut || !failed || this._costs)
                this._costSchedule.finished(provider, {timedOut, now: Date.now()});
            if (--pending === 0)
                this._costInFlight = false;
        };
        for (const provider of providers) {
            // Never asked of serve: its answer could overwrite the local report.
            if (LOCAL_COST_PROVIDERS.has(provider)) {
                this._fetchLocalCost(provider).finally(() => done(provider));
                continue;
            }
            this._serve.cost({provider, days: COST_HISTORY_DAYS}, (reports, error) => {
                if (generation !== this._generation || !this._indicator)
                    return; // disabled while in flight
                try {
                    if (!error) // cost is best-effort
                        this._mergeCosts(reports);
                } finally {
                    const report = reports?.find(r => r?.provider === provider);
                    done(provider, {timedOut: isCostTimeout(report, error), failed: !!error});
                }
            });
        }
    }

    _mergeCosts(reports, generation = this._generation) {
        if (generation !== this._generation || !this._indicator)
            return;
        this._costProviderVersions ??= new Map();
        const next = [...(this._costs ?? [])];
        let overviewChanged = false;
        for (const report of reports) {
            const i = next.findIndex(c => c.provider === report.provider);
            const previous = i >= 0 ? next[i] : null;
            // A refresh that failed (e.g. a scan timeout) keeps the last
            // report that had days rather than dropping its spend to zero.
            if (report?.error && !report.daily?.length && previous?.daily?.length)
                continue;
            if (i >= 0)
                next[i] = report;
            else
                next.push(report);
            if (previous !== report) {
                this._costProviderVersions.set(
                    report.provider,
                    (this._costProviderVersions.get(report.provider) ?? 0) + 1);
                overviewChanged = overviewChanged || isPricedCostReport(previous) ||
                    isPricedCostReport(report);
            }
        }
        this._costs = next;
        if (overviewChanged) {
            this._costVersion++;
            this._costOverviewReports = {};
        }
        this._costOverview(); // prepare the small aggregation off the click path
        this._publishModelCatalog();
        this._requestRender();
    }

    // Resolves either way — cost is best-effort.
    _fetchLocalCost(provider) {
        const generation = this._generation;
        const db = GLib.build_filenamev([GLib.get_user_data_dir(), 'opencode', 'opencode.db']);
        if (!GLib.file_test(db, GLib.FileTest.EXISTS))
            return Promise.resolve();
        return runAsync(['python3', '-c', OPENCODE_GO_COST_PY, db, String(COST_HISTORY_DAYS)],
            this._cancellable)
            .then(out => this._mergeCosts([JSON.parse(out)], generation))
            .catch(e => {
                if (generation === this._generation && !this._cancellable?.is_cancelled())
                    console.warn(`usagebar: ${provider} local cost failed: ${e.message}`);
            });
    }

    // Incident history for the status strips, straight from each provider's
    // public status page (the serve API doesn't carry status). Only enabled
    // providers (rows in the feed) are polled. Everything is best-effort.
    _fetchStatus() {
        if (!this._settings?.get_boolean('status-checks-enabled'))
            return;
        const generation = this._generation;
        const scopes = scopeMap(this._settings);
        for (const row of this._rows) {
            const provider = row.provider;
            const feed = PROVIDER_META[provider]?.statusFeed;
            if (!feed)
                continue;
            const cached = this._status[provider];
            if (cached && (Date.now() - cached.fetchedAt) / 1000 < STATUS_TTL_SECS)
                continue;
            const scope = scopes.get(provider) ?? defaultScope(provider);
            this._statusPages.fetch(feed, scope, result => {
                if (generation !== this._generation || !this._indicator || !result)
                    return;
                // Turned off while this was out: the strips stay hidden.
                if (!this._settings.get_boolean('status-checks-enabled'))
                    return;
                // Rescoped while this was out: the new scope has its own fetch.
                if ((this._statusScopes.get(provider) ?? defaultScope(provider)) !== scope)
                    return;
                this._status[provider] = {...result, scope, fetchedAt: Date.now()};
                this._requestRender();
            });
        }
    }

    // ----- rendering -----

    _requestRender() {
        this._renderScheduler?.request();
    }

    _scheduleUISmoke(resultPath) {
        const generation = this._generation;
        // A fake serve in front of the CLI under test (fakeserve.js): the
        // steps below give it canned answers, everything else goes to the
        // real one, and `requests` lists all that was sent since the start.
        const serveTransport = this._serveTransport;
        const serve = new FakeServe((request, cb) => serveTransport.send(request, cb));
        this._connectServe(serve.client({port: () => this._supervisor?.port}));
        // The missing-CLI state, also on a machine that has a CLI.
        if (GLib.getenv('USAGEBAR_UI_SMOKE_NO_CLI') === '1')
            this._cli = createCliRunner({find: () => null});
        // The run's assertions so far, and whether its result is out.
        let progress = [];
        let finished = false;
        // An error thrown in a timer or a screenshot callback ends the run
        // with that error; nobody else would catch it, and the run would only
        // time out.
        const guarded = callback => {
            try {
                callback();
            } catch (error) {
                finish(progress, error);
            }
        };
        // A rebuilt actor has no position until a frame lays it out.
        const laidOut = () => Main.uiGroup.get_children()
            .every(child => !child.mapped || child.has_allocation());
        // Runs `callback` after `delay` ms, once what the last step changed is
        // laid out: on a loaded host no frame may have passed by then. It
        // waits at most 5 s more, so a check that needs the layout still runs
        // and reports what is missing. Chain steps rather than start two
        // timers together: a late first one leaves the second no frame.
        const later = (delay, callback, waits = 0) => {
            const id = GLib.timeout_add(GLib.PRIORITY_DEFAULT, delay, () => {
                this._uiSmokeTimeoutIds = this._uiSmokeTimeoutIds.filter(value => value !== id);
                if (!finished && generation === this._generation && this._indicator) {
                    if (waits < 100 && !laidOut())
                        later(50, callback, waits + 1);
                    else
                        guarded(callback);
                }
                return GLib.SOURCE_REMOVE;
            });
            this._uiSmokeTimeoutIds.push(id);
        };
        // Shell.Screenshot crashes a nested `gnome-shell --devkit`, so the
        // devkit runs the smoke with USAGEBAR_UI_SMOKE_SCREENSHOTS=0.
        const screenshots = GLib.getenv('USAGEBAR_UI_SMOKE_SCREENSHOTS') !== '0';
        const finish = (assertions, error = null) => {
            if (finished)
                return;
            finished = true;
            const failures = assertions.filter(assertion => !assertion.ok);
            const result = {
                ok: !error && failures.length === 0,
                assertions,
                ...(error ? {error: error.message ?? String(error), stack: error.stack} : {}),
            };
            if (!screenshots) {
                GLib.file_set_contents(resultPath, JSON.stringify(result, null, 2));
                console.log(`usagebar-ui-smoke: ${result.ok ? 'PASS' : 'FAIL'}`);
                return;
            }
            const screenshotPath = GLib.build_filenamev([
                GLib.path_get_dirname(resultPath),
                'cost-dashboard.png',
            ]);
            try {
                const stream = Gio.File.new_for_path(screenshotPath).replace(
                    null,
                    false,
                    Gio.FileCreateFlags.REPLACE_DESTINATION,
                    null);
                const screenshot = new Shell.Screenshot();
                screenshot.screenshot(false, stream, (source, screenshotResult) => {
                    try {
                        source.screenshot_finish(screenshotResult);
                        stream.close(null);
                    } catch (screenshotError) {
                        result.ok = false;
                        result.screenshotError = screenshotError.message ?? String(screenshotError);
                    }
                    GLib.file_set_contents(resultPath, JSON.stringify(result, null, 2));
                    console.log(`usagebar-ui-smoke: ${result.ok ? 'PASS' : 'FAIL'}`);
                });
            } catch (screenshotError) {
                result.ok = false;
                result.screenshotError = screenshotError.message ?? String(screenshotError);
                GLib.file_set_contents(resultPath, JSON.stringify(result, null, 2));
                console.log('usagebar-ui-smoke: FAIL');
            }
        };
        const assertion = (name, ok, details = {}) => ({name, ok: Boolean(ok), ...details});
        // Extra full-stage screenshot next to the result; best-effort.
        const capture = (fileName, then) => {
            const callback = () => guarded(then);
            if (!screenshots) {
                callback();
                return;
            }
            try {
                const stream = Gio.File.new_for_path(GLib.build_filenamev([
                    GLib.path_get_dirname(resultPath), fileName])).replace(
                    null, false, Gio.FileCreateFlags.REPLACE_DESTINATION, null);
                new Shell.Screenshot().screenshot(false, stream, (source, res) => {
                    try {
                        source.screenshot_finish(res);
                        stream.close(null);
                    } catch {
                        // ignored: only the final screenshot is required
                    }
                    callback();
                });
            } catch {
                callback();
            }
        };
        const painted = (name, actor) => {
            const [x, y] = actor?.get_transformed_position?.() ?? [0, 0];
            const state = {
                visible: actor?.visible ?? false,
                mapped: actor?.mapped ?? false,
                width: actor?.get_width?.() ?? 0,
                height: actor?.get_height?.() ?? 0,
                paintOpacity: actor?.get_paint_opacity?.() ?? 0,
                x,
                y,
            };
            const onStage = state.x < global.stage.width && state.y < global.stage.height &&
                state.x + state.width > 0 && state.y + state.height > 0;
            return assertion(name, state.visible && state.mapped && state.width > 0 &&
                state.height > 0 && state.paintOpacity > 0 && onStage, {...state, onStage});
        };

        // Provider marks: logos when icons/ is present. Without them
        // (USAGEBAR_HIDE_PROVIDER_ICONS=1, the extensions.gnome.org build) a
        // mark standing alone becomes the provider's name, and one printed
        // next to the name is left out.
        const logosHidden = GLib.getenv('USAGEBAR_HIDE_PROVIDER_ICONS') === '1';
        const descendants = actor => actor
            ? [actor, ...actor.get_children().flatMap(descendants)] : [];
        const noGenericIcons = (name, root) => assertion(name, !descendants(root).some(actor =>
            actor instanceof St.Icon && actor.icon_name === 'application-x-executable-symbolic'));
        // A logo is any icons/ file other than our own usagebar-* glyphs.
        // A provider logo: from an icons folder, or its light-palette copy.
        const isLogo = actor => actor instanceof St.Icon &&
            actor.gicon instanceof Gio.FileIcon &&
            ['icons', 'light-logos'].includes(actor.gicon.get_file().get_parent()?.get_basename()) &&
            !(actor.gicon.get_file().get_basename() ?? '').startsWith('usagebar-');
        const nameMarks = root => descendants(root)
            .filter(actor => actor.has_style_class_name?.('usagebar-provider-name'))
            .map(actor => actor.text);
        // `names`: the provider names `root` should print in place of logos.
        const markAssertions = (where, root, names) => {
            const shown = nameMarks(root);
            const out = [noGenericIcons(`${where} has no generic icons`, root)];
            if (logosHidden) {
                out.push(assertion(`${where} draws no logos`, !descendants(root).some(isLogo)));
                out.push(assertion(`${where} names providers in place of logos`,
                    shown.length === names.length && names.every(name => shown.includes(name)),
                    {expected: names, actual: shown}));
            } else {
                out.push(assertion(`${where} prints no provider names in place of logos`,
                    shown.length === 0, {actual: shown}));
            }
            return out;
        };
        // Has serve answer /usage with `rows` until serve.clear(), and calls
        // back once the extension shows them. A fetch that was already out
        // lands first.
        const serveRows = (rows, then, attempt = 0) => {
            const wanted = rows.map(row => row.provider).join();
            serve.answer('GET /usage', rows);
            serve.answer('GET /cost', []);
            if (!this._fetchInFlight)
                this._fetchUsage();
            if (!this._fetchInFlight && this._usageRows?.map(row => row.provider).join() === wanted) {
                this._render();
                then();
            } else if (attempt < 100) {
                later(100, () => serveRows(rows, then, attempt + 1));
            } else {
                then(new Error(`the rows served never arrived: ${wanted}`));
            }
        };

        // Machines tab against canned GET /sync/status answers: two Machines
        // active at once, then a failed refresh, then unpaired.
        const machinesSmoke = (assertions, done) => {
            const machinesBox = () => this._indicator._detailBox.get_children()
                .find(child => child._usagebarMachineCards);
            const iso = new Date().toISOString();
            const spend = costUSD => ({costUSD, costIncomplete: false, totalTokens: 0, requests: 0});
            const today = localDateKey();
            // One provider's synced Spend today, for `daily`.
            const dayProvider = (provider, cost, modelName) => ({
                provider,
                totalCost: cost,
                costIncomplete: false,
                inputTokens: cost * 800,
                outputTokens: cost * 200,
                cacheReadTokens: 0,
                cacheCreationTokens: 0,
                totalTokens: cost * 1000,
                requests: 1,
                modelBreakdowns: [{modelName, cost, totalTokens: cost * 1000}],
            });
            const machine = (id, thisMachine, cost, provider, daily) => ({
                machineId: id,
                displayName: id,
                isThisMachine: thisMachine,
                active: true,
                retired: false,
                lastSeen: iso,
                today: spend(cost / 3),
                last30Days: spend(cost),
                models: [{provider, model: `${id}-model`, spend: spend(cost)}],
                days: [{date: today, spend: spend(cost / 3)}],
                coverage: {from: '2026-06-25', to: '2026-09-24'},
                daily: [{date: today, providers: daily}],
            });
            this._indicator._closeCostPanel();
            // A client and a Machine Sync state of their own, so an answer the
            // live ones still wait for changes nothing here; they come back at
            // the end.
            const live = {serve: this._serve, sync: this._sync};
            const setSync = answer => {
                serve.answer('GET /sync/status', answer);
                this._sync.tick();
                this._render();
            };
            serve.answer('GET /health', {status: 'ok', capabilities: ['machineSync']});
            serve.answer('POST /sync/push', {status: 'pushed', uploaded: []});
            // The canned answers need no serve, so they also come while the
            // real one is restarting and has no port.
            this._connectServe(serve.client({port: () => this._supervisor?.port || 1}));
            setSync({
                paired: true,
                refreshedAt: iso,
                status: {
                    today,
                    total: {today: spend(10 / 3), last30Days: spend(10)},
                    errors: [],
                    // qa-laptop (this Machine) synced the same $6 its local
                    // report holds; the dashboard must not count it twice.
                    machines: [
                        machine('qa-laptop', true, 6, 'claude',
                            [dayProvider('claude', 6, 'qa-shared-model')]),
                        machine('qa-desk', false, 4, 'codex',
                            [dayProvider('claude', 1, 'qa-shared-model'), dayProvider('codex', 3, 'qa-desk-model')]),
                    ],
                },
            });
            this._indicator.menu.open();
            this._indicator._tabButtons.get('machines').emit('clicked', 1);
            later(400, () => {
                try {
                    const box = machinesBox();
                    const cards = [...(box?._usagebarMachineCards?.values() ?? [])];
                    assertions.push(assertion('the Machines tab stays hidden (its content is the Spend dropdown)',
                        !this._indicator._tabButtons.get('machines').get_parent()?.get_parent()?.visible));
                    assertions.push(assertion('Machines tab lists both Machines', cards.length === 2,
                        {actual: cards.length}));
                    cards.forEach((card, i) => assertions.push(painted(`Machine card ${i + 1} is painted`, card)));
                    assertions.push(assertion('both Machines show as active', cards.length === 2 &&
                        cards.every(card => card._usagebarDot.has_style_class_name('usagebar-machine-dot-active'))));
                    assertions.push(assertion('fresh data is not greyed',
                        box?._usagebarContent.opacity === 255));
                    assertions.push(assertion('no "covers this Machine only" note', !descendants(box)
                        .some(actor => actor instanceof St.Label && actor.text.includes('this Machine only'))));
                    assertions.push(...markAssertions('Machines tab', box, []));
                } catch (error) {
                    done(error);
                    return;
                }
                // Drill into one Machine, then into All Machines, like a provider.
                const openDetail = (select, name, file, next) => {
                    select();
                    later(200, () => {
                        try {
                            const detailCard = machinesBox()?._usagebarMachineDetail;
                            assertions.push(painted(`${name} detail is painted`, detailCard));
                            assertions.push(assertion(`${name} detail has a chart`, !!detailCard?.get_children()
                                .some(child => child.has_style_class_name?.('usagebar-chart-wrap'))));
                        } catch (error) {
                            done(error);
                            return;
                        }
                        capture(file, () => {
                            this._selectMachine(null);
                            next();
                        });
                    });
                };
                // Opening a Machine points the Providers tab's spend at it;
                // its picker switches Machines and back to this one.
                const labelsOf = actor => actor ? [
                    ...(actor instanceof St.Label ? [actor.text] : []),
                    ...actor.get_children().flatMap(labelsOf),
                ] : [];
                const openPicker = () => this._indicator._scopeHost._usagebarScopeToggle?.emit('clicked', 1);
                const pickStep = next => {
                    later(0, () => {
                        let buttons;
                        try {
                            buttons = this._indicator._scopeHost._usagebarScopeButtons ?? [];
                            assertions.push(assertion('Providers tab has a Machine picker',
                                buttons.length === 3, {actual: buttons.length}));
                            assertions.push(painted('Machine dropdown list is painted', buttons[0]));
                            assertions.push(assertion('opening All Machines selects All in the picker',
                                !!buttons[0]?.has_style_class_name('selected')));
                            const summary = labelsOf(this._overviewView?.summaryButton);
                            assertions.push(assertion('spend summary follows All Machines',
                                summary.some(text => text.includes('all Machines')) &&
                                summary.includes('$10'), {summary}));
                        } catch (error) {
                            done(error);
                            return;
                        }
                        capture('providers-scope-picker.png', () => {
                            buttons[2].emit('clicked', 1);
                            later(300, () => {
                                try {
                                    const summary = labelsOf(this._overviewView?.summaryButton);
                                    assertions.push(assertion('picking qa-desk shows only its spend',
                                        summary.some(text => text.includes('· qa-desk')) &&
                                        summary.includes('$4.00') && !summary.some(text => text.includes('all Machines')),
                                        {summary}));
                                } catch (error) {
                                    done(error);
                                    return;
                                }
                                assertions.push(assertion('picking a Machine closes the dropdown',
                                    !this._indicator._scopeHost._usagebarScopeButtons.length));
                                capture('providers-scoped.png', () => {
                                    openPicker();
                                    this._indicator._scopeHost._usagebarScopeButtons[1].emit('clicked', 1);
                                    later(300, () => {
                                        try {
                                            const summary = labelsOf(this._overviewView?.summaryButton);
                                            // This Machine's own report alone, named after it.
                                            assertions.push(assertion('picking this Machine restores its cost reports',
                                                this._spendScope === 'this' && summary.includes('$6.00') &&
                                                summary.some(text => text.includes('· qa-laptop')) &&
                                                !summary.some(text => text.includes('qa-desk') ||
                                                    text.includes('all Machines')), {summary}));
                                        } catch (error) {
                                            done(error);
                                            return;
                                        }
                                        this._indicator._tabButtons.get('machines').emit('clicked', 1);
                                        later(200, next);
                                    });
                                });
                            });
                        });
                    });
                };
                // This Machine's local cost report: the same $6 qa-laptop
                // synced, so the All Machines total is $10, not $16.
                const liveCosts = this._costs;
                const setCosts = costs => {
                    this._costs = costs;
                    this._costVersion++;
                    this._costOverviewReports = {};
                    this._costOverviewCache.clear();
                };
                // The dashboard's own Machine scope switch, with the All
                // Machines dashboard open: picking qa-desk redraws it and the
                // spend row for qa-desk alone, the range and chart metric
                // keep it, a Machine that leaves falls back to All Machines,
                // many Machines turn it into a dropdown, and reopening the
                // menu starts on All Machines again.
                const panelRefs = () => this._indicator._costPanel.child?._usagebarSmoke;
                const selectedScope = refs => [...(refs?.scopeButtons ?? new Map())]
                    .filter(([, button]) => button.has_style_class_name('selected')).map(([id]) => id);
                const dashboardScopeStep = after => {
                    const fullPayload = this._sync.payload;
                    let refs;
                    let baseWidth;
                    try {
                        refs = panelRefs();
                        baseWidth = refs?.panel.get_width() ?? 0;
                        assertions.push(assertion('dashboard scope switch is segmented while it fits',
                            refs?.scopeMode === 'segmented', {actual: refs?.scopeMode ?? null}));
                        assertions.push(painted('dashboard scope switch is painted', refs?.scopeSwitch));
                        assertions.push(assertion('scope switch lists All Machines, then each Machine',
                            JSON.stringify([...refs.scopeButtons.keys()]) === '["all","this","qa-desk"]',
                            {actual: [...refs.scopeButtons.keys()]}));
                        for (const [id, button] of refs.scopeButtons)
                            assertions.push(painted(`scope switch entry ${id} is painted`, button));
                        assertions.push(assertion('the dashboard starts on All Machines',
                            JSON.stringify(selectedScope(refs)) === '["all"]', {actual: selectedScope(refs)}));
                    } catch (error) {
                        done(error);
                        return;
                    }
                    refs.scopeButtons.get('qa-desk').emit('clicked', 1);
                    later(300, () => {
                        try {
                            const scoped = panelRefs();
                            assertions.push(painted('qa-desk dashboard is painted', scoped?.panel));
                            assertions.push(assertion('picking qa-desk changes the dashboard total',
                                scoped?.totalLabel.text === '$4.00*', {actual: scoped?.totalLabel.text ?? null}));
                            assertions.push(assertion('qa-desk dashboard holds only its providers',
                                JSON.stringify(scoped?.providerNames) === '["codex","claude"]',
                                {actual: scoped?.providerNames ?? null}));
                            assertions.push(assertion('qa-desk is selected in the switch',
                                JSON.stringify(selectedScope(scoped)) === '["qa-desk"]',
                                {actual: selectedScope(scoped)}));
                            const summary = labelsOf(this._overviewView?.summaryButton);
                            assertions.push(assertion('spend row follows and names the dashboard scope',
                                summary.some(text => text.includes('· qa-desk')) && summary.includes('$4.00'),
                                {summary}));
                        } catch (error) {
                            done(error);
                            return;
                        }
                        capture('dashboard-scope-machine.png', () => {
                            panelRefs().rangeButtons.get(7).emit('clicked', 1);
                            later(250, () => {
                                try {
                                    const ranged = panelRefs();
                                    assertions.push(assertion('a range change keeps the scope',
                                        this._indicator._costPanel._usagebarRangeDays === 7 &&
                                        JSON.stringify(selectedScope(ranged)) === '["qa-desk"]' &&
                                        ranged.totalLabel.text === '$4.00*',
                                        {selected: selectedScope(ranged), total: ranged?.totalLabel.text}));
                                    ranged.metricButtons.get('tokens').emit('clicked', 1);
                                    assertions.push(assertion('a chart metric change keeps the scope',
                                        this._spendScopeId() === 'qa-desk' &&
                                        ranged.chartTitle.text === 'Daily tokens'));
                                    // qa-desk leaves the Sync Group.
                                    setSync({...fullPayload, status: {...fullPayload.status,
                                        machines: fullPayload.status.machines.filter(m => m.machineId !== 'qa-desk')}});
                                    const fallen = panelRefs();
                                    assertions.push(assertion('a Machine that left falls back to All Machines',
                                        this._spendScope === null &&
                                        JSON.stringify([...fallen.scopeButtons.keys()]) === '["all","this"]' &&
                                        JSON.stringify(selectedScope(fallen)) === '["all"]' &&
                                        fallen.totalLabel.text === '$6.00*',
                                        {keys: [...(fallen?.scopeButtons.keys() ?? [])],
                                            total: fallen?.totalLabel.text}));
                                    // Many Machines: a dropdown, and the header stays inside the panel.
                                    const many = Array.from({length: 8}, (_, i) => machine(
                                        `qa-workstation-${i + 1}`, false, 1, 'codex',
                                        [dayProvider('codex', 1, 'qa-desk-model')]));
                                    setSync({...fullPayload, status: {...fullPayload.status,
                                        machines: [...fullPayload.status.machines, ...many]}});
                                } catch (error) {
                                    done(error);
                                    return;
                                }
                                later(300, () => {
                                    let crowded;
                                    try {
                                        crowded = panelRefs();
                                        assertions.push(assertion('many Machines turn the switch into a dropdown',
                                            crowded?.scopeMode === 'dropdown' && !crowded.scopeSwitch.visible,
                                            {actual: crowded?.scopeMode ?? null}));
                                        assertions.push(painted('scope dropdown is painted', crowded?.scopeToggle));
                                        const [px] = crowded.panel.get_transformed_position();
                                        const [hx] = crowded.header.get_transformed_position();
                                        assertions.push(assertion('the header does not overflow the panel',
                                            crowded.panel.get_width() === baseWidth &&
                                            hx + crowded.header.get_width() <= px + crowded.panel.get_width(),
                                            {panel: crowded.panel.get_width(), baseWidth,
                                                header: crowded.header.get_width()}));
                                        crowded.scopeToggle.emit('clicked', 1);
                                    } catch (error) {
                                        done(error);
                                        return;
                                    }
                                    later(200, () => {
                                        try {
                                            assertions.push(painted('scope dropdown list is painted',
                                                crowded.scopeList));
                                            assertions.push(assertion('the dropdown lists every Machine',
                                                crowded.scopeItems.size === 11, {actual: crowded.scopeItems.size}));
                                        } catch (error) {
                                            done(error);
                                            return;
                                        }
                                        capture('dashboard-scope-dropdown.png', () => {
                                            crowded.scopeItems.get('qa-workstation-3').emit('clicked', 1);
                                            later(300, () => {
                                                try {
                                                    const picked = panelRefs();
                                                    const summary = labelsOf(this._overviewView?.summaryButton);
                                                    assertions.push(assertion('the dropdown picks a Machine',
                                                        this._spendScopeId() === 'qa-workstation-3' &&
                                                        picked?.totalLabel.text === '$1.00*' &&
                                                        summary.some(text => text.includes('· qa-workstation-3')),
                                                        {total: picked?.totalLabel.text, summary}));
                                                    // Reopening the menu starts on All Machines.
                                                    setSync(fullPayload);
                                                    this._setSpendScope('qa-desk');
                                                    this._indicator.menu.close();
                                                    this._indicator.menu.open();
                                                    assertions.push(assertion('opening the menu resets to All Machines',
                                                        this._spendScope === null && this._spendScopeId() === 'all'));
                                                } catch (error) {
                                                    done(error);
                                                    return;
                                                }
                                                later(300, after);
                                            });
                                        });
                                    });
                                });
                            });
                        });
                    });
                };
                // Synced data the dashboard lacks or holds stale, with the
                // All Machines dashboard open: qa-desk's Coverage starts 20
                // days ago and the payload is 10 minutes old. The 90-day
                // range names qa-desk, the 7-day one doesn't; the Machines
                // tab's banner shows and the other Machines' part is greyed,
                // all of it in qa-desk's scope, none of it in this Machine's.
                const dashboardSyncStep = after => {
                    const fullPayload = this._sync.payload;
                    const daysAgo = n => {
                        const date = new Date();
                        date.setDate(date.getDate() - n);
                        return localDateKey(date);
                    };
                    const pickScope = id => panelRefs().scopeButtons.get(id).emit('clicked', 1);
                    // The rebuilt spend row the dashboard hangs off needs a
                    // layout before a range change places the panel by it, and
                    // the new panel one before it is checked.
                    const pickRange = (days, then) => later(300, () => {
                        panelRefs().rangeButtons.get(days).emit('clicked', 1);
                        later(300, then);
                    });
                    try {
                        setSync({
                            ...fullPayload,
                            refreshedAt: new Date(Date.now() - 10 * 60 * 1000).toISOString(),
                            status: {...fullPayload.status, machines: fullPayload.status.machines.map(m =>
                                m.machineId === 'qa-desk' ? {...m, coverage: {from: daysAgo(20), to: today}} : m)},
                        });
                    } catch (error) {
                        done(error);
                        return;
                    }
                    pickRange(90, () => {
                        try {
                            const refs = panelRefs();
                            assertions.push(painted('stale dashboard is painted', refs?.panel));
                            assertions.push(assertion('stale sync data shows the Machines-tab banner',
                                !!refs?.syncBanner?.has_style_class_name('usagebar-machines-banner') &&
                                refs.syncBanner.text.includes('Machine data is out of date.'),
                                {actual: refs?.syncBanner?.text ?? null}));
                            assertions.push(painted('dashboard sync banner is painted', refs?.syncBanner));
                            assertions.push(assertion('the other Machines\' part is greyed, this one\'s is not',
                                refs?.syncedTotalLabel?.opacity < 255 && refs.syncedBars.length > 0 &&
                                refs.syncedBars.every(bar => bar.opacity < 255) && refs.body.opacity === 255,
                                {synced: refs?.syncedTotalLabel?.opacity ?? null, body: refs?.body.opacity}));
                            assertions.push(assertion('90 days: a note names the Machine with short Coverage',
                                !!refs?.coverageNote?.text.startsWith('qa-desk\'s synced history starts'),
                                {actual: refs?.coverageNote?.text ?? null}));
                            assertions.push(painted('short Coverage note is painted', refs?.coverageNote));
                        } catch (error) {
                            done(error);
                            return;
                        }
                        capture('dashboard-stale.png', () => {
                            panelRefs().rangeButtons.get(7).emit('clicked', 1);
                            later(250, () => {
                                try {
                                    assertions.push(assertion('7 days: no short Coverage note',
                                        panelRefs()?.coverageNote === null));
                                    pickScope('qa-desk');
                                } catch (error) {
                                    done(error);
                                    return;
                                }
                                later(300, () => {
                                    try {
                                        const refs = panelRefs();
                                        assertions.push(assertion('another Machine\'s stale dashboard is greyed',
                                            !!refs?.syncBanner && refs.body.opacity < 255,
                                            {body: refs?.body.opacity}));
                                        pickScope('this');
                                    } catch (error) {
                                        done(error);
                                        return;
                                    }
                                    later(300, () => {
                                        try {
                                            const refs = panelRefs();
                                            assertions.push(assertion('this Machine\'s dashboard shows no sync notice',
                                                refs?.syncBanner === null && refs.coverageNote === null &&
                                                refs.body.opacity === 255));
                                            // Back to fresh data, All Machines and 30 days.
                                            pickScope('all');
                                            setSync(fullPayload);
                                        } catch (error) {
                                            done(error);
                                            return;
                                        }
                                        pickRange(30, after);
                                    });
                                });
                            });
                        });
                    });
                };
                const scopeStep = next => {
                    setCosts([{
                        provider: 'claude',
                        source: 'qa-fixture',
                        last30DaysCostUSD: 6,
                        totals: {totalCost: 6},
                        daily: [{
                            date: today, totalCost: 6, totalTokens: 6000, inputTokens: 4800, outputTokens: 1200,
                            modelBreakdowns: [{modelName: 'qa-shared-model', cost: 6, totalTokens: 6000}],
                        }],
                    }]);
                    for (const {provider} of this._rows) // no refetch replaces it
                        this._costSchedule.finished(provider, {timedOut: false, now: Date.now()});
                    this._indicator._tabButtons.get('providers').emit('clicked', 1);
                    later(300, () => {
                        try {
                            assertions.push(painted('Machine dropdown is painted',
                                this._indicator._scopeHost._usagebarScopeToggle));
                            const summary = labelsOf(this._overviewView?.summaryButton);
                            assertions.push(assertion('spend row covers all Machines, this one once',
                                summary.some(text => text.includes('all Machines')) &&
                                summary.includes('$10'), {summary}));
                        } catch (error) {
                            done(error);
                            return;
                        }
                        // The dashboard it opens combines both Machines.
                        this._overviewView.summaryButton.emit('clicked', 1);
                        later(400, () => {
                            try {
                                const refs = this._indicator._costPanel.child?._usagebarSmoke;
                                assertions.push(painted('All Machines cost dashboard is painted', refs?.panel));
                                assertions.push(assertion('dashboard total counts both Machines, this one once',
                                    refs?.totalLabel.text === '$10*', {actual: refs?.totalLabel.text ?? null}));
                                assertions.push(assertion('dashboard splits both Machines by provider',
                                    JSON.stringify(refs?.providerNames) === '["claude","codex"]',
                                    {actual: refs?.providerNames ?? null}));
                                assertions.push(assertion('a model on two Machines is one breakdown row',
                                    JSON.stringify(refs?.modelNames) === '["qa-shared-model","qa-desk-model"]',
                                    {actual: refs?.modelNames ?? null}));
                                assertions.push(assertion('fresh data with full Coverage: no note, no banner',
                                    refs?.syncBanner === null && refs?.coverageNote === null &&
                                    refs?.syncedTotalLabel === null));
                            } catch (error) {
                                done(error);
                                return;
                            }
                            capture('dashboard-all-machines.png', () => dashboardSyncStep(() => dashboardScopeStep(() => {
                                this._indicator._closeCostPanel();
                                openPicker();
                                later(300, () => pickStep(next));
                            })));
                        });
                    });
                };
                const staleStep = () => {
                    setSync({...this._sync.payload, error: "Couldn't reach the Sync Server", reason: 'network'});
                    later(200, () => {
                        try {
                            const staleBox = machinesBox();
                            assertions.push(assertion('failed refresh keeps the last good data',
                                staleBox?._usagebarMachineCards.size === 2));
                            assertions.push(assertion('stale data is greyed',
                                staleBox?._usagebarContent.opacity < 255,
                                {opacity: staleBox?._usagebarContent.opacity}));
                            assertions.push(assertion('stale data shows a banner', staleBox?.get_children()
                                .some(child => child.has_style_class_name?.('usagebar-machines-banner'))));
                        } catch (error) {
                            done(error);
                            return;
                        }
                        capture('machines-stale.png', () => {
                            try {
                                setSync({paired: false});
                                assertions.push(assertion('tab strip is hidden when not paired',
                                    !this._indicator._tabItem.visible));
                                assertions.push(assertion('unpairing returns to the Providers tab',
                                    this._view === 'providers'));
                                this._spendScope = null; // the default: All Machines while paired
                                this._render();
                                const summary = labelsOf(this._overviewView?.summaryButton);
                                assertions.push(assertion('unpaired, the spend row is this Machine\'s alone',
                                    summary.includes('$6.00') &&
                                    !summary.some(text => text.includes('Machines')), {summary}));
                                this._indicator.menu.close();
                                serve.clear();
                                this._serve = live.serve;
                                this._sync = live.sync;
                                this._spendScope = null;
                                setCosts(liveCosts);
                                done();
                            } catch (error) {
                                done(error);
                            }
                        });
                    });
                };
                // The Sync Group ends in two days: a notice in the
                // popover even with one Machine, data that isn't greyed, and
                // one notification however often it's read.
                const expiryStep = () => {
                    const titles = [];
                    const notify = this._notify;
                    this._notify = title => titles.push(title);
                    this._settings.reset('notified-sync-expiry');
                    const {status} = this._sync.payload;
                    const expiresAt = new Date(Date.now() + 47 * 3600 * 1000).toISOString();
                    try {
                        for (const generatedAt of ['first', 'second'])
                            setSync({...this._sync.payload, status: {
                                ...status, expiresAt, generatedAt, machines: status.machines.slice(0, 1),
                            }});
                    } finally {
                        this._notify = notify;
                        this._settings.reset('notified-sync-expiry');
                    }
                    later(200, () => {
                        try {
                            assertions.push(assertion('an expiring Sync Group notifies once',
                                titles.length === 1 && titles[0] === 'Sync ends in 2 days', {actual: titles}));
                            const {_noticeItem: item, _noticeLabel: label} = this._indicator;
                            assertions.push(assertion('an expiring Sync Group of one Machine shows a notice',
                                item.visible && label.text.startsWith('⚠ Sync ends in 2 days ('),
                                {actual: label.text}));
                            assertions.push(painted('expiry notice is painted', label));
                            assertions.push(assertion('expiry does not grey the data',
                                machinesBox()?._usagebarContent.opacity === 255));
                        } catch (error) {
                            done(error);
                            return;
                        }
                        capture('sync-expiry.png', () => {
                            setSync({...this._sync.payload, status});
                            assertions.push(assertion('without an expiry there is no notice',
                                !this._indicator._noticeItem.visible));
                            staleStep();
                        });
                    });
                };
                capture('machines-tab.png', () => {
                    openDetail(() => machinesBox()._usagebarMachineCards.get('qa-desk').emit('clicked', 1),
                        'Machine', 'machines-detail.png', () => openDetail(() => this._selectMachine('all'),
                            'All Machines', 'machines-all.png', () => later(200, () => {
                                assertions.push(assertion('back returns to the Machines list',
                                    machinesBox()?._usagebarMachineCards.size === 2));
                                scopeStep(expiryStep);
                            })));
                });
            });
        };

        // Machine Sync support of the CLI under test. Without it (upstream's
        // CLI, or the stub with STUB_CODEXBAR_SYNC=0) the popover has no
        // Machines tab and sends no /sync/* requests; the Machines fixture
        // smoke then has nothing to show and is skipped.
        // USAGEBAR_UI_SMOKE_EXPECT_SYNC=0|1 asserts which case this run is.
        const expectSync = GLib.getenv('USAGEBAR_UI_SMOKE_EXPECT_SYNC');
        const steps = []; // filled once the smoke starts
        const syncSupportSmoke = (assertions, done, attempt = 0) => {
            const support = this._sync.support;
            if (support === 'unknown' && attempt < 40) {
                later(250, () => syncSupportSmoke(assertions, done, attempt + 1));
                return;
            }
            if (expectSync === '0' || expectSync === '1') {
                const wanted = expectSync === '1' ? 'available' : 'needs-upgrade';
                assertions.push(assertion(`Machine Sync support is ${wanted}`, support === wanted,
                    {actual: support}));
            }
            if (support !== 'needs-upgrade') {
                done();
                return;
            }
            steps.splice(steps.indexOf(machinesSmoke), 1);
            const syncRequests = () => serve.requests.filter(request => request.includes(' /sync/')).length;
            const before = syncRequests();
            if (this._sync.report) {
                // The report answered first, so not even a probe was sent.
                assertions.push(assertion('a report without machineSync sends no /sync/* request',
                    before === 0, {actual: before}));
            }
            this._indicator.menu.open();
            for (let i = 0; i < 3; i++)
                this._sync.tick();
            this._view = 'machines'; // a stale selection falls back to Providers
            this._render();
            later(400, () => {
                try {
                    assertions.push(assertion('no /sync/* requests without Machine Sync',
                        syncRequests() === before, {before, after: syncRequests()}));
                    assertions.push(assertion('no Machines tab without Machine Sync',
                        !this._indicator._tabItem.visible));
                    assertions.push(assertion('popover stays on Providers without Machine Sync',
                        this._view === 'providers'));
                } catch (error) {
                    done(error);
                    return;
                }
                capture('no-machine-sync.png', () => {
                    this._indicator.menu.close();
                    done();
                });
            });
        };

        // Chips in batches small enough for the 1024px headless panel, so
        // nothing is squeezed in the screenshots.
        const markBatches = [
            {mode: 'ring-percent', providers: ['claude', 'codex']},
            {mode: 'ring-percent', providers: ['alibabatokenplan']},
            {mode: 'ring-percent', providers: ['opencodego']},
            {mode: 'name-percent', providers: ['gemini']},
        ];
        // Every panel-position value moves the indicator to its box and slot
        // live, keeping its statusArea entry, and its popover opens inside the
        // monitor there. Then the value the smoke started with comes back.
        const panelPositionSmoke = (assertions, done, queue = null,
            initial = this._settings.get_string('panel-position')) => {
            const values = queue ?? [...PANEL_POSITIONS.map(p => p.value), initial];
            const value = values.shift();
            const finishStep = (error = null) => {
                this._indicator.menu.close();
                if (error)
                    this._settings.set_string('panel-position', initial);
                done(error);
            };
            this._settings.set_string('panel-position', value);
            later(150, () => {
                try {
                    const {box, index} = panelPlacement(value);
                    const container = this._indicator.container;
                    const parent = container.get_parent();
                    const target = panelBox(box);
                    const at = index < 0
                        ? target.get_last_child() : target.get_child_at_index(index);
                    assertions.push(assertion(`panel position ${value} places the indicator`,
                        parent === target && at === container &&
                        Main.panel.statusArea[this.uuid] === this._indicator && container.visible,
                        {box: ['left', 'center', 'right'].find(name => panelBox(name) === parent) ?? null,
                            index: parent?.get_children().indexOf(container) ?? null}));
                    if (!values.length) {
                        finishStep();
                        return;
                    }
                    this._indicator.menu.open();
                } catch (error) {
                    finishStep(error);
                    return;
                }
                later(300, () => {
                    try {
                        const popover = this._indicator.menu.actor;
                        const monitor = Main.layoutManager.findMonitorForActor(this._indicator.container);
                        const [x, y] = popover.get_transformed_position();
                        const [width, height] = popover.get_transformed_size();
                        assertions.push(assertion(`popover at panel position ${value} stays on the monitor`,
                            popover.visible && width > 0 && x >= monitor.x && y >= monitor.y &&
                            x + width <= monitor.x + monitor.width &&
                            y + height <= monitor.y + monitor.height,
                            {x, y, width, height, monitor: [monitor.x, monitor.y, monitor.width, monitor.height]}));
                        this._indicator.menu.close();
                    } catch (error) {
                        finishStep(error);
                        return;
                    }
                    panelPositionSmoke(assertions, done, values, initial);
                });
            });
        };
        const markSmoke = (assertions, done, batch = 0) => {
            const {mode, providers} = markBatches[batch];
            this._settings.set_string('chip-display-mode', mode);
            const rows = providers.map(provider => ({provider, usage: {primary: {usedPercent: 40}}}));
            const finishStep = (error = null) => {
                this._settings.reset('chip-display-mode');
                serveRows([], () => {
                    serve.clear();
                    this._costSchedule.reset(); // the canned costs count for nothing
                    this._fetchUsage();
                    done(error);
                });
            };
            const checkMarks = () => {
                let marks;
                try {
                    marks = new Map(providers.map(provider => [provider,
                        this._indicator._panelEntries.get(provider)?.box.get_first_child()]));
                    for (const [provider, mark] of marks) {
                        const name = PROVIDER_META[provider].name;
                        if (mode === 'name-percent' && logosHidden) {
                            assertions.push(assertion('name-percent chip prints its name once',
                                !mark?.has_style_class_name?.('usagebar-provider-name') &&
                                this._indicator._panelEntries.get(provider)?.label?.text === 'Gemini 40%'));
                        } else if (logosHidden || provider === 'alibabatokenplan') {
                            assertions.push(assertion(`${provider} panel chip shows its name`,
                                mark instanceof St.Label && mark.has_style_class_name('usagebar-provider-name') &&
                                mark.text === capName(name) && /color: #[0-9a-f]{6}/.test(mark.get_style() ?? ''),
                                {actual: mark?.text ?? null, style: mark?.get_style?.() ?? null}));
                        } else {
                            assertions.push(assertion(`${provider} panel chip shows its logo`, isLogo(mark)));
                        }
                    }
                    assertions.push(noGenericIcons('panel chips have no generic icons',
                        this._indicator._chipBox));
                } catch (error) {
                    finishStep(error);
                    return;
                }
                later(300, () => {
                    try {
                        for (const [provider, mark] of marks)
                            assertions.push(painted(`${provider} panel mark is painted`, mark));
                    } catch (error) {
                        finishStep(error);
                        return;
                    }
                    capture(`${logosHidden ? 'panel-names' : 'panel-logos'}-${batch + 1}.png`, () => {
                        if (batch + 1 < markBatches.length) {
                            markSmoke(assertions, done, batch + 1);
                            return;
                        }
                        finishStep();
                    });
                });
            };
            serveRows(rows, error => {
                if (error)
                    finishStep(error);
                else
                    checkMarks();
            });
        };

        // The popover's All tab, then one provider's detail view, over fixture
        // rows (the offline stub CLI reports none); runs after the cost
        // smoke so the All tab's spend summary has data too.
        const popoverSmoke = (assertions, done) => {
            const liveRows = this._rows;
            const done_ = error => {
                this._rows = liveRows;
                this._selectedProvider = null;
                this._render();
                done(error);
            };
            const fixtureCosts = this._costs;
            this._indicator._closeCostPanel();
            this._indicator.menu.open();
            const allTab = () => {
                let rows;
                try {
                    const box = this._indicator._detailBox;
                    rows = descendants(box).filter(actor => actor._usagebarRowState);
                    assertions.push(assertion('All tab lists providers', rows.length > 0,
                        {actual: rows.length}));
                    assertions.push(...markAssertions('All tab', box, []));
                    const tags = descendants(box)
                        .filter(actor => actor.has_style_class_name?.('usagebar-plan-tag') && actor.visible)
                        .map(actor => actor.text);
                    assertions.push(assertion('All tab tags each plan beside its name',
                        JSON.stringify(tags) === JSON.stringify(['Max 20x', 'Plus']), {actual: tags}));
                    if (logosHidden) {
                        assertions.push(assertion('All tab rows leave out the icon slot',
                            !descendants(box).some(actor =>
                                actor.has_style_class_name?.('usagebar-compact-icon-wrap'))));
                    }
                } catch (error) {
                    done_(error);
                    return;
                }
                capture('popover-all.png', () => {
                    if (!rows.length) {
                        this._indicator.menu.close();
                        done_();
                        return;
                    }
                    this._selectedProvider = rows[0]._usagebarRowState.provider;
                    this._render();
                    later(300, () => {
                        try {
                            const box = this._indicator._detailBox;
                            assertions.push(...markAssertions('provider detail', box, []));
                            const head = descendants(box)
                                .find(actor => actor.has_style_class_name?.('usagebar-detail-head'));
                            assertions.push(painted('provider detail header is painted', head));
                            // The fixture's Claude pace splits each window bar
                            // in two; only the session is over pace.
                            const bars = descendants(box)
                                .filter(actor => actor.has_style_class_name?.('usagebar-bar'));
                            const pieces = bars.map(bar => bar.get_children());
                            assertions.push(assertion('pace splits each window bar in two',
                                pieces.length === 2 && pieces.every(p => p.length === 2),
                                {pieces: pieces.map(p => p.length)}));
                            const deficit = descendants(bars[0])
                                .find(actor => actor.has_style_class_name?.('usagebar-pace-deficit'));
                            assertions.push(painted('usage past the pace point is painted', deficit));
                            assertions.push(assertion('a window under pace has no deficit fill',
                                !descendants(bars[1]).some(actor =>
                                    actor.has_style_class_name?.('usagebar-pace-deficit') && actor.visible)));
                            if (logosHidden) {
                                assertions.push(assertion('provider detail header leaves out the icon slot',
                                    !descendants(head).some(actor =>
                                        actor.has_style_class_name?.('usagebar-compact-icon-wrap'))));
                            }
                        } catch (error) {
                            done_(error);
                            return;
                        }
                        capture('popover-detail.png', () => {
                            this._selectedProvider = null;
                            this._indicator.menu.close();
                            done_();
                        });
                    });
                });
            };
            // Opening refetches from the CLI; install the fixtures after that
            // has landed.
            const installRows = (attempt = 0) => {
                if (this._fetchInFlight && attempt < 50) {
                    later(100, () => installRows(attempt + 1));
                    return;
                }
                this._rows = [
                    // Pace splits both bars: the session over pace, the week under.
                    {provider: 'claude', usage: {primary: {usedPercent: 42}, secondary: {usedPercent: 18},
                        loginMethod: 'Claude Max 20x'},
                    pace: {
                        primary: {stage: 'behind', deltaPercent: 8, expectedUsedPercent: 34,
                            summary: '8% in deficit | Expected 34% used | Runs out in 1h 40m'},
                        secondary: {stage: 'ahead', deltaPercent: -12, expectedUsedPercent: 30,
                            summary: '12% in reserve | Expected 30% used | Lasts until reset'},
                    }},
                    {provider: 'codex', usage: {primary: {usedPercent: 73}, identity: {loginMethod: 'plus'}}},
                    {provider: 'opencodego', usage: {primary: {usedPercent: 12}, loginMethod: 'API key'}},
                    {provider: 'alibabatokenplan', usage: {primary: {usedPercent: 95}}},
                ];
                if (this._costs !== fixtureCosts) {
                    this._costs = fixtureCosts;
                    this._costVersion++;
                    this._costOverviewReports = {};
                    this._costOverviewCache.clear();
                }
                this._view = 'providers';
                this._selectedProvider = null;
                this._render();
                later(300, () => allTab());
            };
            later(500, () => installRows());
        };

        // Run with USAGEBAR_UI_SMOKE_NO_CLI=1: the popover shows
        // the install empty state, and its button opens the install page.
        const missingCliSmoke = assertions => {
            const opened = [];
            this._uriLauncher = uri => opened.push(uri);
            this._indicator.menu.open();
            later(400, () => {
                try {
                    const refs = this._indicator._detailBox.get_children()
                        .find(child => child._usagebarOnboarding)?._usagebarOnboarding;
                    assertions.push(painted('missing-CLI title is painted', refs?.title));
                    assertions.push(assertion('missing-CLI title text',
                        refs?.title.text === MISSING_CLI.title, {actual: refs?.title.text ?? null}));
                    assertions.push(painted('missing-CLI explanation is painted', refs?.body));
                    assertions.push(painted('install button is painted', refs?.button));
                    assertions.push(assertion('install button label',
                        refs?.button.label === MISSING_CLI.button, {actual: refs?.button.label ?? null}));
                    assertions.push(assertion('no status line replaces the empty state',
                        !this._indicator._statusItem.visible,
                        {actual: this._indicator._statusLabel.text}));
                    capture('missing-cli.png', () => {
                        try {
                            refs.button.emit('clicked', 1);
                            assertions.push(assertion('install button opens the install page',
                                opened.length === 1 && opened[0] === INSTALL_URL, {actual: opened}));
                            assertions.push(assertion('install button closes the menu',
                                !this._indicator.menu.isOpen));
                            finish(assertions);
                        } catch (error) {
                            finish(assertions, error);
                        } finally {
                            this._uriLauncher = null;
                        }
                    });
                } catch (error) {
                    this._uriLauncher = null;
                    finish(assertions, error);
                }
            });
        };

        // Run with USAGEBAR_UI_SMOKE_ISSUES=1 against the stub CLI with
        // STUB_CODEXBAR_ISSUES=1: the All tab leads with one issues banner,
        // rows show short labels, and Details opens the grouped dialog.
        const issuesSmoke = assertions => {
            let waited = 0;
            const ready = () => {
                if (!(this._rows ?? []).some(row => row.error) && waited < 15000) {
                    waited += 250;
                    later(250, ready);
                    return;
                }
                try {
                    this._indicator.menu.open();
                    this._render();
                } catch (error) {
                    finish(assertions, error);
                    return;
                }
                later(600, () => {
                    try {
                        const view = this._overviewView;
                        const headline = descendants(view?.issuesHost)
                            .find(actor => actor.style_class === 'usagebar-issues-headline');
                        assertions.push(painted('issues banner is painted', headline));
                        assertions.push(assertion('issues banner headline',
                            headline?.text === '2 providers need you to act', {actual: headline?.text ?? null}));
                        const subtitles = descendants(view?.rowsBox)
                            .filter(actor => actor.style_class?.includes('usagebar-compact-subtitle'))
                            .map(actor => actor.text);
                        assertions.push(assertion('rows show short issue labels, not raw errors',
                            subtitles.includes('Sign-in expired') &&
                            !subtitles.some(text => text.includes('{')), {actual: subtitles}));
                    } catch (error) {
                        finish(assertions, error);
                        return;
                    }
                    // Show one row's hover box so the screenshot shows its edges.
                    this._overviewView?.rows.get('claude')?.rowBox.add_style_pseudo_class('hover');
                    capture('issues-popover.png', () => {
                        // The open machine list, when this Machine is paired.
                        if (spendScopeOptions(this._sync?.payload).length) {
                            this._scopeOpen = true;
                            this._render();
                        }
                        later(400, () => capture('issues-scope.png', () => {
                            this._scopeOpen = false;
                            openDialog();
                        }));
                    });
                });
            };
            const openDialog = () => {
                try {
                    this._showIssues();
                } catch (error) {
                    finish(assertions, error);
                    return;
                }
                later(600, () => {
                    try {
                        const cards = descendants(this._issuesDialog)
                            .filter(actor => actor.style_class === 'usagebar-issue-card');
                        assertions.push(assertion('Details dialog lists every issue',
                            cards.length === 6, {actual: cards.length}));
                        const toggle = descendants(cards[0])
                            .find(actor => actor.style_class === 'usagebar-issue-toggle');
                        toggle?.emit('clicked', 1);
                    } catch (error) {
                        finish(assertions, error);
                        return;
                    }
                    later(300, () => capture('issues-dialog.png', () => {
                        this._issuesDialog?.close();
                        // The provider views: one failing, one healthy.
                        const shots = ['codex', 'opencodego'];
                        const shoot = () => {
                            const provider = shots.shift();
                            if (!provider) {
                                finish(assertions);
                                return;
                            }
                            this._indicator.menu.open();
                            this._selectedProvider = provider;
                            this._render();
                            later(600, () => capture(`issues-provider-${provider}.png`, shoot));
                        };
                        later(400, shoot);
                    }));
                });
            };
            ready();
        };

        // Run with USAGEBAR_UI_SMOKE_ACCOUNTS=1 against the stub CLI with
        // STUB_CODEXBAR_ACCOUNTS=1: serve advertises Provider Account rows,
        // and the OpenRouter card shows two accounts, Work active with its
        // Quota and Personal with only its own error.
        const accountsSmoke = assertions => {
            let waited = 0;
            const ready = () => {
                if ((!this._accountCards?.get('openrouter')?.multi || !this._accountKinds) && waited < 15000) {
                    waited += 250;
                    later(250, ready);
                    return;
                }
                try {
                    assertions.push(assertion('usage was asked for account rows',
                        this._usageAccountRows === true, {actual: String(this._usageAccountRows)}));
                    assertions.push(assertion('one overview row per provider',
                        this._rows.filter(row => row.provider === 'openrouter').length === 1,
                        {actual: this._rows.map(row => row.provider)}));
                    this._indicator.menu.open();
                    this._selectedProvider = 'openrouter';
                    this._render();
                } catch (error) {
                    finish(assertions, error);
                    return;
                }
                later(600, () => {
                    try {
                        const box = this._indicator._detailBox;
                        const heads = descendants(box)
                            .filter(actor => actor.style_class === 'usagebar-account-head');
                        const labels = heads.map(head => descendants(head)
                            .filter(actor => actor instanceof St.Label).map(actor => actor.text));
                        assertions.push(assertion('one block per account', heads.length === 2, {labels}));
                        assertions.push(assertion('Work is marked active, Personal is not',
                            labels[1]?.includes('Work') && labels[1]?.includes('Active') &&
                            labels[0]?.includes('Personal') && !labels[0]?.includes('Active'), {labels}));
                        // Personal's key failed: no Quota, so no "updated" time for it.
                        assertions.push(assertion('only the account with Quota shows its freshness',
                            labels[1]?.some(text => /^updated /.test(text)) &&
                            !labels[0]?.some(text => /^updated /.test(text)), {labels}));
                        const headLabel = descendants(box)
                            .find(actor => actor.style_class?.includes('usagebar-account-headlabel'));
                        assertions.push(assertion('the head % names the active account',
                            headLabel?.text === 'Work', {actual: headLabel?.text ?? null}));
                        const banners = descendants(box)
                            .filter(actor => actor.style_class?.includes('usagebar-provider-issue') &&
                                actor.style_class.includes('usagebar-issues-banner'));
                        assertions.push(assertion('only the failing account has an error', banners.length === 1,
                            {actual: banners.length}));
                        if (heads[0])
                            assertions.push(painted('first account block is painted', heads[0]));
                        const addButtons = descendants(box)
                            .filter(actor => actor.style_class?.includes('usagebar-account-add'));
                        assertions.push(assertion('the popover leaves Add account… to Settings',
                            addButtons.length === 0, {actual: addButtons.map(button => button.label)}));
                        assertions.push(assertion('Settings is told OpenRouter can add an account',
                            this._settings.get_strv('account-add-providers').includes('openrouter'),
                            {actual: this._settings.get_strv('account-add-providers')}));
                        const rowButtons = descendants(box)
                            .filter(actor => actor.style_class?.includes('usagebar-account-action'));
                        assertions.push(assertion('each key account offers rename and remove',
                            rowButtons.length === 4, {actual: rowButtons.map(button => button.accessible_name)}));
                    } catch (error) {
                        finish(assertions, error);
                        return;
                    }
                    capture('accounts-provider-openrouter.png', () => privateLabels());
                });
            };
            // Hide Personal Info: ordinals by account id (Work's sorts
            // first), blocks still in row order, and no raw label is left.
            const privateLabels = () => {
                const wasHidden = this._settings.get_boolean('hide-personal-info');
                const restore = () => this._settings.set_boolean('hide-personal-info', wasHidden);
                try {
                    this._settings.set_boolean('hide-personal-info', true);
                    this._render();
                } catch (error) {
                    restore();
                    finish(assertions, error);
                    return;
                }
                later(600, () => {
                    try {
                        const box = this._indicator._detailBox;
                        const texts = descendants(box).filter(actor => actor instanceof St.Label)
                            .map(actor => actor.text);
                        const labels = descendants(box)
                            .filter(actor => actor.style_class === 'usagebar-account-head')
                            .map(head => descendants(head).filter(actor => actor instanceof St.Label)
                                .map(actor => actor.text));
                        assertions.push(assertion('Hide Personal Info shows ordinal labels in row order',
                            labels[0]?.includes('Account 2') && !labels[0]?.includes('Active') &&
                            labels[1]?.includes('Account 1') && labels[1]?.includes('Active'), {labels}));
                        assertions.push(assertion('no raw account label is rendered',
                            !texts.some(text => /\b(Work|Personal)\b/.test(text)), {texts}));
                        const headLabel = descendants(box)
                            .find(actor => actor.style_class?.includes('usagebar-account-headlabel'));
                        assertions.push(assertion('the head names the active account by ordinal',
                            headLabel?.text === 'Account 1', {actual: headLabel?.text ?? null}));
                    } catch (error) {
                        restore();
                        finish(assertions, error);
                        return;
                    }
                    capture('accounts-private-openrouter.png', () => {
                        restore();
                        if (GLib.getenv('USAGEBAR_UI_SMOKE_CLAUDE_SWAP') === '1')
                            claudeSwapSmoke(assertions);
                        else
                            accountActionsSmoke(assertions);
                    });
                });
            };
            ready();
        };

        // Waits for `done()` (60 polls, about 15 s), then runs `then`.
        const waitFor = (done, then) => {
            let waited = 0;
            const poll = () => {
                if (!done() && waited < 15000) {
                    waited += 250;
                    later(250, poll);
                    return;
                }
                then();
            };
            poll();
        };
        const openrouterLabels = () => this._accountCards?.get('openrouter')?.accounts.map(a => a.label) ?? [];
        // Fills the account dialog's fields and submits it the way Enter does.
        const submitAccountDialog = (dialog, values) => {
            const entries = descendants(dialog).filter(actor => actor instanceof St.Entry);
            values.forEach((value, index) => {
                entries[index].text = value;
            });
            (entries[entries.length - 1] ?? null)?.clutter_text.emit('activate');
            return entries.length;
        };

        // Add, rename and remove a key account through the dialogs against the
        // stub serve, which keeps the accounts in memory: each change must
        // close its dialog and refresh the card on its own.
        const accountActionsSmoke = assertions => {
            let dialog;
            try {
                const action = this._addAccountAction('openrouter');
                assertions.push(assertion('Add account… dispatches on the key kind', action?.kind === 'key',
                    {actual: action?.kind ?? null}));
                dialog = this._showAddKeyDialog(action);
                const entries = descendants(dialog).filter(actor => actor instanceof St.Entry);
                assertions.push(assertion('the add dialog asks for a label and a key', entries.length === 2,
                    {actual: entries.length}));
                entries[0].text = 'Side project';
                entries[1].text = 'fake-smoke-key';
            } catch (error) {
                finish(assertions, error);
                return;
            }
            later(400, () => capture('accounts-add-dialog.png', () => {
                try {
                    submitAccountDialog(dialog, ['Side project', 'fake-smoke-key']);
                } catch (error) {
                    finish(assertions, error);
                    return;
                }
                // The dialog fades out while the card refreshes: either can end first.
                waitFor(() => !this._accountDialog && openrouterLabels().includes('Side project'), () => {
                    assertions.push(assertion('the card refreshes with the added account',
                        openrouterLabels().join(',') === 'Personal,Work,Side project',
                        {labels: openrouterLabels()}));
                    assertions.push(assertion('the add dialog closed', !this._accountDialog));
                    const added = this._accountCards?.get('openrouter')?.accounts.at(-1);
                    try {
                        submitAccountDialog(this._showRenameAccountDialog('openrouter', added), ['Hobby']);
                    } catch (error) {
                        finish(assertions, error);
                        return;
                    }
                    waitFor(() => openrouterLabels().includes('Hobby'), () => {
                        assertions.push(assertion('rename changes only that account',
                            openrouterLabels().join(',') === 'Personal,Work,Hobby', {labels: openrouterLabels()}));
                        const personal = this._accountCards?.get('openrouter')?.accounts[0];
                        try {
                            this._showRemoveAccountDialog('openrouter', personal);
                            this._accountDialog?.usagebarConfirm?.emit('clicked', 1);
                        } catch (error) {
                            finish(assertions, error);
                            return;
                        }
                        waitFor(() => !openrouterLabels().includes('Personal'), () => {
                            assertions.push(assertion('remove deletes only that account',
                                openrouterLabels().join(',') === 'Work,Hobby', {labels: openrouterLabels()}));
                            try {
                                this._indicator.menu.open();
                                this._selectedProvider = 'openrouter';
                                this._render();
                            } catch (error) {
                                finish(assertions, error);
                                return;
                            }
                            later(600, () => capture('accounts-after-actions.png', () => soleAccountSmoke(assertions)));
                        });
                    });
                });
            }));
        };

        // Down to one key account (#181): its card has no account blocks, and
        // still offers rename and remove. Removing it leaves neither.
        const soleAccountSmoke = assertions => {
            const sole = () => {
                const row = this._rows.find(r => r.provider === 'openrouter');
                return row ? this._soleAccount(row) : null;
            };
            const actionButtons = () => descendants(this._indicator._detailBox)
                .filter(actor => actor.style_class?.includes('usagebar-account-action'));
            const attempt = step => {
                try {
                    step();
                } catch (error) {
                    finish(assertions, error);
                }
            };
            const checkCard = () => {
                assertions.push(assertion('the only account left is known by its label',
                    sole()?.label === 'Hobby', {actual: sole()}));
                const blocks = descendants(this._indicator._detailBox)
                    .filter(actor => actor.style_class === 'usagebar-account-head');
                const names = actionButtons().map(button => button.accessible_name);
                assertions.push(assertion('a single-account card offers rename and remove, without account blocks',
                    blocks.length === 0 && names.join(',') === 'Rename,Remove',
                    {blocks: blocks.length, names}));
                if (actionButtons()[0])
                    assertions.push(painted('the rename button is painted', actionButtons()[0]));
                capture('accounts-single.png', () => attempt(() => {
                    submitAccountDialog(this._showRenameAccountDialog('openrouter', sole()), ['Main']);
                    waitFor(() => !this._accountDialog && sole()?.label === 'Main', () => attempt(() => {
                        assertions.push(assertion('the only account can be renamed',
                            sole()?.label === 'Main', {actual: sole()}));
                        this._showRemoveAccountDialog('openrouter', sole());
                        this._accountDialog.usagebarConfirm.emit('clicked', 1);
                        const gone = () => !this._rows.some(row => row.provider === 'openrouter');
                        waitFor(() => !this._accountDialog && gone(), () => {
                            assertions.push(assertion('the only account can be removed', gone(),
                                {rows: this._rows.map(row => row.provider)}));
                            finish(assertions);
                        });
                    }));
                }));
            };
            attempt(() => {
                this._showRemoveAccountDialog('openrouter', this._accountCards.get('openrouter').accounts[0]);
                this._accountDialog.usagebarConfirm.emit('clicked', 1);
                waitFor(() => !this._accountDialog && sole()?.label === 'Hobby', () => attempt(() => {
                    this._indicator.menu.open();
                    this._selectedProvider = 'openrouter';
                    this._render();
                    later(600, () => attempt(checkCard));
                }));
            });
        };

        // Run with USAGEBAR_UI_SMOKE_CODEX_ACCOUNTS=1 against the stub CLI with
        // STUB_CODEXBAR_CODEX_ACCOUNTS=1: the Codex card shows the everyday
        // login (active) and two managed accounts, one of them failing with
        // only its own error.
        const codexAccountsSmoke = assertions => {
            let waited = 0;
            const ready = () => {
                if (!this._accountCards?.get('codex')?.multi && waited < 15000) {
                    waited += 250;
                    later(250, ready);
                    return;
                }
                try {
                    assertions.push(assertion('one Codex overview row',
                        this._rows.filter(row => row.provider === 'codex').length === 1,
                        {actual: this._rows.map(row => row.provider)}));
                    this._indicator.menu.open();
                    this._selectedProvider = 'codex';
                    this._render();
                } catch (error) {
                    finish(assertions, error);
                    return;
                }
                later(600, () => {
                    try {
                        const box = this._indicator._detailBox;
                        const heads = descendants(box)
                            .filter(actor => actor.style_class === 'usagebar-account-head');
                        const labels = heads.map(head => descendants(head)
                            .filter(actor => actor instanceof St.Label).map(actor => actor.text));
                        const block = email => labels.find(texts => texts.includes(email)) ?? [];
                        assertions.push(assertion('one block per Codex account', heads.length === 3, {labels}));
                        assertions.push(assertion('the everyday login is the active account',
                            block('me@example.com').includes('Active') &&
                            !block('work@example.com').includes('Active') &&
                            !block('old@example.com').includes('Active'), {labels}));
                        assertions.push(assertion('the failing managed account shows no freshness',
                            block('work@example.com').some(text => /^updated /.test(text)) &&
                            !block('old@example.com').some(text => /^updated /.test(text)), {labels}));
                        const headLabel = descendants(box)
                            .find(actor => actor.style_class?.includes('usagebar-account-headlabel'));
                        assertions.push(assertion('the head % names the everyday login',
                            headLabel?.text === 'me@example.com', {actual: headLabel?.text ?? null}));
                        const banners = descendants(box)
                            .filter(actor => actor.style_class?.includes('usagebar-provider-issue') &&
                                actor.style_class.includes('usagebar-issues-banner'));
                        assertions.push(assertion('only the failing managed account has an error',
                            banners.length === 1, {actual: banners.length}));
                    } catch (error) {
                        finish(assertions, error);
                        return;
                    }
                    capture('accounts-provider-codex.png', () => {
                        if (GLib.getenv('USAGEBAR_UI_SMOKE_CODEX_ADD') === '1')
                            codexAddSmoke(assertions);
                        else
                            finish(assertions);
                    });
                });
            };
            ready();
        };

        // USAGEBAR_UI_SMOKE_CODEX_ADD=1 (after the Codex accounts smoke), with
        // the stub serve started with an action token, STUB_CODEX_BIN naming a
        // fake codex and USAGEBAR_UI_SMOKE_TERMINAL a stand-in terminal: Add
        // account… on the Codex card runs `codexbar codex-accounts add`
        // (cli-login), and the card refreshes with the new managed account
        // once the helper exits.
        const codexAddSmoke = assertions => {
            const codexLabels = () => this._accountCards?.get('codex')?.accounts.map(a => a.label) ?? [];
            const before = codexLabels().length;
            const added = () => {
                assertions.push(assertion('the card refreshes with the added Codex account',
                    codexLabels().length === before + 1 && codexLabels().includes('added@example.com'),
                    {labels: codexLabels()}));
                try {
                    this._indicator.menu.open();
                    this._selectedProvider = 'codex';
                    this._render();
                } catch (error) {
                    finish(assertions, error);
                    return;
                }
                later(600, () => capture('accounts-codex-added.png', () => finish(assertions)));
            };
            const clickAdd = () => {
                try {
                    const action = this._addAccountAction('codex');
                    assertions.push(assertion('Add account… on the Codex card is cli-login',
                        action?.kind === 'cli-login', {actual: action?.kind ?? null}));
                    assertions.push(assertion('Settings is told Codex can add an account',
                        this._settings.get_strv('account-add-providers').includes('codex'),
                        {actual: this._settings.get_strv('account-add-providers')}));
                    // What Settings' Add account… button writes.
                    this._settings.set_string('account-add-request', `codex:${Date.now()}`);
                } catch (error) {
                    finish(assertions, error);
                    return;
                }
                waitFor(() => codexLabels().includes('added@example.com'), added);
            };
            // The kinds arrive after the capability report.
            waitFor(() => this._addAccountAction('codex'), () => {
                try {
                    this._indicator.menu.open();
                    this._selectedProvider = 'codex';
                    this._render();
                } catch (error) {
                    finish(assertions, error);
                    return;
                }
                later(600, clickAdd);
            });
        };

        // Run with USAGEBAR_UI_SMOKE_ICON_SOURCE=1 against the stub CLI with
        // STUB_CODEXBAR_ACCOUNTS=3: OpenRouter has Work (active, 64%),
        // Personal (failing key) and Spare (12%). The panel chip follows the
        // active account, then the one with most headroom; notifications
        // name each account (by ordinal with Hide Personal Info) and don't
        // repeat. Notifications are recorded, not shown.
        const iconSourceSmoke = assertions => {
            const chipPercent = () => this._indicator._panelEntries.get('openrouter')?.state.percent ?? null;
            const titles = [];
            const notify = this._notify;
            const restore = () => {
                this._notify = notify;
                for (const key of ['panel-icon-source', 'hide-personal-info',
                    'notify-session-thresholds', 'notify-weekly-thresholds'])
                    this._settings.reset(key);
            };
            const done = (error = null) => {
                restore();
                finish(assertions, error);
            };
            let waited = 0;
            const ready = () => {
                if ((this._accountCards?.get('openrouter')?.accounts.length ?? 0) < 3 && waited < 15000) {
                    waited += 250;
                    later(250, ready);
                    return;
                }
                try {
                    this._render();
                    assertions.push(assertion('the chip follows the active account by default',
                        chipPercent() === 64, {actual: chipPercent()}));
                    this._settings.set_string('panel-icon-source', 'most-headroom');
                } catch (error) {
                    done(error);
                    return;
                }
                later(400, () => {
                    try {
                        assertions.push(assertion('most headroom picks the account with the lowest percent',
                            chipPercent() === 12, {actual: chipPercent()}));
                        this._notify = title => titles.push(title);
                        this._settings.set_boolean('hide-personal-info', true);
                        this._settings.set_value('notify-session-thresholds', new GLib.Variant('ai', [10]));
                        this._settings.set_value('notify-weekly-thresholds', new GLib.Variant('ai', [10]));
                        this._notified = new Map();
                        this._maybeNotify();
                        const first = [...titles];
                        this._maybeNotify();
                        const openrouter = first.filter(title => title.startsWith('OpenRouter'));
                        assertions.push(assertion('each account crossing notifies once, by ordinal',
                            openrouter.length === 2 &&
                            openrouter.some(title => title.startsWith('OpenRouter (Account 1) ')) &&
                            openrouter.some(title => title.startsWith('OpenRouter (Account 3) ')), {titles: first}));
                        assertions.push(assertion('a single-account provider keeps its title',
                            first.some(title => /^Claude Session \(5h\) at \d+%$/.test(title)), {titles: first}));
                        assertions.push(assertion('repeats stay suppressed', titles.length === first.length,
                            {titles}));
                        assertions.push(assertion('no raw label in a notification',
                            !first.some(title => /\b(Work|Personal|Spare)\b/.test(title)), {titles: first}));
                    } catch (error) {
                        done(error);
                        return;
                    }
                    capture('icon-source-headroom.png', () => done());
                });
            };
            ready();
        };

        // With USAGEBAR_UI_SMOKE_CLAUDE_SWAP=1 and STUB_CODEXBAR_CLAUDE_SWAP=1,
        // after the OpenRouter card: the Claude card shows the two claude-swap
        // slots, the active one first and the other stale with its error.
        const claudeSwapSmoke = assertions => {
            const reauth = GLib.getenv('USAGEBAR_UI_SMOKE_CLAUDE_REAUTH');
            try {
                this._selectedProvider = 'claude';
                this._render();
            } catch (error) {
                finish(assertions, error);
                return;
            }
            later(600, () => {
                try {
                    const box = this._indicator._detailBox;
                    const heads = descendants(box)
                        .filter(actor => actor.style_class === 'usagebar-account-head');
                    const labels = heads.map(head => descendants(head)
                        .filter(actor => actor instanceof St.Label).map(actor => actor.text));
                    // A lone slot is a plain card, without account blocks.
                    const slots = reauth === 'sole' ? 0
                        : reauth === '1' || GLib.getenv('USAGEBAR_UI_SMOKE_CLAUDE_SWITCH') === '1' ? 3 : 2;
                    assertions.push(assertion('one block per claude-swap slot', heads.length === slots, {labels}));
                    if (slots) {
                        assertions.push(assertion('the active slot is marked active, the other stale',
                            labels[0]?.includes('Active') && !labels[0]?.includes('Stale') &&
                            labels[1]?.includes('Stale') && !labels[1]?.includes('Active'), {labels}));
                    }
                    assertions.push(assertion('one overview row for Claude',
                        this._rows.filter(row => row.provider === 'claude').length === 1,
                        {actual: this._rows.map(row => row.provider)}));
                } catch (error) {
                    finish(assertions, error);
                    return;
                }
                capture('accounts-provider-claude.png', () => {
                    if (GLib.getenv('USAGEBAR_UI_SMOKE_CLAUDE_SWITCH') === '1')
                        claudeSwitchSmoke(assertions);
                    else if (reauth === '1' || reauth === 'sole')
                        claudeReauthSmoke(assertions);
                    else if (GLib.getenv('USAGEBAR_UI_SMOKE_CLAUDE_SWAP_ADD') === '1')
                        claudeSwapAddSmoke(assertions);
                    else
                        panelMetricsSmoke(assertions);
                });
            });
        };

        // After the Claude card: extra percentages on the Claude chip, one
        // per pick in panel-metrics, each with its tag (panelmetrics.js).
        // The smoke's own dconf profile holds the setting.
        const panelMetricsSmoke = assertions => {
            const hasStyle = (actor, name) => String(actor?.style_class ?? '').split(/\s+/).includes(name);
            const done = (error = null) => {
                this._settings.set_strv('panel-metrics', []);
                if (error)
                    finish(assertions, error);
                else
                    finish(assertions);
            };
            try {
                const catalog = this._settings.get_strv('known-panel-metrics');
                assertions.push(assertion('the bar catalog lists both claude-swap slots, without emails',
                    catalog.some(entry => entry.includes('"claude-swap:1"')) &&
                    catalog.some(entry => entry.includes('"claude-swap:2"')) &&
                    !catalog.some(entry => entry.includes('@')), {catalog}));
                this._settings.set_strv('panel-metrics', [
                    {p: 'claude', a: 'claude-swap:2', k: 'w0', letter: 'S', color: 'navy'},
                    {p: 'claude', a: 'claude-swap:1', k: 'w1', letter: 'W', color: 'plum'},
                    {p: 'claude', a: 'claude-swap:1', k: 'w0', letter: '', color: 'teal'},
                    {p: 'claude', a: 'claude-swap:9', k: 'w0', letter: 'X', color: 'teal'},
                ].map(entry => JSON.stringify(entry)));
                this._render();
            } catch (error) {
                done(error);
                return;
            }
            later(400, () => {
                try {
                    const box = this._indicator._panelEntries.get('claude')?.box;
                    const extras = descendants(box).filter(actor => hasStyle(actor, 'usagebar-chip-extra'));
                    const values = extras.map(extra => descendants(extra)
                        .find(actor => hasStyle(actor, 'usagebar-chip-extra-value'))?.text);
                    const tags = descendants(box).filter(actor => hasStyle(actor, 'usagebar-chip-tag'))
                        .map(actor => actor.text);
                    assertions.push(assertion('the Claude chip shows one extra per resolvable pick, in order',
                        JSON.stringify(values) === JSON.stringify(['31%', '62%', '88%']), {values}));
                    assertions.push(assertion('tagged picks carry their letters, untagged ones none',
                        JSON.stringify(tags) === JSON.stringify(['S', 'W']), {tags}));
                    const staleValue = descendants(extras[1]).find(actor => hasStyle(actor, 'usagebar-chip-extra-value'));
                    assertions.push(assertion('the stale slot\'s extra is greyed',
                        hasStyle(staleValue, 'usagebar-fg-stale'), {actual: staleValue?.style_class ?? null}));
                } catch (error) {
                    done(error);
                    return;
                }
                capture('panel-metrics.png', () => overviewAccounts());
            });
            // The overview's Claude row: one metrics line per slot, each led
            // by its dot in the slot's tag color.
            const overviewAccounts = () => {
                try {
                    this._indicator._closeCostPanel();
                    this._indicator.menu.close();
                } catch (error) {
                    done(error);
                    return;
                }
                const checkRow = () => {
                    try {
                        const row = this._overviewView?.rows?.get('claude')?.rowBox;
                        const dots = descendants(row).filter(actor => hasStyle(actor, 'usagebar-compact-account-dot'))
                            .map(actor => actor._usagebarDotColor ?? '');
                        assertions.push(assertion('the overview Claude row has one dotted line per slot, in tag colors',
                            dots.length === 2 && dots[0].includes(colorHex('navy')) && dots[1].includes(colorHex('plum')),
                            {dots}));
                        // A layout bug once left the row 1px wide and the popover unpainted.
                        assertions.push(painted('the overview Claude row lays out at full width', row));
                    } catch (error) {
                        done(error);
                        return;
                    }
                    capture('overview-accounts.png', () => done());
                };
                // Reopening lands on the All tab.
                later(300, () => {
                    this._indicator.menu.open();
                    this._render();
                    later(700, checkRow);
                });
            };
        };

        // With USAGEBAR_UI_SMOKE_CLAUDE_SWAP_ADD=1 and STUB_CODEXBAR_CLAUDE_SWAP_ADD=1,
        // after the Claude card, through the stand-in terminal
        // (USAGEBAR_UI_SMOKE_TERMINAL, which exits at once) and stand-in uv
        // (USAGEBAR_UI_SMOKE_UV): Add account… detects claude-swap, which the
        // stub reports missing the first time, so the install offer shows.
        // Install runs the stand-in uv; its marker's status 0 detects again.
        // The next Add account… runs the stub's `claude add-account`, which
        // adds a third slot, and its marker refreshes the card.
        const claudeSwapAddSmoke = assertions => {
            const launched = [];
            let detects = 0;
            const runInTerminal = this._runInTerminal;
            const detectClaudeSwap = this._detectClaudeSwap;
            this._runInTerminal = (argv, onExit) => {
                launched.push(argv);
                return runInTerminal.call(this, argv, onExit);
            };
            this._detectClaudeSwap = cb => {
                detects += 1;
                return detectClaudeSwap.call(this, cb);
            };
            const done = (error = null) => {
                this._runInTerminal = runInTerminal;
                this._detectClaudeSwap = detectClaudeSwap;
                finish(assertions, error);
            };
            const slots = () => this._accountCards?.get('claude')?.accounts.length ?? 0;
            let action;
            try {
                action = this._addAccountAction('claude');
                assertions.push(assertion('Add account… on Claude dispatches on the claude-swap kind',
                    action?.kind === 'claude-swap', {actual: action?.kind ?? null}));
                assertions.push(assertion('Settings is told Claude can add an account',
                    this._settings.get_strv('account-add-providers').includes('claude'),
                    {actual: this._settings.get_strv('account-add-providers')}));
                // What Settings' Add account… button writes.
                this._settings.set_string('account-add-request', `claude:${Date.now()}`);
            } catch (error) {
                done(error);
                return;
            }
            waitFor(() => !!this._accountDialog, () => {
                const texts = this._accountDialog
                    ? descendants(this._accountDialog).filter(actor => actor instanceof St.Label).map(a => a.text)
                    : [];
                assertions.push(assertion('not installed opens the install offer',
                    texts.includes('Install claude-swap'), {texts}));
                assertions.push(assertion('the offer can install with the uv it found',
                    this._accountDialog?.usagebarConfirm?.label === 'Install',
                    {actual: this._accountDialog?.usagebarConfirm?.label ?? null}));
                capture('claude-swap-install-offer.png', () => {
                    try {
                        this._accountDialog?.usagebarConfirm?.emit('clicked', 1);
                    } catch (error) {
                        done(error);
                        return;
                    }
                    // Detect #1 chose the offer; #2 comes from the installer's marker.
                    waitFor(() => detects >= 2, () => {
                        const install = launched[0] ?? [];
                        assertions.push(assertion('Install runs uv as a fixed argv',
                            install[0] === GLib.getenv('USAGEBAR_UI_SMOKE_UV') &&
                            install.slice(1).join(' ') === 'tool install claude-swap', {argv: install}));
                        assertions.push(assertion('the installer\'s marker runs detect again', detects >= 2,
                            {detects}));
                        assertions.push(assertion('the offer closed', !this._accountDialog));
                        const before = slots();
                        later(500, () => {
                            try {
                                this._addAccount(action);
                            } catch (error) {
                                done(error);
                                return;
                            }
                            waitFor(() => slots() > before, () => {
                                const helper = launched[1] ?? [];
                                assertions.push(assertion('installed opens codexbar claude add-account',
                                    helper[0] === this._binary && helper.slice(1).join(' ') === 'claude add-account',
                                    {argv: helper}));
                                assertions.push(assertion('the helper\'s marker refreshes the card with the new slot',
                                    slots() === before + 1, {before, after: slots()}));
                                assertions.push(assertion('nothing logs out',
                                    !launched.some(argv => argv.some(part => /logout/i.test(part)))));
                                try {
                                    this._indicator.menu.open();
                                    this._selectedProvider = 'claude';
                                    this._render();
                                } catch (error) {
                                    done(error);
                                    return;
                                }
                                later(600, () => capture('claude-swap-added.png', () => done()));
                            });
                        });
                    });
                });
            });
        };

        // With USAGEBAR_UI_SMOKE_CLAUDE_SWITCH=1 and STUB_CODEXBAR_CLAUDE_SWITCH=1,
        // after the claude-swap card: Switch on the spare slot shows both
        // progress phases, then spare is the active account; switching back
        // to work fails, and the error stays on work's row.
        const claudeSwitchSmoke = assertions => {
            const hasClass = (actor, name) => String(actor.style_class ?? '').split(/\s+/).includes(name);
            const box = () => this._indicator._detailBox;
            const switchButtons = () => descendants(box()).filter(actor => hasClass(actor, 'usagebar-account-switch'));
            const texts = () => descendants(box()).filter(actor => actor instanceof St.Label).map(actor => actor.text);
            const activeId = () => this._accountCards?.get('claude')?.accounts.find(a => a.active)?.id ?? null;
            const idle = () => !this._accountSwitch?.phase;
            const step = (fileName, check, then) => {
                try {
                    check();
                } catch (error) {
                    finish(assertions, error);
                    return;
                }
                capture(fileName, then);
            };
            try {
                const buttons = switchButtons();
                assertions.push(assertion('only the switchable inactive slot offers Switch', buttons.length === 1,
                    {actual: buttons.map(button => button.accessible_name)}));
                buttons[0].emit('clicked', 1);
            } catch (error) {
                finish(assertions, error);
                return;
            }
            waitFor(() => texts().includes('Switching account…'), () => step('claude-switching.png', () => {
                assertions.push(assertion('the row shows Switching account…',
                    texts().includes('Switching account…'), {texts: texts()}));
                assertions.push(assertion('Switch is disabled while switching',
                    switchButtons().every(button => !button.reactive)));
            }, () => waitFor(() => texts().includes('Refreshing account status…'), () => step(
                'claude-refreshing.png', () => {
                    assertions.push(assertion('the row shows Refreshing account status…',
                        texts().includes('Refreshing account status…'), {texts: texts()}));
                }, () => waitFor(() => idle() && activeId() === 'claude-swap:3', () => step(
                    'claude-switched.png', () => {
                        assertions.push(assertion('the refreshed rows make spare the active account',
                            activeId() === 'claude-swap:3', {actual: activeId()}));
                        assertions.push(assertion('no progress is left once refreshed',
                            !texts().includes('Switching account…') &&
                            !texts().includes('Refreshing account status…'), {texts: texts()}));
                        const buttons = switchButtons();
                        assertions.push(assertion('work now offers Switch', buttons.length === 1 &&
                            buttons[0].reactive, {actual: buttons.map(button => button.accessible_name)}));
                        buttons[0].emit('clicked', 1);
                    }, () => waitFor(() => idle() && texts().some(text => text.startsWith('Account switch failed')),
                        () => step('claude-switch-error.png', () => {
                            const error = descendants(box())
                                .filter(actor => hasClass(actor, 'usagebar-account-switch-error'));
                            assertions.push(assertion('the switch error shows on the row', error.length === 1 &&
                                error[0].text.startsWith('Account switch failed'),
                            {actual: error.map(label => label.text)}));
                            assertions.push(assertion('a failed switch leaves the active account alone',
                                activeId() === 'claude-swap:3', {actual: activeId()}));
                        }, () => finish(assertions)))))))));
        };

        // With USAGEBAR_UI_SMOKE_CLAUDE_REAUTH and STUB_CODEXBAR_CLAUDE_REAUTH
        // both 1 (three slots) or both sole (one, on a plain card), after the
        // claude-swap card: the active slot holds another account's login, and
        // Re-authenticate repairs it through both progress phases.
        const claudeReauthSmoke = assertions => {
            const hasClass = (actor, name) => String(actor.style_class ?? '').split(/\s+/).includes(name);
            const box = () => this._indicator._detailBox;
            // The active slot's own block; a lone slot has the whole card. The
            // expired slot next to it keeps its error and its Sign in.
            const slot = () => descendants(box())
                .find(actor => hasClass(actor, 'usagebar-account-block-active')) ?? box();
            const buttons = (root, label) => descendants(root)
                .filter(actor => actor instanceof St.Button && actor.label === label);
            const names = list => list.map(button => button.accessible_name);
            const switchButtons = () => descendants(box()).filter(actor => hasClass(actor, 'usagebar-account-switch'));
            const texts = () => descendants(box()).filter(actor => actor instanceof St.Label).map(actor => actor.text);
            const issues = () => descendants(slot()).filter(actor => hasClass(actor, 'usagebar-provider-issue'));
            const switchErrors = () => descendants(box())
                .filter(actor => hasClass(actor, 'usagebar-account-switch-error')).map(label => label.text);
            // From serve's rows: a lone slot has no entry in _accountCards.
            const activeId = () => (this._usageRows ?? [])
                .find(row => row.provider === 'claude' && row.active)?.accountId ?? null;
            const progressing = () => texts().some(text =>
                text === 'Switching account…' || text === 'Refreshing account status…');
            const idle = () => !this._accountSwitch?.phase && !progressing();
            const step = (fileName, check, then) => {
                try {
                    check();
                } catch (error) {
                    finish(assertions, error);
                    return;
                }
                capture(fileName, then);
            };
            try {
                const offered = buttons(box(), 'Re-authenticate');
                assertions.push(assertion('only the active slot offers Re-authenticate',
                    offered.length === 1 && buttons(slot(), 'Re-authenticate').length === 1,
                    {actual: names(offered)}));
                assertions.push(assertion('the active slot shows its error', issues().length === 1,
                    {actual: issues().length}));
                assertions.push(assertion('the wrong login offers no Sign in',
                    buttons(slot(), 'Sign in').length === 0));
                offered[0].emit('clicked', 1);
            } catch (error) {
                finish(assertions, error);
                return;
            }
            waitFor(() => texts().includes('Switching account…'), () => step('claude-reauth-switching.png', () => {
                assertions.push(assertion('re-authenticating shows Switching account…',
                    texts().includes('Switching account…'), {texts: texts()}));
                assertions.push(assertion('every switch button is disabled meanwhile',
                    switchButtons().length > 0 && switchButtons().every(button => !button.reactive),
                    {actual: names(switchButtons())}));
            }, () => waitFor(() => texts().includes('Refreshing account status…'), () => step(
                'claude-reauth-refreshing.png', () => {
                    assertions.push(assertion('re-authenticating then shows Refreshing account status…',
                        texts().includes('Refreshing account status…'), {texts: texts()}));
                }, () => waitFor(() => idle() && !buttons(box(), 'Re-authenticate').length, () => step(
                    'claude-reauthenticated.png', () => {
                        assertions.push(assertion('no progress is left once re-authenticated', idle(),
                            {texts: texts()}));
                        assertions.push(assertion('the same slot is still active',
                            activeId() === 'claude-swap:2', {actual: activeId()}));
                        assertions.push(assertion('the repaired slot no longer offers Re-authenticate',
                            buttons(box(), 'Re-authenticate').length === 0));
                        assertions.push(assertion('the repaired slot has no error',
                            issues().length === 0 && switchErrors().length === 0,
                            {issues: issues().length, switchErrors: switchErrors()}));
                    }, () => finish(assertions)))))));
        };

        // Run with USAGEBAR_UI_SMOKE_LOGOS=1 against a logo pack served
        // locally (test-devkit-ui.sh): the All tab offers the download, "Not
        // now" hides the offer, and Download installs the logos, which the
        // panel and the All tab then draw.
        const logoSmoke = assertions => {
            const promptRefs = () => descendants(this._indicator._detailBox)
                .find(actor => actor._usagebarLogoPrompt)?._usagebarLogoPrompt ?? null;
            const done = (error = null) => {
                serve.clear();
                finish(assertions, error);
            };
            const step = (delay, callback) => later(delay, () => {
                try {
                    callback();
                } catch (error) {
                    done(error);
                }
            });
            const packDir = Gio.File.new_for_path(logoPackDir());
            const fromPack = actor => isLogo(actor) &&
                actor.gicon.get_file().get_parent()?.equal(packDir);
            assertions.push(assertion('this build ships no logos', !this._logos.bundled));
            assertions.push(assertion('no logo pack is installed yet', this._logos.installed === null,
                {actual: this._logos.installed}));
            assertions.push(assertion('a release version to download from', !!this._logos.version,
                {actual: this._logos.version}));
            const waitForDownload = triesLeft => step(200, () => {
                if (this._logos.busy && triesLeft > 0) {
                    waitForDownload(triesLeft - 1);
                    return;
                }
                assertions.push(assertion('the download succeeds', !this._logos.busy && !this._logos.error,
                    {error: this._logos.error}));
                assertions.push(assertion('the pack is installed', this._logos.installed === this._logos.version,
                    {actual: this._logos.installed}));
                assertions.push(assertion('the setting names the pack',
                    this._settings.get_string('logo-pack-version') === this._logos.version));
                step(300, () => {
                    const box = this._indicator._detailBox;
                    assertions.push(assertion('the offer is gone', promptRefs() === null));
                    for (const provider of ['claude', 'codex']) {
                        const mark = this._indicator._panelEntries.get(provider)?.box.get_first_child();
                        assertions.push(assertion(`${provider} panel chip shows the downloaded logo`,
                            fromPack(mark)));
                    }
                    assertions.push(assertion('All tab rows show the downloaded logos',
                        descendants(box).filter(fromPack).length >= 2));
                    capture('logos-downloaded.png', () => done());
                });
            });
            this._indicator.menu.open();
            step(500, () => {
                // After the menu opened: the open menu's status-page checks
                // would otherwise go out for these providers.
                serveRows([
                    {provider: 'claude', usage: {primary: {usedPercent: 42}}},
                    {provider: 'codex', usage: {primary: {usedPercent: 73}}},
                ], error => step(300, () => {
                    if (error)
                        throw error;
                    const refs = promptRefs();
                    assertions.push(painted('logo offer title is painted', refs?.title));
                    assertions.push(assertion('logo offer title text', refs?.title.text === LOGO_PROMPT.title,
                        {actual: refs?.title.text ?? null}));
                    assertions.push(painted('Download button is painted', refs?.download));
                    assertions.push(painted('Not now button is painted', refs?.dismiss));
                    capture('logo-offer.png', () => step(0, () => {
                        refs.dismiss.emit('clicked', 1);
                        step(300, () => {
                            assertions.push(assertion('Not now hides the offer', promptRefs() === null));
                            assertions.push(assertion('Not now is remembered',
                                this._settings.get_boolean('logo-prompt-dismissed')));
                            this._settings.set_boolean('logo-prompt-dismissed', false);
                            step(300, () => {
                                const again = promptRefs();
                                assertions.push(assertion('the offer is back once reset', again !== null));
                                again.download.emit('clicked', 1);
                                assertions.push(assertion('Download shows progress',
                                    this._logos.busy, {actual: this._logos.busy}));
                                waitForDownload(50);
                            });
                        });
                    }));
                }));
            });
        };

        later(800, () => {
            const menuLabels = this._indicator.menu._getMenuItems()
                .map(item => item.label?.text ?? '');
            const assertions = progress = [
                assertion('menu has no update item', menuLabels.length > 0 &&
                    !menuLabels.some(text => /update/i.test(text)), {menuLabels}),
            ];
            if (this._cliMissing) {
                missingCliSmoke(assertions);
                return;
            }
            if (GLib.getenv('USAGEBAR_UI_SMOKE_LOGOS') === '1') {
                logoSmoke(assertions);
                return;
            }
            if (GLib.getenv('USAGEBAR_UI_SMOKE_ISSUES') === '1') {
                issuesSmoke(assertions);
                return;
            }
            if (GLib.getenv('USAGEBAR_UI_SMOKE_ACCOUNTS') === '1') {
                accountsSmoke(assertions);
                return;
            }
            if (GLib.getenv('USAGEBAR_UI_SMOKE_CODEX_ACCOUNTS') === '1') {
                codexAccountsSmoke(assertions);
                return;
            }
            if (GLib.getenv('USAGEBAR_UI_SMOKE_ICON_SOURCE') === '1') {
                iconSourceSmoke(assertions);
                return;
            }
            steps.push(panelPositionSmoke, markSmoke, syncSupportSmoke, machinesSmoke);
            const next = error => {
                if (error)
                    finish(assertions, error);
                else if (steps.length)
                    steps.shift()(assertions, next);
                else
                    costSmoke(assertions);
            };
            next();
        });

        const costSmoke = assertions => {
            try {
                const dates = buildCostDateRange(COST_HISTORY_DAYS);
                const providers = ['claude', 'codex', 'opencodego', 'gemini', 'cursor'];
                const compact = this._buildCompactRow({
                    provider: 'claude',
                    usage: {primary: {usedPercent: 25}},
                });
                assertions.push(assertion('overview row exposes a single details action',
                    compact._usagebarRowState.contentBtn?.reactive === true));
                assertions.push(assertion('overview row tracks hover',
                    compact._usagebarRowState.rowBox.reactive === true &&
                    compact._usagebarRowState.rowBox.track_hover === true));
                assertions.push(...markAssertions('overview row', compact, []));
                assertions.push(assertion(logosHidden
                    ? 'overview row leaves out the icon slot' : 'overview row draws its logo',
                    descendants(compact).some(isLogo) === !logosHidden));
                compact.destroy();
                const trendReport = {
                    historyDays: COST_HISTORY_DAYS,
                    daily: dates.map(date => ({
                        date, totalCost: 1, totalTokens: 1, modelBreakdowns: [],
                    })),
                };
                assertions.push(assertion('mini trend chart caps at 30 days',
                    chartPoints(trendReport).length === TREND_CHART_DAYS,
                    {actual: chartPoints(trendReport).length}));
                this._costs = providers.map((provider, providerIndex) => ({
                    provider,
                    source: 'qa-fixture',
                    totals: {totalCost: 1},
                    daily: dates.map((date, dateIndex) => {
                        const active = dateIndex % (providerIndex + 3) === 0;
                        const totalTokens = active ? (providerIndex + 1) * (dateIndex + 1) * 1000 : 0;
                        const totalCost = active ? totalTokens / (providerIndex + 2) / 10000 : 0;
                        return {
                            date,
                            totalCost,
                            totalTokens,
                            inputTokens: Math.round(totalTokens * 0.8),
                            outputTokens: Math.round(totalTokens * 0.2),
                            modelBreakdowns: active ? [{
                                modelName: `qa-model-${providerIndex + 1}`,
                                cost: totalCost,
                                totalTokens,
                            }] : [],
                        };
                    }),
                }));
                this._costVersion++;
                this._costOverviewReports = {};
                this._costOverviewCache.clear();
                const overview = this._costOverview(30);
                this._showCostPanel(this._indicator, overview, 30);

                later(500, () => {
                    try {
                        const refs = this._indicator._costPanel.child?._usagebarSmoke;
                        // The app theme the run picked (system unless set).
                        const system = this._settings.get_string('app-theme') === 'system';
                        assertions.push(assertion('app theme is applied to the popover',
                            this._indicator.menu.box.has_style_class_name('usagebar-theme-system') === system));
                        assertions.push(assertion('app theme is applied to the cost panel',
                            this._indicator._costPanel.has_style_class_name('usagebar-theme-system') === system));
                        // The light palette for `light`, and for `auto` or
                        // `system` on a light shell.
                        const light = appThemeIsLight(this._settings.get_string('app-theme'),
                            Main.getStyleVariant?.());
                        assertions.push(assertion('light palette follows the shell style',
                            [this._indicator.menu.box, this._indicator._scopeListHost, this._indicator._costPanel]
                                .every(actor => actor.has_style_class_name('usagebar-light') === light),
                            {light, variant: Main.getStyleVariant?.() ?? null}));
                        assertions.push(painted('cost panel is painted', refs?.panel));
                        assertions.push(painted('dashboard header is painted', refs?.header));
                        assertions.push(painted('day filter group is painted', refs?.rangeSwitch));
                        for (const days of [1, 7, 30, 90])
                            assertions.push(painted(`${days}-day filter is painted`, refs?.rangeButtons.get(days)));
                        assertions.push(painted('Cost tab is painted', refs?.metricButtons.get('cost')));
                        assertions.push(painted('Tokens tab is painted', refs?.metricButtons.get('tokens')));
                        assertions.push(painted('Model tab is painted', refs?.modelButton));
                        assertions.push(painted('Day tab is painted', refs?.dayButton));
                        assertions.push(...markAssertions('cost dashboard',
                            this._indicator._costPanel, []));
                        assertions.push(assertion('chart is capped at four providers',
                            refs?.chartProviderCount === 4,
                            {actual: refs?.chartProviderCount ?? null}));

                        refs.metricButtons.get('tokens').emit('clicked', 1);
                        refs.dayButton.emit('clicked', 1);
                        later(150, () => {
                            try {
                                assertions.push(assertion('Tokens tab changes the chart',
                                    refs.chartTitle.text === 'Daily tokens',
                                    {actual: refs.chartTitle.text}));
                                assertions.push(assertion('Day tab changes the breakdown',
                                    refs.dayTable.visible && !refs.modelTable.visible));
                                refs.rangeButtons.get(7).emit('clicked', 1);
                                later(250, () => {
                                    try {
                                        const next = this._indicator._costPanel.child?._usagebarSmoke;
                                        assertions.push(assertion('7-day filter changes the range',
                                            this._indicator._costPanel._usagebarRangeDays === 7));
                                        assertions.push(painted('selected 7-day filter remains painted',
                                            next?.rangeButtons.get(7)));
                                        popoverSmoke(assertions, error => {
                                            if (error) {
                                                finish(assertions, error);
                                                return;
                                            }
                                            // The final screenshot is of the dashboard.
                                            this._showCostPanel(this._indicator, this._costOverview(30), 30);
                                            later(400, () => finish(assertions));
                                        });
                                    } catch (error) {
                                        finish(assertions, error);
                                    }
                                });
                            } catch (error) {
                                finish(assertions, error);
                            }
                        });
                    } catch (error) {
                        finish(assertions, error);
                    }
                });
            } catch (error) {
                finish(assertions, error);
            }
        };
    }

    _costOverview(rangeDays = 30) {
        const {scope, reports} = this._costReports();
        if (scope === 'this' && !this._costs)
            return null;
        if (!this._costOverviewCache)
            return costOverview(reports, rangeDays);
        return this._costOverviewCache.get(
            this._costOverviewReports,
            this._costVersion,
            localDateKey(),
            () => costOverview(reports, rangeDays),
            `${this._costReportsRev}:${rangeDays}`
        );
    }

    // The spend row's scope suffix while paired: "all Machines" or the
    // Machine's name.
    _costScopeLabel() {
        return costScopeLabel(this._sync?.payload, this._costReports().scope);
    }

    // What the cost dashboard flags about synced data in a range of
    // `rangeDays` (costSyncNotice): a note naming Machines whose Coverage is
    // shorter than the range, and the Machines tab's banner while synced
    // data is stale. Nothing while the scope is this Machine or unpaired.
    _costSyncNotice(rangeDays) {
        return costSyncNotice(this._sync?.payload, this._costReports(), {
            fetchError: this._sync?.fetchError,
            rangeDays,
            today: localDateKey(),
        });
    }

    // The dashboard is rebuilt when this changes: its data, or the notice.
    _costPanelKey(ov, rangeDays) {
        const notice = this._costSyncNotice(rangeDays);
        return `${this._overviewSummaryKey(ov)}:${notice.note}:${notice.banner}`;
    }

    _displayName(provider) {
        return this._names[provider] ?? PROVIDER_META[provider]?.name ??
            provider.charAt(0).toUpperCase() + provider.slice(1);
    }

    // Rows in display order (chips and popover share it).
    _sortedRows() {
        const rows = [...this._rows];
        if (DISPLAY.sortAlphabetical) {
            rows.sort((a, b) => this._displayName(a.provider)
                .localeCompare(this._displayName(b.provider)));
            return rows;
        }
        if (DISPLAY.providerOrder && DISPLAY.providerOrder.length > 0) {
            const orderMap = new Map(DISPLAY.providerOrder.map((p, i) => [p, i]));
            rows.sort((a, b) => {
                const posA = orderMap.has(a.provider) ? orderMap.get(a.provider) : 9999;
                const posB = orderMap.has(b.provider) ? orderMap.get(b.provider) : 9999;
                if (posA !== posB)
                    return posA - posB;
                return 0;
            });
        }
        return rows;
    }

    // One panel chip for a row, honoring the display mode ('ring',
    // 'ring-percent', 'percent', 'name-percent', 'dot') and the exhausted-shows-reset option.
    _chipFor(row, cards = null) {
        const w = worstWindow(row);
        const worst = w?.usedPercent ?? null;
        const grey = row.stale || (row.error && worst === null);
        const mode = DISPLAY.chipMode;
        let text = '';
        if (mode === 'ring-percent' || mode === 'percent' || mode === 'name-percent') {
            let value = worst === null ? '—' : `${Math.round(worst)}%`;
            if (worst !== null && worst >= 100 && DISPLAY.resetWhenExhausted) {
                const secs = resetSecs(w);
                if (secs > 0)
                    value = humanizeSecs(secs);
            }
            text = mode === 'name-percent'
                ? `${this._displayName(row.provider)} ${value}` : value;
        }
        // The user's extra percentages, each with its optional tag.
        const extras = mode === 'dot' || !cards ? [] : chipExtras(row.provider, cards, DISPLAY.panelMetrics)
            .map(extra => ({
                key: extra.key,
                text: `${Math.round(extra.percent)}%`,
                sev: severity(extra.percent, extra.stale),
                letter: extra.letter,
                color: colorHex(extra.color),
            }));
        return {
            provider: row.provider,
            name: this._displayName(row.provider),
            percent: worst ?? 0,
            hasUsage: worst !== null,
            text,
            sev: severity(worst ?? 0, grey),
            sevStyle: DISPLAY.chipSeverity,
            mode,
            extras,
        };
    }

    _render() {
        if (!this._indicator)
            return;

        const rows = this._sortedRows();

        // Panel chips (minus providers hidden in prefs). Merged mode shows a
        // single chip for the provider with the highest worst-window percent.
        // A multi-account card's chip follows the panel icon source.
        let chipRows = panelRows(rows, this._accountCards, DISPLAY.panelIconSource)
            .filter(row => !DISPLAY.hiddenChips.has(row.provider));
        if (DISPLAY.mergeChips && chipRows.length > 1) {
            chipRows = [chipRows.reduce((best, row) =>
                (worstPercent(row) ?? -1) > (worstPercent(best) ?? -1) ? row : best)];
        }
        const cards = metricCards(rows, this._accountCards);
        this._indicator._setPanelText(chipRows.map(row => this._chipFor(row, cards)));

        this._indicator.setUpdated(this._cliMissing ? ''
            : this._lastFetchAt ? `updated ${agoText((Date.now() - this._lastFetchAt) / 1000)}`
                : 'fetching…');

        const machines = machinesView(this._sync?.payload, {
            now: Date.now(),
            fetchError: this._sync?.fetchError,
            colors: DISPLAY.machineColors,
        });
        if (machines.hidden && this._view === 'machines')
            this._view = 'providers';
        this._indicator.setTabs(!machines.hidden, this._view);
        this._indicator.setNotice(machines.expiry);

        // A closed menu only needs the panel and state caches refreshed. The
        // retained overview is attached lazily on the next open, so a burst
        // of provider responses cannot build hidden cards or charts.
        if (!this._indicator.menu.isOpen) {
            this._popupDirty = true;
            return;
        }

        this._renderScopePicker();
        if (this._cliMissing) {
            this._indicator.setLinks(null);
            this._renderMissingCli();
            this._popupDirty = false;
            return;
        }

        if (this._view === 'machines') {
            this._indicator.setLinks(null);
            this._renderMachines(machines);
            this._popupDirty = false;
            return;
        }

        const selectedRow = rows.find(r => r.provider === this._selectedProvider) ?? null;
        // A provider's own view gets its links as menu rows above Settings.
        this._indicator.setLinks(selectedRow ? providerLinks(selectedRow) : null);
        if (selectedRow)
            this._renderDetail(selectedRow);
        else
            this._renderOverview(rows);
        this._popupDirty = false;
    }

    _renderMissingCli() {
        if (this._popupView === 'missing-cli')
            return;
        const detail = this._indicator._detailBox;
        for (const child of detail.get_children()) {
            if (child === this._overviewView?.container)
                detail.remove_child(child);
            else
                child.destroy();
        }
        const box = new St.BoxLayout({
            vertical: true,
            x_expand: true,
            style_class: 'usagebar-onboarding',
        });
        const title = new St.Label({text: MISSING_CLI.title, style_class: 'usagebar-card-title'});
        title.clutter_text.line_wrap = true;
        const body = new St.Label({text: MISSING_CLI.body, style_class: 'usagebar-dim'});
        body.clutter_text.line_wrap = true;
        const button = new St.Button({
            label: MISSING_CLI.button,
            can_focus: true,
            x_align: Clutter.ActorAlign.START,
            style_class: 'usagebar-btn usagebar-onboarding-btn',
        });
        button.connect('clicked', () => this._openInstallPage());
        box.add_child(title);
        box.add_child(body);
        box.add_child(button);
        box._usagebarOnboarding = {title, body, button};
        detail.add_child(box);
        this._popupView = 'missing-cli';
    }

    _openInstallPage() {
        // The UI smoke swaps the launcher so it can check the URL offline.
        const launch = this._uriLauncher ?? (uri => Gio.AppInfo.launch_default_for_uri(uri, null));
        launch(INSTALL_URL);
        this._indicator?.menu.close();
    }

    // ----- provider logos -----

    // The offer to download provider logos (logopack.js), above the All tab
    // while this install has none. "Not now" hides it for good; Settings
    // still offers the download.
    _renderLogoPrompt(view) {
        const logos = this._logos;
        const wanted = !!logos && wantsLogoPrompt({
            ...logos,
            dismissed: this._settings.get_boolean('logo-prompt-dismissed'),
        });
        const key = wanted ? `${logos.busy}|${logos.error ?? ''}` : null;
        if (view.promptKey === key)
            return;
        view.promptKey = key;
        view.promptHost.destroy_all_children();
        if (!wanted)
            return;

        const box = new St.BoxLayout({
            vertical: true,
            x_expand: true,
            style_class: 'usagebar-onboarding usagebar-logo-prompt',
        });
        const title = new St.Label({text: LOGO_PROMPT.title, style_class: 'usagebar-card-title'});
        const body = new St.Label({text: LOGO_PROMPT.body, style_class: 'usagebar-dim'});
        body.clutter_text.line_wrap = true;
        box.add_child(title);
        box.add_child(body);
        let error = null;
        if (logos.error) {
            error = new St.Label({text: LOGO_PROMPT.failed(logos.error), style_class: 'usagebar-banner'});
            error.clutter_text.line_wrap = true;
            box.add_child(error);
        }
        const actions = new St.BoxLayout({style_class: 'usagebar-banner-actions usagebar-logo-prompt-actions'});
        const download = new St.Button({
            label: logos.busy ? LOGO_PROMPT.downloading : LOGO_PROMPT.download,
            can_focus: true,
            reactive: !logos.busy,
            style_class: 'usagebar-btn usagebar-onboarding-btn',
        });
        download.connect('clicked', () => this._downloadLogos());
        const dismiss = new St.Button({
            label: LOGO_PROMPT.dismiss,
            can_focus: true,
            reactive: !logos.busy,
            style_class: 'usagebar-btn usagebar-onboarding-btn',
        });
        dismiss.connect('clicked', () => this._settings.set_boolean('logo-prompt-dismissed', true));
        actions.add_child(download);
        actions.add_child(dismiss);
        box.add_child(actions);
        box._usagebarLogoPrompt = {title, body, error, download, dismiss};
        view.promptHost.add_child(box);
        view.promptHost.add_child(new St.Widget({
            style_class: 'usagebar-separator usagebar-logo-prompt-sep',
            height: 1,
            x_expand: true,
        }));
    }

    async _downloadLogos() {
        const logos = this._logos;
        if (!logos || logos.busy || !logos.version)
            return;
        const generation = this._generation;
        logos.busy = true;
        logos.error = null;
        this._requestRender();
        try {
            this._downloadSession ??= new Soup.Session({timeout: REQUEST_TIMEOUT_SECS + 10});
            await downloadLogoPack(this._downloadSession, logos.version, this._cancellable);
        } catch (e) {
            if (generation !== this._generation)
                return;
            logos.busy = false;
            logos.error = e.message;
            this._requestRender();
            return;
        }
        if (generation !== this._generation)
            return;
        logos.busy = false;
        // Writing the key runs _logosChanged here and in an open Settings
        // window; an unchanged key (the pack was deleted by hand and
        // downloaded again) doesn't emit, so refresh directly.
        if (this._settings.get_string('logo-pack-version') === logos.version)
            this._logosChanged();
        else
            this._settings.set_string('logo-pack-version', logos.version);
    }

    // Logos appeared or went away: look them up again and rebuild every
    // view that draws them.
    // The app theme or the shell's light/dark style changed: restyle, and
    // rebuild the views, whose brand text colors depend on the surface.
    _themeChanged() {
        if (!this._indicator)
            return;
        this._indicator.setAppTheme(DISPLAY.appTheme);
        this._destroyOverviewView();
        this._popupView = null;
        this._detailRenderKey = null;
        this._machinesRenderKey = null;
        this._scopeKey = null;
        this._popupDirty = true;
        this._requestRender();
    }

    _logosChanged() {
        if (!this._logos)
            return;
        this._logos.installed = installedLogoPack();
        this._providerIconCache?.clear();
        this._logoWhiteCache?.clear();
        this._lightLogoCache?.clear();
        this._indicator?.resetLogos();
        this._destroyOverviewView();
        this._popupView = null;
        this._detailRenderKey = null;
        this._machinesRenderKey = null;
        this._popupDirty = true;
        this._requestRender();
    }

    // Machines tab, laid out like Providers: an All Machines summary and one
    // row per Machine in the Sync Group. Clicking either opens its detail —
    // Spend, a daily chart and the provider/model breakdown — for that
    // Machine alone or for every Machine combined. Provider cards on the
    // other tab stay this Machine only.
    _renderMachines(view) {
        let detailView = null;
        if (this._selectedMachine && !view.hidden) {
            detailView = machineDetailView(this._sync?.payload, this._selectedMachine, {
                now: Date.now(),
                hiddenModels: DISPLAY.hiddenModels,
                colors: DISPLAY.machineColors,
            });
            if (!detailView)
                this._selectedMachine = null; // it left the Sync Group
        }
        const scope = this._scopedSpend();
        const scopeId = this._spendScopeId();
        const key = JSON.stringify({view, detailView, colors: detailView ? DISPLAY.modelColors : null,
            ranked: detailView ? DISPLAY.knownModels : null, scope: scopeId});
        const popupView = detailView ? `machine:${detailView.id}` : 'machines';
        if (this._popupView === popupView && this._machinesRenderKey === key)
            return;
        const detail = this._indicator._detailBox;
        this._indicator._closeCostPanel();
        this._indicator._tooltip?.hide();
        this._hideModelTable();
        for (const child of detail.get_children()) {
            if (child === this._overviewView?.container)
                detail.remove_child(child);
            else
                child.destroy();
        }

        const box = new St.BoxLayout({
            vertical: true,
            x_expand: true,
            style_class: 'usagebar-machines',
        });
        if (view.banner) {
            const banner = new St.Label({
                text: `⚠ ${view.banner}`,
                style_class: 'usagebar-banner usagebar-machines-banner',
                x_expand: true,
            });
            banner.clutter_text.line_wrap = true;
            box.add_child(banner);
        }

        // Stale data stays readable but greyed out.
        const content = new St.BoxLayout({vertical: true, x_expand: true});
        if (view.stale) {
            content.add_style_class_name('usagebar-machines-stale');
            content.opacity = 128; // St CSS has no opacity property
        }
        box.add_child(content);

        const refs = new Map();
        let detailCard = null;
        if (detailView) {
            detailCard = this._buildMachineDetail(detailView);
            content.add_child(detailCard);
        } else {
            if (view.loading || (!view.machines.length && !view.banner)) {
                content.add_child(new St.Label({
                    text: view.loading ? 'Reading Machines…' : 'No Machines have synced yet.',
                    style_class: 'usagebar-dim usagebar-detail-empty',
                }));
            }
            if (view.machines.length) {
                const table = new St.BoxLayout({vertical: true, x_expand: true, style_class: 'usagebar-mtable'});
                const head = new St.BoxLayout({x_expand: true, style_class: 'usagebar-mtable-head'});
                head.add_child(new St.Label({text: 'MACHINE', x_expand: true}));
                for (const cell of this._machineCells('TODAY', '30 DAYS', 'SHARE'))
                    head.add_child(cell);
                table.add_child(head);
                view.machines.forEach((machine, index) => {
                    if (index > 0) {
                        table.add_child(new St.Widget({
                            style_class: 'usagebar-mtable-sep',
                            height: 1,
                            x_expand: true,
                        }));
                    }
                    const row = this._buildMachineRow(machine);
                    if (scopeId === 'this' ? machine.thisMachine : scopeId === machine.id)
                        row.add_style_class_name('usagebar-machine-row-scoped');
                    refs.set(machine.id, row);
                    table.add_child(row);
                });
                if (view.total) {
                    const total = this._buildMachinesTotal(view);
                    if (scope?.all)
                        total.add_style_class_name('usagebar-machine-row-scoped');
                    table.add_child(total);
                }
                content.add_child(table);
            }
            if (view.errors) {
                content.add_child(new St.Label({
                    text: `${view.errors} synced item${view.errors === 1 ? '' : 's'} couldn't be read.`,
                    style_class: 'usagebar-dim usagebar-machines-note',
                }));
            }
        }

        box._usagebarMachineCards = refs;
        box._usagebarMachineDetail = detailCard;
        box._usagebarContent = content;
        detail.add_child(box);
        this._popupView = popupView;
        this._machinesRenderKey = key;
    }

    // Opening a Machine (or All Machines) also points the Providers tab's
    // spend at it; going back keeps that choice.
    _selectMachine(id) {
        this._selectedMachine = id;
        if (id)
            this._setSpendScope(id);
        this._render();
    }

    // Right-aligned Today / 30 days / Share cells of a Machines table row,
    // fixed-width so the columns line up.
    _machineCells(today, last30, share) {
        return [
            [today, 'usagebar-mtable-today'],
            [last30, 'usagebar-mtable-month'],
            [share, 'usagebar-mtable-share'],
        ].map(([text, cls]) => new St.Bin({
            style_class: `usagebar-mtable-cell ${cls}`,
            y_align: Clutter.ActorAlign.START,
            child: new St.Label({text, x_align: Clutter.ActorAlign.END}),
        }));
    }

    // The table's total band; opens every Machine's combined detail.
    _buildMachinesTotal(view) {
        const row = new St.BoxLayout({x_expand: true});
        row.add_child(new St.Label({
            text: 'All machines',
            style_class: 'usagebar-mtable-total-name',
            x_expand: true,
        }));
        const total30 = view.machines.reduce((sum, machine) => sum + machine.cost30, 0);
        for (const cell of this._machineCells(view.total.today, view.total.last30, total30 > 0 ? '100%' : ''))
            row.add_child(cell);
        const button = new St.Button({
            child: row,
            x_expand: true,
            can_focus: true,
            accessible_name: `All machines, ${view.total.last30} in 30 days`,
            style_class: 'usagebar-mtable-total',
        });
        button.connect('clicked', () => this._selectMachine('all'));
        return button;
    }

    // One Machine's table row: its color, name and status line, then today,
    // 30 days and its share of the total.
    _buildMachineRow(machine) {
        const row = new St.BoxLayout({x_expand: true});
        const name = new St.BoxLayout({vertical: true, x_expand: true});
        const title = new St.BoxLayout({style_class: 'usagebar-mtable-title'});
        title.add_child(new St.Widget({
            style_class: 'usagebar-mtable-color',
            style: `background-color: ${machine.color};`,
            y_align: Clutter.ActorAlign.CENTER,
        }));
        title.add_child(new St.Label({
            text: machine.name,
            style_class: 'usagebar-mtable-name',
            y_align: Clutter.ActorAlign.CENTER,
        }));
        if (machine.thisMachine) {
            title.add_child(new St.Label({
                text: 'this machine',
                style_class: 'usagebar-dim usagebar-mtable-me',
                y_align: Clutter.ActorAlign.CENTER,
            }));
        }
        name.add_child(title);
        const status = new St.BoxLayout({style_class: 'usagebar-mtable-status'});
        const state = machine.retired ? 'retired' : machine.active ? 'active' : 'idle';
        const dot = new St.Widget({
            style_class: `usagebar-machine-dot usagebar-machine-dot-${state}`,
            y_align: Clutter.ActorAlign.CENTER,
        });
        status.add_child(dot);
        status.add_child(new St.Label({
            text: machine.status,
            style_class: 'usagebar-dim',
            y_align: Clutter.ActorAlign.CENTER,
        }));
        name.add_child(status);
        row.add_child(name);
        const cells = this._machineCells(machine.today, machine.last30, machine.shareText);
        cells[1].add_style_class_name('usagebar-mtable-value');
        cells[2].add_style_class_name('usagebar-dim');
        for (const cell of cells)
            row.add_child(cell);

        const button = new St.Button({
            child: row,
            x_expand: true,
            can_focus: true,
            accessible_name: `${machine.name}, ${machine.last30} in 30 days`,
            style_class: 'usagebar-mtable-row',
        });
        button._usagebarDot = dot;
        button.connect('clicked', () => this._selectMachine(machine.id));
        return button;
    }

    // One Machine's detail, or every Machine's combined ('all').
    _buildMachineDetail(d) {
        const card = new St.BoxLayout({
            vertical: true,
            x_expand: true,
            style_class: 'usagebar-card-flat usagebar-machine-detail',
        });
        const addSeparator = () => card.add_child(new St.Widget({
            style_class: 'usagebar-separator',
            height: 1,
            x_expand: true,
        }));

        const head = new St.BoxLayout({x_expand: true, style_class: 'usagebar-detail-head'});
        const backBtn = new St.Button({
            style_class: 'usagebar-btn usagebar-back-btn',
            can_focus: true,
            reactive: true,
            y_align: Clutter.ActorAlign.CENTER,
        });
        backBtn.add_child(new St.Icon({
            icon_name: 'go-previous-symbolic',
            icon_size: 14,
            style_class: 'usagebar-btn-icon',
        }));
        backBtn.connect('clicked', () => this._selectMachine(null));
        head.add_child(backBtn);
        // Our own laptop / devices glyph in a badge tinted with the
        // Machine's color (neutral for All Machines).
        const iconFile = this.dir.get_child('icons')
            .get_child(d.all ? 'usagebar-machines-symbolic.svg' : 'usagebar-machine-symbolic.svg');
        const icon = new St.Icon({
            gicon: new Gio.FileIcon({file: iconFile}),
            icon_size: 16,
            style_class: 'usagebar-machine-badge-icon',
            x_align: Clutter.ActorAlign.CENTER,
            y_align: Clutter.ActorAlign.CENTER,
        });
        const badge = new St.Bin({
            style_class: 'usagebar-machine-badge',
            y_align: Clutter.ActorAlign.CENTER,
            child: icon,
        });
        if (d.color) {
            const [r, g, b] = hexRGB(d.color).map(v => Math.round(v * 255));
            badge.set_style(`background-color: rgba(${r}, ${g}, ${b}, 0.18);`);
            icon.set_style(`color: ${d.color};`);
        }
        head.add_child(badge);
        // Name over one muted line of details: status, this Machine, share.
        const titleBox = new St.BoxLayout({
            vertical: true,
            x_expand: true,
            y_align: Clutter.ActorAlign.CENTER,
            style_class: 'usagebar-machine-title',
        });
        titleBox.add_child(new St.Label({text: d.title, style_class: 'usagebar-card-title'}));
        const details = [];
        if (d.state)
            details.push(d.state[0].toUpperCase() + d.state.slice(1));
        if (d.thisMachine)
            details.push('This machine');
        if (d.share !== null)
            details.push(`${Math.round(d.share * 100)}% of spend`);
        if (details.length) {
            const sub = new St.BoxLayout({style_class: 'usagebar-machine-subtitle'});
            if (d.state)
                sub.add_child(this._statusDot(d.state));
            sub.add_child(new St.Label({
                text: details.join(' · '),
                style_class: 'usagebar-dim',
                y_align: Clutter.ActorAlign.CENTER,
            }));
            titleBox.add_child(sub);
        }
        head.add_child(titleBox);
        card.add_child(head);

        for (let i = 0; i < d.kpis.length; i += 2) {
            const kpiRow = new St.BoxLayout({x_expand: true, style_class: 'usagebar-kpi-row'});
            d.kpis.slice(i, i + 2).forEach((kpi, col) => {
                const cell = new St.BoxLayout({
                    vertical: true,
                    ...(col === 0 ? {width: KPI_COL_WIDTH} : {x_expand: true}),
                });
                cell.add_child(new St.Label({text: kpi.title, style_class: 'usagebar-dim'}));
                cell.add_child(new St.Label({text: kpi.value, style_class: 'usagebar-kpi-value'}));
                kpiRow.add_child(cell);
            });
            card.add_child(kpiRow);
        }

        if (d.chart) {
            const colors = new Map(d.chart.colors);
            if (!d.all) {
                const namesByProvider = new Map();
                for (const point of d.chart.points) {
                    for (const [key] of point.models) {
                        const slash = key.indexOf('/');
                        if (slash < 0)
                            continue;
                        const provider = key.slice(0, slash);
                        const names = namesByProvider.get(provider) ?? new Set();
                        names.add(key.slice(slash + 1));
                        namesByProvider.set(provider, names);
                    }
                }
                for (const [provider, names] of namesByProvider) {
                    const modelColors = this._modelColors(provider, [], [...names,
                        ...d.models.filter(model => model.provider === provider).map(model => model.model)]);
                    for (const name of names)
                        colors.set(`${provider}/${name}`, modelColors.get(name));
                }
            }
            card.add_child(this._buildTrendChart(d.chart.points, d.color, colors));
            // Only the combined chart is split by Machine.
            const legend = d.all ? buildModelLegend(d.chart.points, colors, (anchor, rows) => {
                if (anchor)
                    this._showModelTable(anchor, rows);
                else
                    this._hideModelTable();
            }) : null;
            if (legend)
                card.add_child(legend);
        }

        if (d.models.length) {
            addSeparator();
            card.add_child(new St.Label({text: 'Models · 30 days', style_class: 'usagebar-window-label'}));
            const colorsByProvider = new Map();
            for (const model of d.models) {
                if (!colorsByProvider.has(model.provider)) {
                    colorsByProvider.set(model.provider, this._modelColors(model.provider, [],
                        d.models.filter(x => x.provider === model.provider).map(x => x.model)));
                }
                const row = new St.BoxLayout({x_expand: true, style_class: 'usagebar-machine-model'});
                const icon = this._providerIcon(model.provider, 12);
                if (icon)
                    row.add_child(icon);
                row.add_child(this._modelDot(colorsByProvider.get(model.provider).get(model.model)));
                row.add_child(new St.Label({
                    text: model.model,
                    style_class: 'usagebar-dim',
                    x_expand: true,
                    y_align: Clutter.ActorAlign.CENTER,
                }));
                if (model.tokens !== '0') {
                    row.add_child(new St.Label({
                        text: `${model.tokens} tok`,
                        style_class: 'usagebar-dim usagebar-machine-model-tokens',
                        y_align: Clutter.ActorAlign.CENTER,
                    }));
                }
                row.add_child(new St.Label({
                    text: model.spend,
                    style_class: 'usagebar-machine-model-spend',
                    y_align: Clutter.ActorAlign.CENTER,
                }));
                card.add_child(row);
            }
            if (d.moreModels) {
                card.add_child(new St.Label({
                    text: `+${d.moreModels} more`,
                    style_class: 'usagebar-dim usagebar-machine-model',
                }));
            }
        }

        addSeparator();
        for (const line of d.info) {
            card.add_child(new St.Label({
                text: line,
                style_class: 'usagebar-dim usagebar-machine-foot',
            }));
        }
        return card;
    }

    _detailPayloadKey(row) {
        const usage = row.usage ?? {};
        const windowKey = window => window ? {
            usedPercent: window.usedPercent,
            resetsAt: window.resetsAt,
            resetDescription: window.resetDescription,
            windowMinutes: window.windowMinutes,
            isSyntheticPlaceholder: !!window.isSyntheticPlaceholder,
        } : null;
        const resetCredits = usage.codexResetCredits;
        return JSON.stringify({
            provider: row.provider,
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
            pace: [row.pace?.primary?.summary, row.pace?.secondary?.summary],
            creditsRemaining: row.credits?.remaining,
        });
    }

    _detailKey(row) {
        const provider = row.provider;
        const hidden = [...DISPLAY.hiddenWindows]
            .filter(key => key.startsWith(`${provider}:`))
            .sort()
            .join(',');
        const status = this._status?.[provider];
        const scope = this._statusScopes?.get(provider) ?? '';
        const costVersion = this._costProviderVersions?.get(provider) ?? 0;
        const timeBucket = Math.floor(Date.now() / 1000 / TICK_SECS);
        const accountCard = this._accountCards?.get(provider);
        return [
            provider,
            this._detailPayloadKey(row),
            accountsRenderKey(accountCard),
            this._accountActionsKey(row),
            // _accountCards has no single-account cards: the row stands in.
            switchRenderKey(accountCard ?? {provider, row}, this._switchViewOptions()),
            (accountCard?.accounts ?? []).map(account => this._detailPayloadKey(account.row)).join(','),
            this._displayName(provider),
            DISPLAY.absoluteResets,
            DISPLAY.barsShowUsed,
            DISPLAY.showExtras,
            THRESHOLDS.warn,
            THRESHOLDS.crit,
            hidden,
            scope,
            status?.fetchedAt ?? 0,
            costVersion,
            JSON.stringify(this._scopedSpend()?.providers.find(p => p.provider === provider) ?? null),
            this._spendScope ?? '',
            // Other Machines' synced days in the card's chart.
            this._costReports().scope,
            this._costReportsRev,
            this._modelPrefsKey(provider),
            localDateKey(),
            timeBucket,
            // The error banner's Retry button shows the busy state.
            !!this._retryInFlight,
        ].join('|');
    }

    _renderDetail(row) {
        const key = this._detailKey(row);
        if (this._popupView === `detail:${row.provider}` && this._detailRenderKey === key)
            return;
        const detail = this._indicator._detailBox;
        this._indicator._closeCostPanel();
        this._indicator._tooltip?.hide();
        this._hideModelTable();
        for (const child of detail.get_children()) {
            if (child === this._overviewView?.container)
                detail.remove_child(child);
            else
                child.destroy();
        }
        detail.add_child(this._buildCard(row, {flat: true, showBackButton: true}));
        this._popupView = `detail:${row.provider}`;
        this._detailRenderKey = key;
    }

    _overviewSummaryKey(overview) {
        if (!overview)
            return 'none';
        const names = overview.providers
            .map(provider => `${provider.provider}:${this._displayName(provider.provider)}`)
            .join('|');
        const hiddenChartProviders = [...DISPLAY.hiddenCostChartProviders].sort().join(',');
        const modelPrefs = JSON.stringify([[...DISPLAY.hiddenModels].sort(), DISPLAY.modelColors,
            DISPLAY.knownModels.map(entry => `${entry.p}:${entry.m}`)]);
        const scopeLabel = this._costScopeLabel(); // brings _costReportsRev up to date
        return `${this._costVersion}:${this._costReportsRev}:${scopeLabel}:` +
            `${localDateKey()}:${this._namesVersion}:${names}:${hiddenChartProviders}:${modelPrefs}`;
    }

    _renderOverview(rows) {
        const detail = this._indicator._detailBox;
        this._indicator._tooltip?.hide();
        this._hideModelTable();
        let view = this._overviewView;
        if (!view) {
            const container = new St.BoxLayout({vertical: true, x_expand: true});
            view = {
                container,
                spendCard: new St.BoxLayout({vertical: true, x_expand: true, style_class: 'usagebar-spend-card'}),
                issuesHost: new St.BoxLayout({vertical: true, x_expand: true}),
                issuesKey: null,
                promptHost: new St.BoxLayout({vertical: true, x_expand: true}),
                promptKey: null,
                summaryHost: new St.BoxLayout({vertical: true, x_expand: true}),
                rowsBox: new St.BoxLayout({vertical: true, x_expand: true}),
                emptyLabel: new St.Label({
                    text: 'No usage data yet.',
                    style_class: 'usagebar-dim usagebar-detail-empty',
                }),
                rows: new Map(),
                summaryButton: null,
                summaryKey: null,
            };
            container.add_child(view.issuesHost);
            container.add_child(view.promptHost);
            const spendBody = new St.BoxLayout({vertical: true, x_expand: true});
            spendBody.add_child(new St.Label({text: 'Spend', style_class: 'usagebar-spend-label'}));
            spendBody.add_child(view.summaryHost);
            view.spendCard.add_child(spendBody);
            view.spendSeparator = new St.Widget({
                style_class: 'usagebar-separator usagebar-row-sep',
                height: 1,
                x_expand: true,
            });
            container.add_child(view.spendCard);
            container.add_child(view.spendSeparator);
            container.add_child(view.rowsBox);
            this._overviewView = view;
        }
        this._renderLogoPrompt(view);
        this._renderIssuesBanner(view, rows);

        // Remove a detail card while keeping the overview container and all
        // its provider rows alive for an immediate back/reopen.
        for (const child of detail.get_children()) {
            if (child === view.container)
                continue;
            child.destroy();
        }
        if (view.container.get_parent() !== detail)
            detail.add_child(view.container);

        const overview = this._costOverview();
        view.spendCard.visible = !!overview;
        view.spendSeparator.visible = view.spendCard.visible;
        const summaryKey = this._overviewSummaryKey(overview);
        if (view.summaryKey !== summaryKey) {
            view.summaryHost.destroy_all_children();
            view.summaryButton = null;
            if (overview) {
                view.summaryButton = this._buildCostSummary(overview);
                view.summaryHost.add_child(view.summaryButton);

            }
            view.summaryKey = summaryKey;
        }

        const holder = this._indicator._costPanel;
        if (holder?.visible) {
            holder._usagebarAnchor = view.summaryButton;
            const rangeDays = holder._usagebarRangeDays ?? 30;
            const panelOverview = this._costOverview(rangeDays);
            const panelKey = panelOverview ? this._costPanelKey(panelOverview, rangeDays) : 'none';
            if (holder._usagebarSummaryKey !== panelKey) {
                holder.child?.destroy();
                if (panelOverview) {
                    holder.set_child(this._buildCostPanel(
                        panelOverview,
                        holder._usagebarAnchor,
                        rangeDays));
                    holder.child._usagebarFitScope?.();
                    this._keepCostPanelOnScreen();
                    holder._usagebarSummaryKey = panelKey;
                } else {
                    this._indicator._closeCostPanel();
                    holder._usagebarSummaryKey = null;
                }
            }
        }

        view.rows = reconcileKeyed(
            view.rows,
            rows,
            row => row.provider,
            row => this._buildCompactRow(row)._usagebarRowState,
            (state, row) => {
                const structureKey = this._compactRowStructureKey(row);
                if (state.structureKey !== structureKey) {
                    state.rowBox.destroy();
                    state.separator?.destroy();
                    const replacement = this._buildCompactRow(row)._usagebarRowState;
                    replacement.update(row);
                    return replacement;
                }
                state.update(row);
            },
            state => {
                state.rowBox.destroy();
                state.separator?.destroy();
            }
        );

        const desired = [];
        if (!rows.length) {
            desired.push(view.emptyLabel);
        } else {
            for (const [index, row] of rows.entries()) {
                const state = view.rows.get(row.provider);
                if (index > 0) {
                    state.separator ??= new St.Widget({
                        style_class: 'usagebar-separator usagebar-row-sep',
                        height: 1,
                        x_expand: true,
                    });
                    desired.push(state.separator);
                }
                desired.push(state.rowBox);
            }
        }
        const current = view.rowsBox.get_children();
        const same = current.length === desired.length &&
            current.every((child, i) => child === desired[i]);
        if (!same) {
            for (const child of current)
                view.rowsBox.remove_child(child);
            for (const child of desired)
                view.rowsBox.add_child(child);
        }
        this._popupView = 'all';
    }

    // Mini daily-trend bar chart (port of the macOS MiniUsageBars): equal
    // bars bottom-aligned over a 1px baseline, height scaled linearly to
    // the max value. When the report carries per-model
    // breakdowns, each bar is a stack of model-colored segments (largest
    // slice at the bottom); providers without pricing fall back to one
    // plain brand-colored bar.
    _buildTrendChart(points, brand, colors) {
        const wrap = new St.BoxLayout({vertical: true, x_expand: true, style_class: 'usagebar-chart-wrap'});
        const chart = new St.BoxLayout({x_expand: true, height: CHART_HEIGHT, style_class: 'usagebar-chart'});
        const max = Math.max(...points.map(p => p.value), 0);
        // Each day is a full-height reactive slot (so short bars are easy
        // to hover) holding the bottom-aligned stack.
        const slots = points.map(point => {
            const ratio = max > 0 && point.value > 0 ? Math.min(point.value / max, 1) : 0;
            const barH = ratio > 0 ? Math.max(3, Math.round(ratio * CHART_HEIGHT)) : 1;
            // Right-aligned in its slot: the slot's extra width is the gap
            // before the bar, so the last bar (today) ends flush right.
            const stack = new St.BoxLayout({vertical: true, x_align: Clutter.ActorAlign.END});
            const segs = [];
            // Zero slices are dropped entirely.
            const slices = point.models.filter(([, v]) => v > 0).reverse();
            if (!slices.length) {
                const bar = new St.Widget({style_class: 'usagebar-chart-bar'});
                if (brand)
                    bar.set_style(`background-color: ${brand};`);
                stack.add_child(bar);
                segs.push({widget: bar, h: barH});
            } else {
                // Children pack top-down, so the slices run reversed —
                // smallest on top, largest resting on the baseline. Every
                // slice is at least MIN_SEG_H tall with a SEG_GAP gap between
                // neighbours; the stack grows past barH when the minimums
                // don't fit.
                const MIN_SEG_H = 2;
                const SEG_GAP = 1;
                const sum = slices.reduce((a, [, v]) => a + v, 0);
                const avail = Math.max(barH - SEG_GAP * (slices.length - 1), MIN_SEG_H * slices.length);
                const hs = slices.map(([, v]) => Math.max(MIN_SEG_H, Math.round(v / sum * avail)));
                // Settle rounding and minimum-height drift on the tallest slice.
                const big = hs.indexOf(Math.max(...hs));
                hs[big] = Math.max(MIN_SEG_H, hs[big] + avail - hs.reduce((a, h) => a + h, 0));
                stack.set_style(`spacing: ${SEG_GAP}px;`);
                slices.forEach(([name], i) => {
                    const seg = new St.Widget({style_class: 'usagebar-chart-bar'});
                    // Only the topmost (first-packed) segment keeps the
                    // rounded cap; the ones beneath it are square.
                    const radius = i > 0 ? ' border-radius: 0;' : '';
                    seg.set_style(`background-color: ${colors.get(name) ?? brand ?? '#9a9996'};${radius}`);
                    stack.add_child(seg);
                    segs.push({widget: seg, h: hs[i]});
                });
            }
            const slot = new St.BoxLayout({vertical: true, reactive: true, track_hover: true});
            slot.add_child(new St.Widget({y_expand: true}));
            slot.add_child(stack);
            slot._segs = segs;
            slot.connect('notify::hover', () => {
                if (slot.hover)
                    this._showTooltip(slot, chartTooltipText(point));
                else
                    this._indicator?._tooltip?.hide();
            });
            chart.add_child(slot);
            return slot;
        });
        chart.connect('notify::allocation', () => {
            const w = chart.allocation.get_width();
            if (w <= 0)
                return;
            const n = slots.length;
            const bw = Math.min(12, Math.max(2, Math.floor((w - 2 * (n - 1)) / n)));
            // Spread the leftover width (rounding + the 12px cap) across the
            // gaps so the bars span the full width: first bar flush left,
            // today flush right.
            const extra = Math.max(0, w - n * bw);
            slots.forEach((slot, i) => {
                const gap = n === 1 ? extra
                    : i === 0 ? 0
                        : Math.floor(i * extra / (n - 1)) - Math.floor((i - 1) * extra / (n - 1));
                slot.set_width(bw + gap);
                for (const s of slot._segs)
                    s.widget.set_size(bw, s.h);
            });
        });
        wrap.add_child(chart);
        wrap.add_child(new St.Widget({style_class: 'usagebar-chart-baseline', height: 1, x_expand: true}));
        return wrap;
    }

    _showTooltip(anchor, text) {
        const tip = this._indicator?._tooltip;
        if (!tip)
            return;
        tip.text = text;
        // The open menu is a later addition to uiGroup — restack or the
        // tooltip renders behind it.
        Main.uiGroup.set_child_above_sibling(tip, null);
        tip.show();
        const [ax, ay] = anchor.get_transformed_position();
        const [tw, th] = tip.get_size();
        const monitor = Main.layoutManager.currentMonitor;
        let x = Math.round(ax + anchor.get_width() / 2 - tw / 2);
        x = Math.max(monitor.x + 4, Math.min(x, monitor.x + monitor.width - tw - 4));
        tip.set_position(x, Math.round(ay - th - 6));
    }

    // Floating table of every model in the chart legend, ranked with its
    // share of the total. Shown beside the legend while it is hovered.
    _showModelTable(anchor, rows) {
        const table = this._indicator?._modelTable;
        if (!table)
            return;
        table.destroy_all_children();
        for (const row of rows) {
            const line = new St.BoxLayout({style_class: 'usagebar-model-table-row', x_expand: true});
            line.add_child(new St.Widget({
                style: `width: 8px; height: 8px; border-radius: 4px;` +
                    `background-color: ${row.color};`,
                y_align: Clutter.ActorAlign.CENTER,
            }));
            line.add_child(new St.Label({
                text: row.name,
                style_class: 'usagebar-dim',
                x_expand: true,
                y_align: Clutter.ActorAlign.CENTER,
            }));
            line.add_child(new St.Label({
                text: row.value,
                style_class: 'usagebar-model-table-value',
                x_align: Clutter.ActorAlign.END,
                y_align: Clutter.ActorAlign.CENTER,
            }));
            line.add_child(new St.Label({
                text: `${row.pct.toFixed(1)}%`,
                style_class: 'usagebar-model-table-pct',
                x_align: Clutter.ActorAlign.END,
                y_align: Clutter.ActorAlign.CENTER,
            }));
            table.add_child(line);
        }
        // The open menu is a later addition to uiGroup — restack or the
        // table renders behind it.
        Main.uiGroup.set_child_above_sibling(table, null);
        table.show();
        const [ax, ay] = anchor.get_transformed_position();
        const [, natW] = table.get_preferred_width(-1);
        const [, natH] = table.get_preferred_height(-1);
        const monitor = Main.layoutManager.currentMonitor;
        let x = Math.round(ax + anchor.get_width() + 10);
        if (x + natW > monitor.x + monitor.width - 8)
            x = Math.round(ax - natW - 10);
        const y = Math.max(monitor.y + 8,
            Math.min(Math.round(ay), monitor.y + monitor.height - natH - 8));
        table.set_position(x, y);
    }

    _hideModelTable() {
        this._indicator?._modelTable?.hide();
    }

    _modelDot(color) {
        return roundDot({color: color ?? '#9a9996'});
    }

    // The provider's logo, or null in a build without logos (the
    // extensions.gnome.org one). Callers print the provider's name beside
    // it, so they leave the slot out entirely when there is no logo.
    _providerIcon(provider, size) {
        this._providerIconCache ??= new LifetimeLookupCache(provider => providerLogo(this.dir, provider));
        let gicon = this._providerIconCache.get(provider);
        if (!gicon)
            return null;
        // Most logos are drawn white for the dark popover, and aren't
        // symbolic, so CSS can't recolor them: on the light palette, white-
        // only logos load from a copy redrawn in the text color. (A Clutter
        // ColorizeEffect did this before, but it didn't paint inside the All
        // view's rows on a dark shell.) Logos with colors of their own stay.
        if (this._indicator?.menu.box.has_style_class_name('usagebar-light') && this._logoIsWhite(provider))
            gicon = this._lightLogoIcon(provider) ?? gicon;
        const icon = new St.Icon({
            icon_size: size,
            y_align: Clutter.ActorAlign.CENTER,
            gicon,
        });
        const color = PROVIDER_META[provider]?.color;
        if (color)
            icon.set_style(`color: ${color};`);
        return icon;
    }

    // A white-only logo redrawn in LIGHT_LOGO_COLOR, written once to the user
    // cache (named by the content's checksum, so a new logo pack gets new
    // files). Null when it can't be written: the white logo is used then.
    _lightLogoIcon(provider) {
        this._lightLogoCache ??= new Map();
        if (!this._lightLogoCache.has(provider)) {
            let icon = null;
            try {
                const path = this._providerIconCache?.get(provider)?.get_file?.()?.get_path();
                if (path) {
                    const [, bytes] = GLib.file_get_contents(path);
                    const svg = recolorWhiteLogoSvg(new TextDecoder().decode(bytes), LIGHT_LOGO_COLOR);
                    const sum = GLib.compute_checksum_for_string(GLib.ChecksumType.SHA1, svg, -1);
                    const dir = GLib.build_filenamev([GLib.get_user_cache_dir(), 'usagebar', 'light-logos']);
                    GLib.mkdir_with_parents(dir, 0o755);
                    const file = GLib.build_filenamev([dir, `${provider}-${sum.slice(0, 12)}.svg`]);
                    if (!GLib.file_test(file, GLib.FileTest.EXISTS))
                        GLib.file_set_contents(file, svg);
                    icon = new Gio.FileIcon({file: Gio.File.new_for_path(file)});
                }
            } catch (e) {
                console.warn(`usagebar: light logo for ${provider}: ${e.message}`);
            }
            this._lightLogoCache.set(provider, icon);
        }
        return this._lightLogoCache.get(provider);
    }

    // Whether a provider's logo is white only (every fill and stroke white
    // or none), read once per logo file.
    _logoIsWhite(provider) {
        this._logoWhiteCache ??= new Map();
        if (!this._logoWhiteCache.has(provider)) {
            let white = false;
            try {
                const path = this._providerIconCache?.get(provider)?.get_file?.()?.get_path();
                if (path) {
                    const [, bytes] = GLib.file_get_contents(path);
                    white = logoSvgIsWhite(new TextDecoder().decode(bytes));
                }
            } catch {
                white = false;
            }
            this._logoWhiteCache.set(provider, white);
        }
        return this._logoWhiteCache.get(provider);
    }

    // The surface popover and dashboard text sits on.
    _popoverSurface() {
        return surfaceColorOf(this._indicator.menu.box, '#161b22');
    }

    // A color-key entry: the brand-tinted logo and the label. Without a
    // logo, the label itself carries the brand color, so the key survives.
    _legendEntry(provider, text, styleClass) {
        const entry = new St.BoxLayout({style_class: 'usagebar-model-entry'});
        const icon = this._providerIcon(provider, 12);
        const label = new St.Label({text, style_class: styleClass, y_align: Clutter.ActorAlign.CENTER});
        if (icon)
            entry.add_child(icon);
        else
            label.set_style(providerNameStyle(provider, this._popoverSurface()));
        entry.add_child(label);
        return entry;
    }

    // Compact spend row for the All view: window total, a provider-colored
    // split bar and per-provider totals. Clicking it toggles the full cost
    // dashboard beside the menu.
    // While paired it names the Machine scope it covers, the same one the
    // dashboard shows: "all Machines" or a Machine's name.
    _buildCostSummary(ov) {
        const row = new St.BoxLayout({vertical: true, x_expand: true, style_class: 'usagebar-ov-summary'});
        const head = new St.BoxLayout({vertical: true, x_expand: true, style_class: 'usagebar-spend-values'});
        const scopeLabel = this._costScopeLabel();
        head.add_child(new St.Label({
            text: formatSummaryUSD(ov.cost),
            style_class: 'usagebar-spend-total',
            y_align: Clutter.ActorAlign.CENTER,
        }));
        head.add_child(new St.Label({
            text: `Last ${ov.dates.length} days${scopeLabel ? ` · ${scopeLabel}` : ''}`,
            style_class: 'usagebar-dim usagebar-spend-period',
        }));
        row.add_child(head);

        const split = new St.BoxLayout({x_expand: true, style_class: 'usagebar-ov-split'});
        split.set_style(`spacing: ${BAR_GAP}px;`);
        const visibleProviders = ov.providers.filter(provider => provider.cost > 0);
        const segs = visibleProviders.map(provider => {
            const seg = new St.Widget({height: BAR_HEIGHT});
            split.add_child(seg);
            return [seg, provider];
        });
        split.connect('notify::allocation', () => {
            const w = split.allocation.get_width();
            const layout = buildSummaryBarSegments(visibleProviders, ov.cost, w);
            // On a light popover, the same darker shade of each brand color
            // the legend's names get; on dark, the brand color itself.
            const light = this._indicator?.menu.box.has_style_class_name('usagebar-light');
            const surface = this._popoverSurface();
            segs.forEach(([seg, provider], index) => {
                const {width, radius} = layout[index];
                const color = light ? readableBrandColor(provider.color, surface) : provider.color;
                seg.set_style(`background-color: ${color}; border-radius: ${radius};`);
                if (seg.width !== width)
                    seg.set_width(width);
            });
        });
        row.add_child(split);

        const legend = new St.BoxLayout({style_class: 'usagebar-ov-summary-legend'});
        for (const p of ov.providers) {
            legend.add_child(this._legendEntry(p.provider,
                `${this._displayName(p.provider)} ${formatSummaryUSD(p.cost)}`,
                'usagebar-dim usagebar-spend-legend-label'));
        }
        row.add_child(legend);

        const button = new St.Button({
            child: row,
            x_expand: true,
            can_focus: true,
            style_class: 'usagebar-spend-summary-button',
        });
        // Opens only: while the panel is open its grab turns a click here
        // into an outside press that closes it.
        button.connect('clicked', () => this._showCostPanel(button, ov));
        return button;
    }

    // Machine dropdown above the spend summary while two or more Machines
    // sync: this Machine, the others, then All. Picks whose spend the tab
    // and the cost dashboard show (the dashboard's own switch picks the
    // same scope); the usage limits stay as they are, since they belong to
    // the account. The list opens inline, as the popover can't hold a menu,
    // floating over the summary so nothing below it moves.
    _renderScopePicker() {
        const host = this._indicator._scopeHost;
        const listHost = this._indicator._scopeListHost;
        const options = this._cliMissing ? []
            : spendScopeOptions(this._sync?.payload, {colors: DISPLAY.machineColors});
        const selected = this._spendScopeId();
        const open = !!this._scopeOpen && options.length > 0;
        // Each Machine's 30-day spend, share and sync age, and whether the
        // synced data is stale: what the Machines tab used to show.
        const {details, total, segments, banner, warn, unpriced} = spendScopeDetails(
            this._sync?.payload, {fetchError: this._sync?.fetchError, colors: DISPLAY.machineColors});
        const key = JSON.stringify({options, selected, open, details: [...details], banner, unpriced});
        if (this._scopeKey === key)
            return;
        this._scopeKey = key;
        host.destroy_all_children();
        listHost.destroy_all_children();
        host._usagebarScopeToggle = null;
        host._usagebarScopeButtons = [];
        listHost.visible = open;
        if (!options.length)
            return;
        const current = options.find(option => option.id === selected) ?? options[0];
        const optionContent = (option, extra = [], {expandName = true} = {}) => {
            const content = new St.BoxLayout({style_class: 'usagebar-scope-option'});
            content.add_child(scopeDot(option.color));
            content.add_child(new St.Label({
                text: option.id === 'all' ? 'All machines' : option.name,
                x_expand: expandName,
                y_align: Clutter.ActorAlign.CENTER,
            }));
            for (const child of extra)
                content.add_child(child);
            return content;
        };

        const toggleExtra = warn ? [scopeDot('#e5a50a')] : [];
        const toggle = new St.Button({
            child: optionContent(current, [...toggleExtra, new St.Icon({
                icon_name: open ? 'pan-up-symbolic' : 'pan-down-symbolic',
                icon_size: 12,
                style_class: 'usagebar-btn-icon',
                y_align: Clutter.ActorAlign.CENTER,
            })]),
            can_focus: true,
            accessible_name: `Spend from ${current.name}`,
            style_class: 'usagebar-ov-switch-button usagebar-scope-toggle',
        });
        toggle.connect('clicked', () => {
            this._scopeOpen = !this._scopeOpen;
            this._render();
        });
        host.add_child(toggle);
        host._usagebarScopeToggle = toggle;
        if (!open)
            return;

        const list = new St.BoxLayout({
            vertical: true,
            style_class: 'usagebar-scope-list',
        });
        // The stale-data warning the Machines tab used to show.
        if (banner) {
            const label = new St.Label({
                text: `⚠ ${banner}`,
                style_class: 'usagebar-banner usagebar-scope-banner',
                x_expand: true,
            });
            label.clutter_text.line_wrap = true;
            list.add_child(label);
        }
        const divider = () => new St.Widget({height: 1, x_expand: true, style_class: 'usagebar-scope-divider'});
        // The 30-day total, and a bar split by each Machine's share of it.
        if (total) {
            const summary = new St.BoxLayout({vertical: true, style_class: 'usagebar-scope-summary'});
            const line = new St.BoxLayout();
            line.add_child(new St.Label({
                text: 'Last 30 days',
                style_class: 'usagebar-dim usagebar-scope-meta',
                x_expand: true,
                y_align: Clutter.ActorAlign.CENTER,
            }));
            line.add_child(new St.Label({text: total.amount, style_class: 'usagebar-scope-total'}));
            summary.add_child(line);
            const bar = new St.DrawingArea({height: 6, x_expand: true, style_class: 'usagebar-scope-bar'});
            bar.connect('repaint', area => {
                const cr = area.get_context();
                const [w, h] = area.get_surface_size();
                const r = h / 2;
                // A rounded track, clipped, then each share left to right; a
                // sliver keeps 2px so a Machine never vanishes from the bar.
                cr.newSubPath();
                cr.arc(r, r, r, Math.PI / 2, Math.PI * 3 / 2);
                cr.arc(w - r, r, r, -Math.PI / 2, Math.PI / 2);
                cr.closePath();
                cr.clip();
                const [inkR, inkG, inkB] = inkRGB(area);
                cr.setSourceRGBA(inkR, inkG, inkB, 0.12);
                cr.paint();
                const gap = segments.length > 1 ? 2 : 0;
                const widths = segments.map(segment => Math.max(2, segment.share * w));
                const scale = (w - gap * (segments.length - 1)) / (widths.reduce((sum, x) => sum + x, 0) || 1);
                let x = 0;
                segments.forEach((segment, index) => {
                    const width = widths[index] * scale;
                    const [red, green, blue] = hexRGB(segment.color);
                    cr.setSourceRGBA(red, green, blue, 1);
                    cr.rectangle(x, 0, width, h);
                    cr.fill();
                    x += width + gap;
                });
                cr.$dispose();
            });
            summary.add_child(bar);
            list.add_child(summary);
            list.add_child(divider());
        }
        // All machines first, then each Machine on one line: name, a "this"
        // tag, its sync age only once it is a day old, share and spend.
        const ordered = [...options.filter(option => option.id === 'all'),
            ...options.filter(option => option.id !== 'all')];
        const buttons = [];
        for (const option of ordered) {
            const detail = details.get(option.id);
            const extra = [];
            if (option.id === 'this') {
                extra.push(new St.Label({
                    text: 'this',
                    style_class: 'usagebar-badge usagebar-scope-this',
                    y_align: Clutter.ActorAlign.CENTER,
                }));
            }
            extra.push(new St.Widget({x_expand: true}));
            if (detail?.old) {
                extra.push(new St.Label({
                    text: detail.seen,
                    style_class: 'usagebar-scope-meta usagebar-scope-old',
                    y_align: Clutter.ActorAlign.CENTER,
                }));
            }
            if (detail) {
                extra.push(new St.Label({
                    text: detail.shareText,
                    style_class: 'usagebar-dim usagebar-scope-meta usagebar-scope-share',
                    y_align: Clutter.ActorAlign.CENTER,
                }));
                extra.push(new St.Label({
                    text: detail.amount,
                    style_class: 'usagebar-scope-amount',
                    y_align: Clutter.ActorAlign.CENTER,
                }));
            }
            const content = optionContent(option, extra, {expandName: false});
            // The check leads the row so the right edge stays flush.
            content.insert_child_at_index(new St.Icon({
                icon_name: 'object-select-symbolic',
                icon_size: 12,
                opacity: option.id === selected ? 255 : 0,
                y_align: Clutter.ActorAlign.CENTER,
            }), 0);
            const button = new St.Button({
                child: content,
                can_focus: true,
                x_expand: true,
                accessible_name: detail
                    ? `${option.id === 'all' ? 'All machines' : option.name}, ${detail.amount}`
                    : option.name,
                style_class: 'usagebar-scope-item',
            });
            button.child.x_expand = true;
            if (option.id === selected)
                button.add_style_class_name('selected');
            button.connect('clicked', () => {
                this._scopeOpen = false;
                this._setSpendScope(option.id);
                this._render();
            });
            list.add_child(button);
            buttons.push(button);
        }
        list.add_child(divider());
        const syncSettings = new St.Button({
            child: new St.Label({text: 'Sync settings…', x_expand: true, x_align: Clutter.ActorAlign.START}),
            can_focus: true,
            x_expand: true,
            x_align: Clutter.ActorAlign.FILL,
            style_class: 'usagebar-scope-item usagebar-scope-footer',
        });
        syncSettings.connect('clicked', () => {
            this._scopeOpen = false;
            this._openPrefsPage('sync');
        });
        list.add_child(syncSettings);
        if (unpriced) {
            list.add_child(new St.Label({
                text: 'Amounts exclude unpriced usage',
                style_class: 'usagebar-dim usagebar-scope-meta usagebar-scope-note',
            }));
        }
        listHost.add_child(list);
        host._usagebarScopeButtons = buttons;
    }

    // Opens the preferences window on one of its pages (prefs.js reads and
    // clears `prefs-page`).
    _openPrefsPage(page) {
        this._settings?.set_string('prefs-page', page);
        this._indicator?.menu.close();
        this.openPreferences();
    }

    _showCostPanel(anchor, ov, rangeDays = 30) {
        const holder = this._indicator?._costPanel;
        if (!holder)
            return;
        holder.child?.destroy();
        holder.set_child(this._buildCostPanel(ov, anchor, rangeDays));
        holder._usagebarSummaryKey = this._costPanelKey(ov, rangeDays);
        holder._usagebarRangeDays = rangeDays;
        holder._usagebarAnchor = anchor;
        Main.uiGroup.set_child_above_sibling(holder, null);
        this._indicator._openCostPanel();
        // Round the dashboard like the popover beside it: the popover's
        // radius comes from the shell theme and differs between GNOME
        // versions (20px on 50), so read it rather than pin one here.
        try {
            const radius = this._indicator.menu.box.get_theme_node()
                .get_border_radius(St.Corner.TOPLEFT);
            if (radius > 0)
                holder.child.set_style(`border-radius: ${radius}px;`);
        } catch {
            // popover not styled yet: keep the stylesheet's radius
        }
        holder.child._usagebarFitScope?.();
        const [, pw] = holder.get_preferred_width(-1);
        const [, ph] = holder.get_preferred_height(pw);
        // Beside the popover's frame (menu.box carries its background), a
        // fixed gap away and with matching tops; the anchor row itself sits
        // inside the frame's padding, so measuring from it overlapped the
        // two. Without an open popover, beside the anchor.
        const GAP = 12;
        const frame = this._indicator?.menu?.isOpen && this._indicator.menu.box?.mapped
            ? this._indicator.menu.box : anchor;
        const [fx, fy] = frame.get_transformed_position();
        const [fw] = frame.get_transformed_size();
        const monitor = Main.layoutManager.currentMonitor;
        // Left of the popover when it fits, else to its right.
        let x = fx - pw - GAP;
        if (x < monitor.x + 8)
            x = Math.min(fx + fw + GAP, monitor.x + monitor.width - pw - 8);
        const y = Math.max(monitor.y + 8, Math.min(fy, monitor.y + monitor.height - ph - 8));
        holder.set_position(Math.round(x), Math.round(y));
    }

    // The hover dashboard: range, total + per-provider split, a smoothed
    // daily cost line per provider, token KPIs and a per-model table.
    _buildCostPanel(ov, anchor, rangeDays) {
        const chartProviders = selectCostChartProviders(
            ov.providers,
            DISPLAY.hiddenCostChartProviders);
        const panel = new St.BoxLayout({vertical: true, style_class: 'usagebar-ov-panel'});
        const header = new St.BoxLayout({
            style_class: 'usagebar-ov-header',
            x_expand: true,
        });
        // The summary row the dashboard hangs off; _renderOverview replaces
        // it whenever the row is rebuilt.
        const currentAnchor = () => this._indicator?._costPanel?._usagebarAnchor ?? anchor;
        const scope = this._buildCostScopeSwitch();
        if (scope) {
            header.add_child(scope.segmented);
            header.add_child(scope.toggle);
        }
        header.add_child(new St.Widget({x_expand: true}));
        const rangeSwitch = new St.BoxLayout({
            style_class: 'usagebar-ov-switch',
            y_align: Clutter.ActorAlign.CENTER,
        });
        const rangeButtons = new Map();
        costRangeOptions(rangeDays).forEach(option => {
            const edge = option.edge ? ` usagebar-ov-switch-${option.edge}` : '';
            const button = new St.Button({
                label: option.label,
                can_focus: true,
                style_class: `usagebar-ov-switch-button${edge}${option.selected ? ' selected' : ''}`,
            });
            button.connect('clicked', () => {
                if (option.selected)
                    return;
                const overview = this._costOverview(option.days);
                if (overview)
                    this._showCostPanel(currentAnchor(), overview, option.days);
            });
            rangeButtons.set(option.days, button);
            rangeSwitch.add_child(button);
        });
        header.add_child(rangeSwitch);
        panel.add_child(header);
        if (scope) {
            panel.add_child(scope.list);
            // Segmented while it fits beside the range switch, else a
            // dropdown. Needs the theme, so the panel must be on the stage.
            panel._usagebarFitScope = () => {
                const node = panel.get_theme_node();
                scope.segmented.hide();
                scope.toggle.show();
                const [, panelWidth] = panel.get_preferred_width(-1);
                const available = panelWidth - node.get_horizontal_padding() -
                    node.get_border_width(St.Side.LEFT) - node.get_border_width(St.Side.RIGHT);
                const mode = scopeControlMode({
                    segmentedWidth: scope.segmented.get_preferred_width(-1)[1],
                    rangeWidth: rangeSwitch.get_preferred_width(-1)[1],
                    // Two gaps: the switch, the filler, the range switch.
                    spacing: 2 * header.get_theme_node().get_length('spacing'),
                    available,
                });
                scope.segmented.visible = mode === 'segmented';
                scope.toggle.visible = mode === 'dropdown';
                if (mode === 'segmented')
                    scope.list.hide();
                panel._usagebarSmoke.scopeMode = mode;
            };
        }

        // Synced data the dashboard doesn't have: Machines whose history is
        // shorter than the range, so their missing days don't read as $0,
        // and stale data with the Machines tab's banner. Stale synced Spend
        // is greyed out: all of it for another Machine's scope, the other
        // Machines' part of the total and of each provider bar for All
        // Machines. This Machine's local numbers stay as they are.
        const notice = this._costSyncNotice(rangeDays);
        let syncBanner = null;
        if (notice.banner) {
            syncBanner = new St.Label({
                text: `⚠ ${notice.banner}`,
                style_class: 'usagebar-banner usagebar-machines-banner usagebar-ov-sync-banner',
                x_expand: true,
            });
            syncBanner.clutter_text.line_wrap = true;
            panel.add_child(syncBanner);
        }
        let coverageNote = null;
        if (notice.note) {
            coverageNote = new St.Label({
                text: notice.note,
                style_class: 'usagebar-ov-small usagebar-ov-coverage-note',
                x_expand: true,
            });
            coverageNote.clutter_text.line_wrap = true;
            panel.add_child(coverageNote);
        }
        const allScope = this._costReports().scope === 'all';
        const greyAll = notice.stale && !allScope;
        // This Machine's part of each provider's cost, to grey the rest.
        const localCost = new Map();
        if (notice.stale && allScope) {
            for (const p of costOverview(this._costs ?? [], rangeDays)?.providers ?? [])
                localCost.set(p.provider, p.cost);
        }
        const localTotal = [...localCost.values()].reduce((sum, cost) => sum + cost, 0);
        let syncedTotalLabel = null;
        const syncedBars = [];

        const top = new St.BoxLayout({style_class: 'usagebar-ov-top'});
        const left = new St.BoxLayout({vertical: true, width: OV_LEFT_WIDTH});
        left.add_child(new St.Label({text: 'RAW TOKEN COST', style_class: 'usagebar-ov-caption'}));
        const totalLabel = new St.Label({text: `${fmtUSD(ov.cost)}*`, style_class: 'usagebar-ov-total'});
        left.add_child(totalLabel);
        left.add_child(new St.Label({text: '* if billed at full API rate', style_class: 'usagebar-ov-small'}));
        if (notice.stale && allScope) {
            const split = new St.BoxLayout({style_class: 'usagebar-ov-sync-split'});
            split.add_child(new St.Label({
                text: `This Machine ${fmtUSD(localTotal)}`,
                style_class: 'usagebar-ov-small',
            }));
            syncedTotalLabel = new St.Label({
                text: `· other Machines ${fmtUSD(Math.max(0, ov.cost - localTotal))}`,
                style_class: 'usagebar-ov-small usagebar-ov-synced-stale',
                opacity: 128, // St CSS has no opacity property
            });
            split.add_child(syncedTotalLabel);
            left.add_child(split);
        }
        for (const p of chartProviders) {
            const share = ov.cost > 0 ? p.cost / ov.cost : 0;
            const block = new St.BoxLayout({vertical: true, style_class: 'usagebar-ov-provider'});
            const head = new St.BoxLayout({style_class: 'usagebar-ov-provider-head'});
            const icon = this._providerIcon(p.provider, 16);
            if (icon)
                head.add_child(icon);
            head.add_child(new St.Label({
                text: this._displayName(p.provider),
                style_class: 'usagebar-ov-text',
                x_expand: true,
                y_align: Clutter.ActorAlign.CENTER,
            }));
            head.add_child(new St.Label({
                text: fmtUSD(p.cost),
                style_class: 'usagebar-ov-text',
                y_align: Clutter.ActorAlign.CENTER,
            }));
            block.add_child(head);
            const track = new St.BoxLayout({width: OV_LEFT_WIDTH, height: 4, style_class: 'usagebar-ov-track'});
            if (notice.stale && allScope) {
                // This Machine's part in full color, the stale synced rest greyed.
                const own = Math.min(p.cost, localCost.get(p.provider) ?? 0);
                const ownWidth = ov.cost > 0 ? Math.round(own / ov.cost * OV_LEFT_WIDTH) : 0;
                track.add_child(new St.Widget({width: ownWidth, height: 4, style: `background-color: ${p.color};`}));
                const synced = new St.Widget({
                    width: Math.max(0, Math.round(share * OV_LEFT_WIDTH) - ownWidth),
                    height: 4,
                    style: `background-color: ${p.color};`,
                    opacity: 90,
                });
                track.add_child(synced);
                syncedBars.push(synced);
            } else {
                track.add_child(new St.Widget({
                    width: Math.round(share * OV_LEFT_WIDTH),
                    height: 4,
                    style: `background-color: ${p.color};`,
                }));
            }
            block.add_child(track);
            block.add_child(new St.Label({
                text: `${fmtPct(share)} of cost · ${fmtTokens(p.tokens)} tokens`,
                style_class: 'usagebar-ov-small',
            }));
            left.add_child(block);
        }
        top.add_child(left);

        const right = new St.BoxLayout({vertical: true, x_expand: true, style_class: 'usagebar-ov-right'});
        const chartHead = new St.BoxLayout({style_class: 'usagebar-ov-chart-head'});
        const chartTitle = new St.Label({
            text: 'Daily cost',
            style_class: 'usagebar-ov-heading',
            x_expand: true,
            y_align: Clutter.ActorAlign.CENTER,
        });
        chartHead.add_child(chartTitle);
        const metricSwitch = new St.BoxLayout({
            style_class: 'usagebar-ov-switch',
            y_align: Clutter.ActorAlign.CENTER,
        });
        const metricButtons = new Map();
        costChartMetricOptions().forEach(option => {
            const button = new St.Button({
                label: option.label,
                can_focus: true,
                style_class: `usagebar-ov-switch-button usagebar-ov-switch-${option.edge}`,
            });
            metricButtons.set(option.metric, button);
            metricSwitch.add_child(button);
        });
        chartHead.add_child(metricSwitch);
        for (const p of chartProviders)
            chartHead.add_child(this._legendEntry(p.provider, this._displayName(p.provider), 'usagebar-ov-small'));
        right.add_child(chartHead);
        const chartHost = new St.BoxLayout({vertical: true, x_expand: true});
        right.add_child(chartHost);
        const selectMetric = metric => {
            const options = costChartMetricOptions(metric);
            const selected = options.find(option => option.selected);
            chartTitle.text = selected.title;
            chartHost.destroy_all_children();
            if (chartProviders.length) {
                chartHost.add_child(this._buildCostLineChart(ov, selected, chartProviders));
            } else {
                chartHost.add_child(new St.Label({
                    text: 'Choose providers in Settings → Providers',
                    style_class: 'usagebar-ov-small usagebar-ov-chart-empty',
                    x_align: Clutter.ActorAlign.CENTER,
                    x_expand: true,
                }));
            }
            for (const option of options) {
                metricButtons.get(option.metric).set_style_class_name(
                    `usagebar-ov-switch-button usagebar-ov-switch-${option.edge}` +
                    `${option.selected ? ' selected' : ''}`);
            }
        };
        for (const [metric, button] of metricButtons)
            button.connect('clicked', () => selectMetric(metric));
        selectMetric('cost');
        top.add_child(right);
        panel.add_child(top);

        const observed = ov.cached + ov.uncached + ov.writes;
        const kpis = new St.BoxLayout({x_expand: true, style_class: 'usagebar-ov-kpis'});
        [
            ['Processed tokens', fmtTokens(ov.tokens),
                `${fmtTokens(Math.round(ov.tokens / Math.max(1, ov.activeDays)))} per active day`],
            ['Cached input', fmtTokens(ov.cached), `${fmtPct(ov.cached / observed)} of observed input`],
            ['Uncached input', fmtTokens(ov.uncached), `${fmtTokens(ov.writes)} cache writes`],
            ['Output', fmtTokens(ov.output), `${fmtPct(ov.output / ov.tokens)} of processed`],
        ].forEach(([title, value, sub], i) => {
            const cell = new St.BoxLayout({
                vertical: true,
                x_expand: true,
                style_class: i ? 'usagebar-ov-kpi usagebar-ov-kpi-sep' : 'usagebar-ov-kpi',
            });
            cell.add_child(new St.Label({text: title, style_class: 'usagebar-ov-small'}));
            cell.add_child(new St.Label({text: value, style_class: 'usagebar-ov-kpi-value'}));
            cell.add_child(new St.Label({text: sub, style_class: 'usagebar-ov-small'}));
            kpis.add_child(cell);
        });
        panel.add_child(kpis);

        const breakdownHead = new St.BoxLayout({style_class: 'usagebar-ov-breakdown'});
        breakdownHead.add_child(new St.Label({
            text: 'Breakdown',
            style_class: 'usagebar-ov-heading',
            x_expand: true,
            y_align: Clutter.ActorAlign.CENTER,
        }));
        const breakdownSwitch = new St.BoxLayout({style_class: 'usagebar-ov-switch'});
        const modelButton = new St.Button({
            label: 'MODEL',
            can_focus: true,
            style_class: 'usagebar-ov-switch-button usagebar-ov-switch-left',
        });
        const dayButton = new St.Button({
            label: 'DAY',
            can_focus: true,
            style_class: 'usagebar-ov-switch-button usagebar-ov-switch-right',
        });
        breakdownSwitch.add_child(modelButton);
        breakdownSwitch.add_child(dayButton);
        breakdownHead.add_child(breakdownSwitch);
        panel.add_child(breakdownHead);

        const tableRow = (cells, cls) => {
            const r = new St.BoxLayout({style_class: cls});
            for (const c of cells)
                r.add_child(c);
            return r;
        };
        const num = (text, cls = 'usagebar-ov-text') => new St.Label({
            text,
            width: 96,
            style_class: `${cls} usagebar-ov-num`,
            y_align: Clutter.ActorAlign.CENTER,
        });

        const modelTable = new St.BoxLayout({vertical: true});
        modelTable.add_child(tableRow([
            new St.Label({text: 'Model', style_class: 'usagebar-ov-small', x_expand: true}),
            num('Cost', 'usagebar-ov-small'),
            num('Share', 'usagebar-ov-small'),
            num('Tokens', 'usagebar-ov-small'),
        ], 'usagebar-ov-table-head'));
        const shownModels = ov.models.filter(m => !isModelHidden(DISPLAY.hiddenModels, m.provider, m.name));
        const colorsByProvider = new Map();
        for (const m of shownModels.slice(0, OV_MAX_MODELS)) {
            if (!colorsByProvider.has(m.provider)) {
                colorsByProvider.set(m.provider, this._modelColors(m.provider, [],
                    shownModels.filter(x => x.provider === m.provider).map(x => x.name)));
            }
            const name = new St.BoxLayout({x_expand: true, style_class: 'usagebar-model-entry'});
            const icon = this._providerIcon(m.provider, 14);
            if (icon)
                name.add_child(icon);
            name.add_child(this._modelDot(colorsByProvider.get(m.provider).get(m.name)));
            name.add_child(new St.Label({
                text: m.name,
                style_class: 'usagebar-ov-text',
                y_align: Clutter.ActorAlign.CENTER,
            }));
            modelTable.add_child(tableRow([
                name,
                num(fmtUSD(m.cost)),
                num(fmtPct(ov.cost > 0 ? m.cost / ov.cost : 0), 'usagebar-ov-dimtext'),
                num(fmtTokens(m.tokens), 'usagebar-ov-dimtext'),
            ], 'usagebar-ov-table-row'));
        }
        const hidden = shownModels.length - OV_MAX_MODELS;
        if (hidden > 0) {
            modelTable.add_child(new St.Label({
                text: `+${hidden} more models`,
                style_class: 'usagebar-ov-small usagebar-ov-more',
            }));
        }
        panel.add_child(modelTable);

        const dayTable = new St.BoxLayout({vertical: true});
        dayTable.add_child(tableRow([
            new St.Label({text: 'Day', style_class: 'usagebar-ov-small', x_expand: true}),
            ...ov.providers.map(p => num(this._displayName(p.provider), 'usagebar-ov-small')),
            num('Total', 'usagebar-ov-small'),
            num('Tokens', 'usagebar-ov-small'),
        ], 'usagebar-ov-table-head'));
        for (const day of ov.dailyRows.slice(0, OV_MAX_DAYS)) {
            dayTable.add_child(tableRow([
                new St.Label({
                    text: fmtDay(day.date),
                    style_class: 'usagebar-ov-text',
                    x_expand: true,
                    y_align: Clutter.ActorAlign.CENTER,
                }),
                ...day.costs.map(cost => num(fmtUSD(cost), 'usagebar-ov-dimtext')),
                num(fmtUSD(day.totalCost)),
                num(fmtTokens(day.totalTokens), 'usagebar-ov-dimtext'),
            ], 'usagebar-ov-table-row'));
        }
        const hiddenDays = ov.dailyRows.length - OV_MAX_DAYS;
        if (hiddenDays > 0) {
            dayTable.add_child(new St.Label({
                text: `+${hiddenDays} earlier active days`,
                style_class: 'usagebar-ov-small usagebar-ov-more',
            }));
        }
        dayTable.hide();
        panel.add_child(dayTable);

        const selectBreakdown = mode => {
            const modelSelected = mode === 'model';
            modelTable.visible = modelSelected;
            dayTable.visible = !modelSelected;
            modelButton.set_style_class_name(
                `usagebar-ov-switch-button usagebar-ov-switch-left${modelSelected ? ' selected' : ''}`);
            dayButton.set_style_class_name(
                `usagebar-ov-switch-button usagebar-ov-switch-right${modelSelected ? '' : ' selected'}`);
        };
        modelButton.connect('clicked', () => selectBreakdown('model'));
        dayButton.connect('clicked', () => selectBreakdown('day'));
        selectBreakdown('model');
        // Another Machine's scope is synced data only: grey all of it.
        if (greyAll) {
            for (const actor of [top, kpis, modelTable, dayTable]) {
                actor.add_style_class_name('usagebar-ov-synced-stale');
                actor.opacity = 128;
            }
        }
        panel._usagebarSmoke = {
            panel,
            header,
            rangeSwitch,
            rangeButtons,
            metricButtons,
            chartTitle,
            modelButton,
            dayButton,
            modelTable,
            dayTable,
            chartProviderCount: chartProviders.length,
            totalLabel,
            providerNames: ov.providers.map(p => p.provider),
            modelNames: ov.models.map(m => m.name),
            scopeSwitch: scope?.segmented ?? null,
            scopeButtons: scope?.buttons ?? new Map(),
            scopeToggle: scope?.toggle ?? null,
            scopeList: scope?.list ?? null,
            scopeItems: scope?.items ?? new Map(),
            scopeMode: null,
            syncBanner,
            coverageNote,
            syncedTotalLabel,
            syncedBars,
            body: top,
        };
        return panel;
    }

    // The dashboard header's Machine scope switch while paired: All
    // Machines, then each Machine in its Machine color. Both forms are
    // built, segmented buttons and a dropdown (a toggle plus an inline
    // list), and the panel's _usagebarFitScope shows the one that fits.
    // Picking a scope redraws the dashboard and the spend row with it; the
    // range stays.
    _buildCostScopeSwitch() {
        const options = costScopeOptions(this._sync?.payload, {colors: DISPLAY.machineColors});
        if (!options.length)
            return null;
        const selected = this._spendScopeId();
        const current = options.find(option => option.id === selected) ?? options[0];
        // Rendering rebuilds the spend row and, as its key changed, this
        // panel in place (see _renderOverview); the new row isn't laid out
        // yet, so the panel stays where it is.
        const pick = id => {
            if (id === selected)
                return;
            this._setSpendScope(id);
            this._render();
        };
        const optionContent = (option, extra = []) => {
            const content = new St.BoxLayout({style_class: 'usagebar-scope-option'});
            content.add_child(scopeDot(option.color));
            content.add_child(new St.Label({
                text: option.name,
                x_expand: true,
                y_align: Clutter.ActorAlign.CENTER,
            }));
            for (const child of extra)
                content.add_child(child);
            return content;
        };

        const segmented = new St.BoxLayout({
            style_class: 'usagebar-ov-switch usagebar-ov-scope-switch',
            y_align: Clutter.ActorAlign.CENTER,
        });
        const buttons = new Map();
        options.forEach((option, index) => {
            const edge = index === 0 ? ' usagebar-ov-switch-left'
                : index === options.length - 1 ? ' usagebar-ov-switch-right' : '';
            const button = new St.Button({
                child: optionContent(option),
                can_focus: true,
                style_class: `usagebar-ov-switch-button${edge}${option.id === current.id ? ' selected' : ''}`,
            });
            button.connect('clicked', () => pick(option.id));
            buttons.set(option.id, button);
            segmented.add_child(button);
        });

        // Columns of up to SCOPE_LIST_ROWS entries, so a long list stays
        // short enough for the panel to fit on screen.
        const list = new St.BoxLayout({
            style_class: 'usagebar-ov-scope-list',
            x_align: Clutter.ActorAlign.START,
            visible: false,
        });
        const columns = [];
        const arrow = new St.Icon({
            icon_name: 'pan-down-symbolic',
            icon_size: 12,
            style_class: 'usagebar-btn-icon',
            y_align: Clutter.ActorAlign.CENTER,
        });
        const toggle = new St.Button({
            child: optionContent(current, [arrow]),
            can_focus: true,
            visible: false,
            y_align: Clutter.ActorAlign.CENTER,
            style_class: 'usagebar-ov-switch-button usagebar-ov-scope-toggle',
        });
        toggle.connect('clicked', () => {
            list.visible = !list.visible;
            arrow.icon_name = list.visible ? 'pan-up-symbolic' : 'pan-down-symbolic';
            this._keepCostPanelOnScreen();
        });
        const items = new Map();
        for (const [index, option] of options.entries()) {
            if (index % SCOPE_LIST_ROWS === 0) {
                columns.push(new St.BoxLayout({vertical: true, style_class: 'usagebar-ov-scope-column'}));
                list.add_child(columns.at(-1));
            }
            const item = new St.Button({
                child: optionContent(option, [new St.Icon({
                    icon_name: 'object-select-symbolic',
                    icon_size: 12,
                    opacity: option.id === current.id ? 255 : 0,
                    y_align: Clutter.ActorAlign.CENTER,
                })]),
                can_focus: true,
                x_expand: true,
                style_class: `usagebar-scope-item${option.id === current.id ? ' selected' : ''}`,
            });
            item.child.x_expand = true; // left-aligned, the check mark at the end
            item.connect('clicked', () => {
                list.hide();
                pick(option.id);
            });
            items.set(option.id, item);
            columns.at(-1).add_child(item);
        }
        return {segmented, buttons, toggle, list, items};
    }

    // Moves the open cost dashboard up when it grew past the bottom of the
    // monitor (the scope dropdown's list opening inline).
    _keepCostPanelOnScreen() {
        const holder = this._indicator?._costPanel;
        if (!holder?.visible)
            return;
        const [, pw] = holder.get_preferred_width(-1);
        const [, ph] = holder.get_preferred_height(pw);
        const monitor = Main.layoutManager.currentMonitor;
        const y = Math.max(monitor.y + 8, Math.min(holder.y, monitor.y + monitor.height - ph - 8));
        if (y !== holder.y)
            holder.set_position(holder.x, Math.round(y));
    }

    // Daily cost as one smoothed, lightly filled line per provider over
    // three gridlines (0, half, nice max), dates along the bottom.
    _buildCostLineChart(ov, metric, providers) {
        const max = niceCeil(Math.max(0, ...providers.flatMap(p => p[metric.seriesKey])));
        const formatValue = metric.metric === 'tokens' ? fmtTokens : fmtUSD;
        const box = new St.BoxLayout({x_expand: true, style_class: 'usagebar-ov-chart'});
        // Axis labels sit on the gridlines: the plot's top/bottom insets
        // (PAD) match half a label's height.
        const PAD = 7;
        const axis = new St.BoxLayout({vertical: true, height: OV_CHART_HEIGHT, style_class: 'usagebar-ov-axis'});
        [formatValue(max), formatValue(max / 2), '0'].forEach((text, i) => {
            if (i > 0)
                axis.add_child(new St.Widget({y_expand: true}));
            axis.add_child(new St.Label({text, style_class: 'usagebar-ov-tick usagebar-ov-num'}));
        });
        box.add_child(axis);

        const plot = new St.BoxLayout({vertical: true, x_expand: true});
        const area = new St.DrawingArea({height: OV_CHART_HEIGHT, x_expand: true});
        area.connect('repaint', a => {
            const cr = a.get_context();
            const [w, h] = a.get_surface_size();
            const n = ov.dates.length;
            if (w <= 0 || h <= 0 || n < 1) {
                cr.$dispose();
                return;
            }
            const top = PAD;
            const bot = h - PAD;
            cr.setLineWidth(1);
            const [inkR, inkG, inkB] = inkRGB(a);
            cr.setSourceRGBA(inkR, inkG, inkB, 0.12);
            for (const y of [top, (top + bot) / 2, bot]) {
                cr.moveTo(0, Math.round(y) + 0.5);
                cr.lineTo(w, Math.round(y) + 0.5);
                cr.stroke();
            }
            // Smallest provider drawn first so the biggest line sits on top.
            for (const p of [...providers].reverse()) {
                if (n === 1) {
                    const [r, g, b] = hexRGB(p.color);
                    const y = bot - Math.min(p[metric.seriesKey][0] / max, 1) * (bot - top);
                    cr.arc(w / 2, y, 3, 0, Math.PI * 2);
                    cr.setSourceRGBA(r, g, b, 1);
                    cr.fill();
                    continue;
                }
                const pts = p[metric.seriesKey].map((v, i) => [
                    1 + i * (w - 2) / (n - 1),
                    bot - Math.min(v / max, 1) * (bot - top),
                ]);
                const [r, g, b] = hexRGB(p.color);
                smoothPath(cr, pts, top, bot);
                cr.lineTo(pts[n - 1][0], bot);
                cr.lineTo(pts[0][0], bot);
                cr.closePath();
                cr.setSourceRGBA(r, g, b, 0.16);
                cr.fill();
                smoothPath(cr, pts, top, bot);
                cr.setSourceRGBA(r, g, b, 1);
                cr.setLineWidth(2);
                cr.stroke();
            }
            cr.$dispose();
        });
        plot.add_child(area);
        const dates = new St.BoxLayout({x_expand: true});
        if (ov.dates.length === 1) {
            dates.add_child(new St.Widget({x_expand: true}));
            dates.add_child(new St.Label({
                text: fmtDay(ov.dates[0]).toUpperCase(),
                style_class: 'usagebar-ov-tick',
            }));
            dates.add_child(new St.Widget({x_expand: true}));
        } else {
            const mid = ov.dates[Math.floor(ov.dates.length / 2)];
            [ov.dates[0], mid, ov.dates[ov.dates.length - 1]].forEach((d, i) => {
                if (i > 0)
                    dates.add_child(new St.Widget({x_expand: true}));
                dates.add_child(new St.Label({
                    text: fmtDay(d).toUpperCase(),
                    style_class: 'usagebar-ov-tick',
                }));
            });
        }
        plot.add_child(dates);
        box.add_child(plot);
        return box;
    }

    // Status in the card head: a dot in the current state's color, with the
    // state and the recent incident count on hover. Null until the feed has
    // been fetched (disabling status checks empties the cache).
    _buildStatusDot(provider) {
        const cached = this._status?.[provider];
        if (!cached)
            return null;
        const {now, count} = statusSummary(cached.intervals);
        const scope = cached.scope && cached.scope !== 'Everything'
            ? cached.scope : this._displayName(provider);
        const incidents = count === 1 ? '1 incident' : `${count} incidents`;
        const text = `${scope} · ${now.text} · ${incidents} in ${STATUS_DAYS} days`;
        const dot = roundDot({size: 7, styleClass: `usagebar-dot usagebar-bg-${now.sev}`});
        const bin = new St.Bin({
            style_class: 'usagebar-status-head-dot',
            reactive: true,
            track_hover: true,
            accessible_name: text,
            y_align: Clutter.ActorAlign.CENTER,
            child: dot,
        });
        bin.connect('notify::hover', () => {
            if (bin.hover)
                this._showTooltip(bin, text);
            else
                this._indicator?._tooltip?.hide();
        });
        return bin;
    }

    // During an ongoing incident: one banner under the card head with the
    // incident's name, opening the status page. Null when all is well.
    _buildIncidentBanner(row) {
        const cached = this._status?.[row.provider];
        if (!cached)
            return null;
        const {now, incident} = statusSummary(cached.intervals);
        if (now.sev === 'ok')
            return null;
        const url = providerLinks(row)?.status ?? null;
        const box = new St.BoxLayout({x_expand: true, style_class: 'usagebar-incident-row'});
        box.add_child(roundDot({size: 7, styleClass: `usagebar-dot usagebar-bg-${now.sev}`}));
        const label = new St.Label({
            text: incident ? `${now.text} · ${incident}` : now.text,
            style_class: 'usagebar-incident-text',
            x_expand: true,
            y_align: Clutter.ActorAlign.CENTER,
        });
        label.clutter_text.ellipsize = Pango.EllipsizeMode.END;
        box.add_child(label);
        if (url) {
            box.add_child(new St.Label({
                text: 'Status page ›',
                style_class: 'usagebar-incident-link',
                y_align: Clutter.ActorAlign.CENTER,
            }));
        }
        const banner = new St.Button({
            style_class: `usagebar-incident-banner usagebar-incident-${now.sev}`,
            x_expand: true,
            can_focus: !!url,
            reactive: !!url,
            accessible_name: label.text,
            child: box,
        });
        if (url) {
            banner.connect('clicked', () => {
                this._indicator?.menu.close();
                Gio.AppInfo.launch_default_for_uri(url, null);
            });
        }
        return banner;
    }

    // One usage metric in three lines: the window label with "% used/remaining"
    // on the right; the severity bar, split at the pace point (paceSplitOf)
    // with usage past it in red; then the pace verdict (plus the run-out time
    // when it runs out before reset, in red when in deficit) on the left and the
    // reset countdown on the right. Handles unknown percent ("unavailable").
    _addWindowRow(card, label, w, stale, pace) {
        const known = w.usedPercent !== null && w.usedPercent !== undefined;
        const percent = known ? Math.min(100, Math.max(0, w.usedPercent)) : 0;
        const sev = severity(percent, stale || !known);
        const split = known ? paceSplitOf(pace, percent) : null;

        const used = Math.max(0, Math.min(100, Math.round(w.usedPercent)));
        const percentText = !known ? T.unavailable
            : DISPLAY.barsShowUsed ? T.used(used) : T.remaining(100 - used);
        const labels = new St.BoxLayout({x_expand: true, style_class: 'usagebar-window-row'});
        labels.add_child(new St.Label({
            text: label,
            style_class: 'usagebar-window-label',
        }));
        labels.add_child(new St.Widget({x_expand: true}));
        labels.add_child(new St.Label({
            text: percentText,
            style_class: 'usagebar-dim',
            y_align: Clutter.ActorAlign.END,
        }));
        card.add_child(labels);

        // One track, or two with a gap at the pace point. Each piece holds its
        // own fill; positions come from windowBarLayout against the real
        // allocation, since the box layout stretches the bar past BAR_WIDTH.
        const bar = new St.Widget({width: BAR_WIDTH, height: BAR_HEIGHT, style_class: 'usagebar-bar'});
        // Usage past the pace point is red, or the stale grey on a stale row.
        const pastPaceClass = stale ? `usagebar-bg-${sev}` : 'usagebar-pace-deficit';
        const pieces = windowBarLayout(BAR_WIDTH, percent, split).map(({pastPace}) => {
            const track = new St.Widget({style_class: 'usagebar-track usagebar-bar-piece'});
            const fill = new St.Widget({
                style_class: `usagebar-fill ${pastPace ? pastPaceClass : `usagebar-bg-${sev}`}`,
            });
            track.add_child(fill);
            bar.add_child(track);
            return {track, fill};
        });
        const place = width => {
            windowBarLayout(width, percent, split).forEach((piece, index) => {
                const {track, fill} = pieces[index];
                track.set_position(piece.x, 0);
                track.set_size(piece.width, BAR_HEIGHT);
                fill.visible = piece.fill > 0;
                fill.set_size(piece.fill, BAR_HEIGHT);
            });
        };
        place(BAR_WIDTH);
        bar.connect('notify::allocation', () => {
            const width = bar.allocation.get_width();
            if (width > 0)
                place(width);
        });
        card.add_child(bar);

        // The backend summary is "<verdict> | Expected N% used | <eta>"
        // (older builds use " · " and omit the middle). The verdict goes on the
        // left; the ETA joins it only when it runs out before reset ("Lasts
        // until reset" is the normal case and is left out).
        let paceText = '';
        if (pace?.summary) {
            const parts = pace.summary.replace(/^Pace:\s*/, '').split(/\s+[|·]\s+/);
            paceText = parts[0];
            const eta = parts.length > 1 ? parts[parts.length - 1] : '';
            if (/^runs out/i.test(eta))
                paceText += ` · ${eta.charAt(0).toLowerCase()}${eta.slice(1)}`;
        }

        const reset = resetText(w);
        if (!paceText && !reset)
            return;
        const foot = new St.BoxLayout({x_expand: true, style_class: 'usagebar-window-foot'});
        foot.add_child(new St.Label({
            text: paceText,
            style_class: split?.deficit && !stale ? 'usagebar-dim usagebar-pace-deficit-text' : 'usagebar-dim',
        }));
        foot.add_child(new St.Widget({x_expand: true}));
        if (reset) {
            foot.add_child(new St.Label({
                text: reset,
                style_class: 'usagebar-dim',
                x_align: Clutter.ActorAlign.END,
            }));
        }
        card.add_child(foot);
    }

    // Publish every model seen in cost and sync data so the prefs window can
    // offer an include switch and a color per model. Writes only on change.
    _publishModelCatalog() {
        if (!this._settings)
            return;
        const encoded = encodeCatalog(modelCatalog({
            reports: this._costs ?? [],
            syncStatus: this._sync?.payload?.status,
            previous: DISPLAY.knownModels,
        }));
        const prev = this._settings.get_strv('known-models');
        if (encoded.length !== prev.length || encoded.some((v, i) => v !== prev[i]))
            this._settings.set_strv('known-models', encoded);
    }

    // Chart colors for a provider's models: prefs overrides first, then rank
    // order from the published catalog. `points` and `extra` (names, biggest
    // first) add models not in it yet.
    _modelColors(provider, points = [], extra = []) {
        const totals = new Map();
        for (const point of points) {
            for (const [name, value] of point.models)
                totals.set(name, (totals.get(name) ?? 0) + value);
        }
        return modelColors(provider, {
            catalog: DISPLAY.knownModels,
            overrides: DISPLAY.modelColors,
            brand: PROVIDER_META[provider]?.color,
            names: [...[...totals.entries()].sort((a, b) => b[1] - a[1]).map(([name]) => name), ...extra],
        });
    }

    // Changes whenever a model preference that affects `provider` changes.
    _modelPrefsKey(provider) {
        const prefix = `${provider}:`;
        const hidden = [...DISPLAY.hiddenModels].filter(key => key.startsWith(prefix)).sort();
        const colors = Object.entries(DISPLAY.modelColors).filter(([key]) => key.startsWith(prefix)).sort();
        const ranked = DISPLAY.knownModels.filter(entry => entry.p === provider).map(entry => entry.m);
        return JSON.stringify([hidden, colors, ranked]);
    }

    // Publish the set of bars that can currently render so the prefs window can
    // show one hide toggle per bar without fetching usage itself. Writes only on
    // change — set_strv with an equal value emits no 'changed', but guarding
    // also avoids a redundant render pass.
    _publishWindowCatalog() {
        if (!this._settings)
            return;
        const catalog = [];
        for (const row of this._rows) {
            for (const {w, slot} of windowsOf(row))
                catalog.push({p: row.provider, k: `w${slot}`, l: windowLabel(w.windowMinutes, slot)});
            for (const x of extraWindowsOf(row))
                catalog.push({p: row.provider, k: `x:${x.id ?? x.title}`, l: x.title ?? x.id});
        }
        const encoded = catalog.map(e => JSON.stringify(e));
        const signature = encoded.join('\u0000');
        if (signature === this._windowCatalogSignature)
            return;
        const prev = this._settings.get_strv('known-windows');
        this._windowCatalogSignature = signature;
        if (encoded.length !== prev.length || encoded.some((v, i) => v !== prev[i]))
            this._settings.set_strv('known-windows', encoded);
        this._publishMetricCatalog();
    }

    // Every account × bar the chips can add, for the preferences window's
    // "Extra percentages" list. Ordinals only: no account label or email
    // is ever written to the settings (panelmetrics.js).
    _publishMetricCatalog() {
        const encoded = metricCatalog(metricCards(this._rows, this._accountCards))
            .map(entry => JSON.stringify(entry));
        const prev = this._settings.get_strv('known-panel-metrics');
        if (encoded.length !== prev.length || encoded.some((v, i) => v !== prev[i]))
            this._settings.set_strv('known-panel-metrics', encoded);
    }

    // ----- provider issues (banner + Details dialog) -----

    // Remember when each provider entered its current issue state, for the
    // Details dialog's "Since" line. A changed state restarts the clock.
    _trackIssueSince(rows) {
        const now = Date.now();
        const next = new Map();
        for (const row of rows) {
            const issue = describeIssue(row, row.provider);
            if (!issue)
                continue;
            const prev = this._issueSince?.get(row.provider);
            next.set(row.provider, prev?.state === issue.state ? prev : {state: issue.state, since: now});
        }
        this._issueSince = next;
    }

    _issueSummary(rows = this._rows ?? []) {
        return summarizeIssues(rows, provider => this._displayName(provider));
    }

    // One strip above the overview: red with Fix + Details when a provider
    // needs the user, a quiet Details-only strip when everything failing
    // retries on its own, hidden when every provider is healthy.
    _renderIssuesBanner(view, rows) {
        const summary = this._issueSummary(rows);
        const key = summary.total
            ? `${summary.headline}|${summary.fix?.provider ?? ''}|${summary.urgent}`
            : null;
        if (view.issuesKey === key)
            return;
        view.issuesKey = key;
        view.issuesHost.destroy_all_children();
        if (!summary.total)
            return;

        const banner = new St.BoxLayout({
            style_class: summary.urgent
                ? 'usagebar-issues-banner usagebar-issues-banner-urgent'
                : 'usagebar-issues-banner',
            x_expand: true,
            y_align: Clutter.ActorAlign.CENTER,
        });
        banner.add_child(roundDot({size: 7, styleClass: `usagebar-issue-dot usagebar-issue-${summary.urgent ? 'error' : 'warn'}`}));
        const text = new St.Label({
            text: summary.headline,
            style_class: 'usagebar-issues-headline',
            x_expand: true,
            y_align: Clutter.ActorAlign.CENTER,
        });
        text.clutter_text.ellipsize = Pango.EllipsizeMode.END;
        banner.add_child(text);

        const details = new St.Button({
            label: 'Details',
            style_class: 'usagebar-issue-btn',
            can_focus: true,
            y_align: Clutter.ActorAlign.CENTER,
        });
        details.connect('clicked', () => this._showIssues());
        banner.add_child(details);

        if (summary.fix) {
            const fix = new St.Button({
                label: 'Fix',
                style_class: 'usagebar-issue-btn usagebar-issue-btn-primary',
                can_focus: true,
                y_align: Clutter.ActorAlign.CENTER,
            });
            const {provider, login} = summary.fix;
            fix.connect('clicked', () => this._launchLogin(provider, login));
            banner.add_child(fix);
        }
        view.issuesHost.add_child(banner);
    }

    _copyText(text) {
        St.Clipboard.get_default().set_text(St.ClipboardType.CLIPBOARD, text);
    }

    // Modal listing every failing provider, grouped by what the user can do
    // about it. A snapshot: actions that refresh close it.
    _showIssues() {
        this._issuesDialog?.destroy();
        const summary = this._issueSummary();
        if (!summary.total)
            return;
        this._indicator?.menu.close();

        const dialog = new ModalDialog.ModalDialog({
            destroyOnClose: true,
            styleClass: 'usagebar-issues-dialog',
        });
        this._issuesDialog = dialog;
        dialog.connect('destroy', () => {
            if (this._issuesDialog === dialog)
                this._issuesDialog = null;
        });

        const header = new St.BoxLayout({style_class: 'usagebar-issues-header', x_expand: true});
        header.add_child(new St.Label({
            text: 'Provider issues',
            style_class: 'usagebar-issues-title',
            y_align: Clutter.ActorAlign.CENTER,
        }));
        const checked = this._lastFetchAt ? ` · last check ${formatAge(this._lastFetchAt)}` : '';
        header.add_child(new St.Label({
            text: `${summary.total} issue${summary.total === 1 ? '' : 's'}${checked}`,
            style_class: 'usagebar-dim usagebar-issues-count',
            y_align: Clutter.ActorAlign.CENTER,
        }));
        dialog.contentLayout.add_child(header);

        const list = new St.BoxLayout({vertical: true, style_class: 'usagebar-issues-list', x_expand: true});
        for (const group of ISSUE_GROUPS) {
            const issues = summary.groups[group];
            if (!issues.length)
                continue;
            const title = new St.BoxLayout({style_class: 'usagebar-issues-group'});
            title.add_child(roundDot({size: 7, styleClass: `usagebar-issue-dot usagebar-issue-${issues[0].tone}`}));
            title.add_child(new St.Label({
                text: GROUP_TITLES[group].toUpperCase(),
                style_class: 'usagebar-issues-group-title',
                y_align: Clutter.ActorAlign.CENTER,
            }));
            list.add_child(title);
            for (const issue of issues)
                list.add_child(this._buildIssueCard(issue, dialog));
        }
        const scroll = new St.ScrollView({
            style_class: 'usagebar-issues-scroll',
            hscrollbar_policy: St.PolicyType.NEVER,
            vscrollbar_policy: St.PolicyType.AUTOMATIC,
            overlay_scrollbars: true,
            x_expand: true,
            y_expand: true,
        });
        scroll.set_child(list);
        dialog.contentLayout.add_child(scroll);

        dialog.addButton({
            label: 'Copy all',
            action: () => this._copyText(issuesReport(summary)),
        });
        dialog.addButton({
            label: 'Retry all',
            action: () => {
                dialog.close();
                this._retryInFlight = true;
                if (!this._fetchInFlight)
                    this._fetchUsage();
            },
        });
        dialog.addButton({
            label: 'Close',
            action: () => dialog.close(),
            default: true,
            key: Clutter.KEY_Escape,
        });
        dialog.open();
    }

    _buildIssueCard(issue, dialog) {
        const card = new St.BoxLayout({vertical: true, style_class: 'usagebar-issue-card', x_expand: true});

        const head = new St.BoxLayout({style_class: 'usagebar-issue-head', x_expand: true});
        const icon = this._providerIcon(issue.provider, 18);
        if (icon)
            head.add_child(new St.Bin({child: icon, y_align: Clutter.ActorAlign.CENTER}));
        head.add_child(new St.Label({
            text: issue.name,
            style_class: 'usagebar-issue-name',
            y_align: Clutter.ActorAlign.CENTER,
        }));
        head.add_child(new St.Label({
            text: issue.label,
            style_class: `usagebar-issue-pill usagebar-issue-pill-${issue.tone}`,
            y_align: Clutter.ActorAlign.CENTER,
        }));
        head.add_child(new St.Widget({x_expand: true}));
        const button = (label, primary, onClick) => {
            const b = new St.Button({
                label,
                style_class: primary ? 'usagebar-issue-btn usagebar-issue-btn-primary' : 'usagebar-issue-btn',
                can_focus: true,
                y_align: Clutter.ActorAlign.CENTER,
            });
            b.connect('clicked', onClick);
            return b;
        };
        if (issue.login) {
            head.add_child(button('Sign in', true, () => {
                dialog.close();
                this._launchLogin(issue.provider, issue.login);
            }));
        } else {
            // Serve has no per-provider refresh; this refreshes them all.
            head.add_child(button('Retry now', false, () => {
                dialog.close();
                this._retryInFlight = true;
                if (!this._fetchInFlight)
                    this._fetchUsage();
            }));
        }
        card.add_child(head);

        const body = new St.BoxLayout({vertical: true, style_class: 'usagebar-issue-body', x_expand: true});
        const summaryLabel = new St.Label({text: issue.summary, style_class: 'usagebar-issue-summary'});
        summaryLabel.clutter_text.line_wrap = true;
        summaryLabel.clutter_text.ellipsize = Pango.EllipsizeMode.NONE;
        body.add_child(summaryLabel);

        const feedHintText = this._claudeFeedSuggestion(
            this._rows?.find(r => r.provider === issue.provider), issue.state);
        if (feedHintText) {
            const hintRow = new St.BoxLayout({style_class: 'usagebar-feed-hint', x_expand: true});
            const hintLabel = new St.Label({
                text: feedHintText,
                style_class: 'usagebar-issue-summary',
                x_expand: true,
                y_align: Clutter.ActorAlign.CENTER,
            });
            hintLabel.clutter_text.line_wrap = true;
            hintLabel.clutter_text.ellipsize = Pango.EllipsizeMode.NONE;
            hintRow.add_child(hintLabel);
            hintRow.add_child(this._buildFeedSetupButton(() => dialog.close()));
            body.add_child(hintRow);
        }

        const meta = [];
        const since = this._issueSince?.get(issue.provider);
        if (since)
            meta.push(`Since ${formatAge(since.since)}`);
        if (issue.stale) {
            const row = this._rows?.find(r => r.provider === issue.provider);
            const updated = Date.parse(row?.usage?.updatedAt ?? '');
            meta.push(Number.isFinite(updated)
                ? `Last good data: ${formatAge(updated)}` : 'Showing last known data');
        }
        if (issue.group === 'retrying')
            meta.push('Refreshes with the next poll');
        if (meta.length) {
            body.add_child(new St.Label({
                text: meta.join('   ·   '),
                style_class: 'usagebar-dim usagebar-issue-meta',
            }));
        }

        const detailsBox = new St.BoxLayout({vertical: true, visible: false, style_class: 'usagebar-issue-details'});
        const raw = new St.Label({text: issue.details, style_class: 'usagebar-issue-raw'});
        raw.clutter_text.line_wrap = true;
        raw.clutter_text.line_wrap_mode = Pango.WrapMode.WORD_CHAR;
        raw.clutter_text.ellipsize = Pango.EllipsizeMode.NONE;
        detailsBox.add_child(raw);
        const copy = button('Copy error', false, () => this._copyText(`${issue.name}: ${issue.details}`));
        copy.x_align = Clutter.ActorAlign.START;
        detailsBox.add_child(copy);

        const toggle = new St.Button({
            label: '▸ Technical details',
            style_class: 'usagebar-issue-toggle',
            can_focus: true,
            x_align: Clutter.ActorAlign.START,
        });
        toggle.connect('clicked', () => {
            detailsBox.visible = !detailsBox.visible;
            toggle.label = `${detailsBox.visible ? '▾' : '▸'} Technical details`;
        });
        body.add_child(toggle);
        body.add_child(detailsBox);
        card.add_child(body);
        return card;
    }

    // The statusLine feed's health (statuslinefeed.js), read from local files
    // at most every 30 s; null in UI smoke runs, which must not read the
    // user's config.
    _claudeFeedHealth() {
        if (GLib.getenv('USAGEBAR_UI_SMOKE_RESULT'))
            return null;
        const now = Date.now();
        if (!this._feedHealthCache || now - this._feedHealthCache.at > 30000) {
            let health = null;
            try {
                health = readFeedStatus().health;
            } catch {
                // unreadable files: no hint
            }
            this._feedHealthCache = {at: now, health};
        }
        return this._feedHealthCache.health;
    }

    // The hint under a rate-limited Claude card that points to the feed, or
    // null when the feed is already delivering.
    _claudeFeedSuggestion(row, state) {
        if (row?.provider !== 'claude' || state !== 'rate_limited')
            return null;
        const health = this._claudeFeedHealth();
        return suggestFeed(row, state, health) ? feedHint(health) : null;
    }

    _buildFeedSetupButton(onBeforeOpen = null) {
        const button = new St.Button({
            label: 'Set up…',
            style_class: 'usagebar-issue-btn usagebar-issue-btn-primary',
            can_focus: true,
            y_align: Clutter.ActorAlign.CENTER,
        });
        button.connect('clicked', () => {
            onBeforeOpen?.();
            this._feedHealthCache = null;
            this._openPrefsPage('claude-feed');
        });
        return button;
    }

    // Provider error banner: the warning text, then a row of small action
    // buttons (Retry today; more actions slot into the same actions box).
    _addErrorBanner(card, row) {
        const issue = describeIssue(row, this._displayName(row.provider));
        const urgent = issue.group === 'action';
        const box = new St.BoxLayout({
            vertical: true,
            style_class: urgent
                ? 'usagebar-issues-banner usagebar-issues-banner-urgent usagebar-provider-issue'
                : 'usagebar-issues-banner usagebar-provider-issue',
            x_expand: true,
        });
        const head = new St.BoxLayout({style_class: 'usagebar-provider-issue-head', x_expand: true});
        head.add_child(roundDot({size: 7, styleClass: `usagebar-issue-dot usagebar-issue-${issue.tone}`}));
        head.add_child(new St.Label({
            text: issue.label,
            style_class: `usagebar-provider-issue-label usagebar-issue-text-${issue.tone}`,
            x_expand: true,
            y_align: Clutter.ActorAlign.CENTER,
        }));
        const details = new St.Button({
            label: 'Details',
            style_class: 'usagebar-issue-btn',
            can_focus: true,
            y_align: Clutter.ActorAlign.CENTER,
        });
        details.connect('clicked', () => this._showIssues());
        head.add_child(details);
        head.add_child(this._buildLoginButton(row) ?? this._buildRetryButton());
        box.add_child(head);

        const summary = new St.Label({
            text: issue.summary,
            style_class: 'usagebar-provider-issue-summary',
            x_expand: true,
        });
        summary.clutter_text.line_wrap = true;
        summary.clutter_text.ellipsize = Pango.EllipsizeMode.NONE;
        box.add_child(summary);

        const hint = this._claudeFeedSuggestion(row, issue.state);
        if (hint) {
            const hintRow = new St.BoxLayout({style_class: 'usagebar-feed-hint', x_expand: true});
            const hintLabel = new St.Label({
                text: hint,
                style_class: 'usagebar-dim usagebar-feed-hint-text',
                x_expand: true,
                y_align: Clutter.ActorAlign.CENTER,
            });
            hintLabel.clutter_text.line_wrap = true;
            hintLabel.clutter_text.ellipsize = Pango.EllipsizeMode.NONE;
            hintRow.add_child(hintLabel);
            hintRow.add_child(this._buildFeedSetupButton());
            box.add_child(hintRow);
        }
        card.add_child(box);
    }

    // Retry re-runs the header refresh (a usage fetch). Serve has no
    // per-provider forced refresh, so this refreshes every provider. The busy
    // flag lives on the extension so re-rendered cards keep the busy state,
    // and _fetchUsage's in-flight guard stops overlapping fetches.
    _buildRetryButton() {
        const button = new St.Button({
            label: this._retryInFlight ? 'Retrying…' : 'Retry',
            style_class: 'usagebar-issue-btn',
            can_focus: true,
            reactive: !this._retryInFlight,
            y_align: Clutter.ActorAlign.CENTER,
        });
        button.connect('clicked', () => {
            if (this._retryInFlight)
                return;
            this._retryInFlight = true;
            button.label = 'Retrying…';
            button.reactive = false;
            // A poll already in flight answers the retry; its completion
            // clears the flag and re-renders.
            if (!this._fetchInFlight)
                this._fetchUsage();
        });
        return button;
    }

    // "Log in" for auth-failure banners; null when the error is not an auth
    // problem or the provider has no login command (see authlogin.js).
    _buildLoginButton(row) {
        const argv = loginActionFor(row);
        if (!argv)
            return null;
        const button = new St.Button({
            label: 'Sign in',
            style_class: 'usagebar-issue-btn usagebar-issue-btn-primary',
            can_focus: true,
            reactive: true,
            x_align: Clutter.ActorAlign.START,
        });
        button.connect('clicked', () => this._launchLogin(row.provider, argv));
        return button;
    }

    _launchLogin(provider, argv) {
        const name = PROVIDER_META[provider]?.name ?? provider;
        const bin = findLoginBinary(argv[0]);
        if (!bin) {
            this._notify('UsageBar', `\`${argv[0]}\` not found. Install it, then run \`${argv.join(' ')}\` to log in to ${name}.`);
            return;
        }
        try {
            // Refreshes when the login command ends (terminalwatch.js).
            if (!this._runInTerminal([bin, ...argv.slice(1)], () => this._fetchUsage())) {
                console.warn(`usagebar: no terminal found to run ${argv.join(' ')}`);
                this._notify('UsageBar',
                    `No terminal found. Run \`${argv.join(' ')}\` in a terminal to log in to ${name}.`);
            }
        } catch (e) {
            console.warn(`usagebar: login terminal failed: ${e.message}`);
            this._notify('UsageBar', `Could not open a terminal. Run \`${argv.join(' ')}\` to log in to ${name}.`);
        }
    }

    // flat: no card background; thin separator lines between sections
    // (usage | credits/cost | links) — used on the per-provider tabs.
    _buildCard(row, {showCost = true, flat = false, showBackButton = false} = {}) {
        const card = new St.BoxLayout({
            vertical: true,
            style_class: flat ? 'usagebar-card-flat' : 'usagebar-card',
            x_expand: true,
        });
        const addSeparator = () => card.add_child(new St.Widget({
            style_class: 'usagebar-separator',
            height: 1,
            x_expand: true,
        }));
        const worst = worstPercent(row);
        const grey = row.stale || (row.error && worst === null);

        // Head: [back button] + [brand icon] + name + badges left, worst% right.
        const head = new St.BoxLayout({x_expand: true, style_class: 'usagebar-detail-head'});
        if (showBackButton) {
            const backBtn = new St.Button({
                style_class: 'usagebar-btn usagebar-back-btn',
                can_focus: true,
                reactive: true,
                y_align: Clutter.ActorAlign.CENTER,
            });
            backBtn.add_child(new St.Icon({
                icon_name: 'go-previous-symbolic',
                icon_size: 14,
                style_class: 'usagebar-btn-icon',
            }));
            backBtn.connect('clicked', () => {
                this._selectedProvider = null;
                this._render();
            });
            head.add_child(backBtn);
        }

        const icon = this._providerIcon(row.provider, 20);
        if (icon) {
            head.add_child(new St.Bin({
                style_class: 'usagebar-compact-icon-wrap',
                y_align: Clutter.ActorAlign.CENTER,
                child: icon,
            }));
        }

        head.add_child(new St.Label({
            text: this._displayName(row.provider),
            style_class: 'usagebar-card-title',
            y_align: Clutter.ActorAlign.CENTER,
        }));
        // With several Provider Accounts each account panel names its own
        // plan; one up here would read as the provider's, so leave it out.
        const plan = this._accountCards?.get(row.provider)?.multi ? null : this._planLabel(row);
        if (plan) {
            head.add_child(new St.Label({
                text: plan,
                style_class: 'usagebar-badge',
                y_align: Clutter.ActorAlign.CENTER,
            }));
        }
        // Status page state only on the detail tabs: All stays compact.
        const statusDot = showCost ? this._buildStatusDot(row.provider) : null;
        if (statusDot)
            head.add_child(statusDot);
        if (row.stale) {
            const stale = new St.BoxLayout({style_class: 'usagebar-status', y_align: Clutter.ActorAlign.CENTER});
            stale.add_child(this._statusDot('stale'));
            stale.add_child(new St.Label({
                text: 'Stale',
                style_class: 'usagebar-dim',
                y_align: Clutter.ActorAlign.CENTER,
            }));
            head.add_child(stale);
        }
        // The opt-in feed is labelled with the record it read (statusLine, T3 Code, Orca).
        if (isStatusLineSource(row)) {
            head.add_child(new St.Label({
                text: feedBadge(row),
                style_class: 'usagebar-badge',
                y_align: Clutter.ActorAlign.CENTER,
            }));
        }
        head.add_child(new St.Widget({x_expand: true}));
        // Several Provider Accounts: the head's plan badge and % are the
        // account the provider's tools use (the card's row); say which.
        const accountCard = this._accountCards?.get(row.provider);
        const headAccount = accountCard?.multi
            ? accountCard.accounts.find(account => account.row === row || (account.id && account.id === row.accountId))
            : null;
        if (headAccount?.label && worst !== null) {
            head.add_child(new St.Label({
                text: headAccount.label,
                style_class: 'usagebar-dim usagebar-account-headlabel',
                y_align: Clutter.ActorAlign.CENTER,
            }));
        }
        if (worst !== null) {
            head.add_child(new St.Label({
                text: `${Math.round(worst)}%`,
                style_class: `usagebar-worst usagebar-fg-${severity(worst, grey)}`,
                y_align: Clutter.ActorAlign.CENTER,
            }));
        }
        // A provider's only key account has no block of its own: its rename
        // and remove sit up here.
        const sole = flat ? this._soleAccount(row) : null;
        if (sole)
            this._addAccountActionButtons(head, row.provider, sole);
        card.add_child(head);
        // Likewise a lone claude-swap slot's Re-authenticate.
        const soleSlot = flat && !accountCard?.multi ? soleSwitchAccount(row) : null;
        if (soleSlot)
            this._addAccountSwitch(head, card, row.provider, soleSlot);
        const incident = showCost ? this._buildIncidentBanner(row) : null;
        if (incident)
            card.add_child(incident);

        // One block per Provider Account, with its own windows, resets,
        // freshness and error. Otherwise the provider's one row.
        if (accountCard?.multi) {
            for (const account of accountCard.accounts)
                this._addAccountBlock(card, account, {provider: row.provider, actions: flat});
        } else {
            this._addRowQuota(card, row);
        }
        // Add account… lives in Settings → Providers (_publishAccountAdders).

        // The cost report in the picked Machine scope: All Machines (the
        // default while paired) merges the other Machines' synced days into
        // this Machine's; another Machine is its synced days alone, never
        // this Machine's report.
        const scoped = showCost ? this._scopedSpend() : null;
        const scopedProvider = scoped?.providers.find(p => p.provider === row.provider);
        const report = showCost
            ? cardCostReport(
                this._costReports().reports.find(c => c.provider === row.provider),
                (this._costs ?? []).find(c => c.provider === row.provider),
                {historyDays: COST_HISTORY_DAYS, today: localDateKey()})
            : null;

        // Limit Reset Credits header (codex): count right-aligned, nearest
        // expiry below — matches the macOS card. Full card only, like cost.
        const credits = showCost && DISPLAY.showExtras ? creditsInfo(row) : null;
        // A followed Machine without synced days for this provider still
        // gets its synced totals.
        const kpis = scoped && !report ? scopedProviderKpis(scopedProvider) : costKpis(report);
        const brand = PROVIDER_META[row.provider]?.color;
        const trend = withoutHiddenModels(chartPoints(report), row.provider, DISPLAY.hiddenModels);
        const colors = trend ? this._modelColors(row.provider, trend) : new Map();
        const legend = trend ? buildModelLegend(trend, colors, (anchor, rows) => {
            if (anchor)
                this._showModelTable(anchor, rows);
            else
                this._hideModelTable();
        }) : null;
        if (flat && (credits || kpis || legend))
            addSeparator();
        if (credits) {
            const head = new St.BoxLayout({x_expand: true, style_class: 'usagebar-credits'});
            head.add_child(new St.Label({text: 'Limit Reset Credits', style_class: 'usagebar-window-label'}));
            head.add_child(new St.Widget({x_expand: true}));
            head.add_child(new St.Label({text: credits.text, style_class: 'usagebar-credits-count'}));
            card.add_child(head);
            if (credits.expiryLine)
                card.add_child(new St.Label({text: credits.expiryLine, style_class: 'usagebar-dim'}));
        }

        // Generic credits balance (row.credits.remaining — Cursor on-demand
        // budget and the like), distinct from codex's reset credits above.
        const balance = showCost && DISPLAY.showExtras ? row.credits?.remaining : null;
        if (balance !== null && balance !== undefined) {
            const head = new St.BoxLayout({x_expand: true, style_class: 'usagebar-credits'});
            head.add_child(new St.Label({text: 'Credits', style_class: 'usagebar-window-label'}));
            head.add_child(new St.Widget({x_expand: true}));
            head.add_child(new St.Label({
                text: fmtUSD(balance) ?? String(balance),
                style_class: 'usagebar-credits-count',
            }));
            card.add_child(head);
        }

        if (kpis) {
            for (let i = 0; i < kpis.length; i += 2) {
                const kpiRow = new St.BoxLayout({x_expand: true, style_class: 'usagebar-kpi-row'});
                kpis.slice(i, i + 2).forEach((kpi, col) => {
                    // Fixed-width left column so the right column lines up
                    // across rows (natural widths differ per label).
                    const cell = new St.BoxLayout({
                        vertical: true,
                        ...(col === 0 ? {width: KPI_COL_WIDTH} : {x_expand: true}),
                    });
                    cell.add_child(new St.Label({text: kpi.title, style_class: 'usagebar-dim'}));
                    cell.add_child(new St.Label({text: kpi.value, style_class: 'usagebar-kpi-value'}));
                    kpiRow.add_child(cell);
                });
                card.add_child(kpiRow);
            }
        }
        if (scoped) {
            const note = new St.Label({
                text: `${scoped.name} · synced spend`,
                style_class: 'usagebar-dim usagebar-hint',
            });
            note.clutter_text.line_wrap = true;
            card.add_child(note);
        }
        if (trend)
            card.add_child(this._buildTrendChart(trend, brand, colors));

        if (legend)
            card.add_child(legend);
        if (report && COST_HINTS[row.provider]) {
            const hintLabel = new St.Label({
                text: COST_HINTS[row.provider],
                style_class: 'usagebar-dim usagebar-hint',
            });
            hintLabel.clutter_text.line_wrap = true;
            card.add_child(hintLabel);
        }

        // The dashboard and status links are menu rows (Indicator.setLinks).
        return card;
    }

    // A row's error banner, Quota windows and extra named limits.
    _addRowQuota(card, row) {
        if (row.error)
            this._addErrorBanner(card, row);

        for (const {w, slot} of windowsOf(row)) {
            if (DISPLAY.hiddenWindows.has(barKey(row.provider, {slot})))
                continue;
            this._addWindowRow(card, windowLabel(w.windowMinutes, slot), w,
                row.stale, paceOf(row, slot));
        }

        // Extra named limits (per-model bars like Fable, Daily Routines, Codex Spark, Antigravity models) —
        // rendered like the standard windows, as in the macOS card. The
        // show-credits-extras setting hides optional extras, but
        // provider-core extra quotas (like Antigravity, Codex Spark 5h, Claude Fable) are always shown.
        const showExtras = DISPLAY.showExtras || row.provider === 'antigravity' || row.provider === 'codex' || row.provider === 'claude';
        if (showExtras) {
            for (const x of extraWindowsOf(row)) {
                if (DISPLAY.hiddenWindows.has(barKey(row.provider, {extra: x})))
                    continue;
                this._addWindowRow(card, x.title ?? x.id, x.window, row.stale, null);
            }
        }
    }

    // One Provider Account on a multi-account card: label, active marker and
    // "updated X ago", then that account's own Quota or error. In the
    // provider's own view, key accounts also get rename and remove.
    _addAccountBlock(card, account, {provider = null, actions = false} = {}) {
        // Each account sits in its own framed panel so two accounts' windows
        // never read as one list; the active one carries the accent frame.
        const block = new St.BoxLayout({
            vertical: true,
            x_expand: true,
            style_class: account.active
                ? 'usagebar-account-block usagebar-account-block-active'
                : 'usagebar-account-block',
        });
        card.add_child(block);
        const head = new St.BoxLayout({x_expand: true, style_class: 'usagebar-account-head'});
        head.add_child(new St.Label({
            text: account.label ?? ordinalLabel(account.ordinal ?? 1),
            style_class: 'usagebar-account-label',
            y_align: Clutter.ActorAlign.CENTER,
        }));
        const plan = account.row ? this._planLabel(account.row) : null;
        if (plan) {
            head.add_child(new St.Label({
                text: plan,
                style_class: 'usagebar-badge usagebar-account-plan',
                y_align: Clutter.ActorAlign.CENTER,
            }));
        }
        head.add_child(new St.Widget({x_expand: true}));
        // Status as a dot and muted text, then how fresh the Quota is:
        // "● Active · updated 1m ago".
        const status = [account.active && 'Active', account.stale && 'Stale'].filter(Boolean);
        const statusBox = new St.BoxLayout({style_class: 'usagebar-status', y_align: Clutter.ActorAlign.CENTER});
        if (status.length) {
            statusBox.add_child(this._statusDot(account.stale ? 'stale' : 'active'));
            statusBox.add_child(new St.Label({
                text: status.join(' · '),
                style_class: 'usagebar-dim',
                y_align: Clutter.ActorAlign.CENTER,
            }));
        }
        if (account.updatedAt !== null) {
            if (status.length) {
                statusBox.add_child(new St.Label({
                    text: '·',
                    style_class: 'usagebar-dim',
                    y_align: Clutter.ActorAlign.CENTER,
                }));
            }
            statusBox.add_child(new St.Label({
                text: `updated ${agoText(Math.max(0, Date.now() - account.updatedAt) / 1000)}`,
                style_class: 'usagebar-dim usagebar-account-updated',
                y_align: Clutter.ActorAlign.CENTER,
            }));
        }
        if (statusBox.get_n_children())
            head.add_child(statusBox);
        if (actions && provider)
            this._addAccountActionButtons(head, provider, account);
        block.add_child(head);
        if (actions && provider)
            this._addAccountSwitch(head, block, provider, account);
        this._addRowQuota(block, account.row);
    }

    // ----- Switching the active Claude account (accountswitch.js) -----

    // An account's Switch or Re-authenticate button at the end of `head`,
    // and its progress and error as the next lines of `parent`.
    _addAccountSwitch(head, parent, provider, account) {
        const view = rowSwitchView(account, {...this._switchViewOptions(), provider});
        if (view.button) {
            const name = account.label ?? 'this account';
            const button = new St.Button({
                label: view.reauthenticate ? 'Re-authenticate' : 'Switch',
                style_class: 'usagebar-issue-btn usagebar-account-switch',
                can_focus: view.enabled,
                reactive: view.enabled,
                accessible_name: view.reauthenticate
                    ? `Re-authenticate ${name} in Claude Code`
                    : `Switch Claude Code to ${name}`,
                y_align: Clutter.ActorAlign.CENTER,
            });
            if (!view.enabled)
                button.add_style_pseudo_class('insensitive');
            button.connect('clicked', () =>
                this._switchAccount(provider, account, {reauthenticate: view.reauthenticate}));
            head.add_child(button);
        }
        if (view.progress) {
            parent.add_child(new St.Label({
                text: view.progress,
                style_class: 'usagebar-dim usagebar-account-switch-progress',
            }));
        }
        if (view.error) {
            const error = new St.Label({text: view.error, style_class: 'usagebar-account-switch-error'});
            error.clutter_text.line_wrap = true;
            error.clutter_text.ellipsize = Pango.EllipsizeMode.NONE;
            parent.add_child(error);
        }
    }

    _switchViewOptions() {
        return {
            state: this._accountSwitch ?? idleSwitch(),
            capabilities: this._accountCapabilities(),
            hidePersonalInfo: DISPLAY.hidePersonalInfo,
        };
    }

    // Switch: POST /accounts/switch ("Switching account…"), then reload the
    // accounts ("Refreshing account status…"). Only that reload decides
    // which account is active; a failure stays on the row. Re-authenticate
    // is the same with `reauthenticate`, for the active account.
    _switchAccount(provider, account, {reauthenticate = false} = {}) {
        const state = startSwitch(this._accountSwitch ?? idleSwitch(),
            {provider, accountId: account.id, reauthenticate, config: this._claudeSwapConfigKey()});
        if (!state)
            return;
        const seq = state.seq;
        this._accountSwitch = state;
        this._requestRender();
        const reloaded = () => {
            this._accountSwitch = switchRefreshed(this._accountSwitch, seq);
            this._requestRender();
        };
        // Serve keeps switching after the POST gives up here: say so, keep
        // Switch disabled, and reload a while later.
        const timedOut = () => {
            const next = switchTimedOut(this._accountSwitch, seq);
            if (next === this._accountSwitch)
                return;
            this._accountSwitch = next;
            this._requestRender();
            if (this._switchStillId)
                GLib.source_remove(this._switchStillId);
            this._switchStillId = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, SWITCH_STILL_RELOAD_SECS, () => {
                this._switchStillId = 0;
                if (this._indicator)
                    this._whenUsageRefreshed(reloaded);
                return GLib.SOURCE_REMOVE;
            });
        };
        const answered = error => {
            const next = switchAnswered(this._accountSwitch, seq, {error});
            if (next === this._accountSwitch)
                return;
            this._accountSwitch = next;
            this._requestRender();
            this._whenUsageRefreshed(reloaded);
        };
        const actionToken = this._supervisor?.actionToken;
        if (!actionToken) {
            answered(actionErrorText(new Error('serve not running')));
            return;
        }
        const request = switchRequest({provider, accountId: account.id, reauthenticate});
        this._serve.accountAction(request, {actionToken, timeoutSecs: SWITCH_TIMEOUT_SECS}, (_result, error) => {
            if (error?.timedOut)
                timedOut();
            else
                answered(error ? actionErrorText(error) : null);
        });
    }

    // claude-swap's configuration (enabled, executable) from the CLI's
    // config.json, or null when it can't be read.
    _claudeSwapConfigKey() {
        // UI smoke runs over fixtures and must not read the user's config.
        if (GLib.getenv('USAGEBAR_UI_SMOKE_RESULT'))
            return null;
        try {
            const path = GLib.build_filenamev([GLib.get_user_config_dir(), 'codexbar', 'config.json']);
            const [, bytes] = GLib.file_get_contents(path);
            return claudeSwapConfigKey(JSON.parse(new TextDecoder().decode(bytes)));
        } catch {
            return null;
        }
    }

    // The config changed: a switch started under another claude-swap
    // configuration drops its progress and error (accountswitch.js).
    _claudeSwapConfigChanged() {
        const state = this._accountSwitch ?? idleSwitch();
        const next = switchConfigChanged(state, this._claudeSwapConfigKey());
        if (next === state)
            return;
        this._accountSwitch = next;
        if (this._switchStillId) {
            GLib.source_remove(this._switchStillId);
            this._switchStillId = 0;
        }
        this._requestRender();
    }

    // ----- Provider Account actions (accountactions.js) -----

    _accountCapabilities() {
        return this._sync?.report?.capabilities ?? null;
    }

    _addAccountAction(provider) {
        return addAction(provider, {kinds: this._accountKinds, capabilities: this._accountCapabilities()});
    }

    // Settings' Providers page offers Add account… for these providers
    // (account-add-providers); the popover doesn't. Writes only on change.
    _publishAccountAdders() {
        if (!this._settings || !this._accountKinds)
            return;
        const providers = [...this._accountKinds.keys()]
            .filter(provider => this._addAccountAction(provider))
            .sort();
        const prev = this._settings.get_strv('account-add-providers');
        if (prev.join(',') !== providers.join(','))
            this._settings.set_strv('account-add-providers', providers);
    }

    // Settings asked to add an account (account-add-request is
    // "provider:nonce"): start that provider's add flow here, where serve's
    // action token, the terminal watcher and the key dialog live.
    _takeAddAccountRequest() {
        const request = this._settings.get_string('account-add-request');
        if (!request)
            return;
        this._settings.set_string('account-add-request', '');
        const provider = request.split(':')[0];
        const action = this._addAccountAction(provider);
        if (action)
            this._addAccount(action);
        else
            this._notify('UsageBar', `Adding an account to ${PROVIDER_META[provider]?.name ?? provider} isn’t available right now.`);
    }

    // What the detail view's actions depend on, for its render cache.
    _accountActionsKey(row) {
        const provider = row.provider;
        return JSON.stringify([
            this._soleAccount(row),
            this._addAccountAction(provider)?.kind ?? null,
            keyAccountActions(provider,
                {kinds: this._accountKinds, capabilities: this._accountCapabilities()}),
            this._addAccountAction(provider)?.replacesCurrent ?? false,
        ]);
    }

    // The key account behind a single-account card, {id, label}, or null
    // (accountactions.js soleAccount).
    _soleAccount(row) {
        return soleAccount(row, !!this._accountCards?.get(row.provider)?.multi,
            this._accountLists.get(row.provider), {hidePersonalInfo: DISPLAY.hidePersonalInfo});
    }

    // GET /accounts for each single-account card that could offer rename or
    // remove, after every /usage, kinds report and account change. Only the
    // latest round counts: an earlier one may predate a change.
    _fetchAccountLists() {
        const round = ++this._accountListsRound;
        const options = {kinds: this._accountKinds, capabilities: this._accountCapabilities()};
        for (const row of this._rows ?? []) {
            const provider = row.provider;
            if (!wantsAccounts(row, !!this._accountCards?.get(provider)?.multi, options))
                continue;
            this._serve.accounts(provider, (payload, error) => {
                if (round !== this._accountListsRound)
                    return;
                if (error) {
                    console.warn(`usagebar: accounts of ${provider} unavailable: ${error.message}`);
                    return;
                }
                this._accountLists.set(provider, readAccounts(payload));
                this._requestRender();
            });
        }
    }

    // GET /accounts/kinds, after each capability report that advertises it.
    _fetchAccountKinds() {
        if (this._accountKindsInFlight)
            return;
        this._accountKindsInFlight = true;
        this._serve.accountKinds((payload, error) => {
            this._accountKindsInFlight = false;
            if (error) {
                console.warn(`usagebar: account kinds unavailable: ${error.message}`);
                return;
            }
            this._accountKinds = readKinds(payload);
            this._publishAccountAdders();
            this._fetchAccountLists();
            this._requestRender();
        });
    }

    _buildAddAccountButton(action) {
        const button = new St.Button({
            label: 'Add account…',
            style_class: 'usagebar-issue-btn usagebar-account-add',
            can_focus: true,
            x_align: Clutter.ActorAlign.START,
        });
        button.connect('clicked', () => this._addAccount(action));
        return button;
    }

    // Rename and remove for one key account, where serve allows them.
    _addAccountActionButtons(head, provider, account) {
        const allowed = rowActions(account,
            {provider, kinds: this._accountKinds, capabilities: this._accountCapabilities()});
        if (allowed.rename) {
            head.add_child(this._accountIconButton('document-edit-symbolic', 'Rename',
                () => this._showRenameAccountDialog(provider, account)));
        }
        if (allowed.remove) {
            head.add_child(this._accountIconButton('user-trash-symbolic', 'Remove',
                () => this._showRemoveAccountDialog(provider, account)));
        }
    }

    _accountIconButton(iconName, accessibleName, onClick) {
        const button = new St.Button({
            style_class: 'usagebar-btn usagebar-account-action',
            can_focus: true,
            accessible_name: accessibleName,
            y_align: Clutter.ActorAlign.CENTER,
        });
        button.add_child(new St.Icon({icon_name: iconName, icon_size: 12, style_class: 'usagebar-btn-icon'}));
        button.connect('clicked', onClick);
        return button;
    }

    // Dispatches on the kind serve advertised. cli-login (#169) and
    // claude-swap (#172) add their handlers here.
    _addAccount(action) {
        switch (action.kind) {
        case 'key':
            this._showAddKeyDialog(action);
            break;
        case CLAUDE_SWAP_KIND:
            this._addClaudeSwapAccount(action);
            break;
        case 'cli-login':
            this._runCliLoginHelper(action);
            break;
        default:
            console.warn(`usagebar: no handler for account kind ${action.kind}`);
        }
    }

    // ----- Claude accounts through claude-swap (claudeswapadd.js, #172) -----

    // Detect first: installed opens the add helper, otherwise the install
    // offer. Detect also saves cswap's path and turns claude-swap on.
    _addClaudeSwapAccount(action) {
        this._detectClaudeSwap((detect, error) => {
            if (error) {
                this._notify('UsageBar', `Couldn’t check for claude-swap: ${actionErrorText(error)}`);
                return;
            }
            if (nextStep(detect) === 'add')
                this._openClaudeSwapAddHelper();
            else
                this._offerClaudeSwapInstall(action);
        });
    }

    // POST /accounts/claude-swap/detect with the action token. cb(detect, error).
    _detectClaudeSwap(cb) {
        const actionToken = this._supervisor?.actionToken;
        if (!actionToken) {
            cb(null, new Error('serve not running'));
            return;
        }
        this._serve.accountAction(detectRequest(), {actionToken},
            (payload, error) => cb(error ? null : readDetect(payload), error));
    }

    // What the claude-swap terminal runs do once the marker reports their
    // exit status (claudeswapadd.js afterTerminal).
    _afterClaudeSwapTerminal(run, status) {
        const next = afterTerminal(run, status);
        if (next.notice)
            this._notify('UsageBar', next.notice);
        if (next.detect)
            this._detectClaudeSwap(() => this._refreshAfterAccountChange());
        else if (next.refresh)
            this._refreshAfterAccountChange();
    }

    // Runs a claude-swap argv in a terminal through _runInTerminal (marker
    // watched, terminalwatch.js) and reports when it can't open one.
    _runClaudeSwapTerminal(run, argv, what) {
        try {
            if (!this._runInTerminal(argv, status => this._afterClaudeSwapTerminal(run, status))) {
                console.warn(`usagebar: no terminal found to run ${argv.join(' ')}`);
                this._notify('UsageBar', `No terminal found. Run \`${argv.join(' ')}\` in a terminal to ${what}.`);
            }
        } catch (e) {
            console.warn(`usagebar: terminal failed: ${e.message}`);
            this._notify('UsageBar', `Could not open a terminal. Run \`${argv.join(' ')}\` to ${what}.`);
        }
    }

    _openClaudeSwapAddHelper() {
        const argv = addHelperArgv(this._cli.binary);
        if (!argv) {
            this._notify('UsageBar', 'The UsageBar CLI wasn’t found, so the Claude add helper can’t start.');
            return;
        }
        this._runClaudeSwapTerminal('add', argv, 'add a Claude account');
    }

    // uv or pipx as found on this machine. The UI smoke never finds the real
    // ones: it names a stand-in uv (USAGEBAR_UI_SMOKE_UV) or finds none.
    _findInstaller(name) {
        if (this._uiSmoke)
            return name === 'uv' ? this._smokeInstaller || null : null;
        return findLoginBinary(name);
    }

    _offerClaudeSwapInstall(action) {
        const argv = installArgv(name => this._findInstaller(name));
        const dialog = this._openAccountDialog({
            title: 'Install claude-swap',
            description: installOfferText(argv),
            // With neither uv nor pipx there is nothing to run: the text
            // says what to install and the button only closes the offer.
            confirmLabel: installConfirmLabel(argv),
            provider: action.provider,
            submit: () => {
                dialog.close();
                if (argv)
                    this._runClaudeSwapTerminal('install', argv, 'install claude-swap');
            },
        });
    }

    // cli-login (#169): opens `codexbar codex-accounts add` (accountactions.js
    // CLI_LOGIN_HELPERS) in a terminal and refreshes the cards when it ends;
    // an add that didn't succeed is also notified (the terminal shows the
    // failing step). claude-swap's add (#172) does the same with its argv.
    _runCliLoginHelper(action) {
        const name = PROVIDER_META[action.provider]?.name ?? action.provider;
        const argv = cliLoginArgv(action.provider, this._binary);
        if (!argv) {
            this._notify('UsageBar', launchFailureText(null, name));
            return;
        }
        try {
            const opened = this._runInTerminal(argv, status => {
                const notice = addExitNotice(status, name);
                if (notice)
                    this._notify('UsageBar', notice);
                this._refreshAfterAccountChange();
            });
            if (!opened) {
                console.warn(`usagebar: no terminal found to run ${argv.join(' ')}`);
                this._notify('UsageBar', launchFailureText(argv, name, {noTerminal: true}));
            }
        } catch (e) {
            console.warn(`usagebar: add-account terminal failed: ${e.message}`);
            this._notify('UsageBar', launchFailureText(argv, name));
        }
    }

    // Runs `argv` (fixed, no shell) in a terminal through authlogin.js's
    // launcher and calls onExit(status) once when it ends. The status comes
    // from a marker the terminal wrapper writes (terminalwatch.js), since
    // launchers that hand off to a terminal server exit at once; only when
    // no marker can be made does the launcher's own exit stand in, with
    // status null. Returns false when no terminal was found; throws when
    // the terminal can't be started.
    _runInTerminal(argv, onExit) {
        const marker = this._newTerminalMarker();
        const smokeTerminal = this._smokeTerminal;
        const command = terminalArgv(argv, p => smokeTerminal
            ? (p === 'xdg-terminal-exec' ? smokeTerminal : null)
            : GLib.find_program_in_path(p), marker);
        if (!command)
            return false;
        this._indicator?.menu.close();
        const proc = Gio.Subprocess.new(command, Gio.SubprocessFlags.NONE);
        const generation = this._generation;
        if (marker) {
            this._watchTerminalMarker(marker, generation, onExit);
        } else {
            proc.wait_async(null, () => {
                if (generation === this._generation && this._indicator)
                    onExit(null);
            });
        }
        return true;
    }

    // A fresh marker path under $XDG_RUNTIME_DIR/usagebar (0700), or null.
    _newTerminalMarker() {
        const marker = markerPath(GLib.get_user_runtime_dir(), GLib.uuid_string_random());
        if (!marker || GLib.mkdir_with_parents(GLib.path_get_dirname(marker), 0o700) !== 0)
            return null;
        return marker;
    }

    _watchTerminalMarker(marker, generation, onExit) {
        this._terminalWatches ??= new Map();
        const started = GLib.get_monotonic_time();
        const id = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, TERMINAL_POLL_SECS, () => {
            let status = null;
            try {
                const [ok, bytes] = GLib.file_get_contents(marker);
                status = ok ? readMarker(new TextDecoder().decode(bytes)) : null;
            } catch {
                // not written yet
            }
            const state = watchState({
                status,
                elapsedSecs: (GLib.get_monotonic_time() - started) / 1e6,
                stale: generation !== this._generation || !this._indicator,
            });
            if (state === 'wait')
                return GLib.SOURCE_CONTINUE;
            this._terminalWatches?.delete(marker);
            try {
                Gio.File.new_for_path(marker).delete(null);
            } catch {
                // never written, or already gone
            }
            if (state === 'exited')
                onExit(status);
            return GLib.SOURCE_REMOVE;
        });
        this._terminalWatches.set(marker, id);
    }

    // On disable: stop polling and delete the markers still pending. A
    // command that ends later can still leave its small status file; the
    // runtime dir is cleared at logout.
    _stopTerminalWatches() {
        for (const [marker, id] of this._terminalWatches ?? []) {
            GLib.source_remove(id);
            try {
                Gio.File.new_for_path(marker).delete(null);
            } catch {
                // not written
            }
        }
        this._terminalWatches = null;
    }

    // A refresh after an account changed. A fetch already out may have read
    // the old config, so it asks again when it lands.
    _refreshAfterAccountChange() {
        // `replacesCurrent` depends on how many accounts a provider has.
        if (wantsKinds(this._accountCapabilities()))
            this._fetchAccountKinds();
        this._fetchAccountLists();
        if (this._fetchInFlight)
            this._usageRefetchQueued = true;
        else
            this._fetchUsage();
    }

    // One modal for every account action: title, description, the given
    // fields, an error line, then Cancel and one primary button. `submit`
    // gets {fields, fail, done}; the dialog stays open on failure.
    _openAccountDialog({title, description, fields = [], confirmLabel, destructive = false, provider = null,
        submit}) {
        this._accountDialog?.destroy();
        this._indicator?.menu.close();
        const dialog = new ModalDialog.ModalDialog({destroyOnClose: true, styleClass: 'usagebar-account-dialog'});
        this._accountDialog = dialog;
        dialog.connect('destroy', () => {
            if (this._accountDialog === dialog)
                this._accountDialog = null;
        });
        dialog.contentLayout.add_child(new Dialog.MessageDialogContent({title, description}));
        const entries = {};
        const form = new St.BoxLayout({vertical: true, style_class: 'usagebar-account-form', x_expand: true});
        for (const field of fields) {
            const entry = new St.Entry({
                text: field.text ?? '',
                hint_text: field.hint ?? '',
                can_focus: true,
                x_expand: true,
                style_class: 'usagebar-account-entry',
            });
            if (field.secret) {
                entry.clutter_text.set_password_char('●');
                entry.clutter_text.input_purpose = Clutter.InputContentPurpose.PASSWORD;
            }
            entries[field.name] = entry;
            form.add_child(entry);
        }
        const errorLabel = new St.Label({text: '', style_class: 'usagebar-account-error', visible: false});
        errorLabel.clutter_text.line_wrap = true;
        form.add_child(errorLabel);
        dialog.contentLayout.add_child(form);

        let busy = false;
        let confirm = null;
        const fail = text => {
            if (this._accountDialog !== dialog)
                return;
            busy = false;
            confirm.reactive = true;
            errorLabel.text = text;
            errorLabel.visible = true;
        };
        const done = () => {
            for (const entry of Object.values(entries))
                entry.text = '';
            if (this._accountDialog === dialog)
                dialog.close();
            this._refreshAfterAccountChange();
            // Back to the provider the action was for.
            if (provider && this._indicator) {
                this._selectedProvider = provider;
                this._indicator.menu.open();
                this._requestRender();
            }
        };
        const run = () => {
            if (busy)
                return;
            const values = Object.fromEntries(Object.entries(entries).map(([name, entry]) => [name, entry.text]));
            busy = true;
            confirm.reactive = false;
            errorLabel.visible = false;
            submit({fields: values, fail, done});
        };
        // Enter moves to the next field, and submits from the last one.
        const ordered = Object.values(entries);
        ordered.forEach((entry, index) => {
            const next = ordered[index + 1];
            entry.clutter_text.connect('activate', () => {
                if (next)
                    next.grab_key_focus();
                else
                    run();
            });
        });
        dialog.addButton({label: 'Cancel', action: () => dialog.close(), key: Clutter.KEY_Escape});
        confirm = dialog.addButton({label: confirmLabel, action: run, default: true});
        if (destructive)
            confirm.add_style_class_name('usagebar-account-destructive');
        // The UI smoke clicks it.
        dialog.usagebarConfirm = confirm;
        dialog.open();
        const first = Object.values(entries)[0];
        if (first)
            dialog.setInitialKeyFocus(first);
        return dialog;
    }

    // Serve's account routes need the action token this serve was started
    // with; without one (serve not running yet) the request isn't sent.
    _sendAccountRequest(request, {fail, done, token = ''}) {
        const actionToken = this._supervisor?.actionToken;
        if (!actionToken) {
            fail(actionErrorText(new Error('serve not running')));
            return;
        }
        this._serve.accountAction(request, {actionToken}, (_result, error) => {
            if (error)
                fail(actionErrorText(error, token));
            else
                done();
        });
    }

    _showAddKeyDialog(action) {
        const name = this._displayName(action.provider);
        return this._openAccountDialog({
            title: `Add ${name} account`,
            description: `UsageBar saves the key in its config file and sends it only to ${name}.` +
                (action.replacesCurrent ? ` ${REPLACES_CURRENT_NOTE}` : ''),
            provider: action.provider,
            fields: [
                {name: 'label', hint: 'Label, for example Work'},
                {name: 'token', hint: action.placeholder ?? 'API key', secret: true},
            ],
            confirmLabel: 'Add account',
            submit: ({fields, fail, done}) => {
                const problem = keyFormError(fields);
                if (problem) {
                    fail(problem);
                    return;
                }
                this._sendAccountRequest(
                    addKeyRequest({provider: action.provider, label: fields.label, token: fields.token}),
                    {fail, done, token: fields.token});
            },
        });
    }

    _showRenameAccountDialog(provider, account) {
        const name = this._displayName(provider);
        return this._openAccountDialog({
            title: `Rename ${name} account`,
            description: this._accountCards?.get(provider)?.multi
                ? 'The new label shows on this account’s row.'
                : `The label shows once ${name} has more than one account.`,
            fields: [{name: 'label', text: account.label ?? '', hint: 'Label'}],
            confirmLabel: 'Rename',
            provider,
            submit: ({fields, fail, done}) => {
                const problem = renameFormError(fields);
                if (problem) {
                    fail(problem);
                    return;
                }
                this._sendAccountRequest(
                    renameRequest({provider, accountId: account.id, label: fields.label}), {fail, done});
            },
        });
    }

    _showRemoveAccountDialog(provider, account) {
        const name = this._displayName(provider);
        const sole = !this._accountCards?.get(provider)?.multi;
        return this._openAccountDialog({
            title: `Remove ${account.label ?? 'this account'}?`,
            description: `UsageBar deletes this ${name} key from its config file and stops showing the ` +
                'account. The key itself stays valid with the provider.',
            confirmLabel: 'Remove',
            destructive: true,
            provider,
            submit: ({fail, done}) => {
                this._sendAccountRequest(removeRequest({provider, accountId: account.id}), {
                    fail,
                    done: () => {
                        // Never let a later provider error bring it back.
                        this._usageRows = forgetAccount(this._usageRows, provider, account.id, {sole});
                        if (this._fetchInFlight)
                            this._removedAccounts.push({provider, id: account.id, sole});
                        this._accountLists.delete(provider);
                        done();
                    },
                });
            },
        });
    }

    _compactDisplayItems(row) {
        const items = [];
        for (const {w, slot} of windowsOf(row)) {
            if (DISPLAY.hiddenWindows.has(barKey(row.provider, {slot})))
                continue;
            items.push({
                label: compactWindowLabel(windowLabel(w.windowMinutes, slot)),
                w,
            });
        }

        const extras = extraWindowsOf(row);
        if (row.provider === 'antigravity') {
            const useGemini = DISPLAY.antigravityOverviewGemini !== false;
            for (const x of extras) {
                if (DISPLAY.hiddenWindows.has(barKey(row.provider, {extra: x})))
                    continue;
                const isGemini = x.id.includes('gemini');
                if ((useGemini && isGemini) || (!useGemini && !isGemini))
                    items.push({label: compactWindowLabel(x.title ?? x.id), w: x.window});
            }
        } else if (row.provider === 'codex') {
            const has5h = items.some(it => it.label === '5h');
            for (const x of extras) {
                if (DISPLAY.hiddenWindows.has(barKey(row.provider, {extra: x})))
                    continue;
                const label = compactWindowLabel(x.title ?? x.id);
                if (!has5h && label === '5h')
                    items.unshift({label, w: x.window});
                else if (DISPLAY.showExtras)
                    items.push({label, w: x.window});
            }
        } else if (row.provider === 'claude') {
            for (const x of extras) {
                if (DISPLAY.hiddenWindows.has(barKey(row.provider, {extra: x})))
                    continue;
                const isRoutine = x.id === 'claude-routines' ||
                    (x.id && x.id.includes('routine')) ||
                    (x.title && x.title.toLowerCase().includes('routine'));
                if (isRoutine)
                    continue;
                const label = compactWindowLabel(x.title ?? x.id);
                if (label === 'Fable' || DISPLAY.showExtras)
                    items.push({label, w: x.window});
            }
        } else if (DISPLAY.showExtras) {
            for (const x of extras) {
                if (DISPLAY.hiddenWindows.has(barKey(row.provider, {extra: x})))
                    continue;
                items.push({label: compactWindowLabel(x.title ?? x.id), w: x.window});
            }
        }

        const displayItems = [];
        const seenLabels = new Set();
        for (const item of items) {
            if (!seenLabels.has(item.label)) {
                seenLabels.add(item.label);
                displayItems.push(item);
                if (displayItems.length >= 4)
                    break;
            }
        }
        if (displayItems.length < 4) {
            for (const item of items) {
                if (!displayItems.includes(item)) {
                    displayItems.push(item);
                    if (displayItems.length >= 4)
                        break;
                }
            }
        }
        displayItems.extraCount = items.length - displayItems.length;
        return displayItems;
    }

    _compactRowStructureKey(row) {
        return JSON.stringify({
            provider: row.provider,
            error: !!row.error,
            subtitle: !!(row.error || (!this._accountCards?.get(row.provider)?.multi && firstResetText(row))),
            lines: this._compactLines(row).map(line => {
                const items = this._compactDisplayItems(line.row);
                const empty = items.length || items.extraCount ? null
                    : describeIssue(line.row, line.row.provider)?.label ?? '';
                const reset = !!(line.dot && (items.length || items.extraCount) && shortResetText(line.row));
                return [line.dot, items.map(item => item.label), items.extraCount, empty, reset];
            }),
        });
    }

    // The overview row's metrics lines: the row's own, or on a multi-account
    // card one per Provider Account (the popover's row standing in for the
    // primary account), each with its account's dot color: the color of the
    // account's first tag on the panel chip (panelmetrics.js), else its
    // default color.
    _compactLines(row) {
        const card = this._accountCards?.get(row.provider);
        if (!card?.multi)
            return [{row, dot: null}];
        return card.accounts.map(account => {
            const tagged = DISPLAY.panelMetrics.find(metric =>
                metric.p === row.provider && metric.a === (account.id ?? '') && metric.on && metric.letter) ??
                DISPLAY.panelMetrics.find(metric => metric.p === row.provider && metric.a === (account.id ?? ''));
            return {
                row: account.row === card.row ? row : account.row,
                dot: colorHex(tagged?.color ?? defaultColor(account.ordinal ?? 1)),
            };
        });
    }

    // One metrics line: [dot] label, mini bar, percent per window, then "+N".
    // A line without bars is left out (the subtitle says what's wrong), except
    // an account's line, which says it has no usage. An account's line ends
    // with that account's own reset, since accounts reset at different times.
    _buildCompactMetricsLine(line) {
        const built = {box: null, refs: [], extraLabel: null, resetLabel: null};
        const items = this._compactDisplayItems(line.row);
        if (!items.length && !items.extraCount && !line.dot)
            return built;
        const box = new St.BoxLayout({
            style_class: 'usagebar-compact-metrics',
            x_expand: true,
        });
        built.box = box;
        if (line.dot)
            box.add_child(roundDot({color: line.dot, size: 7, styleClass: 'usagebar-compact-account-dot'}));
        if (!items.length && !items.extraCount) {
            const issue = describeIssue(line.row, line.row.provider);
            box.add_child(new St.Label({
                text: issue?.label ?? T.unavailable,
                style_class: 'usagebar-dim usagebar-compact-metric-label',
                y_align: Clutter.ActorAlign.CENTER,
            }));
            return built;
        }
        for (const item of items) {
            const metricItem = new St.BoxLayout({
                style_class: 'usagebar-compact-metric-item',
                y_align: Clutter.ActorAlign.CENTER,
            });
            metricItem.add_child(new St.Label({
                text: item.label,
                style_class: 'usagebar-dim usagebar-compact-metric-label',
                y_align: Clutter.ActorAlign.CENTER,
            }));
            const track = new St.Widget({
                style_class: 'usagebar-track usagebar-compact-track',
                width: COMPACT_TRACK_WIDTH,
                height: 4,
                y_align: Clutter.ActorAlign.CENTER,
            });
            const fill = new St.Widget({y_align: Clutter.ActorAlign.CENTER});
            track.add_child(fill);
            metricItem.add_child(track);
            const percentLabel = new St.Label({y_align: Clutter.ActorAlign.CENTER});
            metricItem.add_child(percentLabel);
            built.refs.push({fill, track, percentLabel});
            box.add_child(metricItem);
        }
        if (items.extraCount > 0) {
            built.extraLabel = new St.Label({
                style_class: 'usagebar-dim usagebar-compact-metric-label',
                y_align: Clutter.ActorAlign.CENTER,
            });
            box.add_child(built.extraLabel);
        }
        if (line.dot && shortResetText(line.row)) {
            built.resetLabel = new St.Label({
                style_class: 'usagebar-dim usagebar-compact-metric-label usagebar-compact-line-reset',
                x_expand: true,
                x_align: Clutter.ActorAlign.END,
                y_align: Clutter.ActorAlign.CENTER,
            });
            box.add_child(built.resetLabel);
        }
        this._updateCompactMetricsLine(built, line);
        return built;
    }

    _updateCompactMetricsLine(built, line) {
        if (!built)
            return;
        const items = this._compactDisplayItems(line.row);
        built.refs.forEach((ref, i) => {
            const item = items[i];
            if (!item)
                return;
            const known = item.w.usedPercent !== null && item.w.usedPercent !== undefined;
            const used = known ? Math.max(0, Math.min(100, Math.round(item.w.usedPercent))) : 0;
            const dispPercent = DISPLAY.barsShowUsed ? used : (100 - used);
            const sev = severity(used, line.row.stale || !known);
            ref.percentLabel.text = known ? `${dispPercent}%` : T.unavailable;
            ref.percentLabel.style_class = `usagebar-compact-metric-val usagebar-fg-${sev}`;
            ref.fill.style_class = `usagebar-fill usagebar-bg-${sev}`;
            ref.fill.set_size((known && used > 0)
                ? Math.max(2, Math.round(COMPACT_TRACK_WIDTH * used / 100)) : 0, 4);
        });
        if (built.extraLabel)
            built.extraLabel.text = `+${items.extraCount}`;
        if (built.resetLabel)
            built.resetLabel.text = shortResetText(line.row);
    }

    // Plan tag text for a row's name ('' for none), shared by the compact
    // list and the provider detail header.
    // Small status dot: green for active, amber for stale or retired,
    // grey for anything else (idle).
    _statusDot(state) {
        return roundDot({size: 6, styleClass: `usagebar-status-dot usagebar-status-${state}`});
    }

        _planLabel(row) {
        return planLabel(row, this._displayName(row.provider), PROVIDER_META[row.provider]?.planLabels);
    }

    _compactSubtitleClass(issue) {
        if (!issue)
            return 'usagebar-dim usagebar-compact-subtitle';
        return `usagebar-compact-subtitle usagebar-issue-text-${issue.tone}`;
    }

    _buildCompactRow(row) {
        const rowBox = new St.BoxLayout({
            vertical: true,
            style_class: 'usagebar-compact-row',
            x_expand: true,
            reactive: true,
            track_hover: true,
        });
        const state = {
            rowBox,
            provider: row.provider,
            structureKey: this._compactRowStructureKey(row),
            titleLabel: null,
            planLabel: null,
            subtitleLabel: null,
            lines: [],
            contentBtn: null,
            separator: null,
        };

        const mainRow = new St.BoxLayout({
            style_class: 'usagebar-compact-inner',
            x_expand: true,
            y_align: Clutter.ActorAlign.CENTER,
        });

        // 1. Clickable content area: brand icon + body (title, subtitle, metrics)
        const contentBtn = new St.Button({
            style_class: 'usagebar-compact-content-btn',
            x_expand: true,
            reactive: true,
            can_focus: true,
        });
        contentBtn.connect('clicked', () => {
            this._selectedProvider = state.provider;
            this._render();
        });
        state.contentBtn = contentBtn;

        const contentBox = new St.BoxLayout({
            x_expand: true,
            y_align: Clutter.ActorAlign.CENTER,
            style_class: 'usagebar-compact-content-box',
        });

        // Brand icon
        const icon = this._providerIcon(row.provider, 20);
        if (icon) {
            contentBox.add_child(new St.Bin({
                style_class: 'usagebar-compact-icon-wrap',
                y_align: Clutter.ActorAlign.CENTER,
                child: icon,
            }));
        }

        // Body: Top line (Title + Subtitle), Bottom line (Metrics)
        const body = new St.BoxLayout({
            vertical: true,
            style_class: 'usagebar-compact-body',
            x_expand: true,
        });

        const head = new St.BoxLayout({x_expand: true, style_class: 'usagebar-compact-head'});
        state.titleLabel = new St.Label({
            text: this._displayName(row.provider),
            style_class: 'usagebar-compact-title',
            y_align: Clutter.ActorAlign.CENTER,
        });
        head.add_child(state.titleLabel);
        // Always built so an in-place update can show or hide it.
        const plan = this._planLabel(row);
        state.planLabel = new St.Label({
            text: plan,
            style_class: 'usagebar-plan-tag',
            y_align: Clutter.ActorAlign.CENTER,
            visible: !!plan,
        });
        head.add_child(state.planLabel);

        let subtitle = '';
        const issue = describeIssue(row, row.provider);
        // Rows waiting on the user fade back so the banner leads.
        rowBox.opacity = issue?.group === 'action' ? 150 : 255;
        // A multi-account card's accounts reset at different times, so each
        // account line carries its own reset instead of the header.
        const multi = !!this._accountCards?.get(row.provider)?.multi;
        if (issue)
            subtitle = issue.label;
        else if (!multi)
            subtitle = firstResetText(row);
        if (subtitle) {
            state.subtitleLabel = new St.Label({
                text: subtitle,
                style_class: this._compactSubtitleClass(issue),
                y_align: Clutter.ActorAlign.CENTER,
            });
            head.add_child(state.subtitleLabel);
        }
        body.add_child(head);

        // Bottom lines: metrics, one line per Provider Account on a
        // multi-account card, each led by that account's dot.
        state.lines = this._compactLines(row).map(line => {
            const built = this._buildCompactMetricsLine(line);
            if (built.box)
                body.add_child(built.box);
            return built;
        });
        contentBox.add_child(body);
        contentBtn.set_child(contentBox);
        mainRow.add_child(contentBtn);
        rowBox.add_child(mainRow);

        state.update = next => {
            state.provider = next.provider;
            state.titleLabel.text = this._displayName(next.provider);
            const nextPlan = this._planLabel(next);
            state.planLabel.text = nextPlan;
            state.planLabel.visible = !!nextPlan;
            if (state.subtitleLabel) {
                let nextSubtitle = '';
                const nextIssue = describeIssue(next, next.provider);
                rowBox.opacity = nextIssue?.group === 'action' ? 150 : 255;
                state.subtitleLabel.style_class = this._compactSubtitleClass(nextIssue);
                if (nextIssue)
                    nextSubtitle = nextIssue.label;
                else if (!this._accountCards?.get(next.provider)?.multi)
                    nextSubtitle = firstResetText(next);
                state.subtitleLabel.text = nextSubtitle;
            }
            this._compactLines(next).forEach((line, index) =>
                this._updateCompactMetricsLine(state.lines[index], line));
        };
        rowBox._usagebarRowState = state;

        return rowBox;
    }
}
