// Property tests: generated inputs, checked against what must always hold.
//
// The guard's one unforgivable error is to report itself active while git never runs it, or to run
// and let an unchecked commit onto trunk. These tests generate the shapes that error hides in:
//   - a foreign pre-push hook that carries the guard's line: when `status` calls it active, running
//     the hook on a push of an unmarked trunk must exit non-zero.
//   - random sequences of git operations on trunk: after every step trunk holds only a commit that
//     was marked, a clean merge of one, or a published one, and a marked branch always lands.
//
// A failure names its seed; replay it with PROPERTY_SEED=<seed>.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { test } from "node:test";
import { unguardedHooks } from "../src/install.mjs";
import { GIT_ENV, addRemote, cli, git as gitOrThrow, installedRepo, makeBranch, makeRepo, run, write } from "./helpers.mjs";
import { PROPERTY_SEED, seededRandom } from "./seeded-random.mjs";

const HOOK = "pre-push";
const REACH_CASES = 300;
// Each step starts git and the guard a few times, so few sequences.
const SEQUENCE_CASES = Number(process.env.SEQUENCE_CASES ?? 8);
const STEPS_PER_SEQUENCE = 8;
const MAX_LINES_AROUND = 3;
// Copied, not imported: the test checks the text `install` prints. Plain (Husky, or the last
// command) or with `|| exit 1` (anywhere else).
const RUNNER_CALL = `f="$(git rev-parse --git-common-dir)/git-trunk-guard/${HOOK}.sh"; [ ! -f "$f" ] || sh "$f" "$@"`;
const RUNNER_LINES = [RUNNER_CALL, `${RUNNER_CALL} || exit 1`];
// Lines real hooks carry (lefthook, pre-commit, Husky v8, hand-written ones), each safe to run in a
// throwaway repo. Some end the script before the guard's line, some only look as if they might.
const FRAGMENTS = [
  "echo checking",
  "true",
  "exit 0",
  "exec true",
  'if [ -n "$CI" ]; then exit 0; fi',
  '[ -n "$SKIP_HOOKS" ] && exit 0',
  '[ -z "$SKIP_HOOKS" ] && exit 0',
  "# exit 0 when CI is set",
  'echo "exit"',
  "trap 'echo bye' EXIT",
  "cat <<'EOF'\nhello\nEOF",
  "x=$(echo y)",
  "true || exit 1",
  "set -e",
  'lint() { echo lint; }',
  "( true )",
  '. "$(dirname -- "$0")/helper.sh"',
  "echo continued \\",
];
// Constructs that open before the guard's line and close after it, so the line may never run.
const WRAPPERS = [
  ["cat <<'EOF'", "EOF"],
  ['if [ -n "$CI" ]; then', "fi"],
  ["while false; do", "done"],
  ['case "$CI" in yes)', ";; esac"],
  ["skipped() {", "}"],
  ["echo '", "'"],
  ["false &&", ""],
];

function generateHook(random) {
  const before = Array.from({ length: random.int(0, MAX_LINES_AROUND) }, () => random.pick(FRAGMENTS));
  const after = Array.from({ length: random.chance(0.5) ? 0 : random.int(1, MAX_LINES_AROUND) }, () => random.pick(FRAGMENTS));
  const [open, close] = random.chance(0.3) ? random.pick(WRAPPERS) : [null, null];
  const runner = open === null ? [random.pick(RUNNER_LINES)] : [open, random.pick(RUNNER_LINES), close];
  return ["#!/bin/sh", ...before, ...runner, ...after].join("\n") + "\n";
}

test("a foreign pre-push hook reported as active refuses an unmarked trunk", () => {
  const root = installedRepo();
  write(root, ".git/hooks/helper.sh", "exit 0\n");
  const unmarked = gitOrThrow(root, "rev-parse", "main");
  const pushLine = `refs/heads/main ${unmarked} refs/heads/main ${"0".repeat(unmarked.length)}\n`;
  let claimedActive = 0;
  for (let index = 0; index < REACH_CASES; index++) {
    const seed = PROPERTY_SEED + index;
    const script = generateHook(seededRandom(seed));
    const hookFile = write(root, `.git/hooks/${HOOK}`, script, 0o755);
    if (unguardedHooks(root).some(({ hook }) => hook === HOOK)) continue;
    claimedActive++;
    const result = spawnSync(hookFile, ["origin", "url"], { cwd: root, env: GIT_ENV, input: pushLine, encoding: "utf8" });
    assert.notEqual(result.status, 0, `seed ${seed}: reported active, but the hook let the push through:\n${script}`);
  }
  // A generator that never produces an "active" hook would pass by testing nothing.
  assert.ok(claimedActive > REACH_CASES / 10, `only ${claimedActive} hooks were reported active`);
});

test("trunk only ever holds checked or published commits, and a marked branch always lands", () => {
  for (let index = 0; index < SEQUENCE_CASES; index++) {
    const seed = PROPERTY_SEED + index;
    const random = seededRandom(seed);
    const root = makeRepo();
    addRemote(root);
    assert.equal(cli(root, "install").status, 0);
    const git = (...args) => run(root, "git", args);
    const sha = (ref) => git("rev-parse", "--verify", "--quiet", ref).stdout.trim();
    const allCommits = () => git("rev-list", "--all").stdout.trim().split("\n");
    // The test's own record, not the guard's answer: a bug shared by the guard and its oracle would
    // pass both. `unchecked` are the commits no check ever saw; trunk must never contain one.
    const mayBeTrunk = new Set([sha("main")]);
    const unchecked = new Set();
    let branchCount = 0;
    const branch = (marked) => {
      const name = `branch-${++branchCount}`;
      const head = makeBranch(root, name, { marked });
      (marked ? mayBeTrunk : unchecked).add(head);
      return name;
    };
    const steps = {
      "commit on trunk": () => {
        write(root, `direct-${++branchCount}.txt`, "x\n");
        git("add", ".");
        git("commit", "-q", "-m", "direct");
      },
      "fast-forward a marked branch": () => {
        const name = branch(true);
        return { mustLand: name, result: git("merge", "-q", "--ff-only", name) };
      },
      "fast-forward an unmarked branch": () => git("merge", "-q", "--ff-only", branch(false)),
      "--no-ff merge of a marked branch": () => {
        const name = branch(true);
        const result = git("merge", "-q", "--no-ff", "-m", `merge ${name}`, name);
        if (result.status === 0) mayBeTrunk.add(sha("main"));
        return { mustLand: name, result };
      },
      "--no-ff merge of an unmarked branch": () => {
        const name = branch(false);
        git("merge", "-q", "--no-ff", "-m", `merge ${name}`, name);
      },
      "--no-ff merge of a marked branch, with an extra change": () => {
        const name = branch(true);
        git("merge", "-q", "--no-ff", "--no-commit", name);
        write(root, `extra-${branchCount}.txt`, "extra\n");
        git("add", ".");
        git("commit", "-q", "-m", `merge ${name} with extra`);
      },
      "fast-forward an unmarked branch that merged a marked one": () => {
        const marked = branch(true);
        const unmarked = branch(false);
        git("checkout", "-q", unmarked);
        git("merge", "-q", "--no-ff", "-m", `merge ${marked}`, marked);
        git("checkout", "-q", "main");
        git("merge", "-q", "--ff-only", unmarked);
      },
      "reset trunk to any commit": () => git("reset", "-q", "--hard", random.pick(allCommits())),
      "update-ref trunk to any commit": () => git("update-ref", "refs/heads/main", random.pick(allCommits())),
      "cherry-pick a commit": () => git("cherry-pick", branch(random.chance(0.5))),
      "push trunk": () => git("push", "-q", "origin", "main"),
    };
    const history = [];
    for (let step = 0; step < STEPS_PER_SEQUENCE; step++) {
      const name = random.pick(Object.keys(steps));
      history.push(name);
      const outcome = steps[name]();
      // Leave no half-done merge or cherry-pick for the next step.
      git("merge", "--abort");
      git("cherry-pick", "--abort");
      git("checkout", "-q", "-f", "main");
      git("reset", "-q");
      git("checkout", "-q", "--", ".");
      git("clean", "-qfd");
      const where = `seed ${seed}, steps: ${history.join(" -> ")}`;
      if (outcome?.mustLand) {
        assert.equal(outcome.result.status, 0, `${where}: a marked branch was refused: ${outcome.result.stderr}`);
        assert.equal(git("merge-base", "--is-ancestor", outcome.mustLand, "main").status, 0, `${where}: ${outcome.mustLand} is not on trunk`);
      }
      const trunk = sha("main");
      const published = git("merge-base", "--is-ancestor", trunk, "refs/remotes/origin/main").status === 0;
      assert.ok(published || mayBeTrunk.has(trunk), `${where}: trunk holds ${trunk}, neither checked nor published`);
      const leaked = git("rev-list", "main").stdout.trim().split("\n").filter((commit) => unchecked.has(commit));
      assert.deepEqual(leaked, [], `${where}: unchecked commits reached trunk`);
    }
  }
});
