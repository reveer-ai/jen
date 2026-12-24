# Proposal

[JEN-48](https://linear.app/reveer/issue/JEN-48): draw jen's live view full screen, with a page for each root and its replies in full.

## Why

On 2026-12-17 the maintainer talked with `@dev` through `jen @dev` and couldn't read any of its replies. The live view gives each agent one line, and a root's reply shows only as its latest action, flattened onto that line and cut at the terminal's width. JEN-48's first proposal kept a transcript above the inline view, and its prototype showed why that fails: output that has scrolled into the terminal's scrollback can't be replaced, so opening one root after another appended their threads one under the other. On 2026-12-23 the maintainer settled the shape over a second prototype: `jen` takes the whole screen, as Claude Code's fullscreen renderer does, with an overview of the roots at work and a page for each root holding its whole conversation with the owner (`.edda/decisions.md`, 2026-12-23).

## What Changes

- **`jen` and `jen @<name>` draw on the terminal's alternate screen** and give the screen back as it was when the user leaves, scrollback included. Leaving still stops nothing, and the line naming the roots still working is written once the screen is back.
- **`jen` opens on the overview.** Each root shows with its running sub-agents under it, as today, and under each running root its last reply in full, wrapped to the terminal. The reply is dimmed once a newer message from the owner is waiting for an answer, says so when the root is still working and may reply again, and is replaced by the root's notice, in red, when it gave up. An idle root's line drops its latest action when that's the reply shown below it, or older. A stopped root shows as today, with nothing under it.
- **Each root has a page holding its whole conversation with the owner**: the owner's messages and the root's replies, each under a line naming who wrote it, wrapped and indented under that line. While the root works, its line and its sub-agents' lines end the page, where its next reply will appear. `jen @<name>` opens on that root's page, reading the conversation of a stopped root too.
- **Roots are opened by selecting or clicking them.** On the overview, ↑ and ↓ select a root and Enter opens its page, and a click on a root's lines opens it. Esc on a page, or a click on its title, goes back to the overview. Esc on the overview, or Ctrl-C anywhere, leaves.
- **Both screens scroll** with the mouse wheel, PgUp and PgDn, Home and End, and on a page ↑ and ↓. A page follows what arrives until the user scrolls up, and then holds still. Earlier parts of a long conversation are read as the user scrolls up to them.
- **Messages are typed on both screens.** On the overview they start with a root's `@<name>`, as today; on a page the whole line goes to that root. A message sent from the view shows at once, dimmed, until the root takes it in, which a root in the middle of a command does only once the command ends. The hint under the message line goes, and a refusal shows there instead until the next key. The message line sits at the bottom of each screen, with a divider under it.
- **`jen @<name> <message>` keeps its inline view.** It's there to print the reply into the terminal, or to a pipe, so it stays off the alternate screen.

*Alternatives, each rejected:*
- *A transcript above the inline view*, JEN-48's first proposal. Opening one root after another appends their threads, since what has scrolled into the scrollback can't be replaced.
- *Erasing only what's still on screen, or clearing the terminal.* The first leaves part of a long thread behind, and the second takes the user's scrollback with it.
- *Every root's whole conversation on the overview.* With several roots the replies the owner is waiting for would be buried, and the maintainer asked for the last reply only, with the whole thread a selection away.
- *Pages for sub-agents.* The owner doesn't talk to sub-agents. Their latest actions show on their lines, and a click on one opens its root's page.
- *Reading the whole conversation when a page opens.* A root that has worked for weeks holds thousands of items, most of them tool calls and results. A page reads backwards from the end, as far as the screen and the user's scrolling need.
- *Selecting and copying text in the view itself*, as Claude Code does. Turning on mouse reporting takes the terminal's own selection, which some terminals give back with a key held, Shift in most, and others don't. The maintainer kept the view's own selection out of scope for now.
- *Taking `jen @<name> <message>` full screen too.* A command that ends by printing a reply would flash a screen and then leave it.

## Capabilities

### New Capabilities

None.

### Modified Capabilities

- `jen-command`: the live view of `jen` and `jen @<name>` draws full screen, with an overview of the roots and their last replies and a page for each root's conversation with the owner, opened by selecting or clicking it, scrolled, and left by Esc or Ctrl-C. The view of `jen @<name> <message>` doesn't change.

## Impact

- **Code:** `src/cli/`, and one test in `src/agent/loop.test.ts`. A full-screen display and its two screens in a new `screen.ts`, beside the inline one in `view.ts`, which keeps the agents' lines and the message line's keys and loses the message line from the inline view. A root's thread, read from its conversation and stream, in the watcher. The rule for what counts as a reply moves out of `follow.ts` so the thread and `jen @<name> <message>` share it. `api.ts` gains `before` on reading the conversation, which the runtime and agent already serve. The usage's lines for `jen` and `jen @<name>` change. No model sees any of it, and no tool or instruction changes, so no evaluation is needed; the pull request says so.
- **Tests:** unit tests for both screens' layout, wrapping, scrolling, selection and clicks, the thread's entries, reading backwards, and the display's entering and restoring the screen. The command's live check gains a reply that runs over several lines, read in full on the root's page.
- **Docs:** `docs/architecture.html`'s section on watching agents work, and `README.md`'s paragraph on `jen`.
- **Record:** nothing new to decide; 2026-12-23's decision in `.edda/decisions.md` already holds the shape.
