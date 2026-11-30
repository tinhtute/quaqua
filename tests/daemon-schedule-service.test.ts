import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "bun:test";
import {
  addSchedule,
  dueSchedules,
  ensureSources,
  inhibitDecision,
  installAt,
  NO_BACKEND,
  pullDue,
  reap,
  renderPlist,
  renderUnit,
  resolveHerdrEnvWith,
  runDue,
  SCORE_JOB,
  SENSORS_JOB,
  Service,
  WAKE_SLACK_MS,
  wakeBody,
  WakeDetector,
  type HerdrFacts,
  type ServiceSpec,
  type Source,
} from "../src/daemon/index.js";
import { openDb } from "../src/core/db/index.js";
import { DB_FILE } from "../src/core/db/path.js";
import { TestWorkspace } from "./testkit/index.js";

describe("daemon/schedule", () => {
  it("pullDue advances schedule before pull and files each source item once", async () => {
    const ws = new TestWorkspace("sched-pull");
    try {
      const db = openDb(path.join(ws.runsDir(), DB_FILE));
      try {
        addSchedule(db, "test-src", 60_000, 1_000);
        expect(dueSchedules(db, 1_000)).toEqual(["test-src"]);

        const src: Source = {
          name: () => "test-src",
          pull: () => [
            {
              key: "k1",
              proposal: {
                loop: 1, projectId: null,
                change: { reversible: true, projects: 0, surfaces: [], externalEffect: false },
                text: { observation: "something failed" },
              },
            },
          ],
        };

        const r1 = await pullDue(db, [src], 1_000);
        expect(r1.error).toBeNull();
        expect(r1.filed).toHaveLength(1);
        // Not due again immediately.
        expect(dueSchedules(db, 2_000)).toEqual([]);

        // When due again, same key is deduplicated via source_cursor.
        const r2 = await pullDue(db, [src], 62_000);
        expect(r2.filed).toEqual([]);
      } finally {
        db.close();
      }
    } finally {
      ws.cleanup();
    }
  });

  it("runDue executes due score and sensor jobs and ensureSources seeds shipped sources", async () => {
    const ws = new TestWorkspace("sched-jobs");
    try {
      const db = openDb(path.join(ws.runsDir(), DB_FILE));
      try {
        ensureSources(db, 10_000);
        addSchedule(db, SCORE_JOB, 1000, 10_000);
        addSchedule(db, SENSORS_JOB, 1000, 10_000);
        db.prepare("UPDATE schedule SET next_due_ms = 10000 WHERE name IN (?, ?)").run(
          SCORE_JOB,
          SENSORS_JOB,
        );

        const ran = await runDue(
          db,
          {
            sources: [],
            scorer: { program: "fake-scorer" },
            scoreNewRuns: () => ({ proposals: [10], errors: [] }),
            runSensors: () => ({ sensorProposals: [20] }),
          },
          10_000,
        );
        expect(ran.jobs).toEqual([SCORE_JOB, SENSORS_JOB]);
        expect(ran.proposals).toEqual([10, 20]);
        expect(ran.errors).toEqual([]);
      } finally {
        db.close();
      }
    } finally {
      ws.cleanup();
    }
  });
});

describe("daemon/service", () => {
  it("resolveHerdrEnvWith uses env, server status, and session list fallback", async () => {
    const emptyFacts: HerdrFacts = { server: () => null, sessions: () => null };
    expect(
      await resolveHerdrEnvWith("s1", "/tmp/h.sock", null, emptyFacts),
    ).toEqual({ session: "s1", socket: "/tmp/h.sock" });

    const fallbackFacts: HerdrFacts = {
      server: () => ({ socket: "/tmp/h2.sock" }),
      sessions: () => ({
        sessions: [{ name: "s2", running: true, socket_path: "/tmp/h2.sock" }],
      }),
    };
    expect(await resolveHerdrEnvWith(null, null, null, fallbackFacts)).toEqual({
      session: "s2",
      socket: "/tmp/h2.sock",
    });
  });

  it("renders systemd unit and launchd plist and supports dry-run / write", () => {
    const ws = new TestWorkspace("svc-render");
    try {
      const spec: ServiceSpec = {
        exe: "/usr/local/bin/quaqua",
        workspace: ws.root,
        path: "/usr/bin:/bin",
        herdr: { session: "main", socket: "/tmp/herdr.sock" },
        log: path.join(ws.runsDir(), "daemon.log"),
      };

      const unit = renderUnit(spec.exe, spec.workspace, spec.path, spec.herdr);
      expect(unit).toContain("ExecStart=\"/usr/local/bin/quaqua\" daemon");
      expect(unit).toContain("HERDR_SESSION=main");

      const plist = renderPlist("com.quaqua.daemon", spec);
      expect(plist).toContain("<string>com.quaqua.daemon</string>");
      expect(plist).toContain("<key>HERDR_SOCKET_PATH</key>");

      expect(() => Service.resolve(null, ws.root, null, {}, 501)).toThrow(NO_BACKEND);

      const svc = Service.resolve("systemd", ws.root, path.join(ws.root, "xdg"), {}, 1000);
      const dry = installAt(svc, ["install", "--dry-run"], spec);
      expect(dry).toContain("[Unit]");
      expect(fs.existsSync(svc.file)).toBe(false);

      const wrote = installAt(svc, ["install"], spec);
      expect(wrote).toContain(`wrote ${svc.file}`);
      expect(fs.existsSync(svc.file)).toBe(true);
    } finally {
      ws.cleanup();
    }
  });

  it("WakeDetector, inhibitDecision, reap, and wakeBody behave as expected", () => {
    const wake = new WakeDetector(100_000, 0);
    expect(wake.check(105_000, 5_000)).toBeNull();
    expect(wake.check(105_000 + WAKE_SLACK_MS + 5_000, 5_000)).toBe(WAKE_SLACK_MS + 5_000);

    expect(inhibitDecision(null, false)).toBe("keep");
    expect(inhibitDecision(2, false)).toBe("start");
    expect(inhibitDecision(0, true)).toBe("stop");
    expect(inhibitDecision(1, true)).toBe("keep");

    expect(reap({ alive: () => true })).not.toBeNull();
    expect(reap({ alive: () => false })).toBeNull();

    expect(wakeBody(20_000, [])).toBeNull();
    expect(wakeBody(20_000, ["lead-1"])).toContain("20s");
  });
});
