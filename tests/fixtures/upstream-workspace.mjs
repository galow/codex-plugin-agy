// Adapted from OpenAI codex-plugin-cc at db52e28 (Apache-2.0).
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import test from "node:test";

const root = fs.mkdtempSync(path.join(os.tmpdir(), "codex-upstream-"));

test.after(() => fs.rmSync(root, { recursive: true, force: true }));

export function makeTempDir() {
  return fs.mkdtempSync(path.join(root, "workspace-"));
}

export function run(command, args, { cwd, env } = {}) {
  return spawnSync(command === "node" ? process.execPath : command, args, {
    cwd,
    env,
    encoding: "utf8",
    timeout: 15000,
    windowsHide: true
  });
}

export function initGitRepo(cwd) {
  run("git", ["init", "-b", "main"], { cwd });
  run("git", ["config", "user.name", "Codex Plugin Tests"], { cwd });
  run("git", ["config", "user.email", "tests@example.com"], { cwd });
  run("git", ["config", "commit.gpgsign", "false"], { cwd });
}
