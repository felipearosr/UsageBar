// The codexbar CLI the extension drives: where it is looked up, how its
// version is read, the first-run provider setup, and the commands
// clirunner.js runs. The extension never
// installs or updates the CLI; the user installs it (onboarding.js's
// INSTALL_URL links to the instructions).
// Free of GJS so the Node tests can exercise it.

import {readReport} from './clicompat.js';

// The .deb/.rpm ship the fork's CLI (upstream + `codexbar sync`) here, so a
// separate upstream `codexbar` on PATH never shadows it.
export const PACKAGED_BIN = '/usr/libexec/usagebar/codexbar';

// The command names the CLI is installed under, in lookup order: the fork's
// own `usagebar`, then `codexbar`, which the fork's older installs use and
// upstream's CLI uses too (clicompat.js tells the two apart).
export const COMMAND_NAMES = ['usagebar', 'codexbar'];

// The single definition of CLI lookup. Order: $CODEXBAR_BIN when it names an
// executable (set but unusable falls through, it never means "missing"), the
// packaged CLI, then for each command name PATH and the usual install
// directories a GNOME Shell PATH may lack, so any `usagebar` wins over a
// `codexbar`. `env` supplies the GLib lookups (getenv, isExecutable,
// findInPath, home) so the extension and the preferences window resolve the
// very same binary.
export function findCodexbar(env) {
    const explicit = env.getenv('CODEXBAR_BIN');
    if (explicit && env.isExecutable(explicit))
        return explicit;
    if (env.isExecutable(PACKAGED_BIN))
        return PACKAGED_BIN;
    for (const name of COMMAND_NAMES) {
        const inPath = env.findInPath(name);
        if (inPath)
            return inPath;
        for (const dir of [`${env.home}/.local/bin`,
            '/home/linuxbrew/.linuxbrew/bin', '/usr/local/bin']) {
            const p = `${dir}/${name}`;
            if (env.isExecutable(p))
                return p;
        }
    }
    return null;
}

// `codexbar --version` prints "CodexBar 0.69.0"; returns "0.69.0", or the
// first non-empty line when it has no version number, or null.
export function parseCliVersion(stdout) {
    const line = (stdout ?? '').split('\n').map(l => l.trim()).find(Boolean);
    if (!line)
        return null;
    return line.match(/\d+(?:\.\d+)+\S*/)?.[0] ?? line;
}

// First run: the claude provider needs the OAuth source on Linux; the CLI's
// default source drops per-model limits and the plan badge. Returns a new
// config, or null when nothing changes (an explicit source is the user's).
export function withClaudeOAuth(config) {
    const providers = config?.providers;
    if (!Array.isArray(providers))
        return null;
    const index = providers.findIndex(p => p?.id === 'claude');
    if (index < 0 || !providers[index].enabled || providers[index].source)
        return null;
    const next = providers.slice();
    next[index] = {...providers[index], source: 'oauth'};
    return {...config, providers: next};
}

// ---------- verbs for clirunner.js ----------

// The provider list as the CLI prints it, or null when it isn't a list.
export function providersVerb() {
    return {
        args: ['config', 'providers', '--format', 'json'],
        parse: ({json}) => Array.isArray(json) ? json : null,
    };
}

export function setEnabledVerb(provider, enabled) {
    return {args: ['config', enabled ? 'enable' : 'disable', '--provider', provider], write: true};
}

// Which source the CLI actually used for a provider, and its error if any.
// failure is set when the CLI never answered, which says nothing about either.
export function usageVerb(provider) {
    return {
        args: ['usage', '--provider', provider, '--json'],
        timeoutSecs: 120,
        parse: ({json, failure}) => {
            const row = Array.isArray(json) ? json[0] : null;
            return {
                source: row?.source ?? null,
                error: row?.error?.message ?? (typeof row?.error === 'string' ? row.error : null),
                failure,
            };
        },
    };
}

export function versionJsonVerb() {
    return {args: ['--version', '--json'], timeoutSecs: 20};
}

export function versionTextVerb() {
    return {args: ['--version'], timeoutSecs: 20};
}

// The CLI's capability report (clicompat.js), or null from a CLI without one.
export function capabilityReportVerb() {
    return {...versionJsonVerb(), parse: ({json}) => readReport(json)};
}

// The installed CLI's version and capability report, each null when unknown.
// An older or upstream CLI prints plain text for the JSON form or fails on it,
// so the text form is asked next, for the version only. `answered` is false
// when the JSON form never finished: a missing report then says nothing.
export async function readCliInfo(runner) {
    const result = await runner.run(versionJsonVerb());
    const report = readReport(result.json);
    const answered = !result.failure;
    const version = typeof result.json?.version === 'string' ? parseCliVersion(result.json.version) : null;
    if (version)
        return {version, report, answered};
    // Asking again can't help without a CLI or after close().
    if (result.failure === 'missing' || result.failure === 'cancelled')
        return {version: null, report, answered};
    const text = await runner.run(versionTextVerb());
    const found = text.ok ? parseCliVersion(text.stdout) : null;
    // A local build without a VERSION file prints only its name.
    return {version: /\d/.test(found ?? '') ? found : null, report, answered};
}

export async function readCliVersion(runner) {
    return (await readCliInfo(runner)).version;
}
