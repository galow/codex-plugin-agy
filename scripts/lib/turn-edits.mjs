import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";

import { readStoredJob } from "./job-control.mjs";
import { atomicWriteJson, readOptionalJson } from "./fs.mjs";
import { resolveStateDir } from "./state.mjs";
import { withStateLock } from "./state-lock.mjs";

function requestText(text) {
  return (text?.match(/^<USER_REQUEST>([\s\S]*?)<\/USER_REQUEST>/)?.[1] ?? text ?? "").trim();
}

async function currentTurn(input) {
  if (!input.transcriptPath) return null;
  const file = input.transcriptPath.replace(/^~(?=[/\\])/, os.homedir());
  const stream = fs.createReadStream(file, { encoding: "utf8" });
  const lines = readline.createInterface({ input: stream, crlfDelay: Infinity });
  let turn;
  try {
    for await (const line of lines) {
      if (!line.trim()) continue;
      const step = JSON.parse(line);
      if (step.type === "USER_INPUT") {
        turn = { index: step.step_index, request: requestText(step.content) };
      }
    }
  } catch {
    return null;
  } finally {
    lines.close();
    stream.destroy();
  }
  if (!Number.isInteger(turn?.index) || (input.lastUserInput && requestText(input.lastUserInput) !== turn.request)) return null;
  return turn;
}

function relativeFile(root, cwd, name) {
  if (typeof name !== "string" || !name) return null;
  const file = path.relative(root, path.resolve(cwd, name));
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

function evidenceFile(root, session, suffix) {
  const key = createHash("sha256").update(session).digest("hex");
  return path.join(resolveStateDir(root), `review-${key}-${suffix}.json`);
}

export async function trackToolEdits(input, root, session) {
  const tool = input.toolCall;
  if (!session || !Number.isInteger(input.stepIdx) || !tool) return;
  const names = new Set();
  let jobIds = [];
  if (tool.name === "run_command" && tool.id) {
    const id = createHash("sha256").update(tool.id).digest("hex");
    const file = evidenceFile(root, session, id);
    const stateDir = fs.realpathSync.native(path.dirname(file));
    const jobsDir = path.join(stateDir, "jobs");
    const listIds = () => fs.existsSync(jobsDir)
      ? fs.readdirSync(jobsDir).filter(name => name.endsWith(".json")).map(name => name.slice(0, -5))
      : [];
    if (input.hookEventName === "PreToolUse") {
      let tree;
      try { tree = await snapshot(root, stateDir); }
      catch { tree = null; } // Codex tasks can also run outside a Git repository.
      atomicWriteJson(file, { tree, jobIds: listIds() });
      return;
    }
    const before = readOptionalJson(file);
    if (!before) return;
    try {
      const existing = new Set(before.jobIds);
      jobIds = listIds().filter(id => !existing.has(id));
      if (before.tree) {
        const after = await snapshot(root, stateDir, before.tree);
        for (const name of new Set([...Object.keys(before.tree.files), ...Object.keys(after.files)])) {
          if (before.tree.files[name]?.hash !== after.files[name]?.hash) names.add(name);
        }
      }
    } finally {
      fs.rmSync(file, { force: true });
    }
  } else if (!input.error && ["write_file", "edit_file", "write_to_file", "replace_file_content", "multi_replace_file_content"].includes(tool.name)) {
    const file = relativeFile(root, input.cwd, tool.args?.Path ?? tool.args?.TargetFile);
    if (file) names.add(file);
  }
  if (!names.size && !jobIds.length) return;
  const file = evidenceFile(root, session, "edits");
  withStateLock(path.dirname(file), () => {
    const edits = readOptionalJson(file) ?? [];
    edits.push({ index: input.stepIdx, files: [...names], jobIds });
    atomicWriteJson(file, edits);
  });
}

export async function currentTurnEdits(input, workspace, session) {
  if (!session) return [];
  const turn = await currentTurn(input);
  if (!turn) return [];
  const file = evidenceFile(workspace, session, "edits");
  const current = withStateLock(path.dirname(file), () => {
    const edits = readOptionalJson(file) ?? [];
    fs.rmSync(file, { force: true });
    return edits.filter(edit => edit.index > turn.index);
  });
  const files = new Set(current.flatMap(edit => edit.files));
  for (const id of new Set(current.flatMap(edit => edit.jobIds))) {
    const job = readStoredJob(workspace, id);
    if (job?.sessionId !== session || !job.write || job.jobClass !== "task") continue;
    for (const name of job.result?.touchedFiles ?? []) {
      const relative = relativeFile(workspace, workspace, name);
      if (relative) files.add(relative);
    }
  }
  return [...files].sort();
}
