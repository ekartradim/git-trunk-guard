/**
 * Puts the guard where git runs it, and tells whether git really does.
 *
 * `install` writes into `<git common dir>/git-trunk-guard/` a copy of guard.mjs and one runner script
 * per hook and the config, then the same script as the hook itself when that hook is free or already ours. A hook
 * someone else wrote is never overwritten: install prints the one line to add and exits non-zero.
 *
 * Husky v9 points core.hooksPath at `.husky/_` and regenerates `pre-push` there on every npm install,
 * so the guard reaches that one through a line in the committed `.husky/pre-push`. Husky generates no
 * `reference-transaction`, so that hook goes into `.husky/_` directly.
 */

import { appendFileSync, chmodSync, copyFileSync, existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { HOOKS, INSTALLED_CONFIG, PREPARED_STATE, STATE_DIR_NAME, git, installedConfig, stateDirOf } from "./guard.mjs";
import { ACCEPT_CONFIG_FLAG, readRepo } from "./config.mjs";

const GUARD_SOURCE = fileURLToPath(new URL("./guard.mjs", import.meta.url));
const GUARD_COPY = "guard.mjs";
// `install` overwrites a hook only when it carries this line, i.e. when it wrote that hook itself.
const SHIM_MARKER = "# git-trunk-guard hook";
const HUSKY_RUNNER = "h";
const HUSKY_HOOKS_DIR = "_";
// A `prepare` script that runs Husky: the next `npm install` points core.hooksPath at `.husky/_`.
const HUSKY_PREPARE = /\bhusky\b/;
const WHERE_RUNNER_GOES = "on a line of its own, unindented, uncommented, before any exec, exit or sourced file";

// The line for a hook someone else wrote. Husky runs its committed scripts under `sh -e`, so a
// refusal stops the script there. Anywhere else a hook's exit status is its last command's, so the
// line exits itself.
const runnerName = (hook) => `${hook}.sh`;
const runnerCall = (hook) => `f="$(git rev-parse --git-common-dir)/${STATE_DIR_NAME}/${runnerName(hook)}"; [ ! -f "$f" ] || sh "$f" "$@"`;
const runnerLineFor = (hook, underHusky) => (underHusky ? runnerCall(hook) : `${runnerCall(hook)} || exit 1`);

const readOrEmpty = (file) => (existsSync(file) ? readFileSync(file, "utf8") : "");
// git skips a hook without the execute bit, with only a hint nobody reads.
const isExecutable = (file) => existsSync(file) && (statSync(file).mode & 0o111) !== 0;

// The script git runs. Most ref updates are plainly not trunk, so they leave before Node starts. What
// awk cannot judge goes on to the guard: a line of another shape, and a ref with non-ASCII bytes,
// which a filesystem may fold into trunk. When the guard itself cannot run, all of these are refused.
function shimFor(hook, trunk) {
  // From the right for a push: its first field, the source the user typed, may hold spaces.
  const [refField, isOddLine] = hook === "pre-push" ? ["$(NF - 1)", "NF < 4"] : ["$3", "NF != 3"];
  const onlyPrepared = hook === "reference-transaction" ? `[ "$1" = ${PREPARED_STATE} ] || exit 0\n` : "";
  return `#!/bin/sh
${SHIM_MARKER}, written by "git-trunk-guard install". Edits here are lost on the next install.
${onlyPrepared}updates=$(cat)
printf '%s\\n' "$updates" | LC_ALL=C awk 'NF == 0 { next } ${isOddLine} { found = 1; next } tolower(${refField}) == "refs/heads/${trunk.toLowerCase()}" || ${refField} ~ /[^ -~]/ { found = 1 } END { exit !found }'
# 1 is awk's "none of these". Any other failure is no answer, so the guard decides.
[ $? -ne 1 ] || exit 0
guard="$(git rev-parse --git-common-dir)/${STATE_DIR_NAME}/${GUARD_COPY}"
if [ -r "$guard" ] && command -v node >/dev/null 2>&1; then
  printf '%s\\n' "$updates" | node "$guard" ${hook} '${trunk}' "$@"
  exit $?
fi
echo "git-trunk-guard: cannot run $guard (file missing, or node not on PATH), so ${trunk} stays put. Fix: put node on PATH, or run git-trunk-guard install again." >&2
exit 1
`;
}

// Where git looks for hooks (core.hooksPath, else the common directory every worktree shares), and
// for Husky v9 the directory of the committed scripts its generated hooks run.
function hookLayout(toplevel) {
  const hooksDir = git(["rev-parse", "--path-format=absolute", "--git-path", "hooks"], toplevel);
  const isHusky = basename(hooksDir) === HUSKY_HOOKS_DIR && existsSync(join(hooksDir, HUSKY_RUNNER));
  return { hooksDir, huskyScripts: isHusky ? dirname(hooksDir) : null };
}

// A word that may end the script before the line. Quotes count as word boundaries, so
// `trap 'exit 0' EXIT` is seen; an `echo "exit"` costs a review, never a false "active".
const MAY_END_SCRIPT = /(^|[\s;&|(){}'"`])(exec|exit|trap)($|[\s;&|(){}'"`])/;
// A sourced file runs in this shell, so its `exit` ends the script too: Husky v8 hooks open with
// `. "$(dirname -- "$0")/_/husky.sh"`, which exits 0 under `HUSKY=0`.
const SOURCES_FILE = /(^|[;&|{}()]|\bthen|\bdo|\belse)\s*(\.|source)\s/;
// `npm test || exit 1` exits only when its command failed, and then the push is refused anyway.
// Only statuses 1-255: `exit 256` wraps to 0.
const EXITS_ONLY_ON_FAILURE = /\|\|\s*exit(\s+([1-9]|[1-9]\d|1\d\d|2[0-4]\d|25[0-5]))?\s*$/;
// A line after one of these may sit inside a block and never run. A balanced count proves nothing:
// it cannot tell the shell's `fi` from `echo fi`.
const BLOCK_WORDS = new Set(["if", "case", "for", "while", "until", "select", "{", "}", "fi", "esac", "done"]);
const SHELL_WORD_BREAK = /[\s;&|()]+/;
const OPENS_SUBSHELL = /(^|[^$])\(/;
const SHELL_COMMENT = /(^|\s)#.*$/;
const CONTINUES_ON_NEXT_LINE = /(\\|&&|\|\||\|)\s*$/;

// Whether a hook someone else wrote is proven to run the guard and to pass on its refusal. Read from
// the text, never by running the hook: it may run linters or the network. Every check errs toward
// "needs review", because a guard reported active that git never runs is the one unforgivable error.
// Comment lines are checked like any other: telling one from a `#` line inside a multi-line string
// needs a real shell tokenizer.
function reachesRunner(scriptText, hook, underHusky) {
  const commands = scriptText.split("\n").map((line) => line.trimEnd());
  const runnerAt = commands.findIndex((line) => line === runnerCall(hook) || line === runnerLineFor(hook, false));
  if (runnerAt === -1) return false;
  const before = commands.slice(0, runnerAt);
  if (before.some((line) => MAY_END_SCRIPT.test(line.replace(EXITS_ONLY_ON_FAILURE, "")) || SOURCES_FILE.test(line) || line.includes("<<"))) return false;
  if (CONTINUES_ON_NEXT_LINE.test(before.at(-1) ?? "")) return false;
  const text = before.join("\n");
  const hasOpenQuote = (text.split("'").length - 1) % 2 !== 0 || (text.split('"').length - 1) % 2 !== 0;
  const opensBlock = before.some((line) => OPENS_SUBSHELL.test(line) || line.split(SHELL_WORD_BREAK).some((word) => BLOCK_WORDS.has(word)));
  if (hasOpenQuote || opensBlock) return false;
  const isLastCommand = commands.slice(runnerAt + 1).every((line) => line.replace(SHELL_COMMENT, "").trim() === "");
  return underHusky || isLastCommand || commands[runnerAt] === runnerLineFor(hook, false);
}

// The hooks that do not hold trunk in this checkout, each with the reason.
export function unguardedHooks(cwd) {
  const { toplevel, trunk } = readRepo(cwd);
  const stateDir = stateDirOf(toplevel);
  const { hooksDir, huskyScripts } = hookLayout(toplevel);
  const guardIsCurrent = readOrEmpty(join(stateDir, GUARD_COPY)) === readFileSync(GUARD_SOURCE, "utf8");
  const problems = [];
  for (const hook of HOOKS) {
    const hookFile = join(hooksDir, hook);
    const hookText = readOrEmpty(hookFile);
    const shim = shimFor(hook, trunk);
    const isOurs = hookText.includes(SHIM_MARKER);
    const script = !isOurs && huskyScripts && hookText ? join(huskyScripts, hook) : hookFile;
    const underHusky = script !== hookFile;
    const scriptText = readOrEmpty(script);
    if (!hookText) problems.push({ hook, reason: `git finds no hook at ${hookFile}; run git-trunk-guard install` });
    else if (!isOurs && !scriptText.includes(runnerCall(hook))) problems.push({ hook, reason: `${script} does not call the guard; run git-trunk-guard install` });
    else if (!isExecutable(hookFile) || (!isOurs && !reachesRunner(scriptText, hook, underHusky))) {
      problems.push({
        hook,
        reason: `needs review: ${script} names the guard, but git may never reach it or may drop its refusal. ${hookFile} must be executable and carry this line ${WHERE_RUNNER_GOES}:\n${runnerLineFor(hook, underHusky)}`,
      });
    } else if (!guardIsCurrent || !installedConfig(stateDir) || readOrEmpty(join(stateDir, runnerName(hook))) !== shim || (isOurs && hookText !== shim)) {
      problems.push({ hook, reason: "installed by another version or for another trunk; run git-trunk-guard install" });
    }
  }
  return problems;
}

// Returns the exit code: 0 when both hooks were installed or already reach the guard.
// Trunk and check are recorded at the first install; after that the config in the working tree
// replaces them only with `acceptConfig`, so a branch cannot loosen the check by installing again. The
// same holds when the record is lost but other parts of an install are still here.
export function install(cwd, { acceptConfig = false } = {}) {
  const { toplevel, trunk, check } = readRepo(cwd);
  const stateDir = stateDirOf(toplevel);
  const installed = installedConfig(stateDir);
  if (installed && !acceptConfig && (installed.trunk !== trunk || installed.check !== check)) {
    throw new Error(`the config here (trunk ${trunk}, check ${JSON.stringify(check)}) is not the installed one (trunk ${installed.trunk}, check ${JSON.stringify(installed.check)}). Nothing changed. If a person wants the new one, run git-trunk-guard install ${ACCEPT_CONFIG_FLAG}`);
  }
  const { hooksDir, huskyScripts } = hookLayout(toplevel);
  const wasInstalled = existsSync(stateDir) || HOOKS.some((hook) => readOrEmpty(join(hooksDir, hook)).includes(SHIM_MARKER));
  if (!installed && wasInstalled && !acceptConfig) {
    throw new Error(`the guard was installed here before, but its record of the trunk and the check is missing or unreadable. Nothing changed. The config here would be recorded: trunk ${trunk}, check ${JSON.stringify(check)}. If a person wants that, run git-trunk-guard install ${ACCEPT_CONFIG_FLAG}`);
  }
  let prepareScript = "";
  try {
    prepareScript = JSON.parse(readOrEmpty(join(toplevel, "package.json")) || "{}").scripts?.prepare ?? "";
  } catch {
    // An unreadable package.json runs no prepare script either.
  }
  // Husky set up but not generated yet: hooks written now land in a directory git stops reading at
  // the next `npm install`. Any other core.hooksPath (Husky v8's `.husky`) is where git looks.
  const huskyNotGenerated = hooksDir === join(dirname(stateDir), "hooks") || (basename(hooksDir) === HUSKY_HOOKS_DIR && !huskyScripts);
  if (huskyNotGenerated && HUSKY_PREPARE.test(prepareScript)) {
    const huskyInstalled = existsSync(join(toplevel, "node_modules", ".bin", "husky"));
    // Husky's prepare does nothing under HUSKY=0, so the command alone would never clear this.
    const command = `${process.env.HUSKY === "0" ? "unset HUSKY=0, then " : ""}${huskyInstalled ? "npm run prepare" : "npm install"}`;
    throw new Error(`package.json runs Husky on prepare, but Husky's hooks are not generated yet (${hooksDir}), so git would stop reading the guard at the next npm install. Nothing installed. Run ${command}, then install again`);
  }
  mkdirSync(hooksDir, { recursive: true });
  mkdirSync(stateDir, { recursive: true });
  writeFileSync(join(stateDir, INSTALLED_CONFIG), JSON.stringify({ trunk, check }, null, 2) + "\n");
  copyFileSync(GUARD_SOURCE, join(stateDir, GUARD_COPY));
  const writeScript = (file, text) => {
    writeFileSync(file, text);
    chmodSync(file, 0o755);
  };
  let exitCode = 0;
  // Each hook on its own: one hook we cannot take must not leave the other one unguarded.
  for (const hook of HOOKS) {
    const shim = shimFor(hook, trunk);
    writeScript(join(stateDir, runnerName(hook)), shim);
    const hookFile = join(hooksDir, hook);
    if (!existsSync(hookFile) || readOrEmpty(hookFile).includes(SHIM_MARKER)) {
      writeScript(hookFile, shim);
      console.log(`git-trunk-guard: installed ${hookFile}`);
      continue;
    }
    const underHusky = Boolean(huskyScripts);
    const script = underHusky ? join(huskyScripts, hook) : hookFile;
    const scriptText = readOrEmpty(script);
    if (reachesRunner(scriptText, hook, underHusky) && isExecutable(hookFile)) continue;
    const addition = `${scriptText && !scriptText.endsWith("\n") ? "\n" : ""}${runnerCall(hook)}\n`;
    const alreadyNamed = scriptText.includes(runnerCall(hook));
    // Appending after an exec or exit would add a line that never runs, so that case goes to a person.
    if (underHusky && !alreadyNamed && reachesRunner(scriptText + addition, hook, underHusky)) {
      appendFileSync(script, addition);
      console.log(`git-trunk-guard: added the guard to ${script}; commit it, so every clone runs it`);
      continue;
    }
    const executable = isExecutable(hookFile) ? "" : `, and make ${hookFile} executable`;
    console.error(`git-trunk-guard: ${script} is not ours and does not reach the guard, left as it is. ${alreadyNamed ? "Move" : "Add"} this line ${WHERE_RUNNER_GOES}${executable}:\n${runnerLineFor(hook, underHusky)}`);
    exitCode = 1;
  }
  return exitCode;
}
