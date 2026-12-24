import test from 'node:test';
import assert from 'node:assert/strict';

import {
    ADD_CAPABILITIES,
    KINDS_CAPABILITY,
    REMOVE_CAPABILITY,
    RENAME_CAPABILITY,
} from '../usagebar@felipearosr.github.io/accountactions.js';
import {ACCOUNT_ROWS_CAPABILITY} from '../usagebar@felipearosr.github.io/accounts.js';
import {SWITCH_CAPABILITY} from '../usagebar@felipearosr.github.io/accountswitch.js';
import {
    compareVersions,
    featureState,
    FEATURES,
    isUnknownCommand,
    meetsMinimum,
    needsCliNote,
    parseVersion,
    readReport,
    reportStates,
    supportSummary,
    syncProbeFromHttpStatus,
} from '../usagebar@felipearosr.github.io/clicompat.js';
import {INSTALL_URL} from '../usagebar@felipearosr.github.io/onboarding.js';

// ---------- versions ----------

test('parseVersion reads plain, pre-release and build versions', () => {
    assert.deepEqual(parseVersion('0.69.0'), {core: [0, 69, 0], pre: [], build: null});
    assert.deepEqual(parseVersion('CodexBar 0.68.0-fork.f05433b'),
        {core: [0, 68, 0], pre: ['fork', 'f05433b'], build: null});
    assert.deepEqual(parseVersion('v0.69.0+usagebar.1.1.0'),
        {core: [0, 69, 0], pre: [], build: 'usagebar.1.1.0'});
    assert.deepEqual(parseVersion('1.2'), {core: [1, 2, 0], pre: [], build: null});
    assert.equal(parseVersion('no version here'), null);
    assert.equal(parseVersion(null), null);
});

test('compareVersions follows semver precedence and ignores build metadata', () => {
    assert.equal(compareVersions('0.69.0', '0.68.9'), 1);
    assert.equal(compareVersions('0.68.0', '0.69.0'), -1);
    assert.equal(compareVersions('0.69.0+usagebar.1.1.0', '0.69.0'), 0);
    assert.equal(compareVersions('0.68.0-fork.f05433b', '0.68.0'), -1);
    assert.equal(compareVersions('1.0.0-rc.2', '1.0.0-rc.10'), -1);
    assert.equal(compareVersions('1.0.0-alpha', '1.0.0-alpha.1'), -1);
    assert.equal(compareVersions('1.0.0-1', '1.0.0-alpha'), -1);
    assert.equal(compareVersions('garbage', '0.1.0'), -1);
});

test('meetsMinimum compares against a minimum version', () => {
    for (const [name, {minVersion}] of Object.entries(FEATURES))
        assert.equal(meetsMinimum('1.1.0-rc.6', minVersion), true, name);
    assert.equal(meetsMinimum('1.1.0-rc.3', '1.1.0-rc.4'), false);
    assert.equal(meetsMinimum('1.0.0', '1.1.0-rc.4'), false);
    assert.equal(meetsMinimum(null, '1.0.0'), false);
});

// ---------- capability report ----------

test('no report means no capability report at all', () => {
    assert.equal(readReport(null), null);
    assert.equal(readReport({status: 'ok', version: '0.73.0'}), null);
    assert.equal(readReport({capabilities: 'machineSync'}), null);
});

test('readReport keeps known capabilities and ignores unknown ones', () => {
    const report = readReport({
        status: 'ok',
        capabilities: ['machineSync', 'teleport', 42],
        version: '0.73.0+usagebar.1.1.0',
        usagebarVersion: '1.1.0',
        upstreamBase: '0.73.0',
    });
    assert.deepEqual([...report.capabilities], ['machineSync']);
    assert.equal(report.version, '1.1.0');
    assert.equal(report.upstream, '0.73.0');
    assert.deepEqual([...readReport({capabilities: ['teleport']}).capabilities], []);
});

test('readReport takes no other field for the UsageBar version or the upstream base', () => {
    assert.equal(readReport({capabilities: [], version: '0.73.0'}).version, null);
    assert.equal(readReport({capabilities: [], upstreamVersion: '0.73.0'}).upstream, null);
});

// ---------- probes and feature state ----------

test('serve answering 404 on /sync/status means no Machine Sync', () => {
    assert.equal(syncProbeFromHttpStatus(200), true);
    assert.equal(syncProbeFromHttpStatus(404), false);
    for (const status of [undefined, 0, 401, 500, 503])
        assert.equal(syncProbeFromHttpStatus(status), null);
});

test('isUnknownCommand recognises the CLI parser error', () => {
    assert.equal(isUnknownCommand("Unknown command 'sync'"), true);
    assert.equal(isUnknownCommand('Unknown command'), true);
    assert.equal(isUnknownCommand('Couldn’t reach the Sync Server'), false);
    assert.equal(isUnknownCommand(undefined), false);
});

test('featureState: a report decides, unknown capabilities change nothing', () => {
    const withSync = readReport({capabilities: ['machineSync', 'teleport']});
    const without = readReport({capabilities: ['teleport']});
    assert.deepEqual(featureState('machineSync', {report: withSync}),
        {state: 'available', minVersion: FEATURES.machineSync.minVersion});
    assert.deepEqual(featureState('machineSync', {report: without}),
        {state: 'needs-upgrade', minVersion: FEATURES.machineSync.minVersion});
    // The report wins over a contradicting probe.
    assert.equal(featureState('machineSync', {report: without, probe: true}).state, 'needs-upgrade');
});

test('featureState without a report falls back to the probe', () => {
    assert.equal(featureState('machineSync').state, 'unknown');
    assert.equal(featureState('machineSync', {probe: null}).state, 'unknown');
    assert.equal(featureState('machineSync', {probe: true}).state, 'available');
    assert.equal(featureState('machineSync', {probe: false}).state, 'needs-upgrade');
    assert.equal(featureState('teleport', {probe: true}).state, 'needs-upgrade');
});

test('reportStates answers for every feature', () => {
    const states = reportStates(readReport({capabilities: ['machineSync']}));
    assert.deepEqual(Object.keys(states), Object.keys(FEATURES));
    for (const [name, {minVersion}] of Object.entries(FEATURES)) {
        const state = name === 'machineSync' ? 'available' : 'needs-upgrade';
        assert.deepEqual(states[name], {state, minVersion});
    }
});

// ---------- plain language ----------

test('needsCliNote names the feature, the minimum version and the install page', () => {
    const note = needsCliNote('machineSync');
    assert.equal(note.title, 'Machine Sync needs the UsageBar CLI');
    assert.ok(note.body.includes(`version ${FEATURES.machineSync.minVersion} or newer`));
    assert.doesNotMatch(note.body, /Unknown command/i);
    assert.equal(note.url, INSTALL_URL);
    assert.equal(note.button, 'Install instructions');
});

test('supportSummary says which features the CLI lacks', () => {
    assert.equal(supportSummary({machineSync: {state: 'available'}}), 'supports every UsageBar feature');
    assert.equal(supportSummary({machineSync: {state: 'needs-upgrade'}}),
        'lacks Machine Sync (needs the UsageBar CLI)');
    assert.equal(supportSummary({machineSync: {state: 'unknown'}}), 'checking features…');
});

test('supportSummary names the version for a UsageBar CLI that reports none', () => {
    const {minVersion} = FEATURES.providerAccountRows;
    assert.equal(supportSummary({
        machineSync: {state: 'available'},
        providerAccountRows: {state: 'needs-upgrade'},
    }), `lacks Several accounts per provider (needs version ${minVersion} or newer)`);
});

test('every capability the extension asks for is in the generated table', () => {
    for (const name of [ACCOUNT_ROWS_CAPABILITY, KINDS_CAPABILITY, RENAME_CAPABILITY, REMOVE_CAPABILITY,
        SWITCH_CAPABILITY, ...Object.values(ADD_CAPABILITIES)])
        assert.ok(Object.hasOwn(FEATURES, name), name);
});

test('supportSummary names a version only when the CLI is older than it', () => {
    const missing = {state: 'needs-upgrade'};
    const states = {providerAccountRows: missing, machineSync: missing};
    const minimum = FEATURES.providerAccountRows.minVersion;
    const labels = 'lacks Several accounts per provider, Machine Sync';
    // The highest minimum counts, wherever it is in the list.
    assert.equal(supportSummary(states, {version: '0.9.0'}), `${labels} (needs version ${minimum} or newer)`);
    assert.equal(supportSummary({machineSync: missing, providerAccountRows: missing}, {version: '1.0.0'}),
        `lacks Machine Sync, Several accounts per provider (needs version ${minimum} or newer)`);
    // New enough, or no UsageBar version at all: an upgrade isn't the answer.
    for (const version of [minimum, '99.0.0', null, 'garbage'])
        assert.equal(supportSummary(states, {version}), `${labels} (needs the UsageBar CLI)`);
    assert.equal(supportSummary({machineSync: {state: 'available'}}, {version: '0.9.0'}),
        'supports every UsageBar feature');
});
