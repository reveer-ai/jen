import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { DELIVERED, delegationTools, GONE, instructions, notSubAgent, readIdentity, RuntimeClient, RuntimeRefusal, STILL_STOPPED, toolsFor, unreachable, type Identity } from "./delegation.ts";
import { subAgentTarget } from "./targets.ts";
import { Agent, ALL_REPLIED, INTERRUPTED, jobEnded, LOST, NOTHING_TO_WAIT_FOR, NOT_RUN_STOPPED, type Tool } from "./loop.ts";
import type { Item, Json } from "./model/port.ts";
import { ScriptedModel } from "./model/scripted.ts";
import { openStore, type Store } from "./store.ts";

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
// it answers a lookup of one agent from lookup. By default every agent looked
// up is the root's sub-agent. It runs no sub-agent: the runtime's live check
// (runtime.live.test.ts) and npm run eval delegate to real ones.
let runtime: http.Server;
let requests: { method: string; path: string; auth?: string; body: unknown }[];
let answer: (method: string, path: string) => { status: number; body?: unknown } | undefined;
let lookup: (id: string) => { status: number; body?: unknown };
let client: RuntimeClient;
const subAgentOf = (parent: string) => (id: string) => ({ status: 200, body: { id, parent, grant: { spawn: false }, state: "running" } });
beforeEach(async () => {
  requests = [];
  answer = () => ({ status: 202 });
  lookup = subAgentOf("a1b2c3d4e5f6");
  runtime = http.createServer((req, res) => {
    let body = "";
    req.on("data", (chunk) => (body += chunk));
    req.on("end", () => {
      requests.push({ method: req.method!, path: req.url!, auth: req.headers.authorization, body: body === "" ? undefined : JSON.parse(body) });
      const one = req.method === "GET" ? req.url!.match(/^\/agents\/([^/]+)$/) : null;
      const response = one ? lookup(decodeURIComponent(one[1]!)) : answer(req.method!, req.url!);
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
  return {
    owed,
    owe: (id: string) => !owed.has(id) && Boolean(owed.add(id)),
    rememberName: () => {},
    clear: (id: string) => void owed.delete(id),
    publish: () => 1,
    startJob: () => "job-1",
    stop: () => undefined,
    owed_: () => [...owed].map((id) => ({ id })),
  };
}
let debts: ReturnType<typeof ledger>;
beforeEach(() => (debts = ledger()));

// The delegation tools always answer at once, with text.
function toolOf(identity: Identity, name: string): Omit<Tool, "run"> & { run: (input: Json, signal: AbortSignal) => Promise<string> } {
  const found = delegationTools(identity, client, debts).find((t) => t.name === name);
  if (!found) throw new Error(`no tool ${name}`);
  return found as Omit<Tool, "run"> & { run: (input: Json, signal: AbortSignal) => Promise<string> };
}

describe("an agent messages only its own sub-agents", () => {
  test("a task is posted with the agent's own token, and is delivered", async () => {
    const output = await toolOf(root, "message_sub_agent").run({ to: "d1d1d1d1d1d1", text: "write a haiku" }, signal);
    expect(output).toBe(DELIVERED);
    expect(output).toBe("Delivered. Call wait now to receive the reply, unless you have independent work to do. The reply may be a question for you to pass on.");
    expect(requests).toEqual([
      { method: "GET", path: "/agents/d1d1d1d1d1d1", auth: "Bearer agent-token", body: undefined },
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
    expect(send.inputSchema).toMatchObject({ properties: { text: { description: "The message. Put commands in backticks or a code block." } } });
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
  const hint = (to: string) => `you have no sub-agent ${to}. Use an ID from spawn_agent or list_agents. To reply, end your turn with text.`;

  const posts = () => requests.filter((r) => r.method === "POST");

  test.each([
    [lead, "a1b2c3d4e5f6"],
    [root, "owner"],
    [root, "[user]"],
  ])("a send to %j, which the runtime doesn't show the agent, posts nothing", async (identity, to) => {
    lookup = (id) => ({ status: 404, body: { error: `no agent ${id}` } });
    await expect(toolOf(identity, "message_sub_agent").run({ to, text: "here's the result" }, signal)).rejects.toThrow(hint(to));
    expect(posts()).toEqual([]);
    expect(debts.owed.size).toBe(0);
  });

  test("a send to a grandchild posts nothing and owes nothing", async () => {
    lookup = subAgentOf("d1d1d1d1d1d1");
    await expect(toolOf(root, "message_sub_agent").run({ to: "f1f1f1f1f1f1", text: "hi" }, signal)).rejects.toThrow(hint("f1f1f1f1f1f1"));
    expect(posts()).toEqual([]);
    expect(debts.owed.size).toBe(0);
  });

  test("a sub-agent deleted between the check and the post gets the same error", async () => {
    answer = () => ({ status: 404, body: { error: "no agent d1d1d1d1d1d1" } });
    await expect(toolOf(root, "message_sub_agent").run({ to: "d1d1d1d1d1d1", text: "hi" }, signal)).rejects.toThrow(hint("d1d1d1d1d1d1"));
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
    debts.owe("d1d1d1d1d1d1");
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

describe("the model sees no agent ID it can't message", () => {
  test("spawn_agent returns the new agent's ID, name, grant and state, and not its parent", async () => {
    answer = () => ({ status: 201, body: { id: "d1d1d1d1d1d1", parent: root.id, name: "Writer", grant: { spawn: false }, model: "openai/gpt-6-luna", state: "running" } });
    const output = await toolOf(root, "spawn_agent").run({ name: "Writer", grant: { spawn: false } }, signal);
    expect(requests).toEqual([{ method: "POST", path: "/agents", auth: "Bearer agent-token", body: { name: "Writer", grant: { spawn: false } } }]);
    expect(JSON.parse(output)).toEqual({ id: "d1d1d1d1d1d1", name: "Writer", grant: { spawn: false }, state: "running" });
  });

  test("list_agents lists only direct sub-agents, without parents", async () => {
    answer = () => ({
      status: 200,
      body: [
        { id: root.id, parent: null, name: "home", grant: { spawn: true }, model: "openai/gpt-6-luna", state: "running" },
        { id: "d1d1d1d1d1d1", parent: root.id, name: "Research", grant: { spawn: true }, model: "openai/gpt-6-luna", state: "running" },
        { id: "f1f1f1f1f1f1", parent: "d1d1d1d1d1d1", name: "Notes", grant: { spawn: false }, model: "openai/gpt-6-luna", state: "stopped" },
      ],
    });
    expect(JSON.parse(await toolOf(root, "list_agents").run({}, signal))).toEqual([{ id: "d1d1d1d1d1d1", name: "Research", grant: { spawn: true }, state: "running" }]);
  });

  test.each([root, lead, child])("instructions hold neither the agent's ID nor its parent's", (identity) => {
    const text = instructions(identity);
    expect(text).not.toContain(identity.id);
    expect(text).not.toContain(identity.parent);
  });
});

describe("delegation tools follow the grant", () => {
  test("an agent with spawn is offered every tool", () => {
    expect(delegationTools(root, client, debts).map((t) => t.name)).toEqual(["message_sub_agent", "spawn_agent", "list_agents", "stop_agent", "start_agent", "delete_agent", "view_sub_agent"]);
  });

  test("an agent without spawn is offered no tools", () => {
    expect(delegationTools(child, client, debts)).toEqual([]);
  });

  const delegation = ["message_sub_agent", "spawn_agent", "list_agents", "stop_agent", "start_agent", "delete_agent", "view_sub_agent"];
  const workspace = ["run_command", "stop_command", "read_file", "write_file", "edit_file"];
  test.each([
    [{ spawn: true, workspace: false, internet: false }, delegation],
    [{ spawn: false, workspace: true, internet: false }, [...workspace, "publish_ui"]],
    [{ spawn: true, workspace: true, internet: false }, [...delegation, ...workspace, "publish_ui"]],
    [{ spawn: false, workspace: false, internet: false }, []],
  ])("a root with %j is offered its grant's tools", (grant, names) => {
    expect(toolsFor({ ...root, grant }, client, { ...debts, owed: debts.owed_ }, () => {}).map((t) => t.name)).toEqual(names);
  });

  test.each([
    [{ spawn: true, workspace: false, internet: false }, delegation],
    [{ spawn: false, workspace: true, internet: false }, workspace],
    [{ spawn: true, workspace: true, internet: false }, [...delegation, ...workspace]],
  ])("a sub-agent with %j is offered its grant's tools, never publish_ui", (grant, names) => {
    expect(toolsFor({ ...child, grant }, client, { ...debts, owed: debts.owed_ }, () => {}).map((t) => t.name)).toEqual(names);
  });

  test("spawn_agent can pass internet on, and says it needs workspace", () => {
    const tool = toolOf(root, "spawn_agent");
    expect(tool.description).toContain("With `internet` (which needs `workspace`), its commands can reach the internet.");
    const schema = tool.inputSchema as { properties: { grant: { properties: Record<string, unknown> } } };
    expect(schema.properties.grant.properties.internet).toEqual({ type: "boolean" });
  });

  test("spawn_agent can pass workspace on", () => {
    const schema = toolOf(root, "spawn_agent").inputSchema as { properties: { grant: { properties: object } } };
    expect(Object.keys(schema.properties.grant.properties)).toEqual(["spawn", "workspace", "internet"]);
    expect(schema.properties.grant.properties).toHaveProperty("workspace", { type: "boolean" });
    const sender = toolOf({ ...root, grant: { ...root.grant, workspace: true } }, "spawn_agent");
    expect(sender.inputSchema).toMatchObject({ properties: { grant: { properties: { workspace: { description: expect.stringContaining("run commands") } } } } });
  });

  test("stop, start and delete call their routes and return the runtime's answer, without the parent", async () => {
    answer = (method, path) =>
      method === "DELETE" ? { status: 204 } : { status: 200, body: { id: "d1d1d1d1d1d1", parent: root.id, grant: { spawn: false }, state: path.endsWith("/stop") ? "stopped" : "running" } };
    const id = { id: "d1d1d1d1d1d1" };
    expect(JSON.parse(await toolOf(root, "stop_agent").run(id, signal))).toEqual({ id: "d1d1d1d1d1d1", grant: { spawn: false }, state: "stopped" });
    expect(JSON.parse(await toolOf(root, "start_agent").run(id, signal))).toEqual({ id: "d1d1d1d1d1d1", grant: { spawn: false }, state: "running" });
    expect(await toolOf(root, "delete_agent").run(id, signal)).toBe("done");
    expect(requests.map((r) => `${r.method} ${r.path}`)).toEqual([
      "GET /agents/d1d1d1d1d1d1",
      "POST /agents/d1d1d1d1d1d1/stop",
      "GET /agents/d1d1d1d1d1d1",
      "POST /agents/d1d1d1d1d1d1/start",
      "GET /agents/d1d1d1d1d1d1",
      "DELETE /agents/d1d1d1d1d1d1",
    ]);
  });

  test("stop, start and delete refuse an agent that isn't the caller's own sub-agent, such as a grandchild, and call nothing", async () => {
    lookup = subAgentOf("e2e2e2e2e2e2");
    debts.owe("d1d1d1d1d1d1");
    for (const name of ["stop_agent", "start_agent", "delete_agent"]) {
      await expect(toolOf(root, name).run({ id: "d1d1d1d1d1d1" }, signal)).rejects.toThrow(notSubAgent("d1d1d1d1d1d1"));
    }
    // Each looks the ID up, then lists the sub-agents for the error.
    expect(requests.map((r) => `${r.method} ${r.path}`)).toEqual(Array(3).fill(["GET /agents/d1d1d1d1d1d1", "GET /agents"]).flat());
    expect([...debts.owed]).toEqual(["d1d1d1d1d1d1"]);
  });
});

describe("a parent names its sub-agents, and may choose their models", () => {
  const schemaOf = (identity: Identity) => toolOf(identity, "spawn_agent").inputSchema as { properties: Record<string, { enum?: string[]; description?: string }>; required: string[] };

  test("spawn_agent requires a name, described for people, and its description says to name it for what it's for", () => {
    const schema = schemaOf(root);
    expect(schema.required).toEqual(["name", "grant"]);
    expect(schema.properties.name!.description).toBe('A short name for what the sub-agent is for, such as "Release 2.3". The user sees it. Address the sub-agent by its ID.');
    expect(toolOf(root, "spawn_agent").description).toContain("Name it for what it's for.");
    expect(toolOf(root, "list_agents").description).toBe("List your sub-agents, with each one's name, grant and state.");
  });

  test("a spawn without a name fails naming name, and creates nothing", async () => {
    for (const input of [{ grant: { spawn: false } }, { name: "", grant: { spawn: false } }] as Json[]) {
      await expect(toolOf(root, "spawn_agent").run(input, signal)).rejects.toThrow(/name/);
    }
    expect(requests).toEqual([]);
  });

  test("with one model offered, nothing mentions a model: not the schema, the results or the instructions", async () => {
    expect(Object.keys(schemaOf(root).properties)).toEqual(["name", "grant"]);
    const described = { id: "d1d1d1d1d1d1", parent: root.id, name: "Writer", grant: { spawn: false }, model: "openai/gpt-6-luna", state: "running" };
    answer = (method, path) => (path === "/agents" && method === "GET" ? { status: 200, body: [described] } : { status: 200, body: described });
    const outputs = [
      await toolOf(root, "spawn_agent").run({ name: "Writer", grant: { spawn: false }, model: SOL.id }, signal),
      await toolOf(root, "list_agents").run({}, signal),
      await toolOf(root, "stop_agent").run({ id: "d1d1d1d1d1d1" }, signal),
      await toolOf(root, "start_agent").run({ id: "d1d1d1d1d1d1" }, signal),
    ];
    for (const output of outputs) expect(output).not.toMatch(/model|luna/);
    expect(requests[0]!.body).toEqual({ name: "Writer", grant: { spawn: false } });
    const all = JSON.stringify([instructions(root), toolsFor(root, client, { ...debts, owed: debts.owed_ }, () => {}).map(({ description, inputSchema }) => ({ description, inputSchema }))]);
    // The instructions speak of model calls, but never of a model to run on.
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
    expect(schemaOf(chooser).required).toEqual(["name", "grant", "model"]);
    expect(instructions(chooser)).toContain("You run on openai/gpt-6-luna.");
    expect(instructions({ ...chooser, model: SOL.id })).toContain("You run on openai/gpt-6.2-sol.");
    // Without it, luna never chose (evals/2026-12-13T0205-89f750, 0405-c16ccd).
    expect(instructions(chooser)).toContain("Choose a model for each sub-agent you start, by its task: routine work runs on the cheapest model, and hard reasoning or design, such as writing a design, on a stronger one. Set it with spawn_agent's model.");
    expect(instructions({ ...chooser, grant: { spawn: false, workspace: false, internet: false } })).not.toContain("Choose a model");
    expect(toolOf(chooser, "list_agents").description).toBe("List your sub-agents, with each one's name, model, grant and state.");
  });

  test("with a choice, a spawn without a model fails naming model and the offered IDs, and creates nothing", async () => {
    await expect(toolOf(chooser, "spawn_agent").run({ name: "Designer", grant: { spawn: false } }, signal)).rejects.toThrow(
      "model is required: one of openai/gpt-6-luna, openai/gpt-6.1-terra, openai/gpt-6.2-sol, chosen for the sub-agent's task",
    );
    expect(requests).toEqual([]);
  });

  test("a chosen model reaches the runtime, and results give each agent's model", async () => {
    const described = { id: "d1d1d1d1d1d1", parent: root.id, name: "Designer", grant: { spawn: false }, model: SOL.id, state: "running" };
    answer = (method, path) => (path === "/agents" && method === "GET" ? { status: 200, body: [described] } : { status: 201, body: described });
    const spawned = JSON.parse(await toolOf(chooser, "spawn_agent").run({ name: "Designer", grant: { spawn: false }, model: SOL.id }, signal));
    expect(requests[0]!.body).toEqual({ name: "Designer", grant: { spawn: false }, model: SOL.id });
    expect(spawned).toEqual({ id: "d1d1d1d1d1d1", name: "Designer", grant: { spawn: false }, model: SOL.id, state: "running" });
    expect(JSON.parse(await toolOf(chooser, "list_agents").run({}, signal))).toEqual([{ id: "d1d1d1d1d1d1", name: "Designer", grant: { spawn: false }, model: SOL.id, state: "running" }]);
  });
});

describe("names for people, IDs for tools", () => {
  const subAgents = [
    { id: "3f9a12bc4d5e", parent: "a1b2c3d4e5f6", name: "Writer", grant: { spawn: false }, model: "openai/gpt-6-luna", state: "running" },
    { id: "81c0d2e4a9b7", parent: "a1b2c3d4e5f6", name: "Research", grant: { spawn: false }, model: "openai/gpt-6-luna", state: "running" },
    { id: "a0a0a0a0a0a0", parent: "a1b2c3d4e5f6", name: "Research", grant: { spawn: false }, model: "openai/gpt-6-luna", state: "running" },
    { id: "b0b0b0b0b0b0", parent: "3f9a12bc4d5e", name: "Hidden", grant: { spawn: false }, model: "openai/gpt-6-luna", state: "running" },
  ];
  beforeEach(() => {
    lookup = (id) => {
      const found = subAgents.find((a) => a.id === id);
      return found ? { status: 200, body: found } : { status: 404, body: { error: `no agent ${id}` } };
    };
    answer = (method, path) => (method === "GET" && path === "/agents" ? { status: 200, body: subAgents } : { status: 202 });
  });
  const acts = () => requests.filter((r) => r.method !== "GET");

  test("an agent with spawn is told to call sub-agents by name, and how their messages start", () => {
    for (const identity of [root, lead, chooser]) {
      const text = instructions(identity);
      expect(text).toContain("When you write about a sub-agent, to ");
      expect(text).toContain("call it by its name. Its ID is only for your tools.");
      expect(text).toContain('a sub-agent\'s with "From: <ID> (<name>)", except');
    }
    expect(instructions(root)).toContain("to the user or anyone");
    expect(instructions(lead)).toContain("to your parent or anyone");
    expect(instructions(child)).not.toMatch(/its name|<name>/);
    expect(instructions(child)).toContain('start with "From: <sender>", except');
  });

  test("a send to a sub-agent's name points to its ID, posting nothing and owing nothing", async () => {
    await expect(toolOf(root, "message_sub_agent").run({ to: "Writer", text: "hi" }, signal)).rejects.toThrow('"Writer" is the name of your sub-agent 3f9a12bc4d5e. Address it by its ID.');
    expect(acts()).toEqual([]);
    expect(debts.owed.size).toBe(0);
  });

  test("a send to a name two sub-agents share gives both IDs", async () => {
    await expect(toolOf(root, "message_sub_agent").run({ to: "Research", text: "hi" }, signal)).rejects.toThrow(
      '"Research" is the name of your sub-agents 81c0d2e4a9b7 and a0a0a0a0a0a0. Address one by its ID.',
    );
    expect(acts()).toEqual([]);
  });

  test("an ID followed by its name, as the sender line writes it, gets the ID alone", async () => {
    await expect(toolOf(root, "stop_agent").run({ id: "3f9a12bc4d5e (Writer)" }, signal)).rejects.toThrow("Address it by its ID alone: 3f9a12bc4d5e.");
    await expect(toolOf(root, "message_sub_agent").run({ to: "3f9a12bc4d5e (Writer)", text: "hi" }, signal)).rejects.toThrow("Address it by its ID alone: 3f9a12bc4d5e.");
    expect(acts()).toEqual([]);
  });

  test.each(["stop_agent", "start_agent", "delete_agent", "view_sub_agent"])("%s given a name points to the ID, and acts on nothing", async (name) => {
    await expect(toolOf(root, name).run({ id: "Writer" }, signal)).rejects.toThrow('"Writer" is the name of your sub-agent 3f9a12bc4d5e. Address it by its ID.');
    expect(acts()).toEqual([]);
  });

  test("a made-up address, or a grandchild's name, keeps the usual error", async () => {
    for (const to of ["[user]", "Hidden", "zzzzzzzzzzzz (Writer)"]) {
      await expect(toolOf(root, "message_sub_agent").run({ to, text: "hi" }, signal)).rejects.toThrow(notSubAgent(to));
    }
    expect(acts()).toEqual([]);
  });

  test("a correct send looks up nothing more", async () => {
    await toolOf(root, "message_sub_agent").run({ to: "3f9a12bc4d5e", text: "hi" }, signal);
    expect(requests.map((r) => `${r.method} ${r.path}`)).toEqual(["GET /agents/3f9a12bc4d5e", "POST /agents/3f9a12bc4d5e/messages"]);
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
    lookup = () => ({ status: 404, body: { error: "no agent d1d1d1d1d1d1" } });
    const turn: Item[] = [{ type: "tool_call", id: "c1", name: "stop_agent", input: { id: "d1d1d1d1d1d1" } }];
    const model = new ScriptedModel([turn, [{ type: "message", role: "assistant", text: "ok" }]]);
    const agent = new Agent({ store, model, tools: delegationTools(root, client, store), instructions: "", parent: root.parent });
    agent.start();
    agent.accept({ from: root.parent, text: "stop d1" });
    await agent.idle();
    const output = (store.load().find((i) => i.type === "tool_result") as { output: string }).output;
    expect(output).toBe(`Error: ${notSubAgent("d1d1d1d1d1d1")}`);
    expect(output).not.toBe(INTERRUPTED);
  });

  test("a cancelled call aborts its request", async () => {
    const hung = http.createServer(() => {});
    await new Promise<void>((resolve) => hung.listen(0, "127.0.0.1", resolve));
    const slow = new RuntimeClient(`http://127.0.0.1:${(hung.address() as AddressInfo).port}`, "t");
    const abort = new AbortController();
    const sent = delegationTools(root, slow, debts)[0]!.run({ to: "d1d1d1d1d1d1", text: "hi" } as Json, abort.signal);
    abort.abort();
    await expect(sent).rejects.toMatchObject({ name: "AbortError" });
    expect(debts.owed.size).toBe(0);
    hung.closeAllConnections();
    await new Promise((resolve) => hung.close(resolve));
  });
});

describe("an agent views a sub-agent's conversation", () => {
  const a2 = "d1d1d1d1d1d1";
  const entry = (seq: number, item: Item) => ({ seq, item });
  // Answers each read of a2's conversation from items, as the agent's
  // GET /conversation does: the last limit before before, oldest first.
  const serve = (items: { seq: number; item: Item }[]) => {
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
    expect(requests.map((r) => `${r.method} ${r.path}`)).toEqual([`GET /agents/${a2}`, `GET /agents/${a2}/conversation?limit=50`]);
  });

  test("the view includes foreground job messages, even on a different page from their calls", async () => {
    serve([
      entry(1, { type: "tool_call", id: "c", name: "run_command", input: { command: "test" } }),
      entry(2, { type: "tool_result", callId: "c", job: "job-1", output: "`test` exited with code 0.\nreceipt" }),
      ...Array.from({ length: 49 }, (_, i) => entry(i + 3, { type: "tool_result", callId: `old-${i}`, output: "other" })),
    ]);
    expect(await viewOf({ id: a2 })).toBe("[1] → run_command test\n[2] job-1: `test` exited with code 0. ↵ receipt");
  });

  test("the view doesn't give the viewer a grandchild's address", async () => {
    const id = "f1f1f1f1f1f1";
    serve([
      entry(1, { type: "tool_result", callId: "c", output: JSON.stringify({ id }) }),
      entry(2, { type: "tool_call", id: "m", name: "message_sub_agent", input: { to: id, text: "Write it." } }),
      entry(3, { type: "message", role: "user", from: "runtime", text: `Still working: ${id}.` }),
      entry(4, { type: "tool_call", id: "v", name: "view_sub_agent", input: { id } }),
      entry(5, { type: "message", role: "user", from: id, fromName: "Writer", text: "Draft" }),
      entry(6, { type: "message", role: "user", from: id, text: "Revision" }),
    ]);
    expect(await viewOf({ id: a2 })).toBe("[2] → message_sub_agent sub-agent Write it.\n[4] → view_sub_agent sub-agent\n[5] Writer: Draft\n[6] sub-agent: Revision");
  });

  test("an address in a malformed call stays out of the view", async () => {
    const id = "f1f1f1f1f1f1";
    serve([
      entry(1, { type: "tool_call", id: "m", name: "message_sub_agent", input: { agent_id: id, text: "Write it." } }),
      entry(2, { type: "tool_call", id: "s", name: "stop_agent", input: id }),
      entry(3, { type: "tool_call", id: "v", name: "view_sub_agent", input: { id, before: id } }),
      entry(4, { type: "tool_call", id: "d", name: "delete_agent", input: [id] }),
    ]);
    expect(await viewOf({ id: a2 })).toBe([
      "[1] → message_sub_agent sub-agent Write it.",
      "[2] → stop_agent sub-agent",
      "[3] → view_sub_agent sub-agent",
      "[4] → delete_agent sub-agent",
    ].join("\n"));
  });

  test("a page of calls names each target without needing the grandchildren to still exist", async () => {
    const writer = "f1f1f1f1f1f1";
    const editor = "e1e1e1e1e1e1";
    const call = (id: string, name: string, input: Json): Item => ({ type: "tool_call", id, name, input });
    const dir = mkdtempSync(join(tmpdir(), "jen-targets-"));
    const path = join(dir, "agent.db");
    const store = openStore(path);
    store.save([
      call("s", "spawn_agent", { name: "Writer", grant: { spawn: false } }),
      { type: "tool_result", callId: "s", output: INTERRUPTED },
    ]);
    const calls = [
      call("m", "message_sub_agent", { text: "Write it.", to: writer }),
      call("v", "view_sub_agent", { id: editor, before: 25 }),
      call("stop", "stop_agent", { id: editor }),
      call("start", "start_agent", { id: writer }),
      call("delete", "delete_agent", { id: writer }),
    ];
    const model = new ScriptedModel([
      [call("retry", "message_sub_agent", { to: "Writer", text: "Write it." })],
      calls,
      [{ type: "message", role: "assistant", text: "Done." }],
    ]);
    const agent = new Agent({ store, model, tools: delegationTools({ ...lead, id: a2 }, client, store), instructions: "" });
    const children = [{ id: writer, parent: a2, name: "Writer" }, { id: editor, parent: a2, name: "Editor" }];
    try {
      lookup = (id) => {
        const child = children.find((c) => c.id === id);
        return child ? { status: 200, body: child } : { status: 404, body: { error: "no agent" } };
      };
      answer = (method, path) => {
        if (method === "GET" && path === "/agents") return { status: 200, body: children };
        if (method === "DELETE") children.shift();
        return { status: 200, body: { items: [] } };
      };
      agent.start();
      await agent.idle();
      expect(store.load()[3]).toMatchObject({ output: expect.stringContaining(`"Writer" is the name of your sub-agent ${writer}`) });
      expect(requests).toContainEqual(expect.objectContaining({ method: "POST", path: `/agents/${writer}/messages`, body: { text: "Write it." } }));
      expect(requests.at(-1)).toMatchObject({ method: "DELETE", path: `/agents/${writer}` });
      expect(store.load().slice(4, 9)).toEqual(calls);
      expect(store.after(4, 5)).toEqual(calls.map((item, i) => entry(i + 5, item)));
    } finally {
      agent.close();
      store.close();
    }
    const reopened = openStore(path);
    try {
      lookup = subAgentOf(root.id);
      requests.length = 0;
      serve(reopened.before(10, calls.length));
      expect(await viewOf({ id: a2 })).toBe([
        "[5] → message_sub_agent Writer Write it.",
        "[6] → view_sub_agent Editor 25",
        "[7] → stop_agent Editor",
        "[8] → start_agent Writer",
        "[9] → delete_agent Writer",
      ].join("\n"));
      expect(requests.map((r) => r.path)).toEqual([`/agents/${a2}`, `/agents/${a2}/conversation?limit=50`]);
    } finally {
      reopened.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("a refused address can't pick up the viewing parent's name", async () => {
    const store = openStore(":memory:");
    const model = new ScriptedModel([
      [{ type: "tool_call", id: "c", name: "stop_agent", input: { id: root.id } }],
      [{ type: "message", role: "assistant", text: "Can't stop it." }],
    ]);
    const agent = new Agent({ store, model, tools: delegationTools(lead, client, store), instructions: "", parent: root.id });
    try {
      lookup = (id) => ({ status: 200, body: { id, name: "Parent", parent: "owner" } });
      agent.start();
      agent.accept({ from: root.id, fromName: "Parent", text: "Stop it." });
      await agent.idle();
      lookup = subAgentOf(root.id);
      serve(store.before(undefined, 50));
      expect(await viewOf({ id: lead.id })).toBe(`[1] parent: Stop it.\n[2] → stop_agent sub-agent\n[4] ${lead.id}: Can't stop it.`);
    } finally {
      agent.close();
      store.close();
    }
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

  test("its own parent's ID is refused before anything is read", async () => {
    lookup = (id) => (id === root.parent ? { status: 404, body: { error: "no agent" } } : subAgentOf(root.id)(id));
    await expect(viewOf({ id: "owner" })).rejects.toThrow(/you have no sub-agent owner/);
    lookup = subAgentOf("f0f0f0f0f0f0");
    await expect(viewOf({ id: "f0f0f0f0f0f0" })).rejects.toThrow(/you have no sub-agent/);
    expect(requests.every((r) => !r.path.includes("/conversation"))).toBe(true);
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

  test("a root's instructions say its parent is the user, and say what matters", () => {
    const text = instructions(root);
    expect(text).toMatch(/Your parent is the user\./);
    expect(text).toMatch(/Your reply goes to the user, and it's the only way to answer/);
    expect(text).toMatch(/send or report something, reply with it/);
    expect(text).toMatch(/no sender line/);
    expect(text).toMatch(/message_sub_agent/);
    expect(text).toMatch(/call spawn_agent, then give its returned ID and the task to message_sub_agent/);
    expect(text).toMatch(/call wait/);
    expect(text).toMatch(/leave the work alone/);
    expect(text).toMatch(/If a sub-agent tells you it has stopped and you still need its work, start it again with start_agent, or delete it with delete_agent/);
    expect(text).toMatch(/Never acknowledge/);
    expect(text).not.toMatch(/urgent/i);
    expect(text).toMatch(/Your reply goes to the user, and it's the only way to answer/);
    expect(text).toMatch(/end your turn when you have something for the user/);
    expect(text).toMatch(/Ending your turn doesn't stop what you started/);
    expect(text).toMatch(/the answer to a question the user asked, as soon as you have it, even while other work runs/);
    expect(text).toMatch(/can't go on until a command or sub-agent you started reports, call wait\./);
    expect(text).toMatch(/If more is coming after your reply, from work that's still running, say so/);
    expect(text).toMatch(/Messages from "runtime" say what you started that's still outstanding\./);
    expect(text).toMatch(/view_sub_agent instead of asking it\. Look only then, never as a way of waiting/);
  });

  test("every agent is told when to end its turn, and only one with workspace hears of jobs", () => {
    for (const identity of [root, lead, child]) expect(instructions(identity)).toMatch(/end your turn when you have something for/);
    expect(instructions(child)).not.toMatch(/job-<n>/);
    const working = instructions({ ...child, grant: { spawn: false, workspace: true, internet: false } });
    expect(working).toMatch(/A command's result comes from its job, "job-<n>"\./);
    expect(working).toContain("Each agent's workspace is private. Pass file contents in messages.");
    expect(instructions(child)).not.toContain("workspace is private");
    expect(working).toContain("While a job runs in the background, carry on with other work");
  });

  test("a sub-agent without spawn is told its parent started it, and nothing of sub-agents or wait", () => {
    const text = instructions(child);
    expect(text).toMatch(/Your parent is the agent that started you\./);
    expect(text).toMatch(/Your reply goes to your parent/);
    expect(text).not.toMatch(/message_sub_agent|view_sub_agent|wait/);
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
  test("subAgentTarget names the sub-agent a send, start, stop or delete acts on, and nothing else", () => {
    const call = (name: string, input: Json) => ({ type: "tool_call" as const, id: "c", name, input });
    expect(subAgentTarget(call("message_sub_agent", { to: "a1", text: "x" }))).toBe("a1");
    expect(subAgentTarget(call("start_agent", { id: "a2" }))).toBe("a2");
    expect(subAgentTarget(call("stop_agent", { id: "a3" }))).toBe("a3");
    expect(subAgentTarget(call("delete_agent", { id: "a4" }))).toBe("a4");
    expect(subAgentTarget(call("view_sub_agent", { id: "a5" }))).toBeUndefined();
    expect(subAgentTarget(call("message_sub_agent", { to: 4 }))).toBeUndefined();
    expect(subAgentTarget(call("start_agent", null))).toBeUndefined();
    expect(subAgentTarget({ type: "message", role: "assistant", text: "a1" })).toBeUndefined();
  });

  test("one list finds the stopped and the deleted, and a running agent is never asked about", async () => {
    answer = () => ({
      status: 200,
      body: [
        subAgentOf(root.id)("a0a0a0a0a0a0").body,
        { ...subAgentOf(root.id)("b1b1b1b1b1b1").body, state: "stopped" },
        subAgentOf(root.id)("d1d1d1d1d1d1").body,
      ],
    });
    expect(await unreachable(client)(["a0a0a0a0a0a0", "b1b1b1b1b1b1", "c1c1c1c1c1c1"])).toEqual([
      { from: "b1b1b1b1b1b1", text: STILL_STOPPED },
      { from: "c1c1c1c1c1c1", text: GONE },
    ]);
    expect(requests.map((r) => `${r.method} ${r.path}`)).toEqual(["GET /agents"]);
  });

  test("a stopped sub-agent's notice carries its name, and a deleted one's only its ID", async () => {
    answer = () => ({ status: 200, body: [{ ...subAgentOf(root.id)("b1b1b1b1b1b1").body, name: "Writer", state: "stopped" }] });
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
    answer = () => ({ status: 200, body: [subAgentOf(root.id)(id).body] });
    expect(await check([id])).toEqual([]);
  });

  test.each([
    { error: "no agent list available" },
    [null],
    [{ id: "a0a0a0a0a0a0", state: "unknown" }],
    [subAgentOf(root.id)("a0a0a0a0a0a0").body, subAgentOf(root.id)("a0a0a0a0a0a0").body],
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
      store.owe(sub);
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
    store.owe(other);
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
    store.owe(sub);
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
    store.owe(sub);
    const run = await cutShort({ type: "tool_call", id: "c1", name, input: { id: sub } }, () => after);
    const second = run.restart(true);
    await second.idle();
    expect(resultOf("c1")).toMatchObject({ output: INTERRUPTED });
    expect(resultOf("w1")).toMatchObject({ output: ALL_REPLIED });
    expect(store.load()).toContainEqual({ type: "message", role: "user", from: sub, text: notice });
    expect(store.owed()).toEqual([]);
    expect(second.working).toBe(false);
  });

  test("a stop that didn't take leaves the running sub-agent's reply owed", async () => {
    store.owe(sub);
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
