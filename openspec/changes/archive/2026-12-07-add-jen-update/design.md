# Design

## Context

See [proposal.md](proposal.md) for why. What this builds on:

- **An installed jen already moves itself onto its own version.** Every command but `config`, `uninstall` and `help` runs `ensureRuntime` in `src/cli/runtime.ts`. It pulls the version's missing images, stops every root through the runtime when any container is on an image its name no longer refers to, replaces the runtime, and removes the registry's other versions. On a Mac, `run` in `src/cli/main.ts` first calls `upgradeMachine`, which stops everything and restarts the machine when the package holds another version of it.
- **`jen uninstall` already drives npm.** `installedWithNpm` in `src/cli/uninstall.ts` tells a global npm install from a checkout or anything else by whether the running `main.js` lies under `npm root -g`'s `jen-ai`, and the npm it runs is the `Runner` in `Deps`.
- **A started agent carries on from its last saved step** (`agent-loop`). A call left open is answered as interrupted, a job still outstanding becomes a message saying it was lost, and a sub-agent that owes a reply and has stopped is reported.
- **A root stays running after a query** until `jen stop` stops it, so "running" says nothing about whether it's busy. Its event stream does: every `synced` event carries `working`, true while it's in a turn, has messages waiting, or has a sub-agent or job outstanding.
- **The running process can't run the new version's code.** `main.ts` imports every module at startup, so npm can replace the package's files under it, as `jen uninstall` relies on. But the old process still holds the old code, with the old version's image names and machine.

## Goals / Non-Goals

**Goals:**
- One command takes an installed jen to the latest release and leaves everything that was running, running on it.
- The update is never worse than installing with npm by hand: any step that fails leaves jen as that would.

**Non-Goals:**
- Changing how a new version moves agents onto its images. `jen update` reuses that path as it is.
- Checking for a release from any other command.

## How it works

`jen update` has two halves, both in `src/cli/update.ts`. Which one runs depends on whether the running jen is the latest release.

```
$ jen update                                      (jen 0.3.1)
updating to jen 0.3.4 stops @home, which is working, and ends any command it's running. It starts again on 0.3.4. Continue? [y/N] y
installing jen-ai 0.3.4...
                                                  (jen 0.3.4, run by 0.3.1 with update)
pulling ghcr.io/reveer-ai/jen-runtime:0.3.4...
...
jen-runtime and jen-agent changed, so jen stopped every agent and restarted the runtime. ...
started @home and @notes again.
jen is up to date, at 0.3.4.
```

**Installing**, in a jen older than the latest:

1. Refuse unless `installedWithNpm`, saying how to update the install it is (below).
2. Ask npm for the latest version with `npm view jen-ai version`. If it equals the running `VERSION`, start the engine and go to finishing.
3. If any root is working, ask, or refuse without a terminal (decision 3). The engine isn't started for this: with it down, no root runs.
4. Run `npm install -g jen-ai@<latest>`, naming the exact version it found, and fail with npm's reason if it fails.
5. Run the new package's entry, `cli/jen.js` beside the running `main.js`, as `jen update`, with this process's stdin, stdout, stderr and environment, and exit with its code. The new version is now the latest, so it finishes.

**Finishing**, in a jen that is the latest release, whether it was just installed or was installed by hand:

1. Note the roots that are running, when the runtime is running, through its API.
2. On a Mac, `upgradeMachine`, as `run` does for other commands.
3. `ensureRuntime`, which pulls, stops what's on old images, replaces the runtime and removes old images, saying so as it does now.
4. Start each noted root that isn't running now, through the runtime's `POST /agents/<id>/start`, and say which it started. One that fails to start is reported, the rest still start, and the command exits 1.
5. Say jen is up to date, with its version.

`run` in `main.ts` starts neither the engine nor the machine for `update`, so a refusal or an npm failure starts nothing: `update.ts` starts the engine itself where the steps above say. `installedWithNpm` and the package's name moved to `src/cli/npm.ts`, which `jen uninstall` and the build share.

Finishing with nothing to move pulls nothing and stops nothing, so `jen update` on an up-to-date jen says so and changes nothing.

## Decisions

### 1. The new version finishes the update, run by the old one as `jen update`

After npm installs the new package, the old process runs the new one's `jen update` and exits with its code. The new version is the latest, so its `jen update` finishes: it reads what's running, moves jen onto its images and machine, and starts the roots again. Nothing passes between the two but the command itself.

That makes the hand-off the same as a user who installed with npm by hand and then ran `jen update`. The one contract a later version must keep is that `jen update`, run by a jen that is already the latest, finishes.

*Alternatives:*
- *The old version stops the roots, then starts them on the new runtime after the install.* It would drive a runtime of a version it can't know, through an API that may have changed since it shipped. The new version knows every older runtime it may meet, but not the reverse.
- *Pass the roots to restart from the old process to the new one, in a hidden argument or variable.* A second interface every later version must keep, for something the new version can read itself: the old runtime is still running when it starts.
- *Leave the move to the next command, as today.* That's what the proposal sets out to fix.

### 2. Finishing reads the running roots before anything stops them

`run` in `main.ts` calls `upgradeMachine` before dispatching any command that needs the engine, and that stops every root on a Mac whose machine changed. For `update`, `run` skips that call, and finishing calls `upgradeMachine` itself, after noting the running roots.

Finishing reads the roots only when the runtime is already running, through `runningRuntime` and the API's `GET /agents`, keeping those with no parent and `"state": "running"`. With no runtime running, no root can be reached, and a root only runs with the runtime unless someone removed the runtime by hand. Starting one just to list its roots would ask for settings when there are none.

It restarts every root that was running, idle or not. An idle root that's started again is as it was, and the rule needs no read of each root's stream.

### 3. It asks only when a root is working

Running but idle roots are the common case, since a root keeps running after a query. Stopping one and starting it again loses nothing. A working root loses what's under way: its open calls are interrupted and its commands killed, though it carries on from there. That's the cost worth a question.

Installing reads whether each running root is working from its event stream: it opens `GET /agents/<id>/events`, reads up to the first `synced` event, whose `working` says it, and closes the stream. A stream that sends no `synced` within 5 seconds counts as working, so a doubt asks. The question names the working roots and the version, and only `y` goes on, as with `jen uninstall`. Declining exits 1 having changed nothing. Without a terminal on stdin, it refuses while a root is working, saying to run it in a terminal or stop the roots first.

Finishing doesn't ask. Moving onto the installed version is what any next command would do without asking, as `jen-command` already requires.

### 4. The latest release is npm's `latest` tag

`npm view jen-ai version` answers the version npm's `latest` dist-tag points at, which every release moves. Any version other than the running one counts as an update, without comparing them. A `latest` that points lower would be a deliberate rollback on npm, and following it is right.

npm runs with the user's own configuration, as `jen uninstall` does, so a registry or proxy they've set holds. A failure to reach it fails the command with npm's reason, having changed nothing.

### 5. An install that isn't npm's is told how to update

A checkout (`VERSION` undefined, or `main.ts` outside `npm root -g`) is refused with: `jen runs from a checkout here, so update it there: git pull, then rebuild the images.` For a package installed another way, the message says to update it the way it was installed. Both exit 1, since nothing was updated. This mirrors what `jen uninstall` says about removing the command.

### 6. Checking it

- **Unit tests** in `src/cli/update.test.ts`, against `fake-docker.ts`, `fake-runtime.ts` and a scripted `npm`, cover each step of both halves: up to date, a checkout, npm failing, the question asked, declined and refused without a terminal, nothing asked for idle roots, the install and hand-off with the right arguments, and finishing that restarts only the roots that were running and reports one that fails.
- **The command's live check** (`src/cli/jen.live.test.ts`) already builds, packs and installs `jen-ai` at `0.0.1` into a prefix. It also builds `0.0.2`, serves both from a stand-in npm registry of its own, an HTTP server answering the package's document and tarballs, and points the installed jen's npm at it with `npm_config_registry`. With a root running, `jen update` must leave `0.0.2` installed and the root running and answering a query. Its image names are overridden, so the new version finds no image changed and stops nothing. Stopping and restarting is covered by the unit tests and the hand check.
- **By hand, once released:** the first release with `jen update` is the first that can update, so the first real update runs from it to the release after. The maintainer runs `jen update` from it, on a Mac and on Linux, with a root working, after that next release. Until then, this is unverified against a real release.

## Risks / Trade-offs

- [A later version breaks the hand-off by changing what `jen update` means] → It's stated as `jen-command`'s requirement, and the live check runs one version's `jen update` into the next's.
- [npm installs but the new jen fails as it finishes, such as a pull with no network] → jen is then as if installed by hand: the next command, or `jen update` again, finishes. The failure says so.
- [The update stops a root that started working after the question] → The window is the seconds between the answer and the stop, and the root carries on from where it stopped.
- [A user's global npm needs `sudo`] → `npm install -g` fails with npm's `EACCES`, which jen passes on, and nothing changes. jen doesn't run `sudo` itself: it would take over the user's terminal for a password jen didn't ask for. `jen uninstall` already behaves this way.
