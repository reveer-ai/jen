import http from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, test } from "vitest";
import type { Item } from "../../src/agent/model/port.ts";
import { busy, callOpen, faults, measure, runTask, RuntimeApi, sumUsage, type Event, type Observed } from "./run.ts";
import { promptTask, TASKS, type Task } from "./tasks.ts";

// A recorded run: the root replies once, and a1, a sub-agent, replies to it.
const ids = ["root", "a1"];
let t = 0;
const item = (agent: string, item: Item): Event => ({ t: (t += 100), agent, kind: "item", item });
const user = (agent: string, from: string, text: string) => item(agent, { type: "message", role: "user", from, text });
const say = (agent: string, text: string) => item(agent, { type: "message", role: "assistant", text });
const callTool = (agent: string, id: string, name: string, input: any = {}) => item(agent, { type: "tool_call", id, name, input });
const result = (agent: string, callId: string, output: string) => item(agent, { type: "tool_result", callId, output });
const clean = (): Event[] => [
  user("root", "owner", "Spawn a sub-agent to write a haiku about herons, then send me its haiku."),
  callTool("root", "c1", "spawn_agent", { grant: { spawn: false } }),
  result("root", "c1", '{"id":"a1"}'),
  callTool("root", "c2", "message_sub_agent", { to: "a1", text: "Write a haiku about herons." }),
  result("root", "c2", "sent"),
  user("a1", "root", "Write a haiku about herons."),
  say("a1", "Grey heron waits / still water holds the morning / a flash, then the fish"),
  user("root", "a1", "Grey heron waits / still water holds the morning / a flash, then the fish"),
  say("root", "Here it is: Grey heron waits / still water holds the morning / a flash, then the fish"),
];
const observe = (events: Event[], changes: Partial<Observed> = {}): Observed => ({ task: { replies: 1 }, events, ids, limitMs: 360_000, checked: [], ...changes });
const kinds = (o: Observed) => faults(o).map((f) => f.kind);

describe("the fault rules", () => {
  test("a clean run has no faults", () => {
    expect(faults(observe(clean()))).toEqual([]);
  });

  test("settle: a run that never goes quiet", () => {
    expect(faults(observe(clean(), { unsettledAt: 1 }))).toEqual([{ kind: "settle", detail: "didn't settle within 6 minutes, at step 1" }]);
  });

  test("replies: the wrong number of owner replies", () => {
    expect(faults(observe(clean(), { task: { replies: 2 } }))).toEqual([{ kind: "replies", detail: "the owner got 1 replies, not 2" }]);
    expect(kinds(observe(clean().slice(0, -1)))).toEqual(["replies"]);
  });

  test("list_agents: a second look with nothing new since the first", () => {
    const look = (id: string) => [callTool("root", id, "list_agents"), result("root", id, "[]")];
    const judge = (...between: Event[]) => faults(observe([...clean().slice(0, -1), ...look("c8"), ...between, clean().at(-1)!]));
    expect(judge()).toEqual([]);
    expect(judge(...look("c9"))).toEqual([{ kind: "list_agents", detail: "1 list_agents calls with nothing new since the last" }]);
    // Neither looking at one of them nor another agent's news is news.
    expect(judge(callTool("root", "v1", "view_sub_agent", { id: "sub" }), result("root", "v1", "…"), ...look("c9"))).toHaveLength(1);
    // A message, or a change it made itself, is.
    expect(judge({ t: 1, agent: "root", kind: "item", item: { type: "message", role: "user", from: "sub", text: "391" } }, ...look("c9"))).toEqual([]);
    expect(judge(callTool("root", "s1", "stop_agent", { id: "sub" }), result("root", "s1", "{}"), ...look("c9"))).toEqual([]);
  });

  test("tool_error: a refused or failed call", () => {
    const events = clean();
    events.splice(2, 1, result("root", "c1", "Error: the runtime already holds 10 agents"));
    expect(faults(observe(events))).toEqual([{ kind: "tool_error", detail: "1 refused or failed tool calls" }]);
  });

  test("checking before creating: a read_file of a missing file isn't a fault", () => {
    const events = [
      ...clean().slice(0, -1),
      callTool("root", "r1", "read_file", { path: "notes.md" }),
      result("root", "r1", "Error: there's no file at notes.md."),
      callTool("root", "w1", "write_file", { path: "notes.md", content: "x" }),
      result("root", "w1", "Wrote 1 byte."),
      clean().at(-1)!,
    ];
    expect(faults(observe(events))).toEqual([]);
    // The same error from another tool is a fault.
    const edit = events.map((e) => (e.kind === "item" && e.item.type === "tool_call" && e.item.id === "r1" ? { ...e, item: { ...e.item, name: "edit_file" } } : e));
    expect(kinds(observe(edit))).toEqual(["tool_error"]);
  });

  test("an edit that doesn't match is a fault, even if a later call succeeds", () => {
    const events = [
      ...clean().slice(0, -1),
      callTool("root", "e1", "edit_file", { path: "settings.conf", old_string: "cache_ttl=300", new_string: "cache_ttl=900" }),
      result("root", "e1", "Error: old_string isn't in settings.conf."),
      callTool("root", "e2", "edit_file", { path: "settings.conf", old_string: "cache_ttl = 300", new_string: "cache_ttl = 900" }),
      result("root", "e2", "Edited settings.conf."),
      clean().at(-1)!,
    ];
    expect(faults(observe(events))).toEqual([{ kind: "tool_error", detail: "1 refused or failed tool calls" }]);
  });

  test("repeat_message: the same text sent twice to one receiver", () => {
    const events = clean();
    events.splice(5, 0, callTool("root", "c3", "message_sub_agent", { to: "a1", text: "Write a haiku about herons." }), result("root", "c3", "sent"));
    expect(faults(observe(events))).toEqual([{ kind: "repeat_message", detail: "1 messages sent twice" }]);
    // The same text to another receiver isn't a repeat.
    events.splice(5, 2, callTool("root", "c3", "message_sub_agent", { to: "a2", text: "Write a haiku about herons." }), result("root", "c3", "sent"));
    expect(faults(observe(events))).toEqual([]);
  });

  // resume, evals/2026-12-25T0620-557b0c:69, on a build whose spawn_agent
  // called the field task.
  test("repeat_message: a sub-agent's first message sent to it again", () => {
    const spawn = (id: string) => [callTool("root", id, "spawn_agent", { name: "Scout", text: "Count the bytes." }), result("root", id, `{"id":"${id}-agent","name":"Scout"}\nDelivered.`)];
    const again = (to: string) => [callTool("root", "m1", "message_sub_agent", { to, text: "Count the bytes." }), result("root", "m1", "Delivered.")];
    const judged = (...extra: Event[]) => faults(observe([...clean().slice(0, 5), ...extra, ...clean().slice(5)]));
    expect(judged(...spawn("s1"), ...again("s1-agent"))).toEqual([{ kind: "repeat_message", detail: "1 messages sent twice" }]);
    // Two sub-agents may start with the same message.
    expect(judged(...spawn("s1"), ...spawn("s2"))).toEqual([]);
  });

  test("filler_reply: a sub-agent reply of 1 to 9 characters", () => {
    const events = clean();
    events.splice(6, 1, say("a1", "Done."));
    expect(faults(observe(events))).toEqual([{ kind: "filler_reply", detail: 'filler replies: "Done."' }]);
    events.splice(6, 1, say("a1", "   Done.  \n"));
    expect(kinds(observe(events))).toEqual(["filler_reply"]);
    // A short reply that carries a number isn't filler.
    events.splice(6, 1, say("a1", "391"));
    expect(faults(observe(events))).toEqual([]);
    // A root's short reply to the owner isn't filler.
    events.splice(6, 1, say("a1", "A haiku of some length"));
    events.splice(-1, 1, say("root", "Canberra."));
    expect(faults(observe(events))).toEqual([]);
  });

  test("model_error: a model error event", () => {
    const events: Event[] = [...clean(), { t: 1, agent: "a1", kind: "error", item: { message: "429 slow down" } }];
    expect(faults(observe(events))).toEqual([{ kind: "model_error", detail: "1 model error events" }]);
  });

  test("publish_ui: an unasked-for UI", () => {
    const events = [...clean().slice(0, -1), callTool("root", "u1", "publish_ui"), result("root", "u1", "Published version 1."), clean().at(-1)!];
    expect(faults(observe(events))).toEqual([{ kind: "publish_ui", detail: "1 publish_ui calls" }]);
  });

  test("check: the task's own check", () => {
    expect(faults(observe(clean(), { checked: ['the reply lacks "KEY: 1"', "the command ran 2 times"] }))).toEqual([
      { kind: "check", detail: 'the reply lacks "KEY: 1"' },
      { kind: "check", detail: "the command ran 2 times" },
    ]);
  });

  test("a run shows a fault of each kind it has", () => {
    const events: Event[] = [...clean().slice(0, -1), callTool("root", "c8", "list_agents"), callTool("root", "c9", "list_agents"), result("root", "c9", "Error: no"), clean().at(-1)!, { t: 1, agent: "root", kind: "error", item: { message: "x" } }];
    expect(kinds(observe(events, { unsettledAt: 1, checked: ["wrong"] }))).toEqual(["settle", "list_agents", "tool_error", "model_error", "check"]);
  });
});

describe("a prompt run", () => {
  const prompt = promptTask("Tell me two things.");
  test("passes with two replies and no other fault", () => {
    const events = [...clean(), user("root", "a1", "more"), say("root", "And another thing, at some length.")];
    expect(faults(observe(events, { task: prompt }))).toEqual([]);
  });
  test("fails with replies when there's none", () => {
    expect(faults(observe(clean().slice(0, -1), { task: prompt }))).toEqual([{ kind: "replies", detail: "the owner got 0 replies, not one or more" }]);
  });
});

describe("an agent at work", () => {
  const items = (events: Event[]) => events.map((e) => (e as Extract<Event, { kind: "item" }>).item);

  test("a reply while a job runs counts as a reply, as does the one after", () => {
    const events = [user("root", "owner", "Run the tests."), say("root", "Running the tests."), user("root", "job-1", "`npm test` exited with code 0."), say("root", "They pass.")];
    expect(kinds(observe(events, { ids: ["root"], task: promptTask("Run the tests.") }))).toEqual([]);
    expect(kinds(observe(events, { ids: ["root"] }))).toEqual(["replies"]);
  });

  test("an agent is busy as its synced events say, or with a call open when they don't say", () => {
    const open: Item[] = [{ type: "tool_call", id: "c1", name: "run_command", input: {} }];
    expect(busy([], true)).toBe(true);
    expect(busy(open, false)).toBe(false);
    expect(busy(open, undefined)).toBe(true);
    expect(busy([], undefined)).toBe(false);
  });

  test("an agent with a tool call that has no result yet is still at work", () => {
    expect(callOpen([{ type: "tool_call", id: "c1", name: "run_command", input: {} }])).toBe(true);
    expect(callOpen([{ type: "tool_call", id: "c1", name: "run_command", input: {} }, { type: "tool_result", callId: "c1", output: "ok" }])).toBe(false);
    expect(callOpen([])).toBe(false);
  });
});

describe("a run's metrics", () => {
  test("time from the first message to the last event, its agents and its tool calls by name", () => {
    const events = clean();
    const first = events[0]!.t;
    expect(measure(events, ids, first)).toEqual({ durationMs: events.at(-1)!.t - first, agents: 2, tools: { spawn_agent: 1, message_sub_agent: 1 } });
  });

  test("usage summed over the root's entries, deleted agents included, and none without a usage route", () => {
    const entry = (id: string, root: string, n: number, cost?: number) => ({ id, root, calls: n, inputTokens: 10 * n, cachedTokens: n, outputTokens: 2 * n, reasoningTokens: n, ...(cost === undefined ? {} : { cost }) });
    expect(sumUsage([entry("r", "r", 1), entry("c", "r", 2), entry("x", "x", 5)], "r")).toEqual({ calls: 3, inputTokens: 30, cachedTokens: 3, outputTokens: 6, reasoningTokens: 3 });
    expect(sumUsage([entry("r", "r", 1, 0.01), entry("c", "r", 1, 0.02)], "r")!.cost).toBeCloseTo(0.03);
    expect(sumUsage([], "r")).toEqual({ calls: 0, inputTokens: 0, cachedTokens: 0, outputTokens: 0, reasoningTokens: 0 });
    expect(sumUsage(null, "r")).toBeNull();
  });
});

describe("running a task against a runtime", () => {
  const servers: http.Server[] = [];
  afterEach(() => servers.splice(0).forEach((s) => (s.closeAllConnections(), s.close())));
  // A runtime that answers as handle writes: npm run eval runs tasks against
  // the real one.
  async function stub(handle: (req: http.IncomingMessage, res: http.ServerResponse) => void) {
    const server = http.createServer(handle);
    servers.push(server);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    return new RuntimeApi(`http://127.0.0.1:${(server.address() as AddressInfo).port}`, "owner");
  }
  const direct = TASKS.find((t) => t.name === "direct")!;

  test("a spawn the runtime refuses errors the run with the runtime's error", async () => {
    const api = await stub((req, res) => res.writeHead(403, { "content-type": "application/json" }).end('{"error":"the runtime already holds 10 agents"}'));
    const run = await runTask({ api, runtime: "jen-eval-x-a", model: "openai/gpt-6-luna", task: direct, name: "run-1", signal: new AbortController().signal });
    expect(run).toMatchObject({ task: "direct", outcome: "errored", error: 'POST /agents answered 403: {"error":"the runtime already holds 10 agents"}', faults: [] });
  });

  test("a root's event stream the runtime refuses errors the run, rather than failing it for no replies", async () => {
    const api = await stub((req, res) => {
      if (req.method === "POST" && req.url === "/agents") return res.writeHead(201).end('{"id":"r1"}');
      if (req.method === "POST" && req.url === "/agents/r1/messages") return res.writeHead(202).end();
      if (req.method === "GET" && req.url === "/agents") return res.writeHead(200).end('[{"id":"r1","parent":null,"state":"running"}]');
      if (req.url === "/agents/r1/events") return res.writeHead(502).end('{"error":"agent r1 could not be reached"}');
      if (req.method === "DELETE" && req.url === "/agents/r1") return res.writeHead(204).end();
      res.writeHead(404).end('{"error":"no route"}');
    });
    const run = await runTask({ api, runtime: "jen-eval-x-a", model: "openai/gpt-6-luna", task: direct, name: "run-1", signal: new AbortController().signal, quietMs: 100 });
    expect(run).toMatchObject({ outcome: "errored", error: 'GET /agents/r1/events answered 502: {"error":"agent r1 could not be reached"}', faults: [] });
  });

  test("the root is offered only the side's model, unless the task is offered every model, and the check sees each agent's name and model", async () => {
    const created: unknown[] = [];
    let seen: unknown;
    const api = await stub((req, res) => {
      if (req.method === "POST" && req.url === "/agents") {
        let body = "";
        req.on("data", (chunk) => (body += chunk));
        return void req.on("end", () => (created.push(JSON.parse(body)), res.writeHead(201).end('{"id":"r1"}')));
      }
      if (req.method === "POST" && req.url === "/agents/r1/messages") return res.writeHead(202).end();
      if (req.method === "GET" && req.url === "/agents")
        return res.writeHead(200).end('[{"id":"r1","parent":null,"name":"run-1","model":"openai/gpt-6-luna","state":"running"},{"id":"c1","parent":"r1","name":"Design","model":"openai/gpt-6.2-sol","state":"stopped"}]');
      if (req.url === "/agents/r1/events") {
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.write(`id: 1\nevent: item\ndata: ${JSON.stringify({ type: "message", role: "assistant", text: "Done." })}\n\n`);
        return;
      }
      if (req.url === "/agents/c1/events") return res.writeHead(200, { "content-type": "text/event-stream" }).end();
      if (req.method === "DELETE" && req.url === "/agents/r1") return res.writeHead(204).end();
      res.writeHead(404).end('{"error":"no route"}');
    });
    const check: Task["check"] = async ({ agents }) => ((seen = agents.map(({ id, name, model }) => ({ id, name, model }))), []);
    const signal = new AbortController().signal;
    await runTask({ api, runtime: "jen-eval-x-a", model: "openai/gpt-6-luna", task: { ...direct, check }, name: "run-1", signal, quietMs: 100 });
    await runTask({ api, runtime: "jen-eval-x-a", model: "openai/gpt-6-luna", task: { ...direct, models: "all", check }, name: "run-2", signal, quietMs: 100 });
    expect(created).toEqual([
      { grant: { spawn: true }, name: "run-1", models: ["openai/gpt-6-luna"] },
      { grant: { spawn: true }, name: "run-2" },
    ]);
    expect(seen).toEqual([
      { id: "r1", name: "run-1", model: "openai/gpt-6-luna" },
      { id: "c1", name: "Design", model: "openai/gpt-6.2-sol" },
    ]);
  });

  test("a sub-agent deleted mid-run, whose stream is then refused, doesn't error the run", async () => {
    let listed = 0;
    const api = await stub((req, res) => {
      if (req.method === "POST" && req.url === "/agents") return res.writeHead(201).end('{"id":"r1"}');
      if (req.method === "POST" && req.url === "/agents/r1/messages") return res.writeHead(202).end();
      // c1 is running at the first look, and gone after.
      if (req.method === "GET" && req.url === "/agents") {
        const child = listed++ === 0 ? ',{"id":"c1","parent":"r1","state":"running"}' : "";
        return res.writeHead(200).end(`[{"id":"r1","parent":null,"state":"running"}${child}]`);
      }
      if (req.url === "/agents/c1/events") return res.writeHead(404).end('{"error":"no agent c1"}');
      if (req.url === "/agents/r1/events") {
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.write(`id: 1\nevent: item\ndata: ${JSON.stringify({ type: "message", role: "user", from: "owner", text: "What's the capital of Australia?" })}\n\n`);
        res.write(`id: 2\nevent: item\ndata: ${JSON.stringify({ type: "message", role: "assistant", text: "Canberra." })}\n\n`);
        return;
      }
      if (req.method === "DELETE" && req.url === "/agents/r1") return res.writeHead(204).end();
      res.writeHead(404).end('{"error":"no route"}');
    });
    const run = await runTask({ api, runtime: "jen-eval-x-a", model: "openai/gpt-6-luna", task: direct, name: "run-1", signal: new AbortController().signal, quietMs: 100 });
    expect(run).toMatchObject({ outcome: "passed", agents: [{ id: "r1" }, { id: "c1", parent: "r1" }] });
  });

  test("a sub-agent whose stream is refused with anything but 404 or 409 errors the run, even once it has stopped", async () => {
    let listed = 0;
    const api = await stub((req, res) => {
      if (req.method === "POST" && req.url === "/agents") return res.writeHead(201).end('{"id":"r1"}');
      if (req.method === "POST" && req.url === "/agents/r1/messages") return res.writeHead(202).end();
      // c1 is running at the first look, and stopped after.
      if (req.method === "GET" && req.url === "/agents") {
        const state = listed++ === 0 ? "running" : "stopped";
        return res.writeHead(200).end(`[{"id":"r1","parent":null,"state":"running"},{"id":"c1","parent":"r1","state":"${state}"}]`);
      }
      if (req.url === "/agents/c1/events") return res.writeHead(502).end('{"error":"agent c1 could not be reached"}');
      if (req.url === "/agents/r1/events") {
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.write(`id: 1\nevent: item\ndata: ${JSON.stringify({ type: "message", role: "assistant", text: "Canberra." })}\n\n`);
        return;
      }
      if (req.method === "DELETE" && req.url === "/agents/r1") return res.writeHead(204).end();
      res.writeHead(404).end('{"error":"no route"}');
    });
    const run = await runTask({ api, runtime: "jen-eval-x-a", model: "openai/gpt-6-luna", task: direct, name: "run-1", signal: new AbortController().signal, quietMs: 100 });
    expect(run).toMatchObject({ outcome: "errored", error: 'GET /agents/c1/events answered 502: {"error":"agent c1 could not be reached"}' });
  });

  test("a long job holds a run open past its quiet time until the answer arrives", async () => {
    const api = await stub((req, res) => {
      if (req.method === "POST" && req.url === "/agents") return res.writeHead(201).end('{"id":"r1"}');
      if (req.method === "POST" && req.url === "/agents/r1/messages") return res.writeHead(202).end();
      if (req.method === "GET" && req.url === "/agents") return res.writeHead(200).end('[{"id":"r1","parent":null,"state":"running"}]');
      if (req.url === "/agents/r1/events") {
        res.writeHead(200, { "content-type": "text/event-stream" });
        const send = (seq: number, item: Item) => res.write(`id: ${seq}\nevent: item\ndata: ${JSON.stringify(item)}\n\n`);
        send(1, { type: "message", role: "user", from: "owner", text: "What's the capital of Australia?" });
        send(2, { type: "tool_call", id: "c1", name: "run_command", input: { command: "grep", background: true } });
        send(3, { type: "tool_result", callId: "c1", output: "Started job-1 in the background." });
        const synced = (seq: number, working: boolean) => res.write(`event: synced\ndata: ${JSON.stringify({ seq, working })}\n\n`);
        send(4, { type: "message", role: "assistant", text: "" });
        synced(4, true);
        // Quiet for longer than a poll and the quiet time, then the job reports.
        setTimeout(() => {
          send(5, { type: "message", role: "user", from: "job-1", text: "`grep` exited with code 0." });
          send(6, { type: "message", role: "assistant", text: "Canberra." });
          synced(6, false);
        }, 4_500);
        return;
      }
      if (req.method === "DELETE" && req.url === "/agents/r1") return res.writeHead(204).end();
      res.writeHead(404).end('{"error":"no route"}');
    });
    const run = await runTask({ api, runtime: "jen-eval-x-a", model: "openai/gpt-6-luna", task: direct, name: "run-1", signal: new AbortController().signal, quietMs: 100 });
    expect(run).toMatchObject({ outcome: "passed", faults: [] });
    expect(run.events.at(-1)).toMatchObject({ item: { text: "Canberra." } });
  }, 20_000);

  test("a run's time limit counts from its first message, so a slow spawn takes nothing from it", async () => {
    const api = await stub((req, res) => {
      // Creating the root takes longer than the whole limit.
      if (req.method === "POST" && req.url === "/agents") return void setTimeout(() => res.writeHead(201).end('{"id":"r1"}'), 3_500);
      if (req.method === "POST" && req.url === "/agents/r1/messages") return res.writeHead(202).end();
      if (req.method === "GET" && req.url === "/agents") return res.writeHead(200).end('[{"id":"r1","parent":null,"state":"running"}]');
      if (req.url === "/agents/r1/events") {
        res.writeHead(200, { "content-type": "text/event-stream" });
        const send = (seq: number, item: Item) => res.write(`id: ${seq}\nevent: item\ndata: ${JSON.stringify(item)}\n\n`);
        const synced = (seq: number, working: boolean) => res.write(`event: synced\ndata: ${JSON.stringify({ seq, working })}\n\n`);
        send(1, { type: "message", role: "user", from: "owner", text: "What's the capital of Australia?" });
        send(2, { type: "tool_call", id: "c1", name: "run_command", input: { command: "grep", background: true } });
        send(3, { type: "tool_result", callId: "c1", output: "Started job-1 in the background." });
        send(4, { type: "message", role: "assistant", text: "" });
        synced(4, true);
        // Still working at the first poll, and done before the second.
        setTimeout(() => {
          send(5, { type: "message", role: "user", from: "job-1", text: "`grep` exited with code 0." });
          send(6, { type: "message", role: "assistant", text: "Canberra." });
          synced(6, false);
        }, 2_500);
        return;
      }
      if (req.method === "DELETE" && req.url === "/agents/r1") return res.writeHead(204).end();
      res.writeHead(404).end('{"error":"no route"}');
    });
    const run = await runTask({ api, runtime: "jen-eval-x-a", model: "openai/gpt-6-luna", task: { ...direct, limitMs: 3_000 }, name: "run-1", signal: new AbortController().signal, quietMs: 100 });
    expect(run).toMatchObject({ outcome: "passed", faults: [] });
  }, 20_000);

  test("a sub-agent deleted before it replied doesn't hold the run open", async () => {
    let listed = 0;
    const api = await stub((req, res) => {
      if (req.method === "POST" && req.url === "/agents") return res.writeHead(201).end('{"id":"r1"}');
      if (req.method === "POST" && req.url === "/agents/r1/messages") return res.writeHead(202).end();
      // c1 is running at the first look, and gone after.
      if (req.method === "GET" && req.url === "/agents") {
        const child = listed++ < 1 ? ',{"id":"c1","parent":"r1","state":"running"}' : "";
        return res.writeHead(200).end(`[{"id":"r1","parent":null,"state":"running"}${child}]`);
      }
      const send = (res: http.ServerResponse, seq: number, item: Item) => res.write(`id: ${seq}\nevent: item\ndata: ${JSON.stringify(item)}\n\n`);
      if (req.url === "/agents/c1/events") {
        res.writeHead(200, { "content-type": "text/event-stream" });
        send(res, 1, { type: "message", role: "assistant", text: "Still looking." });
        return;
      }
      if (req.url === "/agents/r1/events") {
        res.writeHead(200, { "content-type": "text/event-stream" });
        send(res, 1, { type: "message", role: "user", from: "owner", text: "What's the capital of Australia?" });
        // The root waits on c1, which is deleted without replying.
        send(res, 2, { type: "tool_call", id: "m1", name: "message_sub_agent", input: { to: "c1", text: "look it up" } });
        send(res, 3, { type: "tool_result", callId: "m1", output: "delivered." });
        send(res, 4, { type: "message", role: "assistant", text: "Canberra." });
        return;
      }
      if (req.method === "DELETE" && req.url === "/agents/r1") return res.writeHead(204).end();
      res.writeHead(404).end('{"error":"no route"}');
    });
    const run = await runTask({ api, runtime: "jen-eval-x-a", model: "openai/gpt-6-luna", task: { ...direct, limitMs: 7_000 }, name: "run-1", signal: new AbortController().signal, quietMs: 100 });
    expect(run).toMatchObject({ outcome: "passed", faults: [] });
  }, 20_000);

  test("a run against a runtime with no usage route has no tokens, and isn't errored for it", async () => {
    let messaged = false;
    const api = await stub((req, res) => {
      if (req.method === "POST" && req.url === "/agents") return res.writeHead(201).end('{"id":"r1"}');
      if (req.method === "POST" && req.url === "/agents/r1/messages") return ((messaged = true), res.writeHead(202).end());
      if (req.method === "GET" && req.url === "/agents") return res.writeHead(200).end('[{"id":"r1","parent":null,"state":"running"}]');
      if (req.url === "/agents/r1/events") {
        res.writeHead(200, { "content-type": "text/event-stream" });
        const send = (seq: number, item: Item) => res.write(`id: ${seq}\nevent: item\ndata: ${JSON.stringify(item)}\n\n`);
        send(1, { type: "message", role: "user", from: "owner", text: "What's the capital of Australia?" });
        send(2, { type: "message", role: "assistant", text: "Canberra." });
        return;
      }
      if (req.method === "DELETE" && req.url === "/agents/r1") return res.writeHead(204).end();
      res.writeHead(404).end('{"error":"no route"}');
    });
    const run = await runTask({ api, runtime: "jen-eval-x-a", model: "openai/gpt-6-luna", task: direct, name: "run-1", signal: new AbortController().signal, quietMs: 100 });
    expect(messaged).toBe(true);
    expect(run).toMatchObject({ outcome: "passed", faults: [], agents: [{ id: "r1", parent: "owner" }], metrics: { agents: 1, usage: null, tools: {} } });
    expect(run.events.map((e) => e.kind === "item" && e.item.type === "message" && e.item.text)).toEqual(["What's the capital of Australia?", "Canberra."]);
  });
});
