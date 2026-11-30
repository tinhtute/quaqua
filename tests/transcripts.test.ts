import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "bun:test";
import { tail, transcriptsCmd } from "../src/monitoring/transcripts/index.js";
import { readEntries } from "../src/monitoring/transcripts/parse.js";

it("streams only main-conversation prompts from a session ID or path", async () => {
  const dir = mkdtempSync(join(tmpdir(), "qq-transcripts-"));
  try {
    const project = join(dir, "project");
    mkdirSync(project);
    const path = join(project, "session.jsonl");
    const line = (role: string, content: unknown, isSidechain = false) =>
      JSON.stringify({ type: role, isSidechain, message: { role, content } });
    writeFileSync(path, [
      line("user", "first ask"),
      line("assistant", [{ type: "text", text: "answer" }, { type: "thinking", text: "ignored" }]),
      line("user", [{ type: "text", text: "tool response" }, { type: "tool_result" }]),
      line("user", "subagent", true),
      line("user", [{ type: "text", text: "<system-reminder>ignore" }, { type: "text", text: " second   ask\nwrapped" }]),
      line("user", "<task-notification>ignore"),
      '{"type":"user"',
    ].join("\r\n"));
    expect(await readEntries(path)).toMatchObject({ unparseable: 1 });
    expect(await tail("session", 10, dir)).toBe("first ask\nsecond ask wrapped");
    expect(await tail(path, 0)).toBe("");
    expect(await transcriptsCmd({ runsDir: dir }, ["tail", "--session", "session", "--last", "1", "--projects", dir]))
      .toBe("second ask wrapped");
    await expect(tail("missing", 1, dir)).rejects.toMatchObject({ code: 1 });
    expect(() => transcriptsCmd({ runsDir: dir }, ["tail", "--last", "-1"])).toThrow("usage:");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
