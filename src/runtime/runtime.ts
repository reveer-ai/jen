// The tree of agents on one Docker engine. Docker holds the only record: each
// agent is a labelled volume, and each run of it is a container. The runtime
// keeps nothing of its own, so it can be restarted at any moment and read the
// tree back.
//
// An agent with the workspace grant also has a workspace: a volume of its own
// and a sandboxed container with no network, where the runtime runs the
// agent's commands and reads and writes its files. The workspace follows
// what's done to its agent: it's started before the agent and removed after
// it. It's labelled jen.workspace, not jen.agent, so nothing that reads the
// tree mistakes it for an agent.
//
// A workspace whose agent also has the internet grant keeps no network of its
// own. Beside it runs a helper, a container sharing only its network
// namespace, which routes everything but loopback into a TUN device and on,
// through a socket in the agent's folder of the egress volume, to the egress
// proxy: one container per runtime, on a network of its own, that connects
// only to public addresses and records what it carries (src/egress/). A
// helper joins the namespace its workspace had when it started, so the pair
// is checked wherever a granted workspace is used, and the helper recreated
// when the workspace has restarted since.
//
// A caller is the owner (null) or an agent, named by its ID and the hash of
// the token it authenticated with. The owner is every agent's ancestor and has
// every capability; a root agent's parent is the owner. On the wire the
// owner's ID is "owner" and the runtime's is "runtime", which no agent has.

import { createHash, randomBytes } from "node:crypto";
import http from "node:http";
import net from "node:net";
import { DockerError, type Container, type Docker, type ExecEnd } from "./docker.ts";
import { isAllowed, MODELS } from "./models.ts";
import {
  FILE_MS,
  FILE_READ_BOUND,
  GRACE_MS,
  HOME,
  MAX_FILE,
  MAX_COMMANDS,
  MAX_TIMEOUT,
  parseHead,
  parseReport,
  READ_BOUND,
  READ_SCRIPT,
  SANDBOX,
  STATUS_MAX,
  STOPPED_MS,
  WRAPPER,
  WRITE_SCRIPT,
  type CommandResult,
  type Head,
} from "./workspace.ts";

export type Caller = { id: string; credential: string } | null;

// What an agent may do: start sub-agents, run commands in a workspace of its
// own, and have those commands reach the internet, which needs a workspace.
// Each key is a capability, and a key that's missing means false.
export interface Grant {
  spawn: boolean;
  workspace: boolean;
  internet: boolean;
}

const CAPABILITIES = ["spawn", "workspace", "internet"] as const satisfies readonly (keyof Grant)[];

export interface Agent {
  id: string;
  parent: string | null;
  // Fixed at its spawn. null only for an agent spawned before it had to be
  // named: a root before roots had names, or a sub-agent before sub-agents did.
  name: string | null;
  grant: Grant;
  // The model it runs on: its chosen one, or else its parent's, up to the
  // root, which runs on the default.
  model: string;
  state: "running" | "stopped";
}

// A model an agent's tree is offered, as the agent is given it in JEN_MODELS.
export interface OfferedModel {
  id: string;
  use: string;
}

// What a spawn may choose besides its grant and name: an agent's model for
// its sub-agent, or the owner's models offered to a new root's tree.
export interface Choice {
  model?: string;
  models?: string[];
}

export interface RuntimeOptions {
  docker: Docker;
  // JEN_RUNTIME_NAME. Every label, volume, container and network carries it.
  name: string;
  // The agent image, run with its default command.
  image: string;
  // The workspace image, run with its default command.
  workspaceImage: string;
  // The egress image: the proxy, with its default command, and each granted
  // workspace's helper.
  egressImage: string;
  // The default model, JEN_MODEL: what a root runs on, and every agent no
  // one chose a model for. The runtime's server holds the key and the
  // endpoint, which no agent is given.
  model: string;
  maxDepth: number;
  maxAgents: number;
  // Where an agent's protocol is served, given its container's name.
  agentURL?: (container: string) => string;
  // Resolves once an agent at url accepts connections, and rejects if it
  // never does.
  ready?: (url: string) => Promise<void>;
  // Asks the agent at url, with its token, to check now on the sub-agents
  // that owe it a reply.
  nudge?: (url: string, token: string) => Promise<void>;
}

// Where to reach a running agent's protocol, and its current token.
export interface Address {
  url: string;
  token: string;
}

// A refusal or failure the API reports with status. agent names an agent a
// failed spawn left behind.
export class RuntimeError extends Error {
  readonly status: number;
  readonly agent?: string;
  constructor(status: number, message: string, agent?: string) {
    super(message);
    this.name = "RuntimeError";
    this.status = status;
    this.agent = agent;
  }
}

// The owner's grant: every capability.
const OWNER_GRANT: Grant = { spawn: true, workspace: true, internet: true };
const MAX_RETRIES = 3;
// The address agents reach the runtime at, by its alias on their network.
const RUNTIME_URL = "http://runtime:8080";
const READY_MS = 30_000;
// The jen.mode label of a container that only serves reads of a stopped agent.
const READ_MODE = "read";
// The egress proxy's container, fixed: the proxy holds no secret and runs as
// node, bounded, apart from the workspaces whose traffic it carries.
const EGRESS = { user: "node", capAdd: [], memoryBytes: 512 * 2 ** 20, nanoCpus: 1e9, pids: 256 };
// A helper processes its workspace's traffic outside the workspace's limits,
// so it has fixed ones of its own. It runs as root with NET_ADMIN, which
// reaches only the workspace's namespace.
const HELPER = { user: "root", capAdd: ["NET_ADMIN"], memoryBytes: 256 * 2 ** 20, nanoCpus: 5e8, pids: 64 };
// The only resolver a granted workspace names, with no search domain of the
// host's. Its lookups go out as UDP through the proxy like any datagram.
const WORKSPACE_DNS = { servers: ["8.8.8.8"], search: ["."] };
// How long the proxy may take to serve an agent's socket, and a helper to
// route the workspace through tun0.
const EGRESS_MS = 5_000;
// What a root's name may be, so it can follow @ on a command line unquoted.
export const NAME = /^[a-z][a-z0-9-]{0,31}$/;
// The most characters a sub-agent's name may hold, once trimmed.
export const MAX_SUB_NAME = 64;
// IDs that name the owner and the runtime. Agent IDs are 12 hex characters,
// so neither can collide, and no route reaches either.
const RESERVED = new Set(["owner", "runtime"]);

interface Node {
  id: string;
  parent: string | null;
  name: string | null;
  grant: Grant;
  // The model chosen at its spawn, from its jen.model label, or null.
  model: string | null;
  // A root's offered models, from its jen.models label, or null for every
  // allowed one. Always null for a sub-agent.
  models: string[] | null;
  container?: Container;
}

// A container is alive while it runs, or while the engine restarts it after
// a crash. Any other state is left over and counts as stopped.
export const alive = (state: string) => state === "running" || state === "restarting";

export class Runtime {
  readonly #o: Required<RuntimeOptions>;
  // Tree operations run one at a time, in order.
  #queue: Promise<unknown> = Promise.resolve();
  // How many commands each workspace container is running, by its name.
  readonly #commands = new Map<string, number>();
  #onError: (error: unknown) => void = () => {};

  constructor(options: RuntimeOptions) {
    this.#o = {
      agentURL: (container) => `http://${container}:8080`,
      ready: (url) => waitForConnection(url),
      nudge: nudgeAgent,
      ...options,
    };
  }

  // Claims the runtime's name, joins its network, and repairs what a crash
  // left behind. hostname is the runtime's own container's ID.
  startup(hostname: string): Promise<void> {
    return this.#serial(async () => {
      const { docker, name } = this.#o;
      const self = await docker.inspectContainer(hostname);
      if (!self) throw new Error(`the runtime must run in a container, and none has the ID ${hostname}`);

      // Container names are unique on an engine, so holding this one is the lock.
      const claim = `${name}-runtime`;
      if (self.name !== claim) {
        const holder = await docker.inspectContainer(claim);
        if (holder && alive(holder.state)) {
          throw new Error(`another runtime named ${name} is running, in container ${holder.id.slice(0, 12)}`);
        }
        if (holder) await docker.removeContainer(holder.id);
        try {
          await docker.renameContainer(self.id, claim);
        } catch (error) {
          if (error instanceof DockerError && error.status === 409) throw new Error(`another runtime named ${name} claimed the name first`);
          throw error;
        }
      }

      if (!(await docker.inspectNetwork(name))) {
        try {
          await docker.createNetwork(name, { "jen.runtime": name });
        } catch (error) {
          if (!(error instanceof DockerError && error.status === 409)) throw error;
        }
      }
      if (!self.networks.includes(name)) await docker.connectNetwork(name, self.id, ["runtime"]);
      // The proxy's steps here are best-effort, so a proxy that can't be made
      // or reached costs offline agents nothing. Each granted start ensures it
      // again, and fails there.
      await this.#ensureEgress().catch(() => {});

      const { nodes, containers } = await this.#read();
      for (const c of containers) {
        if (!alive(c.state) || !nodes.has(c.labels["jen.agent"])) await docker.removeContainer(c.id);
      }
      // Detached: an agent whose parent is gone. Its subtree goes with it.
      for (const node of nodes.values()) {
        if (node.parent !== null && !nodes.has(node.parent) && nodes.has(node.id)) {
          for (const gone of subtree(nodes, node.id)) {
            await this.#remove(gone, { proxy: "best-effort" });
            nodes.delete(gone.id);
          }
        }
      }
      // A workspace is left running only beside its running agent, and kept
      // only while its agent exists. Its helper goes first.
      const granted = (node: Node | undefined): node is Node => !!node && running(node) && node.grant.workspace && node.grant.internet;
      const helpers = [`jen.runtime=${name}`, "jen.net"];
      for (const c of await docker.listContainers(helpers)) {
        const node = nodes.get(c.labels["jen.net"]);
        if (!granted(node) || c.name !== this.#helper(node.id)) await docker.removeContainer(c.id);
      }
      const workspaces = [`jen.runtime=${name}`, "jen.workspace"];
      for (const c of await docker.listContainers(workspaces)) {
        const node = nodes.get(c.labels["jen.workspace"]);
        if (!node || !running(node) || !node.grant.workspace || c.name !== this.#workspace(node.id)) await docker.removeContainer(c.id);
      }
      for (const v of await docker.listVolumes(workspaces)) {
        if (!nodes.has(v.labels["jen.workspace"])) await docker.removeVolume(v.name);
      }
      // A running granted workspace gets its helper back if it needs one. A
      // repair that fails here is left to the workspace's next call.
      for (const node of nodes.values()) {
        if (!granted(node)) continue;
        const workspace = await docker.inspectContainer(this.#workspace(node.id));
        if (!workspace || workspace.state !== "running") {
          await docker.removeContainer(this.#helper(node.id));
          continue;
        }
        if (!(await this.#pairWhole(node, workspace))) await this.#runHelper(node).catch(() => {});
      }
      // Folders in the proxy's volume of agents that are gone, and nothing
      // else there: the record stays.
      const keep = [...nodes.values()].filter((n) => n.grant.internet).map((n) => n.id);
      await this.#egressExec(["sh", "-c", 'cd /egress/agents && for d in *; do [ -d "$d" ] || continue; k=; for a in "$@"; do [ "$d" = "$a" ] && k=1; done; [ -n "$k" ] || rm -rf -- "$d"; done; echo ok', "sh", ...keep], "the proxy couldn't remove the folders of agents that are gone").catch(() => {});
    });
  }

  // The running agent whose current token is token, or undefined.
  async identify(token: string): Promise<Caller | undefined> {
    const credential = sha256(token);
    const { nodes } = await this.#read();
    for (const node of nodes.values()) {
      if (current(node, credential)) return { id: node.id, credential };
    }
    return undefined;
  }

  // What never changes about an agent while the runtime runs: its root, its
  // name and the model it runs on. Labels are fixed at creation and the
  // default for the runtime's life, so a caller may keep it. An agent the
  // runtime no longer holds is its own root, unnamed, on the default.
  async lookup(id: string): Promise<{ root: string; name: string | null; model: string }> {
    const { nodes } = await this.#read();
    let root = id;
    for (let p = nodes.get(id)?.parent ?? null; p !== null; p = nodes.get(p)?.parent ?? null) root = p;
    const node = nodes.get(id);
    return { root, name: node?.name ?? null, model: node ? this.#modelOf(nodes, node) : this.#o.model };
  }

  // grant may leave a capability out, which means false. The owner's spawn
  // names the root, which the user types, and may set the models its tree is
  // offered; an agent's names its sub-agent for people to read, and may
  // choose its model. The name is checked here, in the queue, so two spawns
  // of one root name can't both pass.
  spawn(caller: Caller, requested: Partial<Grant>, name?: string, choice: Choice = {}): Promise<Agent> {
    const grant = fullGrant(requested);
    // The same answer whoever asks, so it comes before the caller's grant.
    if (grant.internet && !grant.workspace) return Promise.reject(new RuntimeError(400, "internet needs workspace"));
    return this.#serial(async () => {
      const { nodes } = await this.#read();
      const parentId = authorize(nodes, caller);
      let models: string[] | null = null;
      let model: string | null = null;
      if (parentId === null) {
        if (name === undefined || !NAME.test(name)) {
          throw new RuntimeError(400, "a root agent's name must be 1 to 32 lowercase letters, digits and hyphens, starting with a letter");
        }
        if ([...nodes.values()].some((n) => n.parent === null && n.name === name)) throw new RuntimeError(409, `a root agent is already named ${name}`);
        if (choice.model !== undefined) throw new RuntimeError(400, "a root agent runs on the default model, so the owner's spawn takes no model");
        if (choice.models !== undefined) {
          const def = this.#o.model;
          if (choice.models.length === 0 || !choice.models.every(isAllowed) || !choice.models.includes(def)) {
            throw new RuntimeError(400, `models must be a list of allowed models holding the default, ${def}: jen allows ${MODELS.map((m) => m.id).join(", ")}`);
          }
          models = [...new Set(choice.models)];
        }
      } else {
        if (choice.models !== undefined) throw new RuntimeError(400, "only the owner sets the models a tree is offered");
        if (name === undefined || name.trim() === "") throw new RuntimeError(400, `name is required: 1 to ${MAX_SUB_NAME} characters on one line, saying what the sub-agent is for`);
        const trimmed = subAgentName(name);
        if (trimmed === undefined) {
          throw new RuntimeError(400, `name must be 1 to ${MAX_SUB_NAME} characters on one line, with something visible and no control or format characters, saying what the sub-agent is for`);
        }
        name = trimmed;
        if (choice.model !== undefined) {
          const offered = this.#offered(nodes, nodes.get(parentId)!).map((m) => m.id);
          if (!offered.includes(choice.model)) throw new RuntimeError(400, `model must be one of ${offered.join(", ")}`);
          model = choice.model;
        }
      }
      let parentGrant = OWNER_GRANT;
      let depth = 1;
      if (parentId !== null) {
        const parent = nodes.get(parentId)!;
        parentGrant = parent.grant;
        depth = depthOf(nodes, parent) + 1;
      }
      if (!parentGrant.spawn) throw new RuntimeError(403, "the caller may not spawn");
      for (const key of CAPABILITIES) {
        if (grant[key] && !parentGrant[key]) throw new RuntimeError(403, `the grant exceeds the caller's: ${key}`);
      }
      if (depth > this.#o.maxDepth) throw new RuntimeError(403, `the agent would be deeper than ${this.#o.maxDepth}`);
      if (nodes.size >= this.#o.maxAgents) throw new RuntimeError(403, `the runtime already holds ${this.#o.maxAgents} agents`);

      const node: Node = { id: randomBytes(6).toString("hex"), parent: parentId, name: name!, grant, model, models };
      nodes.set(node.id, node);
      try {
        await this.#o.docker.createVolume(this.#resource(node.id), {
          "jen.runtime": this.#o.name,
          "jen.agent": node.id,
          "jen.parent": node.parent ?? "",
          "jen.name": name!,
          "jen.grant": JSON.stringify(node.grant),
          ...(model === null ? {} : { "jen.model": model }),
          ...(models === null ? {} : { "jen.models": JSON.stringify(models) }),
        });
        if (node.grant.workspace) {
          await this.#o.docker.createVolume(this.#workspace(node.id), { "jen.runtime": this.#o.name, "jen.workspace": node.id });
          await this.#runWorkspace(node);
        }
        await this.#run(nodes, node, {});
      } catch (error) {
        // The step may have happened even if it reported failure, so undo
        // everything by name.
        try {
          await this.#remove(node);
        } catch {
          throw new RuntimeError(500, `spawning failed (${message(error)}), and agent ${node.id} is left stopped or running`, node.id);
        }
        throw new RuntimeError(500, `spawning failed: ${message(error)}`);
      }
      return this.#describe(nodes, node, "running");
    });
  }

  // The caller's descendants.
  async list(caller: Caller): Promise<Agent[]> {
    const { nodes } = await this.#read();
    const by = authorize(nodes, caller);
    return [...nodes.values()].filter((node) => reaches(nodes, by, node.id)).map((node) => this.#describe(nodes, node));
  }

  async get(caller: Caller, id: string): Promise<Agent> {
    const { nodes } = await this.#read();
    return this.#describe(nodes, reach(nodes, caller, id));
  }

  // Stops the agent and everything under it, deepest first, keeping state
  // and workspaces' files.
  // A running parent outside the subtree is nudged to check on it, unless
  // it's the caller: its own stop_agent clears what it was owed.
  async stop(caller: Caller, id: string): Promise<Agent> {
    let parent: string | undefined;
    const stopped = await this.#serial(async () => {
      const { nodes } = await this.#read();
      const target = reach(nodes, caller, id);
      if (running(target)) parent = nudgeFor(nodes, target, caller);
      for (const node of subtree(nodes, id)) await this.#halt(node);
      return this.#describe(nodes, target, "stopped");
    });
    this.#nudge(parent);
    return stopped;
  }

  // Starts a stopped agent from its state. Its descendants are left as they
  // are: the agent finds any that owe it a reply stopped as it starts.
  start(caller: Caller, id: string): Promise<Agent> {
    return this.#serial(async () => {
      const { nodes } = await this.#read();
      const target = reach(nodes, caller, id);
      if (running(target)) return this.#describe(nodes, target);
      await this.#start(nodes, target, false);
      return this.#describe(nodes, target, "running");
    });
  }

  // Deletes the agent and everything under it, deepest first, with their state.
  // A running parent is nudged to check on it, unless it's the caller.
  async delete(caller: Caller, id: string): Promise<void> {
    let parent: string | undefined;
    await this.#serial(async () => {
      const { nodes } = await this.#read();
      parent = nudgeFor(nodes, reach(nodes, caller, id), caller);
      for (const node of subtree(nodes, id)) await this.#remove(node);
    });
    this.#nudge(parent);
  }

  // Runs command in the caller's own workspace, with timeout in seconds, and
  // answers once its shell exits. It runs outside the queue, since it can take
  // up to an hour. signal is the caller hanging up, which kills the command.
  // A workspace runs at most MAX_COMMANDS at once, counted here, in memory,
  // from the check to the answer; a further one is refused with 429.
  //
  // The wrapper and the command run as the same user, so the command can write
  // to the exec's stream directly, forge the wrapper's report, stop the
  // wrapper or hold the stream open. None of that bounds the runtime: it reads
  // at most READ_BOUND bytes, answers within timeout plus GRACE_MS, trusts only
  // the first line, and answers as soon as a report parses.
  async runCommand(caller: Caller, command: string, timeout: number, signal: AbortSignal): Promise<CommandResult> {
    const { container, stopped } = await this.#callerWorkspace(caller, () => {
      if (!(timeout >= 1 && timeout <= MAX_TIMEOUT)) throw new RuntimeError(400, `timeout must be from 1 to ${MAX_TIMEOUT} seconds`);
    });
    const running = this.#commands.get(container) ?? 0;
    if (running >= MAX_COMMANDS) {
      throw new RuntimeError(429, `${MAX_COMMANDS} commands are already running in this workspace, the most it runs at once. Wait for one to end, or stop one.`);
    }
    this.#commands.set(container, running + 1);
    try {
      return await this.#runCommand(container, stopped, command, timeout, signal);
    } finally {
      const left = this.#commands.get(container)! - 1;
      if (left === 0) this.#commands.delete(container);
      else this.#commands.set(container, left);
    }
  }

  async #runCommand(container: string, stopped: () => Promise<boolean>, command: string, timeout: number, signal: AbortSignal): Promise<CommandResult> {
    const file = `${HOME}/.jen/output/${randomBytes(8).toString("hex")}.log`;
    const { docker } = this.#o;
    // Kills the given processes, or process groups by their negated ID, and
    // ignores a failure: the workspace may be gone, and so are they.
    const kill = (targets: number[]) =>
      docker
        .exec(container, { user: SANDBOX.user, workdir: HOME, cmd: ["kill", "-KILL", "--", ...targets.map(String)] }, { bound: 1024, signal: AbortSignal.timeout(GRACE_MS), onOutput: () => {} })
        .catch(() => undefined);

    return new Promise<CommandResult>((resolve, reject) => {
      const stream = new AbortController();
      let received: Buffer = Buffer.alloc(0);
      let head: Head | undefined;
      let timedOut = false;
      let hungUp = false;
      let settled = false;
      const timers: NodeJS.Timeout[] = [];

      // Settles once: closes the stream, then, after killing before if given,
      // answers with outcome. A call answered before the first line came, by
      // its timeout or a hang-up, would leave its command running, so the
      // stream stays open a while longer for the line, and its group is
      // killed if it comes.
      const settle = (outcome: CommandResult | RuntimeError, before?: number[]) => {
        if (settled) return;
        settled = true;
        for (const timer of timers) clearTimeout(timer);
        signal.removeEventListener("abort", hangUp);
        if (head || !(timedOut || hungUp)) stream.abort();
        else setTimeout(() => stream.abort(), GRACE_MS);
        void (before ? kill(before) : Promise.resolve()).then(() => (outcome instanceof RuntimeError ? reject(outcome) : resolve(outcome)));
      };
      const wroteAround = () => new RuntimeError(502, "the command wrote around its output file, so its output couldn't be read");
      const group = () => (head ? [-head.group] : undefined);

      const onOutput = (chunk: Buffer) => {
        if (settled && head) return;
        received = Buffer.concat([received, chunk]);
        if (!head) {
          const parsed = parseHead(received);
          if (parsed === "partial") return;
          if (parsed === "malformed") return settled ? stream.abort() : settle(wroteAround());
          head = parsed;
          // The call was already answered without it, so only the kill is left.
          if (settled) return void kill([-head.group, head.wrapper]).then(() => stream.abort());
          if (hungUp) return settle(new RuntimeError(499, "the caller hung up"), group());
          if (timedOut) void kill([-head.group]);
        }
        const report = parseReport(received.subarray(head.length), file);
        if (report === "partial") return;
        if (report === "malformed") return settle(wroteAround(), group());
        // A report that came after the timeout killed the command.
        settle(timedOut ? { ...report, exitCode: null, timedOut: true } : report);
      };

      const hangUp = () => {
        hungUp = true;
        // Without the first line there's no group to kill yet, so the line is
        // awaited, though no longer than the grace.
        if (head) settle(new RuntimeError(499, "the caller hung up"), group());
        else timers.push(setTimeout(() => settle(new RuntimeError(499, "the caller hung up")), GRACE_MS));
      };
      if (signal.aborted) return reject(new RuntimeError(499, "the caller hung up"));
      signal.addEventListener("abort", hangUp, { once: true });

      timers.push(
        setTimeout(() => {
          timedOut = true;
          if (head) void kill([-head.group]);
          // A report that doesn't come in time means the wrapper itself was
          // stopped, so it's killed too, and nothing it said is used.
          timers.push(
            setTimeout(() => {
              const wrapper = head?.wrapper;
              settle({ exitCode: null, output: "", timedOut: true });
              if (wrapper !== undefined) void kill([wrapper]);
            }, GRACE_MS),
          );
        }, timeout * 1000),
      );

      docker
        .exec(container, { user: SANDBOX.user, workdir: HOME, cmd: ["bash", "-c", WRAPPER, "jen", command, file] }, { bound: READ_BOUND, signal: stream.signal, onOutput })
        .then(
          async (end: ExecEnd) => {
            if (settled) return;
            if (end === "bound") return settle(wroteAround(), group());
            if (timedOut) return settle({ exitCode: null, output: "", timedOut: true });
            if (await stopped()) settle(new RuntimeError(409, "the workspace stopped during the command"));
            else settle(new RuntimeError(502, "the command's output ended before its report"), group());
          },
          (error) => settle(execFailed(error, "the command couldn't be run")),
        );
    });
  }

  // The bytes of the file at path in the caller's own workspace, read as the
  // agent, as a command would read it. Like a command, it runs outside the
  // queue, and signal is the caller hanging up.
  async readFile(caller: Caller, path: string, signal: AbortSignal): Promise<Buffer> {
    const content = await this.#fileOp(caller, "read", [READ_SCRIPT, "jen", path, String(MAX_FILE)], undefined, signal, (status) => {
      if (status === "missing") throw new RuntimeError(404, `no file at ${path}`);
      if (/^large \d{1,15}$/.test(status)) throw new RuntimeError(413, `the file is ${status.slice(6)} bytes, over the ${MAX_FILE}-byte limit`);
      if (status.startsWith("error ")) throw new RuntimeError(400, status.slice(6));
      const ok = /^ok (\d{1,9})$/.exec(status);
      if (!ok || Number(ok[1]) > MAX_FILE) throw malformed();
      return Number(ok[1]);
    });
    return content!;
  }

  // Writes bytes as the whole file at path in the caller's own workspace, as
  // the agent, creating its folders. The file is replaced only once every
  // byte has arrived. Like a command, it runs outside the queue.
  async writeFile(caller: Caller, path: string, bytes: Buffer, signal: AbortSignal): Promise<void> {
    if (bytes.length > MAX_FILE) throw new RuntimeError(413, `the file is larger than ${MAX_FILE} bytes`);
    await this.#fileOp(caller, "write", [WRITE_SCRIPT, "jen", path, String(bytes.length)], bytes, signal, (status) => {
      if (status === "ok") return "done";
      if (status.startsWith("error ")) throw new RuntimeError(400, status.slice(6));
      throw malformed();
    });
  }

  // Runs a file script in the caller's workspace with args, and reads its
  // status line with parse, which throws a refusal, answers "done", or gives
  // the size of the content that follows, which is then the answer. It reads
  // at most FILE_READ_BOUND bytes and answers within FILE_MS, whatever the
  // workspace does, and trusts nothing from the stream that it enforces: any
  // process in the workspace can write to it.
  async #fileOp(
    caller: Caller,
    action: "read" | "write",
    args: string[],
    input: Buffer | undefined,
    signal: AbortSignal,
    parse: (status: string) => "done" | number,
  ): Promise<Buffer | undefined> {
    const { container, stopped } = await this.#callerWorkspace(caller);
    const { docker } = this.#o;
    return new Promise<Buffer | undefined>((resolve, reject) => {
      const stream = new AbortController();
      // Before the status line, what's arrived; after it, the content.
      let head: Buffer = Buffer.alloc(0);
      let size: number | undefined;
      const content: Buffer[] = [];
      let received = 0;
      let settled = false;
      const settle = (outcome: Buffer | undefined | RuntimeError) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        signal.removeEventListener("abort", hangUp);
        stream.abort();
        if (outcome instanceof RuntimeError) reject(outcome);
        else resolve(outcome);
      };
      const more = (chunk: Buffer) => {
        received += chunk.length;
        content.push(chunk);
        if (received > size!) settle(new RuntimeError(502, `the workspace sent more than the ${size}-byte file it reported`));
      };
      const onOutput = (chunk: Buffer) => {
        if (settled) return;
        if (size !== undefined) return more(chunk);
        head = Buffer.concat([head, chunk]);
        const newline = head.subarray(0, STATUS_MAX + 1).indexOf(10);
        if (newline < 0) return void (head.length > STATUS_MAX && settle(malformed()));
        let parsed: "done" | number;
        try {
          parsed = parse(head.subarray(0, newline).toString("utf8"));
        } catch (error) {
          return settle(error instanceof RuntimeError ? error : malformed());
        }
        if (parsed === "done") return settle(undefined);
        size = parsed;
        more(head.subarray(newline + 1));
      };
      const hangUp = () => settle(new RuntimeError(499, "the caller hung up"));
      const timer = setTimeout(() => settle(new RuntimeError(502, `the workspace didn't finish the ${action} within ${FILE_MS / 1000} seconds`)), FILE_MS);
      if (signal.aborted) return hangUp();
      signal.addEventListener("abort", hangUp, { once: true });
      docker
        .exec(container, { user: SANDBOX.user, workdir: HOME, cmd: ["bash", "-c", ...args], ...(input === undefined ? {} : { input }) }, { bound: FILE_READ_BOUND, signal: stream.signal, onOutput })
        .then(
          async (end: ExecEnd) => {
            if (settled) return;
            if (end === "bound") return settle(new RuntimeError(502, `the workspace sent more than the ${action} could hold`));
            if (size !== undefined && received === size) return settle(Buffer.concat(content));
            if (await stopped()) settle(new RuntimeError(409, `the workspace stopped during the ${action}`));
            else if (size !== undefined) settle(new RuntimeError(502, `the workspace sent ${received} bytes of the ${size}-byte file it reported`));
            else settle(new RuntimeError(502, `the workspace's answer to the ${action} ended before its status`));
          },
          (error) => settle(execFailed(error, `the ${action} couldn't be run`)),
        );
    });
  }

  // The caller's own workspace container, refusing the owner, which has none,
  // and an agent without the grant, then check, then a workspace that isn't
  // running. stopped tells whether the workspace has since stopped, been
  // replaced or restarted, waiting up to STOPPED_MS for the engine to say so.
  async #callerWorkspace(caller: Caller, check?: () => void): Promise<{ container: string; stopped: () => Promise<boolean> }> {
    if (caller === null) throw new RuntimeError(404, "the owner has no workspace");
    const { nodes } = await this.#read();
    const node = nodes.get(authorize(nodes, caller)!)!;
    if (!node.grant.workspace) throw new RuntimeError(403, "the caller has no workspace");
    check?.();
    const container = this.#workspace(node.id);
    const { docker } = this.#o;
    const before = await docker.inspectContainer(container);
    if (!before || before.state !== "running") throw new RuntimeError(409, "the workspace isn't running");
    if (node.grant.internet && !(await this.#pairWhole(node, before))) {
      // Repaired in the queue, so two calls don't both recreate the helper,
      // and only while the workspace is still the one inspected, so a repair
      // can't follow a stop and leave a helper behind.
      await this.#serial(async () => {
        const now = await docker.inspectContainer(container);
        if (!now || now.id !== before.id || now.state !== "running" || now.startedAt !== before.startedAt) throw new RuntimeError(409, "the workspace isn't running");
        if (await this.#pairWhole(node, now)) return;
        try {
          await this.#runHelper(node);
        } catch (error) {
          throw new RuntimeError(502, `the workspace's way out couldn't be restored: ${message(error)}`);
        }
      });
    }
    const stopped = async () => {
      for (const deadline = Date.now() + STOPPED_MS; ; ) {
        const now = await docker.inspectContainer(container).catch(() => undefined);
        if (!now || now.id !== before.id || now.state !== "running" || now.startedAt !== before.startedAt) return true;
        if (Date.now() >= deadline) return false;
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
    };
    return { container, stopped };
  }

  // Where to relay to a running agent the caller can reach, and its current token.
  async target(caller: Caller, id: string): Promise<Address> {
    const { nodes } = await this.#read();
    const node = reach(nodes, caller, id);
    if (!running(node)) throw new RuntimeError(409, `agent ${id} is stopped`);
    return this.#address(id);
  }

  // Where to relay a request for the UI of an agent the caller can reach: only
  // a running root with workspace has one.
  async uiTarget(caller: Caller, id: string): Promise<Address> {
    const { nodes } = await this.#read();
    const node = reach(nodes, caller, id);
    if (!hasUi(node)) throw new RuntimeError(403, `agent ${id} has no UI: only a root agent with workspace has one`);
    if (!running(node)) throw new RuntimeError(409, `agent ${id} is stopped`);
    return this.#address(id);
  }

  // Where to relay a request for an agent's page, which needs no caller: only
  // a running root with workspace has one. Anything else, including an ID
  // that doesn't exist, gets the same 404, so the route tells no more than
  // whether a running root with workspace has this ID, and it starts nothing.
  async pageTarget(id: string): Promise<Address> {
    const none = new RuntimeError(404, `no UI for agent ${id}`);
    const { nodes } = await this.#read();
    const node = nodes.get(id);
    if (RESERVED.has(id) || !node || !hasUi(node) || !running(node)) throw none;
    try {
      return await this.#address(id);
    } catch {
      // It stopped since the tree was read.
      throw none;
    }
  }

  // Where to relay a message to an agent the caller may message: a descendant
  // or its parent. A stopped one is started first, holding its loop until the
  // message arrives. refusal, given for a message the agent would refuse, is
  // thrown once the caller is known to reach the agent, and nothing starts.
  async messageTarget(caller: Caller, id: string, refusal?: RuntimeError): Promise<Address> {
    const { nodes } = await this.#read();
    const node = reachMessage(nodes, caller, id);
    if (refusal) throw refusal;
    if (running(node)) return this.#address(id);
    return this.#serial(async () => {
      const { nodes } = await this.#read();
      const target = reachMessage(nodes, caller, id);
      if (running(target)) return this.#address(id);
      await this.#start(nodes, target, true);
      return this.#address(id);
    });
  }

  // Where to relay a read of the conversation of an agent the caller can
  // reach. A stopped one gets a reader: its container, started to serve reads
  // and nothing else, with no workspace. It runs no loop, so reading calls no
  // model and posts nothing, and the agent stays stopped: it's listed as
  // stopped, and a message or a start replaces the reader with the agent.
  async conversationTarget(caller: Caller, id: string): Promise<Address> {
    const { nodes } = await this.#read();
    const node = reach(nodes, caller, id);
    if (node.container && alive(node.container.state)) return this.#address(id);
    let parent: string | undefined;
    const address = await this.#serial(async () => {
      const { nodes } = await this.#read();
      const target = reach(nodes, caller, id);
      if (!(target.container && alive(target.container.state))) {
        // An agent whose process exited for good is removed here, perhaps
        // before the watch saw it go, so its parent is nudged here too.
        if (target.container && !reading(target)) parent = runningParent(nodes, target);
        await this.#halt(target);
        try {
          await this.#run(nodes, target, { read: true });
        } catch (error) {
          await this.#halt(target);
          throw new RuntimeError(500, `starting failed: ${message(error)}`);
        }
      }
      return this.#address(id);
    }).finally(() => this.#nudge(parent));
    return address;
  }

  // Watches for agents whose process exits and won't be restarted: stops each
  // one's workspace and nudges its running parent. onError gets what failed,
  // here and in every nudge. Returns a function that stops watching.
  watch(onError: (error: unknown) => void = () => {}): () => void {
    this.#onError = onError;
    return this.#o.docker.watchExits([`jen.runtime=${this.#o.name}`, "jen.agent"], (container) => {
      this.#exited(container).then((parent) => this.#nudge(parent), onError);
    });
  }

  // Checked inside the queue, against the tree it acts on: an operation queued
  // ahead of it may have stopped, deleted or replaced the container.
  // Resolves the running parent to nudge, if any.
  #exited(container: string): Promise<string | undefined> {
    return this.#serial(async () => {
      const details = await this.#o.docker.inspectContainer(container);
      // A container being restarted, or removed by the runtime, needs nothing.
      if (!details || details.state !== "exited") return;
      const id = details.labels["jen.agent"];
      const { nodes } = await this.#read();
      const node = nodes.get(id);
      // Only the agent's current container counts, not one since replaced,
      // and a reader's exit isn't the agent stopping.
      if (!node || node.container?.id !== details.id || reading(node)) return;
      // The agent counts as stopped now, and so its workspace stops too.
      if (node.grant.internet) await this.#o.docker.removeContainer(this.#helper(node.id));
      if (node.grant.workspace) await this.#o.docker.removeContainer(this.#workspace(node.id));
      return runningParent(nodes, node);
    });
  }

  // Asks a running agent to check on its sub-agents now, outside the queue,
  // since the agent asks the runtime as it checks. It carries no news, so one
  // that arrives late only makes the agent look again: what it finds is what
  // the tree is then. One that's lost leaves the agent's own check every
  // minute to find what it would have.
  #nudge(id: string | undefined) {
    if (id === undefined) return;
    this.#address(id)
      .then(({ url, token }) => this.#o.nudge(url, token))
      .catch((error) => this.#onError(error));
  }

  // Starts a stopped agent's container, and on failure leaves it stopped. A
  // start with messages to deliver holds the agent until the first arrives.
  async #start(nodes: Map<string, Node>, node: Node, wake: boolean) {
    // Whatever is left over, such as containers the engine gave up restarting.
    await this.#halt(node);
    try {
      if (node.grant.workspace) await this.#runWorkspace(node);
      await this.#run(nodes, node, { wake: wake ? randomBytes(16).toString("hex") : undefined });
    } catch (error) {
      await this.#halt(node);
      throw new RuntimeError(500, `starting failed: ${message(error)}`);
    }
  }

  async #address(id: string): Promise<Address> {
    const details = await this.#o.docker.inspectContainer(this.#resource(id));
    const token = details?.env.find((e) => e.startsWith("JEN_TOKEN="))?.slice("JEN_TOKEN=".length);
    if (!details || !alive(details.state) || !token) throw new RuntimeError(409, `agent ${id} is stopped`);
    return { url: this.#o.agentURL(details.name), token };
  }

  // Creates and starts a new container for the agent, with a new token, and
  // waits until the agent accepts connections.
  // A reader serves reads and nothing else, and has no credential, so its
  // token is good for nothing at the runtime.
  async #run(nodes: Map<string, Node>, node: Node, { wake, read = false }: { wake?: string; read?: boolean }) {
    const { docker, name, image } = this.#o;
    const token = randomBytes(32).toString("hex");
    const resource = this.#resource(node.id);
    await docker.createContainer(resource, {
      image,
      env: [
        `JEN_MODEL=${this.#modelOf(nodes, node)}`,
        `JEN_MODELS=${JSON.stringify(this.#offered(nodes, node))}`,
        `JEN_TOKEN=${token}`,
        `JEN_RUNTIME_URL=${RUNTIME_URL}`,
        `JEN_AGENT_ID=${node.id}`,
        `JEN_PARENT=${node.parent ?? "owner"}`,
        `JEN_GRANT=${JSON.stringify(node.grant)}`,
        ...(wake ? [`JEN_WAKE=${wake}`] : []),
        ...(read ? ["JEN_READ_ONLY=1"] : []),
      ],
      labels: read ? { "jen.runtime": name, "jen.agent": node.id, "jen.mode": READ_MODE } : { "jen.runtime": name, "jen.agent": node.id, "jen.credential": sha256(token) },
      volume: { name: resource, path: "/state" },
      network: name,
      restart: { maxRetries: MAX_RETRIES },
    });
    await docker.startContainer(resource);
    await this.#o.ready(this.#o.agentURL(resource));
  }

  // Creates and starts a new workspace container for the agent, on its
  // workspace volume, with the fixed sandbox and no network. A granted one
  // gets the proxy ready for it first, and its helper after.
  async #runWorkspace(node: Node) {
    const { docker, name, workspaceImage } = this.#o;
    const resource = this.#workspace(node.id);
    if (node.grant.internet) await this.#serveAgent(node);
    await docker.createContainer(resource, {
      image: workspaceImage,
      env: [],
      labels: { "jen.runtime": name, "jen.workspace": node.id },
      volume: { name: resource, path: HOME },
      network: "none",
      // A workspace whose first process dies comes back with its files.
      restart: "unless-stopped",
      sandbox: SANDBOX,
      ...(node.grant.internet ? { dns: WORKSPACE_DNS } : {}),
    });
    await docker.startContainer(resource);
    if (node.grant.internet) await this.#runHelper(node, false);
  }

  // Creates the proxy's network, volume and container if any is missing, and
  // starts the container if it's stopped. It never compares images: jen
  // replaces a proxy on another image.
  async #ensureEgress() {
    const { docker, name, egressImage } = this.#o;
    const labels = { "jen.runtime": name };
    const out = `${name}-out`;
    if (!(await docker.inspectNetwork(out))) {
      try {
        await docker.createNetwork(out, labels, { internal: false });
      } catch (error) {
        if (!(error instanceof DockerError && error.status === 409)) throw error;
      }
    }
    const egress = this.#egress();
    await docker.createVolume(egress, labels);
    let proxy = await docker.inspectContainer(egress);
    if (!proxy) {
      try {
        await docker.createContainer(egress, {
          image: egressImage,
          // A fixed list, never the runtime's own.
          env: [],
          labels: { ...labels, "jen.egress": "" },
          volume: { name: egress, path: "/egress" },
          network: out,
          restart: "unless-stopped",
          confined: EGRESS,
        });
      } catch (error) {
        if (!(error instanceof DockerError && error.status === 409)) throw error;
      }
      proxy = await docker.inspectContainer(egress);
    }
    if (!proxy || !alive(proxy.state)) await docker.startContainer(egress);
  }

  // Makes sure the proxy serves the agent: its folder, which the helper's
  // mount needs, and a socket in it that accepts a connection. A socket file
  // a dead proxy left accepts none.
  async #serveAgent(node: Node) {
    await this.#ensureEgress();
    const socket = `/egress/agents/${node.id}/proxy.sock`;
    await this.#egressExec(["sh", "-c", `mkdir -p /egress/agents/${node.id} && echo ok`], "the proxy couldn't make the agent's folder");
    const connect = `const net = require("net"), end = Date.now() + ${EGRESS_MS}; (function t() { const s = net.connect(process.argv[1]); s.on("connect", () => { console.log("ok"); process.exit(0); }); s.on("error", () => (Date.now() > end ? process.exit(1) : setTimeout(t, 100))); })();`;
    await this.#egressExec(["node", "-e", connect, socket], `the proxy didn't serve the agent within ${EGRESS_MS / 1000} seconds`);
  }

  // Runs cmd in the proxy as its user, and fails with what unless it prints ok.
  async #egressExec(cmd: string[], what: string) {
    if (!(await this.#execOk(this.#egress(), EGRESS.user, cmd, EGRESS_MS + 5_000))) throw new Error(what);
  }

  // Whether cmd, run in container as user, prints a line "ok" within ms.
  async #execOk(container: string, user: string, cmd: string[], ms: number): Promise<boolean> {
    let output = "";
    const stream = new AbortController();
    const timer = setTimeout(() => stream.abort(), ms);
    try {
      await this.#o.docker.exec(container, { user, workdir: "/", cmd }, {
        bound: 4096,
        signal: stream.signal,
        onOutput: (chunk) => {
          output += chunk.toString("utf8");
          if (/^ok$/m.test(output)) stream.abort();
        },
      });
    } catch {
      return false;
    } finally {
      clearTimeout(timer);
    }
    return /^ok$/m.test(output);
  }

  // Creates and starts the agent's helper beside its running workspace, after
  // removing any left, and waits until the workspace's default route goes
  // through tun0. One that fails is removed. ensure first makes sure the proxy
  // serves the agent, which a fresh start has just done.
  async #runHelper(node: Node, ensure = true) {
    const { docker, name, egressImage } = this.#o;
    const helper = this.#helper(node.id);
    await docker.removeContainer(helper);
    try {
      if (ensure) await this.#serveAgent(node);
      await docker.createContainer(helper, {
        image: egressImage,
        cmd: ["node", "/app/egress/helper.ts"],
        // A fixed list, never the runtime's own.
        env: [],
        labels: { "jen.runtime": name, "jen.net": node.id },
        volume: { name: this.#egress(), path: "/run/jen-egress", subpath: `agents/${node.id}`, readOnly: true },
        network: `container:${this.#workspace(node.id)}`,
        devices: ["/dev/net/tun"],
        // One restarted into a namespace that's gone does nothing useful:
        // the runtime recreates it instead.
        restart: "no",
        confined: HELPER,
      });
      await docker.startContainer(helper);
      // tun2proxy creates tun0 down and unaddressed, so the device alone
      // isn't enough: the route through it is.
      const ready = `for i in $(seq ${EGRESS_MS / 100}); do grep -q '^tun0[[:space:]]00000000' /proc/net/route && echo ok && exit 0; sleep 0.1; done; exit 1`;
      if (!(await this.#execOk(this.#workspace(node.id), SANDBOX.user, ["bash", "-c", ready], EGRESS_MS + 5_000))) {
        throw new Error(`the workspace's route through its helper wasn't there within ${EGRESS_MS / 1000} seconds`);
      }
    } catch (error) {
      await docker.removeContainer(helper).catch(() => {});
      throw error;
    }
  }

  // Whether the granted workspace, as inspected, has its helper running in
  // its namespace: one started no earlier than the workspace last did.
  async #pairWhole(node: Node, workspace: { startedAt: string }): Promise<boolean> {
    const helper = await this.#o.docker.inspectContainer(this.#helper(node.id));
    return !!helper && helper.state === "running" && startTime(helper.startedAt) >= startTime(workspace.startedAt);
  }

  // Removes an agent's container, then its workspace's helper and its
  // workspace's, keeping every volume.
  async #halt(node: Node) {
    await this.#o.docker.removeContainer(this.#resource(node.id));
    if (node.grant.internet) await this.#o.docker.removeContainer(this.#helper(node.id));
    if (node.grant.workspace) await this.#o.docker.removeContainer(this.#workspace(node.id));
  }

  // Removes an agent's containers, then its folder in the proxy's volume, its
  // workspace volume, and its own volume, its record, last. Each step
  // succeeds when there's nothing to remove, so an interrupted removal can be
  // repeated and still finds the agent.
  // At startup the proxy's part is best-effort, as the rest of startup's is:
  // a folder left behind goes with a later startup's sweep.
  async #remove(node: Node, { proxy = "required" }: { proxy?: "required" | "best-effort" } = {}) {
    await this.#halt(node);
    if (node.grant.internet) {
      const folder = async () => {
        await this.#ensureEgress();
        await this.#egressExec(["sh", "-c", `rm -rf /egress/agents/${node.id} && echo ok`], "the proxy couldn't remove the agent's folder");
      };
      if (proxy === "best-effort") await folder().catch(() => {});
      else await folder();
    }
    if (node.grant.workspace) await this.#o.docker.removeVolume(this.#workspace(node.id));
    await this.#o.docker.removeVolume(this.#resource(node.id));
  }

  // The tree as the engine has it: every agent, with its container if it has
  // one, and every agent container, including ones with no agent.
  async #read(): Promise<{ nodes: Map<string, Node>; containers: Container[] }> {
    const labels = [`jen.runtime=${this.#o.name}`, "jen.agent"];
    const [volumes, containers] = await Promise.all([this.#o.docker.listVolumes(labels), this.#o.docker.listContainers(labels)]);
    const nodes = new Map<string, Node>();
    for (const v of volumes) {
      const id = v.labels["jen.agent"];
      if (v.name !== this.#resource(id)) continue;
      // An agent spawned before it had to be named has no jen.name, and reads
      // as null; one spawned before models has neither model label.
      nodes.set(id, {
        id,
        parent: v.labels["jen.parent"] || null,
        name: v.labels["jen.name"] || null,
        grant: parseGrant(v.labels["jen.grant"]),
        model: v.labels["jen.model"] || null,
        models: parseModels(v.labels["jen.models"]),
      });
    }
    for (const c of containers) {
      const node = nodes.get(c.labels["jen.agent"]);
      if (node && c.name === this.#resource(node.id)) node.container = c;
    }
    return { nodes, containers };
  }

  // The model the node runs on: its chosen one, or else its parent's, up to
  // its root, which runs on the default. A chosen model jen no longer allows
  // counts as unchosen, so removing a model from the list strands no agent.
  #modelOf(nodes: Map<string, Node>, node: Node): string {
    for (let n: Node | undefined = node; n !== undefined; n = n.parent === null ? undefined : nodes.get(n.parent)) {
      if (isAllowed(n.model)) return n.model;
    }
    return this.#o.model;
  }

  // The models the node's tree is offered: its root's that are still
  // allowed, every allowed one when the root has none, and only the default
  // once the root's no longer hold it, so the default is always offered.
  #offered(nodes: Map<string, Node>, node: Node): OfferedModel[] {
    let root = node;
    for (let p = root.parent === null ? undefined : nodes.get(root.parent); p !== undefined; p = p.parent === null ? undefined : nodes.get(p.parent)) root = p;
    const def = this.#o.model;
    let ids = MODELS.map((m) => m.id);
    if (root.models !== null) {
      ids = root.models.filter(isAllowed);
      if (!ids.includes(def)) ids = [def];
    }
    return ids.map((id) => ({ id, use: MODELS.find((m) => m.id === id)?.use ?? "" }));
  }

  #describe(nodes: Map<string, Node>, node: Node, state?: Agent["state"]): Agent {
    return {
      id: node.id,
      parent: node.parent,
      name: node.name,
      grant: { ...node.grant },
      model: this.#modelOf(nodes, node),
      state: state ?? (running(node) ? "running" : "stopped"),
    };
  }

  // An agent's volume and container share this name.
  #resource(id: string) {
    return `${this.#o.name}-agent-${id}`;
  }

  // And its workspace's volume and container share this one.
  #workspace(id: string) {
    return `${this.#o.name}-workspace-${id}`;
  }

  // A granted workspace's helper.
  #helper(id: string) {
    return `${this.#o.name}-net-${id}`;
  }

  // The egress proxy's volume and container.
  #egress() {
    return `${this.#o.name}-egress`;
  }

  #serial<T>(operation: () => Promise<T>): Promise<T> {
    const result = this.#queue.then(operation);
    this.#queue = result.catch(() => {});
    return result;
  }
}

// Connects to url's host and port every 100 ms until one connection succeeds,
// for at most timeoutMs. A name that doesn't resolve yet counts as refused.
export async function waitForConnection(url: string, timeoutMs = READY_MS): Promise<void> {
  const { hostname, port } = new URL(url);
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const socket = net.connect({ host: hostname, port: Number(port) });
    socket.setTimeout(1_000);
    const connected = await new Promise<boolean>((resolve) => {
      socket.once("connect", () => resolve(true));
      socket.once("error", () => resolve(false));
      socket.once("timeout", () => resolve(false));
    });
    socket.destroy();
    if (connected) return;
    if (Date.now() >= deadline) throw new Error(`the agent didn't accept connections within ${timeoutMs / 1000} seconds`);
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}

// The node's parent, if it's an agent and running.
function runningParent(nodes: Map<string, Node>, node: Node): string | undefined {
  const parent = node.parent === null ? undefined : nodes.get(node.parent);
  return parent && running(parent) ? parent.id : undefined;
}

// The parent to nudge for a stop or delete of node by caller: a running
// parent other than the caller.
function nudgeFor(nodes: Map<string, Node>, node: Node, caller: Caller): string | undefined {
  const parent = runningParent(nodes, node);
  return parent === caller?.id ? undefined : parent;
}

// How long a nudge may take. It's sent outside the queue, and losing one
// costs at most the agent's next minute check.
const NUDGE_MS = 10_000;

// POST /check to the agent at url with its token.
export function nudgeAgent(url: string, token: string, timeoutMs = NUDGE_MS): Promise<void> {
  return new Promise((resolve, reject) => {
    const req = http.request(new URL("/check", url), { method: "POST", headers: { authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(timeoutMs) }, (res) => {
      res.resume();
      res.on("end", () => (res.statusCode === 202 ? resolve() : reject(new Error(`the agent answered a nudge with ${res.statusCode}`))));
      res.on("error", reject);
    });
    req.on("error", reject);
    req.end();
  });
}

// Whether id is a strict descendant of caller.
function reaches(nodes: Map<string, Node>, caller: string | null, id: string): boolean {
  let parent = nodes.get(id)?.parent;
  if (parent === undefined) return false;
  if (caller === null) return true;
  while (parent !== null) {
    if (parent === caller) return true;
    const next = nodes.get(parent);
    if (!next) return false;
    parent = next.parent;
  }
  return false;
}

// The caller's ID, if its token is still current in this read of the tree: an
// agent stopped or restarted since it authenticated has no authority left.
// Every operation checks this against the tree it acts on, after any wait in
// the queue or for a request body.
function authorize(nodes: Map<string, Node>, caller: Caller): string | null {
  if (caller === null) return null;
  const node = nodes.get(caller.id);
  if (!node || !current(node, caller.credential)) throw new RuntimeError(401, "the caller's token is no longer current");
  return node.id;
}

// Whether the node is running with the token whose hash is credential.
function current(node: Node, credential: string): boolean {
  return running(node) && node.container!.labels["jen.credential"] === credential;
}

// Whether the agent has a UI: only a root with workspace does.
const hasUi = (node: Node) => node.parent === null && node.grant.workspace;

// The node, if the caller may act on it. Anything else is not found, so a
// caller can't probe for agents outside its subtree.
function reach(nodes: Map<string, Node>, caller: Caller, id: string): Node {
  if (RESERVED.has(id) || !reaches(nodes, authorize(nodes, caller), id)) throw new RuntimeError(404, `no agent ${id}`);
  return nodes.get(id)!;
}

// The node, if the caller may message it: a descendant, or its parent.
function reachMessage(nodes: Map<string, Node>, caller: Caller, id: string): Node {
  const by = authorize(nodes, caller);
  if (by !== null && !RESERVED.has(id) && nodes.get(by)!.parent === id && nodes.has(id)) return nodes.get(id)!;
  return reach(nodes, caller, id);
}

// A container started only to serve a read of a stopped agent's conversation
// isn't the agent running: it runs no loop and can't call the runtime.
const reading = (node: Node) => node.container?.labels["jen.mode"] === READ_MODE;
const running = (node: Node) => !!node.container && alive(node.container.state) && !reading(node);

function depthOf(nodes: Map<string, Node>, node: Node): number {
  let depth = 1;
  for (let p = node.parent; p !== null; p = nodes.get(p)?.parent ?? null) depth++;
  return depth;
}

// The agent and its descendants, deepest first, so that whatever remains
// after an interruption still has its parent.
function subtree(nodes: Map<string, Node>, id: string): Node[] {
  const root = nodes.get(id)!;
  const found = [root, ...[...nodes.values()].filter((n) => reaches(nodes, id, n.id))];
  return found.sort((a, b) => depthOf(nodes, b) - depthOf(nodes, a));
}

// Every capability, with only a true value granting it.
function fullGrant(grant: Partial<Record<keyof Grant, unknown>>): Grant {
  return { spawn: grant.spawn === true, workspace: grant.workspace === true, internet: grant.internet === true };
}

// A grant stored before a capability existed reads that capability as false.
function parseGrant(label: string | undefined): Grant {
  try {
    const stored = JSON.parse(label ?? "{}");
    return fullGrant(typeof stored === "object" && stored !== null ? stored : {});
  } catch {
    return fullGrant({});
  }
}

// A root's offered models, as its label holds them, or null when it has none
// or it can't be read, which offers every allowed model.
function parseModels(label: string | undefined): string[] | null {
  if (label === undefined) return null;
  try {
    const stored = JSON.parse(label);
    return Array.isArray(stored) && stored.every((m) => typeof m === "string") ? stored : null;
  } catch {
    return null;
  }
}

// A character a sub-agent's name may not hold: any of Unicode's category C
// (control, format, surrogate, private use, unassigned) and the line and
// paragraph separators, so no line break, direction override or lone
// surrogate reaches a view or a header. The zero-width joiner and the tag
// characters, which emoji need, are let through.
const UNNAMEABLE = /[\p{C}\p{Zl}\p{Zp}]/u;
const EMOJI_PART = (cp: number) => cp === 0x200d || (cp >= 0xe0020 && cp <= 0xe007f);

// The sub-agent's name trimmed, or undefined if it isn't one: 1 to
// MAX_SUB_NAME characters, none of them UNNAMEABLE but EMOJI_PART, and not
// all EMOJI_PART and spaces, which show nothing.
export function subAgentName(name: string): string | undefined {
  const trimmed = name.trim();
  const chars = [...trimmed];
  if (chars.length < 1 || chars.length > MAX_SUB_NAME) return undefined;
  for (const c of chars) {
    if (UNNAMEABLE.test(c) && !EMOJI_PART(c.codePointAt(0)!)) return undefined;
  }
  if (chars.every((c) => EMOJI_PART(c.codePointAt(0)!) || /\s/u.test(c))) return undefined;
  return trimmed;
}

// A container's start time, comparable as text: the engine gives it in
// nanoseconds with trailing zeros dropped, so the fraction is padded.
function startTime(startedAt: string): string {
  const m = /^(.*?)(?:\.(\d+))?Z$/.exec(startedAt);
  return m ? `${m[1]}.${(m[2] ?? "").padEnd(9, "0")}Z` : startedAt;
}

function sha256(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

// A status line the runtime can't read: something in the workspace wrote to
// the stream.
function malformed(): RuntimeError {
  return new RuntimeError(502, "the workspace's answer couldn't be read");
}

// An exec the engine refused: a workspace that's gone or stopped is 409, as
// for any call to it, and anything else is the engine failing.
function execFailed(error: unknown, what: string): RuntimeError {
  if (error instanceof DockerError && (error.status === 404 || error.status === 409)) return new RuntimeError(409, "the workspace isn't running");
  return new RuntimeError(502, `${what}: ${message(error)}`);
}
