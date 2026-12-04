import type { DatabaseSync } from "../../core/db/sqlite.js";
import { CliError, EXIT_UNREACHABLE, EXIT_USAGE, type CliEnv, type Install } from "../../cli/index.js";
import { COS_ROLE, cosLaunch, type CosLaunch } from "../../governance/config/index.js";
import { Registry } from "../driver/index.js";
import { farmOf, COS_START_DEADLINE_MS } from "../../governance/identity/index.js";
import { ensureAnswers, ServiceHost, type DaemonHost } from "./daemon.js";
import { CliUp, type UpHost, type CosPane } from "./herdr.js";

export * from "./herdr.js";
export type Cos = "live" | "resumed" | "fresh" | "adopted";

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function launchFrom(conn: DatabaseSync): CosLaunch {
  try { return cosLaunch(conn); } catch (error) { throw new CliError(1, message(error)); }
}

export async function up(host: UpHost, daemon: DaemonHost): Promise<Cos> {
  if (!(await host.sessionRunning())) {
    try { await host.startSession(); } catch (error) { throw new CliError(EXIT_UNREACHABLE, message(error)); }
    host.line(`quaqua up: started the herdr session '${host.name()}'`);
  }
  const launch = await host.launch();
  await ensureAnswers(daemon);
  const root = host.workspaceRoot();
  const label = farmOf(root);
  let workspace = await host.workspace(label);
  const created = workspace === null;
  if (workspace === null) {
    try { workspace = await host.createWorkspace(label, root); }
    catch (error) { throw new CliError(EXIT_UNREACHABLE, `herdr workspace '${label}': ${message(error)}`); }
    host.line(`quaqua up: created the workspace '${label}' at ${root}`);
  } else {
    host.line(`quaqua up: the workspace '${label}' is there (${workspace.id})`);
  }
  // The binding's agent session is a resume hint only; it never names the CoS.
  const recorded = created ? null : await host.recorded();
  let cosPane: CosPane;
  try { cosPane = await host.cosPane(workspace.id, recorded); }
  catch (error) { throw new CliError(EXIT_UNREACHABLE, `workspace '${workspace.id}': ${message(error)}`); }
  const cos = await ensureCos(host, daemon, launch, cosPane, recorded?.agentSession || null);
  try { await host.focus(cosPane.pane); } catch (error) {
    host.line(`quaqua up: the CoS is up in pane ${cosPane.pane} but focusing it failed (${message(error)})`);
  }
  if (!host.insideHerdr()) {
    try { await host.attach(); } catch (error) { throw new CliError(1, `herdr session attach: ${message(error)}`); }
  }
  return cos;
}

/**
 * The daemon owns the CoS: `up` asks it to adopt a harness already running in the
 * chosen pane, or to start one, and never starts an agent itself. A pane the daemon
 * has not bound reads only — the harness in it is the Principal until this call.
 */
async function ensureCos(
  host: UpHost,
  daemon: DaemonHost,
  launch: CosLaunch,
  { pane }: CosPane,
  resume: string | null,
): Promise<Cos> {
  // The daemon's kernel scan decides first: one harness already running in the
  // workspace root is adopted, whoever launched it (a herdr restart, a hand
  // relaunch, a reboot). The caller names no pane, so nothing here picks the CoS.
  const adopted = await daemon.cosAdopt();
  if (adopted.kind === "adopted") {
    host.line(`quaqua up: adopted the CoS already running in pane ${adopted.pane}`);
    return "adopted";
  }
  if (adopted.kind === "live") {
    host.line(`quaqua up: the CoS is running in pane ${adopted.pane} (${launch.harness})`);
    return "live";
  }
  const driver = Registry.native().get(launch.harness);
  // A resume boots the same argv as a fresh start, so the hook a harness names
  // in it has to be on disk before either attempt.
  let hook: string | null;
  try { hook = await host.prepare(launch.harness); }
  catch (error) {
    // A CliError already names its own exit code (`EXIT_UNREACHABLE` for a home
    // whose database will not open); rewrapping it as 1 would hide that.
    if (error instanceof CliError) throw error;
    throw new CliError(1, `quaqua up: the CoS (${launch.harness}) cannot start in pane ${pane}: ${message(error)}`);
  }
  const hookNote = hook === null ? "" : ` (${launch.harness} loads its gate from ${hook})`;
  const resumeFlag = resume === null ? null : driver?.resumeArgs(resume) ?? null;
  if (resume !== null && resumeFlag === null) {
    host.line(`quaqua up: ${launch.harness} has no resume flag; dropping the recorded session ${resume} and starting fresh`);
  } else if (resume === null) {
    host.line("quaqua up: no recorded session; starting a fresh CoS");
  }
  let started;
  try {
    // The bound the client itself waits on, stated in seconds before the wait starts:
    // a fresh start is one launch, a recorded session one short attempt and the retry
    // that binds this CoS when the harness will not take the id.
    const boundSec = Math.ceil(COS_START_DEADLINE_MS / 1000);
    const shape = resumeFlag === null ? "one launch" : "the recorded session, then a fresh retry";
    host.line(`quaqua up: starting the CoS in pane ${pane}; waiting up to ${boundSec}s for it (${shape})`);
    started = await daemon.cosStart(pane, resume);
  } catch (error) {
    throw new CliError(1, `the CoS (${launch.harness}) did not start in pane ${pane}: ${message(error)}${hookNote}`);
  }
  if (started.kind === "live") {
    host.line(`quaqua up: the CoS is running in pane ${started.pane}`);
    return "live";
  }
  if (started.kind === "resumed") {
    host.line(`quaqua up: resumed the CoS session ${resume} in pane ${pane}`);
    return "resumed";
  }
  // A resume the daemon could not keep comes back as a start: it dropped the id
  // and launched fresh in the same pane, and this is the only place that says so.
  if (resumeFlag !== null && started.kind === "started") {
    host.line(`quaqua up: the CoS did not come up on the recorded session ${resume}; starting fresh in pane ${pane}`);
  }
  host.line(`quaqua up: started a fresh CoS in pane ${pane} (${launch.harness}, ${launch.model} ${launch.effort})`);
  return "fresh";
}

export async function upCmd(env: CliEnv, args: readonly string[]): Promise<string> {
  if (args.length) throw new CliError(EXIT_USAGE, "usage: quaqua up");
  await up(new CliUp(env.runsDir), new ServiceHost(env.runsDir));
  return "";
}

export const INSTALL: Install = (registry) => registry.register({
  name: "up", help: "bring the CoS up: herdr session, daemon, workspace, CoS pane", run: upCmd,
});
