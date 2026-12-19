# Proposal

[JEN-48](https://linear.app/reveer/issue/JEN-48): show a root's replies in full in the live view.

## Why

On 2026-12-17 the maintainer talked with `@dev` through `jen @dev` and couldn't read any of its replies. The live view gives each agent one line, and a root's reply shows only as its latest action, flattened onto that line and cut at the terminal's width. Nothing else in the view shows the rest. Only `jen @<name> <message>` prints a reply in full, and someone working in the view never takes that path. When JEN-38's view was settled on 2026-12-12, "a root's reply kept above the view" was rejected *for now*, to keep the first view minimal (`.edda/decisions.md`). Now that the view is what people use to talk to their roots, it's needed.

## What Changes

- **The view keeps a transcript above itself, as ordinary output.** When a shown root sends the owner a reply, the view clears itself, writes the reply in full, and draws itself again underneath. The reply stays in the terminal like any printed line. A reply longer than the space above the view goes on into the terminal's scrollback, as any long output does, for the user to scroll up to. Whether every terminal lets them read it there while the view redraws is the check below. Nothing is cut, and the view doesn't page or scroll anything itself. The tree and the message line don't change, and each root's line still shows its latest action, its reply included.
- **A root's notice that it gave up goes in the transcript too, in full,** since it's the root telling the owner how to go on. `jen @<name> <message>` already prints it whole. The notice isn't saved in the conversation, and every stream opened while the root stays given up gets it, the stream a view reopens after a dropped connection included. So a view writes it once, and each view opened in that time writes it again. On the root's line it stays `!` and cut, as now.
- **The owner's messages to a shown root go in the transcript too,** so it reads as a conversation, and with several roots it shows which reply answers what. Each message is written when the root's conversation saves it, wherever it was sent from: this view, another terminal, `jen @<name> <message>`, or the root's UI. An ask from a UI is saved as the owner's message `Asked from your UI, version N:` and the ask's JSON, so its entry names the UI as where it came from and shows the ask as saved. The root's text reply to it shows only here, since a UI never shows the conversation. This replaces the requirement that nothing is printed above the view.
- **Each entry is a line naming who wrote it, then the text as written,** wrapped by the terminal. A reply sent while the root is still working says so, since more may follow. A reply with no text says that the root answered with no text, as `jen @<name> <message>` does. What the user sees, with `@home` working on a second message:

  ```
  you → @home
  Why did the build break?

  @home
  The build broke because `formatDate` moved to `src/time.ts` in 4f2c1e0, and
  two imports in `src/report/` still point at the old file. I fixed both, and
  `npm test` passes: 214 tests, none skipped.

  you → @home
  Push it.

  ⠋ @home 3s  → run_command git push

  › ▌Message @home

  esc leave
  ```

- **Whenever the view starts reading a root, it first writes what that root's transcript gained since a view last showed it:** as the view opens, in the order of the roots' lines, and when a stopped root starts while the view is open, as a message from the view starts it. jen remembers, per root, how far into its conversation a view has shown it. That covers every reply sent while no view was reading the root: one that arrived after the user left the view while the root kept working, one to a message sent from another terminal or a UI, and one sent before a root was stopped, once it starts again or is opened with `jen @<name>`. With nothing remembered, as the first time a root is viewed, it writes the root's latest exchange: the owner's last message to it and every reply since. What a view has shown isn't written again by the next one, so reopening `jen` to look at the agents prints nothing new, and neither does opening `jen @home` beside an open `jen`. A reply that `jen @<name> <message>` printed isn't counted as shown, since a script may have taken it, so the next view writes it. A root used through its UI writes that UI's asks and the root's text replies to them the next time a view opens, since the UI never shows those replies.
- **jen remembers what was shown in its settings volume,** beside the settings, by root, since all of jen lives in Docker (`.edda/decisions.md`, "All of jen lives in Docker, settings included"). That's once per install of jen, which may be reached from more than one computer through a shared Docker engine. Writing the volume takes a short-lived container, so a view saves the position in the background as entries show, one write at a time, never holding up the view, and each write keeps the furthest position for each root, whatever another view saved. Closing the terminal ends a view without warning, so only a write still under way is lost, and the next view writes that entry again. `jen uninstall` already deletes the volume.
- **`jen @<name>` reads its root's transcript even when the root is stopped; `jen` reads only running roots'.** Reading a stopped root's conversation starts a reader for it, a container that serves only reads, started one at a time with the runtime's other operations on the tree, and that ends after 10 idle minutes. The agent list doesn't say whether a stopped root's conversation grew since a view showed it, so `jen` would have to start a reader for every stopped root each time it opens: after `jen stop all`, just looking at the agents would start one container per root, and a message sent from the view would wait behind them. JEN-38 kept the view from reading stopped agents for the same reason. A stopped root's line in `jen` still shows nothing, and `jen @<name>` shows what it said before it stopped.
- **Leaving the view leaves the transcript where it is,** in the terminal above the line that says which roots are still working. The view clears only itself.
- **Only roots' conversations with the owner go in the transcript.** A sub-agent's messages go to its parent, not the owner, and still show only as latest actions on the lines of the sub-agent and its parent.
- **`jen @<name> <message>` doesn't change.** It still clears its view and prints the one reply to stdout.

*Alternatives, each rejected:*
- *A block under the root's line holding the reply.* A reply longer than the terminal would need scrolling the view does itself, it crowds the tree, and it's gone once the user leaves.
- *A key that opens the reply in a pager or on a screen of its own.* Every reply would take an extra step, and JEN-38 kept the view off a screen of its own so that the terminal's scrollback stays as it was.
- *Wrapping the root's line over a few rows.* It still cuts a long reply, only later.
- *Printing the replies when the user leaves.* The user couldn't read a reply while watching, which is the point of the view.
- *Replies only, without the owner's messages.* With several roots, or a message sent from another terminal, a reply would answer a question the transcript doesn't show.
- *Sub-agents' messages in the transcript.* Delegation traffic would bury the replies the owner is waiting for. The owner doesn't talk to sub-agents.
- *Writing each root's latest exchange every time the view opens, with nothing remembered.* Reopening `jen @home` would print the same exchange under the copy already there, and `jen` would print one for every root each time it's opened just to look. It would also miss a reply when a later exchange followed it before any view showed it, such as a message sent from the view, then another from a UI.
- *Remembering what was shown in the runtime or the agent.* It would add state and a route to the runtime's API for what only the command uses, and the settings volume is the command's own.
- *Remembering it in a file on the user's computer, such as under `~/.jen/`.* It could be written as each reply shows, with no container. But it would be the first of jen's files outside Docker on Linux, against the maintainer's decision that all of jen lives there, which rejected a file in `~/.config/jen/` for the settings.
- *Writing the settings volume once, as the view closes.* Closing the terminal, a usual way out of a view left open, exits before a container could run, so the next view would write everything again. A view opened beside another would also write what the other had already shown.
- *`jen` reading stopped roots too.* Every opening would start a reader for each stopped root, as above.

*What the design must check:* that a user can read a long reply in the scrollback while the view redraws under it. While an agent works the view redraws every 80 ms, and a terminal set to jump to the bottom on output, as xterm is by default, would pull the reader down each time. The design checks this in tmux and in the terminals the maintainer uses, and says what the view does where it fails.

## Capabilities

### New Capabilities

None.

### Modified Capabilities

- `jen-command`: the view keeps a transcript of each shown root's conversation with the owner above itself, starting with what no view has shown. "Messages are typed in the view" drops "Nothing SHALL be printed above the view", and "Leaving the view stops nothing" keeps the transcript when the view clears.

## Impact

- **Code:** `src/cli/` only. `view.ts`: the display writes entries above the view and redraws it, with autowrap on while it writes them. `watch.ts`: whenever it starts reading a root, reads its transcript since what was shown, then reads entries from the stream. `settings.ts`: keeps what was shown in the settings volume, merging each write, and `jen config` doesn't show it. `follow.ts`: the rule for what counts as a reply (a whole model response with no tool call, read after a `synced`) moves out of it so both paths share it. `api.ts`: reading the conversation gains `before`, since what's unshown can lie further back than one page, and the agent already serves pages before a position. The owner can already read any agent's conversation and stream, so nothing changes in the runtime's API. No model sees any of it, and no tool or instruction changes, so no evaluation is needed. The pull request says so.
- **Tests:** unit tests beside the code, for the transcript's entries, the display's writing above the view, and what opening writes: with nothing remembered, after an earlier view, with several views at once, and from the states a user leaves behind, such as settings from before this change, a view ended with a write under way, and a deleted root. The command's live check (`src/cli/jen.live.test.ts`) already sends a message through `jen @<name>` on a pseudo-terminal, asking for a one-word reply. It gains a message whose reply runs over several lines, and checks that the whole reply shows there.
- **Docs:** `docs/architecture.html`, which describes how the view draws, and `README.md`'s paragraph on `jen`.
- **Record:** `.edda/decisions.md`, where this supersedes in part 2026-12-12's "Each agent's line shows only its latest action, for now".
