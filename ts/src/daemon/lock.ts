import fs from "node:fs";
import path from "node:path";
import type { FileLockHandle, FileLockProvider } from "../contracts/index.js";

export type { FileLockHandle, FileLockProvider };

function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | undefined)?.code;
    // EPERM means the process exists but belongs to another user.
    return code === "EPERM";
  }
}

/**
 * Exclusive lockfile provider using atomic `O_CREAT | O_EXCL` with PID liveness
 * recovery for stale locks left by crashed processes.
 *
 * Keeps an in-process held-set as well so two daemons in the same Node process
 * (e.g. concurrent tests) cannot steal each other's lock.
 */
export class AtomicFileLockProvider implements FileLockProvider {
  private static readonly heldInProcess = new Set<string>();

  tryLockExclusive(lockPath: string): FileLockHandle | null {
    const resolved = path.resolve(lockPath);
    if (AtomicFileLockProvider.heldInProcess.has(resolved)) {
      return null;
    }

    fs.mkdirSync(path.dirname(resolved), { recursive: true });

    const tryAcquire = (): boolean => {
      try {
        const fd = fs.openSync(resolved, "wx");
        try {
          fs.writeFileSync(fd, `${process.pid}\n`, "utf8");
        } finally {
          fs.closeSync(fd);
        }
        return true;
      } catch (err) {
        const code = (err as NodeJS.ErrnoException | undefined)?.code;
        if (code !== "EEXIST") throw err;
        return false;
      }
    };

    if (!tryAcquire()) {
      // Check if the lockfile belongs to a dead process (stale lock after crash).
      try {
        const raw = fs.readFileSync(resolved, "utf8").trim();
        const pid = Number.parseInt(raw, 10);
        if (!isPidAlive(pid)) {
          fs.unlinkSync(resolved);
          if (!tryAcquire()) {
            return null;
          }
        } else {
          return null;
        }
      } catch {
        return null;
      }
    }

    AtomicFileLockProvider.heldInProcess.add(resolved);
    let released = false;
    return {
      release(): void {
        if (released) return;
        released = true;
        AtomicFileLockProvider.heldInProcess.delete(resolved);
        try {
          fs.unlinkSync(resolved);
        } catch {
          // ignore if already removed
        }
      },
    };
  }
}

/** Default lockfile name inside `runsDir`. */
export const WORKSPACE_LOCK_FILE = ".qq.lock";
