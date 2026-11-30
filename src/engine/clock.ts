export interface RunnerClock {
  nowMs(): number;
  scheduleTimer(id: string, durationMs: number): void;
  nextDeadline(): number | undefined;
  fireDue(nowMs: number): string[];
  pendingTimersCount(): number;
  advancesVirtually?(): boolean;
}

interface Timer {
  id: string;
  deadline: number;
  order: number;
}

export class TimerQueue {
  private readonly heap: Timer[] = [];
  private sequence = 0;

  constructor(private readonly sortTiesById: boolean) {}

  private less(a: Timer, b: Timer): boolean {
    if (a.deadline !== b.deadline) return a.deadline < b.deadline;
    return this.sortTiesById ? Buffer.compare(Buffer.from(a.id), Buffer.from(b.id)) < 0 : a.order < b.order;
  }

  push(id: string, deadline: number): void {
    const entry = { id, deadline, order: this.sequence++ };
    let index = this.heap.length;
    this.heap.push(entry);
    while (index > 0) {
      const parent = (index - 1) >>> 1;
      const candidate = this.heap[parent]!;
      if (!this.less(entry, candidate)) break;
      this.heap[index] = candidate;
      index = parent;
    }
    this.heap[index] = entry;
  }

  nextDeadline(): number | undefined { return this.heap[0]?.deadline; }
  get size(): number { return this.heap.length; }

  fireDue(nowMs: number): string[] {
    const ids: string[] = [];
    for (let head = this.heap[0]; head && head.deadline <= nowMs; head = this.heap[0]) {
      ids.push(head.id);
      const last = this.heap.pop()!;
      if (this.heap.length === 0) break;
      let index = 0;
      for (let child = 1; child < this.heap.length; child = index * 2 + 1) {
        if (child + 1 < this.heap.length && this.less(this.heap[child + 1]!, this.heap[child]!)) child++;
        if (!this.less(this.heap[child]!, last)) break;
        this.heap[index] = this.heap[child]!;
        index = child;
      }
      this.heap[index] = last;
    }
    return ids;
  }
}

export class SystemClock {
  nowMs(): number { return Math.max(0, Date.now()); }
  now(): Date { return new Date(); }
}

export class RealClock implements RunnerClock {
  private readonly timers = new TimerQueue(false);

  constructor(private readonly system = new SystemClock()) {}

  nowMs(): number { return this.system.nowMs(); }
  scheduleTimer(id: string, durationMs: number): void {
    this.scheduleTimerAt(id, this.nowMs() + durationMs);
  }
  scheduleTimerAt(id: string, deadlineMs: number): void { this.timers.push(id, deadlineMs); }
  nextDeadline(): number | undefined { return this.timers.nextDeadline(); }
  fireDue(nowMs: number): string[] { return this.timers.fireDue(nowMs); }
  pendingTimersCount(): number { return this.timers.size; }
}
