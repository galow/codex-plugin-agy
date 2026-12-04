#!/usr/bin/env node
import fs from "node:fs";

const input = fs.readFileSync(0, "utf8").trim();
if (!input) {
  console.log("{}");
  process.exit(0);
}

const { conversationId, transcriptPath } = JSON.parse(input);
const injectSteps = typeof conversationId === "string" && /^[a-zA-Z0-9_-]+$/.test(conversationId)
  ? [{ systemMessage: { systemMessage: `For Codex Plugin commands in this conversation, pass --session-id ${conversationId}.` } }]
  : [];
if (typeof transcriptPath === "string" && transcriptPath.trim()) {
  injectSteps.push({ systemMessage: {
    systemMessage: `For /codex-transfer in this conversation, the transcript path is ${JSON.stringify(transcriptPath)}.`
  } });
}
console.log(JSON.stringify({ injectSteps }));
