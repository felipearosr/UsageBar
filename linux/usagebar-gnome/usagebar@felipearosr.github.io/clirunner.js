// The one way the extension runs the codexbar CLI for a single command: a
// verb goes in, one result shape comes out, whatever went wrong. cli.js and
// syncprefs.js hold the verbs. The process and the timer are injected, so the
// Node tests can exercise all of this without GJS.
//
// findBinary(): the CLI's absolute path, or null.
// spawn({argv, stdin}, done): starts a process and answers {kill()}; throws
// when it can't start. stdin is a string, or null for a closed one. It calls
// done({status, stdout, stderr}) once, where status is null after a signal,
// or done(null, error) when the output couldn't be read.
// addTimeout(secs, cb): starts a timer and answers a function cancelling it.

// Fixed sentences: a system error's own text can quote the command line, and
// that can hold an Enrollment Token.
const FAILURE_MESSAGES = {
    missing: 'The codexbar CLI wasn’t found.',
    spawn: 'The codexbar CLI couldn’t be run.',
    timeout: 'The codexbar CLI took too long to answer.',
    cancelled: 'The codexbar CLI run was cancelled.',
    parse: 'The codexbar CLI’s answer couldn’t be read.',
};

function parseOrNull(text) {
    try {
        return JSON.parse(text);
    } catch {
        return null;
    }
}

// The JSON in a CLI's stdout, which may follow a log line; null without one.
export function jsonIn(text) {
    const trimmed = String(text ?? '').trim();
    const whole = parseOrNull(trimmed);
    if (whole !== null)
        return whole;
    const start = trimmed.search(/[[{]/);
    return start > 0 ? parseOrNull(trimmed.slice(start)) : null;
}

function failed(failure) {
    return {
        ok: false,
        status: null,
        stdout: '',
        stderr: '',
        json: null,
        failure,
        message: FAILURE_MESSAGES[failure],
    };
}

function finished({status, stdout, stderr}) {
    const ok = status === 0;
    const exit = status === null ? 'ended by a signal' : `exit ${status}`;
    return {
        ok,
        status,
        stdout: stdout ?? '',
        stderr: stderr ?? '',
        // Read on any status: the CLI prints JSON error rows and exits non-zero.
        json: jsonIn(stdout),
        failure: null,
        message: ok ? '' : (stderr ?? '').trim() || exit,
    };
}

function answer(result, parse) {
    if (!parse)
        return result;
    try {
        return parse(result);
    } catch {
        return failed('parse');
    }
}

export class CliRunner {
    constructor({findBinary, spawn, addTimeout}) {
        this._findBinary = findBinary;
        this._spawn = spawn;
        this._addTimeout = addTimeout;
        this._binary = null;
        this._running = new Set();
        this._closed = false;
    }

    // Looked up again while missing, so a CLI installed later is picked up.
    get binary() {
        this._binary ??= this._findBinary() ?? null;
        return this._binary;
    }

    // Never rejects. A verb is {args, stdin, timeoutSecs, write, parse}; a null
    // timeoutSecs means no timeout, the default for a write. Resolves with {ok, status, stdout, stderr,
    // json, failure, message}, or with what the verb's parse makes of that.
    // failure is null for any run that ended by itself, else a key of
    // FAILURE_MESSAGES.
    run({args, stdin = null, write = false, timeoutSecs = write ? null : 60, parse = null}) {
        return new Promise(resolve => {
            let binary = null;
            try {
                binary = this._closed ? null : this.binary;
            } catch {
                // A lookup that fails found nothing.
            }
            if (!binary) {
                resolve(answer(failed(this._closed ? 'cancelled' : 'missing'), parse));
                return;
            }

            const run = {write, child: null, cancelTimer: null, settle: null};
            // Only the first settle counts: a killed child still reports later.
            run.settle = result => {
                if (!this._running.delete(run))
                    return;
                run.cancelTimer?.();
                resolve(answer(result, parse));
            };
            this._running.add(run);
            try {
                // Before spawn, which may call done before it returns.
                if (timeoutSecs !== null)
                    run.cancelTimer = this._addTimeout(timeoutSecs, () => this._stop(run, 'timeout'));
                run.child = this._spawn({argv: [binary, ...args], stdin}, (result, error) =>
                    run.settle(error || !result ? failed('spawn') : finished(result)));
            } catch {
                run.settle(failed('spawn'));
            }
        });
    }

    // Reads end as cancelled. Writes finish and answer: killing one could leave
    // its change half made.
    close() {
        this._closed = true;
        for (const run of [...this._running]) {
            if (run.write) {
                run.cancelTimer?.();
                run.cancelTimer = null;
            } else {
                this._stop(run, 'cancelled');
            }
        }
    }

    // Settles without waiting for the child: a grandchild can hold its pipes
    // open long after the kill.
    _stop(run, failure) {
        if (!this._running.has(run))
            return;
        // A fired timer has nothing left to cancel.
        if (failure === 'timeout')
            run.cancelTimer = null;
        run.settle(failed(failure));
        try {
            run.child?.kill();
        } catch {
            // Already gone.
        }
    }
}
