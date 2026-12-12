// Modified for the Antigravity port of OpenAI codex-plugin-cc.
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { atomicWriteJson, readOptionalJson } from "./fs.mjs";
import { hasExited } from "./process.mjs";
import { preservePrunedJobReview } from "./review-evidence.mjs";
import { withStateLock } from "./state-lock.mjs";
import { resolveWorkspaceRoot } from "./workspace.mjs";

const MAX_JOBS = 50;
const DEFAULT_CONFIG = { stopReviewGate: false };
export const STOP_REVIEW_TITLE = "Codex Stop Gate Review";

export function isActiveJob(job) {
  return job.status === "queued" || job.status === "running";
}

export function isUserTask(job) {
  // Older releases stored automatic stop reviews as ordinary tasks.
  return job.jobClass === "task" && job.title !== STOP_REVIEW_TITLE;
}

export function isResumableTask(job) {
  return isUserTask(job) && Boolean(job.threadId) && !isActiveJob(job);
}

export function cancelledJobPatch(completedAt = new Date().toISOString()) {
  return {
    status: "cancelled", phase: "cancelled", pid: null, directProcessGroup: null, cancelledAt: completedAt, completedAt,
    errorMessage: "Cancelled by user."
  };
}

function isOwnedDirectory(stat, uid) {
  return stat?.isDirectory() && (uid === undefined || stat.uid === uid);
}

function ensurePrivateDirectory(dir) {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const uid = process.getuid?.();
  const stat = fs.lstatSync(dir);
  if (!isOwnedDirectory(stat, uid)) throw new Error(`Expected a user-owned directory at ${dir}.`);
  if (uid !== undefined && (stat.mode & 0o777) !== 0o700) fs.chmodSync(dir, 0o700);
  return dir;
}

export function resolveStateDir(cwd) {
  const workspace = resolveWorkspaceRoot(cwd);
  let canonical;
  try {
    canonical = fs.realpathSync.native(workspace);
  } catch {
    canonical = workspace;
  }
  const slug = path.basename(workspace).replace(/[^a-zA-Z0-9._-]+/g, "-").replace(/^-+|-+$/g, "") || "workspace";
  const hash = createHash("sha256").update(canonical).digest("hex").slice(0, 16);
  const name = `${slug}-${hash}`;
  const custom = process.env.CODEX_COMPANION_DATA;
  if (custom) return ensurePrivateDirectory(path.resolve(workspace, custom, "state", name));

  const uid = process.getuid?.();
  const legacyRoot = path.join(os.tmpdir(), "antigravity-codex-companion");
  const legacyStat = fs.lstatSync(legacyRoot, { throwIfNoEntry: false });
  // Keep absolute job/log paths and active brokers from an existing owned installation.
  if (isOwnedDirectory(legacyStat, uid) && (uid === undefined || !(legacyStat.mode & 0o022))) {
    const legacyDir = path.join(legacyRoot, name);
    const stat = fs.lstatSync(legacyDir, { throwIfNoEntry: false });
    if (isOwnedDirectory(stat, uid) && (uid === undefined || !(stat.mode & 0o022))) {
      return ensurePrivateDirectory(legacyDir);
    }
  }
  // Windows supplies a per-user temp directory and inherits its ACL.
  const root = ensurePrivateDirectory(uid === undefined ? legacyRoot : `${legacyRoot}-${uid}`);
  return ensurePrivateDirectory(path.join(root, name));
}

function validJobId(id) {
  return typeof id === "string" && /^[a-zA-Z0-9_-]+$/.test(id);
}

function validJob(job, filename = null) {
  return validJobId(job?.id) && (filename === null || filename === job.id + ".json") &&
    ["queued", "running", "completed", "failed", "cancelled"].includes(job.status) &&
    ["sessionId", "threadId", "logFile", "updatedAt", "summary", "title"].every(key =>
      job[key] == null || typeof job[key] === "string") &&
    [job.reviewFiles, job.result?.touchedFiles].every(files =>
      files == null || (Array.isArray(files) && files.every(name => typeof name === "string")));
}

function readJobForScan(file) {
  try {
    return readOptionalJson(file) ?? (fs.existsSync(file) ? undefined : null);
  } catch (error) {
    // Distinguish corrupt JSON from a missing file so migration leaves it intact.
    if (error.cause instanceof SyntaxError) return undefined;
    throw error;
  }
}

// Version 1 also kept summaries in state.json. Finish the conversion under the
// writer lock so an interrupted migration can safely run again.
function migrateIndex(dir) {
  const file = path.join(dir, "state.json");
  const state = readOptionalJson(file);
  if (!Array.isArray(state?.jobs)) return;
  const jobs = ensurePrivateDirectory(path.join(dir, "jobs"));
  if (process.getuid) {
    for (const entry of fs.readdirSync(jobs, { withFileTypes: true })) {
      if (entry.isFile() && entry.name.endsWith(".log")) fs.chmodSync(path.join(jobs, entry.name), 0o600);
    }
  }
  for (const summary of state.jobs) {
    if (!validJobId(summary?.id)) continue;
    const jobFile = path.join(jobs, summary.id + ".json");
    const detail = readJobForScan(jobFile);
    if (detail !== null && !validJob(detail, path.basename(jobFile))) continue;
    // Older releases stored the final summary and timestamps only in the index.
    // A full record written by a newer transition takes precedence, even if
    // the old process stopped before publishing the corresponding index entry.
    const merged = { ...summary, ...detail };
    if (detail && !detail.updatedAt && detail.status === summary.status) Object.assign(merged, summary);
    if (validJob(merged, path.basename(jobFile))) atomicWriteJson(jobFile, merged);
  }
  atomicWriteJson(file, { version: 2, config: state.config ?? DEFAULT_CONFIG });
}

function jobSummaries(jobsDir) {
  const summaries = [];
  for (const entry of fs.readdirSync(jobsDir, { withFileTypes: true })) {
    if (!entry.isFile() || !entry.name.endsWith(".json")) continue;
    const file = path.join(jobsDir, entry.name);
    const job = readJobForScan(file);
    if (!validJob(job, entry.name)) continue;
    if (isActiveJob(job) && hasExited(job.pid)) {
      const timestamp = new Date().toISOString();
      const patch = job.phase === "cancelling" ? cancelledJobPatch(timestamp) : {
        status: "failed", phase: "failed", pid: null, completedAt: timestamp,
        errorMessage: "Codex worker exited before recording a result."
      };
      Object.assign(job, patch, { updatedAt: timestamp });
      atomicWriteJson(file, job);
    }
    const { request, rendered, result, reviewFiles, ...summary } = job;
    summaries.push(summary);
  }
  return summaries.sort((a, b) => String(b.updatedAt ?? "").localeCompare(String(a.updatedAt ?? "")));
}

export function generateJobId(prefix = "job") {
  const random = Math.random().toString(36).slice(2, 8);
  return `${prefix}-${Date.now().toString(36)}-${random}`;
}

function resumeFile(dir, sessionId) {
  const key = createHash("sha256").update(sessionId).digest("hex");
  return path.join(dir, "resume-" + key + ".json");
}

export function readResumeCandidate(cwd, sessionId) {
  if (!sessionId) return null;
  const saved = readJobForScan(resumeFile(resolveStateDir(cwd), sessionId));
  return saved?.sessionId === sessionId && validJob(saved) && isResumableTask(saved)
    ? saved : null;
}

export function transitionJob(cwd, id, change) {
  if (!validJobId(id)) throw new Error("Invalid job ID.");
  const dir = resolveStateDir(cwd);
  return withStateLock(dir, () => {
    migrateIndex(dir);
    const jobs = ensurePrivateDirectory(path.join(dir, "jobs"));
    const file = path.join(jobs, id + ".json");
    const previous = readOptionalJson(file);
    if (previous !== null && !validJob(previous, path.basename(file))) throw new Error("Invalid job record for " + id);
    const patch = change(previous);
    if (!patch) return null;
    const timestamp = new Date().toISOString();
    const next = { createdAt: timestamp, ...previous, ...patch, id, updatedAt: timestamp };
    atomicWriteJson(file, next);
    if (!previous || previous.status !== next.status) {
      const summaries = jobSummaries(jobs);
      // Only the latest thread per session needs to survive history pruning.
      const latestResumable = new Map();
      for (const job of summaries) {
        if (job.sessionId && isResumableTask(job) && !latestResumable.has(job.sessionId)) {
          latestResumable.set(job.sessionId, job.id);
        }
      }
      for (const job of summaries.slice(MAX_JOBS)) {
        if (isActiveJob(job)) continue;
        if (latestResumable.get(job.sessionId) === job.id) {
          const { id, sessionId, jobClass, threadId, status, title, completedAt, updatedAt } = job;
          atomicWriteJson(resumeFile(dir, sessionId), {
            id, sessionId, jobClass, threadId, status, title, summary: job.summary?.slice(0, 256), completedAt, updatedAt
          });
        }
        const jobFile = path.join(jobs, job.id + ".json");
        preservePrunedJobReview(cwd, dir, jobFile, job);
        fs.rmSync(path.join(jobs, job.id + ".log"), { force: true });
        fs.rmSync(jobFile, { force: true });
      }
    }
    return next;
  });
}

export function upsertJob(cwd, patch) {
  return transitionJob(cwd, patch.id, () => patch);
}

export function listJobs(cwd) {
  const dir = resolveStateDir(cwd);
  return withStateLock(dir, () => {
    migrateIndex(dir);
    return jobSummaries(ensurePrivateDirectory(path.join(dir, "jobs")));
  });
}

export function setConfig(cwd, key, value) {
  const dir = resolveStateDir(cwd);
  return withStateLock(dir, () => {
    migrateIndex(dir);
    const file = path.join(dir, "state.json");
    const config = { ...DEFAULT_CONFIG, ...readOptionalJson(file)?.config, [key]: value };
    atomicWriteJson(file, { version: 2, config });
  });
}

export function getConfig(cwd) {
  return { ...DEFAULT_CONFIG, ...readOptionalJson(path.join(resolveStateDir(cwd), "state.json"))?.config };
}

export function resolveJobFile(cwd, jobId) {
  if (!validJobId(jobId)) throw new Error("Invalid job ID.");
  return path.join(resolveStateDir(cwd), "jobs", jobId + ".json");
}

export function resolveJobLogFile(cwd, jobId) {
  if (!validJobId(jobId)) throw new Error("Invalid job ID.");
  const jobs = ensurePrivateDirectory(path.join(resolveStateDir(cwd), "jobs"));
  return path.join(jobs, jobId + ".log");
}
