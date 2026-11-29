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
const workflowDeclaration = /\bimplements\b[^;{]*\bWorkflow\b[^;{]*\{|\b(?:const|let|var)\s+\w+\s*:\s*Workflow\s*<[^;]*?>\s*=\s*\{/g;
const forbiddenGlobals = /\b(?:process\.|Date\.now\b|new\s+Date\s*\(\s*\)|Math\.random\b|fetch\s*\()/g;
const importBinding = /(?:\bimport\s+([^;"']+?)\s+from\s*|\b(?:require|import)\s*\(\s*)(['"])([^'"]+)\2/g;

export function scanSourceForDeterminismViolations(source: string, fileLabel: string): DeterminismViolation[] {
  const violations: DeterminismViolation[] = [];
  const lines = source.split(/\r?\n/);
  const mask = (text: string) => text.replace(/[^\r\n]/g, " ");
  const code = source.replace(/\/\*[\s\S]*?\*\/|\/\/[^\r\n]*|(['"\x60])(?:\\[\s\S]|(?!\1)[^\\])*\1/g,
    text => text.startsWith("/") ? mask(text) : text);
  const structural = code.replace(/(['"\x60])(?:\\[\s\S]|(?!\1)[^\\])*\1/g, mask);

  const add = (offset: number, pattern: string) => {
    const line = code.slice(0, offset).split("\n").length;
    violations.push(new DeterminismViolation(fileLabel, line, pattern, lines[line - 1]!.trim()));
  };

  const imports = [...code.matchAll(importBinding)].filter(match =>
    forbiddenModules.test(match[3]!) && structural[match.index] === code[match.index]);
  for (const declaration of structural.matchAll(workflowDeclaration)) {
    const start = declaration.index + declaration[0].length;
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
