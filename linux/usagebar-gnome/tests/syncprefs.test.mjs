import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';

import {
    canCreate,
    CLI_WITHOUT_SYNC,
    cleartextHost,
    createArgs,
    createdText,
    createLinkArgs,
    enrollmentLink,
    forgetArgs,
    friendlyError,
    hourLabels,
    infoArgs,
    leaveArgs,
    colorMachines,
    openedEnrollmentLink,
    otherMachines,
    pairArgs,
    pairedText,
    pairStdin,
    parseEnrollmentLink,
    parseResult,
    pushText,
    redactPairingLinks,
    refusedLinkArgument,
    renameArgs,
    replaceWarning,
    reportingDaySummary,
    runCreate,
    serverSummary,
    settingsArgs,
    staleStatusNote,
    timeZoneChoices,
    tokenField,
} from '../usagebar@felipearosr.github.io/syncprefs.js';
import {MACHINE_PALETTE} from '../usagebar@felipearosr.github.io/machinesync.js';
import {needsCliNote} from '../usagebar@felipearosr.github.io/clicompat.js';

const LINK = 'codexbar-sync://sync.example.com/base#AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8';
const HTTP_LINK = 'codexbar-sync+http://nas.lan:8080#AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8';
const TOKEN = 'Fictional-Token_1.a~b+c/d==';
const ENROLL_LINK = `codexbar-sync-enroll://sync.example.com/base#${TOKEN}`;
const EXT = new URL('../usagebar@felipearosr.github.io/', import.meta.url);

function cliError(reason, message) {
    return JSON.stringify([{provider: 'cli', source: 'cli', error: {code: 1, kind: 'runtime', message, reason}}]);
}

// ---------- token field (§6.2) ----------

test('token field appears only when /info says optional or required', () => {
    assert.deepEqual(tokenField({enrollment: 'required'}), {visible: true, required: true});
    assert.deepEqual(tokenField({enrollment: 'optional'}), {visible: true, required: false});
    assert.deepEqual(tokenField({enrollment: 'none'}), {visible: false, required: false});
    // Before the server answered, or for an unknown value: hidden.
    assert.deepEqual(tokenField(null), {visible: false, required: false});
    assert.deepEqual(tokenField({enrollment: 'maybe'}), {visible: false, required: false});
});

test('create waits for a supported server and a token when one is required', () => {
    const required = {supported: true, enrollment: 'required'};
    assert.equal(canCreate({info: null}), false);
    assert.equal(canCreate({info: {supported: false, enrollment: 'none'}}), false);
    assert.equal(canCreate({info: required}), false);
    assert.equal(canCreate({info: required, token: '   '}), false);
    assert.equal(canCreate({info: required, token: 'tok'}), true);
    assert.equal(canCreate({info: {supported: true, enrollment: 'optional'}}), true);
    assert.equal(canCreate({info: {supported: true, enrollment: 'none'}}), true);
});

test('server summary shows the operator as-is and what enrollment needs', () => {
    assert.equal(serverSummary({supported: true, enrollment: 'required', operator: 'Example Sync',
        retentionDays: 400}), 'Example Sync · Enrollment Token required · keeps 400 days');
    assert.equal(serverSummary({supported: true, enrollment: 'none'}), 'No Enrollment Token needed');
    assert.match(serverSummary({supported: false, enrollment: 'none'}), /protocol v1/);
    assert.equal(serverSummary(null), '');
});

// ---------- ADR 0002: no server named, suggested, or preselected ----------

test('the Machine Sync page names, suggests, and preselects no server', () => {
    const page = readFileSync(new URL('syncpage.js', EXT), 'utf8');
    const prefs = readFileSync(new URL('syncprefs.js', EXT), 'utf8');
    for (const source of [page, prefs]) {
        // No hard-coded host of any kind, not even as a placeholder.
        assert.doesNotMatch(source, /https?:\/\/[a-z0-9]/i);
        assert.doesNotMatch(source, /placeholder/i);
    }
    // The server field starts empty, and the page fills it in only from the
    // Enrollment Link the user pasted there or opened from a browser.
    assert.deepEqual(page.match(/serverRow\.text\s*=[^=].*/g),
        ['serverRow.text = link.server;', 'serverRow.text = text;']);
    assert.deepEqual(page.match(/_fillCreateForm\(.*/g), ['_fillCreateForm(text);', '_fillCreateForm(text);']);
    assert.match(page, /const link = parseEnrollmentLink\(serverRow\.text\);/);
    assert.doesNotMatch(page, /serverRow\.set_text|serverRow\.set_property/);
    assert.match(page, /title: 'Sync Server URL or Enrollment Link',/);
    assert.doesNotMatch(page, /Sync Server URL[^']*'[^)]*text:/);
});

// ---------- invocations ----------

test('create passes the token only when given and asks for --yes only when confirmed', () => {
    assert.deepEqual(createArgs({server: ' https://s.test ', token: '', name: ''}),
        ['sync', 'create', '--server', 'https://s.test', '--json-only']);
    assert.deepEqual(createArgs({server: 'http://nas', token: ' t ', name: ' desk ', allowCleartext: true}),
        ['sync', 'create', '--server', 'http://nas', '--token', 't', '--name', 'desk', '--yes', '--json-only']);
    assert.deepEqual(infoArgs(' https://s.test '), ['sync', 'info', '--server', 'https://s.test', '--json-only']);
});

test('the Pairing Link goes on stdin, never in argv', () => {
    const args = pairArgs({name: 'desk'});
    assert.deepEqual(args, ['sync', 'pair', '-', '--name', 'desk', '--json-only']);
    assert.ok(!args.join(' ').includes('codexbar-sync'));
    assert.deepEqual(pairArgs({allowCleartext: true}), ['sync', 'pair', '-', '--yes', '--json-only']);
    assert.equal(pairStdin(`  ${LINK}\n`), `${LINK}\n`);
});

// Runs `runCreate` against canned answers and returns the calls it made.
async function creating(options, ...answers) {
    const calls = [];
    const result = await runCreate(async (args, stdin) => {
        calls.push({args, stdin});
        return answers[calls.length - 1];
    }, options);
    return {calls, result};
}

test('creating with a token sends it on stdin, never in argv', async () => {
    assert.deepEqual(createLinkArgs(), ['sync', 'create', '-', '--json-only']);
    const ok = {ok: true, data: {}};
    const {calls, result} = await creating(
        {server: ' http://nas:8787/ ', token: ` ${TOKEN} `, name: ' desk ', allowCleartext: true}, ok);
    assert.equal(result, ok);
    assert.deepEqual(calls, [{
        args: ['sync', 'create', '-', '--name', 'desk', '--yes', '--json-only'],
        stdin: `codexbar-sync-enroll+http://nas:8787/#${TOKEN}\n`,
    }]);
});

test('creating without a token, or with one no link can carry, uses the flags', async () => {
    const ok = {ok: true, data: {}};
    const plain = await creating({server: 'https://s.test', token: ' '}, ok);
    assert.deepEqual(plain.calls,
        [{args: ['sync', 'create', '--server', 'https://s.test', '--json-only'], stdin: null}]);
    const odd = await creating({server: 'https://s.test', token: 'a%b'}, ok);
    assert.deepEqual(odd.calls, [{
        args: ['sync', 'create', '--server', 'https://s.test', '--token', 'a%b', '--json-only'],
        stdin: null,
    }]);
});

test('only an older CLI refusing the argument gets a second try with the flags', async () => {
    const options = {server: 'https://s.test', token: TOKEN};
    const refused = parseResult({success: false, stdout: cliError(undefined, 'Unexpected argument: -')});
    assert.equal(refusedLinkArgument(refused), true);
    const ok = {ok: true, data: {}};
    const retried = await creating(options, refused, ok);
    assert.equal(retried.result, ok);
    assert.deepEqual(retried.calls.map(call => call.args), [createLinkArgs(options), createArgs(options)]);
    // Never more than once.
    const twice = await creating(options, refused, refused);
    assert.equal(twice.calls.length, 2);

    // The token is single-use: any other failure is final.
    for (const failure of [
        {ok: false, reason: 'network', message: 'offline'},
        {ok: false, reason: 'enrollment_used', message: 'unexpected argument'},
        {ok: false, reason: null, message: ''},
        {ok: false, reason: null, message: 'Something else'},
    ]) {
        const {calls, result} = await creating(options, failure);
        assert.equal(calls.length, 1);
        assert.equal(result, failure);
    }
});

test('replacing the Sync Group adds --replace', () => {
    assert.deepEqual(createArgs({server: 'https://s.test', name: 'desk', replace: true, allowCleartext: true}),
        ['sync', 'create', '--server', 'https://s.test', '--name', 'desk', '--replace', '--yes', '--json-only']);
    assert.deepEqual(createLinkArgs({name: 'desk', replace: true, allowCleartext: true}),
        ['sync', 'create', '-', '--name', 'desk', '--replace', '--yes', '--json-only']);
});

test('a CLI too old to replace gets no second try and never the token in argv', async () => {
    const options = {server: 'https://s.test', token: TOKEN, replace: true};
    for (const message of ['Unexpected argument: -', 'Unknown option --replace']) {
        const refused = parseResult({success: false, stdout: cliError(undefined, message)});
        const {calls, result} = await creating(options, refused);
        assert.deepEqual(calls, [{
            args: ['sync', 'create', '-', '--replace', '--json-only'],
            stdin: `codexbar-sync-enroll://s.test#${TOKEN}\n`,
        }]);
        assert.deepEqual(result, {ok: false, reason: 'replace_unsupported', message: ''});
        const plain = await creating({...options, token: ''}, refused);
        assert.equal(plain.calls.length, 1);
        assert.equal(plain.result.reason, 'replace_unsupported');
    }
    const text = friendlyError({reason: 'replace_unsupported', message: ''});
    assert.match(text, /Update the UsageBar CLI/);
    assert.match(text, /leave the current Sync Group first/);
});

test('replacing passes other answers through and still takes a token no link can carry', async () => {
    const ok = {ok: true, data: {}};
    const odd = await creating({server: 'https://s.test', token: 'a%b', replace: true}, ok);
    assert.equal(odd.result, ok);
    assert.deepEqual(odd.calls, [{
        args: ['sync', 'create', '--server', 'https://s.test', '--token', 'a%b', '--replace', '--json-only'],
        stdin: null,
    }]);
    for (const answer of [
        ok,
        {ok: false, reason: 'enrollment_used', message: 'unexpected argument'},
        {ok: false, reason: null, message: 'Something else'},
    ]) {
        const {calls, result} = await creating({server: 'https://s.test', token: TOKEN, replace: true}, answer);
        assert.equal(calls.length, 1);
        assert.equal(result, answer);
    }
});

test('the replace warning names both servers and the way back', () => {
    const text = replaceWarning('https://old.test', 'https://new.test');
    assert.match(text, /already belongs to a Sync Group on https:\/\/old\.test\./);
    assert.match(text, /new Sync Group on https:\/\/new\.test\./);
    assert.match(text, /Pairing Link first/);
});

test('destructive actions carry --yes because the page asked first', () => {
    assert.deepEqual(forgetArgs('AAAAAAAAAAAAAAAAAAAAAA'),
        ['sync', 'forget', 'AAAAAAAAAAAAAAAAAAAAAA', '--yes', '--json-only']);
    assert.deepEqual(leaveArgs(), ['sync', 'leave', '--yes', '--json-only']);
    assert.deepEqual(renameArgs(' my laptop '), ['sync', 'rename', 'my laptop', '--json-only']);
});

test('reporting day flags: system timezone and hour', () => {
    assert.deepEqual(settingsArgs(), ['sync', 'settings', '--json-only']);
    assert.deepEqual(settingsArgs({timeZone: 'Europe/Berlin', startHour: 4}),
        ['sync', 'settings', '--timezone', 'Europe/Berlin', '--day-start', '4', '--json-only']);
    assert.deepEqual(settingsArgs({timeZone: null, startHour: 0}),
        ['sync', 'settings', '--timezone', 'system', '--day-start', '0', '--json-only']);
});

test('cleartext host comes from http links only', () => {
    assert.equal(cleartextHost(HTTP_LINK), 'nas.lan');
    assert.equal(cleartextHost('codexbar-sync+http://[fd00::1]:80#k'), '[fd00::1]');
    assert.equal(cleartextHost(LINK), null);
    assert.equal(cleartextHost('garbage'), null);
});

// ---------- Enrollment Links ----------

test('parses every Enrollment Link test vector', () => {
    const {enrollmentLinks} = JSON.parse(readFileSync(
        new URL('../../../docs/machine-sync-test-vectors/vectors.json', import.meta.url), 'utf8'));
    for (const {description, link, result} of enrollmentLinks.valid) {
        assert.deepEqual(parseEnrollmentLink(` ${link}\n`),
            {server: result.baseURL, token: result.token}, description);
    }
    const reasons = {
        is_pairing_link: 'is_pairing_link',
        unsupported_scheme: 'invalid_enrollment_link',
        missing_token: 'invalid_enrollment_link',
        invalid_token: 'invalid_enrollment_link',
        missing_host: 'invalid_address',
        invalid_host: 'invalid_address',
        invalid_port: 'invalid_address',
        unexpected_query: 'invalid_address',
    };
    for (const {description, link, error} of enrollmentLinks.invalid) {
        assert.ok(reasons[error], `unknown vector error ${error}`);
        const expected = link.startsWith('https:') ? null : {reason: reasons[error]};
        assert.deepEqual(parseEnrollmentLink(link), expected, description);
    }
});

test('anything with a Machine Sync scheme is never taken for a server URL', () => {
    for (const text of ['codexbar-sync:', 'codexbar-sync:/sync.example.com#key', 'CODEXBAR-SYNC-ENROLL:x',
        'codexbar-sync-other://sync.example.com#key', 'codexbar-sync+https://sync.example.com#key'])
        assert.deepEqual(parseEnrollmentLink(text), {reason: 'invalid_enrollment_link'}, text);
    for (const text of [`'${ENROLL_LINK}'`, `codexbar sync create '${ENROLL_LINK}'`])
        assert.deepEqual(parseEnrollmentLink(text), {reason: 'invalid_enrollment_link'}, text);
    for (const text of [LINK, HTTP_LINK, LINK.toUpperCase(), 'codexbar-sync://', `'${LINK}'`,
        `codexbar sync pair '${LINK}'`])
        assert.deepEqual(parseEnrollmentLink(text), {reason: 'is_pairing_link'}, text);
    for (const text of ['', null, 'https://s.test', 'codexbar-sync', 'codexbar-sync.example.com/base'])
        assert.equal(parseEnrollmentLink(text), null, String(text));
});

test('an opened link is an Enrollment Link or gets a reason', () => {
    assert.deepEqual(openedEnrollmentLink(` ${ENROLL_LINK}\n`),
        {server: 'https://sync.example.com/base', token: TOKEN});
    assert.deepEqual(openedEnrollmentLink(LINK), {reason: 'is_pairing_link'});
    for (const text of ['', null, 'https://s.test', 'codexbar-sync-enroll://s.test', 'codexbar-sync-enroll://#tok'])
        assert.deepEqual(openedEnrollmentLink(text), {reason: 'invalid_enrollment_link'}, String(text));
});

test('an Enrollment Link is built only when it parses back to the same token', () => {
    const server = 'https://sync.example.com/base';
    assert.equal(enrollmentLink({server, token: TOKEN}), ENROLL_LINK);
    assert.equal(enrollmentLink({server: 'HTTP://[fd00::1]:80', token: 't'}),
        'codexbar-sync-enroll+http://[fd00::1]:80#t');
    for (const token of ['', ' ', 'a b', 'a#b', 'a%2Db', 'é'])
        assert.equal(enrollmentLink({server, token}), null, token);
    for (const bad of ['', 'sync.example.com', 'https://s.test?x=1', 'https://s.test#x', 'https://s.test:0'])
        assert.equal(enrollmentLink({server: bad, token: TOKEN}), null, bad);
});

test('a wrong or damaged link reads as plain language', () => {
    const pairing = friendlyError(parseEnrollmentLink(LINK));
    assert.match(pairing, /is a Pairing Link/);
    assert.match(pairing, /already exists/);
    assert.match(pairing, /“Join a Sync Group” below/);
    assert.match(pairing, /Enrollment Link/);
    const damaged = friendlyError(parseEnrollmentLink('codexbar-sync-enroll://sync.example.com'));
    assert.match(damaged, /incomplete or damaged/);
    assert.match(damaged, /whole link again, including the part after “#”/);
});

// ---------- answers ----------

test('parses success and error JSON from the CLI', () => {
    assert.deepEqual(parseResult({success: true, stdout: '{"paired":false}\n'}),
        {ok: true, data: {paired: false}});
    assert.deepEqual(
        parseResult({success: false, stdout: cliError('machine_limit', 'This Sync Group has reached its Machine limit.')}),
        {ok: false, reason: 'machine_limit', message: 'This Sync Group has reached its Machine limit.'});
    // Exit status wins even if stdout looks fine; garbage is an error without a reason.
    assert.equal(parseResult({success: false, stdout: '{"paired":true}'}).ok, false);
    assert.deepEqual(parseResult({success: true, stdout: 'not json'}), {ok: false, reason: null, message: ''});
    // An error array with exit 0 is still an error.
    assert.equal(parseResult({success: true, stdout: cliError('network', 'x')}).ok, false);
});

test('a CLI without `codexbar sync` maps to the needs-the-UsageBar-CLI note', () => {
    // Upstream with --json-only: the parser error comes back as JSON.
    const json = parseResult({success: false, stdout: cliError(null, "Unknown command 'sync'")});
    assert.deepEqual(json, {ok: false, reason: CLI_WITHOUT_SYNC, message: ''});
    // Without JSON on stdout the error is only on stderr.
    assert.deepEqual(parseResult({success: false, stdout: '', stderr: "Unknown command 'sync'\n"}),
        {ok: false, reason: CLI_WITHOUT_SYNC, message: ''});
    // A JSON error of its own wins over stray stderr text.
    assert.equal(parseResult({success: false, stdout: cliError('network', 'offline'),
        stderr: 'Unknown command'}).reason, 'network');
    const text = friendlyError(json);
    assert.equal(text, needsCliNote('machineSync').body);
    assert.doesNotMatch(text, /Unknown command/i);
});

test('enrollment, expiry, and Machine-cap errors read as plain language', () => {
    for (const reason of ['enrollment_required', 'enrollment_invalid', 'enrollment_used',
        'enrollment_expired', 'machine_limit']) {
        const text = friendlyError({reason, message: 'Pass it with --token.'});
        assert.doesNotMatch(text, /--|codexbar |HTTP \d/, reason);
        assert.ok(text.length > 20, reason);
    }
    assert.match(friendlyError({reason: 'enrollment_expired'}), /expired/);
    assert.match(friendlyError({reason: 'machine_limit'}), /Forget/);
    assert.match(friendlyError({reason: 'http_503'}), /Sync Server had a problem/);
    // Unknown reasons fall back to the CLI's sentence, then to a generic one.
    assert.equal(friendlyError({reason: 'something_new', message: 'Server says no.'}), 'Server says no.');
    assert.equal(friendlyError({}), 'Something went wrong. Try again.');
});

// ---------- the Pairing Link never leaks ----------

test('Pairing Links are redacted from every error and status text', () => {
    assert.equal(redactPairingLinks(`bad link ${LINK} here`), 'bad link [Pairing Link] here');
    assert.equal(redactPairingLinks(HTTP_LINK.toUpperCase()), '[Pairing Link]');
    const parsed = parseResult({success: false, stdout: cliError(null, `could not use ${LINK}`)});
    assert.ok(!parsed.message.includes('#AAEC'));
    assert.ok(!friendlyError({message: `oops ${LINK}`}).includes('codexbar-sync'));
    assert.ok(!createdText({server: 'https://s.test', pushError: `x ${LINK}`}).includes('codexbar-sync'));
    assert.ok(!pairedText({pushError: `x ${LINK}`}).includes('codexbar-sync'));
});

test('Enrollment Links are redacted under their own name', () => {
    assert.equal(redactPairingLinks(`bad ${ENROLL_LINK} and ${LINK} here`),
        'bad [Enrollment Link] and [Pairing Link] here');
    assert.equal(redactPairingLinks(`codexbar-sync-enroll+http://nas:80#${TOKEN}`), '[Enrollment Link]');
    assert.equal(redactPairingLinks(ENROLL_LINK.toUpperCase()), '[Enrollment Link]');
    assert.ok(!friendlyError({message: `oops ${ENROLL_LINK}`}).includes(TOKEN));
});

test('Machine Sync prefs code never logs', () => {
    for (const file of ['syncpage.js', 'syncprefs.js']) {
        const source = readFileSync(new URL(file, EXT), 'utf8');
        assert.doesNotMatch(source, /\b(console\.\w+|log|logError|print|printerr)\s*\(/, file);
    }
});

// ---------- results ----------

test('result texts', () => {
    assert.equal(createdText({server: 'https://s.test'}), 'Created a Sync Group on https://s.test.');
    assert.match(createdText({server: 'https://s.test', pushError: 'x', pushErrorReason: 'machine_limit'}),
        /retried: This Sync Group already has as many Machines/);
    assert.equal(pairedText({backfilledDays: 1}), 'Joined. Backfilled 1 day of Spend.');
    assert.equal(pairedText({backfilledDays: 12}), 'Joined. Backfilled 12 days of Spend.');
    assert.match(pairedText({pushError: 'x', pushErrorReason: 'enrollment_expired'}), /expired/);
    assert.equal(pushText({status: 'pushed', uploaded: ['profile']}), 'Synced.');
    assert.equal(pushText({status: 'pushed', uploaded: []}), 'Up to date.');
    assert.equal(pushText({status: 'locked'}), 'A push is already running.');
    assert.match(pushText({status: 'backing_off'}), /Waiting/);
});

// ---------- Reporting Day ----------

test('hour labels and timezone choices', () => {
    const hours = hourLabels();
    assert.equal(hours.length, 24);
    assert.equal(hours[0], '00:00');
    assert.equal(hours[23], '23:00');

    const tab = '# comment\nDE\t+5230+01322\tEurope/Berlin\tmost of Germany\n' +
        'US\t+404251-0740023\tAmerica/New_York\n\n';
    assert.deepEqual(timeZoneChoices(tab), ['America/New_York', 'Europe/Berlin', 'UTC']);
    assert.deepEqual(timeZoneChoices('', 'Etc/GMT+3'), ['Etc/GMT+3', 'UTC']);
    assert.equal(reportingDaySummary({timeZone: 'Europe/Berlin', startHour: 4, effectiveTimeZone: 'Europe/Berlin'}),
        'Days start at 04:00, Europe/Berlin');
    assert.equal(reportingDaySummary({timeZone: null, startHour: 0, effectiveTimeZone: 'America/Santiago'}),
        'Days start at 00:00, system timezone (America/Santiago)');
});

// ---------- other Machines ----------

test('other Machines leave out this one and keep retired state', () => {
    const rows = otherMachines({machines: [
        {machineId: 'me', displayName: 'laptop', isThisMachine: true, active: true, retired: false},
        {machineId: 'B', displayName: 'workstation', isThisMachine: false, active: false, retired: true},
        {machineId: 'A', displayName: '', isThisMachine: false, active: true, retired: false},
    ]});
    assert.deepEqual(rows, [
        {index: 2, machineId: 'A', label: 'A', retired: false, active: true},
        {index: 1, machineId: 'B', label: 'workstation', retired: true, active: false},
    ]);
    assert.deepEqual(otherMachines(null), []);
});

test('a status from the last good read says why it is stale', () => {
    assert.equal(staleStatusNote({machines: []}), null);
    assert.equal(staleStatusNote(null), null);
    assert.deepEqual(staleStatusNote({machines: [], error: 'HTTP 502', reason: 'network'}), {
        title: 'Showing the last synced Machines',
        subtitle: friendlyError({reason: 'network'}),
    });
    assert.equal(staleStatusNote({machines: [], error: 'Something odd'}).subtitle, 'Something odd');
});

test('machine colors list every Machine in status order with its color', () => {
    const rows = colorMachines({machines: [
        {machineId: 'me', displayName: 'laptop', isThisMachine: true},
        {machineId: 'B', displayName: 'workstation', isThisMachine: false},
    ]}, {B: '#ff0000'});
    assert.deepEqual(rows, [
        {machineId: 'me', label: 'laptop (this Machine)', color: MACHINE_PALETTE[0], custom: false},
        {machineId: 'B', label: 'workstation', color: '#ff0000', custom: true},
    ]);
    assert.deepEqual(colorMachines(null), []);
});
