## ADDED Requirements

### Requirement: jen shows the roots and their sub-agents working, live
`jen` with no arguments, when stdin and stderr are terminals, SHALL open a view of every root and the running agents under it, drawn on stderr at the bottom of the terminal and redrawn in place as they change, without a screen of its own. `jen @<name>` SHALL open the same view of that root alone, and SHALL fail as a message does when no root has that name. With no roots, `jen` SHALL say how to create one instead. Without a terminal on stdin or stderr, both SHALL print the usage and exit 2.

#### Scenario: Every root
- **WHEN** the user runs `jen` in a terminal with roots `@home` and `@notes`
- **THEN** stderr shows a line for each, `@home` above `@notes`, each with its running sub-agents indented under it

#### Scenario: One root
- **WHEN** the user runs `jen @home`
- **THEN** the view shows `@home` and the agents under it, and no other root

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
Esc on an empty message line, or Ctrl-C, SHALL leave the view opened by `jen` or `jen @<name>`, and exit 0. Leaving SHALL stop nothing, and SHALL replace the view with a line naming each shown root that's still working and the command to watch it again. The view SHALL leave the terminal's mode, cursor and wrapping as it found them, however the command ends.

#### Scenario: Leaving while a root works
- **WHEN** the user leaves `jen` while `@home` works
- **THEN** the view is gone, stderr says `@home` is still working and to run `jen` to watch again, `@home` keeps working, and it exits 0

#### Scenario: Esc with a message typed
- **WHEN** the user presses Esc with text on the message line
- **THEN** the line is cleared and the view stays open

### Requirement: Each agent's line shows its state, name and working time
The view SHALL show each agent as one line, indented two spaces for each level under its root, with a blank line between roots. The line SHALL start with a cyan spinner while the agent works, `○` while it's idle and `·` while it's stopped, then its name: `@<name>` for a root, dimmed when it's stopped, and its ID for a sub-agent. While the agent works, how long it has been working SHALL follow, dimmed. A stopped root SHALL show nothing under it, and stopped sub-agents SHALL NOT show.

#### Scenario: Opening on an agent already working
- **WHEN** the user opens `jen` while `@home` has been working for a minute
- **THEN** `@home`'s line shows a spinner and says it has been working for about a minute

#### Scenario: A stopped root
- **WHEN** `@archive` is stopped
- **THEN** its line is `·` and its name dimmed, with nothing after it or under it

### Requirement: Each agent's line ends with its latest action
A running agent's line SHALL end with its latest action, from before the view opened if it has none since: a tool call as `→`, its name and its input in a few words; a message it received as `←`, its sender and its text, the owner shown as `you`; its own text, dimmed; or an error as `!` and its message, yellow, or red for a root's notice that it gave up. Tool results and messages from the runtime SHALL NOT show.

#### Scenario: A tool call
- **WHEN** `@home` runs `npm test` while the view is open
- **THEN** `@home`'s line ends with `→ run_command npm test`

#### Scenario: A sub-agent's reply
- **WHEN** a sub-agent of `@home` replies to it and `@home` goes on working
- **THEN** the sub-agent's line shows `○` and its reply dimmed, and `@home`'s line shows `←`, the sub-agent's ID and the reply, until `@home`'s next action

#### Scenario: A failed model call
- **WHEN** a sub-agent's model call fails and it retries
- **THEN** its line shows `!` and the error in yellow until its next action

### Requirement: The view fits the terminal
Each line of the view SHALL be cut to the terminal's width, ending in `…` when cut. A view taller than the terminal SHALL end its tree with a line saying how many lines don't fit.

#### Scenario: A short terminal
- **WHEN** the view has more lines than the terminal has rows
- **THEN** the view fits the terminal, its last tree line saying how many lines are left out

### Requirement: Messages are typed in the view
The view opened by `jen` or `jen @<name>` SHALL end with a line that takes a message. With every root shown, the message SHALL start with `@<name>` of a root, which Tab SHALL complete; with one root shown, the whole line SHALL go to that root. Enter SHALL send it as the owner, starting the root if it's stopped, and clear the line once the runtime accepts it. A paste SHALL be taken whole, its newlines as spaces. Nothing SHALL be printed above the view.

#### Scenario: Sending to a root
- **WHEN** the user types `@home fix the tests` in `jen` and presses Enter
- **THEN** `@home`'s conversation holds the message from the owner, and `@home`'s line shows `← you: fix the tests`

#### Scenario: One root shown
- **WHEN** the user types `fix the tests` in `jen @home` and presses Enter
- **THEN** `@home`'s conversation holds the message

#### Scenario: A stopped root
- **WHEN** the user sends a message to a stopped root from the view
- **THEN** the root starts and its line shows it working on the message

#### Scenario: Completing a name
- **WHEN** the user types `@ho` and presses Tab, with roots `@home` and `@notes`
- **THEN** the line reads `@home` and a space

### Requirement: A message that names no root isn't sent
With every root shown, a message that doesn't start with `@<name>`, names no root, or has no text after the name SHALL NOT be sent. The text SHALL stay, and the line under it SHALL say why until the next key. A message the runtime refuses SHALL be kept the same way, with the runtime's reason.

#### Scenario: No root named
- **WHEN** the user types `fix the tests` in `jen` and presses Enter
- **THEN** nothing is sent, the text stays, and the line below says to start with a root's `@<name>`

#### Scenario: An unknown root
- **WHEN** the user types `@work hi` and no root has that name
- **THEN** nothing is sent, and the line below names the roots there are

### Requirement: A message shows the root's view while it waits, in a terminal
While the root works, when stderr is a terminal and the command is the terminal's foreground job, `jen @<name> <message>` SHALL show the view of that root on stderr in place of progress lines, without a line for messages, ending with a hint that q leaves, or Ctrl-C when stdin isn't a terminal. The view SHALL be cleared before the reply, or any other line, is written.

#### Scenario: The view
- **WHEN** the root runs a command before replying, in a terminal
- **THEN** stderr shows the root's line with `→ run_command` while it runs, the view is gone once the reply is written, and stdout holds only the reply

#### Scenario: Without a terminal for keys
- **WHEN** the user runs `jen @home run the tests < /dev/null` in a terminal
- **THEN** the view's hint says Ctrl-C leaves, not q

#### Scenario: In the background
- **WHEN** the user runs `jen @home run the tests &` in a terminal
- **THEN** stderr gets the progress lines, the command isn't stopped by the terminal, and the reply reaches stdout

## MODIFIED Requirements

### Requirement: A message shows the root's progress and its reply
`jen @<name> <message>` SHALL send the remaining arguments, joined with spaces, to the root named `<name>` as the owner. Unless it shows the root's view, it SHALL write to stderr one line for each tool call, each message from a sub-agent or job and each error event that follows the message, and nothing saved before it. It SHALL write the root's reply to the message to stdout, once any view is cleared, and exit 0. When the stream says the root is still working once the reply has arrived, it SHALL say on stderr that the root is still working and may reply again, and how to open it.

#### Scenario: A reply
- **WHEN** the user runs `jen @home Reply with just the word heron.`
- **THEN** stdout is `heron` and a newline, and it exits 0

#### Scenario: Progress
- **WHEN** the root runs a command before replying, with stderr redirected to a file
- **THEN** stderr has a line naming `run_command` before the reply appears on stdout

#### Scenario: A reply while work runs
- **WHEN** the root replies "Running the tests." while a job runs
- **THEN** stdout is that reply, stderr ends with `@home is still working, and may reply again. To see it, run: jen @home open`, and it exits 0

#### Scenario: A stopped root
- **WHEN** the user sends a message to a root that's stopped
- **THEN** the root is started, and its reply reaches stdout

#### Scenario: History isn't shown
- **WHEN** the user sends a second message to a root that already answered one, with stderr redirected to a file
- **THEN** nothing from the first message's turn is written

#### Scenario: An unknown root
- **WHEN** the user sends a message to `@work` and no root has that name
- **THEN** it exits non-zero, suggesting `jen new work`, and sends nothing
### Requirement: Interrupting the wait for a reply leaves the root working
On Ctrl-C, or on q or Esc while the view is shown with a terminal on stdin, `jen @<name> <message>` SHALL stop reading, clear any view, and exit 130. Once the message may have reached the root, it SHALL say the root is still working and how to open it. Before that, it SHALL say nothing was sent, and SHALL NOT send the message. It SHALL NOT stop the root or send it anything else.

#### Scenario: Ctrl-C
- **WHEN** the user presses Ctrl-C while the root works
- **THEN** the command exits 130, and the root keeps working and replies to its conversation

#### Scenario: q
- **WHEN** the user presses q while the view shows the root working
- **THEN** the view is gone, stderr says the root is still working and to run `jen @home open`, the command exits 130, and the root keeps working

#### Scenario: Ctrl-C before the query is sent
- **WHEN** the user presses Ctrl-C while `jen` is still starting the runtime
- **THEN** the command exits 130 saying nothing was sent, and the root's conversation doesn't hold the message

### Requirement: Usage is printed for anything else
`jen help`, `jen` or `jen @<name>` without a terminal on stdin and stderr, or a first argument that isn't a command or `@<name>` SHALL print the usage. Only `jen help` SHALL exit 0; the others SHALL exit 2. The usage SHALL list every command, grouped with a blank line between groups: watching, messaging and opening roots, creating and managing them, jen itself, and `jen help`.

#### Scenario: An unknown command
- **WHEN** the user runs `jen start`
- **THEN** it prints the usage and exits 2

#### Scenario: The groups
- **WHEN** the user runs `jen help`
- **THEN** `jen`, `jen @<name>`, `jen @<name> <message>` and `jen @<name> open` are listed together, and `jen new <name>`, `jen list`, `jen stop @<name>`, `jen stop all` and `jen delete @<name>` are listed together, apart from `jen config` and `jen update`

### Requirement: The command is checked against a real runtime
A live check SHALL install the packed package globally into a temporary npm prefix and run that `jen` against a real engine and a real model, under a runtime name and image tags of its own: on macOS, a machine of its own; on Linux, real Docker. It SHALL create a root, get a reply, see a tool call's progress line, get a reply with stderr on a pseudo-terminal and see the view's line for a tool call there, open `jen @<name>` on a pseudo-terminal and send a message through its line, open the UI without a browser and fetch its page, list, stop the root, stop everything and uninstall, finding nothing of its runtime left and the package gone from the prefix, and remove whatever it started even when it fails. It SHALL skip without model credentials, as the other live checks do.

#### Scenario: Without credentials
- **WHEN** the live checks run without `JEN_LIVE_API_KEY`
- **THEN** the command's check is skipped

#### Scenario: The installed command
- **WHEN** the live check runs with credentials
- **THEN** every command it runs as a process is the packed package's `jen`, not the checkout's source

#### Scenario: On a Mac
- **WHEN** the live check runs on an Apple silicon Mac with credentials
- **THEN** its root runs in a machine of the check's own, which is gone once it ends
