import { randomUUID } from "node:crypto";
import { parse } from "smol-toml";

const DATE = /\d{4}-\d{2}-\d{2}(?:[Tt ]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:[Zz]|[+-]\d{2}:\d{2})?)?|\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?/y;
export const DATETIME_FIELD = "$__toml_private_datetime";

export class TomlDatetime {
  readonly value: string;

  constructor(raw: string) {
    const match = /^(?:(\d{4})-(\d{2})-(\d{2})(?:[Tt ]|$))?(?:(\d{2}):(\d{2})(?::(\d{2})(?:\.(\d+))?)?([Zz]|[+-]\d{2}:\d{2})?)?$/.exec(raw);
    const bad = () => new Error("invalid datetime '" + raw + "'");
    if (!match || !match[1] && (!match[4] || match[8])) throw bad();
    const [, year, month, day, hour, minute, second, fraction, offset] = match;
    let date = "";
    if (year !== undefined) {
      const leap = +year % 4 === 0 && (+year % 100 !== 0 || +year % 400 === 0);
      const days = [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
      const max = days[Number(month) - 1];
      if (max === undefined || Number(day) < 1 || Number(day) > max) throw bad();
      date = year + "-" + month + "-" + day;
    }
    let time = "";
    if (hour !== undefined) {
      if (+hour > 23 || Number(minute) > 59 || Number(second ?? 0) > 60) throw bad();
      time = hour + ":" + minute + (second === undefined ? "" : ":" + second);
      if (fraction !== undefined) time += "." + (fraction.slice(0, 9).replace(/0+$/, "") || "0");
    }
    let zone = offset?.toUpperCase() ?? "";
    if (zone && zone !== "Z") {
      if (Number(zone.slice(1, 3)) > 23 || Number(zone.slice(4)) > 59) throw bad();
      if (zone === "-00:00") zone = "+00:00";
    }
    this.value = date + (date && time ? "T" : "") + time + zone;
  }

  toJSON(): Record<typeof DATETIME_FIELD, string> {
    return { [DATETIME_FIELD]: this.value };
  }
}

function quotedEnd(text: string, start: number): number {
  const quote = text[start]!;
  const triple = text.startsWith(quote.repeat(3), start);
  let i = start + (triple ? 3 : 1);
  while (i < text.length) {
    if (quote === '"' && text[i] === "\\") {
      i += 2;
    } else if (text.startsWith(triple ? quote.repeat(3) : quote, i)) {
      i += triple ? 3 : 1;
      if (triple) while (text[i] === quote) i++;
      return i;
    } else {
      i++;
    }
  }
  return text.length;
}

// smol-toml's default Date representation truncates time to milliseconds. Keep
// raw date/time tokens in value positions, leaving strings and keys to the parser.
export function parseLosslessDates(text: string): Record<string, unknown> {
  const values = new Map<string, TomlDatetime>();
  const contexts: ("array" | "inline")[] = [];
  let marker = "";
  let valueStart = false;
  let last = 0;
  const parts: string[] = [];
  for (let i = 0; i < text.length;) {
    const c = text[i]!;
    if (c === '"' || c === "'") {
      i = quotedEnd(text, i);
      valueStart = false;
      continue;
    }
    if (c === "#") {
      const eol = text.indexOf("\n", i);
      i = eol === -1 ? text.length : eol;
      continue;
    }
    if (c === " " || c === "\t" || c === "\r" || c === "\n") {
      i++;
      continue;
    }
    if (valueStart && c >= "0" && c <= "9") {
      DATE.lastIndex = i;
      const m = DATE.exec(text);
      if (m && (DATE.lastIndex === text.length || /[ \t\r\n#,}\]]/.test(text[DATE.lastIndex]!))) {
        marker ||= randomUUID();
        const key = marker + ":" + values.size;
        values.set(key, new TomlDatetime(m[0]));
        parts.push(text.slice(last, i), JSON.stringify(key));
        i = last = DATE.lastIndex;
        valueStart = false;
        continue;
      }
    }
    if (c === "=") valueStart = true;
    else if (c === "[" && valueStart) contexts.push("array");
    else if (c === "{") {
      contexts.push("inline");
      valueStart = false;
    } else if (c === ",") valueStart = contexts.at(-1) === "array";
    else {
      if (c === "]" && contexts.at(-1) === "array") contexts.pop();
      if (c === "}" && contexts.at(-1) === "inline") contexts.pop();
      valueStart = false;
    }
    i++;
  }
  const doc: Record<string, unknown> = parse(parts.length ? parts.join("") + text.slice(last) : text);
  if (!values.size) return doc;
  function restore(v: unknown): unknown {
    if (typeof v === "string") return values.get(v) ?? v;
    if (Array.isArray(v)) return v.map(restore);
    if (v && typeof v === "object") {
      const table = v as Record<string, unknown>;
      for (const k of Object.keys(table)) table[k] = restore(table[k]);
    }
    return v;
  }
  return restore(doc) as Record<string, unknown>;
}
