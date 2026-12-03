#!/usr/bin/env node
import fs from "node:fs";
import readline from "node:readline";
import { setTimeout as delay } from "node:timers/promises";

if (process.argv.includes("--version") || process.argv.includes("--help")) {
  console.log("codex test fixture");
  process.exit(0);
}

const lines = readline.createInterface({ input: process.stdin });
const send = (message) => console.log(JSON.stringify(message));

lines.on("line", async (line) => {
  const { id, method, params } = JSON.parse(line);
  if (id === undefined) {
    return;
  }
  if (process.env.TEST_CODEX_TRACE) {
    fs.appendFileSync(process.env.TEST_CODEX_TRACE, JSON.stringify({
      method,
      params,
      sessionId: process.env.CODEX_COMPANION_SESSION_ID
    }) + "\n");
  }

  let result = {};
  switch (method) {
    case "thread/start":
      result = { thread: { id: "new-thread" } };
      break;
    case "thread/resume":
      result = { thread: { id: params.threadId } };
      break;
    case "turn/start":
    case "review/start": {
      const turn = { id: "test-turn", status: "completed" };
      send({
        method: "item/completed",
        params: {
          threadId: params.threadId,
          turnId: turn.id,
          item: { type: "agentMessage", id: "answer", text: "ALLOW: fixture response" }
        }
      });
      result = { turn };
      break;
    }
    case "test/hold":
      while (!fs.existsSync(params.releaseFile)) {
        await delay(20);
      }
      break;
  }
  send({ id, result });
});
