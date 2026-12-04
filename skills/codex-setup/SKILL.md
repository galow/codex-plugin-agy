---
name: codex-setup
description: Check the local Codex CLI and its authentication from Antigravity.
---

Run commands in the target repository. Resolve `../../scripts/codex-companion.mjs` relative to this SKILL.md and pass its absolute path to `node`. Use the same repository for subsequent job commands. Use the conversation ID supplied by the SessionStart hook as `--session-id <id>` on every command, including resume-candidate checks. The plugin also recognizes the host environment variable `ANTIGRAVITY_CONVERSATION_ID`.

Request execution of `codex-companion.mjs` outside the Antigravity terminal sandbox so it can access local Codex authentication, the state directory, and the network.

Run `setup --json`. Forward `--enable-review-gate` or `--disable-review-gate` when explicitly requested. The gate is off by default.

If the report says Codex is missing and npm is available, ask whether to install Codex now. With the user's approval, run `npm install -g @openai/codex` outside the terminal sandbox. When installation succeeds, rerun the same setup command and report its result. If installation fails, report the error. If the user declines or npm is unavailable, report the original setup guidance.

If Codex is installed and the report calls for login, relay the guidance to run `codex login`.
