// When a Sync Group ends: the notice shown during its last week and the two
// notifications before it. Dependency-free so the Node tests can exercise it
// without GJS.

const DAY_MS = 24 * 3600 * 1000;
export const EXPIRY_NOTICE_DAYS = 7;
// The Sync Server keeps an expired Sync Group readable for at least this long.
export const EXPIRY_READ_ONLY_DAYS = 30;
// Days left that each send one notification, soonest first.
const NOTIFY_DAYS = [1, 3];

// Milliseconds since the epoch, or null. The shape is checked because
// Date.parse alone also accepts strings like "sync 5".
function parseInstant(text) {
    if (typeof text !== 'string' || !/^\d{4}-\d{2}-\d{2}T/.test(text))
        return null;
    const at = Date.parse(text);
    return Number.isFinite(at) ? at : null;
}

// Days until `at`, rounded up: 0 or less once it has passed.
function daysLeft(at, now) {
    return Math.ceil((at - now) / DAY_MS);
}

function endsText(days) {
    return `Sync ends in ${days} ${days === 1 ? 'day' : 'days'}`;
}

// The user's local day, with the year only when it isn't this year.
function localDay(at, now) {
    const date = new Date(at);
    const options = {month: 'short', day: 'numeric'};
    if (date.getFullYear() !== new Date(now).getFullYear())
        options.year = 'numeric';
    return date.toLocaleDateString('en-US', options);
}

// One line about a Sync Group that ends within a week or has ended, or null.
// `expiresAt` is the status's ISO 8601 string, absent when it never expires.
export function expiryNotice(expiresAt, now = Date.now()) {
    const at = parseInstant(expiresAt);
    if (at === null)
        return null;
    const days = daysLeft(at, now);
    if (days > EXPIRY_NOTICE_DAYS)
        return null;
    if (days > 0)
        return `${endsText(days)} (${localDay(at, now)})`;
    const readableUntil = at + EXPIRY_READ_ONLY_DAYS * DAY_MS;
    if (now < readableUntil)
        return `Sync has ended, data is read-only until ${localDay(readableUntil, now)}`;
    return 'Sync has ended';
}

// The memo is "<expiry in ms>|<lowest threshold announced>".
function parseMemo(memo) {
    const match = /^(\d+)\|(\d+)$/.exec(memo ?? '');
    const threshold = match ? Number(match[2]) : null;
    return NOTIFY_DAYS.includes(threshold) ? {at: Number(match[1]), threshold} : null;
}

// The notification due now, if any, and the memo to persist so that each
// threshold is announced once per expiry, across restarts.
//   memo          what the last call returned; '' when nothing was sent yet
//   notification  {title, body} or null
export function planExpiryNotification({expiresAt, memo = '', now = Date.now()}) {
    const nothing = {notification: null, memo};
    const at = parseInstant(expiresAt);
    if (at === null)
        return nothing;
    const days = daysLeft(at, now);
    const threshold = NOTIFY_DAYS.find(limit => days <= limit);
    if (days <= 0 || threshold === undefined)
        return nothing;
    const sent = parseMemo(memo);
    // A renewed Sync Group has another expiry, so it starts over.
    if (sent?.at === at && sent.threshold <= threshold)
        return nothing;
    return {
        notification: {
            title: endsText(days),
            body: `This Sync Group expires on ${localDay(at, now)}. After that, its data is read-only.`,
        },
        memo: `${at}|${threshold}`,
    };
}
