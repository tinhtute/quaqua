const READ_ONLY_TOOLS = [
  "Read", "Grep", "Glob", "Bash(git log:*)", "Bash(git diff:*)", "Bash(git show:*)", "Bash(git status:*)",
  "Bash(git rev-parse:*)", "Bash(git rev-list:*)", "Bash(git branch --list:*)", "Bash(git worktree list:*)",
  "Bash(git ls-files:*)", "Bash(git cat-file:*)", "Bash(herdr status:*)", "Bash(herdr agent list:*)",
  "Bash(herdr agent get:*)", "Bash(herdr agent read:*)", "Bash(herdr pane list:*)", "Bash(herdr pane get:*)",
  "Bash(herdr pane read:*)", "Bash(herdr tab list:*)", "Bash(herdr workspace list:*)", "Bash(sqlite3 -safe -readonly:*)",
].join(",");

export function headlessCommand(kind: string, launchArgs: readonly string[], prompt: string) {
  if (kind !== "claude") return null;
  return {
    program: kind,
    args: ["-p", ...launchArgs, "--permission-mode", "dontAsk", "--setting-sources", "", "--allowedTools",
      READ_ONLY_TOOLS, "--disallowedTools", "Bash(git *--output*)", "--", prompt],
  };
}
