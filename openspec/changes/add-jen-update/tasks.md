# Tasks

## 1. The command

- [x] 1.1 Add `update` to `parse` and `USAGE` in `src/cli/main.ts` (a line for `jen update`, aligned with the others), and dispatch it to `src/cli/update.ts`, skipping `run`'s `upgradeMachine` for it. Give `Deps` a way to run the installed entry with this process's stdio and environment and answer its exit code, wired in `start()` with `spawn(process.execPath, [entry, "update"], { stdio: "inherit" })`. Move `installedWithNpm` and the package's name from `src/cli/uninstall.ts` to where both commands import them. Verify with `main.test.ts`: `jen update` parses, `jen update x` is usage, and the usage lists it; `uninstall.test.ts` still passes.
- [x] 1.2 Write finishing in `src/cli/update.ts`: note the running roots through `runningRuntime` and the API when the runtime runs, `upgradeMachine` on a Mac, `ensureRuntime`, start each noted root not running now, reporting a failure and going on, and say jen is up to date with its version. Verify with `update.test.ts` against `fake-docker.ts` and `fake-runtime.ts`: nothing moved and nothing started when up to date, a stale image stopping two running roots and one stopped root, and only the two started again, a start that fails reported with the other still started, and on a Mac an outdated machine restarted after the roots were noted.
- [x] 1.3 Write installing: refuse a checkout or a non-npm install with decision 5's messages, `npm view jen-ai version`, finishing when it equals `VERSION`, the working roots read from each running root's first `synced` (5-second limit, counting as working), the question, declining and refusing without a terminal, `npm install -g jen-ai@<version>`, then running the installed entry and exiting with its code. Verify with `update.test.ts` and a scripted npm: each refusal and failure leaves npm uninstalling nothing and installing nothing and no root stopped, idle roots ask nothing, a working root is named in the question, a silent stream counts as working, and the entry runs once with `update` after the install.
- [x] 1.4 Say how to update in `README.md`, beside installing and uninstalling, and in `docs/architecture.html` where it describes upgrading the package. Verify by reading both against the spec.

## 2. The live check

- [ ] 2.1 In `src/cli/jen.live.test.ts`, also build and pack `0.0.2`, serve both versions, and on a Mac both platform packages, from a stand-in npm registry the check starts on `127.0.0.1`, and give the installed jen's npm `npm_config_registry` pointing at it. With a root running, run `jen update` as the installed `jen`, then check the prefix holds `0.0.2`, the root is running, and a query gets its reply. Verify by running `npm run test:live -- src/cli/jen.live.test.ts` on Linux, and on a Mac by hand, and record both in the pull request.

## 3. The record

- [x] 3.1 Record in `edda/decisions.md` that the new version finishes an update, run by the old as `jen update`, and that only a working root is asked about, each with why. Update `edda/environment.md`'s `src/cli/` list with `update.ts` and its account of how an installed jen upgrades. Verify that nothing in `edda/` describes updating only by `npm install -g`.

## Workflow follow-up

- After the first release that holds `jen update`, and the release after it, the maintainer runs `jen update` from the first on a Mac and on Linux, with a root working, and confirms the root carries on, on the new version.
