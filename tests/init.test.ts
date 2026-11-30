import { existsSync, mkdirSync, readFileSync, readdirSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, expect, it } from "bun:test";
import { outputWithin } from "../src/core/proc.js";
import { initCmd, md5Hex, run, runGitHooks, runWith, workspaceAsset } from "../src/governance/init/index.js";
import { TABLE } from "../src/governance/init/table.js";
import { TestWorkspace } from "./testkit/index.js";

let ws: TestWorkspace;
beforeEach(() => { ws = new TestWorkspace("init"); });
afterEach(() => { ws.cleanup(); });

it("matches the managed manifest to the workspace assets", () => {
  const root = fileURLToPath(new URL("../templates/workspace/", import.meta.url));
  function walk(dir: string): string[] {
    return readdirSync(dir, { withFileTypes: true }).flatMap(e => {
      const path = join(dir, e.name);
      return e.isDirectory() ? walk(path) : e.isFile() ? [relative(root, path).split("\\").join("/")] : [];
    });
  }
  expect([...TABLE.keys()]).toEqual(walk(root).sort());
  for (const [file, mode] of TABLE) {
    if (process.platform === "win32") continue;
    const checkout = statSync(join(root, file)).mode & 0o777;
    // Git records the owner executable bit alone, so the checkout's umask decides
    // the rest; the mode init installs is asserted over a copied workspace below.
    expect((checkout & 0o100) !== 0).toBe((mode & 0o100) !== 0);
    expect(checkout & 0o600).toBe(0o600);
  }
});

it("runs dry without writing, updates untouched files, stages local conflicts, and accepts resolutions", async () => {
  const root = join(ws.root, "fresh");
  const env = { runsDir: join(root, "runs") };
  const [dry, pending] = await run(root, true, true);
  expect(dry).toContain("dry run: nothing written");
  expect(pending).toBe(0);
  expect(existsSync(root)).toBe(false);
  expect((await run(root, true, false))[1]).toBe(0);
  expect(readFileSync(join(root, "AGENTS.md"))).toEqual(workspaceAsset("AGENTS.md"));
  if (process.platform !== "win32") expect(statSync(join(root, "scripts/hooks/herdr-gate.sh")).mode & 0o111).toBe(0o111);
  for (const [file, mode] of TABLE) {
    if (process.platform !== "win32") expect(statSync(join(root, file)).mode & 0o777).toBe(mode);
  }
  expect(await run(root, true, false)).toEqual(["workspace up to date", 0]);

  writeFileSync(join(root, "AGENTS.md"), "my own rules\n");
  await expect(initCmd(env, ["--update"])).rejects.toMatchObject({ code: 3, message: expect.stringContaining("conflict AGENTS.md") });
  expect(readFileSync(join(root, "AGENTS.md"), "utf8")).toBe("my own rules\n");
  const outfile = join(root, ".quaqua/pending/AGENTS.md");
  expect(readFileSync(outfile)).toEqual(workspaceAsset("AGENTS.md"));

  const lockPath = join(root, ".quaqua/template.lock");
  const lock = JSON.parse(readFileSync(lockPath, "utf8"));
  expect(lock.engine).toBe("quaqua");
  lock.files["team.toml"].md5 = md5Hex("# older template\n");
  lock.files["old-file.md"] = { md5: md5Hex("old"), mode: 0o644 };
  writeFileSync(lockPath, JSON.stringify(lock));
  writeFileSync(join(root, "team.toml"), "# older template\n");
  writeFileSync(join(root, "old-file.md"), "old");
  const [report, conflicts] = await runWith(root, true, false, ["AGENTS.md"]);
  expect(conflicts).toBe(0);
  expect(report).toContain("overwrite team.toml");
  expect(report).toContain("1 file removed upstream, kept: old-file.md");
  expect(existsSync(outfile)).toBe(false);
  expect(readFileSync(join(root, "team.toml"))).toEqual(workspaceAsset("team.toml"));
  expect(readFileSync(join(root, "old-file.md"), "utf8")).toBe("old");
  expect((await run(root, true, false))[1]).toBe(0);

  writeFileSync(lockPath, "{broken");
  await expect(run(root, true, false)).rejects.toThrow("delete it to re-baseline");
});

it("plain init keeps pre-existing user files and seeds once", async () => {
  const root = join(ws.root, "old");
  mkdirSync(root);
  writeFileSync(join(root, "AGENTS.md"), "predates\n");
  writeFileSync(join(root, "USER.md"), "mine\n");
  const [report, count] = await run(root, false, false);
  expect(report).toContain("seed memory/rules.md");
  expect(count).toBe(0);
  expect(readFileSync(join(root, "AGENTS.md"), "utf8")).toBe("predates\n");
  expect(readFileSync(join(root, "USER.md"), "utf8")).toBe("mine\n");
  for (const d of ["memory", "projects", "raw", "runs", "reports"]) expect(statSync(join(root, d)).isDirectory()).toBe(true);
  for (const p of ["memory/rules.md", "projects/INDEX.md", "projects/_template.md"]) expect(readFileSync(join(root, p)).length).toBeGreaterThan(0);
  writeFileSync(join(root, "memory/rules.md"), "edited\n");
  await run(root, false, false);
  expect(readFileSync(join(root, "memory/rules.md"), "utf8")).toBe("edited\n");
  expect((await run(root, true, false))[1]).toBe(1);
});

it("merges memory hooks idempotently into modified JSON and leaves other settings intact", async () => {
  const root = join(ws.root, "hooks");
  await run(root, false, false);
  const settings = join(root, ".claude/settings.json");
  const body = '{"permissions":{"allow":["x"]},"hooks":{"Stop":[],"PreToolUse":[{"matcher":"Write|Edit|MultiEdit","hooks":[{"command":"custom"}]}]}}';
  writeFileSync(settings, body);
  const [dry] = await run(root, true, true);
  expect(dry).toContain("would merge memory hooks into .claude/settings.json");
  expect(readFileSync(settings, "utf8")).toBe(body);
  const [report, count] = await run(root, true, false);
  expect(count).toBe(1);
  expect(report).toContain("merged memory hooks");
  const updated = readFileSync(settings, "utf8");
  const doc = JSON.parse(updated);
  expect(doc.permissions.allow).toEqual(["x"]);
  expect(doc.hooks.Stop).toEqual([]);
  expect(doc.hooks.PreToolUse[0].hooks.map((h: { command: string }) => h.command)).toEqual(["custom", "quaqua memory hook pre # qq-managed"]);
  expect(doc.hooks.PostToolBatch[0].hooks[0].command).toBe("quaqua memory hook batch # qq-managed");
  await run(root, true, false);
  expect(readFileSync(settings, "utf8")).toBe(updated);
  writeFileSync(settings, "[]");
  expect((await run(root, true, false))[0]).toContain("is not a JSON object");
  expect(readFileSync(settings, "utf8")).toBe("[]");
});

it("wires the portable-paths Git hook, refuses a foreign hooksPath, and writes no workspace files in hook-only mode", async () => {
  const root = join(ws.root, "repo");
  mkdirSync(root);
  const git = (...args: string[]) => outputWithin("git", ["-C", root, ...args], 5000);
  expect((await git("init", "-q")).code).toBe(0);
  expect(await runGitHooks(root)).toContain("git hooks:");
  const hook = join(root, ".git/quaqua-hooks/pre-commit");
  expect(existsSync(hook)).toBe(true);
  expect(existsSync(join(root, "projects"))).toBe(false);
  expect(existsSync(join(root, ".quaqua"))).toBe(false);
  const contents = readFileSync(hook, "utf8");
  await runGitHooks(root);
  expect(readFileSync(hook, "utf8")).toBe(contents);
  const file = join(root, "note.md");
  writeFileSync(file, ["see ", "/home", "/someone/file\n"].join(""));
  expect((await git("add", "note.md")).code).toBe(0);
  const commit = () => git("-c", "user.name=test", "-c", "user.email=test@example.com", "commit", "-qm", "fixture");
  const refused = await commit();
  expect(refused.code).toBe(1);
  expect(refused.stderr.toString()).toContain("machine-specific absolute path");
  writeFileSync(file, "portable\n");
  expect((await git("add", "note.md")).code).toBe(0);
  expect((await commit()).code).toBe(0);

  expect((await git("config", "core.hooksPath", "my-hooks")).code).toBe(0);
  await expect(runGitHooks(root)).rejects.toThrow("left unchanged");
  expect((await git("config", "--get", "core.hooksPath")).stdout.toString().trim()).toBe("my-hooks");
});

it("reports usage errors and invokes the retag adapter only for plain writes", async () => {
  const root = join(ws.root, "retag");
  const env = { runsDir: join(root, "runs") };
  const calls: string[] = [];
  const retag = (target: string) => { calls.push(target); return "tagged" as const; };
  await expect(initCmd(env, ["--git-hooks"])).rejects.toMatchObject({ code: 2 });
  await expect(initCmd(env, ["--accept", "AGENTS.md"])).rejects.toMatchObject({ code: 2 });
  await expect(initCmd(env, ["--update", "--accept"])).rejects.toMatchObject({ code: 2 });
  await initCmd(env, ["--dry-run"], retag);
  await initCmd(env, ["--update"], retag);
  expect(calls).toEqual([]);
  await expect(initCmd(env, [], retag)).resolves.toContain("tagged the CoS pane");
  expect(calls).toEqual([root]);
  await expect(initCmd(env, [], () => { throw new Error("not connected"); })).resolves.toContain("cos pane not tagged: not connected");
});

it("calculates the same MD5 digests as the template lock", () => {
  expect(md5Hex("")).toBe("d41d8cd98f00b204e9800998ecf8427e");
  expect(md5Hex("abc")).toBe("900150983cd24fb0d6963f7d28e17f72");
});

it("follows symlinks before resolving parent segments in the workspace target", async () => {
  const physical = join(ws.root, "physical");
  mkdirSync(join(physical, "child"), { recursive: true });
  mkdirSync(join(ws.root, "lexical"));
  const link = join(ws.root, "lexical", "link");
  symlinkSync(join(physical, "child"), link, "junction");
  await run(link + "/../workspace", false, false);
  expect(readFileSync(join(physical, "workspace", "team.toml"))).toEqual(workspaceAsset("team.toml"));
  expect(existsSync(join(ws.root, "lexical", "workspace"))).toBe(false);
});
