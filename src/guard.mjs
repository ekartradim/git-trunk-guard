/**
 * The guard git runs, from the hooks `reference-transaction` and `pre-push`. `install` copies this
 * one file into the repo's git directory, so it must import nothing but Node's standard library.
 *
 *   node guard.mjs reference-transaction <trunk> <state>    `<old> <new> <ref>` lines on stdin
 *   node guard.mjs pre-push <trunk> <remote> <url>          push lines on stdin
 *
 * An agent hook that reads shell commands misses `timeout git merge`, an alias, `$(...)`, an IDE
 * button and a human terminal. Git sees every ref update however it was asked for, so the rule is
 * enforced here.
 *
 * A commit may become trunk when one of these holds:
 *   - a remote's trunk already has it: a pull, a fast-forward to the remote, a reset to published
 *     history. A remote trunk moved in the same transaction counts at its new value, because
 *     `git fetch origin main:main` updates both refs together.
 *   - it has a marker, written by `git-trunk-guard mark` after the check command passed on it. The
 *     marker must name the check that is installed now.
 *   - it is a clean merge of a marked second parent into a first parent that is on trunk already or
 *     is itself acceptable. Clean: its tree is exactly what `git merge-tree` gives for its parents.
 *
 * It fails closed for trunk only: an error while trunk moves refuses the update, and every other ref
 * is left alone. A guard that broke every ref would stop all work; one that broke open would let
 * through the update it exists for.
 */

import { execFileSync } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, readFileSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

export const HOOKS = ["reference-transaction", "pre-push"];
export const STATE_DIR_NAME = "git-trunk-guard";
// The only state in which a non-zero exit aborts the transaction; `committed` and `aborted` are
// reports after the fact.
export const PREPARED_STATE = "prepared";
const MARKERS_DIR = "markers";
// The trunk and the check as they were when a person installed them. The config file in the working
// tree belongs to the commit under test, which must not choose its own check.
export const INSTALLED_CONFIG = "config.json";
const SKIP_VARIABLE = "GIT_TRUNK_GUARD_SKIP";
const SKIP_LOG = "skips.tsv";
const SKIP_LOG_COLUMNS = ["ts", "hook", "ref", "sha", "cwd"];
const GIT_TIMEOUT_MS = 5000;
const ZERO_SHA = /^0+$/;
const REMOTES_PREFIX = "refs/remotes/";
const SHORT_SHA_LENGTH = 12;
const TRANSACTION_FIELDS = 3;
const PUSH_FIELDS = 4;
// Characters some filesystems leave out when they compare names, such as the zero-width joiner.
const IGNORABLE = /\p{Default_Ignorable_Code_Point}/gu;

// Returns "" on any git failure. Every caller here reads "" as "not proven", which refuses.
export function git(args, cwd) {
  try {
    return execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: GIT_TIMEOUT_MS }).trim();
  } catch {
    return "";
  }
}

// The common git directory, which every worktree of the repo shares: one marker counts in all.
export function stateDirOf(cwd) {
  const commonDir = git(["rev-parse", "--path-format=absolute", "--git-common-dir"], cwd);
  if (!commonDir) throw new Error("not inside a git repository");
  return join(commonDir, STATE_DIR_NAME);
}

export const markerPath = (stateDir, sha) => join(stateDir, MARKERS_DIR, `${sha}.ok`);

// The config `install` recorded, or null when there is none to rely on.
export function installedConfig(stateDir) {
  try {
    const { trunk, check } = JSON.parse(readFileSync(join(stateDir, INSTALLED_CONFIG), "utf8"));
    return trunk && check ? { trunk, check } : null;
  } catch {
    return null;
  }
}

// One line of hook input as the ref to update and its new SHA. A pre-push line starts with the source
// as the user typed it, which may hold spaces (`HEAD@{1 minute ago}`), so it is read from the right.
function parseUpdate(hook, line) {
  const fields = line.split(" ");
  if (hook === "pre-push" && fields.length >= PUSH_FIELDS) return { sha: fields.at(-3), ref: fields.at(-2) };
  if (hook === "reference-transaction" && fields.length === TRANSACTION_FIELDS) return { sha: fields[1], ref: fields[2] };
  throw new Error(`unexpected input from git: ${JSON.stringify(line)}`);
}

// On a case-insensitive filesystem (the macOS default) `refs/heads/MAIN` is the same file as
// `refs/heads/main`, and so are names with letters that fold to ASCII, such as U+017F for "s".
// core.ignorecase could be wrong or changed, so these names count as equal everywhere. Upper case
// first: JavaScript has no case folding, and only toUpperCase expands a sharp s to "SS".
const foldRef = (ref) => ref.replace(IGNORABLE, "").normalize("NFKC").toUpperCase().toLowerCase();
const isTrunkRef = (ref, trunk) => foldRef(ref) === foldRef(`refs/heads/${trunk}`);

const isAncestor = (sha, tip, cwd) => git(["merge-base", sha, tip], cwd) === sha;

// `pendingTips` are the remote trunks this same transaction moves: while it is prepared, the remote
// ref still holds its old value.
function isPublished(trunk, sha, cwd, pendingTips) {
  if (pendingTips.some((tip) => isAncestor(sha, tip, cwd))) return true;
  const remoteTrunks = git(["remote"], cwd)
    .split("\n")
    .filter(Boolean)
    .map((remote) => `${REMOTES_PREFIX}${remote}/${trunk}`);
  if (remoteTrunks.length === 0) return false;
  return git(["for-each-ref", "--contains", sha, "--format=%(refname)", ...remoteTrunks], cwd) !== "";
}

function isMarked({ stateDir, check }, sha) {
  try {
    const marker = JSON.parse(readFileSync(markerPath(stateDir, sha), "utf8"));
    return marker.sha === sha && marker.check === check;
  } catch {
    return false;
  }
}

// `currentTrunk` is the SHA trunk holds before this update, "" when there is none or when it vouches
// for nothing (a push).
function mayBecomeTrunk(context, sha) {
  const { trunk, cwd, pendingTips, currentTrunk } = context;
  let commit = sha;
  // A marked head merged with --no-ff makes a commit the checks never saw. It qualifies through its
  // parents, so a stack of such merges is followed down its first parents.
  while (true) {
    if (isMarked(context, commit) || isPublished(trunk, commit, cwd, pendingTips)) return true;
    const [firstParent, secondParent, ...moreParents] = git(["rev-parse", `${commit}^@`], cwd).split("\n").filter(Boolean);
    if (!secondParent || moreParents.length > 0 || !isMarked(context, secondParent)) return false;
    // A change slipped into the merge commit, or a conflict resolved in it, gives another tree.
    // merge-tree exits non-zero on a conflict, so `git` returns "".
    const cleanMergeTree = git(["merge-tree", "--write-tree", firstParent, secondParent], cwd);
    if (cleanMergeTree === "" || cleanMergeTree !== git(["rev-parse", `${commit}^{tree}`], cwd)) return false;
    // Without a look at the first parent, a marked branch merged into an unchecked one would carry
    // the unchecked one onto trunk by fast-forward.
    if (currentTrunk && isAncestor(firstParent, currentTrunk, cwd)) return true;
    commit = firstParent;
  }
}

// Why this update of trunk must not happen, or null when it may.
function refusalFor(context, hook, { sha, ref }) {
  const { trunk, cwd } = context;
  // A delete publishes no code. `pack-refs` (and so `gc --auto`) also deletes the loose copy of
  // every ref this way after writing it to packed-refs.
  if (ZERO_SHA.test(sha)) return null;
  // The old value on stdin cannot tell a new trunk from a no-op: git sends zeros for a forced
  // `update-ref` and for `pack-refs` too. So the value the ref holds now decides.
  const currentTrunk = hook === "reference-transaction" ? git(["rev-parse", "--verify", "--quiet", ref], cwd) : "";
  if (currentTrunk && currentTrunk === sha) return null;
  if (mayBecomeTrunk({ ...context, currentTrunk }, sha)) return null;
  const short = sha.slice(0, SHORT_SHA_LENGTH);
  const isPush = hook === "pre-push";
  const action = isPush ? `pushing ${short} to ${trunk}` : `moving ${trunk} to ${short}`;
  const fix = isPush ? `Run "git-trunk-guard mark" on it, then push again.` : `Commit on a branch, run "git-trunk-guard mark" there, then merge the marked branch into ${trunk}.`;
  return `${action} is refused: no marker for this commit from the installed check. ${fix} To let this one through anyway, a person can set ${SKIP_VARIABLE}=1 (logged to ${SKIP_LOG}).`;
}

function recordSkip({ stateDir, cwd }, hook, ref, sha) {
  const file = join(stateDir, SKIP_LOG);
  mkdirSync(stateDir, { recursive: true });
  if (!existsSync(file)) appendFileSync(file, SKIP_LOG_COLUMNS.join("\t") + "\n");
  appendFileSync(file, [new Date().toISOString(), hook, ref, sha, cwd].join("\t") + "\n");
}

async function guard(hook, trunk, hookArgs) {
  if (hook === "reference-transaction" && hookArgs[0] !== PREPARED_STATE) return;
  const refuse = (reason) => {
    process.stderr.write(`git-trunk-guard: ${reason}\n`);
    process.exitCode = 1;
  };
  let input = "";
  for await (const chunk of process.stdin.setEncoding("utf8")) input += chunk;
  try {
    const updates = input.split("\n").filter(Boolean).map((line) => parseUpdate(hook, line));
    const trunkUpdates = updates.filter(({ ref }) => isTrunkRef(ref, trunk));
    if (trunkUpdates.length === 0) return;
    const cwd = process.cwd();
    // `refs/remotes/<remote>/<trunk>`; pre-push lines name the remote's refs, never these.
    const isRemoteTrunk = (ref) => ref.startsWith(REMOTES_PREFIX) && ref.slice(REMOTES_PREFIX.length).split("/").slice(1).join("/") === trunk;
    const pendingTips = updates.filter(({ ref, sha }) => isRemoteTrunk(ref) && !ZERO_SHA.test(sha)).map(({ sha }) => sha);
    const stateDir = stateDirOf(cwd);
    const check = installedConfig(stateDir)?.check;
    if (!check) throw new Error("no installed check; run git-trunk-guard install");
    const context = { trunk, check, stateDir, cwd, pendingTips };
    for (const update of trunkUpdates) {
      const refusal = refusalFor(context, hook, update);
      if (!refusal) continue;
      if (process.env[SKIP_VARIABLE] !== "1") return refuse(refusal);
      recordSkip(context, hook, hook === "pre-push" ? `${hookArgs[0]}:${update.ref}` : update.ref, update.sha);
    }
  } catch (error) {
    refuse(`${String(error?.message ?? error).replace(/\s+/g, " ")}; ${trunk} stays put (the guard fails closed for ${trunk})`);
  }
}

// Only when git runs this file; the command line tool imports the helpers above.
function isEntryPoint() {
  try {
    return realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (isEntryPoint()) {
  const [hook, trunk, ...hookArgs] = process.argv.slice(2);
  await guard(hook, trunk, hookArgs);
}
