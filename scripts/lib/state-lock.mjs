// Publish a directory that already contains its owner's PID. A competing
// rename cannot replace a nonempty directory, including on Windows.
import fs from "node:fs";
import path from "node:path";

function removeEmptyLock(dir) {
  try {
    fs.rmdirSync(dir);
  } catch (error) {
    if (!["ENOENT", "ENOTEMPTY", "EEXIST"].includes(error.code)) throw error;
  }
}

function recoverAbandonedLock(lock) {
  let owners;
  try {
    owners = fs.readdirSync(lock);
  } catch (error) {
    if (error.code === "ENOENT") return;
    throw error;
  }
  for (const owner of owners) {
    const pid = Number(owner.split("-")[0]);
    try {
      process.kill(pid, 0);
      return;
    } catch (error) {
      if (error.code !== "ESRCH") return;
    }
    // The unique filename prevents competing recoveries from removing the
    // next holder's ownership record.
    fs.rmSync(path.join(lock, owner), { force: true });
  }
  removeEmptyLock(lock);
}

export function tryDirectoryLock(dir, name) {
  fs.mkdirSync(dir, { recursive: true });
  const candidate = fs.mkdtempSync(path.join(dir, ".writer-"));
  const owner = process.pid + "-" + path.basename(candidate);
  const lock = path.join(dir, name);
  try {
    fs.writeFileSync(path.join(candidate, owner), "");
    fs.renameSync(candidate, lock);
  } catch (error) {
    fs.rmSync(candidate, { recursive: true, force: true });
    if (!["ENOTEMPTY", "EEXIST", "EPERM", "EACCES"].includes(error.code)) throw error;
    recoverAbandonedLock(lock);
    return null;
  }
  return () => {
    fs.renameSync(lock, candidate);
    fs.rmSync(candidate, { recursive: true });
  };
}

export function withStateLock(dir, update) {
  const deadline = Date.now() + 30000;
  const wait = new Int32Array(new SharedArrayBuffer(4));
  for (;;) {
    const release = tryDirectoryLock(dir, ".state-lock");
    if (release) {
      try {
        return update();
      } finally {
        release();
      }
    }
    if (Date.now() >= deadline) throw new Error("Timed out waiting to update Codex job state.");
    Atomics.wait(wait, 0, 0, 10);
  }
}
