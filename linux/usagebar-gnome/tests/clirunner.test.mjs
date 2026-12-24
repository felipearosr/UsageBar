import test from 'node:test';
import assert from 'node:assert/strict';
import {spawn as spawnProcess} from 'node:child_process';
import {chmodSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';

import {FEATURES, readReport, reportStates, supportSummary} from '../usagebar@felipearosr.github.io/clicompat.js';
import {
    capabilityReportVerb,
    providersVerb,
    readCliInfo,
    readCliVersion,
    setEnabledVerb,
    usageVerb,
    versionJsonVerb,
    versionTextVerb,
} from '../usagebar@felipearosr.github.io/cli.js';
import {CliRunner, jsonIn} from '../usagebar@felipearosr.github.io/clirunner.js';
import {
    CLI_WITHOUT_SYNC,
    createArgs,
    forgetArgs,
    infoArgs,
    leaveArgs,
    linkArgs,
    pairArgs,
    pairStdin,
    pushArgs,
    readFeatureStates,
    readSyncSettings,
    renameArgs,
    retireArgs,
    settingsArgs,
    statusArgs,
    syncVerb,
} from '../usagebar@felipearosr.github.io/syncprefs.js';

const BIN = '/opt/usagebar';
const LINK = 'codexbar-sync://sync.example.com/base#AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8';

// A runner on fake processes and timers. `spawned` holds each process with its
// exit(); `onSpawn` may answer, or throw, before spawn returns.
function harness({binary = BIN, onSpawn = null} = {}) {
    const h = {binary, lookups: 0, spawned: [], timers: []};
    h.runner = new CliRunner({
        findBinary: () => {
            h.lookups++;
            return h.binary;
        },
        spawn: ({argv, stdin}, done) => {
            const child = {
                argv,
                stdin,
                done,
                killed: 0,
                exit: (status, stdout = '', stderr = '') => done({status, stdout, stderr}, null),
            };
            h.spawned.push(child);
            onSpawn?.(child);
            return {kill: () => child.killed++};
        },
        addTimeout: (secs, fire) => {
            const timer = {secs, fire, cancelled: 0};
            h.timers.push(timer);
            return () => timer.cancelled++;
        },
    });
    return h;
}

function assertFailure(result, failure) {
    const {message, ...rest} = result;
    assert.deepEqual(rest, {ok: false, status: null, stdout: '', stderr: '', json: null, failure});
    assert.ok(message.length > 10, 'a failure has a sentence');
}

// ---------- jsonIn ----------

test('jsonIn reads clean JSON, JSON after a log line, and nothing else', () => {
    assert.deepEqual(jsonIn(' {"a":[1]}\n'), {a: [1]});
    assert.deepEqual(jsonIn('warning: slow disk\n[{"a":1}]\n'), [{a: 1}]);
    assert.equal(jsonIn('CodexBar 0.69.0'), null);
    assert.equal(jsonIn('oops {not json'), null);
    assert.equal(jsonIn(''), null);
    assert.equal(jsonIn(null), null);
});

// ---------- results ----------

test('a run that exits 0 is ok', async () => {
    const h = harness();
    const running = h.runner.run({args: ['x', '--json']});
    assert.deepEqual(h.spawned[0].argv, [BIN, 'x', '--json']);
    assert.equal(h.spawned[0].stdin, null);
    assert.equal(h.timers[0].secs, 60);
    h.spawned[0].exit(0, '{"a":1}\n', 'note\n');
    assert.deepEqual(await running, {
        ok: true, status: 0, stdout: '{"a":1}\n', stderr: 'note\n', json: {a: 1}, failure: null, message: '',
    });
    assert.equal(h.timers[0].cancelled, 1);
});

test('a non-zero exit keeps its output, its JSON and its stderr as the message', async () => {
    const h = harness();
    const first = h.runner.run({args: ['x']});
    h.spawned[0].exit(3, '[{"error":"no"}]', ' it broke \n');
    assert.deepEqual(await first, {
        ok: false,
        status: 3,
        stdout: '[{"error":"no"}]',
        stderr: ' it broke \n',
        json: [{error: 'no'}],
        failure: null,
        message: 'it broke',
    });
    const second = h.runner.run({args: ['secret-arg'], stdin: 'secret-stdin'});
    h.spawned[1].exit(3);
    assert.equal((await second).message, 'exit 3');
});

test('a process ended by a signal is not ok', async () => {
    const h = harness();
    const running = h.runner.run({args: ['x']});
    h.spawned[0].exit(null);
    const result = await running;
    assert.equal(result.ok, false);
    assert.equal(result.status, null);
    assert.equal(result.failure, null);
    assert.equal(result.message, 'ended by a signal');
});

test('spawn may finish before it returns', async () => {
    const h = harness({onSpawn: child => child.exit(0, 'done')});
    assert.equal((await h.runner.run({args: ['x']})).stdout, 'done');
    assert.equal(h.timers[0].cancelled, 1);
    h.timers[0].fire();
    h.runner.close();
    assert.equal(h.spawned[0].killed, 0);
});

// ---------- failures ----------

test('a missing CLI is looked for again, a found one is remembered', async () => {
    const h = harness({binary: null});
    assertFailure(await h.runner.run({args: ['x']}), 'missing');
    assert.equal(h.spawned.length, 0);
    assert.equal(h.timers.length, 0);
    assert.equal(h.runner.binary, null);
    assert.equal(h.lookups, 2);
    h.binary = BIN;
    assert.equal(h.runner.binary, BIN);
    h.binary = null;
    assert.equal(h.runner.binary, BIN);
    assert.equal(h.lookups, 3);
});

test('a process that cannot start or be read fails without quoting its command', async () => {
    const throwing = harness({onSpawn: () => {
        throw new Error('no such file: secret-arg');
    }});
    const unstarted = await throwing.runner.run({args: ['secret-arg'], stdin: 'secret-stdin'});
    assertFailure(unstarted, 'spawn');
    assert.doesNotMatch(unstarted.message, /secret/);
    assert.equal(throwing.timers[0].cancelled, 1);

    const h = harness();
    const running = h.runner.run({args: ['secret-arg']});
    h.spawned[0].done(null, new Error('bad UTF-8 from secret-arg'));
    const unread = await running;
    assertFailure(unread, 'spawn');
    assert.doesNotMatch(unread.message, /secret/);
});

test('a lookup that throws still resolves', async () => {
    const runner = new CliRunner({
        findBinary: () => {
            throw new Error('lookup');
        },
    });
    assertFailure(await runner.run({args: ['x']}), 'missing');
});

test('a timeout kills the process and answers without waiting for it', async () => {
    const h = harness();
    const running = h.runner.run({args: ['x'], timeoutSecs: 5});
    assert.equal(h.timers[0].secs, 5);
    h.timers[0].fire();
    // done was never called: awaiting here would hang if run waited for it.
    const result = await running;
    assertFailure(result, 'timeout');
    assert.equal(h.spawned[0].killed, 1);
    h.spawned[0].exit(0, 'late');
    assert.equal(await running, result);
});

test('a null timeout sets no timer', async () => {
    const h = harness();
    const running = h.runner.run({args: ['x'], timeoutSecs: null});
    assert.equal(h.timers.length, 0);
    h.spawned[0].exit(0);
    assert.equal((await running).ok, true);
});

test('parse shapes the answer, failures included, and may throw', async () => {
    const h = harness({onSpawn: child => child.exit(0, 'secret-out')});
    assert.equal(await h.runner.run({args: ['x'], parse: r => r.stdout.length}), 10);
    const thrown = await h.runner.run({args: ['x'], parse: r => {
        throw new Error(r.stdout);
    }});
    assertFailure(thrown, 'parse');
    assert.doesNotMatch(thrown.message, /secret/);
    h.runner.close();
    assert.equal(await h.runner.run({args: ['x'], parse: r => r.failure}), 'cancelled');
});

test('close cancels reads, lets writes finish, and refuses later runs', async () => {
    const h = harness();
    const read = h.runner.run({args: ['read']});
    const write = h.runner.run({args: ['write'], write: true, timeoutSecs: 60});
    h.runner.close();
    assert.deepEqual(h.timers.map(t => t.cancelled), [1, 1]);
    assertFailure(await read, 'cancelled');
    assert.deepEqual(h.spawned.map(c => c.killed), [1, 0]);
    h.spawned[1].exit(0, 'written');
    const written = await write;
    assert.equal(written.ok, true);
    assert.equal(written.stdout, 'written');
    assert.equal(h.timers[1].cancelled, 1);
    assertFailure(await h.runner.run({args: ['later']}), 'cancelled');
    assert.equal(h.spawned.length, 2);
});

// ---------- cli.js verbs ----------

test('each verb runs its own command', () => {
    const h = harness();
    const verbs = [
        providersVerb(),
        setEnabledVerb('codex', true),
        setEnabledVerb('codex', false),
        usageVerb('claude'),
        versionJsonVerb(),
        versionTextVerb(),
    ];
    for (const verb of verbs)
        h.runner.run(verb);
    assert.deepEqual(h.spawned.map(c => c.argv.slice(1).join(' ')), [
        'config providers --format json',
        'config enable --provider codex',
        'config disable --provider codex',
        'usage --provider claude --json',
        '--version --json',
        '--version',
    ]);
    assert.deepEqual(h.timers.map(t => t.secs), [60, 120, 20, 20], 'the two writes have no timeout');
    assert.deepEqual(verbs.map(v => v.write ?? false), [false, true, true, false, false, false]);
});

// Runs one verb against a process that exits with this output.
function runWith(verb, status, stdout, stderr = '') {
    return harness({onSpawn: child => child.exit(status, stdout, stderr)}).runner.run(verb);
}

test('providers are the raw entries, or null when there is no list', async () => {
    assert.deepEqual(await runWith(providersVerb(), 0, '[{"provider":"codex"}]'), [{provider: 'codex'}]);
    assert.deepEqual(await runWith(providersVerb(), 1, '[{"provider":"codex"}]'), [{provider: 'codex'}]);
    assert.equal(await runWith(providersVerb(), 0, '{"provider":"codex"}'), null);
    assert.equal(await runWith(providersVerb(), 0, ''), null);
    assert.equal(await harness({binary: null}).runner.run(providersVerb()), null);
});

test('usage answers the first row’s source and error', async () => {
    const verb = usageVerb('claude');
    assert.deepEqual(await runWith(verb, 0, '[{"source":"web"},{"source":"local"}]'),
        {source: 'web', error: null, failure: null});
    assert.deepEqual(await runWith(verb, 1, '[{"source":"web","error":{"message":"expired"}}]'),
        {source: 'web', error: 'expired', failure: null});
    assert.deepEqual(await runWith(verb, 1, 'log\n[{"error":"expired"}]'),
        {source: null, error: 'expired', failure: null});
    for (const stdout of ['[]', '{"source":"web"}', 'garbage', ''])
        assert.deepEqual(await runWith(verb, 0, stdout), {source: null, error: null, failure: null}, stdout);
});

test('a usage check that timed out says so instead of blaming the cookie', async () => {
    const h = harness();
    const running = h.runner.run(usageVerb('claude'));
    h.timers[0].fire();
    assert.deepEqual(await running, {source: null, error: null, failure: 'timeout'});
});

// ---------- readCliVersion ----------

// Answers `--version --json` and `--version` with [status, stdout] each.
function versionHarness(json, text) {
    return harness({onSpawn: child => child.exit(...(child.argv.includes('--json') ? json : text))});
}

test('the version comes from the JSON form, else from plain text', async () => {
    const modern = versionHarness([0, '{"version":"0.70.0"}'], [0, 'CodexBar 9.9.9']);
    assert.equal(await readCliVersion(modern.runner), '0.70.0');
    assert.equal(modern.spawned.length, 1);
    const ignoresFlag = versionHarness([0, 'CodexBar 0.69.0\n'], [0, 'CodexBar 0.69.0\n']);
    assert.equal(await readCliVersion(ignoresFlag.runner), '0.69.0');
    const refusesFlag = versionHarness([2, ''], [0, 'CodexBar 0.68.0\n']);
    assert.equal(await readCliVersion(refusesFlag.runner), '0.68.0');
    const broken = versionHarness([2, ''], [1, 'CodexBar 0.68.0\n']);
    assert.equal(await readCliVersion(broken.runner), null);
    assert.equal(broken.spawned.length, 2);
    const unversioned = versionHarness([0, '{"capabilities":[]}'], [0, 'CodexBar\n']);
    assert.equal(await readCliVersion(unversioned.runner), null);
});

test('the version is not asked twice without a CLI or after close', async () => {
    const missing = harness({binary: null});
    assert.equal(await readCliVersion(missing.runner), null);
    assert.equal(missing.lookups, 1);
    const h = harness();
    const reading = readCliVersion(h.runner);
    h.runner.close();
    assert.equal(await reading, null);
    assert.equal(h.spawned.length, 1);
});

// ---------- capability report ----------

const PAYLOAD = {
    version: '0.73.0+usagebar.1.1.0',
    usagebarVersion: '1.1.0',
    upstreamBase: '0.73.0',
    capabilities: ['machineSync', 'teleport'],
};
const REPORT = {capabilities: new Set(['machineSync']), version: '1.1.0', upstream: '0.73.0'};

test('the capability verb answers the report, or null without a payload', async () => {
    const {args, timeoutSecs} = capabilityReportVerb();
    assert.deepEqual({args, timeoutSecs}, versionJsonVerb());
    assert.deepEqual(await runWith(capabilityReportVerb(), 0, JSON.stringify(PAYLOAD)), REPORT);
    assert.equal(await runWith(capabilityReportVerb(), 0, 'CodexBar 0.73.0'), null);
    assert.equal(await harness({binary: null}).runner.run(capabilityReportVerb()), null);
});

test('readCliInfo reads version and report from one payload', async () => {
    const h = versionHarness([0, JSON.stringify(PAYLOAD)], [0, 'CodexBar 9.9.9']);
    assert.deepEqual(await readCliInfo(h.runner), {version: PAYLOAD.version, report: REPORT, answered: true});
    assert.equal(h.spawned.length, 1);
});

test('readCliInfo has no report from a CLI that prints plain text', async () => {
    const h = versionHarness([0, 'CodexBar 0.73.0\n'], [0, 'CodexBar 0.73.0\n']);
    assert.deepEqual(await readCliInfo(h.runner), {version: '0.73.0', report: null, answered: true});
    assert.deepEqual(await readCliInfo(harness({binary: null}).runner), {version: null, report: null, answered: false});
});

test('readCliInfo keeps the report of a payload without a version', async () => {
    const json = [0, '{"capabilities":["machineSync"]}'];
    const report = {capabilities: new Set(['machineSync']), version: null, upstream: null};
    const unversioned = versionHarness(json, [0, 'CodexBar\n']);
    assert.deepEqual(await readCliInfo(unversioned.runner), {version: null, report, answered: true});
    assert.equal(unversioned.spawned.length, 2);
    assert.deepEqual(await readCliInfo(versionHarness(json, [0, 'CodexBar 0.73.0\n']).runner),
        {version: '0.73.0', report, answered: true});
});

const WITH_SYNC = readReport({capabilities: ['machineSync']});
const WITHOUT_SYNC = readReport({capabilities: []});
const NO_SYNC_ANSWER = {ok: false, reason: CLI_WITHOUT_SYNC, message: ''};

function answering(status, stdout, stderr = '') {
    return harness({onSpawn: child => child.exit(status, stdout, stderr)});
}

test('sync settings are not read from a CLI that reports no Machine Sync', async () => {
    const h = harness();
    assert.deepEqual(await readSyncSettings(h.runner, WITHOUT_SYNC), NO_SYNC_ANSWER);
    assert.equal(h.spawned.length, 0);
});

test('sync settings are read with Machine Sync reported, or without a report', async () => {
    for (const report of [WITH_SYNC, null]) {
        const h = answering(0, '{"paired":false}');
        assert.deepEqual(await readSyncSettings(h.runner, report), {ok: true, data: {paired: false}});
        assert.deepEqual(h.spawned.map(c => c.argv.slice(1)), [settingsArgs()]);
    }
    const older = answering(1, '', "Unknown command 'sync'");
    assert.deepEqual(await readSyncSettings(older.runner, null), NO_SYNC_ANSWER);
    assert.equal(older.spawned.length, 1);
});

test('feature states come from the report without running anything', async () => {
    const h = harness();
    for (const report of [WITH_SYNC, WITHOUT_SYNC])
        assert.deepEqual(await readFeatureStates(h.runner, {report, answered: true}), reportStates(report));
    assert.equal(h.spawned.length, 0);
});

test('a CLI that answers without a report lacks every feature newer than it', async () => {
    const summaryOf = async (h, answered = true) => {
        const states = await readFeatureStates(h.runner, {report: null, answered});
        assert.deepEqual(h.spawned.map(c => c.argv.slice(1)), [settingsArgs()]);
        assert.deepEqual(Object.keys(states), Object.keys(FEATURES));
        const {machineSync, ...others} = states;
        return [machineSync.state, [...new Set(Object.values(others).map(s => s.state))], supportSummary(states)];
    };
    const paired = () => answering(0, '{"paired":false}');
    // UsageBar 1.0.0 to 1.1.0-rc.2: Machine Sync, no report.
    const older = await summaryOf(paired());
    assert.deepEqual(older.slice(0, 2), ['available', ['needs-upgrade']]);
    assert.match(older[2], /^lacks Several accounts per provider.*\(needs version 1\.1\.0-rc\.6 or newer\)$/);
    const upstream = await summaryOf(answering(1, '', "Unknown command 'sync'"));
    assert.deepEqual(upstream.slice(0, 2), ['needs-upgrade', ['needs-upgrade']]);
    assert.match(upstream[2], /^lacks Machine Sync, .*\(needs the UsageBar CLI\)$/);
    // No answer to either question proves nothing.
    assert.deepEqual((await summaryOf(paired(), false)).slice(0, 2), ['available', ['unknown']]);
    const broken = await summaryOf(answering(1, '[{"error":{"message":"Broken."}}]'));
    assert.deepEqual(broken.slice(0, 2), ['unknown', ['unknown']]);
});

// ---------- syncVerb ----------

test('only sync reads get a timeout', () => {
    const plan = args => {
        const {timeoutSecs, write} = syncVerb(args);
        return [timeoutSecs, write];
    };
    assert.deepEqual(plan(infoArgs('https://s.test')), [60, false]);
    assert.deepEqual(plan(linkArgs()), [60, false]);
    assert.deepEqual(plan(settingsArgs()), [60, false]);
    assert.deepEqual(plan(statusArgs()), [120, false]);
    for (const args of [
        settingsArgs({timeZone: null}),
        settingsArgs({startHour: 4}),
        createArgs({server: 'https://s.test'}),
        pairArgs(),
        renameArgs('status'),
        retireArgs('A'),
        forgetArgs('A'),
        leaveArgs(),
        pushArgs(),
    ])
        assert.deepEqual(plan(args), [null, true], args.join(' '));
});

test('sync answers keep parseResult’s shape', async () => {
    assert.deepEqual(await runWith(syncVerb(statusArgs()), 0, '{"paired":false}'), {ok: true, data: {paired: false}});
    const error = '[{"error":{"message":"Offline.","reason":"network"}}]';
    assert.deepEqual(await runWith(syncVerb(statusArgs()), 1, error),
        {ok: false, reason: 'network', message: 'Offline.'});
    assert.deepEqual(await runWith(syncVerb(statusArgs()), 1, '', "Unknown command 'sync'"),
        {ok: false, reason: CLI_WITHOUT_SYNC, message: ''});
    const {message, ...missing} = await harness({binary: null}).runner.run(syncVerb(statusArgs()));
    assert.deepEqual(missing, {ok: false, reason: null});
    assert.ok(message);
});

test('a Pairing Link goes in on stdin and never comes back in a result', async () => {
    const verb = syncVerb(pairArgs(), pairStdin(LINK));
    const echo = `[{"error":{"message":"could not use ${LINK}"}}]`;
    const endings = [
        child => child.exit(1, echo, LINK),
        child => child.exit(1, '', `bad link ${LINK}`),
        child => child.exit(null, '', LINK),
        child => child.done(null, new Error(LINK)),
        () => {
            throw new Error(LINK);
        },
    ];
    for (const onSpawn of endings) {
        const h = harness({onSpawn});
        const result = await h.runner.run(verb);
        assert.equal(h.spawned[0].stdin, `${LINK}\n`);
        assert.ok(!h.spawned[0].argv.join(' ').includes('codexbar-sync'));
        assert.equal(result.ok, false);
        assert.doesNotMatch(JSON.stringify(result), /codexbar-sync:|AAEC/);
    }
});

// ---------- real processes ----------

function nodeSpawn({argv, stdin}, done) {
    const child = spawnProcess(argv[0], argv.slice(1));
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', chunk => (stdout += chunk));
    child.stderr.on('data', chunk => (stderr += chunk));
    // The script may exit before it reads its stdin.
    child.stdin.on('error', () => {});
    child.stdin.end(stdin ?? '');
    child.on('error', error => done(null, error));
    child.on('close', status => done({status, stdout, stderr}, null));
    return {kill: () => child.kill('SIGKILL')};
}

// plans E16: About said "codexbar CLI unknown" for script installs, because it
// followed the absolute symlink itself instead of asking the CLI.
test('the version of a script install is read through its absolute symlink', async () => {
    const tmp = mkdtempSync(join(tmpdir(), 'usagebar-clirunner-'));
    try {
        const share = join(tmp, 'share', 'usagebar');
        const link = join(tmp, 'bin', 'usagebar');
        mkdirSync(share, {recursive: true});
        mkdirSync(join(tmp, 'bin'));
        writeFileSync(join(share, 'VERSION'), '0.69.0\n');
        writeFileSync(join(share, 'codexbar'),
            '#!/bin/sh\necho "CodexBar $(cat "$(dirname "$(readlink -f "$0")")/VERSION")"\n');
        chmodSync(join(share, 'codexbar'), 0o755);
        symlinkSync(join(share, 'codexbar'), link);
        const runner = new CliRunner({
            findBinary: () => link,
            spawn: nodeSpawn,
            addTimeout: (secs, fire) => {
                const timer = setTimeout(fire, secs * 1000);
                return () => clearTimeout(timer);
            },
        });
        assert.equal(await readCliVersion(runner), '0.69.0');
    } finally {
        rmSync(tmp, {recursive: true, force: true});
    }
});
