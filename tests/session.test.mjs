import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import test from "node:test";
import { listJobs, upsertJob } from "../scripts/lib/state.mjs";
import { jsonOutput, makeWorkspace, readTrace, runCli } from "./fixtures/workspace.mjs";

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
  assert.equal(resume.candidate.id, finished);
  assert.equal(resume.candidate.threadId, "thread-current");
  assert.equal(jsonOutput(runCli(workspace, ["task-resume-candidate", "--json"], inheritedSession)).candidate.id, otherFinished);
  assert.equal(jsonOutput(runCli(workspace, ["status", "--json"], inheritedSession)).running[0].id, otherActive);

  assert.equal(scoped("cancel", otherActive).status, 1);
  assert.equal(jsonOutput(scoped("cancel")).jobId, active);
  assert.equal(listJobs(workspace.cwd).find(({ id }) => id === active).status, "cancelled");
  assert.equal(listJobs(workspace.cwd).find(({ id }) => id === otherActive).status, "queued");
  assert.equal(jsonOutput(runCli(workspace, ["cancel", "--json"], inheritedSession)).jobId, otherActive);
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
