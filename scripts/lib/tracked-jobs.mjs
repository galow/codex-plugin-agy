import fs from "node:fs";
import process from "node:process";

import { cancelledJobPatch, resolveJobLogFile, transitionJob } from "./state.mjs";

export const SESSION_ID_ENV = "CODEX_COMPANION_SESSION_ID";

export function nowIso() {
  return new Date().toISOString();
}

function normalizeProgressEvent(value) {
  if (value && typeof value === "object" && !Array.isArray(value)) {
    return {
      message: String(value.message ?? "").trim(),
      phase: typeof value.phase === "string" && value.phase.trim() ? value.phase.trim() : null,
      threadId: typeof value.threadId === "string" && value.threadId.trim() ? value.threadId.trim() : null,
      turnId: typeof value.turnId === "string" && value.turnId.trim() ? value.turnId.trim() : null,
      stderrMessage: value.stderrMessage == null ? null : String(value.stderrMessage).trim(),
      logTitle: typeof value.logTitle === "string" && value.logTitle.trim() ? value.logTitle.trim() : null,
      logBody: value.logBody == null ? null : String(value.logBody).trimEnd(),
      touchedFiles: Array.isArray(value.touchedFiles) ? value.touchedFiles : []
    };
  }

  return {
    message: String(value ?? "").trim(),
    phase: null,
    threadId: null,
    turnId: null,
    stderrMessage: String(value ?? "").trim(),
    logTitle: null,
    logBody: null,
    touchedFiles: []
  };
}

export function appendLogLine(logFile, message) {
  const normalized = String(message ?? "").trim();
  if (!logFile || !normalized) {
    return;
  }
  fs.appendFileSync(logFile, `[${nowIso()}] ${normalized}\n`, { mode: 0o600 });
}

export function appendLogBlock(logFile, title, body) {
  if (!logFile || !body) {
    return;
  }
  fs.appendFileSync(logFile, `\n[${nowIso()}] ${title}\n${String(body).trimEnd()}\n`, { mode: 0o600 });
}

export function createJobLogFile(workspaceRoot, jobId, title) {
  const logFile = resolveJobLogFile(workspaceRoot, jobId);
  fs.writeFileSync(logFile, "", { mode: 0o600 });
  if (title) {
    appendLogLine(logFile, `Starting ${title}.`);
  }
  return logFile;
}

export function createJobRecord(base, options = {}) {
  const env = options.env ?? process.env;
  const sessionId = options.sessionId ?? env[options.sessionIdEnv ?? SESSION_ID_ENV];
  return {
    ...base,
    createdAt: nowIso(),
    ...(sessionId ? { sessionId } : {})
  };
}

export function createJobProgressUpdater(workspaceRoot, jobId) {
  let lastPhase = null;
  let lastThreadId = null;
  let lastTurnId = null;

  return (event) => {
    const normalized = normalizeProgressEvent(event);
    const patch = { id: jobId };
    let changed = false;

    if (normalized.phase && normalized.phase !== lastPhase) {
      lastPhase = normalized.phase;
      patch.phase = normalized.phase;
      changed = true;
    }

    if (normalized.threadId && normalized.threadId !== lastThreadId) {
      lastThreadId = normalized.threadId;
      patch.threadId = normalized.threadId;
      changed = true;
    }

    if (normalized.turnId && normalized.turnId !== lastTurnId) {
      lastTurnId = normalized.turnId;
      patch.turnId = normalized.turnId;
      changed = true;
    }

    if (!changed && !normalized.touchedFiles.length) {
      return;
    }

    transitionJob(workspaceRoot, jobId, (job) => {
      if (job?.status !== "running") return null;
      if (job.phase === "cancelling") delete patch.phase;
      // Save review evidence before the turn or its worker can be interrupted.
      if (job.write && job.sessionId && normalized.touchedFiles.length) {
        const files = new Set([...(job.reviewFiles ?? []), ...normalized.touchedFiles]);
        if (files.size !== (job.reviewFiles?.length ?? 0)) return { ...patch, reviewFiles: [...files] };
      }
      return changed ? patch : null;
    });
  };
}

export function createProgressReporter({ stderr = false, logFile = null, onEvent = null } = {}) {
  if (!stderr && !logFile && !onEvent) {
    return null;
  }

  return (eventOrMessage) => {
    const event = normalizeProgressEvent(eventOrMessage);
    onEvent?.(event);
    const stderrMessage = event.stderrMessage ?? event.message;
    if (stderr && stderrMessage) {
      process.stderr.write(`[codex] ${stderrMessage}\n`);
    }
    appendLogLine(logFile, event.message);
    appendLogBlock(logFile, event.logTitle, event.logBody);
  };
}

export async function runTrackedJob(job, runner, options = {}) {
  const { workspaceRoot, id } = job;
  const logFile = options.logFile ?? job.logFile ?? null;
  const running = transitionJob(workspaceRoot, id, (previous) => {
    if (options.queued && !previous) return null;
    if (previous && (previous.status !== "queued" || previous.phase === "cancelling")) return null;
    return { ...job, status: "running", startedAt: nowIso(), phase: "starting", pid: process.pid, logFile };
  });
  if (!running) throw new Error(`Job ${id} is no longer queued.`);

  try {
    const execution = await runner();
    const status = execution.exitStatus === 0 ? "completed" : "failed";
    const completed = transitionJob(workspaceRoot, id, (previous) => {
      if (previous?.status !== "running") return null;
      if (previous.phase === "cancelling") return cancelledJobPatch();
      return {
        status,
        threadId: execution.threadId ?? null,
        turnId: execution.turnId ?? null,
        summary: execution.summary,
        phase: status === "completed" ? "done" : "failed",
        pid: null,
        completedAt: nowIso(),
        result: execution.payload,
        rendered: execution.rendered
      };
    });
    if (!completed || completed.status === "cancelled") throw new Error("Cancelled by user.");
    appendLogBlock(logFile, "Final output", execution.rendered);
    return execution;
  } catch (error) {
    const errorMessage = error instanceof Error ? error.message : String(error);
    transitionJob(workspaceRoot, id, (previous) => {
      if (previous?.status !== "running") return null;
      if (previous.phase === "cancelling") return cancelledJobPatch();
      return { status: "failed", phase: "failed", errorMessage, pid: null, completedAt: nowIso() };
    });
    throw error;
  }
}
