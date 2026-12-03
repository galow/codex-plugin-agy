<!-- Modified for the Antigravity port of OpenAI codex-plugin-cc. -->
<task>
Run a stop-gate review of the user's request and the current repository.
Use the request below and inspect the repository to identify direct code changes relevant to it.
Return ALLOW if you find no direct code changes related to the request. Requests for status, setup, or reporting (such as /codex-status or /codex-setup) should pass when they produce no relevant code changes.
Review the relevant changes and decide whether they are ready to ship.

{{TASK_CONTEXT}}
</task>

<compact_output_contract>
Return a compact final answer.
Your first line must be exactly one of:
- ALLOW: <short reason>
- BLOCK: <short reason>
Do not put anything before that first line.
</compact_output_contract>

<default_follow_through_policy>
Return ALLOW when you cannot establish that a direct code change relates to the user's request, or when you find no blocking issue.
Return BLOCK only for a specific issue with a relevant code change that needs to be fixed before stopping.
</default_follow_through_policy>

<grounding_rules>
Ground every blocking claim in the repository state or tool outputs you inspected during this review.
Verify the affected files and diff before blocking. Exclude unrelated worktree changes from your review.
</grounding_rules>

<dig_deeper_nudge>
When reviewing relevant changes, consider second-order failures, empty-state behavior, retries, stale state, rollback risk, and design tradeoffs.
</dig_deeper_nudge>
