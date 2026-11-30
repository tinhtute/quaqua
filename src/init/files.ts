import { chmodSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, sep } from "node:path";
import { createHash, randomUUID } from "node:crypto";

export const errorMessage = (err: unknown): string => err instanceof Error ? err.message : String(err);
const missing = (err: unknown) => (err as NodeJS.ErrnoException).code === "ENOENT";

export function appendPath(root: string, relative: string): string {
  return root === "" ? relative : root + (root.endsWith(sep) ? "" : sep) + relative;
}

export function md5Hex(bytes: string | Uint8Array): string {
  return createHash("md5").update(bytes).digest("hex");
}

export function readIfPresent(path: string): Buffer | null {
  try {
    return readFileSync(path);
  } catch (err) {
    if (missing(err)) return null;
    throw new Error("init: cannot read " + path + ": " + errorMessage(err));
  }
}

export function isFile(path: string): boolean {
  return statSync(path, { throwIfNoEntry: false })?.isFile() ?? false;
}

export function setMode(path: string, mode: number): void {
  if (process.platform === "win32") return;
  try {
    chmodSync(path, mode);
  } catch (err) {
    throw new Error("init: cannot chmod " + path + ": " + errorMessage(err));
  }
}

export function writeFile(path: string, bytes: string | Uint8Array, mode: number): void {
  const parent = dirname(path);
  try {
    mkdirSync(parent, { recursive: true });
  } catch (err) {
    throw new Error("init: cannot create " + parent + ": " + errorMessage(err));
  }
  const tmp = path + "." + randomUUID() + ".qq-tmp";
  try {
    writeFileSync(tmp, bytes, { flag: "wx", mode });
    try {
      setMode(tmp, mode);
      renameSync(tmp, path);
    } finally {
      rmSync(tmp, { force: true });
    }
  } catch (err) {
    throw new Error("init: cannot write " + path + ": " + errorMessage(err));
  }
}
