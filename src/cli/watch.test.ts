import { afterEach, expect, test, vi } from "vitest";
import type { Item } from "../agent/model/port.ts";
import { Api } from "./api.ts";
import { FakeRuntime } from "./fake-runtime.ts";
import { describe as summarize, Watcher } from "./watch.ts";

const from = (sender: string, text: string): Item => ({ type: "message", role: "user", from: sender, text });
const owner = (text: string): Item => from("owner", text);
const assistant = (text: string): Item => ({ type: "message", role: "assistant", text });
const call = (id: string, name: string, input: any = {}): Item => ({ type: "tool_call", id, name, input });
const result = (callId: string, output: string): Item => ({ type: "tool_result", callId, output });

let runtime: FakeRuntime;
let watcher: Watcher | undefined;
afterEach(async () => {
  watcher?.close();
  watcher = undefined;
  await runtime?.close();
});

async function watch(root?: string) {
  const api = new Api(`http://127.0.0.1:${runtime.port}`, runtime.token);
  watcher = new Watcher({ api, root, pollMs: 20, retryMs: 10 });
  await watcher.start();
  return watcher;
}

async function serve() {
  runtime = new FakeRuntime();
  await runtime.listen();
}

test("an agent's latest action comes from its history, passing over tool results and the runtime's messages", async () => {
  await serve();
  const home = runtime.add({ name: "home" });
  const notes = runtime.add({ name: "notes" });
  runtime.save(home.id, [from("owner", "run the tests"), call("c1", "run_command", { command: "npm test" }), result("c1", "ok")]);
  runtime.save(notes.id, [from("owner", "hi"), assistant("hello"), from("runtime", "Still working: abc.")]);
  const w = await watch();
  await vi.waitFor(() => expect(w.get(home.id)?.latest).toEqual({ kind: "call", name: "run_command", text: "npm test", seq: 2 }));
  await vi.waitFor(() => expect(w.get(notes.id)?.latest).toEqual({ kind: "text", text: "hello", seq: 2 }));
  // Each stream opened after the page it read.
  expect(runtime.opened.sort()).toEqual(["3", "3"]);
});

test("the roots are listed by name, and a root without a name is left out", async () => {
  await serve();
  runtime.add({ name: "notes" });
  runtime.add({ name: "home" });
  runtime.add({ name: null });
  const w = await watch();
  expect(w.roots().map((r) => r.name)).toEqual(["home", "notes"]);
});

test("one root's watch holds that root and the agents under it, and no other", async () => {
  await serve();
  const home = runtime.add({ name: "home" });
  const sub = runtime.add({ parent: home.id });
  const deeper = runtime.add({ parent: sub.id });
  const notes = runtime.add({ name: "notes" });
  runtime.add({ parent: notes.id });
  const w = await watch(home.id);
  expect(w.roots().map((r) => r.id)).toEqual([home.id]);
  expect(w.children(home.id).map((a) => a.id)).toEqual([sub.id]);
  expect(w.children(sub.id).map((a) => a.id)).toEqual([deeper.id]);
  expect(w.get(notes.id)).toBeUndefined();
});

test("a sub-agent appears within a poll, and once stopped is neither streamed nor shown working", async () => {
  await serve();
  const home = runtime.add({ name: "home" });
  const w = await watch();
  const sub = runtime.add({ parent: home.id });
  runtime.working.add(sub.id);
  await vi.waitFor(() => expect(w.get(sub.id)).toMatchObject({ state: "running", working: true }));
  await vi.waitFor(() => expect(runtime.streams(sub.id)).toBe(1));
  runtime.agents.get(sub.id)!.state = "stopped";
  await vi.waitFor(() => expect(w.get(sub.id)).toMatchObject({ state: "stopped", working: false }));
  await vi.waitFor(() => expect(runtime.streams(sub.id)).toBe(0));
  runtime.agents.delete(sub.id);
  await vi.waitFor(() => expect(w.get(sub.id)).toBeUndefined());
});

test("a stream that's cut is reopened after its last position, so no item comes twice", async () => {
  await serve();
  const home = runtime.add({ name: "home" });
  runtime.save(home.id, [from("owner", "hi")]);
  const seen: string[] = [];
  const api = new Api(`http://127.0.0.1:${runtime.port}`, runtime.token);
  watcher = new Watcher({
    api,
    pollMs: 20,
    retryMs: 10,
    onChange: () => {
      const latest = watcher?.get(home.id)?.latest;
      if (latest?.kind === "text" && seen.at(-1) !== latest.text) seen.push(latest.text);
    },
  });
  await watcher.start();
  await vi.waitFor(() => expect(runtime.streams(home.id)).toBe(1));
  runtime.save(home.id, [assistant("one")]);
  await vi.waitFor(() => expect(seen).toEqual(["one"]));
  runtime.cut(home.id);
  await vi.waitFor(() => expect(runtime.opened).toEqual(["1", "2"]));
  await vi.waitFor(() => expect(runtime.streams(home.id)).toBe(1));
  runtime.save(home.id, [assistant("two")]);
  await vi.waitFor(() => expect(seen).toEqual(["one", "two"]));
});

test("a stopped agent's conversation isn't read and it gets no stream", async () => {
  await serve();
  const archive = runtime.add({ name: "archive", state: "stopped" });
  runtime.save(archive.id, [from("owner", "hi"), assistant("hello")]);
  const w = await watch();
  await new Promise((resolve) => setTimeout(resolve, 60));
  expect(w.get(archive.id)).toMatchObject({ state: "stopped", working: false, latest: undefined });
  expect(runtime.requests.filter((r) => r.includes(archive.id))).toEqual([]);
});

test("a working agent's start is the time it says it has been working for, before now", async () => {
  await serve();
  const home = runtime.add({ name: "home" });
  runtime.working.add(home.id);
  runtime.since.set(home.id, Date.now() - 30_000);
  const w = await watch();
  await vi.waitFor(() => expect(w.get(home.id)?.working).toBe(true));
  expect(Date.now() - w.get(home.id)!.since!).toBeGreaterThanOrEqual(30_000);
  expect(Date.now() - w.get(home.id)!.since!).toBeLessThan(32_000);
  runtime.working.delete(home.id);
  runtime.save(home.id, [assistant("done")]);
  await vi.waitFor(() => expect(w.get(home.id)).toMatchObject({ working: false, since: undefined }));
});

test("an error is the latest action, marked when it's a root's notice that it gave up", async () => {
  await serve();
  const home = runtime.add({ name: "home" });
  const w = await watch();
  await vi.waitFor(() => expect(runtime.streams(home.id)).toBe(1));
  runtime.error(home.id, "the model's provider answered 529 Overloaded.");
  await vi.waitFor(() => expect(w.get(home.id)?.latest).toEqual({ kind: "error", text: "the model's provider answered 529 Overloaded.", gaveUp: false }));
  runtime.error(home.id, "My model is failing, so I've stopped working.", { gaveUp: true });
  await vi.waitFor(() => expect(w.get(home.id)?.latest).toMatchObject({ kind: "error", gaveUp: true }));
});

test("a sender shows as you for the owner, @<name> for a root, the parent for an empty sender, and a job or sub-agent by its ID", async () => {
  await serve();
  const home = runtime.add({ name: "home" });
  const sub = runtime.add({ parent: home.id });
  const w = await watch();
  await vi.waitFor(() => expect(runtime.streams(sub.id)).toBe(1));
  const latest = async (id: string, sender: string) => {
    runtime.save(id, [from(sender, "x")]);
    await vi.waitFor(() => expect(w.get(id)?.latest).toMatchObject({ kind: "in", text: "x" }));
    const action = w.get(id)!.latest as { from: string };
    runtime.save(id, [assistant("-")]);
    await vi.waitFor(() => expect(w.get(id)?.latest).toMatchObject({ kind: "text" }));
    return action.from;
  };
  expect(await latest(home.id, "owner")).toBe("you");
  expect(await latest(sub.id, home.id)).toBe("@home");
  expect(await latest(sub.id, "")).toBe("@home");
  expect(await latest(home.id, sub.id)).toBe(sub.id);
  expect(await latest(home.id, "job-3f2a")).toBe("job-3f2a");
});

test("a named sub-agent shows by its name, plain, and a sender the tree no longer holds by the name its message carries", async () => {
  await serve();
  const home = runtime.add({ name: "home" });
  const sub = runtime.add({ parent: home.id, name: "Release 2.3", model: "openai/gpt-6.2-sol" });
  const w = await watch();
  await vi.waitFor(() => expect(runtime.streams(home.id)).toBe(1));
  expect(w.get(sub.id)).toMatchObject({ name: "Release 2.3", model: "openai/gpt-6.2-sol" });
  runtime.save(home.id, [{ type: "message", role: "user", from: sub.id, fromName: "Release 2.3", text: "done" }]);
  await vi.waitFor(() => expect(w.get(home.id)?.latest).toEqual({ kind: "in", from: "Release 2.3", text: "done", seq: 1 }));
  runtime.save(home.id, [{ type: "message", role: "user", from: "c0c0c0c0c0c0", fromName: "Gone", text: "bye" }]);
  await vi.waitFor(() => expect(w.get(home.id)?.latest).toEqual({ kind: "in", from: "Gone", text: "bye", seq: 2 }));
});

test("a tool call's input is put in a few words by tool", () => {
  expect(summarize("spawn_agent", { grant: { spawn: true, workspace: true } })).toBe("workspace, spawn");
  expect(summarize("spawn_agent", { grant: { spawn: true, workspace: true, internet: true } })).toBe("workspace, internet, spawn");
  expect(summarize("spawn_agent", { grant: { workspace: true, internet: true } })).toBe("workspace, internet");
  expect(summarize("spawn_agent", { grant: { spawn: false } })).toBe("");
  expect(summarize("spawn_agent", { name: "Writer", task: "Write a haiku.", grant: { spawn: false } })).toBe("Write a haiku.");
  expect(summarize("spawn_agent", { name: "Tester", task: "Run npm test.", grant: { spawn: false, workspace: true } })).toBe("workspace: Run npm test.");
  expect(summarize("message_sub_agent", { to: "6581f5a12f0d", text: "time formatDate" })).toBe("6581f5a12f0d time formatDate");
  expect(summarize("run_command", { command: "npm test", timeout: 30 })).toBe("npm test");
  expect(summarize("read_file", { path: "README.md" })).toBe("README.md");
  expect(summarize("edit_file", { path: "src/a.ts", old_string: "a", new_string: "b" })).toBe("src/a.ts");
  expect(summarize("write_file", { path: "b.md", content: "long text" })).toBe("b.md");
  expect(summarize("wait", {})).toBe("");
  expect(summarize("stop_command", { job: "job-1" })).toBe("job-1");
  // An input that isn't as the tool says falls back to its values.
  expect(summarize("run_command", { cmd: "ls" })).toBe("ls");
});

// A watch that keeps each root's thread, as the full-screen view's does.
async function threads() {
  const api = new Api(`http://127.0.0.1:${runtime.port}`, runtime.token);
  watcher = new Watcher({ api, threads: true, pollMs: 20, retryMs: 10 });
  await watcher.start();
  return watcher;
}

const texts = (w: Watcher, id: string) => w.get(id)!.thread!.entries().map((e) => e.text);

test("kept threads: a running root's first read is 200 items, giving its latest action and its thread, and a sub-agent's is 50", async () => {
  await serve();
  const home = runtime.add({ name: "home" });
  const sub = runtime.add({ parent: home.id });
  runtime.save(home.id, [owner("hi"), assistant("Hello.")]);
  runtime.save(sub.id, [from(home.id, "go")]);
  const w = await threads();
  await vi.waitFor(() => expect(texts(w, home.id)).toEqual(["hi", "Hello."]));
  expect(w.get(home.id)!.latest).toEqual({ kind: "text", text: "Hello.", seq: 2 });
  expect(w.get(sub.id)!.thread).toBeUndefined();
  await vi.waitFor(() => expect(runtime.reads).toHaveLength(2));
  expect(runtime.reads.sort((a, b) => (a.id === home.id ? -1 : b.id === home.id ? 1 : 0))).toEqual([
    { id: home.id, query: "limit=200" },
    { id: sub.id, query: "limit=50" },
  ]);
  await vi.waitFor(() => expect(runtime.opened.sort()).toEqual(["1", "2"]));
  runtime.save(home.id, [owner("more")]);
  runtime.save(home.id, [assistant("Sure.")]);
  await vi.waitFor(() => expect(texts(w, home.id)).toEqual(["hi", "Hello.", "more", "Sure."]));
});

test("a watch that keeps no threads reads 50 items of a root, as before", async () => {
  await serve();
  const home = runtime.add({ name: "home" });
  const w = await watch();
  await vi.waitFor(() => expect(runtime.reads).toEqual([{ id: home.id, query: "limit=50" }]));
  expect(w.get(home.id)!.thread).toBeUndefined();
});

test("earlier pages are read when asked, one at a time for each root, back to the start", async () => {
  await serve();
  const home = runtime.add({ name: "home" });
  const steps: Item[] = [];
  for (let i = 0; i < 250; i++) steps.push(owner(`m${i}`), assistant(`r${i}`));
  runtime.save(home.id, steps);
  const w = await threads();
  await vi.waitFor(() => expect(w.get(home.id)!.thread!.read).toBe(true));
  const thread = w.get(home.id)!.thread!;
  expect(thread.first).toBe(301);
  w.earlier(home.id);
  w.earlier(home.id);
  await vi.waitFor(() => expect(thread.first).toBe(101));
  expect(runtime.reads.filter((r) => r.id === home.id).map((r) => r.query)).toEqual(["limit=200", "before=301&limit=200"]);
  w.earlier(home.id);
  await vi.waitFor(() => expect(thread.start).toBe(true));
  expect(texts(w, home.id)).toHaveLength(500);
  expect(texts(w, home.id)[0]).toBe("m0");
  w.earlier(home.id);
  await new Promise((resolve) => setTimeout(resolve, 30));
  expect(runtime.reads.filter((r) => r.id === home.id)).toHaveLength(3);
});

test("a stopped root's thread is read once when asked, and it isn't streamed", async () => {
  await serve();
  const archive = runtime.add({ name: "archive", state: "stopped" });
  runtime.save(archive.id, [owner("hi"), assistant("Hello.")]);
  const w = await threads();
  await new Promise((resolve) => setTimeout(resolve, 40));
  expect(runtime.reads).toEqual([]);
  w.read(archive.id);
  w.read(archive.id);
  await vi.waitFor(() => expect(texts(w, archive.id)).toEqual(["hi", "Hello."]));
  w.read(archive.id);
  await new Promise((resolve) => setTimeout(resolve, 40));
  expect(runtime.reads).toEqual([{ id: archive.id, query: "limit=200" }]);
  expect(runtime.streams(archive.id)).toBe(0);
  expect(w.get(archive.id)!.state).toBe("stopped");
});

test("a root that stops keeps its thread, and one that starts again streams after it with no read", async () => {
  await serve();
  const home = runtime.add({ name: "home" });
  runtime.save(home.id, [owner("hi"), assistant("Hello.")]);
  const w = await threads();
  await vi.waitFor(() => expect(runtime.streams(home.id)).toBe(1));
  runtime.agents.get(home.id)!.state = "stopped";
  runtime.cut(home.id);
  await vi.waitFor(() => expect(w.get(home.id)!.state).toBe("stopped"));
  expect(texts(w, home.id)).toEqual(["hi", "Hello."]);
  runtime.agents.get(home.id)!.state = "running";
  await vi.waitFor(() => expect(runtime.streams(home.id)).toBe(1));
  expect(runtime.opened).toEqual(["2", "2"]);
  expect(runtime.reads).toHaveLength(1);
  runtime.save(home.id, [owner("again")]);
  await vi.waitFor(() => expect(texts(w, home.id)).toEqual(["hi", "Hello.", "again"]));
});

test("a root's notice that it gave up is kept once in its thread across a reopened stream, and has no position as an action", async () => {
  await serve();
  const home = runtime.add({ name: "home" });
  runtime.save(home.id, [owner("go")]);
  runtime.gaveUp.set(home.id, "My model is failing, so I've stopped working.");
  const w = await threads();
  await vi.waitFor(() => expect(texts(w, home.id)).toEqual(["go", "My model is failing, so I've stopped working."]));
  expect(w.get(home.id)!.latest).toEqual({ kind: "error", text: "My model is failing, so I've stopped working.", gaveUp: true });
  runtime.cut(home.id);
  await vi.waitFor(() => expect(runtime.opened).toHaveLength(2));
  await vi.waitFor(() => expect(runtime.streams(home.id)).toBe(1));
  await new Promise((resolve) => setTimeout(resolve, 30));
  expect(w.get(home.id)!.thread!.entries().map((e) => e.kind)).toEqual(["owner", "gaveUp"]);
});
