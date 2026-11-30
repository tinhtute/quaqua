import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { FileLockHandle, FileLockProvider } from "../core/contracts/index.js";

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
 * Exclusive lockfile provider using atomic hard-link creation (`linkSync` from a
 * fully-written unique temp file) so a new lockfile always contains a valid PID
 * the instant it becomes visible, plus safe stale-lock reclamation.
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

    const dir = path.dirname(resolved);
    fs.mkdirSync(dir, { recursive: true });

    const token = `${process.pid}:${crypto.randomBytes(8).toString("hex")}`;
    const tmp = path.join(dir, `.qq.lock.tmp.${process.pid}.${crypto.randomBytes(6).toString("hex")}`);
    fs.writeFileSync(tmp, `${token}\n`, { encoding: "utf8", mode: 0o600 });

    const tryLink = (): boolean => {
      try {
        fs.linkSync(tmp, resolved);
        return true;
      } catch (err) {
        const code = (err as NodeJS.ErrnoException | undefined)?.code;
        if (code !== "EEXIST") throw err;
        return false;
      }
    };

    try {
      if (!tryLink()) {
        // Inspect existing lockfile. Only reclaim when it holds a parseable dead PID.
        // Move it to a unique tombstone first so two concurrent reclaimers cannot
        // unlink a third launcher's newly-created lockfile.
        let reclaimed = false;
        try {
          const stBefore = fs.statSync(resolved);
          const raw = fs.readFileSync(resolved, "utf8").trim();
          const pidStr = raw.split(":")[0] ?? "";
          const pid = Number.parseInt(pidStr, 10);
          if (Number.isInteger(pid) && pid > 0 && !isPidAlive(pid)) {
            const stale = path.join(
              dir,
              `.qq.lock.stale.${process.pid}.${crypto.randomBytes(6).toString("hex")}`,
            );
            // Re-check inode didn't change before moving it aside.
            const stNow = fs.statSync(resolved);
            if (stNow.ino === stBefore.ino && stNow.dev === stBefore.dev) {
              fs.renameSync(resolved, stale);
              try {
                fs.unlinkSync(stale);
              } catch {
                // ignore
              }
              reclaimed = tryLink();
            }
          }
        } catch {
          reclaimed = false;
        }
        if (!reclaimed) {
          return null;
        }
      }
    } finally {
      try {
        fs.unlinkSync(tmp);
      } catch {
        // ignore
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
          const cur = fs.readFileSync(resolved, "utf8").trim();
          if (cur === token) {
            fs.unlinkSync(resolved);
          }
        } catch {
          // ignore if already removed
        }
      },
    };
  }
}

/** Default lockfile name inside `runsDir`. */
export const WORKSPACE_LOCK_FILE = ".qq.lock";
