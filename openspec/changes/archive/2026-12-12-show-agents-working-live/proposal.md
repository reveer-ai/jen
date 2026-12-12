# Proposal

[JEN-38](https://linear.app/reveer/issue/JEN-38): show agents and their sub-agents working, live, in the `jen` command.

## Why

The terminal shows a root's work only while `jen @<name> <message>` waits for a reply, one line per tool call, and never shows its sub-agents' work. Once the reply is printed, or the user presses Ctrl-C, nothing in the terminal shows what a root or its sub-agents are doing. The text a model writes beside its tool calls is dropped. A message can only be sent as an argument in the shell, where quoting gets in the way, and `jen <message>` was set aside for this task because a message whose words fit a command would run it (see `edda/decisions.md`, 2026-12-07). The maintainer settled this view over a prototype.

## What Changes

- **`jen` opens a live view of every root and its sub-agents.** It's drawn at the bottom of the terminal and redrawn in place, not on a screen of its own. Each agent is one line:
  - **Its state**, as a symbol: a cyan spinner while it works, `○` idle, `·` stopped.
  - **Its name**: `@<name>` for a root, dimmed when it's stopped, and for a sub-agent its 12-character ID.
  - **How long it's been working**, dimmed, only while it works.
  - **Its latest action:** `→` a tool call, with its input in a few words, `←` a message it received, with its sender, its own text dimmed, or `!` an error, yellow for a failed model call and red for its notice that it gave up.

  Sub-agents are indented under their parent, and a blank line separates roots. Stopped sub-agents aren't shown, and neither is anything under a stopped root. A view taller than the terminal is cut, with a line saying how many lines don't fit. With no roots, `jen` says how to create one instead.
- **Messages are typed in the view.** A line at the bottom takes a message, and Enter sends it to the root named at its start, as in `@home fix the tests`. Tab completes the name. Only roots take messages. The message shows on the root's line as `← you: …`, and its reply as the root's latest text, and nothing is printed above the view. A stopped root starts first, as with `jen @<name> <message>`. A message that names no root, or a root that doesn't exist, isn't sent, and the line under it says why. Esc clears the message, or leaves when there's none, and Ctrl-C leaves. Leaving stops nothing, and says which roots are still working.
- **`jen @<name>` opens the same view for that root alone**, and everything typed goes to it.
- **`jen @<name> <message>` shows that root's view while it waits**, without the message line, in place of today's progress lines. When the reply comes, the view clears and the reply is printed, as today. q, Esc or Ctrl-C leave the root working with today's pointer to `jen @<name> open`, and exit 130.
- **The view is drawn on stderr, and a reply still goes to stdout**, so `reply=$(jen @home …)` captures only the reply while the terminal shows the view. When stderr isn't a terminal, `jen @<name> <message>` prints today's progress lines. Without a terminal, `jen` and `jen @<name>` print the usage, as they do today.
- **The usage gains `jen` and `jen @<name>`.** `jen help` still prints it.

*Alternatives, each rejected:*
- *A full-screen view, as in `less` or `htop`, the issue's first idea.* The inline view leaves the terminal's scrollback as it was, around output that stays put.
- *Each agent's past actions, from none to all.* The view shows each agent's latest action. Keeping history, and replies with it, is left for later.
- *Choosing the root to message with the arrow keys.* `@<name>` is how a root is named on the command line.
- *Status words beside the symbols, or a key to them.* Each symbol means one state.
- *Lining the latest actions up in a column.* The column moves as names, times and depths change.
- *`jen @<name> <message>` opening the interactive view.* It keeps ending with the reply, so scripts get it.
- *Names for sub-agents.* A sub-agent shows by its ID until a parent can name the sub-agents it creates (see `edda/ideas.md`).

## Capabilities

### New Capabilities

None.

### Modified Capabilities

- `jen-command`: `jen` and `jen @<name>` open the view; messages are typed in it; `jen @<name> <message>` shows the view while it waits; the usage.
- `agent-protocol`: `synced` says how long the agent has been working, since items carry no time and the view shows an agent's working time even when it opened partway through.

## Impact

- **Code:** `src/cli/`: `main.ts` (parsing, the usage), a new module for the view (reading the agents, drawing, keys), `follow.ts` (the view in place of its progress lines when stderr is a terminal) and `roots.ts`. The view reads `GET /agents`, each running agent's conversation and its `/events`, which the runtime already serves the owner. `src/agent/server.ts` adds `workingFor` to `synced`. No model sees it and no tool or instruction changes, so no evaluation is needed, and the pull request says so. Nothing changes under `src/runtime/`.
- **Tests:** unit tests beside the code for the layout, the keys and the parsing, and the live checks in `src/cli/jen.live.test.ts`.
- **Docs:** `README.md`, which keeps its zsh `noglob` tip for `jen @<name> <message>`, and any view in `docs/` that quotes the commands or their output.
- **Record:** `edda/decisions.md` and `edda/environment.md`, which describe the commands.
