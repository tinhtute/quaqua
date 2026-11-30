import type { JsonValue } from "../core/rpc/index.js";
import type { Journal, Store } from "./store.js";

/** Where a workflow stands after one advance. */
export type Progress =
  | { kind: "running" }
  | { kind: "completed" }
  | { kind: "failed"; reason: string };

/** Minimal event shape pushed into a workflow loop (matches engine's WorkflowEvent::Signal). */
export interface SignalEvent {
  kind: "signal";
  source: string;
  name: string;
  payload: JsonValue;
}

export type WorkflowEvent = SignalEvent;

/** Type-erased workflow runner the supervisor loop drives. */
export interface WorkflowDriver {
  /** Delivers `events` (possibly empty: a due timer) and runs to the next block. */
  advance(journal: Journal, events: WorkflowEvent[]): Promise<Progress> | Progress;
  /** Epoch-ms deadline of the earliest pending timer after the last advance. */
  nextDeadline(): number | null;
}

/**
 * Builds a driver for `(workflowId, input)`; `undefined` input means a restart
 * that must resume from the journal.
 */
export type Factory = (
  workflowId: string,
  input?: JsonValue,
) => Promise<WorkflowDriver> | WorkflowDriver;

/**
 * Called once for each workflow whose loop is newly live: created by `start`
 * or revived by `recover`.
 */
export type LiveHook = (supervisor: Supervisor, store: Store, workflowId: string) => void;

type Msg = { kind: "event"; event: WorkflowEvent } | { kind: "stop" };

class AsyncQueue {
  private readonly items: Msg[] = [];
  private waiter: ((msg: Msg | null) => void) | null = null;
  private closed = false;

  push(msg: Msg): boolean {
    if (this.closed) return false;
    if (this.waiter) {
      const resolve = this.waiter;
      this.waiter = null;
      resolve(msg);
      return true;
    }
    this.items.push(msg);
    return true;
  }

  close(): void {
    this.closed = true;
    if (this.waiter) {
      const resolve = this.waiter;
      this.waiter = null;
      resolve(null);
    }
  }

  tryDrain(): Msg[] {
    if (this.items.length === 0) return [];
    return this.items.splice(0, this.items.length);
  }

  recv(timeoutMs?: number): Promise<{ timedOut: boolean; msg: Msg | null }> {
    if (this.items.length > 0) {
      return Promise.resolve({ timedOut: false, msg: this.items.shift()! });
    }
    if (this.closed) {
      return Promise.resolve({ timedOut: false, msg: null });
    }
    return new Promise((resolve) => {
      let timer: ReturnType<typeof setTimeout> | null = null;
      const done = (result: { timedOut: boolean; msg: Msg | null }) => {
        if (timer) {
          clearTimeout(timer);
          timer = null;
        }
        resolve(result);
      };
      this.waiter = (msg) => done({ timedOut: false, msg });
      if (timeoutMs !== undefined) {
        timer = setTimeout(() => {
          this.waiter = null;
          done({ timedOut: true, msg: null });
        }, Math.max(0, timeoutMs));
      }
    });
  }
}

interface Slot {
  queue: AsyncQueue;
  done: Promise<void>;
  finished: boolean;
}

export class Supervisor {
  private readonly store: Store;
  private readonly kinds: Map<string, Factory>;
  private readonly liveHooks: LiveHook[] = [];
  private readonly loops = new Map<string, Slot>();
  private readonly starting = new Set<string>();
  private closed = false;

  constructor(store: Store, kinds: Map<string, Factory>) {
    this.store = store;
    this.kinds = kinds;
  }

  onLive(hook: LiveHook): void {
    this.liveHooks.push(hook);
  }

  private fireLive(id: string): void {
    for (const h of [...this.liveHooks]) {
      h(this, this.store, id);
    }
  }

  /**
   * Starts a workflow loop. A repeat of a live or finished id changes nothing
   * and returns `false`.
   */
  async start(kind: string, id: string, input: JsonValue): Promise<boolean> {
    const factory = this.kinds.get(kind);
    if (!factory) {
      throw new Error(`unknown workflow kind '${kind}'`);
    }
    if (this.closed) {
      throw new Error("daemon is shutting down");
    }
    const existingSlot = this.loops.get(id);
    if (this.starting.has(id) || (existingSlot && !existingSlot.finished)) {
      return false;
    }
    const row = this.store.workflow(id);
    if (row && row.finished_ms !== null) {
      return false;
    }

    this.starting.add(id);
    try {
      const driver = await factory(id, input);
      // First advance writes the replay base before registering the row.
      const progress = await driver.advance(this.store.journal(), []);
      this.store.registerWorkflow(id, kind, Date.now());
      const live = progress.kind === "running";
      if (progress.kind === "running") {
        this.spawnLoop(id, driver, /* skipInitialAdvance */ true);
      } else if (progress.kind === "completed") {
        this.store.finishWorkflow(id, "completed", Date.now());
      } else {
        console.error(`quaqua daemon: workflow ${id} failed: ${progress.reason}`);
        this.store.finishWorkflow(id, "failed", Date.now());
      }
      if (live) {
        this.fireLive(id);
      }
      return true;
    } finally {
      this.starting.delete(id);
    }
  }

  /** Restarts the loop of every unfinished workflow whose kind is registered. */
  async recover(): Promise<string[]> {
    const revived: string[] = [];
    for (const row of this.store.workflows()) {
      const existing = this.loops.get(row.id);
      if (row.finished_ms !== null || (existing && !existing.finished)) {
        continue;
      }
      const factory = this.kinds.get(row.kind);
      if (!factory) {
        console.error(`quaqua daemon: no kind '${row.kind}' for workflow ${row.id}`);
        continue;
      }
      try {
        const driver = await factory(row.id, undefined);
        this.spawnLoop(row.id, driver, /* skipInitialAdvance */ false);
        this.fireLive(row.id);
        revived.push(row.id);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        console.error(`quaqua daemon: cannot recover ${row.id}: ${msg}`);
      }
    }
    return revived;
  }

  /** Pushes an observation into a running workflow's loop. */
  signal(id: string, source: string, name: string, payload: JsonValue): void {
    const slot = this.loops.get(id);
    if (!slot || slot.finished) {
      throw new Error(`workflow '${id}' is not running`);
    }
    const ok = slot.queue.push({
      kind: "event",
      event: { kind: "signal", source, name, payload },
    });
    if (!ok) {
      throw new Error(`workflow '${id}' is not running`);
    }
  }

  isRunning(id: string): boolean {
    const slot = this.loops.get(id);
    return slot !== undefined && !slot.finished;
  }

  /** Stops every loop and waits for it. Workflows stay unfinished in the database. */
  async shutdown(): Promise<void> {
    this.closed = true;
    const slots = [...this.loops.values()];
    this.loops.clear();
    for (const s of slots) {
      s.queue.push({ kind: "stop" });
    }
    await Promise.all(slots.map((s) => s.done));
  }

  private spawnLoop(id: string, driver: WorkflowDriver, skipInitialAdvance: boolean): void {
    const queue = new AsyncQueue();
    const slot: Slot = {
      queue,
      finished: false,
      done: Promise.resolve(),
    };
    this.loops.set(id, slot);
    slot.done = this.runLoop(id, driver, queue, skipInitialAdvance).finally(() => {
      slot.finished = true;
      queue.close();
    });
  }

  private async runLoop(
    id: string,
    driver: WorkflowDriver,
    queue: AsyncQueue,
    skipInitialAdvance: boolean,
  ): Promise<void> {
    const journal = this.store.journal();
    let events: WorkflowEvent[] = [];
    let stopping = false;
    let first = true;

    for (;;) {
      if (!(first && skipInitialAdvance)) {
        const batch = events;
        events = [];
        try {
          const progress = await driver.advance(journal, batch);
          if (progress.kind === "completed") {
            this.store.finishWorkflow(id, "completed", Date.now());
            return;
          }
          if (progress.kind === "failed") {
            console.error(`quaqua daemon: workflow ${id} failed: ${progress.reason}`);
            this.store.finishWorkflow(id, "failed", Date.now());
            return;
          }
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          console.error(`quaqua daemon: workflow ${id} stopped: ${msg}`);
          return;
        }
      }
      first = false;

      if (stopping) {
        return;
      }

      const deadline = driver.nextDeadline();
      let res: { timedOut: boolean; msg: Msg | null };
      if (deadline !== null) {
        const now = Date.now();
        if (deadline <= now) {
          continue;
        }
        res = await queue.recv(deadline - now);
        if (res.timedOut) {
          continue;
        }
      } else {
        res = await queue.recv();
      }

      if (!res.msg || res.msg.kind === "stop") {
        return;
      }
      events.push(res.msg.event);

      // Fold in whatever else is already queued, in order.
      for (const m of queue.tryDrain()) {
        if (m.kind === "event") {
          events.push(m.event);
        } else {
          stopping = true;
          break;
        }
      }
    }
  }
}
