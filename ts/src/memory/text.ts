import { readFileSync, readdirSync, statSync } from "node:fs";

const utf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

export function readText(path: string): string | undefined {
  try {
    return utf8.decode(readFileSync(path));
  } catch {
    return undefined;
  }
}

export function isFile(path: string): boolean {
  try {
    return statSync(path).isFile();
  } catch {
    return false;
  }
}

export function isDir(path: string): boolean {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
}

export function names(path: string): string[] {
  try {
    return readdirSync(path, { encoding: "buffer" }).flatMap((name) => {
      try {
        return [utf8.decode(name)];
      } catch {
        return [];
      }
    }).sort(compare);
  } catch {
    return [];
  }
}

export function validSessionId(id: string): boolean {
  return id.length > 0 && id.length <= 128 && !/[^A-Za-z0-9_-]/u.test(id);
}

export function lines(text: string): string[] {
  if (!text) return [];
  const parts = text.split(/\r?\n/);
  if (text.endsWith("\n")) parts.pop();
  return parts;
}

export function chars(text: string): number {
  return [...text].length;
}

export function take(text: string, max: number): string {
  return [...text].slice(0, max).join("");
}

export function trim(text: string): string {
  return text.replace(/^\p{White_Space}+|\p{White_Space}+$/gu, "");
}

export function compare(a: string, b: string): number {
  return Buffer.compare(Buffer.from(a), Buffer.from(b));
}

export function field(value: unknown, key: string): unknown {
  return value && typeof value === "object" && Object.hasOwn(value, key)
    ? (value as Record<string, unknown>)[key]
    : undefined;
}

export function str(value: unknown, key: string): string | undefined {
  const v = field(value, key);
  return typeof v === "string" ? v : undefined;
}

export function parse(input: string): unknown {
  try {
    return JSON.parse(input) as unknown;
  } catch {
    return undefined;
  }
}
