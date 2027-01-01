#!/usr/bin/env node
import { ACCEPT_CONFIG_FLAG } from "../src/config.mjs";
import { HOOKS } from "../src/guard.mjs";
import { install, unguardedHooks } from "../src/install.mjs";
import { mark } from "../src/mark.mjs";

const USAGE = `usage: git-trunk-guard <command>
  install   install the git hooks into this repo (safe to run again)
            ${ACCEPT_CONFIG_FLAG}: take over a changed trunk or check from the config file
  mark      run the check command on HEAD and, when it passes, write its marker
  status    tell whether git runs the guard here; exits 1 when it does not`;

function status(cwd) {
  const problems = unguardedHooks(cwd);
  for (const { hook, reason } of problems) console.error(`git-trunk-guard: ${hook} is not active: ${reason}`);
  if (problems.length > 0) return 1;
  console.log(`git-trunk-guard: active (${HOOKS.join(", ")})`);
  return 0;
}

const COMMANDS = {
  install: (cwd) => install(cwd, { acceptConfig }),
  mark,
  status,
};
const [name, ...rest] = process.argv.slice(2);
const acceptConfig = name === "install" && rest[0] === ACCEPT_CONFIG_FLAG;
if (!Object.hasOwn(COMMANDS, name ?? "") || rest.length > (acceptConfig ? 1 : 0)) {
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
