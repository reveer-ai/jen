## ADDED Requirements

### Requirement: A workspace with internet reaches public addresses with no setup
When its agent's grant has `internet`, a command in the workspace SHALL reach any public IPv4 address over TCP on any port and over UDP, and SHALL resolve names of every record type through `8.8.8.8`, with no proxy setting, prefix or variable in the workspace. A server on the workspace's own loopback SHALL be reached directly. Every connection and datagram SHALL pass through its helper and the proxy, as `agent-egress` says.

#### Scenario: Fetching a page
- **WHEN** a command in a granted workspace runs `curl -sf https://example.com` and `curl -sf http://example.com`
- **THEN** both exit `0`

#### Scenario: Names
- **WHEN** a command in a granted workspace runs `getent ahostsv4 example.com`
- **THEN** it prints a public IPv4 address

#### Scenario: SSH
- **WHEN** a command in a granted workspace runs `ssh -o BatchMode=yes -T git@github.com`
- **THEN** GitHub's host key checks against the image's known hosts, and GitHub answers, refusing the missing key

#### Scenario: UDP
- **WHEN** a command in a granted workspace sends an NTP query to `pool.ntp.org:123`
- **THEN** it gets an answer

#### Scenario: Loopback stays direct
- **WHEN** a command in a granted workspace starts a server on `localhost:8000` and fetches from it with `curl`
- **THEN** the fetch succeeds, and the proxy records nothing for it

#### Scenario: No settings
- **WHEN** a command in a granted workspace lists its environment
- **THEN** no `HTTP_PROXY`, `HTTPS_PROXY`, `ALL_PROXY` or `NO_PROXY` variable appears, in either case

#### Scenario: A proxy that can't serve the agent
- **WHEN** the runtime can't make the agent's folder in the proxy, can't connect to its socket within 5 seconds, or doesn't see the default route through `tun0` within 5 seconds
- **THEN** the start fails as any failed start does, and the agent is stopped

### Requirement: A command can't steer around its helper
In a granted workspace, a command SHALL NOT be able to change `tun0`, its addresses or the namespace's routes, open `/dev/net/tun`, open a raw or packet socket, or see any process of the helper's.

#### Scenario: Tampering
- **WHEN** a command, as `agent`, tries to take `tun0` down, give it another address, or replace the default route
- **THEN** each attempt fails, and the next `curl -sf https://example.com` still succeeds

#### Scenario: Looking for the helper
- **WHEN** a command lists every process it can see and looks for `/dev/net/tun`
- **THEN** no process of the helper's appears, and `/dev/net/tun` doesn't exist

#### Scenario: The forwarder
- **WHEN** a command sends a SOCKS5 `CONNECT` to `10.0.0.1:80` straight to `127.0.0.1:1080`
- **THEN** it's refused

### Requirement: A granted agent's folder goes with it
Deleting an agent whose grant has `internet` SHALL remove its folder in the proxy's volume. A runtime's startup SHALL remove helpers whose workspace isn't running and folders of agents that don't exist, and nothing else in the proxy's volume.

#### Scenario: Deleting the agent
- **WHEN** a granted agent is deleted
- **THEN** its folder in the proxy's volume is gone, and the proxy no longer listens for it

#### Scenario: A folder left behind
- **WHEN** the runtime starts with a folder in the proxy's volume for an agent that doesn't exist
- **THEN** the folder is removed, and the proxy's record is kept

## MODIFIED Requirements

### Requirement: A workspace has no network
A workspace container SHALL be attached to no network. Without `internet`, it SHALL have only its own loopback. With `internet`, it SHALL also have `tun0`, whose only way out is its helper. A command SHALL NOT be able to reach the runtime, any agent, another workspace, the engine's host at its private addresses, or any non-public address. A public address that belongs to the host, or that the host routes privately, is reachable: a known gap until jen is hosted. A workspace whose agent hasn't `internet` SHALL NOT reach the internet either.

#### Scenario: Reaching out
- **WHEN** a command in a workspace without `internet` tries to connect to the runtime, its own agent, or a host on the internet
- **THEN** each connection fails

#### Scenario: Reaching jen online
- **WHEN** a command in a granted workspace connects to the runtime, its own agent, another agent, any private address of the engine's host, the host's default gateway, `169.254.169.254` or `10.0.0.1`
- **THEN** each connection gets no byte back before it closes, a listener the check runs at the address sees no connection, and the proxy records each refused

#### Scenario: Private UDP online
- **WHEN** a command in a granted workspace sends a UDP datagram to the host's default gateway on port 123
- **THEN** it gets no answer, and the proxy records it refused

#### Scenario: An offline workspace
- **WHEN** an agent's grant has `workspace` and not `internet`
- **THEN** its workspace's only interface is `lo`, no helper runs for it, and a DNS query to `8.8.8.8` gets no answer

#### Scenario: Its own loopback
- **WHEN** a command starts a server on a loopback port in the background and then fetches from it
- **THEN** the fetch succeeds

### Requirement: The workspace image holds the agent's tools and none of jen
Workspaces SHALL run from a workspace image of its own, named by `JEN_WORKSPACE_IMAGE` (default `jen-workspace`), holding Node, bash, git, python3 with `pip` and `venv`, `ps`, `kill`, `curl`, ripgrep, jq, CA certificates, and an SSH client with GitHub's published host keys, and no file from `src/`. `pip install` and `npm install -g` by `agent` SHALL install into `/home/agent/.local`, despite Debian marking its Python externally managed, and what they install SHALL run by name. Its user SHALL be `agent` with home `/home/agent`.

#### Scenario: The tools are there
- **WHEN** a command runs `node --version && git --version && python3 --version && pip --version && rg --version && jq --version && curl --version && ssh -V && ps -p $$ && test -s /etc/ssl/certs/ca-certificates.crt`
- **THEN** it exits `0`

#### Scenario: Installing a Python package
- **WHEN** a command in a granted workspace runs `pip install six && python3 -c 'import six'`, and another runs `python3 -m venv v && v/bin/pip install six`
- **THEN** both exit `0`

#### Scenario: Running what was installed
- **WHEN** a command in a granted workspace runs `pip install httpie && http --version`, and another runs `npm install -g cowsay && cowsay hi`
- **THEN** both exit `0`

#### Scenario: No jen code
- **WHEN** the workspace image is built
- **THEN** it contains no file from `src/`

### Requirement: run_command's description says how the workspace works
`run_command`'s description SHALL say that each command runs in bash in the home directory, which persists; what the workspace has, its tools including `pip` and `ssh`, and whether commands reach the internet, following the agent's grant: with `internet`, public addresses over TCP and UDP with DNS, but not ping or IPv6, with private and local addresses refused, a refused connection closing with no reply and a refused UDP packet getting no answer, and without it, no network beyond its own localhost and no way to install anything; that the call returns the command's exit code and output once it ends, unless a message arrives first, when the command carries on in the background and its output comes as a message from its job; that `background` returns at once, to carry on with other work while it runs; that commands in one response run at the same time, so dependent commands are chained with `&&`; that the timeout defaults to 10 minutes and is at most 60; that a process meant to keep running, such as a server, is started detached with `&` and its output redirected; that output is capped at about 8 KB, so large output belongs in a file, and output cut anyway is saved whole; that a command is limited to 64 KB as sent, escaping included, so files are written with `write_file`; that file changes use `write_file` or `edit_file` rather than shell quoting or heredocs; and that `stop_command` kills a job.

#### Scenario: The model is told the limits
- **WHEN** an agent with `workspace` calls the model
- **THEN** `run_command`'s description says a message moves the command to the background, names `background`, `&&`, the 10-minute default, the 60-minute maximum, the 8 KB output cap, the 64 KB command limit, `write_file` and `edit_file`

#### Scenario: An agent with internet
- **WHEN** an agent with `workspace` and `internet` calls the model
- **THEN** `run_command`'s description says commands reach public addresses over TCP and UDP with DNS, not ping or IPv6, and what a refused connection and a refused UDP packet look like

#### Scenario: An agent without internet
- **WHEN** an agent with `workspace` and not `internet` calls the model
- **THEN** `run_command`'s description says commands have no network beyond localhost and no way to install anything

### Requirement: The boundary live check
With Docker running, a live check SHALL start a runtime with placeholder model settings, spawn one agent with `workspace` and another with `workspace` and `internet`, and call the command route and the file route with their tokens. It SHALL fail if any scenario of this capability's boundary, lifecycle, timeout, background, cut, read bound, file round-trip, file reach, mode or file bound fails against the first agent's real workspace container, or if any scenario of `A workspace has no network`, `A workspace can't reach jen`, `A workspace with internet reaches public addresses with no setup` or `A command can't steer around its helper` or `agent-egress`'s `The runtime keeps a granted workspace and its helper together` (with `docker restart` of the workspace) fails against the agent its WHEN names: the first for an offline workspace, the second for a granted one. It SHALL also fail if `socket(AF_VSOCK)` succeeds in either workspace, the helper or the proxy's container; if the configuration, environment or any process's environment of the helper or the proxy holds the model key, the endpoint, the owner token, any agent's token or any `JEN_*` variable; or if the proxy's record lacks the granted agent's fetch of `example.com` and its lookup of the name. It SHALL need no model credentials, and CI SHALL run it on every push, with the internet reachable.

#### Scenario: The boundary holds
- **WHEN** the boundary live check runs with Docker
- **THEN** every probe passes, or the check fails naming the one that didn't

#### Scenario: CI
- **WHEN** a commit is pushed
- **THEN** CI builds the four images and runs the boundary live check
