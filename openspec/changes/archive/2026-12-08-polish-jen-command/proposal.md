# Proposal

[JEN-33](https://linear.app/reveer/issue/JEN-33): improve how jen displays and the commands it offers.

## Why

`jen` grew a command at a time, and it shows. A root made by mistake can't be deleted, and the settings can't be read without being asked for them again. The help leads with a tagline and two notes, one about zsh and one about `npm uninstall`, before a flat list of eleven commands. An upgrade prints the same restart twice in a confusing order, names three full image references in one sentence, and says it stopped every agent when none ran. Several errors say in many words what a few would. This is the Foundation milestone's pass over what a user reads.

## What Changes

- **`jen delete @<name>` deletes a root and everything under it**, with their conversations and files. It asks first, since it can't be undone, and without a terminal it refuses.
- **`jen config` shows the settings**: the model, the base URL, the key masked, and jen's version. **`jen config set`** asks for them, as `jen config` does today. **BREAKING** for anyone who runs `jen config` to change the settings.
- **"Query" becomes "message"** wherever the user reads it: `jen @<name> <message>` in the help, and in what `jen new` and a stopped root say. The command's code, its spec, the README and `docs/` take the same word, so no reader has to map one onto the other.
- **The help is regrouped and trimmed.** Related commands sit together, with a blank line between groups: creating and talking to roots (`new`, `@<name> <message>`, `@<name> open`), managing them (`list`, `stop @<name>`, `stop all`, `delete @<name>`), jen itself (`config`, `config set`, `update`, `uninstall`), and `help` alone. The tagline goes. The note about `npm uninstall` goes, and `jen uninstall`'s line says it deletes every agent, setting and image of jen's, then jen itself. The zsh `noglob` note goes, and stays in the README.
- **An upgrade says each step once, in order:** updating jen's machine, the roots it stopped, starting the machine, then one line naming the images it pulls (`pulling images: runtime, agent, workspace...`). It says it stopped roots only when some were running, says how many, and no longer names images or mentions the runtime. On a Mac, it no longer pulls and restarts the runtime only to remove it before restarting the machine.
- **Messages read more plainly:** a missing or old Docker (`jen needs Docker Engine 28.0 or later, and …. Install it from …`), an Intel Mac (`jen runs only on Macs with Apple silicon, not Intel.`), `jen new`'s `Message it with: jen @<name> <message>`, and `jen update`'s and `jen uninstall`'s refusal for a `jen` not installed with `npm install -g`, which now names `npx` as the likely case.
- **Roots without a name are no longer shown or named.** The runtime has required a root's name since [JEN-25](https://linear.app/reveer/issue/JEN-25), 2026-11-19, so only state from before then holds one. `jen list` and `jen update` drop their handling of them, and `jen delete` takes only `@<name>`.

*Alternatives, each rejected:*
- *`jen <message>`, sent to the root last talked to.* A message whose words fit a command would run it, as `jen new please` would create a root named `please`. Messages typed inside [JEN-38](https://linear.app/reveer/issue/JEN-38)'s live view avoid that and the shell's quoting, so it waits for that task.
- *Adding `alias jen='noglob jen'` to `~/.zshrc` at first run.* It mattered most for `jen <message>`, and JEN-38 may make it unneeded.
- *Pointing a missing machine package at `jen update`.* Every command checks for the machine first, `jen update` included, and on the latest version it reinstalls nothing.

## Capabilities

### New Capabilities

None.

### Modified Capabilities

- `jen-command`: `jen delete`; `jen config` shows and `jen config set` asks; the usage's groups and its zsh note removed; a root without a name no longer listed; what a new image's restart says.
- `jen-machine`: an upgrade stops the agents without replacing the runtime first, and says each step once.

## Impact

- **Code:** `src/cli/`: `main.ts` (parsing, the usage), `roots.ts` (`delete`, `list`, `new`'s line), `runtime.ts` (`config`, the upgrade's order and lines, pulls), `docker.ts` and `machine.ts` (messages), `update.ts` and `uninstall.ts` (messages, unnamed roots), `follow.ts` (wording). The runtime's `DELETE /agents/<id>` already deletes an agent and everything under it. Nothing changes under `src/agent/` or `src/runtime/`, so no evaluation is needed.
- **Tests:** unit tests beside the code, and the live checks in `src/cli/jen.live.test.ts` and the machine's, which assert on the upgrade.
- **Docs:** `README.md`, and any view in `docs/` that quotes the commands or their output.
- **Record:** `edda/decisions.md` and `edda/environment.md`, which describe the commands.
