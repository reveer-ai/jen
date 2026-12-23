# Proposal

[JEN-52](https://linear.app/reveer/issue/JEN-52): release without a Mac when the launcher hasn't changed.

## Why

GitHub often has no hosted Mac to give, and a job that waits 15 minutes for one is cancelled. JEN-48's release failed that way on all four attempts on 2026-12-23, the third after pushing its images. Every release asks for a Mac to build and sign `jen-machine`, the launcher, which one commit has ever changed. This pull request already takes CI's Mac job out of releases. `publish` still needs one.

The maintainer asked on 2026-12-23 that a release reuse the last published launcher when `src/machine/launcher` is unchanged since the last release tag and publish from hosted Ubuntu, and otherwise build, test and sign it in a separate Mac job. That replaces keeping `publish` on a Mac and adding `swift test` to it. The install of both packages on a Mac can't run on Ubuntu, and what replaces it is theirs to decide.

## What Changes

- **The plan says where the launcher comes from.** `scripts/release.ts plan` outputs `launcher`, either `build` or the last release's version. Any change under `src/machine/launcher` since the last tag, its tests included, means `build`, and so does having no last release.
- **A changed launcher is built in a Mac job of its own.** The job calls `launcher.yml`, so one file says how the launcher is built, signed and tested, on a pull request and in a release. That file also gains `codesign --verify --strict` and uploads the signed launcher.
- **The images wait for that job.** A launcher that fails its build or tests stops the release before anything is pushed, as it did before this pull request. When the job is skipped, the images and `publish` go ahead.
- **`publish` runs on Ubuntu.** It takes the launcher from the Mac job, or from the last release's `@jen-ai/darwin-arm64`. For a reused one it checks the package's sha512 against npm's `dist.integrity`, and that npm's `gitHead` is the commit of that release's tag, which it fetches first since its checkout has no tags. Either way it checks that the virtualization entitlement is in the file.
- **The packed packages are installed on Ubuntu as npm installs them on an Apple silicon Mac**, with `npm_config_os=darwin` and `npm_config_cpu=arm64`, before anything is published. npm applies those only to optional dependencies, so a temporary project depends on the packed `jen-ai`, with an override pointing the platform package at its own tarball. The release then checks that:
  - `jen help` runs;
  - the installed `machineFiles` points at the platform package, whose system files are there and whose launcher and `docker` are executable;
  - the installed launcher is byte for byte the one a Mac signed, so its signature is intact.
- **The install from npm before tagging moves to Ubuntu too**, still global, with the same two variables. It also checks that both binaries are executable. It doesn't compare the launcher's bytes, since after a rerun npm may hold an earlier attempt's build. The wait for npm to serve the platform package names it directly, which npm refuses on Linux, so that one command runs with `npm_config_force=true`.

**What's lost:** npm on a real Mac choosing and installing the platform package, and Node starting `jen` there, before publishing and again before tagging. Neither install ever started the machine, since `jen help` answers before looking for it.

*Alternatives, each rejected:*
- *Installing both tarballs globally with `npm_config_force=true`.* It's closer to today's step, but it also installs a platform package marked for the wrong system, which a user's npm would leave out.
- *Verifying the signature on Linux with `rcodesign`.* It puts a downloaded third-party binary in the release, and shows no more than comparing bytes with a file a Mac signed.
- *A Mac job after the release that installs it.* It would hold the release queue while it waits for a Mac and fail when none comes, to run `jen help`.

## Capabilities

### New Capabilities

None.

### Modified Capabilities

- `jen-release`: a release builds its launcher only when it changed, and otherwise ships the last release's. The packed packages are installed as npm installs them on an Apple silicon Mac, not globally. The install from npm before tagging no longer runs on a Mac.

## Impact

- **Code:** `release.yml`, `launcher.yml`, and `scripts/release.ts` with its tests: no tag, unchanged, sources changed, only tests changed. The `swift test` step this pull request added to `publish` goes.
- **Not shown until a release runs:** npm's trusted publishing of `@jen-ai/darwin-arm64` from Ubuntu. `jen-ai` was published that way up to v0.1.3, and npm documents no limit on the runner's system. A refusal would come before anything reaches npm.
- **The first live run:** merging this releases JEN-48 as 0.2.11 with a reused launcher, unless JEN-48's failed run is rerun and succeeds first. The path for a changed launcher first runs with the launcher's next change; this pull request runs only `launcher.yml` itself.
- **On a Mac, by hand:** the record asks for the machine's hand checks on any change to the release's machine build, but they run from a checkout, not from the packages, and the machine itself doesn't change. One check stands in for them, on the maintainer's Mac before merging: jen's machine starts from packages assembled on Linux with the reused launcher.
- **Record:** `environment.md` (CI, Releases, the `main` ruleset). In `decisions.md`, building and publishing on a macOS runner is superseded, and the machine's version is no longer worked out where the launcher is built.
