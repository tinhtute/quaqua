function substitution(source: string, start: number): [string, number] {
  if (source[start] === "\x60") {
    const end = source.indexOf("\x60", start + 1);
    return end < 0 ? [source.slice(start + 1), source.length] : [source.slice(start + 1, end), end + 1];
  }
  let quote = "";
  let depth = 1;
  for (let i = start + 2; i < source.length; i++) {
    const c = source[i];
    if (c === "\\" && quote !== "'") { i++; continue; }
    if (quote) { if (quote === c) quote = ""; continue; }
    if (c === "'" || c === '"') quote = c;
    else if (c === "(") depth++;
    else if (c === ")" && --depth === 0) return [source.slice(start + 2, i), i + 1];
  }
  return [source.slice(start + 2), source.length];
}

export interface ShellScan {
  commands: string[][];
  redirects: string[];
  indeterminate: boolean;
}

export function scanShell(source: string): ShellScan {
  const commands: string[][] = [];
  const redirects: string[] = [];
  let indeterminate = false;
  function scan(text: string, depth: number): void {
    if (depth > 64) { indeterminate = true; return; }
    let word = "", have = false, quote = "", command: string[] = [];
    let redirect: "read" | "write" | "here" | "hereTabs" | undefined;
    const heredocs: Array<{ tabs: boolean; delimiter: string }> = [];
    const flush = () => {
      if (have) {
        if (redirect === "here" || redirect === "hereTabs") heredocs.push({ tabs: redirect === "hereTabs", delimiter: word });
        else if (redirect === "write") redirects.push(word);
        else if (!redirect && word) command.push(word);
        redirect = undefined;
      }
      word = ""; have = false;
    };
    const finish = () => {
      flush();
      if (command.length) commands.push(command);
      command = [];
      redirect = undefined;
    };
    let i = 0;
    while (i < text.length) {
      const c = text[i]!;
      if (quote === "'") {
        if (c === "'") quote = ""; else word += c;
        i++; continue;
      }
      if (c === "\\" && i + 1 < text.length) {
        if (text[i + 1] !== "\n") { word += text[i + 1]; have = true; }
        i += 2; continue;
      }
      if (c === "\x60" || (c === "$" && text[i + 1] === "(")) {
        const [inner, next] = substitution(text, i);
        scan(inner, depth + 1);
        have = true;
        i = next; continue;
      }
      if (quote === '"') {
        if (c === '"') quote = ""; else word += c;
      } else if (c === "'" || c === '"') {
        quote = c; have = true;
      } else if (c === ">" || c === "<" || (c === "&" && text[i + 1] === ">")) {
        if (/^[0-9]+$/.test(word)) { word = ""; have = false; }
        else flush();
        if (c === "&") i++;
        const start = i;
        while (/[<>]/.test(text[i + 1] ?? "")) i++;
        if (text[start] === ">" && text[i + 1] === "|") i++;
        const op = text.slice(start, i + 1);
        if (text[i + 1] === "&") {
          i++;
          const fd = /^\s*(?:[0-9]+|-)(?=$|[\s;|&()<>])/.exec(text.slice(i + 1));
          if (fd && !fd[0].includes("\n")) i += fd[0].length;
          else redirect = op.includes(">") ? "write" : "read";
        } else if ([...op].filter((part) => part === "<").length === 2) {
          redirect = text[i + 1] === "-" ? "hereTabs" : "here";
          if (redirect === "hereTabs") i++;
        } else redirect = op.includes(">") && text[i + 1] !== "(" ? "write" : "read";
      } else if (";|()&\n".includes(c)) {
        finish();
        if (c === "\n") {
          for (const { tabs, delimiter } of heredocs.splice(0)) {
            while (i + 1 < text.length) {
              const newline = text.indexOf("\n", i + 1);
              const stop = newline < 0 ? text.length : newline;
              const line = text.slice(i + 1, stop);
              i = stop;
              if ((tabs ? line.replace(/^\t+/, "") : line) === delimiter) break;
            }
          }
        }
      } else if (c === "#" && !have) {
        const newline = text.indexOf("\n", i);
        i = newline < 0 ? text.length : newline; continue;
      } else if (c === " " || c === "\t") {
        flush();
      } else {
        word += c; have = true;
      }
      i++;
    }
    finish();
  }
  scan(source, 0);
  return { commands, redirects, indeterminate };
}

export function tokenize(source: string): string[][] {
  return scanShell(source).commands;
}
