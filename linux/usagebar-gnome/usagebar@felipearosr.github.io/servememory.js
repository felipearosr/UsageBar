// Detects a serve that is stuck at its memory limit (servelimit.js). Near the
// limit the kernel can evict and re-read file pages for an hour without
// killing serve, which keeps the disk busy the whole time.
//
// Hitting the limit is not enough: a large but harmless log scan does that too,
// and re-reads pages as well, but it keeps plenty of file cache. Memory
// pressure (PSI) stays near 0 in both cases, so it can't tell them apart.

export const MEMORY_CHECK_SECS = 30;

// About two minutes at MEMORY_CHECK_SECS: longer than a short spike, much
// shorter than the hour the disk would otherwise stay busy.
export const STUCK_SAMPLES = 4;

// A stuck serve has almost no file cache left, a busy scan has plenty. An
// eighth of the limit (192 MB of 1536 MB) sits between the two.
export const LOW_CACHE_DIVISOR = 8;

// Evicted pages read back per second, 8 MB/s with 4 KB pages: enough to load
// the disk, and more than the odd page a small cache has to fetch again.
export const STUCK_REFAULTS_PER_SEC = 2000;

// The path in the cgroup v2 line of a /proc/<pid>/cgroup text, or null.
function cgroupPath(text) {
    return /^0::(\/.*)$/m.exec(text ?? '')?.[1] ?? null;
}

// The directory of serve's own cgroup, or null when it has none: in the
// shell's cgroup the numbers would be those of the whole desktop.
export function serveCgroupDir(serveCgroup, shellCgroup) {
    const serve = cgroupPath(serveCgroup);
    const shell = cgroupPath(shellCgroup);
    if (!serve || !shell || serve === '/' || serve === shell)
        return null;
    return `/sys/fs/cgroup${serve}`;
}

function parseCount(text) {
    const digits = /^\s*(\d+)\s*$/.exec(text ?? '')?.[1];
    return digits === undefined ? null : Number(digits);
}

// The value of a "key value" line, or null.
function field(text, key) {
    const line = (text ?? '').split('\n').find(l => l.startsWith(`${key} `));
    return line === undefined ? null : parseCount(line.slice(key.length));
}

// Takes the texts of memory.max, memory.events and memory.stat. Null when a
// number is missing, or when there is no limit to be stuck at ("max").
export function parseServeMemory({max, events, stat}) {
    const limit = parseCount(max);
    const limitHits = field(events, 'max');
    const fileCache = field(stat, 'file');
    const refaultFile = field(stat, 'workingset_refault_file');
    const refaultAnon = field(stat, 'workingset_refault_anon');
    if ([limit, limitHits, fileCache, refaultFile, refaultAnon].includes(null))
        return null;
    return {limit, limitHits, fileCache, refaults: refaultFile + refaultAnon};
}

// Follows one serve process; its replacement needs a new watch.
export class MemoryWatch {
    constructor() {
        this._last = null;
        this._stuck = 0;
    }

    // Takes a parseServeMemory result. True once serve has been stuck for
    // STUCK_SAMPLES intervals in a row, and for as long as it stays stuck.
    sample(memory, nowMs) {
        const last = this._last;
        this._last = memory ? {memory, nowMs} : null;
        this._stuck = memory && last && isStuck(last, this._last) ? this._stuck + 1 : 0;
        return this._stuck >= STUCK_SAMPLES;
    }
}

function isStuck(from, to) {
    const secs = (to.nowMs - from.nowMs) / 1000;
    return secs > 0 &&
        to.memory.limitHits > from.memory.limitHits &&
        to.memory.fileCache < to.memory.limit / LOW_CACHE_DIVISOR &&
        to.memory.refaults - from.memory.refaults >= STUCK_REFAULTS_PER_SEC * secs;
}
