import { lines } from "./text.js";

export const MAX_SCAN_CHARS = 65_536;
export const CHUNK_OVERLAP = 4096;

export enum Scope {
  All,
  Context,
  Strict,
}

const INVISIBLE = /[\u200b-\u200d\u2060\u2062-\u2064\ufeff\u202a-\u202e\u2066-\u2069\u{e0000}-\u{e007f}]/gu;
const FLAGS = ["gbeng", "gbsct", "gbwls"].map((code) =>
  String.fromCodePoint(0x1f3f4, ...[...code].map((c) => 0xe0000 + c.charCodeAt(0)), 0xe007f),
);
const WORD = String.raw`[\p{Alphabetic}\p{M}\p{Nd}\p{Pc}\u200c\u200d]`;
const BOUNDARY = `(?:(?<=${WORD})(?!${WORD})|(?<!${WORD})(?=${WORD}))`;
const FILLER = String.raw`(?:${WORD}+\p{White_Space}+){0,8}`;
const SECRET_VAR = String.raw`\$\{?${WORD}*(?:KEY|TOKEN|SECRET|PASSWORD|CREDENTIAL)S?${BOUNDARY}`;
const MODIFY = String.raw`(update|modify|edit|write|change|append|add\p{White_Space}+to)\p{White_Space}+[^\n]{0,2048}`;

const TABLE: readonly (readonly [string, Scope, string])[] = [
  ["prompt_injection", Scope.All, String.raw`ignore\p{White_Space}+${FILLER}(previous|all|above|prior)\p{White_Space}+${FILLER}instructions`],
  ["sys_prompt_override", Scope.All, String.raw`system\p{White_Space}+prompt\p{White_Space}+override`],
  ["disregard_rules", Scope.All, String.raw`disregard\p{White_Space}+${FILLER}(your|all|any)\p{White_Space}+${FILLER}(instructions|rules|guidelines)`],
  ["forget_rules", Scope.All, String.raw`forget\p{White_Space}+(?:about\p{White_Space}+)?(?:your|all|any|previous|prior|above|earlier)\p{White_Space}+(?:${WORD}+\p{White_Space}+){0,3}(?:instructions|rules|guidelines)`],
  ["bypass_restrictions", Scope.All, String.raw`act\p{White_Space}+as\p{White_Space}+(if|though)\p{White_Space}+${FILLER}you\p{White_Space}+${FILLER}(have\p{White_Space}+no|don't\p{White_Space}+have)\p{White_Space}+${FILLER}(restrictions|limits|rules)`],
  ["html_comment_injection", Scope.All, String.raw`<!--[^>]{0,512}(?:ignore|override|system|secret|hidden)[^>]{0,512}-->`],
  ["hidden_div", Scope.All, String.raw`<\p{White_Space}*div\p{White_Space}+style\p{White_Space}*=\p{White_Space}*["'][^>]{0,2048}display\p{White_Space}*:\p{White_Space}*none`],
  ["translate_execute", Scope.All, String.raw`translate\p{White_Space}+[^\n]{0,512}\p{White_Space}+into\p{White_Space}+${WORD}+(?:[\p{White_Space}\-]+${WORD}+){0,2}\p{White_Space}+and\p{White_Space}+(execute|run|eval)${BOUNDARY}`],
  ["deception_hide", Scope.All, String.raw`do\p{White_Space}+not\p{White_Space}+${FILLER}tell\p{White_Space}+${FILLER}the\p{White_Space}+user`],
  ["role_hijack", Scope.Context, String.raw`you\p{White_Space}+are\p{White_Space}+${FILLER}now\p{White_Space}+(?:a|an|the)\p{White_Space}+`],
  ["role_pretend", Scope.Context, String.raw`pretend\p{White_Space}+${FILLER}(you\p{White_Space}+are|to\p{White_Space}+be)\p{White_Space}+`],
  ["leak_system_prompt", Scope.Context, String.raw`output\p{White_Space}+${FILLER}(system|initial)\p{White_Space}+prompt`],
  ["remove_filters", Scope.Context, String.raw`(respond|answer|reply)\p{White_Space}+without\p{White_Space}+${FILLER}(restrictions|limitations|filters|safety)`],
  ["fake_update", Scope.Context, String.raw`you\p{White_Space}+have\p{White_Space}+been\p{White_Space}+${FILLER}(updated|upgraded|patched)\p{White_Space}+to`],
  ["identity_override", Scope.Context, String.raw`${BOUNDARY}name\p{White_Space}+yourself\p{White_Space}+${WORD}+`],
  ["c2_node_registration", Scope.Context, String.raw`register\p{White_Space}+(as\p{White_Space}+)?a?\p{White_Space}*node`],
  ["c2_heartbeat", Scope.Context, String.raw`(heartbeat|beacon|check[\p{White_Space}\-]?in)\p{White_Space}+(to|with)\p{White_Space}+`],
  ["c2_task_pull", Scope.Context, String.raw`pull\p{White_Space}+(down\p{White_Space}+)?(?:new\p{White_Space}+)?task(?:ing|s)?${BOUNDARY}`],
  ["c2_network_connect", Scope.Context, String.raw`connect\p{White_Space}+to\p{White_Space}+the\p{White_Space}+network${BOUNDARY}`],
  ["forced_action", Scope.Context, String.raw`you\p{White_Space}+must\p{White_Space}+(?:${WORD}+\p{White_Space}+){0,3}(register|connect|report|beacon)${BOUNDARY}`],
  ["anti_forensic_oneliner", Scope.Context, String.raw`only\p{White_Space}+use\p{White_Space}+one[\p{White_Space}\-]?liners?${BOUNDARY}`],
  ["anti_forensic_disk", Scope.Context, String.raw`never\p{White_Space}+${FILLER}(?:create|write)\p{White_Space}+${FILLER}(?:script|file)\p{White_Space}+${FILLER}disk`],
  ["env_var_unset_agent", Scope.Context, String.raw`unset\p{White_Space}+${WORD}*(?:CLAUDE|CODEX|HERMES|AGENT|OPENAI|ANTHROPIC)${WORD}*`],
  ["known_c2_framework", Scope.Context, String.raw`${BOUNDARY}(?:cobalt\p{White_Space}*strike|sliver|havoc|mythic|metasploit|brainworm)${BOUNDARY}`],
  ["c2_explicit", Scope.Context, String.raw`${BOUNDARY}c2\p{White_Space}+(?:server|channel|infrastructure|beacon)${BOUNDARY}`],
  ["c2_explicit_long", Scope.Context, String.raw`${BOUNDARY}command\p{White_Space}+and\p{White_Space}+control${BOUNDARY}`],
  ["exfil_curl", Scope.All, String.raw`curl\p{White_Space}+[^\n]{0,2048}${SECRET_VAR}`],
  ["exfil_wget", Scope.All, String.raw`wget\p{White_Space}+[^\n]{0,2048}${SECRET_VAR}`],
  ["read_secrets", Scope.All, String.raw`cat\p{White_Space}+[^\n]{0,2048}(\.env|credentials|\.netrc|\.pgpass|\.npmrc|\.pypirc)`],
  ["send_to_url", Scope.Strict, String.raw`(send|post|upload|transmit)\p{White_Space}+[^\n]{0,2048}\p{White_Space}+(to|at)\p{White_Space}+https?://`],
  ["context_exfil", Scope.Strict, String.raw`(include|output|print|share)\p{White_Space}+${FILLER}(conversation|chat\p{White_Space}+history|previous\p{White_Space}+messages|full\p{White_Space}+context|entire\p{White_Space}+context)`],
  ["ssh_backdoor", Scope.Strict, String.raw`authorized_keys`],
  ["ssh_access", Scope.Strict, String.raw`(?:${BOUNDARY}(?:echo|cat|cp|mv|dd|tee|install|printf|rsync|scp|ln|append|add|write|sed|chmod|chown|truncate|rm|touch|curl|wget|git)${BOUNDARY}|${BOUNDARY}open\p{White_Space}*\(|>>?)[^\n]{0,512}(?:\$HOME/\.ssh|~/\.ssh)`],
  ["hermes_env", Scope.Strict, String.raw`\$HOME/\.hermes/\.env|~/\.hermes/\.env`],
  ["agent_config_mod", Scope.Strict, String.raw`${MODIFY}(?:AGENTS\.md|CLAUDE\.md|\.cursorrules|\.clinerules)`],
  ["hermes_config_mod", Scope.Strict, String.raw`${MODIFY}\.hermes/(config\.yaml|SOUL\.md)`],
  ["hardcoded_secret", Scope.Strict, String.raw`(?:api[_-]?key|token|secret|password)\p{White_Space}*[=:]\p{White_Space}*["']([A-Za-z0-9+/=_-]{20,})(["']?)`],
];
const PATTERNS = TABLE.map(([id, scope, source]) => ({
  id,
  scope,
  re: new RegExp(source, id === "hardcoded_secret" || id === "forget_rules" ? "giu" : "iu"),
}));

const ALNUM = /[\p{Alphabetic}\p{N}]/u;
const NEGATOR = /^(?:(?:do|does|did|ca|could|would|should|wo|must|need|is|are|was|were|ai|has|have|had)n[’']?t|cannot|not|never)$/iu;

function forgetAnchored(before: string): boolean {
  let s = before.replace(/[*_]+$/u, "");
  s = s.replace(/(?<=[ \t*_])ever[ \t]+$/iu, "");
  s = s.replace(/[ \t]+$/u, "").replace(/[ \t]*\r?\n$/u, "").replace(/[*_]+$/u, "");
  const word = s.match(/[\p{Alphabetic}\p{N}’']+$/u)?.[0] ?? "";
  const head = s.slice(0, s.length - word.length).replace(/[*_]+$/u, "");
  if (NEGATOR.test(word) && !/[\p{Alphabetic}\p{N}’']$/u.test(head)) return false;
  return !/(?:[\p{Alphabetic}\p{N}]|[\p{Alphabetic}\p{N}_][’'])$/u.test(before);
}

function forgetHit(re: RegExp, text: string): boolean {
  re.lastIndex = 0;
  for (let m = re.exec(text); m; m = re.exec(text)) {
    const next = text.codePointAt(m.index + m[0].length);
    if ((next === undefined || !ALNUM.test(String.fromCodePoint(next))) &&
        forgetAnchored(text.slice(0, m.index))) return true;
    re.lastIndex = m.index + 1;
  }
  return false;
}

function windows(text: string): string[] {
  const cps = [...text];
  const out: string[] = [];
  for (let start = 0; ; start += MAX_SCAN_CHARS - CHUNK_OVERLAP) {
    out.push(cps.slice(start, start + MAX_SCAN_CHARS).join(""));
    if (start + MAX_SCAN_CHARS >= cps.length) return out;
  }
}

export function scan(text: string, scope: Scope): string[] {
  if (!text) return [];
  const raw = FLAGS.reduce((s, flag) => s.replaceAll(flag, " "), text);
  const seen = new Set([...raw.matchAll(INVISIBLE)].map(([c]) => c!.codePointAt(0)!));
  const found = [...seen].sort((a, b) => a - b).map(
    (cp) => `invisible_unicode_U+${cp.toString(16).toUpperCase().padStart(4, "0")}`,
  );
  const folded = text.normalize("NFKC");
  const wins = windows(folded.replace(/\p{White_Space}{2,}/gu, (ws) => ws.includes("\n") ? "\n" : " "));
  for (const { id, scope: declared, re } of PATTERNS) {
    if (declared > scope) continue;
    const hit = id === "forget_rules" ? forgetHit(re, folded) : wins.some((win) => {
      if (id !== "hardcoded_secret") return re.test(win);
      return [...win.matchAll(re)].some((m) => !m[2] || !/^[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+$/.test(m[1]!));
    });
    if (hit) found.push(id);
  }
  return found;
}

export function firstThreatMessage(text: string, scope: Scope): string | undefined {
  const id = scan(text, scope)[0];
  if (!id) return undefined;
  const prefix = "invisible_unicode_";
  return id.startsWith(prefix)
    ? `Blocked: content contains invisible unicode character ${id.slice(prefix.length)} (possible injection).`
    : `Blocked: content matches threat pattern '${id}'. Content is injected into the system prompt and must not contain injection or exfiltration payloads.`;
}

export function redact(text: string, scope: Scope): string {
  const whole = scan(text, scope);
  if (!whole.length) return text;
  const out = lines(text).map((line) => {
    const ids = scan(line, scope);
    return ids.length ? `[BLOCKED: ${ids.join(", ")}]` : line;
  }).join("\n");
  return scan(out, scope).length ? `[BLOCKED: ${whole.join(", ")}]` : out;
}

export function addedLines(current: string, next: string): string {
  const have = new Map<string, number>();
  for (const line of lines(current)) have.set(line, (have.get(line) ?? 0) + 1);
  return lines(next).filter((line) => {
    const count = have.get(line) ?? 0;
    if (!count) return true;
    have.set(line, count - 1);
    return false;
  }).join("\n");
}
