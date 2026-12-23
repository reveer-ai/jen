# Design

## Context

See [proposal.md](proposal.md) for why. The maintainer settled what the screens show over a prototype on 2026-12-23. What this builds on:

- **The live view** (`src/cli/view.ts`, `watch.ts`, `roots.ts`) is drawn in place at the bottom of the terminal by `Display`, from lines made by the pure `frame`. A `Watcher` keeps every root and running agent under it, from `GET /agents` each second, with each running agent's latest action from the latest 50 items of its conversation, then its stream after them. A stopped agent is neither read nor streamed, since a read starts a reader for it. `keys` turns raw input into the message line's next state and an action.
- **A root's conversation** is read backwards with `GET /agents/<id>/conversation?before=<seq>&limit=<n>`, at most 200 items a page, oldest first, each with its position. `src/cli/api.ts` doesn't pass `before` yet. For a stopped root the runtime starts a reader, which ends after 10 minutes unread.
- **A response's items are saved in one transaction** (`save` and `endTurn` in `src/agent/store.ts`), and the agent's loop saves a tool result or a delivered message before it calls the model again (`src/agent/loop.ts`). So in a conversation, one response is a run of assistant messages and tool calls, set apart from the next by another item, and a page read never holds part of a response saved after it. No test shows the first yet; task 1.2 adds one. On the stream, `synced` never comes between one step's items.
- **A message posted to a root** goes to its inbox, and the loop takes it into the conversation only at the top of its next pass, after the model call and tools under way (`src/agent/loop.ts`). For a root in the middle of a step, that can take as long as a command runs.
- **The reply rule** lives in `follow` (`src/cli/follow.ts`): a reply is the text of a whole response with no tool call, read once a `synced` or another item follows it.
- **A root's notice that it gave up** is never saved. It comes as an `error` event with `gaveUp` on every stream opened while the root stays given up.

## Goals / Non-Goals

**Goals:**
- The screens the prototype settled, drawn from the watcher's state by pure functions, as the inline view is.
- The terminal is given back exactly as it was, scrollback included, however the command ends.
- A root's whole conversation with the owner is within reach without reading all of it up front.

**Non-Goals:**
- Pages for sub-agents, or sub-agents' messages in a thread (proposal).
- Selecting and copying text in the view itself (proposal). The maintainer kept it out of scope on 2026-12-23, after finding that Shift held in the prototype selected nothing visibly.
- Rendering Markdown. Replies show as the model wrote them, wrapped.
- Any change to the runtime, the agent or what a model sees.

## What the user sees

`jen`, with `@home` working on a message and `@notes` idle:

```
 jen
───────────────────────────────────────────────────────────────────────────────
 · @archive

 ⠋ @home 8s  → run_command npm test
   ⠋ Check the tests 3s  → run_command npm test

    The build broke because `formatDate` moved to `src/time.ts` in 4f2c1e0,
    and two imports in `src/report/` still point at the old file. I fixed
    both, and `npm test` passes: 214 tests, none skipped.

 ○ @notes

    The 11 action items for week 50, by owner:

    - Dana: send the Q1 budget draft (Mon), review the vendor contract
      (Wed)
    - Sam: fix the staging deploy, move the standup to 9:30
    …

 › ▌@name and a message
───────────────────────────────────────────────────────────────────────────────
```

`@home`'s reply is dimmed, since the owner's newer message is waiting for its answer. ↑ and ↓ select a root, shown with its name in reverse; Enter opens it, as does a click on any of its lines.

`@home`'s page, opened from there or with `jen @home`:

```
 ‹ @home
───────────────────────────────────────────────────────────────────────────────

 you
   Why did the build break?

 @home
   The build broke because `formatDate` moved to `src/time.ts` in 4f2c1e0,
   and two imports in `src/report/` still point at the old file. I fixed
   both, and `npm test` passes: 214 tests, none skipped.

 you
   Push it.

 ⠋ @home 3s  → run_command git push

 › ▌Message @home
───────────────────────────────────────────────────────────────────────────────
```

When `@home` replies, its reply takes the place of its working line; if it's still working, the working lines come back below the reply, which says so after its name: `@home  still working, and may reply again`, dimmed. A turn that ends with no text, answering the owner's last message, shows as `answered with no text`, dimmed, and a root's notice that it gave up shows in red. Esc, or a click on `‹ @home`, goes back to the overview with `@home` selected.

A refusal shows under the divider, in yellow, until the next key, and `sending…` shows there, dimmed, while a message is being sent. Leaving gives the terminal back as it was, then writes the line naming the roots still working, as today.

## Decisions

### 1. Two displays: full screen for `jen` and `jen @<name>`, inline for a message

`jen` and `jen @<name>` run one full-screen view, which opens on the overview or on that root's page. Both watch every root, since Esc on a page goes to the overview. `jen @<name> <message>` keeps today's inline view of its root without a message line, and its `Display`. The two share the agents' lines (`row` and `block` in `view.ts`). Only the full-screen view has a message line, so only it uses `keys`; the inline view keeps `leaves`.

The full-screen view goes in a new `src/cli/screen.ts`: its layout as pure functions from state and terminal size to rows, its input as a pure function from a chunk of input and state to the next state and an action, and a display that draws rows on the alternate screen. `view.ts` keeps the agents' lines, `keys`, the inline `frame` and `Display`, and loses the message line from `frame`, which only `jen` and `jen @<name>` drew.

*Alternative rejected:* one display that draws inline or full screen by a flag. The two share nothing of how they draw: the inline one counts rows and rewraps after a narrowing, and the full-screen one addresses each row.

### 2. A root's thread: what it holds

A new `src/cli/thread.ts` turns a root's conversation, as it's read, into its thread: a list of entries, each the owner's message, a reply or a notice that the root gave up.

- **The owner's message:** a user message from `owner`, as saved. An ask from the root's UI is saved as the owner's message too, so it shows as one, its JSON included; the view gives it nothing of its own.
- **A reply:** the text of a response with no tool call, by the rule `follow` uses, which moves into `thread.ts` as a reader both share (`Responses`: items and `synced` in, each whole response out). A reply with no text shows only when the entry before it is the owner's message, as `answered with no text`. That entry can lie any number of items back, so a reply with no text at the start of what's read is held, as the leading run is (decision 3), until the entry before it is read. Turns that end with no text after something else, such as a sub-agent's message, aren't the root speaking to the owner, so they don't show.
- **A notice that it gave up:** each `gaveUp` error event, appended unless the thread's last entry is already that notice, since every stream opened while the root stays given up sends it again. It's kept in memory only, as the agent keeps it, so a view opened after the root resumed doesn't show it.
- **A message sent from this view:** shown at once, dimmed, as the owner's message, once the runtime accepts it, and replaced by the first owner message with the same text after the thread's last position when Enter was pressed, as `follow` finds its message after the point it started to post. That one may arrive on the stream before the runtime's answer to the post does, since the two come on separate connections, so it's looked for among what's already arrived as well as what arrives later. A root with no thread yet when Enter is pressed, a stopped one sent a message from the overview, has no position to match after, so its pending entry is matched by the last owner message with that text in its first read, or the first after it. Until then it's the thread's newest entry, so the overview dims the reply before it. Without it, a message sent to a root in the middle of a step would show nowhere until the loop took it in, with the message line already cleared.
- **Nothing else:** messages from sub-agents, jobs and the runtime, tool calls and results, and text in a response that also calls a tool, which reaches no one.

The last entry, when it's a reply, is marked as still working while the root's last `synced` says it's working.

*Alternative rejected:* keeping every reply with no text. A root woken by a sub-agent's message that ends its turn silently would fill its page with `answered with no text`.

### 3. Reading a thread

The watcher keeps a thread for each root it has read, beside its latest action, and reads it in pages of 200, the most the agent serves:

- **A running root's first read**, in the full-screen view, is the latest 200 items, in place of today's 50, so the same read gives its latest action and its thread. Its stream opens after them, as today. Sub-agents, and the inline view of `jen @<name> <message>`, which keeps no thread, keep the read of 50, for the latest action alone.
- **Earlier pages** are read with `before` set to the first position read, one at a time per root, when a screen needs more: the overview until the thread holds a reply that shows, or a notice, or the conversation's start, and a page while fewer than a screen of rows lie above what's shown. The conversation's start is reached when a page comes back with fewer items than asked.
- **A page boundary inside a response:** a read backwards can start partway through a response, missing whether its earlier items held a tool call. The leading run of assistant items is held back until the page before it is read, or the start is reached.
- **What's kept:** each item reduced to what the thread needs: its position and, for the owner's messages and assistant text, the text; for anything else, only what kind of item it is. Tool results, which can be whole files, aren't kept.
- **A stopped root's page** reads its latest page once, as it opens, through a reader. `jen` alone never reads a stopped root, so opening the overview starts no reader. A root that stops keeps its thread, and when it starts again its stream opens after the thread's last position, with no read.
- **A root that's deleted** while its page is open takes the view back to the overview.

The stream's items are added to the thread as they arrive, by the same reader, so a response on the stream is whole at the next `synced` or other item. A response at the end of a page read is already whole, since it was saved in one transaction.

*Alternatives rejected:* reading the whole conversation when a page opens, which for a root used for weeks means thousands of items, most of them tool output; and the overview showing nothing until a reply is in the latest page, which leaves a root that has worked through more than 200 items since its last reply with no reply at all.

### 4. The overview

A header, ` jen` in bold, and a divider. Then each root in name order, a blank line between them: the root's line and its running sub-agents' lines, as today, each one column in. Under a running root whose thread holds a reply or ends with a notice that it gave up, a blank line and the last of them, wrapped at four columns in (decision 6), with:

- a reply with no text shown as `answered with no text`, dimmed;
- the reply dimmed when the thread's last entry is the owner's message, since a newer message is waiting for its answer;
- `still working, and may reply again`, dimmed, on the line after it, when the reply is marked so;
- the notice in red in its place when the thread's last entry is one, whether or not a reply came before it.

An idle running root's line leaves off its latest action unless it came after the entry shown under it, by position: the watcher's `Action` gains the position of the item it came from, and one from an `error` event, which has none, counts as no newer, so a notice never shows twice: a reply or notice says it already, and an older action, such as `← you: …` above `answered with no text`, says less. A root woken since by a sub-agent's or job's message that ended its turn with no text keeps `← <sender>: …`, which is newer. A working root's line keeps it. A stopped root shows `·` and its dimmed name, with nothing under it, as today. Then the message line and the footer (decision 8).

The selected root's name is drawn in reverse. Nothing is selected until ↑ or ↓ is pressed; ↓ selects the first root and ↑ the last. Every row belonging to a root, its sub-agents' and its reply's included, opens that root when clicked. When the selection moves to a root not fully on screen, the overview scrolls to bring its first line into view.

### 5. A root's page

A header, `‹` dimmed and `@<name>` in bold, and a divider. Then each entry after a blank line: a line naming who wrote it, then its text wrapped at three columns in, so a long name doesn't push the text over.

| Entry | Label | Text |
|---|---|---|
| The owner's message | `you`, dimmed | as written |
| A reply | `@<name>`, bold, then `  still working, and may reply again` dimmed when marked | as written |
| A reply with no text | `@<name>`, bold | `answered with no text`, dimmed |
| A notice that it gave up | `@<name>`, bold | the notice, red |

While the root works, a blank line and its line and its running sub-agents' lines end the thread, with their latest actions, where the next reply will appear. A reply that arrives while the root keeps working goes above them, and they stay at the end until it stops. Then a blank line, and the message line and footer. A thread not yet read shows the blank space, and one with no entries shows only the working lines, if any.

### 6. Wrapping

Text is wrapped at spaces to the width left after its indent, keeping its own line breaks; a blank line in it stays blank. A word longer than the width is broken where it reaches it. A line that starts a list item, `-`, `*` or a number and `.`, continues under the item's text rather than its marker. Width is counted in code points, as the inline view counts it, so a line with wide characters may be clipped at its end by the terminal, with autowrap off.

### 7. Scrolling

Each screen's rows between its header and its footer scroll. The wheel moves three rows, PgUp and PgDn half the rows shown, and Home and End to the top and the bottom. On a page, ↑ and ↓ move one row; on the overview they move the selection. When rows lie above or below what's shown, the first or last row shown says so, dimmed: `↑ <n> more`, or `↓ <n> more`. On a page with earlier items still to read, the top says `↑ earlier messages` until they're read.

A page follows the end: at the bottom, it shows the latest rows as they arrive. Once scrolled up, it holds still: the position is kept as the entry at the top row and the row within it, so rows arriving below, the working lines changing height, earlier pages read above and a resize all leave the same text at the top. End, or scrolling back to the bottom, follows again, and so does sending a message. Home holds the page at the top instead, so the earlier pages it asks for show as they're read, back to the first message. A page that isn't at the bottom says at its last row `↓ <n> more, end goes to the latest`.

The overview starts at its top and keeps its scroll from the top, clamped as roots come and go.

### 8. The message line and footer

At the bottom of each screen: the message line, ` › ` then what's typed and the cursor, drawn in reverse, or with nothing typed the cursor and a dimmed placeholder, `@name and a message` on the overview and `Message @<name>` on a page. Under it a divider, and under that, only while there's one, the note in yellow, a refusal or Tab's list of matches as today's hint line shows them, or `sending…` dimmed. The rows of the screen above shrink by one while it shows. A line longer than the terminal shows its end, as today.

Typing, Tab's completion, a paste, Enter's checks and sending work as today's `keys` does, with the page as the one root shown. Switching screens clears the message line, since what's typed for the overview starts with a name a page doesn't want.

### 9. Input

stdin is in raw mode with bracketed paste and SGR mouse reporting (`\x1b[?1000h\x1b[?1006h`) on. Each chunk is read for the view's own sequences first, then the rest goes to `keys`, except inside a paste, where everything is text. The view's own:

| Input | Overview | Page |
|---|---|---|
| Wheel up, down | scroll 3 rows | scroll 3 rows |
| PgUp, PgDn | scroll half the rows shown | the same |
| Home, End | top, bottom | top and hold it, bottom and follow |
| ↑, ↓ | select the root before, after | scroll a row |
| Click | open the root whose row it is | back, on the header's first row |
| Enter, nothing typed | open the selected root | as `keys` does |
| Esc, nothing typed | leave | back to the overview |

Other mouse events, such as a release or a middle click, do nothing.

Mouse reporting floods stdin with sequences, and a read can end partway through one, which would read its `ESC` as Esc, leaving the view, and the rest as typed text. So an incomplete sequence at a chunk's end, `ESC [` and what follows up to its final byte, or `ESC O`, is held and read with the next chunk, as `keys` already holds a paste's marker. Whatever is held waits 50 ms: if the next chunk comes within that, the two are read together. Otherwise an `ESC` alone is Esc, and a sequence's start is a key such as Alt+[, which does nothing, followed by what was typed after it, so it can't swallow the keys after it. A paste's start split by more than that reads as typed text, as a terminal without bracketed paste sends it. Each key is read against the screen as the keys before it left it: switched, or the overview scrolled, which moves the root under a click. `keys` returns a new action for Esc on an empty line, `escape`, so the view decides what it does, and keeps `leave` for Ctrl-C and Ctrl-D on an empty line, which leave from either screen. The inline view without a message line keeps `leaves`. Several keys in one chunk, such as arrows held down, are each taken.

### 10. Drawing on the alternate screen

The display enters the alternate screen with `\x1b[?1049h` and turns off autowrap and the cursor, and turns on bracketed paste and mouse reporting, with the first frame. Each frame is written inside synchronized output, addressing each row with `\x1b[<row>;1H` and ending it with `\x1b[K`, and writes only the rows that changed since the last frame. A resize clears the screen and draws every row. Frames are drawn every 80 ms while an agent works, and otherwise on a change, a key or a resize, as today.

Every way out goes through one function, as today, which turns off mouse reporting and bracketed paste, turns autowrap and the cursor back on and leaves the alternate screen, in that order, then writes what's left to say on the screen the user had. Writing that line after the terminal is restored keeps a long line from being clipped, which writing it with autowrap still off did in the prototype.

### 11. The commands

`jen` and `jen @<name>` keep their checks: both need stdin and stderr to be terminals, `jen` with no roots says how to create one, and `jen @<name>` fails as today when no root has that name. Leaving writes `leaving`'s line for every root, since both now watch every root, with `Run jen to watch again.`. The usage becomes:

```
  jen                       watch your roots work, read their replies, and message them
  jen @<name>               open that root's conversation with you, and message it
```

The other lines don't change.

### 12. Tests

- `screen.test.ts`: both screens' rows from a fake tree and threads at a given size, each case of decisions 4, 5 and 8, wrapping (decision 6), scrolling and holding still (decision 7), and input (decision 9), a sequence and an `ESC` split across chunks included, each a pure function. When each screen asks for an earlier page: the overview until a reply that shows, a notice or the start, and not stopping at a reply with no text that doesn't show, a page while fewer than a screen of rows lie above, and neither once the start is reached. A page whose root is deleted going back to the overview. And through the whole view against the fake runtime: Home on the page of a root with more than 200 items shows its first message, and the overview shows the reply of a root whose last reply is more than 200 items back. The display's escape sequences for entering, two frames that differ in one row, a resize, and leaving, against a fake terminal, with the last line written after the screen is restored.
- `thread.test.ts`: the entries from a conversation and its stream, each case of decision 2, a message sent from the view included, and reading backwards: a held leading run, the start reached, and the same entries from one read as from the items in several pages. The shared reply rule keeps `follow.test.ts` passing unchanged. `loop.test.ts` gains the test that one response's items are set apart from the next by another item, which the thread's reading rests on.
- `watch.test.ts`, against `fake-runtime.ts`, which gains `before`: a root's first read of 200 and its thread, earlier pages read on demand, a stopped root's page read once and its stream opened after its thread when it starts, and the gave-up notice kept once across a reopened stream.
- `jen.live.test.ts`: `jen @live` on a pseudo-terminal enters the alternate screen, takes a message whose reply runs over several lines, shows every line of it on the page, goes back to the overview with Esc, and leaves with Esc, restoring the screen.

## Risks / Trade-offs

- **[Mouse reporting takes the terminal's own selection]** While the view is open, a drag selects text only with a key held to bypass mouse reporting, Shift in most terminals and Option or Fn in macOS ones, and some terminals offer none. In the maintainer's terminal on 2026-12-23, Shift held in the prototype showed no selection, perhaps because frames redrawn under it cleared it, which drawing only changed rows makes rarer but doesn't prevent. → Accepted for now: copying from the view may not work, and a reply can be copied from `jen @<name> <message>`'s output. The view's own selection, copied with OSC 52 on release, is kept as an idea in `.edda/ideas.md`.
- **[Terminals that turn the wheel into arrow keys]** Without mouse reporting, as in tmux with its `mouse` option off, many terminals send ↑ and ↓ on the alternate screen for the wheel. → On a page that scrolls, as wanted. On the overview it moves the selection, which is harmless.
- **[Overview rows go unread with many roots]** Every idle root's last reply shows in full, so a few long replies fill the overview. → It scrolls, and the maintainer chose full replies over cut ones in the prototype.
- **[What's read]** A root's first read is up to 200 items with every tool result, which the thread then drops, and the overview may read further pages for a root that has worked long since its last reply. → Read once per root per view, from the runtime on `127.0.0.1`. The inline view keeps its read of 50.
- **[Memory]** A thread keeps the text of every reply and owner message it has read, and the position and kind of every other item. → Far smaller than the conversation, and only what the user has scrolled to.
- **[Width counted in code points]** As in the inline view, a wide character may clip a line's end. → Each row is addressed, so nothing else on the screen moves.
