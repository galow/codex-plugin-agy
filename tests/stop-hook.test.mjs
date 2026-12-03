import assert from "node:assert/strict";
import test from "node:test";
import { listJobs, setConfig, upsertJob } from "../scripts/lib/state.mjs";
import { hookScript, jsonOutput, makeWorkspace, readTrace, runScript } from "./fixtures/workspace.mjs";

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
  const result = runHook(workspace, {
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
  assert.match(turn.params.input[0].text, /Return ALLOW if you find no direct code changes related to the request/);
});
