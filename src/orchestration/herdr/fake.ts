import {
  whichExecutable,
  type Child,
  type ProcFacts,
} from "../../governance/identity/bind.js";
import {
  NAME_CLASH,
  PANE_BUSY,
  Reply,
  Verb,
  type HerdrClient,
  type MoveTo,
} from "./index.js";

export type Lose = "until_enter" | "always";

function resolveOnPath(name: string): string | null {
  return name.length === 0 ? null : whichExecutable(name);
}

interface FakeAgent {
  kind: string;
  pane: string;
  status: string;
  startArgs: string[];
  script: string[];
}

/**
 * In-memory HerdrClient for unit and integration tests.
 */
export class FakeHerdr implements HerdrClient {
  private readonly text = new Map<string, string>();
  private readonly agents = new Map<string, FakeAgent>();
  private readonly recordedPrompts: Array<[string, string]> = [];
  private readonly recordedKeys: Array<[string, string[]]> = [];
  private readonly recordedNotifications: Array<[string, string, string | null]> = [];
  private readonly idleOn = new Map<string, string[]>();
  private blockNextStart = false;
  private refuseStart: string | null = null;
  private readonly closed: string[] = [];
  private failNext: string | null = null;
  private readonly faults = new Map<Verb, string>();
  private readonly replies = new Map<Verb, Reply>();
  private readonly tabs = new Map<string, string>();
  private readonly panes = new Map<string, string>();
  private readonly foreign = new Map<string, string>();
  private readonly meta = new Map<string, { tokens: Record<string, string>; display?: string }>();
  private readonly splits: Array<[string, string]> = [];
  private readonly splitCwds: Array<[string, string]> = [];
  private readonly pids = new Map<string, { shellPid: number; fgPids: number[] }>();
  private readonly sessions = new Map<string, string>();
  private readonly renamed: Array<[string, string]> = [];
  private readonly lose = new Map<string, Lose>();
  private readonly awaitingEnter = new Set<string>();
  private readonly textScript = new Map<string, string[]>();
  private nextId = 0;
  private readonly workspaces = new Map<string, string>();
  private readonly tabWs = new Map<string, string>();
  private readonly order: string[] = [];
  private readonly seededStatus = new Map<string, string>();
  private readonly movedIds: string[] = [];
  private renumberMoves = false;
  private afterMoveFault: string | null = null;
  private readonly moves: Array<[string, MoveTo]> = [];
  private readonly tree = new Map<number, Child[]>();
  private readonly comms = new Map<number, string>();
  private readonly parents = new Map<number, number>();
  private readonly exes = new Map<number, string>();
  private readonly cwds = new Map<number, string>();
  private shellCwd = "/";
  private readonly ticks = new Map<number, number>();
  private boot = "boot-fake";
  private nextPid = 900;
  private readonly paneKeys: Array<[string, readonly string[]]> = [];

  private checkFault(verb: Verb): Reply | null {
    if (this.failNext) {
      const code = this.failNext;
      this.failNext = null;
      const err = new Error(`fake transport error: ${code}`) as NodeJS.ErrnoException;
      err.code = code;
      throw err;
    }
    const fault = this.faults.get(verb);
    if (fault) {
      const err = new Error(`fake transport error: ${fault}`) as NodeJS.ErrnoException;
      err.code = fault;
      throw err;
    }
    const canned = this.replies.get(verb);
    return canned ?? null;
  }

  private wsOf(tab: string): string {
    return this.tabWs.get(tab) ?? "w1";
  }

  private wsLabel(id: string): string {
    return this.workspaces.get(id) ?? (id === "w1" ? "main" : id);
  }

  private workspaceNamed(label: string): string {
    if (label === "main" && ![...this.workspaces.values()].includes("main")) {
      this.workspaces.set("w1", "main");
    }
    for (const [id, l] of this.workspaces.entries()) {
      if (l === label) return id;
    }
    this.nextId += 1;
    const id = `w${this.nextId}`;
    this.workspaces.set(id, label);
    return id;
  }

  private newTab(ws: string, label: string): string {
    this.nextId += 1;
    const tab = `t${this.nextId}`;
    this.tabs.set(tab, label);
    this.tabWs.set(tab, ws);
    return tab;
  }

  private dropIfEmpty(tab: string): void {
    if (![...this.panes.values()].includes(tab)) {
      this.tabs.delete(tab);
      this.tabWs.delete(tab);
    }
  }

  // --- Test control helpers ---

  seedPane(tabLabel: string, foreignHarness?: string, tokens: readonly (readonly [string, string])[] = []): string {
    let tabId: string | undefined;
    for (const [id, label] of this.tabs.entries()) {
      if (label === tabLabel) {
        tabId = id;
        break;
      }
    }
    if (!tabId) {
      tabId = this.newTab("w1", tabLabel);
    }
    this.nextId += 1;
    const pane = `p${this.nextId}`;
    this.panes.set(pane, tabId);
    this.order.push(pane);
    if (foreignHarness) {
      this.foreign.set(pane, foreignHarness);
    }
    if (tokens.length > 0) {
      const tok: Record<string, string> = {};
      for (const [k, v] of tokens) tok[k] = v;
      this.meta.set(pane, { tokens: tok });
    }
    return pane;
  }

  setPanePids(pane: string, shellPid: number, fgPids: readonly number[] = []): void {
    this.pids.set(pane, { shellPid, fgPids: [...fgPids] });
  }

  /**
   * The pane's process tree: its shell pid and the children of that shell. The
   * harness a pane starts lands here as one more child, as it does on a real pane.
   */
  setPaneProcesses(pane: string, shellPid: number, children: readonly Child[] = []): void {
    this.setPanePids(pane, shellPid, []);
    this.tree.set(shellPid, [...children]);
    this.ticks.set(shellPid, this.bornAt() - 1000);
    this.cwds.set(shellPid, this.shellCwd);
    for (const child of children) {
      this.parents.set(child.pid, shellPid);
      this.ticks.set(child.pid, this.bornAt() - 1);
      this.cwds.set(child.pid, this.shellCwd);
    }
  }

  /** The working directory every pane shell (and the harness it forks) starts in. */
  setWorkspaceRoot(root: string): void {
    this.shellCwd = root;
  }

  /** The tick "now" answers: every process this fake forks is born just after it. */
  private nowTick = 5000;
  private bornAt(): number {
    return this.nowTick;
  }

  /** Adds one more child to a pane shell, as a second launch would. */
  forkChild(pane: string, exe: string): number {
    const shell = this.pids.get(pane)?.shellPid;
    if (shell === undefined) throw new Error(`pane ${pane} has no shell`);
    this.nextPid += 1;
    const pid = this.nextPid;
    this.tree.set(shell, [...(this.tree.get(shell) ?? []), { pid, exe }]);
    this.parents.set(pid, shell);
    this.ticks.set(pid, this.bornAt());
    this.cwds.set(pid, this.cwds.get(shell) ?? this.shellCwd);
    return pid;
  }

  /** Every pane id with its tab label, so a test can name a pane after the fact. */
  paneLabels(): Array<[string, string]> {
    return this.order.filter((id) => this.panes.has(id)).map((id) => [id, this.tabs.get(this.panes.get(id)!) ?? ""]);
  }

  /** Says who forked `pid`, so a caller's ancestry can be walked. */
  link(parent: number, child: number): void {
    this.parents.set(child, parent);
  }

  /** Pins `/proc/<pid>/cwd`, `/proc/<pid>/exe` and `/proc/<pid>/comm` for `pid`. */
  setProc(pid: number, facts: { cwd?: string; exe?: string; comm?: string; ticks?: number }): void {
    if (facts.cwd !== undefined) this.cwds.set(pid, facts.cwd);
    if (facts.exe !== undefined) this.exes.set(pid, facts.exe);
    if (facts.comm !== undefined) this.comms.set(pid, facts.comm);
    if (facts.ticks !== undefined) this.ticks.set(pid, facts.ticks);
  }

  /** Moves the fake clock forward, so a later fork is born after it. */
  advanceTicks(by = 100): void {
    this.nowTick += by;
  }

  /** Pins `/proc/<pid>/stat` field 22 for `pid`; unset pids answer the fake clock. */
  setStartTicks(pid: number, ticks: number): void {
    this.ticks.set(pid, ticks);
  }

  /** The boot id every binding is checked against (`boot-fake` unless set). */
  setBootId(id: string): void {
    this.boot = id;
  }

  /** The kernel view of this fake: start ticks, boot id and the shell's children. */
  procFacts(): ProcFacts {
    const childPids = (): Set<number> => {
      const pids = new Set<number>();
      for (const children of this.tree.values()) for (const child of children) pids.add(child.pid);
      return pids;
    };
    return {
      supported: true,
      // A pid is alive while it is a child of some shell here, or while a test
      // pinned its ticks; a pid that left the tree is gone, as `/proc` would say.
      startTicks: (pid) => this.ticks.get(pid) ?? (childPids().has(pid) ? this.bornAt() + 1 : null),
      parent: (pid) => this.parents.get(pid) ?? null,
      bootId: () => this.boot,
      children: (pid) => [...(this.tree.get(pid) ?? [])],
      comm: (pid) => {
        // A pinned comm wins: a test that renames a process models the kernel.
        if (this.comms.has(pid)) return this.comms.get(pid) ?? null;
        for (const children of this.tree.values()) {
          const child = children.find((c) => c.pid === pid);
          if (child) return child.exe;
        }
        return null;
      },
      // Unpinned, a child runs the file its name resolves to on PATH, as /proc says.
      exe: (pid) => {
        if (this.exes.has(pid)) return this.exes.get(pid) ?? null;
        for (const children of this.tree.values()) {
          const child = children.find((c) => c.pid === pid);
          if (child) return resolveOnPath(child.exe);
        }
        return null;
      },
      cwd: (pid) => this.cwds.get(pid) ?? null,
      nowTicks: () => this.bornAt(),
    };
  }

  /** The `agent_session` herdr reports for a pane (normally set when the agent starts). */
  setPaneSession(pane: string, session: string): void {
    this.sessions.set(pane, session);
  }

  setStatus(name: string, status: string): void {
    const a = this.agents.get(name);
    if (a) a.status = status;
  }

  scriptStatus(name: string, statuses: readonly string[]): void {
    const a = this.agents.get(name);
    if (a) a.script.push(...statuses);
  }

  setReply(verb: Verb, reply: Reply): void {
    this.replies.set(verb, reply);
  }

  setFault(verb: Verb, code: string): void {
    this.faults.set(verb, code);
  }

  failNextCall(code: string): void {
    this.failNext = code;
  }

  clearOverrides(): void {
    this.faults.clear();
    this.replies.clear();
    this.failNext = null;
  }

  setLose(name: string, lose: Lose): void {
    this.lose.set(name, lose);
  }

  setPaneText(pane: string, content: string): void {
    this.text.set(pane, content);
  }

  /** Successive pane reads, so a test can model a dialog that is answered. */
  setPaneTextScript(pane: string, content: readonly string[]): void {
    this.textScript.set(pane, [...content]);
  }

  setBlockNextStart(block: boolean): void {
    this.blockNextStart = block;
  }

  /** The next `agentStart` refuses with `code`, as herdr does when the pane or the name is taken. */
  refuseNextStart(code: string): void {
    this.refuseStart = code;
  }

  /** Panes this fake closed, in order, so a test can tell a rollback from a leak. */
  closedPanes(): readonly string[] {
    return this.closed;
  }

  /**
   * herdr scopes pane ids to a workspace, so a move that crosses workspaces renames the pane. This
   * makes the fake do the same: every landed move hands the pane a fresh id, which it returns.
   */
  renumberOnMove(on = true): void {
    this.renumberMoves = on;
  }

  /** The move lands, and the `pane list` that follows throws `code`, as a transport timeout would. */
  throwAfterMove(code: string): void {
    this.afterMoveFault = code;
  }

  /** The id each landed move left its pane at, in order, so a test can name a renumbered pane. */
  movedTo(): readonly string[] {
    return [...this.movedIds];
  }

  prompts(): Array<[string, string]> {
    return [...this.recordedPrompts];
  }

  keys(): Array<[string, string[]]> {
    return [...this.recordedKeys];
  }

  notifications(): Array<[string, string, string | null]> {
    return [...this.recordedNotifications];
  }

  keysToPanes(): Array<[string, readonly string[]]> {
    return [...this.paneKeys];
  }

  getSplits(): Array<[string, string]> {
    return [...this.splits];
  }

  getMoves(): Array<[string, MoveTo]> {
    return [...this.moves];
  }

  // --- HerdrClient methods ---

  async agentStart(
    name: string,
    kind: string,
    pane: string,
    _timeoutMs: number,
    agentArgs: readonly string[] = [],
  ): Promise<Reply> {
    const canned = this.checkFault(Verb.Start);
    if (canned) return canned;
    if (this.refuseStart !== null) {
      const code = this.refuseStart;
      this.refuseStart = null;
      return Reply.err(code);
    }

    const existing = this.agents.get(name);
    if (existing) {
      if (existing.kind !== kind || existing.pane !== pane) {
        return Reply.err(NAME_CLASH);
      }
      return Reply.ok(JSON.stringify({ result: { name, kind, pane_id: pane, status: existing.status } }));
    }
    for (const a of this.agents.values()) {
      if (a.pane === pane) return Reply.err(PANE_BUSY);
    }

    const blocked = this.blockNextStart;
    this.blockNextStart = false;
    const status = blocked ? "blocked" : "ready";
    this.agents.set(name, {
      kind,
      pane,
      status,
      startArgs: [...agentArgs],
      script: [],
    });
    if (!this.sessions.has(pane)) this.sessions.set(pane, `sess:${name}`);
    // The harness is a direct child of the pane shell, as a real one is.
    const shell = this.pids.get(pane)?.shellPid;
    if (shell !== undefined) {
      // A real launch always forks a new pid, so a test can tell the new one apart.
      this.nextPid += 1;
      const pid = this.nextPid;
      this.tree.set(shell, [...(this.tree.get(shell) ?? []), { pid, exe: kind }]);
      this.parents.set(pid, shell);
      this.ticks.set(pid, this.bornAt());
      this.cwds.set(pid, this.cwds.get(shell) ?? this.shellCwd);
    }
    if (blocked) {
      return Reply.err("agent_not_ready");
    }
    return Reply.ok(JSON.stringify({ result: { name, kind, pane_id: pane, status } }));
  }

  async agentGet(name: string): Promise<Reply> {
    const canned = this.checkFault(Verb.Get);
    if (canned) return canned;
    const a = this.agents.get(name);
    if (!a) return Reply.err("not_found");
    return Reply.ok(
      JSON.stringify({
        result: {
          name,
          kind: a.kind,
          pane_id: a.pane,
          status: a.status,
        },
      }),
    );
  }

  async agentList(): Promise<Reply> {
    const canned = this.checkFault(Verb.List);
    if (canned) return canned;
    const agents = [...this.agents.entries()].map(([name, a]) => ({
      name,
      kind: a.kind,
      pane_id: a.pane,
      status: a.status,
    }));
    return Reply.ok(JSON.stringify({ result: { agents } }));
  }

  async agentWait(name: string, until: readonly string[], _timeoutMs: number): Promise<Reply> {
    const canned = this.checkFault(Verb.Wait);
    if (canned) return canned;
    const a = this.agents.get(name);
    if (!a) return Reply.err("not_found");
    const targets = until.length > 0 ? until : ["idle", "blocked", "exited"];
    if (!targets.includes(a.status) && a.script.length > 0) {
      a.status = a.script.shift()!;
    }
    if (targets.includes(a.status)) {
      return Reply.ok(JSON.stringify({ result: { name, status: a.status } }));
    }
    return Reply.err("timeout");
  }

  async agentPrompt(
    name: string,
    text: string,
    wait?: { until: readonly string[]; timeoutMs: number },
  ): Promise<Reply> {
    const canned = this.checkFault(Verb.Prompt);
    if (canned) return canned;
    const a = this.agents.get(name);
    if (!a) return Reply.err("not_found");
    if (a.status === "blocked") return Reply.err("agent_blocked");
    this.recordedPrompts.push([name, text]);
    const loseMode = this.lose.get(name);
    if (loseMode) {
      if (loseMode === "until_enter") {
        this.awaitingEnter.add(name);
      }
      if (wait) return Reply.err("timeout");
      return Reply.ok(JSON.stringify({ result: { name, status: a.status } }));
    }
    a.status = "working";
    if (wait) {
      return this.agentWait(name, wait.until, wait.timeoutMs);
    }
    return Reply.ok(JSON.stringify({ result: { name, status: a.status } }));
  }

  async agentSendKeys(name: string, keys: readonly string[]): Promise<Reply> {
    const canned = this.checkFault(Verb.SendKeys);
    if (canned) return canned;
    const a = this.agents.get(name);
    if (!a) return Reply.err("not_found");
    this.recordedKeys.push([name, [...keys]]);
    if (keys.includes("enter") && this.awaitingEnter.has(name)) {
      this.awaitingEnter.delete(name);
      a.status = "working";
    }
    const target = this.idleOn.get(name);
    if (target && target.length === keys.length && target.every((k, i) => k === keys[i])) {
      a.status = "idle";
    }
    return Reply.ok(JSON.stringify({ result: { ok: true } }));
  }

  /** As herdr does it: any pane's agent takes any name, from any process, no refusal. */
  async agentRename(target: string, name: string): Promise<Reply> {
    const canned = this.checkFault(Verb.AgentRename);
    if (canned) return canned;
    const a = this.agents.get(target);
    if (!a) return Reply.err("not_found");
    this.agents.delete(target);
    this.agents.set(name, a);
    this.renamed.push([target, name]);
    return Reply.ok(
      JSON.stringify({ result: { name, kind: a.kind, pane_id: a.pane, status: a.status } }),
    );
  }

  async notificationShow(title: string, body: string, sound?: string): Promise<Reply> {
    const canned = this.checkFault(Verb.NotificationShow);
    if (canned) return canned;
    this.recordedNotifications.push([title, body, sound ?? null]);
    return Reply.ok(JSON.stringify({ result: { ok: true } }));
  }

  async paneSplit(target: string, dir: string): Promise<Reply> {
    const canned = this.checkFault(Verb.PaneSplit);
    if (canned) return canned;
    const tab = this.panes.get(target);
    if (!tab) return Reply.err("not_found");
    this.nextId += 1;
    const pane = `p${this.nextId}`;
    this.panes.set(pane, tab);
    this.order.push(pane);
    this.splits.push([target, dir]);
    return Reply.ok(JSON.stringify({ result: { pane_id: pane, tab_id: tab } }));
  }

  async paneSplitIn(target: string, dir: string, cwd: string): Promise<Reply> {
    const reply = await this.paneSplit(target, dir);
    if (reply.ok) {
      try {
        const parsed = JSON.parse(reply.body) as { result?: { pane_id?: string } };
        if (parsed.result?.pane_id) {
          this.splitCwds.push([parsed.result.pane_id, cwd]);
        }
      } catch {
        // ignore
      }
    }
    return reply;
  }

  async paneClose(pane: string): Promise<Reply> {
    const canned = this.checkFault(Verb.PaneClose);
    if (canned) return canned;
    const tab = this.panes.get(pane);
    if (!tab) return Reply.err("not_found");
    this.panes.delete(pane);
    this.foreign.delete(pane);
    this.meta.delete(pane);
    this.pids.delete(pane);
    this.sessions.delete(pane);
    for (const [name, a] of this.agents.entries()) {
      if (a.pane === pane) this.agents.delete(name);
    }
    this.dropIfEmpty(tab);
    this.closed.push(pane);
    return Reply.ok(JSON.stringify({ result: { closed: pane } }));
  }

  async paneList(): Promise<Reply> {
    const canned = this.checkFault(Verb.PaneList);
    if (canned) return canned;
    const panes = this.order
      .filter((id) => this.panes.has(id))
      .map((paneId) => {
        const tabId = this.panes.get(paneId)!;
        const wsId = this.wsOf(tabId);
        const m = this.meta.get(paneId);
        return {
          pane_id: paneId,
          tab_id: tabId,
          tab_label: this.tabs.get(tabId) ?? "",
          workspace_id: wsId,
          workspace_label: this.wsLabel(wsId),
          tokens: m?.tokens ?? {},
          display_agent: m?.display ?? null,
          agent_session: this.sessions.get(paneId) ?? null,
          status: this.seededStatus.get(paneId) ?? "idle",
        };
      });
    return Reply.ok(JSON.stringify({ result: { panes } }));
  }

  async tabCreate(name: string): Promise<Reply> {
    const canned = this.checkFault(Verb.TabCreate);
    if (canned) return canned;
    const tab = this.newTab("w1", name);
    this.nextId += 1;
    const pane = `p${this.nextId}`;
    this.panes.set(pane, tab);
    this.order.push(pane);
    return Reply.ok(JSON.stringify({ result: { tab_id: tab, pane_id: pane, label: name } }));
  }

  async tabClose(tab: string): Promise<Reply> {
    const canned = this.checkFault(Verb.TabClose);
    if (canned) return canned;
    if (!this.tabs.has(tab)) return Reply.err("not_found");
    for (const [p, t] of [...this.panes.entries()]) if (t === tab) {
      this.panes.delete(p);
      this.sessions.delete(p);
    }
    this.tabs.delete(tab);
    this.tabWs.delete(tab);
    return Reply.ok(JSON.stringify({ result: { closed: tab } }));
  }

  async tabList(): Promise<Reply> {
    const canned = this.checkFault(Verb.TabList);
    if (canned) return canned;
    const tabs = [...this.tabs.entries()].map(([tabId, label]) => ({
      tab_id: tabId,
      label,
      workspace_id: this.wsOf(tabId),
    }));
    return Reply.ok(JSON.stringify({ result: { tabs } }));
  }

  async paneGet(pane: string): Promise<Reply> {
    const canned = this.checkFault(Verb.PaneGet);
    if (canned) return canned;
    const tabId = this.panes.get(pane);
    if (!tabId) return Reply.err("not_found");
    const wsId = this.wsOf(tabId);
    const m = this.meta.get(pane);
    return Reply.ok(
      JSON.stringify({
        result: {
          pane: {
            pane_id: pane, tab_id: tabId, workspace_id: wsId, tokens: m?.tokens ?? {},
            display_agent: m?.display ?? null, agent_session: this.sessions.get(pane) ?? null,
          },
        },
      }),
    );
  }

  async paneMove(pane: string, to: MoveTo): Promise<Reply> {
    const canned = this.checkFault(Verb.PaneMove);
    if (canned) return canned;
    const oldTab = this.panes.get(pane);
    if (!oldTab) return Reply.err("not_found");
    this.moves.push([pane, to]);
    if (to.kind === "new_tab") {
      const ws = to.workspace ?? this.wsOf(oldTab);
      const tab = this.newTab(ws, to.label);
      this.panes.set(pane, tab);
    } else if (to.kind === "new_workspace") {
      const ws = this.workspaceNamed(to.label);
      const tab = this.newTab(ws, to.tabLabel);
      this.panes.set(pane, tab);
    } else {
      this.panes.set(pane, to.tab);
    }
    const landed = this.renumberMoves ? this.renumberPane(pane) : pane;
    this.movedIds.push(landed);
    this.dropIfEmpty(oldTab);
    if (this.afterMoveFault !== null) {
      this.faults.set(Verb.PaneList, this.afterMoveFault);
      this.afterMoveFault = null;
    }
    return Reply.ok(JSON.stringify({ result: { pane_id: landed, tab_id: this.panes.get(landed) } }));
  }

  /** Gives a pane a fresh id, carrying every per-pane map across, as a move to another workspace does. */
  private renumberPane(pane: string): string {
    this.nextId += 1;
    const now = `p${this.nextId}`;
    const tab = this.panes.get(pane)!;
    this.panes.delete(pane);
    this.panes.set(now, tab);
    this.order.splice(this.order.indexOf(pane), 1, now);
    const carry = <T,>(map: Map<string, T>): void => {
      const value = map.get(pane);
      if (value === undefined) return;
      map.delete(pane);
      map.set(now, value);
    };
    carry(this.text);
    carry(this.textScript);
    carry(this.foreign);
    carry(this.meta);
    carry(this.pids);
    carry(this.sessions);
    carry(this.seededStatus);
    for (const agent of this.agents.values()) {
      if (agent.pane === pane) agent.pane = now;
    }
    return now;
  }

  async workspaceList(): Promise<Reply> {
    const canned = this.checkFault(Verb.WorkspaceList);
    if (canned) return canned;
    if (!this.workspaces.has("w1")) {
      this.workspaces.set("w1", "main");
    }
    const workspaces = [...this.workspaces.entries()].map(([workspaceId, label]) => ({
      workspace_id: workspaceId,
      label,
    }));
    return Reply.ok(JSON.stringify({ result: { workspaces } }));
  }

  async paneReportMetadata(
    pane: string,
    _source: string,
    tokens: readonly (readonly [string, string])[],
    display?: string,
  ): Promise<Reply> {
    const canned = this.checkFault(Verb.PaneReportMetadata);
    if (canned) return canned;
    if (!this.panes.has(pane)) return Reply.err("not_found");
    const entry = this.meta.get(pane) ?? { tokens: {} };
    for (const [k, v] of tokens) {
      entry.tokens[k] = v;
    }
    if (display !== undefined) {
      entry.display = display;
    }
    this.meta.set(pane, entry);
    return Reply.ok(JSON.stringify({ result: { ok: true } }));
  }

  async paneSendKeys(pane: string, keys: readonly string[]): Promise<Reply> {
    const canned = this.checkFault(Verb.PaneSendKeys);
    if (canned) return canned;
    if (!this.panes.has(pane)) return Reply.err("not_found");
    this.paneKeys.push([pane, [...keys]]);
    return Reply.ok(JSON.stringify({ result: { ok: true } }));
  }

  async paneRead(pane: string, _lines: number): Promise<Reply> {
    const canned = this.checkFault(Verb.PaneRead);
    if (canned) return canned;
    const script = this.textScript.get(pane);
    if (script && script.length > 0) {
      const val = script.length > 1 ? script.shift()! : script[0]!;
      return Reply.ok(val);
    }
    return Reply.ok(this.text.get(pane) ?? "");
  }

  async paneProcessInfo(pane: string): Promise<Reply> {
    const canned = this.checkFault(Verb.PaneProcessInfo);
    if (canned) return canned;
    if (!this.panes.has(pane)) return Reply.err("not_found");
    const info = this.pids.get(pane);
    if (!info) return Reply.err("not_found");
    return Reply.ok(
      JSON.stringify({
        result: {
          process_info: {
            shell_pid: info.shellPid,
            // An idle pane has its shell in the foreground; a busy one has another group.
            foreground_process_group_id: info.fgPids[0] ?? info.shellPid,
            foreground_processes: info.fgPids.map((pid) => ({ pid, name: "" })),
          },
        },
      }),
    );
  }
}
