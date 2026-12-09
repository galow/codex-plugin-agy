#!/usr/bin/env node
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import readline from "node:readline";
import { setTimeout as delay } from "node:timers/promises";

if (process.argv.includes("--version") || process.argv.includes("--help")) {
  console.log("codex test fixture");
  process.exit(0);
}

const lines = readline.createInterface({ input: process.stdin });
const send = (message) => console.log(JSON.stringify(message));
let heldTurn = null;
if (process.env.TEST_CODEX_STOPPED_FILE) {
  process.once("SIGTERM", () => {
    fs.writeFileSync(process.env.TEST_CODEX_STOPPED_FILE, "");
    process.exit(0);
  });
}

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
      let target = "imported-thread";
      if (!message && process.env.TEST_CODEX_IMPORT_LEDGER) {
        const ledgerFile = path.join(process.env.CODEX_HOME, "external_agent_session_imports.json");
        const ledger = fs.existsSync(ledgerFile) ? JSON.parse(fs.readFileSync(ledgerFile, "utf8")) : { records: [] };
        const contentHash = createHash("sha256").update(fs.readFileSync(session.path)).digest("hex");
        const duplicate = ledger.records.some((record) =>
          record.source_path === session.path && record.content_sha256 === contentHash
        );
        if (duplicate) {
          target = null;
        } else {
          target = `imported-thread-${ledger.records.length + 1}`;
          ledger.records.push({ source_path: session.path, content_sha256: contentHash, imported_thread_id: target });
          fs.writeFileSync(ledgerFile, JSON.stringify(ledger));
        }
      }
      send({ method: "externalAgentConfig/import/completed", params: { importId: "unrelated", itemTypeResults: [] } });
      send({
        method: "externalAgentConfig/import/completed",
        params: { importId: "import-1", itemTypeResults: [{
          itemType: "SESSIONS",
          successes: message || !target ? [] : [{ source: session.path, target }],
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
        send({ method: "turn/started", params: { threadId: params.threadId, turn } });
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
        if (process.env.TEST_CODEX_HOLD_AFTER_WRITE) {
          heldTurn = { threadId: params.threadId, turnId: turn.id };
          turn.status = "inProgress";
          send({ method: "turn/started", params: { threadId: params.threadId, turn } });
          result = { turn };
          break;
        }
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
      if (process.env.TEST_CODEX_IGNORE_INTERRUPT) return;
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
