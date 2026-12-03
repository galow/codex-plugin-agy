---
name: codex-status
description: Show active and recent Codex jobs for the current repository. Use only when the user explicitly invokes /codex-status.
disable-model-invocation: true
---

Run commands in the target repository. Resolve `../../scripts/codex-companion.mjs` relative to this SKILL.md and pass its absolute path to `node`. Use the same repository for subsequent job commands. If you know the current Antigravity conversation ID, pass `--session-id <id>` to keep job operations scoped to that conversation.

Run `status` with the supplied job ID, if any. Preserve `--all`, `--wait`, and `--timeout-ms` when supplied. Return the status and job IDs.
