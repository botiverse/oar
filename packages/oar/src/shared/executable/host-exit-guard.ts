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
 * attached, when the guardian looks at it.
 *
 * A line "release" means the runtime has exited and the guardian exits
 * quietly. EOF without it means the host is gone. The guardian then checks
 * the runtime against the start time it read at launch, while the runtime was
 * still the host's unreaped child, so a reused pid is never signalled. It
 * records the runtime's descendants (pid and start), sends SIGTERM to the
 * runtime's group, and after the grace period sends SIGKILL to the group if
 * the runtime is still the same process. It then sends SIGKILL to each
 * recorded descendant, and those seen at that point, whose start time still
 * matches. It exits last, closing the runtime's stdin.
 *
 * Windows has no guardian: Node puts each child it does not detach in a job
 * object that the kernel ends with the host, together with every descendant
 * that stays in the job. A descendant started outside the job (`detached`)
 * outlives a killed host there (experiments/host-death-cleanup).
 */
const GUARD_SCRIPT = String.raw`
trap '' HUP INT
root=$1; grace_ms=$2
table() { LC_ALL=C TZ=UTC ps -A -o pid=,ppid=,lstart= 2>/dev/null; }
start_in() { printf '%s\n' "$1" | awk -v p="$2" '$1 == p { $1 = ""; $2 = ""; sub(/^ +/, ""); print; exit }'; }
below() {
  printf '%s\n' "$1" | awk -v r="$2" '
    { pid = $1; parent = $2; $1 = ""; $2 = ""; sub(/^ +/, ""); started[pid] = $0; kids[parent] = kids[parent] " " pid }
    END {
      queue = r
      while (queue != "") {
        n = split(queue, now, " "); queue = ""
        for (i = 1; i <= n; i++) {
          m = split(kids[now[i]], found, " ")
          for (j = 1; j <= m; j++) if (!(found[j] in seen)) { seen[found[j]] = 1; print found[j] "\t" started[found[j]]; queue = queue " " found[j] }
        }
      }
    }'
}
root_start=$(start_in "$(table)" "$root")
[ -n "$root_start" ] || exit 0
if IFS= read -r line && [ "$line" = release ]; then exit 0; fi
before=$(table)
[ "$(start_in "$before" "$root")" = "$root_start" ] || exit 0
seen=$(below "$before" "$root")
kill -TERM -"$root" 2>/dev/null
waited=0
while [ "$waited" -lt "$grace_ms" ] && kill -0 "$root" 2>/dev/null; do sleep 0.1; waited=$((waited + 100)); done
after=$(table)
if [ "$(start_in "$after" "$root")" = "$root_start" ]; then
  seen="$seen
$(below "$after" "$root")"
  kill -KILL -"$root" 2>/dev/null
fi
tab=$(printf '\t')
printf '%s\n' "$seen" | while IFS="$tab" read -r pid started; do
  [ -n "$pid" ] || continue
  [ "$(start_in "$after" "$pid")" = "$started" ] && kill -KILL "$pid" 2>/dev/null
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
  const args = ["-c", GUARD_SCRIPT, "oar-guardian", String(child.pid), String(Math.ceil(killGraceMs()))];
  const guardian = startGuardian(args, child.stdin);
  if (guardian === undefined) { return undefined; }
  guardian.on("error", () => {});
  // A host may exit while its children run: the guardian then does its work, it never keeps the host alive.
  guardian.unref();
  const toGuardian: Writable & { unref?: () => void } | null = guardian.stdin;
  toGuardian?.on("error", () => {});
  toGuardian?.unref?.();
  let released = false;
  return () => {
    if (released) { return; }
    released = true;
    toGuardian?.end("release\n");
  };
}

function startGuardian(args: readonly string[], runtimeStdin: Writable): ChildProcess | undefined {
  try {
    return spawnChecked(() => spawn("/bin/sh", args, {
      stdio: ["pipe", "ignore", "ignore", runtimeStdin], detached: true, windowsHide: true, env: { PATH: "/usr/bin:/bin:/usr/sbin:/sbin" },
    }));
  } catch {
    // A guardian that cannot start leaves the runtime exactly as it ran before guardians.
    return undefined;
  }
}
