# Design

## Context

See [proposal.md](proposal.md) for why. What this builds on:

- **Every command but `help`, the stops, `update` and a Mac's `uninstall` first starts the engine, and on a Mac calls `upgradeMachine`** (`run` in `src/cli/main.ts`). `upgradeMachine` stops everything through `stopEverything` and restarts the machine when the package holds another version of it.
- **`stopEverything` gets its client through `ensureRuntime`** (`src/cli/runtime.ts`), which pulls the version's missing images, and when anything runs on an older image, stops every root, replaces the runtime and says so. `stopEverything` then removes the runtime. So after an upgrade on a Mac, the first command pulls, restarts the runtime on the new images, removes it, and restarts the machine. That is the double restart in the maintainer's 2026-11-25 note on JEN-33. `jen stop all` uses `stopEverything` too, so stopping everything after an upgrade pulls the new images first.
- **The runtime's `DELETE /agents/<id>`** removes the agent and everything under it, containers, volumes and workspaces included, and nudges a running parent. The owner may call it on any agent. The command's API client (`src/cli/api.ts`) doesn't offer it yet.
- **Settings are read with a short-lived container of the runtime's image** (`readSettings` in `src/cli/settings.ts`), and the key is masked as `…` plus its last four characters when `jen config` shows it as a default.
- **The runtime has refused a root without a name since JEN-25** (`spawn` in `src/runtime/runtime.ts`). A root's `name` is still `null` in the API for one made before then.

## Goals / Non-Goals

**Goals:**
- Every line the user reads says one thing once, in the order it happens.
- One word, "message", for what the user sends a root, from the help to the code.

**Non-Goals:**
- How a root's work is shown while it works. [JEN-38](https://linear.app/reveer/issue/JEN-38) redesigns that, so `jen @<name> <message>`'s progress lines and reply are unchanged here.
- The page around an agent's UI. The maintainer reviewed its text on 2026-12-07 and kept it.
- Any change to the runtime or the agent. The runtime already deletes.

## What the user sees

The help:

```
  jen new <name>            create a root agent named <name>
  jen @<name> <message>     send <message> to that root, show its progress and print its reply
  jen @<name> open          open that root's UI in the browser

  jen list                  list the roots and whether each is running
  jen stop @<name>          stop that root and everything under it
  jen stop all              stop every agent and the runtime, and on a Mac jen's machine
  jen delete @<name>        delete that root and everything under it, with their conversations and files

  jen config                show jen's settings
  jen config set            set the model, the base URL and the model key
  jen update                update jen to its latest release
  jen uninstall             delete every agent, setting and image of jen's, then jen itself

  jen help                  show this
```

An upgrade on a Mac, with one root running:

```
updating jen's machine...
stopped 1 root agent and everything under it. Each starts again at its next message.
starting jen's machine...
pulling images: runtime, agent, workspace...
```

`jen config`:

```
model      gpt-6-luna
base URL   https://api.openai.com/v1
model key  …f3a9
version    0.3.0
```

`jen delete @notes`:

```
this deletes @notes and everything under it, with their conversations and files, and can't be undone. Continue? [y/N] y

deleted @notes and everything under it.
```

## Decisions

### 1. Stopping everything uses the runtime that's running, on whatever image

`stopEverything` connects to the running runtime as it is. Only when agents run without one does it go through `ensureRuntime`, as today. Stopping needs only the runtime's list and stop, which every version since JEN-25 serves alike, and the runtime is removed right after. So neither an upgrade on a Mac nor `jen stop all` pulls an image or replaces the runtime on the way to removing it. Pulls then happen once, after the machine starts, at the first `ensureRuntime`.

Once it removes the runtime, `stopEverything` removes the registry's images of other versions, as `ensureRuntime` does after an upgrade. Nothing of jen's runs on them then, and the runtime it stopped may have been an earlier version's, which no later command would find stale, so nothing else would remove them. With no root running, `jen stop all` says only that it stopped the runtime.

*Alternative rejected:* passing `ensureRuntime` a flag to skip the image check when it's about to stop everything. It keeps one entry point but adds a mode to the function every command goes through, for a case that needs none of what it does.

### 2. Missing images are found first, then pulled under one line

`ensureRuntime` collects the images an installed jen pulls that are missing, says `pulling images: <targets>...` once, naming each by its Dockerfile target (`runtime`, `agent`, `workspace`) in that order, then pulls them one by one. An image that's missing and isn't pulled still fails naming the image and how to build it, before anything is pulled. `jen config`, which needs only the runtime's image, says the same line for that one.

### 3. A new image's restart is said as the roots it stopped

When containers run on an older image, `ensureRuntime` still stops every root and replaces the runtime, and now says only `stopped <n> root agent(s) and everything under it/them. Each starts again at its next message.`, the line `upgradeMachine` uses, and only when it stopped a running root. Which images changed, and that the runtime was replaced, aren't the user's concern: each root starts on the new images whatever changed.

### 4. `jen config` shows, `jen config set` asks

`jen config` reads the settings as `readSettings` does, and prints the model, the base URL, the key masked as the questions already mask it, and jen's version, or `from a checkout` when it has none. With no settings saved it says so and how to set them. It needs no terminal, and with no settings volume it reads no image, so it pulls nothing and works offline. `jen config set` is today's `jen config`, unchanged, and every message that sent the user to `jen config` to change a setting now names `jen config set`.

*Alternative rejected:* `jen config` printing the settings and then asking whether to change them. Every look would end in a question, and a script couldn't read them.

### 5. `jen delete @<name>` asks, then deletes through the runtime

It finds the root by name as `stop` does, so a missing name fails before any question. It then asks, naming the root, and on `y` calls `DELETE /agents/<id>` through a new `Api.delete`, printing what it deleted. Any other answer deletes nothing and exits 1, as `jen uninstall` does, and without a terminal it refuses, after the root is found, before asking. A running root is deleted as it is: the runtime stops what runs under it.

### 6. Roots without a name are left out, not handled

`jen list` and `jen update` consider only roots with a name, through one filter where the command reads the roots. A root from before JEN-25 is no longer listed, and `jen update` neither waits on it nor starts it again. The runtime still counts it toward its limit, and it can be deleted through the API.

### 7. "message" in the code

The command's `query` kind becomes `message`, the function in `src/cli/roots.ts` that sends and follows becomes `send`, and `follow`'s `query` option becomes `message`, with their comments and tests. The spec's requirements are renamed to match (see [specs/jen-command/spec.md](specs/jen-command/spec.md)). A URL's query string elsewhere in `src/` keeps its name.

### 8. `jen uninstall` ends by how the command was run

A checkout, which has no version, says the checkout is left and how to remove an `npm link`. An installed `jen` not installed with `npm install -g` names `npx` as the likely case, which leaves the package only in npm's cache. The two had shared one line naming `npm link` to every user.

## Risks / Trade-offs

- **[`jen config` no longer asks]** Anyone who runs it to change a setting gets a view instead. → The view ends nowhere surprising: it's harmless, and the help lists `jen config set` beside it. jen is at 0.x, with one known user.
- **[A root from before JEN-25 disappears from `jen list`]** It still runs if it was running, and counts toward the runtime's limit. → Only the maintainer's own state could hold one, and on 2026-12-07 they confirmed it holds none. Anyone else can delete one through the API.
- **[An older runtime's API]** Decision 1 drives the running runtime, which after an upgrade is the previous version's. → The command already does this in `jen update`'s second half, and the list and stop routes haven't changed since JEN-25.
- **[A follow interrupted by a delete]** `jen @notes <message>` in another terminal while `@notes` is deleted fails with the runtime's `404`. → Acceptable: the user deleted what it was following.
