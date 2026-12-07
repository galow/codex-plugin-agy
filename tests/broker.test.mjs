import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { createBrokerEndpoint, parseBrokerEndpoint } from "../scripts/lib/broker-endpoint.mjs";
import { ensureBrokerSession, loadBrokerSession, saveBrokerSession, waitForBrokerEndpoint } from "../scripts/lib/broker-lifecycle.mjs";
import { brokerScript, jsonOutput, makeWorkspace, readTrace, runCli, waitUntil } from "./fixtures/workspace.mjs";

function startBroker(t, workspace, { args = [], env = {} } = {}) {
  const endpoint = createBrokerEndpoint(workspace.root);
  const pidFile = path.join(workspace.root, "broker.pid");
  const child = spawn(process.execPath, [
    brokerScript, "serve", "--endpoint", endpoint, "--pid-file", pidFile, ...args
  ], { cwd: workspace.cwd, env: { ...workspace.env, ...env }, stdio: ["ignore", "ignore", "pipe"] });
  const exit = once(child, "exit");
  let stderr = "";
  child.stderr.setEncoding("utf8").on("data", (chunk) => { stderr += chunk; });
  t.after(async () => {
    child.kill();
    await exit;
  });
  return { endpoint, pidFile, child, exit, stderr: () => stderr };
}

async function assertCleanExit(broker) {
  await waitUntil(() => broker.child.exitCode !== null || broker.child.signalCode !== null);
  assert.deepEqual(await broker.exit, [0, null], broker.stderr());
  assert.equal(fs.existsSync(broker.pidFile), false);
  const target = parseBrokerEndpoint(broker.endpoint);
  if (target.kind === "unix") {
    assert.equal(fs.existsSync(target.path), false);
  }
}

test("broker honors the CLI idle timeout and cleans its endpoint and PID", async (t) => {
  const workspace = makeWorkspace(t);
  const broker = startBroker(t, workspace, {
    args: ["--idle-timeout-ms", "200"],
    env: { CODEX_COMPANION_BROKER_IDLE_TIMEOUT_MS: "0" }
  });
  // An idle broker may already have exited when the test process is scheduled.
  await assertCleanExit(broker);
  assert.ok(readTrace(workspace).some(({ method }) => method === "initialize"));
});

test("broker stays up with an open client or request and starts its environment-configured idle timer afterwards", async (t) => {
  const workspace = makeWorkspace(t);
  const idleTimeoutMs = 1000;
  const broker = startBroker(t, workspace, {
    env: { CODEX_COMPANION_BROKER_IDLE_TIMEOUT_MS: String(idleTimeoutMs) }
  });
  await waitUntil(() => fs.existsSync(broker.pidFile));
  const socket = net.createConnection({ path: parseBrokerEndpoint(broker.endpoint).path });
  t.after(() => socket.destroy());
  await once(socket, "connect");
  assert.equal(Number(fs.readFileSync(broker.pidFile, "utf8")), broker.child.pid);
  await delay(idleTimeoutMs + 100);
  assert.equal(broker.child.exitCode, null);
  const releaseFile = path.join(workspace.root, "release");
  socket.write(JSON.stringify({ id: 1, method: "test/hold", params: { releaseFile } }) + "\n");
  await waitUntil(() => readTrace(workspace).some(({ method }) => method === "test/hold"));
  socket.destroy();
  await delay(idleTimeoutMs + 100);
  assert.equal(broker.child.exitCode, null);
  fs.writeFileSync(releaseFile, "");
  await assertCleanExit(broker);
});

test("shutdown stops the repository broker, cleans its files and handles repeated calls", async (t) => {
  const workspace = makeWorkspace(t);
  const session = await ensureBrokerSession(workspace.cwd, {
    idleTimeoutMs: 0,
    env: { ...workspace.env, CODEX_COMPANION_BROKER_IDLE_TIMEOUT_MS: "150" },
    timeoutMs: 4000
  });
  assert.ok(session);
  await delay(250);
  assert.deepEqual(jsonOutput(runCli({ ...workspace, cwd: workspace.root }, [
    "shutdown", "--cwd", workspace.cwd, "--json"
  ])), {
    workspaceRoot: workspace.cwd, stopped: true
  });
  assert.equal(loadBrokerSession(workspace.cwd), null);
  assert.equal(fs.existsSync(session.sessionDir), false);
  assert.equal(await waitForBrokerEndpoint(session.endpoint, 100), false);
  const second = runCli(workspace, ["shutdown"]);
  assert.equal(second.status, 0, second.stderr);
  assert.match(second.stdout, /No shared Codex broker is running/);
});

test("an idle broker's stale record is ignored in status and removed by shutdown", async (t) => {
  const workspace = makeWorkspace(t);
  const session = await ensureBrokerSession(workspace.cwd, {
    idleTimeoutMs: 200, env: workspace.env, timeoutMs: 4000
  });
  assert.ok(session);
  await waitUntil(() => !fs.existsSync(session.pidFile));
  assert.equal(jsonOutput(runCli(workspace, ["status", "--json"])).sessionRuntime.mode, "direct");
  assert.equal(jsonOutput(runCli(workspace, ["shutdown", "--json"])).stopped, false);
  assert.equal(loadBrokerSession(workspace.cwd), null);
  assert.equal(fs.existsSync(session.sessionDir), false);
});

test("status ignores a crashed broker even if its PID file remains", async (t) => {
  const workspace = makeWorkspace(t);
  const broker = startBroker(t, workspace, { args: ["--idle-timeout-ms", "0"] });
  await waitUntil(() => fs.existsSync(broker.pidFile));
  saveBrokerSession(workspace.cwd, { endpoint: broker.endpoint, pidFile: broker.pidFile, pid: broker.child.pid });
  assert.equal(jsonOutput(runCli(workspace, ["status", "--json"])).sessionRuntime.mode, "shared");

  assert.equal(broker.child.kill("SIGKILL"), true);
  await broker.exit;
  assert.equal(fs.existsSync(broker.pidFile), true);
  const report = jsonOutput(runCli(workspace, ["status", "--json"]));
  assert.equal(report.sessionRuntime.mode, "direct");
  assert.equal(report.sessionRuntime.endpoint, null);
});
