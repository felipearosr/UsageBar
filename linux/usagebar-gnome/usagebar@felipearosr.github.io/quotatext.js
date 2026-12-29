// Wording of a quota window: its short label, severity and reset countdown.
// No gi:// imports, so node can test it. The caller passes the language's
// strings, the thresholds and the time (milliseconds since the epoch).

import {overviewResetWindows, resetSecs} from './payload.js';

// The few strings the extension words itself. The pace lines already arrive
// localized from the backend, which follows the system locale; these mirror it
// so a usage foot reads in one language.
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

// The strings for a language code ('es'); English for any not listed.
export function stringsFor(lang) {
    return Object.hasOwn(STRINGS, lang) ? STRINGS[lang] : STRINGS.en;
}

export function humanizeSecs(secs, strings) {
    const {dur} = strings;
    const d = Math.floor(secs / 86400);
    const h = Math.floor((secs % 86400) / 3600);
    const m = Math.floor((secs % 3600) / 60);
    if (d > 0)
        return `${dur.d(d)} ${dur.h(h)}`;
    if (h > 0)
        return `${dur.h(h)} ${dur.m(m)}`;
    if (m > 0)
        return dur.m(m);
    return dur.under;
}

// The color step of a used percent; grey is for stale or unknown numbers.
export function severity(percent, grey, thresholds) {
    if (grey)
        return 'stale';
    if (percent > thresholds.crit)
        return 'crit';
    if (percent > thresholds.warn)
        return 'warn';
    return 'ok';
}

// A window's label cut down to fit beside a mini bar: "Session (5h)" → "5h".
export function compactWindowLabel(label) {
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

// The clock time of a reset, with the weekday when it is a day or more away.
function absoluteTime(w, secs) {
    const opts = {hour: '2-digit', minute: '2-digit'};
    if (secs >= 86400)
        opts.weekday = 'short';
    return new Date(Date.parse(w.resetsAt)).toLocaleString([], opts);
}

// When a window resets, as a sentence ('' when it doesn't say).
export function resetText(w, {now, strings, absoluteResets}) {
    const secs = resetSecs(w, now);
    if (secs === null)
        return w.resetDescription ? strings.resetsDesc(w.resetDescription) : '';
    if (secs <= 0)
        return strings.resetsNow;
    return absoluteResets
        ? strings.resetsAt(absoluteTime(w, secs))
        : strings.resetsIn(humanizeSecs(secs, strings));
}

// The first reset the windows of an All-tab row report, as resetText words it
// ('' for none). `gemini` is the Antigravity model family the row shows.
export function firstResetText(row, {gemini = true, ...options}) {
    for (const w of overviewResetWindows(row, gemini)) {
        const text = resetText(w, options);
        if (text)
            return text;
    }
    return '';
}

// firstResetText without the "Resets" words, for the end of a multi-account
// card's account line: "5d 2h", "Thu 14:00".
export function shortResetText(row, {now, strings, absoluteResets, gemini = true}) {
    for (const w of overviewResetWindows(row, gemini)) {
        const secs = resetSecs(w, now);
        if (secs === null) {
            if (w.resetDescription)
                return w.resetDescription;
            continue;
        }
        if (secs <= 0)
            return strings.resetsNow;
        return absoluteResets ? absoluteTime(w, secs) : humanizeSecs(secs, strings);
    }
    return '';
}
