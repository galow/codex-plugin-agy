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
let heldTurn = null;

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
    case "externalAgentConfig/import": {
      const [session] = params.migrationItems[0].details.sessions;
      const capture = process.env.TEST_CODEX_IMPORT_CAPTURE;
      if (capture) fs.copyFileSync(session.path, capture);
      const message = process.env.TEST_CODEX_IMPORT_FAILURE;
      send({ method: "externalAgentConfig/import/completed", params: { importId: "unrelated", itemTypeResults: [] } });
      send({
        method: "externalAgentConfig/import/completed",
        params: { importId: "import-1", itemTypeResults: [{
          itemType: "SESSIONS",
          successes: message ? [] : [{ source: session.path, target: "imported-thread" }],
          failures: message ? [{ message }] : []
        }] }
      });
      result = { importId: "import-1" };
      break;
    }
    case "turn/start":
    case "review/start": {
      const turn = { id: "test-turn", status: "completed" };
      const prompt = params.input?.[0]?.text;
      if (prompt === "Hold the fixture turn") {
        heldTurn = { threadId: params.threadId, turnId: turn.id };
        turn.status = "inProgress";
        result = { turn };
        break;
      }
      const release = process.env.TEST_CODEX_WRITE_RELEASE;
      if (release && prompt === "Write the fixture file") {
        while (!fs.existsSync(release)) await delay(20);
        const file = process.env.TEST_CODEX_WRITE_FILE;
        fs.writeFileSync(file, "Written by Codex\n");
        const item = process.env.TEST_CODEX_SHELL_WRITE
          ? { type: "commandExecution", id: "write", status: "completed", exitCode: 0, command: "write the fixture file" }
          : { type: "fileChange", id: "write", status: "completed", changes: [{ path: file }] };
        send({
          method: "item/completed",
          params: {
            threadId: params.threadId,
            turnId: turn.id,
            item
          }
        });
      }
      const reviewResponse = process.env.TEST_CODEX_REVIEW_RESPONSE;
      let text = "ALLOW: fixture response";
      if (prompt?.includes("\nReview the Antigravity edits in these scopes.")) {
        const reviewRelease = process.env.TEST_CODEX_REVIEW_RELEASE;
        while (reviewRelease && !fs.existsSync(reviewRelease)) await delay(20);
        if (reviewResponse) text = fs.readFileSync(reviewResponse, "utf8");
      }
      send({
        method: "item/completed",
        params: {
          threadId: params.threadId,
          turnId: turn.id,
          item: { type: "agentMessage", id: "answer", text }
        }
      });
      result = { turn };
      break;
    }
    case "turn/interrupt":
      if (heldTurn?.turnId === params.turnId && heldTurn?.threadId === params.threadId) {
        send({ method: "turn/completed", params: {
          threadId: heldTurn.threadId, turn: { id: heldTurn.turnId, status: "interrupted" }
        } });
        heldTurn = null;
      }
      break;
    case "test/hold":
      while (!fs.existsSync(params.releaseFile)) {
        await delay(20);
      }
      break;
  }
  send({ id, result });
});
