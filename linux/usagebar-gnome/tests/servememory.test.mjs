import test from 'node:test';
import assert from 'node:assert/strict';
import {
    LOW_CACHE_DIVISOR, MemoryWatch, STUCK_REFAULTS_PER_SEC, STUCK_SAMPLES, parseServeMemory, serveCgroupDir,
} from '../usagebar@felipearosr.github.io/servememory.js';

const SHELL = '0::/user.slice/user-1000.slice/user@1000.service/session.slice/org.gnome.Shell@wayland.service\n';
const SCOPE = '/user.slice/user-1000.slice/user@1000.service/app.slice/run-r1.scope';

test('the cgroup directory comes from the v2 line of serve', () => {
    assert.equal(serveCgroupDir(`0::${SCOPE}\n`, SHELL), `/sys/fs/cgroup${SCOPE}`);
    assert.equal(serveCgroupDir(`4:memory:/other\n0::${SCOPE}\n`, SHELL), `/sys/fs/cgroup${SCOPE}`);
});

test('there is no cgroup directory without a scope of its own', () => {
    assert.equal(serveCgroupDir(SHELL, SHELL), null);
    assert.equal(serveCgroupDir('0::/\n', SHELL), null);
    assert.equal(serveCgroupDir('4:memory:/other\n', SHELL), null);
    assert.equal(serveCgroupDir(`0::${SCOPE}\n`, '4:memory:/other\n'), null);
    assert.equal(serveCgroupDir('', SHELL), null);
    assert.equal(serveCgroupDir(null, null), null);
});

const FILES = {
    max: '1610612736\n',
    events: 'low 0\nhigh 0\nmax 4321\noom 0\noom_kill 0\noom_group_kill 0\n',
    stat: 'anon 1500000000\nfile 2097152\nfile_mapped 7\ninactive_file 8\n' +
        'workingset_refault_anon 30\nworkingset_refault_file 400\nworkingset_activate_file 9\n',
};

test('the memory files give the limit, its hits, the file cache and all refaults', () => {
    assert.deepEqual(parseServeMemory(FILES),
        {limit: 1610612736, limitHits: 4321, fileCache: 2097152, refaults: 430});
});

test('no limit, or a missing or broken number, gives null', () => {
    for (const broken of [
        {max: 'max\n'}, {max: ''}, {max: undefined}, {max: '12x'},
        {events: 'low 0\noom 0\n'}, {events: 'max many\n'}, {events: null},
        {stat: FILES.stat.replace('file 2097152\n', '')},
        {stat: FILES.stat.replace('workingset_refault_anon 30\n', '')},
        {stat: FILES.stat.replace('workingset_refault_file 400\n', '')},
        {stat: undefined},
    ])
        assert.equal(parseServeMemory({...FILES, ...broken}), null, JSON.stringify(broken));
});

const LIMIT = 1610612736;
const SECS = 30;

// Feeds one reading per interval; each step overrides what a stuck one adds.
function feed(steps) {
    const watch = new MemoryWatch();
    let now = 0;
    let limitHits = 0;
    let refaults = 0;
    return steps.map(step => {
        now += SECS * 1000;
        if (step === null)
            return watch.sample(null, now);
        limitHits += step.hits ?? 1;
        refaults += step.refaults ?? STUCK_REFAULTS_PER_SEC * SECS;
        return watch.sample({limit: LIMIT, limitHits, fileCache: step.fileCache ?? 0, refaults}, now);
    });
}
const stuck = n => Array(n).fill({});

test('serve is stuck after enough stuck intervals in a row, and stays so', () => {
    assert.deepEqual(feed(stuck(STUCK_SAMPLES + 2)), [...Array(STUCK_SAMPLES).fill(false), true, true]);
});

test('an interval is calm without limit hits, with enough file cache or with few refaults', () => {
    for (const calm of [
        {hits: 0},
        {fileCache: LIMIT / LOW_CACHE_DIVISOR},
        {refaults: STUCK_REFAULTS_PER_SEC * SECS - 1},
    ]) {
        assert.ok(!feed(Array(20).fill(calm)).includes(true), JSON.stringify(calm));
        // One calm interval starts the count again.
        assert.deepEqual(feed([...stuck(STUCK_SAMPLES), calm, ...stuck(STUCK_SAMPLES)]),
            [...Array(STUCK_SAMPLES * 2).fill(false), true], JSON.stringify(calm));
    }
});

test('a null reading resets the count and needs a new first reading', () => {
    assert.deepEqual(feed([...stuck(STUCK_SAMPLES), null, ...stuck(STUCK_SAMPLES + 1)]),
        [...Array(STUCK_SAMPLES * 2 + 1).fill(false), true]);
});

test('two readings at the same time are not a stuck interval', () => {
    const watch = new MemoryWatch();
    for (let i = 0; i < 10; i++)
        assert.equal(watch.sample({limit: LIMIT, limitHits: i, fileCache: 0, refaults: i * 1e6}, 1000), false);
});
