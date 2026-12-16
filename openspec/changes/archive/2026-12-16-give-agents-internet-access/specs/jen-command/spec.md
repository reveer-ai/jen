## MODIFIED Requirements

### Requirement: The user creates a named root
`jen new <name>` SHALL create a root agent with that name and the grant `{"spawn": true, "workspace": true, "internet": true}`. `jen new <name> --offline` SHALL create it with `{"spawn": true, "workspace": true}`. `--offline` with any other command SHALL print the usage and exit 2. A name that's malformed or already a root's SHALL be an error, creating nothing.

#### Scenario: A new root
- **WHEN** the user runs `jen new home`
- **THEN** a running root named `home` exists, with `spawn`, `workspace` and `internet`

#### Scenario: An offline root
- **WHEN** the user runs `jen new vault --offline`
- **THEN** a running root named `vault` exists, with `spawn` and `workspace` and not `internet`

#### Scenario: A name in use
- **WHEN** the user runs `jen new home` while a root named `home` exists
- **THEN** it exits non-zero, and no agent is created

### Requirement: The user stops one root or everything
`jen stop @<name>` SHALL stop that root and everything under it, keeping their conversations and files, and SHALL leave the runtime running. `jen stop all` SHALL stop every agent, then the egress proxy and the runtime, keeping everything they hold, and on macOS SHALL then stop jen's machine. It SHALL stop them through the runtime that's running, pulling no image and replacing no runtime to do it. It SHALL remove a running proxy even when no runtime is running, and then say it stopped the proxy. When nothing of jen is running, `jen stop all` SHALL say so and exit 0.

#### Scenario: Stopping one root
- **WHEN** the user runs `jen stop @home` while `home` and `work` are running
- **THEN** `home` and its sub-agents are stopped, and `work`, the proxy and the runtime are still running

#### Scenario: Stopping everything
- **WHEN** the user runs `jen stop all`
- **THEN** no agent, workspace, helper, proxy or runtime container of jen's is left, every volume is kept, and the next message starts them again with their conversations

#### Scenario: A proxy left without its runtime
- **WHEN** the engine restarted, so the proxy runs and the runtime doesn't, and the user runs `jen stop all`
- **THEN** the proxy's container is removed, and jen says it stopped jen's egress proxy

#### Scenario: Stopping everything on a Mac
- **WHEN** the user runs `jen stop all` on a Mac
- **THEN** jen's machine is stopped too, and the next command starts it again

#### Scenario: Stopping everything after an upgrade
- **WHEN** the user upgrades `jen-ai` while a root runs on the earlier version's images, then runs `jen stop all`
- **THEN** everything stops, and no image of the new version was pulled

### Requirement: An installed jen uses its own version's images
An installed `jen` SHALL use the images `ghcr.io/reveer-ai/jen-runtime`, `jen-agent`, `jen-workspace` and `jen-egress` tagged with its own version, and a checkout SHALL use `jen-runtime`, `jen-agent`, `jen-workspace` and `jen-egress`. `JEN_RUNTIME_IMAGE`, `JEN_AGENT_IMAGE`, `JEN_WORKSPACE_IMAGE` and `JEN_EGRESS_IMAGE` SHALL override either.

#### Scenario: Version 0.1.0
- **WHEN** `jen` 0.1.0, installed from npm, starts the runtime
- **THEN** the runtime runs `ghcr.io/reveer-ai/jen-runtime:0.1.0`, starts agents on `ghcr.io/reveer-ai/jen-agent:0.1.0`, and runs its proxy on `ghcr.io/reveer-ai/jen-egress:0.1.0`

### Requirement: An installed jen pulls its missing images
When images an installed `jen` names by default are missing, every command that needs them SHALL say once that it's pulling images, naming each by what it's for (`runtime`, `agent`, `workspace`, `egress`), and pull them before carrying on. A pull that fails SHALL fail the command with Docker's reason, having started nothing.

#### Scenario: The first command after installing
- **WHEN** the user runs `jen new home` for the first time after `npm install -g jen-ai`
- **THEN** jen says `pulling images: runtime, agent, workspace, egress...` once, pulls its four images, asks for its settings and creates `home`

#### Scenario: Offline
- **WHEN** the first command runs with no network
- **THEN** it exits non-zero with Docker's reason the pull failed, and no container of jen's exists

### Requirement: Old versions' images are removed after an upgrade
After a command moves the agents and the runtime onto a new version's images, or pulls a new version's image with nothing of jen's running on an old one, an installed `jen` SHALL remove every image of `ghcr.io/reveer-ai/jen-runtime`, `jen-agent`, `jen-workspace` and `jen-egress` tagged with another version, passing over any that a container still uses. It SHALL leave alone the registry's images of a repository whose image the environment names, which it also never pulls.

#### Scenario: Upgrading from 0.1.0 to 0.1.1
- **WHEN** the user upgrades to 0.1.1 and sends a root a message
- **THEN** the agents stop and the root answers on the 0.1.1 images, the proxy runs on 0.1.1's, and no 0.1.0 image is left

#### Scenario: A rebuilt proxy image
- **WHEN** `jen-egress` is rebuilt in a checkout and the user sends a root a message
- **THEN** the proxy's container is replaced by one on the new image, as the runtime and agents are

#### Scenario: Upgrading with nothing running
- **WHEN** the user runs `jen stop all`, upgrades to 0.1.1 and runs `jen list`
- **THEN** jen pulls the 0.1.1 images, and no 0.1.0 image is left

#### Scenario: Images the environment names
- **WHEN** `jen` 0.1.1 runs with `JEN_AGENT_IMAGE`, `JEN_RUNTIME_IMAGE`, `JEN_WORKSPACE_IMAGE` and `JEN_EGRESS_IMAGE` set, and the registry's 0.1.0 images are present
- **THEN** it pulls nothing, and the 0.1.0 images are still there

### Requirement: Uninstalling deletes everything of jen's
`jen uninstall` SHALL ask for confirmation, and do nothing unless the user answers `y`; without a terminal on stdin it SHALL fail. On `y`, on Linux, it SHALL remove every container, volume and network that's jen's, the egress proxy's included, the settings and jen's images, every version of the registry's included, without needing the runtime to start, carrying on past a failure and reporting each one. It SHALL leave alone the registry's images of a repository whose image the environment names. On macOS it SHALL instead stop jen's machine and delete its folder, which holds all of those. When `jen` was installed globally with npm, it SHALL then uninstall the `jen-ai` package; otherwise it SHALL say how the command remains.

#### Scenario: Uninstalling
- **WHEN** the user runs `jen uninstall` with two roots, a sub-agent and a workspace, and answers `y`
- **THEN** no container, volume, network or image of jen's is left, `<name>-egress` and `<name>-out` included, and the settings are gone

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
