// Installing the guard, and telling whether git really runs it.
//
// The Husky layout is a copy of what Husky v9 writes: core.hooksPath `.husky/_`, a runner `h`, and
// generated hooks that source it and then run the committed `.husky/<hook>`.
import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { unguardedHooks } from "../src/install.mjs";
import { CLI, GIT_ENV, SKIP_ENV, addRemote, cli, git, makeRepo, run, write } from "./helpers.mjs";

const HUSKY_RUNNER = `#!/usr/bin/env sh
s=$(dirname "$(dirname "$0")")/$(basename "$0")
[ ! -f "$s" ] && exit 0
sh -e "$s" "$@"
`;
const HUSKY_HOOK = '#!/usr/bin/env sh\n. "$(dirname "$0")/h"';

const unguarded = (root) => unguardedHooks(root).map(({ hook }) => hook);
const commitOnMain = (root, env = GIT_ENV) => run(root, "git", ["commit", "-q", "--allow-empty", "-m", "unmarked"], env);

// A repo with Husky v9's generated hooks directory.
function huskyRepo() {
  const root = makeRepo();
  write(root, ".husky/_/h", HUSKY_RUNNER);
  write(root, ".husky/_/pre-push", HUSKY_HOOK, 0o755);
  git(root, "config", "core.hooksPath", ".husky/_");
  return root;
}

test("husky: before install both hooks are reported unguarded and trunk moves freely", () => {
  const root = huskyRepo();
  assert.deepEqual(unguarded(root), [
    "reference-transaction",
    "pre-push",
  ]);
  assert.equal(commitOnMain(root).status, 0);
});

test("husky: install guards both hooks, so an unmarked commit on trunk is refused", () => {
  const root = huskyRepo();
  const install = cli(root, "install");
  assert.equal(install.status, 0, install.stderr);
  assert.deepEqual(unguarded(root), []);
  const before = git(root, "rev-parse", "main");
  const refused = commitOnMain(root);
  assert.notEqual(refused.status, 0);
  assert.match(refused.stderr, /git-trunk-guard:/);
  assert.equal(git(root, "rev-parse", "main"), before);
});

test("husky: the committed pre-push script refuses pushing an unmarked trunk", () => {
  const root = huskyRepo();
  addRemote(root);
  cli(root, "install");
  // The skip lets the local commit through; the push carries no skip and must be refused.
  assert.equal(
    commitOnMain(root, SKIP_ENV).status,
    0,
  );
  const push = run(root, "git", ["push", "-q", "origin", "main"]);
  assert.notEqual(push.status, 0);
  assert.match(push.stderr, /pushing .* to main is refused/);
});

test("husky: a second install leaves one guard line in the committed script, after the user's own", () => {
  const root = huskyRepo();
  writeFileSync(join(root, ".husky", "pre-push"), "npm test");
  cli(root, "install");
  cli(root, "install");
  const lines = readFileSync(join(root, ".husky", "pre-push"), "utf8")
    .trimEnd()
    .split("\n");
  assert.equal(lines.length, 2);
  assert.equal(lines[0], "npm test");
  assert.match(lines[1], /git-trunk-guard\/pre-push\.sh/);
});

test("plain repo: install writes both shims into the hooks git runs", () => {
  const root = makeRepo();
  assert.equal(cli(root, "install").status, 0);
  assert.deepEqual(unguarded(root), []);
  assert.notEqual(commitOnMain(root).status, 0);
});

// Husky arriving after install: a stand-in for Husky v9's `husky` binary, which `npm run
// prepare` finds in node_modules/.bin. Like the real one it points core.hooksPath at `.husky/_` and
// regenerates the runner and its own hooks there, and leaves any other file in `.husky/_` alone.
const FAKE_HUSKY = `#!/bin/sh
git config core.hooksPath .husky/_ || exit 1
mkdir -p .husky/_
cat > .husky/_/h <<'RUNNER'
${HUSKY_RUNNER}RUNNER
for hook in pre-commit pre-push; do
  printf '%s' '${HUSKY_HOOK}' > ".husky/_/$hook"
  chmod 755 ".husky/_/$hook"
done
`;

// What a landed ticket brings: a package.json whose `prepare` runs Husky, and Husky installed.
function addHusky(root) {
  writeFileSync(
    join(root, "package.json"),
    JSON.stringify({ name: "t", private: true, scripts: { prepare: "husky" } }),
  );
  mkdirSync(join(root, "node_modules", ".bin"), { recursive: true });
  writeFileSync(join(root, "node_modules", ".bin", "husky"), FAKE_HUSKY);
  chmodSync(join(root, "node_modules", ".bin", "husky"), 0o755);
}

const runPrepare = (root) => {
  const prepare = run(root, "npm", ["run", "--silent", "prepare"]);
  assert.equal(prepare.status, 0, prepare.stderr);
};

// Moves trunk to a fresh commit nobody marked, with no commit hook involved.
const updateRefTrunk = (root) =>
  run(root, "git", [
    "update-ref",
    "refs/heads/main",
    git(root, "commit-tree", "-p", "main", "-m", "guard-check", "main^{tree}"),
  ]);

test("husky after install: prepare moves core.hooksPath, a second install restores the guard", () => {
  const root = makeRepo();
  addRemote(root);
  assert.equal(cli(root, "install").status, 0);
  addHusky(root);
  runPrepare(root);
  // Git now reads `.husky/_`, where no reference-transaction hook exists.
  assert.ok(unguarded(root).includes("reference-transaction"));
  assert.equal(cli(root, "status").status, 1);
  assert.equal(cli(root, "install").status, 0);
  const result = cli(root, "status");
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(unguarded(root), []);
  const before = git(root, "rev-parse", "main");
  const refused = updateRefTrunk(root);
  assert.notEqual(refused.status, 0);
  assert.match(refused.stderr, /git-trunk-guard:/);
  assert.equal(git(root, "rev-parse", "main"), before);
  assert.equal(
    commitOnMain(root, SKIP_ENV).status,
    0,
  );
  const push = run(root, "git", ["push", "-q", "origin", "main"]);
  assert.notEqual(push.status, 0);
  assert.match(push.stderr, /pushing .* to main is refused/);
});

test("husky pending: install refuses, writes no hook, and names npm run prepare", () => {
  const root = makeRepo();
  addHusky(root);
  const install = cli(root, "install");
  assert.notEqual(install.status, 0);
  assert.match(install.stderr, /npm run prepare/);
  assert.equal(
    existsSync(join(root, ".git", "hooks", "reference-transaction")),
    false,
  );
  assert.equal(
    existsSync(join(root, ".git", "git-trunk-guard", "pre-push.sh")),
    false,
  );
  runPrepare(root);
  assert.equal(cli(root, "install").status, 0);
  assert.deepEqual(unguarded(root), []);
});

test("husky: .husky/_ deleted and regenerated, a second install restores the guard", () => {
  const root = makeRepo();
  addHusky(root);
  runPrepare(root);
  assert.equal(cli(root, "install").status, 0);
  rmSync(join(root, ".husky", "_"), { recursive: true, force: true });
  runPrepare(root);
  assert.deepEqual(unguarded(root), ["reference-transaction"]);
  assert.equal(cli(root, "status").status, 1);
  assert.equal(cli(root, "install").status, 0);
  const result = cli(root, "status");
  assert.equal(result.status, 0, result.stderr);
  const before = git(root, "rev-parse", "main");
  assert.notEqual(updateRefTrunk(root).status, 0);
  assert.equal(git(root, "rev-parse", "main"), before);
});

test("status: an active guard is left as it is", () => {
  const root = makeRepo();
  cli(root, "install");
  const result = cli(root, "status");
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /active/);
  assert.doesNotMatch(result.stdout, /installed/);
});

test("husky v8 or a custom core.hooksPath: install is not held back by a husky prepare script", () => {
  const root = makeRepo();
  addHusky(root);
  git(root, "config", "core.hooksPath", ".husky");
  const install = cli(root, "install");
  assert.equal(install.status, 0, install.stderr);
  assert.deepEqual(unguarded(root), []);
});

test("husky pending with HUSKY=0: the refusal says prepare will do nothing until it is unset", () => {
  const root = makeRepo();
  addHusky(root);
  const install = cli(root, "install", { ...GIT_ENV, HUSKY: "0" });
  assert.notEqual(install.status, 0);
  assert.match(install.stderr, /HUSKY=0/);
});

test("husky pending, not installed yet: the refusal names npm install, the one command that helps", () => {
  const root = makeRepo();
  writeFileSync(
    join(root, "package.json"),
    JSON.stringify({ scripts: { prepare: "husky" } }),
  );
  const install = cli(root, "install");
  assert.notEqual(install.status, 0);
  assert.match(install.stderr, /Run npm install,/);
});

test("status: a foreign hook carrying the runner line counts as guarded", () => {
  const root = makeRepo();
  const hook = join(root, ".git", "hooks", "pre-push");
  writeFileSync(hook, "#!/bin/sh\nlefthook run pre-push\n");
  chmodSync(hook, 0o755);
  const install = cli(root, "install");
  const runnerLine = install.stderr.trim().split("\n").at(-1);
  writeFileSync(hook, `#!/bin/sh\n${runnerLine}\n`);
  assert.deepEqual(unguarded(root), []);
  assert.equal(cli(root, "status").status, 0);
});

// A foreign pre-push hook whose text carries the runner line, written after install printed it.
// `remote`: a bare remote holding main, pushed before any guard exists.
function foreignPrePush(body, { mode = 0o755, remote = false } = {}) {
  const root = makeRepo();
  if (remote) addRemote(root);
  const hook = join(root, ".git", "hooks", "pre-push");
  writeFileSync(hook, "#!/bin/sh\nlefthook run pre-push\n");
  chmodSync(hook, 0o755);
  const runnerLine = cli(root, "install")
    .stderr.trim()
    .split("\n")
    .at(-1);
  writeFileSync(hook, `#!/bin/sh\n${body(runnerLine)}\n`);
  chmodSync(hook, mode);
  return { root, runnerLine };
}

const NOT_REACHED = {
  "commented out": (line) => `# ${line}`,
  'after exec "$@"': (line) => `exec lefthook run pre-push "$@"\n${line}`,
  "after exit 0": (line) => `lefthook run pre-push\nexit 0\n${line}`,
  "after a conditional exit": (line) => `[ -n "$CI" ] && exit 0\n${line}`,
  "indented, inside an if": (line) => `if false; then\n  ${line}\nfi`,
  "inside a heredoc": (line) => `cat >/dev/null <<'NOTE'\n${line}\nNOTE`,
  "after an exit hidden behind a quoted #": (line) =>
    `echo " #"; exit 0\n${line}`,
  "after a trap that exits": (line) => `trap 'exit 0' EXIT\n${line}`,
  "continuing the line before": (line) => `echo skipped \\\n${line}`,
  "unindented inside a while body": (line) => `while false; do\n${line}\ndone`,
  "unindented inside a case arm": (line) => `case x in\ny)\n${line}\n;;\nesac`,
  "inside a multi-line string": (line) => `echo 'note\n${line}\n'`,
  // `exit 256` wraps to status 0, so it is no failure-only exit.
  "after an exit status that wraps to 0": (line) =>
    `false || exit 256\n${line}`,
  // A balanced count is no proof: `}` in a string closes nothing the shell sees.
  "inside a block balanced by a quoted brace": (line) =>
    `{ echo "}"\n${line}\n}`,
  "inside an if closed only by an echoed word": (line) => `if false; then echo fi\n${line}\nfi`,
  // Mixed quotes: the shell's string opens at `"` and the `#` line is its text, so `exit` runs.
  "after an exit behind mixed quotes and a comment-looking line": (line) =>
    `echo "x'\n# "; exit 0; echo "\n${line}`,
  "after a comment that mentions exit": (line) => `# never exit here\n${line}`,
  "inside a function": (line) => `skip() {\n${line}\n}`,
  "inside a subshell": (line) => `(\n${line}\n) || true`,
  // A `#` line inside an open string is string text, and the exit after it runs.
  "after an exit behind a comment-looking string line": (line) =>
    `echo '\n# '; exit 0; echo '\n'\n${line}`,
};
for (const [name, body] of Object.entries(NOT_REACHED)) {
  test(`foreign hook with the runner line ${name}: needs review, status exits non-zero and says where`, () => {
    const { root, runnerLine } = foreignPrePush(body);
    assert.deepEqual(unguarded(root), ["pre-push"]);
    const result = cli(root, "status");
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /pre-push is not active: needs review/);
    assert.match(result.stderr, /before any exec, exit or sourced file/);
    assert.ok(result.stderr.includes(runnerLine));
  });
}

test("foreign hook not executable: git skips it, so it needs review even with the line", () => {
  const { root } = foreignPrePush((line) => line, { mode: 0o644 });
  assert.deepEqual(unguarded(root), ["pre-push"]);
  assert.match(
    cli(root, "status").stderr,
    /pre-push is not active: needs review.*executable/s,
  );
});

test("foreign hook with its own command before the runner line counts as active, and push is refused", () => {
  const { root } = foreignPrePush((line) => `echo checking\n${line}`, {
    remote: true,
  });
  assert.deepEqual(unguarded(root), []);
  const install = cli(root, "install");
  assert.equal(install.status, 0, install.stderr);
  assert.equal(cli(root, "status").status, 0);
  assert.equal(
    commitOnMain(root, SKIP_ENV).status,
    0,
  );
  assert.notEqual(run(root, "git", ["push", "-q", "origin", "main"]).status, 0);
});

test("foreign hook with the line after exec: git really never reaches the runner", () => {
  const { root } = foreignPrePush((line) => `exec true\n${line}`, {
    remote: true,
  });
  assert.equal(
    commitOnMain(root, SKIP_ENV).status,
    0,
  );
  assert.equal(run(root, "git", ["push", "-q", "origin", "main"]).status, 0);
});

test("husky: a committed script that exits before the runner line needs review, install appends no dead line", () => {
  const root = huskyRepo();
  writeFileSync(join(root, ".husky", "pre-push"), "npm test\n");
  cli(root, "install");
  const script = join(root, ".husky", "pre-push");
  const guarded = readFileSync(script, "utf8");
  writeFileSync(script, guarded.replace("npm test\n", "npm test\nexit 0\n"));
  assert.deepEqual(unguarded(root), ["pre-push"]);
  const result = cli(root, "status");
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /pre-push is not active: needs review/);
  writeFileSync(script, "exit 0\n");
  const install = cli(root, "install");
  assert.notEqual(install.status, 0);
  assert.equal(readFileSync(script, "utf8"), "exit 0\n");
  assert.match(install.stderr, /before any exec, exit or sourced file/);
});

// Outside Husky's `sh -e`, a hook's exit status is its last command's: a refusal followed by more
// commands is lost unless the line exits itself.
test("foreign hook: the line install prints exits on refusal, so it holds before lefthook's exec", () => {
  const { root, runnerLine } = foreignPrePush(
    (line) => `${line}\nexec true "$@"`,
    { remote: true },
  );
  assert.match(runnerLine, /\|\| exit 1$/);
  assert.deepEqual(unguarded(root), []);
  assert.equal(
    commitOnMain(root, SKIP_ENV).status,
    0,
  );
  assert.notEqual(run(root, "git", ["push", "-q", "origin", "main"]).status, 0);
});

test("foreign hook: the plain runner line counts as the last command, and needs review before another", () => {
  const plain = (line) => line.replace(/ \|\| exit 1$/, "");
  const last = foreignPrePush((line) => `true\n${plain(line)}\n# done`);
  assert.deepEqual(unguarded(last.root), []);
  const { root } = foreignPrePush((line) => `${plain(line)}\nexec true "$@"`, {
    remote: true,
  });
  assert.deepEqual(unguarded(root), ["pre-push"]);
  assert.match(
    cli(root, "status").stderr,
    /pre-push is not active: needs review/,
  );
  assert.equal(
    commitOnMain(root, SKIP_ENV).status,
    0,
  );
  assert.equal(run(root, "git", ["push", "-q", "origin", "main"]).status, 0);
});

test("foreign hook: a command that exits only on its own failure before the line stays active", () => {
  const { root } = foreignPrePush(
    (line) =>
      `npx lint-staged || exit 1\n${line}`,
  );
  assert.deepEqual(unguarded(root), []);
});

// Any block word before the line means review, even a closed `if`: a word count cannot tell the
// shell's `fi` from `echo fi`, which leaves the block open.
test("foreign hook: a closed if before the line needs review, the line goes first instead", () => {
  const { root } = foreignPrePush((line) => `if true; then\n  echo ok\nfi\n${line}`);
  assert.deepEqual(unguarded(root), ["pre-push"]);
});

test("status: a hook for another trunk than the config names is not active until installed again", () => {
  const root = makeRepo();
  cli(root, "install");
  write(root, ".git-trunk-guard.json", JSON.stringify({ trunk: "trunk", check: "true" }));
  assert.match(cli(root, "status").stderr, /for another trunk/);
  assert.match(cli(root, "install").stderr, /is not the installed one/);
  assert.equal(run(root, process.execPath, [CLI, "install", "--accept-config"]).status, 0);
  assert.equal(cli(root, "status").status, 0);
});

test("a config that cannot be read as written is refused with what to fix", () => {
  const root = makeRepo();
  for (const [config, message] of [
    ["{", /not valid JSON/],
    ['{"trunk": "main"}', /check must be/],
    [`{"trunk": "x'; rm y", "check": "true"}`, /plain branch name/],
  ]) {
    write(root, ".git-trunk-guard.json", config);
    const result = cli(root, "install");
    assert.equal(result.status, 1);
    assert.match(result.stderr, message);
  }
  assert.equal(existsSync(join(root, ".git", "hooks", "pre-push")), false);
});

test("an installed guard whose recorded config is lost takes a config over only when a person says so", () => {
  const stateFile = (root, ...path) => join(root, ".git", "git-trunk-guard", ...path);
  for (const [name, lose] of [
    ["deleted", (root) => rmSync(stateFile(root, "config.json"))],
    ["unreadable", (root) => writeFileSync(stateFile(root, "config.json"), "{")],
    ["whole state directory deleted", (root) => rmSync(stateFile(root), { recursive: true })],
  ]) {
    const root = makeRepo();
    assert.equal(cli(root, "install").status, 0);
    lose(root);
    write(root, ".git-trunk-guard.json", JSON.stringify({ trunk: "other", check: "exit 0" }));
    const install = cli(root, "install");
    assert.equal(install.status, 1, `${name}: installed`);
    assert.match(install.stderr, /trunk other, check "exit 0".*--accept-config/s, name);
    assert.notEqual(commitOnMain(root).status, 0, `${name}: trunk is no longer guarded`);
    assert.equal(run(root, process.execPath, [CLI, "install", "--accept-config"]).status, 0);
    assert.equal(JSON.parse(readFileSync(stateFile(root, "config.json"), "utf8")).trunk, "other");
  }
});
