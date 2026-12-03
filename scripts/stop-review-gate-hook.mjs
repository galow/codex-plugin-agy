#!/usr/bin/env node
// Modified for the Antigravity port of OpenAI codex-plugin-cc.

import fs from "node:fs";
import process from "node:process";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

import { getCodexAvailability } from "./lib/codex.mjs";
import { loadPromptTemplate, interpolateTemplate } from "./lib/prompts.mjs";
import { getConfig, isActiveJob, listJobs } from "./lib/state.mjs";
import { filterJobsForCurrentSession, getCurrentSessionId, sortJobsNewestFirst } from "./lib/job-control.mjs";
import { acknowledgeReviewEdits, clearToolWindows, collectReviewEdits, tryReviewLock } from "./lib/turn-edits.mjs";
import { SESSION_ID_ENV } from "./lib/tracked-jobs.mjs";
import { resolveWorkspaceRoot } from "./lib/workspace.mjs";

const STOP_REVIEW_TIMEOUT_MS = 15 * 60 * 1000;
const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(SCRIPT_DIR, "..");

function readHookInput() {
  const raw = fs.readFileSync(0, "utf8").trim();
  if (!raw) {
    return {};
  }
  return JSON.parse(raw);
}

function emitDecision(payload) {
  process.stdout.write(`${JSON.stringify(payload)}\n`);
}

function logNote(message) {
  if (!message) {
    return;
  }
  process.stderr.write(`${message}\n`);
}

function getHookSessionId(input) {
  return getCurrentSessionId({ sessionId: input.conversationId || input.session_id });
}

function buildStopReviewPrompt(scopes) {
  const template = loadPromptTemplate(ROOT_DIR, "stop-review-gate");
  return interpolateTemplate(template, {
    REVIEW_SCOPES: JSON.stringify(scopes, null, 2)
  });
}

function buildSetupNote(cwd) {
  const availability = getCodexAvailability(cwd);
  if (availability.available) {
    return null;
  }

  const detail = availability.detail ? ` ${availability.detail}.` : "";
  return `Codex is not set up for the review gate.${detail} Run /codex-setup.`;
}

function parseStopReviewOutput(rawOutput) {
  const text = String(rawOutput ?? "").trim();
  if (!text) {
    return {
      ok: false,
      reason:
        "The stop-time Codex review task returned no final output. Run /codex-review --wait manually or bypass the gate."
    };
  }

  const firstLine = text.split(/\r?\n/, 1)[0].trim();
  if (firstLine.startsWith("ALLOW:")) {
    return { ok: true, reviewed: true, reason: null };
  }
  if (firstLine.startsWith("BLOCK:")) {
    const reason = firstLine.slice("BLOCK:".length).trim() || text;
    return {
      ok: false,
      reviewed: true,
      reason: `Codex stop-time review found issues that still need fixes before ending the session: ${reason}`
    };
  }

  return {
    ok: false,
    reason:
      "The stop-time Codex review task returned an unexpected answer. Run /codex-review --wait manually or bypass the gate."
  };
}

function runStopReview(cwd, sessionId, scopes) {
  const scriptPath = path.join(SCRIPT_DIR, "codex-companion.mjs");
  const prompt = buildStopReviewPrompt(scopes);
  const childEnv = {
    ...process.env,
    ...(sessionId ? { [SESSION_ID_ENV]: sessionId } : {})
  };
  const result = spawnSync(process.execPath, [scriptPath, "stop-review", "--json"], {
    cwd,
    env: childEnv,
    input: prompt,
    encoding: "utf8",
    timeout: STOP_REVIEW_TIMEOUT_MS
  });

  if (result.error?.code === "ETIMEDOUT") {
    return {
      ok: false,
      reason:
        "The stop-time Codex review task timed out after 15 minutes. Run /codex-review --wait manually or bypass the gate."
    };
  }

  if (result.status !== 0) {
    const detail = String(result.stderr || result.stdout || "").trim();
    return {
      ok: false,
      reason: detail
        ? `The stop-time Codex review task failed: ${detail}`
        : "The stop-time Codex review task failed. Run /codex-review --wait manually or bypass the gate."
    };
  }

  try {
    const payload = JSON.parse(result.stdout);
    return parseStopReviewOutput(payload?.rawOutput);
  } catch {
    return {
      ok: false,
      reason:
        "The stop-time Codex review task returned invalid JSON. Run /codex-review --wait manually or bypass the gate."
    };
  }
}

async function main() {
  const input = readHookInput();
  if (!input.cwd || input.fullyIdle === false) {
    emitDecision({});
    return;
  }
  const cwd = input.cwd;
  const workspaceRoot = resolveWorkspaceRoot(cwd);
  const config = getConfig(workspaceRoot);
  const sessionId = getHookSessionId(input);
  if (config.stopReviewGate) clearToolWindows(workspaceRoot, sessionId);
  if (input.continuationActive || (input.terminationReason !== undefined && input.terminationReason !== "NO_TOOL_CALL")) {
    emitDecision({});
    return;
  }

  const jobs = sortJobsNewestFirst(filterJobsForCurrentSession(listJobs(workspaceRoot), { sessionId }));
  const runningJob = jobs.find(isActiveJob);
  const runningTaskNote = runningJob
    ? `Codex task ${runningJob.id} is still running. Check /codex-status and use /codex-cancel ${runningJob.id} if you want to stop it before ending the session.`
    : null;

  if (!config.stopReviewGate) {
    logNote(runningTaskNote);
    emitDecision({});
    return;
  }

  const release = tryReviewLock(workspaceRoot, sessionId);
  if (!release) {
    logNote(runningTaskNote);
    emitDecision({});
    return;
  }

  try {
    const { scopes, editIds } = await collectReviewEdits(input, workspaceRoot, sessionId);
    if (scopes.length) {
      const setupNote = buildSetupNote(cwd);
      if (setupNote) {
        logNote(setupNote);
      } else {
        const review = runStopReview(cwd, sessionId, scopes);
        if (review.reviewed) acknowledgeReviewEdits(workspaceRoot, sessionId, editIds);
        if (!review.ok) {
          emitDecision({
            decision: "continue",
            reason: runningTaskNote ? `${runningTaskNote} ${review.reason}` : review.reason
          });
          return;
        }
      }
    }

    logNote(runningTaskNote);
    emitDecision({});
  } finally {
    release();
  }
}

try {
  await main();
} catch (error) {
  const message = error instanceof Error ? error.message : String(error);
  process.stderr.write(`${message}\n`);
  process.exitCode = 1;
}
