import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { loadBrokerSession } from "../scripts/lib/broker-lifecycle.mjs";
import { listJobs, readResumeCandidate, resolveJobFile, upsertJob } from "../scripts/lib/state.mjs";
import { companionScript, jsonOutput, makeWorkspace, readTrace, runCli, waitUntil } from "./fixtures/workspace.mjs";

const inheritedSession = { env: { CODEX_COMPANION_SESSION_ID: "other" } };

function seedTask(workspace, sessionId, status) {
  const id = `task-${sessionId}-${status}`;
  upsertJob(workspace.cwd, {
    id, sessionId, status, title: id, kind: "task", jobClass: "task",
    threadId: status === "completed" ? `thread-${sessionId}` : null
  });
  return id;
}

test("job operations scope listing, references, resume candidates and cancellation to the selected session", (t) => {
  const workspace = makeWorkspace(t);
  const active = seedTask(workspace, "current", "queued");
  const finished = seedTask(workspace, "current", "completed");
  const otherActive = seedTask(workspace, "other", "queued");
  const otherFinished = seedTask(workspace, "other", "completed");
  const scoped = (command, ...args) =>
    runCli(workspace, [command, "--session-id", "current", "--json", ...args], inheritedSession);

  const status = jsonOutput(scoped("status", "--all"));
  assert.deepEqual(status.running.map(({ id }) => id), [active]);
  assert.equal(status.latestFinished.id, finished);
  assert.deepEqual(status.recent, []);
  assert.equal(jsonOutput(scoped("status", "task-current-q")).job.id, active);
  assert.equal(scoped("status", otherActive, "--wait").status, 1);

  assert.equal(jsonOutput(scoped("result")).job.id, finished);
  assert.equal(scoped("result", otherFinished).status, 1);

  const resume = jsonOutput(scoped("task-resume-candidate"));
  assert.equal(resume.sessionId, "current");
  assert.equal(resume.available, false);
  assert.equal(resume.candidate, null);
  assert.match(scoped("task", "--resume").stderr, /still running/);
  assert.equal(jsonOutput(runCli(workspace, ["task-resume-candidate", "--json"], inheritedSession)).candidate, null);
  assert.equal(jsonOutput(runCli(workspace, ["status", "--json"], inheritedSession)).running[0].id, otherActive);

  assert.equal(scoped("cancel", otherActive).status, 1);
  assert.equal(jsonOutput(scoped("cancel")).jobId, active);
  assert.equal(listJobs(workspace.cwd).find(({ id }) => id === active).status, "cancelled");
  assert.equal(listJobs(workspace.cwd).find(({ id }) => id === otherActive).status, "queued");
  const ready = jsonOutput(scoped("task-resume-candidate"));
  assert.equal(ready.available, true);
  assert.equal(ready.candidate.id, finished);
  assert.equal(ready.candidate.threadId, "thread-current");
  assert.equal(jsonOutput(runCli(workspace, ["cancel", "--json"], inheritedSession)).jobId, otherActive);
});

test("a corrupt record leaves other sessions' job commands usable", (t) => {
  const ws = makeWorkspace(t);
  const finished = seedTask(ws, "current", "completed");
  const corrupt = resolveJobFile(ws.cwd, seedTask(ws, "other", "completed"));
  const partialJson = '{"status":';
  fs.writeFileSync(corrupt, partialJson);
  const session = ["--session-id", "current", "--json"];

  assert.equal(jsonOutput(runCli(ws, ["status", ...session])).latestFinished.id, finished);
  assert.equal(jsonOutput(runCli(ws, ["result", finished, ...session])).storedJob.id, finished);
  assert.equal(jsonOutput(runCli(ws, ["task-resume-candidate", ...session])).candidate.id, finished);
  const executed = jsonOutput(runCli(ws, ["task", ...session, "--resume"]));
  assert.equal(executed.threadId, "thread-current");
  assert.equal(fs.readFileSync(corrupt, "utf8"), partialJson);
});

test("cancel falls back when the shared App Server never responds to the interrupt", { timeout: 15000 }, async (t) => {
  const ws = makeWorkspace(t);
  const session = ["--session-id", "current", "--json"];
  const { jobId } = jsonOutput(runCli(ws, ["task", ...session, "--background", "--", "Hold the fixture turn"], {
    env: { TEST_CODEX_IGNORE_INTERRUPT: "1" }
  }));
  const getJob = () => listJobs(ws.cwd).find(({ id }) => id === jobId);
  await waitUntil(() => getJob()?.turnId);
  const broker = loadBrokerSession(ws.cwd, { requireLivePid: true });
  assert.ok(broker);

  const cancelled = jsonOutput(runCli(ws, ["cancel", ...session, jobId]));
  assert.equal(cancelled.status, "cancelled");
  assert.equal(cancelled.turnInterruptAttempted, true);
  assert.equal(cancelled.turnInterrupted, false);
  assert.equal(getJob().status, "cancelled");
  assert.match(fs.readFileSync(getJob().logFile, "utf8"), /Timed out waiting for the shared Codex broker/);

  await waitUntil(() => !fs.existsSync(broker.pidFile));
  assert.equal(readTrace(ws).filter(({ method }) => method === "turn/interrupt").length, 1);
  assert.equal(jsonOutput(runCli(ws, ["task", ...session, "--", "Run after the broker recovers"])).status, 0);
});

test("cancel terminates a foreground worker and its dedicated App Server before a delayed write", {
  skip: process.platform === "win32",
  timeout: 15000
}, async (t) => {
  const ws = makeWorkspace(t);
  const session = ["--session-id", "current", "--json"];
  const active = jsonOutput(runCli(ws, ["task", ...session, "--background", "--", "Hold the fixture turn"]));
  await waitUntil(() => readTrace(ws).some(({ method }) => method === "turn/start"));

  const file = path.join(ws.cwd, "should-not-be-written.js");
  const release = path.join(ws.root, "release");
  const stopped = path.join(ws.root, "stopped");
  const foreground = spawn(process.execPath, [
    companionScript, "task", ...session, "--write", "--", "Write the fixture file"
  ], {
    cwd: ws.cwd,
    env: { ...ws.env, TEST_CODEX_WRITE_FILE: file, TEST_CODEX_WRITE_RELEASE: release, TEST_CODEX_STOPPED_FILE: stopped },
    stdio: "ignore"
  });
  const exited = once(foreground, "exit");
  try {
    await waitUntil(() => readTrace(ws).filter(({ method }) => method === "turn/start").length === 2);
    const { running } = jsonOutput(runCli(ws, ["status", ...session]));
    const job = running.find(({ id }) => id !== active.jobId);
    assert.ok(job.directProcessGroup);

    const cancelled = jsonOutput(runCli(ws, ["cancel", ...session, job.id]));
    assert.equal(cancelled.status, "cancelled");
    assert.equal(cancelled.turnInterruptAttempted, false);
    await waitUntil(() => fs.existsSync(stopped));
    fs.writeFileSync(release, "");
    assert.deepEqual(await exited, [null, "SIGTERM"]);
    assert.equal(fs.existsSync(file), false);
    assert.equal(listJobs(ws.cwd).find(({ id }) => id === job.id).status, "cancelled");
    assert.equal(listJobs(ws.cwd).find(({ id }) => id === active.jobId).status, "running");
  } finally {
    if (foreground.exitCode === null && foreground.signalCode === null) foreground.kill();
    runCli(ws, ["cancel", ...session, active.jobId]);
  }
});

test("foreground resume records the explicit session and picks its thread", (t) => {
  const workspace = makeWorkspace(t);
  seedTask(workspace, "current", "completed");
  seedTask(workspace, "other", "queued");
  const result = jsonOutput(runCli(workspace, [
    "task", "--session-id", "current", "--resume", "--json"
  ], inheritedSession));
  assert.equal(result.threadId, "thread-current");
  const job = listJobs(workspace.cwd).find(({ turnId }) => turnId === "test-turn");
  assert.equal(job.sessionId, "current");
});

test("pruning full results and logs keeps the latest thread resumable per session", (t) => {
  const ws = makeWorkspace(t);
  const session = ["--session-id", "current", "--json"];
  const original = jsonOutput(runCli(ws, ["task", ...session, "--", "First task"]));
  const latest = jsonOutput(runCli(ws, ["task", ...session, "--", "Second task"]));
  upsertJob(ws.cwd, {
    id: "legacy-stop", title: "Codex Stop Gate Review", jobClass: "task",
    status: "completed", sessionId: "current", threadId: "old-gate"
  });
  for (let index = 0; index < 55; index++) {
    upsertJob(ws.cwd, { id: "other-review-" + index, jobClass: "review", status: "completed", sessionId: "other" });
  }

  const records = listJobs(ws.cwd);
  assert.equal(records.length, 50);
  assert.ok(records.every(job => job.sessionId === "other"));
  assert.equal(fs.existsSync(resolveJobFile(ws.cwd, latest.jobId)), false);
  assert.equal(fs.existsSync(resolveJobFile(ws.cwd, latest.jobId).replace(/\.json$/, ".log")), false);
  assert.equal(runCli(ws, ["result", original.jobId, ...session]).status, 1);
  assert.equal(jsonOutput(runCli(ws, ["task-resume-candidate", ...session])).candidate.id, latest.jobId);
  assert.equal(jsonOutput(runCli(ws, ["task", "--resume", ...session])).threadId, latest.threadId);
});

test("75 distinct sessions keep only 50 full records plus active work and compact resume data", (t) => {
  const ws = makeWorkspace(t);
  const active = seedTask(ws, "active", "queued");
  for (let i = 0; i < 75; i++) {
    upsertJob(ws.cwd, {
      id: "task-" + i, sessionId: "chat-" + i, jobClass: "task", status: "completed",
      threadId: "thread-" + i, summary: "x".repeat(1000), result: { rawOutput: "private result" }
    });
  }
  const jobs = listJobs(ws.cwd);
  assert.equal(jobs.length, 51);
  assert.ok(jobs.some(job => job.id === active));
  for (let i = 0; i < 25; i++) {
    const candidate = readResumeCandidate(ws.cwd, "chat-" + i);
    assert.equal(candidate.threadId, "thread-" + i);
    assert.equal(candidate.result, undefined);
    assert.equal(candidate.summary.length, 256);
  }
  assert.equal(readResumeCandidate(ws.cwd, "unrelated"), null);
});

test("cross-session commands require opt-in and one exact ID, including while waiting", (t) => {
  const ws = makeWorkspace(t);
  const done = seedTask(ws, "other", "completed");
  const active = seedTask(ws, "other", "queued");
  const lookup = (command, ...args) =>
    runCli(ws, [command, "--session-id", "current", "--all-sessions", "--json", ...args]);
  for (const command of ["status", "result", "cancel"]) {
    assert.equal(lookup(command).status, 1);
    assert.equal(lookup(command, "task-other-" + (command === "cancel" ? "q" : "c")).status, 1);
    assert.equal(lookup(command, active, done).status, 1);
  }
  assert.equal(jsonOutput(lookup("status", done, "--wait")).job.id, done);
  assert.equal(jsonOutput(lookup("result", done)).job.id, done);
  assert.equal(jsonOutput(lookup("cancel", active)).jobId, active);
});

test("cross-session text hints preserve explicit scope and normal hints stay local", (t) => {
  const ws = makeWorkspace(t);
  const done = seedTask(ws, "other", "completed");
  const active = seedTask(ws, "other", "queued");
  const lookup = (command, id) => runCli(ws, [command, "--session-id", "current", "--all-sessions", id]);
  const report = lookup("status", done).stdout;
  assert.ok(report.includes(`/codex-result --all-sessions ${done}`));
  assert.match(report, /codex resume thread-other/);
  assert.ok(lookup("status", active).stdout.includes(`/codex-cancel --all-sessions ${active}`));
  assert.ok(lookup("result", active).stderr.includes(`/codex-status --all-sessions ${active}`));
  assert.ok(lookup("cancel", active).stdout.includes(`/codex-status --all-sessions ${active}`));
  assert.ok(runCli(ws, ["status", "--session-id", "other", done]).stdout.includes(`/codex-result ${done}`));
});

test("ephemeral reviews show their thread ID without a resume command", (t) => {
  const ws = makeWorkspace(t);
  for (const kind of ["review", "adversarial-review"]) {
    upsertJob(ws.cwd, {
      id: kind, kind, jobClass: "review", status: "completed", sessionId: "current",
      threadId: "temporary-thread", rendered: "Review complete"
    });
    for (const command of ["status", "result"]) {
      const output = runCli(ws, [command, "--session-id", "current", kind]).stdout;
      assert.match(output, /temporary-thread/);
      assert.doesNotMatch(output, /codex resume/);
    }
  }
});

test("invalid records do not break prefix lookup or redirect cleanup to a healthy job", (t) => {
  const ws = makeWorkspace(t);
  const save = (name, data) => fs.writeFileSync(resolveJobFile(ws.cwd, name), JSON.stringify(data));
  for (let i = 0; i < 49; i++) upsertJob(ws.cwd, { id: "review-" + i, status: "completed" });
  const base = { sessionId: "current", status: "completed", updatedAt: "2000-01-01" };
  save("missing", base);
  save("broken", { ...base, id: "broken", status: "unknown" });
  save("copy", { ...base, id: "good-task" });
  upsertJob(ws.cwd, { id: "good-task", status: "completed", sessionId: "current" });
  assert.equal(listJobs(ws.cwd).length, 50);
  assert.equal(jsonOutput(runCli(ws, ["result", "good", "--session-id", "current", "--json"])).job.id, "good-task");
  for (const id of ["missing", "broken", "copy", "good-task"]) assert.ok(fs.existsSync(resolveJobFile(ws.cwd, id)));
});

test("background resume propagates the explicit session to the detached worker", (t) => {
  const workspace = makeWorkspace(t);
  seedTask(workspace, "current", "completed");
  seedTask(workspace, "other", "queued");
  const launch = jsonOutput(runCli(workspace, [
    "task", "--session-id", "current", "--background", "--resume", "--json"
  ], inheritedSession));
  const { job } = jsonOutput(runCli(workspace, [
    "status", launch.jobId, "--session-id", "current", "--wait", "--timeout-ms", "6000", "--poll-interval-ms", "100", "--json"
  ], inheritedSession));
  assert.equal(job.status, "completed");
  assert.equal(job.threadId, "thread-current");
  const resume = readTrace(workspace).find(({ method }) => method === "thread/resume");
  assert.equal(resume.sessionId, "current");
});

test("a terminated worker becomes a failed job and leaves a resumable thread", async (t) => {
  const ws = makeWorkspace(t);
  const session = ["--session-id", "current", "--json"];
  const { jobId } = jsonOutput(runCli(ws, ["task", ...session, "--background", "--", "Hold the fixture turn"]));
  const getJob = () => listJobs(ws.cwd).find((job) => job.id === jobId);
  await waitUntil(() => {
    const job = getJob();
    return job?.status === "running" && job.pid && readTrace(ws).some(({ method }) => method === "turn/start");
  });
  process.kill(getJob().pid, "SIGKILL");

  const failed = jsonOutput(runCli(ws, [
    "status", jobId, ...session, "--wait", "--timeout-ms", "6000", "--poll-interval-ms", "100"
  ]));
  assert.equal(failed.waitTimedOut, false);
  assert.equal(failed.job.status, "failed");
  assert.equal(failed.job.pid, null);
  assert.match(failed.job.errorMessage, /worker exited/);
  const result = jsonOutput(runCli(ws, ["result", jobId, ...session]));
  assert.equal(result.storedJob.status, "failed");
  await waitUntil(() => readTrace(ws).some(({ method }) => method === "turn/interrupt"));

  const resumed = jsonOutput(runCli(ws, ["task", "--resume", ...session]));
  assert.equal(resumed.threadId, "new-thread");
  assert.equal(getJob().status, "failed");
});

test("setup accepts an explicit session while keeping gate configuration per repository", (t) => {
  const workspace = makeWorkspace(t);
  const setup = jsonOutput(runCli(workspace, [
    "setup", "--session-id", "current", "--enable-review-gate", "--json"
  ], inheritedSession));
  assert.equal(setup.sessionId, "current");
  assert.equal(setup.reviewGateEnabled, true);
  const status = jsonOutput(runCli(workspace, ["status", "--json"], inheritedSession));
  assert.equal(status.needsReview, true);
});

test("both review commands record their job in the explicit session", (t) => {
  const workspace = makeWorkspace(t);
  execFileSync("git", ["init", "-q"], { cwd: workspace.cwd });
  for (const command of ["review", "adversarial-review"]) {
    jsonOutput(runCli(workspace, [
      command, "--scope", "working-tree", "--session-id", "current", "--json"
    ], inheritedSession));
  }
  const jobs = listJobs(workspace.cwd);
  assert.equal(jobs.length, 2);
  for (const job of jobs) {
    assert.equal(job.sessionId, "current");
    assert.equal(job.jobClass, "review");
    assert.equal(job.status, "completed");
  }
});

test("adversarial review honors the explicit base in a dirty worktree and preserves focus text", (t) => {
  const workspace = makeWorkspace(t);
  const git = (...args) => execFileSync("git", args, { cwd: workspace.cwd });
  git("init", "-q", "-b", "main");
  git("-c", "user.name=Test", "-c", "user.email=test@example.com",
    "commit", "-q", "--allow-empty", "--no-gpg-sign", "-m", "Initial commit");
  git("switch", "-q", "-c", "feature");
  fs.writeFileSync(path.join(workspace.cwd, "working-tree.txt"), "Local work\n");

  const focus = '--scope working-tree appears in the docs. Check "retry behavior".';
  const review = jsonOutput(runCli(workspace, [
    "adversarial-review", "--session-id", "current", "--json", "--base", "main", "--", focus
  ], inheritedSession));

  assert.equal(review.target.mode, "branch");
  assert.equal(review.target.baseRef, "main");
  const turn = readTrace(workspace).find(({ method }) => method === "turn/start");
  assert.ok(turn.params.input[0].text.includes(focus));
  assert.equal(listJobs(workspace.cwd)[0].sessionId, "current");
});
