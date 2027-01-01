# git-trunk-guard

Git itself refuses to move `main` to a commit that has no gate marker, whoever runs git.

Coding agents are told to run the tests before they merge, and sometimes they merge anyway. A hook
that reads the agent's shell commands catches `git merge`, but not an alias, a script, a button in
the IDE or you in a hurry. Git runs its own hook before a branch moves, so this tool puts the rule
there: run your check on a commit, get a marker for that exact commit, and only then can it become
`main`.

![Diagram: on a branch, git-trunk-guard mark runs the check and writes a marker for that commit. When anyone moves main, git runs the hook first. Main moves if the commit has a marker, is a clean merge of a marked branch, or is already on the remote's main. Otherwise the move is refused.](docs/diagrams/how-it-works.svg)

## Install

You need Node 22 or newer and git 2.38 or newer. There are no npm dependencies.

Clone it and put the command on your `PATH` (here `~/.local/bin`, use any directory that is on it):

```sh
git clone https://github.com/ekartradim/git-trunk-guard ~/.local/share/git-trunk-guard
mkdir -p ~/.local/bin
ln -s ~/.local/share/git-trunk-guard/bin/git-trunk-guard.mjs ~/.local/bin/git-trunk-guard
```

In the repo you want to guard, commit a config file named `.git-trunk-guard.json`:

```json
{ "trunk": "main", "check": "npm test" }
```

`check` is the command that has to pass. `trunk` is the branch to guard, `main` when left out. Then:

```sh
git-trunk-guard install
```

This copies the guard and the config into the repo's `.git` directory and installs two git hooks.
Hooks are not cloned, so run `install` once in every clone. All worktrees of a clone share it. Run it
again after you update the tool.

The installed `check` and `trunk` stay in force when the config file changes, so a branch cannot
pick an easier check for itself. Run `git-trunk-guard install --accept-config` to take a changed
config over. That is a decision for a person. Markers from the old check stop counting then.
`install` asks for the same flag when it finds an earlier install whose recorded config is lost.

## Usage in 60 seconds

Here the check is `node --test`. A commit straight on `main` does not happen:

```console
$ git commit -am "quick fix on main"
git-trunk-guard: moving main to ddf8e30f3ee3 is refused: no marker for this commit from the installed check. Commit on a branch, run "git-trunk-guard mark" there, then merge the marked branch into main. To let this one through anyway, a person can set GIT_TRUNK_GUARD_SKIP=1 (logged to skips.tsv).
fatal: in 'prepared' phase, update aborted by the reference-transaction hook
```

Commit on a branch and mark it. `mark` runs the check on the current commit:

```console
$ git switch -c feature
$ git commit -qam "add a note"
$ git-trunk-guard mark
git-trunk-guard: running "node --test" on 0cc6481abe54
✔ adds (0.730557ms)
...
git-trunk-guard: marked 0cc6481abe54
```

Now the same commit may become `main`:

```console
$ git switch main
$ git merge feature
Updating 8db2803..0cc6481
Fast-forward
 total.mjs | 1 +
 1 file changed, 1 insertion(+)
```

For an agent, one line in its instructions is enough: "Before you merge into main, commit and run
`git-trunk-guard mark`." If it forgets, git refuses and the message says what to do.

## Commands

| Command | What it does |
| --- | --- |
| `git-trunk-guard install` | Installs the hooks. Safe to run again. |
| `git-trunk-guard install --accept-config` | The same, and replaces the installed `trunk` and `check` with those in the config file. |
| `git-trunk-guard mark` | Runs the installed check on `HEAD` and writes the marker when it passes. Exits with the check's own code when it fails. |
| `git-trunk-guard status` | Says whether git really runs the guard here. Exits 1 when it does not. |

## How it works

**The marker** is a small JSON file, `.git/git-trunk-guard/markers/<sha>.ok`, with the commit, the
command and the time. It lives in the git directory, so it is never committed and every worktree
sees it. It counts for one commit only: amend, rebase or add a commit, and you mark again. `mark`
refuses a tree with uncommitted or untracked files, and a check that changes files, because then it
did not pass on the commit. If `git status` fails, `mark` stops. A failed run also removes an older
marker of the same commit. A marker counts only while the check it names is the installed one.

**The `reference-transaction` hook** runs before git moves a local branch. It refuses to move the
trunk to an unmarked commit by `commit`, `merge` (fast-forward included), `rebase`, `reset`,
`cherry-pick`, `branch -f`, `fetch` into the branch or `update-ref`. Git has no flag to skip it.

**The `pre-push` hook** applies the same rule to a push whose target is the remote's trunk, from
whatever local branch.

Both compare branch names without regard to case, because on a case-insensitive disk, the macOS
default, `MAIN` and `main` are one branch. Letters that such a disk may treat as plain ones, for
example `ſ` for `s`, count as equal too. On Linux this means a separate branch named `Main` is
guarded as well.

The trunk may move to a commit when one of these holds:

- The commit has a marker from the installed check.
- It is a clean merge of a marked branch into the trunk. The guard computes the merge again and
  compares the result, so a change slipped into the merge commit, or a conflict resolved in it, is
  refused. Resolve conflicts on the branch, then mark it.
- The remote's trunk already has it, so `git pull` works as before.

Deleting the trunk is allowed, but it can only come back at a commit that passes the same rule.
Other branches and tags are never touched. If the guard itself cannot run, for example because
`node` is not on the `PATH` of a graphical git client, it refuses trunk moves. It then also refuses
branch names with non-ASCII letters, which it cannot compare without Node, and lets everything else
through.

**Other hooks.** `install` never overwrites a hook it did not write. It prints the line to add and
where, and `status` then checks that the line can really be reached, for example that it does not
come after an `exit`. Husky 9 is handled: the push line goes into the committed `.husky/pre-push`.

## When you need to get past it

```sh
GIT_TRUNK_GUARD_SKIP=1 git commit -am "fix a typo"
```

This lets the update through and adds a row to `.git/git-trunk-guard/skips.tsv`. It is meant for a
person. An agent can set it too, so look at that file, or block the variable in the agent's own
permission rules.

If your existing `main` was never marked and the remote does not have it yet, run
`git-trunk-guard mark` on `main` itself before the first push.

To remove the guard, delete the `reference-transaction` and `pre-push` files it wrote in the
directory that `git rev-parse --git-path hooks` prints, and the `.git/git-trunk-guard` directory.

## Limits

- **It is a local guard, not a security boundary.** Whoever controls the machine can delete the
  hooks, write a marker file by hand or run `install --accept-config`. It stops a forgotten or skipped check, not someone set on
  getting around it. Pair it with branch protection and required checks on the server.
- **`git branch -m`, `-M` and `-C` onto the trunk get past the local hook**, because git runs no
  hook for a branch rename or copy. The push is still refused.
- Git can skip any `pre-push` hook with its no-verify flag. The local trunk is still guarded then.
- The remote's trunk is read from the local `refs/remotes/<remote>/<trunk>`. Someone who moves that
  ref by hand can make any commit look published.
- **A branch can still change what the check runs.** The command itself is fixed at install, but
  `npm test` reads `package.json` and the tests from the commit it judges. Review changes to those
  files, or point `check` at a script outside the repo.
- The first `install` in a clone trusts the config file it finds. Run it yourself, on a commit you
  trust.
- `mark` does not see ignored files, or changes you hid from git with `--assume-unchanged` or
  `--skip-worktree`. Any of them can affect the result of the check.
- After a refused commit or merge the prepared files stay in your working tree. Switch to a branch
  to keep them, or drop them with `git merge --abort` or `git restore`.
- With Husky, each linked worktree looks for hooks in its own `.husky/_`, so there the local hook is
  missing until you run `install` in that worktree.
- Merging on the server, for example a pull request on GitHub, is outside its reach.

## Development

```sh
npm test
```

The tests drive real git in throwaway repos. Two are property tests: one generates hook scripts and
checks that none is called active when it would let a push through, the other runs random sequences
of git operations and checks that no unchecked commit ever reaches the trunk. A failure prints its
seed; replay it with `PROPERTY_SEED=<seed> npm test`. `python3 docs/diagrams/build.py` redraws the
diagram.

Extracted from a private agent software factory, where it guards `main` against parallel agents.

## License

MIT
