import type { DatabaseSync } from "../../core/db/sqlite.js";
import { CliError, EXIT_UNREACHABLE, EXIT_USAGE, type CliEnv, type Install } from "../../cli/index.js";
import { COS_ROLE, cosLaunch, type CosLaunch } from "../../governance/config/index.js";
import { Registry } from "../driver/index.js";
import { farmOf } from "../../governance/identity/index.js";
import { ensureAnswers, ServiceHost, type DaemonHost } from "./daemon.js";
import { CliUp, type UpHost, type CosPane } from "./herdr.js";

export * from "./herdr.js";
export type Cos = "live" | "resumed" | "fresh";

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
  const recorded = created ? null : await host.recorded();
  let cosPane: CosPane;
  try { cosPane = await host.cosPane(workspace.id, recorded); }
  catch (error) { throw new CliError(EXIT_UNREACHABLE, `workspace '${workspace.id}': ${message(error)}`); }
  const cos = await ensureCos(host, launch, cosPane, recorded?.agentSession ?? null);
  try { await host.focus(cosPane.pane); } catch (error) {
    host.line(`quaqua up: the CoS is up in pane ${cosPane.pane} but focusing it failed (${message(error)})`);
  }
  if (!host.insideHerdr()) {
    try { await host.attach(); } catch (error) { throw new CliError(1, `herdr session attach: ${message(error)}`); }
  }
  return cos;
}

async function ensureCos(host: UpHost, launch: CosLaunch, { pane, live }: CosPane, recorded: string | null): Promise<Cos> {
  if (live || await host.agentInPane(pane)) {
    host.line(`quaqua up: the CoS is running in pane ${pane} (${launch.harness})`);
    return "live";
  }
  const driver = Registry.native().get(launch.harness);
  const dialog = driver?.trustsFolderDialog() ?? false;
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
  if (recorded !== null) {
    const resume = driver?.resumeArgs(recorded);
    if (resume) {
      try {
        await host.startAgent(COS_ROLE, launch.herdr_kind, pane, [...launch.agentArgs(), ...resume], dialog);
        host.line(`quaqua up: resumed the CoS session ${recorded} in pane ${pane}`);
        return "resumed";
      } catch (error) {
        if (await host.agentInPane(pane)) {
          host.line(`quaqua up: the CoS is coming up in pane ${pane} despite '${message(error)}'; not starting a second one`);
          return "resumed";
        }
        host.line(`quaqua up: could not resume the CoS session ${recorded} (${message(error)}); starting a fresh one`);
      }
    } else {
      host.line(`quaqua up: ${launch.harness} has no resume flag; dropping the recorded session ${recorded} and starting fresh`);
    }
  } else {
    host.line("quaqua up: no recorded session; starting a fresh CoS");
  }
  if (await host.agentInPane(pane)) {
    host.line(`quaqua up: pane ${pane} is already running an agent; not starting a second CoS there`);
    return "live";
  }
  try { await host.startAgent(COS_ROLE, launch.herdr_kind, pane, launch.agentArgs(), dialog); }
  catch (error) {
    throw new CliError(1, `herdr agent start ${COS_ROLE} --kind ${launch.herdr_kind} --pane ${pane} failed: ${message(error)}${hookNote}`);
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
