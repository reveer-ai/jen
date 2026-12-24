import { expect, test } from "vitest";
import type { Item } from "../agent/model/port.ts";
import { Thread } from "./thread.ts";

const owner = (text: string): Item => ({ type: "message", role: "user", from: "owner", text });
const from = (sender: string, text: string): Item => ({ type: "message", role: "user", from: sender, text });
const assistant = (text: string): Item => ({ type: "message", role: "assistant", text });
const call = (id: string, name = "run_command"): Item => ({ type: "tool_call", id, name, input: {} });
const result = (callId: string, output = "ok"): Item => ({ type: "tool_result", callId, output });

// Items with their positions, from 1.
const numbered = (items: Item[], from = 1) => items.map((item, i) => ({ seq: from + i, item }));

// A thread whose latest page is all of items, the conversation's start.
function read(items: Item[]): Thread {
  const thread = new Thread();
  thread.latest(numbered(items), 200);
  return thread;
}

// A thread that reads items backwards in pages of size, as the watcher does.
function paged(items: Item[], size: number): Thread {
  const all = numbered(items);
  const page = (before: number) => all.filter((x) => x.seq < before).slice(-size);
  const thread = new Thread();
  thread.latest(page(Infinity), size);
  while (!thread.start) thread.earlier(page(thread.first!), size);
  return thread;
}

test("the owner's messages and the root's replies, and nothing else", () => {
  const thread = read([
    owner("Why did the build break?"),
    call("c1"),
    result("c1", "a whole file"),
    from("ab12cd34ef56", "formatDate moved"),
    assistant("It moved."),
    from("runtime", "Still working: abc."),
    owner('Asked from your UI, version 2:\n{"a":1}'),
    assistant("Done."),
  ]);
  expect(thread.entries()).toEqual([
    { kind: "owner", text: "Why did the build break?", seq: 1 },
    { kind: "reply", text: "It moved.", seq: 5 },
    { kind: "owner", text: 'Asked from your UI, version 2:\n{"a":1}', seq: 7 },
    { kind: "reply", text: "Done.", seq: 8 },
  ]);
});

test("text in a response that also calls a tool reaches no one, and is left out", () => {
  const thread = read([owner("fix it"), assistant("Let me look."), call("c1"), result("c1"), assistant("Fixed.")]);
  expect(thread.entries().map((e) => e.text)).toEqual(["fix it", "Fixed."]);
});

test("a reply arriving on the stream shows once it's whole", () => {
  const thread = read([owner("hi")]);
  thread.item(2, assistant("Hel"));
  thread.item(3, assistant("lo."));
  expect(thread.entries()).toEqual([{ kind: "owner", text: "hi", seq: 1 }]);
  thread.synced(3, false);
  expect(thread.entries().at(-1)).toEqual({ kind: "reply", text: "Hello.", seq: 3 });
  // An item at or before the last position read is one already read.
  thread.item(3, assistant("lo."));
  expect(thread.entries()).toHaveLength(2);
});

test("a reply with no text shows only after the owner's message", () => {
  const thread = read([owner("stop that"), call("c1"), result("c1"), assistant(""), from("ab12cd34ef56", "done"), assistant("")]);
  expect(thread.entries()).toEqual([
    { kind: "owner", text: "stop that", seq: 1 },
    { kind: "reply", text: "", seq: 4 },
  ]);
});

test("a reply with no text at the start of what's read waits until the entry before it is read", () => {
  const items = [owner("stop that"), call("c1"), result("c1"), assistant(""), from("ab12cd34ef56", "done"), assistant("")];
  const thread = new Thread();
  thread.latest(numbered(items.slice(2), 3), 4);
  expect(thread.entries()).toEqual([]);
  thread.earlier(numbered(items.slice(0, 2)), 4);
  expect(thread.start).toBe(true);
  expect(thread.entries()).toEqual([
    { kind: "owner", text: "stop that", seq: 1 },
    { kind: "reply", text: "", seq: 4 },
  ]);
});

test("a leading run of the root's items waits for the page before it, which may show it called a tool", () => {
  const items = [owner("go"), assistant("Looking."), call("c1"), assistant("Not a reply.")];
  const thread = new Thread();
  // The page starts partway through the response: its text alone would read
  // as a reply.
  thread.latest(numbered(items.slice(3), 4), 1);
  expect(thread.start).toBe(false);
  expect(thread.entries()).toEqual([]);
  thread.earlier(numbered(items.slice(0, 3)), 3);
  expect(thread.start).toBe(false);
  expect(thread.entries()).toEqual([{ kind: "owner", text: "go", seq: 1 }]);
  thread.earlier([], 3);
  expect(thread.start).toBe(true);
  expect(thread.entries()).toEqual([{ kind: "owner", text: "go", seq: 1 }]);
});

test("the start is reached on a page shorter than asked", () => {
  const thread = new Thread();
  thread.latest(numbered([assistant("Hello, I'm ready.")]), 200);
  expect(thread.start).toBe(true);
  // At the start, a leading run is a whole response.
  expect(thread.entries()).toEqual([{ kind: "reply", text: "Hello, I'm ready.", seq: 1 }]);
  const full = new Thread();
  full.latest(numbered([owner("a"), assistant("b")]), 2);
  expect(full.start).toBe(false);
  expect(full.first).toBe(1);
  expect(full.last).toBe(2);
});

test("the same entries from one read as from the same items in several pages", () => {
  const items = [
    owner("one"),
    assistant("Reading."),
    call("c1"),
    result("c1"),
    assistant("First "),
    assistant("reply."),
    owner("two"),
    call("c2"),
    result("c2"),
    assistant(""),
    from("ab12cd34ef56", "done"),
    assistant(""),
    owner("three"),
    assistant("Third reply."),
  ];
  const whole = read(items).entries();
  expect(whole.map((e) => e.text)).toEqual(["one", "First reply.", "two", "", "three", "Third reply."]);
  for (const size of [1, 2, 3, 4, 5, 7]) expect(paged(items, size).entries()).toEqual(whole);
});

test("a notice that the root gave up is kept once across a reopened stream, and anew after the root's next words", () => {
  const thread = read([owner("go")]);
  thread.gaveUp("My model is failing, so I've stopped working.");
  // The stream is reopened, and the notice comes again.
  thread.synced(1, false);
  thread.gaveUp("My model is failing, so I've stopped working.");
  expect(thread.entries()).toEqual([
    { kind: "owner", text: "go", seq: 1 },
    { kind: "gaveUp", text: "My model is failing, so I've stopped working." },
  ]);
  thread.item(2, owner("try again"));
  thread.item(3, assistant("Back."));
  thread.synced(3, false);
  thread.gaveUp("My model is failing, so I've stopped working.");
  expect(thread.entries().map((e) => e.kind)).toEqual(["owner", "gaveUp", "owner", "reply", "gaveUp"]);
});

test("the last reply is marked while the root says it's working, until it stops", () => {
  const thread = read([owner("go"), assistant("Started the release.")]);
  thread.synced(2, true);
  expect(thread.entries().at(-1)).toEqual({ kind: "reply", text: "Started the release.", seq: 2, working: true });
  thread.item(3, from("ab12cd34ef56", "done"));
  expect(thread.entries().at(-1)).toMatchObject({ working: true });
  thread.stopped();
  expect(thread.entries().at(-1)).toEqual({ kind: "reply", text: "Started the release.", seq: 2 });
  thread.synced(3, true);
  thread.item(4, owner("and?"));
  expect(thread.entries().at(-1)).toEqual({ kind: "owner", text: "and?", seq: 4 });
});

test("a message sent from the view shows once accepted, until the saved one arrives after the post is answered", () => {
  const thread = read([owner("push it"), assistant("Pushed.")]);
  const sent = thread.send("push it");
  expect(thread.entries()).toHaveLength(2);
  thread.accept(sent);
  expect(thread.entries().at(-1)).toEqual({ kind: "owner", text: "push it", pending: true });
  // An earlier message with the same text isn't it.
  thread.item(3, owner("push it"));
  expect(thread.entries().slice(2)).toEqual([{ kind: "owner", text: "push it", seq: 3 }]);
});

test("a message sent from the view that arrives before the post is answered never shows twice", () => {
  const thread = read([owner("a")]);
  const sent = thread.send("b");
  thread.item(2, owner("b"));
  thread.accept(sent);
  expect(thread.entries()).toEqual([
    { kind: "owner", text: "a", seq: 1 },
    { kind: "owner", text: "b", seq: 2 },
  ]);
});

test("a message the runtime refuses doesn't show", () => {
  const thread = read([owner("a")]);
  const sent = thread.send("b");
  thread.refuse(sent);
  thread.accept(sent);
  expect(thread.entries()).toEqual([{ kind: "owner", text: "a", seq: 1 }]);
});

test("the pending message is the newest entry, after a reply, which isn't marked then", () => {
  const thread = read([owner("a"), assistant("A.")]);
  thread.synced(2, true);
  const sent = thread.send("b");
  thread.accept(sent);
  expect(thread.entries()).toEqual([
    { kind: "owner", text: "a", seq: 1 },
    { kind: "reply", text: "A.", seq: 2 },
    { kind: "owner", text: "b", pending: true },
  ]);
});

test("a message sent to a root with no thread yet is the last such message in its first read, or the first after it", () => {
  const before = new Thread();
  before.accept(before.send("continue"));
  expect(before.entries()).toEqual([{ kind: "owner", text: "continue", pending: true }]);
  before.latest(numbered([owner("continue"), assistant("Done."), owner("continue")]), 200);
  expect(before.entries()).toEqual([
    { kind: "owner", text: "continue", seq: 1 },
    { kind: "reply", text: "Done.", seq: 2 },
    { kind: "owner", text: "continue", seq: 3 },
  ]);

  const after = new Thread();
  after.accept(after.send("continue"));
  after.latest(numbered([owner("go on"), assistant("Done.")]), 200);
  expect(after.entries().at(-1)).toEqual({ kind: "owner", text: "continue", pending: true });
  after.item(3, owner("continue"));
  expect(after.entries().at(-1)).toEqual({ kind: "owner", text: "continue", seq: 3 });
  expect(after.entries()).toHaveLength(3);
});
