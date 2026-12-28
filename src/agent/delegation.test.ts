import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { DELIVERED, delegationTools, GONE, instructions, notSubAgent, readIdentity, RuntimeClient, RuntimeRefusal, STILL_STOPPED, subAgentTarget, toolsFor, unreachable, type Identity } from "./delegation.ts";
import { Agent, ALL_REPLIED, INTERRUPTED, jobEnded, LOST, NOTHING_TO_WAIT_FOR, NOT_RUN_STOPPED, type Tool } from "./loop.ts";
import type { Item, Json } from "./model/port.ts";
import { ScriptedModel } from "./model/scripted.ts";
import { openStore, type Store } from "./store.ts";

// Records that a sub-agent owes a reply to a message it got.
const owes = (store: Pick<Store, "owe" | "sentTo">, id: string) => {
  store.owe(id);
  store.sentTo(id);
};

const LUNA = { id: "openai/gpt-6-luna", use: "fast and cheap, for most work" };
const TERRA = { id: "openai/gpt-6.1-terra", use: "mid-tier, for everyday coding, writing and agentic work that needs more than luna; 10 times luna's price" };
const SOL = { id: "openai/gpt-6.2-sol", use: "the most capable, for the hardest reasoning and design; 20 times luna's price" };
const env = { JEN_AGENT_ID: "a1b2c3d4e5f6", JEN_PARENT: "owner", JEN_GRANT: '{"spawn":true}', JEN_MODEL: "openai/gpt-6-luna", JEN_MODELS: JSON.stringify([LUNA]) };

describe("the agent knows who it is", () => {
  test("reads its ID, parent, grant, model, offered models and wake ID", () => {
    expect(readIdentity({ ...env, JEN_WAKE: "w1" })).toEqual({ id: "a1b2c3d4e5f6", parent: "owner", grant: { spawn: true, workspace: false, internet: false }, model: "openai/gpt-6-luna", models: [LUNA], wake: "w1" });
    expect(readIdentity(env).wake).toBeUndefined();
    expect(readIdentity({ ...env, JEN_MODEL: SOL.id, JEN_MODELS: JSON.stringify([LUNA, TERRA, SOL]) })).toMatchObject({ model: SOL.id, models: [LUNA, TERRA, SOL] });
  });

  test("reads a grant with each capability", () => {
    expect(readIdentity({ ...env, JEN_GRANT: '{"spawn":false,"workspace":true}' }).grant).toEqual({ spawn: false, workspace: true, internet: false });
    expect(readIdentity({ ...env, JEN_GRANT: '{"spawn":false,"workspace":true,"internet":true}' }).grant).toEqual({ spawn: false, workspace: true, internet: true });
  });

  // The entrypoint, run as the container runs it, with everything else it needs.
  function main(overrides: Record<string, string | undefined>) {
    const vars: Record<string, string | undefined> = { ...process.env, JEN_TOKEN: "t", JEN_API_KEY: undefined, JEN_BASE_URL: undefined, ...env, ...overrides };
    for (const [name, value] of Object.entries(vars)) if (value === undefined) delete vars[name];
    return spawnSync(process.execPath, [join(import.meta.dirname, "main.ts")], { env: vars as NodeJS.ProcessEnv, encoding: "utf8", timeout: 10_000 });
  }

  test.each([
    ["JEN_MODEL", { JEN_MODEL: undefined }],
    ["JEN_TOKEN", { JEN_TOKEN: undefined }],
    ["JEN_AGENT_ID", { JEN_AGENT_ID: undefined }],
    ["JEN_PARENT", { JEN_PARENT: undefined }],
    ["JEN_PARENT", { JEN_PARENT: "" }],
    ["JEN_GRANT", { JEN_GRANT: undefined }],
    ["JEN_GRANT", { JEN_GRANT: "spawn" }],
    ["JEN_GRANT", { JEN_GRANT: '{"spawn":"yes"}' }],
    ["JEN_GRANT", { JEN_GRANT: '{"spawn":true,"docker":true}' }],
    ["JEN_GRANT", { JEN_GRANT: '{"spawn":false,"x":true}' }],
    ["JEN_GRANT", { JEN_GRANT: '{"spawn":false,"workspace":"yes"}' }],
    ["JEN_GRANT", { JEN_GRANT: '{"spawn":false,"internet":1}' }],
    ["JEN_WAKE", { JEN_WAKE: "" }],
    ["JEN_MODEL", { JEN_MODEL: "" }],
    ["JEN_MODELS", { JEN_MODELS: undefined }],
    ["JEN_MODELS", { JEN_MODELS: "luna" }],
    ["JEN_MODELS", { JEN_MODELS: "[]" }],
    ["JEN_MODELS", { JEN_MODELS: '["openai/gpt-6-luna"]' }],
    ["JEN_MODELS", { JEN_MODELS: '[{"id":"","use":"x"}]' }],
    ["JEN_MODELS", { JEN_MODELS: '[{"id":"openai/gpt-6-luna"}]' }],
  ])("exits non-zero naming %s when it's missing or malformed", (name, overrides) => {
    const run = main(overrides);
    expect(run.status).not.toBe(0);
    expect(run.status).not.toBeNull();
    expect(run.stderr).toContain(name);
  });
});

// A runtime that records each request and answers from answer, except that
// it lists listed: the root's one sub-agent, unless a test sets others or
// clears it, which leaves the list to answer. It runs no sub-agent: the
// runtime's live check (runtime.live.test.ts) and npm run eval delegate to
// real ones.
let runtime: http.Server;
let requests: { method: string; path: string; auth?: string; body: unknown }[];
let answer: (method: string, path: string) => { status: number; body?: unknown } | undefined;
let listed: unknown;
let client: RuntimeClient;
const subAgentOf = (parent: string, id = "d1d1d1d1d1d1", name = "Writer") => ({ id, parent, name, grant: { spawn: false }, model: "openai/gpt-6-luna", state: "running" });
beforeEach(async () => {
  requests = [];
  answer = () => ({ status: 202 });
  listed = [subAgentOf("a1b2c3d4e5f6")];
  runtime = http.createServer((req, res) => {
    let body = "";
    req.on("data", (chunk) => (body += chunk));
    req.on("end", () => {
      requests.push({ method: req.method!, path: req.url!, auth: req.headers.authorization, body: body === "" ? undefined : JSON.parse(body) });
      const response = req.method === "GET" && req.url === "/agents" && listed !== undefined ? { status: 200, body: listed } : answer(req.method!, req.url!);
      if (!response) return;
      const { status, body: reply } = response;
      res.writeHead(status, reply === undefined ? {} : { "Content-Type": "application/json" }).end(reply === undefined ? undefined : JSON.stringify(reply));
    });
  });
  await new Promise<void>((resolve) => runtime.listen(0, "127.0.0.1", resolve));
  client = new RuntimeClient(`http://127.0.0.1:${(runtime.address() as AddressInfo).port}`, "agent-token");
});
afterEach(async () => {
  runtime.closeAllConnections();
  await new Promise((resolve) => runtime.close(resolve));
});

const child: Identity = { id: "c0c0c0c0c0c0", parent: "a1b2c3d4e5f6", grant: { spawn: false, workspace: false, internet: false }, model: "openai/gpt-6-luna", models: [{ id: "openai/gpt-6-luna", use: "fast and cheap, for most work" }] };
const lead: Identity = { id: "e0e0e0e0e0e0", parent: "a1b2c3d4e5f6", grant: { spawn: true, workspace: false, internet: false }, model: "openai/gpt-6-luna", models: [{ id: "openai/gpt-6-luna", use: "fast and cheap, for most work" }] };
const root: Identity = { id: "a1b2c3d4e5f6", parent: "owner", grant: { spawn: true, workspace: false, internet: false }, model: "openai/gpt-6-luna", models: [{ id: "openai/gpt-6-luna", use: "fast and cheap, for most work" }] };
// A root whose tree is offered every allowed model, so it may choose.
const chooser: Identity = { ...root, models: [LUNA, TERRA, SOL] };
const signal = new AbortController().signal;

// A record of debts kept in memory, as the store keeps them.
function ledger() {
  const owed = new Set<string>();
  const unsent = new Set<string>();
  return {
    owed,
    owe: (id: string) => void (owed.has(id) || (owed.add(id), unsent.add(id))),
    sentTo: (id: string) => void unsent.delete(id),
    clearUnsent: () => (unsent.forEach((id) => owed.delete(id)), unsent.clear()),
    clear: (id: string) => void owed.delete(id),
    publish: () => 1,
    startJob: () => "job-1",
    stop: () => undefined,
  };
}
// The ledger as the tools take it.
const recordOf = (debts: ReturnType<typeof ledger>) => ({ ...debts, owed: () => [...debts.owed].map((id) => ({ id })) });
let debts: ReturnType<typeof ledger>;
beforeEach(() => (debts = ledger()));

// The delegation tools always answer at once, with text.
function toolOf(identity: Identity, name: string): Omit<Tool, "run"> & { run: (input: Json, signal: AbortSignal) => Promise<string> } {
  const found = delegationTools(identity, client, recordOf(debts)).find((t) => t.name === name);
  if (!found) throw new Error(`no tool ${name}`);
  return found as Omit<Tool, "run"> & { run: (input: Json, signal: AbortSignal) => Promise<string> };
}

describe("an agent messages only its own sub-agents", () => {
  test("a task is posted with the agent's own token, and is delivered", async () => {
    const output = await toolOf(root, "message_sub_agent").run({ to: "d1d1d1d1d1d1", text: "write a haiku" }, signal);
    expect(output).toBe(DELIVERED);
    expect(output).toBe("Delivered. Call wait now to receive the reply, unless you have independent work to do. If the reply is a question for you to pass on, end your turn with it.");
    expect(requests).toEqual([
      { method: "GET", path: "/agents", auth: "Bearer agent-token", body: undefined },
      { method: "POST", path: "/agents/d1d1d1d1d1d1/messages", auth: "Bearer agent-token", body: { text: "write a haiku" } },
    ]);
  });

  test("a send offers to and text only, and posts text alone even when given urgent", async () => {
    const send = toolOf(root, "message_sub_agent");
    expect(Object.keys((send.inputSchema as { properties: object }).properties)).toEqual(["to", "text"]);
    await send.run({ to: "d1d1d1d1d1d1", text: "stop", urgent: true }, signal);
    expect(requests.at(-1)!.body).toEqual({ text: "stop" });
  });

  test("only a workspace sender gets quoting guidance; the message is delivered literally", async () => {
    const send = toolOf({ ...root, grant: { ...root.grant, workspace: true } }, "message_sub_agent");
    expect(send.inputSchema).toMatchObject({ properties: { text: { description: "The message. Give a file's contents exactly, whitespace and final newline included. Put each command in backticks or a code block, so that nothing around it is run with it." } } });
    expect(toolOf(root, "message_sub_agent").inputSchema).toMatchObject({ properties: { text: { description: "The message." } } });
    const text = "Run `pwd`. Save these lines:\n```\n  hello\n```\n";
    await send.run({ to: "d1d1d1d1d1d1", text }, signal);
    expect(requests.at(-1)!.body).toEqual({ text });
  });

  test("a send with a missing receiver or text is refused before any request", async () => {
    const send = toolOf(root, "message_sub_agent");
    await expect(send.run({ text: "hi" }, signal)).rejects.toThrow(/to/);
    await expect(send.run({ to: "d1d1d1d1d1d1", text: "" }, signal)).rejects.toThrow(/text/);
    expect(requests).toEqual([]);
  });

  test("its description doesn't mention the parent", () => {
    expect(toolOf(root, "message_sub_agent").description).not.toMatch(/parent|owner|user/i);
  });
});

describe("a send to anyone but a sub-agent fails", () => {
  const posts = () => requests.filter((r) => r.method === "POST");
  const hint = (to: string) => `you have no sub-agent with the ID "${to}". Your sub-agents: 3f9a12bc4d5e (Writer), 81c0d2e4a9b7 (Research), a0a0a0a0a0a0 (Research). To reply, end your turn with text.`;
  beforeEach(() => {
    const by = (parent: string) => (id: string, name: string) => subAgentOf(parent, id, name);
    const own = by(root.id);
    listed = [own("3f9a12bc4d5e", "Writer"), own("81c0d2e4a9b7", "Research"), own("a0a0a0a0a0a0", "Research"), by("3f9a12bc4d5e")("b0b0b0b0b0b0", "Hidden")];
  });

  // Whatever is given in an ID's place, the IDs it could have meant are there:
  // a name, a name two sub-agents share, an ID as a sender line writes it, a
  // made-up address, and a grandchild.
  test.each(["Writer", "Research", "3f9a12bc4d5e (Writer)", "[user]", "owner", "b0b0b0b0b0b0"])("a send to %j posts nothing, owes nothing, and lists the sub-agents", async (to) => {
    await expect(toolOf(root, "message_sub_agent").run({ to, text: "here's the result" }, signal)).rejects.toThrow(hint(to));
    expect(posts()).toEqual([]);
    expect(debts.owed.size).toBe(0);
  });

  test.each(["stop_agent", "delete_agent", "view_sub_agent"])("%s given a name lists the sub-agents, and acts on nothing", async (name) => {
    await expect(toolOf(root, name).run({ id: "Writer" }, signal)).rejects.toThrow(hint("Writer"));
    expect(requests.map((r) => `${r.method} ${r.path}`)).toEqual(["GET /agents"]);
  });

  test("an agent with no sub-agents is told so", async () => {
    listed = [];
    await expect(toolOf(lead, "message_sub_agent").run({ to: root.id, text: "hi" }, signal)).rejects.toThrow(`you have no sub-agent with the ID "${root.id}". You have no sub-agents. To reply, end your turn with text.`);
  });

  test("a sub-agent deleted between the check and the post leaves nothing owed", async () => {
    answer = () => ({ status: 404, body: { error: "no agent 3f9a12bc4d5e" } });
    await expect(toolOf(root, "message_sub_agent").run({ to: "3f9a12bc4d5e", text: "hi" }, signal)).rejects.toThrow("no agent 3f9a12bc4d5e");
    expect(debts.owed.size).toBe(0);
  });
});

describe("the agent records which sub-agents owe it a reply", () => {
  test("a send records the debt before it posts", async () => {
    let owedWhilePosting = false;
    answer = () => ((owedWhilePosting = debts.owed.has("d1d1d1d1d1d1")), { status: 202 });
    await toolOf(root, "message_sub_agent").run({ to: "d1d1d1d1d1d1", text: "hi" }, signal);
    expect(owedWhilePosting).toBe(true);
    expect([...debts.owed]).toEqual(["d1d1d1d1d1d1"]);
  });

  test("a failed send owes nothing, unless the sub-agent owed already", async () => {
    answer = () => ({ status: 500, body: { error: "down" } });
    const send = toolOf(root, "message_sub_agent");
    // Only the post fails: the lookup still finds the sub-agent.
    await expect(send.run({ to: "d1d1d1d1d1d1", text: "hi" }, signal)).rejects.toThrow("500");
    expect(debts.owed.size).toBe(0);
    owes(debts, "d1d1d1d1d1d1");
    await expect(send.run({ to: "d1d1d1d1d1d1", text: "more" }, signal)).rejects.toThrow("500");
    expect([...debts.owed]).toEqual(["d1d1d1d1d1d1"]);
  });

  test("a confirmed stop or delete clears the sub-agent's debt, and a refused one doesn't", async () => {
    answer = (method) => (method === "DELETE" ? { status: 204 } : { status: 200, body: {} });
    debts.owe("d1d1d1d1d1d1");
    await toolOf(root, "stop_agent").run({ id: "d1d1d1d1d1d1" }, signal);
    expect(debts.owed.size).toBe(0);
    debts.owe("d1d1d1d1d1d1");
    await toolOf(root, "delete_agent").run({ id: "d1d1d1d1d1d1" }, signal);
    expect(debts.owed.size).toBe(0);
    debts.owe("d1d1d1d1d1d1");
    answer = () => ({ status: 409, body: { error: "busy" } });
    await expect(toolOf(root, "delete_agent").run({ id: "d1d1d1d1d1d1" }, signal)).rejects.toThrow("409");
    expect([...debts.owed]).toEqual(["d1d1d1d1d1d1"]);
  });
});

// The runtime's answers to a spawn: the new agent, then its task's delivery.
const spawns = (described: object) => (method: string, path: string) =>
  method === "POST" && path === "/agents" ? { status: 201, body: { id: "d1d1d1d1d1d1", parent: root.id, model: "openai/gpt-6-luna", state: "running", ...described } } : { status: 202 };

describe("a sub-agent starts with its first message", () => {
  const input = { name: "Writer", text: "Write a haiku.", grant: { spawn: false } };

  test("spawn_agent starts the agent, records that it owes a reply, then sends it the message", async () => {
    let owedWhilePosting = false;
    const spawned = spawns(input);
    answer = (method, path) => {
      if (path.endsWith("/messages")) owedWhilePosting = debts.owed.has("d1d1d1d1d1d1");
      return spawned(method, path);
    };
    await toolOf(root, "spawn_agent").run(input, signal);
    expect(requests).toEqual([
      { method: "POST", path: "/agents", auth: "Bearer agent-token", body: { name: "Writer", grant: { spawn: false } } },
      { method: "POST", path: "/agents/d1d1d1d1d1d1/messages", auth: "Bearer agent-token", body: { text: "Write a haiku." } },
    ]);
    expect(owedWhilePosting).toBe(true);
    expect([...debts.owed]).toEqual(["d1d1d1d1d1d1"]);
  });

  test("a spawn without a message fails naming text, and creates nothing", async () => {
    for (const text of [undefined, ""]) await expect(toolOf(root, "spawn_agent").run({ ...input, text } as Json, signal)).rejects.toThrow("text must be a non-empty string");
    expect(requests).toEqual([]);
  });

  test("a message that doesn't reach the new agent gives its ID, says how to send it, and leaves nothing owed", async () => {
    const spawned = spawns(input);
    answer = (method, path) => (path.endsWith("/messages") ? { status: 503, body: { error: "Writer isn't answering" } } : spawned(method, path));
    await expect(toolOf(root, "spawn_agent").run(input, signal)).rejects.toThrow(
      "d1d1d1d1d1d1 started, but its message may not have reached it: the runtime answered 503: Writer isn't answering",
    );
    expect(debts.owed.size).toBe(0);
  });

  test("a refused spawn sends nothing and leaves nothing owed", async () => {
    answer = () => ({ status: 403, body: { error: "the tree is full" } });
    await expect(toolOf(root, "spawn_agent").run(input, signal)).rejects.toThrow("the tree is full");
    expect(requests).toHaveLength(1);
    expect(debts.owed.size).toBe(0);
  });
});

describe("the model sees no agent ID it can't message", () => {
  test("spawn_agent returns the new agent's ID, name, grant and state, and not its parent", async () => {
    answer = spawns({ name: "Writer", grant: { spawn: false } });
    const [agent, delivered] = (await toolOf(root, "spawn_agent").run({ name: "Writer", text: "Write it.", grant: { spawn: false } }, signal)).split("\n");
    expect(JSON.parse(agent!)).toEqual({ id: "d1d1d1d1d1d1", name: "Writer", grant: { spawn: false }, state: "working" });
    expect(delivered).toBe(DELIVERED);
  });

  // The runtime calls an agent running for as long as its container is up.
  test("list_agents lists only direct sub-agents, without parents, each working while it owes a reply, idle once it doesn't, or stopped", async () => {
    listed = [
      { ...subAgentOf("owner", root.id, "home"), parent: null },
      subAgentOf(root.id, "d1d1d1d1d1d1", "Research"),
      subAgentOf(root.id, "d2d2d2d2d2d2", "Editor"),
      { ...subAgentOf(root.id, "d3d3d3d3d3d3", "Tester"), state: "stopped" },
      subAgentOf("d1d1d1d1d1d1", "f1f1f1f1f1f1", "Notes"),
    ];
    debts.owe("d1d1d1d1d1d1");
    const grant = { spawn: false };
    expect(JSON.parse(await toolOf(root, "list_agents").run({}, signal))).toEqual([
      { id: "d1d1d1d1d1d1", name: "Research", grant, state: "working" },
      { id: "d2d2d2d2d2d2", name: "Editor", grant, state: "idle" },
      { id: "d3d3d3d3d3d3", name: "Tester", grant, state: "stopped" },
    ]);
    expect(toolOf(root, "list_agents").description).toBe("List your sub-agents, with each one's name, grant and state: working, idle once it has replied, or stopped.");
  });

  test.each([root, lead, child])("instructions hold neither the agent's ID nor its parent's", (identity) => {
    const text = instructions(identity);
    expect(text).not.toContain(identity.id);
    expect(text).not.toContain(identity.parent);
  });
});

describe("delegation tools follow the grant", () => {
  test("an agent with spawn is offered every tool", () => {
    expect(delegationTools(root, client, recordOf(debts)).map((t) => t.name)).toEqual(["message_sub_agent", "spawn_agent", "list_agents", "stop_agent", "delete_agent", "view_sub_agent"]);
  });

  test("an agent without spawn is offered no tools", () => {
    expect(delegationTools(child, client, recordOf(debts))).toEqual([]);
  });

  const delegation = ["message_sub_agent", "spawn_agent", "list_agents", "stop_agent", "delete_agent", "view_sub_agent"];
  const workspace = ["run_command", "stop_command", "read_file", "write_file", "edit_file"];
  test.each([
    [{ spawn: true, workspace: false, internet: false }, delegation],
    [{ spawn: false, workspace: true, internet: false }, [...workspace, "publish_ui"]],
    [{ spawn: true, workspace: true, internet: false }, [...delegation, ...workspace, "publish_ui"]],
    [{ spawn: false, workspace: false, internet: false }, []],
  ])("a root with %j is offered its grant's tools", (grant, names) => {
    expect(toolsFor({ ...root, grant }, client, recordOf(debts), () => {}).map((t) => t.name)).toEqual(names);
  });

  test.each([
    [{ spawn: true, workspace: false, internet: false }, delegation],
    [{ spawn: false, workspace: true, internet: false }, workspace],
    [{ spawn: true, workspace: true, internet: false }, [...delegation, ...workspace]],
  ])("a sub-agent with %j is offered its grant's tools, never publish_ui", (grant, names) => {
    expect(toolsFor({ ...child, grant }, client, recordOf(debts), () => {}).map((t) => t.name)).toEqual(names);
  });

  test("spawn_agent offers only the capabilities the agent has, and says what needs workspace", () => {
    const offered = (grant: Identity["grant"]) =>
      (toolOf({ ...root, grant }, "spawn_agent").inputSchema as { properties: { grant: { properties: Record<string, { description: string }> } } }).properties.grant.properties;
    expect(Object.keys(offered({ spawn: true, workspace: false, internet: false }))).toEqual(["spawn"]);
    const local = offered({ spawn: true, workspace: true, internet: false });
    expect(Object.keys(local)).toEqual(["spawn", "workspace"]);
    expect(local.workspace!.description).toBe("Required to run commands or work with files.");
    const all = offered({ spawn: true, workspace: true, internet: true });
    expect(Object.keys(all)).toEqual(["spawn", "workspace", "internet"]);
    expect(all.workspace!.description).toBe("Required to run commands or work with files, and for `internet`.");
    expect(all.internet!.description).toContain("Needs `workspace`.");
  });

  // Without the quotes, luna ran a command with a full stop on its end (crew,
  // evals/2026-12-25T0448-d2eaab:255).
  test("spawn_agent takes everything a message does, described the same, and sends it as message_sub_agent does", async () => {
    const working = { ...root, grant: { ...root.grant, workspace: true } };
    for (const identity of [root, working]) {
      const schemaOf = (name: string) => toolOf(identity, name).inputSchema as { properties: Record<string, unknown>; required: string[] };
      const { to: _to, ...message } = schemaOf("message_sub_agent").properties;
      expect(schemaOf("spawn_agent").properties).toMatchObject(message);
      expect(schemaOf("spawn_agent").required).toEqual(expect.arrayContaining(schemaOf("message_sub_agent").required.filter((name) => name !== "to")));
    }
    answer = spawns({ name: "Writer", grant: { spawn: false } });
    const posted = async (name: string, input: Json) => (await toolOf(root, name).run(input, signal), requests.at(-1));
    expect(await posted("spawn_agent", { name: "Writer", text: "Write it.", grant: { spawn: false } })).toEqual(await posted("message_sub_agent", { to: "d1d1d1d1d1d1", text: "Write it." }));
  });

  test("stop and delete call their routes and return the runtime's answer, without the parent", async () => {
    answer = (method) =>
      method === "DELETE" ? { status: 204 } : { status: 200, body: { id: "d1d1d1d1d1d1", parent: root.id, grant: { spawn: false }, state: "stopped" } };
    const id = { id: "d1d1d1d1d1d1" };
    expect(JSON.parse(await toolOf(root, "stop_agent").run(id, signal))).toEqual({ id: "d1d1d1d1d1d1", grant: { spawn: false }, state: "stopped" });
    expect(await toolOf(root, "delete_agent").run(id, signal)).toBe("done");
    expect(requests.map((r) => `${r.method} ${r.path}`)).toEqual([
      "GET /agents",
      "POST /agents/d1d1d1d1d1d1/stop",
      "GET /agents",
      "DELETE /agents/d1d1d1d1d1d1",
    ]);
  });

  test("stop and delete refuse an agent that isn't the caller's own sub-agent, such as a grandchild, and call nothing", async () => {
    const own = { id: "e2e2e2e2e2e2", name: "Lead" };
    listed = [subAgentOf(root.id, own.id, own.name), subAgentOf(own.id)];
    debts.owe("d1d1d1d1d1d1");
    for (const name of ["stop_agent", "delete_agent"]) {
      await expect(toolOf(root, name).run({ id: "d1d1d1d1d1d1" }, signal)).rejects.toThrow(notSubAgent("d1d1d1d1d1d1", [own]));
    }
    expect(requests.map((r) => `${r.method} ${r.path}`)).toEqual(["GET /agents", "GET /agents"]);
    expect([...debts.owed]).toEqual(["d1d1d1d1d1d1"]);
  });
});

describe("a parent names its sub-agents, and may choose their models", () => {
  const schemaOf = (identity: Identity) => toolOf(identity, "spawn_agent").inputSchema as { properties: Record<string, { enum?: string[]; description?: string }>; required: string[] };

  test("spawn_agent requires a name, described for people", () => {
    const schema = schemaOf(root);
    expect(schema.required).toEqual(["name", "text", "grant"]);
    expect(schema.properties.name!.description).toBe('A short name for what the sub-agent is for, such as "Release 2.3". The user sees it. Address the sub-agent by its ID.');
  });

  test("a spawn without a name fails naming name, and creates nothing", async () => {
    for (const input of [{ text: "Write it.", grant: { spawn: false } }, { name: "", text: "Write it.", grant: { spawn: false } }] as Json[]) {
      await expect(toolOf(root, "spawn_agent").run(input, signal)).rejects.toThrow(/name/);
    }
    expect(requests).toEqual([]);
  });

  test("with one model offered, nothing mentions a model: not the schema, the results or the instructions", async () => {
    expect(Object.keys(schemaOf(root).properties)).toEqual(["name", "text", "grant"]);
    const described = { id: "d1d1d1d1d1d1", parent: root.id, name: "Writer", grant: { spawn: false }, model: "openai/gpt-6-luna", state: "running" };
    answer = () => ({ status: 200, body: described });
    const outputs = [
      await toolOf(root, "spawn_agent").run({ name: "Writer", text: "Write it.", grant: { spawn: false }, model: SOL.id }, signal),
      await toolOf(root, "stop_agent").run({ id: "d1d1d1d1d1d1" }, signal),
      await toolOf(root, "list_agents").run({}, signal),
    ];
    for (const output of outputs) expect(output).not.toMatch(/model|luna/);
    expect(requests[0]!.body).toEqual({ name: "Writer", grant: { spawn: false } });
    const all = JSON.stringify([instructions(root), toolsFor(root, client, recordOf(debts), () => {}).map(({ description, inputSchema }) => ({ description, inputSchema }))]);
    expect(all).not.toMatch(/gpt-|"model"|You run on|'s model/);
  });

  test("with three models offered, model is required, takes exactly those IDs, its description lists each with its use and names the agent's own, and so do the instructions", () => {
    const model = schemaOf(chooser).properties.model!;
    expect(model.enum).toEqual([LUNA.id, TERRA.id, SOL.id]);
    expect(model.description).toBe(
      [
        "The model it runs on, the one its task needs: routine work on the cheapest, hard reasoning or design on a stronger one. You run on `openai/gpt-6-luna`.",
        "- `openai/gpt-6-luna`: fast and cheap, for most work.",
        "- `openai/gpt-6.1-terra`: mid-tier, for everyday coding, writing and agentic work that needs more than luna; 10 times luna's price.",
        "- `openai/gpt-6.2-sol`: the most capable, for the hardest reasoning and design; 20 times luna's price.",
      ].join("\n"),
    );
    expect(schemaOf(chooser).required).toEqual(["name", "text", "grant", "model"]);
    expect(instructions(chooser)).toContain("You run on openai/gpt-6-luna.");
    expect(instructions({ ...chooser, model: SOL.id })).toContain("You run on openai/gpt-6.2-sol.");
    // Without it, luna never chose (evals/2026-12-13T0205-89f750, 0405-c16ccd).
    expect(instructions(chooser)).toContain("Choose a model for each sub-agent you start, by its task: routine work runs on the cheapest model, and hard reasoning or design, such as writing a design, on a stronger one. Set it with spawn_agent's model.");
    expect(instructions({ ...chooser, grant: { spawn: false, workspace: false, internet: false } })).not.toContain("Choose a model");
  });

  test("with a choice, a spawn without a model fails naming model and the offered IDs, and creates nothing", async () => {
    await expect(toolOf(chooser, "spawn_agent").run({ name: "Designer", text: "Design it.", grant: { spawn: false } }, signal)).rejects.toThrow(
      "model is required: one of openai/gpt-6-luna, openai/gpt-6.1-terra, openai/gpt-6.2-sol, chosen for the sub-agent's task",
    );
    expect(requests).toEqual([]);
  });

  test("a chosen model reaches the runtime, and results give each agent's model", async () => {
    const described = { id: "d1d1d1d1d1d1", parent: root.id, name: "Designer", grant: { spawn: false }, model: SOL.id, state: "running" };
    answer = () => ({ status: 201, body: described });
    const [spawned] = (await toolOf(chooser, "spawn_agent").run({ name: "Designer", text: "Design it.", grant: { spawn: false }, model: SOL.id }, signal)).split("\n");
    expect(requests[0]!.body).toEqual({ name: "Designer", grant: { spawn: false }, model: SOL.id });
    expect(JSON.parse(spawned!)).toEqual({ id: "d1d1d1d1d1d1", name: "Designer", grant: { spawn: false }, model: SOL.id, state: "working" });
    expect(JSON.parse(await toolOf(chooser, "list_agents").run({}, signal))).toMatchObject([{ id: "d1d1d1d1d1d1", model: LUNA.id }]);
    expect(toolOf(chooser, "list_agents").description).toContain("name, model, grant and state");
  });
});

describe("names for people, IDs for tools", () => {
  test("an agent with spawn is told to call sub-agents by name, and how their messages start", () => {
    for (const identity of [root, lead, chooser]) expect(instructions(identity)).toContain("Refer to sub-agents by name: IDs are only for your tools.");
    expect(instructions(root)).toContain('A message from anyone but the user starts with "From: <sender>".');
    expect(instructions(lead)).toContain('A message from anyone but your parent starts with "From: <sender>".');
    expect(instructions(child)).not.toMatch(/by name/);
  });
});

describe("RuntimeClient moves a file's raw bytes", () => {
  // A runtime that keeps the last body put, and answers a get with it, or
  // with refusal when one is set.
  let files: http.Server;
  let seen: { method: string; url: string; auth?: string; type?: string }[];
  let kept: Buffer;
  let refusal: { status: number; error: string } | undefined;
  let fileClient: RuntimeClient;
  beforeEach(async () => {
    seen = [];
    kept = Buffer.alloc(0);
    refusal = undefined;
    files = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (chunk: Buffer) => chunks.push(chunk));
      req.on("end", () => {
        seen.push({ method: req.method!, url: req.url!, auth: req.headers.authorization, type: req.headers["content-type"] });
        if (refusal) return void res.writeHead(refusal.status, { "Content-Type": "application/json" }).end(JSON.stringify({ error: refusal.error }));
        if (req.method === "PUT") return void ((kept = Buffer.concat(chunks)), res.writeHead(204).end());
        res.writeHead(200, { "Content-Type": "application/octet-stream" }).end(kept);
      });
    });
    await new Promise<void>((resolve) => files.listen(0, "127.0.0.1", resolve));
    fileClient = new RuntimeClient(`http://127.0.0.1:${(files.address() as AddressInfo).port}`, "agent-token");
  });
  afterEach(async () => {
    files.closeAllConnections();
    await new Promise((resolve) => files.close(resolve));
  });
  const bytes = Buffer.from(Array.from({ length: 256 }, (_, i) => i));

  test("bytes pass both ways unchanged, with the path encoded in the query and the agent's own token", async () => {
    await fileClient.writeFile("a b/ü?&#.bin", bytes);
    expect(await fileClient.readFile("a b/ü?&#.bin")).toEqual(bytes);
    const url = `/workspace/files?path=${encodeURIComponent("a b/ü?&#.bin")}`;
    expect(seen).toEqual([
      { method: "PUT", url, auth: "Bearer agent-token", type: "application/octet-stream" },
      { method: "GET", url, auth: "Bearer agent-token", type: undefined },
    ]);
  });

  test("a refusal throws a RuntimeRefusal with its status and message", async () => {
    refusal = { status: 404, error: "no file at notes/release.md" };
    const error = await fileClient.readFile("notes/release.md").catch((e) => e);
    expect(error).toBeInstanceOf(RuntimeRefusal);
    expect(error).toMatchObject({ status: 404, message: "the runtime answered 404: no file at notes/release.md" });
    refusal = { status: 400, error: "Permission denied" };
    await expect(fileClient.writeFile("ro.txt", bytes)).rejects.toMatchObject({ status: 400 });
  });
});

describe("a runtime refusal is a tool error", () => {
  let dir: string;
  let store: Store;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "jen-delegation-"));
    store = openStore(join(dir, "agent.db"));
  });
  afterEach(() => {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });

  test("a stop of an agent out of reach gets a result that starts with Error: and says it's no sub-agent", async () => {
    listed = [];
    const turn: Item[] = [{ type: "tool_call", id: "c1", name: "stop_agent", input: { id: "d1d1d1d1d1d1" } }];
    const model = new ScriptedModel([turn, [{ type: "message", role: "assistant", text: "ok" }]]);
    const agent = new Agent({ store, model, tools: delegationTools(root, client, store), instructions: "", parent: root.parent });
    agent.start();
    agent.accept({ from: root.parent, text: "stop d1" });
    await agent.idle();
    const output = (store.load().find((i) => i.type === "tool_result") as { output: string }).output;
    expect(output).toBe(`Error: ${notSubAgent("d1d1d1d1d1d1", [])}`);
    expect(output).not.toBe(INTERRUPTED);
  });

  test("a cancelled call aborts its request", async () => {
    const hung = http.createServer(() => {});
    await new Promise<void>((resolve) => hung.listen(0, "127.0.0.1", resolve));
    const slow = new RuntimeClient(`http://127.0.0.1:${(hung.address() as AddressInfo).port}`, "t");
    const abort = new AbortController();
    const sent = delegationTools(root, slow, recordOf(debts))[0]!.run({ to: "d1d1d1d1d1d1", text: "hi" } as Json, abort.signal);
    abort.abort();
    await expect(sent).rejects.toMatchObject({ name: "AbortError" });
    expect(debts.owed.size).toBe(0);
    hung.closeAllConnections();
    await new Promise((resolve) => hung.close(resolve));
  });
});

describe("an agent views a sub-agent's conversation", () => {
  const a2 = "d1d1d1d1d1d1";
  const viewed = { id: a2, parent: root.id, name: "Lead" };
  const writer = { id: "f1f1f1f1f1f1", parent: a2, name: "Writer" };
  const editor = { id: "e1e1e1e1e1e1", parent: a2, name: "Editor", state: "stopped" };
  const entry = (seq: number, item: Item) => ({ seq, item });
  // The runtime lists all descendants. The agent serves the last limit
  // items before the position, oldest first.
  const serve = (items: { seq: number; item: Item }[], agents: Json[] = [viewed]) => {
    listed = agents;
    answer = (_method, path) => {
      const query = new URLSearchParams(path.split("?")[1]);
      const before = Number(query.get("before") ?? Infinity);
      const limit = Number(query.get("limit"));
      const earlier = items.filter((e) => e.seq < before);
      return { status: 200, body: { items: earlier.slice(Math.max(0, earlier.length - limit)) } };
    };
  };
  const viewOf = (input: Json) => toolOf(root, "view_sub_agent").run(input, signal);

  test("a sub-agent at work, one line per item with positions, and no line for a tool result", async () => {
    serve([
      entry(41, { type: "message", role: "user", from: root.id, text: "Run the tests and fix any failures." }),
      entry(42, { type: "tool_call", id: "c1", name: "run_command", input: { command: "npm test" } }),
      entry(43, { type: "tool_result", callId: "c1", output: "Started job-1." }),
      entry(44, { type: "message", role: "assistant", text: "Running the tests." }),
      entry(45, { type: "message", role: "user", from: "job-1", text: "`npm test` exited with code 1.\nFAIL src/sum.test.ts" }),
    ]);
    expect(await viewOf({ id: a2 })).toBe(
      [
        "[41] parent: Run the tests and fix any failures.",
        "[42] → run_command npm test",
        `[44] ${a2}: Running the tests.`,
        "[45] job-1: `npm test` exited with code 1. ↵ FAIL src/sum.test.ts",
      ].join("\n"),
    );
    expect(requests.map((r) => `${r.method} ${r.path}`)).toEqual(["GET /agents", `GET /agents/${a2}/conversation?limit=50`]);
  });

  test("the view includes foreground job messages, even on a different page from their calls", async () => {
    serve([
      entry(1, { type: "tool_call", id: "c", name: "run_command", input: { command: "test" } }),
      entry(2, { type: "tool_result", callId: "c", job: "job-1", output: "`test` exited with code 0.\nreceipt" }),
      ...Array.from({ length: 49 }, (_, i) => entry(i + 3, { type: "tool_result", callId: `old-${i}`, output: "other" })),
    ]);
    expect(await viewOf({ id: a2 })).toBe("[1] → run_command test\n[2] job-1: `test` exited with code 0. ↵ receipt");
  });

  test("opening the same view after deletion hides the old name and address", async () => {
    const { id } = writer;
    const agents = [viewed, writer];
    serve([
      entry(1, { type: "tool_result", callId: "c", output: JSON.stringify(writer) }),
      entry(2, { type: "tool_call", id: "m", name: "message_sub_agent", input: { to: id, text: "Write it." } }),
      entry(3, { type: "message", role: "user", from: "runtime", text: `Still working: ${id}.` }),
      entry(4, { type: "tool_call", id: "v", name: "view_sub_agent", input: { id } }),
      entry(5, { type: "message", role: "user", from: id, fromName: "Writer", text: "Draft" }),
      entry(6, { type: "tool_call", id: "d", name: "delete_agent", input: { id } }),
    ], agents);
    const view = toolOf(root, "view_sub_agent");
    expect(await view.run({ id: a2 }, signal)).toBe("[2] → message_sub_agent Writer Write it.\n[4] → view_sub_agent Writer\n[5] Writer: Draft\n[6] → delete_agent Writer");
    agents.pop();
    expect(await view.run({ id: a2 }, signal)).toBe("[2] → message_sub_agent sub-agent Write it.\n[4] → view_sub_agent sub-agent\n[5] sub-agent: Draft\n[6] → delete_agent sub-agent");
  });

  test("an address in a malformed call stays out of the view", async () => {
    const { id } = writer;
    serve([
      entry(1, { type: "tool_call", id: "m", name: "message_sub_agent", input: { agent_id: id, text: "Write it." } }),
      entry(2, { type: "tool_call", id: "s", name: "stop_agent", input: id }),
      entry(3, { type: "tool_call", id: "v", name: "view_sub_agent", input: { id, before: id } }),
      entry(4, { type: "tool_call", id: "d", name: "delete_agent", input: [id] }),
    ], [viewed, writer]);
    expect(await viewOf({ id: a2 })).toBe([
      "[1] → message_sub_agent sub-agent Write it.",
      "[2] → stop_agent sub-agent",
      "[3] → view_sub_agent Writer",
      "[4] → delete_agent sub-agent",
    ].join("\n"));
  });

  test("one list names all four addressed calls across pages, even without a successful spawn result", async () => {
    serve([
      entry(1, { type: "tool_result", callId: "s", output: INTERRUPTED }),
      entry(2, { type: "tool_call", id: "m", name: "message_sub_agent", input: { to: writer.id, text: "Write it." } }),
      ...Array.from({ length: 47 }, (_, i) => entry(i + 3, { type: "tool_result", callId: `old-${i}`, output: "other" })),
      entry(50, { type: "tool_call", id: "v", name: "view_sub_agent", input: { id: editor.id, before: 25 } }),
      entry(51, { type: "tool_call", id: "stop", name: "stop_agent", input: { id: editor.id } }),
      entry(52, { type: "tool_call", id: "delete", name: "delete_agent", input: { id: writer.id } }),
    ], [viewed, writer, editor]);
    expect(await viewOf({ id: a2 })).toBe([
      "[2] → message_sub_agent Writer Write it.",
      "[50] → view_sub_agent Editor 25",
      "[51] → stop_agent Editor",
      "[52] → delete_agent Writer",
    ].join("\n"));
    expect(requests.map((r) => r.path)).toEqual(["/agents", `/agents/${a2}/conversation?limit=50`, `/agents/${a2}/conversation?limit=50&before=3`]);
  });

  test("a refused address can't pick up a parent's or sibling's name", async () => {
    serve([
      entry(1, { type: "message", role: "user", from: root.id, fromName: "Parent", text: "Stop it." }),
      entry(2, { type: "tool_call", id: "c", name: "stop_agent", input: { id: root.id } }),
      entry(3, { type: "tool_call", id: "s", name: "stop_agent", input: { id: child.id } }),
    ], [viewed, { id: child.id, parent: root.id, name: "Sibling" }]);
    expect(await viewOf({ id: a2 })).toBe("[1] parent: Stop it.\n[2] → stop_agent sub-agent\n[3] → stop_agent sub-agent");
  });

  test("text past 200 characters is cut, and says so", async () => {
    serve([entry(1, { type: "message", role: "assistant", text: "x".repeat(5000) })]);
    expect(await viewOf({ id: a2 })).toBe(`[1] ${a2}: ${"x".repeat(200)}… [cut: 5000 characters]`);
  });

  test("older items than fit end the view with the before that shows them, which pages back", async () => {
    const items = Array.from({ length: 120 }, (_, i) => entry(i + 1, { type: "message", role: "assistant", text: `${i + 1} ${"y".repeat(150)}` }));
    serve(items);
    const latest = (await viewOf({ id: a2 })).split("\n");
    expect(Buffer.byteLength(latest.slice(0, -1).join("\n"))).toBeLessThanOrEqual(8 * 1024);
    const first = Number(latest[0]!.match(/^\[(\d+)\]/)![1]);
    expect(latest.at(-2)).toMatch(/^\[120\] /);
    expect(latest.at(-1)).toBe(`[Older items exist. To see them, call view_sub_agent again with before ${first}.]`);
    const earlier = (await viewOf({ id: a2, before: first })).split("\n");
    expect(earlier.findLast((line) => /^\[\d+\]/.test(line))).toMatch(new RegExp(`^\\[${first - 1}\\] `));
    expect(requests.some((r) => r.path.includes(`before=${first}`))).toBe(true);
  });

  test("an empty conversation says so", async () => {
    serve([]);
    expect(await viewOf({ id: a2 })).toBe(`${a2}'s conversation is empty.`);
  });

  test("a parent and a listed grandchild are refused before any conversation is read", async () => {
    serve([], [viewed, writer]);
    for (const id of ["owner", writer.id]) await expect(viewOf({ id })).rejects.toThrow(notSubAgent(id, [viewed]));
    expect(requests.map((r) => r.path)).toEqual(["/agents", "/agents"]);
  });

  test("an invalid list can't authorize a read", async () => {
    listed = viewed;
    await expect(viewOf({ id: a2 })).rejects.toThrow("invalid agent list");
    expect(requests.map((r) => r.path)).toEqual(["/agents"]);
  });
});

describe("the agent is told how to work in a tree", () => {
  test("every model call carries the instructions", async () => {
    const dir = mkdtempSync(join(tmpdir(), "jen-delegation-"));
    const store = openStore(join(dir, "agent.db"));
    const model = new ScriptedModel([[{ type: "message", role: "assistant", text: "ok" }]]);
    const agent = new Agent({ store, model, tools: [], instructions: instructions(child), parent: child.parent });
    agent.start();
    agent.accept({ from: child.parent, text: "go" });
    await agent.idle();
    expect(model.calls.map((c) => c.instructions)).toEqual([instructions(child)]);
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });

  test("every agent is told whom it works for, that the end of its turn is its reply, and when to end it", () => {
    for (const [identity, whom] of [[root, "the user"], [lead, "your parent"], [child, "your parent"]] as const) {
      const text = instructions(identity);
      expect(text).toMatch(identity.parent === "owner" ? /You work for the user\./ : /Another agent, your parent, started you, and you work for it\./);
      expect(text).toContain(`the text you end your turn with is your reply to ${whom}, the only thing of yours they see.`);
      expect(text).toContain("the result, the answer to something they asked while you work, or a question only they can answer.");
    }
  });

  test("only an agent that can start work hears that it goes on after the turn, and of wait", () => {
    const working = { ...child, grant: { spawn: false, workspace: true, internet: false } };
    for (const identity of [root, lead, working]) expect(instructions(identity)).toContain("What you started keeps running after your turn ends, and wakes you when it reports. If you have nothing for them until it does, call wait instead.");
    expect(instructions(child)).not.toMatch(/wait/);
  });

  // Without the line about asking first, luna had the sub-agent write
  // placeholders (question, evals/2026-12-25T0322-26b8bf:40). Without the one
  // about acknowledging, a parent's thanks woke a sub-agent whose answer woke
  // the parent (relay, evals/2026-12-25T0408-35473b).
  test("only an agent with spawn hears of sub-agents: what they know, and when to ask before handing work out", () => {
    expect(instructions(root)).toContain("knows only what you tell it. Every message wakes it and gets a reply, so send one only for its work, never to acknowledge or to say you're waiting.");
    expect(instructions(root)).toContain("If the work needs something only the user can tell you, ask for it before you hand the work out, by ending your turn with the question.");
    expect(instructions(lead)).toContain("something only your parent can tell you");
    // Said in view_sub_agent's description alone, luna guessed or asked the
    // sub-agent in 6 of 30 runs (progress, evals/2026-12-25T0540-eebf41).
    expect(instructions(root)).toContain("To see how it's going, look at its conversation with view_sub_agent instead of asking it.");
    // Without this, luna said it had none in 44 of 90 runs (roster). At the end
    // of the line on sub-agents instead, it cost question 28 of 100 runs
    // (evals/2026-12-27T0032-916d94).
    expect(instructions(root)).toContain("\n\nYou may have sub-agents that your conversation doesn't mention: list_agents shows them all.\n\n");
    expect(instructions(child)).not.toMatch(/sub-agent/i);
  });

  // publish_ui's description says what the agent needs (see ui.ts), so a
  // root only an application reaches is told nothing of a UI.
  test("no agent's instructions mention a UI, a root with workspace included", () => {
    for (const identity of [root, { ...root, grant: { spawn: true, workspace: true, internet: false } }, { ...child, grant: { spawn: false, workspace: true, internet: false } }, { ...lead, grant: { spawn: true, workspace: true, internet: false } }]) {
      expect(instructions(identity)).not.toMatch(/publish_ui|UI/);
    }
  });
});

describe("a start asks the runtime about sub-agents that owe a reply", () => {
  beforeEach(() => (listed = undefined));

  test("subAgentTarget names the sub-agent a send, stop or delete acts on, and nothing else", () => {
    const call = (name: string, input: Json) => ({ type: "tool_call" as const, id: "c", name, input });
    expect(subAgentTarget(call("message_sub_agent", { to: "a1", text: "x" }))).toBe("a1");
    expect(subAgentTarget(call("stop_agent", { id: "a3" }))).toBe("a3");
    expect(subAgentTarget(call("delete_agent", { id: "a4" }))).toBe("a4");
    expect(subAgentTarget(call("view_sub_agent", { id: "a5" }))).toBeUndefined();
    expect(subAgentTarget(call("message_sub_agent", { to: 4 }))).toBeUndefined();
    expect(subAgentTarget(call("stop_agent", null))).toBeUndefined();
    expect(subAgentTarget({ type: "message", role: "assistant", text: "a1" })).toBeUndefined();
  });

  test("one list finds the stopped and the deleted, and a running agent is never asked about", async () => {
    answer = () => ({
      status: 200,
      body: [
        subAgentOf(root.id, "a0a0a0a0a0a0"),
        { ...subAgentOf(root.id, "b1b1b1b1b1b1"), name: null, state: "stopped" },
        subAgentOf(root.id, "d1d1d1d1d1d1"),
      ],
    });
    expect(await unreachable(client)(["a0a0a0a0a0a0", "b1b1b1b1b1b1", "c1c1c1c1c1c1"])).toEqual([
      { from: "b1b1b1b1b1b1", text: STILL_STOPPED },
      { from: "c1c1c1c1c1c1", text: GONE },
    ]);
    expect(requests.map((r) => `${r.method} ${r.path}`)).toEqual(["GET /agents"]);
  });

  test("a stopped sub-agent's notice carries its name, and a deleted one's only its ID", async () => {
    answer = () => ({ status: 200, body: [{ ...subAgentOf(root.id, "b1b1b1b1b1b1"), name: "Writer", state: "stopped" }] });
    expect(await unreachable(client)(["b1b1b1b1b1b1", "c1c1c1c1c1c1"])).toEqual([
      { from: "b1b1b1b1b1b1", fromName: "Writer", text: STILL_STOPPED },
      { from: "c1c1c1c1c1c1", text: GONE },
    ]);
  });

  test("no owed agents means no request", async () => {
    expect(await unreachable(client)([])).toEqual([]);
    expect(requests).toEqual([]);
  });

  test.each([404, 502])("a %s refusal can be retried and does not report deletion", async (status) => {
    const id = "a0a0a0a0a0a0";
    const check = unreachable(client);
    answer = () => ({ status, body: { error: "no agent list available" } });
    await expect(check([id])).rejects.toMatchObject({ status });
    answer = () => ({ status: 200, body: [subAgentOf(root.id, id)] });
    expect(await check([id])).toEqual([]);
  });

  test.each([
    { error: "no agent list available" },
    [null],
    [{ id: "a0a0a0a0a0a0", state: "unknown" }],
    [subAgentOf(root.id, "a0a0a0a0a0a0"), subAgentOf(root.id, "a0a0a0a0a0a0")],
  ].map((body) => ({ body })))("rejects an invalid snapshot: $body", async ({ body }) => {
    answer = () => ({ status: 200, body });
    await expect(unreachable(client)(["b1b1b1b1b1b1"])).rejects.toThrow(/invalid agent list/);
  });

  test("a runtime that never answers is cut off by the snapshot deadline", async () => {
    answer = () => undefined;
    const realTimeout = AbortSignal.timeout;
    const timeout = vi.spyOn(AbortSignal, "timeout").mockImplementationOnce(() => realTimeout(50));
    try {
      await expect(unreachable(client)(["a0a0a0a0a0a0", "b1b1b1b1b1b1"])).rejects.toMatchObject({ name: "AbortError" });
      expect(timeout).toHaveBeenCalledExactlyOnceWith(60_000);
    } finally {
      timeout.mockRestore();
    }
  });
});

describe("a call on a sub-agent that a stop cut short", () => {
  const sub = "d1d1d1d1d1d1";
  let dir: string;
  let store: Store;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "jen-delegation-"));
    store = openStore(join(dir, "agent.db"));
  });
  // Every agent a test made, closed before its store, so no timer outlives it.
  const made: Agent[] = [];
  afterEach(() => {
    for (const a of made.splice(0)) a.close();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });

  function recovering(runtime?: RuntimeClient) {
    const wait: Item = { type: "tool_call", id: "w1", name: "wait", input: {} };
    const model = new ScriptedModel([[wait], [{ type: "message", role: "assistant", text: "done" }]]);
    const a = new Agent({
      store, model, tools: delegationTools(root, runtime ?? client, store), instructions: "", parent: root.parent, wait: true,
      unreachable: runtime && unreachable(runtime),
    });
    made.push(a);
    return a;
  }

  // Runs call until the runtime has it, where the process dies, then starts
  // a new process on the same store whose model waits. landed says whether
  // the runtime acted on the call before the process died; after says what a
  // look at the sub-agent then finds.
  async function cutShort(call: Item, after: () => Json | undefined) {
    let reached = false;
    let landed = false;
    const runtime = {
      async request(method: string, path: string) {
        if (method === "GET") {
          const found = landed ? after() : { id: sub, parent: root.id, grant: { spawn: false }, state: "running" };
          if (path === "/agents") return found === undefined ? [] : [found];
          if (found === undefined) throw new RuntimeRefusal(404, `no agent ${sub}`);
          return found;
        }
        reached = true;
        return new Promise(() => {});
      },
    } as unknown as RuntimeClient;
    const first = new Agent({ store, model: new ScriptedModel([[call]]), tools: delegationTools(root, runtime, store), instructions: "", parent: root.parent, wait: true });
    first.start();
    first.accept({ from: root.parent, text: "go" });
    await vi.waitFor(() => expect(reached).toBe(true));
    return {
      restart(took: boolean) {
        landed = took;
        const second = recovering(runtime);
        second.start();
        return second;
      },
    };
  }
  const resultOf = (id: string) => store.load().find((i) => i.type === "tool_result" && i.callId === id);

  test("a refused snapshot leaves the reply owed until the next check confirms deletion", async () => {
    vi.useFakeTimers();
    try {
      owes(store, sub);
      const request = vi.fn<RuntimeClient["request"]>()
        .mockRejectedValueOnce(new RuntimeRefusal(404, "no agent list available"))
        .mockResolvedValue([]);
      const agent = new Agent({
        store, model: new ScriptedModel([]), tools: [], instructions: "",
        wake: "w1", later: 10, unreachable: unreachable({ request } as unknown as RuntimeClient),
      });
      made.push(agent);
      agent.start();
      await agent.idle();
      expect(request).toHaveBeenCalledTimes(1);
      expect(store.owed()).toEqual([{ id: sub }]);
      expect(store.inbox()).toEqual([]);

      await vi.advanceTimersByTimeAsync(10);
      await agent.idle();
      expect(request).toHaveBeenCalledTimes(2);
      expect(store.inbox()).toEqual([{ from: sub, text: GONE }]);
    } finally {
      vi.useRealTimers();
    }
  });

  test("a message leaves no reply owed, so a wait after the restart doesn't wait for good", async () => {
    const run = await cutShort({ type: "tool_call", id: "c1", name: "message_sub_agent", input: { to: sub, text: "do it" } }, () => undefined);
    expect(store.owed()).toEqual([{ id: sub }]);
    const second = run.restart(false);
    await second.idle();
    expect(resultOf("c1")).toMatchObject({ output: INTERRUPTED });
    expect(resultOf("w1")).toMatchObject({ output: NOTHING_TO_WAIT_FOR });
    expect(store.owed()).toEqual([]);
    expect(second.working).toBe(false);
  });

  test.each([false, true])("another crash (results saved: %s) neither strands debt nor treats a skipped send as interrupted", async (saved) => {
    const other = "b1b1b1b1b1b1";
    owes(store, other);
    store.save([
      { type: "tool_call", id: "c1", name: "message_sub_agent", input: { to: sub, text: "do it" } },
      { type: "tool_call", id: "c2", name: "message_sub_agent", input: { to: other, text: "do this too" } },
    ]);
    store.owe(sub);
    const second = recovering();
    const crash = () => {
      throw new Error("crashed again");
    };
    if (saved) second.once("saved", crash);
    else vi.spyOn(store, "save").mockImplementationOnce(crash);
    expect(() => second.start()).toThrow("crashed again");
    store.close();
    store = openStore(join(dir, "agent.db"));
    expect(store.owed()).toEqual([{ id: other }]);
    const third = recovering();
    third.start();
    await third.idle();
    expect(resultOf("c1")).toMatchObject({ output: INTERRUPTED });
    expect(resultOf("c2")).toMatchObject({ output: NOT_RUN_STOPPED });
    expect(store.owed()).toEqual([{ id: other }]);
    expect(requests).toEqual([]);
  });

  test("an interrupted send with a job ID leaves the held job to receive its lost result", async () => {
    const job = store.startJob("do work");
    store.save([
      { type: "tool_call", id: "j1", name: "run_command", input: { command: "do work" } },
      { type: "tool_call", id: "c1", name: "message_sub_agent", input: { to: job, text: "do it" } },
    ]);
    store.hold(job, "j1");
    const second = recovering();
    second.start();
    await second.idle();
    expect(resultOf("c1")).toMatchObject({ output: INTERRUPTED });
    expect(resultOf("j1")).toMatchObject({ output: jobEnded("do work", LOST) });
    expect(store.owed()).toEqual([]);
  });

  test.each([null, { to: sub }])("an interrupted malformed send (%j) preserves earlier debt and lets the agent start", async (input) => {
    owes(store, sub);
    store.save([{ type: "tool_call", id: "c1", name: "message_sub_agent", input }]);
    const second = recovering();
    second.start();
    await second.idle();
    expect(resultOf("c1")).toMatchObject({ output: INTERRUPTED });
    expect(resultOf("w1")).toBeUndefined();
    expect(store.owed()).toEqual([{ id: sub }]);
  });

  test.each([
    ["stop_agent", { id: sub, parent: root.id, grant: { spawn: false }, state: "stopped" }, STILL_STOPPED],
    ["delete_agent", undefined, GONE],
  ] as const)("a %s that took is found at the restart, and the sub-agent's notice ends the wait", async (name, after, notice) => {
    owes(store, sub);
    const run = await cutShort({ type: "tool_call", id: "c1", name, input: { id: sub } }, () => after);
    const second = run.restart(true);
    await second.idle();
    expect(resultOf("c1")).toMatchObject({ output: INTERRUPTED });
    expect(resultOf("w1")).toMatchObject({ output: ALL_REPLIED });
    expect(store.load()).toContainEqual({ type: "message", role: "user", from: sub, text: notice });
    expect(store.owed()).toEqual([]);
    expect(second.working).toBe(false);
  });

  test.each([
    ["message_sub_agent", { to: sub, text: "Write it." }],
    ["spawn_agent", { name: "Writer", text: "Write it.", grant: { spawn: false } }],
  ])("a message %s delivered is still owed a reply after a restart", async (name, input) => {
    const agent = { id: sub, parent: root.id, name: "Writer", grant: { spawn: false }, state: "running" };
    const runtime = { request: async (method: string) => (method === "GET" ? [agent] : agent) } as unknown as RuntimeClient;
    await delegationTools(root, runtime, store).find((t) => t.name === name)!.run(input, signal);
    store.close();
    store = openStore(join(dir, "agent.db"));
    const second = recovering(runtime);
    second.start();
    second.accept({ from: root.parent, text: "go" });
    await second.idle();
    expect(resultOf("w1")).toBeUndefined();
    expect(store.owed()).toEqual([{ id: sub }]);
  });

  test("a second message cut short leaves what the sub-agent owed for the first", async () => {
    owes(store, sub);
    const run = await cutShort({ type: "tool_call", id: "c1", name: "message_sub_agent", input: { to: sub, text: "and this" } }, () => undefined);
    const second = run.restart(false);
    await second.idle();
    expect(resultOf("c1")).toMatchObject({ output: INTERRUPTED });
    expect(resultOf("w1")).toBeUndefined();
    expect(store.owed()).toEqual([{ id: sub }]);
  });

  test("a spawn cut short while its message is on its way leaves no reply owed", async () => {
    let posting = false;
    const runtime = {
      async request(_method: string, path: string) {
        if (path === "/agents") return { id: sub, parent: root.id, name: "Writer", grant: { spawn: false }, state: "running" };
        posting = true;
        return new Promise(() => {});
      },
    } as unknown as RuntimeClient;
    const call: Item = { type: "tool_call", id: "c1", name: "spawn_agent", input: { name: "Writer", text: "Write it.", grant: { spawn: false } } };
    const first = new Agent({ store, model: new ScriptedModel([[call]]), tools: delegationTools(root, runtime, store), instructions: "", parent: root.parent, wait: true });
    first.start();
    first.accept({ from: root.parent, text: "go" });
    await vi.waitFor(() => expect(posting).toBe(true));
    expect(store.owed()).toEqual([{ id: sub }]);
    const second = recovering();
    second.start();
    await second.idle();
    expect(resultOf("c1")).toMatchObject({ output: INTERRUPTED });
    expect(resultOf("w1")).toMatchObject({ output: NOTHING_TO_WAIT_FOR });
    expect(store.owed()).toEqual([]);
  });

  test("a stop that didn't take leaves the running sub-agent's reply owed", async () => {
    owes(store, sub);
    const run = await cutShort({ type: "tool_call", id: "c1", name: "stop_agent", input: { id: sub } }, () => undefined);
    const second = run.restart(false);
    await second.idle();
    expect(store.owed()).toEqual([{ id: sub }]);
    expect(resultOf("w1")).toBeUndefined();
    second.accept({ from: sub, text: "here it is" });
    await second.idle();
    expect(resultOf("w1")).toMatchObject({ output: ALL_REPLIED });
  });
});
