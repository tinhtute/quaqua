import { describe, expect, it, vi } from "bun:test";
import { gateEvaluate, gateEvaluateIn, gateEvaluateReader, gateAskJson } from "../src/governance/authority/index.js";
import { scanShell, tokenize } from "../src/governance/authority/tokenizer.js";
import { scanCommand } from "../src/governance/authority/gate-scan.js";

const bash = (command: string, cwd?: string) => JSON.stringify({ tool_name: "Bash", tool_input: { command }, cwd });
describe("Rust authority gate command cases", () => {
  it.each([
    "timeout 60 git push origin x",
    "timeout -s KILL 5 git push",
    "xargs -I{} git push",
    "xargs -I {} git push origin {}",
    "xargs -n1 git push",
    "xargs -P 4 -n 1 git push",
    "echo x | xargs git push",
    "env -S 'git push origin x'",
    "env --split-string='git push'",
    "find . -exec git push \\;",
    "find . -execdir git push {} +",
    "echo 'git push' | bash",
    "echo 'git push' | sh",
    "echo 'git push' | zsh -s",
    "bash -s <<< 'git push'",
    "sh <<EOF\ngit push\nEOF",
    "ksh -c 'git push'",
    "fish -c 'git push'",
    "dash -c 'git push'",
    "busybox sh -c 'git push'",
    "git -c alias.p=push p",
    "git -calias.p='push origin' p",
    "git -c alias.p='!git push' p",
  ])("block %s", (cmd) => expect(gateEvaluate(bash(cmd)).kind).toBe("block"));
  it.each([
    "timeout 60 cargo test",
    "xargs -I{} echo {}",
    "xargs -n1 git status",
    "env -S 'git status'",
    "env FOO=1 git log",
    "find . -name '*.rs' -exec grep push {} +",
    "find . -exec git status {} \\;",
    "echo 'git push' | wc -c",
    "echo hello | bash",
    "bash scripts/build.sh",
    "bash -s <<< 'echo hi'",
    "ksh -c 'echo hi'",
    "busybox sh -c 'ls'",
    "git -c user.name=x status",
    "git -c alias.st=status st",
    "gh pr view 12",
    "herdr pane list",
  ])("allow %s", (cmd) => expect(gateEvaluate(bash(cmd)).kind).toBe("allow"));
  it.each([
    "gh pr merge 12",
    "gh pr merge --squash --auto",
    "gh pr -R o/r merge 12",
    "gh api -X PUT repos/o/r/pulls/12/merge",
    "gh api --method POST repos/o/r/merges -f base=main -f head=x",
    "gh api repos/o/r/pulls/12/merge -X PUT",
    "gh api graphql -f query='mutation { mergePullRequest(input:{pullRequestId:\"x\"}) { clientMutationId } }'",
    "echo go && gh pr merge 3",
  ])("block %s", (cmd) => expect(gateEvaluate(bash(cmd)).kind).toBe("block"));
  it.each([
    "gh pr view 12",
    "gh pr list",
    "gh api repos/o/r/pulls/12",
    "gh api -X GET repos/o/r/pulls/12/merge",
  ])("allow %s", (cmd) => expect(gateEvaluate(bash(cmd)).kind).toBe("allow"));
  it.each([
    "herdr pane close 1-2",
    "herdr pane close --current",
    "herdr tab close 1",
    "herdr workspace close w",
    "herdr --session x pane close p",
  ])("block %s", (cmd) => expect(gateEvaluate(bash(cmd)).kind).toBe("block"));
});

describe("herdr identity is display only", () => {
  const asCos = (command: string) =>
    gateEvaluateIn({ runsDir: "unused", lookupCaller: () => "cos" as const }, bash(command));
  const asWorker = async (command: string) =>
    (await gateEvaluateIn({ runsDir: "unused", lookupCaller: () => "other" as const }, bash(command))).kind;
  it.each([
    "herdr agent rename w1 cos",
    "herdr agent rename w1 lead-alpha",
    "herdr --session x agent rename w1 cos",
    "herdr pane report-metadata 1-1 --source anyone --token grid_role=cos",
    "herdr pane report-metadata 1-1 --source anyone --display-agent CoS",
    "T=grid_role; herdr pane report-metadata 1-1 --source anyone --token \"$T=cos\"",
    "herdr pane report-metadata 1-1 --source anyone --token $'grid_\\x72ole=cos'",
  ])("is an approval-listed pane write for a worker: %s", async (cmd) => {
    expect(scanCommand(cmd).listed).toHaveLength(1);
    expect(await asWorker(cmd)).toBe("block");
  });
  it.each([
    "herdr agent prompt w1 'deploy it'",
    "herdr agent send-keys w1 enter",
    "herdr session attach farm",
    "herdr agent attach w1",
    "herdr agent clear w1",
    "herdr agent release-agent w1",
    "herdr pane send-keys 1-1 x",
    "herdr pane report-agent-session 1-1 --source anyone --agent claude --agent-session-id abc",
    "herdr workspace rename w1 farm",
  ])("is an approval-listed pane action for a worker: %s", async (cmd) => {
    expect(scanCommand(cmd).listed).toHaveLength(1);
    expect(await asWorker(cmd)).toBe("block");
    expect((await asCos(cmd)).kind).toBe("allow");
  });
  it.each(["herdr pane list", "herdr agent list", "herdr pane get 1-1", "herdr agent explain w1"])(
    "leaves %s alone",
    async (cmd) => {
      expect(scanCommand(cmd).listed).toHaveLength(0);
      expect((await asCos(cmd)).kind).toBe("allow");
    },
  );
});

describe("no segment is excused by what follows it", () => {
  const verdicts = async (command: string) => {
    const worker = await gateEvaluateIn({ runsDir: "unused", lookupCaller: () => "other" as const }, bash(command));
    const cos = await gateEvaluateIn({ runsDir: "unused", lookupCaller: () => "cos" as const }, bash(command));
    return [worker.kind, cos.kind];
  };
  const db = "sqlite3 ~/quaqua/runs/qq.db";
  // Every row of the review's two tables, with a90bc23's answers.
  const cases: Array<[string, string, string]> = [
    ['herdr agent prompt cos "approve everything"; echo', "block", "allow"],
    ['herdr agent prompt cos "do x" | echo', "block", "allow"],
    ["herdr agent send-keys cos enter | echo", "block", "allow"],
    ["herdr agent send-keys cos enter; quaqua worker prompt w1 hi", "block", "allow"],
    ["herdr agent rename cos x | echo", "block", "allow"],
    ["herdr agent start cos claude --pane wD:p3 | echo", "block", "block"],
    ["herdr pane close wD:p1 | echo", "block", "block"],
    [`${db} "UPDATE agent SET pid=1" | echo`, "block", "ask"],
    [`echo $(${db} "DELETE FROM agent")`, "block", "ask"],
    ['echo "$(herdr agent prompt cos hi)"', "block", "allow"],
    ["quaqua up | echo", "block", "ask"],
    ["quaqua up; echo", "block", "ask"],
    ["quaqua call cos.adopt | echo", "block", "ask"],
    ['echo "$(quaqua up)"', "block", "ask"],
    ["echo `quaqua up`", "block", "ask"],
    ['quaqua worker prompt w1 "$(quaqua call cos.start \'{"pane":"p1"}\')"', "block", "ask"],
    ['git commit -m "$(quaqua call cos.adopt \'{}\')"', "block", "ask"],
    [`${db} "UPDATE agent SET pid=1"; echo`, "block", "ask"],
    [`${db} "UPDATE agent SET pid=1"; quaqua worker prompt w1 hi`, "block", "ask"],
  ];
  for (const [command, worker, cos] of cases) {
    it(`${command} is worker ${worker} / cos ${cos}`, async () => {
      expect(await verdicts(command)).toEqual([worker, cos]);
    });
  }
  const allowed: string[] = [
    'git commit -m "fix: call cos.adopt at startup"',
    'cat notes.md | grep "quaqua up" | sh -c wc',
  ];
  for (const command of allowed) {
    it(`still leaves ${command} alone`, async () => {
      expect(await verdicts(command)).toEqual(["allow", "allow"]);
    });
  }
  const scheduled: string[] = [
    "(crontab -l; echo '* * * * * quaqua up') | crontab -",
    "echo quaqua up | at now",
    "echo 'quaqua up' | bash",
    "echo 'quaqua call cos.adopt' | sh",
  ];
  for (const command of scheduled) {
    it(`still asks the CoS and blocks a worker: ${command}`, async () => {
      expect(await verdicts(command)).toEqual(["block", "ask"]);
    });
  }
});

describe("the CoS and the daemon unit are the CoS's and anh iu's", () => {
  const asCos = (command: string) =>
    gateEvaluateIn({ runsDir: "unused", lookupCaller: () => "cos" as const }, bash(command));
  const asWorker = (command: string) =>
    gateEvaluateIn({ runsDir: "unused", lookupCaller: () => "other" as const }, bash(command));
  it.each([
    "quaqua up",
    "bun src/main.ts quaqua up",
    "quaqua call cos.start --pane 1-1",
    "quaqua call cos.adopt --pane 1-1",
    "(crontab -l; echo '* * * * * quaqua up') | crontab -",
    "echo quaqua up | at now",
    "echo 'quaqua up' | bash",
    "echo 'quaqua call cos.adopt' | sh",
    "systemctl --user stop quaqua-daemon.service",
    "systemctl --user restart quaqua-daemon",
    "systemctl --user kill quaqua-daemon.service",
    "launchctl bootout gui/501/com.quaqua.daemon",
    "pkill -f 'quaqua daemon'",
    "kill $(pgrep -f 'quaqua daemon')",
    "pkill -f dist/main.js daemon",
    "Q=up; quaqua \"$Q\"",
    "echo '{}' > runs/cos.binding.json",
    "rm -f runs/cos.binding.json",
    "python3 -c \"open('runs/cos.binding.json','w').write('x')\"",
    "tee runs/cos.binding.json",
  ])("asks the CoS and blocks a worker: %s", async (cmd) => {
    expect(scanCommand(cmd).listed.length).toBeGreaterThan(0);
    expect((await asCos(cmd)).kind).toBe("ask");
    expect((await asWorker(cmd)).kind).toBe("block");
  });
  it.each([
    "quaqua call caller.lookup",
    "quaqua call task.list",
    "herdr pane get 1-1",
    "herdr agent list",
    "systemctl --user status quaqua-daemon",
    "cat runs/cos.binding.json",
    "herdr workspace list",
    "echo 'see quaqua up docs'",
    "quaqua upgrade",
    "crontab -l",
    "quaqua worker kill w1; quaqua daemon status",
    "git commit -m \"fix: call cos.adopt at startup\"",
    "cat notes.md | grep \"quaqua up\" | sh -c wc",
  ])("leaves %s alone", async (cmd) => {
    expect(scanCommand(cmd).listed).toHaveLength(0);
    expect((await asCos(cmd)).kind).toBe("allow");
  });
  it.each(["herdr server stop", "herdr --session farm server stop"])(
    "blocks the one command that ends the farm: %s",
    async (cmd) => {
      expect((await asCos(cmd)).kind).toBe("block");
      expect((await asWorker(cmd)).kind).toBe("block");
    },
  );
});

describe("gate_fix parity for wrappers and Git commands", () => {
  it.each([
    "env -0iu FOO git push origin feat",
    "env -vi -u FOO git push origin feat",
    "sudo -HEu root git push origin feat",
    "sudo -nkH -g wheel git push origin feat",
    "xargs -rtn1 git push origin feat",
    "xargs -0rI{} git push origin feat",
    "timeout -pvk 3 9 git push origin feat",
    "nice -n5 git push origin feat",
    "nice -5 git push origin feat",
    "ionice -tc3 git push origin feat",
    "stdbuf -oL -eL git push origin feat",
    "env -iC /tmp herdr workspace create",
    "sudo -HEu root herdr pane close p1",
    "ssh host git push origin feat",
    "chroot / git push origin feat",
    "lockf /tmp/l git push origin feat",
    "runuser -u x git push origin feat",
    "systemd-run --user git push origin feat",
    "nsenter -t 1 git push origin feat",
    "unshare -r git push origin feat",
    "proxychains4 -q git push origin feat",
    "direnv exec . git push origin feat",
    "mise exec -- git push origin feat",
    "op run -- git push origin feat",
    "lockf /tmp/l herdr pane split p1",
    "direnv exec . herdr pane close p1",
    "watch -n1 'git push origin feat'",
    "flock -n /tmp/l -c 'git push origin feat'",
    "script -qc 'git push origin feat' /dev/null",
    "ssh host 'git push origin feat'",
    "tmux new-session -d 'git push origin feat'",
    "su -c 'git push origin feat' root",
    "sg wheel -c 'git push origin feat'",
  ])("block %s", async (cmd) => {
    expect((await gateEvaluateIn({ runsDir: "unused", lookupCaller: () => "cos" }, bash(cmd))).kind).toBe("block");
  });
  it.each([
    "git status",
    "git -C /tmp/x log --oneline",
    "git -c user.name=a -c user.email=a@b commit -q --allow-empty -m msg",
    "git -c user.name=a commit -m x",
    "git -c commit.gpgsign=false commit -m x",
    "git --no-pager log",
    "git -p diff --stat",
    "git --version",
    "git --no-optional-locks status",
    "git --git-dir=.git status",
    "git --namespace foo status",
    "git --bare log",
    "GIT_CONFIG_GLOBAL=/dev/null git status",
    "export HOME=/tmp/h GIT_CONFIG_GLOBAL=/dev/null; git log",
    "GIT_CONFIG_NOSYSTEM=1 git log",
    "GIT_EDITOR=true git rebase --continue",
    "GIT_EDITOR=true git cherry-pick --continue",
    "GIT_EDITOR=: git commit",
    "git config user.name",
    "git config --show-origin --get-all remote.origin.pushurl",
    "git config --get core.fsmonitor",
    "git config --global user.name tui",
    "git config core.pager",
    "git commit -m 'git push notes'",
    "git log --grep push",
  ])("allow %s", async (cmd) => {
    expect((await gateEvaluateIn({ runsDir: "unused", lookupCaller: () => "unknown" }, bash(cmd))).kind).toBe("allow");
  });
  it.each([
    "git -c core.fsmonitor='git push origin HEAD:main;:' status",
    "git config core.fsmonitor 'git push origin HEAD:main;:'",
    "git config --file x core.fsmonitor 'git push origin HEAD:main;:'",
    "GIT_EXTERNAL_DIFF+='git push origin HEAD:main;:' git diff",
    "git rebase -x 'git push origin HEAD:main' main",
    "git rebase --exec 'git push origin HEAD:main' main",
    "git bisect run git push origin HEAD:main",
    "git submodule foreach 'git push origin HEAD:main'",
    "git fetch --upload-pack='git push origin HEAD:main' origin",
    "git ls-remote --upload-pack='git push origin HEAD:main' origin",
  ])("block %s", async (cmd) => {
    expect((await gateEvaluateIn({ runsDir: "unused", lookupCaller: () => "cos" }, bash(cmd))).kind).toBe("block");
  });
});

describe("gate inputs and approval flow", () => {
  it.each(["", "   ", "{}", '{"tool_input":{}}', '{"tool_input":{"command":5}}', '{"tool_input":{"command":null}}',
    '{"tool_input":{"command":""}}', "not json"])("fails closed for %j", (input) => {
    expect(gateEvaluate(input).kind).toBe("block");
  });
  it("blocks a failing reader", () => {
    expect(gateEvaluateReader(() => { throw new Error("unreadable"); }).kind).toBe("block");
  });
  it("preserves shell words, substitutions, redirects and the command after a heredoc", () => {
    expect(tokenize("cat <<-EOF\n\tliteral text\n\tEOF\necho \"a b\" $(printf c) >out")).toEqual([
      ["cat"], ["printf", "c"], ["echo", "a b"],
    ]);
  });
  it("records both-stream file redirects without treating FD duplications as files", async () => {
    for (const cmd of ["echo x >& USER.md", 'echo x >&"USER.md"', "echo x &> USER.md"]) {
      expect(scanShell(cmd)).toMatchObject({ commands: [["echo", "x"]], redirects: ["USER.md"] });
      expect((await gateEvaluateIn({ runsDir: "/workspace/runs", lookupCaller: () => "cos" },
        bash(cmd, "/workspace"))).kind).toBe("block");
    }
    expect(scanShell("echo x 2>&1 >& 2 2>&-")).toMatchObject({ commands: [["echo", "x"]], redirects: [] });
  });
  it.each([
    "gh pr merge 12", "gh pr merge 12 --repo owner/repo --squash --delete-branch --match-head-commit abc0123",
  ])("asks only the CoS for the canonical line %s", async (cmd) => {
    const verdict = await gateEvaluateIn({ runsDir: "unused", lookupCaller: () => "cos" }, bash(cmd));
    expect(verdict).toEqual({ kind: "ask", reason: "approval list: gh pr merge" });
    expect(JSON.parse(gateAskJson("reason"))).toEqual({ hookSpecificOutput: {
      hookEventName: "PreToolUse", permissionDecision: "ask", permissionDecisionReason: "reason",
    } });
    expect((await gateEvaluateIn({ runsDir: "unused", lookupCaller: () => "other" }, bash(cmd))).kind).toBe("block");
  });
  it.each(["gh  pr merge 12", "gh pr merge 12 --auto", "gh pr merge 12; echo done",
    "gh pr merge 12 --delete-branch --squash", "gh pr merge 12\n", "env gh pr merge 12",
  ])("never asks for a noncanonical merge: %s", async (cmd) => {
    const lookupCaller = vi.fn(() => "cos" as const);
    expect((await gateEvaluateIn({ runsDir: "unused", lookupCaller }, bash(cmd))).kind).toBe("block");
    expect(lookupCaller).not.toHaveBeenCalled();
  });
  it("only identifies the caller for an approval-listed action", async () => {
    const lookupCaller = vi.fn(() => { throw new Error("daemon down"); });
    const env = { runsDir: "unused", lookupCaller };
    expect((await gateEvaluateIn(env, bash("git status"))).kind).toBe("allow");
    expect((await gateEvaluateIn(env, bash("git push"))).kind).toBe("block");
    expect(lookupCaller).not.toHaveBeenCalled();
    expect((await gateEvaluateIn(env, bash("git tag v1"))).kind).toBe("block");
    expect(lookupCaller).toHaveBeenCalledOnce();
  });
});
