import { ActivityError, type ActivityRequest, type ActivityResult } from "./activity.js";
import { TimerQueue, type RunnerClock } from "./clock.js";
import { EventRecord, SnapshotRecord, type Journal } from "./journal.js";

export class VirtualClock implements RunnerClock {
  private readonly timers = new TimerQueue(true);

  constructor(private timestampMs = 0) {}

  nowMs(): number { return this.timestampMs; }
  now(): Date { return new Date(this.timestampMs); }
  scheduleTimer(id: string, durationMs: number): void {
    this.timers.push(id, this.timestampMs + durationMs);
  }
  advance(durationMs: number): string[] { return this.fireDue(this.timestampMs + durationMs); }
  advanceToNextTimer(): [number, string[]] | undefined {
    const deadline = this.nextDeadline();
    if (deadline === undefined) return undefined;
    const fired = this.fireDue(deadline);
    return [this.timestampMs, fired];
  }
  setNow(ms: number): void { this.timestampMs = Math.max(this.timestampMs, ms); }
  nextDeadline(): number | undefined { return this.timers.nextDeadline(); }
  fireDue(nowMs: number): string[] {
    this.setNow(nowMs);
    return this.timers.fireDue(this.timestampMs);
  }
  pendingTimersCount(): number { return this.timers.size; }
  advancesVirtually(): boolean { return true; }
}

export class MockActivities {
  private readonly canned = new Map<string, ActivityResult>();
  private readonly latencies = new Map<string, number>();
  private defaultResult?: ActivityResult;
  private readonly callLog: [string, ActivityRequest][] = [];

  register(id: string, result: ActivityResult): void {
    this.canned.set(id, structuredClone(result));
  }
  registerWithLatency(id: string, result: ActivityResult, latencyMs: number): void {
    this.latencies.set(id, latencyMs);
    this.register(id, result);
  }
  setDefault(result: ActivityResult): void { this.defaultResult = structuredClone(result); }
  execute(id: string, request: ActivityRequest): ActivityResult {
    this.callLog.push([id, structuredClone(request)]);
    const result = this.canned.get(id) ?? this.defaultResult;
    if (result !== undefined) return structuredClone(result);
    throw new ActivityError("NotFound", `no mock result registered for activity ID: ${id}`);
  }
  calls(): readonly (readonly [string, ActivityRequest])[] { return this.callLog; }
  callCount(): number { return this.callLog.length; }
}

export class InMemoryJournal implements Journal {
  private readonly events = new Map<string, EventRecord[]>();
  private readonly snapshots = new Map<string, SnapshotRecord[]>();

  allEvents(workflowId: string): readonly EventRecord[] { return this.events.get(workflowId) ?? []; }
  allSnapshots(workflowId: string): readonly SnapshotRecord[] { return this.snapshots.get(workflowId) ?? []; }

  appendEvent(workflowId: string, event: EventRecord): number {
    const list = this.events.get(workflowId) ?? [];
    const seq = event.seq || list.length + 1;
    list.push(new EventRecord(seq, event.ts_ms, event.kind, event.payload_json));
    this.events.set(workflowId, list);
    return seq;
  }

  appendSnapshot(workflowId: string, snapshot: SnapshotRecord): void {
    const list = this.snapshots.get(workflowId) ?? [];
    list.push(new SnapshotRecord(snapshot.seq, snapshot.state_json));
    this.snapshots.set(workflowId, list);
  }

  loadEvents(workflowId: string, sinceSeq: number): EventRecord[] {
    return this.allEvents(workflowId).filter(e => e.seq >= sinceSeq)
      .map(e => new EventRecord(e.seq, e.ts_ms, e.kind, e.payload_json));
  }

  loadLatestSnapshot(workflowId: string): SnapshotRecord | undefined {
    const snapshot = this.allSnapshots(workflowId).at(-1);
    return snapshot && new SnapshotRecord(snapshot.seq, snapshot.state_json);
  }
}
