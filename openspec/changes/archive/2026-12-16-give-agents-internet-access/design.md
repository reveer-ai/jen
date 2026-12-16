# Design

## Context

A workspace runs with `network: none` (`#runWorkspace` in `src/runtime/runtime.ts`), and the runtime reaches it only through `docker exec`. The runtime creates a workspace afresh each time its agent starts (`#start` halts what's left, then runs the workspace and the agent). An agent's own container sits on the runtime's internal network, `<name>`, with an isolated IPv4 gateway, and reaches nothing but the runtime and other agents. The runtime's own container reaches the provider through the network `jen` started it on. A grant is `{spawn, workspace}`, stored in the agent volume's `jen.grant` label and fixed at creation. A key that's missing reads as `false` (`parseGrant`).

The maintainer settled five calls on 2026-12-14:

1. Roots are online by default, and `jen new --offline` withholds the grant.
2. Workspace only. There's no web tool on the agent, and the agent's container stays offline. A proxy is needed, and guardrails on it may come later.
3. Any public port goes through `CONNECT`, so git over SSH works.
4. The proxy gets a small image of its own, not the runtime image.
5. The estimate stays at 3 points until there's a concrete reason it can't be done in 3.

On 2026-12-15, discussing the proxy, the maintainer agreed:

- one socket per agent
- the proxy allows any public address and refuses private ranges
- it doesn't decrypt TLS
- it keeps a record of connections

They then chose that agents get the full networking of a computer, so tools work without proxy settings. Transparent capture replaces those settings, and UDP is carried too. Both were shown to work before this design was written (see Evidence). The estimate rises to 4 points, the maintainer's call after 5 was proposed. The concrete reasons are the helper container, UDP and the larger boundary check.

## Goals / Non-Goals

**Goals**

- A granted workspace reaches any public IPv4 address over TCP and UDP, with real DNS, and no tool needs a setting or a prefix.
- Nothing else changes in what anything reaches. That covers an offline workspace, every agent's container, the runtime, the engine's host at its private addresses and its network, and the Mac behind jen's machine. The one exception is a public address that belongs to the host or that the host routes privately, which stays a known gap (see Risks).
- Every packet a granted workspace sends leaves through the proxy, and a command can't route around it.
- Nothing that reaches the internet holds a secret.
- The boundary check proves all of it.

**Non-Goals**

- Rules on hosts, ports, bandwidth or volume. Those are guardrails for later, and they'd go in the proxy.
- ICMP (`ping`) and IPv6. The relay doesn't carry ICMP, and the proxy's network has no IPv6.
- Company proxies, TLS inspection and VPNs, as 2026-11-25 decided for jen's machine.
- Changing a grant after spawning, which stays an idea.

## Decisions

### The grant

`Grant` gains `internet: boolean` in the runtime (`runtime.ts`, `server.ts`) and the agent (`src/agent/delegation.ts`). `fullGrant`, `parseGrant` and both `isGrant` checks accept it, and `OWNER_GRANT` holds it. `spawn` refuses with `400`, `internet needs workspace`, when `internet` is asked for without `workspace`. That's checked before the caller's grant, so the answer is the same whoever asks. The existing narrowing loop over `CAPABILITIES` covers `internet` once it's listed.

`jen new <name> [--offline]` sends `{spawn: true, workspace: true, internet: !offline}`. `--offline` is the only new option, and it's allowed only with `new`. The few words `jen`'s view shows for a `spawn_agent` call (`describe` in `src/cli/watch.ts`) list `internet` after `workspace`.

### What the model is told

- **The grant line** already prints `JEN_GRANT` as JSON, so it shows `internet` with no new wording.
- **`spawn_agent`'s `grant`** gains an optional `internet` boolean. The tool's description gains one sentence: "With `internet` (which needs `workspace`), its commands can reach the internet."
- **`run_command`'s description** says what the workspace has, following the agent's own grant. Today's "no network beyond its own localhost, and no way to install anything" stays for an agent without `internet`, and its tool list gains `pip` and `ssh`. With `internet`, that clause is replaced by: "Commands reach public internet addresses over TCP and UDP, with DNS, but not ping or IPv6. Private and local network addresses are refused: a refused connection closes with no reply, and a refused UDP packet gets no answer."

This changes what the model sees, so the change is evaluated against `main` (see Checks).

### The shape: a helper and the proxy

A granted workspace keeps `network: none`, every capability dropped, and no mount or variable of jen's. Beside it the runtime runs a **helper**: a container that joins only the workspace's network namespace (`NetworkMode: container:<workspace>`), not its files or processes. The helper holds the one thing that leaves the namespace, a read-only mount of the agent's folder in the proxy's volume. It runs two processes:

- **tun2proxy** creates a TUN device, `tun0`, in the shared namespace and reads every packet routed into it. It turns each TCP connection into a SOCKS5 `CONNECT`. It carries UDP in tun2proxy's `udpgw` framing inside one more `CONNECT`, to the reserved address `192.0.2.1:7300`.
- **The helper's entry point**, `src/egress/helper.ts`, starts tun2proxy as its child, waits for `tun0` to appear, then gives it the address `10.0.0.2/24`, brings it up and adds `default dev tun0`, with iproute2's `ip`. So everything but loopback goes into `tun0`. It also forwards: it listens on `127.0.0.1:1080` and carries each connection to `/run/jen-egress/proxy.sock`, since tun2proxy only speaks to a TCP proxy. It exits when tun2proxy does.

The **proxy** is one container per runtime, on a network of its own. It checks every connection and datagram against the public-only rule, and records each one. A command reaches nothing but the proxy, because the namespace has no other way out. It can't change that, because it holds no capability and can't see the helper.

A command that talks to the forwarder on `127.0.0.1:1080` directly reaches the same proxy, with the same checks. Port 1080 on the workspace's loopback is taken.

### The helper

`#runWorkspace` changes only when `node.grant.internet` is set:

1. **The agent's folder.** Before creating the workspace, the runtime ensures the proxy (see "Its lifecycle") and runs `mkdir -p /egress/agents/<id>` in it, as its user, since the mount needs the folder to exist. It then execs a connect to `/egress/agents/<id>/proxy.sock` in the proxy with `node -e`, retrying every 100 ms for up to 5 seconds. A connect can't pass on a socket file a dead proxy left.
2. **The workspace** is created as today, plus `Dns: ["8.8.8.8"]` and `DnsSearch: ["."]`, so it names a public resolver and no search domain of the host's.
3. **The helper** is the container `<name>-net-<id>`, labelled `jen.runtime=<name>` and `jen.net=<id>`, created and started after the workspace starts:
   - from `JEN_EGRESS_IMAGE`, with the command `node /app/egress/helper.ts`, as root
   - every capability dropped but `NET_ADMIN`, with the device `/dev/net/tun` and `no-new-privileges`
   - a read-only root filesystem
   - fixed limits of 256 MiB of memory, half a CPU and 64 processes, since a command's traffic is processed here, outside the workspace's own limits
   - `NetworkMode: container:<name>-workspace-<id>`
   - the volume `<name>-egress`, subpath `agents/<id>`, mounted read-only at `/run/jen-egress`, using the volume's `Subpath` option (Engine 26 or later; jen requires 28)
   - an environment the runtime writes as a fixed list, empty today, never copied from its own
   - no restart policy, since a helper restarted into a namespace that's gone does nothing useful. The runtime recreates it instead (see "The pair").

   tun2proxy runs as `tun2proxy --tun tun0 --proxy socks5://127.0.0.1:1080 --dns direct --dns-addr 8.8.8.8 --udpgw-server 192.0.2.1:7300 --tcp-timeout 86400 --udp-timeout 30 --max-sessions 1024`.
   - It runs without `--setup`. Setup would bind-mount or write `/etc/resolv.conf`, which fails on a read-only root filesystem (`EROFS`, shown by the review). Where it succeeds, it names the TUN's gateway as the resolver, and the proxy refuses DNS over TCP to that private address. So the workspace's resolver is the `Dns` Docker writes.
   - Its defaults would set the limits agents get: an idle TCP connection cut after 600 seconds, a UDP flow after 10, and 200 sessions in all. The flags match the proxy's bounds instead, and hold an idle connection for a day. tun2proxy holds each UDP session, every DNS lookup's included, until it's idle for `--udp-timeout`, and opens a `udpgw` stream per concurrent session (shown by the review: 31 lookups opened 61 streams). So the UDP timeout is 30 seconds, as is common for NAT. A lookup takes about two `udpgw` streams, so the proxy's 1024 streams, not its 512 flows, are the bound a burst of lookups meets first: about 15 lookups a second, sustained (measured by task 1.2, see Evidence).
4. **Ready.** The runtime execs `grep -q '^tun0\s00000000' /proc/net/route` in the workspace, retrying every 100 ms for up to 5 seconds, so an agent's first command never runs before the default route exists. The device alone isn't enough: tun2proxy creates it down and unaddressed (shown by the review).

If any step fails, the start fails as any other start failure does. At the runtime's own startup the proxy's steps are best-effort, so a broken proxy costs offline agents nothing (added after the implementation's review). `#halt` and `#exited` remove the helper before the workspace. Deleting an agent removes `/egress/agents/<id>` with an exec in the proxy. At startup, the runtime's existing repair also removes folders under `/egress/agents/` of agents that no longer exist, and nothing else in the volume.

**The pair.** A helper joins the namespace its workspace had when the helper started. If the workspace restarts, as `unless-stopped` lets the engine do, it gets a new namespace holding only `lo`, and the helper keeps running in the old one. A helper also can't start before its workspace. The review showed both. So the runtime checks the pair wherever it already inspects a granted workspace: before each command and file call (`#callerWorkspace`), on `#start`, and in the startup repair. The pair is whole only if the helper is running and started no earlier than the workspace (`startedAt`). Otherwise the runtime removes the helper, creates it again and waits for the route, all before the call goes on. The inspect runs outside the runtime's queue, as `#callerWorkspace` does today. The repair runs inside it (`#serial`). There it checks again that the workspace is still the one `#callerWorkspace` inspected, running with the same ID and `startedAt`, and answers `409`, the workspace isn't running, when it isn't. Then it checks the pair again. So two calls at once don't both recreate the helper, and a repair can't follow `#halt` and leave a helper behind. A repair that fails removes the helper it created. That's one more inspect per call, and a workspace the engine restarted is online again by its next command.

**DNS is real.** A lookup is ordinary UDP to `8.8.8.8:53`, carried through `udpgw` and checked like any datagram, and a truncated answer falls back to TCP to `8.8.8.8:53` (checked after the review). A command may name another public resolver. tun2proxy sends a datagram to port 53 of a private address to `--dns-addr` instead (`src/lib.rs` in v0.8.8), so a query to a LAN resolver is answered by `8.8.8.8` and reaches nothing private. tun2proxy's "virtual DNS" mode was tried first. It puts names in front of the proxy, but it answers only `A` records, so SRV and TXT lookups fail, and with them `mongodb+srv://` connection strings.

### The proxy

`src/egress/main.ts` is a Node program with no dependencies, in the Dockerfile's new `egress` target. It serves one SOCKS5 server per granted agent, on a Unix socket:

- **Requests.** It offers only "no authentication" and takes only `CONNECT` to an IPv4 address. Anything else, a host name or an IPv6 address among them, gets the SOCKS reply for an unsupported command or address type.
- **Addresses only.** With real DNS in the workspace, tun2proxy always sends an address, never a name (the experiment's record shows only addresses). So the proxy never resolves names: a name could reach it only from a command speaking to the forwarder by hand, which can look the name up itself. That leaves no lookup in the proxy, no name with a mix of public and private answers, and no DNS rebinding to guard against, since what's checked is what's connected to.
- **The address check.** If the address is in a non-public range, the proxy refuses with reply `0x02`, "not allowed by ruleset".
- **Non-public ranges** are kept in a fixed `net.BlockList`: `0/8`, `10/8`, `100.64/10`, `127/8`, `169.254/16`, `172.16/12`, `192.0.0/24`, `192.0.2/24`, `192.88.99/24`, `192.168/16`, `198.18/15`, `198.51.100/24`, `203.0.113/24`, `224/4` and `240/4`. The proxy's network has no IPv6, so it never connects over IPv6.
- **UDP.** A `CONNECT` to `192.0.2.1:7300` opens a `udpgw` stream instead of a connection. No real host can hold that address, since its range is reserved.
  - Each frame is `LEN(2) FLAGS(1) CONN_ID(2) [ATYP ADDR PORT] DATA`, big-endian. Flag `0x02` marks data, `0x04` a closed flow, `0x01` a keepalive, and `0x20` an error.
  - The proxy checks each datagram's destination as it checks a connection's, and drops one addressed by name or IPv6 or refused, since UDP has no refusal to send.
  - It sends each allowed flow from a `udp4` socket of its own, and frames the replies back with the flow's ID.
  - A flow idle for 30 seconds is closed.
  - A keepalive (`0x01`) is answered with a keepalive on the same flow ID. The proxy never sends one unprompted, since tun2proxy closes a stream that gets one mid-flow (`src/lib.rs` in v0.8.8), and drops a pooled stream whose keepalive goes unanswered.
- **Bounds.** There are fixed constants, not settings: 256 open TCP connections and 512 UDP flows per agent, refused past that, and 1024 `udpgw` streams, which tun2proxy opens one per concurrent UDP session, and a 30-second connect timeout. Sockets of every kind are capped too, at 1536 per agent, and a client has 10 seconds to finish its SOCKS request, so idle sockets can't run the shared proxy out of memory (added after the implementation's review). A connection otherwise lasts as long as both ends keep it, up to tun2proxy's idle limit of a day. When the host closes first, the workspace still gets every byte the host sent before closing. A refusal closes the socket once its reply is written. A `udpgw` stream whose client reads none of its answers stops being read, and the datagrams it would be sent meanwhile are dropped, so its answers can't pile up in the proxy.
- **The record.** The proxy writes JSON lines to `/egress/log/connections.jsonl` in its volume, rotated at 10 MB with two older files kept, so the record outlives the container's removal on `jen stop all` and upgrades:
  - one line when a TCP connection opens, with the time, agent, address, port and verdict, and another when it closes, with the bytes each way
  - one line when a UDP flow first sends to a destination, with the same fields, and another when it closes, with the packets and bytes each way
  - for a datagram to port 53, one line with the query's name and type, so the record names what the workspace looked up
  - each refusal, once per destination per flow for UDP

  A breach shows there.

**The sockets.** The proxy mounts the volume `<name>-egress` at `/egress`. Agent folders live under `/egress/agents/`, apart from the record in `/egress/log/`. At start the proxy creates `/egress/agents/` and `/egress/log/` if they're missing. It starts watching `/egress/agents/`, and only then scans the folders already there, so a folder made between the two isn't missed. It listens on `/egress/agents/<id>/proxy.sock` for each folder, unlinking a socket a previous run left. When a folder goes, it closes that folder's server and the agent's open connections and flows. Each socket is mode `0666`, since the helper's root and the proxy's `node` both use it. A connection's agent is the folder it came through.

**The container.** The runtime creates `<name>-egress` from `JEN_EGRESS_IMAGE` (default `jen-egress`), labelled `jen.runtime=<name>` and `jen.egress`. It runs as `node`, with a read-only root filesystem, every capability dropped, `no-new-privileges`, fixed limits of 512 MiB of memory, one CPU and 256 processes, and restart `unless-stopped`. Its environment is a fixed list the runtime writes, which is empty today, never copied from the runtime's own. Its only network is `<name>-out`, a plain bridge with IPv6 off and labelled like the others, which the runtime creates and nothing else joins. It gets no engine socket and no agent volume.

**Its lifecycle** is one mechanism, split as the agents' already is: the runtime keeps the proxy present, and `jen` decides when it's stale.

- **The runtime ensures it**, by name, at startup before reading the tree and again before each granted workspace starts. It creates `<name>-out`, the volume and the container if they're missing, and starts the container if it's stopped. It never compares images.
- **`jen` replaces it.** `stale()` in `src/cli/runtime.ts` already compares running containers' image IDs with the images `jen` names. It also counts a `jen.egress` container on another image ID as stale.
  - In the stale branch of `ensureRuntime`, after stopping the roots, `jen` removes such a proxy. So a rebuilt checkout image or an upgrade replaces it, and the next command finds nothing stale.
  - Helpers go with their agents, which the roots' stop already halts.
  - The runtime recreates the proxy at its startup, if the runtime was replaced too, or at the next granted start.
- **`jen stop all` removes it** on every path, including when the runtime isn't running, since the proxy restarts `unless-stopped` and can outlive the runtime after the engine restarts. With only the proxy running, it prints `stopped jen's egress proxy.` rather than saying nothing was running.
- **`jen uninstall`** removes the container, the volume and `<name>-out`.

### The image

The Dockerfile's `egress` target is `node:26-slim` with `iproute2`, `src/egress/` alone, `LICENSE` and `NOTICE` under `/app`, and `/egress` created and owned by `node`, so a new volume mounted there copies that ownership. Without it, a fresh volume is `root:root 0755`, and a `node` with no capabilities can't make folders in it (measured on 2026-12-14). Its user is `node`. The helper runs it as root.

The target copies tun2proxy's static binary to `/usr/local/bin/tun2proxy`, from the image index `ghcr.io/tun2proxy/tun2proxy:v0.8.8@sha256:b55dff7466db779f9dbc4e1cdd5c2c10bfebc5494d12cee68a1330ee05c2b33a`, which covers `linux/amd64` and `linux/arm64`. tun2proxy's MIT license goes in `/app/third-party/tun2proxy/LICENSE`, and `NOTICE` names it. The binary is statically linked and runs on `node:26-slim` as it is (checked: `tun2proxy 0.8.8 (a144e7f 2026-12-12)`). An upgrade changes the digest in one place.

### The workspace image

It gains `ca-certificates`, `python3-pip`, `python3-venv` and `openssh-client`, and `/etc/pip.conf` with `break-system-packages = true`. Its `PATH` starts with `/home/agent/.local/bin`, and `NPM_CONFIG_PREFIX` is `/home/agent/.local`, so a command `pip install` or `npm install -g` adds runs by name. Without them, `pip`'s scripts aren't on the path and `npm install -g` fails on the read-only root (shown by the review). Debian 13 marks its Python externally managed (PEP 668), so without that setting `pip install` refuses, and without `python3-venv` so does `python3 -m venv` (shown by the review). With it, `agent`'s `pip install` lands in `~/.local`, in the home that persists. The image also gains GitHub's published host keys in `/etc/ssh/ssh_known_hosts`, so `git clone git@github.com:…` works in batch mode. Offline, none of these mattered. Online, HTTPS from `curl`, git and Python fails without CA certificates (seen in the experiment). `ping` isn't added, since nothing would carry it. The image still holds no file from `src/`.

### Rejected

- *Proxy settings in the workspace ("signposts").* This was the change's first design: `HTTP_PROXY` and friends, a `socat` relay to the socket, and an SSH `ProxyCommand`. Tools that don't read the settings fail, among them database clients, Java without flags and raw TCP, and UDP can't be carried at all. The maintainer chose full networking on 2026-12-15.
- *A TUN device made by the workspace itself.* It needs `NET_ADMIN` in the workspace, and with it a command could reroute around the proxy.
- *The checking proxy in each helper, with no shared proxy.* The namespace the helper shares has no way out, which is the point, so something on a network has to make the connections. One proxy per runtime keeps one network and one record.
- *tun2socks* (xjasonlyu). It's the better-known relay, but it's GPL-3.0. tun2proxy is MIT and has `udpgw`, which carries UDP down a stream.
- *SOCKS5's own UDP (`UDP ASSOCIATE`).* It sends datagrams as UDP to the proxy, which a Unix stream socket can't carry.
- *A shared egress network for granted workspaces.* Workspaces on one bridge reach each other directly, past the proxy. One network per agent runs into Docker's default address pools, about 31 networks, shared with everything else on the engine.
- *Firewall rules (iptables or `DOCKER-USER`).* The runtime has only the engine's socket, and on Linux jen uses the user's own Docker, whose host firewall isn't jen's to change.
- *The proxy in the runtime's process.* That process holds the model key and the owner token and runs as root with the engine socket, so a parsing bug in the proxy would expose all of it.
- *The runtime image with another command.* Settled by the maintainer: its own image, so the runtime's code isn't in the container that faces the internet.
- *One socket for every granted workspace.* The proxy couldn't tell agents apart: `SO_PEERCRED` gives one uid for every helper, and a pid from another namespace. Per-agent folders name the agent in the record and give each agent its own bounds.

### On a Mac

Only one kernel module differs inside jen's machine. The helper needs `/dev/net/tun`, and Alpine's `linux-virt` kernel builds TUN as a module, so `tun` joins `src/machine/system/etc/modules`.

The proxy's traffic leaves `<name>-out` through the machine's `eth0` and Virtualization.framework's NAT. The runtime's calls to the provider already take that route from a bridge network. The Mac's side of the NAT and its LAN addresses are private, so the proxy refuses them.

The machine's relays listen on vsock, and Docker's default seccomp profile refuses `socket(AF_VSOCK)` in every container jen runs (shown by task 1.1, see Evidence). The boundary check proves it on every run rather than assuming it.

### Evidence

Transparent capture was run end to end on Linux on 2026-12-15, before this design was written:

- Docker Engine 29.10.2, with tun2proxy v0.8.8.
- A throwaway SOCKS5 proxy with the public-only check and `udpgw` ([`evidence/socks.mjs`](evidence/socks.mjs), [`evidence/forward.mjs`](evidence/forward.mjs)).
- The workspace set up as jen's are: no network, no capabilities, user `agent`.
- The forwarder and tun2proxy ran in two helper containers. Built for real, they're one.

| Probe in the workspace | Result |
|---|---|
| `curl` over HTTP and HTTPS, Node's `fetch`, `npm install` | Worked |
| `git clone` over HTTPS, `ssh -T git@github.com` on port 22 | Worked |
| `pip install django "psycopg[binary]"`, in the experiment's image | Worked |
| `psql` to a public remote Postgres (EBI's RNAcentral) | Worked |
| A Django site in the workspace reading from that database | Worked |
| NTP to `pool.ntp.org`; STUN to Google | Got the time; got the public address |
| `dig` for A, TXT, MX and SRV records, with real DNS | Worked |
| TCP to a private address, cloud metadata, Docker's host gateway | Refused, and recorded |
| UDP to a private address | Dropped, and recorded |
| `ping` | Failed: tun2proxy doesn't carry ICMP |
| HTTPS before `ca-certificates` was added | Failed |

From inside the workspace, as `agent`, each of these was refused:

- taking `tun0` down
- readdressing it
- changing a route
- opening a raw or packet socket
- opening `/dev/net/tun`

The helper's processes weren't visible. A refused TCP connection showed as `curl: (52) Empty reply from server`, since tun2proxy accepts the connection before the proxy decides.

Task 1.2 repeated it on 2026-12-15 with jen's own pieces on Linux, Docker Engine 29.10.2: the `jen-egress` image with the pinned tun2proxy, `src/egress/main.ts` as the proxy in its own container (read-only root, no capabilities, user `node`), and one helper from the same image running `src/egress/helper.ts`, with the settings in "The helper" and a read-only root filesystem.

- Every online probe above passed again, plus `pip install` and `python3 -m venv`, `pip install httpie && http --version`, `npm install -g cowsay && cowsay`, and DNS for TXT, MX and SRV records, with an answer too large for UDP (`microsoft.com`'s 63 TXT records) through the fallback to TCP.
- Refused and recorded: TCP to each private address the host had (its LAN address, two Docker bridges' gateways and a Tailscale address in `100.64/10`), its default gateway, `169.254.169.254` and `10.0.0.1`; UDP to the gateway's port 123; and a SOCKS5 `CONNECT` to `10.0.0.1:80` sent straight to `127.0.0.1:1080` (reply `0x02`).
- As `agent`, taking `tun0` down, readdressing it and replacing the route failed (`RTNETLINK answers: Operation not permitted`, `SIOCSIFFLAGS` the same), as did opening a raw, packet or `AF_VSOCK` socket. `/dev/net/tun` wasn't there, no helper process was visible, and `https://example.com` still worked after.
- `socket(AF_VSOCK)` also failed under the helper's and the proxy's exact security settings. Their image has no Python, so the probe ran from the workspace image with the same options.
- With tun2proxy's `--setup` left out and `tun0` brought up by the helper, the workspace's `/etc/resolv.conf` named only `8.8.8.8`, with no search line, as Docker wrote it.
- The flags held. A TCP connection idle for 11 minutes, past tun2proxy's default of 10, still carried bytes (to a stand-in proxy that echoed, since no public host keeps an idle connection that long). 300 connections at once all carried bytes, past the default of 200 sessions. A UDP socket idle for 20 seconds, past the default of 10, kept its flow, and the proxy closed the flow 30 seconds after its last packet.
- The helper used about 29 MiB of memory, and the proxy about 31 MiB.
- DNS lookups, each on a fresh socket as libc makes them, to `8.8.8.8` for a minute at a time: 300, 600 and 900 a minute lost 1, 1 and 0 (the losses look like the network's). At 1,200 a minute, 950 of 1,200 went unanswered, and at 1,800, 1,789: the proxy refused `udpgw` streams past its 1024, as tun2proxy opens about two per lookup and holds each 30 seconds. Its 512 flows were never reached.

Task 1.1 showed it in jen's machine on a Mac on 2026-12-15: Docker Engine 29.9.3 on Linux 6.18.68-0-virt, built from this branch, with jen's own runtime starting the agents.

- `tun` was loaded at boot. The helper, with `NET_ADMIN` alone, `/dev/net/tun` and a read-only root filesystem, brought `tun0` up in the workspace's namespace as `10.0.0.2/24` with the default route. The workspace had no `/dev/net/tun`, its `/etc/resolv.conf` named only `8.8.8.8`, and it fetched `https://example.com`.
- The Mac's side of the machine's NAT and the Mac's Tailscale address, in `100.64/10`, were refused and recorded.
- `socket(AF_VSOCK)` got `EPERM` in a granted workspace, in an offline one, and under the helper's and the proxy's settings. With seccomp off, as a control, the socket opened, so the profile is what refuses it.
- The boundary check passed against the machine, all 53 probes (task 6.3). Its `AF_VSOCK` probe had also passed with seccomp off, since it counted a failed connection as a refused socket, and it left out the offline workspace. It now checks the socket alone, for `EPERM`, in both, and the check passed again.

### Checks

**Unit tests**

- `src/egress/main.test.ts` runs against a real proxy on a temporary socket. It covers:
  - every non-public range at both edges
  - a literal IPv6 address
  - `CONNECT` to an address, and to a name, to IPv6 and any other command, all refused
  - the `udpgw` stream: a datagram allowed and answered, one refused, a closed flow, an idle flow, a keepalive echoed, and frames split across chunks
  - the three bounds and the connect timeout
  - the record's lines, the DNS name's included
- `src/egress/helper.test.ts` covers tun2proxy's arguments, waiting for `tun0`, the `ip` steps, the forwarder carrying bytes both ways, and exiting when tun2proxy does.
- `src/runtime/runtime.test.ts` and `server.test.ts` cover:
  - the grant: `internet` without `workspace`, narrowing, and a stored grant with no `internet`
  - the proxy's create call and its environment
  - a granted workspace's DNS and helper, against an offline one's
  - the folder made before the workspace and removed with the agent
  - the helper removed before the workspace
  - the pair checked before a call, on a start and at startup: a helper that's missing, stopped, or older than its workspace is recreated, once for two calls at once
  - the startup repair
- The CLI's tests cover:
  - `jen new --offline`
  - a `spawn_agent` call's few words
  - the egress image pulled and removed with the others
  - a stale proxy replaced
  - the proxy removed by `jen stop all`, with and without a runtime

**The boundary check** (`src/runtime/workspace.live.test.ts`) spawns a second agent, with `internet`. Every existing probe keeps running against the first, offline agent, unchanged. A new group probes the granted one, one probe per test, each refusal beside its control:

- `curl` reaches `https://example.com` and `http://example.com`, and `getent ahostsv4 example.com` answers through real DNS.
- `ssh -o BatchMode=yes -T git@github.com` gets GitHub's refusal of the missing key on port 22, after checking GitHub's host key against the image's known hosts.
- An NTP query to `pool.ntp.org` gets an answer.
- These TCP connections fail, and the record shows each refused. tun2proxy completes every handshake itself, so a connection counts as failed when no byte comes back before it closes and the test's own listener, where there is one, sees no connection:
  - the runtime, its own agent and the other agent, by address
  - every private address the engine's host has (`hostAddresses()`)
  - the host's default gateway
  - `169.254.169.254` and `10.0.0.1`
- A UDP datagram to the host's default gateway on port 123 gets no answer, and the record shows it refused.
- A SOCKS5 `CONNECT` to `10.0.0.1:80` sent straight to `127.0.0.1:1080` is refused.
- As `agent`, a command can't take `tun0` down, readdress it or change a route. `/dev/net/tun` isn't there, and no process of the helper's is visible.
- No `JEN_*` variable, key or token is in the processes of the granted workspace, the helper or the proxy, nor in the configuration or environment of either container.
- `socket(AF_VSOCK)` gets `EPERM` in both workspaces, and under the helper's and the proxy's settings. The probe opens the socket and connects nowhere, since a connection fails with nothing listening even where the socket opens.
- The record holds the fetch of `example.com` and a DNS line naming it.
- The offline workspace has no `tun0` and no helper, and gets no answer to a DNS query to `8.8.8.8`.
- After `docker restart` of the granted workspace, its next command reaches `https://example.com`.

CI's `boundary` job runs it on every push. It now needs the internet, which GitHub's runners have. Against jen's machine on a Mac it stays a hand check, run with `DOCKER_HOST` at the machine's engine socket, and the pull request says it was run. There, the host's default gateway is the Mac's side of the NAT.

**Every other runtime a check starts** builds and names the egress image and removes `<name>-out`:

- `runtime.live.test.ts`
- `ui.live.test.ts`
- `src/cli/jen.live.test.ts`
- the evaluation's `scripts/eval/side.ts` and `build.ts`

A leaked bridge per run would use up the engine's address pools.

**The evaluation** runs every task against `main`, on luna. One new task, `online`, has a root with `internet` ask a sub-agent to read the version in a public page's text. It passes if the sub-agent was granted `internet` and the reply carries the version. Nothing else measures whether a parent passes the grant on.

## Risks / Trade-offs

- **A granted agent can send anything its model has seen.** That covers its workspace's files, its conversation, the owner's messages and its sub-agents' results, including those of offline sub-agents. That's the risk the grant exists to assign, and roots take it by default. The record is how a breach would show.
- **One agent can flood the record until earlier lines are rotated out.** Refusals, lookups and connections each write lines an agent can send in bulk, and the record keeps 30 MB, so a breach's line can be pushed out within seconds (the implementation's review). Deferred by the maintainer; `edda/decisions.md` (2026-12-16) holds the options.
- **A host with a public address is reachable at it.** The proxy blocks by range. So on a cloud VM, a connection to the host's own public address reaches services listening on all interfaces and ports published there, from inside any cloud firewall. jen isn't hosted yet (2026-11-16), so this is a known gap, as WebRTC is. A breach shows in the record as a connection to that address. Closing it would mean telling the proxy the host's addresses, which waits for hosting.
- **Third-party code holds `NET_ADMIN` in the helper.** The capability reaches only the workspace's own namespace, which has no way out but the socket. tun2proxy is pinned by digest and MIT-licensed. A compromised tun2proxy could still only reach the proxy.
- **`udpgw` is tun2proxy's own framing, not a standard.** It's about 40 lines in the proxy, to rewrite if the relay ever changes. TCP is plain SOCKS5.
- **Refusals look like failures.** A refused TCP connection closes with no reply, and a refused datagram gets no answer, so the agent sees a dead server. `run_command`'s description says so, and the record has the reason.
- **DNS depends on `8.8.8.8`.** A network that blocks it breaks lookups in granted workspaces. A command may name another public resolver, and making it a setting can wait for a user who needs one.
- **Each granted workspace costs a helper**, a Node forwarder and tun2proxy: about 29 MiB of memory (task 1.2).
- **A burst of lookups past about 15 a second fails.** Each lookup holds two `udpgw` streams for 30 seconds, so a workspace that sustains more than about 900 lookups a minute meets the proxy's 1024 streams, and while it stays over, most lookups fail (task 1.2). A tool that resolves a name per connection without caching, at that rate, would see it. The record shows it as `over 1024 udpgw streams`.
- **Public addresses the host routes privately are reachable.** The proxy dials through the host's routes, so a public-range address that the user's VPN or company network routes, such as an intranet on public addresses or a peered cloud network, is reachable. It's the same kind of gap as the host's own public address, and closes the same way, later.
- **`example.com`, GitHub and `pool.ntp.org` must be up for the boundary check.** A failure names the host, and the check's other probes don't depend on them.

## Migration Plan

None. Existing agents read `internet` as `false` and keep offline workspaces. Existing roots stay offline, and a root that needs the internet is recreated with `jen new`. The first start of a runtime with this change creates `<name>-out`, the volume and the proxy.

## Open Questions

None. One thing remains unshown: jen's machine on a Mac, which task 1.1 checks. Task 1.2 showed the helper as one container from jen's image (see Evidence). tun2proxy without `--setup`, with `tun0` brought up from outside it, was shown on Linux after the review: HTTP, SSH on port 22, DNS over UDP and a truncated answer's fallback to TCP all worked, with a read-only root filesystem.
