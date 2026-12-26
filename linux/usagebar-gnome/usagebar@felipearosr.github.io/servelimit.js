// Memory limit and CPU weight for the serve child. Without them, serve shares
// gnome-shell's cgroup: it can grow until the whole desktop swaps, and its log
// scans compete with the shell for the CPU.

// Serve normally uses about 600 MB. Past the limit the kernel kills it and
// ServeSupervisor starts a fresh one. It can also get stuck just under the
// limit: servememory.js notices that.
export const SERVE_MEMORY_MAX = '1536M';
export const SERVE_SWAP_MAX = '512M';
// Serve is background work, so it gives way when the CPU is busy; on an idle
// CPU it still runs at full speed. A weight only counts among siblings, and the
// shell runs in session.slice: the slice (weight 30 in systemd's own unit)
// ranks serve below the shell and apps, the scope's weight (default 100) below
// other background work.
export const SERVE_SLICE = 'background.slice';
export const SERVE_CPU_WEIGHT = 20;

const SCOPE = `systemd-run --user --scope --quiet --collect --slice=${SERVE_SLICE} ` +
    `-p MemoryMax=${SERVE_MEMORY_MAX} -p MemorySwapMax=${SERVE_SWAP_MAX} ` +
    `-p CPUWeight=${SERVE_CPU_WEIGHT}`;

// In its own scope serve is no longer in gnome-shell's cgroup, so it would
// outlive a logout or a shell crash. Binding the scope to the service the
// shell runs in stops serve with it, as before. A shell outside a user service
// (the dev kit in a terminal) has nothing to bind to.
//
// Every step execs, so the spawned pid ends up being serve itself and signals
// reach it. The trial run makes serve start without a limit where systemd-run
// is missing or has no user manager to talk to.
const SCRIPT = `
bind=
read -r cgroup < /proc/self/cgroup
case "$cgroup" in
    */user@*.service/*.service) unit="\${cgroup##*/}"; bind="-p BindsTo=$unit -p After=$unit" ;;
esac
if ${SCOPE} $bind -- true 2>/dev/null; then exec ${SCOPE} $bind -- "$@"; fi
exec "$@"`;

export function limitedArgv(argv) {
    return ['/bin/sh', '-c', SCRIPT, 'usagebar-serve', ...argv];
}
