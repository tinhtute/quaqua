import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "bun:test";
import { EXIT_UNREACHABLE, rpcCallAs } from "../src/cli/index.js";
import {
  DbError,
  latestVersion,
  liveDbFiles,
  liveDbOpenRefused,
  openDb,
  readRunsDir,
  readVersion,
} from "../src/core/db/index.js";
import {
  FakeHerdr,
  NAME_CLASH,
  PANE_BUSY,
  promptLanded,
} from "../src/orchestration/herdr/index.js";
import { outputWithin, ProcTimeoutError } from "../src/core/proc.js";
import {
  call,
  createRequest,
  MAX_SOCKET_PATH,
  okResponse,
  parseRequestLine,
  serializeRequest,
  socketPath,
} from "../src/core/rpc/index.js";
import { TestWorkspace } from "./testkit/index.js";

describe("proc.outputWithin", () => {
  it("captures stdout, stderr, and exit code", async () => {
    const out = await outputWithin("sh", ["-c", "echo out; echo err >&2; exit 3"], 10_000);
    expect(out.code).toBe(3);
    expect(out.stdout.toString()).toBe("out\n");
    expect(out.stderr.toString()).toBe("err\n");
  });

  it("handles large output without stalling", async () => {
    const out = await outputWithin("sh", ["-c", "head -c 1000000 /dev/zero"], 10_000);
    expect(out.stdout.length).toBe(1_000_000);
  });

  it("kills a hung child at the limit", async () => {
    const start = Date.now();
    await expect(outputWithin("sh", ["-c", "sleep 60"], 300)).rejects.toBeInstanceOf(
      ProcTimeoutError,
    );
    expect(Date.now() - start).toBeLessThan(5_000);
  });

  it("rejects on a missing program", async () => {
    await expect(outputWithin("qq-no-such-bin-xyz", [], 1_000)).rejects.toThrow();
  });
});

describe("rpc", () => {
  it("keeps short runs dir inside it and hashes long runs dir to /tmp", () => {
    expect(socketPath("/w/runs")).toBe("/w/runs/qq.sock");
    const longDir = `/nonexistent/${"d".repeat(120)}`;
    const a = socketPath(longDir);
    expect(a.startsWith("/tmp/qq-")).toBe(true);
    expect(Buffer.byteLength(a)).toBeLessThanOrEqual(MAX_SOCKET_PATH);
    expect(a).toBe(socketPath(longDir));
    expect(a).not.toBe(socketPath(`${longDir}/other`));
  });

  it("strips daemon-only fields on wire", () => {
    const req = createRequest("ping");
    req.caller_pane = "p1";
    req.caller_principal = true;
    const wire = serializeRequest(req);
    expect(wire).not.toContain("caller_pane");
    expect(wire).not.toContain("caller_principal");
    const parsed = parseRequestLine(wire.trim());
    expect(parsed.verb).toBe("ping");
    expect(parsed.caller_pane).toBeNull();
    expect(parsed.caller_principal).toBe(false);
  });

  it("round-trips over a Unix socket", async () => {
    const ws = new TestWorkspace("rpc-rt");
    try {
      const sock = socketPath(ws.runsDir());
      const server = net.createServer((conn) => {
        conn.once("data", (chunk) => {
          const req = parseRequestLine(chunk.toString("utf8").trim());
          conn.write(JSON.stringify(okResponse({ echoed: req.verb })) + "\n");
          conn.end();
        });
      });
      await new Promise<void>((resolve) => server.listen(sock, resolve));
      try {
        const resp = await call(sock, createRequest("ping"));
        expect(resp.ok).toBe(true);
        expect(resp.result).toEqual({ echoed: "ping" });
      } finally {
        await new Promise<void>((resolve) => server.close(() => resolve()));
      }
    } finally {
      ws.cleanup();
    }
  });
});

describe("db", () => {
  it("opens, applies all 11 SQL migrations, and detects TooNew", () => {
    const ws = new TestWorkspace("db-mig");
    try {
      const db = openDb(ws.dbPath());
      expect(readVersion(db)).toBe(latestVersion());
      expect(latestVersion()).toBe(11);
      db.close();

      // Re-open is idempotent
      const db2 = openDb(ws.dbPath());
      expect(readVersion(db2)).toBe(11);
      // Bump user_version beyond known
      db2.exec("PRAGMA user_version = 99");
      db2.close();

      expect(() => openDb(ws.dbPath())).toThrowError(DbError);
      try {
        openDb(ws.dbPath());
      } catch (err) {
        expect((err as DbError).kind).toBe("too_new");
      }
    } finally {
      ws.cleanup();
    }
  });

  it("refuses live workspace DB in test mode while allowing temp DBs", () => {
    const live = liveDbFiles();
    expect(live.length).toBe(2);
    for (const f of live) {
      expect(liveDbOpenRefused(f)).toBe(true);
    }
    const tmpDb = path.join(os.tmpdir(), "qq-allowed-test.db");
    expect(liveDbOpenRefused(tmpDb)).toBe(false);
  });

  it("reads worker sidecars from runs dir", () => {
    const ws = new TestWorkspace("db-sidecars");
    try {
      fs.writeFileSync(path.join(ws.runsDir(), "w1.owner"), "lead-1");
      fs.writeFileSync(path.join(ws.runsDir(), ".w1.state"), "working");
      fs.writeFileSync(path.join(ws.runsDir(), "ignore.txt"), "nope");
      const rows = readRunsDir(ws.runsDir());
      expect(rows).toEqual([
        { worker: "w1", file: "owner", content: "lead-1" },
        { worker: "w1", file: "state", content: "working" },
      ]);
    } finally {
      ws.cleanup();
    }
  });
});

describe("herdr FakeHerdr & promptLanded", () => {
  it("enforces pane occupancy, name clash, and prompt retry on enter", async () => {
    const h = new FakeHerdr();
    const p1 = h.seedPane("workers");
    const p2 = h.seedPane("workers");

    const r1 = await h.agentStart("w1", "claude", p1, 5_000);
    expect(r1.ok).toBe(true);

    const busy = await h.agentStart("w2", "claude", p1, 5_000);
    expect(busy.ok).toBe(false);
    expect(busy.errorCode()).toBe(PANE_BUSY);

    const clash = await h.agentStart("w1", "claude", p2, 5_000);
    expect(clash.ok).toBe(false);
    expect(clash.errorCode()).toBe(NAME_CLASH);

    h.setLose("w1", "until_enter");
    const { landing } = await promptLanded(h, "w1", "hello");
    expect(landing).toEqual({ kind: "landed" });
    expect(h.keys()).toEqual([["w1", ["enter"]]]);
  });
});

describe("cli rpcCallAs", () => {
  const cleanups: TestWorkspace[] = [];
  afterEach(() => {
    while (cleanups.length > 0) cleanups.pop()!.cleanup();
  });

  it("returns EXIT_UNREACHABLE (69) when socket is missing", async () => {
    const ws = new TestWorkspace("cli-nosock");
    cleanups.push(ws);
    await expect(rpcCallAs({ runsDir: ws.runsDir() }, null, "ping", null)).rejects.toMatchObject({
      code: EXIT_UNREACHABLE,
    });
  });

  it("returns exit 1 (rpc failed:) when daemon drops the connection", async () => {
    const ws = new TestWorkspace("cli-eof");
    cleanups.push(ws);
    const sock = socketPath(ws.runsDir());
    const server = net.createServer((conn) => conn.destroy());
    await new Promise<void>((resolve) => server.listen(sock, resolve));
    try {
      await expect(rpcCallAs({ runsDir: ws.runsDir() }, null, "ping", null)).rejects.toMatchObject({
        code: 1,
      });
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});
