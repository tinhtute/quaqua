export const SEEDS: readonly (readonly [string, string])[] = [
  ["memory/rules.md", "# CoS rules (always loaded)\n" +
    "\n" +
    "Durable lessons from anh iu. One rule per bullet: rule — why (date).\n" +
    "Pane layout, herdr mechanics and the watchdog live in the `herdr-orchestration` skill.\n" +
    "\n" +
    "<!-- Add rules here. Cap: 2200 chars. Over cap, merge\n" +
    "     or drop the oldest entry first — never raise the cap.\n" +
    "     A temporary rule ends with `[expires: YYYY-MM-DD]`. -->\n" +
    "\n" +
    "- Advisor workers (suhuynh) only advise, never edit code; their findings go to a build worker (2026-09-30).\n" +
    "- Clean up each worker (pane + worktree) right after its run is verified and its tests pass; keep the branch — branch delete/push/merge need approval (2026-10-05).\n" +
    "- Ownership — orchestrators work only in their own repo; this workspace is CoS-only. Check `git worktree list` before spawning; one file, one branch (2026-10-01).\n" +
    "- Gardener — a bug class found twice becomes a `rules/<slug>/` rule or test; a workaround used twice becomes a script (2026-10-06).\n" +
    "- Context pointers — prompts point to spec §, rules, runs, commits; never restate them. Keep verification output short (`| tail -3`).\n" +
    "- Paths in committed files: `~/` or repo-relative, never `/home/<user>/` (2026-10-08).\n"],
  ["projects/INDEX.md", "# Projects\n" +
    "\n" +
    "| slug | repo | owner | status | one-line goal |\n" +
    "|------|------|-------|--------|---------------|\n" +
    "| _example_ | ~/code/example | cos | idle | copy `_template.md` to add a project |\n"],
  ["projects/_template.md", "# <project name>\n" +
    "\n" +
    "repo: ~/code/<repo>\n" +
    "test: <command>\n" +
    "\n" +
    "## Vision\n" +
    "<why this exists, what done looks like>\n" +
    "\n" +
    "## Now\n" +
    "- [ ] <next task>\n" +
    "\n" +
    "## Decisions\n" +
    "- <date> <decision + why>\n"],
  ["USER.md", "# <Owner name>\n" +
    "\n" +
    "- Role, stack, languages.\n" +
    "- Communication preferences (e.g. direct, verdict first, verify before reporting).\n" +
    "- Project roots; exact paths live in `projects/INDEX.md`.\n" +
    "- Git authority (e.g. commit on branch OK; push/PR/merge → ask).\n" +
    "- Dislikes (e.g. extra sections, bloated files, changing worker model/effort).\n"],
];
