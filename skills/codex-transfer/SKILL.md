---
name: codex-transfer
description: Copy the current Antigravity conversation's user and assistant text into a new resumable Codex thread. Use when the user requests a session transfer.
disable-model-invocation: true
---

Run in the target repository. Resolve `../../scripts/codex-companion.mjs` relative to this SKILL.md and pass its absolute path to Node. Run the `transfer` subcommand with the current conversation ID in `--session-id` when available. The companion also reads the host conversation ID from the environment. Forward an explicit `--source <transcript.jsonl>` if supplied. Return the Codex thread ID and the printed resume command.
