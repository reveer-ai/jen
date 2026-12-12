# Tasks

## 1. The agent's working time

- [x] 1.1 Have the agent note when it starts working, and add `"workingFor": <ms>` to `synced` while `working` is true (decision 4): in `src/agent/server.ts`, with the start kept where `working` changes, so it's right whether or not a stream was open then. Verify with `src/agent/server.test.ts`: a stream opened on an agent that has worked for a known time gets `workingFor` near it, a `synced` with `working` false has none, and the existing `synced` tests pass unchanged. Verify also that `GET /conversation`'s positions match the stream's event IDs for the same items, which decision 2 rests on.

## 2. The watcher

- [x] 2.1 Extend `src/cli/fake-runtime.ts` with `GET /agents/<id>/conversation?limit=` and `workingFor` on `synced`, saying beside it what the real agent does that it doesn't. Parse `workingFor` in `src/cli/api.ts`'s `toEvent`, and add `Api.conversation`. Verify with `api.test.ts`.
- [x] 2.2 Write `src/cli/watch.ts` (decisions 1 to 3): the roots it's given and the running agents under them, from `GET /agents` at start and each second; for each running agent shown, its latest action from a page of its conversation, then its stream after the page, reopened after its last position when it ends; working and its start from `synced`; errors as actions. Summarize tool calls by tool there, falling back to `follow`'s `summary`, and leave `follow`'s own lines as they are. Verify with `watch.test.ts` against the fake runtime: a latest action from history, a tool result and a runtime message passed over, a sub-agent appearing within a poll and leaving when stopped, a stream cut and reopened without repeating an item, no conversation read or stream for a stopped agent, and a sender's label for the owner, a root, an empty sender and a job.

## 3. The view

- [x] 3.1 Write `src/cli/view.ts`'s layout as pure functions (decisions 3 and 5): the watcher's state, the message line's state and the terminal's size in, lines out. Verify with `view.test.ts`: each kind of action and its color, indentation by depth, a blank line between roots, the symbols, a stopped root dimmed with nothing under it, the working time only while working, cutting at the width with `…`, and cutting at the height with the count of lines left out.
- [x] 3.2 Write the message line's keys as a pure function from a key and the line's state to the next state and an action (decision 6): typing, Backspace, Ctrl-U, Tab's completion and its list of matches, a bracketed paste with newlines, arrows ignored, Enter's checks with every root shown and with one, Esc clearing or leaving, Ctrl-C and Ctrl-D leaving. Verify with `view.test.ts`, one test per refusal's wording.
- [x] 3.3 Draw in place on stderr (decision 5): synchronized frames from the view's first line, autowrap off, cursor hidden, a frame every 80 ms while an agent works and otherwise on a change or resize, and one exit path that clears the view, writes its last line and restores the terminal. Send a message with `Api.post` and keep the text on a refusal. Verify with a unit test of the escape sequences written for two frames and an exit, against a fake terminal, and by hand in a terminal on Linux, recorded in the pull request. The Mac's half is the follow-up below.

## 4. The commands

- [x] 4.1 Parse `jen` and `jen @<name>` in `src/cli/main.ts`, running the view when stdin and stderr are terminals and printing the usage with exit 2 otherwise; say how to create a root when there are none; leave with exit 0 and the line naming roots still working. Rewrite `USAGE` as the design shows. Verify with `main.test.ts`: the parse of each form, the usage's whole text, no terminal, no roots, and an unknown `@<name>`.
- [x] 4.2 Show the view in `jen @<name> <message>` when stderr is a terminal (decision 7): `follow` gets a progress sink, today's lines or the watcher and view of the root, and q, Esc and Ctrl-C abort its `interrupt`. The view clears before the reply and before every line `follow` ends with. Verify with `follow.test.ts`: no progress lines with the view, a reply written after the view clears, q giving exit 130 and today's line, and today's lines without a terminal.
- [x] 4.3 Extend `src/cli/jen.live.test.ts` (decision 8): run `jen @home <message>` with stderr on a pseudo-terminal through `script`, finding the view's line for a tool call and the reply on stdout, and open `jen @home` the same way, send a message through its line and leave, finding the message in the root's conversation. Verify by running `npm run test:live -- src/cli/jen.live.test.ts` on Linux, recorded in the pull request. The Mac's half is the follow-up below.

## 5. Docs and record

- [x] 5.1 Update `README.md`: `jen` and `jen @<name>` to watch and message roots, beside `jen @<name> <message>`, which keeps the zsh `noglob` tip. Update any view in `docs/` that quotes the commands or `follow`'s progress lines. Verify by reading each against the specs.
- [x] 5.2 Record in `edda/decisions.md` the decisions the maintainer made over the prototype, each with why: the inline view, the latest action only, symbols alone, messages to roots only by `@<name>`, `jen @<name> <message>` ending with the reply, and the view on stderr. Update `edda/environment.md` where it describes the commands or `synced`. Verify with `grep -n "synced\|jen @<name>" edda/environment.md` finding nothing stale.

## Workflow follow-up

- After the release that holds this, the maintainer runs `jen` in their own terminal on a Mac while a root works with sub-agents, and checks it draws as the prototype did, including after narrowing the window, and runs `npm run test:live -- src/cli/jen.live.test.ts` there, which drives `script` with macOS's arguments and `ps` for the foreground check. Neither ran before the merge.
