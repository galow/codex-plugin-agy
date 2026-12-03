<!-- Modified for the Antigravity port of OpenAI codex-plugin-cc. -->
<task>
Review the Antigravity edits in these scopes. Each scope lists the user's request and the files associated with it. A completed background task may belong to an earlier request.
{{REVIEW_SCOPES}}

Inspect the changes in those files. A file may also contain changes from earlier turns or concurrent sessions. Only block on a specific change attributable to the listed request. Allow the stop if attribution is uncertain.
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
