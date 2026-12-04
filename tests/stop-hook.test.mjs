import assert from "node:assert/strict";
import { execFile, execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import { listJobs, resolveStateDir, setConfig, upsertJob } from "../scripts/lib/state.mjs";
import { hookScript, jsonOutput, makeWorkspace, readTrace, runCli, runScript, runToolHook, waitUntil, writeTranscript } from "./fixtures/workspace.mjs";

const exec = promisify(execFile);

function runHook(workspace, input, env) {
  const payload = { cwd: workspace.cwd, terminationReason: "NO_TOOL_CALL", ...input };
  return runScript(workspace, hookScript, [], { input: JSON.stringify(payload), env });
}

test("stop hook skips non-normal termination, non-idle turns and disabled gate", (t) => {
  const workspace = makeWorkspace(t);
  assert.deepEqual(jsonOutput(runHook(workspace, {})), {});
  setConfig(workspace.cwd, "stopReviewGate", true);
  for (const input of [
    { terminationReason: "USER_CANCELED" },
    { terminationReason: "ERROR" },
    { terminationReason: "MAX_INVOCATIONS" },
    { fullyIdle: false }
  ]) {
    const result = runHook(workspace, input);
    assert.deepEqual(jsonOutput(result), {});
    assert.equal(result.stderr, "");
  }
  assert.deepEqual(readTrace(workspace), []);
  assert.deepEqual(listJobs(workspace.cwd), []);
});

test("stop hook gives conversationId precedence and retains legacy and environment fallback", (t) => {
  const workspace = makeWorkspace(t);
  for (const sessionId of ["current", "legacy", "inherited"]) {
    upsertJob(workspace.cwd, { id: `task-${sessionId}`, sessionId, status: "queued" });
  }
  const env = { CODEX_COMPANION_SESSION_ID: "inherited" };
  for (const [input, expected] of [
    [{ conversationId: "current", session_id: "legacy" }, "task-current"],
    [{ session_id: "legacy" }, "task-legacy"],
    [{}, "task-inherited"]
  ]) {
    const result = runHook(workspace, input, env);
    assert.deepEqual(jsonOutput(result), {});
    assert.match(result.stderr, new RegExp(`^Codex task ${expected} is still running\\.`));
    assert.equal(result.stderr.split("\n").filter(Boolean).length, 1);
  }
});

test("normal stop launches a scoped review using the user request", (t) => {
  const workspace = makeWorkspace(t);
  setConfig(workspace.cwd, "stopReviewGate", true);
  const request = "Fix the settlement calculation.";
  const transcriptPath = writeTranscript(workspace, [{ type: "USER_INPUT", step_index: 3, content: request }]);
  runToolHook(workspace, 5, { name: "edit_file", args: { Path: "settlement.js" } });
  const result = runHook(workspace, {
    transcriptPath,
    conversationId: "current",
    session_id: "legacy",
    lastUserInput: "Fix the settlement calculation."
  }, { CODEX_COMPANION_SESSION_ID: "inherited" });
  assert.deepEqual(jsonOutput(result), {});
  const job = listJobs(workspace.cwd)[0];
  assert.equal(job.title, "Codex Stop Gate Review");
  assert.equal(job.status, "completed");
  assert.equal(job.sessionId, "current");
  const turn = readTrace(workspace).find(({ method }) => method === "turn/start");
  assert.equal(turn.sessionId, "current");
  assert.match(turn.params.input[0].text, /Fix the settlement calculation\./);
  assert.match(turn.params.input[0].text, /settlement\.js/);
});

test("an edit survives a non-idle Stop and is reviewed under its original request", (t) => {
  const ws = makeWorkspace(t);
  setConfig(ws.cwd, "stopReviewGate", true);
  const initial = { type: "USER_INPUT", step_index: 0, content: "Fix settlement calculations." };
  const transcriptPath = writeTranscript(ws, [initial]);
  const stop = (lastUserInput, extra) => jsonOutput(runHook(ws, {
    conversationId: "current", transcriptPath, lastUserInput, ...extra
  }));
  runToolHook(ws, 1, { name: "edit_file", args: { Path: "settlement.js" } });
  assert.deepEqual(stop(initial.content, { fullyIdle: false }), {});
  assert.deepEqual(readTrace(ws), []);

  const followUp = { type: "USER_INPUT", step_index: 2, content: "Check the task status." };
  writeTranscript(ws, [initial, followUp]);
  assert.deepEqual(stop(followUp.content, { fullyIdle: true }), {});
  assert.deepEqual(stop(followUp.content, { fullyIdle: true }), {});
  const [review] = readTrace(ws).filter(({ method }) => method === "turn/start");
  assert.equal(listJobs(ws.cwd).filter(({ kind }) => kind === "stop-review").length, 1);
  assert.match(review.params.input[0].text, /"request": "Fix settlement calculations\."/);
  assert.match(review.params.input[0].text, /settlement\.js/);
  assert.doesNotMatch(review.params.input[0].text, /Check the task status/);
});

test("the hook ignores shell writes, failed edits and edits in another chat", (t) => {
  const ws = makeWorkspace(t);
  setConfig(ws.cwd, "stopReviewGate", true);
  const request = "Edit the project.";
  const transcriptPath = writeTranscript(ws, [{ type: "USER_INPUT", step_index: 0, content: request }]);
  fs.writeFileSync(path.join(ws.cwd, "shell.js"), "Shell output\n");
  runToolHook(ws, 1, { name: "run_command", args: { CommandLine: "touch shell.js" } });
  runToolHook(ws, 2, { name: "edit_file", args: { Path: "failed.js" } }, { error: "Edit failed" });
  runToolHook(ws, 3, { name: "edit_file", args: { Path: "foreign.js" } }, { conversationId: "another-chat" });
  const stop = (conversationId) => jsonOutput(runHook(ws, { conversationId, transcriptPath, lastUserInput: request }));
  stop("current");
  assert.deepEqual(readTrace(ws), []);
  stop("another-chat");
  const review = readTrace(ws).find(({ method }) => method === "turn/start").params.input[0].text;
  assert.match(review, /foreign\.js/);
  assert.doesNotMatch(review, /shell\.js|failed\.js/);
});

test("a detached task is reviewed once using its prompt after a later stop", async (t) => {
  const ws = makeWorkspace(t);
  const release = path.join(ws.root, "release");
  const edited = path.join(ws.cwd, "background.js");
  const env = { TEST_CODEX_WRITE_RELEASE: release, TEST_CODEX_WRITE_FILE: edited };
  fs.writeFileSync(path.join(ws.cwd, "previous.js"), "Unrelated earlier work\n");
  setConfig(ws.cwd, "stopReviewGate", true);
  const request = "Fix the settlement calculation.";
  const firstTurn = { type: "USER_INPUT", step_index: 0, content: request };
  const transcriptPath = writeTranscript(ws, [firstTurn]);
  let jobId;
  try {
    ({ jobId } = jsonOutput(runCli(ws, ["task", "--session-id", "current", "--background", "--write", "--json", "--", "Write the fixture file"], { env })));
    await waitUntil(() => readTrace(ws).some(({ method }) => method === "turn/start"));
    const firstStop = runHook(ws, { conversationId: "current", transcriptPath, lastUserInput: request });
    assert.deepEqual(jsonOutput(firstStop), {});
    assert.match(firstStop.stderr, /is still running/);
    assert.equal(listJobs(ws.cwd).filter((job) => job.kind === "stop-review").length, 0);
  } finally {
    fs.writeFileSync(release, "");
  }
  await waitUntil(() => listJobs(ws.cwd).find((job) => job.id === jobId)?.status === "completed");
  assert.equal(fs.readFileSync(edited, "utf8"), "Written by Codex\n");

  const nextRequest = "Show the task result.";
  writeTranscript(ws, [firstTurn, { type: "USER_INPUT", step_index: 5, content: nextRequest }]);
  const stop = (conversationId) => jsonOutput(runHook(ws, { conversationId, transcriptPath, lastUserInput: nextRequest }));
  stop("another-chat");
  assert.equal(listJobs(ws.cwd).filter((job) => job.kind === "stop-review").length, 0);
  stop("current");
  stop("current");
  assert.equal(listJobs(ws.cwd).filter((job) => job.kind === "stop-review").length, 1);
  const prompts = readTrace(ws).filter((event) => event.method === "turn/start").map((event) => event.params.input[0].text);
  const review = prompts.find((prompt) => prompt.includes("background.js"));
  assert.match(review, /Write the fixture file/);
  assert.doesNotMatch(review, /Show the task result/);
  assert.doesNotMatch(review, /previous\.js/);
});

test("Codex writes without a reported file are left to manual review", (t) => {
  const ws = makeWorkspace(t);
  execFileSync("git", ["init", "-q"], { cwd: ws.cwd });
  setConfig(ws.cwd, "stopReviewGate", true);
  const release = path.join(ws.root, "release");
  const edited = path.join(ws.cwd, "shell.js");
  fs.writeFileSync(release, "");
  const request = "Write the fixture file";
  const env = { TEST_CODEX_WRITE_RELEASE: release, TEST_CODEX_WRITE_FILE: edited, TEST_CODEX_SHELL_WRITE: "1" };
  const result = jsonOutput(runCli(ws, ["task", "--session-id", "current", "--write", "--json", "--", request], { env }));
  assert.deepEqual(result.touchedFiles, []);
  assert.equal(fs.readFileSync(edited, "utf8"), "Written by Codex\n");
  const transcriptPath = writeTranscript(ws, [{ type: "USER_INPUT", step_index: 0, content: request }]);
  assert.deepEqual(jsonOutput(runHook(ws, { conversationId: "current", transcriptPath, lastUserInput: request })), {});
  assert.equal(listJobs(ws.cwd).filter(({ kind }) => kind === "stop-review").length, 0);
});

test("Stop reviews a cancelled write task's reported changes once", async (t) => {
  const ws = makeWorkspace(t);
  setConfig(ws.cwd, "stopReviewGate", true);
  const release = path.join(ws.root, "write-release");
  const edited = path.join(ws.cwd, "partial.js");
  fs.writeFileSync(release, "");
  const request = "Write the fixture file";
  const env = {
    TEST_CODEX_WRITE_RELEASE: release,
    TEST_CODEX_WRITE_FILE: edited,
    TEST_CODEX_HOLD_AFTER_WRITE: "1"
  };
  const { jobId } = jsonOutput(runCli(ws, [
    "task", "--session-id", "current", "--background", "--write", "--json", "--", request
  ], { env }));
  await waitUntil(() => listJobs(ws.cwd).some((job) => job.id === jobId && job.turnId));
  const cancelled = jsonOutput(runCli(ws, ["cancel", "--session-id", "current", "--json", jobId]));
  assert.equal(cancelled.turnInterrupted, true);
  assert.equal(listJobs(ws.cwd).find((job) => job.id === jobId).status, "cancelled");
  assert.equal(fs.readFileSync(edited, "utf8"), "Written by Codex\n");

  const stop = (conversationId) => jsonOutput(runHook(ws, { conversationId }));
  stop("another-chat");
  assert.equal(listJobs(ws.cwd).filter(({ kind }) => kind === "stop-review").length, 0);
  stop("current");
  stop("current");
  const reviews = readTrace(ws).filter(({ method, params }) => method === "turn/start" && params.input[0].text !== request);
  assert.equal(reviews.length, 1);
  assert.match(reviews[0].params.input[0].text, /Write the fixture file[\s\S]*partial\.js/);
});

test("a queued review from the old tool hook retains its request when the job finishes", (t) => {
  const ws = makeWorkspace(t);
  setConfig(ws.cwd, "stopReviewGate", true);
  upsertJob(ws.cwd, {
    id: "legacy-job", jobClass: "task", status: "running", sessionId: "current", write: true
  });
  const stateDir = resolveStateDir(ws.cwd);
  const hash = createHash("sha256").update("current").digest("hex");
  const request = "Fix the old issue.";
  fs.writeFileSync(path.join(stateDir, "review-" + hash + "-edits.json"), JSON.stringify({
    edits: [{ index: 1, files: [], jobIds: ["legacy-job"], deferred: true, request }],
    stagedJobIds: []
  }));
  const followUp = "Is the task done?";
  const transcriptPath = writeTranscript(ws, [
    { type: "USER_INPUT", step_index: 0, content: request },
    { type: "USER_INPUT", step_index: 2, content: followUp }
  ]);
  const stop = () => jsonOutput(runHook(ws, { conversationId: "current", transcriptPath, lastUserInput: followUp }));
  stop();
  assert.deepEqual(readTrace(ws), []);
  upsertJob(ws.cwd, { id: "legacy-job", status: "completed", result: { touchedFiles: ["legacy.js"] } });
  stop();
  const review = readTrace(ws).find(({ method }) => method === "turn/start").params.input[0].text;
  assert.match(review, /Fix the old issue/);
  assert.match(review, /legacy\.js/);
  assert.doesNotMatch(review, /Is the task done/);
});

test("Stop retains the original edits across failures and blocks until review allows them", (t) => {
  const ws = makeWorkspace(t);
  setConfig(ws.cwd, "stopReviewGate", true);
  const initial = { type: "USER_INPUT", step_index: 0, content: "Fix the settlement code." };
  const transcriptPath = writeTranscript(ws, [initial]);
  runToolHook(ws, 1, { name: "edit_file", args: { Path: "settlement.js" } });
  const stop = (request, env, extra = {}) => runHook(ws, {
    conversationId: "current", transcriptPath, lastUserInput: request, ...extra
  }, env);
  const unavailable = stop(initial.content, { PATH: ws.root });
  assert.deepEqual(jsonOutput(unavailable), {});
  assert.match(unavailable.stderr, /not set up for the review gate/);

  const followUp = { type: "USER_INPUT", step_index: 2, content: "Check whether review is working." };
  writeTranscript(ws, [initial, followUp]);
  const responseFile = path.join(ws.root, "review-response");
  fs.writeFileSync(responseFile, "Unexpected output");
  const env = { TEST_CODEX_REVIEW_RESPONSE: responseFile };
  const malformed = jsonOutput(stop(followUp.content, env));
  assert.equal(malformed.decision, "continue");
  assert.match(malformed.reason, /unexpected answer/);

  fs.writeFileSync(responseFile, "BLOCK: fixture finding");
  const blocked = jsonOutput(stop(followUp.content, env));
  assert.equal(blocked.decision, "continue");
  assert.match(blocked.reason, /fixture finding/);
  const unresolved = stop(followUp.content, env, { continuationActive: true });
  assert.deepEqual(jsonOutput(unresolved), {});
  assert.match(unresolved.stderr, /fixture finding/);
  assert.deepEqual(jsonOutput(stop(followUp.content, env)), blocked);

  fs.writeFileSync(responseFile, "ALLOW: fixture resolved");
  assert.deepEqual(jsonOutput(stop(followUp.content, env, { continuationActive: true })), {});
  assert.deepEqual(jsonOutput(stop(followUp.content, env)), {});
  const prompts = readTrace(ws).filter(({ method }) => method === "turn/start").map((event) => event.params.input[0].text);
  assert.equal(prompts.length, 5);
  for (const prompt of prompts) {
    assert.match(prompt, /Fix the settlement code/);
    assert.match(prompt, /settlement\.js/);
    assert.doesNotMatch(prompt, /Check whether review is working/);
  }
});

test("an overlapping Stop does not duplicate a review or consume newly recorded edits", async (t) => {
  const ws = makeWorkspace(t);
  setConfig(ws.cwd, "stopReviewGate", true);
  const request = "Fix the settlement code.";
  const transcriptPath = writeTranscript(ws, [{ type: "USER_INPUT", step_index: 0, content: request }]);
  const input = { conversationId: "current", transcriptPath, lastUserInput: request };
  const edits = (index, file) => runToolHook(ws, index, { name: "edit_file", args: { Path: file } });
  const prompts = () => readTrace(ws).filter(({ method }) => method === "turn/start").map((event) => event.params.input[0].text);
  edits(1, "first.js");

  const release = path.join(ws.root, "review-release");
  const review = exec(process.execPath, [hookScript], {
    cwd: ws.cwd, env: { ...ws.env, TEST_CODEX_REVIEW_RELEASE: release }, timeout: 10000
  });
  review.child.stdin.end(JSON.stringify({ cwd: ws.cwd, terminationReason: "NO_TOOL_CALL", ...input }));
  try {
    await waitUntil(() => prompts().length === 1);
    edits(2, "second.js");
    assert.deepEqual(jsonOutput(runHook(ws, input)), {});
    assert.equal(prompts().length, 1);
  } finally {
    fs.writeFileSync(release, "");
    assert.deepEqual(JSON.parse((await review).stdout), {});
  }
  assert.deepEqual(jsonOutput(runHook(ws, input)), {});
  const [first, second] = prompts();
  assert.equal(prompts().length, 2);
  assert.match(first, /first\.js/);
  assert.doesNotMatch(first, /second\.js/);
  assert.match(second, /second\.js/);
  assert.doesNotMatch(second, /first\.js/);
});

test("missing, malformed or stale transcripts leave edits without a request pending", (t) => {
  const ws = makeWorkspace(t);
  setConfig(ws.cwd, "stopReviewGate", true);
  runToolHook(ws, 2, { name: "write_file", args: { Path: "sample.js" } });
  const transcriptPath = writeTranscript(ws, [{ type: "USER_INPUT", step_index: 0, content: "earlier" }]);
  const stop = (file) => jsonOutput(runHook(ws, { conversationId: "current", transcriptPath: file, lastUserInput: "current" }));
  assert.deepEqual(stop(transcriptPath), {});
  fs.appendFileSync(transcriptPath, "\n{");
  assert.deepEqual(stop(transcriptPath), {});
  assert.deepEqual(stop(path.join(ws.root, "missing")), {});
  assert.deepEqual(stop(undefined), {});
  assert.deepEqual(readTrace(ws), []);
});

test("Stop reviews an edit with its saved request even without a usable transcript", (t) => {
  const ws = makeWorkspace(t);
  setConfig(ws.cwd, "stopReviewGate", true);
  const input = { conversationId: "current", lastUserInput: "Check the job status." };
  const recordEdit = (index, file, request) => runToolHook(ws, index, {
    name: "edit_file", args: { Path: file }
  }, { lastUserInput: request });
  recordEdit(1, "known.js", "Fix the known issue.");
  recordEdit(2, "unattributed.js", undefined);
  assert.deepEqual(jsonOutput(runHook(ws, input)), {});

  const transcriptPath = writeTranscript(ws, [{ type: "USER_INPUT", step_index: 0, content: "Earlier request." }]);
  recordEdit(3, "second.js", "Fix another issue.");
  assert.deepEqual(jsonOutput(runHook(ws, { ...input, transcriptPath })), {});
  const prompts = readTrace(ws).filter(({ method }) => method === "turn/start").map((event) => event.params.input[0].text);
  assert.equal(prompts.length, 2);
  assert.match(prompts[0], /Fix the known issue[\s\S]*known\.js/);
  assert.match(prompts[1], /Fix another issue[\s\S]*second\.js/);
  assert.doesNotMatch(prompts.join("\n"), /unattributed\.js|Check the job status/);
});

test("Stop reviews a completed write task once even after its job and log are pruned", (t) => {
  const ws = makeWorkspace(t);
  setConfig(ws.cwd, "stopReviewGate", true);
  const release = path.join(ws.root, "write-release");
  fs.writeFileSync(release, "");
  const request = "Write the fixture file";
  const env = { TEST_CODEX_WRITE_RELEASE: release, TEST_CODEX_WRITE_FILE: path.join(ws.cwd, "pruned.js") };
  jsonOutput(runCli(ws, ["task", "--session-id", "current", "--write", "--json", "--", request], { env }));
  const [completed] = listJobs(ws.cwd);
  const jobFile = path.join(resolveStateDir(ws.cwd), "jobs", completed.id + ".json");
  assert.equal(completed.status, "completed");
  assert.equal(fs.existsSync(jobFile), true);
  jsonOutput(runCli(ws, ["task", "--session-id", "current", "--json", "--", "Inspect the worktree"]));
  for (let index = 0; index < 50; index++) {
    upsertJob(ws.cwd, { id: "other-job-" + index, sessionId: "another-chat", status: "completed" });
  }
  assert.equal(fs.existsSync(jobFile), false);
  assert.equal(fs.existsSync(completed.logFile), false);

  assert.deepEqual(jsonOutput(runHook(ws, { conversationId: "another-chat" })), {});
  assert.equal(listJobs(ws.cwd).filter(({ kind }) => kind === "stop-review").length, 0);
  assert.deepEqual(jsonOutput(runHook(ws, { conversationId: "current" })), {});
  assert.deepEqual(jsonOutput(runHook(ws, { conversationId: "current" })), {});
  const reviewJobs = listJobs(ws.cwd).filter(({ kind }) => kind === "stop-review");
  assert.deepEqual(reviewJobs.map(({ sessionId }) => sessionId), ["current"]);
  const reviews = readTrace(ws).filter(({ method, params }) =>
    method === "turn/start" && params.input[0].text.includes("Review the Antigravity edits in these scopes."));
  assert.equal(reviews.length, 1);
  assert.match(reviews[0].params.input[0].text, /Write the fixture file[\s\S]*pruned\.js/);
});
