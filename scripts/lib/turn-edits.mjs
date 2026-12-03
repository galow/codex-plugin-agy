import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";

import { DEFAULT_CONTINUE_PROMPT } from "./codex.mjs";
import { atomicWriteJson, readOptionalJson } from "./fs.mjs";
import { isActiveJob, listJobs, resolveJobFile, resolveStateDir } from "./state.mjs";
import { tryDirectoryLock, withStateLock } from "./state-lock.mjs";

const EDIT_TOOLS = new Set(["write_file", "edit_file", "write_to_file", "replace_file_content", "multi_replace_file_content"]);

function requestText(text) {
  return (text?.match(/^<USER_REQUEST>([\s\S]*?)<\/USER_REQUEST>/)?.[1] ?? text ?? "").trim();
}

async function readTurns(input) {
  if (!input.transcriptPath) return null;
  const file = input.transcriptPath.replace(/^~(?=[/\\])/, os.homedir());
  const stream = fs.createReadStream(file, { encoding: "utf8" });
  const lines = readline.createInterface({ input: stream, crlfDelay: Infinity });
  const turns = [];
  try {
    for await (const line of lines) {
      if (!line.trim()) continue;
      const step = JSON.parse(line);
      if (step.type === "USER_INPUT") {
        turns.push({ index: step.step_index, request: requestText(step.content) });
      }
    }
  } catch {
    return null;
  } finally {
    lines.close();
    stream.destroy();
  }
  const latest = turns.at(-1);
  if (!Number.isInteger(latest?.index) || (input.lastUserInput && requestText(input.lastUserInput) !== latest.request)) return null;
  return turns;
}

function relativeFile(root, cwd, name) {
  if (typeof name !== "string" || !name) return null;
  const absolute = path.resolve(fs.realpathSync.native(cwd), name);
  const parent = path.dirname(absolute);
  let canonicalParent;
  try { canonicalParent = fs.realpathSync.native(parent); }
  catch (error) {
    if (error.code !== "ENOENT" && error.code !== "ENOTDIR") throw error;
    canonicalParent = parent;
  }
  const file = path.relative(fs.realpathSync.native(root), path.join(canonicalParent, path.basename(absolute)));
  return file && file !== ".." && !file.startsWith(".." + path.sep) && !path.isAbsolute(file) ? file : null;
}

function evidenceFile(stateDir, session, suffix) {
  const key = createHash("sha256").update(session).digest("hex");
  return path.join(stateDir, `review-${key}-${suffix}.json`);
}

export function trackToolEdits(input, workspace, session) {
  const tool = input.toolCall;
  if (!session || input.hookEventName !== "PostToolUse" || input.error ||
      !EDIT_TOOLS.has(tool?.name) || !Number.isInteger(input.stepIdx)) return;
  const editedFile = relativeFile(workspace, input.cwd, tool.args?.Path ?? tool.args?.TargetFile);
  if (!editedFile) return;

  const stateDir = resolveStateDir(workspace);
  const file = evidenceFile(stateDir, session, "edits");
  withStateLock(stateDir, () => {
    const evidence = readReviewEvidence(file);
    evidence.edits.push({
      id: randomUUID(), index: input.stepIdx, files: [editedFile], request: requestText(input.lastUserInput) || undefined
    });
    saveReviewEvidence(file, evidence);
  });
}

function readReviewEvidence(file) {
  const saved = readOptionalJson(file);
  if (!saved || Array.isArray(saved)) return { edits: saved ?? [], stagedJobIds: [] };
  return saved;
}

function saveReviewEvidence(file, evidence) {
  if (evidence.edits.length || evidence.stagedJobIds.length) atomicWriteJson(file, evidence);
  else fs.rmSync(file, { force: true });
}

export function tryReviewLock(workspace, session) {
  if (!session) return null;
  const stateDir = resolveStateDir(workspace);
  const lock = "." + path.basename(evidenceFile(stateDir, session, "lock"));
  // The first attempt can recover a lock left by a terminated reviewer.
  return tryDirectoryLock(stateDir, lock) ?? tryDirectoryLock(stateDir, lock);
}

export async function collectReviewEdits(input, workspace, session) {
  const turns = await readTurns(input);
  if (!turns) return { scopes: [], editIds: [] };
  const jobs = listJobs(workspace).filter((job) => job.jobClass === "task" && job.write && job.sessionId === session);
  const jobIds = new Set(jobs.map((job) => job.id));
  const stateDir = resolveStateDir(workspace);
  const file = evidenceFile(stateDir, session, "edits");
  return withStateLock(stateDir, () => {
    const evidence = readReviewEvidence(file);
    const staged = new Set(evidence.stagedJobIds.filter((id) => jobIds.has(id)));
    const pending = [];
    const ready = [];
    const legacyJobEdits = new Map();
    for (const edit of evidence.edits) {
      const request = edit.request ?? turns.findLast((turn) => turn.index < edit.index)?.request;
      if (edit.files.length) {
        const entry = { id: edit.id ?? randomUUID(), index: edit.index, request, files: edit.files };
        // Keep queued edits from earlier turns and use their original request.
        (request == null ? pending : ready).push(entry);
      }
      // Older releases recorded job IDs in the tool hook.
      for (const id of edit.jobIds ?? []) {
        if (!legacyJobEdits.has(id)) legacyJobEdits.set(id, { ...edit, jobIds: [id], request });
      }
    }
    for (const job of jobs) {
      if (staged.has(job.id)) continue;
      const edit = legacyJobEdits.get(job.id);
      if (!edit && !job.reviewRequested) continue;
      // Reread under the state lock to see a just-completed job and its full result.
      const stored = readOptionalJson(resolveJobFile(workspace, job.id));
      if (!stored) continue;
      if (isActiveJob(stored)) {
        if (edit) pending.push(edit);
        continue;
      }
      const request = edit?.request || stored.request?.prompt || (stored.request?.resumeLast ? DEFAULT_CONTINUE_PROMPT : "");
      const files = (stored.result?.touchedFiles ?? []).map((name) => relativeFile(workspace, workspace, name)).filter(Boolean);
      if (files.length) ready.push({ id: randomUUID(), files, request });
      staged.add(job.id);
    }
    // Stage the actual files once. They survive review failures and job log pruning.
    saveReviewEvidence(file, { edits: [...pending, ...ready], stagedJobIds: [...staged] });
    const scopes = new Map();
    for (const { request, files } of ready) {
      const scope = scopes.get(request) ?? new Set();
      for (const name of files) scope.add(name);
      scopes.set(request, scope);
    }
    return {
      scopes: [...scopes].map(([request, files]) => ({ request, files: [...files].sort() })),
      editIds: ready.map((edit) => edit.id)
    };
  });
}

export function acknowledgeReviewEdits(workspace, session, editIds) {
  const stateDir = resolveStateDir(workspace);
  const file = evidenceFile(stateDir, session, "edits");
  const reviewed = new Set(editIds);
  withStateLock(stateDir, () => {
    const evidence = readReviewEvidence(file);
    evidence.edits = evidence.edits.filter((edit) => !reviewed.has(edit.id));
    saveReviewEvidence(file, evidence);
  });
}
