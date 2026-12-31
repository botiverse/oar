import { spawn, type ChildProcess } from "node:child_process";
import type { Writable } from "node:stream";
import { spawnChecked } from "./diagnostics.js";
import { killGraceMs } from "./process-signals.js";

/*
 * A process OAR owns must not outlive a host that dies without running any
 * cleanup (SIGKILL, a crash, the OOM killer). Nothing in the host runs then
 * (ownership.ts), and on POSIX nothing else ends the runtime or the tools it
 * started: each runtime leads a process group of its own.
 *
 * So each POSIX line process gets a guardian: a `/bin/sh` (about 2 MB, and no
 * dependence on the host's executable, so compiled hosts are covered too) in
 * a session of its own. Its stdin is a pipe from the host, whose every way of
 * ending closes it. It also holds, as fd 3, a duplicate of the runtime's
 * stdin. The runtime's stdin is a socket pair (libuv), so the host's own
 * end() still reaches the runtime as EOF at once. A dead host only closes its
 * descriptors, and the guardian's duplicate keeps the runtime's stdin open: a
 * runtime that would exit on EOF is still alive, with its tree still
 * attached, when the guardian looks at it. Where end() only closes the
 * descriptor (Bun), that duplicate would hide the EOF too: a line "closing"
 * has the guardian let go of it. It first records the runtime's tree, which
 * is what it still knows the tools by if the host dies after the runtime left
 * and before the host's own cleanup ended them. So the release comes after
 * that cleanup (process.ts), not at the runtime's exit.
 *
 * At launch the guardian reads the runtime's start time from the runtime's
 * own row, and only while its parent is the host: a pid whose parent is the
 * host cannot have been recycled. A host killed in the few milliseconds
 * before that read (one `ps`) leaves its runtime uncovered: reparented, it can
 * no longer be told from a recycled pid, so the guardian does nothing. A line "release" means the runtime has
 * exited and the guardian exits quietly, having read no process table. EOF
 * without it means the host is gone. The guardian then records the runtime
 * and its descendants (pid and start), sends SIGTERM to the runtime's group,
 * and after the grace period reads the table again. It sends SIGKILL to the
 * runtime if it is still the same process, to every recorded process whose
 * start still matches, to everything now below any of them (a tool's child
 * started after the runtime exited and the tool was reparented), and to the
 * current group of each, never the host's or its own, as OAR's own
 * signalEntries does. It exits last, closing the runtime's stdin.
 *
 * Windows has no guardian: Node puts each child it does not detach in a job
 * object that the kernel ends with the host, together with every descendant
 * that stays in the job. A descendant started outside the job (`detached`)
 * outlives a killed host there (experiments/host-death-cleanup).
 */
const GUARD_SCRIPT = String.raw`
trap '' HUP INT
root=$1; grace_ms=$2; host=$3
# Only the root, while it is still the host's child: a pid whose parent is the host cannot be a recycled one.
root_start=$(LC_ALL=C TZ=UTC ps -p "$root" -o ppid=,lstart= 2>/dev/null | awk -v h="$host" '$1 == h { $1 = ""; sub(/^ +/, ""); print; exit }')
[ -n "$root_start" ] || exit 0
host_group=$(LC_ALL=C ps -p "$host" -o pgid= 2>/dev/null | tr -d ' ')
[ -n "$host_group" ] || exit 0
table() { LC_ALL=C TZ=UTC ps -A -o pid=,ppid=,pgid=,lstart= 2>/dev/null; }
# Table rows are "pid ppid pgid start...", recorded rows "S pid start...". Prints "K pid" for each process to
# end and "G pgid" for each group to end: the root if it is still the same process, every recorded process
# whose start still matches, everything now below any of them, and the current group of each (never the
# host's, the guardian's own, or a group number 0 or 1), as OAR's own signalEntries does. "T" says that one of
# them is in the runtime's own group.
reach() {
  awk -v r="$root" -v rs="$root_start" -v hg="$host_group" -v me="$$" -v with_groups="$1" '
    $1 == "S" { p = $2; $1 = ""; $2 = ""; sub(/^ +/, ""); want[p] = $0; next }
    { p = $1; ppid[p] = $2; pg[p] = $3; $1 = ""; $2 = ""; $3 = ""; sub(/^ +/, ""); st[p] = $0; kids[ppid[p]] = kids[ppid[p]] " " p }
    END {
      if (st[r] == rs) { live[r] = 1; queue = r }
      for (p in want) if (st[p] == want[p] && !(p in live)) { live[p] = 1; queue = queue " " p }
      while (queue != "") {
        n = split(queue, now, " "); queue = ""
        for (i = 1; i <= n; i++) {
          m = split(kids[now[i]], found, " ")
          for (j = 1; j <= m; j++) if (!(found[j] in live)) { live[found[j]] = 1; queue = queue " " found[j] }
        }
      }
      for (p in live) {
        print "K " p "\t" st[p]
        if (pg[p] == r && r != hg && !told) { told = 1; print "T" }
        if (with_groups && pg[p] > 1 && pg[p] != hg && pg[p] != me && !(pg[p] in group)) { group[pg[p]] = 1; print "G " pg[p] }
      }
    }'
}
rows() { awk '$1 == "K" { sub(/^K /, "S "); sub(/\t/, " "); print }'; }
closed=
while IFS= read -r line; do
  case "$line" in
    release) exit 0 ;;
    closing) # the host ended the runtime's stdin: record the tree, then stop keeping that stdin open
      closed=$(table | reach "" | rows)
      exec 3>&- ;;
  esac
done
now=$({ [ -z "$closed" ] || printf '%s\n' "$closed"; table; } | reach "")
seen=$(printf '%s\n' "$now" | rows)
[ -n "$seen" ] || exit 0
# The group's number is the runtime's only while a process known to be of its tree is in it.
if printf '%s\n' "$now" | grep -q '^T$'; then kill -TERM -"$root" 2>/dev/null; fi
waited=0
while [ "$waited" -lt "$grace_ms" ] && kill -0 "$root" 2>/dev/null; do sleep 0.1; waited=$((waited + 100)); done
{ printf '%s\n' "$seen"; table; } | reach 1 | while read -r kind id rest; do
  case "$kind" in
    G) kill -KILL -"$id" 2>/dev/null ;;
    K) kill -KILL "$id" 2>/dev/null ;;
  esac
done
exit 0
`;

/**
 * Start the guardian for a freshly spawned POSIX child with piped stdin.
 * Returns the release to call once the child has exited, or nothing when no
 * guardian runs (Windows, no stdin pipe, a failed spawn).
 */
export function guardHostExit(child: ChildProcess, platform: NodeJS.Platform = process.platform): (() => void) | undefined {
  if (platform === "win32" || child.pid === undefined || child.stdin === null) { return undefined; }
  const args = ["-c", GUARD_SCRIPT, "oar-guardian", String(child.pid), String(Math.ceil(killGraceMs())), String(process.pid)];
  const guardian = startGuardian(args, child.stdin);
  if (guardian === undefined) { return undefined; }
  guardian.on("error", () => {});
  // A host may exit while its children run: the guardian then does its work, it never keeps the host alive.
  guardian.unref();
  const toGuardian: Writable & { unref?: () => void } | null = guardian.stdin;
  toGuardian?.on("error", () => {});
  toGuardian?.unref?.();
  // Node's end() shuts the socket pair down, so the runtime reads EOF whoever holds a duplicate. Bun's only closes
  // the host's descriptor: without this the runtime never reads EOF, and is killed after the whole grace period.
  child.stdin.once("finish", () => { toGuardian?.write("closing\n"); });
  let released = false;
  return () => {
    if (released) { return; }
    released = true;
    toGuardian?.end("release\n");
  };
}

/**
 * Restore O_NONBLOCK on the parent's write end of the runtime's stdin after
 * passing it as stdio[3] to the guardian. On macOS, libuv's posix_spawn path
 * clears O_NONBLOCK on every inherited stdio descriptor in the parent, flipping
 * the shared open file description to blocking mode; without this, a write
 * larger than the kernel socketpair buffer stalls the host event loop.
 */
function restoreNonblocking(runtimeStdin: Writable): void {
  const handle: unknown = Reflect.get(runtimeStdin, "_handle");
  if (typeof handle !== "object" || handle === null) { return; }
  const setBlocking: unknown = Reflect.get(handle, "setBlocking");
  if (typeof setBlocking === "function") {
    Reflect.apply(setBlocking, handle, [false]);
  }
}

function startGuardian(args: readonly string[], runtimeStdin: Writable): ChildProcess | undefined {
  try {
    return spawnChecked(() => spawn("/bin/sh", args, {
      stdio: ["pipe", "ignore", "ignore", runtimeStdin], detached: true, windowsHide: true, env: { PATH: "/usr/bin:/bin:/usr/sbin:/sbin" },
    }));
  } catch {
    // A guardian that cannot start leaves the runtime exactly as it ran before guardians.
    return undefined;
  } finally {
    restoreNonblocking(runtimeStdin);
  }
}
