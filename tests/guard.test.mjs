// What the guard refuses and what it lets through, driven by real git commands.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { CLI, GIT_ENV, SKIP_ENV, addRemote, cli, commitFiles, git, installedRepo, makeBranch, makeRepo, run, tempDir, write } from "./helpers.mjs";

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

test("the guard does not read the config in the working tree, so deleting it opens nothing", () => {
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

const markersIn = (root) => {
  const dir = join(root, ".git", "git-trunk-guard", "markers");
  return existsSync(dir) ? readdirSync(dir) : [];
};

test("mark: a git status that fails is not a clean tree", () => {
  const root = installedRepo();
  write(root, "untracked.txt", "x\n");
  // With a broken index `git status` fails while `git rev-parse` still works.
  write(root, ".git/index", "not an index");
  const result = cli(root, "mark");
  assert.equal(result.status, 1, result.stdout);
  assert.match(result.stderr, /git status failed/);
  assert.deepEqual(markersIn(root), []);
});

test("mark: untracked files count even when the git config hides them", () => {
  const root = installedRepo();
  git(root, "config", "status.showUntrackedFiles", "no");
  write(root, "untracked.txt", "x\n");
  assert.match(cli(root, "mark").stderr, /uncommitted or untracked files/);
  assert.deepEqual(markersIn(root), []);
});

// On a case-insensitive filesystem, the macOS default, all of these are the file of refs/heads/main.
test("trunk is guarded in any spelling of upper and lower case", () => {
  const root = makeRepo();
  addRemote(root);
  assert.equal(cli(root, "install").status, 0);
  const unmarked = makeBranch(root, "feature", { marked: false });
  const before = git(root, "rev-parse", "main");
  for (const args of [
    ["update-ref", "refs/heads/MAIN", unmarked],
    ["update-ref", "refs/HEADS/main", unmarked],
    ["fetch", "-q", ".", "feature:Main"],
    ["push", "-q", "origin", "feature:MAIN"],
  ]) {
    const result = run(root, "git", args);
    assert.notEqual(result.status, 0, `git ${args.join(" ")} passed`);
    assert.match(result.stderr, /git-trunk-guard: .* is refused/);
  }
  assert.equal(git(root, "rev-parse", "main"), before);
});

test("a commit cannot loosen the check that judges it", () => {
  const root = installedRepo({ check: "exit 3" });
  git(root, "checkout", "-q", "-b", "sneaky");
  commitFiles(root, { ".git-trunk-guard.json": JSON.stringify({ trunk: "main", check: "true" }) });
  const marked = cli(root, "mark");
  assert.equal(marked.status, 3, "the installed check runs, not the one in the commit");
  assert.match(marked.stderr, /--accept-config/);
  const reinstalled = cli(root, "install");
  assert.equal(reinstalled.status, 1, "a plain install does not take the new check over");
  assert.match(reinstalled.stderr, /--accept-config/);
  assert.equal(cli(root, "mark").status, 3);
  git(root, "checkout", "-q", "main");
  assertTrunkStays(root, ["merge", "-q", "--ff-only", "sneaky"]);
});

test("a marker counts only for the check that is installed now", () => {
  const root = installedRepo();
  makeBranch(root, "feature", { marked: true });
  git(root, "checkout", "-q", "-b", "stricter");
  write(root, ".git-trunk-guard.json", JSON.stringify({ trunk: "main", check: "test -d ." }));
  assert.equal(run(root, process.execPath, [CLI, "install", "--accept-config"]).status, 0);
  git(root, "checkout", "-q", "-f", "main");
  assertTrunkStays(root, ["merge", "-q", "--ff-only", "feature"]);
  git(root, "checkout", "-q", "feature");
  assert.equal(cli(root, "mark").status, 0);
  git(root, "checkout", "-q", "main");
  assert.equal(run(root, "git", ["merge", "-q", "--ff-only", "feature"]).status, 0);
});

// A pre-push line starts with what the user typed as the source, and that may hold spaces.
test("push: a source with spaces in it does not hide the target", () => {
  const root = makeRepo();
  addRemote(root);
  assert.equal(cli(root, "install").status, 0);
  git(root, "checkout", "-q", "-b", "feature");
  const anHourAgo = `${Math.floor(Date.now() / 1000) - 3600} +0000`;
  commitFiles(root, { "feature.txt": "x\n" }, { ...GIT_ENV, GIT_COMMITTER_DATE: anHourAgo });
  const unmarked = git(root, "rev-parse", "feature");
  git(root, "checkout", "-q", "main");
  const source = "HEAD@{1 minute ago}";
  assert.equal(git(root, "rev-parse", source), unmarked);
  const refused = run(root, "git", ["push", "-q", "origin", `${source}:main`]);
  assert.notEqual(refused.status, 0, "the push passed");
  assert.match(refused.stderr, new RegExp(`pushing ${unmarked.slice(0, 12)} to main is refused`));
  const elsewhere = run(root, "git", ["push", "-q", "origin", `${source}:refs/heads/other`]);
  assert.equal(elsewhere.status, 0, elsewhere.stderr);
});

test("hook input with an unexpected number of fields is refused", () => {
  const root = installedRepo();
  const sha = git(root, "rev-parse", "main");
  for (const [hook, args, input] of [
    ["pre-push", ["origin", "url"], `${sha} refs/heads/other ${sha}\n`],
    ["reference-transaction", ["prepared"], `${sha} ${sha} refs/heads/other extra\n`],
  ]) {
    const result = spawnSync(join(root, ".git", "hooks", hook), args, { cwd: root, env: GIT_ENV, input, encoding: "utf8" });
    assert.equal(result.status, 1, hook);
    assert.match(result.stderr, /unexpected input from git/);
    assert.equal(spawnSync(join(root, ".git", "hooks", hook), args, { cwd: root, env: GIT_ENV, input: "" }).status, 0, `${hook} without updates`);
  }
});

// Filesystems that fold case do it beyond ASCII, and HFS+ also ignores zero-width characters.
test("trunk is guarded under names a filesystem may fold into it, other non-ASCII names are free", () => {
  const root = installedRepo({ trunk: "master" });
  git(root, "checkout", "-q", "-b", "feature");
  commitFiles(root, { "feature.txt": "x\n" });
  for (const ref of ["refs/heads/ma\u017Fter", "refs/head\u017F/master", "refs/heads/MA\u017FTER", "refs/heads/mas\u200Cter"]) {
    const result = run(root, "git", ["update-ref", ref, "feature"]);
    assert.notEqual(result.status, 0, `${JSON.stringify(ref)} passed`);
    assert.match(result.stderr, /moving master to [0-9a-f]{12} is refused/);
  }
  for (const name of ["gr\u00F6\u00DFe", "gro\u0308\u00DFe-2", "\u6771\u4EAC"]) {
    const result = run(root, "git", ["branch", name, "feature"]);
    assert.equal(result.status, 0, result.stderr);
  }
});

test("an awk that fails does not open trunk", () => {
  const root = installedRepo();
  const bin = tempDir("trunk-guard-bin-");
  write(bin, "awk", "#!/bin/sh\nexit 2\n", 0o755);
  const env = { ...GIT_ENV, PATH: `${bin}:${GIT_ENV.PATH}` };
  assertTrunkStays(root, ["commit", "-q", "--allow-empty", "-m", "direct"], env);
  assert.equal(run(root, "git", ["branch", "free"], env).status, 0);
});
