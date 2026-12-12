# Design

## Context

See [proposal.md](proposal.md) for why. The maintainer settled what the view shows over a prototype, on 2026-12-11 and 12. What this builds on:

- **The owner's `GET /agents` lists every agent** with its `id`, `parent`, `name` and `state`, and nothing pushes changes to that list. `POST /agents/<id>/messages` starts a stopped agent before delivering to it.
- **Each agent's `/events` stream** replays every saved item after `Last-Event-ID`, then sends `synced` with `working`, then each later step's items and a `synced`, plus `error` events, with `gaveUp` on a root's notice that it stopped trying. The owner may open any agent's stream. Items carry no time.
- **`GET /agents/<id>/conversation?limit=<n>`** answers the latest `n` items with their positions, the same positions the stream uses as event IDs. For a stopped agent the runtime starts a reader to answer it.
- **`follow` in `src/cli/follow.ts`** sends a message, finds the reply on the root's stream, and writes a progress line to stderr for each tool call, message from a sub-agent or job, and error. Ctrl-C reaches it as `SIGINT`, through the `interrupt` signal `start` in `src/cli/main.ts` makes.
- **`jen`'s own output** gets a blank line before it and another as the command exits, when stderr is a terminal (the `jen-command` spec).
- **A new image stops every agent on the old one** at the next command, so every running agent runs the agent image of the `jen` that's running.

## Goals / Non-Goals

**Goals:**
- One mechanism that watches a tree of agents, used by `jen`, `jen @<name>` and `jen @<name> <message>` alike.
- The view never corrupts the terminal: it redraws exactly over itself, and leaves the terminal as it found it however the command ends.

**Non-Goals:**
- Any change to what a model sees or how an agent acts. The one change under `src/agent/` is a field on `synced` that no model reads.
- An agent's history, or its replies kept anywhere but its own line (proposal, alternatives).

## What the user sees

`jen`, with @home working on a message:

```
· @archive

⠋ @home 8s  → wait
  ○ 6581f5a12f0d  formatDate takes 1.2µs a call; 80% of it is Intl.DateTimeFormat's constructor.
  ⠋ a593fa7fa6ab 6s  ! the model's provider answered 529 Overloaded. Retrying in 4s.

○ @notes  This week's summary is in summary/week-50.md: 7 decisions and 11 action items, each…

› ▌@name and a message

esc leave
```

The usage, with the first two lines new and `jen new` moved to the roots it manages:

```
  jen                       watch every root and its sub-agents work, and message them
  jen @<name>               watch that root and its sub-agents work, and message it
  jen @<name> <message>     send <message> to that root, show its progress and print its reply
  jen @<name> open          open that root's UI in the browser

  jen new <name>            create a root agent named <name>
  jen list                  list the roots and whether each is running
  jen stop @<name>          stop that root and everything under it
  jen stop all              stop every agent and the runtime, and on a Mac jen's machine
  jen delete @<name>        delete that root and everything under it, with their conversations and files

  jen config                show jen's settings
  …
```

While a message is typed, the last line is `enter send  esc clear`, and after a refusal it's the reason, until the next key. `jen @home` is the same with @home alone and `Message @home` as the empty line's placeholder. `jen @home <message>` shows @home's block, a blank line and `q leave`, or `ctrl-c leave` when stdin isn't a terminal, since only Ctrl-C reaches it then. Leaving `jen` while a root works says, in place of the view, `@home is still working. Run jen to watch again.`; `jen @home` says `Run jen @home`.

## Decisions

### 1. One watcher keeps the tree, and the views draw it

A new `src/cli/watch.ts` keeps the state of the agents in the roots it's given: each one's parent, name, state, whether it's working and since when, and its latest action. It reads `GET /agents` when it starts and once a second after, and it keeps a stream open on each running agent it shows. A new `src/cli/view.ts` turns that state into lines and draws them, and handles the keys. `jen` and `jen @<name>` run a watcher and the view with its message line. `jen @<name> <message>` runs `follow` as today, and a watcher and the view without a message line in place of its progress lines. `follow` keeps its own stream to find the reply, so the watcher and the reply's rules never mix. A root without a name, which only a runtime from before names can hold, is left out, as everywhere `jen` lists roots.

*Alternative rejected:* building the tree from the streams alone, adding a sub-agent when its parent's `spawn_agent` returns. A sub-agent started or stopped by anyone else, or already running when the view opens, would be missed, so the list would still be needed.

### 2. An agent's latest action comes from a page of its conversation, then its stream

When the watcher opens an agent, it reads `GET /agents/<id>/conversation?limit=50` and takes the newest item that shows (decision 3) as the agent's latest action. It then opens the stream with `Last-Event-ID` set to the page's last position, so the stream sends only what's saved after, then `synced` with `working`. A stream that ends is reopened after the last position it sent, as `follow` does, unless the list says the agent stopped or is gone. Stopped agents get neither a read nor a stream: their lines show no action, and a read would start a reader.

*Alternative rejected:* opening the stream from the start and keeping the last item of its history. It sends the whole conversation, every command's output included, for each agent, each time the view opens.

### 3. What shows as an action

| Item or event | Line |
|---|---|
| `tool_call` | `→ <name> <input in a few words>` |
| user message | `← <sender>: <text>`: `you` for the owner, `@<name>` for a root, the parent's label for an empty sender, a sub-agent's or job's ID as it is |
| assistant message | its text, dimmed |
| `error` | `! <message>`, yellow, or red when `gaveUp` |

A tool result and a message from the runtime don't show: they say nothing the call or its reply doesn't. A tool call's input is summarized by tool: the grant's words for `spawn_agent`, `<to> <text>` for `message_sub_agent`, the command for `run_command`, the path for the file tools, and `follow`'s `summary` for the rest. `follow`'s progress lines without a terminal keep today's `summary` for every tool, so scripts reading them see no change. Text is flattened to one line and cut at the terminal's width.

### 4. The agent says how long it has been working

Items carry no time, so the view can't tell when an agent that was already working began. The agent notes the time each time it starts working, and `synced` gains `"workingFor": <ms>` while `working` is true. The watcher sets the agent's start to the time it received that minus `workingFor`, so the agent's clock and the user's never need to agree, which on a Mac they may not. A later `synced` moves the start only by a second or more, so delivery's jitter doesn't make the time tick back. The runtime relays the stream as it is.

*Alternative rejected:* counting from when the view first saw the agent working. An agent already working when the view opens would show a time too short, with nothing to say so.

### 5. Drawing in place

The view writes to stderr only. Each frame moves the cursor back to the view's first line, clears to the end of the screen and writes every line, inside synchronized output (`\x1b[?2026h`…`l`) so a terminal that supports it never shows half a frame. Autowrap is off while the view is open, so a line that's wider than counted, such as one with wide characters, is clipped rather than wrapped onto a line the next frame doesn't know about. The cursor is hidden, and the message line draws its own. A frame is drawn every 80 ms while an agent works, for the spinner and times, and otherwise only on a change or a resize. A tree taller than the terminal, less the view's other lines and one to spare, is cut to `… <n> more lines. Make the terminal taller to see them.`. A terminal too short for even that loses the view's blank lines, then the tree's last lines. A row is spared in any terminal of two rows or more, so the view doesn't start on its top row: clearing from there makes tmux save the screen to its scrollback, every frame. For the same reason, when the terminal gets shorter than the last frame, the next starts a row down, since that frame's move up stopped at the top row.

Every way out, leaving, a reply, an error or a signal, including a `SIGINT` sent from outside while raw mode takes Ctrl-C as a key, goes through one function that clears the view, writes what's left to say, and restores autowrap, the cursor, bracketed paste and the terminal's mode, so the command's closing blank line follows as for any command. On an exit the view's own listener runs first, since that line would move the cursor off the view.

### 6. The message line

stdin is put in raw mode with bracketed paste on. Enter sends, Backspace deletes, Ctrl-U clears, Tab completes `@<name>` at the start of the line, Esc clears or leaves, and Ctrl-C and Ctrl-D on an empty line leave. A paste is taken whole, its newlines as spaces, so a pasted paragraph is one message. Other escape sequences, such as arrows, do nothing. With every root shown, the line must start with `@<name>` of a root followed by text, and with one root shown, all of it goes to that root. A message is sent with `POST /agents/<id>/messages`, which starts a stopped root, and the line clears only once the runtime accepts it. Until then the hint says it's sending, and Enter does nothing, so a slow start doesn't send it twice. A paste's markers split between two reads are read whole from both, except an Esc alone at the end of a read outside a paste, which is the key. A key's sequence comes in one write, so any other sequence cut off at a read's end, such as Alt+[, is dropped. A refusal, or a runtime that doesn't answer, shows on the hint line and keeps the text.

### 7. Which command uses which output

`jen` and `jen @<name>` need stdin and stderr to be terminals. Without them they print the usage and exit 2, which is what both do today. They exit 0 when left.

`jen @<name> <message>` draws the view when stderr is a terminal and it's the terminal's foreground job, and otherwise writes today's progress lines. A background job that puts the terminal in raw mode is stopped by it, and one that draws would draw over the shell, so `jen @home … &` runs as it does today. The foreground job is read from `/proc/self/stat` on Linux and `ps` on macOS. `jen &` and `jen @<name> &` are stopped by the terminal as any program that reads keys is, and `fg` brings the view back. q and Esc leave only when stdin is a terminal; Ctrl-C always does, as a key in raw mode or as `SIGINT` otherwise. Leaving aborts `follow`'s `interrupt`, so it ends as Ctrl-C does today: exit 130, saying the root is still working and to run `jen @<name> open`. When the reply comes, the view clears and the reply goes to stdout, followed by `follow`'s line on stderr if the root is still working.

### 8. Tests

- `view.ts` is split into pure functions, from state and terminal size to lines, and from a key and the line's state to the next state and an action. Unit tests cover the layout (each kind of line, indentation, blank lines, dimmed names of stopped roots, cutting at width and height) and the keys (completion, refusals, a paste, leaving).
- `watch.ts` is tested against `fake-runtime.ts`, which gains the conversation route and `workingFor`: an agent's latest action from its page, a sub-agent appearing and stopping, a stream that ends and reopens without repeating an item, and no read of a stopped agent.
- The agent's `workingFor` is tested in `src/agent/server.test.ts`, beside `synced`'s other tests.
- The command's live check runs `jen @home <message>` with stderr on a pseudo-terminal, made with `script`, and finds the view's line for the root's tool call there and the reply on stdout. It opens `jen @home` the same way, sends a message through its line, leaves, and finds the message in the root's conversation.

## Risks / Trade-offs

- **[A stream per running agent]** With the runtime's limit of 10 agents, the view holds at most 10 streams and polls one list a second, all on `127.0.0.1`. → Acceptable. A runtime started with a higher `JEN_MAX_AGENTS` gets more streams, one per agent it runs.
- **[Terminals that reflow on resize]** Most terminals rewrap lines already drawn when the window narrows, so a frame takes more rows than it drew, and the next frame would leave a fragment above the view, as a check in tmux showed. → After a narrowing, the display counts each line of the last frame at the rows it takes at the new width. A terminal that clips instead of rewrapping loses as many lines above the view.
- **[Width counted in code points]** A wide character, such as CJK or most emoji, takes two columns, so a line holding one may be clipped a few characters early by the terminal. → Autowrap is off, so the frame stays intact, and only that line's end is lost.
- **[Pseudo-terminals in the live check]** `script` takes different arguments on Linux and macOS. → The check picks them by platform.
- **[An agent that crashes and restarts]** Its working time starts again from the restart. → Acceptable: its work did too.
