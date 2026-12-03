import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";

import { readStoredJob } from "./job-control.mjs";
import { atomicWriteJson, readOptionalJson } from "./fs.mjs";
import { listJobs, resolveStateDir } from "./state.mjs";
import { withStateLock } from "./state-lock.mjs";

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

function evidenceFile(stateDir, session, suffix) {
  const key = createHash("sha256").update(session).digest("hex");
  return path.join(stateDir, `review-${key}-${suffix}.json`);
}

function updateToolWindows(stateDir, update) {
  const file = path.join(stateDir, "review-active-tools.json");
  return withStateLock(stateDir, () => {
    const windows = readOptionalJson(file) ?? [];
    const result = update(windows);
    if (windows.length) atomicWriteJson(file, windows);
    else fs.rmSync(file, { force: true });
    return result;
  });
}

function openToolWindow(stateDir, session, id, shell) {
  updateToolWindows(stateDir, (windows) => {
    let ambiguous = false;
    for (const other of windows) {
      if (other.session === session) continue;
      other.ambiguous = true;
      ambiguous = true;
    }
    windows.push({ session, id, shell, ambiguous });
  });
}

function closeToolWindow(stateDir, session, id, editedFile) {
  return updateToolWindows(stateDir, (windows) => {
    if (editedFile) {
      // A successful edit is evidence even if its PreToolUse was skipped.
      for (const other of windows) {
        if (other.session !== session) other.ambiguous = true;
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
      if (window.session !== session) continue;
      if (window.shell) fs.rmSync(evidenceFile(stateDir, session, window.id), { force: true });
      windows.splice(index, 1);
    }
  });
}

function isWriteTask(job) {
  return job?.jobClass === "task" && job.write;
}

function isActive(job) {
  return job.status === "queued" || job.status === "running";
}

async function commandEdits(input, root, stateDir, session, id) {
  const file = evidenceFile(stateDir, session, id);
  if (input.hookEventName === "PreToolUse") {
    openToolWindow(stateDir, session, id, true);
    const jobs = listJobs(root).filter(isWriteTask);
    let tree;
    try { tree = await snapshot(root, stateDir); }
    catch { tree = null; } // Codex tasks can also run outside a Git repository.
    atomicWriteJson(file, { tree, jobIds: jobs.map((job) => job.id), activeWrite: jobs.some(isActive) });
    return [];
  }

  let before;
  let after;
  let window;
  try {
    before = readOptionalJson(file);
    if (before?.tree && !before.activeWrite) {
      try { after = await snapshot(root, stateDir, before.tree); }
      catch { after = null; }
    }
  } finally {
    window = closeToolWindow(stateDir, session, id);
    fs.rmSync(file, { force: true });
  }
  if (!before) return [];

  const existing = new Set(before.jobIds);
  const newJobs = listJobs(root).filter((job) => isWriteTask(job) && !existing.has(job.id));
  const edits = newJobs.filter((job) => job.sessionId === session).map((job) => ({
    index: input.stepIdx, files: [], jobIds: [job.id], deferred: isActive(job), request: requestText(input.lastUserInput)
  }));
  // Only isolated shell windows can serve as evidence for a workspace diff.
  if (after && window && !window.ambiguous && newJobs.every((job) => job.sessionId === session && !isActive(job))) {
    const names = new Set([...Object.keys(before.tree.files), ...Object.keys(after.files)]);
    const files = [...names].filter((name) => before.tree.files[name]?.hash !== after.files[name]?.hash);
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
    edits = await commandEdits(input, root, stateDir, session, id);
  } else if (EDIT_TOOLS.has(tool.name)) {
    if (pre) {
      if (id) openToolWindow(stateDir, session, id, false);
      return;
    }
    const editedFile = !input.error && relativeFile(root, input.cwd, tool.args?.Path ?? tool.args?.TargetFile);
    closeToolWindow(stateDir, session, id, editedFile);
    if (editedFile) edits.push({ index: input.stepIdx, files: [editedFile], jobIds: [] });
  }
  if (!edits.length) return;
  const file = evidenceFile(stateDir, session, "edits");
  withStateLock(stateDir, () => atomicWriteJson(file, [...(readOptionalJson(file) ?? []), ...edits]));
}

export async function takeReviewEdits(input, workspace, session) {
  if (!session) return [];
  const turns = await readTurns(input);
  if (!turns) return [];
  const latest = turns.at(-1);
  const stateDir = resolveStateDir(workspace);
  const file = evidenceFile(stateDir, session, "edits");
  return withStateLock(stateDir, () => {
    const edits = readOptionalJson(file) ?? [];
    const pending = [];
    const scopes = new Map();
    const addFiles = (request, files) => {
      if (!files.length) return;
      const scope = scopes.get(request) ?? new Set();
      for (const name of files) scope.add(name);
      scopes.set(request, scope);
    };
    for (const edit of edits) {
      const current = edit.index > latest.index;
      if (current) addFiles(latest.request, edit.files);
      for (const id of edit.jobIds) {
        const job = readStoredJob(workspace, id);
        if (!isWriteTask(job) || job.sessionId !== session) continue;
        const request = edit.request || turns.findLast((turn) => turn.index < edit.index)?.request || job.request?.prompt || "";
        if (isActive(job)) {
          pending.push({ index: edit.index, files: [], jobIds: [id], deferred: true, request });
        } else if (current || edit.deferred) {
          const files = (job.result?.touchedFiles ?? []).map((name) => relativeFile(workspace, workspace, name)).filter(Boolean);
          addFiles(request, files);
        }
      }
    }
    if (pending.length) atomicWriteJson(file, pending);
    else fs.rmSync(file, { force: true });
    return [...scopes].map(([request, files]) => ({ request, files: [...files].sort() }));
  });
}
