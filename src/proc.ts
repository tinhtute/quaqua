import { spawn, type SpawnOptions } from "node:child_process";

export interface ProcOutput {
  code: number | null;
  signal: NodeJS.Signals | null;
  stdout: Buffer;
  stderr: Buffer;
}

export class ProcTimeoutError extends Error {
  readonly code = "ETIMEDOUT";
  constructor(limitMs: number) {
    super(`child did not finish within ${limitMs / 1000}s`);
    this.name = "ProcTimeoutError";
  }
}

export interface OutputWithinOptions {
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  input?: string | Uint8Array;
  signal?: AbortSignal;
}

/**
 * Spawns `command` with optional stdin and stdout/stderr captured, waiting at most `limitMs`.
 * On expiry the child is killed with SIGKILL and rejects with ProcTimeoutError.
 */
export function outputWithin(
  command: string,
  args: readonly string[],
  limitMs: number,
  options: OutputWithinOptions = {},
): Promise<ProcOutput> {
  return new Promise((resolve, reject) => {
    const signal = options.signal;
    signal?.throwIfAborted();
    const ownGroup = signal !== undefined && process.platform !== "win32";
    const spawnOpts: SpawnOptions = {
      cwd: options.cwd,
      env: options.env,
      detached: ownGroup,
      stdio: [options.input === undefined ? "ignore" : "pipe", "pipe", "pipe"],
    };

    const child = spawn(command, args, spawnOpts);
    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    let settled = false;

    const killAndReject = (err: unknown) => {
      if (settled) return;
      settled = true;
      cleanup();
      try {
        if (ownGroup && child.pid !== undefined) process.kill(-child.pid, "SIGKILL");
        else child.kill("SIGKILL");
      } catch {
        // ignore if already exited
      }
      child.stdin?.destroy();
      child.stdout?.destroy();
      child.stderr?.destroy();
      reject(err);
    };
    const abort = () => killAndReject(signal?.reason);
    const timer = setTimeout(() => killAndReject(new ProcTimeoutError(limitMs)), limitMs);
    const cleanup = () => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", abort);
    };
    signal?.addEventListener("abort", abort, { once: true });

    child.stdout?.on("data", (chunk: Buffer) => {
      stdoutChunks.push(chunk);
    });
    child.stderr?.on("data", (chunk: Buffer) => {
      stderrChunks.push(chunk);
    });
    child.stdin?.on("error", () => { /* child may exit without reading stdin */ });
    child.stdin?.end(options.input);

    child.on("error", (err) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(err);
    });

    child.on("close", (code, signal) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve({
        code,
        signal,
        stdout: Buffer.concat(stdoutChunks),
        stderr: Buffer.concat(stderrChunks),
      });
    });
  });
}
