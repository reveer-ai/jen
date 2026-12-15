# Tasks

## 1. Claims the design rests on

The experiment on 2026-12-15 showed transparent capture on Linux, on Engine 29.10.2 (see the design's Evidence). Earlier, on 2026-12-14, a review showed that a Unix socket in a read-only `Subpath` mount connects from a `--network none` container with no capabilities, and that `socket(AF_VSOCK)` gets `EPERM` under the default seccomp profile.

- [ ] 1.1 In jen's machine on a Mac, show that a helper with `NET_ADMIN` and `/dev/net/tun` brings up `tun0` in a workspace's namespace once `tun` is in `src/machine/system/etc/modules`, and that `socket(AF_VSOCK)` fails in a container. Write the results in the design's Evidence, with the engine's version. If `AF_VSOCK` opens there, stop and bring it to the maintainer before going on.
- [x] 1.2 Build a first `jen-egress` image with the pinned tun2proxy and the forwarder, and run one helper from it beside a workspace, with a read-only root filesystem. Show the experiment's probes still pass and the tamper attempts still fail. Show that tun2proxy without `--setup`, with `tun0` brought up by the entry point, leaves `/etc/resolv.conf` naming only `8.8.8.8`, and that its timeout and session flags hold. Measure the helper's memory, and how many DNS lookups a minute a workspace can make before one is dropped. Correct the design where any of it differs.

## 2. The grant

- [x] 2.1 In `src/runtime/runtime.ts`, add `internet` to `Grant`, `CAPABILITIES`, `OWNER_GRANT`, `fullGrant` and `parseGrant`, and refuse `internet` without `workspace` with `400` before the caller's grant is checked. In `server.ts`, accept `internet` in `isGrant` and in the error naming a grant's shape. Unit tests in `runtime.test.ts` and `server.test.ts` cover each scenario of `agent-runtime`'s two grant requirements.
- [x] 2.2 In `src/agent/delegation.ts`, accept and keep `internet` from `JEN_GRANT`, and add it to `spawn_agent`'s `grant` with the description's sentence. In `src/agent/workspace.ts`, make `run_command`'s description follow the grant: keep "no network beyond its own localhost, and no way to install anything" for an agent without `internet`, replace it with the design's sentence for one with it, and add `pip` and `ssh` to the tools it lists. Unit tests cover both descriptions and the grant's parsing.
- [x] 2.3 In `src/cli/roots.ts` and `main.ts`, add `jen new <name> --offline`, and print the usage for `--offline` anywhere else. In `src/cli/watch.ts`, list `internet` in a `spawn_agent` call's few words. Update `src/cli/fake-runtime.ts` and the CLI's tests.

## 3. The proxy, the helper and their image

- [x] 3.1 Add `src/egress/main.ts` as the design's "The proxy" says: a socket per folder under `/egress/agents/`, watched, replacing a stale socket, closing a removed folder's server, connections and flows, creating `agents/` and `log/` and watching before scanning; SOCKS5 `CONNECT` to IPv4 addresses only, refusing names; the address check against the fixed ranges; `udpgw` on `192.0.2.1:7300`; the bounds; the record, DNS names included, rotated in the volume. Its header comment says why the check is of the address connected to. Start from `evidence/socks.mjs`.
- [x] 3.2 Add `src/egress/helper.ts`: start tun2proxy with the design's arguments, wait for `tun0`, bring it up with its address and the default route, forward `127.0.0.1:1080` to `/run/jen-egress/proxy.sock`, and exit when tun2proxy does.
- [x] 3.3 Add `src/egress/main.test.ts` and `helper.test.ts` as the design's Checks says.
- [x] 3.4 Add the Dockerfile's `egress` target: `node:26-slim` with `iproute2`, `src/egress/` with `LICENSE` and `NOTICE` under `/app`, tun2proxy's binary from the pinned index digest with its license under `/app/third-party/tun2proxy/`, the license label, `/egress` owned by `node`, user `node`. Name tun2proxy in `NOTICE`. CI's image builds and the release's `images` matrix gain `egress`.

## 4. The runtime runs them

- [x] 4.1 In `src/runtime/docker.ts` and `fake-docker.ts`, let `createNetwork` make a plain bridge as well as the internal one. Let a container take, as far as each isn't already there: a volume's subpath mounted read-only, a network mode of `container:<name>`, a device, an added capability, DNS servers and search domains, a command, a user, a read-only root filesystem, dropped capabilities, no restart policy, and memory, CPU and process limits outside the sandbox. `docker.test.ts` checks each request.
- [x] 4.2 In `src/runtime/runtime.ts` and `main.ts`, take `JEN_EGRESS_IMAGE` (default `jen-egress`). Ensure `<name>-out`, the volume `<name>-egress` and the container `<name>-egress` as the design's "Its lifecycle" says, at startup before reading the tree and before each granted workspace. Unit tests cover a first start, a restart that finds them, a stopped proxy, and a proxy removed while the runtime runs.
- [x] 4.3 For a granted agent, follow the design's "The helper": the folder and socket check, the workspace's DNS, the helper, and the wait for the default route through `tun0`, not the device alone. Remove the helper before the workspace in `#halt` and `#exited`, and remove the folder when the agent is deleted. Check the pair, as the design's "The pair" says, in `#callerWorkspace`, `#start` and the startup repair, repairing inside `#serial` after checking again that the workspace is the one inspected (`409` if not) and removing a helper a failed repair created, and at startup remove folders of agents that don't exist. Unit tests cover a granted start against an offline one, each step failing, stopping, deleting, a helper missing, stopped or older than its workspace, and the startup repair leaving the record alone.

## 5. The command, the images and the machine

- [x] 5.1 In `src/cli/settings.ts` and `runtime.ts`, name the egress image as the others are, pass `JEN_EGRESS_IMAGE` to the runtime, and pull and remove it with them. `stale()` counts a `jen.egress` container on another image ID as stale, and the stale branch of `ensureRuntime` removes it after stopping the roots, so the next command stops nothing. `jen stop all` removes the proxy's container on every path, a runtime or none, and with only the proxy running prints `stopped jen's egress proxy.` `jen uninstall` removes it, `<name>-egress` and `<name>-out`. Update `fake-docker.ts` and the CLI's tests for each scenario of the `jen-command` delta.
- [x] 5.2 Add `ca-certificates`, `python3-pip`, `python3-venv`, `openssh-client`, `/etc/pip.conf` with `break-system-packages = true`, `PATH` starting with `/home/agent/.local/bin`, `NPM_CONFIG_PREFIX=/home/agent/.local`, and GitHub's published host keys in `/etc/ssh/ssh_known_hosts` to the workspace target.
- [x] 5.3 Add `tun` to `src/machine/system/etc/modules`.

## 6. Checks

- [x] 6.1 In `src/runtime/workspace.live.test.ts`, spawn the granted agent beside the offline one, keep every existing probe on the offline one, and add the probes the design's Checks lists, counting a refused TCP connection as one that gets no byte back, and whose address, where the check listens, sees no connection. Update the file's header comment.
- [x] 6.2 Make every other runtime a check starts build and name the egress image and remove `<name>-out`: `src/runtime/runtime.live.test.ts`, `ui.live.test.ts`, `src/cli/jen.live.test.ts`, and `scripts/eval/side.ts` and `build.ts`. Update the hand-check recipe in `edda/environment.md` the same way.
- [ ] 6.3 Run the boundary check against jen's machine on a Mac by hand, with `DOCKER_HOST` at its engine socket, and say so in the pull request.
- [x] 6.4 Add the evaluation task `online` to `scripts/eval/tasks.ts`, as the design's Checks says. Run every task against `main` on luna, commit the run to `evals/`, and act on what it shows.
- [x] 6.5 Run `npm run check`, `npm test` and `npm run test:live`.

## 7. Record and docs

- [x] 7.1 In `edda/decisions.md`, log this change's decisions under its date, transparent capture over proxy settings among them. Mark 2026-11-11's "The workspace has no network" and 2026-11-10's "agents lose internet access" superseded in part, and say 2026-11-16's offline agents stand. Correct 2026-12-12's entry to name only 2026-11-11, saying in it that it was corrected and why. Log the known gaps: a host's own public address, and public addresses the host routes privately, such as through a VPN. The 2026-11-11 entry no longer points to an idea in `ideas.md`.
- [x] 7.2 Update `edda/environment.md` for the fourth image, `JEN_EGRESS_IMAGE`, the pinned tun2proxy and how to upgrade it, the boundary check's needing the internet, and the runtime's API grant shape.
- [x] 7.3 Update `docs/architecture.html` to show the proxy, a granted workspace's helper and its path out.
- [ ] 7.4 Set JEN-41's estimate to 5 points in Linear, once the maintainer agrees.
