// Every test runs in a throwaway repo under the OS temp dir, never in this one.
import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after } from "node:test";
import { fileURLToPath } from "node:url";

export const CLI = fileURLToPath(new URL("../bin/git-trunk-guard.mjs", import.meta.url));
// Left out: what would change the guard's or Husky's behaviour under test.
const { GIT_TRUNK_GUARD_SKIP, HUSKY, ...INHERITED_ENV } = process.env;
export const GIT_ENV = {
  ...INHERITED_ENV,
  GIT_AUTHOR_NAME: "t",
  GIT_AUTHOR_EMAIL: "t@example.com",
  GIT_COMMITTER_NAME: "t",
  GIT_COMMITTER_EMAIL: "t@example.com",
};
export const SKIP_ENV = { ...GIT_ENV, GIT_TRUNK_GUARD_SKIP: "1" };

const roots = [];
after(() => roots.forEach((root) => rmSync(root, { recursive: true, force: true })));

// realpath: on macOS the temp dir is a symlink, and git prints resolved paths.
export function tempDir(prefix) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  roots.push(root);
  return root;
}

export const run = (cwd, command, args, env = GIT_ENV) => spawnSync(command, args, { cwd, env, encoding: "utf8" });
export const cli = (cwd, command, env) => run(cwd, process.execPath, [CLI, command], env);
export const git = (cwd, ...args) => execFileSync("git", args, { cwd, env: GIT_ENV, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();

// With a hooks path set for the whole machine, every throwaway repo would share it and the tests
// would install hooks there.
const sharedHooksPath = run(tmpdir(), "git", ["config", "--get", "core.hooksPath"]).stdout.trim();
if (sharedHooksPath) throw new Error(`these tests need a machine without a global core.hooksPath (found ${sharedHooksPath})`);

export function write(root, path, text, mode) {
  const file = join(root, path);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, text);
  if (mode) chmodSync(file, mode);
  return file;
}

// Commits `files` (path -> content) on the checked-out branch and returns git's result.
export function commitFiles(root, files, env = GIT_ENV) {
  for (const [path, content] of Object.entries(files)) write(root, path, content);
  run(root, "git", ["add", "."], env);
  return run(root, "git", ["commit", "-q", "-m", "change"], env);
}

// A repo on the trunk with one commit that holds the config; the guard is not installed yet.
export function makeRepo({ check = "true", trunk = "main" } = {}) {
  const root = tempDir("trunk-guard-");
  git(root, "init", "-q", "-b", trunk);
  git(root, "config", "commit.gpgsign", "false");
  commitFiles(root, { ".git-trunk-guard.json": JSON.stringify({ trunk, check }) });
  return root;
}

export function installedRepo(options) {
  const root = makeRepo(options);
  const result = cli(root, "install");
  if (result.status !== 0) throw new Error(result.stderr);
  return root;
}

// A bare origin that already holds main.
export function addRemote(root) {
  const remote = tempDir("trunk-guard-remote-");
  git(remote, "init", "-q", "--bare", "-b", "main");
  git(root, "remote", "add", "origin", remote);
  git(root, "push", "-q", "origin", "main");
  return remote;
}

// A branch off main with one commit of its own file, marked when asked; leaves main checked out.
export function makeBranch(root, name, { marked }) {
  git(root, "checkout", "-q", "-b", name, "main");
  commitFiles(root, { [`${name}.txt`]: `${name}\n` });
  if (marked) {
    const result = cli(root, "mark");
    if (result.status !== 0) throw new Error(result.stderr);
  }
  const sha = git(root, "rev-parse", "HEAD");
  git(root, "checkout", "-q", "main");
  return sha;
}
