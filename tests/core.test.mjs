import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { parseArgs, splitRawArgumentString } from "../scripts/lib/args.mjs";
import { createBrokerEndpoint, parseBrokerEndpoint } from "../scripts/lib/broker-endpoint.mjs";
import { detectDefaultBranch, getWorkingTreeState, resolveReviewTarget } from "../scripts/lib/git.mjs";
import { buildStatusSnapshot, readStoredJob } from "../scripts/lib/job-control.mjs";
import { renderJobStatusReport, renderStoredJobResult } from "../scripts/lib/render.mjs";
import { getConfig, listJobs, resolveStateDir, setConfig, upsertJob } from "../scripts/lib/state.mjs";
import { createJobRecord, runTrackedJob } from "../scripts/lib/tracked-jobs.mjs";
import { makeWorkspace } from "./fixtures/workspace.mjs";

test("arguments handle aliases, inline values, quotes, and passthrough", () => {
  const argv = splitRawArgumentString(String.raw`-C "a folder" --session-id=one --json=false -- 'keep this' a\ b --write`);
  assert.deepEqual(parseArgs(argv, {
    valueOptions: ["cwd", "session-id"],
    booleanOptions: ["json", "write"],
    aliasMap: { C: "cwd" }
  }), {
    options: { cwd: "a folder", "session-id": "one", json: false },
    positionals: ["keep this", "a b", "--write"]
  });
  assert.throws(() => parseArgs(["--session-id"], { valueOptions: ["session-id"] }), /Missing value/);
});

test("state uses CODEX_COMPANION_DATA and isolates repositories with the same basename", (t) => {
  const { root, cwd, data } = makeWorkspace(t);
  const otherRepo = path.join(root, "other", "repo");
  fs.mkdirSync(otherRepo, { recursive: true });
  assert.equal(path.dirname(resolveStateDir(cwd)), path.join(data, "state"));
  assert.notEqual(resolveStateDir(cwd), resolveStateDir(otherRepo));
  setConfig(cwd, "stopReviewGate", true);
  assert.equal(getConfig(cwd).stopReviewGate, true);
  assert.equal(getConfig(otherRepo).stopReviewGate, false);
});

test("state resolves for a workspace that does not exist yet", (t) => {
  const { root, data } = makeWorkspace(t);
  const missing = path.join(root, "missing");
  const stateDir = resolveStateDir(missing);
  assert.equal(path.dirname(stateDir), path.join(data, "state"));
  assert.match(path.basename(stateDir), /^missing-[0-9a-f]{16}$/);
  assert.ok(fs.statSync(stateDir).isDirectory());
  assert.equal(fs.existsSync(missing), false);
});

test("listJobs ignores null and other non-record job files", (t) => {
  const { cwd } = makeWorkspace(t);
  const job = upsertJob(cwd, { id: "valid", status: "completed" });
  const jobsDir = path.join(resolveStateDir(cwd), "jobs");
  fs.writeFileSync(path.join(jobsDir, "null.json"), "null");
  fs.writeFileSync(path.join(jobsDir, "string.json"), '"invalid"');
  fs.writeFileSync(path.join(jobsDir, "array.json"), "[]");
  assert.deepEqual(listJobs(cwd), [job]);
});

test("tracked jobs persist running and completed states and render stored output", async (t) => {
  const { cwd } = makeWorkspace(t);
  const job = createJobRecord({
    id: "test-task",
    workspaceRoot: cwd,
    title: "Test task",
    jobClass: "task",
    kind: "task"
  }, { sessionId: "test-session" });
  await runTrackedJob(job, async () => {
    const snapshot = buildStatusSnapshot(cwd, { sessionId: "test-session" });
    assert.equal(snapshot.running[0].id, job.id);
    assert.match(renderJobStatusReport(snapshot.running[0]), /\/codex-cancel test-task/);
    return { exitStatus: 0, threadId: "thread", payload: { status: 0 }, rendered: "Final text", summary: "Done" };
  });
  const snapshot = buildStatusSnapshot(cwd, { sessionId: "test-session" });
  assert.equal(snapshot.running.length, 0);
  assert.equal(snapshot.latestFinished.status, "completed");
  const stored = readStoredJob(cwd, job.id);
  assert.equal(stored.threadId, "thread");
  assert.match(renderStoredJobResult(snapshot.latestFinished, stored), /Final text/);
});

test("Git helpers detect the default branch and classify worktree changes", (t) => {
  const { cwd } = makeWorkspace(t);
  const git = (...args) => execFileSync("git", args, { cwd, stdio: "pipe" });
  git("init", "-b", "main");
  fs.writeFileSync(path.join(cwd, "tracked.txt"), "original\n");
  git("add", "tracked.txt");
  git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "-m", "Initial");
  assert.equal(detectDefaultBranch(cwd), "main");
  assert.equal(resolveReviewTarget(cwd).mode, "branch");
  fs.writeFileSync(path.join(cwd, "tracked.txt"), "updated\n");
  fs.writeFileSync(path.join(cwd, "untracked.txt"), "new\n");
  assert.deepEqual(getWorkingTreeState(cwd), {
    staged: [], unstaged: ["tracked.txt"], untracked: ["untracked.txt"], isDirty: true
  });
  assert.equal(resolveReviewTarget(cwd).mode, "working-tree");
});

test("broker endpoints round-trip on Unix and Windows and reject invalid forms", () => {
  assert.deepEqual(parseBrokerEndpoint(createBrokerEndpoint("/tmp/runtime", "linux")), {
    kind: "unix", path: path.join("/tmp/runtime", "broker.sock")
  });
  assert.deepEqual(parseBrokerEndpoint(createBrokerEndpoint(String.raw`C:\tmp\test runtime`, "win32")), {
    kind: "pipe", path: String.raw`\\.\pipe\test-runtime-codex-app-server`
  });
  assert.throws(() => parseBrokerEndpoint("unix:"), /missing its path/);
  assert.throws(() => parseBrokerEndpoint("tcp:1234"), /Unsupported/);
});
