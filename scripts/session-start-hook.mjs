#!/usr/bin/env node
import fs from "node:fs";

const { conversationId } = JSON.parse(fs.readFileSync(0, "utf8"));
const injectSteps = typeof conversationId === "string" && /^[a-zA-Z0-9_-]+$/.test(conversationId)
  ? [{ systemMessage: { systemMessage: `For Codex Companion commands in this conversation, pass --session-id ${conversationId}.` } }]
  : [];
console.log(JSON.stringify({ injectSteps }));
