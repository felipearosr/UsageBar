// The GLib side of clirunner.js: finds the codexbar CLI, starts it with
// Gio.Subprocess and times it. Shared by the extension and Settings, so both
// always run the same CLI. What an exit means is the runner's business.

import Gio from 'gi://Gio';
import GLib from 'gi://GLib';

import {findCodexbar} from './cli.js';
import {CliRunner} from './clirunner.js';

export function findBinary() {
    return findCodexbar({
        getenv: name => GLib.getenv(name),
        isExecutable: file => GLib.file_test(file, GLib.FileTest.IS_EXECUTABLE),
        findInPath: name => GLib.find_program_in_path(name),
        home: GLib.get_home_dir(),
    });
}

// stdin is always a pipe, closed right away without input, so nothing the CLI
// runs can wait for an answer nobody can type.
function spawn({argv, stdin}, done) {
    const proc = Gio.Subprocess.new(argv,
        Gio.SubprocessFlags.STDIN_PIPE | Gio.SubprocessFlags.STDOUT_PIPE |
        Gio.SubprocessFlags.STDERR_PIPE);
    proc.communicate_utf8_async(stdin, null, (p, res) => {
        let result = null;
        let failure = null;
        try {
            const [, stdout, stderr] = p.communicate_utf8_finish(res);
            result = {status: p.get_if_exited() ? p.get_exit_status() : null, stdout, stderr};
        } catch (e) {
            failure = e;
        }
        done(result, failure);
    });
    return {kill: () => proc.force_exit()};
}

function addTimeout(secs, cb) {
    const id = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, secs, () => {
        cb();
        return GLib.SOURCE_REMOVE;
    });
    return () => GLib.source_remove(id);
}

// find: replaces the lookup, for a test run that must not see the real CLI.
export function createCliRunner({find = findBinary} = {}) {
    return new CliRunner({findBinary: find, spawn, addTimeout});
}
