---
name: review
description: Run the native read-only Codex review on a working tree or branch.
disable-model-invocation: true
---

Run commands in the target repository. Resolve `../../scripts/codex-companion.mjs` relative to this SKILL.md and pass its absolute path to `node`. Use the same repository for subsequent job commands.

Use the `review` subcommand. Forward `--base`, `--scope`, and other supplied flags. For `--background`, use Antigravity’s asynchronous terminal execution. For `--wait`, wait for command completion. If unspecified, ask the user whether to wait or run in the background. Return Codex output as-is when run in the foreground.
