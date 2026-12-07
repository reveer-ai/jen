# Proposal

[JEN-37](https://linear.app/reveer/issue/JEN-37): add a `jen update` command.

## Why

The user updates jen today by knowing to run `npm install -g jen-ai@latest`. Nothing tells them a release exists or how to get it. Once the new version is installed, its first command does the rest: it pulls its images, stops every agent running on an old image, restarts the runtime, restarts jen's machine on a Mac when it changed, and removes the old version's images. But that happens at whatever command comes next, often a query, which then waits on pulls and finds its root stopped. Work that was under way stays stopped until the user messages each root again.

## What Changes

- **`jen update` updates jen to the latest release of `jen-ai` on npm.** When jen already has that version, it says so and changes nothing.
- **It updates only a `jen` installed with `npm install -g`.** `jen uninstall` already tells that install apart. A `jen` that runs from a checkout or was installed another way gets a message saying how to update it, and nothing changes.
- **It asks only when updating would interrupt something.** When any root is working, in a turn or with a sub-agent or command outstanding, it names the two versions and the roots it will stop, says any command they're running will end, and updates only on `y`. Without a terminal on stdin, it refuses while a root is working. Otherwise it updates without asking: a root that's running but idle loses nothing, since it starts again.
- **It installs the release and moves jen onto it before it exits**, not at the next command. The new version pulls its images, stops agents on the old ones, replaces the runtime, restarts jen's machine on a Mac when it changed, and removes the old version's images.
- **Roots that were running start again on the new version.** Each carries on from its last saved step, as any restarted agent does. A command it was running in its workspace is ended, and it's told so. A sub-agent stays stopped until its parent messages it, and a parent waiting on one is told it stopped.
- **`jen help` lists `jen update`**, and the README says to update with it.

*Alternatives, each rejected:*
- *Always ask before updating, or whenever a root is running.* A root keeps running after a query until it's stopped, so that would ask nearly every time, and protects nothing when no root is working.
- *Leave restarting to each root's next message, as today.* Work under way would stay paused until the user remembered it.
- *Tell the user on every command that a release exists.* That's a separate decision about what `jen` shows. [JEN-33](https://linear.app/reveer/issue/JEN-33) can take it up.
- *`jen update <version>`, to pick a version or go back to one.* Nothing needs that yet, and `npm install -g jen-ai@<version>` already does it.

## Capabilities

### New Capabilities

None.

### Modified Capabilities

- `jen-command`: new requirements for `jen update`: what it installs, when it asks, and how it finishes.

## Impact

- **Code:** `src/cli/main.ts`, which parses and dispatches the new command, and a new `src/cli/update.ts`. The code that moves jen onto new images and restarts the machine, in `src/cli/runtime.ts`, is reused unchanged. Nothing changes under `src/agent/` or `src/runtime/`, so no evaluation is needed.
- **Tests:** unit tests beside the code, and the command's live check in `src/cli/jen.live.test.ts`, which installs a packed package and would update it.
- **Docs:** `README.md`, and `docs/architecture.html`, which describes how an upgraded package carries agents onto its images.
- **Record:** `edda/decisions.md` and `edda/environment.md`.
