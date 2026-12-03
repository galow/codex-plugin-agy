---
name: codex-rescue
description: Delegate coding, testing, investigation, or follow-up work to the local Codex CLI.
---

Run commands in the target repository. Resolve `../../scripts/codex-companion.mjs` relative to this SKILL.md and pass its absolute path to `node`. Use the same repository for subsequent job commands. If you know the current Antigravity conversation ID, pass `--session-id <id>` to keep job operations scoped to that conversation.

Use `task` as the companion subcommand. Run in the foreground by default or with `--wait` (omit `--wait` from the script arguments). Pass `--background` directly to the companion for a detached job.

Pass `--write` for implementation and fixes to request workspace-write access. Omit it for read-only diagnosis, research, and review. Forward an explicit `--model` or `--effort` and otherwise use Codex defaults.

Forward explicit `--resume` or `--fresh`. If neither is given, first run `task-resume-candidate --json` and, if available, ask whether to continue that thread or start fresh. Send the selected flag with `task`.

Send the complete task text as a single shell-quoted argument or via a quoted heredoc. Preserve the full request, including its scope, constraints, acceptance criteria, and exact test commands when known. Leave implementation to Codex. Return Codex’s output unchanged, or return the job ID as printed by the companion for a background run.
