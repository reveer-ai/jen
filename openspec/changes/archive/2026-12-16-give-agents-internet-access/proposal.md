# Proposal

## Why

Nothing an agent does reaches the internet. The workspace has had no network since 2026-11-11, and the agent's own container has been offline since 2026-11-16. So an agent can't `npm install`, `pip install`, `git clone`, read a web page, or point an app at a hosted database. Agents need these to build apps with web frameworks and open-source kits. On 2026-12-12 the maintainer made internet access a Foundation must-have by the end of 2026, as a grant a parent chooses to pass to its sub-agent. [JEN-41](https://linear.app/reveer/issue/JEN-41) builds it.

The offline decisions had a reason. An online agent holds the owner's data, reads content that can carry instructions, and has a way to send data out, all in one place. The grant decides which agents take that risk. Nothing else that the offline design protects is opened, apart from one known gap that waits for hosting: a public address that belongs to the host or that the host routes privately, such as through a VPN.

## What Changes

- **A third capability, `internet`.** It's a boolean beside `spawn` and `workspace`, stored, narrowed and fixed at creation as they are. The owner holds it. A grant may hold `internet` only if the caller's grant does, and only together with `workspace`: a spawn asking for `internet` without `workspace` gets `400`. An agent stored before `internet` existed reads it as `false`, so every existing agent stays offline.
- **Roots are online by default.** `jen new <name>` creates a root with `{"spawn": true, "workspace": true, "internet": true}`, and `jen new <name> --offline` leaves `internet` out. Below the root, each parent's model decides per sub-agent through `spawn_agent`'s grant.
- **Only the workspace's commands get the internet, and they get all of it that's public.** As far as its commands can tell, a granted workspace has an ordinary network: TCP to any public address and port, UDP (DNS, NTP, STUN, QUIC), and real DNS. No tool needs a setting or a prefix, so npm, pip, git over HTTPS and SSH, curl, `psql` and an app's own database driver all work. `ping` and IPv6-only hosts don't. The agent's own container stays offline on its internal network, and no web tool is added to the agent.
- **Every packet still leaves through one checkpoint.** A small helper container beside each granted workspace gives the workspace a virtual network card. The helper runs the third-party relay [tun2proxy](https://github.com/tun2proxy/tun2proxy), whose only way out is a socket to jen's egress proxy. The proxy runs in a container of its own, from a new image, `jen-egress`. It holds no secret, connects only to public addresses, and records every connection and DNS lookup. The workspace keeps no network, no capability and no setting of its own. Guardrails such as per-host rules may come later, and they'd go in the proxy.
- **Everything else stays out of reach.** That covers the runtime and the model key, the owner token, every agent's container, token and conversation, other agents' workspaces, the engine's host at its private addresses and its network, cloud metadata, and on a Mac, the Mac behind jen's machine.
- **The agent is told.** Its grant line and `spawn_agent`'s grant name `internet`, so a parent knows it can pass it on and a child knows whether it has it. `run_command`'s description says whether the workspace reaches the internet, and what a refused connection looks like.
- **`jen` shows it** in the few words its view gives a `spawn_agent` call, beside `workspace` and `spawn`.
- **The workspace image gains what online work needs:** CA certificates, `pip` and `venv` that install into the home, and an SSH client.
- **The boundary check proves both sides.** It keeps proving everything it proves today against an offline workspace. It also probes a granted workspace: what it reaches over TCP, UDP and DNS, what it doesn't, that its commands can't steer around the helper, and that nothing on the path holds a secret.
- **The estimate rises from 3 points to 4.** Transparent capture, UDP and the helper are the concrete reasons 3 no longer holds. The maintainer set 4 rather than the 5 first proposed: the added work is mostly the agents', and a point sizes the maintainer's effort.

*Alternative: proxy settings in the workspace ("signposts").* `HTTP_PROXY` and an SSH `ProxyCommand` cover the tools that read them. They don't cover a database client, Java without flags, raw TCP or anything over UDP, so an app against a hosted Postgres would fail. On 2026-12-15 the maintainer chose that agents get the full networking of a computer, and transparent capture was then shown to work (see the design).

*Alternative: a web tool on the agent, or both.* A tool on the agent would be a second path out, in the container that holds the agent's token and conversation, and it would do no more than `curl` in the workspace. Settled by the maintainer on 2026-12-14: workspace only. A web tool for agents without a workspace is kept in `ideas.md`.

*Alternative: package registries only.* The maintainer leans toward general access, and a list of hosts would need upkeep. Per-host rules can be added to the proxy later without changing anything else.

*Alternative: roots offline by default.* Grants are fixed at creation, so a root that later needs `npm install` would have to be recreated, losing its conversation and files. Settled by the maintainer on 2026-12-14: online by default, with `--offline`.

## Capabilities

### New Capabilities

- `agent-egress`: the egress proxy and each granted workspace's helper. What the proxy lets through and refuses, what each holds, how a workspace reaches the proxy, and what the proxy records.

### Modified Capabilities

- `agent-runtime`: a grant's capabilities gain `internet`, which needs `workspace` and never exceeds the caller's.
- `agent-workspace`: a workspace with `internet` reaches public addresses, over TCP and UDP, through its helper and the proxy and nothing else. One without keeps today's offline boundary. The workspace image gains CA certificates, `pip` and SSH. The boundary check covers both.
- `agent-delegation`: the agent's grant line, `spawn_agent`'s grant and `run_command`'s description name `internet`.
- `jen-command`: `jen new` grants `internet` unless given `--offline`. jen pulls, replaces, removes and uninstalls the egress image and the proxy's resources with its others.
- `jen-release`: a release publishes `jen-egress` for both architectures with the other images.
- `jen-machine`: jen's machine loads the `tun` module, so a helper can have `/dev/net/tun` on a Mac.

## Impact

- **New code:** `src/egress/`, holding the proxy and the helper's entry point, and the Dockerfile's `egress` target, which also carries the tun2proxy binary at a pinned digest.
- **Runtime code:** `src/runtime/runtime.ts` (the grant; the proxy's container, network and volume; each granted workspace's helper and DNS), `server.ts` (grant validation), `main.ts` (`JEN_EGRESS_IMAGE`), and `docker.ts` and `fake-docker.ts` (a non-internal network, a volume subpath mount, a shared network namespace, a device, an added capability, DNS servers, a command).
- **Agent code:** `src/agent/delegation.ts` and `workspace.ts`, for the grant and what the model is told. This changes what the model sees, so it's evaluated against `main`.
- **Command code:** `src/cli/roots.ts` (`--offline`), `runtime.ts` and `settings.ts` (the egress image), `watch.ts` (a `spawn_agent` call's few words), `uninstall.ts` (the proxy's resources).
- **Images:** the new `jen-egress`, and the workspace image's CA certificates, `pip` and SSH.
- **jen's Mac machine:** the `tun` kernel module, in `src/machine/system/etc/modules`.
- **Checks and CI:** `src/runtime/workspace.live.test.ts`, the other runtimes that checks start, the release's image builds, the evaluation, and a hand run of the boundary check against jen's machine on a Mac.
- **Record:** `edda/decisions.md` (2026-11-11's offline workspace superseded in part, 2026-11-16's offline agents standing, 2026-12-12's entry corrected to say so, and this change's own calls), `edda/environment.md` (images, the boundary check, third-party code), and `docs/` views of the architecture.
