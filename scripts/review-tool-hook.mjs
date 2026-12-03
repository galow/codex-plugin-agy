#!/usr/bin/env node
import fs from "node:fs";
import { getCurrentSessionId } from "./lib/job-control.mjs";
import { getConfig } from "./lib/state.mjs";
import { trackToolEdits } from "./lib/turn-edits.mjs";
import { resolveWorkspaceRoot } from "./lib/workspace.mjs";

try {
  const input = JSON.parse(fs.readFileSync(0, "utf8"));
  if (input.cwd) {
    const root = resolveWorkspaceRoot(input.cwd);
    if (getConfig(root).stopReviewGate) {
      trackToolEdits(input, root, getCurrentSessionId({ sessionId: input.conversationId }));
    }
  }
} catch (error) {
  process.stderr.write(`Codex review could not record tool edits: ${error.message}\n`);
}
console.log("{}");
