import { gitRead, readOnly, readerFlags } from "./gate-tables.js";

export function splitOption(word: string): [string, string | undefined] {
  const i = word.indexOf("=");
  return i < 0 ? [word, undefined] : [word.slice(0, i), word.slice(i + 1)];
}

export function safeGitKey(key: string): boolean {
  const k = key.toLowerCase();
  return k.startsWith("advice.") || ("user.name user.email commit.gpgsign tag.gpgsign core.quotepath core.abbrev "
    + "core.autocrlf init.defaultbranch color.ui safe.directory protocol.version gc.auto pull.rebase "
    + "pull.ff fetch.prune push.autosetupremote rebase.autostash merge.ff").split(" ").includes(k);
}

export function readOnlyCommand(base: string, args: readonly string[]): boolean {
  if (readOnly.has(base) || ["jq", "nl", "cut", "tac"].includes(base)) return true;
  const rule = Object.hasOwn(readerFlags, base) ? readerFlags[base] : undefined;
  if (rule) {
    const [no, val, longNo, longVal] = rule;
    for (let i = 0; i < args.length; i++) {
      const w = args[i]!;
      if (w === "--") break;
      if (w.startsWith("--")) {
        const [k, v] = splitOption(w.slice(2));
        if (longVal.split(" ").includes(k)) { if (v === undefined) i++; }
        else if (!longNo.split(" ").includes(k)) return false;
      } else if (w.startsWith("-")) {
        for (let j = 1; j < w.length; j++) {
          const c = w[j]!;
          if (no.includes(c)) continue;
          if (!val.includes(c)) return false;
          if (j === w.length - 1) i++;
          break;
        }
      }
    }
    return true;
  }
  if (["awk", "gawk", "mawk"].includes(base)) {
    let program = false, done = false;
    for (let i = 0; i < args.length; i++) {
      const a = args[i]!;
      if (done || a === "-" || !a.startsWith("-")) {
        if (!program && /[>|@]|system|getline/.test(a)) return false;
        program = true;
      } else if (a === "--") done = true;
      else if (a === "-F" || a === "-v") i++;
      else if (!a.startsWith("-F") && !a.startsWith("-v")) return false;
    }
    return true;
  }
  if (base === "uniq") {
    const valued = ["--skip-fields", "--skip-chars", "--check-chars"];
    let operands = 0, done = false;
    for (let i = 0; i < args.length; i++) {
      const a = args[i]!;
      if (done || a === "-" || !a.startsWith("-")) operands++;
      else if (a === "--") done = true;
      else if (a.startsWith("--")) {
        if (valued.includes(a)) i++;
        else if (!a.includes("=") && valued.some((v) => v.startsWith(a))) return false;
      } else if (/[fsw]$/.test(a)) i++;
    }
    return operands <= 1;
  }
  if (base === "sed") return sedReads(args);
  if (base === "git") {
    let sub: string | undefined, config = false;
    for (let i = 0; i < args.length; i++) {
      const a = args[i]!;
      if (a === "-C") i++;
      else if (a === "-c") { i++; config = true; }
      else if (a.startsWith("--config-env")) config = true;
      else if (!a.startsWith("-")) { sub = a; break; }
    }
    return sub !== undefined && gitRead.has(sub) && !config && !args.some((a) => {
      const [name] = splitOption(a);
      return (name.length >= 4 && "--output".startsWith(name)) || a.startsWith("--output")
        || (sub === "grep" && ((a.startsWith("--o") && a !== "--only-matching") || /^-[^-]*O/.test(a)));
    });
  }
  return false;
}

function sedReads(args: readonly string[]): boolean {
  const scripts: string[] = [];
  let first: string | undefined, done = false;
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (done || a === "-" || !a.startsWith("-")) first ??= a;
    else if (a === "--") done = true;
    else if (a.startsWith("--")) {
      const [name, value] = splitOption(a.slice(2));
      if (name && ["in-place", "file"].some((full) => full.startsWith(name))) return false;
      if (name && "expression".startsWith(name)) {
        const script = value ?? args[++i];
        if (script === undefined) return false;
        scripts.push(script);
      } else if (name && "line-length".startsWith(name) && value === undefined) i++;
    } else {
      for (let j = 1; j < a.length; j++) {
        const c = a[j]!;
        if ("iIf".includes(c)) return false;
        if (c === "e") {
          const script = a.slice(j + 1) || args[++i];
          if (script === undefined) return false;
          scripts.push(script);
          break;
        }
        if (c === "l") { if (j + 1 === a.length) i++; break; }
      }
    }
  }
  if (scripts.length === 0 && first !== undefined) scripts.push(first);
  return scripts.length > 0 && scripts.every((script) => sedScriptReads(script, false) && sedScriptReads(script, true));
}

function sedScriptReads(s: string, brackets: boolean): boolean {
  const skip = (i: number): number | undefined => {
    const delimiter = s[i];
    if (!delimiter || delimiter === "\\" || delimiter === "\n") return undefined;
    for (let j = i + 1; j < s.length; j++) {
      if (s[j] === "\\") j++;
      else if (s[j] === delimiter) return j + 1;
      else if (brackets && s[j] === "[") {
        if (s[++j] === "^") j++;
        if (s[j] === "]") j++;
        while (j < s.length && s[j] !== "]") j++;
      }
    }
    return undefined;
  };
  const eol = (i: number) => {
    const j = s.indexOf("\n", i);
    return j < 0 ? s.length : j;
  };
  for (let i = 0; i < s.length;) {
    const c = s[i]!;
    if (/[ \t\n;{}!,~+$0-9pPdDqQnNgGhHxl=zF]/.test(c)) i++;
    else if (c === "#" || c === "r" || c === "R") i = eol(i);
    else if (c === "/" || c === "\\") {
      const j = skip(c === "\\" ? i + 1 : i);
      if (j === undefined) return false;
      i = j;
      while (s[i] === "I" || s[i] === "M") i++;
    } else if (c === "s" || c === "y") {
      const j = skip(i + 1);
      const end = j === undefined ? undefined : skip(j - 1);
      if (end === undefined) return false;
      i = end;
      while (i < s.length && !/[;\n} \t]/.test(s[i]!)) {
        if (c !== "s" || !/[gpiImM0-9]/.test(s[i]!)) return false;
        i++;
      }
    } else if ("aic".includes(c)) {
      i = eol(i);
      while (i < s.length && s[i - 1] === "\\") i = eol(i + 1);
    } else if ("btT:".includes(c)) {
      while (i < s.length && !/[;\n]/.test(s[i]!)) i++;
    } else return false;
  }
  return true;
}
