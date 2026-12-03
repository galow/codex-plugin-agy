import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";

import { CodexAppServerClient } from "./app-server.mjs";
import { tryDirectoryLock } from "./state-lock.mjs";

const HOSTS = ["antigravity", "antigravity-cli", "antigravity-ide", "antigravity-acp"];
const IMPORT_TIMEOUT_MS = 60_000;

async function isTranscriptFile(file) {
  try {
    return (await fs.stat(file)).isFile();
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
    return false;
  }
}

async function resolveTranscript(cwd, { source, sessionId }) {
  const home = os.homedir();
  if (source) {
    const file = path.resolve(cwd, source.replace(/^~(?=[/\\])/, home));
    if (!(await isTranscriptFile(file))) {
      throw new Error(`Antigravity transcript file not found: ${file}`);
    }
    return file;
  }

  if (!sessionId || !/^[a-zA-Z0-9_-]+$/.test(sessionId)) {
    throw new Error("Supply the current --session-id or --source <transcript.jsonl>.");
  }
  const candidates = await Promise.all(HOSTS.map(async (host) => {
    const file = path.join(home, ".gemini", host, "brain", sessionId, ".system_generated", "logs", "transcript.jsonl");
    return (await isTranscriptFile(file)) ? file : null;
  }));
  const found = candidates.filter(Boolean);
  if (found.length !== 1) {
    throw new Error("Could not identify a unique Antigravity transcript for this session. Pass --source <transcript.jsonl>.");
  }
  return found[0];
}

async function readTranscript(file) {
  const lines = (await fs.readFile(file, "utf8")).split(/\r?\n/);
  const messages = [];
  for (const [index, line] of lines.entries()) {
    if (!line.trim()) continue;
    let step;
    try {
      step = JSON.parse(line);
    } catch {
      throw new Error(`Invalid Antigravity transcript JSON at line ${index + 1}.`);
    }
    if (step?.type !== "USER_INPUT" && step?.type !== "PLANNER_RESPONSE") continue;
    if (typeof step.content !== "string") continue;

    const role = step.type === "USER_INPUT" ? "user" : "assistant";
    const text = role === "user"
      ? (step.content.match(/^<USER_REQUEST>([\s\S]*?)<\/USER_REQUEST>/)?.[1].trim() ?? step.content)
      : step.content;
    if (text.trim()) messages.push({ role, text, timestamp: step.created_at });
  }
  if (!messages.some(({ role }) => role === "user")) {
    throw new Error("The Antigravity transcript contains no user text messages.");
  }
  return messages;
}

function importUuid(key, entry) {
  const hex = createHash("sha256").update(`${key}:${entry}`).digest("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-8${hex.slice(13, 16)}-8${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

async function stageTranscript(stagingHome, key, cwd, messages) {
  // The native importer accepts Claude Code JSONL under its projects directory.
  const project = path.join(stagingHome, ".claude", "projects", "antigravity-transfer");
  await fs.mkdir(project, { recursive: true });
  const sessionId = importUuid(key, "session");
  const source = path.join(project, `${sessionId}.jsonl`);
  const firstTimestamp = messages.map(({ timestamp }) => Date.parse(timestamp)).find(Number.isFinite);
  const fallbackTimestamp = new Date(firstTimestamp ?? 0).toISOString();
  let parentUuid = null;
  const entries = messages.map(({ role, text, timestamp }, index) => {
    const uuid = importUuid(key, index);
    const millis = Date.parse(timestamp);
    const entry = {
      type: role, uuid, parentUuid, sessionId, cwd,
      timestamp: Number.isFinite(millis) ? new Date(millis).toISOString() : fallbackTimestamp,
      isSidechain: false,
      message: { role, content: [{ type: "text", text }] }
    };
    parentUuid = uuid;
    return JSON.stringify(entry);
  });
  await fs.writeFile(source, `${entries.join("\n")}\n`, { mode: 0o600 });
  return source;
}

async function findImportedThread(codexHome, source) {
  let ledger;
  try {
    ledger = JSON.parse(await fs.readFile(path.join(codexHome, "external_agent_session_imports.json"), "utf8"));
  } catch (error) {
    if (error.code === "ENOENT") return null;
    throw error;
  }
  const contentHash = createHash("sha256").update(await fs.readFile(source)).digest("hex");
  return ledger.records?.findLast((record) =>
    record.source_path === source && record.content_sha256 === contentHash &&
    typeof record.imported_thread_id === "string"
  )?.imported_thread_id ?? null;
}

/** @param {Awaited<ReturnType<typeof CodexAppServerClient.connect>>} client */
async function importTranscript(client, cwd, source, codexHome) {
  /** @typedef {import("../../.generated/app-server-types/v2/index.js").ExternalAgentConfigImportCompletedNotification} ImportCompleted */
  /** @type {Map<string, ImportCompleted>} */
  const completed = new Map();
  let importId;
  /** @type {Promise<ImportCompleted>} */
  const completion = new Promise((resolve) => {
    client.setNotificationHandler((message) => {
      if (message.method !== "externalAgentConfig/import/completed") return;
      completed.set(message.params.importId, message.params);
      if (message.params.importId === importId) resolve(message.params);
    });
  });
  const importing = (async () => {
    const response = await client.request("externalAgentConfig/import", {
      providerId: "antigravity",
      migrationItems: [{
        itemType: "SESSIONS",
        description: "Transfer Antigravity conversation",
        cwd: null,
        details: {
          sessions: [{ path: source, cwd, title: null }],
          plugins: [], skills: [], mcpServers: [], hooks: [], subagents: [], commands: []
        }
      }]
    });
    importId = response.importId;
    return completed.get(importId) ?? completion;
  })();

  let timer;
  /** @type {Promise<never>} */
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error("Timed out waiting for Codex to import the conversation.")), IMPORT_TIMEOUT_MS);
  });
  try {
    const result = await Promise.race([
      importing,
      client.exitPromise.then(() => { throw new Error("Codex App Server exited before finishing the transfer."); }),
      timeout
    ]);
    const sessions = result.itemTypeResults.find(({ itemType }) => itemType === "SESSIONS");
    const threadId = sessions?.successes.find(({ source: imported }) => imported === source)?.target;
    if (threadId) return threadId;
    const failure = sessions?.failures[0];
    if (failure) throw new Error(failure.message);

    // A previously imported session may be skipped without a success entry.
    const previousThreadId = await findImportedThread(codexHome, source);
    if (previousThreadId) return previousThreadId;
    throw new Error("Codex did not return an imported thread for this conversation.");
  } catch (error) {
    if (error.rpcCode === -32601) {
      throw new Error("This Codex CLI version does not support session import. Update Codex CLI and retry.", { cause: error });
    }
    throw error;
  } finally {
    clearTimeout(timer);
  }
}

export async function transferSession(cwd, options) {
  const sourcePath = await resolveTranscript(cwd, options);
  const messages = await readTranscript(sourcePath);
  const workspace = await fs.realpath(cwd);
  const canonicalSource = await fs.realpath(sourcePath);
  const key = createHash("sha256").update(JSON.stringify([workspace, canonicalSource, messages])).digest("hex");
  const codexHome = path.resolve(cwd, process.env.CODEX_HOME || path.join(os.homedir(), ".codex"));
  const stagingRoot = path.join(codexHome, ".antigravity-transfer");
  await fs.mkdir(stagingRoot, { recursive: true, mode: 0o700 });
  const importRoot = await fs.realpath(stagingRoot);
  const stagingHome = path.join(importRoot, key);

  const deadline = Date.now() + IMPORT_TIMEOUT_MS + 5000;
  const lockName = `.${key}.lock`;
  let release = tryDirectoryLock(importRoot, lockName);
  while (!release && Date.now() < deadline) {
    await delay(50);
    release = tryDirectoryLock(importRoot, lockName);
  }
  if (!release) throw new Error("Timed out waiting for the matching Antigravity conversation transfer.");

  let client;
  try {
    // Codex's import ledger deduplicates by the staged path and file contents.
    await fs.mkdir(stagingHome, { recursive: true, mode: 0o700 });
    const source = await stageTranscript(stagingHome, key, workspace, messages);
    client = await CodexAppServerClient.connect(workspace, {
      disableBroker: true,
      env: { ...process.env, HOME: stagingHome, USERPROFILE: stagingHome, CODEX_HOME: codexHome }
    });
    const threadId = await importTranscript(client, workspace, source, codexHome);
    return { threadId, resumeCommand: `codex resume ${threadId}`, messages: messages.length, sourcePath };
  } finally {
    try {
      await client?.close();
    } finally {
      try {
        await fs.rm(stagingHome, { recursive: true, force: true });
      } finally {
        release();
      }
    }
  }
}
