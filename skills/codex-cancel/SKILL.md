---
name: codex-cancel
description: Cancel an active Codex background job in the current repository. Use only when the user explicitly invokes /codex-cancel.
disable-model-invocation: true
---

Run commands in the target repository. Resolve `../../scripts/codex-companion.mjs` relative to this SKILL.md and pass its absolute path to `node`. Use the same repository for subsequent job commands. Use the conversation ID supplied by the SessionStart hook as `--session-id <id>` on every command, including resume-candidate checks. The plugin also recognizes the host environment variable `ANTIGRAVITY_CONVERSATION_ID`.

Request execution of `codex-companion.mjs` outside the Antigravity terminal sandbox so it can access local Codex authentication, the state directory, and the network.

Run `cancel` with the supplied job ID, if any. Return the cancellation output.

Only pass `--all-sessions` when the user explicitly requests cross-session access and supplies one full job ID. Never retry a failed lookup with broader access automatically.
