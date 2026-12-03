import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { CodexAppServerClient } from "./app-server.mjs";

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

async function stageTranscript(stagingHome, cwd, messages) {
  // The native importer accepts Claude Code JSONL under its projects directory.
  const project = path.join(stagingHome, ".claude", "projects", "antigravity-transfer");
  await fs.mkdir(project, { recursive: true });
  const sessionId = randomUUID();
  const source = path.join(project, `${sessionId}.jsonl`);
  const fallbackTimestamp = new Date().toISOString();
  let parentUuid = null;
  const entries = messages.map(({ role, text, timestamp }) => {
    const uuid = randomUUID();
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

/** @param {Awaited<ReturnType<typeof CodexAppServerClient.connect>>} client */
async function importTranscript(client, cwd, source) {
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
    if (!threadId) {
      throw new Error(sessions?.failures[0]?.message || "Codex did not return an imported thread for this conversation.");
    }
    return threadId;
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
  const stagingHome = await fs.mkdtemp(path.join(os.tmpdir(), "codex-antigravity-transfer-"));
  let client;
  try {
    const importHome = await fs.realpath(stagingHome);
    const source = await stageTranscript(importHome, cwd, messages);
    const configuredHome = process.env.CODEX_HOME;
    const codexHome = path.resolve(cwd, configuredHome || path.join(os.homedir(), ".codex"));
    if (!configuredHome) await fs.mkdir(codexHome, { recursive: true, mode: 0o700 });
    // Keep the temporary transcript out of the user's Claude projects and persist the thread in their Codex home.
    client = await CodexAppServerClient.connect(cwd, {
      disableBroker: true,
      env: { ...process.env, HOME: importHome, USERPROFILE: importHome, CODEX_HOME: codexHome }
    });
    const threadId = await importTranscript(client, cwd, source);
    return { threadId, resumeCommand: `codex resume ${threadId}`, messages: messages.length, sourcePath };
  } finally {
    try {
      await client?.close();
    } finally {
      await fs.rm(stagingHome, { recursive: true, force: true });
    }
  }
}
