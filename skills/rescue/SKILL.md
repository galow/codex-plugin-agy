---
name: rescue
description: Delegate coding, testing, investigation, or follow-up work to the local Codex CLI.
---

Run commands in the target repository. Resolve `../../scripts/codex-companion.mjs` relative to this SKILL.md and pass its absolute path to `node`. Use the same repository for subsequent job commands.

Use `task` as the companion subcommand. Run in the foreground by default or with `--wait` (omit `--wait` from the script arguments). Pass `--background` directly to the companion for a detached job.

Pass `--write` for implementation and fixes. Omit it for diagnosis, research, and review requests without edits. Forward an explicit `--model` or `--effort` and otherwise use Codex defaults.

Forward explicit `--resume` or `--fresh`. If neither is given, first run `task-resume-candidate --json` and, if available, ask whether to continue that thread or start fresh. Send the selected flag with `task`.

Send the complete task text as a single shell-quoted argument or via a quoted heredoc. For implementation, include acceptance criteria and the exact test command when known. Return the final output as provided by the companion, or the job ID for a background run.
