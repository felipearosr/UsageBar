import test from 'node:test';
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {chmodSync, mkdtempSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {
    SERVE_CPU_WEIGHT, SERVE_MEMORY_MAX, SERVE_SLICE, SERVE_SWAP_MAX, limitedArgv,
} from '../usagebar@felipearosr.github.io/servelimit.js';

// Runs limitedArgv(argv) with only a stub systemd-run (or none) on PATH.
function run(argv, stub) {
    const dir = mkdtempSync(join(tmpdir(), 'servelimit-'));
    try {
        if (stub) {
            writeFileSync(join(dir, 'systemd-run'), stub);
            chmodSync(join(dir, 'systemd-run'), 0o755);
        }
        const [file, ...args] = limitedArgv(argv);
        return spawnSync(file, args, {env: {PATH: dir, TOKEN: 'secret'}, encoding: 'utf8'});
    } finally {
        rmSync(dir, {recursive: true});
    }
}

const PRINT = ['/bin/sh', '-c', 'echo "$LIMITS|$TOKEN|$1|$$"', 'x', 'an arg; with $shell chars'];
// Records its properties, then execs the command after `--`, as --scope does.
const STUB = `#!/bin/sh
while [ "$1" != -- ]; do
    case "$1" in --slice=*) LIMITS="$LIMITS $1" ;; esac
    case "$2" in Memory*|CPUWeight*) LIMITS="$LIMITS $2" ;; esac
    shift
done
shift
export LIMITS
[ "$1" = true ] && exit 0
exec "$@"
`;

test('serve runs in a scope with memory limits and a low CPU weight, keeping pid, arguments and environment', () => {
    const r = run(PRINT, STUB);
    assert.equal(r.stdout,
        ` --slice=${SERVE_SLICE} MemoryMax=${SERVE_MEMORY_MAX} MemorySwapMax=${SERVE_SWAP_MAX}` +
        ` CPUWeight=${SERVE_CPU_WEIGHT}` +
        `|secret|an arg; with $shell chars|${r.pid}\n`);
});

test('serve still starts, without a limit, when systemd-run is missing or fails', () => {
    for (const stub of [null, '#!/bin/sh\nexit 1\n']) {
        const r = run(PRINT, stub);
        assert.equal(r.stdout, `|secret|an arg; with $shell chars|${r.pid}\n`);
        assert.equal(r.status, 0);
    }
});
