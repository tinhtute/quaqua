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
}

/**
 * Spawns `command` with stdin closed and stdout/stderr captured, waiting at most `limitMs`.
 * On expiry the child is killed with SIGKILL and rejects with ProcTimeoutError.
 */
export function outputWithin(
  command: string,
  args: readonly string[],
  limitMs: number,
  options: OutputWithinOptions = {},
): Promise<ProcOutput> {
  return new Promise((resolve, reject) => {
    const spawnOpts: SpawnOptions = {
      cwd: options.cwd,
      env: options.env,
      stdio: ["ignore", "pipe", "pipe"],
    };

    const child = spawn(command, args, spawnOpts);
    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    let settled = false;

    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      try {
        child.kill("SIGKILL");
      } catch {
        // ignore if already exited
      }
      reject(new ProcTimeoutError(limitMs));
    }, limitMs);

    child.stdout?.on("data", (chunk: Buffer) => {
      stdoutChunks.push(chunk);
    });
    child.stderr?.on("data", (chunk: Buffer) => {
      stderrChunks.push(chunk);
    });

    child.on("error", (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(err);
    });

    child.on("close", (code, signal) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({
        code,
        signal,
        stdout: Buffer.concat(stdoutChunks),
        stderr: Buffer.concat(stderrChunks),
      });
    });
  });
}
