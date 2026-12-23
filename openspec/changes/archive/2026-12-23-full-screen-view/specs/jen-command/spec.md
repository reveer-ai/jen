## MODIFIED Requirements

### Requirement: jen shows the roots and their sub-agents working, live
`jen` with no arguments, when stdin and stderr are terminals, SHALL open a view of every root and the running agents under it on stderr, on the terminal's alternate screen, redrawn in place as they change. It SHALL open on the overview. `jen @<name>` SHALL open the same view on that root's page, and SHALL fail as a message does when no root has that name. With no roots, `jen` SHALL say how to create one instead. Without a terminal on stdin or stderr, both SHALL print the usage and exit 2.

#### Scenario: Every root
- **WHEN** the user runs `jen` in a terminal with roots `@home` and `@notes`
- **THEN** the overview shows a line for each, `@home` above `@notes`, each with its running sub-agents indented under it

#### Scenario: One root
- **WHEN** the user runs `jen @home`
- **THEN** the view opens on `@home`'s page

#### Scenario: No roots yet
- **WHEN** the user runs `jen` before creating a root
- **THEN** it says to create one with `jen new <name>`, and exits 0

#### Scenario: Piped
- **WHEN** the user runs `jen` with stderr redirected to a file
- **THEN** it prints the usage and exits 2

#### Scenario: A sub-agent starts
- **WHEN** `@home` creates a sub-agent while the view is open
- **THEN** a line for the sub-agent appears under `@home` within a few seconds

### Requirement: Leaving the view stops nothing
Esc on the overview with an empty message line, or Ctrl-C on either screen, SHALL leave the view opened by `jen` or `jen @<name>`, and exit 0. Leaving SHALL stop nothing, SHALL give the terminal back as it was before the view opened, its screen and scrollback included, and SHALL then write a line naming each root that's still working and the command to watch it again. The view SHALL leave the terminal's mode, cursor, wrapping, paste and mouse reporting as it found them, however the command ends.

#### Scenario: Leaving while a root works
- **WHEN** the user leaves `jen` while `@home` works
- **THEN** the terminal shows what it showed before `jen` opened, then a line saying `@home` is still working and to run `jen` to watch again, `@home` keeps working, and it exits 0

#### Scenario: Esc with a message typed
- **WHEN** the user presses Esc with text on the message line
- **THEN** the line is cleared and the view stays open

#### Scenario: Esc on a page
- **WHEN** the user presses Esc on `@home`'s page with nothing typed
- **THEN** the view shows the overview, with `@home` selected, and stays open

#### Scenario: Killed
- **WHEN** the command is ended by `SIGTERM` while the view is open
- **THEN** the terminal is off the alternate screen, with mouse reporting off and the cursor shown

### Requirement: Each agent's line ends with its latest action
A running agent's line SHALL end with its latest action, from before the view opened if it has none since: a tool call as `→`, its name and its input in a few words; a message it received as `←`, its sender and its text, the owner shown as `you` and a sender with a name by its name; its own text, dimmed; or an error as `!` and its message, yellow, or red for a root's notice that it gave up. Tool results and messages from the runtime SHALL NOT show. On the overview, an idle root's line SHALL end at its name unless its latest action came after the reply or notice shown under it.

#### Scenario: A tool call
- **WHEN** `@home` runs `npm test` while the view is open
- **THEN** `@home`'s line ends with `→ run_command npm test`

#### Scenario: A sub-agent's reply
- **WHEN** a sub-agent of `@home` replies to it and `@home` goes on working
- **THEN** the sub-agent's line shows `○` and its reply dimmed, and `@home`'s line shows `←`, the sub-agent's name and the reply, until `@home`'s next action

#### Scenario: A failed model call
- **WHEN** a sub-agent's model call fails and it retries
- **THEN** its line shows `!` and the error in yellow until its next action

#### Scenario: An idle root on the overview
- **WHEN** `@notes` is idle after replying
- **THEN** its line on the overview is `○ @notes`, with its reply under it

#### Scenario: An idle root woken by a sub-agent
- **WHEN** `@notes` replied, then a sub-agent's message woke it and it ended its turn with no text
- **THEN** its line on the overview ends with `←`, the sub-agent's name and its message, with the reply under it

### Requirement: The view fits the terminal
Each line of the view SHALL be cut to the terminal's width, ending in `…` when cut, except the text of messages, replies and notices, which SHALL be wrapped. In `jen @<name> <message>`'s view, a tree taller than the terminal SHALL end with a line saying how many lines don't fit. The full-screen view SHALL keep its header at the top and its message line at the bottom, and scroll what's between when it doesn't fit.

#### Scenario: A short terminal
- **WHEN** `jen @home <message>`'s view has more lines than the terminal has rows
- **THEN** the view fits the terminal, its last tree line saying how many lines are left out

#### Scenario: A long reply
- **WHEN** a reply is wider and longer than the terminal, on `@home`'s page
- **THEN** every word of it shows, wrapped, as the user scrolls, with the header and the message line in place

### Requirement: Messages are typed in the view
Both screens of the view SHALL end with a line that takes a message, with a divider under it. On the overview, the message SHALL start with `@<name>` of a root, which Tab SHALL complete; on a root's page, the whole line SHALL go to that root. Enter SHALL send it as the owner, starting the root if it's stopped, and clear the line once the runtime accepts it. A paste SHALL be taken whole, its newlines as spaces. Switching screens SHALL clear the line.

#### Scenario: Sending to a root
- **WHEN** the user types `@home fix the tests` on the overview and presses Enter
- **THEN** `@home`'s conversation holds the message from the owner, and `@home`'s line shows `← you: fix the tests`

#### Scenario: One root shown
- **WHEN** the user types `fix the tests` on `@home`'s page and presses Enter
- **THEN** `@home`'s conversation holds the message, and the page shows it under `you`

#### Scenario: A stopped root
- **WHEN** the user sends a message to a stopped root from the view
- **THEN** the root starts and its line shows it working on the message

#### Scenario: Completing a name
- **WHEN** the user types `@ho` on the overview and presses Tab, with roots `@home` and `@notes`
- **THEN** the line reads `@home` and a space

### Requirement: A message that names no root isn't sent
On the overview, a message that doesn't start with `@<name>`, names no root, or has no text after the name SHALL NOT be sent. The text SHALL stay, and the line under the divider SHALL say why until the next key. A message the runtime refuses SHALL be kept the same way, with the runtime's reason.

#### Scenario: No root named
- **WHEN** the user types `fix the tests` on the overview and presses Enter
- **THEN** nothing is sent, the text stays, and the line under the divider says to start with a root's `@<name>`

#### Scenario: An unknown root
- **WHEN** the user types `@work hi` and no root has that name
- **THEN** nothing is sent, and the line under the divider names the roots there are

### Requirement: Each agent's line shows its state, name and working time
The view SHALL show each agent as one line, indented two spaces for each level under its root. On the overview, a blank line SHALL come between roots, after any reply under a root. The line SHALL start with a cyan spinner while the agent works, `○` while it's idle and `·` while it's stopped, then its name: `@<name>` for a root, dimmed when it's stopped, and for a sub-agent its name as given, or its ID when it has none. When a sub-agent runs on a model other than its root's, that model, without its provider, SHALL follow the name, dimmed. While the agent works, how long it has been working SHALL follow, dimmed. A stopped root SHALL show nothing under it, and stopped sub-agents SHALL NOT show.

#### Scenario: Opening on an agent already working
- **WHEN** the user opens `jen` while `@home` has been working for a minute
- **THEN** `@home`'s line shows a spinner and says it has been working for about a minute

#### Scenario: A stopped root
- **WHEN** `@archive` is stopped
- **THEN** its line is `·` and its name dimmed, with nothing after it or under it

#### Scenario: A named sub-agent on another model
- **WHEN** `@home`, on `openai/gpt-6-luna`, has a sub-agent named `Release 2.3` on `openai/gpt-6.2-sol`
- **THEN** the sub-agent's line shows `Release 2.3`, with no `@`, then `gpt-6.2-sol` dimmed

#### Scenario: A sub-agent from before names
- **WHEN** a sub-agent has no name
- **THEN** its line shows its ID

### Requirement: The command is checked against a real runtime
A live check SHALL install the packed package globally into a temporary npm prefix and run that `jen` against a real engine and a real model, under a runtime name and image tags of its own: on macOS, a machine of its own; on Linux, real Docker. It SHALL create a root, get a reply, see a tool call's progress line, get a reply with stderr on a pseudo-terminal and see the view's line for a tool call there, open `jen @<name>` on a pseudo-terminal, find it on the alternate screen, send a message through its line and read every line of a reply over several lines on the root's page, go back to the overview with Esc and leave with Esc, finding the screen restored, open the UI without a browser and fetch its page, list, stop the root, stop everything and uninstall, finding nothing of its runtime left and the package gone from the prefix, and remove whatever it started even when it fails. It SHALL skip without model credentials, as the other live checks do.

#### Scenario: Without credentials
- **WHEN** the live checks run without `JEN_LIVE_API_KEY`
- **THEN** the command's check is skipped

#### Scenario: The installed command
- **WHEN** the live check runs with credentials
- **THEN** every command it runs as a process is the packed package's `jen`, not the checkout's source

#### Scenario: On a Mac
- **WHEN** the live check runs on an Apple silicon Mac with credentials
- **THEN** its root runs in a machine of the check's own, which is gone once it ends

## ADDED Requirements

### Requirement: The overview shows each root's last reply in full
On the overview, under each running root whose conversation holds a reply to the owner, the view SHALL show its last reply in full, wrapped, or that it answered with no text. The reply SHALL be dimmed while a newer message from the owner waits for an answer, and followed by a line saying the root is still working and may reply again when it is. When the root's last word is a notice that it gave up, the notice SHALL show in its place, in red, whether or not the root replied before.

#### Scenario: An idle root
- **WHEN** `@notes` replied with a list of eleven items and is idle
- **THEN** the overview shows every item under `@notes`

#### Scenario: A newer message
- **WHEN** the owner sends `@home` a message while the overview shows its last reply
- **THEN** that reply is dimmed until `@home` replies, and then replaced by the new reply

#### Scenario: Giving up before any reply
- **WHEN** `@home` gives up on the first message it was sent
- **THEN** the overview shows its notice under it, in red

#### Scenario: A reply while work runs
- **WHEN** `@home` replies while a sub-agent it started is still working
- **THEN** the overview shows the reply under `@home`, then that it's still working and may reply again

### Requirement: A root's page shows its conversation with the owner
A root's page SHALL show every message the owner sent the root, from anywhere, and every reply the root sent the owner, oldest first, each under a line naming who wrote it: `you` or the root's `@<name>`. A message sent from the view SHALL show at once, dimmed, until the root takes it in. A reply SHALL be the text of a whole response with no tool call. Messages from sub-agents, jobs and the runtime SHALL NOT show.

#### Scenario: A whole thread
- **WHEN** the user opens `@home`'s page after three exchanges with it
- **THEN** the page shows the three messages and three replies in order, the latest at the bottom

#### Scenario: A message to a working root
- **WHEN** the user sends `@home` a message from its page while `@home` is in the middle of running a command
- **THEN** the page shows the message under `you` at once, dimmed, and undimmed once `@home` takes it in

#### Scenario: A message from another terminal
- **WHEN** the user sends `@home` a message with `jen @home <message>` while `@home`'s page is open elsewhere
- **THEN** that page shows the message under `you`, and then the reply

#### Scenario: A stopped root
- **WHEN** the user runs `jen @archive` while `@archive` is stopped
- **THEN** the page shows `@archive`'s conversation with the owner, and `@archive` is still listed as stopped

### Requirement: A root's page shows an empty answer and a root giving up
On a root's page, a response with no text SHALL show as the root answering with no text, dimmed, only when it follows the owner's message. A notice that the root gave up SHALL show in red, under the root's name, from when the view receives it, which is whenever the view opens while the root stays given up.

#### Scenario: An empty answer
- **WHEN** `@home` ends its turn with no text after the owner's message
- **THEN** the page shows `answered with no text` under `@home`

#### Scenario: The root gives up
- **WHEN** `@home` gives up after its model kept failing, while its page is open
- **THEN** the page ends with its notice, in red, under `@home`

### Requirement: A working root's page ends with its work
While a root works, its page SHALL end with the root's line and its running sub-agents' lines, with their latest actions, below its thread. A reply SHALL show above them when it arrives, and they SHALL go once the root stops working. A reply sent while the root is still working SHALL say after its name that it's still working and may reply again.

#### Scenario: Working on a message
- **WHEN** the user sends `@home` a message from its page and `@home` runs `npm test`
- **THEN** the page shows the message under `you`, then `@home`'s line ending with `→ run_command npm test`, and once `@home` replies and stops working, the reply in its place

### Requirement: A root is opened from the overview by selecting or clicking it
On the overview, ↑ and ↓ SHALL select a root, shown with its name in reverse, and Enter with nothing typed SHALL open the selected root's page. A click on any line of a root, its sub-agents' and its reply's included, SHALL open its page. On a page, Esc with nothing typed, or a click on the page's title, SHALL go back to the overview with that root selected.

#### Scenario: Selecting a root
- **WHEN** the user presses ↓ twice on the overview, with roots `@archive`, `@home` and `@notes`, then Enter
- **THEN** the view shows `@home`'s page

#### Scenario: Clicking a sub-agent
- **WHEN** the user clicks a line of a sub-agent under `@home`
- **THEN** the view shows `@home`'s page

#### Scenario: Back by a click
- **WHEN** the user clicks `‹ @home` at the top of `@home`'s page
- **THEN** the view shows the overview with `@home` selected

### Requirement: The full-screen view scrolls
Both screens SHALL scroll with the mouse wheel, PgUp and PgDn, and Home and End, and a page also with ↑ and ↓, saying how many lines lie above or below what's shown. A page SHALL show its latest lines as they arrive while it's at its end, and SHALL hold the same text in place while scrolled up, until End, scrolling back to the end, or a message sent from it. Earlier parts of a conversation SHALL be read as the user scrolls up to them.

#### Scenario: Reading a long reply
- **WHEN** `@home`'s reply is taller than the terminal and the user scrolls up with the wheel
- **THEN** the reply's earlier lines show, and the last line above the message line says how many lines are below

#### Scenario: Holding still
- **WHEN** the user has scrolled up on `@home`'s page and `@home` replies
- **THEN** the text on screen doesn't move, and the last line says there are more lines below and that End goes to the latest

#### Scenario: A long conversation
- **WHEN** the user scrolls to the top of the page of a root with thousands of items in its conversation
- **THEN** earlier messages and replies appear as they're read, back to the first
