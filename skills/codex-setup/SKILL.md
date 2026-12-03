---
name: codex-setup
description: Check the local Codex CLI and its authentication from Antigravity.
---

Run commands in the target repository. Resolve `../../scripts/codex-companion.mjs` relative to this SKILL.md and pass its absolute path to `node`. Use the same repository for subsequent job commands. If you know the current Antigravity conversation ID, pass `--session-id <id>` to keep job operations scoped to that conversation.

Run `setup --json`. If the CLI is missing, ask before installing it. If unauthenticated, report the companion’s guidance to run `codex login`. Forward `--enable-review-gate` or `--disable-review-gate` when explicitly requested. The gate is off by default.
