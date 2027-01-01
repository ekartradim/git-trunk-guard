import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { git, installedConfig, markerPath, stateDirOf } from "./guard.mjs";
import { ACCEPT_CONFIG_FLAG, configCheck, toplevelOf } from "./config.mjs";

const SHORT_SHA_LENGTH = 12;
const STATUS_TIMEOUT_MS = 120_000;
const STATUS_MAX_BYTES = 64 * 1024 * 1024;

// Throws when git status fails: a failure must never read as a clean tree. The flags overrule the
// user's git config, which can hide untracked files and changed submodules.
function isClean(toplevel) {
  try {
    const args = ["status", "--porcelain", "--untracked-files=normal", "--ignore-submodules=none"];
    return execFileSync("git", args, { cwd: toplevel, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: STATUS_TIMEOUT_MS, maxBuffer: STATUS_MAX_BYTES }) === "";
  } catch (error) {
    throw new Error(`git status failed, so nobody knows whether the tree is clean; no marker written: ${(error.stderr || error.message).trim()}`);
  }
}

// Runs the check command on HEAD and writes the marker when it passes. Returns the exit code.
export function mark(cwd) {
  const toplevel = toplevelOf(cwd);
  const stateDir = stateDirOf(toplevel);
  const check = installedConfig(stateDir)?.check;
  if (!check) throw new Error("no installed check; run git-trunk-guard install first");
  const sha = git(["rev-parse", "--verify", "--quiet", "HEAD"], toplevel);
  if (!sha) throw new Error("no commit to mark yet");
  // The marker speaks for a commit, and a file that is not in it can change what the check sees.
  if (!isClean(toplevel)) throw new Error("uncommitted or untracked files; commit them (or ignore them), then mark again");

  const marker = markerPath(stateDir, sha);
  // A run that goes red must not leave an older green marker standing.
  rmSync(marker, { force: true });
  const short = sha.slice(0, SHORT_SHA_LENGTH);
  console.log(`git-trunk-guard: running "${check}" on ${short}`);
  const wantedCheck = configCheck(toplevel);
  if (wantedCheck !== check) {
    console.error(`git-trunk-guard: the config here asks for ${JSON.stringify(wantedCheck)}, which is not the installed check. A person can take it over with "git-trunk-guard install ${ACCEPT_CONFIG_FLAG}"`);
  }
  const startedAtMs = Date.now();
  const { status, signal, error } = spawnSync(check, { cwd: toplevel, shell: true, stdio: "inherit" });
  const durationMs = Date.now() - startedAtMs;
  if (error) throw new Error(`could not run the check command: ${error.message}`);
  if (status !== 0) {
    console.error(`git-trunk-guard: check failed on ${short} (${signal ?? `exit ${status}`}); no marker written`);
    return status || 1;
  }
  // A formatter or code generator in the check may have rewritten files. Then it passed on code that
  // is not this commit.
  if (git(["rev-parse", "HEAD"], toplevel) !== sha || !isClean(toplevel)) {
    throw new Error("the check command changed the working tree or HEAD; no marker written. Commit the changes, then mark again");
  }
  mkdirSync(dirname(marker), { recursive: true });
  const record = { sha, check, started_at: new Date(startedAtMs).toISOString(), duration_ms: durationMs };
  writeFileSync(marker, JSON.stringify(record, null, 2) + "\n");
  console.log(`git-trunk-guard: marked ${short}`);
  return 0;
}
