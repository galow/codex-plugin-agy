---
name: codex-adversarial-review
description: Ask Codex to challenge a change’s design, assumptions, and tradeoffs in a read-only review. Use only when the user explicitly invokes /codex-adversarial-review.
disable-model-invocation: true
---

Run commands in the target repository. Resolve `../../scripts/codex-companion.mjs` relative to this SKILL.md and pass its absolute path to `node`. Use the same repository for subsequent job commands. Use the conversation ID supplied by the SessionStart hook as `--session-id <id>` on every command, including resume-candidate checks. The plugin also recognizes the host environment variable `ANTIGRAVITY_CONVERSATION_ID`.

Request execution of `codex-companion.mjs` outside the Antigravity terminal sandbox so it can access local Codex authentication, the state directory, and the network.

Use `adversarial-review`. Pass each option and its value as separate arguments. If the user supplies focus text, append `--` followed by the full focus text as one shell-quoted argument.

```sh
node "$companion" adversarial-review --session-id "$session_id" --base main -- 'Check the retry behavior.'
```

For `--background`, use Antigravity’s asynchronous terminal execution. Once started, tell the user they can check progress with `/codex-status` and end the turn without polling. For `--wait`, wait for command completion. Honor either explicit mode without asking.

When neither mode is specified, estimate the scope before asking once. For working-tree or auto scope, run `git status --short --untracked-files=all` and check both `git diff --shortstat --cached` and `git diff --shortstat`. Count untracked files even if the diff is empty. For a branch or explicit base, including auto scope with a clean working tree, check `git diff --shortstat "<base>...HEAD"` with the resolved base. If the scope is uncertain, proceed with the review. Offer waiting and background execution, putting the recommendation first. Recommend waiting only for clearly small changes to one or two files. Otherwise recommend background execution.

Keep the review read-only. Return Codex’s review output as-is. If there are findings, ask whether the user wants fixes and which findings to address. End the turn without editing code or applying fixes.
