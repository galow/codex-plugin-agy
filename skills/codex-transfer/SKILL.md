---
name: codex-transfer
description: Transfer the current Antigravity conversation into a resumable Codex thread with visible turn history.
disable-model-invocation: true
---

Run in the target repository. Resolve `../../scripts/codex-companion.mjs` relative to this skill and pass its absolute path to `node` with the `transfer` subcommand. Request execution outside the Antigravity terminal sandbox so Codex can write the imported thread to its session store.

Pass the current conversation ID from the SessionStart hook as `--session-id <id>` when available. For `--source`, use the transcript path explicitly supplied by the user, or use the current transcript path from the hook. If neither path is available, omit `--source` to look up the transcript by session ID. Pass each option and value as a separate argument and quote paths for the shell.

Return the command output to the user, including the Codex session ID and the `codex resume <id>` command.
