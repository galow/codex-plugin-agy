---
name: codex-adversarial-review
description: Ask Codex to challenge a change’s design, assumptions, and tradeoffs in a read-only review. Use only when the user explicitly invokes /codex-adversarial-review.
disable-model-invocation: true
---

Run commands in the target repository. Resolve `../../scripts/codex-companion.mjs` relative to this SKILL.md and pass its absolute path to `node`. Use the same repository for subsequent job commands. If you know the current Antigravity conversation ID, pass `--session-id <id>` to keep job operations scoped to that conversation.

Use `adversarial-review`. Forward review options and the user’s focus text as a shell-quoted argument. For `--background`, use Antigravity’s asynchronous terminal execution. For `--wait`, wait for command completion. If unspecified, ask the user whether to wait or run in the background. Return Codex output as-is when run in the foreground.
