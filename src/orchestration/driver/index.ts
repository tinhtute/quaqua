import type { Harness } from "../../governance/config/index.js";
import { PANE_BUSY, type HerdrClient, type Reply } from "../herdr/index.js";
import type { HarnessDriver } from "./base.js";
import { Claude } from "./claude.js";
import { Generic } from "./generic.js";
import { Pi } from "./pi.js";
import { json, object } from "./shared.js";

export * from "./base.js";
export { Claude, Generic, Pi };

export interface LookupLaunch { mcpJson: string; allow: readonly string[] }

export function lookupArgs(driver: HarnessDriver, lookup: LookupLaunch): string[] {
  return driver.harness() === "claude"
    ? ["--mcp-config", lookup.mcpJson, "--allowedTools", lookup.allow.join(",")] : [];
}

export class StartError extends Error {
  constructor(readonly kind: "pane_busy" | "refused" | "transport", message: string) {
    super(message);
    this.name = "StartError";
  }
}

export async function start(
  client: Pick<HerdrClient, "agentStart">, driver: HarnessDriver, name: string, pane: string,
  timeoutMs: number, model: string, effort?: string | null,
): Promise<Reply> {
  const args = driver.launchArgs(model, effort);
  let last = "";
  for (let attempt = 0; attempt < 3; attempt++) {
    let reply: Reply;
    try {
      reply = await client.agentStart(name, driver.herdrKind(), pane, timeoutMs, args);
    } catch (error) {
      last = error instanceof Error ? error.message : String(error);
      continue;
    }
    if (reply.ok) return reply;
    const code = reply.errorCode();
    throw new StartError(code === PANE_BUSY ? "pane_busy" : "refused", code ?? reply.body);
  }
  throw new StartError("transport", last);
}

export async function stop(
  client: Pick<HerdrClient, "agentGet" | "agentSendKeys" | "agentWait">,
  driver: HarnessDriver, name: string, settleMs: number,
): Promise<boolean> {
  const current = await client.agentGet(name).catch(() => null);
  const agent = object(object(object(json(current?.body ?? ""))?.result)?.agent);
  if (current?.ok && agent?.agent_status === "idle") return true;
  for (const keys of driver.stopSequences()) {
    try {
      if (!(await client.agentSendKeys(name, keys)).ok) continue;
      if ((await client.agentWait(name, ["idle"], settleMs)).ok) return true;
    } catch { continue; }
  }
  return false;
}

export class Registry {
  private readonly byHarness = new Map<string, HarnessDriver>();
  static native(): Registry {
    const registry = new Registry();
    registry.register(new Claude());
    registry.register(new Pi());
    return registry;
  }
  static fromConfig(harnesses: readonly Harness[]): Registry {
    const registry = Registry.native();
    for (const harness of harnesses) {
      if (harness.driver === "generic" && !registry.get(harness.name)) {
        registry.register(new Generic(harness.name, harness.spec));
      }
    }
    return registry;
  }
  resolve(harness: Harness): HarnessDriver | null {
    return this.get(harness.name) ?? Registry.fromConfig([harness]).get(harness.name);
  }
  names(): string[] { return [...this.byHarness.keys()].sort(); }
  register(driver: HarnessDriver): void { this.byHarness.set(driver.harness(), driver); }
  get(harness: string): HarnessDriver | null { return this.byHarness.get(harness) ?? null; }
}
