// Serve child lifecycle, independent of GJS so races can be tested without timers.
import {MEMORY_CHECK_SECS, MemoryWatch} from './servememory.js';

const HEALTHY_SECS = 30;
const KILL_GRACE_SECS = 3;
// A serve that fills up again right away would otherwise be restarted every few
// minutes, and each restart throws away the log scan serve was working on.
export const MEMORY_RESTART_GAP_SECS = 600;

export class ServeSupervisor {
    // deps: pickPort(), spawn(argv, env) -> {wait(cb), terminate(), kill()},
    // addTimeout(seconds, cb), removeTimeout(id), now() in milliseconds,
    // and optionally actionToken() -> a fresh random secret per spawn.
    //
    // The spawned object may also have readMemory(cb), which calls cb once,
    // later, with parseServeMemory's result or null. With it, a serve stuck at
    // its memory limit is restarted, though not while the optional busy() says
    // that an account action is running: a restart would cut it off.
    //
    // The action token gates serve's mutating routes (account actions):
    // each spawn gets a new one in USAGEBAR_SERVE_ACTION_TOKEN, and only
    // this extension, which sends it back in X-UsageBar-Action-Token, can
    // use them. It is never logged.
    constructor(binary, interval, onState, deps, requestTimeoutSecs) {
        this._binary = binary;
        this._interval = interval;
        this._onState = onState;
        this._deps = deps;
        this._requestTimeoutSecs = requestTimeoutSecs;
        this._enabled = false;
        this._proc = null;
        this._restartId = 0;
        this._backoff = 2;
        this._killIds = new Map();
        this._watch = null; // memory checks of the current child
        this._lastMemoryRestart = null;
        this.port = 0;
        this.actionToken = null;
    }

    restart(interval) {
        this._interval = interval;
        this.stop();
        this.start();
    }

    start() {
        if (this._enabled)
            return;
        this._enabled = true;
        this._spawn();
    }

    _spawn() {
        this.port = 0;
        this.actionToken = null;
        try {
            this.port = this._deps.pickPort();
        } catch (e) {
            this._onState(null, `no free loopback port: ${e.message}`);
            this._scheduleRestart();
            return;
        }
        // A token that can't be made (say /dev/urandom unreadable) starts
        // serve without one: it then refuses the account actions and
        // doesn't advertise them, but usage keeps working.
        let actionToken = null;
        try {
            actionToken = this._deps.actionToken?.() ?? null;
        } catch {
            actionToken = null;
        }
        let proc;
        try {
            proc = this._deps.spawn([
                this._binary, 'serve',
                '--port', String(this.port),
                '--refresh-interval', String(this._interval),
                '--request-timeout', String(this._requestTimeoutSecs),
            ], actionToken ? {USAGEBAR_SERVE_ACTION_TOKEN: actionToken} : {});
        } catch (e) {
            this.port = 0;
            this._onState(null, `failed to start codexbar serve: ${e.message}`);
            this._scheduleRestart();
            return;
        }
        const spawnedAt = this._deps.now();
        this._proc = proc;
        this.actionToken = actionToken;
        const watch = proc.readMemory
            ? {proc, memory: new MemoryWatch(), timerId: 0, restarting: false} : null;
        proc.wait(() => {
            // Clean up this child's timer even if a restart has replaced it.
            const killId = this._killIds.get(proc);
            if (killId) {
                this._deps.removeTimeout(killId);
                this._killIds.delete(proc);
            }
            if (this._proc !== proc)
                return;
            this._stopWatch();
            this._proc = null;
            this.port = 0;
            this.actionToken = null;
            if (this._enabled) {
                if (this._deps.now() - spawnedAt >= HEALTHY_SECS * 1000)
                    this._backoff = 2;
                // A memory restart has already reported its reason.
                if (!watch?.restarting)
                    this._onState(null, 'codexbar serve exited — restarting…');
                this._scheduleRestart();
            }
        });
        if (watch) {
            this._watch = watch;
            this._scheduleMemoryCheck(watch);
        }
        // Readiness is handled by the fetch retry loop, not a /health gate.
        this._onState(this.port, '');
    }

    // The next check is armed only after the previous answer, so slow reads
    // never pile up on a busy disk.
    _scheduleMemoryCheck(watch) {
        watch.timerId = this._deps.addTimeout(MEMORY_CHECK_SECS, () => {
            watch.timerId = 0;
            let answered = false;
            const answer = memory => {
                // Once per check, and not for a child that is gone or retiring.
                if (answered || this._watch !== watch)
                    return;
                answered = true;
                this._checkMemory(watch, memory);
            };
            try {
                watch.proc.readMemory(answer);
            } catch {
                answer(null);
            }
        });
    }

    _checkMemory(watch, memory) {
        const now = this._deps.now();
        const stuck = watch.memory.sample(memory, now);
        const last = this._lastMemoryRestart;
        const tooSoon = last !== null && now - last < MEMORY_RESTART_GAP_SECS * 1000;
        if (!stuck || tooSoon || this._deps.busy?.()) {
            this._scheduleMemoryCheck(watch);
            return;
        }
        this._lastMemoryRestart = now;
        watch.restarting = true;
        this._stopWatch();
        this.port = 0;
        this.actionToken = null;
        // The exit callback spawns the replacement, so two never run at once.
        this._retire(watch.proc);
        this._onState(null, 'codexbar serve is stuck at its memory limit — restarting…');
    }

    _stopWatch() {
        if (this._watch?.timerId)
            this._deps.removeTimeout(this._watch.timerId);
        this._watch = null;
    }

    _scheduleRestart() {
        if (!this._enabled || this._restartId)
            return;
        this._restartId = this._deps.addTimeout(this._backoff, () => {
            this._restartId = 0;
            this._backoff = Math.min(this._backoff * 2, 30);
            if (this._enabled)
                this._spawn();
        });
    }

    stop() {
        this._enabled = false;
        this.port = 0;
        this.actionToken = null;
        if (this._restartId) {
            this._deps.removeTimeout(this._restartId);
            this._restartId = 0;
        }
        this._stopWatch();
        if (this._proc)
            this._retire(this._proc);
    }

    // SIGTERM now, SIGKILL if the child is still there after the grace period.
    _retire(proc) {
        if (this._killIds.has(proc))
            return;
        proc.terminate();
        // Each retiring child owns its timer, including across rapid restarts.
        // These sources may outlive disable() by up to 3 s intentionally;
        // a child's exit callback removes its timer as soon as it exits.
        const killId = this._deps.addTimeout(KILL_GRACE_SECS, () => {
            this._killIds.delete(proc);
            proc.kill();
        });
        this._killIds.set(proc, killId);
    }
}
