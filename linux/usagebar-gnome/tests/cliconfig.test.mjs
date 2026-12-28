import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {
    CliConfigError, configCandidates, createCliConfig, displayPath, resolveConfigPath,
} from '../usagebar@felipearosr.github.io/cliconfig.js';

const HOME = '/home/u';
const XDG_DEFAULT = '/home/u/.config/codexbar/config.json';
const LEGACY = '/home/u/.codexbar/config.json';

const candidates = env => configCandidates({env, home: HOME});
const resolve = (...existing) => resolveConfigPath({env: {}, home: HOME, exists: p => existing.includes(p)});

test('CODEXBAR_CONFIG wins over everything else', () => {
    const env = {CODEXBAR_CONFIG: '/etc/cb.json', XDG_CONFIG_HOME: '/xdg'};
    assert.deepEqual(candidates(env), ['/etc/cb.json']);
    assert.equal(resolveConfigPath({env, home: HOME, exists: p => p === XDG_DEFAULT}), '/etc/cb.json');
    assert.deepEqual(candidates({CODEXBAR_CONFIG: 'cb.json'}), ['cb.json']);
});

test('CODEXBAR_CONFIG is trimmed and its ~ expanded', () => {
    assert.deepEqual(candidates({CODEXBAR_CONFIG: '  ~/cb.json\n'}), ['/home/u/cb.json']);
    assert.deepEqual(candidates({CODEXBAR_CONFIG: '~'}), ['/home/u']);
    assert.deepEqual(candidates({CODEXBAR_CONFIG: '~other/cb.json'}), ['~other/cb.json']);
});

test('a blank CODEXBAR_CONFIG is ignored', () => {
    assert.deepEqual(candidates({CODEXBAR_CONFIG: ' \t', XDG_CONFIG_HOME: '/xdg'}), ['/xdg/codexbar/config.json']);
    assert.deepEqual(candidates({CODEXBAR_CONFIG: ''}), [XDG_DEFAULT, LEGACY]);
});

test('an absolute XDG_CONFIG_HOME is the only candidate', () => {
    assert.deepEqual(candidates({XDG_CONFIG_HOME: '/xdg'}), ['/xdg/codexbar/config.json']);
    assert.deepEqual(candidates({XDG_CONFIG_HOME: '/xdg/'}), ['/xdg/codexbar/config.json']);
    assert.equal(resolveConfigPath({env: {XDG_CONFIG_HOME: '/xdg'}, home: HOME, exists: p => p === LEGACY}),
        '/xdg/codexbar/config.json');
});

test('XDG_CONFIG_HOME is trimmed and its ~ expanded', () => {
    assert.deepEqual(candidates({XDG_CONFIG_HOME: ' ~/conf '}), ['/home/u/conf/codexbar/config.json']);
    assert.deepEqual(candidates({XDG_CONFIG_HOME: '~'}), ['/home/u/codexbar/config.json']);
});

test('a relative or blank XDG_CONFIG_HOME is ignored', () => {
    for (const value of ['conf', './conf', '~other/conf', '  '])
        assert.deepEqual(candidates({XDG_CONFIG_HOME: value}), [XDG_DEFAULT, LEGACY]);
});

test('~/.config wins when both files exist', () => {
    assert.equal(resolve(LEGACY, XDG_DEFAULT), XDG_DEFAULT);
});

test('~/.codexbar is used when only it exists', () => {
    assert.equal(resolve(LEGACY), LEGACY);
});

test('~/.config is used when neither file exists', () => {
    assert.equal(resolve(), XDG_DEFAULT);
});

test('displayPath shortens only the home directory itself', () => {
    assert.equal(displayPath(XDG_DEFAULT, HOME), '~/.config/codexbar/config.json');
    assert.equal(displayPath(HOME, HOME), '~');
    assert.equal(displayPath('/home/u2/x', HOME), '/home/u2/x');
    assert.equal(displayPath('/etc/cb.json', HOME), '/etc/cb.json');
});

const CONFIG = {
    version: 1,
    future: {keep: [1, 2]},
    providers: [{id: 'codex', enabled: true}, {id: 'claude', enabled: true, extra: 'x'}, {id: 'zai'}],
};
const pretty = config => `${JSON.stringify(config, null, 2)}\n`;
const disable = entry => ({...entry, enabled: false});

// An in-memory file. onStage runs after each stage: the moment someone else
// can write before the publish.
function memoryFile(text, {onStage = () => {}, publishError = null, discardError = null} = {}) {
    const file = {
        current: '/a/config.json',
        files: new Map(text === null ? [] : [['/a/config.json', text]]),
        staged: [],
        published: 0,
        discarded: 0,
        path: () => file.current,
        load(path) {
            if (!file.files.has(path))
                throw new Error(`no such file: ${path}`);
            return file.files.get(path);
        },
        stage(path, staged) {
            file.staged.push({path, text: staged});
            onStage(file);
            return {
                publish() {
                    if (publishError)
                        throw publishError;
                    file.files.set(path, staged);
                    file.published++;
                },
                discard() {
                    file.discarded++;
                    if (discardError)
                        throw discardError;
                },
            };
        },
    };
    return file;
}

test('an update writes one provider and keeps everything else', () => {
    const file = memoryFile(JSON.stringify(CONFIG));
    assert.equal(createCliConfig(file).updateProvider('claude', disable), 'written');
    const expected = structuredClone(CONFIG);
    expected.providers[1].enabled = false;
    assert.equal(file.load('/a/config.json'), pretty(expected));
    assert.equal(file.published, 1);
    assert.equal(file.discarded, 0);
});

test('only the first provider with the id changes', () => {
    const file = memoryFile(pretty({providers: [null, {id: 'zai', n: 1}, {id: 'zai', n: 2}]}));
    createCliConfig(file).updateProvider('zai', disable);
    assert.deepEqual(createCliConfig(file).read().providers,
        [null, {id: 'zai', n: 1, enabled: false}, {id: 'zai', n: 2}]);
});

test('an unknown provider, or no provider list, stages nothing', () => {
    const fail = () => assert.fail('change was called');
    for (const [config, id] of [
        [CONFIG, 'nope'], [{version: 1}, 'claude'], [{providers: {}}, 'claude'], [null, 'claude'],
    ]) {
        const file = memoryFile(pretty(config));
        assert.equal(createCliConfig(file).updateProvider(id, fail), 'unknown');
        assert.equal(file.staged.length, 0);
    }
});

test('a change that returns null stages nothing', () => {
    const file = memoryFile(pretty(CONFIG));
    assert.equal(createCliConfig(file).updateProvider('claude', () => null), 'unchanged');
    assert.equal(file.staged.length, 0);
    assert.equal(file.load('/a/config.json'), pretty(CONFIG));
});

test('a change by someone else before the publish is kept', () => {
    const theirs = structuredClone(CONFIG);
    theirs.providers[1].extra = 'theirs';
    const file = memoryFile(pretty(CONFIG), {
        onStage: f => {
            if (f.staged.length === 1)
                f.files.set('/a/config.json', pretty(theirs));
        },
    });
    assert.equal(createCliConfig(file).updateProvider('claude', disable), 'written');
    assert.deepEqual(createCliConfig(file).read().providers[1], {id: 'claude', enabled: false, extra: 'theirs'});
    assert.equal(file.published, 1);
    assert.equal(file.discarded, 1);
});

test('a path that moves before the publish is followed', () => {
    const file = memoryFile(pretty(CONFIG), {
        onStage: f => {
            f.files.set('/b/config.json', pretty(CONFIG));
            f.current = '/b/config.json';
        },
    });
    assert.equal(createCliConfig(file).updateProvider('claude', disable), 'written');
    assert.deepEqual(file.staged.map(s => s.path), ['/a/config.json', '/b/config.json']);
    assert.equal(file.load('/a/config.json'), pretty(CONFIG));
    assert.equal(createCliConfig(file).read().providers[1].enabled, false);
    assert.equal(file.discarded, 1);
});

test('three conflicts in a row give up without writing', () => {
    const file = memoryFile(pretty(CONFIG), {
        onStage: f => f.files.set('/a/config.json', pretty({...CONFIG, version: f.staged.length + 1})),
        discardError: new Error('discard failed'),
    });
    assert.throws(() => createCliConfig(file).updateProvider('claude', disable), e =>
        e instanceof CliConfigError && e.code === 'conflict' &&
        e.message === 'The codexbar config keeps changing; try again');
    assert.equal(file.load('/a/config.json'), pretty({...CONFIG, version: 4}));
    assert.equal(file.published, 0);
    assert.equal(file.discarded, 3);
});

test('a file that is gone before the publish is not written back', () => {
    const file = memoryFile(pretty(CONFIG), {onStage: f => f.files.clear()});
    assert.throws(() => createCliConfig(file).updateProvider('claude', disable), {code: 'unreadable'});
    assert.equal(file.files.size, 0);
    assert.equal(file.discarded, 1);
});

test('invalid JSON is unreadable and stays as it is', () => {
    const file = memoryFile('{"providers": [');
    assert.throws(() => createCliConfig(file).updateProvider('claude', disable), e =>
        e instanceof CliConfigError && e.code === 'unreadable' &&
        e.cause instanceof SyntaxError && e.message === e.cause.message);
    assert.equal(file.staged.length, 0);
});

test('a missing file is unreadable', () => {
    const file = memoryFile(null);
    assert.throws(() => createCliConfig(file).updateProvider('claude', disable),
        {name: 'CliConfigError', code: 'unreadable', message: 'no such file: /a/config.json'});
    assert.equal(file.staged.length, 0);
});

test('a publish error passes through and the staged file is discarded', () => {
    const publishError = new Error('disk full');
    const file = memoryFile(pretty(CONFIG), {publishError, discardError: new Error('discard failed')});
    assert.throws(() => createCliConfig(file).updateProvider('claude', disable), e => e === publishError);
    assert.equal(file.discarded, 1);
    assert.equal(file.load('/a/config.json'), pretty(CONFIG));
});

test('read gives the parsed config, or null when it is missing or invalid', () => {
    assert.deepEqual(createCliConfig(memoryFile(pretty(CONFIG))).read(), CONFIG);
    assert.equal(createCliConfig(memoryFile(null)).read(), null);
    assert.equal(createCliConfig(memoryFile('{nope')).read(), null);
});

test('only cliconfig.js names the config file, comments apart', () => {
    const dir = new URL('../usagebar@felipearosr.github.io/', import.meta.url);
    // Claude Code's own ~/.claude/.config.json (planlabel.js) is another file.
    const naming = fs.readdirSync(dir).filter(name => name.endsWith('.js') &&
        fs.readFileSync(new URL(name, dir), 'utf8').split('\n')
            .some(line => !/^\s*\/\//.test(line) && /(?<!\.)config\.json/.test(line)));
    assert.deepEqual(naming, ['cliconfig.js']);
});
