import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { CodexAppServerClient } from "./app-server.mjs";

function findTranscript(cwd, source, sessionId) {
  if (source) return path.resolve(cwd, source);
  if (!sessionId || !/^[a-zA-Z0-9_-]+$/.test(sessionId)) {
    throw new Error("Supply the current --session-id or --source <transcript.jsonl>.");
  }
  const files = ["antigravity", "antigravity-cli", "antigravity-ide"].map((host) =>
    path.join(os.homedir(), ".gemini", host, "brain", sessionId, ".system_generated", "logs", "transcript.jsonl")
  ).filter((file) => fs.existsSync(file));
  if (files.length !== 1) throw new Error("Could not identify a unique conversation transcript. Pass --source <transcript.jsonl>.");
  return files[0];
}

export async function transferSession(cwd, source, sessionId) {
  const sourcePath = findTranscript(cwd, source, sessionId);
  const items = [];
  const lines = fs.readFileSync(sourcePath, "utf8").split(/\r?\n/);
  for (const [index, line] of lines.entries()) {
    if (!line.trim()) continue;
    let step;
    try {
      step = JSON.parse(line);
    } catch {
      throw new Error(`Invalid transcript JSON at line ${index + 1}.`);
    }
    if (step?.type !== "USER_INPUT" && step?.type !== "PLANNER_RESPONSE") continue;
    if (typeof step.content !== "string" || !step.content.trim()) continue;
    const user = step.type === "USER_INPUT";
    items.push({
      type: "message",
      role: user ? "user" : "assistant",
      content: [{ type: user ? "input_text" : "output_text", text: step.content }]
    });
  }
  if (!items.length) throw new Error("The transcript contains no user or assistant text messages.");

  const client = await CodexAppServerClient.connect(cwd, {
    disableBroker: true,
    capabilities: { experimentalApi: true, requestAttestation: false }
  });
  try {
    const { thread } = await client.request("thread/start", { cwd, ephemeral: false, sandbox: "read-only", approvalPolicy: "never" });
    await client.request("thread/inject_items", { threadId: thread.id, items });
    return { threadId: thread.id, resumeCommand: `codex resume ${thread.id}`, messages: items.length, sourcePath };
  } finally {
    await client.close();
  }
}
