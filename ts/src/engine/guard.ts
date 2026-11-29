import { readdirSync, readFileSync } from "node:fs";
import { extname, join } from "node:path";

export class DeterminismViolation {
  constructor(
    readonly file: string,
    readonly line: number,
    readonly forbiddenPattern: string,
    readonly snippet: string,
  ) {}

  toString(): string {
    return this.file + ":" + this.line + ": forbidden non-deterministic access " +
      this.forbiddenPattern + " in Workflow implementation: " + this.snippet;
  }
}

const forbiddenModules = /^(?:node:)?(?:fs(?:\/promises)?|child_process|process|net|tls|http2?|https|dgram)$/;
const workflowDeclaration = /\b(implements)\s+|\b(?:const|let|var)\s+\w+\s*:\s*Workflow\s*(?=<)/g;
const workflowInterface = /^\s*(?:[\w$]+\s*\.\s*)*Workflow(?=\s*(?:<|$))/;
const forbiddenGlobals = /\b(?:process\.|Date\.now\b|new\s+Date\s*\(\s*\)|Math\.random\b|fetch\s*\()/g;
const importBinding = /(?:\bimport\s+([^;"']+?)\s+from\s*|\b(?:require|import)\s*\(\s*)(['"])([^'"]+)\2/g;

function workflowBodyStart(code: string, afterDeclaration: number, isClass: boolean): number | undefined {
  let typeDepth = 0;
  let interfaceStart = afterDeclaration;
  let implementsWorkflow = false;
  for (let pos = afterDeclaration; pos < code.length; pos++) {
    const char = code[pos];
    if (char === "<") typeDepth++;
    else if (char === ">" && typeDepth > 0 && code[pos - 1] !== "=") typeDepth--;
    else if (typeDepth === 0) {
      if (char === ";" || char === "}") return undefined;
      if (isClass && (char === "," || char === "{")) {
        implementsWorkflow ||= workflowInterface.test(code.slice(interfaceStart, pos));
        if (char === "{") return implementsWorkflow ? pos + 1 : undefined;
        interfaceStart = pos + 1;
      }
      if (!isClass && char === "=") {
        const brace = /^\s*\{/.exec(code.slice(pos + 1));
        return brace ? pos + 1 + brace[0].length : undefined;
      }
      if (!isClass && char === "{") return undefined;
    }
  }
}

function maskNonCode(source: string): { code: string; structural: string } {
  const code = source.split("");
  const structural = source.split("");
  let pos = 0;

  function mask(start: number, end: number, keepString: boolean): void {
    for (let i = start; i < end; i++) {
      if (source[i] === "\n" || source[i] === "\r") continue;
      structural[i] = " ";
      if (!keepString) code[i] = " ";
    }
  }

  function scanTemplate(): void {
    let start = pos++;
    while (pos < source.length) {
      const char = source[pos++];
      if (char === "\\") {
        if (pos < source.length) pos++;
      } else if (char === "\x60") {
        break;
      } else if (char === "$" && source[pos] === "{") {
        mask(start, pos, false);
        pos++;
        scanCode(true);
        start = pos;
      }
    }
    mask(start, pos, false);
  }

  function scanCode(templateExpression: boolean): void {
    let braces = 0;
    while (pos < source.length) {
      const start = pos;
      const char = source[pos++];
      if (char === "'" || char === '"') {
        while (pos < source.length) {
          const next = source[pos++];
          if (next === char) break;
          if (next === "\\" && pos < source.length) pos++;
        }
        mask(start, pos, true);
      } else if (char === "/" && source[pos] === "/") {
        while (pos < source.length && source[pos] !== "\r" && source[pos] !== "\n") pos++;
        mask(start, pos, false);
      } else if (char === "/" && source[pos] === "*") {
        const end = source.indexOf("*/", pos + 1);
        pos = end === -1 ? source.length : end + 2;
        mask(start, pos, false);
      } else if (char === "\x60") {
        pos = start;
        scanTemplate();
      } else if (templateExpression) {
        if (char === "{") braces++;
        else if (char === "}" && braces-- === 0) return;
      }
    }
  }

  scanCode(false);
  return { code: code.join(""), structural: structural.join("") };
}

export function scanSourceForDeterminismViolations(source: string, fileLabel: string): DeterminismViolation[] {
  const violations: DeterminismViolation[] = [];
  const lines = source.split(/\r?\n/);
  const { code, structural } = maskNonCode(source);

  const add = (offset: number, pattern: string) => {
    const line = code.slice(0, offset).split("\n").length;
    violations.push(new DeterminismViolation(fileLabel, line, pattern, lines[line - 1]!.trim()));
  };

  const imports = [...code.matchAll(importBinding)].filter(match =>
    forbiddenModules.test(match[3]!) && structural[match.index] === code[match.index]);
  for (const declaration of structural.matchAll(workflowDeclaration)) {
    const start = workflowBodyStart(structural, declaration.index + declaration[0].length, declaration[1] !== undefined);
    if (start === undefined) continue;
    let depth = 1;
    let end = start;
    for (; end < structural.length && depth > 0; end++) {
      if (structural[end] === "{") depth++;
      else if (structural[end] === "}") depth--;
    }
    const block = structural.slice(start, end);
    for (const match of imports) {
      const [, clause, , module] = match;
      if (clause === undefined) {
        if (match.index >= start && match.index < end) add(match.index, module!);
      } else if (!clause.startsWith("type ")) {
        const names = [...clause.replace(/\b[\w$]+\s+as\s+/g, "").matchAll(/[\w$]+/g)].map(m => m[0]);
        for (const token of block.matchAll(/[\w$]+/g)) {
          if (names.includes(token[0])) {
            add(start + token.index, module!);
            break;
          }
        }
      }
    }
    for (const match of block.matchAll(forbiddenGlobals)) add(start + match.index, match[0]);
  }
  return violations.sort((a, b) => a.line - b.line);
}

export function scanDirectoryForDeterminismViolations(dir: string): DeterminismViolation[] {
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch (cause) {
    throw new Error("cannot read dir " + dir + ": " + String(cause), { cause });
  }
  return entries.flatMap(entry => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return scanDirectoryForDeterminismViolations(path);
    if (![".ts", ".mts", ".cts", ".tsx"].includes(extname(path))) return [];
    let content;
    try {
      content = readFileSync(path, "utf8");
    } catch (cause) {
      throw new Error("cannot read file " + path + ": " + String(cause), { cause });
    }
    return scanSourceForDeterminismViolations(content, path);
  });
}
