import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const HERDR_KEYS = [
  "HERDR_PANE",
  "HERDR_PANE_ID",
  "HERDR_TAB_ID",
  "HERDR_WORKSPACE_ID",
  "HERDR_SESSION",
  "HERDR_SOCKET_PATH",
  "HERDR_BIN_PATH",
] as const;

const HERDR_ENV = [
  "HERDR_PANE",
  "HERDR_PANE_ID",
  "HERDR_TAB_ID",
  "HERDR_WORKSPACE_ID",
  "HERDR_SESSION",
  "HERDR_SOCKET_PATH",
] as const;

/**
 * Isolated temp workspace for tests: creates `<tmp>/qq-test-<tag>-<pid>/runs`,
 * writes an empty `team.toml`, sets `QUAQUA_TEAM_TOML`, and seals off live Herdr env vars.
 */
export class TestWorkspace {
  readonly root: string;
  private readonly prevTeamToml: string | undefined;
  private readonly prevHerdr: Array<[string, string | undefined]>;
  private restored = false;

  constructor(tag: string) {
    this.root = path.join(os.tmpdir(), `qq-test-${tag}-${process.pid}-${Date.now()}`);
    fs.rmSync(this.root, { recursive: true, force: true });
    fs.mkdirSync(path.join(this.root, "runs"), { recursive: true });
    this.prevTeamToml = process.env.QUAQUA_TEAM_TOML;
    this.prevHerdr = HERDR_KEYS.map((k) => [k, process.env[k]]);
    this.sealHerdr();
    fs.writeFileSync(this.teamToml(), "");
    process.env.QUAQUA_TEAM_TOML = this.teamToml();
  }

  sealHerdr(): void {
    for (const k of HERDR_ENV) {
      delete process.env[k];
    }
    process.env.HERDR_BIN_PATH = path.join(this.root, "no-herdr");
  }

  runsDir(): string {
    return path.join(this.root, "runs");
  }

  teamToml(): string {
    return path.join(this.root, "team.toml");
  }

  dbPath(): string {
    return path.join(this.root, "runs", "qq.db");
  }

  cleanup(): void {
    if (this.restored) return;
    this.restored = true;
    if (this.prevTeamToml !== undefined) {
      process.env.QUAQUA_TEAM_TOML = this.prevTeamToml;
    } else {
      delete process.env.QUAQUA_TEAM_TOML;
    }
    for (const [k, v] of this.prevHerdr) {
      if (v !== undefined) {
        process.env[k] = v;
      } else {
        delete process.env[k];
      }
    }
    fs.rmSync(this.root, { recursive: true, force: true });
  }
}
