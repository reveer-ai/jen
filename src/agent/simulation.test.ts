// A whole tree of agents, wired in one process as main.ts wires each one in
// its container, driven by a model that acts at random: it runs commands in
// the foreground and the background, stops them, messages its sub-agents,
// waits, and ends its turn with text or with nothing, in any order. The owner
// messages the root at random moments, and agents restart at random moments,
// their process dying wherever it is, losing their running jobs. Whatever the model does, once everything
// settles every agent must have answered what it was sent, with nothing left
// outstanding, waiting or unsent: no sequence of steps can leave the owner
// without a reply or an agent waiting for good.

import { mkdtempSync, rmSync } from "node:fs";
import type http from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, test, vi } from "vitest";
import { FakeDocker } from "../runtime/fake-docker.ts";
import { nudgeAgent, Runtime } from "../runtime/runtime.ts";
import { createRuntimeServer } from "../runtime/server.ts";
import type { Item, Json, Model, ToolSpec } from "./model/port.ts";
import { ScriptedModel } from "./model/scripted.ts";
import { Agent, LATER_MS } from "./loop.ts";
import { instructions, offersWait, RuntimeClient, STILL_STOPPED, toolsFor, unreachable, subAgentTarget, type Grant, type Identity } from "./delegation.ts";
import { createReaderServer, createServer } from "./server.ts";
import { openStore, type Store } from "./store.ts";

// Records that a sub-agent owes a reply to a message it got.
const owes = (store: Pick<Store, "owe" | "sentTo">, id: string) => {
  store.owe(id);
  store.sentTo(id);
};

// A small seeded generator, so a failing seed can be run again.
function random(seed: number) {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = s;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// The tree: a root with spawn and workspace, two sub-agents, one of which has
// a sub-agent of its own.
const TREE: { id: string; parent: string; grant: Grant }[] = [
  { id: "root", parent: "owner", grant: { spawn: true, workspace: true, internet: false } },
  { id: "a1", parent: "root", grant: { spawn: true, workspace: true, internet: false } },
  { id: "a2", parent: "root", grant: { spawn: false, workspace: true, internet: false } },
  { id: "b1", parent: "a1", grant: { spawn: false, workspace: true, internet: false } },
];

let dir: string;
// One folder for every seed, whose stores are named for it, since seeds run
// side by side.
beforeAll(() => void (dir = mkdtempSync(join(tmpdir(), "jen-sim-"))));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

interface Sim {
  stores: Map<string, Store>;
  agents: Map<string, Agent>;
  // Faults the model saw while the run went on, such as a call left without
  // its result in what it was sent.
  seen: string[];
  ownerSent: number;
  activity: number;
}

async function settle(sim: Sim, pending: () => number, interrupted?: () => Promise<void>) {
  const deadline = Date.now() + 60_000;
  while (Date.now() <= deadline) {
    const activity = sim.activity;
    const idle = Promise.all([...sim.agents.values()].map((a) => a.idle())).then(() => true);
    const drained = await (interrupted ? Promise.race([idle, interrupted()]) : idle);
    // A reply can wake an agent after its idle snapshot. When it finishes its
    // turn it stops working even if its own reply is still being posted.
    if (drained && sim.activity === activity && pending() === 0 && [...sim.agents.values()].every((a) => !a.working)) return;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  sim.seen.push("the tree didn't settle within a minute");
}

async function simulate(seed: number): Promise<Sim> {
  const rand = random(seed);
  const pick = <T>(list: readonly T[]) => list[Math.floor(rand() * list.length)]!;
  const sim: Sim = { stores: new Map(), agents: new Map(), seen: [], ownerSent: 0, activity: 0 };
  // Whatever is still to happen outside the agents' loops: commands running,
  // owner messages not yet sent. The run has settled once none is left and
  // every agent is idle.
  let pending = 0;
  const later = (ms: number, act: () => void) => {
    pending++;
    setTimeout(() => {
      pending--;
      act();
    }, ms);
  };
  // Each agent's process, counted up at each restart: a command's answer to
  // an earlier process never arrives, since its request died with it.
  const generation = new Map<string, number>();
  const children = (id: string) => TREE.filter((n) => n.parent === id).map((n) => n.id);
  // Call IDs, unique across restarts, as a provider's are.
  let made = 0;
  // A process may die at any call it makes, a few times a run, as a real one
  // exits wherever it is, and one restarted at a random moment dies at its
  // next call. One that has died does nothing more: what it awaits never
  // comes, and its restart goes on once it has stopped there, so two
  // processes never share a store.
  let deaths = Math.floor(rand() * 4);
  const stopped = new Map<string, () => void>();
  const halt = (id: string, born: number) => {
    stopped.get(`${id}#${born}`)?.();
    return new Promise<never>(() => {});
  };
  const survive = async (id: string, born: number) => {
    await new Promise((resolve) => setTimeout(resolve, Math.floor(rand() * 3)));
    if (deaths > 0 && generation.get(id) === born && rand() < 0.05) {
      deaths--;
      pending++;
      void restart(TREE.find((n) => n.id === id)!).then(() => pending--);
    }
    if (generation.get(id) !== born) await halt(id, born);
  };

  // The runtime's API, as this process of the agent with this ID calls it. It
  // runs no container: the runtime's live check (runtime.live.test.ts) and
  // npm run eval run real agents.
  const runtimeFor = (id: string, born: number): RuntimeClient =>
    ({
      async request(method: string, path: string, body?: Json, signal?: AbortSignal) {
        await survive(id, born);
        if (method === "GET" && path === "/agents") {
          return TREE.map((node) => ({ id: node.id, parent: node.parent, grant: node.grant, state: "running" }));
        }
        const agentPath = path.match(/^\/agents\/([^/]+)(\/messages)?$/);
        if (method === "GET" && agentPath && !agentPath[2]) {
          const node = TREE.find((n) => n.id === decodeURIComponent(agentPath[1]!));
          if (!node) throw Object.assign(new Error("no agent"), { status: 404 });
          return { id: node.id, parent: node.parent, grant: node.grant, state: "running" };
        }
        if (method === "POST" && agentPath?.[2]) {
          const to = decodeURIComponent(agentPath[1]!);
          const { text, working } = body as { text: string; working?: boolean };
          sim.agents.get(to)!.accept(working ? { from: id, text, working: true } : { from: id, text });
          // The process may die after the message lands, too.
          await survive(id, born);
          return undefined;
        }
        if (method === "POST" && path === "/workspace/commands") {
          return new Promise((resolve, reject) => {
            signal?.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
            later(Math.floor(rand() * 40), () => {
              if (generation.get(id) !== born) void halt(id, born);
              else if (!signal?.aborted) resolve({ exitCode: 0, output: `ran ${(body as { command: string }).command}`, timedOut: false });
            });
          });
        }
        throw new Error(`the simulated runtime has no ${method} ${path}`);
      },
    }) as unknown as RuntimeClient;

  // A model that acts at random, ending its turn after a few steps at most.
  const modelFor = (identity: Identity, born: number): Model => {
    let steps = 0;
    return {
      async next(items: readonly Item[], tools: readonly ToolSpec[]): Promise<Item[]> {
        // Every call the model is sent has its result, exactly once.
        const results = items.filter((i) => i.type === "tool_result").map((i) => i.callId);
        for (const item of items) {
          if (item.type === "tool_call" && results.filter((c) => c === item.id).length !== 1) sim.seen.push(`${identity.id} was sent ${item.name} ${item.id} with ${results.filter((c) => c === item.id).length} results`);
        }
        await survive(identity.id, born);
        const names = new Set(tools.map((t) => t.name));
        const call = (name: string, input: Json): Item => ({ type: "tool_call", id: `${identity.id}-c${++made}`, name, input });
        const end = (): Item[] => {
          steps = 0;
          return [{ type: "message", role: "assistant", text: rand() < 0.15 ? "" : `${identity.id} reply ${made}` }];
        };
        if (++steps > 4) return end();
        const actions: (() => Item[])[] = [end, end];
        if (names.has("run_command")) {
          actions.push(() => [call("run_command", { command: `step ${made}` })]);
          actions.push(() => [call("run_command", { command: `bg ${made}`, background: true })]);
          actions.push(() => [call("run_command", { command: `x ${made}` }), call("run_command", { command: `y ${made}` })]);
          actions.push(() => [call("stop_command", { job: `job-${1 + Math.floor(rand() * 4)}` })]);
        }
        if (names.has("message_sub_agent")) {
          actions.push(() => [call("message_sub_agent", { to: pick(children(identity.id)), text: `task ${made} from ${identity.id}` })]);
          actions.push(() => [call("message_sub_agent", { to: pick(children(identity.id)), text: `task ${made}` }), call("wait", {})]);
          // A reply, even an empty one, can arrive between sends to the same child.
          actions.push(() => {
            const to = pick(children(identity.id));
            return [call("message_sub_agent", { to, text: `first ${made}` }), call("message_sub_agent", { to, text: `follow-up ${made}` }), call("wait", {})];
          });
        }
        if (names.has("wait")) actions.push(() => [call("wait", {})]);
        return pick(actions)();
      },
    };
  };

  const boot = (node: (typeof TREE)[number]) => {
    const identity: Identity = { id: node.id, parent: node.parent, grant: node.grant, model: "openai/gpt-6-luna", models: [{ id: "openai/gpt-6-luna", use: "fast and cheap, for most work" }] };
    const store = sim.stores.get(node.id)!;
    const born = (generation.get(node.id) ?? 0) + 1;
    generation.set(node.id, born);
    const agent: Agent = new Agent({
      store,
      model: modelFor(identity, born),
      tools: toolsFor(identity, runtimeFor(node.id, born), store, (message) => agent.accept(message)),
      unreachable: unreachable(runtimeFor(node.id, born)),
      instructions: instructions(identity),
      parent: node.parent,
      wait: offersWait(node.grant),
      delays: [0, 0, 0],
      post:
        node.parent === "owner"
          ? undefined
          : async (text, _signal, working) => {
              await survive(node.id, born);
              sim.agents.get(node.parent)!.accept(working ? { from: node.id, text, working: true } : { from: node.id, text });
              return "delivered";
            },
    });
    agent.on("failure", (message: string) => sim.seen.push(`${node.id}'s model failed: ${message}`));
    agent.on("saved", () => sim.activity++);
    sim.agents.set(node.id, agent);
    sim.activity++;
    agent.start();
    return agent;
  };
  // A restart: the process dies wherever it is, so its running commands die
  // with their requests, and the runtime holds messages for the agent until
  // it's back.
  const restarting = new Set<string>();
  // A process that dies while it's awaited never goes idle, so a restart ends
  // the wait for the tree to go idle too.
  let killed = () => {};
  const restart = async (node: (typeof TREE)[number]) => {
    // One restart at a time, as one container restarts at a time.
    if (restarting.has(node.id)) return;
    restarting.add(node.id);
    const old = sim.agents.get(node.id)!;
    const born = generation.get(node.id)!;
    generation.set(node.id, born + 1);
    killed();
    const held: Parameters<Agent["accept"]>[0][] = [];
    sim.agents.set(node.id, { accept: (message: (typeof held)[number]) => void held.push(message), idle: async () => {}, working: true } as unknown as Agent);
    await Promise.race([old.idle(), new Promise<void>((resolve) => stopped.set(`${node.id}#${born}`, resolve))]);
    stopped.delete(`${node.id}#${born}`);
    // The old process is gone, and its timers with it.
    old.close();
    const agent = boot(node);
    restarting.delete(node.id);
    for (const message of held) agent.accept(message);
  };

  for (const node of TREE) {
    sim.stores.set(node.id, openStore(join(dir, `${seed}-${node.id}.db`)));
    boot(node);
  }
  // The owner's messages, some while the tree is busy.
  const messages = 1 + Math.floor(rand() * 3);
  for (let i = 0; i < messages; i++) {
    later(Math.floor(rand() * 60), () => {
      sim.ownerSent++;
      sim.agents.get("root")!.accept({ from: "owner", text: `owner ${i}` });
    });
  }
  // Restarts at random moments too.
  const restarts = Math.floor(rand() * 3);
  for (let i = 0; i < restarts; i++) {
    later(Math.floor(rand() * 80), () => {
      const node = pick(TREE);
      pending++;
      void restart(node).then(() => pending--);
    });
  }

  await settle(sim, () => pending, () => new Promise<void>((resolve) => (killed = resolve)));
  for (const agent of sim.agents.values()) agent.close?.();
  return sim;
}

// What's wrong with a settled tree, each a sentence.
function faults(sim: Sim): string[] {
  const found = [...sim.seen];
  for (const [id, store] of sim.stores) {
    const agent = sim.agents.get(id)!;
    const items = store.load();
    if (store.owed().length > 0) found.push(`${id} still waits on ${store.owed().map((o) => o.id).join(", ")}`);
    if (store.outbox().length > 0) found.push(`${id} has ${store.outbox().length} replies unsent`);
    if (store.inbox().some((m) => m.text !== "")) found.push(`${id} has messages never delivered`);
    if (agent.working) found.push(`${id} is still working`);
    const last = items.at(-1);
    if (last !== undefined && !(last.type === "message" && last.role === "assistant")) found.push(`${id}'s conversation ends with a ${last.type}, not its reply`);
    const calls = items.filter((i) => i.type === "tool_call");
    for (const call of calls) {
      const n = items.filter((i) => i.type === "tool_result" && i.callId === call.id).length;
      if (n !== 1) found.push(`${id}'s ${call.name} ${call.id} has ${n} results`);
    }
  }
  const root = sim.stores.get("root")!.load();
  const fromOwner = root.filter((i) => i.type === "message" && i.role === "user" && i.from === "owner").length;
  if (fromOwner !== sim.ownerSent) found.push(`the root was sent ${sim.ownerSent} messages and delivered ${fromOwner}`);
  // Each sub-agent's parent heard from it after its last message to it.
  for (const node of TREE.filter((n) => n.parent !== "owner")) {
    const items = sim.stores.get(node.id)!.load();
    const lastFromParent = items.findLastIndex((i) => i.type === "message" && i.role === "user" && i.from === node.parent);
    if (lastFromParent < 0) continue;
    const parent = sim.stores.get(node.parent)!.load();
    // The call that sent it, by its text, which is unique: a later one that a
    // restart cut short before it landed is owed nothing.
    const sent = (items[lastFromParent] as { text: string }).text;
    const asked = parent.findLastIndex((i) => i.type === "tool_call" && i.name === "message_sub_agent" && (i.input as { to: string; text: string }).to === node.id && (i.input as { text: string }).text === sent);
    const heard = parent.findLastIndex((i) => i.type === "message" && i.role === "user" && i.from === node.id);
    // An empty reply that arrives once the parent's turn has ended is dropped
    // there, by design, so only a reply with text must have arrived.
    const replies = items.slice(lastFromParent).filter((i) => i.type === "message" && i.role === "assistant" && i.text !== "");
    if (heard < asked && replies.length > 0) found.push(`${node.parent} never heard from ${node.id} after its last message to it`);
  }
  return found;
}

describe("a tree of agents acting at random always settles with everything answered", () => {
  // Each seed takes a second or two of timers, so they run side by side.
  const seeds = Array.from({ length: 100 }, (_, i) => i + 1);
  test.concurrent.each(seeds)("seed %i", async (seed) => {
    const sim = await simulate(seed);
    try {
      expect(faults(sim)).toEqual([]);
    } finally {
      for (const store of sim.stores.values()) store.close();
    }
  }, 90_000);
});

test("simulation waits for a reply queued after the idle snapshot", async () => {
  const parentStore = openStore(join(dir, "settle-parent.db"));
  const childStore = openStore(join(dir, "settle-child.db"));
  const parentPost = Promise.withResolvers<void>();
  const say = (text: string): Item => ({ type: "message", role: "assistant", text });
  const parent = new Agent({
    store: parentStore, model: new ScriptedModel([[say("parent reply")]]), tools: [], instructions: "",
    post: async () => {
      await parentPost.promise;
      return "delivered";
    },
  });
  const child = new Agent({
    store: childStore, model: new ScriptedModel([[say("child reply")]]), tools: [], instructions: "",
    post: async (text) => {
      // Deliver after the old settle loop had taken its second idle snapshot.
      await new Promise((resolve) => setTimeout(resolve, 5));
      parent.accept({ from: "child", text });
      return "delivered";
    },
  });
  const sim: Sim = {
    stores: new Map([["parent", parentStore], ["child", childStore]]),
    agents: new Map([["parent", parent], ["child", child]]),
    seen: [],
    ownerSent: 0,
    activity: 0,
  };

  vi.useFakeTimers();
  for (const agent of sim.agents.values()) {
    agent.on("saved", () => sim.activity++);
    agent.start();
  }
  let pending = 1;
  // The first idle snapshot sees both agents before the outside message.
  setTimeout(() => {
    pending--;
    child.accept({ from: "outside", text: "start" });
  }, 1);
  let settled = false;
  const settling = settle(sim, () => pending).then(() => { settled = true; });
  try {
    await vi.runAllTimersAsync();
    expect(parent.working).toBe(false);
    expect(parentStore.outbox()).toHaveLength(1);
    expect(settled, "the parent still has a reply in flight").toBe(false);
    parentPost.resolve();
    await vi.runAllTimersAsync();
    expect(settled).toBe(true);
    expect(parentStore.outbox()).toEqual([]);
  } finally {
    parentPost.resolve();
    await vi.runAllTimersAsync();
    await settling;
    vi.useRealTimers();
    parentStore.close();
    childStore.close();
  }
});

// A real runtime and server between a parent and its child, each agent a real
// loop and server in this process. nudged says whether the runtime's nudge
// reaches the parent: without it, the parent's minute check must find the stop.
test.each([{ nudged: false }, { nudged: true }])("a stopped child's parent hears it stopped even after a read, and the child replies after a new message (nudged: $nudged)", async ({ nudged }) => {
  const rootStore = openStore(join(dir, `read-root-${nudged}.db`));
  const childStore = openStore(join(dir, `read-child-${nudged}.db`));
  const servers: http.Server[] = [];
  const listen = async (server: http.Server) => {
    servers.push(server);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  };
  const docker = new FakeDocker();
  const urls = new Map<string, string>();
  const env = (id: string, key: string) =>
    docker.find(`jen-agent-${id}`)!.env.find((entry) => entry.startsWith(`${key}=`))?.slice(key.length + 1);
  const ownerToken = "owner-secret";
  let boot: (() => Promise<void>) | undefined;
  const nudges: string[] = [];
  const runtime = new Runtime({
    docker, name: "jen", image: "jen", workspaceImage: "jen-workspace", egressImage: "jen-egress", model: "m", maxDepth: 3, maxAgents: 10,
    agentURL: (container) => urls.get(container) ?? "http://127.0.0.1:1",
    ready: async () => { await boot?.(); },
    nudge: async (url, token) => {
      nudges.push(url);
      if (nudged) await nudgeAgent(url, token);
    },
  });
  const say = (text: string): Item => ({ type: "message", role: "assistant", text });
  vi.useFakeTimers({ toFake: ["setTimeout"] });
  // Closed at the end, so no check outlives the test.
  const opened: Agent[] = [];
  try {
    await runtime.startup(docker.add({ name: "jen-runtime" }).id);
    const root = await runtime.spawn(null, { spawn: true }, "root");
    const rootToken = env(root.id, "JEN_TOKEN")!;
    const base = await listen(createRuntimeServer({ runtime, ownerToken, model: { apiKey: "", baseURL: "http://unused" } }));
    const rootClient = new RuntimeClient(base, rootToken);
    const child = await rootClient.request("POST", "/agents", { grant: {}, name: "Helper" }) as { id: string };
    const check = vi.fn(unreachable(rootClient));
    const parent = new Agent({
      store: rootStore, tools: [], instructions: "", wait: true, unreachable: check, targets: subAgentTarget,
      model: new ScriptedModel([
        [{ type: "tool_call", name: "wait", id: "wait", input: {} }],
        [say("wait settled")],
        [say("reply received")],
      ]),
    });
    opened.push(parent);
    urls.set(`jen-agent-${root.id}`, await listen(createServer({ store: rootStore, agent: parent, token: rootToken })));
    parent.start();
    // The child had accepted work when its previous process stopped.
    childStore.accept({ from: root.id, text: "first task" });
    owes(rootStore, child.id);
    parent.accept({ from: "owner", text: "wait for the child" });
    await parent.idle();
    expect(rootStore.load().at(-1)).toMatchObject({ type: "tool_call", id: "wait" });

    // Each start of the child serves what its container's environment says.
    let childAgent: Agent | undefined;
    const childModel = new ScriptedModel([[say("actual child reply")]]);
    boot = async () => {
      const token = env(child.id, "JEN_TOKEN")!;
      if (env(child.id, "JEN_READ_ONLY") === "1") {
        urls.set(`jen-agent-${child.id}`, await listen(createReaderServer({ store: childStore, token })));
        return;
      }
      const client = new RuntimeClient(base, token);
      childAgent = new Agent({
        store: childStore, model: childModel, tools: [], instructions: "", parent: root.id, wake: env(child.id, "JEN_WAKE"),
        post: async (text, signal) => {
          await client.request("POST", `/agents/${root.id}/messages`, { text }, signal);
          return "delivered";
        },
      });
      childAgent.start();
      urls.set(`jen-agent-${child.id}`, await listen(createServer({ store: childStore, agent: childAgent, token })));
    };

    await runtime.stop(null, child.id);
    await vi.waitFor(() => expect(nudges).toHaveLength(1));
    if (!nudged) {
      // The read comes before the parent's next check, and leaves the child stopped.
      const read = await rootClient.request("GET", `/agents/${child.id}/conversation`) as { items: unknown[] };
      expect(read).toEqual({ items: [] });
      expect((await runtime.get(null, child.id)).state).toBe("stopped");
      expect(childAgent).toBeUndefined();
      await vi.advanceTimersByTimeAsync(LATER_MS);
    }
    await vi.waitFor(() => expect(rootStore.load().at(-1)).toEqual(say("wait settled")));
    expect(rootStore.owed()).toEqual([]);
    expect(rootStore.load()).toContainEqual({ type: "message", role: "user", from: child.id, fromName: "Helper", text: STILL_STOPPED });
    expect(childModel.calls).toHaveLength(0);

    await rootClient.request("POST", `/agents/${child.id}/messages`, { text: "resume the task" });
    await childAgent!.idle();
    await parent.idle();
    expect(rootStore.load()).toContainEqual({ type: "message", role: "user", from: child.id, fromName: "Helper", text: "actual child reply" });
  } finally {
    for (const agent of opened) agent.close();
    vi.useRealTimers();
    for (const server of servers) {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
    rootStore.close();
    childStore.close();
  }
});
