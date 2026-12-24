# Tasks

## 1. The release script

- [x] 1.1 `plan` answers and outputs `launcher`, and says on stderr which it chose; verify with tests for no last release, an unchanged launcher, changed sources, only its tests changed, and a change that was reverted
- [x] 1.2 `launcher <version> <dest>`; verify with a test that a package with the wrong hash is refused and writes nothing, and by taking 0.2.10's from npm
- [x] 1.3 `packed` and `machine`; verify with tests that build, pack and install both packages with the real npm, offline, and refuse a platform package for another system or at another version, a missing system file or `version`, a launcher that isn't executable, lacks the entitlement or differs by a byte
- [x] 1.4 `served` passes npm the Mac's `os` and `cpu`, and `--force` only for the platform package; verify with tests, and by running both of the workflow's `served` commands against 0.2.10 on Linux
- [x] 1.5 `unreleased <version>`; verify with tests against a real remote for no tag, a tag on this commit, a tag on another, and a remote that can't be reached

## 2. The workflows

- [x] 2.1 `launcher.yml` is callable, verifies the signature and uploads the signed launcher last, and its comments say when it runs and that a release doesn't compare the file itself; verify on a Mac, as the rehearsal's launcher job
- [x] 2.2 `release.yml` gains the `launcher` job, takes a reused launcher in `machine`, guards `images`, gives `images` and `publish` their conditions and moves `publish` to Ubuntu without `swift test`, with its comments updated; verify with `actionlint`
- [x] 2.3 Rehearse both paths on GitHub with a temporary workflow that runs `release.yml`'s jobs from `machine` to the packed install, with the plan's outputs set by hand, pushing and publishing nothing: with the launcher reused, `launcher` is skipped and the rest runs; with it built, the artifact reaches `publish`; with it failing, `images` and `publish` are skipped. Upload both packed packages for 4.1, and delete the workflow afterwards

## 3. The record

- [x] 3.1 Update `environment.md` (CI, Releases and its reruns, the `main` ruleset, the machine's hand checks) and `decisions.md` (the new decisions, the macOS runner superseded, where the machine's version is worked out); verify that nothing in either still says a release needs a Mac

## 4. On a Mac

- [x] 4.1 The maintainer starts jen's machine from the packages the rehearsal assembled with the reused launcher, installed into a temporary prefix under a runtime name of their own so their jen isn't touched, and `codesign --verify --strict` passes on the installed launcher
