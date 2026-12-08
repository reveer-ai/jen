# jen-command Specification

## Purpose
The `jen` command: how a user creates, talks to, opens, lists and stops their root agents from a terminal, how the command keeps its settings and the runtime it drives, and how it deletes everything of jen's.

## Requirements

### Requirement: The command reaches the engine through Docker's own command
`jen` SHALL reach the engine only through a `docker` command. On macOS it SHALL run the `docker` command its package holds, pointed at jen's machine, whatever the user's `DOCKER_HOST` and Docker context say. On Linux it SHALL run the user's `docker` command, as the user's Docker context and `DOCKER_HOST` configure it. When `docker` is missing, or its engine doesn't answer and `jen` can't start it, every command but `jen help` and the stops SHALL fail with an error saying so, having changed nothing.

#### Scenario: No engine
- **WHEN** the user runs `jen list` on Linux while Docker isn't running and can't be started
- **THEN** it exits non-zero with an error saying Docker isn't reachable and how to start it

#### Scenario: A Docker context on a Mac
- **WHEN** the user's Docker context points at Docker Desktop and they run `jen list` on a Mac
- **THEN** jen lists the roots in its machine, and sends nothing to Docker Desktop

### Requirement: Settings are asked for and kept by the command
`jen config set` SHALL ask for the model, the base URL and the model key, with the key not echoed. An empty answer SHALL keep the current value. It SHALL keep them, with an owner token it makes up once, in a Docker volume labelled as jen's, replaced whole on each save, and SHALL write nothing of jen's outside Docker. The key SHALL never appear on a command line. Without a terminal on stdin, `jen config set` SHALL fail.

#### Scenario: First settings
- **WHEN** the user runs `jen config set` and answers each question
- **THEN** a volume labelled `jen.runtime=jen` holds the answers and an owner token, and nothing of jen's is written in the user's home folder

#### Scenario: Keeping a value
- **WHEN** the user runs `jen config set` again and leaves the key empty
- **THEN** the key is unchanged, and so is the owner token

#### Scenario: No terminal
- **WHEN** `jen config set` runs with stdin from a pipe
- **THEN** it exits non-zero, and the settings are unchanged

### Requirement: Every setting is required
The model, the base URL and the key SHALL each be required, with no default endpoint. An empty answer with no current value SHALL be asked again, and settings saved without a base URL SHALL ask only for it, keeping the other settings and the owner token.

#### Scenario: No base URL
- **WHEN** the user leaves the base URL empty and none is saved
- **THEN** `jen config` asks for it again

### Requirement: A running runtime is reached without reading the settings volume
While the runtime is running, a command SHALL get the owner token and the runtime's port from the runtime's container, and SHALL start no container to read the settings.

#### Scenario: A query to a running runtime
- **WHEN** the user sends a root a message while the runtime is running
- **THEN** no container is started besides any the root itself starts

### Requirement: The first command asks for missing settings
A command that needs the runtime and finds no settings SHALL ask `jen config set`'s questions first when stdin is a terminal, then carry on. Without a terminal, it SHALL fail with an error saying to run `jen config set`.

#### Scenario: A first query without settings
- **WHEN** the user runs `jen new home` from a terminal with no settings
- **THEN** it asks for the settings, saves them, and then creates the root

### Requirement: Changed settings reach the runtime without stopping agents
When `jen config set` saves settings while the runtime is running, it SHALL replace the runtime with one that has the new settings, and SHALL leave every agent running.

#### Scenario: A new model
- **WHEN** the user changes the model with `jen config set` while a root is running
- **THEN** the root is still running, and its next model call uses the new model

### Requirement: The runtime starts on demand and keeps running
Every command that needs the runtime SHALL start it when it isn't running, publish it only on `127.0.0.1`, and wait until it answers. The runtime SHALL be published on the same host port at each start while that port is free. No command SHALL stop the runtime except `jen stop all`, and replacing it for new settings or a new image. If the runtime exits at start, the command SHALL fail showing why.

#### Scenario: A query starts the runtime
- **WHEN** the user sends a root a message while the runtime isn't running
- **THEN** the runtime is started, the message reaches the root, and the runtime is still running after the reply

#### Scenario: The same port
- **WHEN** the runtime is stopped with `jen stop all` and started again by a later command
- **THEN** it's published on the port it had before

#### Scenario: Two commands at once
- **WHEN** the user sends messages from two terminals while the runtime isn't running
- **THEN** one runtime is started, and both messages get their replies

#### Scenario: A bad key
- **WHEN** the runtime exits at start because a setting is missing
- **THEN** the command exits non-zero and shows the runtime's error

### Requirement: A missing image is named
When an image the runtime needs is missing and isn't one an installed `jen` pulls, every command that needs the runtime SHALL fail naming the image and the command that builds it, having started nothing. So SHALL `jen config` when the runtime's image is missing, since it keeps the settings with it.

#### Scenario: No workspace image
- **WHEN** the user runs `jen list` from a checkout without a `jen-workspace` image
- **THEN** it exits non-zero naming `jen-workspace` and the `docker build` command that makes it

### Requirement: A new image stops the agents on the old one
When the runtime, or any of its agents or workspaces, runs an image other than the one its image name now refers to, the next command that needs the runtime SHALL stop every agent through the runtime and replace the runtime with one on the current image. When it stopped a running root, it SHALL say how many roots it stopped and that each starts again at its next message, without naming images or the runtime; otherwise it SHALL say nothing of it. Each agent's conversation and files SHALL be kept, and it SHALL start on the current image at its next message.

#### Scenario: A rebuilt agent image
- **WHEN** the user rebuilds `jen-agent` while a root is running, then sends that root a message
- **THEN** jen says it stopped 1 root agent, and the root answers from a container on the new image with its earlier conversation

#### Scenario: A new runtime image with nothing running
- **WHEN** the user rebuilds `jen-runtime` while the runtime runs and no root does, then runs `jen list`
- **THEN** the runtime runs the new image, and jen says nothing about stopping

### Requirement: The user creates a named root
`jen new <name>` SHALL create a root agent with that name and the grant `{"spawn": true, "workspace": true}`. A name that's malformed or already a root's SHALL be an error, creating nothing.

#### Scenario: A new root
- **WHEN** the user runs `jen new home`
- **THEN** a running root named `home` exists, with `spawn` and `workspace`

#### Scenario: A name in use
- **WHEN** the user runs `jen new home` while a root named `home` exists
- **THEN** it exits non-zero, and no agent is created

### Requirement: A message shows the root's progress and its reply
`jen @<name> <message>` SHALL send the remaining arguments, joined with spaces, to the root named `<name>` as the owner. While the root works, it SHALL write to stderr one line for each tool call, each message from a sub-agent or job and each error event that follows the message, and nothing saved before it. It SHALL write the root's reply to the message to stdout, and exit 0. When the stream says the root is still working once the reply has arrived, it SHALL say on stderr that the root is still working and may reply again, and how to open it.

#### Scenario: A reply
- **WHEN** the user runs `jen @home Reply with just the word heron.`
- **THEN** stdout is `heron` and a newline, and it exits 0

#### Scenario: Progress
- **WHEN** the root runs a command before replying
- **THEN** stderr has a line naming `run_command` before the reply appears on stdout

#### Scenario: A reply while work runs
- **WHEN** the root replies "Running the tests." while a job runs
- **THEN** stdout is that reply, stderr ends with `@home is still working, and may reply again. To see it, run: jen @home open`, and it exits 0

#### Scenario: A stopped root
- **WHEN** the user sends a message to a root that's stopped
- **THEN** the root is started, and its reply reaches stdout

#### Scenario: History isn't shown
- **WHEN** the user sends a second message to a root that already answered one
- **THEN** nothing from the first message's turn is written

#### Scenario: An unknown root
- **WHEN** the user sends a message to `@work` and no root has that name
- **THEN** it exits non-zero, suggesting `jen new work`, and sends nothing

### Requirement: A reply is only the text of a whole response with no tool call
The reply SHALL be the text of the first model response after the user's message with no tool call, read only once every item saved with it has arrived. When that response has no text, it SHALL write nothing to stdout, say on stderr that the root answered with no text, and exit 0.

#### Scenario: Text before a tool call
- **WHEN** the root's first response after the message has text and then a tool call, and a later response has only text
- **THEN** the reply written is the later response's text

#### Scenario: An empty reply
- **WHEN** the root's first response after the message with no tool call has no text
- **THEN** stdout is empty, stderr says the root answered with no text, and it exits 0

### Requirement: Following a message survives the root's restart
If the root's event stream ends before the reply, `jen` SHALL carry on from where it stopped reading when the root is running again, and SHALL exit non-zero saying the root stopped when it's stopped.

#### Scenario: The root crashes and restarts
- **WHEN** the root's process exits while it works on a message and the engine restarts it
- **THEN** the reply still reaches stdout, and nothing written before the crash is written again

#### Scenario: The runtime is replaced
- **WHEN** `jen config set` replaces the runtime while another terminal waits for a reply
- **THEN** that reply still reaches stdout

### Requirement: A root that gives up ends the wait for its reply
When the root stops trying after its model kept failing, `jen @<name> <message>` SHALL write the root's notice to stderr in full and exit 1. A notice from before the message SHALL NOT end it.

#### Scenario: The model keeps failing
- **WHEN** every model call fails while the root works on a message, and the root gives up
- **THEN** stderr ends with the root's notice, and the command exits 1 without waiting for Ctrl-C

### Requirement: Interrupting the wait for a reply leaves the root working
On Ctrl-C, `jen @<name> <message>` SHALL stop reading and exit 130. Once the message may have reached the root, it SHALL say the root is still working and how to open it. Before that, it SHALL say nothing was sent, and SHALL NOT send the message. It SHALL NOT stop the root or send it anything else.

#### Scenario: Ctrl-C
- **WHEN** the user presses Ctrl-C while the root works
- **THEN** the command exits 130, and the root keeps working and replies to its conversation

#### Scenario: Ctrl-C before the query is sent
- **WHEN** the user presses Ctrl-C while `jen` is still starting the runtime
- **THEN** the command exits 130 saying nothing was sent, and the root's conversation doesn't hold the message

### Requirement: The user opens a root's UI
`jen @<name> open` SHALL start the root if it's stopped, print the URL of its page with the owner token in the fragment, and open it with `$BROWSER` when set, otherwise the system's opener where one applies. A failure to open SHALL leave the printed URL as the result, and still exit 0.

#### Scenario: Opening a stopped root
- **WHEN** the user runs `jen @home open` while `home` is stopped
- **THEN** `home` is running, and the printed URL serves its page

#### Scenario: No browser
- **WHEN** the user runs `jen @home open` over SSH, with no `$BROWSER` and no display
- **THEN** it prints the URL and exits 0

### Requirement: The user lists their roots
`jen list` SHALL print one line per root with a name, with its name and whether it's running or stopped, sorted by name. A root without a name, which only a runtime from before roots had names could hold, SHALL NOT be listed.

#### Scenario: Two roots
- **WHEN** roots `work` (stopped) and `home` (running) exist
- **THEN** `jen list` prints `home` as running and then `work` as stopped

#### Scenario: A root without a name
- **WHEN** the runtime holds `home` and a root without a name
- **THEN** `jen list` prints only `home`

### Requirement: The user stops one root or everything
`jen stop @<name>` SHALL stop that root and everything under it, keeping their conversations and files, and SHALL leave the runtime running. `jen stop all` SHALL stop every agent and then the runtime, keeping everything they hold, and on macOS SHALL then stop jen's machine. It SHALL stop them through the runtime that's running, pulling no image and replacing no runtime to do it. When nothing of jen is running, `jen stop all` SHALL say so and exit 0.

#### Scenario: Stopping one root
- **WHEN** the user runs `jen stop @home` while `home` and `work` are running
- **THEN** `home` and its sub-agents are stopped, and `work` and the runtime are still running

#### Scenario: Stopping everything
- **WHEN** the user runs `jen stop all`
- **THEN** no agent, workspace or runtime container of jen's is left, every volume is kept, and the next message starts them again with their conversations

#### Scenario: Stopping everything on a Mac
- **WHEN** the user runs `jen stop all` on a Mac
- **THEN** jen's machine is stopped too, and the next command starts it again

#### Scenario: Stopping everything after an upgrade
- **WHEN** the user upgrades `jen-ai` while a root runs on the earlier version's images, then runs `jen stop all`
- **THEN** everything stops, and no image of the new version was pulled

### Requirement: Uninstalling deletes everything of jen's
`jen uninstall` SHALL ask for confirmation, and do nothing unless the user answers `y`; without a terminal on stdin it SHALL fail. On `y`, on Linux, it SHALL remove every container, volume and network that's jen's, the settings and jen's images, every version of the registry's included, without needing the runtime to start, carrying on past a failure and reporting each one. It SHALL leave alone the registry's images of a repository whose image the environment names. On macOS it SHALL instead stop jen's machine and delete its folder, which holds all of those. When `jen` was installed globally with npm, it SHALL then uninstall the `jen-ai` package; otherwise it SHALL say how the command remains.

#### Scenario: Uninstalling
- **WHEN** the user runs `jen uninstall` with two roots, a sub-agent and a workspace, and answers `y`
- **THEN** no container, volume, network or image of jen's is left, and the settings are gone

#### Scenario: Uninstalling on a Mac
- **WHEN** the user runs `jen uninstall` on a Mac and answers `y`
- **THEN** jen's machine is stopped and `~/.jen/machines/jen/` is gone

#### Scenario: Declining
- **WHEN** the user runs `jen uninstall` and answers anything but `y`
- **THEN** nothing is removed

#### Scenario: Without a runtime that can start
- **WHEN** the user runs `jen uninstall` while the runtime's image is missing
- **THEN** the agents' containers and volumes, the settings and the other images are still removed

#### Scenario: Images an earlier version left
- **WHEN** the user uninstalls `jen` 0.1.1 on Linux while a 0.1.0 image is still there
- **THEN** both versions' images are removed

#### Scenario: Installed with npm
- **WHEN** `jen` runs from a global npm install and the user uninstalls
- **THEN** the `jen-ai` package is uninstalled too, and `jen` is no longer on the path

#### Scenario: Run from a checkout
- **WHEN** `jen` runs through `npm link` and the user uninstalls
- **THEN** everything of jen's in its engine is removed, the checkout is untouched, and jen says the command was installed another way

### Requirement: Usage is printed for anything else
`jen` with no arguments, `jen help`, or a first argument that isn't a command or `@<name>` SHALL print the usage. Only `jen help` SHALL exit 0; the others SHALL exit 2. The usage SHALL list every command, grouped with a blank line between groups: creating and messaging roots, managing them, jen itself, and `jen help`.

#### Scenario: An unknown command
- **WHEN** the user runs `jen start`
- **THEN** it prints the usage and exits 2

#### Scenario: The groups
- **WHEN** the user runs `jen help`
- **THEN** `jen list`, `jen stop @<name>`, `jen stop all` and `jen delete @<name>` are listed together, apart from `jen config` and `jen update`

### Requirement: jen's own output starts lowercase and is set apart in a terminal
Every line `jen` writes of its own SHALL start with a lowercase letter; text from an agent or the user SHALL be written as it is. When stderr is a terminal, `jen` SHALL write a blank line to it just before its first output or question, not before, and another as it exits, however it exits, and none when stderr isn't a terminal. After the last answer to its questions, `jen` SHALL write a blank line before what follows.

#### Scenario: In a terminal
- **WHEN** the user runs `jen list` in a terminal
- **THEN** a blank line separates its output from the command above it and from the next prompt

#### Scenario: After the questions
- **WHEN** the user answers `jen config set`'s last question
- **THEN** a blank line separates the answers from what `jen` writes next

#### Scenario: Piped
- **WHEN** `jen @home <message>` runs with stdout and stderr redirected
- **THEN** neither holds a blank line jen added

### Requirement: The command is checked against a real runtime
A live check SHALL install the packed package globally into a temporary npm prefix and run that `jen` against a real engine and a real model, under a runtime name and image tags of its own: on macOS, a machine of its own; on Linux, real Docker. It SHALL create a root, get a reply, see a tool call's progress line, open the UI without a browser and fetch its page, list, stop the root, stop everything and uninstall, finding nothing of its runtime left and the package gone from the prefix, and remove whatever it started even when it fails. It SHALL skip without model credentials, as the other live checks do.

#### Scenario: Without credentials
- **WHEN** the live checks run without `JEN_LIVE_API_KEY`
- **THEN** the command's check is skipped

#### Scenario: The installed command
- **WHEN** the live check runs with credentials
- **THEN** every command it runs as a process is the packed package's `jen`, not the checkout's source

#### Scenario: On a Mac
- **WHEN** the live check runs on an Apple silicon Mac with credentials
- **THEN** its root runs in a machine of the check's own, which is gone once it ends

### Requirement: Node older than 26 is refused
Every command, `jen help` included, SHALL first check Node's version, and below 26 SHALL fail naming the version it found, that jen needs Node 26 or later, and where to get it, having done nothing else.

#### Scenario: Node 22
- **WHEN** the user runs `jen list` with Node 22
- **THEN** it exits non-zero saying jen needs Node 26 or later and this is Node 22

### Requirement: A missing Docker is named with what to install
On Linux, when the `docker` command doesn't exist, every command that needs the engine SHALL fail saying to install Docker Engine, with where to get it, and that jen needs Engine 28.0 or later. On macOS, `jen` SHALL need no Docker of the user's.

#### Scenario: No Docker on Linux
- **WHEN** the user runs `jen new home` on Linux with no `docker` command
- **THEN** it exits non-zero naming Docker Engine, where to get it, and Engine 28.0

#### Scenario: No Docker on a Mac
- **WHEN** the user runs `jen new home` on a Mac with no `docker` command of their own
- **THEN** jen creates `home` in its machine

### Requirement: Docker that isn't running is started
On Linux, when the engine doesn't answer and Docker Desktop is installed, every command that needs the engine SHALL say it's starting Docker, start Docker Desktop and wait up to 120 seconds for the engine to answer before carrying on. When `jen` can't start the engine, or it doesn't answer in time, the command SHALL fail saying how to start it by hand, having changed nothing. On macOS, jen's machine is started instead, as `jen-machine` requires.

#### Scenario: Docker Desktop is quit
- **WHEN** the user runs `jen list` on Linux while Docker Desktop is installed but not running
- **THEN** jen says it's starting Docker, starts it, and lists the roots

#### Scenario: Docker Engine on Linux is stopped
- **WHEN** the user runs `jen list` on Linux with Docker Engine installed but stopped
- **THEN** it exits non-zero saying how to start the engine

#### Scenario: Docker Desktop on a Mac is quit
- **WHEN** the user runs `jen list` on a Mac while Docker Desktop is installed but not running
- **THEN** Docker Desktop stays quit, and jen lists the roots from its machine

### Requirement: An engine older than 28.0 is refused
On Linux, when the engine answers with a version below 28.0, or one that isn't Docker's `x.y` form, every command that needs the engine SHALL fail naming the version it found, that jen needs Engine 28.0 or later, and how to update, having changed nothing.

#### Scenario: Engine 27
- **WHEN** the user runs `jen list` on Linux against Engine 27.5.1
- **THEN** it exits non-zero naming 27.5.1 and Engine 28.0

### Requirement: Stopping doesn't start Docker
When the engine doesn't answer, `jen stop @<name>` and `jen stop all` SHALL start nothing, and SHALL say that nothing of jen's is running, because Docker isn't on Linux or jen's machine isn't on macOS, and exit 0.

#### Scenario: Stopping with Docker quit
- **WHEN** the user runs `jen stop all` on Linux while Docker isn't running
- **THEN** Docker stays stopped, and jen says nothing of jen's is running and exits 0

#### Scenario: Stopping with the machine stopped
- **WHEN** the user runs `jen stop all` on a Mac while jen's machine isn't running
- **THEN** the machine isn't started, and jen says nothing of jen's is running and exits 0

### Requirement: An installed jen uses its own version's images
An installed `jen` SHALL use the images `ghcr.io/reveer-ai/jen-runtime`, `jen-agent` and `jen-workspace` tagged with its own version, and a checkout SHALL use `jen-runtime`, `jen-agent` and `jen-workspace`. `JEN_RUNTIME_IMAGE`, `JEN_AGENT_IMAGE` and `JEN_WORKSPACE_IMAGE` SHALL override either.

#### Scenario: Version 0.1.0
- **WHEN** `jen` 0.1.0, installed from npm, starts the runtime
- **THEN** the runtime runs `ghcr.io/reveer-ai/jen-runtime:0.1.0` and starts agents on `ghcr.io/reveer-ai/jen-agent:0.1.0`

### Requirement: An installed jen pulls its missing images
When images an installed `jen` names by default are missing, every command that needs them SHALL say once that it's pulling images, naming each by what it's for (`runtime`, `agent`, `workspace`), and pull them before carrying on. A pull that fails SHALL fail the command with Docker's reason, having started nothing.

#### Scenario: The first command after installing
- **WHEN** the user runs `jen new home` for the first time after `npm install -g jen-ai`
- **THEN** jen says `pulling images: runtime, agent, workspace...` once, pulls its three images, asks for its settings and creates `home`

#### Scenario: Offline
- **WHEN** the first command runs with no network
- **THEN** it exits non-zero with Docker's reason the pull failed, and no container of jen's exists

### Requirement: Old versions' images are removed after an upgrade
After a command moves the agents and the runtime onto a new version's images, or pulls a new version's image with nothing of jen's running on an old one, an installed `jen` SHALL remove every image of `ghcr.io/reveer-ai/jen-runtime`, `jen-agent` and `jen-workspace` tagged with another version, passing over any that a container still uses. It SHALL leave alone the registry's images of a repository whose image the environment names, which it also never pulls.

#### Scenario: Upgrading from 0.1.0 to 0.1.1
- **WHEN** the user upgrades to 0.1.1 and sends a root a message
- **THEN** the agents stop and the root answers on the 0.1.1 images, and no 0.1.0 image is left

#### Scenario: Upgrading with nothing running
- **WHEN** the user runs `jen stop all`, upgrades to 0.1.1 and runs `jen list`
- **THEN** jen pulls the 0.1.1 images, and no 0.1.0 image is left

#### Scenario: Images the environment names
- **WHEN** `jen` 0.1.1 runs with `JEN_AGENT_IMAGE`, `JEN_RUNTIME_IMAGE` and `JEN_WORKSPACE_IMAGE` set, and the registry's 0.1.0 images are present
- **THEN** it pulls nothing, and the 0.1.0 images are still there

### Requirement: jen update installs the latest release
`jen update` SHALL update a `jen` installed with `npm install -g` to the version npm's `latest` tag names for `jen-ai`: when the running version isn't that one, it SHALL install it with npm, then run the installed version's `jen update` and exit with its code. `jen help` SHALL list it. A `jen` run from a checkout, or installed any other way, SHALL be refused with how to update it. A failure SHALL exit non-zero with its reason, having installed and stopped nothing.

#### Scenario: Updating with idle roots
- **WHEN** jen 0.3.1 is installed, 0.3.4 is the latest, `home` is running but not working, and the user runs `jen update`
- **THEN** it asks nothing, 0.3.4 is installed, and `home` is running on 0.3.4's images with its earlier conversation

#### Scenario: Run from a checkout
- **WHEN** `jen` runs through `npm link` and the user runs `jen update`
- **THEN** it exits 1 saying to update the checkout with git and rebuild, and changes nothing

#### Scenario: npm can't be reached
- **WHEN** the user runs `jen update` with no network
- **THEN** it exits non-zero with npm's reason, and nothing is installed or stopped

#### Scenario: The live check
- **WHEN** the command's live check installs `jen-ai` 0.0.1 with a root running, and 0.0.2 is the latest in its stand-in registry
- **THEN** `jen update` leaves 0.0.2 installed, and the root running and answering a message

### Requirement: Updating asks before it interrupts a working root
Before installing, when a root is working (in a turn, with messages waiting, or with a sub-agent or command outstanding), `jen update` SHALL name the working roots and the new version, say any command they're running will end, and go on only if the user answers `y`, exiting 1 otherwise. Without a terminal on stdin it SHALL fail instead. With no root working, it SHALL ask nothing.

#### Scenario: A working root
- **WHEN** the user runs `jen update` while `home` is in the middle of a turn, and answers `y`
- **THEN** jen named `home` before installing, and once updated `home` is running on the new version and carries on from its last saved step

#### Scenario: Declining
- **WHEN** the user answers anything but `y` to `jen update`'s question
- **THEN** it exits 1, and the installed version and everything running are as they were

#### Scenario: A working root without a terminal
- **WHEN** `jen update` runs with stdin not a terminal while a root is working
- **THEN** it fails saying why, and nothing is installed or stopped

### Requirement: Updating finishes before it exits
When the running version is the latest, `jen update` SHALL do what any command does to move jen onto its version's images and, on a Mac, its machine. It SHALL then start again each root that was running when it began and isn't now, report one that fails to start and start the rest, and say that jen is up to date, with its version. With nothing to move, it SHALL change nothing.

#### Scenario: Already up to date
- **WHEN** the user runs `jen update` on the latest release with nothing on an old image
- **THEN** jen says it's up to date with that version, pulls nothing and stops nothing

#### Scenario: Installed by hand first
- **WHEN** the user installs the latest release with `npm install -g jen-ai` while `home` is running on the earlier one, then runs `jen update`
- **THEN** it asks nothing, moves jen onto the new images and starts `home` again on them

### Requirement: jen config shows the settings
`jen config` SHALL print the model, the base URL, the model key masked to its last four characters, and jen's version, or that it runs from a checkout. With no settings saved, it SHALL say so and how to set them, and exit 0. It SHALL need no terminal and change nothing.

#### Scenario: Showing the settings
- **WHEN** the user runs `jen config` with settings saved
- **THEN** stdout has the model, the base URL, the key's last four characters and not the rest of it, and jen's version

#### Scenario: No settings yet
- **WHEN** the user runs `jen config` before any settings are saved
- **THEN** it says there are none and to run `jen config set`, asks nothing, and exits 0

### Requirement: The user deletes a root
`jen delete @<name>` SHALL ask for confirmation naming the root, and on `y` SHALL delete that root and everything under it, with their conversations, files and workspaces, and say so. Any other answer SHALL delete nothing and exit 1. Without a terminal on stdin it SHALL fail, deleting nothing. A name no root has SHALL fail before asking.

#### Scenario: Deleting a root
- **WHEN** the user runs `jen delete @notes` while `notes` has a sub-agent, and answers `y`
- **THEN** neither `notes` nor its sub-agent is listed by the runtime, no container or volume of theirs is left, and `home` is untouched

#### Scenario: Declining
- **WHEN** the user runs `jen delete @notes` and answers anything but `y`
- **THEN** it exits 1, and `notes` is as it was

#### Scenario: No terminal
- **WHEN** `jen delete @notes` runs with stdin from a pipe
- **THEN** it exits non-zero, and `notes` is as it was

#### Scenario: An unknown root
- **WHEN** the user runs `jen delete @work` and no root has that name
- **THEN** it exits non-zero suggesting `jen new work`, without asking
