import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import type { DatabaseSync } from "../../core/db/sqlite.js";

/**
 * The CoS binding: one live harness process in one pane, kept as columns on the
 * open `cos` agent row. The daemon is its only writer; every reader checks it
 * against the kernel, never against anything herdr names.
 */
export interface CosBinding {
  paneId: string;
  /** The harness process the pane shell started. */
  pid: number;
  /** `/proc/<pid>/stat` field 22: a pid reused after a reboot fails this. */
  startTicks: number;
  /** `/proc/sys/kernel/random/boot_id`: a binding dies with the boot it was made in. */
  bootId: string;
  /** `roles.cos.harness`, which is also the process name the kernel records. */
  harness: string;
  /** A resume hint for `up`; a harness that reports no session leaves it empty. */
  session: string;
}

export interface Child {
  pid: number;
  /** The executable name the kernel records (`/proc/<pid>/comm`). */
  exe: string;
}

/**
 * What the kernel says about processes. Every read is fresh, so a pid reused by
 * another process cannot pass for the bound one.
 */
export interface ProcFacts {
  /** True only where the reads below are real; elsewhere nothing can be proven. */
  readonly supported: boolean;
  /** `/proc/<pid>/stat` field 22. */
  startTicks(pid: number): number | null;
  /** `/proc/<pid>/stat` field 4: the parent pid. */
  parent(pid: number): number | null;
  /** `/proc/sys/kernel/random/boot_id`. */
  bootId(): string | null;
  /** Direct children of `pid`, with the executable names the kernel records. */
  children(pid: number): Child[];
  comm(pid: number): string | null;
  /** `realpath(/proc/<pid>/exe)`, or null when the kernel will not say. */
  exe(pid: number): string | null;
  /** `realpath(/proc/<pid>/cwd)`, or null. */
  cwd(pid: number): string | null;
  /** `floor(/proc/uptime × CLK_TCK)`: where a process born after a request starts. */
  nowTicks(): number | null;
}

/** Why a platform without `/proc` cannot bind the CoS, for the refusal `up` prints. */
export function unsupportedPlatform(): string {
  return `a CoS binding needs /proc, which only Linux has (this is ${process.platform}): the harness in the pane stays the read-only Principal`;
}

function read(pid: number, leaf: string): string | null {
  try {
    return fs.readFileSync(`/proc/${pid}/${leaf}`, "utf8");
  } catch {
    return null;
  }
}

/** `/proc/<pid>/stat` split after `comm`: `comm` may hold spaces and parens, so cut at the last ')'. */
function statFields(pid: number): string[] | null {
  const stat = read(pid, "stat");
  if (stat === null) return null;
  const idx = stat.lastIndexOf(")");
  return idx === -1 ? null : stat.slice(idx + 1).trim().split(/\s+/);
}

/** Linux `CLK_TCK`, read once: anything but 100 makes the tick arithmetic unusable. */
let clockTicks: number | null = null;
function clkTck(): number | null {
  if (clockTicks !== null) return clockTicks;
  try {
    const out = execFileSync("getconf", ["CLK_TCK"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
    const ticks = Number.parseInt(out.trim(), 10);
    clockTicks = Number.isFinite(ticks) && ticks > 0 ? ticks : null;
  } catch {
    clockTicks = null;
  }
  return clockTicks;
}

const linux = process.platform === "linux" && clkTck() === 100;

/**
 * The kernel's process facts on Linux: start ticks from `/proc/<pid>/stat` field
 * 22, the boot id from `/proc/sys/kernel/random/boot_id`, `comm`, `exe`, `cwd`
 * and the direct children from `/proc/<pid>/task/<pid>/children`. Anywhere else,
 * or on a kernel whose CLK_TCK is not 100, every read is empty and `supported` is
 * false: nothing can be proven and the CoS stays the Principal.
 */
export const linuxProc: ProcFacts = {
  supported: linux,
  startTicks(pid: number): number | null {
    if (!linux || !Number.isInteger(pid) || pid <= 0) return null;
    const fields = statFields(pid);
    // parts[0] is field 3 (`state`), so field 22 (`starttime`) is parts[19].
    const ticks = Number.parseInt(fields?.[19] ?? "", 10);
    return Number.isFinite(ticks) ? ticks : null;
  },
  parent(pid: number): number | null {
    if (!linux || !Number.isInteger(pid) || pid <= 0) return null;
    const fields = statFields(pid);
    const ppid = Number.parseInt(fields?.[1] ?? "", 10);
    return Number.isFinite(ppid) && ppid > 0 ? ppid : null;
  },
  bootId(): string | null {
    if (!linux) return null;
    try {
      const id = fs.readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim();
      return id.length > 0 ? id : null;
    } catch {
      return null;
    }
  },
  children(pid: number): Child[] {
    if (!linux || !Number.isInteger(pid) || pid <= 0) return [];
    const list = read(pid, `task/${pid}/children`);
    if (list === null) return [];
    const out: Child[] = [];
    for (const word of list.trim().split(/\s+/)) {
      const child = Number.parseInt(word, 10);
      if (Number.isFinite(child) && child > 0) out.push({ pid: child, exe: (read(child, "comm") ?? "").trim() });
    }
    return out;
  },
  comm(pid: number): string | null {
    if (!linux) return null;
    const name = read(pid, "comm");
    return name === null ? null : name.trim();
  },
  exe(pid: number): string | null {
    if (!linux) return null;
    try {
      // `readlink`, not realpath: a binary that an update replaced or removed
      // still has a target, and the kernel appends " (deleted)" when it is gone.
      return fs.readlinkSync(`/proc/${pid}/exe`);
    } catch {
      return null;
    }
  },
  cwd(pid: number): string | null {
    if (!linux) return null;
    try {
      return fs.realpathSync(`/proc/${pid}/cwd`);
    } catch {
      return null;
    }
  },
  nowTicks(): number | null {
    if (!linux) return null;
    try {
      const up = Number.parseFloat(fs.readFileSync("/proc/uptime", "utf8").split(/\s+/)[0] ?? "");
      const ticks = clkTck();
      return Number.isFinite(up) && ticks !== null ? Math.floor(up * ticks) : null;
    } catch {
      return null;
    }
  },
};

let registeredProc: ProcFacts | null = null;

/** Replaces the `/proc` reader below, for a test seam or a native probe; `null` restores it. */
export function registerProcFacts(proc: ProcFacts | null): void {
  registeredProc = proc;
}

/** The process facts in force: the registered reader, else `/proc` on Linux. */
export function procFacts(): ProcFacts {
  return registeredProc ?? linuxProc;
}

/** The first `name` on `PATH`, resolved, so a harness is compared by the file it runs. */
export function whichExecutable(name: string, env = process.env.PATH ?? ""): string | null {
  for (const dir of env.split(":")) {
    if (!dir) continue;
    const candidate = path.join(dir, name);
    try {
      fs.accessSync(candidate, fs.constants.X_OK);
      return fs.realpathSync(candidate);
    } catch {
      // not here
    }
  }
  return null;
}

/**
 * The harness test, as strong as each harness allows (design note §2.4-2.5):
 * `claude` proves by resolved executable — `/proc/<pid>/exe` must be the same
 * file `PATH` resolves to — because the daemon launches it and a wrapper that
 * execs another binary would pass a name test. `pi` proves only what is
 * provable: the kernel records the process as `pi` (a node child, since the
 * launcher execs node with `cmdline` overwritten). Both also compare `comm` with
 * the configured `herdr_kind`, which is the only test a reload can run without
 * dropping a live CoS the day the harness updates itself.
 */
export function isHarness(
  pid: number,
  harnessKind: string,
  proc: ProcFacts = procFacts(),
  opts: { byExecutable: boolean } = { byExecutable: false },
): boolean {
  const comm = proc.comm(pid);
  if (comm === null) return false;
  const name = comm.trim().split("/").pop() ?? "";
  if (name !== harnessKind) return false;
  if (!opts.byExecutable) return true;
  const got = proc.exe(pid);
  const want = whichExecutable(harnessKind);
  return got !== null && want !== null && sameInstallation(got, want);
}

/**
 * "Same installation", for a binary the harness updates under itself: the file the
 * process runs and the file `PATH` resolves today are the same file, or both sit in
 * the same directory — on this machine `~/.local/bin/claude` is a symlink into
 * `~/.local/share/claude/versions/`, so versions 2.1.331-333 are one installation
 * and an update between launch and adopt keeps the process bindable. A removed
 * binary keeps its path with the kernel's " (deleted)" suffix. Anything else — a
 * `claude` in /tmp, another harness's directory, the filesystem root — is foreign.
 */
export function sameInstallation(got: string, want: string): boolean {
  // One marker only: `x (deleted) (deleted)` is not a path the kernel hands out.
  const clean = got.replace(/ \(deleted\)$/, "");
  if (clean.endsWith(" (deleted)")) return false;
  if (clean === want) return true;
  const dir = path.dirname(clean);
  // A shared directory is only an installation when both names are versions:
  // `/usr/bin/python3` next to `/usr/bin/claude` is not the claude install.
  const version = /^[0-9]+(?:\.[0-9]+)*$/;
  return dir !== "/" && dir === path.dirname(want) &&
    version.test(path.basename(clean)) && version.test(path.basename(want));
}

/** One pane, as herdr describes it: the shell that started its harness. */
export interface PaneFacts {
  paneId: string;
  shell: number | null;
}

/**
 * The reload check (design note §3): the binding is only believed when the boot
 * is the one it was made in, the pid is alive with the same start ticks, its
 * parent is the shell of *some* pane (the stored pane id is only a hint, because
 * herdr mints new ids across a restart), it still runs in the workspace root,
 * and the kernel still calls it the configured harness.
 */
export function verifyReload(
  binding: CosBinding,
  paneOfShell: (shell: number) => string | null,
  root: string,
  proc: ProcFacts = procFacts(),
): { live: boolean; why: string; paneId: string | null } {
  if (!proc.supported) return { live: false, why: unsupportedPlatform(), paneId: null };
  const boot = proc.bootId();
  if (boot === null) return { live: false, why: "the boot id cannot be read", paneId: null };
  if (boot !== binding.bootId) {
    return { live: false, why: `the binding was made in another boot (${binding.bootId}, now ${boot})`, paneId: null };
  }
  const ticks = proc.startTicks(binding.pid);
  if (ticks === null) return { live: false, why: `pid ${binding.pid} is gone`, paneId: null };
  if (ticks !== binding.startTicks) {
    return { live: false, why: `pid ${binding.pid} is another process (start ticks ${ticks}, bound ${binding.startTicks})`, paneId: null };
  }
  const comm = proc.comm(binding.pid);
  if (comm === null || (comm.trim().split("/").pop() ?? "") !== binding.harness) {
    return { live: false, why: `pid ${binding.pid} is '${comm ?? "unknown"}', not the recorded harness '${binding.harness}'`, paneId: null };
  }
  const cwd = proc.cwd(binding.pid);
  if (cwd === null || cwd !== root) {
    return { live: false, why: `pid ${binding.pid} runs in ${cwd ?? "no directory"}, not the workspace root ${root}`, paneId: null };
  }
  const pane = parentPane(binding.pid, paneOfShell, proc);
  if (pane === null) {
    return { live: false, why: `pid ${binding.pid} was not started by a herdr pane shell`, paneId: null };
  }
  return { live: true, why: `pid ${binding.pid} in pane ${pane}`, paneId: pane };
}

/** The pane whose shell is `pid`'s parent, read from the kernel, not from the row. */
export function parentPane(
  pid: number,
  paneOfShell: (shell: number) => string | null,
  proc: ProcFacts = procFacts(),
): string | null {
  if (!proc.supported) return null;
  const ppid = proc.parent(pid);
  return ppid === null ? null : paneOfShell(ppid);
}

/** The open `cos` row's binding, or `null` when it has no pid (a legacy row). */
export function rowBinding(db: DatabaseSync): CosBinding | null {
  const row = db
    .prepare(
      "SELECT pane_id, pid, start_ticks, boot_id, harness, session FROM agent " +
        "WHERE role = 'cos' AND ended_ms IS NULL ORDER BY id DESC LIMIT 1",
    )
    .get() as Record<string, unknown> | undefined;
  if (!row) return null;
  const text = (key: string): string => (typeof row[key] === "string" ? (row[key] as string) : "");
  const num = (key: string): number | null => (typeof row[key] === "number" && Number.isInteger(row[key]) ? (row[key] as number) : null);
  const pid = num("pid");
  const startTicks = num("start_ticks");
  const bootId = text("boot_id");
  if (pid === null || pid <= 0 || startTicks === null || !bootId) return null;
  return {
    paneId: text("pane_id"),
    pid,
    startTicks,
    bootId,
    harness: text("harness"),
    session: text("session"),
  };
}

/** Writes the binding onto the one open `cos` row, creating it when there is none. */
export function writeRowBinding(db: DatabaseSync, binding: CosBinding): void {
  const moved = db
    .prepare(
      "UPDATE agent SET pane_id = ?, pid = ?, start_ticks = ?, boot_id = ?, harness = ?, session = ?, " +
        "started_ms = started_ms WHERE role = 'cos' AND ended_ms IS NULL",
    )
    .run(binding.paneId, binding.pid, binding.startTicks, binding.bootId, binding.harness, binding.session);
  if (Number(moved.changes) > 0) return;
  db.prepare(
    "INSERT INTO agent (name, role, started_ms, pane_id, harness, pid, start_ticks, boot_id, session) " +
      "VALUES ('cos', 'cos', ?, ?, ?, ?, ?, ?, ?)",
  ).run(Date.now(), binding.paneId, binding.harness, binding.pid, binding.startTicks, binding.bootId, binding.session);
}
