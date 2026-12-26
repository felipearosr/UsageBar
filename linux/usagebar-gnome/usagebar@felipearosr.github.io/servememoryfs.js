// The Gio side of servememory.js: reads the memory files of serve's scope.
// Async, because this runs in the shell while the disk may be saturated.

import Gio from 'gi://Gio';

import {parseServeMemory, serveCgroupDir} from './servememory.js';

function readTexts(paths, cancellable, cb) {
    const texts = [];
    const next = () => {
        if (texts.length === paths.length) {
            cb(texts);
            return;
        }
        Gio.File.new_for_path(paths[texts.length]).load_contents_async(cancellable, (file, res) => {
            try {
                const [, bytes] = file.load_contents_finish(res);
                texts.push(new TextDecoder().decode(bytes));
            } catch {
                cb(null);
                return;
            }
            next();
        });
    };
    next();
}

// Calls cb once with parseServeMemory's result, or null when serve is gone,
// has no scope of its own, or the files can't be read.
export function readServeMemory(pid, cancellable, cb) {
    if (!pid) {
        cb(null);
        return;
    }
    readTexts([`/proc/${pid}/cgroup`, '/proc/self/cgroup'], cancellable, cgroups => {
        const dir = cgroups && serveCgroupDir(...cgroups);
        if (!dir) {
            cb(null);
            return;
        }
        readTexts(['max', 'events', 'stat'].map(name => `${dir}/memory.${name}`), cancellable, texts => {
            cb(texts && parseServeMemory({max: texts[0], events: texts[1], stat: texts[2]}));
        });
    });
}
