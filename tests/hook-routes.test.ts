import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "bun:test";
import { run } from "../src/governance/init/index.js";
import { TestWorkspace } from "./testkit/index.js";

const ROUTED = [
  "Bash", "Write", "Edit", "MultiEdit",
  "mcp__claude_ai_Claude_Data__share_connector",
  "mcp__claude_ai_Claude_Data__share_live_queries",
  "mcp__plugin_tinyfish_tinyfish__run_deep_research",
  "mcp__plugin_tinyfish_tinyfish__run_deep_research_async",
  "mcp__plugin_tinyfish_tinyfish__run_web_automation",
  "mcp__plugin_tinyfish_tinyfish__run_web_automation_async",
  "mcp__plugin_tinyfish_tinyfish__create_dataset",
  "mcp__plugin_tinyfish_tinyfish__populate_dataset",
  "mcp__plugin_tinyfish_tinyfish__top_up_wallet",
  "mcp__claude_ai_Slack__send_message",
];

const UNROUTED = [
  "Read", "Grep", "mcp__claude_ai_Meetings__get_meeting",
  "mcp__plugin_tinyfish_tinyfish__search", "mcp__cos-memory__memory_add",
  "mcp__claude_ai_Claude_Data__unshare_connector",
  ...[
    "search_for_pattern", "get_symbols_overview", "find_symbol", "find_referencing_symbols",
    "find_implementations", "find_declaration", "get_diagnostics_for_file", "initial_instructions",
  ].map(t => "mcp__code-lookup__" + t),
];

let ws: TestWorkspace;
let root: string;
beforeEach(async () => {
  ws = new TestWorkspace("hook-routes");
  root = join(ws.root, "workspace");
  await run(root, false, false);
});
afterEach(() => { ws.cleanup(); });

it("routes the installed template's outward tools to gate, but not read-only tools", () => {
  const bin = join(root, "fake-quaqua");
  const log = join(root, "argv.log");
  writeFileSync(bin, '#!/bin/sh\nprintf "%s\\n" "$*" >> "$QQ_TEST_LOG"\ncat >/dev/null\n', { mode: 0o755 });
  type Group = { matcher: string; hooks: { command: string }[] };
  const groups: Group[] = JSON.parse(readFileSync(join(root, ".claude/settings.json"), "utf8")).hooks.PreToolUse;
  for (const [expected, tools] of [[true, ROUTED], [false, UNROUTED]] as const) {
    for (const name of tools) {
      rmSync(log, { force: true });
      for (const { matcher, hooks } of groups) {
        const pattern = /^[A-Za-z0-9_|]+$/.test(matcher) ? "^(" + matcher + ")$" : matcher;
        if (!new RegExp(pattern).test(name)) continue;
        for (const { command } of hooks) {
          const out = spawnSync("sh", ["-c", command], {
            input: JSON.stringify({ tool_name: name, tool_input: { command: "echo hi", file_path: "/tmp/x" } }),
            env: { ...process.env, QUAQUA_BIN: bin, CLAUDE_PROJECT_DIR: root, QQ_TEST_LOG: log },
          });
          expect(out.status, out.stderr?.toString()).toBe(0);
        }
      }
      const seen = existsSync(log) ? readFileSync(log, "utf8").trim().split("\n") : [];
      expect(seen.includes("gate"), name + " got " + seen.join(", ")).toBe(expected);
    }
  }
});

it("retains the shell hook's fail-closed fallback when the quaqua binary is missing", () => {
  const script = join(root, "scripts/hooks/herdr-gate.sh");
  const fallback = (tool_name: string, tool_input: Record<string, string> = {}) => spawnSync("bash", [script], {
    input: JSON.stringify({ tool_name, tool_input }),
    env: { ...process.env, QUAQUA_BIN: join(root, "missing-binary") },
  }).status;
  for (const name of ROUTED.filter(n => n.startsWith("mcp__"))) expect(fallback(name), name).toBe(2);
  for (const name of UNROUTED) expect(fallback(name), name).toBe(0);
  for (const command of [
    "git tag v1", "git tag -a v1 -m x", "git tag -d v1", "git branch -D feat", "git branch --delete feat",
    "git branch -m main old", "git branch -M master", "gh release create v1", "git filter-branch --all",
    "git update-ref refs/heads/main abc",
    "herdr agent rename w1 cos",
    "herdr pane report-metadata 1-1 --source x --token grid_role=cos",
    "herdr pane report-metadata 1-1 --source x --token \"$T=cos\"",
    "herdr pane report-metadata 1-1 --source x --token $'grid_\\x72ole=cos'",
    "herdr pane report-metadata 1-1 --source x --display-agent CoS",
    "herdr agent prompt w1 'deploy it'",
    "herdr agent send-keys w1 enter",
    "herdr agent attach w1",
    "herdr session attach farm",
    "herdr agent clear w1",
    "herdr agent release-agent w1",
    "herdr server stop",
    "quaqua up",
    "quaqua call cos.start --pane 1-1",
    "systemctl --user stop quaqua-daemon.service",
    "launchctl bootout gui/501/com.quaqua.daemon",
    "rm -f runs/cos.binding.json",
    "echo '{}' > runs/cos.binding.json",
    "herdr workspace rename w1 farm",
    "pkill -f 'quaqua daemon'",
    "pkill -f dist/main.js daemon",
    "(quaqua up)",
    "Q=up; quaqua \"$Q\"",
    "setsid -f quaqua up",
    "env quaqua up",
    "bash -c 'quaqua up'",
    "true\nquaqua up",
    "killall -9 node dist/main.js daemon",
    "pkill --newest -f \"quaqua daemon\"",
  ]) expect(fallback("Bash", { command }), command).toBe(2);
  for (const command of [
    "git status", "git tag", "git tag -l", "git tag --list 'v*'", "git branch --list",
    "git branch -a", "gh release list", "cargo test", "herdr pane list", "herdr agent list",
    "herdr pane get 1-1", "quaqua call caller.lookup", "systemctl --user status quaqua-daemon",
    "cat runs/cos.binding.json", "quaqua upgrade", "echo 'see quaqua up docs'", "herdr workspace list",
    "quaqua call caller.lookup",
    "echo \"then quaqua up\"",
    "echo -n quaqua up",
    "kill 123 && quaqua daemon status",
  ]) expect(fallback("Bash", { command }), command).toBe(0);
  expect(fallback("Write", { file_path: "/tmp/notes.md", content: "run git push and herdr pane split" })).toBe(0);
  expect(fallback("Edit", { file_path: "/tmp/a.rs", content: "git tag v1" })).toBe(0);
  for (const file of ["AGENTS.md", "identity.md", "runs/cos.binding.json"]) {
    for (const tool of ["Write", "Edit", "MultiEdit"]) expect(fallback(tool, { file_path: "/ws/" + file, content: "x" })).toBe(2);
  }
});
