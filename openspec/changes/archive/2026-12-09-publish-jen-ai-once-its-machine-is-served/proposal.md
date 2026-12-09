# Proposal

[JEN-39](https://linear.app/reveer/issue/JEN-39): publish `jen-ai` only once npm serves its machine, and name a missing machine.

## Why

On 2026-12-08, `npm install -g jen-ai@latest` on the maintainer's Apple silicon Mac installed `jen-ai` 0.2.5 without its machine. npm reported `UNMET OPTIONAL DEPENDENCY @jen-ai/darwin-arm64@0.2.5` and removed the 0.2.4 one, saying nothing more because the dependency is optional. `jen update` then said `jen's machine didn't answer within 60 seconds` and shut down the machine that was running.

- **The release.** `release.yml` publishes the platform package before `jen-ai` so that `jen-ai` never names one npm lacks. But npm takes a publish at once and serves it once it has processed it ("Your package is being processed and may take a few minutes to become available"). The platform package, over 100 MB, became installable 23 to 54 minutes after `jen-ai` in every release from 0.2.0 to 0.2.5, by npm's own publish times. So for up to an hour after each release, a Mac install got no machine.
- **The command.** `Machine.answers()` turned the missing package's `EngineError` into "doesn't answer". With a machine running that another `jen` started, here a checkout's, `ensure` waited 60 seconds for its engine, then sent its launcher SIGTERM, and reported a timeout instead of the existing "jen's machine is missing … reinstall" error.

**Why no check caught it.** The release's only check installs the tarballs it packed, before publishing, so it never sees what npm serves. `jen update`'s live check publishes to a stand-in registry that serves everything at once. The command's tests on a Mac ran on a fake engine that answered without asking the machine, so none reached `answers()` through a command. And [JEN-33](https://linear.app/reveer/issue/JEN-33)'s proposal rejected pointing a missing machine package at `jen update` because "every command checks for the machine first", which none did and no test showed. The delay itself was known: on 2026-11-25, after 0.2.1, it was recorded in `edda/ideas.md` as a release that waits for the platform package, and set aside until jen had Mac users, though the maintainer already ran jen on a Mac.

## What Changes

- **A release publishes `jen-ai` only once npm installs the platform package at its version, and tags only once `jen-ai` installs from npm with it and `jen help` runs.** `node scripts/release.ts served` installs a package from npm into a fresh prefix, as a user's `npm install -g` does, every 30 seconds until it holds the package and each dependency named at the version, and fails after two hours. Between the platform package's install and `jen-ai`'s publish, the release waits 5 minutes more, the time npm's registry lets its CDN and npm's cache keep a package's document (`Cache-Control: max-age=300`).
- **A missing machine is named at once.** `answers()` no longer swallows the error, so every command that reaches the engine without `jen`'s files for the machine fails naming them, and neither waits on nor stops a machine another `jen` started. That includes `jen update` on an older version, which used to install the latest release without asking, since it couldn't see whether any root was working. `jen uninstall` doesn't reach the engine and is unchanged: it deletes the machine's folder, stopping a machine that's running.
- **The tests check what users get.** The command's tests on a Mac run on one stand-in Mac (`src/cli/fake-machine.ts`) whose engine the fake engine reaches through the machine, as `docker.ts` does, `jen update`'s included. Every stand-in that tests share, in a module or a test file, says what it doesn't model and which check runs the real thing. `edda/conventions.md` gains a Testing section.

*Alternatives, each rejected:*
- *A required dependency on the platform package.* npm would then refuse `jen-ai` everywhere but on an Apple silicon Mac, whose `os` and `cpu` it names.
- *Polling `npm view` until it answers.* It shows that npm's registry knows the version, not that an install gets it. Installing is the check that fails the way a user's install does.
- *Checking for the machine's files in `main.ts` before each command, as JEN-33 assumed.* It needs a list of the commands that don't need the machine, and leaves `answers()` free to swallow the error on any path that skips it. Not swallowing it fixes every path at once.

## Capabilities

### New Capabilities

None.

### Modified Capabilities

- `jen-release`: `jen-ai` is published only once npm serves the platform package, and a release is tagged only once it installs from npm.
- `jen-machine`: a missing machine is named at once, without waiting on or stopping a running one.

## Impact

- **Code:** `scripts/release.ts`, `.github/workflows/release.yml`, `src/cli/machine.ts`.
- **Tests:** `scripts/release.test.ts`, `src/cli/fake-machine.ts` (new), `src/cli/machine.test.ts`, `src/cli/update.test.ts`, `src/cli/fake-docker.ts`, and a comment on each other stand-in, two of them outside tests: `src/agent/model/scripted.ts` and `src/runtime/fake-docker.ts`, comments only, so no evaluation is needed. The release's waits run only in a real release, the first of which is this change's own.
- **Record:** `edda/conventions.md`, `edda/decisions.md` and `edda/environment.md`.
