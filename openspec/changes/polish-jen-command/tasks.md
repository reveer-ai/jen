# Tasks

## 1. Commands

- [x] 1.1 Add `Api.delete` in `src/cli/api.ts`, and `jen delete @<name>` (decision 5): `parse` in `src/cli/main.ts`, and in `src/cli/roots.ts` finding the root, refusing without a terminal, asking `this deletes @<name> and everything under it, with their conversations and files, and can't be undone. Continue? [y/N] `, then deleting and printing `deleted @<name> and everything under it.`, or `nothing was deleted.` and exit 1. Verify with `roots.test.ts` and `main.test.ts` against `fake-runtime.ts`: `y` deletes the root and its sub-agent and leaves another root, any other answer and no terminal delete nothing, an unknown name fails without asking, and `jen delete work` without `@` is usage.
- [x] 1.2 Split `jen config` (decision 4): `jen config` prints the model, base URL, masked key and version (`from a checkout` without one), or `jen has no settings yet. Set them with: jen config set`; `jen config set` is today's `config`. Point every message that names `jen config` to change a setting at `jen config set`. Verify with `runtime.test.ts` and `main.test.ts`: the view shows the key's last four characters and no more, asks nothing and needs no terminal, no settings exits 0 naming `jen config set`, `jen config set` still saves and replaces a running runtime, and `jen config x` is usage.
- [x] 1.3 Leave roots without a name out of `jen list` and `jen update` with one filter where the command reads its roots (decision 6), and drop the ID label in `src/cli/update.ts`. Verify with `roots.test.ts` and `update.test.ts`: a nameless root isn't listed, and isn't waited on or started again by an update.

## 2. What jen says

- [x] 2.1 Rename "query" to "message" in `src/cli/` (decision 7): the command's kind, `send` in `roots.ts`, `follow`'s option, comments and tests, and the user-facing lines: `created @<name>. Message it with: jen @<name> <message>`, and `send it another message to start it again`. Verify with `npm run check`, `npm test`, and `grep -rni query src/cli` finding only a URL's query string.
- [x] 2.2 Rewrite `USAGE` in `src/cli/main.ts` as the design shows: the four groups with blank lines between them, no tagline, no `npm uninstall` note, no zsh note. Verify with `main.test.ts` comparing the whole text.
- [x] 2.3 Reword the engine's and machine's messages as the proposal says: no Docker and an old engine in `src/cli/docker.ts` in the form `jen needs Docker Engine 28.0 or later, and …. Install it from <url>.` and `Update it from <url>.`, and an Intel Mac in `src/cli/machine.ts` as `jen runs only on Macs with Apple silicon, not Intel.` Reword `jen update`'s and `jen uninstall`'s refusal for a `jen` not installed with `npm install -g` to name `npx` as the likely case. Verify with `docker.test.ts`, `machine.test.ts`, `update.test.ts` and `uninstall.test.ts` asserting each new text.

## 3. Upgrades

- [x] 3.1 Make `stopEverything` in `src/cli/runtime.ts` connect to a running runtime as it is, and go through `ensureRuntime` only when agents run without one (decision 1). Verify with `runtime.test.ts` and `machine.test.ts`: `jen stop all` with a root on an old image stops it and pulls and starts nothing, and an outdated machine's restart starts no runtime before the machine stops.
- [x] 3.2 Pull under one line (decision 2): collect the missing images an installed jen pulls, fail first on any missing image it doesn't pull, then say `pulling images: <targets>...` and pull each. Verify with `runtime.test.ts`: three missing images give one line naming `runtime, agent, workspace`, two give a line naming those two, and a missing checkout image fails before any pull.
- [x] 3.3 Say a new image's restart and a machine upgrade as the roots stopped (decision 3): `ensureRuntime` says `stopped <n> root agent(s) and everything under it/them. Each starts again at its next message.` only when it stopped a running root, and `upgradeMachine` says `updating jen's machine...` in place of today's line. Verify with `runtime.test.ts`, `machine.test.ts` and `update.test.ts`: a stale image with a root running says one line naming no image, with nothing running says nothing, and an upgrade's stderr is the four lines of the design in order.
- [ ] 3.4 Update the live checks that assert on what changed: `src/cli/jen.live.test.ts` (`jen config set`, `jen new`'s line, a message's wording, and `jen delete` of a root with a sub-agent, checking the runtime no longer lists either and no volume of theirs is left), and `src/cli/machine.live.test.ts` if it asserts on an upgrade's lines. Verify by running `npm run test:live -- src/cli/jen.live.test.ts` on Linux, and the machine's check on a Mac by hand, and record both in the pull request.

## 4. Docs and record

- [x] 4.1 Update `README.md`: "message" for "query", `jen config set` to change the settings and `jen config` to see them, and `jen delete` beside `jen stop all`. Keep the zsh `noglob` tip. Update `docs/architecture.html`'s "A query from `jen`, end to end" to say "message". Verify by reading both against the specs, and `grep -i query README.md docs/*.html` finding only a URL's query string or a `querySelector`.
- [x] 4.2 Record in `edda/decisions.md` that `jen config` shows and `jen config set` asks, and that roots without a name are left out, each with why. Update `edda/environment.md` where it names `jen config` or a query. Remove `plan.md`'s open question that `jen` can't delete roots, keeping what's still open about organizing them. Verify with `grep -n "jen config\b\|query" edda/environment.md edda/plan.md` finding nothing stale.

## Workflow follow-up

- After the release that holds this, the maintainer upgrades a Mac with a root running and checks the upgrade's lines read as the design shows.
