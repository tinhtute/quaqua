import { unlinkSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "bun:test";
import { init, resolveSpawn, Seeded } from "../src/governance/config/index.js";
import { openDb } from "../src/core/db/index.js";
import { run } from "../src/governance/init/index.js";
import { TestWorkspace } from "./testkit/index.js";

it("initializes the workspace and resolves the persisted task kind after removing team.toml", async () => {
  const ws = new TestWorkspace("skeleton-config");
  const root = join(ws.root, "workspace");
  const dbPath = join(root, "runs/qq.db");
  const team = join(root, "team.toml");
  try {
    expect((await run(root, false, false))[1]).toBe(0);
    const db = openDb(dbPath);
    try {
      expect(init(db, team)).toBe(Seeded.Fresh);
      db.exec("INSERT INTO project(slug, created_ms) VALUES ('p', 1)");
      db.exec("INSERT INTO task(project_id, title, kind, disposition, state, created_ms) VALUES (1, 't', 'ni', 'engineer', 'open', 1)");
    } finally {
      db.close();
    }
    unlinkSync(team);
    const reopened = openDb(dbPath);
    try {
      const row = reopened.prepare("SELECT kind FROM task WHERE id = 1").get() as { kind: string };
      expect(resolveSpawn(reopened, row.kind)).toMatchObject({
        kind: "ni", model: "opus-5.5", effort: "low", harness: { name: "claude", driver: "native" },
      });
    } finally {
      reopened.close();
    }
  } finally {
    ws.cleanup();
  }
});
