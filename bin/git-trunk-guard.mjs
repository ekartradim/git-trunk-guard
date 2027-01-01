#!/usr/bin/env node
import { HOOKS } from "../src/guard.mjs";
import { install, unguardedHooks } from "../src/install.mjs";
import { mark } from "../src/mark.mjs";

const USAGE = `usage: git-trunk-guard <command>
  install   install the git hooks into this repo (safe to run again)
  mark      run the check command on HEAD and, when it passes, write its marker
  status    tell whether git runs the guard here; exits 1 when it does not`;

function status(cwd) {
  const problems = unguardedHooks(cwd);
  for (const { hook, reason } of problems) console.error(`git-trunk-guard: ${hook} is not active: ${reason}`);
  if (problems.length > 0) return 1;
  console.log(`git-trunk-guard: active (${HOOKS.join(", ")})`);
  return 0;
}

const COMMANDS = { install, mark, status };
const [name, ...rest] = process.argv.slice(2);
if (!Object.hasOwn(COMMANDS, name ?? "") || rest.length > 0) {
  console.error(USAGE);
  process.exitCode = 2;
} else {
  try {
    process.exitCode = COMMANDS[name](process.cwd());
  } catch (error) {
    console.error(`git-trunk-guard ${name}: ${error.message}`);
    process.exitCode = 1;
  }
}
