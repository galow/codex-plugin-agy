import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { listJobs, resolveStateDir, setConfig, upsertJob } from "../scripts/lib/state.mjs";
import { companionScript, hookScript, jsonOutput, makeWorkspace, readTrace, runCli, runScript } from "./fixtures/workspace.mjs";

const exec = promisify(execFile);

test("concurrent workers retain every session, result and log after an interrupted writer", async (t) => {
  const ws = makeWorkspace(t);
  const lock = path.join(resolveStateDir(ws.cwd), ".state-lock");
  fs.mkdirSync(lock, { recursive: true });
  const exited = await exec(process.execPath, ["-p", "process.pid"]);
  fs.writeFileSync(path.join(lock, exited.stdout.trim() + "-abandoned"), "");
  const sessions = Array.from({ length: 8 }, (_, n) => "chat-" + n);
  const results = await Promise.allSettled(sessions.map((session) =>
    exec(process.execPath, [companionScript, "task", "--session-id", session, "--json", "test " + session], {
      cwd: ws.cwd, env: { ...ws.env, CODEX_COMPANION_BROKER_IDLE_TIMEOUT_MS: "1500" }, timeout: 20000
    })
  ));
  for (const result of results) assert.equal(result.status, "fulfilled", result.reason?.message);
  assert.deepEqual(listJobs(ws.cwd).map((job) => job.sessionId).sort(), sessions);
  for (const session of sessions) {
    const { job, storedJob } = jsonOutput(runCli(ws, ["result", "--json", "--session-id", session]));
    assert.equal(job.status, "completed");
    assert.equal(storedJob.result.rawOutput, "ALLOW: fixture response");
    assert.match(fs.readFileSync(job.logFile, "utf8"), /Final output/);
  }
});

test("the host session scopes tasks and missing identity never selects another job", (t) => {
  const ws = makeWorkspace(t);
  const scoped = { env: { ANTIGRAVITY_CONVERSATION_ID: "host-chat" } };
  jsonOutput(runCli(ws, ["task", "--json", "hello"], scoped));
  assert.equal(jsonOutput(runCli(ws, ["task-resume-candidate", "--json"], scoped)).sessionId, "host-chat");
  const finished = listJobs(ws.cwd)[0];
  upsertJob(ws.cwd, { id: "only-active", sessionId: "host-chat", status: "queued" });
  assert.equal(jsonOutput(runCli(ws, ["task-resume-candidate", "--json"])).candidate, null);
  assert.equal(jsonOutput(runCli(ws, ["status", "--json"])).latestFinished, null);
  for (const args of [["result", finished.id], ["cancel"], ["cancel", "only-active"], ["task", "--resume"]]) {
    assert.equal(runCli(ws, args).status, 1);
  }
  assert.equal(listJobs(ws.cwd).find((job) => job.id === "only-active").status, "queued");
  upsertJob(ws.cwd, { id: "legacy-queued", status: "queued" });
  assert.equal(runCli(ws, ["cancel"]).status, 1);
  assert.equal(runCli(ws, ["cancel", "legacy-q"]).status, 1);
  assert.equal(jsonOutput(runCli(ws, ["cancel", "legacy-queued", "--json"])).jobId, "legacy-queued");

  const script = fileURLToPath(new URL("../scripts/session-start-hook.mjs", import.meta.url));
  const start = jsonOutput(runScript(ws, script, [], { input: JSON.stringify({ conversationId: "host-chat" }) }));
  assert.match(start.injectSteps[0].systemMessage, /--session-id host-chat/);
});

test("stop reviews and legacy stop jobs cannot displace the user thread", (t) => {
  const ws = makeWorkspace(t);
  const session = ["--session-id", "A", "--json"];
  upsertJob(ws.cwd, { id: "original", title: "Codex Task", jobClass: "task", status: "completed", sessionId: "A", threadId: "original-thread" });
  setConfig(ws.cwd, "stopReviewGate", true);
  jsonOutput(runScript(ws, hookScript, [], { input: JSON.stringify({ cwd: ws.cwd, conversationId: "A", lastUserInput: "review this change" }) }));
  assert.equal(listJobs(ws.cwd)[0].jobClass, "review");
  assert.equal(readTrace(ws).find((event) => event.method === "thread/start").params.ephemeral, true);
  for (const status of ["running", "completed"]) {
    upsertJob(ws.cwd, { id: "legacy-" + status, title: "Codex Stop Gate Review", jobClass: "task", status, sessionId: "A", threadId: "old-gate" });
  }
  assert.equal(jsonOutput(runCli(ws, ["task-resume-candidate", ...session])).candidate.id, "original");
  assert.equal(jsonOutput(runCli(ws, ["task", "--resume", ...session])).threadId, "original-thread");
});

test("single task argument and stdin arrive at turn/start verbatim", (t) => {
  const ws = makeWorkspace(t);
  const prompt = '  请检查 "two words" and C:\\work\n--write\n  ';
  assert.equal(runCli(ws, ["task", prompt]).status, 0);
  jsonOutput(runCli(ws, ["task", "--json"], { input: prompt }));
  const turns = readTrace(ws).filter((event) => event.method === "turn/start");
  assert.deepEqual(turns.map((event) => event.params.input[0].text), [prompt, prompt]);
  assert.ok(readTrace(ws).filter((event) => event.method === "thread/start").every((event) => event.params.sandbox === "read-only"));
});

test("transfer copies transcript text in order without starting a model turn", (t) => {
  const ws = makeWorkspace(t);
  const source = path.join(ws.root, "test transcript.jsonl");
  const records = [
    { type: "USER_INPUT", content: "user message" },
    { type: "GENERIC", content: "tool result" },
    { type: "PLANNER_RESPONSE", thinking: "private", content: "assistant message" }
  ];
  fs.writeFileSync(source, records.map((step) => JSON.stringify(step)).join("\n"));
  const result = jsonOutput(runCli(ws, ["transfer", "--source", source, "--json"]));
  assert.equal(result.resumeCommand, "codex resume new-thread");
  assert.equal(result.messages, 2);
  const trace = readTrace(ws);
  const { items } = trace.find((event) => event.method === "thread/inject_items").params;
  assert.deepEqual(items.map((item) => [item.role, item.content[0].text]), [["user", "user message"], ["assistant", "assistant message"]]);
  assert.ok(!trace.some((event) => event.method === "turn/start"));
  fs.appendFileSync(source, "\n{");
  assert.match(runCli(ws, ["transfer", "--source", source]).stderr, /line 4/);
});

test("a queued cancellation cannot be overwritten by a late worker", async (t) => {
  const ws = makeWorkspace(t);
  const job = {
    id: "queued-test", status: "queued", sessionId: "A", kind: "task", jobClass: "task",
    workspaceRoot: ws.cwd, request: { cwd: ws.cwd, prompt: "late task", jobId: "queued-test" }
  };
  upsertJob(ws.cwd, job);
  jsonOutput(runCli(ws, ["cancel", "--session-id", "A", "--json", job.id]));
  const worker = runCli(ws, ["task-worker", "--job-id", job.id]);
  assert.match(worker.stderr, /no longer queued/);
  assert.equal(listJobs(ws.cwd)[0].status, "cancelled");
  assert.deepEqual(readTrace(ws), []);
});
