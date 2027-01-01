import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { git } from "./guard.mjs";

export const CONFIG_FILE = ".git-trunk-guard.json";
const DEFAULT_TRUNK = "main";
// The trunk name is written into the hook's shell and awk code, so it must be a plain branch name.
const PLAIN_BRANCH_NAME = /^[A-Za-z0-9._][A-Za-z0-9._/-]*$/;

// The checkout around `cwd` and what its config asks for. Throws a message that names the fix.
export function readRepo(cwd) {
  const toplevel = git(["rev-parse", "--show-toplevel"], cwd);
  if (!toplevel) throw new Error("not inside a git work tree");
  const file = join(toplevel, CONFIG_FILE);
  if (!existsSync(file)) throw new Error(`no ${CONFIG_FILE} in ${toplevel}; create it, for example {"trunk": "main", "check": "npm test"}`);
  let config;
  try {
    config = JSON.parse(readFileSync(file, "utf8"));
  } catch (error) {
    throw new Error(`${CONFIG_FILE} is not valid JSON: ${error.message}`);
  }
  const trunk = config?.trunk ?? DEFAULT_TRUNK;
  const check = config?.check;
  if (typeof trunk !== "string" || !PLAIN_BRANCH_NAME.test(trunk)) throw new Error(`${CONFIG_FILE}: trunk must be a plain branch name, not ${JSON.stringify(trunk)}`);
  if (typeof check !== "string" || check.trim() === "") throw new Error(`${CONFIG_FILE}: check must be the command that has to pass, for example "npm test"`);
  return { toplevel, trunk, check };
}
