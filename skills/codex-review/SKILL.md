---
name: codex-review
description: Run the native read-only Codex review on a working tree or branch. Use only when the user explicitly invokes /codex-review.
disable-model-invocation: true
---

Run commands in the target repository. Resolve `../../scripts/codex-companion.mjs` relative to this SKILL.md and pass its absolute path to `node`. Use the same repository for subsequent job commands. Use the conversation ID supplied by the SessionStart hook as `--session-id <id>` on every command, including resume-candidate checks. The plugin also recognizes the host environment variable `ANTIGRAVITY_CONVERSATION_ID`.

Use the `review` subcommand. Pass each supplied option and its value as separate arguments, such as `--base main` or `--scope working-tree`. For `--background`, use Antigravity’s asynchronous terminal execution. For `--wait`, wait for command completion. If unspecified, ask the user whether to wait or run in the background. Return Codex output as-is when run in the foreground.
