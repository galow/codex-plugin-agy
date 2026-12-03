import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";

export const companionScript = fileURLToPath(new URL("../../scripts/codex-companion.mjs", import.meta.url));
export const hookScript = fileURLToPath(new URL("../../scripts/stop-review-gate-hook.mjs", import.meta.url));
export const brokerScript = fileURLToPath(new URL("../../scripts/app-server-broker.mjs", import.meta.url));

export function makeWorkspace(t) {
  // Keep Unix socket paths shorter than the platform's sockaddr_un limit.
  const root = fs.mkdtempSync(path.join(process.platform === "win32" ? os.tmpdir() : "/tmp", "cxc-test-"));
  const cwd = path.join(root, "repo");
  const bin = path.join(root, "bin");
  const data = path.join(root, "data");
  const trace = path.join(root, "trace.jsonl");
  fs.mkdirSync(cwd);
  fs.mkdirSync(bin);
  const fakeCodex = fileURLToPath(new URL("./fake-codex.mjs", import.meta.url));
  if (process.platform === "win32") {
    fs.writeFileSync(path.join(bin, "codex.cmd"), `@"${process.execPath}" "${fakeCodex}" %*\r\n`);
  } else {
    fs.symlinkSync(fakeCodex, path.join(bin, "codex"));
  }

  const previousData = process.env.CODEX_COMPANION_DATA;
  process.env.CODEX_COMPANION_DATA = data;
  const env = {
    ...process.env,
    TMPDIR: root,
    TMP: root,
    PATH: [bin, path.dirname(process.execPath), process.env.PATH].join(path.delimiter),
    TEST_CODEX_TRACE: trace
  };
  delete env.ANTIGRAVITY_CONVERSATION_ID;
  delete env.CODEX_COMPANION_SESSION_ID;
  delete env.CODEX_COMPANION_APP_SERVER_ENDPOINT;
  delete env.CODEX_COMPANION_BROKER_IDLE_TIMEOUT_MS;

  t.after(() => {
    spawnSync(process.execPath, [companionScript, "shutdown"], { cwd, env, timeout: 6000 });
    if (previousData === undefined) {
      delete process.env.CODEX_COMPANION_DATA;
    } else {
      process.env.CODEX_COMPANION_DATA = previousData;
    }
    fs.rmSync(root, { recursive: true, force: true });
  });

  return { root, cwd, data, env, trace };
}

export function runScript(workspace, script, args, { input = "", env = {} } = {}) {
  const result = spawnSync(process.execPath, [script, ...args], {
    cwd: workspace.cwd,
    env: { ...workspace.env, ...env },
    input,
    encoding: "utf8",
    timeout: 10000
  });
  assert.ifError(result.error);
  return result;
}

export function runCli(workspace, args, options) {
  return runScript(workspace, companionScript, args, options);
}

export function jsonOutput(result) {
  assert.equal(result.status, 0, result.stderr);
  return JSON.parse(result.stdout);
}

export function readTrace(workspace) {
  if (!fs.existsSync(workspace.trace)) {
    return [];
  }
  return fs.readFileSync(workspace.trace, "utf8").trim().split("\n").map(JSON.parse);
}

export async function waitUntil(check, timeout = 5000) {
  const deadline = Date.now() + timeout;
  while (!check()) {
    assert.ok(Date.now() < deadline, "Timed out waiting for fixture state.");
    await delay(20);
  }
}

export function writeTranscript(workspace, steps) {
  const file = path.join(workspace.root, "transcript.jsonl");
  fs.writeFileSync(file, steps.map((step) => JSON.stringify(step)).join("\n"));
  return file;
}

export function runToolHook(workspace, hookEventName, stepIdx, toolCall, extra = {}) {
  const script = fileURLToPath(new URL("../../scripts/review-tool-hook.mjs", import.meta.url));
  const pre = hookEventName === "PreToolUse";
  const input = { cwd: workspace.cwd, conversationId: "current", hookEventName, stepIdx, toolCall, ...extra };
  const result = runScript(workspace, script, [pre ? "pre" : "post"], { input: JSON.stringify(input) });
  assert.equal(result.stderr, "");
  assert.deepEqual(jsonOutput(result), pre ? { decision: "allow" } : {});
}
