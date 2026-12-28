// What the extension reaches outside itself: Claude Code's account config,
// the statusLine feed's status, the CLI's config, terminals and installers,
// notifications, links and the CLI. The extension gets one host when it
// starts; the UI smoke has its own, so a run shows no notification and opens
// no real terminal. Not here: the first run's provider setup, the config
// file's monitor and OpenCode's local cost, which extension.js does itself.
//
// Lookups only: what an answer means is the extension's business.

import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';

import {createCliRunner} from './cliprocess.js';
import {codexbarConfigPath, readFeedStatus} from './statuslinefeedfs.js';

export function createGnomeHost() {
    return {readTextFile, feedStatus, cliConfig, findProgram, notify, openUri, createCli: () => createCliRunner()};
}

// Resolves to {text}, {missing: true} or {error}, also when cancelled.
function readTextFile(path, cancellable = null) {
    return new Promise(resolve => {
        Gio.File.new_for_path(path).load_contents_async(cancellable, (file, res) => {
            try {
                const [, bytes] = file.load_contents_finish(res);
                resolve({text: new TextDecoder().decode(bytes)});
            } catch (error) {
                resolve(error.matches?.(Gio.IOErrorEnum, Gio.IOErrorEnum.NOT_FOUND)
                    ? {missing: true} : {error});
            }
        });
    });
}

// The Claude statusLine feed's status, or null when it can't be read.
function feedStatus() {
    try {
        return readFeedStatus();
    } catch {
        return null;
    }
}

// The CLI's config.json, parsed, or null when it can't be read.
function cliConfig() {
    try {
        const [, bytes] = GLib.file_get_contents(codexbarConfigPath());
        return JSON.parse(new TextDecoder().decode(bytes));
    } catch {
        return null;
    }
}

// A program's path, or null. Provider CLIs and installers (codex, claude,
// uv, ...) often live outside GNOME Shell's PATH, so the usual directories
// are searched too; pathOnly leaves those out, for terminals.
function findProgram(name, {pathOnly = false} = {}) {
    const inPath = GLib.find_program_in_path(name);
    if (inPath || pathOnly)
        return inPath;
    const home = GLib.get_home_dir();
    for (const dir of [`${home}/.local/bin`, `${home}/.bun/bin`, `${home}/.npm-global/bin`,
        '/home/linuxbrew/.linuxbrew/bin', '/usr/local/bin']) {
        const p = `${dir}/${name}`;
        if (GLib.file_test(p, GLib.FileTest.IS_EXECUTABLE))
            return p;
    }
    return null;
}

function notify(title, body, {sound = false} = {}) {
    Main.notify(title, body);
    if (sound) {
        global.display.get_sound_player()
            .play_from_theme('dialog-warning', 'UsageBar alert', null);
    }
}

function openUri(uri) {
    Gio.AppInfo.launch_default_for_uri(uri, null);
}
