// The GLib side of cliconfig.js: the one place that opens the codexbar CLI's
// config.json, for the extension, its host and Settings. Synchronous: it is a
// small local file, read and written on a user's action, at the first run or
// when it changes.

import Gio from 'gi://Gio';
import GLib from 'gi://GLib';

import {configCandidates, createCliConfig, displayPath, resolveConfigPath} from './cliconfig.js';

const decoder = new TextDecoder();
const encoder = new TextEncoder();

function location() {
    return {
        env: {
            CODEXBAR_CONFIG: GLib.getenv('CODEXBAR_CONFIG'),
            XDG_CONFIG_HOME: GLib.getenv('XDG_CONFIG_HOME'),
        },
        home: GLib.get_home_dir(),
    };
}

function fileExists(p) {
    return GLib.file_test(p, GLib.FileTest.EXISTS);
}

// The CLI may create the file it prefers later on, so this is looked up on
// every use.
function path() {
    return resolveConfigPath({...location(), exists: fileExists});
}

function load(from) {
    const [, bytes] = GLib.file_get_contents(from);
    return decoder.decode(bytes);
}

// The config can hold API keys and cookies. The new text goes into a new file
// only its owner can read, which then replaces the old one, so a config that
// others could read is not readable any more either. DURABLE flushes the new
// file before the rename, as CONSISTENT alone does only when overwriting.
function stage(target, text) {
    const staged = `${target}.usagebar-${GLib.uuid_string_random()}`;
    GLib.file_set_contents_full(staged, encoder.encode(text),
        GLib.FileSetContentsFlags.CONSISTENT | GLib.FileSetContentsFlags.DURABLE, 0o600);
    return {
        publish() {
            Gio.File.new_for_path(staged).move(Gio.File.new_for_path(target),
                Gio.FileCopyFlags.OVERWRITE | Gio.FileCopyFlags.NO_FALLBACK_FOR_MOVE, null, null);
        },
        discard() {
            GLib.unlink(staged);
        },
    };
}

// Calls back on every change, several times per write. Watches the current path
// and the ones the CLI would switch to if they appeared. Not the older ones:
// GIO polls for a missing directory every few seconds. Returns a function that
// stops watching; keep it, since the monitors live only as long as it does.
function watch(callback) {
    const monitors = [];
    const candidates = configCandidates(location());
    for (const candidate of candidates.slice(0, candidates.indexOf(path()) + 1)) {
        try {
            const monitor = Gio.File.new_for_path(candidate).monitor_file(Gio.FileMonitorFlags.WATCH_MOVES, null);
            monitor.connect('changed', () => callback());
            monitors.push(monitor);
        } catch {
            // No monitor: the regular poll still picks changes up.
        }
    }
    return () => monitors.splice(0).forEach(monitor => monitor.cancel());
}

export const cliConfig = {
    path,
    exists: () => fileExists(path()),
    // For messages: the path with the home directory as "~".
    displayPath: () => displayPath(path(), GLib.get_home_dir()),
    ...createCliConfig({path, load, stage}),
    watch,
};
