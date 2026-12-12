---
name: codex-rescue
description: Delegate coding, testing, investigation, or follow-up work to the local Codex CLI.
---

Run commands in the target repository. Resolve `../../scripts/codex-companion.mjs` relative to this SKILL.md and pass its absolute path to `node`. Use the same repository for subsequent job commands. Use the conversation ID supplied by the SessionStart hook as `--session-id <id>` on every command, including resume-candidate checks. The plugin also recognizes the host environment variable `ANTIGRAVITY_CONVERSATION_ID`.

Request execution of `codex-companion.mjs` outside the Antigravity terminal sandbox so it can access local Codex authentication, the state directory, and the network.

Use the `task` subcommand. Run in the foreground by default or with `--wait` (omit `--wait` from the script arguments). Pass `--background` directly to the script for a detached job.

Pass `--write` for implementation and fixes to request workspace-write access. Omit it for read-only diagnosis, research, and review. Forward an explicit `--model` or `--effort` and otherwise use Codex defaults.

If the request is empty, ask what to investigate or fix unless the user explicitly requests continuation. Forward explicit `--resume` or `--fresh`. If neither is given, first run `task-resume-candidate --json` and, if available, ask whether to continue that thread or start fresh. Recommend continuing for clear follow-ups and starting fresh for independent work. Send the selected flag with `task`. If no candidate exists, proceed without asking.

Pass runtime flags as separate arguments. Put `--` before a single literal task argument, or send the full text through stdin using a quoted heredoc. Preserve the full request, including its scope, constraints, acceptance criteria, and exact test commands when known. Include relevant file paths, expected behavior, known failures, and what must remain unchanged when supplied. Separate observed facts from assumptions. Leave implementation to Codex. Return Codex’s output unchanged, or return the job ID printed by the script for a background run.

For a missing CLI or login, direct the user to /codex-setup. If Codex fails to start or the task fails, report the error and stop. Do not take over implementation in Antigravity or invent a substitute result.
