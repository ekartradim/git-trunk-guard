import { spawnSync } from "node:child_process";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { git, markerPath, stateDirOf } from "./guard.mjs";
import { readRepo } from "./config.mjs";

const SHORT_SHA_LENGTH = 12;

// Runs the check command on HEAD and writes the marker when it passes. Returns the exit code.
export function mark(cwd) {
  const { toplevel, check } = readRepo(cwd);
  const sha = git(["rev-parse", "--verify", "--quiet", "HEAD"], toplevel);
  if (!sha) throw new Error("no commit to mark yet");
  const statusOf = () => git(["status", "--porcelain"], toplevel);
  // The marker speaks for a commit, and a file that is not in it can change what the check sees.
  if (statusOf() !== "") throw new Error("uncommitted or untracked files; commit them (or ignore them), then mark again");

  const marker = markerPath(stateDirOf(toplevel), sha);
  // A run that goes red must not leave an older green marker standing.
  rmSync(marker, { force: true });
  const short = sha.slice(0, SHORT_SHA_LENGTH);
  console.log(`git-trunk-guard: running "${check}" on ${short}`);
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
  if (git(["rev-parse", "HEAD"], toplevel) !== sha || statusOf() !== "") {
    throw new Error("the check command changed the working tree or HEAD; no marker written. Commit the changes, then mark again");
  }
  mkdirSync(dirname(marker), { recursive: true });
  const record = { sha, check, started_at: new Date(startedAtMs).toISOString(), duration_ms: durationMs };
  writeFileSync(marker, JSON.stringify(record, null, 2) + "\n");
  console.log(`git-trunk-guard: marked ${short}`);
  return 0;
}
