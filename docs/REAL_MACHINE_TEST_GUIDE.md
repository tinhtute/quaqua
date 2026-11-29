# Real-machine verification

## Wave 2 T7: harness drivers, run capture, transcripts, and up

These manual checks require the Wave 3 CLI wiring, Node.js 24, and a disposable
Quaqua workspace. Do not point the checks at an existing farm or reuse its
`runs/` directory. Install Herdr and the harnesses you intend to test; for
service startup use a Linux machine with a user systemd session or a macOS
machine with a user launchd session.

1. From `ts/`, run `npm ci` and `npm run build`. Use the built TypeScript
   CLI (`node /absolute/path/to/quaqua/ts/dist/main.js` in place of `quaqua`)
   from the disposable workspace. Initialize it and configure
   `roles.cos.harness`, `roles.cos.model`, `roles.cos.effort`, and a short
   `notify.daemon_start_sec` as appropriate.
2. Run `quaqua up` outside Herdr. Verify that it starts or finds the named
   farm session, uses a non-worker pane, focuses it, and attaches only from a
   terminal outside Herdr. Repeat inside Herdr and verify it focuses without
   attaching or starting a second CoS. Check `runs/herdr-server.log` on a fresh
   session. With a stopped daemon, verify that declining installation exits 69,
   and that an authorized install/start converges. A ping refusal (77) must not
   start a second daemon; `up` warns and continues.
3. With a recorded Claude or Pi CoS session, exit that agent and run `up`
   again. Verify that it resumes the same session; if the session no longer
   exists, verify the warning and one fresh start. On a fresh Claude folder,
   check that the trust dialog is handled before the pane is reused.
4. Run and finish a Claude worker and a Pi worker. Check `quaqua run list
   --project <slug>` and `quaqua run show <workflow|id>` for the transcript,
   paired tool results, artifacts, and tokens. Pi cost should reflect reported
   usage; Claude cost should say `unknown`. Repeat capture and verify no
   duplicates. Verify the native hooks are ignored by Git and fail closed
   when the gate rejects an operation.
5. In a disposable Claude session with a real JSONL transcript, run
   `quaqua transcripts tail --session <id-or-jsonl-path> --last 2`.
   Verify that only the last two main-conversation user prompts appear,
   not tool results, subagent entries or harness notifications. Do not
   upload private transcripts as verification evidence.
