import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";

import { atomicWriteJson, readOptionalJson } from "./fs.mjs";
import { DEFAULT_CONTINUE_PROMPT } from "./prompts.mjs";

export function relativeFile(root, cwd, name) {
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

export function evidenceFile(stateDir, session, suffix) {
  const key = createHash("sha256").update(session).digest("hex");
  return path.join(stateDir, `review-${key}-${suffix}.json`);
}

export function readReviewEvidence(file) {
  const saved = readOptionalJson(file);
  if (!saved || Array.isArray(saved)) return { edits: saved ?? [], stagedJobIds: [] };
  return saved;
}

export function saveReviewEvidence(file, evidence) {
  if (evidence.edits.length || evidence.stagedJobIds.length) atomicWriteJson(file, evidence);
  else fs.rmSync(file, { force: true });
}

export function jobReviewEdit(workspace, job, legacyEdit) {
  const reportedFiles = [...(job.reviewFiles ?? []), ...(job.result?.touchedFiles ?? [])];
  const files = [...new Set(reportedFiles.map((name) => relativeFile(workspace, workspace, name)).filter(Boolean))];
  if (!files.length) return null;

  const request = legacyEdit?.request || job.request?.prompt || (job.request?.resumeLast ? DEFAULT_CONTINUE_PROMPT : undefined);
  return { id: randomUUID(), files, request, index: legacyEdit?.index };
}

// Called under the state lock before deleting a job and its log.
export function preservePrunedJobReview(workspace, stateDir, jobFile, job) {
  if (job.jobClass !== "task" || !job.write || !job.sessionId) return;
  const file = evidenceFile(stateDir, job.sessionId, "edits");
  const evidence = readReviewEvidence(file);
  if (evidence.stagedJobIds.includes(job.id)) return;

  const legacyEdit = evidence.edits.find((edit) => edit.jobIds?.includes(job.id));
  if (!legacyEdit && !job.reviewRequested) return;
  const stored = readOptionalJson(jobFile);
  if (!stored) return;
  const edit = jobReviewEdit(workspace, stored, legacyEdit);
  if (!edit) return;
  evidence.edits.push(edit);
  evidence.stagedJobIds.push(job.id);
  saveReviewEvidence(file, evidence);
}
