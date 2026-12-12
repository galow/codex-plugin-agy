---
name: codex-result
description: Read the stored final output for a Codex job in the current repository. Use only when the user explicitly invokes /codex-result.
disable-model-invocation: true
---

Run commands in the target repository. Resolve `../../scripts/codex-companion.mjs` relative to this SKILL.md and pass its absolute path to `node`. Use the same repository for subsequent job commands. Use the conversation ID supplied by the SessionStart hook as `--session-id <id>` on every command, including resume-candidate checks. The plugin also recognizes the host environment variable `ANTIGRAVITY_CONVERSATION_ID`.

Request execution of `codex-companion.mjs` outside the Antigravity terminal sandbox so it can access local Codex authentication, the state directory, and the network.

Run `result` with the supplied job ID, if any. Return the full output verbatim. Preserve job and thread IDs, status, verdict, findings, file paths, line numbers, artifacts, errors, and follow-up commands. Keep the original severity order, evidence, uncertainties, open questions and verification results. If retrieval fails, relay the error and any actionable stderr. Retrieving a review ends with presenting its findings. Apply fixes only on an explicit request.

Only pass `--all-sessions` when the user explicitly requests cross-session access and supplies one full job ID. Never retry a failed lookup with broader access automatically.
