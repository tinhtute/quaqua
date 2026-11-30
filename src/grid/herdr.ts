import type { HerdrClient, MoveTo, Reply } from "../herdr/index.js";
import type { Dir, Pane, PaneOps, Scope } from "./layout.js";

function object(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

function text(value: unknown, key: string): string | undefined {
  const entry = object(value)[key];
  return typeof entry === "string" && entry.length > 0 ? entry : undefined;
}

function replyResult(call: string, reply: Reply): Record<string, unknown> {
  if (!reply.ok) throw new Error(`herdr ${call}: ${reply.errorCode() ?? reply.body}`);
  if (!reply.body.trim()) return {};
  try {
    return object(object(JSON.parse(reply.body)).result);
  } catch (err) {
    throw new Error(`herdr ${call}: malformed reply: ${err instanceof Error ? err.message : String(err)}`);
  }
}

function labels(list: readonly unknown[], key: string): Map<string, string> {
  const result = new Map<string, string>();
  for (const entry of list) {
    const id = text(entry, key);
    const label = text(entry, "label");
    if (id && label) result.set(id, label);
  }
  return result;
}

function barePane(id: string, tab: string): Pane {
  return { id, tab, tabId: "", workspace: "", workspaceId: "" };
}

export class HerdrPanes implements PaneOps {
  constructor(readonly client: HerdrClient) {}

  private async paneList(): Promise<unknown[]> {
    const { panes } = replyResult("pane list", await this.client.paneList());
    if (!Array.isArray(panes)) throw new Error("reply has no panes");
    return panes;
  }

  private async workspaceLabels(): Promise<Map<string, string>> {
    try {
      const { workspaces } = replyResult("workspace list", await this.client.workspaceList());
      if (Array.isArray(workspaces)) return labels(workspaces, "workspace_id");
    } catch {
      // Older Herdr clients do not list workspaces.
    }
    return new Map();
  }

  async panes(): Promise<Pane[]> {
    const { tabs } = replyResult("tab list", await this.client.tabList());
    if (!Array.isArray(tabs)) throw new Error("reply has no tabs");
    const tabLabels = labels(tabs, "tab_id");
    const workspaces = await this.workspaceLabels();
    return (await this.paneList()).flatMap((entry): Pane[] => {
      const id = text(entry, "pane_id");
      if (!id) return [];
      const tabId = text(entry, "tab_id") ?? "";
      const workspaceId = text(entry, "workspace_id") ?? "";
      const tokens = object(entry).tokens;
      return [{
        id, tabId, tab: tabLabels.get(tabId) ?? "",
        workspaceId, workspace: workspaces.get(workspaceId) ?? workspaceId,
        harness: text(entry, "agent"), status: text(entry, "agent_status") ?? text(entry, "status"),
        role: text(tokens, "grid_role"), owner: text(tokens, "grid_owner"), farm: text(tokens, "grid_farm"),
        gridTab: text(tokens, "grid_tab"), group: text(tokens, "grid_group"),
      }];
    });
  }

  async createTab(label: string): Promise<Pane> {
    const result = replyResult("tab create", await this.client.tabCreate(label));
    let id = text(result.root_pane, "pane_id") ?? text(result.pane, "pane_id") ?? text(result, "pane_id");
    if (!id) {
      const tab = text(result.tab, "tab_id") ?? text(result, "tab_id");
      if (!tab) throw new Error("tab create reply has no pane or tab id");
      id = text((await this.paneList()).find((p) => text(p, "tab_id") === tab), "pane_id");
      if (!id) throw new Error("new tab has no pane");
    }
    return barePane(id, label);
  }

  async split(anchor: string, dir: Dir): Promise<Pane> {
    const tab = (await this.panes()).find((p) => p.id === anchor)?.tab ?? "";
    const result = replyResult("pane split", await this.client.paneSplit(anchor, dir));
    const id = text(result.pane, "pane_id") ?? text(result, "pane_id");
    if (!id) throw new Error("reply has no pane_id");
    return barePane(id, tab);
  }

  async closePane(id: string): Promise<void> {
    replyResult("pane close", await this.client.paneClose(id));
  }

  async claim(pane: string, scope: Scope): Promise<void> {
    const tokens: [string, string][] = [["grid_role", "worker"]];
    if (scope.owner !== undefined) tokens.push(["grid_owner", scope.owner]);
    if (scope.farm !== undefined) tokens.push(["grid_farm", scope.farm]);
    replyResult("pane report-metadata", await this.client.paneReportMetadata(pane, "quaqua", tokens));
  }

  async movePane(pane: string, to: MoveTo): Promise<string | undefined> {
    const reply = replyResult("pane move", await this.client.paneMove(pane, to));
    const result = object(reply.move_result);
    return result.changed === false ? undefined : text(result.pane, "pane_id") ?? text(reply, "pane_id") ?? pane;
  }
}
