// The codexbar CLI's config.json: where it is, and how to change one provider
// in it without losing what the CLI or the user wrote. Dependency-free so the
// Node tests can exercise it without GJS; cliconfigfs.js is its file access.

const ATTEMPTS = 3;

// Expands "~" and "~/…". The CLI also expands "~user/…"; that needs the user
// database, so here it is left as it is.
function expandHome(path, home) {
    return path === '~' || path.startsWith('~/') ? `${home}${path.slice(1)}` : path;
}

// The paths config.json can have, in order of preference. The same rule as
// defaultURL in CodexBarConfigStore.swift: keep the two in step, or UsageBar
// edits a file the CLI doesn't read.
export function configCandidates({env, home}) {
    const override = expandHome((env.CODEXBAR_CONFIG ?? '').trim(), home);
    if (override)
        return [override];
    const xdg = expandHome((env.XDG_CONFIG_HOME ?? '').trim(), home);
    if (xdg.startsWith('/'))
        return [`${xdg.replace(/\/+$/, '')}/codexbar/config.json`];
    return [`${home}/.config/codexbar/config.json`, `${home}/.codexbar/config.json`];
}

// The path the CLI uses now. When there is no file yet, the one it would create.
export function resolveConfigPath({env, home, exists}) {
    const candidates = configCandidates({env, home});
    return candidates.find(path => exists(path)) ?? candidates[0];
}

// The path as messages show it, with the home directory as "~".
export function displayPath(path, home) {
    return path === home || path.startsWith(`${home}/`) ? `~${path.slice(home.length)}` : path;
}

// code: 'unreadable' (missing, unreadable or not JSON) or 'conflict' (someone
// else changed the file during every attempt).
export class CliConfigError extends Error {
    constructor(code, message, options) {
        super(message, options);
        this.name = 'CliConfigError';
        this.code = code;
    }
}

// `file` is the synchronous file access:
//   path()             the config's path now
//   load(path)         its text; throws when it can't be read
//   stage(path, text)  writes the text beside the file and returns
//                      {publish(), discard()}; publish puts it in place in one step
export function createCliConfig(file) {
    return {
        // The parsed config, or null when it is missing or broken.
        read() {
            try {
                return JSON.parse(file.load(file.path()));
            } catch {
                return null;
            }
        },

        // Changes the first provider with this id. change(entry) returns the
        // new entry, or null to leave the file alone; it runs again when the
        // file changed in the meantime. Returns 'written', 'unchanged' or
        // 'unknown' (no such provider).
        updateProvider(id, change) {
            for (let attempt = 0; attempt < ATTEMPTS; attempt++) {
                const outcome = tryUpdate(file, id, change);
                if (outcome !== 'conflict')
                    return outcome;
            }
            throw new CliConfigError('conflict', 'The codexbar config keeps changing; try again');
        },
    };
}

function tryUpdate(file, id, change) {
    const path = file.path();
    const {text, config} = loadConfig(file, path);
    const providers = config?.providers;
    const index = Array.isArray(providers) ? providers.findIndex(p => p?.id === id) : -1;
    if (index < 0)
        return 'unknown';
    const entry = change(providers[index]);
    if (!entry)
        return 'unchanged';
    providers[index] = entry;

    const staged = file.stage(path, `${JSON.stringify(config, null, 2)}\n`);
    let published = false;
    try {
        // The CLI writes under its own lock (flock on config.json.lock), which
        // can't be taken from GJS. A write between this check and the publish
        // is still lost: checking here narrows the gap, it does not close it.
        if (!isCurrent(file, path, text))
            return 'conflict';
        staged.publish();
        published = true;
        return 'written';
    } finally {
        if (!published)
            discardQuietly(staged);
    }
}

function loadConfig(file, path) {
    try {
        const text = file.load(path);
        return {text, config: JSON.parse(text)};
    } catch (e) {
        throw new CliConfigError('unreadable', e.message, {cause: e});
    }
}

// Whether the config is still the file and the text that were read.
function isCurrent(file, path, text) {
    try {
        return file.path() === path && file.load(path) === text;
    } catch {
        return false;
    }
}

// A leftover staged file is harmless, and its error would hide the one that
// made us discard it.
function discardQuietly(staged) {
    try {
        staged.discard();
    } catch {
        // Nothing to do about it.
    }
}
