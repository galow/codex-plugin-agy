---
name: codex-cancel
description: Cancel an active Codex background job in the current repository. Use only when the user explicitly invokes /codex-cancel.
disable-model-invocation: true
---

Run commands in the target repository. Resolve `../../scripts/codex-companion.mjs` relative to this SKILL.md and pass its absolute path to `node`. Use the same repository for subsequent job commands. If you know the current Antigravity conversation ID, pass `--session-id <id>` to keep job operations scoped to that conversation.

Run `cancel` with the supplied job ID, if any. Return the cancellation output.
