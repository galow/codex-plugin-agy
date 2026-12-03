import assert from "node:assert/strict";
import { execFile, execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import { listJobs, setConfig, upsertJob } from "../scripts/lib/state.mjs";
import { companionScript, hookScript, jsonOutput, makeWorkspace, readTrace, runCli, runScript, runToolHook, waitUntil, writeTranscript } from "./fixtures/workspace.mjs";

const exec = promisify(execFile);

function runHook(workspace, input, env) {
  const payload = { cwd: workspace.cwd, terminationReason: "NO_TOOL_CALL", ...input };
  return runScript(workspace, hookScript, [], { input: JSON.stringify(payload), env });
}

test("stop hook skips non-normal termination, active continuation, non-idle turns and disabled gate", (t) => {
  const workspace = makeWorkspace(t);
  assert.deepEqual(jsonOutput(runHook(workspace, {})), {});
  setConfig(workspace.cwd, "stopReviewGate", true);
  for (const input of [
    { terminationReason: "USER_CANCELED" },
    { terminationReason: "ERROR" },
    { terminationReason: "MAX_INVOCATIONS" },
    { continuationActive: true },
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
  runToolHook(workspace, "PostToolUse", 5, { name: "edit_file", args: { Path: "settlement.js" } });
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

test("read-only shell commands leave a previously dirty worktree outside the review", (t) => {
  const ws = makeWorkspace(t);
  const git = (...args) => execFileSync("git", args, { cwd: ws.cwd, stdio: "pipe" });
  git("init");
  setConfig(ws.cwd, "stopReviewGate", true);
  fs.writeFileSync(path.join(ws.cwd, "earlier.js"), "prior work\n");
  const request = "Check this change";
  const transcriptPath = writeTranscript(ws, [
    { type: "USER_INPUT", step_index: 0, content: request },
    { type: "USER_INPUT", step_index: 5, content: `<USER_REQUEST>\n${request}\n</USER_REQUEST>` }
  ]);
  const edit = { name: "edit_file", args: { Path: "earlier.js" } };
  runToolHook(ws, "PostToolUse", 2, edit);
  runToolHook(ws, "PostToolUse", 6, edit, { error: "edit failed" });
  runToolHook(ws, "PostToolUse", 7, edit, { conversationId: "another-chat" });
  const shell = { id: "read", name: "run_command" };
  runToolHook(ws, "PreToolUse", 8, shell);
  git("status", "--short");
  runToolHook(ws, "PostToolUse", 9, shell);
  assert.deepEqual(jsonOutput(runHook(ws, { conversationId: "current", transcriptPath, lastUserInput: request })), {});
  assert.deepEqual(listJobs(ws.cwd), []);
  assert.deepEqual(readTrace(ws), []);
});

test("shell evidence includes only changed paths, including a change committed by the command", (t) => {
  const ws = makeWorkspace(t);
  const git = (...args) => execFileSync("git", args, { cwd: ws.cwd, stdio: "pipe" });
  git("init");
  fs.writeFileSync(path.join(ws.cwd, "tracked.js"), "original");
  git("add", "tracked.js");
  git("-c", "user.name=Sample", "-c", "user.email=sample@example.invalid", "commit", "-m", "Initial");
  fs.writeFileSync(path.join(ws.cwd, "unrelated.js"), "older");
  setConfig(ws.cwd, "stopReviewGate", true);
  const transcriptPath = writeTranscript(ws, [{ type: "USER_INPUT", step_index: 0, content: "fix" }]);
  const shell = { id: "coding-command", name: "run_command" };
  runToolHook(ws, "PreToolUse", 3, shell);
  fs.writeFileSync(path.join(ws.cwd, "tracked.js"), "updated");
  git("-c", "user.name=Sample", "-c", "user.email=sample@example.invalid", "commit", "-am", "Update");
  fs.writeFileSync(path.join(ws.cwd, "new.js"), "new");
  runToolHook(ws, "PostToolUse", 4, shell);
  jsonOutput(runHook(ws, { conversationId: "current", transcriptPath, lastUserInput: "fix" }));
  const prompt = readTrace(ws).find(event => event.method === "turn/start").params.input[0].text;
  assert.match(prompt, /tracked\.js/);
  assert.match(prompt, /new\.js/);
  assert.doesNotMatch(prompt, /unrelated\.js/);
});

test("a detached shell write is reviewed once under its original request after a later stop", async (t) => {
  const ws = makeWorkspace(t);
  execFileSync("git", ["init", "-q"], { cwd: ws.cwd });
  const release = path.join(ws.root, "release");
  const edited = path.join(ws.cwd, "background.js");
  const env = { TEST_CODEX_WRITE_RELEASE: release, TEST_CODEX_WRITE_FILE: edited, TEST_CODEX_SHELL_WRITE: "1" };
  fs.writeFileSync(path.join(ws.cwd, "previous.js"), "Unrelated earlier work\n");
  setConfig(ws.cwd, "stopReviewGate", true);
  const request = "Fix the settlement calculation.";
  const firstTurn = { type: "USER_INPUT", step_index: 0, content: request };
  const transcriptPath = writeTranscript(ws, [firstTurn]);
  const launch = { id: "launch", name: "run_command" };
  let jobId;
  try {
    runToolHook(ws, "PreToolUse", 1, launch);
    ({ jobId } = jsonOutput(runCli(ws, ["task", "--session-id", "current", "--background", "--write", "--json", "--", "Write the fixture file"], { env })));
    runToolHook(ws, "PostToolUse", 2, launch);
    await waitUntil(() => readTrace(ws).some(({ method }) => method === "turn/start"));
    const query = { id: "poll", name: "run_command", args: {
      CommandLine: `node "${companionScript}" status --session-id current ${jobId}`
    } };
    runToolHook(ws, "PreToolUse", 3, query);
    const status = jsonOutput(runCli(ws, ["status", jobId, "--session-id", "current", "--json"]));
    assert.equal(status.job.status, "running");
    runToolHook(ws, "PostToolUse", 4, query);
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
  const resultTool = { id: "result", name: "run_command" };
  runToolHook(ws, "PreToolUse", 6, resultTool);
  jsonOutput(runCli(ws, ["result", "--session-id", "current", "--json", jobId]));
  runToolHook(ws, "PostToolUse", 7, resultTool);
  const stop = (conversationId) => jsonOutput(runHook(ws, { conversationId, transcriptPath, lastUserInput: nextRequest }));
  stop("another-chat");
  assert.equal(listJobs(ws.cwd).filter((job) => job.kind === "stop-review").length, 0);
  stop("current");
  stop("current");
  assert.equal(listJobs(ws.cwd).filter((job) => job.kind === "stop-review").length, 1);
  const prompts = readTrace(ws).filter((event) => event.method === "turn/start").map((event) => event.params.input[0].text);
  const review = prompts.find((prompt) => prompt.includes("background.js"));
  assert.match(review, /Fix the settlement calculation\./);
  assert.doesNotMatch(review, /Show the task result/);
  assert.doesNotMatch(review, /previous\.js/);
});

test("a task registered after PostToolUse can still be reviewed", async (t) => {
  const ws = makeWorkspace(t);
  setConfig(ws.cwd, "stopReviewGate", true);
  const request = "Write the fixture file";
  const transcriptPath = writeTranscript(ws, [{ type: "USER_INPUT", step_index: 0, content: request }]);
  const shell = { id: "late-job", name: "run_command" };
  const release = path.join(ws.root, "release");
  const edited = path.join(ws.cwd, "late.js");
  fs.writeFileSync(release, "");

  runToolHook(ws, "PreToolUse", 1, shell);
  runToolHook(ws, "PostToolUse", 2, shell);
  const { jobId } = jsonOutput(runCli(ws, [
    "task", "--session-id", "current", "--background", "--write", "--json", "--", request
  ], { env: { TEST_CODEX_WRITE_RELEASE: release, TEST_CODEX_WRITE_FILE: edited } }));
  await waitUntil(() => listJobs(ws.cwd).some((job) => job.id === jobId && job.status === "completed"));

  const stop = (conversationId) => jsonOutput(runHook(ws, { conversationId, transcriptPath, lastUserInput: request }));
  stop("another-chat");
  assert.equal(listJobs(ws.cwd).filter((job) => job.kind === "stop-review").length, 0);
  stop("current");
  stop("current");
  assert.equal(listJobs(ws.cwd).filter((job) => job.kind === "stop-review").length, 1);
  const review = readTrace(ws).filter(({ method }) => method === "turn/start").at(-1).params.input[0].text;
  assert.match(review, /late\.js/);
  assert.match(review, /Write the fixture file/);
});

test("a background task cannot claim shell changes that overlap a different chat's edit", async (t) => {
  const ws = makeWorkspace(t);
  execFileSync("git", ["init", "-q"], { cwd: ws.cwd });
  setConfig(ws.cwd, "stopReviewGate", true);
  const release = path.join(ws.root, "release");
  const edited = path.join(ws.cwd, "background.js");
  const { jobId } = jsonOutput(runCli(ws, [
    "task", "--session-id", "current", "--background", "--write", "--json", "--", "Write the fixture file"
  ], { env: { TEST_CODEX_WRITE_RELEASE: release, TEST_CODEX_WRITE_FILE: edited, TEST_CODEX_SHELL_WRITE: "1" } }));
  try {
    await waitUntil(() => readTrace(ws).some(({ method }) => method === "turn/start"));
    const foreign = { conversationId: "another-chat" };
    const tool = { id: "foreign-edit", name: "write_file", args: { Path: "foreign.js" } };
    runToolHook(ws, "PreToolUse", 1, tool, foreign);
    fs.writeFileSync(path.join(ws.cwd, "foreign.js"), "From another chat.\n");
    runToolHook(ws, "PostToolUse", 2, tool, foreign);
  } finally {
    fs.writeFileSync(release, "");
  }
  await waitUntil(() => listJobs(ws.cwd).some((job) => job.id === jobId && job.status === "completed"));
  const result = jsonOutput(runCli(ws, ["result", jobId, "--session-id", "current", "--json"]));
  assert.deepEqual(result.storedJob.result.touchedFiles, []);
  assert.ok(fs.existsSync(edited));
});

test("Stop retains the original edits until review returns a valid decision", (t) => {
  const ws = makeWorkspace(t);
  setConfig(ws.cwd, "stopReviewGate", true);
  const initial = { type: "USER_INPUT", step_index: 0, content: "Fix the settlement code." };
  const transcriptPath = writeTranscript(ws, [initial]);
  runToolHook(ws, "PostToolUse", 1, { name: "edit_file", args: { Path: "settlement.js" } });
  const stop = (request, env) => runHook(ws, {
    conversationId: "current", transcriptPath, lastUserInput: request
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
  assert.match(jsonOutput(stop(followUp.content, env)).reason, /fixture finding/);
  assert.deepEqual(jsonOutput(stop(followUp.content, env)), {});
  const prompts = readTrace(ws).filter(({ method }) => method === "turn/start").map((event) => event.params.input[0].text);
  assert.equal(prompts.length, 2);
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
  const edits = (index, file) => runToolHook(ws, "PostToolUse", index, { name: "edit_file", args: { Path: file } });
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

test("overlapping tools in another chat cannot supply shell evidence", (t) => {
  const ws = makeWorkspace(t);
  execFileSync("git", ["init"], { cwd: ws.cwd, stdio: "pipe" });
  setConfig(ws.cwd, "stopReviewGate", true);
  const transcriptPath = writeTranscript(ws, [{ type: "USER_INPUT", step_index: 0, content: "Review this task" }]);
  const read = { id: "read", name: "run_command" };
  const foreignEdit = { id: "edit", name: "edit_file", args: { Path: "foreign.js" } };
  const foreign = { conversationId: "another-chat" };

  runToolHook(ws, "PreToolUse", 1, foreignEdit, foreign);
  runToolHook(ws, "PreToolUse", 2, read);
  fs.writeFileSync(path.join(ws.cwd, "foreign.js"), "From another chat\n");
  runToolHook(ws, "PostToolUse", 3, read);
  runToolHook(ws, "PostToolUse", 4, foreignEdit, foreign);

  const foreignShell = { id: "foreign-shell", name: "run_command" };
  runToolHook(ws, "PreToolUse", 5, read);
  runToolHook(ws, "PreToolUse", 6, foreignShell, foreign);
  fs.writeFileSync(path.join(ws.cwd, "foreign-shell.js"), "From another terminal\n");
  runToolHook(ws, "PostToolUse", 7, foreignShell, foreign);
  runToolHook(ws, "PostToolUse", 8, read);

  const stop = (conversationId) => jsonOutput(runHook(ws, { conversationId, transcriptPath, lastUserInput: "Review this task" }));
  stop("current");
  assert.deepEqual(readTrace(ws), []);

  stop("another-chat");
  const prompt = readTrace(ws).find((event) => event.method === "turn/start").params.input[0].text;
  assert.match(prompt, /foreign\.js/);
  assert.doesNotMatch(prompt, /foreign-shell\.js/);
});

test("a pre-existing foreign Codex writer invalidates a shell snapshot until it finishes", (t) => {
  const ws = makeWorkspace(t);
  execFileSync("git", ["init"], { cwd: ws.cwd, stdio: "pipe" });
  setConfig(ws.cwd, "stopReviewGate", true);
  const transcriptPath = writeTranscript(ws, [{ type: "USER_INPUT", step_index: 0, content: "Review this task" }]);
  upsertJob(ws.cwd, { id: "task-foreign", sessionId: "foreign", write: true, jobClass: "task", status: "running" });
  const read = { id: "read", name: "run_command" };
  runToolHook(ws, "PreToolUse", 1, read);
  fs.writeFileSync(path.join(ws.cwd, "foreign.js"), "Background write\n");
  upsertJob(ws.cwd, { id: "task-foreign", status: "completed", result: { touchedFiles: ["foreign.js"] } });
  runToolHook(ws, "PostToolUse", 2, read);
  const stop = () => jsonOutput(runHook(ws, { conversationId: "current", transcriptPath, lastUserInput: "Review this task" }));
  stop();
  assert.deepEqual(readTrace(ws), []);

  const cancelled = { id: "cancelled", name: "run_command" };
  runToolHook(ws, "PreToolUse", 3, cancelled, { conversationId: "foreign" });
  jsonOutput(runHook(ws, { conversationId: "foreign", terminationReason: "USER_CANCELED", fullyIdle: true }));
  runToolHook(ws, "PreToolUse", 4, read);
  fs.writeFileSync(path.join(ws.cwd, "current.js"), "Current write\n");
  runToolHook(ws, "PostToolUse", 5, read);
  stop();
  const prompt = readTrace(ws).find((event) => event.method === "turn/start").params.input[0].text;
  assert.match(prompt, /current\.js/);
  assert.doesNotMatch(prompt, /foreign\.js/);
});

test("missing, malformed or stale transcripts never trigger a review", (t) => {
  const ws = makeWorkspace(t);
  setConfig(ws.cwd, "stopReviewGate", true);
  runToolHook(ws, "PostToolUse", 2, { name: "write_file", args: { Path: "sample.js" } });
  const transcriptPath = writeTranscript(ws, [{ type: "USER_INPUT", step_index: 0, content: "earlier" }]);
  const stop = (file) => jsonOutput(runHook(ws, { conversationId: "current", transcriptPath: file, lastUserInput: "current" }));
  assert.deepEqual(stop(transcriptPath), {});
  fs.appendFileSync(transcriptPath, "\n{");
  assert.deepEqual(stop(transcriptPath), {});
  assert.deepEqual(stop(path.join(ws.root, "missing")), {});
  assert.deepEqual(stop(undefined), {});
  assert.deepEqual(readTrace(ws), []);
});
