// What the guard refuses and what it lets through, driven by real git commands.
import assert from "node:assert/strict";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { GIT_ENV, SKIP_ENV, addRemote, cli, commitFiles, git, installedRepo, makeBranch, makeRepo, run, tempDir, write } from "./helpers.mjs";

const REFUSED = /git-trunk-guard: moving main to [0-9a-f]{12} is refused/;

function assertTrunkStays(root, args, env) {
  const before = git(root, "rev-parse", "main");
  const result = run(root, "git", args, env);
  assert.notEqual(result.status, 0, `git ${args.join(" ")} passed`);
  assert.match(result.stderr, REFUSED);
  assert.equal(git(root, "rev-parse", "main"), before);
}

test("every way to move trunk to an unmarked commit is refused", () => {
  const root = installedRepo();
  const unmarked = makeBranch(root, "feature", { marked: false });
  assertTrunkStays(root, ["commit", "-q", "--allow-empty", "-m", "direct"]);
  assertTrunkStays(root, ["merge", "-q", "--ff-only", "feature"]);
  assertTrunkStays(root, ["update-ref", "refs/heads/main", unmarked]);
  assertTrunkStays(root, ["reset", "-q", "--hard", "feature"]);
  git(root, "checkout", "-q", "feature");
  assertTrunkStays(root, ["branch", "-f", "main", "feature"]);
  assertTrunkStays(root, ["fetch", "-q", ".", "feature:main"]);
  git(root, "checkout", "-q", "-f", "main");
  assertTrunkStays(root, ["merge", "-q", "--no-ff", "-m", "merge", "feature"]);
  const another = installedRepo();
  makeBranch(another, "feature", { marked: false });
  // On another base, so that the pick makes a new commit.
  git(another, "fetch", "-q", root, "feature:theirs");
  assertTrunkStays(another, ["cherry-pick", "theirs"]);
});

test("a marked branch lands by fast-forward and by merge commit", () => {
  const root = installedRepo();
  const first = makeBranch(root, "first", { marked: true });
  const second = makeBranch(root, "second", { marked: true });
  assert.equal(run(root, "git", ["merge", "-q", "--ff-only", "first"]).status, 0);
  assert.equal(git(root, "rev-parse", "main"), first);
  const merge = run(root, "git", ["merge", "-q", "--no-ff", "-m", "merge second", "second"]);
  assert.equal(merge.status, 0, merge.stderr);
  assert.equal(git(root, "rev-parse", "main^2"), second);
});

test("a commit added after mark has no marker, so the branch is refused again", () => {
  const root = installedRepo();
  makeBranch(root, "feature", { marked: true });
  git(root, "checkout", "-q", "feature");
  commitFiles(root, { "late.txt": "late\n" });
  git(root, "checkout", "-q", "main");
  assertTrunkStays(root, ["merge", "-q", "--ff-only", "feature"]);
});

test("a merge commit with a change of its own is refused", () => {
  const root = installedRepo();
  makeBranch(root, "feature", { marked: true });
  git(root, "merge", "-q", "--no-ff", "--no-commit", "feature");
  write(root, "slipped-in.txt", "x\n");
  git(root, "add", ".");
  assertTrunkStays(root, ["commit", "-q", "-m", "merge with extra"]);
});

test("a marked branch merged into an unmarked one does not carry it onto trunk", () => {
  const root = installedRepo();
  makeBranch(root, "good", { marked: true });
  makeBranch(root, "unchecked", { marked: false });
  git(root, "checkout", "-q", "unchecked");
  git(root, "merge", "-q", "--no-ff", "-m", "merge good", "good");
  git(root, "checkout", "-q", "main");
  assertTrunkStays(root, ["merge", "-q", "--ff-only", "unchecked"]);
});

test("commits that a remote trunk already has are allowed: pull, and reset to published history", () => {
  const root = makeRepo();
  const remote = addRemote(root);
  assert.equal(cli(root, "install").status, 0);
  const published = git(root, "rev-parse", "main");
  const colleague = tempDir("trunk-guard-clone-");
  git(colleague, "clone", "-q", remote, ".");
  git(colleague, "config", "commit.gpgsign", "false");
  commitFiles(colleague, { "theirs.txt": "x\n" });
  git(colleague, "push", "-q", "origin", "main");
  const pull = run(root, "git", ["pull", "-q", "--ff-only", "origin", "main"]);
  assert.equal(pull.status, 0, pull.stderr);
  assert.equal(git(root, "rev-parse", "main"), git(colleague, "rev-parse", "main"));
  assert.equal(run(root, "git", ["reset", "-q", "--hard", published]).status, 0);
  git(root, "checkout", "-q", "-b", "elsewhere");
  assert.equal(run(root, "git", ["fetch", "-q", "origin", "main:main"]).status, 0);
});

test("push: an unmarked commit is refused whatever branch it comes from, a stack of marked merges passes", () => {
  const root = makeRepo();
  addRemote(root);
  assert.equal(cli(root, "install").status, 0);
  makeBranch(root, "unchecked", { marked: false });
  const refused = run(root, "git", ["push", "-q", "origin", "unchecked:main"]);
  assert.notEqual(refused.status, 0);
  assert.match(refused.stderr, /pushing [0-9a-f]{12} to main is refused/);
  assert.equal(run(root, "git", ["push", "-q", "origin", "unchecked"]).status, 0, "other branches push freely");
  for (const name of ["one", "two"]) {
    makeBranch(root, name, { marked: true });
    git(root, "merge", "-q", "--no-ff", "-m", `merge ${name}`, name);
  }
  const push = run(root, "git", ["push", "-q", "origin", "main"]);
  assert.equal(push.status, 0, push.stderr);
});

test("other branches, tags and housekeeping are left alone", () => {
  const root = installedRepo();
  makeBranch(root, "feature", { marked: false });
  for (const args of [["tag", "v1", "feature"], ["branch", "main-2", "feature"], ["branch", "team/main", "feature"], ["pack-refs", "--all"], ["gc", "-q"]]) {
    const result = run(root, "git", args);
    assert.equal(result.status, 0, `git ${args.join(" ")}: ${result.stderr}`);
  }
});

test("a linked worktree is guarded too, and a marker written in it counts in the main checkout", () => {
  const root = installedRepo();
  const lane = join(tempDir("trunk-guard-worktree-"), "lane");
  git(root, "worktree", "add", "-q", "-b", "lane", lane);
  commitFiles(lane, { "lane.txt": "x\n" });
  assertTrunkStays(lane, ["update-ref", "refs/heads/main", "HEAD"]);
  assert.equal(cli(lane, "mark").status, 0);
  assert.equal(run(root, "git", ["merge", "-q", "--ff-only", "lane"]).status, 0);
});

test("the guard does not read the config, so deleting it opens nothing", () => {
  const root = installedRepo();
  rmSync(join(root, ".git-trunk-guard.json"));
  assertTrunkStays(root, ["commit", "-q", "-am", "drop the config"]);
});

test("a trunk with another name is the one that is guarded", () => {
  const root = installedRepo({ trunk: "release/next" });
  const refused = run(root, "git", ["commit", "-q", "--allow-empty", "-m", "direct"]);
  assert.match(refused.stderr, /moving release\/next to/);
  git(root, "checkout", "-q", "-b", "main");
  assert.equal(run(root, "git", ["commit", "-q", "--allow-empty", "-m", "free"]).status, 0);
});

test("the skip variable lets one update through and logs it", () => {
  const root = installedRepo();
  assert.equal(run(root, "git", ["commit", "-q", "--allow-empty", "-m", "typo"], SKIP_ENV).status, 0);
  const rows = readFileSync(join(root, ".git", "git-trunk-guard", "skips.tsv"), "utf8").trim().split("\n");
  assert.equal(rows.length, 2);
  assert.ok(rows[1].includes(`reference-transaction\trefs/heads/main\t${git(root, "rev-parse", "main")}`));
  assertTrunkStays(root, ["commit", "-q", "--allow-empty", "-m", "next one"]);
});

test("a guard that cannot run refuses trunk and nothing else", () => {
  const root = installedRepo();
  rmSync(join(root, ".git", "git-trunk-guard", "guard.mjs"));
  const refused = run(root, "git", ["commit", "-q", "--allow-empty", "-m", "direct"]);
  assert.notEqual(refused.status, 0);
  assert.match(refused.stderr, /cannot run .*guard\.mjs/);
  git(root, "checkout", "-q", "-b", "feature");
  assert.equal(run(root, "git", ["commit", "-q", "--allow-empty", "-m", "free"]).status, 0);
});

test("mark: a failing check writes no marker, removes an older one and passes on its exit code", () => {
  const root = installedRepo({ check: 'test ! -f "$FAIL_FILE" || exit 7' });
  const sha = makeBranch(root, "feature", { marked: true });
  const marker = join(root, ".git", "git-trunk-guard", "markers", `${sha}.ok`);
  assert.equal(JSON.parse(readFileSync(marker, "utf8")).sha, sha);
  git(root, "checkout", "-q", "feature");
  const failFile = join(tempDir("trunk-guard-fail-"), "fail");
  writeFileSync(failFile, "");
  const red = cli(root, "mark", { ...GIT_ENV, FAIL_FILE: failFile });
  assert.equal(red.status, 7);
  assert.match(red.stderr, /check failed/);
  assert.equal(existsSync(marker), false);
});

test("mark: refuses a dirty tree, and a check that rewrites files", () => {
  const root = installedRepo({ check: "echo changed > formatted.txt" });
  write(root, "untracked.txt", "x\n");
  assert.match(cli(root, "mark").stderr, /uncommitted or untracked files/);
  rmSync(join(root, "untracked.txt"));
  assert.match(cli(root, "mark").stderr, /changed the working tree/);
  assert.equal(existsSync(join(root, ".git", "git-trunk-guard", "markers", `${git(root, "rev-parse", "HEAD")}.ok`)), false);
});

test("a trunk with unmarked history from before the install can be marked in place, then pushed to a new remote", () => {
  const root = installedRepo();
  const remote = tempDir("trunk-guard-remote-");
  git(remote, "init", "-q", "--bare");
  git(root, "remote", "add", "origin", remote);
  assert.match(run(root, "git", ["push", "-q", "origin", "main"]).stderr, /Run "git-trunk-guard mark" on it/);
  assert.equal(cli(root, "mark").status, 0);
  assert.equal(run(root, "git", ["push", "-q", "origin", "main"]).status, 0);
});

// git runs no reference-transaction hook for a branch rename or copy, so trunk does change locally
// (a documented limit). The push is where it stops.
test("an unmarked branch renamed over trunk cannot be pushed", () => {
  const root = makeRepo();
  addRemote(root);
  assert.equal(cli(root, "install").status, 0);
  makeBranch(root, "unchecked", { marked: false });
  run(root, "git", ["checkout", "-q", "unchecked"]);
  run(root, "git", ["branch", "-M", "unchecked", "main"]);
  assert.match(run(root, "git", ["push", "-q", "--force", "origin", "main"]).stderr, /pushing [0-9a-f]{12} to main is refused/);
});
