# Design

## Context

See `proposal.md` for why and what. Three facts shape the rest:

- npm applies its `os` and `cpu` settings only to optional dependencies. A package named directly is checked against the system npm runs on, so on Linux `npm install @jen-ai/darwin-arm64` fails with `EBADPLATFORM` whatever they say, and only `--force` installs it.
- The launcher's ad hoc signature and its entitlement are inside the file, so a copy with the same bytes is signed.
- By default a GitHub Actions job is skipped when any job before it, however far back, was skipped.

## Goals / Non-Goals

**Goals:** a release that needs no Mac unless the launcher changed, with one definition of how the launcher is built and one of how an install is checked.

**Non-Goals:** showing that the machine boots, which no hosted runner can.

## Decisions

### The release's logic is in `scripts/release.ts`, not the workflow

The workflow says which job runs when. What a job checks is in the script, where unit tests reach it and anyone can run it from a checkout. It has `plan` and `served` today, and gains four commands:

- `launcher <version> <dest>` writes the launcher of that release's platform package to `dest`. It downloads the package with `npm pack`, compares the file's sha512 with npm's `dist.integrity`, and extracts `bin/jen-machine`. `npm pack` checks the hash itself; the script's own check states it where a release's log shows it, as the maintainer asked.
- `packed <new-folder> <jen-ai.tgz> <platform.tgz>` installs the packed packages into a project whose one dependency is `jen-ai`, with `overrides` pointing the platform package at its tarball. So npm leaves out a platform package marked for another system, as it would on a user's Mac.
- `machine <jen-ai-folder> [<jen-machine>]` checks an installed `jen-ai`. It calls the installed `cli/machine.js`'s own `machineFiles`, so it finds the package exactly as `jen` does, then checks that the package is at the version `jen-ai` names, which the override would hide, that the system's files and their `version` are there, that the launcher and `docker` are executable, that the launcher holds the virtualization entitlement, and, given `jen-machine`, that the launcher is the same bytes.
- `unreleased <version>` fails when the remote has `v<version>` on a commit other than the one checked out, or can't be asked.

`packed` and `served` pass npm `--os=darwin --cpu=arm64` themselves, and `served` adds `--force` when the package it's asked for is the platform package, so the workflow can't forget them.

### `plan` outputs where the launcher comes from

`launcher` is `build` or a version. It's a version when a last release exists and `git diff --name-only v<last> HEAD -- src/machine/launcher` prints nothing. It compares the two trees rather than listing commits, so a change that was reverted reuses the launcher. The launcher's tests count as a change though they don't ship, since only a build runs them.

`launcher.yml` isn't compared. A change to how the launcher is signed made only there ships with the launcher's next change, which a comment in the file says.

### One workflow builds the launcher

`launcher.yml` gains `workflow_call`, and `release.yml`'s `launcher` job calls it. Its `paths` filter applies only to pull requests. Last, once the tests pass, it uploads the signed launcher as the `launcher` artifact, on a pull request too, where nothing uses it.

*Alternative rejected:* the same five steps written again in `release.yml`, which would drift from what a pull request tests.

### The images wait for the launcher

`images` and `publish` name `launcher` in `needs` and state their own condition: not cancelled, a release is planned, the jobs they use succeeded, and `launcher` succeeded or was skipped. Without a condition of their own both would be skipped with it. A failed or cancelled `launcher` stops both.

### The `machine` job takes a reused launcher

It's a checked download, like Docker's client, which that job already takes and the images already wait for. So a launcher that can't be had stops the release before anything is pushed, whether it's built or reused. `publish` downloads the `machine` artifact, and the `launcher` artifact over it when one was built. The job stops after 15 minutes, since `npm pack` can hang on a reply cut short, and a release that hangs holds every later one.

*Alternatives rejected:*
- *Taking it in `publish`*, after the images are out.
- *Also comparing npm's `gitHead` for the package with the tag's commit.* The release publishes and tags from one commit and refuses a version npm has from another, so they differ only after a publish or a tag made by hand.

### `images` refuses a version another commit has released

`plan` refuses one, but "Re-run failed jobs" keeps the plan's outputs from the earlier attempt. If a launcher job got no Mac, and a later merge then released the same version with its changes, rerunning the older run's failed jobs would push its images over that release's. So before each push, `images` runs `unreleased`. The same was already possible when an `images` job failed.

## Risks / Trade-offs

- **npm refuses to publish the platform package from Ubuntu** → its trusted publisher names the repo and `release.yml`, not a system, and `jen-ai` was published from Ubuntu up to v0.1.3. A refusal comes before anything reaches npm, and moving `publish` back to a Mac undoes it.
- **A problem only a Mac's npm or Node shows reaches users** → accepted by the maintainer on 2026-12-24.
- **A changed launcher still waits for a Mac**, and may be cancelled → rerunning all jobs plans again and asks for one again, with nothing pushed meanwhile.
- **The changed-launcher path isn't used by the first release** → a rehearsal on this pull request ran both on GitHub on 2026-12-24, up to publishing, and a third with the launcher failing, which skipped the images and `publish`.
