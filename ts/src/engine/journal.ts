export class JournalError extends Error {
  override readonly name = "JournalError";

  constructor(
    readonly kind: "StorageError" | "SerializationError" | "SequenceConflict",
    message: string,
    readonly expectedSeq?: number,
    options?: ErrorOptions,
  ) {
    super(message, options);
  }

  static sequenceConflict(workflowId: string, expectedSeq: number, actualSeq: number): JournalError {
    return new JournalError("SequenceConflict",
      `journal sequence conflict for ${workflowId}: expected ${expectedSeq}, got ${actualSeq}`, expectedSeq);
  }
}

export class EventRecord {
  constructor(
    readonly seq: number,
    readonly ts_ms: number,
    readonly kind: string,
    readonly payload_json: string,
  ) {}
}

export class SnapshotRecord {
  constructor(readonly seq: number, readonly state_json: string) {}
}

export interface Journal {
  appendEvent(workflowId: string, event: EventRecord): number;
  appendSnapshot(workflowId: string, snapshot: SnapshotRecord): void;
  loadEvents(workflowId: string, sinceSeq: number): EventRecord[];
  loadLatestSnapshot(workflowId: string): SnapshotRecord | undefined;
}
