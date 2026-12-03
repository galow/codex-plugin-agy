import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

import { companionScript, jsonOutput, makeWorkspace, readTrace, runCli, runScript, writeTranscript } from "./fixtures/workspace.mjs";

test("identical concurrent and later transfers reuse the thread and changed transcripts import separately", async (t) => {
  const ws = makeWorkspace(t);
  const source = writeTranscript(ws, [{ type: "USER_INPUT", content: "Initial request" }]);
  const args = ["transfer", "--source", source, "--json"];
  const env = { CODEX_HOME: ws.root, TEST_CODEX_IMPORT_LEDGER: "1" };
  const exec = promisify(execFile);
  const transfer = () => exec(process.execPath, [companionScript, ...args], {
    cwd: ws.cwd, env: { ...ws.env, ...env }, timeout: 10000
  });
  const [first, second] = await Promise.all([transfer(), transfer()]);
  const original = JSON.parse(first.stdout);
  assert.deepEqual(JSON.parse(second.stdout), original);
  assert.deepEqual(jsonOutput(runCli(ws, args, { env })), original);
  fs.appendFileSync(source, "\n" + JSON.stringify({ type: "PLANNER_RESPONSE", content: "Follow-up answer" }));
  const updated = jsonOutput(runCli(ws, args, { env }));
  assert.notEqual(updated.threadId, original.threadId);
  assert.equal(updated.messages, 2);
  const ledger = JSON.parse(fs.readFileSync(path.join(ws.root, "external_agent_session_imports.json"), "utf8"));
  assert.deepEqual(ledger.records.map(({ imported_thread_id }) => imported_thread_id), [original.threadId, updated.threadId]);
  assert.deepEqual(fs.readdirSync(path.join(ws.root, ".antigravity-transfer")), []);
});

test("transfer imports ordered text in the requested workspace and removes its staging transcript", (t) => {
  const ws = makeWorkspace(t);
  const target = path.join(ws.root, "another workspace");
  fs.mkdirSync(target);
  const source = path.join(target, "exported conversation.jsonl");
  const timestamp = "2026-01-01T12:30:00.000Z";
  fs.renameSync(writeTranscript(ws, [
    { type: "USER_INPUT", content: "<USER_REQUEST>\n你好\n</USER_REQUEST>\n<metadata>ignore</metadata>", created_at: timestamp, media: ["ignore"] },
    { type: "PLANNER_RESPONSE", content: "收到", thinking: "ignore", tool_calls: ["ignore"] },
    { type: "TOOL_RESULT", content: "ignore" },
    { type: "USER_INPUT", content: "第二轮" },
    { type: "PLANNER_RESPONSE", content: "  " },
    { type: "PLANNER_RESPONSE", content: "完成" }
  ]), source);

  const capture = path.join(ws.root, "captured.jsonl");
  const output = jsonOutput(runCli(ws, ["transfer", "--cwd", target, "--source", path.basename(source), "--json"], {
    env: { CODEX_HOME: ws.root, TEST_CODEX_IMPORT_CAPTURE: capture, ANTIGRAVITY_CONVERSATION_ID: "ignored" }
  }));
  assert.deepEqual(output, {
    threadId: "imported-thread", resumeCommand: "codex resume imported-thread", messages: 4, sourcePath: source
  });
  const trace = readTrace(ws);
  assert.deepEqual(trace.map(({ method }) => method), ["initialize", "externalAgentConfig/import"]);
  const [session] = trace[1].params.migrationItems[0].details.sessions;
  assert.equal(session.cwd, fs.realpathSync(target));
  assert.equal(fs.existsSync(session.path), false);

  const staged = fs.readFileSync(capture, "utf8");
  assert.doesNotMatch(staged, /ignore/);
  const entries = staged.trim().split("\n").map(JSON.parse);
  assert.deepEqual(entries.map(({ type, message }) => [type, message.content[0].text]), [
    ["user", "你好"], ["assistant", "收到"], ["user", "第二轮"], ["assistant", "完成"]
  ]);
  assert.equal(entries[0].timestamp, timestamp);
  assert.deepEqual(entries.map(({ parentUuid }) => parentUuid), [null, ...entries.slice(0, -1).map(({ uuid }) => uuid)]);
});

test("transfer uses the current session and refuses to guess between transcript paths", (t) => {
  const ws = makeWorkspace(t);
  const home = path.join(ws.root, "home");
  const transcript = (host) => path.join(home, ".gemini", host, "brain", "active", ".system_generated", "logs", "transcript.jsonl");
  const source = transcript("antigravity-acp");
  fs.mkdirSync(path.dirname(source), { recursive: true });
  fs.renameSync(writeTranscript(ws, [{ type: "USER_INPUT", content: "Current chat" }]), source);
  const env = { HOME: home, USERPROFILE: home, CODEX_HOME: "", ANTIGRAVITY_CONVERSATION_ID: "active" };
  const output = runCli(ws, ["transfer"], { env });
  assert.equal(output.status, 0, output.stderr);
  assert.match(output.stdout, /Codex session ID: imported-thread\nResume in Codex: codex resume imported-thread/);

  const duplicate = transcript("antigravity-cli");
  fs.mkdirSync(path.dirname(duplicate), { recursive: true });
  fs.copyFileSync(source, duplicate);
  const ambiguous = runCli(ws, ["transfer"], { env });
  assert.equal(ambiguous.status, 1);
  assert.match(ambiguous.stderr, /unique Antigravity transcript/);

  const hook = fileURLToPath(new URL("../scripts/session-start-hook.mjs", import.meta.url));
  const input = { conversationId: "active", transcriptPath: "~/folder with spaces/transcript.jsonl" };
  const { injectSteps } = jsonOutput(runScript(ws, hook, [], { input: JSON.stringify(input) }));
  assert.match(injectSteps[0].systemMessage.systemMessage, /--session-id active/);
  assert.ok(injectSteps[1].systemMessage.systemMessage.includes(JSON.stringify(input.transcriptPath)));
});

test("transfer rejects malformed text before starting Codex and reports import failures", (t) => {
  const ws = makeWorkspace(t);
  const source = writeTranscript(ws, [{ type: "USER_INPUT", content: "Request" }]);
  const args = ["transfer", "--source", source, "--json"];
  fs.appendFileSync(source, "\n{");
  const invalid = runCli(ws, args);
  assert.equal(invalid.status, 1);
  assert.match(invalid.stderr, /Invalid Antigravity transcript JSON at line 2/);
  assert.deepEqual(readTrace(ws), []);

  writeTranscript(ws, [{ type: "USER_INPUT", content: "Request" }]);
  const failed = runCli(ws, args, { env: { CODEX_HOME: ws.root, TEST_CODEX_IMPORT_FAILURE: "Fixture import error" } });
  assert.equal(failed.status, 1);
  assert.equal(failed.stdout, "");
  assert.equal(failed.stderr, "Fixture import error\n");
  const session = readTrace(ws).find(({ method }) => method === "externalAgentConfig/import").params.migrationItems[0].details.sessions[0];
  assert.equal(fs.existsSync(session.path), false);
  assert.equal(jsonOutput(runCli(ws, args, { env: { CODEX_HOME: ws.root } })).threadId, "imported-thread");
});
