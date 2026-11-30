# AGENTS.md — quaqua engine

This repository is the **engine** (TypeScript / Bun), not a workspace. Worker spawn
lives in `src/orchestration/task/spawn.ts`; the worker brief rule ships in `templates/workspace/.claude/rules/brief.md`.

- The CoS document for the consuming workspace is `templates/workspace/AGENTS.md`.
- Managed workspace files live under `templates/workspace/`; seed-once files come from `src/governance/init/seeds.ts`.
- Engine-only: `src/`, `tests/`, `templates/`, `plugins/`, `docs/`, `.github/`, `package.json`, `bun.lock`, `tsconfig.json`, `bunfig.toml`, `README.md`, `SETUP-PROMPT.md`.
- Never write private workspace state (`memory/`, `projects/`, `runs/`, `raw/`, `reports/`, `USER.md`) here.
- The PreToolUse gate for engine worktrees is `.claude/settings.json` → `templates/workspace/scripts/hooks/herdr-gate.sh`.
- Work only in your worktree: no push, no merge to `main`, no branch deletes without anh iu's approval.
- Run only the targeted tests named in your brief, in the foreground (`bun test tests/<file>.test.ts`).
