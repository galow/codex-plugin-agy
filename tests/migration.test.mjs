import assert from "node:assert/strict";
import { execFile, execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { listJobs, resolveStateDir, setConfig, upsertJob } from "../scripts/lib/state.mjs";
import { companionScript, hookScript, jsonOutput, makeWorkspace, readTrace, runCli, runScript, writeTranscript } from "./fixtures/workspace.mjs";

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
  assert.match(start.injectSteps[0].systemMessage.systemMessage, /--session-id host-chat/);
});

test("the SessionStart hook returns an empty response for empty or whitespace-only stdin", (t) => {
  const ws = makeWorkspace(t);
  const script = fileURLToPath(new URL("../scripts/session-start-hook.mjs", import.meta.url));
  for (const input of ["", " \t\n"]) {
    const result = runScript(ws, script, [], { input });
    assert.deepEqual(jsonOutput(result), {});
    assert.equal(result.stderr, "");
  }
});

test("unscoped foreground commands expose the full job ID for status and result", (t) => {
  const ws = makeWorkspace(t);
  const task = jsonOutput(runCli(ws, ["task", "--json", "--", "Inspect this workspace"]));
  assert.match(task.jobId, /^task-/);
  assert.equal(jsonOutput(runCli(ws, ["status", task.jobId, "--json"])).job.status, "completed");
  assert.equal(jsonOutput(runCli(ws, ["result", task.jobId, "--json"])).storedJob.result.rawOutput, task.rawOutput);

  const text = runCli(ws, ["task", "--", "Inspect another file"]);
  assert.equal(text.status, 0, text.stderr);
  assert.equal(text.stdout, "ALLOW: fixture response\n");
  const textId = text.stderr.match(/^\[codex\] Job ID: (task-\S+)$/m)?.[1];
  assert.ok(textId);
  assert.equal(jsonOutput(runCli(ws, ["result", textId, "--json"])).job.id, textId);

  assert.equal(jsonOutput(runCli(ws, ["status", "--all", "--json"])).latestFinished, null);
});

test("stop reviews and legacy stop jobs cannot displace the user thread", (t) => {
  const ws = makeWorkspace(t);
  const session = ["--session-id", "A", "--json"];
  setConfig(ws.cwd, "stopReviewGate", true);
  const request = "review this change";
  upsertJob(ws.cwd, {
    id: "original", title: "Codex Task", jobClass: "task", status: "completed", sessionId: "A",
    threadId: "original-thread", write: true, reviewRequested: true, request: { prompt: request },
    result: { touchedFiles: ["source.js"] }
  });
  const transcriptPath = writeTranscript(ws, [{ type: "USER_INPUT", step_index: 0, created_at: "2026-01-01T00:00:00Z", content: request }]);
  jsonOutput(runScript(ws, hookScript, [], { input: JSON.stringify({ cwd: ws.cwd, conversationId: "A", transcriptPath, lastUserInput: request }) }));
  const review = listJobs(ws.cwd)[0];
  assert.equal(review.jobClass, "review");
  assert.equal(readTrace(ws).find((event) => event.method === "thread/start").params.ephemeral, false);
  assert.match(runCli(ws, ["result", "--session-id", "A", review.id]).stdout, /Resume in Codex: codex resume new-thread/);
  upsertJob(ws.cwd, {
    id: "ephemeral-stop", kind: "stop-review", jobClass: "review", status: "completed", sessionId: "A",
    threadId: "ephemeral-thread", rendered: "ALLOW: previous review"
  });
  for (const command of ["status", "result"]) {
    const output = runCli(ws, [command, "--session-id", "A", "ephemeral-stop"]);
    assert.equal(output.status, 0, output.stderr);
    assert.doesNotMatch(output.stdout, /codex resume/);
  }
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

test("a relative state directory is shared by the launcher, worker and commands run from a subdirectory", (t) => {
  const ws = makeWorkspace(t);
  execFileSync("git", ["init", "-q"], { cwd: ws.cwd });
  const subdirectory = path.join(ws.cwd, "nested");
  fs.mkdirSync(subdirectory);
  const options = { env: { CODEX_COMPANION_DATA: ".task-data" } };
  const session = ["--session-id", "A", "--json"];
  const { jobId } = jsonOutput(runCli(ws, [
    "task", "--cwd", subdirectory, "--background", ...session, "--", "Test the worker"
  ], options));
  const { job } = jsonOutput(runCli({ ...ws, cwd: subdirectory }, [
    "status", jobId, "--wait", "--timeout-ms", "5000", "--poll-interval-ms", "100", ...session
  ], options));
  assert.equal(job.status, "completed", job.errorMessage);
  const stateRoot = path.join(fs.realpathSync.native(ws.cwd), ".task-data", "state");
  assert.equal(path.dirname(path.dirname(path.dirname(job.logFile))), stateRoot);
  assert.equal(jsonOutput(runCli(ws, ["result", jobId, ...session], options)).storedJob.result.rawOutput, "ALLOW: fixture response");
  jsonOutput(runCli(ws, ["shutdown", "--json"], options));
});

test("interrupted v1 index writes recover from the complete job record and preserve legacy jobs", (t) => {
  const ws = makeWorkspace(t);
  const dir = resolveStateDir(ws.cwd);
  fs.mkdirSync(path.join(dir, "jobs"));
  const details = { id: "interrupted", status: "completed", sessionId: "A", jobClass: "task", threadId: "thread-A", rendered: "Finished", result: { rawOutput: "Finished" } };
  fs.writeFileSync(path.join(dir, "jobs", "interrupted.json"), JSON.stringify(details));
  fs.writeFileSync(path.join(dir, "jobs", "unindexed.json"), JSON.stringify({ ...details, id: "unindexed" }));
  const corrupt = path.join(dir, "jobs", "corrupt.json");
  fs.writeFileSync(corrupt, '{"status":');
  fs.writeFileSync(path.join(dir, "state.json"), JSON.stringify({
    version: 1, config: { stopReviewGate: true },
    jobs: [
      { id: "corrupt", status: "completed" },
      { id: "interrupted", status: "running" },
      { id: "legacy", sessionId: "B", status: "queued" }
    ]
  }));
  const args = ["interrupted", "--session-id", "A", "--json"];
  assert.equal(jsonOutput(runCli(ws, ["status", ...args])).job.status, "completed");
  assert.equal(jsonOutput(runCli(ws, ["result", ...args])).storedJob.result.rawOutput, "Finished");
  assert.match(runCli(ws, ["cancel", ...args]).stderr, /No active job/);
  assert.deepEqual(listJobs(ws.cwd).map(job => job.id).sort(), ["interrupted", "legacy", "unindexed"]);
  assert.equal(fs.readFileSync(corrupt, "utf8"), '{"status":');
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(dir, "state.json"))), { version: 2, config: { stopReviewGate: true } });
  assert.equal(jsonOutput(runCli(ws, ["cancel", "legacy", "--session-id", "B", "--json"])).status, "cancelled");
});

test("default state and logs are private under a shared temp directory", { skip: process.platform === "win32" }, (t) => {
  const ws = makeWorkspace(t);
  const env = { CODEX_COMPANION_DATA: "" };
  const res = runCli(ws, ["task", "--session-id", "A", "--json", "private output"], { env });
  jsonOutput(res);
  const job = jsonOutput(runCli(ws, ["result", "--session-id", "A", "--json"], { env })).job;
  const userRoot = path.join(ws.root, "antigravity-codex-companion-" + process.getuid());
  const jobs = path.dirname(job.logFile);
  assert.equal(path.dirname(path.dirname(jobs)), userRoot);
  for (const dir of [userRoot, path.dirname(jobs), jobs]) assert.equal(fs.statSync(dir).mode & 0o777, 0o700);
  for (const ext of [".json", ".log"]) assert.equal(fs.statSync(path.join(jobs, job.id + ext)).mode & 0o777, 0o600);
  jsonOutput(runCli(ws, ["shutdown", "--json"], { env }));
});

test("an owned legacy default directory keeps its jobs, settings and log paths on upgrade", { skip: process.platform === "win32" }, (t) => {
  const ws = makeWorkspace(t);
  const dir = path.join(ws.root, "antigravity-codex-companion", path.basename(resolveStateDir(ws.cwd)));
  const jobs = path.join(dir, "jobs");
  fs.mkdirSync(jobs, { recursive: true, mode: 0o755 });
  const logFile = path.join(jobs, "previous.log");
  fs.writeFileSync(logFile, "Prior output\n", { mode: 0o644 });
  const job = { id: "previous", sessionId: "A", status: "completed", logFile };
  fs.writeFileSync(path.join(jobs, "previous.json"), JSON.stringify({ ...job, rendered: "Prior output" }));
  fs.writeFileSync(path.join(dir, "state.json"), JSON.stringify({ version: 1, config: { stopReviewGate: true }, jobs: [job] }));
  const args = { env: { CODEX_COMPANION_DATA: "" } };
  const result = jsonOutput(runCli(ws, ["result", "previous", "--session-id", "A", "--json"], args));
  assert.equal(result.storedJob.rendered, "Prior output");
  assert.equal(result.job.logFile, logFile);
  assert.equal(fs.statSync(dir).mode & 0o777, 0o700);
  assert.equal(fs.statSync(logFile).mode & 0o777, 0o600);
  assert.equal(JSON.parse(fs.readFileSync(path.join(dir, "state.json"))).config.stopReviewGate, true);
});
