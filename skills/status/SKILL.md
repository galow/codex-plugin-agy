---
name: status
description: Show active and recent Codex jobs for the current repository.
disable-model-invocation: true
---

Run commands in the target repository. Resolve `../../scripts/codex-companion.mjs` relative to this SKILL.md and pass its absolute path to `node`. Use the same repository for subsequent job commands.

Run `status` with the supplied job ID, if any. Preserve `--all`, `--wait`, and `--timeout-ms` when supplied. Return the status and job IDs.
