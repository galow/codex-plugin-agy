import { execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";
import { fileURLToPath } from "node:url";

import { splitRawArgumentString } from "./args.mjs";
import { DEFAULT_CONTINUE_PROMPT } from "./codex.mjs";
import { atomicWriteJson, readOptionalJson } from "./fs.mjs";
import { hasExited } from "./process.mjs";
import { isActiveJob, listJobs, resolveJobFile, resolveStateDir } from "./state.mjs";
import { tryDirectoryLock, withStateLock } from "./state-lock.mjs";

const EDIT_TOOLS = new Set(["write_file", "edit_file", "write_to_file", "replace_file_content", "multi_replace_file_content"]);
const JOB_QUERIES = new Set(["status", "result", "task-resume-candidate"]);
const COMPANION_SCRIPT = fileURLToPath(new URL("../codex-companion.mjs", import.meta.url));

function isJobQuery(cwd, command) {
  // Recognize a plain invocation of this plugin's query command. A compound
  // command or one with shell expansion can still write to the repository.
  if (typeof command !== "string" || /[;&|<>`$\r\n]/.test(command)) return false;
  const encoded = process.platform === "win32" ? command.replaceAll("\\", "\\\\") : command;
  const [node, script, subcommand] = splitRawArgumentString(encoded);
  return JOB_QUERIES.has(subcommand) && /^node(?:\.exe)?$/.test(path.basename(node)) &&
    path.resolve(cwd, script) === COMPANION_SCRIPT;
}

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

function git(root, ...args) {
  return execFileSync("git", args, {
    cwd: root, env: { ...process.env, GIT_OPTIONAL_LOCKS: "0" },
    input: "", encoding: "utf8", stdio: ["pipe", "pipe", "pipe"]
  });
}

async function fingerprint(root, name, previous) {
  const file = path.join(root, name);
  const parent = path.dirname(file);
  let stat;
  try {
    // Git can report a deleted tracked path underneath a replaced directory.
    // A symlink in its place must not make us read a file outside the tree.
    if (fs.realpathSync.native(parent) !== parent) return { hash: "deleted" };
    stat = fs.lstatSync(file, { bigint: true });
  } catch (error) {
    if (error.code === "ENOENT" || error.code === "ENOTDIR") return { hash: "deleted" };
    throw error;
  }
  if (stat.isSymbolicLink()) return { hash: "link:" + fs.readlinkSync(file) };
  if (!stat.isFile()) return { hash: "directory" };
  const stamp = [stat.dev, stat.ino, stat.size, stat.mode, stat.mtimeNs, stat.ctimeNs].join(":");
  if (previous?.stamp === stamp) return previous;
  const hash = createHash("sha256");
  for await (const data of fs.createReadStream(file)) hash.update(data);
  return { stamp, hash: (stat.mode & 0o111n) + ":" + hash.digest("hex") };
}

// Compare the working tree to the same Git tree before and after the command.
// This also handles a command committing its edits or reverting an earlier edit.
async function snapshot(root, stateDir, previous) {
  root = fs.realpathSync.native(root);
  let base = previous?.base;
  if (!base) {
    try { base = git(root, "rev-parse", "--verify", "HEAD^{tree}").trim(); }
    catch { base = git(root, "hash-object", "-t", "tree", "--stdin").trim(); }
  }
  const tracked = git(root, "diff", "--no-ext-diff", "--no-renames", "--name-only", "-z", base, "--");
  const untracked = git(root, "ls-files", "--others", "--exclude-standard", "-z");
  const files = Object.create(null);
  for (const name of new Set((tracked + untracked).split("\0").filter(Boolean))) {
    const absolute = path.join(root, name);
    if (absolute === stateDir || absolute.startsWith(stateDir + path.sep)) continue;
    files[name] = await fingerprint(root, name, previous?.files[name]);
  }
  return { base, files };
}

function changedFiles(before, after) {
  const names = new Set([...Object.keys(before.files), ...Object.keys(after.files)]);
  return [...names].filter((name) => before.files[name]?.hash !== after.files[name]?.hash);
}

async function trySnapshot(root, stateDir, previous) {
  try {
    return await snapshot(root, stateDir, previous);
  } catch {
    // Tasks can run outside a Git repository or without access to a snapshot.
    return null;
  }
}

function evidenceFile(stateDir, session, suffix) {
  const key = createHash("sha256").update(session).digest("hex");
  return path.join(stateDir, `review-${key}-${suffix}.json`);
}

function updateToolWindows(stateDir, update) {
  const file = path.join(stateDir, "review-active-tools.json");
  return withStateLock(stateDir, () => {
    const windows = (readOptionalJson(file) ?? []).filter((window) => !hasExited(window.taskPid));
    const result = update(windows);
    if (windows.length) atomicWriteJson(file, windows);
    else fs.rmSync(file, { force: true });
    return result;
  });
}

function openToolWindow(stateDir, session, id, { shell = false, taskPid } = {}) {
  updateToolWindows(stateDir, (windows) => {
    let ambiguous = false;
    for (const other of windows) {
      if (other.session === session) {
        // The Antigravity shell that launches this task can still be open.
        if (taskPid && other.shell) continue;
        if (!taskPid && !other.taskPid) continue;
      }
      other.ambiguous = true;
      ambiguous = true;
    }
    windows.push({ session, id, shell, taskPid, ambiguous });
  });
}

function closeToolWindow(stateDir, session, id, editedFile) {
  return updateToolWindows(stateDir, (windows) => {
    if (editedFile) {
      // A successful edit is evidence even if its PreToolUse was skipped.
      for (const other of windows) {
        if (other.session !== session || other.taskPid) other.ambiguous = true;
      }
    }
    const index = windows.findIndex((window) => window.session === session && window.id === id);
    return index < 0 ? null : windows.splice(index, 1)[0];
  });
}

export function clearToolWindows(workspace, session) {
  if (!session) return;
  const stateDir = resolveStateDir(workspace);
  updateToolWindows(stateDir, (windows) => {
    for (let index = windows.length - 1; index >= 0; index--) {
      const window = windows[index];
      if (window.session !== session || window.taskPid) continue;
      if (window.shell) fs.rmSync(evidenceFile(stateDir, session, window.id), { force: true });
      windows.splice(index, 1);
    }
  });
}

function isWriteTask(job) {
  return job?.jobClass === "task" && job.write;
}

export async function captureTaskEdits(job, run) {
  if (!job.reviewRequested) return run();
  const { workspaceRoot, id, sessionId } = job;
  const stateDir = fs.realpathSync.native(resolveStateDir(workspaceRoot));
  openToolWindow(stateDir, sessionId, id, { taskPid: process.pid });
  let before;
  let after;
  let execution;
  let window;
  try {
    const others = listJobs(workspaceRoot).filter((candidate) => candidate.id !== id && isWriteTask(candidate));
    if (!others.some(isActiveJob)) before = await trySnapshot(workspaceRoot, stateDir);
    execution = await run();
    if (before) {
      after = await trySnapshot(workspaceRoot, stateDir, before);
      const existing = new Set(others.map((candidate) => candidate.id));
      if (listJobs(workspaceRoot).some((candidate) => candidate.id !== id && isWriteTask(candidate) && !existing.has(candidate.id))) {
        after = null;
      }
    }
  } finally {
    window = closeToolWindow(stateDir, sessionId, id);
  }
  if (after && window && !window.ambiguous) {
    const reported = new Set(execution.payload.touchedFiles.map((name) => path.resolve(workspaceRoot, name)));
    const files = changedFiles(before, after).map((name) => path.join(workspaceRoot, name));
    for (const file of files) {
      if (!reported.has(file)) execution.payload.touchedFiles.push(file);
    }
  }
  return execution;
}

async function commandEdits(input, root, stateDir, session, id) {
  const file = evidenceFile(stateDir, session, id);
  if (input.hookEventName === "PreToolUse") {
    openToolWindow(stateDir, session, id, { shell: true });
    const jobs = listJobs(root).filter(isWriteTask);
    const tree = jobs.some(isActiveJob) ? null : await trySnapshot(root, stateDir);
    atomicWriteJson(file, { tree, jobIds: jobs.map((job) => job.id) });
    return [];
  }

  let before;
  let after;
  let window;
  try {
    before = readOptionalJson(file);
    if (before?.tree && !before.activeWrite) after = await trySnapshot(root, stateDir, before.tree);
  } finally {
    window = closeToolWindow(stateDir, session, id);
    fs.rmSync(file, { force: true });
  }
  if (!before) return [];

  const existing = new Set(before.jobIds);
  const newJobs = listJobs(root).filter((job) => isWriteTask(job) && !existing.has(job.id));
  const edits = newJobs.filter((job) => job.sessionId === session).map((job) => ({
    index: input.stepIdx, files: [], jobIds: [job.id], deferred: isActiveJob(job), request: requestText(input.lastUserInput)
  }));
  // Only isolated shell windows can serve as evidence for a workspace diff.
  if (after && window && !window.ambiguous && newJobs.every((job) => job.sessionId === session && !isActiveJob(job))) {
    const files = changedFiles(before.tree, after);
    if (files.length) edits.push({ index: input.stepIdx, files, jobIds: [], deferred: false });
  }
  return edits;
}

export async function trackToolEdits(input, root, session) {
  const tool = input.toolCall;
  if (!session || !Number.isInteger(input.stepIdx) || !tool) return;
  const stateDir = fs.realpathSync.native(resolveStateDir(root));
  const id = typeof tool.id === "string" && tool.id ? createHash("sha256").update(tool.id).digest("hex") : null;
  const pre = input.hookEventName === "PreToolUse";
  let edits = [];
  if (tool.name === "run_command" && id) {
    if (isJobQuery(input.cwd, tool.args?.CommandLine)) return;
    edits = await commandEdits(input, root, stateDir, session, id);
  } else if (EDIT_TOOLS.has(tool.name)) {
    if (pre) {
      if (id) openToolWindow(stateDir, session, id);
      return;
    }
    const editedFile = !input.error && relativeFile(root, input.cwd, tool.args?.Path ?? tool.args?.TargetFile);
    closeToolWindow(stateDir, session, id, editedFile);
    if (editedFile) edits.push({ index: input.stepIdx, files: [editedFile], jobIds: [] });
  }
  if (!edits.length) return;
  const file = evidenceFile(stateDir, session, "edits");
  withStateLock(stateDir, () => {
    const evidence = readReviewEvidence(file);
    evidence.edits.push(...edits);
    atomicWriteJson(file, evidence);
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
  const latest = turns.at(-1);
  const jobs = listJobs(workspace).filter((job) => isWriteTask(job) && job.sessionId === session);
  const jobById = new Map(jobs.map((job) => [job.id, job]));
  const stateDir = resolveStateDir(workspace);
  const file = evidenceFile(stateDir, session, "edits");
  return withStateLock(stateDir, () => {
    const evidence = readReviewEvidence(file);
    const staged = new Set(evidence.stagedJobIds.filter((id) => jobById.has(id)));
    const pending = [];
    const ready = [];
    const jobEdits = new Map();
    for (const edit of evidence.edits) {
      const current = edit.index > latest.index;
      if (edit.files.length && (current || edit.deferred)) {
        ready.push({
          ...edit, id: edit.id ?? randomUUID(), deferred: true,
          request: edit.deferred ? edit.request : latest.request
        });
      }
      for (const id of edit.jobIds) {
        const job = jobById.get(id);
        if (!job || staged.has(id) || jobEdits.has(id)) continue;
        if (!current && !edit.deferred && !job.reviewRequested && !isActiveJob(job)) continue;
        const request = edit.request || turns.findLast((turn) => turn.index < edit.index)?.request;
        jobEdits.set(id, { ...edit, jobIds: [id], deferred: true, request });
      }
    }
    for (const job of jobs) {
      if (staged.has(job.id)) continue;
      const edit = jobEdits.get(job.id);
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
      if (files.length) ready.push({ id: randomUUID(), files, jobIds: [], deferred: true, request });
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
