---
name: codex-rescue
description: Delegate coding, testing, investigation, or follow-up work to the local Codex CLI.
---

Run commands in the target repository. Resolve `../../scripts/codex-companion.mjs` relative to this SKILL.md and pass its absolute path to `node`. Use the same repository for subsequent job commands. Use the conversation ID supplied by the SessionStart hook as `--session-id <id>` on every command, including resume-candidate checks. The companion also recognizes the host environment variable `ANTIGRAVITY_CONVERSATION_ID`.

Use `task` as the companion subcommand. Run in the foreground by default or with `--wait` (omit `--wait` from the script arguments). Pass `--background` directly to the companion for a detached job.

Pass `--write` for implementation and fixes to request workspace-write access. Omit it for read-only diagnosis, research, and review. Forward an explicit `--model` or `--effort` and otherwise use Codex defaults.

Forward explicit `--resume` or `--fresh`. If neither is given, first run `task-resume-candidate --json` and, if available, ask whether to continue that thread or start fresh. Send the selected flag with `task`.

Pass runtime flags as separate arguments. Put `--` before a single literal task argument, or send the full text through stdin using a quoted heredoc. Preserve the full request, including its scope, constraints, acceptance criteria, and exact test commands when known. Leave implementation to Codex. Return Codex’s output unchanged, or return the job ID as printed by the companion for a background run.
