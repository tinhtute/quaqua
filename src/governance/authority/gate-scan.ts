import { basename, isAbsolute, join } from "node:path";
import { Action } from "./tier.js";
import { scanShell } from "./tokenizer.js";
import { wrapperFlags } from "./gate-tables.js";
import { readOnlyCommand, safeGitKey, splitOption } from "./gate-read.js";

export const PANE = "blocked: spawn/move panes and workspaces only through the quaqua daemon (quaqua call task.spawn / grid verbs)";
const PUSH = "blocked: git push only through the quaqua daemon (the daemon is the one door for push)";
const MERGE = "blocked: merge only through the quaqua daemon (the daemon is the one door for merge)";
const BRANCH = "blocked: deleting main or master is anh iu's call, never a worker's";
const BYPASS = "approval list: a push or merge door by another name";
const REWRITE = "approval list: history rewrite on shared refs";
const INPUT = "approval list: pane input, a pane metadata write or an agent rename";
const DB = "approval list: runs/qq.db belongs to the daemon";
const RECORD = "approval list: the CoS binding belongs to the daemon";
const COS = "approval list: only the CoS starts, adopts or addresses the CoS";
const UNIT = "approval list: the daemon unit is anh iu's to stop, restart or kill";
const SERVER_STOP = "blocked: 'herdr server stop' takes every pane of the farm down; ask the CoS, who asks anh iu";
const GRANT = "approval list: a grant, tier or lane write needs anh iu's consent";
export const MERGE_ASK = "approval list: gh pr merge";

export type Target = string | null | undefined;
export interface Hit {
  action: Action | "memory"; reason: string; target?: Target; branch?: string; remote?: string;
}
export interface Scan {
  block?: string;
  listed: Hit[];
  paths: Array<{ path: string; loose: boolean }>;
  moved: boolean;
}

const empty = (): Scan => ({ listed: [], paths: [], moved: false });
const effective = (f: Scan) => f.block !== undefined || f.listed.length > 0 || f.paths.length > 0;
const blocked = (block: string): Scan => ({ ...empty(), block });
const act = (action: Action, reason: string): Scan => ({ ...empty(), listed: [{ action, reason }] });
function add(f: Scan, g: Scan): void {
  if (f.block === undefined && g.block !== undefined) f.block = g.block;
  for (const hit of g.listed) f.listed.push(hit);
  for (const path of g.paths) f.paths.push(path);
  f.moved ||= g.moved;
}
function retarget(f: Scan, target: Target, force = false): Scan {
  for (const hit of f.listed) if (force || hit.target === undefined) hit.target = target;
  return f;
}

export const keyword = (w: string) => /^(if|then|else|elif|fi|for|in|while|until|do|done|case|esac|select|function|[{}!]|coproc)$/.test(w);
export const assignment = (w: string) => /^[A-Za-z_][A-Za-z0-9_]*=/.test(w);
export const commandIndex = (w: readonly string[]) => w.findIndex((x) => !keyword(x) && !assignment(x));
export const interpreter = (w: string) => /^(python|perl|ruby|node|php|lua|deno|bun)/.test(w);
const shell = (w: string) => /^(bash|sh|zsh|dash|ksh|mksh|fish|ash)$/.test(w);
const retargets = (w: string) => /^(GIT_DIR|GIT_WORK_TREE|GIT_COMMON_DIR|GH_REPO)=/.test(w);
const grants = /grant\.(?:full|tier|lane)/i;
const grantWord = /^grant\.(?:full|tier|lane)$/i;
const trunk = (w: string) => /^(?:refs\/heads\/)?(?:main|master)$/.test(w);
const pushWord = (w: string) => /(?:^|[^A-Za-z0-9_-])push(?:$|[^A-Za-z0-9_-])/.test(w);
/** The daemon's own files: the CoS binding (and the old record) are never a caller's to write. */
const recordFile = (w: string) => /^\.?cos\.(?:binding|identity)\.json(?:\.tmp)?$/.test(w);

export function expandHome(path: string): string {
  return path.replace(/^(?:~|\$HOME|\$\{HOME\})(?=\/|$)/, (text) => process.env.HOME || text);
}

export function canonicalMerge(cmd: string): boolean {
  const pattern = /^gh pr merge [0-9]+(?: (?:--repo|-R) [A-Za-z0-9][A-Za-z0-9._-]*\/[A-Za-z0-9][A-Za-z0-9._-]*)?(?: --(?:merge|squash|rebase))?(?: --delete-branch)?(?: --match-head-commit [0-9a-fA-F]{7,40})?$/;
  return !/[\r\n]/.test(cmd) && pattern.test(cmd);
}

function gh(args: readonly string[]): Scan {
  const pr = args.indexOf("pr");
  if (pr >= 0 && args.slice(pr + 1).includes("merge")) return blocked(MERGE);
  const target = args.some((w) => w.startsWith("-R") || w.startsWith("--repo")) ? null : undefined;
  if (args.some((w, i) => w === "release" && args[i + 1] === "create")) {
    return retarget(act(Action.Release, "approval list: gh release create"), target);
  }
  const api = args.indexOf("api");
  if (api === -1) return empty();
  const methods: string[] = [];
  let fields = false;
  for (let i = api + 1; i < args.length; i++) {
    const w = args[i]!;
    if (w === "--") break;
    let flag: string | undefined, value: string | undefined;
    if (w.startsWith("--")) {
      const [key, v] = splitOption(w.slice(2));
      if (/^(preview|jq|template|header|raw-field|field|input|hostname|cache|method)$/.test(key)) {
        flag = key; value = v;
      }
    } else if (w.startsWith("-")) {
      const position = w.slice(1).search(/[pqtHfFX]/);
      if (position >= 0) {
        flag = w[position + 1];
        value = w.slice(position + 2).replace(/^=/, "") || undefined;
      }
    }
    if (!flag) continue;
    value ??= args[++i];
    if (flag === "X" || flag === "method") { if (value !== undefined) methods.push(value.toUpperCase()); }
    else if (/^(f|F|field|raw-field|input)$/.test(flag)) fields = true;
  }
  const mergePath = args.some((a) => !a.startsWith("-") && /\/merges?$/.test(a.split("?")[0]!.replace(/\/+$/, "")));
  if ((mergePath && (!methods.length || methods.some((m) => m !== "GET")))
      || args.some((w) => /mergePullRequest|enablePullRequestAutoMerge/.test(w))) return blocked(MERGE);
  if (args.some((w) => w.includes("query=@"))) return retarget(act(Action.Bypass, BYPASS), target);
  const contents = args.some((w) => !w.startsWith("-") && w.includes("/contents/"));
  const refs = args.some((w) => !w.startsWith("-") && w.includes("/git/refs"));
  if ((contents || refs) && (methods.length ? methods.some((m) => m !== "GET") : fields)) {
    if (args.some((w) => /(?:heads\/|branch=)(?:main|master)(?![A-Za-z0-9_.-])/.test(w))
        || (contents && !args.some((w) => w.startsWith("branch=")))) return blocked(PUSH);
    return retarget(act(Action.Bypass, BYPASS), target);
  }
  return empty();
}

function herdr(args: readonly string[]): Scan {
  if (args[0] === "--help" || args[0] === "-h") return empty();
  const helps = args.slice(1).some((w) => w === "--help" || w === "-h");
  // A pane token is display only, so this asks about every metadata write rather
  // than reading the token text: `--token "$T=cos"` and `$'grid_\x72ole=cos'`
  // spell the same write without the words the text rules used to match. The
  // same holds for the session and agent reports (`report-agent`,
  // `report-agent-session`) that let a pane claim someone else's identity.
  if (args.some((w, i) => w === "pane" && /^report-/.test(args[i + 1] ?? ""))) {
    return helps ? empty() : act(Action.PaneInput, INPUT);
  }
  if (args.some((w, i) => (w === "agent" || w === "workspace") && args[i + 1] === "rename")) {
    return helps ? empty() : act(Action.PaneInput, INPUT);
  }
  // Driving another agent's pane: a prompt, keys, an attach, a clear or a
  // release-agent is the CoS's to allow, whoever asks.
  if (args.some((w, i) => (w === "agent" || w === "session" || w === "pane") &&
    /^(prompt|send-keys|send-text|attach|clear|release-agent|run)$/.test(args[i + 1] ?? ""))) {
    return helps ? empty() : act(Action.PaneInput, INPUT);
  }
  // `herdr server stop` takes every pane of the farm down with it: never a caller's.
  if (args.some((w, i) => w === "server" && args[i + 1] === "stop")) return helps ? empty() : blocked(SERVER_STOP);
  const guarded = (a: string, b?: string) =>
    /^(pane (split|move|close)|(?:tab|workspace) (create|close)|agent start)$/.test(a + " " + b);
  const pos = args.findIndex((w, i) => guarded(w, args[i + 1]));
  if (pos < 0 || !args.slice(0, pos).every((w, i) => w.startsWith("-") || args[i - 1]?.startsWith("-"))
    || ["--help", "-h"].includes(args[pos + 2] ?? "")) return empty();
  return blocked(PANE);
}

/** `kill`, `pkill` and `killall` aimed at this daemon: a caller never stops it. */
function signal(base: string, args: readonly string[]): Scan {
  const words = args.filter((w) => !w.startsWith("-"));
  if (!words.some((w) => /quaqua/.test(w)) || !words.some((w) => /daemon|main\.js|dist\//.test(w))) return empty();
  return base === "killall" ? blocked(SERVER_STOP) : act(Action.DbWrite, UNIT);
}

/** `systemctl --user stop quaqua-daemon.service` and its launchd twins. */
function serviceManager(base: string, args: readonly string[]): Scan {
  const unit = base === "systemctl" ? /(?:^|[/:])quaqua-daemon(?:\.service)?$/ : /com\.quaqua\.daemon/;
  const verb = base === "systemctl"
    ? /^(?:stop|restart|try-restart|reload-or-restart|kill|reload)$/
    : /^(?:stop|kickstart|bootout|kill|unload)$/;
  const words = args.filter((w) => !w.startsWith("-"));
  if (!words.some((w) => unit.test(w))) return empty();
  if (words.some((w) => verb.test(w))) return act(Action.DbWrite, UNIT);
  return empty();
}

function gitConfigUnsafe(cfg: string, fromEnv: boolean): boolean {
  const [key, value] = splitOption(cfg);
  if (!fromEnv && /^alias\./i.test(key)) return Boolean(value?.startsWith("!") || (value && pushWord(value)));
  return !safeGitKey(key);
}
function gitConfig(args: readonly string[]): Scan {
  let reads = false;
  const words: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const w = args[i]!;
    if (/^(?:-f|--file|--blob|-t|--type|--default|--comment)$/.test(w)) i++;
    else if (w.startsWith("-")) reads ||= /^(?:--get|--unset)/.test(w) || /^(-l|--list|-e|--edit|--remove-section)$/.test(w);
    else words.push(w);
  }
  if (words[0] === "set") words.shift();
  else if (/^(get|list|unset|edit)$/.test(words[0] ?? "")) return empty();
  const [key, value] = words;
  if (reads || key === undefined || value === undefined || !gitConfigUnsafe(key + "=" + value, false)) return empty();
  return !/^alias\./i.test(key) && words.slice(1).some(pushWord) ? blocked(PUSH) : act(Action.Bypass, BYPASS);
}
function gitEnv(words: readonly string[], depth: number): Scan {
  const f = empty();
  for (const w of words) {
    const match = /^([A-Za-z_][A-Za-z0-9_]*)\+?=([\s\S]*)$/.exec(w);
    if (!match) continue;
    const name = match[1]!.toUpperCase(), value = match[2]!;
    let unsafe = false;
    if (name.startsWith("GIT_CONFIG_KEY_")) unsafe = !safeGitKey(value);
    else if (name === "GIT_CONFIG_PARAMETERS") unsafe = value.replace(/'/g, "").trim().split(/\s+/).filter(Boolean).some((v) => !safeGitKey(splitOption(v)[0]));
    else if (/^GIT_CONFIG(?:_GLOBAL|_SYSTEM)?$/.test(name)) unsafe = value !== "" && value !== "/dev/null";
    else if (name === "GIT_EXEC_PATH") unsafe = value !== "";
    else if (/^(?:GIT_(?:EXTERNAL_DIFF|EDITOR|SEQUENCE_EDITOR|SSH|SSH_COMMAND|PAGER|ASKPASS|PROXY_COMMAND)|EDITOR|VISUAL|PAGER|SSH_ASKPASS)$/.test(name)) {
      if (/[\s;]/.test(value)) add(f, scanCommand(value, depth + 1, false));
      unsafe = !/^(?:|true|false|:|cat|less|more|vi|vim|nvim|nano|emacs|ssh|code --wait)$/.test(value);
    }
    if (unsafe) add(f, pushWord(value) && !name.startsWith("GIT_CONFIG") ? blocked(PUSH) : act(Action.Bypass, BYPASS));
  }
  return f;
}

function deleteHits(names: string[], remote?: string): Scan {
  if (names.some(trunk)) return blocked(BRANCH);
  return { ...empty(), listed: names.map((branch) => ({
    action: Action.BranchDeleteUnmerged, reason: "approval list: delete a branch", branch,
    ...(remote === undefined ? {} : { remote }),
  })) };
}

function git(args: readonly string[], depth: number, deep: boolean): Scan {
  let target: Target;
  let i = 0;
  const unknown = (start: number) => args.slice(start).some(pushWord) ? blocked(PUSH) : act(Action.Bypass, BYPASS);
  for (; i < args.length; i++) {
    const w = args[i]!;
    const [option, value] = w.startsWith("--") ? splitOption(w) : [w, undefined];
    if (w === "-c" || /^-c./.test(w) || option === "--config-env") {
      const fromEnv = option === "--config-env";
      const cfg = (value ?? (w === "-c" || fromEnv ? args[++i] : w.slice(2))) ?? "";
      if (gitConfigUnsafe(cfg, fromEnv)) return unknown(!fromEnv && !/^alias\./i.test(cfg) ? i : i + 1);
    } else if (w === "-C") {
      const dir = args[++i];
      if (dir === undefined) target = null;
      else if (dir) target = isAbsolute(dir) || /^(~|\$HOME|\$\{HOME\})\//.test(dir)
        ? dir : target === null ? null : target === undefined ? dir : `${target}/${dir}`;
    } else if (w === "--help" || w === "-h") return empty();
    else if (/^(--git-dir|--work-tree|--namespace|--super-prefix|--attr-source)$/.test(option)) {
      if (option === "--git-dir" || option === "--work-tree") target = null;
      if (value === undefined) i++;
    } else if (/^(-v|--version|-p|--paginate|-P|--no-pager|--no-replace-objects|--no-lazy-fetch|--no-optional-locks|--no-advice|--bare|--literal-pathspecs|--glob-pathspecs|--noglob-pathspecs|--icase-pathspecs|--html-path|--man-path|--info-path)$/.test(w)
      || (option === "--list-cmds" && value !== undefined)) continue;
    else if (w.startsWith("-")) return unknown(i + 1);
    else break;
  }
  const args2 = args.slice(i + 1);
  const plain = args2.filter((w) => !w.startsWith("-"));
  let f = empty();
  switch (args[i]) {
    case "push": {
      if (args2.includes("--help") || args2.includes("-h")) break;
      const specs = plain.slice(1);
      f = specs.length && (args2.includes("--delete") || args2.includes("-d") || specs.every((w) => /^:.+/.test(w)))
        ? deleteHits(specs.map((w) => w.replace(/^:+/, "")), plain[0]) : blocked(PUSH);
      break;
    }
    case "branch": {
      const short = (flags: string) => args2.some((w) => /^-[^-]/.test(w) && [...w.slice(1)].some((c) => flags.includes(c)));
      if (args2.includes("--delete") || short("dD")) f = deleteHits(plain);
      else if (((args2.includes("--move") || args2.includes("--copy") || short("mMcC")) && plain.some(trunk))
        || ((args2.includes("--force") || short("f")) && trunk(plain[0] ?? ""))) {
        f = act(Action.TrunkMove, "approval list: rename or force-move main/master");
      }
      break;
    }
    case "tag": {
      let list = false, write = false, positional = false;
      for (let j = 0; j < args2.length; j++) {
        const w = args2[j]!;
        if (w.startsWith("--")) {
          const [name, value] = splitOption(w.slice(2));
          list ||= /^(list|verify|contains|no-contains|points-at|merged|no-merged)$/.test(name);
          write ||= /^(delete|annotate|sign|force|message|file|local-user)$/.test(name);
          if (["sort", "format"].includes(name) && value === undefined) j++;
        } else if (w.startsWith("-") && w.length > 1) {
          const flags = w.slice(1).split("n")[0]!;
          list ||= /[lv]/.test(flags) || w.includes("n");
          write ||= /[asdfmuF]/.test(flags);
        } else positional = true;
      }
      if (write || (positional && !list)) f = act(Action.Tag, "approval list: git tag");
      break;
    }
    case "config": f = gitConfig(args2); break;
    case "filter-branch": case "filter-repo": f = act(Action.HistoryRewrite, REWRITE); break;
    case "update-ref":
      if (args2.some((w) => /^refs\/(?:(?:remotes|tags)\/|heads\/(?:main|master)$)/.test(w))) f = act(Action.HistoryRewrite, REWRITE);
      break;
    case "rebase": case "bisect": case "submodule": case "fetch": case "pull": case "ls-remote":
    case "clone": case "difftool": case "mergetool": case "remote":
      if (deep) f = suffixes(args2, depth);
      break;
  }
  return retarget(f, target);
}

const wrappers = new Set("sudo env command exec nice time nohup setsid stdbuf xargs builtin chrt ionice taskset timeout".split(" "));
function wrapper(base: string, args: readonly string[], depth: number): Scan {
  const [no, val, opt, lno, lval, chdir, lchdir] = Object.hasOwn(wrapperFlags, base)
    ? wrapperFlags[base]! : ["", "", "", "", "", "", ""];
  let ended = false, moved = false, positional = /^(timeout|chrt|taskset)$/.test(base);
  for (let i = 0; i < args.length; i++) {
    const w = args[i]!;
    if (!ended && w === "--") ended = true;
    else if (!ended && w.startsWith("--")) {
      const [name, value] = splitOption(w.slice(2));
      const consumes = lval.split(/\s+/).includes(name);
      if (!consumes && !lno.split(/\s+/).includes(name)) return suffixes(args.slice(i + 1), depth);
      moved ||= lchdir.split(/\s+/).includes(name);
      const v = value ?? (consumes ? args[++i] : undefined);
      if (name === "split-string" && v !== undefined) {
        const f = scanCommand(v, depth + 1);
        if (effective(f)) return f;
      }
    } else if (!ended && w === "-" && base === "env") continue;
    else if (!ended && w.startsWith("-") && w.length > 1) {
      for (let j = 1; j < w.length; j++) {
        const c = w[j]!;
        if (no.includes(c)) continue;
        if (!val.includes(c) && !opt.includes(c)) return suffixes(args.slice(i + 1), depth);
        moved ||= chdir.includes(c);
        const v = w.slice(j + 1) || (val.includes(c) ? args[++i] : undefined);
        if (base === "env" && c === "S" && v !== undefined) {
          const f = scanCommand(v, depth + 1);
          if (effective(f)) return f;
        }
        break;
      }
    } else if (assignment(w)) moved ||= retargets(w);
    else if (positional) positional = false;
    else return retarget(checkWords(args.slice(i), depth + 1, true), moved ? null : undefined);
  }
  return empty();
}

function spacedWord(w: string, depth: number): Scan {
  const f = empty();
  if (!/\s/.test(w)) return f;
  add(f, scanCommand(w, depth + 1, false));
  if (w.startsWith("-")) {
    const [, value] = splitOption(w);
    if (value !== undefined) add(f, scanCommand(value, depth + 1, false));
    if (!w.startsWith("--")) for (let i = 2; i < w.length; i++) add(f, scanCommand(w.slice(i), depth + 1, false));
  }
  return f;
}

function suffixes(args: readonly string[], depth: number): Scan {
  const f = empty();
  for (let j = 0; j < args.length; j++) {
    add(f, checkWords(args.slice(j), depth + 1, false, true));
    add(f, spacedWord(args[j]!, depth));
  }
  f.moved ||= effective(f);
  return retarget(f, null, true);
}

function checkWords(words: readonly string[], depth: number, deep: boolean, flat = false): Scan {
  const i = flat ? 0 : commandIndex(words);
  if (i < 0 || !words[i]) return empty();
  if (depth > 32) return blocked(PANE);
  const base = basename(words[i]);
  const args = words.slice(i + 1);
  if (base === "herdr") return herdr(args);
  if (base === "gh") return gh(args);
  if (base === "git") return git(args, depth, deep);
  if (shell(base) || (base === "busybox" && shell(args[0] ?? ""))) {
    const j = args.findIndex((w) => /^-[a-z]*c$/.test(w));
    return j >= 0 && args[j + 1] !== undefined ? scanCommand(args[j + 1]!, depth + 1) : empty();
  }
  if (base === "eval" && args.length) return scanCommand(args.join(" "), depth + 1);
  if (wrappers.has(base)) return flat ? empty() : wrapper(base, args, depth);
  const f = empty();
  if (base === "find") {
    for (let j = 0; j < args.length; j++) if (/^-(exec|execdir|ok|okdir)$/.test(args[j]!)) {
      const end = args.findIndex((w, k) => k > j && (w === ";" || w === "+"));
      add(f, checkWords(args.slice(j + 1, end < 0 ? undefined : end), depth + 1, true));
    }
    return f;
  }
  if (base === "sqlite3") {
    const readonly = args.some((w) => /^--?readonly$/.test(w));
    return args.some((w) => w.includes("qq.db")) && (!readonly || args.some((w) => /\.open|\battach\b/i.test(w)))
      ? act(Action.DbWrite, DB) : f;
  }
  if (base === "quaqua" || base === "call" || /[$\x60]/.test(base)) {
    const call = base === "call" ? 0 : words.indexOf("call", i + 1);
    if (call >= 0) {
      const tail = words.slice(call + 1), verb = tail.find((w) => !w.startsWith("-"));
      if (!verb || !/^[A-Za-z0-9._-]+$/.test(verb) || tail.some((w) => grantWord.test(w))) add(f, act(Action.GrantWrite, GRANT));
      // The CoS's own verbs: starting or adopting it, and addressing it. A verb
      // word built by a variable (`Q=up; quaqua $Q`) is the same ask.
      else if (verb === "up" || /^cos\./.test(verb) || /^\$/.test(verb)) add(f, act(Action.DbWrite, COS));
    } else if (base === "quaqua") {
      const first = args.find((w) => !w.startsWith("-")) ?? "";
      // A verb word built by a variable (`Q=up; quaqua "$Q"`) is the same ask.
      if (first === "up" || /^["']*\$/.test(first)) add(f, act(Action.DbWrite, COS));
    }
  }
  if (base === "systemctl" || base === "launchctl") return serviceManager(base, args);
  if (base === "kill" || base === "pkill" || base === "killall" || base === "pgrep") {
    return base === "pgrep" ? empty() : signal(base, args);
  }
  const reads = readOnlyCommand(base, args);
  if (!reads && args.some((w) => recordFile(basename(w)) || (interpreter(base) && /cos\.(binding|identity)\.json/.test(w)))) add(f, act(Action.DbWrite, RECORD));
  if (!reads && args.some((w) => basename(w) === "qq.db" || (interpreter(base) && w.includes("qq.db")))) add(f, act(Action.DbWrite, DB));
  if (base === "quaqua" || base === "call") return f;
  if (!reads && deep) {
    add(f, suffixes(args, depth));
    const g = spacedWord(words[i], depth);
    g.moved ||= effective(g);
    add(f, retarget(g, null, true));
  }
  const plain = args.filter((w) => !w.startsWith("-"));
  let paths: string[] = [];
  if (/^(tee|mv|truncate|rm|unlink|shred)$/.test(base) || (base === "sed" && args.some((w) => /^--in-place(?:=|$)|^-[^-]*[iI]/.test(w)))) paths = plain;
  if (base === "cp" || base === "install") paths = [
    ...plain.slice(-1), ...args.flatMap((w, j) => w === "-t" && args[j + 1] ? [args[j + 1]!] :
      w.startsWith("--target-directory=") ? [w.slice(19)] : []),
  ];
  if (base === "dd") paths = args.filter((w) => w.startsWith("of=")).map((w) => w.slice(3));
  f.paths.push(...paths.map((path) => ({ path, loose: false })));
  return f;
}

/** A quaqua CoS verb anywhere in a text: `up`, `call cos.*` or a `$`-built verb. */
const cosText = /(?:^|[^\w-])(?:quaqua|call)\s+(?:call\s+)?(?:up(?:[^a-zA-Z0-9_-]|$)|cos\.|["']*\$)/;
/** The shells that run text handed to them, and the schedulers that run it later. */
const shellsRunText = /^(?:\S*\/)?(?:bash|sh|zsh|dash|ksh|fish|ash)$/;
const schedulers = /^(?:\S*\/)?(?:crontab|at|batch)$/;
/** Commands whose argument is a message: a substitution inside it is text, not a job. */
const messageCommands = /^(?:quaqua (?:worker prompt|mail|call|backlog|playbook|source|config)|git commit|echo|printf)$/;

/** True when every command after `k` is a message command, so `k` fed text to one. */
function carriedAsText(commands: readonly string[][], k: number): boolean {
  if (k + 1 >= commands.length) return false;
  for (let j = k + 1; j < commands.length; j++) {
    const seg = commands[j]!;
    const i = commandIndex(seg);
    const head = [basename(seg[i] ?? ""), ...seg.slice(i + 1, i + 3)].join(" ").trim();
    if (!messageCommands.test(head)) return false;
  }
  return true;
}

export function scanCommand(command: string, depth = 0, deep = true): Scan {
  if (depth > 32) return blocked(PANE);
  const f = empty();
  // A literal signal aimed at this daemon, even through `$(pgrep …)`: a caller
  // never stops the daemon, and no tokenization should be able to hide it.
  if (/(?:^|[^\w-])(?:kill|pkill|killall)[^;\n&|]*\bquaqua\b[^;\n&|]*\bdaemon\b/.test(command)
      || /(?:^|[^\w-])(?:kill|pkill|killall)[^;\n&|]*dist\/main\.js[^;\n&|]*\bdaemon\b/.test(command)) {
    add(f, act(Action.DbWrite, UNIT));
  }
  const { commands, redirects, indeterminate } = scanShell(command);
  if (indeterminate) return blocked(PANE);
  // A schedule, or a shell reading a pipe, runs text that no command word of its
  // own holds: the CoS verb is in the feeding segment. Only those readers are
  // read for it, so a commit message or a brief that merely mentions `quaqua up`
  // (with or without the word "at") is left alone.
  for (const [k, seg] of commands.entries()) {
    const i = commandIndex(seg);
    const base = i < 0 ? "" : basename(seg[i]!);
    const args = seg.slice(i + 1);
    const runsOwnCommand = args.some((w, j) => (w === "-c" || w === "-lc") && args[j + 1] !== undefined);
    const reader = (schedulers.test(base) || (shellsRunText.test(base) && k > 0 && !runsOwnCommand));
    if (!reader) continue;
    const fed = `${commands[k - 1]?.join(" ") ?? ""} ${args.join(" ")}`;
    if (cosText.test(fed)) add(f, act(Action.DbWrite, COS));
  }
  let cd: Target;
  for (const seg of commands) {
    const i = commandIndex(seg), base = i < 0 ? "" : basename(seg[i]!);
    const args = seg.slice(i + 1);
    // A backtick inside a brief is a substitution to the shell, but the brief is
    // the argument of a message command: what it quotes is text, not a job.
    if (!carriedAsText(commands, commands.indexOf(seg))) add(f, checkWords(seg, depth, deep));
    add(f, gitEnv(seg, depth));
    if (/^(cd|pushd|popd|chdir)$/.test(base)) {
      const dest = args.find((w) => !w.startsWith("-"));
      cd = base !== "popd" && dest && !/[$\x60*?]/.test(dest) ? expandHome(dest) : null;
    }
    if (seg.some(retargets) || /[$\x60]/.test(base) || args.some((w) => /^(cd|pushd|popd|chdir)$/.test(basename(w)))) cd = null;
    if ((/^(socat|nc|ncat|netcat|curl)$/.test(base) && grants.test(command))
      || (interpreter(base) && ((args.every((w) => w.startsWith("-")) && grants.test(command))
        || (args.some((w) => /^-[^-][^-]*[ceErp]|^-[ceErp]|^--(?:eval|print|exec)$/.test(w)) && args.some((w) => grants.test(w)))))
      || seg.some((w, j) => w === "call" && grantWord.test(seg[j + 1] ?? ""))) add(f, act(Action.GrantWrite, GRANT));
    const script = base === "busybox" ? args.slice(1) : args;
    if ((shell(base) || (base === "busybox" && shell(args[0] ?? "")))
        && !script.some((w) => /^-[a-z]*c$/.test(w)) && (script.every((w) => w.startsWith("-")) || script.includes("-s"))
        && command.split(/[^A-Za-z0-9_-]+/).includes("git") && pushWord(command)) add(f, blocked(PUSH));
  }
  for (const path of redirects) {
    if (recordFile(basename(path))) add(f, act(Action.DbWrite, RECORD));
    if (basename(path) === "qq.db") add(f, act(Action.DbWrite, DB));
    f.paths.push({ path, loose: false });
  }
  if (f.moved && cd === undefined) cd = null;
  if (cd !== undefined) {
    f.moved = true;
    retarget(f, null, true);
    for (const hit of f.paths) {
      if (cd === null) hit.loose = true;
      else if (!isAbsolute(hit.path) && !hit.path.startsWith("~")) hit.path = join(cd, hit.path);
    }
  }
  return f;
}
