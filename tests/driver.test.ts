import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "bun:test";
import { Claude, Generic, Pi, Registry, lookupArgs, start, stop } from "../src/orchestration/driver/index.js";
import { Reply } from "../src/orchestration/herdr/index.js";

const paths: string[] = [];
function scratch(): string {
  const path = mkdtempSync(join(tmpdir(), "qq-driver-"));
  paths.push(path);
  return path;
}
afterEach(() => { for (const path of paths.splice(0)) rmSync(path, { recursive: true, force: true }); });

it("resolves native, late-declared generic, and legacy harnesses", () => {
  const registry = Registry.fromConfig([
    { name: "pi", driver: "generic", spec: null },
    { name: "legacy", driver: "generic", spec: null },
  ]);
  expect(registry.names()).toEqual(["claude", "legacy", "pi"]);
  expect(registry.get("pi")?.fence()).toBe("fenced");
  expect(registry.get("legacy")?.herdrKind()).toBe("legacy");
  const driver = registry.resolve({
    name: "custom", driver: "generic",
    spec: { herdr_kind: "agy", args: ["--model", "{model}", "--effort", "{effort}", "--opt={effort}"],
      efforts: [], stop_keys: ["esc"], error_shape: "agy" },
  })!;
  expect(driver.fence()).toBe("unfenced");
  expect(driver.errorShape()).toBe("agy");
  expect(driver.launchArgs("x")).toEqual(["--model", "x"]);
  expect(driver.launchArgs("x", "high")).toEqual(["--model", "x", "--effort", "high", "--opt=high"]);
  expect(driver.resumeArgs("session")).toBeNull();
});

it("retries transport errors but never starts a fallback on a busy pane", async () => {
  const agentStart = vi.fn().mockRejectedValueOnce(new Error("transport")).mockResolvedValue(Reply.err("pane_busy"));
  await expect(start({ agentStart }, new Claude(), "worker", "p2", 100, "opus.4", "high"))
    .rejects.toMatchObject({ kind: "pane_busy" });
  expect(agentStart.mock.calls).toEqual(Array.from({ length: 2 }, () =>
    ["worker", "claude", "p2", 100, ["--model", "claude-opus-4", "--effort", "high"]]));
});

it("tries Pi stop sequences in order and sends nothing when already idle", async () => {
  const agentGet = vi.fn().mockResolvedValue(Reply.ok("{}"));
  const agentSendKeys = vi.fn().mockRejectedValueOnce(new Error("send")).mockResolvedValue(Reply.ok("{}"));
  const agentWait = vi.fn().mockResolvedValueOnce(Reply.err("timeout")).mockResolvedValue(Reply.ok("{}"));
  const client = { agentGet, agentSendKeys, agentWait };
  const pi = new Pi();
  expect(pi.stopKeys()).toEqual(["esc"]);
  expect(await stop(client, pi, "worker", 100)).toBe(true);
  expect(agentSendKeys.mock.calls).toEqual([["worker", ["esc"]], ["worker", ["ctrl+c"]], ["worker", ["esc", "esc"]]]);
  agentSendKeys.mockClear();
  agentGet.mockResolvedValue(Reply.ok('{"result":{"agent":{"agent_status":"idle"}}}'));
  expect(await stop(client, pi, "worker", 100)).toBe(true);
  expect(agentSendKeys).not.toHaveBeenCalled();
});

it("installs idempotent ignored hooks and keeps Claude's existing settings", () => {
  const dir = scratch();
  execFileSync("git", ["init", "-q", dir]);
  const claude = new Claude();
  const pi = new Pi();
  const gate = join(dir, "gate's script");
  writeFileSync(gate, "#!/bin/sh\nexit 1\n", { mode: 0o700 });
  const { path } = claude.installHook(dir, gate);
  const settings = JSON.parse(readFileSync(path, "utf8"));
  const entry = settings.hooks.PreToolUse[0];
  const unrelated = { matcher: "Other", hooks: [] };
  writeFileSync(path, JSON.stringify({ hooks: { PreToolUse: [unrelated, entry, entry] }, keep: true }));
  claude.installHook(dir, gate);
  const bytes = readFileSync(path, "utf8");
  expect(JSON.parse(bytes)).toEqual({ hooks: { PreToolUse: [unrelated, entry] }, keep: true });
  claude.installHook(dir, gate);
  expect(readFileSync(path, "utf8")).toBe(bytes);
  expect(spawnSync("sh", ["-c", entry.hooks[0].command]).status).toBe(2);
  writeFileSync(path, '{"hooks":null}');
  expect(() => claude.installHook(dir, gate)).toThrow("hooks not an object");
  expect(readFileSync(path, "utf8")).toBe('{"hooks":null}');
  const extension = pi.installHook(dir, gate).path;
  expect(readFileSync(extension, "utf8")).toContain("block: true");
  pi.installHook(dir, gate);
  const excluded = readFileSync(join(dir, ".git/info/exclude"), "utf8");
  expect(excluded.match(/^\/\.claude\/settings\.local\.json$/gm)).toHaveLength(1);
  expect(excluded.match(/^\/\.qq\/pi-gate\.ts$/gm)).toHaveLength(1);
});

it("fails loudly instead of skipping the ignore when git cannot answer for a real worktree", () => {
  const dir = scratch();
  execFileSync("git", ["init", "-q", dir]);
  const pi = new Pi();
  const hook = join(dir, ".qq", "pi-gate.ts");
  mkdirSync(join(dir, ".qq"), { recursive: true });
  writeFileSync(hook, "// committed by hand\n");
  execFileSync("git", ["-C", dir, "add", "-f", ".qq/pi-gate.ts"]);
  execFileSync("git", ["-C", dir, "-c", "user.email=t@example.invalid", "-c", "user.name=T", "commit", "-qm", "base"]);
  expect(() => pi.installHook(dir, "/g", "all")).toThrow("refusing to install hook over tracked file");
  const path = process.env.PATH;
  process.env.PATH = join(dir, "no-git-on-this-path");
  try { expect(() => pi.installHook(dir, "/g", "all")).toThrow(); }
  finally { process.env.PATH = path; }
  // Git answers "not a git repository" for a corrupt HEAD, so the message cannot
  // be what tells a worktree apart from a home directory.
  writeFileSync(join(dir, ".git", "HEAD"), "garbage\n");
  expect(() => pi.installHook(dir, "/g", "all")).toThrow();
  expect(readFileSync(hook, "utf8")).toBe("// committed by hand\n");
  expect(readFileSync(join(dir, ".git", "info", "exclude"), "utf8")).not.toContain("/.qq/pi-gate.ts");
});

it("installs the Pi hook where no git worktree owns the file, and only ignores it inside one", () => {
  const plain = scratch();
  const pi = new Pi();
  expect(pi.launchNeedsHook()).toBe(true);
  expect(new Claude().launchNeedsHook()).toBe(false);
  const { path } = pi.installHook(plain, "/g", "all");
  expect(readFileSync(path, "utf8")).toContain("block: true");
  expect(existsSync(join(plain, ".git"))).toBe(false);
});

it("only gives Claude code lookup flags, and only counts assistant usage for Pi", () => {
  const lookup = { mcpJson: "mcp config.json", allow: ["x", "y"] };
  expect(lookupArgs(new Claude(), lookup)).toEqual(["--mcp-config", "mcp config.json", "--allowedTools", "x,y"]);
  expect(lookupArgs(new Pi(), lookup)).toEqual([]);
  expect(lookupArgs(new Generic("other", null), lookup)).toEqual([]);
  const session = join(scratch(), "session.jsonl");
  const lines = [
    { message: { role: "assistant", usage: { input: 3, output: 2, cacheRead: 4, cacheWrite: 5, cost: { total: 0.5 } } } },
    { message: { role: "user", usage: { input: 99 } } },
  ];
  writeFileSync(session, [...lines.map((line) => JSON.stringify(line)), "{"].join("\n"));
  const pi = new Pi();
  expect(pi.usage(session)).toEqual({ input: 3, output: 2, cacheRead: 4, cacheWrite: 5, costUsd: 0.5 });
  lines.push({ message: { role: "assistant", usage: { input: 1 } } });
  writeFileSync(session, lines.map((line) => JSON.stringify(line)).join("\n"));
  expect(pi.usage(session)).toMatchObject({ input: 4, costUsd: null });
});

it("pi hook sets PI_CONFIRM_GUARD_ALLOW from config, safely, and only for Pi", () => {
  const dir = scratch();
  execFileSync("git", ["init", "-q", dir]);
  const pi = new Pi();
  const read = (allow?: string) => readFileSync(pi.installHook(dir, "/g", allow).path, "utf8");
  const line = (v: string) => `if (process.env.PI_CONFIRM_GUARD_ALLOW === undefined) process.env.PI_CONFIRM_GUARD_ALLOW = ${JSON.stringify(v)};`;
  expect(read("all")).toContain(line("all"));
  const tricky = 'git push,a"b\\c`${x}`\n';
  expect(read(tricky)).toContain(line(tricky));
  expect(read("")).not.toContain("PI_CONFIRM_GUARD_ALLOW");
  expect(read()).not.toContain("PI_CONFIRM_GUARD_ALLOW");
  const code = read("git push").split("\n").find((l) => l.startsWith("if (process.env"))!;
  const run = (env: Record<string, string>) => spawnSync("bun", ["-e", code + ";console.log(process.env.PI_CONFIRM_GUARD_ALLOW)"], { env: { PATH: process.env.PATH ?? "", ...env }, encoding: "utf8" }).stdout.trim();
  expect(run({})).toBe("git push");
  expect(run({ PI_CONFIRM_GUARD_ALLOW: "rm" })).toBe("rm");
  const claude = new Claude();
  const a = readFileSync(claude.installHook(dir, "/g").path, "utf8");
  expect(readFileSync(claude.installHook(dir, "/g", "all").path, "utf8")).toBe(a);
  expect(a).not.toContain("PI_CONFIRM_GUARD_ALLOW");
});
