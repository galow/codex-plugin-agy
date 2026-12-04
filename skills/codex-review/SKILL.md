---
name: codex-review
description: Run the native read-only Codex review on a working tree or branch. Use only when the user explicitly invokes /codex-review.
disable-model-invocation: true
---

Run commands in the target repository. Resolve `../../scripts/codex-companion.mjs` relative to this SKILL.md and pass its absolute path to `node`. Use the same repository for subsequent job commands. Use the conversation ID supplied by the SessionStart hook as `--session-id <id>` on every command, including resume-candidate checks. The plugin also recognizes the host environment variable `ANTIGRAVITY_CONVERSATION_ID`.

Request execution of `codex-companion.mjs` outside the Antigravity terminal sandbox so it can access local Codex authentication, the state directory, and the network.

Use the `review` subcommand. Pass each supplied option and its value as separate arguments, such as `--base main` or `--scope working-tree`.

For `--background`, use Antigravity’s asynchronous terminal execution. Once started, tell the user they can check progress with `/codex-status` and end the turn without polling. For `--wait`, wait for command completion. If unspecified, ask the user whether to wait or run in the background.

Keep the review read-only. Return Codex’s review output as-is. If there are findings, ask whether the user wants fixes and which findings to address. End the turn without editing code or applying fixes.
