---
name: result
description: Read the stored final output for a Codex job in the current repository.
disable-model-invocation: true
---

Run commands in the target repository. Resolve `../../scripts/codex-companion.mjs` relative to this SKILL.md and pass its absolute path to `node`. Use the same repository for subsequent job commands.

Run `result` with the supplied job ID, if any. Return the complete result, including the Codex session ID and any error.
