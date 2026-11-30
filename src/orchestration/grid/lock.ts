import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import type { FileLockHandle, FileLockProvider } from "../../core/contracts/index.js";
import { AtomicFileLockProvider } from "../../daemon/lock.js";

export async function takeGridLock(
  dir: string,
  provider: FileLockProvider = new AtomicFileLockProvider(),
  waitMs = 15_000,
): Promise<FileLockHandle> {
  const path = join(dir, "grid.lock");
  const deadline = performance.now() + waitMs;
  while (true) {
    const lock = provider.tryLockExclusive(path);
    if (lock) return lock;
    if (performance.now() >= deadline) throw new Error("grid lock busy");
    await delay(10);
  }
}
