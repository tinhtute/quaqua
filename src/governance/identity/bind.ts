import fs from "node:fs";
import path from "node:path";

/**
 * The daemon's binding of the CoS: one live harness process in one pane. The
 * daemon is its only writer (`cos.start`, `cos.adopt`); every reader treats it
 * as a claim to verify against the kernel, never as proof on its own.
 */
export const COS_BINDING_FILE = "cos.binding.json";

/** What older installs wrote instead. Inert now: only `up` may turn it into a binding. */
export const LEGACY_COS_FILE = "cos.identity.json";

export interface CosBinding {
  paneId: string;
  /** The harness process the pane shell started. */
  pid: number;
  /** `/proc/<pid>/stat` field 22: a pid reused after a reboot fails this. */
  startTicks: number;
  /** `/proc/sys/kernel/random/boot_id`: a binding dies with the boot it was made in. */
  bootId: string;
  /** The launch name from `roles.cos.harness`. */
  harness: string;
  /** The herdr workspace id the daemon pinned as the farm's; a label never names it. */
  workspaceId: string;
  /** A resume hint for `up`; a harness that reports no session leaves it empty. */
  agentSession: string;
  boundMs: number;
  /** The verb that bound it: `cos.start` or `cos.adopt`. */
  by: string;
}

export interface Child {
  pid: number;
  /** The executable name the kernel records (`/proc/<pid>/comm`). */
  exe: string;
}

/**
 * What the kernel says about processes. Every read is a fresh check, so a pid
 * reused by another process cannot pass for the bound one.
 */
export interface ProcFacts {
  /** True only where the reads below are real; elsewhere nothing can be proven. */
  readonly supported: boolean;
  startTicks(pid: number): number | null;
  bootId(): string | null;
  /** The direct children of `pid`, as the kernel lists them right now. */
  children(pid: number): Child[];
}

/** Why a platform without `/proc` cannot bind the CoS, for the refusal `up` prints. */
export function unsupportedPlatform(): string {
  return `a CoS binding needs /proc, which only Linux has (this is ${process.platform}): the harness in the pane stays the read-only Principal`;
}

function readText(file: string): string | null {
  try {
    return fs.readFileSync(file, "utf8");
  } catch {
    return null;
  }
}

/** `/proc/<pid>/stat` split after `comm`: `comm` may hold spaces and parens, so cut at the last ')'. */
function statFields(pid: number): string[] | null {
  const stat = readText(`/proc/${pid}/stat`);
  if (stat === null) return null;
  const idx = stat.lastIndexOf(")");
  if (idx === -1) return null;
  return stat.slice(idx + 1).trim().split(/\s+/);
}

/**
 * The kernel's process facts on Linux: `startTicks` from `/proc/<pid>/stat`
 * field 22, `bootId` from `/proc/sys/kernel/random/boot_id`, and the direct
 * children from `/proc/<pid>/task/<pid>/children`. Anywhere else every read is
 * empty and `supported` is false, so no binding can be proven and the CoS stays
 * the Principal.
 */
export const linuxProc: ProcFacts = {
  supported: process.platform === "linux",
  startTicks(pid: number): number | null {
    if (process.platform !== "linux" || !Number.isInteger(pid) || pid <= 0) return null;
    const fields = statFields(pid);
    // parts[0] is field 3 (`state`), so field 22 (`starttime`) is parts[19].
    const ticks = Number.parseInt(fields?.[19] ?? "", 10);
    return Number.isFinite(ticks) ? ticks : null;
  },
  bootId(): string | null {
    if (process.platform !== "linux") return null;
    const id = readText("/proc/sys/kernel/random/boot_id");
    return id === null ? null : id.trim() || null;
  },
  children(pid: number): Child[] {
    if (process.platform !== "linux" || !Number.isInteger(pid) || pid <= 0) return [];
    const list = readText(`/proc/${pid}/task/${pid}/children`);
    if (list === null) return [];
    const out: Child[] = [];
    for (const word of list.trim().split(/\s+/)) {
      const child = Number.parseInt(word, 10);
      if (!Number.isFinite(child) || child <= 0) continue;
      out.push({ pid: child, exe: (readText(`/proc/${child}/comm`) ?? "").trim() });
    }
    return out;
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

/** What herdr says about the pane a binding names: its workspace and its shell. */
export interface PaneFacts {
  paneId: string;
  workspaceId: string | null;
  shell: number | null;
}

/**
 * The one check a binding must pass, at bind time and again whenever it is read:
 * right boot, right pid, right start ticks, the daemon's pinned workspace, and
 * the bound pid still the single child of that pane's shell running the recorded
 * harness. The verb that writes a binding and the daemon that reloads one run
 * this same function, so a hand-written file passes exactly what a verb may write.
 */
export function verifyBinding(
  binding: CosBinding,
  facts: PaneFacts | null,
  proc: ProcFacts = procFacts(),
): { live: boolean; why: string } {
  if (!proc.supported) return { live: false, why: unsupportedPlatform() };
  const boot = proc.bootId();
  if (boot === null) return { live: false, why: "the boot id cannot be read, so the binding cannot be checked" };
  if (boot !== binding.bootId) {
    return { live: false, why: `the binding was made in another boot (${binding.bootId}, now ${boot})` };
  }
  const ticks = proc.startTicks(binding.pid);
  if (ticks === null) return { live: false, why: `pid ${binding.pid} is gone` };
  if (ticks !== binding.startTicks) {
    return { live: false, why: `pid ${binding.pid} is another process (start ticks ${ticks}, bound ${binding.startTicks})` };
  }
  if (facts === null) return { live: false, why: `pane ${binding.paneId} is gone, so the bound pid has no pane` };
  if (facts.workspaceId === null || facts.workspaceId !== binding.workspaceId) {
    return {
      live: false,
      why: `pane ${binding.paneId} is in workspace ${facts.workspaceId ?? "unknown"}, not the pinned ${binding.workspaceId}`,
    };
  }
  if (facts.shell === null) return { live: false, why: `pane ${binding.paneId} reports no shell pid` };
  const kids = proc.children(facts.shell);
  const exeOf = (child: Child): string => (child.exe.trim().split("/").pop() ?? "");
  const mine = kids.find((child) => child.pid === binding.pid);
  if (mine === undefined) {
    return { live: false, why: `pane ${binding.paneId} shell ${facts.shell} did not start pid ${binding.pid}` };
  }
  if (exeOf(mine) !== binding.harness) {
    return {
      live: false,
      why: `pid ${binding.pid} is '${exeOf(mine)}', not the recorded harness '${binding.harness}'`,
    };
  }
  if (kids.filter((child) => exeOf(child) === binding.harness).length !== 1) {
    return {
      live: false,
      why: `pane ${binding.paneId} shell ${facts.shell} runs more than one '${binding.harness}'`,
    };
  }
  return { live: true, why: `pid ${binding.pid} in pane ${binding.paneId}` };
}

/** The binding `runs/cos.binding.json` holds, or `null` when it is absent or unusable. */
export function loadBinding(runsDir: string | null): CosBinding | null {
  if (!runsDir) return null;
  const raw = readText(path.join(runsDir, COS_BINDING_FILE));
  if (raw === null) return null;
  let v: Record<string, unknown>;
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    v = parsed as Record<string, unknown>;
  } catch {
    return null;
  }
  const text = (key: string): string => (typeof v[key] === "string" ? (v[key] as string).trim() : "");
  const num = (key: string): number | null => {
    const n = v[key];
    return typeof n === "number" && Number.isInteger(n) && n >= 0 ? n : null;
  };
  const paneId = text("pane_id");
  const pid = num("pid");
  const startTicks = num("start_ticks");
  const bootId = text("boot_id");
  const workspaceId = text("workspace_id");
  if (!paneId || pid === null || pid <= 0 || startTicks === null || !bootId || !workspaceId) return null;
  return {
    paneId,
    pid,
    startTicks,
    bootId,
    harness: text("harness"),
    workspaceId,
    agentSession: text("agent_session"),
    boundMs: num("bound_ms") ?? 0,
    by: text("by"),
  };
}

/** Writes the binding atomically (tmp + rename); `null` removes it. */
export function writeBinding(runsDir: string, binding: CosBinding | null): void {
  const file = path.join(runsDir, COS_BINDING_FILE);
  if (binding === null) {
    try {
      fs.unlinkSync(file);
    } catch {
      // already gone
    }
    return;
  }
  const body = JSON.stringify(
    {
      pane_id: binding.paneId,
      pid: binding.pid,
      start_ticks: binding.startTicks,
      boot_id: binding.bootId,
      harness: binding.harness,
      workspace_id: binding.workspaceId,
      agent_session: binding.agentSession,
      bound_ms: binding.boundMs,
      by: binding.by,
    },
    null,
    2,
  );
  fs.mkdirSync(runsDir, { recursive: true });
  const tmp = path.join(runsDir, `.${COS_BINDING_FILE}.tmp`);
  fs.writeFileSync(tmp, `${body}\n`, "utf8");
  fs.renameSync(tmp, file);
}

/**
 * The one binding the daemon holds. The file is read once, when the daemon
 * starts; from then on the verbs in memory and on disk are the truth, so a
 * process that rewrites the file changes nothing until the daemon restarts.
 */
export class CosBindings {
  private binding: CosBinding | null;

  constructor(
    readonly runsDir: string | null,
    readonly proc: ProcFacts = procFacts(),
    initial?: CosBinding | null,
  ) {
    this.binding = initial === undefined ? loadBinding(runsDir) : initial;
  }

  current(): CosBinding | null {
    return this.binding;
  }

  /**
   * The held binding and whether it still passes every check: the kernel shows the
   * pid, the pane is still the farm's, and the pid is still that pane shell's one
   * child running the recorded harness.
   */
  verify(facts: PaneFacts | null): { live: boolean; why: string; binding: CosBinding | null } {
    const binding = this.binding;
    if (binding === null) return { live: false, why: "no binding", binding: null };
    return { ...verifyBinding(binding, facts, this.proc), binding };
  }

  /** Forgets the binding (memory and file): the daemon starts unbound. */
  clear(): void {
    this.binding = null;
    if (this.runsDir !== null) writeBinding(this.runsDir, null);
  }

  /** Binds `b`, in memory first (a read-only runs dir cannot make the daemon forget). */
  set(b: CosBinding): void {
    this.binding = b;
    if (this.runsDir !== null) writeBinding(this.runsDir, b);
  }
}
