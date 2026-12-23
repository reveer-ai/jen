import { afterEach, expect, test } from "vitest";
import { Api, ApiError, parseEvents, Unanswered, type StreamEvent } from "./api.ts";
import { FakeRuntime } from "./fake-runtime.ts";

let runtime: FakeRuntime;
let api: Api;
async function serve() {
  runtime = new FakeRuntime();
  api = new Api(`http://127.0.0.1:${await runtime.listen()}`, runtime.token);
}
afterEach(() => runtime?.close());

const user = (text: string) => ({ type: "message" as const, role: "user" as const, from: "owner", text });
const assistant = (text: string) => ({ type: "message" as const, role: "assistant" as const, text });

test("spawns a named root, lists, gets, stops and starts it as the owner", async () => {
  await serve();
  const root = await api.spawn("home", { spawn: true, workspace: true });
  expect(root).toMatchObject({ parent: null, name: "home", grant: { spawn: true, workspace: true }, state: "running" });
  expect(await api.list()).toEqual([root]);
  expect((await api.stop(root.id)).state).toBe("stopped");
  expect((await api.get(root.id)).state).toBe("stopped");
  expect((await api.start(root.id)).state).toBe("running");
  expect(runtime.requests).toEqual(["POST /agents", "GET /agents", `POST /agents/${root.id}/stop`, `GET /agents/${root.id}`, `POST /agents/${root.id}/start`]);
});

test("the runtime's refusal is shown as it words it, with its status", async () => {
  await serve();
  await api.spawn("home", {});
  const error = await api.spawn("home", {}).catch((e) => e);
  expect(error).toBeInstanceOf(ApiError);
  expect(error).toMatchObject({ status: 409, message: "a root agent is already named home" });
});

test("a wrong token is refused", async () => {
  await serve();
  await expect(new Api(api.base, "wrong").list()).rejects.toMatchObject({ status: 401 });
});

test("a runtime that isn't there is unanswered", async () => {
  await expect(new Api("http://127.0.0.1:1", "t").list()).rejects.toBeInstanceOf(Unanswered);
});

test("posts a message", async () => {
  await serve();
  const root = runtime.add({ name: "home" });
  await api.post(root.id, "hello there");
  expect(runtime.messages).toEqual([{ id: root.id, text: "hello there" }]);
});

test("opens the event stream, resuming after Last-Event-ID", async () => {
  await serve();
  const root = runtime.add({ name: "home" });
  runtime.save(root.id, [user("a"), assistant("b")]);
  const read = async (lastEventId?: number) => {
    const out: StreamEvent[] = [];
    for await (const event of await api.events(root.id, { lastEventId })) {
      out.push(event);
      if (event.type === "synced") break;
    }
    return out;
  };
  expect(await read()).toEqual([
    { type: "item", seq: 1, item: user("a") },
    { type: "item", seq: 2, item: assistant("b") },
    { type: "synced", seq: 2, working: false },
  ]);
  expect(await read(1)).toEqual([{ type: "item", seq: 2, item: assistant("b") }, { type: "synced", seq: 2, working: false }]);
  expect(runtime.opened).toEqual([undefined, "1"]);
});

test("reads the latest items of a conversation with their positions, and a working agent's synced says for how long", async () => {
  await serve();
  const root = runtime.add({ name: "home" });
  runtime.save(root.id, [user("a"), assistant("b"), user("c")]);
  expect(await api.conversation(root.id, 2)).toEqual([
    { seq: 2, item: assistant("b") },
    { seq: 3, item: user("c") },
  ]);
  runtime.working.add(root.id);
  runtime.since.set(root.id, Date.now() - 30_000);
  for await (const event of await api.events(root.id, { lastEventId: 3 })) {
    expect(event).toMatchObject({ type: "synced", seq: 3, working: true });
    expect((event as { workingFor: number }).workingFor).toBeGreaterThanOrEqual(30_000);
    expect((event as { workingFor: number }).workingFor).toBeLessThan(31_000);
    break;
  }
});

test("reads a page of a conversation before a position, sending before only when given, and a page of more than 200 is refused", async () => {
  await serve();
  const root = runtime.add({ name: "home" });
  runtime.save(root.id, [user("a"), assistant("b"), user("c"), assistant("d")]);
  expect(await api.conversation(root.id, 2, 3)).toEqual([
    { seq: 1, item: user("a") },
    { seq: 2, item: assistant("b") },
  ]);
  expect(await api.conversation(root.id, 2, 2)).toEqual([{ seq: 1, item: user("a") }]);
  await api.conversation(root.id, 200);
  const paths: string[] = [];
  const spy = new Api(api.base, api.token, (url, init) => (paths.push(String(url).slice(api.base.length)), fetch(url, init)));
  await spy.conversation(root.id, 50);
  await spy.conversation(root.id, 200, 3);
  expect(paths).toEqual([`/agents/${root.id}/conversation?limit=50`, `/agents/${root.id}/conversation?before=3&limit=200`]);
  await expect(api.conversation(root.id, 201)).rejects.toMatchObject({ status: 400, message: "limit must be a whole number from 1 to 200" });
});

test("a stopped agent's stream is refused with 409", async () => {
  await serve();
  const root = runtime.add({ name: "home", state: "stopped" });
  await expect(api.events(root.id)).rejects.toMatchObject({ status: 409 });
});

test("events are parsed across chunks, with comments, errors, a give-up notice and unknown types, and a cut-off event is dropped", async () => {
  const chunks = [": keepalive\n\nid: 1\nevent: it", 'em\ndata: {"type":"message","role":"assistant","text":"hi"}\n\n', 'event: error\ndata: {"message":"boom"}\n\n', 'event: error\ndata: {"message":"gone","gaveUp":true}\n\n', 'event: synced\ndata: {"seq":1,"working":true,"workingFor":1500}\n\n', 'event: synced\ndata: {"seq":1,"working":false}\n\n', "event: new\ndata: {}\n\n", "id: 2\nevent: item\ndata: {"];
  const body = new ReadableStream<Uint8Array<ArrayBuffer>>({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(new TextEncoder().encode(chunk));
      controller.close();
    },
  });
  const out: StreamEvent[] = [];
  for await (const event of parseEvents(body)) out.push(event);
  expect(out).toEqual([{ type: "item", seq: 1, item: assistant("hi") }, { type: "error", message: "boom", gaveUp: false }, { type: "error", message: "gone", gaveUp: true }, { type: "synced", seq: 1, working: true, workingFor: 1500 }, { type: "synced", seq: 1, working: false }, { type: "other", event: "new" }]);
});
