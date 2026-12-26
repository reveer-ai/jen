import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import type { Item } from "./model/port.ts";
import { openStore, type Owed } from "./store.ts";

const user = (text: string, from = "owner"): Item => ({ type: "message", role: "user", from, text });
const assistant = (text: string): Item => ({ type: "message", role: "assistant", text });
// The snapshot a delivery saves, empty with nothing outstanding.
const status = (owed: Owed[]) => owed.length === 0 ? "" : `outstanding: ${owed.map((o) => (o.label === undefined ? o.id : `${o.id} (${o.label})`)).join(", ")}`;

let dir: string;
let path: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "jen-store-"));
  path = join(dir, "agent.db");
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe("a new store starts empty", () => {
  test("first open loads no items and has an empty inbox", () => {
    const store = openStore(path);
    expect(store.load()).toEqual([]);
    expect(store.inbox()).toEqual([]);
    store.close();
  });
});

describe("a loaded conversation holds every saved item in order", () => {
  test("reload after reopening returns both turns in order", () => {
    const first = [user("hello"), assistant("hi")];
    const second = [user("how are you?"), assistant("fine")];
    const store = openStore(path);
    for (const item of [...first, ...second]) store.save([item]);
    store.close();

    const reopened = openStore(path);
    expect(reopened.load()).toEqual([...first, ...second]);
    reopened.close();
  });

  test("every item type survives", () => {
    const items: Item[] = [
      user("look up a", "a1b2c3d4e5f6"),
      { type: "tool_call", id: "c1", name: "lookup", input: { key: "a", options: { depth: 2, tags: ["x", null, true] } } },
      { type: "tool_result", callId: "c1", output: "42" },
      assistant("a is 42"),
    ];
    const store = openStore(path);
    store.save(items.slice(0, 1));
    store.save(items.slice(1, 2));
    store.save(items.slice(2, 3));
    store.save(items.slice(3));
    store.close();

    const reopened = openStore(path);
    expect(reopened.load()).toEqual(items);
    reopened.close();
  });
});

describe("each step is saved on its own", () => {
  test("a saved response is in the store as soon as the save returns", () => {
    const store = openStore(path);
    const response = [assistant("checking"), { type: "tool_call", id: "c1", name: "lookup", input: {} } satisfies Item];
    store.save(response);
    // A second connection sees it, as a new process would.
    const other = openStore(path);
    expect(other.load()).toEqual(response);
    other.close();
    store.close();
  });

  test("a failure while saving a step keeps only the earlier steps", () => {
    const first = [user("hello"), assistant("hi")];
    const store = openStore(path);
    store.save(first);
    // The second item can't be serialized, so saving fails after the first was written.
    const broken = { type: "tool_call", id: "c1", name: "lookup", input: { n: 1n } } as unknown as Item;
    expect(() => store.save([assistant("checking"), broken])).toThrow();
    expect(store.load()).toEqual(first);
    store.close();

    const reopened = openStore(path);
    expect(reopened.load()).toEqual(first);
    reopened.close();
  });
});

describe("the inbox holds messages until they're delivered", () => {
  test("the inbox survives reopening, with each sender", () => {
    const store = openStore(path);
    store.accept({ from: "owner", text: "hello" });
    store.accept({ from: "a1b2c3d4e5f6", text: "stop" });
    store.close();

    const reopened = openStore(path);
    expect(reopened.inbox()).toEqual([
      { from: "owner", text: "hello" },
      { from: "a1b2c3d4e5f6", text: "stop" },
    ]);
    expect(reopened.load()).toEqual([]);
    reopened.close();
  });

  test("delivery moves every message into the conversation in arrival order", () => {
    const store = openStore(path);
    store.save([user("earlier"), assistant("ok")]);
    store.accept({ from: "owner", text: "one" });
    store.accept({ from: "runtime", text: "two" });
    expect(store.deliver(undefined, status)).toBe(2);
    expect(store.inbox()).toEqual([]);
    expect(store.load()).toEqual([user("earlier"), assistant("ok"), user("one"), user("two", "runtime")]);
    expect(store.deliver(undefined, status)).toBe(0);
    store.close();
  });

  test("a delivery that fails leaves every message in the inbox and none in the conversation", () => {
    const store = openStore(path);
    store.accept({ from: "owner", text: "one" });
    store.accept({ from: "owner", text: "two" });
    // A second connection holds the write lock, so the delivery can't write.
    const lock = new DatabaseSync(path);
    lock.exec("BEGIN IMMEDIATE");
    expect(() => store.deliver(undefined, status)).toThrow();
    lock.exec("ROLLBACK");
    lock.close();
    expect(store.inbox()).toHaveLength(2);
    expect(store.load()).toEqual([]);
    store.close();
  });
});

describe("delivery takes empty messages only with a non-empty one", () => {
  test("an empty message is delivered with a message with text, in arrival order", () => {
    const store = openStore(path);
    store.accept({ from: "a1", text: "" });
    store.accept({ from: "owner", text: "one" });
    expect(store.deliver(undefined, status)).toBe(2);
    expect(store.load()).toEqual([user("", "a1"), user("one")]);
    expect(store.inbox()).toEqual([]);
    store.close();
  });

  test("an empty message alone stays in the inbox until dropped", () => {
    const store = openStore(path);
    store.owe("a2");
    store.accept({ from: "a1", text: "" });
    expect(store.deliver(undefined, status)).toBe(0);
    expect(store.load()).toEqual([]);
    expect(store.inbox()).toEqual([{ from: "a1", text: "" }]);
    expect(store.dropEmpty()).toBe(false);
    expect(store.inbox()).toEqual([]);
    store.close();
  });

  test("dropping the empty message that ends the last of the work tells a parent told it was working, once", () => {
    const store = openStore(path);
    store.owe("a2");
    store.endTurn([assistant("Drafting.")], "Drafting.");
    store.accept({ from: "a2", text: "" });
    expect(store.dropEmpty()).toBe(true);
    expect(store.outbox().map(({ text, working }) => ({ text, working }))).toEqual([
      { text: "Drafting.", working: true },
      { text: "", working: undefined },
    ]);
    expect(store.dropEmpty()).toBe(false);
    store.close();
  });
});

describe("a delivery ends with what's outstanding", () => {
  test("with a job and a sub-agent outstanding, the status follows the messages, in the same transaction", () => {
    const store = openStore(path);
    store.owe("a2");
    const job = store.startJob("npm test");
    store.accept({ from: "owner", text: "what are you running?" });
    expect(store.deliver(undefined, status)).toBe(2);
    expect(store.load()).toEqual([user("what are you running?"), user(`outstanding: a2, ${job} (npm test)`, "runtime")]);
    store.close();
  });

  test("with nothing outstanding, no status is saved", () => {
    const store = openStore(path);
    store.accept({ from: "owner", text: "hello" });
    expect(store.deliver(undefined, status)).toBe(1);
    expect(store.load()).toEqual([user("hello")]);
    store.close();
  });

  test("the message that clears the last row leaves no status", () => {
    const store = openStore(path);
    const job = store.startJob("npm test");
    store.accept({ from: job, text: "`npm test` exited with code 0." });
    store.deliver(undefined, status);
    expect(store.load()).toEqual([user("`npm test` exited with code 0.", job)]);
    store.close();
  });
});

describe("a wait is answered, and the inbox delivered after it", () => {
  test("the result comes first, then every message, empty ones too, then the status while anything is outstanding", () => {
    const store = openStore(path);
    store.owe("a1");
    store.owe("a2");
    store.owe("a3");
    store.save([{ type: "tool_call", id: "w1", name: "wait", input: {} }]);
    store.accept({ from: "a1", text: "first" });
    store.accept({ from: "a2", text: "" });
    store.answerWait(
      "w1",
      undefined,
      (messages, owed) => `${messages.map((m) => m.from).join(",")} / ${owed.map((o) => o.id).join(",")}`,
      (owed) => `still: ${owed.map((o) => o.id).join(",")}`,
    );
    expect(store.load()).toEqual([
      { type: "tool_call", id: "w1", name: "wait", input: {} },
      { type: "tool_result", callId: "w1", output: "a1,a2 / a3" },
      { type: "message", role: "user", from: "a1", text: "first" },
      { type: "message", role: "user", from: "a2", text: "" },
      { type: "message", role: "user", from: "runtime", text: "still: a3" },
    ]);
    expect(store.inbox()).toEqual([]);
    store.close();
  });

  test("no empty status follows the messages", () => {
    const store = openStore(path);
    store.owe("a1");
    store.save([{ type: "tool_call", id: "w1", name: "wait", input: {} }]);
    store.accept({ from: "a1", text: "done" });
    store.answerWait("w1", undefined, () => "all", status);
    expect(store.load().slice(1)).toEqual([
      { type: "tool_result", callId: "w1", output: "all" },
      { type: "message", role: "user", from: "a1", text: "done" },
    ]);
    store.close();
  });

  test("a failure while answering leaves the inbox and gives the call no result", () => {
    const store = openStore(path);
    store.save([{ type: "tool_call", id: "w1", name: "wait", input: {} }]);
    store.accept({ from: "a1", text: "first" });
    expect(() =>
      store.answerWait(
        "w1",
        undefined,
        () => {
          throw new Error("render failed");
        },
        status,
      ),
    ).toThrow("render failed");
    expect(store.inbox()).toHaveLength(1);
    expect(store.load()).toHaveLength(1);
    store.close();
  });
});

describe("the store records whether a reply to the parent is owed", () => {
  test("a delivered message from the parent owes a reply, across reopening", () => {
    const store = openStore(path);
    store.accept({ from: "runtime", text: "a notice" });
    store.deliver("p1", status);
    expect(store.replyOwed()).toBe(false);
    store.accept({ from: "p1", text: "write a haiku" });
    store.deliver("p1", status);
    store.close();
    const reopened = openStore(path);
    expect(reopened.replyOwed()).toBe(true);
    reopened.close();
  });

  test("a message from the parent in a wait result owes a reply", () => {
    const store = openStore(path);
    store.save([{ type: "tool_call", id: "w1", name: "wait", input: {} }]);
    store.accept({ from: "p1", text: "stop and report" });
    store.answerWait("w1", "p1", () => "x", status);
    expect(store.replyOwed()).toBe(true);
    store.close();
  });

  test("ending the turn clears it, with work outstanding or not", () => {
    const store = openStore(path);
    store.accept({ from: "p1", text: "thanks" });
    store.deliver("p1", status);
    store.endTurn([assistant("")], "");
    expect(store.replyOwed()).toBe(false);
    store.accept({ from: "p1", text: "run the tests" });
    store.deliver("p1", status);
    store.startJob("npm test");
    store.endTurn([assistant("Running the tests.")], "Running the tests.");
    expect(store.replyOwed()).toBe(false);
    store.close();
  });
});

describe("the outbox holds replies until the parent has them", () => {
  test("a reply is saved with its response, and survives reopening in order", () => {
    const store = openStore(path);
    store.endTurn([assistant("done")], "done");
    store.queue("second");
    expect(store.load()).toEqual([assistant("done")]);
    store.close();
    const reopened = openStore(path);
    expect(reopened.outbox().map((o) => o.text)).toEqual(["done", "second"]);
    reopened.sent(reopened.outbox()[0]!.seq);
    expect(reopened.outbox().map((o) => o.text)).toEqual(["second"]);
    reopened.close();
  });

  test("an empty reply goes in only when a reply is owed", () => {
    const store = openStore(path);
    store.endTurn([assistant("")], "");
    expect(store.outbox()).toEqual([]);
    store.accept({ from: "p1", text: "thanks" });
    store.deliver("p1", status);
    store.endTurn([assistant("")], "");
    expect(store.outbox().map((o) => o.text)).toEqual([""]);
    store.close();
  });

  test("a root gives no reply, and ending the turn drops empty messages", () => {
    const store = openStore(path);
    store.accept({ from: "a1", text: "" });
    store.endTurn([assistant("Canberra")]);
    expect(store.outbox()).toEqual([]);
    expect(store.inbox()).toEqual([]);
    store.close();
  });
});

describe("every turn's final text is a reply, with work outstanding or not", () => {
  test("a turn that ends while a job runs replies, and the one after the job's message replies again", () => {
    const store = openStore(path);
    const job = store.startJob("npm test");
    store.endTurn([assistant("Running the tests.")], "Running the tests.");
    expect(store.outbox().map((o) => o.text)).toEqual(["Running the tests."]);
    store.accept({ from: job, text: "`npm test` exited with code 0." });
    store.deliver(undefined, status);
    store.endTurn([assistant("All tests pass.")], "All tests pass.");
    expect(store.load().at(-1)).toEqual(assistant("All tests pass."));
    expect(store.outbox().map((o) => o.text)).toEqual(["Running the tests.", "All tests pass."]);
    store.close();
  });
});

describe("a sub-agent stays outstanding until it replies that it isn't working", () => {
  test("a reply marked working keeps its sender, when delivered, shown by wait or empty; one not marked clears it", () => {
    const store = openStore(path);
    store.owe("a1");
    store.accept({ from: "a1", text: "", working: true });
    store.accept({ from: "a1", text: "391, still building", working: true });
    store.deliver(undefined, status);
    expect(store.owed()).toEqual([{ id: "a1" }]);
    store.accept({ from: "a1", text: "still going", working: true });
    store.answerWait("w1", undefined, () => "x", status);
    expect(store.owed()).toEqual([{ id: "a1" }]);
    store.accept({ from: "a1", text: "BUILD: 42" });
    store.deliver(undefined, status);
    expect(store.owed()).toEqual([]);
    store.close();
  });

  // exchange, evals/2026-12-25T0408-35473b:108: the reply had crossed the
  // message, and the parent finished without waiting for the answer to it.
  test("a reply is queued marked working while a message waits unread, and an empty one doesn't count", () => {
    const store = openStore(path);
    store.accept({ from: "p", text: "", working: true });
    store.endTurn([assistant("Ready for the ticket.")], "Ready for the ticket.");
    store.accept({ from: "p", text: "Here's the ticket." });
    store.endTurn([assistant("Still waiting for it.")], "Still waiting for it.");
    store.deliver("p", () => "");
    store.endTurn([assistant("Filed.")], "Filed.");
    expect(store.outbox().map(({ text, working }) => ({ text, working }))).toEqual([
      { text: "Ready for the ticket.", working: undefined },
      { text: "Still waiting for it.", working: true },
      { text: "Filed.", working: undefined },
    ]);
    store.close();
  });

  // nested, evals/2026-12-25T0213-1d1b04:92.
  test("a reply that waited in the inbox when its sender was asked for more doesn't end the new debt, and the next one does", () => {
    const store = openStore(path);
    store.owe("a1");
    store.accept({ from: "a1", text: "First draft." });
    store.owe("a1");
    expect(store.deliver("owner", (owed) => owed.map((o) => o.id).join())).toBe(2);
    expect(store.owed()).toEqual([{ id: "a1" }]);
    store.accept({ from: "a1", text: "Second draft." });
    expect(store.deliver("owner", status)).toBe(1);
    expect(store.owed()).toEqual([]);
    store.close();
  });

  // Each waits in the inbox without answering the message that did arrive.
  test.each([
    ["an empty reply to something earlier", { from: "a1", text: "" }],
    ["a reply that says more is coming", { from: "a1", text: "Started.", working: true }],
  ] as const)("with %s in the inbox, a message that never arrives leaves the debt for the one before it", (_what, waiting) => {
    const store = openStore(path);
    for (const message of [waiting, undefined]) {
      store.owe("a1");
      store.sentTo("a1");
      if (message) store.accept(message);
    }
    store.owe("a1");
    store.clearUnsent();
    expect(store.owed()).toEqual([{ id: "a1" }]);
    store.close();
  });

  test("a reply is queued marked working while anything is outstanding", () => {
    const store = openStore(path);
    store.startJob("npm test");
    store.endTurn([assistant("Running.")], "Running.");
    expect(store.outbox()).toEqual([{ seq: 1, text: "Running.", working: true }]);
    store.close();
  });
});

describe("the store records outstanding jobs with their commands", () => {
  test("jobs are numbered from 1, kept with their commands beside sub-agents, and a job's message clears it once delivered", () => {
    const store = openStore(path);
    store.owe("a1");
    expect(store.startJob("npm test")).toBe("job-1");
    expect(store.startJob("npm run lint")).toBe("job-2");
    expect(store.owed()).toEqual([{ id: "a1" }, { id: "job-1", label: "npm test" }, { id: "job-2", label: "npm run lint" }]);
    store.accept({ from: "job-1", text: "`npm test` exited with code 0." });
    // Accepted but not yet seen by the model: still outstanding.
    expect(store.owed()).toEqual([{ id: "a1" }, { id: "job-1", label: "npm test" }, { id: "job-2", label: "npm run lint" }]);
    store.deliver(undefined, status);
    expect(store.owed()).toEqual([{ id: "a1" }, { id: "job-2", label: "npm run lint" }]);
    store.close();
  });

  test("a message accepted but not delivered keeps its sender outstanding; an empty one clears it at once", () => {
    const store = openStore(path);
    store.owe("a1");
    store.owe("a2");
    store.save([user("go")]);
    store.accept({ from: "a1", text: "done" });
    store.accept({ from: "a2", text: "" });
    expect(store.owed()).toEqual([{ id: "a1" }]);
    store.close();
  });

  test("numbers aren't reused across a reopen", () => {
    const store = openStore(path);
    store.startJob("true");
    store.accept({ from: "job-1", text: "done" });
    store.close();
    const reopened = openStore(path);
    expect(reopened.startJob("true")).toBe("job-2");
    reopened.close();
  });

  test("a 200-character command is kept as its first 80", () => {
    const store = openStore(path);
    const command = "x".repeat(200);
    store.startJob(command);
    expect(store.owed()).toEqual([{ id: "job-1", label: command.slice(0, 80) }]);
    store.close();
  });
});

describe("a store made by an earlier jen is brought up to date", () => {
  test("an inbox with an urgent column, an owed table without labels and an outbox without working open, and take messages, jobs and replies", () => {
    const old = new DatabaseSync(path);
    old.exec(`
      CREATE TABLE inbox (seq INTEGER PRIMARY KEY, sender TEXT NOT NULL, text TEXT NOT NULL, urgent INTEGER NOT NULL);
      CREATE TABLE owed (seq INTEGER PRIMARY KEY, id TEXT NOT NULL UNIQUE);
      CREATE TABLE outbox (seq INTEGER PRIMARY KEY, text TEXT NOT NULL);
      INSERT INTO inbox (sender, text, urgent) VALUES ('owner', 'from before', 1);
      INSERT INTO owed (id) VALUES ('a1');
      INSERT INTO outbox (text) VALUES ('unsent');
    `);
    old.close();
    const store = openStore(path);
    store.accept({ from: "owner", text: "after" });
    store.accept({ from: "a1", fromName: "Writer", text: "named" });
    expect(store.inbox()).toEqual([{ from: "owner", text: "from before" }, { from: "owner", text: "after" }, { from: "a1", fromName: "Writer", text: "named" }]);
    store.deliver(undefined, () => "");
    store.close();
    expect(openStore(path).load()).toEqual([
      { type: "message", role: "user", from: "owner", text: "from before" },
      { type: "message", role: "user", from: "owner", text: "after" },
      { type: "message", role: "user", from: "a1", fromName: "Writer", text: "named" },
    ]);
  });

  test("a store from before senders' names gains the column, and the name survives a reopen", () => {
    const old = new DatabaseSync(path);
    old.exec(`
      CREATE TABLE inbox (seq INTEGER PRIMARY KEY, sender TEXT NOT NULL, text TEXT NOT NULL, working INTEGER NOT NULL DEFAULT 0);
      INSERT INTO inbox (sender, text) VALUES ('a1', 'from before');
    `);
    old.close();
    let store = openStore(path);
    store.accept({ from: "a2", fromName: "Release 2.3", text: "after", working: true });
    store.close();
    store = openStore(path);
    expect(store.inbox()).toEqual([{ from: "a1", text: "from before" }, { from: "a2", fromName: "Release 2.3", text: "after", working: true }]);
    store.answerWait("w1", undefined, () => "arrived", () => "");
    expect(store.load()).toEqual([
      { type: "tool_result", callId: "w1", output: "arrived" },
      { type: "message", role: "user", from: "a1", text: "from before" },
      { type: "message", role: "user", from: "a2", fromName: "Release 2.3", text: "after" },
    ]);
    store.close();
  });

  test("the earlier jen's store still takes jobs and replies", () => {
    const old = new DatabaseSync(path);
    old.exec(`
      CREATE TABLE inbox (seq INTEGER PRIMARY KEY, sender TEXT NOT NULL, text TEXT NOT NULL, urgent INTEGER NOT NULL);
      CREATE TABLE owed (seq INTEGER PRIMARY KEY, id TEXT NOT NULL UNIQUE);
      CREATE TABLE outbox (seq INTEGER PRIMARY KEY, text TEXT NOT NULL);
      INSERT INTO owed (id) VALUES ('a1');
      INSERT INTO outbox (text) VALUES ('unsent');
    `);
    old.close();
    const store = openStore(path);
    expect(store.startJob("npm test")).toBe("job-1");
    expect(store.owed()).toEqual([{ id: "a1" }, { id: "job-1", label: "npm test" }]);
    store.endTurn([assistant("Running.")], "Running.");
    expect(store.outbox().map(({ text, working }) => ({ text, working }))).toEqual([
      { text: "unsent", working: undefined },
      { text: "Running.", working: true },
    ]);
    store.close();
  });
});

describe("the store records which sub-agents owe a reply", () => {
  test.each(["deliver", "answerWait"] as const)("%s doesn't apply an old empty reply to a later send", (delivery) => {
    const store = openStore(path);
    store.owe("a1");
    store.accept({ from: "a1", text: "" });
    store.owe("a1");
    store.accept({ from: "owner", text: "how's it going?" });
    if (delivery === "deliver") store.deliver("owner", () => "still working");
    else store.answerWait("w1", "owner", () => "messages follow", () => "still working");
    expect(store.owed()).toEqual([{ id: "a1" }]);
    store.close();
  });
  test("accepting a message clears its sender, and the record survives reopening", () => {
    const store = openStore(path);
    store.owe("a1");
    store.owe("a2");
    store.owe("a1");
    store.accept({ from: "a1", text: "" });
    expect(store.owed()).toEqual([{ id: "a2" }]);
    store.close();
    const reopened = openStore(path);
    expect(reopened.owed()).toEqual([{ id: "a2" }]);
    reopened.clear("a2");
    expect(reopened.owed()).toEqual([]);
    reopened.close();
  });

  test("a message that never arrived is owed no reply, even across a reopening, and one that did still is", () => {
    const store = openStore(path);
    store.owe("a1");
    store.sentTo("a1");
    // A second message that never arrives leaves what it owed for the first.
    store.owe("a1");
    store.owe("a2");
    expect(store.owed()).toEqual([{ id: "a1" }, { id: "a2" }]);
    store.close();
    const reopened = openStore(path);
    reopened.clearUnsent();
    expect(reopened.owed()).toEqual([{ id: "a1" }]);
    // Its reply to the first is in, so only the unsent message is unanswered.
    reopened.accept({ from: "a1", text: "First draft." });
    reopened.owe("a1");
    reopened.clearUnsent();
    expect(reopened.owed()).toEqual([]);
    reopened.close();
  });

  test("a discarded message clears its sender's debt and isn't saved", () => {
    const store = openStore(path);
    store.owe("a1");
    store.accept({ from: "a1", text: "" }, "w1", true);
    expect(store.owed()).toEqual([]);
    expect(store.inbox()).toEqual([]);
    expect(store.woken("w1")).toBe(true);
    store.close();
  });
});

describe("the store keeps the wake ID that ended a hold", () => {
  test("a wake ID saved with its message survives reopening", () => {
    const store = openStore(path);
    expect(store.woken("w1")).toBe(false);
    store.accept({ from: "owner", text: "wake up" }, "w1");
    store.close();

    const reopened = openStore(path);
    expect(reopened.woken("w1")).toBe(true);
    expect(reopened.woken("w2")).toBe(false);
    expect(reopened.inbox()).toEqual([{ from: "owner", text: "wake up" }]);
    reopened.close();
  });
});

describe("each saved item has a stable position", () => {
  test("the items after a position are the later ones, in order, with their positions", () => {
    const store = openStore(path);
    store.save([user("hello"), assistant("hi")]);
    store.save([user("how are you?"), assistant("fine")]);
    const [, second] = store.after(0);
    expect(store.after(second!.seq)).toEqual([
      { seq: second!.seq + 1, item: user("how are you?") },
      { seq: second!.seq + 2, item: assistant("fine") },
    ]);
    store.close();
  });

  test("positions survive reopening, and new items come after all of them", () => {
    const store = openStore(path);
    store.save([user("hello"), assistant("hi")]);
    const before = store.after(0);
    store.close();

    const reopened = openStore(path);
    reopened.save([user("again"), assistant("hi again")]);
    const after = reopened.after(0);
    expect(after.slice(0, 2)).toEqual(before);
    const last = Math.max(...before.map((entry) => entry.seq));
    expect(after.slice(2).every((entry) => entry.seq > last)).toBe(true);
    expect(after.slice(2).map((entry) => entry.item)).toEqual([user("again"), assistant("hi again")]);
    reopened.close();
  });

  test("a limit returns only the first items after the position", () => {
    const store = openStore(path);
    store.save([user("hello"), assistant("hi"), user("again"), assistant("hi again")]);
    const all = store.after(0);
    expect(store.after(all[0]!.seq, 2)).toEqual(all.slice(1, 3));
    store.close();
  });

  test("a page read backwards holds the latest items, or those before a position, oldest first", () => {
    const store = openStore(path);
    store.save([user("1"), assistant("2"), user("3"), assistant("4"), user("5")]);
    const all = store.after(0);
    expect(store.before(undefined, 2)).toEqual(all.slice(3));
    expect(store.before(all[3]!.seq, 2)).toEqual(all.slice(1, 3));
    expect(store.before(all[1]!.seq, 50)).toEqual(all.slice(0, 1));
    expect(store.before(all[0]!.seq, 50)).toEqual([]);
    store.close();
  });

  test("nothing comes after the last item", () => {
    const store = openStore(path);
    store.save([user("hello"), assistant("hi")]);
    expect(store.after(store.after(0).at(-1)!.seq)).toEqual([]);
    store.close();
  });
});

describe("the store keeps the latest UI version", () => {
  test("none before a publish, and two publishes and a reopen give version 2 and the second document", () => {
    const store = openStore(path);
    expect(store.latestUi()).toBeUndefined();
    expect(store.publish("<p>one</p>")).toBe(1);
    expect(store.publish("<p>two</p>")).toBe(2);
    store.close();

    const reopened = openStore(path);
    expect(reopened.latestUi()).toEqual({ version: 2, document: "<p>two</p>" });
    reopened.close();
  });
});
