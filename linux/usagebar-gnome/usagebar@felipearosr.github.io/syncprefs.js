// Machine Sync page of the preferences: how its actions become `codexbar
// sync …` invocations, and how their JSON answers and errors become plain
// language. Dependency-free so the Node tests can exercise it without GJS.
//
// The Pairing Link is the Sync Group's key. It reaches the CLI on stdin, never
// in argv, and nothing here returns it inside an error or status string. An
// Enrollment Token goes on stdin too, inside an Enrollment Link, unless the
// link can't carry it or the CLI is too old to read one.

import {FEATURES, featureState, isUnknownCommand, needsCliNote, reportStates} from './clicompat.js';
import {jsonIn} from './clirunner.js';
import {machineColor} from './machinesync.js';

// The CLI prints only JSON on stdout with this flag, errors included.
const JSON_FLAG = '--json-only';

// ---------- invocations ----------

export function settingsArgs({timeZone, startHour} = {}) {
    const args = ['sync', 'settings'];
    if (timeZone !== undefined)
        args.push('--timezone', timeZone ?? 'system');
    if (startHour !== undefined)
        args.push('--day-start', String(startHour));
    return [...args, JSON_FLAG];
}

export function infoArgs(server) {
    return ['sync', 'info', '--server', server.trim(), JSON_FLAG];
}

// The server and token as flags: without a token, or when `createLinkArgs`
// can't be used. The token is in argv here, so prefer `runCreate`.
export function createArgs({server, token = '', name = '', replace = false, allowCleartext = false}) {
    const args = ['sync', 'create', '--server', server.trim()];
    if (token.trim())
        args.push('--token', token.trim());
    if (name.trim())
        args.push('--name', name.trim());
    if (replace)
        args.push('--replace');
    if (allowCleartext)
        args.push('--yes');
    return [...args, JSON_FLAG];
}

// `-` makes the CLI read an Enrollment Link from stdin.
export function createLinkArgs({name = '', replace = false, allowCleartext = false} = {}) {
    const args = ['sync', 'create', '-'];
    if (name.trim())
        args.push('--name', name.trim());
    if (replace)
        args.push('--replace');
    if (allowCleartext)
        args.push('--yes');
    return [...args, JSON_FLAG];
}

// A CLI from before Enrollment Links refuses the `-` while parsing its
// arguments, before any request, so the token is still unused.
export function refusedLinkArgument(result) {
    return !result.ok && !result.reason && /unexpected argument/i.test(result.message ?? '');
}

// Creates the Sync Group with `run(args, stdin)`. The token is single-use:
// only `refusedLinkArgument` allows a second try, with the flags. With
// `replace` there is none: a CLI that can't read a link can't replace either,
// and the token would end up in argv for nothing.
export async function runCreate(run, options) {
    const link = enrollmentLink(options);
    if (options.replace) {
        const result = link
            ? await run(createLinkArgs(options), pairStdin(link))
            : await run(createArgs(options), null);
        const refused = !result.ok && !result.reason &&
            /unknown option|unexpected argument/i.test(result.message ?? '');
        return refused ? {ok: false, reason: 'replace_unsupported', message: ''} : result;
    }
    if (link) {
        const result = await run(createLinkArgs(options), pairStdin(link));
        if (!refusedLinkArgument(result))
            return result;
    }
    return run(createArgs(options), null);
}

// `-` makes the CLI read the link from stdin: pass `pairStdin(link)` there.
export function pairArgs({name = '', allowCleartext = false} = {}) {
    const args = ['sync', 'pair', '-'];
    if (name.trim())
        args.push('--name', name.trim());
    if (allowCleartext)
        args.push('--yes');
    return [...args, JSON_FLAG];
}

// Host of a `codexbar-sync+http://` link, for the plain-http warning; null
// for https links and anything unparseable.
export function cleartextHost(link) {
    const match = /^codexbar-sync\+http:\/\/(\[[^\]]*\]|[^/:#?]+)/i.exec(String(link ?? '').trim());
    return match ? match[1] : null;
}

export function pairStdin(link) {
    return `${link.trim()}\n`;
}

export function linkArgs() {
    return ['sync', 'link', JSON_FLAG];
}

export function renameArgs(name) {
    return ['sync', 'rename', name.trim(), JSON_FLAG];
}

// Machine IDs, not display names: two Machines may share a name.
export function retireArgs(machineId) {
    return ['sync', 'retire', machineId, JSON_FLAG];
}

// Only after the user confirmed in a dialog, hence --yes.
export function forgetArgs(machineId) {
    return ['sync', 'forget', machineId, '--yes', JSON_FLAG];
}

export function leaveArgs() {
    return ['sync', 'leave', '--yes', JSON_FLAG];
}

export function pushArgs() {
    return ['sync', 'push', JSON_FLAG];
}

export function statusArgs() {
    return ['sync', 'status', JSON_FLAG];
}

// ---------- Enrollment Links (docs/machine-sync-protocol.md §2.1) ----------

// The `https://` or `http://` server URL without trailing slashes, or null.
// Same address rules as the CLI's link parser.
function serverURL(transport, address) {
    const match = /^(\[[0-9a-f:.]+\]|[a-z0-9.-]+)(?::(\d{1,5}))?(\/[^?]*)?$/i.exec(address);
    if (!match)
        return null;
    const [, host, rawPort, path = ''] = match;
    const port = rawPort === undefined ? null : Number(rawPort);
    if (port !== null && (port < 1 || port > 65535))
        return null;
    return `${transport}://${host}${port === null ? '' : `:${port}`}${path.replace(/\/+$/, '')}`;
}

// Text pasted into the server field: null when it isn't a Machine Sync link
// (treat it as a server URL), {server, token} for an Enrollment Link, else
// {reason}. Anything with a Machine Sync scheme in it gets a non-null answer,
// even when malformed, quoted or inside a pasted command: it may hold a Sync
// Group's key.
export function parseEnrollmentLink(text) {
    const link = String(text ?? '').trim();
    const scheme = /(codexbar-sync[a-z0-9+.-]*):(\/\/)?/i.exec(link);
    if (!scheme)
        return null;
    const transport = {
        'codexbar-sync-enroll': 'https',
        'codexbar-sync-enroll+http': 'http',
        'codexbar-sync': 'pairing',
        'codexbar-sync+http': 'pairing',
    }[scheme[1].toLowerCase()];
    if (!transport || !scheme[2])
        return {reason: 'invalid_enrollment_link'};
    if (transport === 'pairing')
        return {reason: 'is_pairing_link'};
    if (scheme.index > 0)
        return {reason: 'invalid_enrollment_link'};

    const rest = link.slice(scheme[0].length);
    const hash = rest.indexOf('#');
    const server = serverURL(transport, hash < 0 ? rest : rest.slice(0, hash));
    if (!server)
        return {reason: 'invalid_address'};
    const token = hash < 0 ? '' : rest.slice(hash + 1);
    if (!/^[A-Za-z0-9\-._~+/=]+$/.test(token))
        return {reason: 'invalid_enrollment_link'};
    return {server, token};
}

// An Enrollment Link clicked in a browser: {server, token} or {reason}. Unlike
// pasted text, it can't be a plain server URL, and there is no address the
// user could correct.
export function openedEnrollmentLink(text) {
    const link = parseEnrollmentLink(text);
    return !link || link.reason === 'invalid_address' ? {reason: 'invalid_enrollment_link'} : link;
}

// The Enrollment Link for a server URL and token, or null when there is no
// token or the link wouldn't parse back to it.
export function enrollmentLink({server, token = ''}) {
    const wanted = token.trim();
    const match = /^http(s)?:\/\/(.*)$/i.exec(server.trim());
    if (!wanted || !match)
        return null;
    const link = `codexbar-sync-enroll${match[1] ? '' : '+http'}://${match[2]}#${wanted}`;
    return parseEnrollmentLink(link).token === wanted ? link : null;
}

// ---------- answers ----------

const LINK_PATTERN = /codexbar-sync([a-z0-9+.-]*):\/\/\S+/gi;

// Belt and braces for anything shown or logged: the CLI never puts the link
// in an error, but a server message or a future change could. Covers Pairing
// Links and Enrollment Links.
export function redactPairingLinks(text) {
    return String(text ?? '').replace(LINK_PATTERN, (_link, suffix) =>
        /^-enroll/i.test(suffix) ? '[Enrollment Link]' : '[Pairing Link]');
}

// The reason given for a CLI that has no `codexbar sync` at all (upstream's),
// known from its capability report or, without one, from its "Unknown command"
// error. Settings shows the needs-the-UsageBar-CLI note for it.
export const CLI_WITHOUT_SYNC = 'cli_without_sync';

// A finished `codexbar sync … --json-only` run → {ok, data} or
// {ok: false, reason, message}. Failures print
// [{"provider":"cli","error":{"message","reason",…}}] on stdout; stderr is
// only read to recognise a CLI that has neither the `sync` command nor a
// capability report.
export function parseResult({success, stdout = '', stderr = ''}) {
    const data = jsonIn(stdout);
    const error = Array.isArray(data) ? data.find(entry => entry?.error)?.error : null;
    if (success && data && typeof data === 'object' && !error)
        return {ok: true, data};
    if (isUnknownCommand(error?.message) || (!error && isUnknownCommand(stderr)))
        return {ok: false, reason: CLI_WITHOUT_SYNC, message: ''};
    return {
        ok: false,
        reason: error?.reason ?? null,
        message: redactPairingLinks(error?.message ?? ''),
    };
}

// ---------- verbs for clirunner.js ----------

// How long a read may take, or null for a command that changes something.
function readTimeoutSecs([, command, ...flags]) {
    switch (command) {
    case 'info':
    case 'link':
        return 60;
    case 'status':
        return 120;
    case 'settings':
        return flags.includes('--timezone') || flags.includes('--day-start') ? null : 60;
    default:
        return null;
    }
}

// A runner verb for any of the args builders above. It resolves with
// parseResult's shape, also when the CLI couldn't be run at all.
export function syncVerb(args, stdin = null) {
    const timeoutSecs = readTimeoutSecs(args);
    return {
        args,
        stdin,
        // Writes get no timeout: killing `sync create` after the server
        // accepted it would lose the only copy of the group's key.
        timeoutSecs,
        write: timeoutSecs === null,
        parse: ({ok, stdout, stderr, failure, message}) => failure
            ? {ok: false, reason: null, message}
            : parseResult({success: ok, stdout, stderr}),
    };
}

// ---------- capabilities ----------

// This Machine's sync settings in parseResult's shape. `report` is the CLI's
// capability report (clicompat.js), or null when it sent none.
export async function readSyncSettings(runner, report) {
    if (report && featureState('machineSync', {report}).state !== 'available')
        return {ok: false, reason: CLI_WITHOUT_SYNC, message: ''};
    // The fallback for CLIs that predate the report: one without `sync` answers
    // "Unknown command", which parseResult turns into CLI_WITHOUT_SYNC.
    return runner.run(syncVerb(settingsArgs()));
}

// Feature states for clicompat.js's supportSummary, from cli.js's readCliInfo.
// Without a report only Machine Sync can be asked about. Every other feature is
// newer than the report, so a CLI that answered without one lacks them all.
export async function readFeatureStates(runner, {report, answered}) {
    if (report)
        return reportStates(report);
    const result = await readSyncSettings(runner, null);
    const probe = result.ok ? true : result.reason === CLI_WITHOUT_SYNC ? false : null;
    const states = {};
    for (const feature of Object.keys(FEATURES)) {
        states[feature] = featureState(feature, {
            probe: feature === 'machineSync' ? probe : probe !== null && answered ? false : null,
        });
    }
    return states;
}

// ---------- plain language ----------

const REASONS = {
    enrollment_required: 'This Sync Server only creates Sync Groups with an Enrollment Token. ' +
        'Enter the token you got from its operator.',
    enrollment_invalid: 'The Sync Server didn’t accept this Enrollment Token. ' +
        'Check that you copied all of it and that it is for this server.',
    enrollment_used: 'This Enrollment Token has already created a Sync Group. Each token ' +
        'creates one group. To add this Machine to it, join with that group’s Pairing Link.',
    enrollment_expired: 'The Enrollment Token or this Sync Group has expired. The server no ' +
        'longer accepts new Spend, but it can still be read for a while. Ask the server’s ' +
        'operator to renew it, or move to another server.',
    machine_limit: 'This Sync Group already has as many Machines as its server allows. Forget ' +
        'a Machine you no longer use (retired Machines still count), or ask the server’s ' +
        'operator for a higher limit.',
    group_not_found: 'The Sync Server doesn’t know this Sync Group, or the Pairing Link’s key ' +
        'is wrong. Copy the whole link again from a Machine that is already in the group.',
    unsupported_server: 'This server doesn’t speak Machine Sync protocol v1. Check the address.',
    network: 'Couldn’t reach the Sync Server. Check the address and your connection.',
    rate_limited: 'The Sync Server is busy right now. Try again in a minute.',
    invalid_address: 'That isn’t a Sync Server address. Enter the full URL, starting with ' +
        'https:// (or http:// for a server on your own network).',
    invalid_key: 'This Pairing Link is incomplete. Copy the whole link, including the part after “#”.',
    is_pairing_link: 'This is a Pairing Link. It joins a Sync Group that already exists. Use ' +
        '“Join a Sync Group” below, or paste an Enrollment Link to create a new group.',
    invalid_enrollment_link: 'This Enrollment Link is incomplete or damaged. Copy the whole ' +
        'link again, including the part after “#”.',
    already_paired: 'This Machine is already in a Sync Group. Leave it before creating or ' +
        'joining another.',
    replace_unsupported: 'This UsageBar CLI is too old to replace a Sync Group. Update the ' +
        'UsageBar CLI, or leave the current Sync Group first.',
    not_paired: 'This Machine isn’t in a Sync Group.',
    push_in_progress: 'A push is running right now. Try again in a moment.',
    is_this_machine: 'That is this Machine. To take it out of the group, use Leave Sync Group.',
    retired_conflict: 'Other Machines kept changing the retired list at the same time. Try again.',
    invalid_reporting_day: 'That timezone isn’t known on this system.',
    cleartext_not_confirmed: 'Plain http:// needs your confirmation.',
};

// The sentence shown for a failed action. Unknown reasons fall back to the
// CLI's own message, which is already written for people.
export function friendlyError({reason, message} = {}) {
    if (reason === CLI_WITHOUT_SYNC)
        return needsCliNote('machineSync').body;
    if (reason && REASONS[reason])
        return REASONS[reason];
    if (reason && /^http_5\d\d$/.test(reason))
        return 'The Sync Server had a problem. Try again later.';
    const text = redactPairingLinks(message).trim();
    return text || 'Something went wrong. Try again.';
}

export function cleartextWarning(host) {
    return `http:// sends this Sync Group’s credential to ${host} unencrypted. Spend stays ` +
        'end-to-end encrypted, but anyone on the network path could change it. Continue only ' +
        `if ${host} is on a private network you trust.`;
}

export const RECOVERY_GUIDANCE =
    'This Pairing Link is the Sync Group’s key and its only recovery key. Store it somewhere ' +
    'safe, such as a password manager. Anyone who has it can read and change the Spend of ' +
    'every Machine in the group, so share it only with your own Machines.';

export const LEAVE_WARNING =
    'This Machine stops syncing and forgets the Pairing Link. Its Spend stays on the Sync ' +
    'Server. To rejoin later you need the Pairing Link from another Machine or your notes.';

export function replaceWarning(currentServer, newServer) {
    return `This Machine already belongs to a Sync Group on ${currentServer}. Continuing ` +
        `replaces it with a new Sync Group on ${newServer}. This Machine then stops sharing ` +
        'Spend with the other Machines of the old group, and its Spend already there stays on ' +
        'that server. Save the current Pairing Link first: it is the only way back.';
}

export function forgetWarning(label) {
    return `This deletes all of ${label}’s Spend from the Sync Server, for every Machine in ` +
        'the group. It can’t be undone. If it is only gone for now, retire it instead.';
}

// ---------- create form ----------

// §6.2: the token field appears only when the server asks for one.
export function tokenField(info) {
    const enrollment = info?.enrollment;
    if (enrollment === 'required')
        return {visible: true, required: true};
    if (enrollment === 'optional')
        return {visible: true, required: false};
    return {visible: false, required: false};
}

// One line under the server field once `sync info` answered. `operator` is
// the server's own text, shown as-is.
export function serverSummary(info) {
    if (!info)
        return '';
    if (!info.supported)
        return 'This server doesn’t speak Machine Sync protocol v1';
    const parts = [];
    if (info.operator)
        parts.push(info.operator);
    parts.push({
        required: 'Enrollment Token required',
        optional: 'Enrollment Token optional',
    }[info.enrollment] ?? 'No Enrollment Token needed');
    if (info.retentionDays)
        parts.push(`keeps ${info.retentionDays} days`);
    return parts.join(' · ');
}

export function canCreate({info, token = ''}) {
    if (!info?.supported)
        return false;
    return !tokenField(info).required || token.trim().length > 0;
}

// ---------- results ----------

export function createdText(data) {
    const lines = [`Created a Sync Group on ${data.server}.`];
    if (data.pushError)
        lines.push(`The first push failed and will be retried: ${friendlyError({reason: data.pushErrorReason, message: data.pushError})}`);
    return lines.join('\n');
}

export function pairedText(data) {
    if (data.pushError)
        return `Joined. The backfill failed and will be retried: ${friendlyError({reason: data.pushErrorReason, message: data.pushError})}`;
    const days = data.backfilledDays ?? 0;
    return `Joined. Backfilled ${days} ${days === 1 ? 'day' : 'days'} of Spend.`;
}

export function pushText(data) {
    switch (data?.status) {
    case 'pushed':
        return data.uploaded?.length ? 'Synced.' : 'Up to date.';
    case 'locked':
        return 'A push is already running.';
    case 'backing_off':
        return 'Waiting after a sync error before trying again.';
    default:
        return 'Synced.';
    }
}

// ---------- Reporting Day ----------

export function hourLabels() {
    return Array.from({length: 24}, (_, h) => `${String(h).padStart(2, '0')}:00`);
}

// zone1970.tab rows are "CC<TAB>coords<TAB>Zone[<TAB>comments]". Returns the
// sorted zone names plus UTC; the saved zone is kept even when the table
// lacks it.
export function timeZoneChoices(zoneTab, saved = null) {
    const zones = new Set(['UTC']);
    for (const line of String(zoneTab ?? '').split('\n')) {
        if (!line || line.startsWith('#'))
            continue;
        const zone = line.split('\t')[2];
        if (zone)
            zones.add(zone.trim());
    }
    if (saved)
        zones.add(saved);
    return [...zones].sort();
}

export function reportingDaySummary(reportingDay) {
    if (!reportingDay)
        return '';
    const zone = reportingDay.timeZone ?? `system timezone (${reportingDay.effectiveTimeZone})`;
    return `Days start at ${hourLabels()[reportingDay.startHour] ?? '00:00'}, ${zone}`;
}

// ---------- other Machines ----------

// What to say when `sync status` answered from its last good read because the
// Sync Server couldn't be read, or null when the answer is fresh.
export function staleStatusNote(status) {
    if (!status?.error)
        return null;
    return {
        title: 'Showing the last synced Machines',
        subtitle: friendlyError({reason: status.reason, message: status.error}),
    };
}

// Rows for the Machine Colors group: every Machine, this one included, in
// status order with the color the Machines tab gives it.
export function colorMachines(status, overrides = {}) {
    return (status?.machines ?? []).map((machine, index) => {
        const name = machine.displayName || machine.machineId;
        return {
            machineId: machine.machineId,
            label: machine.isThisMachine ? `${name} (this Machine)` : name,
            color: machineColor(index, machine.machineId, overrides),
            custom: machine.machineId in overrides,
        };
    });
}

// Rows for retire / forget: every Machine but this one, from a `sync status`
// payload.
export function otherMachines(status) {
    return (status?.machines ?? [])
        .map((machine, index) => ({machine, index}))
        .filter(({machine}) => !machine.isThisMachine)
        .map(({machine, index}) => ({
            // Place in the status list, which picks the default color.
            index,
            machineId: machine.machineId,
            label: machine.displayName || machine.machineId,
            retired: !!machine.retired,
            active: !!machine.active,
        }))
        .sort((a, b) => a.label.localeCompare(b.label));
}
