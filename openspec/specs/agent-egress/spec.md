# agent-egress Specification

## Purpose
How a workspace whose agent has `internet` reaches the public internet and nothing else: a helper that captures all of the workspace's traffic and carries it to one egress proxy per runtime, which connects only to public IPv4 addresses and records every connection, flow and lookup, while holding nothing of jen's.

## Requirements

### Requirement: The runtime runs one egress proxy
The runtime SHALL run one egress proxy, the container `<name>-egress`, from the image `JEN_EGRESS_IMAGE` (default `jen-egress`), on a network of its own, `<name>-out`: a bridge that isn't internal, has IPv6 off, and that nothing else joins. At startup, before it reads the tree, and before each workspace whose agent has `internet` starts, the runtime SHALL create the network, the volume `<name>-egress` and the container if any is missing, and SHALL start the container if it's stopped. A failure at startup SHALL NOT keep the runtime from starting: the next granted start SHALL fail instead. Each SHALL be labelled `jen.runtime=<name>`, and the container also `jen.egress`.

#### Scenario: A first start
- **WHEN** a runtime named `jen` starts on an engine with nothing of jen's
- **THEN** the network `jen-out`, the volume `jen-egress` and a running container `jen-egress` exist, and the container's only network is `jen-out`

#### Scenario: A proxy removed while the runtime runs
- **WHEN** the proxy's container is removed and then a granted agent starts
- **THEN** the runtime creates the proxy again before the agent's workspace, and the workspace reaches the internet

### Requirement: Each granted workspace has a helper that holds its only way out
For each workspace whose agent has `internet`, the runtime SHALL run a helper, the container `<name>-net-<id>`, from `JEN_EGRESS_IMAGE`, that shares only the workspace's network namespace. The helper SHALL have every capability dropped but `NET_ADMIN`, the device `/dev/net/tun`, no new privileges, a read-only root filesystem, no restart policy, and fixed limits of 256 MiB of memory, half a CPU and 64 processes. It SHALL mount only the agent's folder in the proxy's volume, read-only. It SHALL create `tun0` in the namespace, route all but loopback into it, and carry each TCP connection and each UDP datagram to the proxy through the agent's socket, keeping an idle TCP connection for a day and an idle UDP flow for 30 seconds. The workspace SHALL name `8.8.8.8` as its only resolver, with no search domain. The runtime SHALL start the helper after the workspace and remove it before the workspace, and a start SHALL wait until the workspace's default route goes through `tun0`, for up to 5 seconds.

#### Scenario: A granted start
- **WHEN** an agent with `workspace` and `internet` starts
- **THEN** its workspace and its helper run, the workspace's interfaces are `lo` and `tun0`, and its `/etc/resolv.conf` names only `8.8.8.8`

#### Scenario: An offline start
- **WHEN** an agent with `workspace` and not `internet` starts
- **THEN** no helper runs for it, and its workspace's only interface is `lo`

#### Scenario: Stopping
- **WHEN** a granted agent stops
- **THEN** its helper and its workspace are removed, the helper first

#### Scenario: An idle connection
- **WHEN** a command in a granted workspace holds a TCP connection to a public host open, idle, for 15 minutes
- **THEN** the connection is still open

### Requirement: The runtime keeps a granted workspace and its helper together
Before each command or file call to a granted workspace, on each start, and at its own startup, the runtime SHALL check that the workspace's helper is running and started no earlier than the workspace. When it isn't, the runtime SHALL remove the helper, create it again and wait for the route, before the call goes on, doing so once however many calls find the pair broken at once, and never after the agent has been stopped.

#### Scenario: The workspace restarted
- **WHEN** a granted workspace is restarted by the engine, and then a command runs in it
- **THEN** the runtime recreates the helper first, and the command reaches `https://example.com`

#### Scenario: Two calls at once
- **WHEN** two commands are sent to a granted workspace at once just after the engine restarted it
- **THEN** the helper is recreated once, and both commands reach `https://example.com`

#### Scenario: The helper died
- **WHEN** a granted workspace's helper has exited, and then a command runs in the workspace
- **THEN** the runtime recreates the helper first, and the command reaches `https://example.com`

### Requirement: Nothing on the way out holds anything of jen's
Neither the proxy's container nor a helper SHALL get an engine socket, an agent's volume or a state volume, and each SHALL get an environment the runtime writes as a fixed list, never copied from its own. The proxy SHALL run as a user other than root, with a read-only root filesystem, every capability dropped, no new privileges, and fixed limits of 512 MiB of memory, one CPU and 256 processes. The `jen-egress` image SHALL hold `src/egress/` and no other file from `src/`, tun2proxy's binary from a pinned digest with its license, and SHALL give `/egress` to the proxy's user, so a new volume mounted there is writable by it.

#### Scenario: Looking for a secret
- **WHEN** the configuration and environment of the proxy and a helper, and every process's environment in each, are read
- **THEN** none holds the model key, the endpoint, the owner token, any agent's token or any `JEN_*` variable

#### Scenario: Its image
- **WHEN** the `jen-egress` image is built
- **THEN** it contains `src/egress/` and no other file from `src/`, `tun2proxy --version` prints `0.8.8`, and tun2proxy's license is in `/app/third-party/tun2proxy/LICENSE`

### Requirement: The proxy serves each granted agent on a socket of its own
The proxy SHALL listen on `/egress/agents/<id>/proxy.sock` in its volume for each folder `<id>` under `/egress/agents/`, including folders made while it runs, with mode `0666`, replacing a socket file a previous run left. When a folder is removed, it SHALL stop listening there and close that agent's open connections and flows. It SHALL create `/egress/agents/` and `/egress/log/` when they're missing. The agent a connection comes from SHALL be the folder it came through.

#### Scenario: A new folder
- **WHEN** a folder `/egress/agents/a1b2c3d4e5f6` is made while the proxy runs
- **THEN** within 5 seconds the proxy accepts connections on `/egress/agents/a1b2c3d4e5f6/proxy.sock`

#### Scenario: A removed folder
- **WHEN** an agent's folder is removed while it holds an open connection
- **THEN** the connection is closed, and nothing accepts connections for that agent

#### Scenario: A fresh volume
- **WHEN** the proxy starts on an empty volume
- **THEN** it creates `/egress/agents/` and `/egress/log/`, and serves a folder made right after

#### Scenario: After a restart
- **WHEN** the proxy restarts with two folders in its volume, each holding the socket its previous run left
- **THEN** it listens on both folders' sockets

### Requirement: The proxy connects only to public IPv4 addresses
The proxy SHALL speak SOCKS5 with no authentication, take `CONNECT` to an IPv4 address on any port, and answer any other command or address type, a host name or an IPv6 address among them, with SOCKS's reply for it, never resolving a name. It SHALL refuse with reply `0x02` when the address is in `0.0.0.0/8`, `10.0.0.0/8`, `100.64.0.0/10`, `127.0.0.0/8`, `169.254.0.0/16`, `172.16.0.0/12`, `192.0.0.0/24`, `192.0.2.0/24`, `192.88.99.0/24`, `192.168.0.0/16`, `198.18.0.0/15`, `198.51.100.0/24`, `203.0.113.0/24`, `224.0.0.0/4` or `240.0.0.0/4`, and SHALL connect only to the address it checked.

#### Scenario: A public host
- **WHEN** a client sends `CONNECT` to `93.184.215.14:443`, a public address
- **THEN** the proxy replies `0x00` and carries bytes both ways

#### Scenario: Any port
- **WHEN** a client sends `CONNECT` to port 22 of one of GitHub's public addresses
- **THEN** the proxy replies `0x00` and carries bytes both ways

#### Scenario: A private address
- **WHEN** a client sends `CONNECT` to `10.0.0.1:80`, `169.254.169.254:80` or `127.0.0.1:80`
- **THEN** the proxy replies `0x02` and connects to nothing

#### Scenario: A host name
- **WHEN** a client sends `CONNECT` to `example.com:443`
- **THEN** the proxy replies `0x08`, resolves nothing and connects to nothing

#### Scenario: The range's edges
- **WHEN** a client asks for `172.15.255.255`, `172.16.0.0`, `172.31.255.255` and `172.32.0.0`
- **THEN** only `172.16.0.0` and `172.31.255.255` are refused

#### Scenario: IPv6
- **WHEN** a client sends `CONNECT` to the IPv6 address `::1`
- **THEN** the proxy replies `0x08` and connects to nothing

### Requirement: The proxy carries UDP to public addresses
A `CONNECT` to `192.0.2.1:7300` SHALL open a `udpgw` stream, framed as `LEN(2) FLAGS(1) CONN_ID(2) [ATYP ADDR PORT] DATA`, big-endian, instead of a connection. The proxy SHALL send each data frame's datagram to its destination only when the destination is an IPv4 address that passes the same check as a connection's, and SHALL drop it otherwise. It SHALL frame each reply back with its flow's ID and source, close a flow on a close frame, close a flow idle for 30 seconds, and answer a keepalive with a keepalive on the same flow ID, never sending one unprompted.

#### Scenario: A DNS lookup
- **WHEN** a client sends a data frame holding a DNS query to `8.8.8.8:53`
- **THEN** the proxy sends it, and frames the resolver's answer back with the flow's ID

#### Scenario: A private destination
- **WHEN** a client sends a data frame to `10.0.0.1:53`
- **THEN** nothing is sent, and no answer comes back

#### Scenario: A keepalive
- **WHEN** a client sends a keepalive frame on flow 7
- **THEN** the proxy sends back a keepalive frame on flow 7

#### Scenario: A frame across chunks
- **WHEN** a frame arrives split across two reads
- **THEN** the proxy handles it as one frame

### Requirement: The proxy's bounds are fixed
The proxy SHALL hold at most 256 open TCP connections and 512 UDP flows per agent, and at most 1024 `udpgw` streams, counted apart from both, refusing one more of any. It SHALL hold at most 1536 open sockets per agent, of every kind, and SHALL close a socket that hasn't finished its SOCKS request within 10 seconds. It SHALL give up a connection to a host after 30 seconds with reply `0x04`. None SHALL be a setting.

#### Scenario: Too many connections
- **WHEN** an agent holds 256 open connections and asks for one more
- **THEN** the proxy refuses it, and the 256 stay open

#### Scenario: A host that doesn't answer
- **WHEN** a connection to a public address gets no answer
- **THEN** the proxy replies `0x04` after 30 seconds

#### Scenario: A client that never finishes its request is closed
- **WHEN** a client connects to the agent's socket and sends half a request
- **THEN** the proxy closes the socket after 10 seconds

### Requirement: The proxy records every connection, flow and lookup
The proxy SHALL write JSON lines to `/egress/log/connections.jsonl` in its volume, rotated at 10 MB with two older files kept, so the record outlives the container. It SHALL write a line when a TCP connection opens, holding the time, the agent, the address, the port and its verdict, and another when it closes, holding the bytes each way. It SHALL write the same for a UDP flow's first datagram to a destination and its close, with packets and bytes each way. For a datagram to port 53, it SHALL write the query's name and type. It SHALL write each refusal, once per destination per flow for UDP.

#### Scenario: A refusal is recorded
- **WHEN** agent `a1b2c3d4e5f6` asks for `CONNECT` to `10.0.0.1:80`
- **THEN** the record holds a line with that agent, address and port, refused

#### Scenario: A lookup is recorded
- **WHEN** a command in a granted workspace runs `getent ahostsv4 example.com`
- **THEN** the record holds a line with the agent and the name `example.com`

#### Scenario: The record outlives the proxy
- **WHEN** a granted agent fetches a page, and then the user runs `jen stop all`
- **THEN** the record in the `<name>-egress` volume still holds the connection
