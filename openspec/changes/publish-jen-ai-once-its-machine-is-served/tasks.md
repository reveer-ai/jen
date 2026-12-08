# Tasks

A bug fix, so there's no design. The mechanism is here, and what happened is in the proposal.

## 1. The release

- [x] 1.1 In `scripts/release.ts`, add `served`: it installs a package at a version from npm with `npm install --global --prefix <prefix> --prefer-online`, into the prefix emptied first, and returns once the prefix holds the package, and each dependency named as Node resolves it from there (as `jen` finds its platform package), at that version. Otherwise it says why, from npm's first error line that gives a reason or from what the install lacks, and tries again every 30 seconds, failing after two hours. `node scripts/release.ts served <prefix> <version> <package> [<dependency>...]` runs it.
- [x] 1.2 In `.github/workflows/release.yml`, publish `jen-ai` only after `served` installs `@jen-ai/darwin-arm64` at the version, then in a step of its own install `jen-ai` with `served`, naming the platform package, and run its `jen help`, before the tag. Update the workflow's header.

## 2. The command

- [x] 2.1 In `src/cli/machine.ts`, `answers()` no longer turns the `EngineError` from `jen`'s missing files for the machine into `false`, so `ensure`, with or without `start`, fails at once naming them, before it takes the start lock, waits or stops a launcher.

## 3. Tests

- [x] 3.1 In `scripts/release.test.ts`, test `served` against a stand-in registry that serves each package version only from a given time and installs `jen-ai`'s optional dependency as nothing while it doesn't serve it: once at once, a package served 23 minutes later, `jen-ai` served 54 minutes before its platform package, a try leaving nothing for the next, and failing after two hours naming why.
- [x] 3.2 In `src/cli/machine.test.ts`, test a machine another `jen` started, still running, met by a `jen` without its files: `ensure` with and without `start` fails at once naming them, waiting and signalling nothing; `jen list` and `jen stop all` through `createDocker` exit 1 with that error, and the machine keeps running. All four fail against `main`'s `machine.ts`.
- [x] 3.3 `FakeDocker` takes jen's machine and reaches the engine through it, as `createDocker` does, and the command's tests on a Mac give it theirs, so they start, wait on and fail with the machine as `jen` does.
- [x] 3.4 Say beside each stand-in on these paths what the real thing does that it doesn't, and which check runs the real thing: `FakeDocker`, `FakeRuntime`, the test machine in `src/cli/machine.test.ts`, and `jen update`'s stand-in registry in `src/cli/jen.live.test.ts`.
- [x] 3.5 By hand on 2026-12-08 against npm: `node scripts/release.ts served <prefix> 0.2.5 jen-ai @jen-ai/darwin-arm64` installed both and its `jen help` ran, and for `9.9.9` it said `npm error notarget No matching version found for jen-ai@9.9.9.` and waited. Run `npm run check` and `npm test`.
- [ ] 3.6 After merging, check the release it starts: the log shows `served` installing the platform package before `jen-ai` is published and `jen-ai` with it before the tag, and `npm install -g jen-ai@latest` on a Mac then installs both.

## 4. Record

- [x] 4.1 Add a Testing section to `edda/conventions.md`: check what users get from where they get it, a stand-in proves only what it models, test from the states users leave behind, and what a design rests on is a claim until a test shows it.
- [x] 4.2 Add a dated entry to `edda/decisions.md` for each of: the release's waits, and `answers()` not swallowing a missing machine.
- [x] 4.3 In `edda/environment.md`'s Releases, say a release publishes `jen-ai` once npm serves the platform package and tags once `jen-ai` installs from npm, and that a release npm didn't serve within two hours is run again later.
