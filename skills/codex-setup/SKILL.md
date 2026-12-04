---
name: codex-setup
description: Check the local Codex CLI and its authentication from Antigravity.
---

Run commands in the target repository. Resolve `../../scripts/codex-companion.mjs` relative to this SKILL.md and pass its absolute path to `node`. Use the same repository for subsequent job commands. Use the conversation ID supplied by the SessionStart hook as `--session-id <id>` on every command, including resume-candidate checks. The plugin also recognizes the host environment variable `ANTIGRAVITY_CONVERSATION_ID`.

Request execution of `codex-companion.mjs` outside the Antigravity terminal sandbox so it can access local Codex authentication, the state directory, and the network.

Run `setup --json`. If the CLI is missing, ask before installing it. If unauthenticated, report the plugin’s guidance to run `codex login`. Forward `--enable-review-gate` or `--disable-review-gate` when explicitly requested. The gate is off by default.
