import { mkdtempSync, rmSync } from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { gzipSync } from "node:zlib";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { openStore, type Store } from "../agent/store.ts";
import type { Item } from "../agent/model/port.ts";
import { OpenAIResponsesModel } from "../agent/model/openai-responses.ts";
import { ScriptedModel } from "../agent/model/scripted.ts";
import { Agent } from "../agent/loop.ts";
import { createServer as createAgentServer } from "../agent/server.ts";
import { PAGE, TEXTBOX } from "../agent/ui.ts";
import { DockerError } from "./docker.ts";
import { FakeDocker, type FakeExec } from "./fake-docker.ts";
import { Runtime } from "./runtime.ts";
import { createRuntimeServer, MAX_BODY, MAX_COMMAND_BODY, MAX_MESSAGE, MAX_MODEL_BODY } from "./server.ts";

const ownerToken = "owner-secret";
const owner = { Authorization: `Bearer ${ownerToken}` };
const assistant = (text: string): Item => ({ type: "message", role: "assistant", text });

let dir: string;
let docker: FakeDocker;
let runtime: Runtime;
let base: string;
const servers: http.Server[] = [];
const stores: Store[] = [];
// Each agent's protocol, served in-process, by its container's name.
const agents = new Map<string, string>();
// What the runtime makes agents' model calls with.
const modelSettings = { apiKey: "sk-owner", baseURL: "https://provider.test/v1/" };
// Each call the runtime sent the stub provider, and how the stub answers.
interface Provided {
  url: string;
  headers: Headers;
  raw: string;
  body: Record<string, unknown>;
  signal: AbortSignal;
}
let provided: Provided[];
let provider: (call: Provided) => Response | Promise<Response>;
// The model provider the runtime proxies to, which records each call and
// answers as a test writes: the live checks reach real providers through the
// runtime.
const stubFetch = (async (url: string | URL | Request, init?: RequestInit) => {
  const raw = String(init?.body);
  const call = { url: String(url), headers: new Headers(init?.headers), raw, body: JSON.parse(raw), signal: init!.signal! };
  provided.push(call);
  return provider(call);
}) as typeof globalThis.fetch;

// Posts to path a body declaring a length over its bound, and sends one byte
// of it. A server answers that unread and closes, and closing on unread data
// resets the connection, so a client still sending may lose the answer.
function declareOver(path: string, method: string, headers: Record<string, string>, length: number) {
  return new Promise<{ status?: number; connection?: string }>((resolve) => {
    const { port } = new URL(base);
    const req = http.request({ host: "127.0.0.1", port, method, path, headers: { ...headers, "Content-Length": String(length) } });
    req.on("error", () => {});
    req.on("response", (res) => (resolve({ status: res.statusCode, connection: res.headers.connection }), res.resume()));
    req.write("{");
  });
}

async function listen(server: http.Server): Promise<string> {
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), "jen-runtime-server-"));
  docker = new FakeDocker();
  const self = docker.add({ name: "jen-runtime" });
  runtime = new Runtime({
    docker,
    name: "jen",
    image: "jen",
    workspaceImage: "jen-workspace",
    egressImage: "jen-egress",
    // The default, which a root runs on, and every agent no one chose a model for.
    model: "runtime-model",
    maxDepth: 3,
    maxAgents: 10,
    agentURL: (container) => agents.get(container) ?? "http://127.0.0.1:1",
    // Each test serves an agent's protocol only after spawning it.
    ready: async () => {},
  });
  await runtime.startup(self.id);
  // The startup's own execs, in the egress proxy, aren't what a test looks at.
  docker.execs.length = 0;
  provided = [];
  provider = () => Response.json({ ok: true });
  base = await listen(createRuntimeServer({ runtime, ownerToken, model: modelSettings, fetch: stubFetch }));
});
afterEach(async () => {
  for (const server of servers.splice(0)) {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  }
  for (const store of stores.splice(0)) store.close();
  agents.clear();
  rmSync(dir, { recursive: true, force: true });
});

const tokenOf = (id: string) => docker.find(`jen-agent-${id}`)!.env.find((e) => e.startsWith("JEN_TOKEN="))!.slice("JEN_TOKEN=".length);
const as = (token: string) => ({ Authorization: `Bearer ${token}` });

function call(path: string, init: RequestInit & { headers?: Record<string, string> } = {}) {
  return fetch(`${base}${path}`, { ...init, headers: { ...owner, ...init.headers } });
}

// The owner's spawns name the root, and an agent's its sub-agent, unless name
// says otherwise.
let roots = 0;
async function spawn(grant: unknown, headers: Record<string, string> = owner, name: unknown = headers === owner ? `root-${++roots}` : "sub", extra: Record<string, unknown> = {}) {
  const res = await fetch(`${base}/agents`, { method: "POST", headers, body: JSON.stringify({ grant, name, ...extra }) });
  return { res, body: await res.json() };
}

// Serves the agent's protocol in-process, with the token the runtime gave it,
// and a scripted model. It runs in no container: the runtime's live check
// (runtime.live.test.ts) runs real agents.
async function serveAgent(id: string, turns: Item[][], wake?: string) {
  const store = openStore(join(dir, `${id}.db`));
  stores.push(store);
  const agent = new Agent({ store, model: new ScriptedModel(turns), tools: [], instructions: "", wake });
  agent.start();
  agents.set(`jen-agent-${id}`, await listen(createAgentServer({ store, agent, token: tokenOf(id) })));
  return agent;
}

// Serves an agent that records each message it's sent, whatever its token,
// and saves it with 202.
async function recordingAgent(id: string) {
  const received: { from?: string; name?: string; auth?: string; body: string }[] = [];
  const server = http.createServer((req, res) => {
    let body = "";
    req.on("data", (chunk) => (body += chunk));
    req.on("end", () => {
      const name = req.headers["jen-from-name"] as string | undefined;
      received.push({ from: req.headers["jen-from"] as string | undefined, ...(name === undefined ? {} : { name }), auth: req.headers.authorization, body });
      res.writeHead(202).end();
    });
  });
  agents.set(`jen-agent-${id}`, await listen(server));
  return received;
}

const message = (text: string) => ({ method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ text }) });

// Reads an event stream until n items have arrived.
async function items(res: Response, n: number): Promise<{ id: string; item: Item }[]> {
  const reader = res.body!.pipeThrough(new TextDecoderStream()).getReader();
  const found: { id: string; item: Item }[] = [];
  let buffer = "";
  while (found.length < n) {
    const { value, done } = await reader.read();
    if (done) throw new Error("the stream ended");
    buffer += value;
    let end;
    while ((end = buffer.indexOf("\n\n")) >= 0) {
      const block = buffer.slice(0, end);
      buffer = buffer.slice(end + 2);
      const id = block.match(/^id: (.*)$/m)?.[1];
      const data = block.match(/^data: (.*)$/m)?.[1];
      if (id && data) found.push({ id, item: JSON.parse(data) });
    }
  }
  await reader.cancel();
  return found;
}

test("a request without a token gets 401 and changes nothing", async () => {
  const res = await fetch(`${base}/agents`, { method: "POST", body: JSON.stringify({ grant: { spawn: true } }) });
  expect(res.status).toBe(401);
  expect(res.headers.get("www-authenticate")).toBe("Bearer");
  expect(await runtime.list(null)).toEqual([]);
});

test("a wrong token gets 401", async () => {
  expect((await fetch(`${base}/agents`, { headers: as("nope") })).status).toBe(401);
  expect((await fetch(`${base}/agents`, { headers: { Authorization: ownerToken } })).status).toBe(401);
});

test("a stopped agent's token gets 401", async () => {
  const { body: root } = await spawn({ spawn: true });
  const token = tokenOf(root.id);
  expect((await fetch(`${base}/agents`, { headers: as(token) })).status).toBe(200);
  await call(`/agents/${root.id}/stop`, { method: "POST" });
  expect((await fetch(`${base}/agents`, { headers: as(token) })).status).toBe(401);
});

// A spawn whose body is still uploading when its caller is stopped, or
// stopped and started, is refused once the body arrives.
for (const restart of [false, true]) {
  test(`a spawn uploading while its caller is stopped${restart ? " and started" : ""} gets 401`, async () => {
    const { body: root } = await spawn({ spawn: true });
    const identified = vi.spyOn(runtime, "identify");
    const req = http.request(`${base}/agents`, { method: "POST", headers: as(tokenOf(root.id)) });
    const answered = new Promise<http.IncomingMessage>((resolve) => req.on("response", resolve));
    req.write('{"grant":');
    req.flushHeaders();
    await vi.waitFor(() => expect(identified).toHaveBeenCalled());
    expect((await identified.mock.results[0].value)?.id).toBe(root.id);
    await call(`/agents/${root.id}/stop`, { method: "POST" });
    if (restart) await call(`/agents/${root.id}/start`, { method: "POST" });
    req.end('{"spawn":false}}');
    const res = await answered;
    res.resume();
    expect(res.statusCode).toBe(401);
    expect((await runtime.list(null)).map((a) => a.id)).toEqual([root.id]);
  });
}

test("the owner spawns a named root agent", async () => {
  const { res, body } = await spawn({ spawn: true }, owner, "home");
  expect(res.status).toBe(201);
  expect(body).toEqual({ id: expect.any(String), parent: null, name: "home", grant: { spawn: true, workspace: false, internet: false }, model: "runtime-model", state: "running" });
  expect(await (await call(`/agents/${body.id}`)).json()).toMatchObject({ name: "home" });
  expect(await (await call("/agents")).json()).toEqual([body]);
});

test("an agent spawns a sub-agent with its own token, named as it says, on its own model", async () => {
  const { body: root } = await spawn({ spawn: true });
  const { res, body } = await spawn({ spawn: false }, as(tokenOf(root.id)), "Writer");
  expect(res.status).toBe(201);
  expect(body).toMatchObject({ parent: root.id, name: "Writer", grant: { spawn: false }, model: "runtime-model" });
});

test("an agent's spawn chooses its sub-agent's model from the allowed ones", async () => {
  const { body: root } = await spawn({ spawn: true });
  const { res, body } = await spawn({ spawn: false }, as(tokenOf(root.id)), "Designer", { model: "openai/gpt-6.2-sol" });
  expect(res.status).toBe(201);
  expect(body).toMatchObject({ name: "Designer", model: "openai/gpt-6.2-sol" });
  const off = await spawn({ spawn: false }, as(tokenOf(root.id)), "Designer", { model: "openai/gpt-6-luna-pro" });
  expect(off.res.status).toBe(400);
  expect(off.body.error).toBe("model must be one of openai/gpt-6-luna, openai/gpt-6.1-terra, openai/gpt-6.2-sol");
  expect(await runtime.list(null)).toHaveLength(2);
});

test("the owner's spawn without a name, or with a malformed one, gets 400", async () => {
  const unnamed = await call("/agents", { method: "POST", body: JSON.stringify({ grant: { spawn: true } }) });
  expect(unnamed.status).toBe(400);
  for (const name of [null, 7, "", "Home", "a".repeat(33)]) {
    const { res, body } = await spawn({ spawn: true }, owner, name);
    expect(res.status).toBe(400);
    expect(body.error).toEqual(expect.any(String));
  }
  expect(await runtime.list(null)).toEqual([]);
});

test("the owner's spawn of a name in use gets 409", async () => {
  await spawn({ spawn: true }, owner, "home");
  const { res } = await spawn({ spawn: true }, owner, "home");
  expect(res.status).toBe(409);
  expect(await runtime.list(null)).toHaveLength(1);
});

test("an agent's spawn without a name, or with one that isn't a short line, gets 400", async () => {
  const { body: root } = await spawn({ spawn: true });
  for (const name of [undefined, null, 7, "", " ", "a\nb", "a".repeat(65)]) {
    const res = await fetch(`${base}/agents`, { method: "POST", headers: as(tokenOf(root.id)), body: JSON.stringify({ grant: { spawn: false }, name }) });
    const body = await res.json();
    expect(res.status).toBe(400);
    expect(body.error).toMatch(/name/);
  }
  expect(await runtime.list(null)).toHaveLength(1);
});

test("a model or models that isn't the right shape, or from the wrong caller, gets 400", async () => {
  const { body: root } = await spawn({ spawn: true });
  const agent = as(tokenOf(root.id));
  for (const [headers, name, extra] of [
    [agent, "x", { model: 7 }],
    [agent, "x", { models: ["openai/gpt-6-luna"] }],
    [owner, "home", { model: "openai/gpt-6-luna" }],
    [owner, "home", { models: "openai/gpt-6-luna" }],
    [owner, "home", { models: [1] }],
  ] as const) {
    expect((await spawn({ spawn: true }, headers, name, extra)).res.status).toBe(400);
  }
  expect(await runtime.list(null)).toHaveLength(1);
});

test("fields besides grant don't reach the container", async () => {
  const { body: plain } = await spawn({ spawn: false });
  const res = await call("/agents", { method: "POST", body: JSON.stringify({ grant: { spawn: false }, name: "extra", image: "evil", env: ["X=1"], binds: ["/:/host"] }) });
  expect(res.status).toBe(201);
  const extra = await res.json();
  const settings = (id: string) => {
    const { image, network, restart, volume, env } = docker.find(`jen-agent-${id}`)!.spec!;
    return { image, network, restart, path: volume.path, env: env.filter((e) => !e.startsWith("JEN_TOKEN=") && !e.startsWith("JEN_AGENT_ID=")) };
  };
  expect(settings(extra.id)).toEqual(settings(plain.id));
});

test("a grant's missing capabilities are false, and every agent is described with all three", async () => {
  for (const [grant, full] of [
    [{ spawn: true }, { spawn: true, workspace: false, internet: false }],
    [{ workspace: true }, { spawn: false, workspace: true, internet: false }],
    [{}, { spawn: false, workspace: false, internet: false }],
    [{ spawn: true, workspace: true }, { spawn: true, workspace: true, internet: false }],
    [{ workspace: true, internet: true }, { spawn: false, workspace: true, internet: true }],
  ]) {
    const { res, body } = await spawn(grant);
    expect(res.status).toBe(201);
    expect(body.grant).toEqual(full);
  }
  const { body: lead } = await spawn({ spawn: true, workspace: true });
  await spawn({ workspace: true }, as(tokenOf(lead.id)));
  const described = [...(await (await call("/agents")).json()), await (await call(`/agents/${lead.id}`)).json()];
  for (const agent of described) expect(Object.keys(agent.grant).sort()).toEqual(["internet", "spawn", "workspace"]);
});

test("internet without workspace gets 400 whoever asks, and creates nothing", async () => {
  const { body: plain } = await spawn({ spawn: true });
  for (const headers of [owner, as(tokenOf(plain.id))]) {
    const before = (await runtime.list(null)).length;
    const res = await fetch(`${base}/agents`, { method: "POST", headers, body: JSON.stringify({ grant: { internet: true }, name: headers === owner ? `root-${++roots}` : "sub" }) });
    expect(res.status).toBe(400);
    expect((await res.json()).error).toBe("internet needs workspace");
    expect((await runtime.list(null)).length).toBe(before);
  }
});

test("a spawn body that isn't JSON or has a bad grant gets 400", async () => {
  expect((await call("/agents", { method: "POST", body: "{" })).status).toBe(400);
  for (const grant of [undefined, null, [], { spawn: "yes" }, { workspace: 1 }, { spawn: true, docker: true }, { spawn: true, network: true }, { internet: "yes" }]) {
    expect((await spawn(grant)).res.status).toBe(400);
  }
  expect(await runtime.list(null)).toEqual([]);
});

test("a spawn body over the bound gets 413, declared or chunked, and creates nothing", async () => {
  expect(await declareOver("/agents", "POST", owner, MAX_BODY + 1)).toEqual({ status: 413, connection: "close" });

  // A chunked body is answered once it crosses the bound, before it ends.
  const { port } = new URL(base);
  const upload = (endless: boolean) =>
    new Promise<number | undefined>((resolve) => {
      const req = http.request({ host: "127.0.0.1", port, method: "POST", path: "/agents", headers: owner });
      let status: number | undefined;
      const chunk = Buffer.alloc(1024, 32);
      const write = () => {
        while (!req.destroyed && req.write(chunk));
      };
      req.on("error", () => {});
      req.on("response", (res) => ((status = res.statusCode), res.resume()));
      req.on("close", () => resolve(status));
      if (endless) req.on("drain", write), write();
      else req.write(Buffer.alloc(MAX_BODY + 1, 32));
    });
  expect(await upload(false)).toBe(413);
  // One that keeps coming has its connection closed rather than read to the
  // end. Closing on unread data resets the connection, so the 413 may be lost.
  await upload(true);
  expect(await runtime.list(null)).toEqual([]);
});

test("a caller without spawn gets 403", async () => {
  const { body: root } = await spawn({ spawn: false });
  const { res, body } = await spawn({ spawn: false }, as(tokenOf(root.id)));
  expect(res.status).toBe(403);
  expect(body.error).toBe("the caller may not spawn");
});

test("a spawn that leaves an agent behind names it", async () => {
  vi.spyOn(docker, "startContainer").mockRejectedValueOnce(new DockerError(500, "cannot start"));
  vi.spyOn(docker, "removeVolume").mockRejectedValueOnce(new DockerError(500, "cannot remove"));
  const { res, body } = await spawn({ spawn: false });
  expect(res.status).toBe(500);
  expect(body.agent).toMatch(/^[0-9a-f]{12}$/);
});

test("list, get, stop, start and delete", async () => {
  const { body: root } = await spawn({ spawn: true });
  const { body: child } = await spawn({ spawn: false }, as(tokenOf(root.id)));

  const list = await call("/agents");
  expect(list.status).toBe(200);
  expect((await list.json()).map((a: { id: string }) => a.id).sort()).toEqual([root.id, child.id].sort());
  expect(await (await fetch(`${base}/agents`, { headers: as(tokenOf(root.id)) })).json()).toEqual([child]);

  const got = await call(`/agents/${child.id}`);
  expect([got.status, await got.json()]).toEqual([200, child]);

  const stopped = await call(`/agents/${root.id}/stop`, { method: "POST" });
  expect([stopped.status, (await stopped.json()).state]).toEqual([200, "stopped"]);
  const started = await call(`/agents/${root.id}/start`, { method: "POST" });
  expect([started.status, (await started.json()).state]).toEqual([200, "running"]);
  expect((await (await call(`/agents/${child.id}`)).json()).state).toBe("stopped");

  const deleted = await call(`/agents/${root.id}`, { method: "DELETE" });
  expect([deleted.status, await deleted.text()]).toEqual([204, ""]);
  expect((await call(`/agents/${child.id}`)).status).toBe(404);
  expect(await (await call("/agents")).json()).toEqual([]);
});

test("an agent that isn't the caller's descendant is not found", async () => {
  const { body: a } = await spawn({ spawn: true });
  const { body: b } = await spawn({ spawn: true });
  const token = tokenOf(a.id);
  for (const [method, path] of [
    ["GET", `/agents/${b.id}`],
    ["POST", `/agents/${b.id}/stop`],
    ["POST", `/agents/${b.id}/start`],
    ["DELETE", `/agents/${b.id}`],
    ["POST", `/agents/${b.id}/messages`],
    ["GET", `/agents/${b.id}/events`],
    ["POST", `/agents/${a.id}/stop`],
    ["GET", "/agents/000000000000"],
  ]) {
    expect((await fetch(`${base}${path}`, { method, headers: as(token) })).status, `${method} ${path}`).toBe(404);
  }
  expect((await runtime.get(null, b.id)).state).toBe("running");
});

test("the owner's message is relayed and saved, and the reply is on the agent's event stream", async () => {
  const { body: root } = await spawn({ spawn: false });
  const agent = await serveAgent(root.id, [[assistant("heron")]]);
  const res = await call(`/agents/${root.id}/messages`, message("Which bird?"));
  expect(res.status).toBe(202);
  await agent.idle();
  expect(await items(await call(`/agents/${root.id}/events`), 2)).toEqual([
    { id: "1", item: { type: "message", role: "user", from: "owner", text: "Which bird?" } },
    { id: "2", item: assistant("heron") },
  ]);
});

test("a relayed message carries its true sender and name, whatever the caller claims, and its body unchanged", async () => {
  const { body: root } = await spawn({ spawn: true }, owner, "home");
  const { body: child } = await spawn({ spawn: false }, as(tokenOf(root.id)));
  const received = await recordingAgent(child.id);
  const body = JSON.stringify({ text: "stop", extra: true });
  await fetch(`${base}/agents/${child.id}/messages`, { method: "POST", headers: { ...as(tokenOf(root.id)), "Jen-From": "owner", "Jen-From-Name": "owner" }, body });
  await call(`/agents/${child.id}/messages`, { method: "POST", headers: { "Jen-From": "runtime", "Jen-From-Name": "runtime" }, body });
  expect(received).toEqual([
    { from: root.id, name: "home", auth: `Bearer ${tokenOf(child.id)}`, body },
    { from: "owner", auth: `Bearer ${tokenOf(child.id)}`, body },
  ]);
});

test("a named sub-agent's message carries its name percent-encoded, decoding back exactly", async () => {
  const { body: root } = await spawn({ spawn: true });
  const name = "Équipe 2.3 👩‍💻 (données)";
  const { body: child } = await spawn({ spawn: false }, as(tokenOf(root.id)), name);
  const received = await recordingAgent(root.id);
  await fetch(`${base}/agents/${root.id}/messages`, { method: "POST", headers: as(tokenOf(child.id)), body: '{"text":"done"}' });
  expect(received.map((m) => m.from)).toEqual([child.id]);
  expect(received[0]!.name).toBe(encodeURIComponent(name));
  expect(decodeURIComponent(received[0]!.name!)).toBe(name);
});

test("an agent with no name sends no name, and a forged one never reaches its child", async () => {
  const { body: root } = await spawn({ spawn: true });
  // A sub-agent from before sub-agents had names, with a sub-agent of its own.
  const { body: old } = await spawn({ spawn: true }, as(tokenOf(root.id)));
  delete docker.volumes.get(`jen-agent-${old.id}`)!.labels["jen.name"];
  const { body: child } = await spawn({ spawn: false }, as(tokenOf(old.id)));
  const received = await recordingAgent(child.id);
  await fetch(`${base}/agents/${child.id}/messages`, { method: "POST", headers: { ...as(tokenOf(old.id)), "Jen-From-Name": "owner" }, body: '{"text":"hi"}' });
  expect(received).toEqual([{ from: old.id, auth: `Bearer ${tokenOf(child.id)}`, body: '{"text":"hi"}' }]);
});

test("a child messages its parent, but can't stop it", async () => {
  const { body: root } = await spawn({ spawn: true });
  const { body: child } = await spawn({ spawn: false }, as(tokenOf(root.id)));
  const received = await recordingAgent(root.id);
  const res = await fetch(`${base}/agents/${root.id}/messages`, { method: "POST", headers: as(tokenOf(child.id)), body: '{"text":"which file?"}' });
  expect(res.status).toBe(202);
  expect(received.map((m) => m.from)).toEqual([child.id]);
  expect((await fetch(`${base}/agents/${root.id}/stop`, { method: "POST", headers: as(tokenOf(child.id)) })).status).toBe(404);
  expect((await runtime.get(null, root.id)).state).toBe("running");
});

test("a grandchild can't message its grandparent", async () => {
  const { body: root } = await spawn({ spawn: true });
  const { body: child } = await spawn({ spawn: true }, as(tokenOf(root.id)));
  const { body: grandchild } = await spawn({ spawn: false }, as(tokenOf(child.id)));
  const res = await fetch(`${base}/agents/${root.id}/messages`, { method: "POST", headers: as(tokenOf(grandchild.id)), body: '{"text":"hi"}' });
  expect(res.status).toBe(404);
});

test("no caller reaches the owner or the runtime through the API", async () => {
  const { body: root } = await spawn({ spawn: true });
  for (const id of ["owner", "runtime"]) {
    for (const [method, action] of [["POST", "/messages"], ["GET", "/events"], ["GET", ""], ["POST", "/stop"], ["POST", "/start"], ["DELETE", ""]]) {
      for (const headers of [owner, as(tokenOf(root.id))]) {
        expect((await fetch(`${base}/agents/${id}${action}`, { method, headers, body: method === "POST" ? '{"text":"hi"}' : undefined })).status).toBe(404);
      }
    }
  }
});

test("a message to a stopped agent starts it and delivers the message alone, its sub-agents staying stopped", async () => {
  const { body: root } = await spawn({ spawn: true });
  const { body: child } = await spawn({ spawn: false }, as(tokenOf(root.id)));
  await call(`/agents/${root.id}/stop`, { method: "POST" });
  const received = await recordingAgent(root.id);
  const res = await call(`/agents/${root.id}/messages`, message("wake up"));
  expect(res.status).toBe(202);
  await vi.waitFor(() => expect(received).toHaveLength(1));
  await new Promise((resolve) => setTimeout(resolve, 20));
  expect(received).toEqual([{ from: "owner", auth: `Bearer ${tokenOf(root.id)}`, body: JSON.stringify({ text: "wake up" }) }]);
  const env = docker.find(`jen-agent-${root.id}`)!.env;
  expect(env.some((e) => /^JEN_WAKE=[0-9a-f]{32}$/.test(e))).toBe(true);
  expect((await runtime.get(null, child.id)).state).toBe("stopped");
});

test("a sender whose name can't be looked up gets an error, and the stopped agent it messaged isn't started for it", async () => {
  const { body: root } = await spawn({ spawn: true });
  const { body: child } = await spawn({ spawn: false }, as(tokenOf(root.id)));
  await call(`/agents/${child.id}/stop`, { method: "POST" });
  vi.spyOn(runtime, "lookup").mockRejectedValueOnce(new Error("the engine is gone"));
  const res = await fetch(`${base}/agents/${child.id}/messages`, { method: "POST", headers: as(tokenOf(root.id)), body: JSON.stringify({ text: "go" }) });
  expect(res.status).toBeGreaterThanOrEqual(500);
  expect((await runtime.get(null, child.id)).state).toBe("stopped");
});

test("a message its agent would refuse gets the agent's refusal, and its stopped agent isn't started for it", async () => {
  const { body: root } = await spawn({ spawn: true });
  await call(`/agents/${root.id}/stop`, { method: "POST" });
  const received = await recordingAgent(root.id);
  for (const [body, error] of [
    ["not json", "the body is not JSON"],
    [JSON.stringify({ text: 5 }), "text must be a string"],
    [JSON.stringify({ text: "hi", working: "yes" }), "working must be true or false"],
  ]) {
    const res = await call(`/agents/${root.id}/messages`, { method: "POST", headers: { "Content-Type": "application/json" }, body });
    expect(res.status, body).toBe(400);
    expect((await res.json()).error).toBe(error);
  }
  const big = await call(`/agents/${root.id}/messages`, message("x".repeat(MAX_MESSAGE)));
  expect(big.status).toBe(413);
  expect((await runtime.get(null, root.id)).state).toBe("stopped");
  expect(docker.find(`jen-agent-${root.id}`)).toBeUndefined();
  expect(received).toEqual([]);
});

test("a message whose caller hangs up once it's sent still reaches the agent started for it", async () => {
  const { body: root } = await spawn({ spawn: true });
  await call(`/agents/${root.id}/stop`, { method: "POST" });
  const received = await recordingAgent(root.id);
  const body = JSON.stringify({ text: "wake up" });
  // The agent is found, and started, only once the caller has gone.
  let gone!: () => void;
  const hungUp = new Promise<void>((resolve) => (gone = resolve));
  const find = runtime.messageTarget.bind(runtime);
  vi.spyOn(runtime, "messageTarget").mockImplementation(async (...args) => (await hungUp, find(...args)));
  const req = http.request(new URL(`/agents/${root.id}/messages`, base), {
    method: "POST",
    headers: { ...owner, "content-type": "application/json", "content-length": Buffer.byteLength(body) },
  });
  req.on("error", () => {});
  req.on("close", () => setTimeout(gone, 50));
  req.end(body, () => req.destroy());
  await vi.waitFor(() => expect(received.map((r) => r.body)).toEqual([body]));
  expect((await runtime.get(null, root.id)).state).toBe("running");
});

test("an explicit start with a stopped child sends the agent nothing", async () => {
  const { body: root } = await spawn({ spawn: true });
  const { body: child } = await spawn({ spawn: false }, as(tokenOf(root.id)));
  await call(`/agents/${root.id}/stop`, { method: "POST" });
  const received = await recordingAgent(root.id);
  expect((await call(`/agents/${root.id}/start`, { method: "POST" })).status).toBe(200);
  expect(received).toEqual([]);
  expect((await runtime.get(null, child.id)).state).toBe("stopped");
});

test("the agent's own errors pass through unchanged", async () => {
  const { body: root } = await spawn({ spawn: false });
  await serveAgent(root.id, []);
  const res = await call(`/agents/${root.id}/messages`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ text: 5 }) });
  expect(res.status).toBe(400);
  expect(await res.json()).toEqual({ error: "text must be a string" });
});

test("the event stream is relayed, resuming after Last-Event-ID", async () => {
  const { body: root } = await spawn({ spawn: false });
  const agent = await serveAgent(root.id, [[assistant("one")], [assistant("two")]]);
  for (const text of ["first", "second"]) {
    await call(`/agents/${root.id}/messages`, message(text));
    await agent.idle();
  }

  const all = await call(`/agents/${root.id}/events`);
  expect(all.status).toBe(200);
  expect(all.headers.get("content-type")).toBe("text/event-stream");
  expect((await items(all, 4)).map((e) => e.id)).toEqual(["1", "2", "3", "4"]);

  const resumed = await call(`/agents/${root.id}/events`, { headers: { "Last-Event-ID": "2" } });
  expect(await items(resumed, 2)).toEqual([
    { id: "3", item: { type: "message", role: "user", from: "owner", text: "second" } },
    { id: "4", item: assistant("two") },
  ]);
});

test("a relayed event stream carries the agent's synced events unchanged", async () => {
  const { body: root } = await spawn({ spawn: false });
  const agent = await serveAgent(root.id, [[assistant("one")]]);
  await call(`/agents/${root.id}/messages`, message("first"));
  await agent.idle();
  const res = await call(`/agents/${root.id}/events`);
  const reader = res.body!.pipeThrough(new TextDecoderStream()).getReader();
  let text = "";
  while (!text.includes("event: synced")) {
    const { value, done } = await reader.read();
    if (done) throw new Error("the stream ended");
    text += value;
  }
  await reader.cancel();
  expect(text).toMatch(/^id: 1\nevent: item\n.*\n\nid: 2\nevent: item\n.*\n\nevent: synced\ndata: \{"seq":2,"working":false\}\n/s);
});

test("an event stream opens before the agent has anything to send", async () => {
  const { body: root } = await spawn({ spawn: false });
  await serveAgent(root.id, []);
  const abort = new AbortController();
  const res = await call(`/agents/${root.id}/events`, { signal: abort.signal });
  expect(res.status).toBe(200);
  abort.abort();
});

test("an event stream ends when the agent's connection drops mid-stream", async () => {
  const { body: root } = await spawn({ spawn: false });
  // An agent that sends an event, then goes away, as a stopped or crashed one does.
  const agent = http.createServer((_req, res) => {
    res.writeHead(200, { "Content-Type": "text/event-stream" });
    res.write('id: 1\ndata: {"type":"message","role":"user","from":"owner","text":"hi"}\n\n', () => setTimeout(() => res.socket?.destroy(), 20));
  });
  agents.set(`jen-agent-${root.id}`, await listen(agent));
  const res = await call(`/agents/${root.id}/events`);
  expect(res.status).toBe(200);
  const reader = res.body!.getReader();
  // The first event arrives, then the stream ends or fails rather than hanging.
  expect((await reader.read()).done).toBe(false);
  const ended = await Promise.race([
    (async () => {
      try {
        while (!(await reader.read()).done);
      } catch {}
      return true;
    })(),
    new Promise((resolve) => setTimeout(() => resolve(false), 2_000)),
  ]);
  expect(ended).toBe(true);
});

test("a caller that hangs up while its relay's target is looked up opens nothing", async () => {
  const { body: root } = await spawn({ spawn: false });
  let connections = 0;
  const agent = http.createServer((_req, res) => res.end());
  agent.on("connection", () => connections++);
  agents.set(`jen-agent-${root.id}`, await listen(agent));
  // Hold the lookup until the caller's connection has closed.
  const closed = new Promise<void>((resolve) => servers[0].once("request", (_req, res) => res.once("close", resolve)));
  const target = runtime.target.bind(runtime);
  vi.spyOn(runtime, "target").mockImplementation(async (...args) => (await closed, target(...args)));
  const abort = new AbortController();
  const req = call(`/agents/${root.id}/events`, { signal: abort.signal }).catch(() => {});
  await new Promise((resolve) => setTimeout(resolve, 20));
  abort.abort();
  await req;
  await closed;
  await new Promise((resolve) => setTimeout(resolve, 50));
  expect(connections).toBe(0);
});

describe("reading an agent's conversation", () => {
  // Serves an agent that answers each read of its conversation, whatever its
  // token, and records the path and query it was sent.
  async function conversationAgent(id: string) {
    const reads: string[] = [];
    const server = http.createServer((req, res) => {
      reads.push(req.url!);
      res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify({ items: [{ seq: 4, item: assistant("done") }] }));
    });
    agents.set(`jen-agent-${id}`, await listen(server));
    return reads;
  }

  test("a parent reads its sub-agent's conversation with its own token, and the query is passed on", async () => {
    const { body: root } = await spawn({ spawn: true });
    const { body: child } = await spawn({ spawn: false }, as(tokenOf(root.id)));
    await serveAgent(child.id, [[assistant("Herons wait in reeds")]]);
    await call(`/agents/${child.id}/messages`, message("write a haiku"));
    await vi.waitFor(async () => {
      const res = await fetch(`${base}/agents/${child.id}/conversation?limit=10`, { headers: as(tokenOf(root.id)) });
      expect(res.status).toBe(200);
      expect((await res.json()).items.map((e: { item: Item }) => e.item)).toEqual([
        { type: "message", role: "user", from: "owner", text: "write a haiku" },
        assistant("Herons wait in reeds"),
      ]);
    });
    const page = await (await fetch(`${base}/agents/${child.id}/conversation?limit=1`, { headers: as(tokenOf(root.id)) })).json();
    expect(page.items.map((e: { item: Item }) => e.item)).toEqual([assistant("Herons wait in reeds")]);
  });

  test("a stopped agent is read through a reader, stays stopped, and a message then starts it held", async () => {
    const { body: root } = await spawn({ spawn: true });
    const { body: child } = await spawn({ spawn: true }, as(tokenOf(root.id)));
    const { body: grandchild } = await spawn({ spawn: false }, as(tokenOf(child.id)));
    await call(`/agents/${child.id}/stop`, { method: "POST" });
    const parent = as(tokenOf(root.id));
    const reads = await conversationAgent(child.id);
    const res = await fetch(`${base}/agents/${child.id}/conversation?before=5&limit=2`, { headers: parent });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ items: [{ seq: 4, item: assistant("done") }] });
    expect(reads).toEqual(["/conversation?before=5&limit=2"]);
    expect(docker.find(`jen-agent-${child.id}`)!.env).toContain("JEN_READ_ONLY=1");
    expect((await runtime.get(null, child.id)).state).toBe("stopped");
    expect((await runtime.get(null, grandchild.id)).state).toBe("stopped");
    // Nothing but a read reaches a reader.
    expect((await fetch(`${base}/agents/${child.id}/events`, { headers: parent })).status).toBe(409);
    expect((await fetch(`${base}/agents/${child.id}/reply-status`, { headers: parent })).status).toBe(404);

    // The stand-in at the agent's address answers anything with 200.
    const resumed = await fetch(`${base}/agents/${child.id}/messages`, { ...message("resume"), headers: parent });
    expect(resumed.ok).toBe(true);
    const started = docker.find(`jen-agent-${child.id}`)!.env;
    expect(started).not.toContain("JEN_READ_ONLY=1");
    expect(started.some((e) => /^JEN_WAKE=[0-9a-f]{32}$/.test(e))).toBe(true);
    expect((await runtime.get(null, child.id)).state).toBe("running");
  });

  test("an agent that isn't an ancestor gets 404, and a sub-agent can't read its parent", async () => {
    const { body: root } = await spawn({ spawn: true });
    const { body: other } = await spawn({ spawn: true });
    const { body: child } = await spawn({ spawn: false }, as(tokenOf(root.id)));
    await conversationAgent(root.id);
    await conversationAgent(child.id);
    expect((await fetch(`${base}/agents/${child.id}/conversation`, { headers: as(tokenOf(other.id)) })).status).toBe(404);
    expect((await fetch(`${base}/agents/${root.id}/conversation`, { headers: as(tokenOf(child.id)) })).status).toBe(404);
    expect((await call(`/agents/${child.id}/conversation`)).status).toBe(200);
  });
});

test("watching a stopped agent gets 409 and doesn't wake it", async () => {
  const { body: root } = await spawn({ spawn: false });
  await call(`/agents/${root.id}/stop`, { method: "POST" });
  expect((await call(`/agents/${root.id}/events`)).status).toBe(409);
  expect((await runtime.get(null, root.id)).state).toBe("stopped");
});

test("a relay to an agent that can't be reached gets 502", async () => {
  const { body: root } = await spawn({ spawn: false });
  const res = await call(`/agents/${root.id}/messages`, { method: "POST", body: '{"text":"hi"}' });
  expect(res.status).toBe(502);
});

describe("a root agent's page and UI", () => {
  test("the page relays to a running root with workspace with no token", async () => {
    const { body: root } = await spawn({ spawn: false, workspace: true });
    await serveAgent(root.id, []);
    const res = await fetch(`${base}/agents/${root.id}/page`);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("text/html; charset=utf-8");
    expect(res.headers.get("content-security-policy")).toContain("frame-ancestors 'none'");
    expect(await res.text()).toBe(PAGE);
  });

  test("a stopped root, a sub-agent, a root without workspace and an unknown ID all get the same 404, and nothing starts", async () => {
    const { body: stopped } = await spawn({ spawn: false, workspace: true });
    await call(`/agents/${stopped.id}/stop`, { method: "POST" });
    const { body: lead } = await spawn({ spawn: true, workspace: true });
    const { body: sub } = await spawn({ spawn: false, workspace: true }, as(tokenOf(lead.id)));
    const { body: bare } = await spawn({ spawn: true });
    for (const id of [sub.id, bare.id]) await serveAgent(id, []);
    const containers = docker.containers.size;
    for (const id of [stopped.id, sub.id, bare.id, "0123456789ab", "owner"]) {
      const res = await fetch(`${base}/agents/${id}/page`);
      expect(res.status, id).toBe(404);
      expect(await res.json()).toEqual({ error: `no UI for agent ${id}` });
    }
    expect(docker.containers.size).toBe(containers);
    expect((await runtime.get(null, stopped.id)).state).toBe("stopped");
  });

  test("the UI is relayed to a caller that reaches the agent", async () => {
    const { body: root } = await spawn({ spawn: false, workspace: true });
    await serveAgent(root.id, []);
    const res = await call(`/agents/${root.id}/ui`);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ version: 0, document: TEXTBOX });
  });

  test("the UI needs a token that reaches the agent", async () => {
    const { body: root } = await spawn({ spawn: true, workspace: true });
    const { body: other } = await spawn({ spawn: false, workspace: true });
    await serveAgent(root.id, []);
    expect((await fetch(`${base}/agents/${root.id}/ui`)).status).toBe(401);
    expect((await fetch(`${base}/agents/${root.id}/ui`, { headers: as(tokenOf(other.id)) })).status).toBe(404);
  });

  test("the UI of a sub-agent or of a root without workspace gets 403", async () => {
    const { body: lead } = await spawn({ spawn: true, workspace: true });
    const { body: sub } = await spawn({ spawn: false, workspace: true }, as(tokenOf(lead.id)));
    const { body: bare } = await spawn({ spawn: false });
    for (const id of [sub.id, bare.id]) {
      await serveAgent(id, []);
      expect((await call(`/agents/${id}/ui`)).status, id).toBe(403);
    }
  });
});

test("an unknown route gets 404", async () => {
  for (const [method, path] of [
    ["GET", "/nothing"],
    ["PUT", "/agents"],
    ["GET", "/agents/"],
    ["POST", "/agents/x/y/z"],
    ["GET", "/agents/x/stop"],
  ]) {
    expect((await call(path, { method })).status, `${method} ${path}`).toBe(404);
  }
});

describe("POST /workspace/commands", () => {
  // An agent with a workspace, whose commands script runs. Kills are recorded.
  async function workspace() {
    const { body: agent } = await spawn({ workspace: true });
    const kills: string[][] = [];
    const script = { run: (exec: FakeExec) => (exec.write("7 15\n0 2\nhi"), exec.end()) };
    docker.onExec = (exec) => (exec.spec.cmd[0] === "kill" ? (kills.push(exec.spec.cmd.slice(3)), exec.end()) : script.run(exec));
    const post = (body: string, init: RequestInit = {}) => fetch(`${base}/workspace/commands`, { method: "POST", headers: as(tokenOf(agent.id)), body, ...init });
    return { agent, kills, script, post };
  }

  test("runs the command and answers with its result", async () => {
    const { post } = await workspace();
    const res = await post(JSON.stringify({ command: "echo -n hi", timeout: 5 }));
    expect([res.status, await res.json()]).toEqual([200, { exitCode: 0, output: "hi", timedOut: false }]);
  });

  test("a cut is in the answer", async () => {
    const { post, script } = await workspace();
    script.run = (exec) => (exec.write(`7 15\n1 9000\n${"x".repeat(8192)}`), exec.end());
    const body = await (await post(JSON.stringify({ command: "seq 9000" }))).json();
    expect(body).toEqual({ exitCode: 1, output: "x".repeat(8192), timedOut: false, cut: { bytes: 9000, file: expect.stringMatching(/^\/home\/agent\/\.jen\/output\//) } });
  });

  test("a missing timeout is 600 seconds, and extra fields change nothing", async () => {
    const { post } = await workspace();
    const run = vi.spyOn(runtime, "runCommand");
    await post(JSON.stringify({ command: "true" }));
    await post(JSON.stringify({ command: "true", user: "root", image: "evil", workdir: "/" }));
    expect(run.mock.calls.map(([, command, timeout]) => [command, timeout])).toEqual([["true", 600], ["true", 600]]);
    const [first, second] = docker.execs.filter((e) => e.spec.cmd[0] === "bash");
    expect({ ...second!.spec, cmd: second!.spec.cmd.slice(0, 5) }).toEqual({ ...first!.spec, cmd: first!.spec.cmd.slice(0, 5) });
  });

  test("the owner gets 404 and an agent without workspace 403", async () => {
    await workspace();
    const { body: plain } = await spawn({ spawn: true });
    expect((await call("/workspace/commands", { method: "POST", body: '{"command":"true"}' })).status).toBe(404);
    expect((await fetch(`${base}/workspace/commands`, { method: "POST", headers: as(tokenOf(plain.id)), body: '{"command":"true"}' })).status).toBe(403);
    expect((await fetch(`${base}/workspace/commands`, { method: "POST", body: '{"command":"true"}' })).status).toBe(401);
  });

  test("a body that isn't JSON, a command that isn't a string, or a timeout out of range gets 400, and nothing runs", async () => {
    const { post } = await workspace();
    expect((await post("{")).status).toBe(400);
    for (const body of [{}, { command: 5 }, { command: null }, { command: "true", timeout: 0 }, { command: "true", timeout: 3601 }, { command: "true", timeout: "5" }]) {
      expect((await post(JSON.stringify(body))).status, JSON.stringify(body)).toBe(400);
    }
    expect((await post(JSON.stringify({ command: "true", timeout: 3600 }))).status).toBe(200);
    expect(docker.execs.filter((e) => e.spec.cmd[0] === "bash")).toHaveLength(1);
  });

  test("a body over 64 KiB gets 413 and closes the connection, declared or chunked, and nothing runs", async () => {
    const { agent, post } = await workspace();
    expect(await declareOver("/workspace/commands", "POST", as(tokenOf(agent.id)), MAX_COMMAND_BODY + 1)).toEqual({ status: 413, connection: "close" });
    // Within the bound, and over the spawn route's.
    expect((await post(JSON.stringify({ command: "x".repeat(MAX_BODY * 2) }))).status).toBe(200);
    const { port } = new URL(base);
    const status = await new Promise<number | undefined>((resolve) => {
      const req = http.request({ host: "127.0.0.1", port, method: "POST", path: "/workspace/commands", headers: as(tokenOf(agent.id)) });
      let status: number | undefined;
      req.on("error", () => {});
      req.on("response", (res) => ((status = res.statusCode), res.resume()));
      req.on("close", () => resolve(status));
      req.write(Buffer.alloc(MAX_COMMAND_BODY + 1, 32));
    });
    expect(status).toBe(413);
    expect(docker.execs.filter((e) => e.spec.cmd[0] === "bash")).toHaveLength(1);
  });

  test("a client that stays connected gets a delayed answer, and nothing is killed", async () => {
    const { post, script, kills } = await workspace();
    script.run = (exec) => setTimeout(() => (exec.write("7 15\n0 5\ndone\n"), exec.end()), 300);
    const res = await post(JSON.stringify({ command: "sleep 3; echo done" }));
    expect(await res.json()).toEqual({ exitCode: 0, output: "done\n", timedOut: false });
    expect(kills).toEqual([]);
  });

  test("a client that disconnects while it waits kills the command", async () => {
    const { post, script, kills } = await workspace();
    script.run = (exec) => exec.write("7 15\n");
    const abort = new AbortController();
    const res = post(JSON.stringify({ command: "sleep 100" }), { signal: abort.signal }).catch(() => undefined);
    await vi.waitFor(() => expect(docker.execs.some((e) => e.spec.cmd[0] === "bash")).toBe(true));
    abort.abort();
    await res;
    await vi.waitFor(() => expect(kills).toEqual([["-15"]]));
  });

  test("a client that disconnects while its body arrives runs nothing", async () => {
    const { agent } = await workspace();
    const { port } = new URL(base);
    const req = http.request({ host: "127.0.0.1", port, method: "POST", path: "/workspace/commands", headers: { ...as(tokenOf(agent.id)), "Content-Length": "100" } });
    req.on("error", () => {});
    req.write('{"command":');
    await new Promise((resolve) => setTimeout(resolve, 50));
    req.destroy();
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(docker.execs).toEqual([]);
  });
});

describe("GET and PUT /workspace/files", () => {
  // An agent with a workspace, whose file execs script answers. By default a
  // read answers with the bytes last written, and a write keeps its input.
  async function workspace() {
    const { body: agent } = await spawn({ workspace: true });
    let stored: Buffer = Buffer.alloc(0);
    const script = {
      run: (exec: FakeExec) => {
        if (exec.input !== undefined) {
          stored = exec.input;
          exec.write("ok\n");
        } else exec.write(Buffer.concat([Buffer.from(`ok ${stored.length}\n`), stored]));
        exec.end();
      },
    };
    docker.onExec = (exec) => script.run(exec);
    const url = (path: string) => `${base}/workspace/files?path=${encodeURIComponent(path)}`;
    const headers = as(tokenOf(agent.id));
    return { agent, script, url, headers };
  }
  const bytes = Buffer.from(Array.from({ length: 256 }, (_, i) => i));

  test("a binary body passes through unchanged both ways", async () => {
    const { url, headers } = await workspace();
    const put = await fetch(url("data/bytes.bin"), { method: "PUT", headers, body: bytes });
    expect(put.status).toBe(204);
    expect(docker.execs[0]!.spec.cmd.slice(4)).toEqual(["data/bytes.bin", "256"]);
    const get = await fetch(url("data/bytes.bin"), { headers });
    expect(get.status).toBe(200);
    expect(get.headers.get("content-type")).toBe("application/octet-stream");
    expect(Buffer.from(await get.arrayBuffer())).toEqual(bytes);
    expect(docker.execs[1]!.spec.cmd[4]).toBe("data/bytes.bin");
  });

  test("the path is read from the query, decoded, with any other fields ignored", async () => {
    const { headers } = await workspace();
    await fetch(`${base}/workspace/files?x=1&path=${encodeURIComponent("a b/ü?&=.txt")}&y=2`, { method: "PUT", headers, body: "hi" });
    expect(docker.execs[0]!.spec.cmd[4]).toBe("a b/ü?&=.txt");
  });

  test("a missing, empty, NUL-holding or over-4-KiB path gets 400, and nothing runs", async () => {
    const { url, headers } = await workspace();
    for (const target of [`${base}/workspace/files`, `${base}/workspace/files?path=`, url("a\0b"), url("a".repeat(4097)), url("é".repeat(2049))]) {
      expect((await fetch(target, { headers })).status, target.slice(0, 80)).toBe(400);
      expect((await fetch(target, { method: "PUT", headers, body: "x" })).status).toBe(400);
    }
    expect((await fetch(url("a".repeat(4096)), { headers })).status).toBe(200);
    expect(docker.execs).toHaveLength(1);
  });

  test("the owner gets 404 and an agent without workspace 403", async () => {
    const { url } = await workspace();
    const { body: plain } = await spawn({ spawn: true });
    expect((await call("/workspace/files?path=a")).status).toBe(404);
    expect((await fetch(url("a"), { method: "PUT", headers: as(tokenOf(plain.id)), body: "x" })).status).toBe(403);
    expect((await fetch(url("a"))).status).toBe(401);
    expect(docker.execs).toEqual([]);
  });

  test("the workspace's refusals keep their status and message", async () => {
    const { url, headers, script } = await workspace();
    script.run = (exec) => (exec.write("missing\n"), exec.end());
    expect([(await fetch(url("nope"), { headers })).status]).toEqual([404]);
    script.run = (exec) => (exec.write("error Permission denied\n"), exec.end());
    const res = await fetch(url("ro.txt"), { method: "PUT", headers, body: "x" });
    expect([res.status, await res.json()]).toEqual([400, { error: "Permission denied" }]);
  });

  test("a body declaring 17 MiB gets 413 unread and closes the connection, and nothing runs", async () => {
    const { agent } = await workspace();
    expect(await declareOver("/workspace/files?path=big", "PUT", as(tokenOf(agent.id)), 17 * 2 ** 20)).toEqual({ status: 413, connection: "close" });
    expect(docker.execs).toEqual([]);
  });

  test("a chunked body over 16 MiB gets 413, and nothing runs", async () => {
    const { agent } = await workspace();
    const { port } = new URL(base);
    const status = await new Promise<number | undefined>((resolve) => {
      const req = http.request({ host: "127.0.0.1", port, method: "PUT", path: "/workspace/files?path=big", headers: as(tokenOf(agent.id)) });
      let status: number | undefined;
      req.on("error", () => {});
      req.on("response", (res) => ((status = res.statusCode), res.resume()));
      req.on("close", () => resolve(status));
      req.write(Buffer.alloc(16 * 2 ** 20 + 1));
    });
    expect(status).toBe(413);
    expect(docker.execs).toEqual([]);
  });

  test("a caller that hangs up aborts the call", async () => {
    const { url, headers, script } = await workspace();
    script.run = () => {};
    const abort = new AbortController();
    const res = fetch(url("a"), { headers, signal: abort.signal }).catch(() => undefined);
    await vi.waitFor(() => expect(docker.execs).toHaveLength(1));
    abort.abort();
    await res;
    await vi.waitFor(() => expect(docker.execs[0]!.stopped).toBe("aborted"));
  });

  test("other methods have no route", async () => {
    const { url, headers } = await workspace();
    expect((await fetch(url("a"), { method: "POST", headers, body: "x" })).status).toBe(404);
    expect((await fetch(url("a"), { method: "DELETE", headers })).status).toBe(404);
  });
});

describe("POST /model/responses", () => {
  // A request in the adapter's shape, with one of each kind of input item.
  const valid = () => ({
    model: "agent-model",
    instructions: "be brief",
    input: [
      { role: "user", content: "From: owner\n\nwhat is a?" },
      { type: "function_call", call_id: "c1", name: "lookup", arguments: '{"key":"a"}' },
      { type: "function_call_output", call_id: "c1", output: "42" },
      { role: "assistant", content: "a is 42" },
    ],
    tools: [{ type: "function", name: "lookup", description: "Look up a key.", parameters: { type: "object", properties: { key: { type: "string" } } }, strict: false }],
    store: false,
  });
  async function agent() {
    const { body: root } = await spawn({ spawn: false });
    return { root, headers: as(tokenOf(root.id)) };
  }
  const post = (headers: Record<string, string>, body: unknown, path = "/model/responses") =>
    fetch(`${base}${path}`, { method: "POST", headers: { "Content-Type": "application/json", ...headers }, body: typeof body === "string" ? body : JSON.stringify(body) });

  test("sends an agent's call to the provider with the owner's key, the runtime's model and none of the agent's headers", async () => {
    const { headers } = await agent();
    const res = await post({ ...headers, "X-Stainless-Lang": "js", Cookie: "a=b", "OpenAI-Organization": "org-x" }, valid());
    expect([res.status, await res.json()]).toEqual([200, { ok: true }]);
    expect(provided).toHaveLength(1);
    expect(provided[0]!.url).toBe("https://provider.test/v1/responses");
    expect(Object.fromEntries(provided[0]!.headers)).toEqual({ authorization: "Bearer sk-owner", "content-type": "application/json", accept: "application/json" });
    expect(provided[0]!.body).toEqual({ ...valid(), model: "runtime-model" });
  });

  test("sends each call with the calling agent's own model, whatever it names", async () => {
    const { body: root } = await spawn({ spawn: true });
    const { body: sol } = await spawn({ spawn: false }, as(tokenOf(root.id)), "Designer", { model: "openai/gpt-6.2-sol" });
    const { body: plain } = await spawn({ spawn: false }, as(tokenOf(root.id)), "Helper");
    for (const id of [sol.id, plain.id, sol.id]) expect((await post(as(tokenOf(id)), { ...valid(), model: "openai/gpt-6-luna" })).status).toBe(200);
    expect(provided.map((p) => p.body.model)).toEqual(["openai/gpt-6.2-sol", "runtime-model", "openai/gpt-6.2-sol"]);
  });

  test("sends the checked body serialized again, not the agent's bytes", async () => {
    const { headers } = await agent();
    const raw = JSON.stringify(valid()).replace('"store":false', '"store":true, "store" :  false');
    expect((await post(headers, raw)).status).toBe(200);
    expect(provided[0]!.raw).toBe(JSON.stringify({ ...valid(), model: "runtime-model" }));
  });

  test("goes to OpenAI's endpoint when no base URL is set", async () => {
    const { headers } = await agent();
    const other = await listen(createRuntimeServer({ runtime, ownerToken, model: { apiKey: "sk-owner" }, fetch: stubFetch }));
    expect((await fetch(`${other}/model/responses`, { method: "POST", headers, body: JSON.stringify(valid()) })).status).toBe(200);
    expect(provided[0]!.url).toBe("https://api.openai.com/v1/responses");
  });

  test("accepts an empty input and no tools", async () => {
    const { headers } = await agent();
    expect((await post(headers, { ...valid(), input: [], tools: [] })).status).toBe(200);
    const reasoning = { type: "reasoning", encrypted_content: "gAAA", summary: [] };
    expect((await post(headers, { ...valid(), input: [...valid().input.slice(0, 1), reasoning, ...valid().input.slice(1)], include: ["reasoning.encrypted_content"] })).status).toBe(200);
  });

  test("the owner gets 403, and a missing token 401, and nothing reaches the provider", async () => {
    const owners = await post(owner, valid());
    expect([owners.status, await owners.json()]).toEqual([403, { error: "only an agent may call the model" }]);
    expect((await post({}, valid())).status).toBe(401);
    expect(provided).toEqual([]);
  });

  test("every other path under /model gets 404, and nothing reaches the provider", async () => {
    const { headers } = await agent();
    for (const path of ["/model/files", "/model", "/model/responses/r1", "/model/chat/completions"]) {
      expect((await post(headers, valid(), path)).status, path).toBe(404);
    }
    expect((await fetch(`${base}/model/responses`, { headers })).status).toBe(404);
    expect(provided).toEqual([]);
  });

  test("a body declaring over 32 MiB gets 413 unread, and a chunked one too, and nothing reaches the provider", async () => {
    const { headers } = await agent();
    expect(await declareOver("/model/responses", "POST", headers, MAX_MODEL_BODY + 1)).toEqual({ status: 413, connection: "close" });
    const { port } = new URL(base);
    const chunked = await new Promise<number | undefined>((resolve) => {
      const req = http.request({ host: "127.0.0.1", port, method: "POST", path: "/model/responses", headers });
      let status: number | undefined;
      req.on("error", () => {});
      req.on("response", (res) => ((status = res.statusCode), res.resume()));
      req.on("close", () => resolve(status));
      req.write(Buffer.alloc(MAX_MODEL_BODY + 1, " "));
    });
    expect(chunked).toBe(413);
    expect(provided).toEqual([]);
  });

  test("a call uploading while its agent is stopped gets 401, and nothing reaches the provider", async () => {
    const { root, headers } = await agent();
    const identified = vi.spyOn(runtime, "identify");
    const req = http.request(`${base}/model/responses`, { method: "POST", headers });
    const answered = new Promise<http.IncomingMessage>((resolve) => req.on("response", resolve));
    const body = JSON.stringify(valid());
    req.write(body.slice(0, 10));
    req.flushHeaders();
    await vi.waitFor(() => expect(identified).toHaveBeenCalled());
    await call(`/agents/${root.id}/stop`, { method: "POST" });
    req.end(body.slice(10));
    const res = await answered;
    res.resume();
    expect(res.statusCode).toBe(401);
    expect(provided).toEqual([]);
  });

  // Each refusal: what's changed from the valid request, and the field the
  // error names.
  const refusals: [string, (body: any) => unknown, string][] = [
    ["a body that isn't an object", () => [valid()], "the body must be a JSON object"],
    ["an unknown field", (b) => ({ ...b, previous_response_id: "resp_1" }), "previous_response_id is not accepted"],
    ["streaming", (b) => ({ ...b, stream: true }), "stream is not accepted"],
    ["included extras", (b) => ({ ...b, include: ["file_search_call.results"] }), 'include[0] must be "reasoning.encrypted_content"'],
    ["a missing field", ({ instructions, ...b }) => b, "instructions is required"],
    ["a model that isn't a string", (b) => ({ ...b, model: 1 }), "model must be a string"],
    ["instructions that aren't a string", (b) => ({ ...b, instructions: null }), "instructions must be a string"],
    ["storage on", (b) => ({ ...b, store: true }), "store must be false"],
    ["input that isn't an array", (b) => ({ ...b, input: "hi" }), "input must be an array"],
    ["an image by URL", (b) => ({ ...b, input: [{ role: "user", content: [{ type: "input_image", image_url: "https://example.com/a.png" }] }] }), "input[0].content must be a string"],
    ["a file by URL", (b) => ({ ...b, input: [{ role: "user", content: [{ type: "input_file", file_url: "https://example.com/a.pdf" }] }] }), "input[0].content must be a string"],
    ["a system message", (b) => ({ ...b, input: [{ role: "system", content: "x" }] }), 'input[0].role must be "user" or "assistant"'],
    ["a typed message", (b) => ({ ...b, input: [{ type: "message", role: "user", content: "x" }] }), 'input[0].type must be "function_call", "function_call_output" or "reasoning", or absent for a message'],
    ["a message with an ID", (b) => ({ ...b, input: [{ role: "user", content: "x", id: "msg_1" }] }), "input[0].id is not accepted"],
    ["a stored item by reference", (b) => ({ ...b, input: [{ type: "item_reference", id: "rs_1" }] }), 'input[0].type must be "function_call", "function_call_output" or "reasoning", or absent for a message'],
    ["stored reasoning by reference", (b) => ({ ...b, input: [{ type: "reasoning", id: "rs_1", encrypted_content: "x", summary: [] }] }), "input[0].id is not accepted"],
    ["reasoning with a summary", (b) => ({ ...b, input: [{ type: "reasoning", encrypted_content: "x", summary: [{ type: "summary_text", text: "x" }] }] }), "input[0].summary must be empty"],
    ["a function call with object arguments", (b) => ({ ...b, input: [{ type: "function_call", call_id: "c1", name: "f", arguments: {} }] }), "input[0].arguments must be a string"],
    ["a function call missing its ID", (b) => ({ ...b, input: [{ type: "function_call", name: "f", arguments: "{}" }] }), "input[0].call_id is required"],
    ["a function output with a status", (b) => ({ ...b, input: [{ type: "function_call_output", call_id: "c1", output: "x", status: "completed" }] }), "input[0].status is not accepted"],
    ["a function output that isn't text", (b) => ({ ...b, input: [{ type: "function_call_output", call_id: "c1", output: [{ type: "input_image", image_url: "https://example.com/a.png" }] }] }), "input[0].output must be a string"],
    ["a later item that doesn't fit", (b) => ({ ...b, input: [...b.input, null] }), "input[4] must be an object"],
    ["tools that aren't an array", (b) => ({ ...b, tools: {} }), "tools must be an array"],
    ["a hosted tool", (b) => ({ ...b, tools: [{ type: "web_search" }] }), 'tools[0].type must be "function"'],
    ["a remote MCP server", (b) => ({ ...b, tools: [{ type: "mcp", server_label: "x", server_url: "https://example.com/mcp" }] }), "tools[0].server_label is not accepted"],
    ["a tool with parameters that aren't an object", (b) => ({ ...b, tools: [{ ...b.tools[0], parameters: [] }] }), "tools[0].parameters must be an object"],
    ["a tool whose strict isn't a boolean", (b) => ({ ...b, tools: [{ ...b.tools[0], strict: "no" }] }), "tools[0].strict must be a boolean"],
    ["a tool with an extra field", (b) => ({ ...b, tools: [{ ...b.tools[0], defer_loading: true }] }), "tools[0].defer_loading is not accepted"],
  ];
  for (const [name, change, error] of refusals) {
    test(`${name} gets 400 naming it, and nothing reaches the provider`, async () => {
      const { headers } = await agent();
      const res = await post(headers, change(valid()));
      expect([res.status, await res.json()]).toEqual([400, { error }]);
      expect(provided).toEqual([]);
    });
  }

  test("a body that isn't JSON gets 400", async () => {
    const { headers } = await agent();
    const res = await post(headers, '{"model":');
    expect([res.status, await res.json()]).toEqual([400, { error: "the body is not JSON" }]);
    expect(provided).toEqual([]);
  });

  test("the request the adapter builds is accepted unchanged but for the model, and its answer read", async () => {
    const { headers } = await agent();
    provider = () =>
      Response.json({
        id: "resp_1",
        object: "response",
        created_at: 0,
        model: "runtime-model",
        status: "completed",
        output: [{ type: "message", id: "msg_1", role: "assistant", status: "completed", content: [{ type: "output_text", text: "done", annotations: [] }] }],
      });
    // The adapter as an agent builds it, at the runtime, with its token.
    const sent: Record<string, unknown>[] = [];
    const adapter = new OpenAIResponsesModel({
      model: "agent-model",
      apiKey: headers.Authorization.slice("Bearer ".length),
      baseURL: `${base}/model`,
      fetch: (async (url: string | URL | Request, init?: RequestInit) => {
        sent.push(JSON.parse(String(init?.body)));
        return fetch(url, init);
      }) as typeof globalThis.fetch,
    });
    const reply = await adapter.next(
      [
        { type: "message", role: "user", from: "owner", text: "what is a?" },
        { type: "tool_call", id: "c1", name: "lookup", input: { key: "a" } },
        { type: "tool_result", callId: "c1", output: "42" },
        { type: "message", role: "assistant", text: "a is 42" },
        { type: "message", role: "user", from: "a1b2c3d4e5f6", text: "thanks" },
      ],
      [{ name: "lookup", description: "Look up a key.", inputSchema: { type: "object", properties: { key: { type: "string" } }, required: ["key"] } }],
      "be brief",
    );
    expect(reply).toEqual([assistant("done")]);
    expect(sent).toHaveLength(1);
    expect(provided).toHaveLength(1);
    expect(provided[0]!.body).toEqual({ ...sent[0], model: "runtime-model" });
  });

  test("the provider's status, headers and body pass back, less hop-by-hop and decoded-encoding headers", async () => {
    const { headers } = await agent();
    // What fetch hands back for a compressed answer: the decoded body, with
    // the headers that described the compressed one.
    provider = () =>
      new Response('{"error":{"message":"slow down"}}', {
        status: 429,
        headers: { "content-type": "application/json", "retry-after": "7", "content-encoding": "gzip", "content-length": "12", "keep-alive": "timeout=99", "x-request-id": "req_1" },
      });
    const res = await post(headers, valid());
    expect(res.status).toBe(429);
    expect(res.headers.get("retry-after")).toBe("7");
    expect(res.headers.get("x-request-id")).toBe("req_1");
    expect(res.headers.get("content-encoding")).toBeNull();
    expect(res.headers.get("keep-alive")).not.toBe("timeout=99");
    expect(await res.json()).toEqual({ error: { message: "slow down" } });
  });

  test("a gzipped answer from a real provider reaches the agent decoded", async () => {
    const { headers } = await agent();
    const answer = JSON.stringify({ text: "x".repeat(10_000) });
    let acceptEncoding: string | undefined;
    const upstream = await listen(
      http.createServer((req, res) => {
        acceptEncoding = req.headers["accept-encoding"];
        req.resume();
        const zipped = gzipSync(answer);
        res.writeHead(200, { "content-type": "application/json", "content-encoding": "gzip", "content-length": zipped.length }).end(zipped);
      }),
    );
    const other = await listen(createRuntimeServer({ runtime, ownerToken, model: { ...modelSettings, baseURL: upstream } }));
    const res = await fetch(`${other}/model/responses`, { method: "POST", headers: { ...headers, "Accept-Encoding": "identity" }, body: JSON.stringify(valid()) });
    expect(acceptEncoding).toContain("gzip");
    expect(res.status).toBe(200);
    expect(res.headers.get("content-encoding")).toBeNull();
    expect(await res.text()).toBe(answer);
  });

  test("an agent that hangs up aborts the provider's call", async () => {
    const { headers } = await agent();
    provider = (call) => new Promise((_, reject) => call.signal.addEventListener("abort", () => reject(call.signal.reason)));
    const abort = new AbortController();
    const res = fetch(`${base}/model/responses`, { method: "POST", headers, body: JSON.stringify(valid()), signal: abort.signal }).catch(() => undefined);
    await vi.waitFor(() => expect(provided).toHaveLength(1));
    expect(provided[0]!.signal.aborted).toBe(false);
    abort.abort();
    await res;
    await vi.waitFor(() => expect(provided[0]!.signal.aborted).toBe(true));
  });

  test("a provider that can't be reached gets 502", async () => {
    const { headers } = await agent();
    const other = await listen(createRuntimeServer({ runtime, ownerToken, model: { ...modelSettings, baseURL: "http://127.0.0.1:1" } }));
    const res = await fetch(`${other}/model/responses`, { method: "POST", headers, body: JSON.stringify(valid()) });
    expect(res.status).toBe(502);
    expect(await res.json()).toEqual({ error: expect.stringMatching(/^the model provider could not be reached: /) });
  });

  describe("usage", () => {
    const usage = async () => (await call("/usage")).json();
    const entry = (id: string, root: string, counts: Partial<Record<"calls" | "inputTokens" | "cachedTokens" | "outputTokens" | "reasoningTokens" | "cost", number>> = {}) => ({
      id,
      root,
      calls: 1,
      inputTokens: 0,
      cachedTokens: 0,
      outputTokens: 0,
      reasoningTokens: 0,
      ...counts,
    });
    const answered = (usage: unknown) =>
      JSON.stringify({ id: "resp_1", object: "response", status: "completed", output: [], usage });

    test("a call with usage adds its tokens to the agent's count, and the agent receives the answer's bytes unchanged", async () => {
      const { root, headers } = await agent();
      const body = answered({ input_tokens: 120, input_tokens_details: { cached_tokens: 20 }, output_tokens: 30, output_tokens_details: { reasoning_tokens: 10 }, total_tokens: 150 });
      provider = () => new Response(body, { headers: { "content-type": "application/json" } });
      const res = await post(headers, valid());
      expect(await res.text()).toBe(body);
      await vi.waitFor(async () => expect(await usage()).toEqual({ agents: [entry(root.id, root.id, { inputTokens: 120, cachedTokens: 20, outputTokens: 30, reasoningTokens: 10 })] }));
      // A second call adds to the first.
      expect((await post(headers, valid())).status).toBe(200);
      await vi.waitFor(async () => expect(await usage()).toEqual({ agents: [entry(root.id, root.id, { calls: 2, inputTokens: 240, cachedTokens: 40, outputTokens: 60, reasoningTokens: 20 })] }));
    });

    test("a long answer streamed in pieces passes unchanged and is counted", async () => {
      const { root, headers } = await agent();
      const body = answered({ input_tokens: 7, output_tokens: 3 }).replace('"output":[]', `"output":[{"type":"message","role":"assistant","content":[{"type":"output_text","text":"${"x".repeat(200_000)}"}]}]`);
      const bytes = new TextEncoder().encode(body);
      provider = () =>
        new Response(
          new ReadableStream({
            start(controller) {
              for (let i = 0; i < bytes.length; i += 4096) controller.enqueue(bytes.slice(i, i + 4096));
              controller.close();
            },
          }),
        );
      expect(await (await post(headers, valid())).text()).toBe(body);
      await vi.waitFor(async () => expect(await usage()).toEqual({ agents: [entry(root.id, root.id, { inputTokens: 7, outputTokens: 3 })] }));
    });

    test("a reported cost is summed, and absent when no provider reports one", async () => {
      const { root, headers } = await agent();
      const { body: other } = await spawn({ spawn: false });
      provider = () => new Response(answered({ input_tokens: 1, output_tokens: 1, cost: 0.25 }));
      await post(headers, valid());
      await post(headers, valid());
      provider = () => new Response(answered({ input_tokens: 1, output_tokens: 1 }));
      await post(as(tokenOf(other.id)), valid());
      await vi.waitFor(async () =>
        expect(await usage()).toEqual({
          agents: [entry(root.id, root.id, { calls: 2, inputTokens: 2, outputTokens: 2, cost: 0.5 }), entry(other.id, other.id, { inputTokens: 1, outputTokens: 1 })],
        }),
      );
    });

    test("a failed call with no usage, and an answer that isn't JSON, count as calls with no tokens", async () => {
      const { root, headers } = await agent();
      provider = () => Response.json({ error: { message: "slow down" } }, { status: 429 });
      expect((await post(headers, valid())).status).toBe(429);
      provider = () => new Response("<html>bad gateway</html>", { status: 502 });
      expect(await (await post(headers, valid())).text()).toBe("<html>bad gateway</html>");
      await vi.waitFor(async () => expect(await usage()).toEqual({ agents: [entry(root.id, root.id, { calls: 2 })] }));
    });

    test("a provider that can't be reached counts as a call with no tokens", async () => {
      const { root, headers } = await agent();
      const other = await listen(createRuntimeServer({ runtime, ownerToken, model: { ...modelSettings, baseURL: "http://127.0.0.1:1" } }));
      expect((await fetch(`${other}/model/responses`, { method: "POST", headers, body: JSON.stringify(valid()) })).status).toBe(502);
      expect(await (await fetch(`${other}/usage`, { headers: owner })).json()).toEqual({ agents: [entry(root.id, root.id)] });
    });

    test("a refused call reaches no provider and isn't counted", async () => {
      const { headers } = await agent();
      expect((await post(headers, { ...valid(), stream: true })).status).toBe(400);
      expect(await usage()).toEqual({ agents: [] });
    });

    test("each entry names its root, and a deleted agent's counts are still reported", async () => {
      const { body: root } = await spawn({ spawn: true });
      const { body: child } = await spawn({ spawn: false }, as(tokenOf(root.id)));
      provider = () => new Response(answered({ input_tokens: 5, output_tokens: 2 }));
      await post(as(tokenOf(root.id)), valid());
      await post(as(tokenOf(child.id)), valid());
      expect((await call(`/agents/${child.id}`, { method: "DELETE" })).status).toBe(204);
      await vi.waitFor(async () =>
        expect(await usage()).toEqual({ agents: [entry(root.id, root.id, { inputTokens: 5, outputTokens: 2 }), entry(child.id, root.id, { inputTokens: 5, outputTokens: 2 })] }),
      );
      expect((await call(`/agents/${root.id}`, { method: "DELETE" })).status).toBe(204);
      expect((await usage()).agents).toHaveLength(2);
    });

    test("an agent asking for usage gets 403", async () => {
      const { headers } = await agent();
      await post(headers, valid());
      const res = await fetch(`${base}/usage`, { headers });
      expect([res.status, await res.json()]).toEqual([403, { error: "only the owner may read usage" }]);
    });

    test("listing agents carries no usage", async () => {
      const { body: root } = await spawn({ spawn: true });
      const { body: child } = await spawn({ spawn: false }, as(tokenOf(root.id)));
      provider = () => new Response(answered({ input_tokens: 5, output_tokens: 2 }));
      await post(as(tokenOf(child.id)), valid());
      await vi.waitFor(async () => expect((await usage()).agents).toHaveLength(1));
      const listed = await (await fetch(`${base}/agents`, { headers: as(tokenOf(root.id)) })).json();
      expect(listed).toEqual([{ id: child.id, parent: root.id, name: "sub", grant: { spawn: false, workspace: false, internet: false }, model: "runtime-model", state: "running" }]);
    });
  });
});
