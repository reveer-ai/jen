import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import type { Item, Json, Model, ToolSpec } from "./model/port.ts";
import { ScriptedModel } from "./model/scripted.ts";
import { Agent, ALL_REPLIED, ARRIVED, INTERRUPTED, NOT_RUN_STOPPED, NOTHING_TO_WAIT_FOR, WAITED, jobEnded, LOST, MOVED, type AgentOptions, type Held, type Tool } from "./loop.ts";
import { openStore, type Store } from "./store.ts";
import { subAgentTarget } from "./delegation.ts";

const user = (text: string, from = "owner"): Item => ({ type: "message", role: "user", from, text });
const assistant = (text: string): Item => ({ type: "message", role: "assistant", text });
const call = (id: string, name: string, input: Json = {}): Item => ({ type: "tool_call", id, name, input });
const result = (callId: string, output: string): Item => ({ type: "tool_result", callId, output });
const plain = (text: string, from = "owner") => ({ from, text });

function tool(name: string, run: (input: Json, signal: AbortSignal) => Promise<string | Held> = async () => name.toUpperCase()): Tool {
  return { name, description: `The ${name} tool.`, inputSchema: { type: "object" }, run };
}

// A promise and the functions that settle it.
function deferred<T = void>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => ((resolve = res), (reject = rej)));
  return { promise, resolve, reject };
}

// A model whose every call waits until the test answers it, and that fails
// with the signal's reason once its call is cancelled. It answers only as the
// test writes: the live checks run real models.
class HeldModel implements Model {
  readonly calls: { items: Item[]; tools: ToolSpec[]; instructions: string; answer: (items: Item[]) => void; fail: (error: Error) => void }[] = [];
  #waiting = deferred();

  next(items: readonly Item[], tools: readonly ToolSpec[], instructions: string, signal?: AbortSignal): Promise<Item[]> {
    const { promise, resolve, reject } = deferred<Item[]>();
    signal?.addEventListener("abort", () => reject(signal.reason), { once: true });
    this.calls.push({ items: structuredClone([...items]), tools: [...tools], instructions, answer: resolve, fail: reject });
    this.#waiting.resolve();
    return promise;
  }

  // Resolves once the model has been called n times in all.
  async called(n: number) {
    while (this.calls.length < n) {
      this.#waiting = deferred();
      await this.#waiting.promise;
    }
    return this.calls[n - 1]!;
  }
}

let dir: string;
let store: Store;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "jen-loop-"));
  store = openStore(join(dir, "agent.db"));
});
// Every agent a test made, closed before its store, so no timer outlives it.
const made: Agent[] = [];
afterEach(() => {
  for (const a of made.splice(0)) a.close();
  vi.useRealTimers();
  store.close();
  rmSync(dir, { recursive: true, force: true });
});

function agent(model: Model, tools: Tool[] = [], options: Partial<AgentOptions> = {}) {
  // No later check or retry of the outbox unless a test asks.
  const a = new Agent({ store, model, tools, instructions: "", delays: [0, 0, 0], later: Infinity, ...options });
  a.on("failure", () => {});
  made.push(a);
  return a;
}

// Starts an agent, sends it a message, and waits until it's idle.
async function run(model: Model, tools: Tool[], text = "go") {
  const a = agent(model, tools);
  a.start();
  a.accept(plain(text));
  await a.idle();
  return a;
}

describe("a model call is sent the whole conversation, the tools and the instructions", () => {
  test("first turn sends exactly the received message", async () => {
    const model = new ScriptedModel([[assistant("hi")]]);
    await run(model, [], "hello");
    expect(model.calls[0]!.items).toEqual([user("hello")]);
  });

  test("later turn sends the conversation, then the new message", async () => {
    store.save([user("hello"), assistant("hi")]);
    const model = new ScriptedModel([[assistant("fine")]]);
    await run(model, [], "how are you?");
    expect(model.calls[0]!.items).toEqual([user("hello"), assistant("hi"), user("how are you?")]);
  });

  test("every model call is sent every tool's description, and the instructions", async () => {
    const lookup = { ...tool("lookup"), inputSchema: { type: "object", properties: { key: { type: "string" } } } };
    const model = new ScriptedModel([[call("c1", "lookup")], [assistant("done")]]);
    const a = agent(model, [lookup, tool("other")], { instructions: "You are agent a1." });
    a.start();
    a.accept(plain("go"));
    await a.idle();
    const specs = [
      { name: "lookup", description: "The lookup tool.", inputSchema: lookup.inputSchema },
      { name: "other", description: "The other tool.", inputSchema: { type: "object" } },
    ];
    expect(model.calls.map((c) => [c.tools, c.instructions])).toEqual([
      [specs, "You are agent a1."],
      [specs, "You are agent a1."],
    ]);
  });
});

describe("the agent works while it has work", () => {
  test("the loop stops after a model call that calls no tool, when the inbox is empty", async () => {
    const model = new ScriptedModel([[assistant("hi")], [assistant("unused")]]);
    await run(model, [], "hello");
    expect(model.calls).toHaveLength(1);
    expect(store.load()).toEqual([user("hello"), assistant("hi")]);
  });

  test("the loop stops after the answer that follows tool use", async () => {
    const model = new ScriptedModel([[call("c1", "lookup")], [assistant("done")], [assistant("unused")]]);
    await run(model, [tool("lookup")]);
    expect(model.calls).toHaveLength(2);
  });

  test("a message waiting when the model answers is delivered, and the model called again", async () => {
    const model = new HeldModel();
    const a = agent(model);
    a.start();
    a.accept(plain("hello"));
    const first = await model.called(1);
    a.accept(plain("one more thing"));
    first.answer([assistant("hi")]);
    const second = await model.called(2);
    expect(second.items).toEqual([user("hello"), assistant("hi"), user("one more thing")]);
    second.answer([assistant("sure")]);
    await a.idle();
    expect(model.calls).toHaveLength(2);
  });

  test("an idle agent starts working when a message is accepted", async () => {
    const model = new ScriptedModel([[assistant("hi")], [assistant("again")]]);
    const a = await run(model, [], "hello");
    a.accept(plain("more"));
    await a.idle();
    expect(model.calls[1]!.items).toEqual([user("hello"), assistant("hi"), user("more")]);
  });

  test("an agent with nothing to do makes no model call when it starts", async () => {
    store.save([user("hello"), assistant("hi")]);
    const model = new ScriptedModel([]);
    const a = agent(model);
    a.start();
    await a.idle();
    expect(model.calls).toEqual([]);
  });

  test("an empty response ends the run, saved as an empty message", async () => {
    const model = new ScriptedModel([[], [assistant("unused")]]);
    await run(model, [], "hello");
    expect(model.calls).toHaveLength(1);
    expect(store.load()).toEqual([user("hello"), assistant("")]);
  });
});

describe("a step settles calls, delivers messages, then calls the model", () => {
  test("the response is saved before its tools run, and each result before the next call starts", async () => {
    const seen: Item[][] = [];
    const watch = (name: string) => tool(name, async () => (seen.push(store.load()), name.toUpperCase()));
    const model = new ScriptedModel([[assistant("checking"), call("c1", "a"), call("c2", "b")], [assistant("done")]]);
    await run(model, [watch("a"), watch("b")]);
    expect(seen).toEqual([
      [user("go"), assistant("checking"), call("c1", "a"), call("c2", "b")],
      [user("go"), assistant("checking"), call("c1", "a"), call("c2", "b"), result("c1", "A")],
    ]);
  });

  test("a plain message between two tool calls waits for both, then follows their results", async () => {
    const a1 = deferred<string>();
    const ran: string[] = [];
    const model = new ScriptedModel([[call("c1", "a"), call("c2", "b")], [assistant("done")]]);
    const a = agent(model, [tool("a", () => (ran.push("a"), a1.promise)), tool("b", async () => (ran.push("b"), "B"))]);
    a.start();
    a.accept(plain("go"));
    await vi.waitFor(() => expect(ran).toEqual(["a"]));
    a.accept(plain("by the way", "a1b2c3d4e5f6"));
    a1.resolve("A");
    await a.idle();
    expect(ran).toEqual(["a", "b"]);
    expect(model.calls[1]!.items).toEqual([
      user("go"),
      call("c1", "a"),
      call("c2", "b"),
      result("c1", "A"),
      result("c2", "B"),
      user("by the way", "a1b2c3d4e5f6"),
    ]);
  });

  // jen's thread (src/cli/thread.ts) reads a response as a run of assistant
  // items, so no two responses may meet.
  test("one response is set apart from the next by another item: the tool's result, or a message delivered after a reply", async () => {
    const model = new HeldModel();
    const a = agent(model, [tool("a")]);
    a.start();
    a.accept(plain("go"));
    (await model.called(1)).answer([assistant("Looking."), call("c1", "a")]);
    const second = await model.called(2);
    a.accept(plain("one more thing"));
    second.answer([assistant("Done.")]);
    (await model.called(3)).answer([assistant("Sure.")]);
    await a.idle();
    expect(store.load()).toEqual([user("go"), assistant("Looking."), call("c1", "a"), result("c1", "A"), assistant("Done."), user("one more thing"), assistant("Sure.")]);
  });

  test("a message never lands between a call and its result", async () => {
    const running = deferred();
    const done = deferred<string>();
    const model = new ScriptedModel([[call("c1", "a")], [assistant("done")]]);
    const a = agent(model, [tool("a", () => (running.resolve(), done.promise))]);
    a.start();
    a.accept(plain("go"));
    await running.promise;
    a.accept(plain("hello"));
    done.resolve("A");
    await a.idle();
    expect(store.load()).toEqual([user("go"), call("c1", "a"), result("c1", "A"), user("hello"), assistant("done")]);
  });
});

describe("tool failures are reported to the model", () => {
  test("a thrown error becomes an Error: result", async () => {
    const failing = tool("lookup", async () => {
      throw new Error("not found");
    });
    const model = new ScriptedModel([[call("c1", "lookup")], [assistant("sorry")]]);
    await run(model, [failing]);
    expect(model.calls[1]!.items.at(-1)).toEqual(result("c1", "Error: not found"));
  });

  test("an unknown tool becomes an Error: result naming it", async () => {
    const model = new ScriptedModel([[call("c1", "missing")], [assistant("sorry")]]);
    await run(model, []);
    const last = model.calls[1]!.items.at(-1)!;
    expect(last.type === "tool_result" && last.output).toMatch(/^Error:.*missing/);
  });
});

describe("a message waits for the step in flight", () => {
  test("a message during a model call doesn't cancel it, and reaches the next call", async () => {
    const model = new HeldModel();
    const a = agent(model, [tool("a")]);
    a.start();
    a.accept(plain("write the report"));
    const first = await model.called(1);
    a.accept(plain("stop, wrong file"));
    first.answer([call("c1", "a")]);
    const second = await model.called(2);
    expect(second.items).toEqual([user("write the report"), call("c1", "a"), result("c1", "A"), user("stop, wrong file")]);
    second.answer([assistant("ok")]);
    await a.idle();
  });

  test("a message during a tool call lets it and the rest of its batch run", async () => {
    const gate = deferred<string>();
    const signals: AbortSignal[] = [];
    const ran: string[] = [];
    const slow = tool("a", (_input, signal) => (ran.push("a"), signals.push(signal), gate.promise));
    const model = new ScriptedModel([[call("c1", "a"), call("c2", "b")], [assistant("ok")]]);
    const a = agent(model, [slow, tool("b", async () => (ran.push("b"), "B"))]);
    a.start();
    a.accept(plain("go"));
    await vi.waitFor(() => expect(ran).toEqual(["a"]));
    a.accept(plain("stop"));
    gate.resolve("A");
    await a.idle();
    expect(signals[0]!.aborted).toBe(false);
    expect(ran).toEqual(["a", "b"]);
    expect(model.calls[1]!.items.slice(-3)).toEqual([result("c1", "A"), result("c2", "B"), user("stop")]);
  });
});

describe("a start never carries on an old batch", () => {
  test("a crash after A's result: B is interrupted, C not run, then the message waiting", async () => {
    store.save([user("go"), call("c1", "a"), call("c2", "b"), call("c3", "c")]);
    store.save([result("c1", "A")]);
    store.accept(plain("status?"));
    const ran: string[] = [];
    const tools = ["a", "b", "c"].map((name) => tool(name, async () => (ran.push(name), name)));
    const model = new ScriptedModel([[assistant("ok")]]);
    const a = agent(model, tools);
    a.start();
    await a.idle();
    expect(ran).toEqual([]);
    expect(model.calls[0]!.items).toEqual([
      user("go"),
      call("c1", "a"),
      call("c2", "b"),
      call("c3", "c"),
      result("c1", "A"),
      result("c2", INTERRUPTED),
      result("c3", NOT_RUN_STOPPED),
      user("status?"),
    ]);
  });

  test("a crash between two results of one response interrupts the second call only", async () => {
    store.save([user("go"), call("c1", "a"), assistant("and then"), call("c2", "b")]);
    store.save([result("c1", "A")]);
    const model = new ScriptedModel([[assistant("ok")]]);
    const a = agent(model, [tool("a"), tool("b")]);
    a.start();
    await a.idle();
    expect(store.load().slice(4)).toEqual([result("c1", "A"), result("c2", INTERRUPTED), assistant("ok")]);
  });

  test("a finished spawn isn't repeated", async () => {
    store.save([user("go"), call("c1", "spawn_agent", { grant: { spawn: false } })]);
    store.save([result("c1", '{"id":"a1b2c3d4e5f6"}')]);
    const spawned: Json[] = [];
    const model = new ScriptedModel([[assistant("spawned")]]);
    const a = agent(model, [tool("spawn_agent", async (input) => (spawned.push(input), "{}"))]);
    a.start();
    await a.idle();
    expect(spawned).toEqual([]);
    expect(model.calls).toHaveLength(1);
  });
});

describe("a waking start holds the loop until a message arrives", () => {
  test("a woken batch that never started: the first model call has the recovery results, then the waking message", async () => {
    store.save([user("go"), call("c1", "a"), call("c2", "b")]);
    const model = new ScriptedModel([[assistant("ok")]]);
    const a = agent(model, [tool("a"), tool("b")], { wake: "w1" });
    a.start();
    await a.idle();
    expect(model.calls).toEqual([]);
    a.accept(plain("don't do b", "a1b2c3d4e5f6"));
    await a.idle();
    expect(model.calls[0]!.items.slice(-3)).toEqual([result("c1", INTERRUPTED), result("c2", NOT_RUN_STOPPED), user("don't do b", "a1b2c3d4e5f6")]);
    expect(store.woken("w1")).toBe(true);
  });

  test("a notice that arrives during the first model call keeps the loop going", async () => {
    const model = new HeldModel();
    const a = agent(model, [], { wake: "w1" });
    a.start();
    a.accept(plain("hello"));
    const first = await model.called(1);
    a.accept(plain("Still running: job-1 (make).", "runtime"));
    first.answer([assistant("hi")]);
    const second = await model.called(2);
    expect(second.items.at(-1)).toEqual(user("Still running: job-1 (make).", "runtime"));
    second.answer([assistant("noted")]);
    await a.idle();
  });

  test("a crash restart after the waking message resumes at once", async () => {
    store.accept(plain("hello"), "w1");
    const model = new ScriptedModel([[assistant("hi")]]);
    const a = agent(model, [], { wake: "w1" });
    a.start();
    await a.idle();
    expect(model.calls).toHaveLength(1);
  });

  test("when the waking message never comes, any later message ends the hold", async () => {
    store.save([user("go"), call("c1", "a")]);
    const model = new ScriptedModel([[assistant("ok")]]);
    const a = agent(model, [tool("a")], { wake: "w1" });
    a.start();
    await a.idle();
    expect(model.calls).toEqual([]);
    a.accept(plain("still there?", "a1b2c3d4e5f6"));
    await a.idle();
    expect(model.calls).toHaveLength(1);
  });

  test("a start without a wake ID runs at once", async () => {
    store.save([user("hello")]);
    const model = new ScriptedModel([[assistant("hi")]]);
    const a = agent(model);
    a.start();
    await a.idle();
    expect(model.calls).toHaveLength(1);
  });
});

// A model that fails its first n calls, then plays back the script.
function failing(n: number, turns: Item[][], error = "model unreachable") {
  const scripted = new ScriptedModel(turns);
  let calls = 0;
  return {
    get calls() {
      return calls;
    },
    next(...args: Parameters<Model["next"]>) {
      return ++calls <= n ? Promise.reject(new Error(error)) : scripted.next(...args);
    },
  };
}

describe("a failed model call is retried, then the agent waits", () => {
  test("the retries wait 1, 5 and 25 seconds", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout"] });
    const model = failing(3, [[assistant("hi")]]);
    const a = new Agent({ store, model, tools: [], instructions: "" });
    made.push(a);
    a.on("failure", () => {});
    a.start();
    a.accept(plain("hello"));
    await vi.advanceTimersByTimeAsync(999);
    expect(model.calls).toBe(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(model.calls).toBe(2);
    await vi.advanceTimersByTimeAsync(4_999);
    expect(model.calls).toBe(2);
    await vi.advanceTimersByTimeAsync(1);
    expect(model.calls).toBe(3);
    await vi.advanceTimersByTimeAsync(25_000);
    await a.idle();
    expect(model.calls).toBe(4);
    expect(store.load()).toEqual([user("hello"), assistant("hi")]);
  });

  test("a transient failure is retried, the response saved and the loop goes on", async () => {
    const failures: string[] = [];
    const model = failing(1, [[call("c1", "a")], [assistant("done")]]);
    const a = agent(model, [tool("a")]);
    a.on("failure", (m: string) => failures.push(m));
    a.start();
    a.accept(plain("go"));
    await a.idle();
    expect(failures).toEqual(["model unreachable"]);
    expect(store.load()).toEqual([user("go"), call("c1", "a"), result("c1", "A"), assistant("done")]);
  });

  test("a failure mid-turn keeps the steps already saved and saves nothing for the failed call", async () => {
    const scripted = new ScriptedModel([[call("c1", "a")]]);
    const a = agent(scripted, [tool("a")]);
    a.start();
    a.accept(plain("go"));
    await a.idle();
    expect(store.load()).toEqual([user("go"), call("c1", "a"), result("c1", "A")]);
  });

  test("after every retry fails the loop stops, and a later message resumes it with a model call", async () => {
    const model = failing(4, [[assistant("back")]]);
    const a = agent(model, [], { post: async () => "delivered" });
    a.start();
    a.accept(plain("hello"));
    await a.idle();
    expect(model.calls).toBe(4);
    a.accept(plain("try again"));
    await a.idle();
    expect(model.calls).toBe(5);
    expect(store.load()).toEqual([user("hello"), user("try again"), assistant("back")]);
  });

  test("a start with an unanswered message calls the model", async () => {
    store.save([user("hello")]);
    const model = new ScriptedModel([[assistant("hi")]]);
    const a = agent(model);
    a.start();
    await a.idle();
    expect(store.load()).toEqual([user("hello"), assistant("hi")]);
  });
});

describe("an agent that gives up tells its parent", () => {
  const notice = "My model is failing, so I've stopped working. Error: rate limited. Message me to try again.";

  test("a sub-agent sends its parent the notice through its outbox, with the provider's error", async () => {
    const reported: string[] = [];
    const a = agent(failing(4, [], "rate limited"), [], { parent: "a1b2c3d4e5f6", post: async (text) => (reported.push(text), "delivered") });
    a.start();
    a.accept(plain("go", "a1b2c3d4e5f6"));
    await a.idle();
    expect(reported).toEqual([notice]);
    expect(store.outbox()).toEqual([]);
    expect(a.notice).toBeUndefined();
    expect(a.working).toBe(false);
  });

  test("an empty message after it gave up doesn't call its model, and one that ends its last work tells its parent", async () => {
    const { sent, flags, post } = poster();
    const model = failing(4, [[assistant("unexpected")]], "rate limited");
    const a = agent(model, [], { parent: P, post });
    a.start();
    store.owe("a2");
    a.accept(fromParent("go"));
    await a.idle();
    a.accept(plain("", "a2"));
    await a.idle();
    expect(model.calls).toBe(4);
    expect(sent).toEqual([notice, ""]);
    expect(flags).toEqual([true, false]);
    expect(a.working).toBe(false);
  });

  test("a sub-agent with a job outstanding marks its notice working", async () => {
    const { flags, post } = poster();
    const a = agent(failing(4, [], "rate limited"), [], { parent: P, post });
    a.start();
    store.startJob("npm test");
    a.accept(fromParent("go"));
    await a.idle();
    expect(flags).toEqual([true]);
  });

  test("a root agent shows the notice to its watchers instead, until it is messaged again", async () => {
    const shown: string[] = [];
    const model = failing(4, [[assistant("back")]], "rate limited");
    const a = agent(model);
    a.on("gaveUp", (text: string) => shown.push(text));
    a.start();
    a.accept(plain("go"));
    await a.idle();
    expect(shown).toEqual([notice]);
    expect(a.notice).toBe(notice);
    expect(a.gaveUp).toBe(true);
    expect(a.working).toBe(false);
    // At once, while its model may still fail.
    a.accept(plain("try again"));
    expect(a.notice).toBeUndefined();
    expect(a.gaveUp).toBe(false);
    await a.idle();
    expect(store.load().at(-1)).toEqual(assistant("back"));
  });

  for (const kind of ["root", "sub-agent"] as const) {
    test(`a ${kind} with a message waiting when its last retry fails tries again for it instead of giving up`, async () => {
      const reported: string[] = [];
      const shown: string[] = [];
      const scripted = new ScriptedModel([[assistant("back")]]);
      let calls = 0;
      const model: Model = {
        next(...args) {
          calls++;
          if (calls === 4) a.accept(plain("second", kind === "root" ? "owner" : "a1b2c3d4e5f6"));
          return calls <= 5 ? Promise.reject(new Error("rate limited")) : scripted.next(...args);
        },
      };
      const options = kind === "root" ? {} : { parent: "a1b2c3d4e5f6", post: async (text: string) => (reported.push(text), "delivered" as const) };
      const a = agent(model, [], options);
      a.on("gaveUp", (text: string) => shown.push(text));
      a.start();
      a.accept(plain("go", kind === "root" ? "owner" : "a1b2c3d4e5f6"));
      await a.idle();
      expect(calls).toBe(6);
      expect(shown).toEqual([]);
      expect(reported).toEqual(kind === "root" ? [] : ["back"]);
      expect(store.load().at(-1)).toEqual(assistant("back"));
    });
  }

  test("a notice that can't be sent stays in the outbox, and the stream says so", async () => {
    const a = agent(failing(4, [], "rate limited"), [], { parent: "a1b2c3d4e5f6", post: () => Promise.reject(new Error("runtime unreachable")) });
    a.start();
    a.accept(plain("go", "a1b2c3d4e5f6"));
    await a.idle();
    expect(store.outbox().map((o) => o.text)).toEqual([notice]);
    expect(a.notice).toMatch(/couldn't be sent.*runtime unreachable/);
  });
});

// A post to the parent that records what it was sent.
function poster(answers: ("delivered" | "gone" | Error)[] = []) {
  const sent: string[] = [];
  const flags: boolean[] = [];
  const post = async (text: string, _signal?: AbortSignal, working = false) => {
    sent.push(text);
    flags.push(working);
    const next = answers.shift() ?? "delivered";
    if (next instanceof Error) throw next;
    return next;
  };
  return { sent, flags, post };
}
const P = "p0p0p0p0p0p0";
const fromParent = (text: string) => plain(text, P);
const waitCall = (id: string) => call(id, "wait");

describe("a turn's final text is the agent's reply to its parent", () => {
  test("a sub-agent's final text is posted to its parent", async () => {
    const { sent, post } = poster();
    const a = agent(new ScriptedModel([[assistant("Herons wait "), assistant("in reeds")]]), [], { parent: P, post });
    a.start();
    a.accept(fromParent("write a haiku"));
    await a.idle();
    expect(sent).toEqual(["Herons wait in reeds"]);
    expect(store.outbox()).toEqual([]);
  });

  test("an empty final text sends nothing when no reply is owed", async () => {
    const { sent, post } = poster();
    const a = agent(new ScriptedModel([[assistant("")]]), [], { parent: P, post });
    a.start();
    a.accept(plain("a sub-agent stopped", "runtime"));
    await a.idle();
    expect(sent).toEqual([]);
  });

  test("an empty final text sends an empty reply when one is owed", async () => {
    const { sent, post } = poster();
    const a = agent(new ScriptedModel([[assistant("")]]), [], { parent: P, post });
    a.start();
    a.accept(fromParent("Thanks"));
    await a.idle();
    expect(sent).toEqual([""]);
  });

  test("a message from the parent in a wait result owes a reply", async () => {
    const { sent, post } = poster();
    store.save([user("go", P), waitCall("w1")]);
    const a = agent(new ScriptedModel([[assistant("")]]), [], { parent: P, post, wait: true });
    a.start();
    a.accept(fromParent("Never mind."));
    await a.idle();
    expect(sent).toEqual([""]);
  });

  test("a root posts nothing: its reply is the assistant message on its stream", async () => {
    const a = agent(new ScriptedModel([[assistant("Canberra")]]), [], { parent: "owner" });
    a.start();
    a.accept(plain("What's the capital of Australia?"));
    await a.idle();
    expect(store.outbox()).toEqual([]);
    expect(store.load().at(-1)).toEqual(assistant("Canberra"));
  });
});

describe("replies are posted from the outbox", () => {
  test("a post that fails once is retried, and the parent gets the reply once", async () => {
    const { sent, post } = poster([new Error("busy")]);
    const a = agent(new ScriptedModel([[assistant("done")]]), [], { parent: P, post });
    a.start();
    a.accept(fromParent("go"));
    await a.idle();
    expect(sent).toEqual(["done", "done"]);
    expect(store.outbox()).toEqual([]);
    expect(a.notice).toBeUndefined();
  });

  test("a reply saved before a crash is posted on start, before the loop runs", async () => {
    store.endTurn([user("go", P), assistant("done")], "done");
    const order: string[] = [];
    const model: Model = { next: async () => (order.push("model"), [assistant("again")]) };
    const a = agent(model, [], { parent: P, post: async (text) => (order.push(`post ${text}`), "delivered") });
    store.accept(fromParent("more"));
    a.start();
    await a.idle();
    expect(order).toEqual(["post done", "model", "post again"]);
  });

  test("a reply that fails every retry stays, the stream shows a notice, and the next save posts it", async () => {
    const down = new Error("parent unreachable");
    const { sent, post } = poster([down, down, down, down]);
    const shown: string[] = [];
    const a = agent(new ScriptedModel([[assistant("done")], [call("c1", "a")], [assistant("")]]), [tool("a")], { parent: P, post });
    a.on("notice", (text: string) => shown.push(text));
    a.start();
    a.accept(fromParent("go"));
    await a.idle();
    expect(sent).toHaveLength(4);
    expect(store.outbox().map((o) => o.text)).toEqual(["done"]);
    expect(shown).toHaveLength(1);
    expect(a.notice).toMatch(/couldn't be sent.*parent unreachable/);
    a.accept(plain("next", "runtime"));
    await a.idle();
    expect(sent.at(-1)).toBe("done");
    expect(store.outbox()).toEqual([]);
    expect(a.notice).toBeUndefined();
  });

  test("a reply that fails every retry is tried again later, with nothing else happening", async () => {
    const down = new Error("runtime restarting");
    const { sent, post } = poster([down, down, down, down]);
    const a = agent(new ScriptedModel([[assistant("done")]]), [], { parent: P, post, later: 10 });
    a.start();
    a.accept(fromParent("go"));
    await a.idle();
    expect(store.outbox().map((o) => o.text)).toEqual(["done"]);
    await vi.waitFor(() => expect(store.outbox()).toEqual([]));
    expect(sent).toEqual(["done", "done", "done", "done", "done"]);
    await a.idle();
    expect(a.notice).toBeUndefined();
  });

  test("a post that's never answered fails at its deadline, so retries, the notice and the next save still run", async () => {
    const tries: string[] = [];
    let answering = false;
    // Ignores its signal, as a hung request might, until answering is set.
    const post = (text: string) => (tries.push(text), answering ? Promise.resolve("delivered" as const) : new Promise<never>(() => {}));
    const a = agent(new ScriptedModel([[assistant("done")], [assistant("again")]]), [], { parent: P, post, postDeadline: 20 });
    a.start();
    a.accept(fromParent("go"));
    await a.idle();
    expect(tries).toEqual(["done", "done", "done", "done"]);
    expect(a.notice).toMatch(/couldn't be sent.*no answer within 0.02 seconds/);
    answering = true;
    a.accept(fromParent("more"));
    await a.idle();
    expect(tries.slice(4)).toEqual(["done", "again"]);
    expect(store.outbox()).toEqual([]);
    expect(a.notice).toBeUndefined();
  });

  test("a post that's never answered is aborted at its deadline", async () => {
    let aborted = false;
    const post = (_text: string, signal: AbortSignal) =>
      new Promise<never>((_, reject) => signal.addEventListener("abort", () => ((aborted = true), reject(signal.reason))));
    const a = agent(new ScriptedModel([[assistant("done")]]), [], { parent: P, post, postDeadline: 20, delays: [] });
    a.start();
    a.accept(fromParent("go"));
    await a.idle();
    expect(aborted).toBe(true);
    expect(store.outbox().map((o) => o.text)).toEqual(["done"]);
  });

  test("a post the runtime answers 404 for is deleted, not sent again", async () => {
    const { sent, post } = poster(["gone"]);
    const a = agent(new ScriptedModel([[assistant("done")]]), [], { parent: P, post });
    a.start();
    a.accept(fromParent("go"));
    await a.idle();
    expect(sent).toEqual(["done"]);
    expect(store.outbox()).toEqual([]);
  });
});

describe("the parent's messages reach the model with no sender", () => {
  test("a message from the parent has an empty sender for the model, and keeps its own in the store", async () => {
    const model = new ScriptedModel([[assistant("ok")]]);
    const a = agent(model, [], { parent: P });
    a.start();
    a.accept(fromParent("write a haiku"));
    a.accept(plain("done: the haiku", "a1"));
    await a.idle();
    expect(model.calls[0]!.items).toEqual([user("write a haiku", ""), user("done: the haiku", "a1")]);
    expect(store.load()[0]).toEqual(user("write a haiku", P));
  });

  test("a named parent's message reaches the model with neither sender nor name, and a sub-agent's keeps both", async () => {
    const model = new ScriptedModel([[assistant("ok")]]);
    const a = agent(model, [], { parent: P });
    a.start();
    a.accept({ from: P, fromName: "Lead", text: "write a haiku" });
    a.accept({ from: "a1", fromName: "Writer", text: "done: the haiku" });
    await a.idle();
    expect(model.calls[0]!.items).toEqual([user("write a haiku", ""), { ...user("done: the haiku", "a1"), fromName: "Writer" }]);
    expect(store.load()[0]).toEqual({ ...user("write a haiku", P), fromName: "Lead" });
  });

  test("a root's first message, from the owner, has an empty sender", async () => {
    const model = new ScriptedModel([[assistant("hi")]]);
    const a = agent(model, [], { parent: "owner" });
    a.start();
    a.accept(plain("hello"));
    await a.idle();
    expect(model.calls[0]!.items).toEqual([user("hello", "")]);
  });
});

describe("an empty message never wakes the agent", () => {
  test("after the turn ended, it calls no model and is dropped, and it clears its sender's debt", async () => {
    const model = new ScriptedModel([[assistant("the haiku")]]);
    const a = agent(model, [], { parent: "owner" });
    a.start();
    a.accept(plain("go"));
    await a.idle();
    store.owe("a1");
    a.accept(plain("", "a1"));
    await a.idle();
    expect(model.calls).toHaveLength(1);
    expect(store.inbox()).toEqual([]);
    expect(store.owed()).toEqual([]);
  });

  test("one that arrives during a step never reaches the model, and is dropped when the turn ends", async () => {
    const gate = deferred<string>();
    const model = new ScriptedModel([[call("c1", "slow")], [assistant("done")]]);
    const a = agent(model, [tool("slow", () => gate.promise)], { parent: "owner" });
    a.start();
    a.accept(plain("go"));
    await vi.waitFor(() => expect(store.load()).toHaveLength(2));
    a.accept(plain("", "a1"));
    gate.resolve("SLOW");
    await a.idle();
    expect(model.calls).toHaveLength(2);
    expect(model.calls[1]!.items).toEqual([user("go", ""), call("c1", "slow"), result("c1", "SLOW")]);
    expect(store.inbox()).toEqual([]);
  });

  test("while others still work, it stays until the next reply ends the wait", async () => {
    store.owe("a1");
    store.owe("a2");
    store.save([user("go"), waitCall("w1")]);
    const model = new ScriptedModel([[assistant("both")]]);
    const a = agent(model, [], { wait: true });
    a.start();
    a.accept(plain("", "a1"));
    await a.idle();
    expect(model.calls).toHaveLength(0);
    a.accept(plain("second", "a2"));
    await a.idle();
    expect(store.load().slice(2, 5)).toEqual([result("w1", ALL_REPLIED), user("", "a1"), user("second", "a2")]);
    expect(model.calls).toHaveLength(1);
  });
});

describe("a wait is answered from the inbox", () => {
  test("it offers the wait tool only when asked to", async () => {
    const model = new ScriptedModel([[assistant("ok")], [assistant("ok")]]);
    await run(model, []);
    expect(model.calls[0]!.tools.map((t) => t.name)).toEqual([]);
    const waiting = agent(model, [], { wait: true });
    waiting.start();
    waiting.accept(plain("again"));
    await waiting.idle();
    expect(model.calls[1]!.tools.map((t) => t.name)).toEqual(["wait"]);
  });

  test("waiting on a sub-agent stops the loop with the call open, and its reply answers it", async () => {
    store.owe("a1");
    const model = new ScriptedModel([[waitCall("w1")], [assistant("Herons wait in reeds")]]);
    const a = agent(model, [], { wait: true });
    a.start();
    a.accept(plain("go"));
    await a.idle();
    expect(model.calls).toHaveLength(1);
    expect(store.load().at(-1)).toEqual(waitCall("w1"));
    a.accept(plain("Herons wait in reeds", "a1"));
    await a.idle();
    expect(store.load().slice(1, 3)).toEqual([user("Still working: a1. If you can answer a question now, reply with the answer without calling wait. Report the result separately when it's ready: ending your turn doesn't stop a1, which still wakes you when it ends.", "runtime"), waitCall("w1")]);
    expect(store.load().slice(3)).toEqual([result("w1", ALL_REPLIED), user("Herons wait in reeds", "a1"), assistant("Herons wait in reeds")]);
    expect(store.inbox()).toEqual([]);
  });

  test("with nothing owed and nothing waiting, it's answered at once", async () => {
    const model = new ScriptedModel([[waitCall("w1")], [assistant("ok")]]);
    const a = agent(model, [], { wait: true });
    a.start();
    a.accept(plain("go"));
    await a.idle();
    expect(store.load()[2]).toEqual(result("w1", NOTHING_TO_WAIT_FOR));
  });

  test("a message from the parent ends it, and follows as a message of its own", async () => {
    store.owe("a1");
    store.save([user("go", P), waitCall("w1")]);
    const a = agent(new ScriptedModel([[assistant("stopped")]]), [], { parent: P, wait: true });
    a.start();
    a.accept(fromParent("stop and report"));
    await a.idle();
    expect(store.load().slice(2, 5)).toEqual([result("w1", ARRIVED), user("stop and report", P), user(`Still working: a1. If you can answer a question now, reply with the answer without calling wait. Report the result separately when it's ready: ending your turn doesn't stop a1, which still wakes you when it ends.`, "runtime")]);
  });

  test("a message delivered while a job runs says to answer it now", async () => {
    store.save([user("go"), assistant("Running.")]);
    const a = agent(new ScriptedModel([[assistant("391")]]), [], { parent: "owner" });
    a.start();
    const job = store.startJob("sleep 90");
    a.accept(plain("17 times 23?"));
    await a.idle();
    expect(store.load().slice(2, 4)).toEqual([
      user("17 times 23?"),
      user(`Still running: ${job} (sleep 90). If you can answer a question now, reply with the answer without calling wait. Report the result separately when it's ready: ending your turn doesn't stop ${job}, which still wakes you when it ends.`, "runtime"),
    ]);
  });

  test("a job's output, or an empty message, gets no such line", async () => {
    store.owe("a1");
    store.save([user("go"), assistant("Running.")]);
    const a = agent(new ScriptedModel([[assistant("ok")]]), [], { parent: "owner" });
    a.start();
    const done = store.startJob("true");
    const job = store.startJob("sleep 90");
    a.accept(plain("", "a1"));
    a.accept(plain("`true` exited with code 0.", done));
    await a.idle();
    expect(store.load().find((i) => i.type === "message" && i.role === "user" && i.from === "runtime")).toEqual(user(`Still running: ${job} (sleep 90).`, "runtime"));
  });

  test("one reply of two names the sub-agent still working", async () => {
    store.owe("a1");
    store.owe("a2");
    store.save([user("go"), waitCall("w1")]);
    const a = agent(new ScriptedModel([[waitCall("w2")]]), [], { wait: true });
    a.start();
    a.accept(plain("first", "a1"));
    await a.idle();
    expect(store.load().slice(2, 5)).toEqual([
      result("w1", ARRIVED),
      user("first", "a1"),
      user("Still working: a2. If you can answer a question now, reply with the answer without calling wait. Report the result separately when it's ready: ending your turn doesn't stop a2, which still wakes you when it ends.", "runtime"),
    ]);
  });

  test("an empty reply, with nothing else owed, answers it, and follows as an empty message", async () => {
    store.owe("a1");
    store.save([user("go"), waitCall("w1")]);
    const a = agent(new ScriptedModel([[assistant("ok")]]), [], { wait: true });
    a.start();
    a.accept(plain("", "a1"));
    await a.idle();
    expect(store.load().slice(2, 4)).toEqual([result("w1", ALL_REPLIED), user("", "a1")]);
  });
});

describe("a wait comes after the rest of its batch", () => {
  test("its batch's sends run first, and a second wait is refused", async () => {
    const order: string[] = [];
    const send = tool("message_sub_agent", async () => (order.push("send"), store.owe("a1"), "delivered"));
    const model = new ScriptedModel([[waitCall("w1"), call("c1", "message_sub_agent"), waitCall("w2")]]);
    const a = agent(model, [send], { wait: true });
    a.start();
    a.accept(plain("go"));
    await a.idle();
    expect(order).toEqual(["send"]);
    expect(store.load().slice(4)).toEqual([result("c1", "delivered"), result("w2", WAITED)]);
    expect(store.load().at(-1)).not.toEqual(expect.objectContaining({ callId: "w1" }));
  });
});

describe("an open wait survives a restart", () => {
  test("a lone open wait stays open across a start, and the reply answers it with no model call before", async () => {
    store.owe("a1");
    store.save([user("go"), waitCall("w1")]);
    const model = new ScriptedModel([[assistant("done")]]);
    const a = agent(model, [], { wait: true });
    a.start();
    await a.idle();
    expect(model.calls).toHaveLength(0);
    a.accept(plain("the haiku", "a1"));
    await a.idle();
    expect(store.load().slice(2, 4)).toEqual([result("w1", ALL_REPLIED), user("the haiku", "a1")]);
    expect(model.calls).toHaveLength(1);
  });

  test("a crash before the wait in its batch: the call is interrupted, the wait not run", async () => {
    store.owe("a1");
    store.save([user("go"), waitCall("w1"), call("c1", "a")]);
    const model = new ScriptedModel([[assistant("ok")]]);
    const a = agent(model, [tool("a")], { wait: true });
    a.start();
    await a.idle();
    expect(store.load().slice(3, 5)).toEqual([result("c1", INTERRUPTED), result("w1", NOT_RUN_STOPPED)]);
    expect(model.calls).toHaveLength(1);
  });
});

// A run_command that only records its job, as the real one does before it
// posts the command.
const starter = (command: string) => tool("run_command", async () => `Started ${store.startJob(command)}.`);

// A run_command in the foreground: its job, outstanding, holds the call.
const holder = () => tool("run_command", async (input) => ({ job: store.startJob(String((input as { command: string }).command)) }));
const run1 = (id: string, command: string) => call(id, "run_command", { command });

describe("a command in the foreground holds its call open", () => {
  test("its job's message answers the call, and never reaches the model as a message", async () => {
    const model = new ScriptedModel([[run1("c1", "sleep 30")], [assistant("slept")]]);
    const a = agent(model, [holder()]);
    a.start();
    a.accept(plain("go"));
    await a.idle();
    expect(model.calls).toHaveLength(1);
    expect(store.owed()).toEqual([{ id: "job-1", label: "sleep 30", call: "c1" }]);
    a.accept(plain("`sleep 30` exited with code 0.", "job-1"));
    await a.idle();
    expect(store.load().slice(1)).toEqual([run1("c1", "sleep 30"), result("c1", "`sleep 30` exited with code 0."), assistant("slept")]);
    expect(store.owed()).toEqual([]);
    expect(store.inbox()).toEqual([]);
  });

  test("a message that arrives first moves the job to the background, and is delivered after the result", async () => {
    const model = new ScriptedModel([[run1("c1", "sleep 30")], [assistant("391")], [assistant("slept")]]);
    const a = agent(model, [holder()]);
    a.start();
    a.accept(plain("go"));
    await a.idle();
    a.accept(plain("17 times 23?"));
    await a.idle();
    expect(store.load().slice(1, 6)).toEqual([
      run1("c1", "sleep 30"),
      result("c1", MOVED("job-1")),
      user("17 times 23?"),
      user("Still running: job-1 (sleep 30). If you can answer a question now, reply with the answer without calling wait. Report the result separately when it's ready: ending your turn doesn't stop job-1, which still wakes you when it ends.", "runtime"),
      assistant("391"),
    ]);
    expect(store.owed()).toEqual([{ id: "job-1", label: "sleep 30" }]);
    a.accept(plain("`sleep 30` exited with code 0.", "job-1"));
    await a.idle();
    expect(store.load().slice(6)).toEqual([user("`sleep 30` exited with code 0.", "job-1"), assistant("slept")]);
  });

  test("the moved result says the job carries on", () => {
    expect(MOVED("job-1")).toBe("This command is still running, as job-1, now in the background, since a message arrived. Don't run it again.");
  });

  test("commands in one response are answered together, each by its own job", async () => {
    const model = new ScriptedModel([[run1("c1", "a"), run1("c2", "b")], [assistant("both")]]);
    const a = agent(model, [holder()]);
    a.start();
    a.accept(plain("go"));
    await a.idle();
    a.accept(plain("b done", "job-2"));
    await a.idle();
    expect(model.calls).toHaveLength(1);
    a.accept(plain("a done", "job-1"));
    await a.idle();
    expect(model.calls).toHaveLength(2);
    expect(store.load().slice(1)).toEqual([run1("c1", "a"), run1("c2", "b"), result("c2", "b done"), result("c1", "a done"), assistant("both")]);
  });

  test("a message that arrives once one has ended moves only the other", async () => {
    const model = new ScriptedModel([[run1("c1", "a"), run1("c2", "b")], [assistant("ok")]]);
    const a = agent(model, [holder()]);
    a.start();
    a.accept(plain("go"));
    await a.idle();
    store.accept(plain("a done", "job-1"));
    a.accept(plain("status?"));
    await a.idle();
    expect(store.load().slice(3, 7)).toEqual([result("c1", "a done"), result("c2", MOVED("job-2")), user("status?"), user("Still running: job-2 (b). If you can answer a question now, reply with the answer without calling wait. Report the result separately when it's ready: ending your turn doesn't stop job-2, which still wakes you when it ends.", "runtime")]);
  });

  test("a message that arrives before either ends moves both, and is delivered after their results", async () => {
    const model = new ScriptedModel([[run1("c1", "a"), run1("c2", "b")], [assistant("ok")]]);
    const a = agent(model, [holder()]);
    a.start();
    a.accept(plain("go"));
    await a.idle();
    a.accept(plain("status?"));
    await a.idle();
    expect(store.load().slice(3, 7)).toEqual([
      result("c1", MOVED("job-1")),
      result("c2", MOVED("job-2")),
      user("status?"),
      user("Still running: job-1 (a), job-2 (b). If you can answer a question now, reply with the answer without calling wait. Report the result separately when it's ready: ending your turn doesn't stop job-1, job-2, which still wake you as each ends.", "runtime"),
    ]);
    expect(store.owed()).toEqual([{ id: "job-1", label: "a" }, { id: "job-2", label: "b" }]);
    expect(store.inbox()).toEqual([]);
  });

  test("an empty message leaves it held", async () => {
    store.owe("a1");
    const model = new ScriptedModel([[run1("c1", "sleep 30")]]);
    const a = agent(model, [holder()]);
    a.start();
    a.accept(plain("go"));
    await a.idle();
    a.accept(plain("", "a1"));
    await a.idle();
    expect(model.calls).toHaveLength(1);
    expect(store.owed()).toEqual([{ id: "job-1", label: "sleep 30", call: "c1" }]);
  });

  test("a held call stays open across a start, and its lost job answers it", async () => {
    const job = store.startJob("npm test");
    store.save([user("go"), run1("c1", "npm test")]);
    store.hold(job, "c1");
    const model = new ScriptedModel([[assistant("lost")]]);
    const a = agent(model, [holder()]);
    a.start();
    await a.idle();
    expect(store.load().slice(1)).toEqual([run1("c1", "npm test"), result("c1", jobEnded("npm test", LOST)), assistant("lost")]);
    expect(store.owed()).toEqual([]);
  });

  test("a wait in its batch is answered once the held call is", async () => {
    store.owe("a1");
    const model = new ScriptedModel([[run1("c1", "a"), waitCall("w1")], [assistant("ok")]]);
    const a = agent(model, [holder()], { wait: true });
    a.start();
    a.accept(plain("go"));
    await a.idle();
    a.accept(plain("a done", "job-1"));
    await a.idle();
    expect(model.calls).toHaveLength(1);
    a.accept(plain("done", "a1"));
    await a.idle();
    expect(store.load().slice(4)).toEqual([result("c1", "a done"), result("w1", ALL_REPLIED), user("done", "a1"), assistant("ok")]);
  });
});

describe("a sub-agent's reply while it still works keeps its parent waiting", () => {
  test("a wait after a reply marked working blocks, and the next reply, not marked, answers it", async () => {
    store.owe("a1");
    store.save([user("go"), waitCall("w1")]);
    const model = new ScriptedModel([[assistant("It says 391."), waitCall("w2")], [assistant("BUILD: 42")]]);
    const a = agent(model, [], { wait: true });
    a.start();
    a.accept({ from: "a1", text: "391, still building", working: true });
    await a.idle();
    expect(store.load().slice(2, 5)).toEqual([result("w1", ARRIVED), user("391, still building", "a1"), user("Still working: a1. If you can answer a question now, reply with the answer without calling wait. Report the result separately when it's ready: ending your turn doesn't stop a1, which still wakes you when it ends.", "runtime")]);
    // The second wait stays open: a1 is still working.
    expect(store.load().at(-1)).toEqual(waitCall("w2"));
    expect(a.working).toBe(true);
    a.accept(plain("BUILD: 42", "a1"));
    await a.idle();
    expect(store.load().slice(-3, -1)).toEqual([result("w2", ALL_REPLIED), user("BUILD: 42", "a1")]);
    expect(a.working).toBe(false);
  });
});

describe("jobs and sub-agents share the record a wait reads", () => {
  test("a wait on a job alone is answered by the job's message", async () => {
    const a = agent(new ScriptedModel([[call("c1", "run_command"), waitCall("w1")], [assistant("slept")]]), [starter("sleep 30")], { wait: true });
    a.start();
    a.accept(plain("go"));
    await a.idle();
    expect(store.load()).toHaveLength(4);
    const job = "job-1";
    a.accept(plain("`sleep 30` exited with code 0.", job));
    await a.idle();
    expect(store.load().slice(4, 6)).toEqual([
      result("w1", "Every sub-agent and job you started has reported back. Their messages follow. When your result is ready, end your turn with it as text, without calling a tool."),
      user("`sleep 30` exited with code 0.", job),
    ]);
  });

  test("the status line names a job still running", async () => {
    store.owe("a1");
    store.save([user("go"), waitCall("w1")]);
    const a = agent(new ScriptedModel([[waitCall("w2")]]), [], { wait: true });
    a.start();
    const job = store.startJob("npm test");
    a.accept(plain("done", "a1"));
    await a.idle();
    expect(store.load().slice(2, 5)).toEqual([
      result("w1", ARRIVED),
      user("done", "a1"),
      user(`Still running: ${job} (npm test). If you can answer a question now, reply with the answer without calling wait. Report the result separately when it's ready: ending your turn doesn't stop ${job}, which still wakes you when it ends.`, "runtime"),
    ]);
  });

  test("with nothing outstanding, a wait says so", async () => {
    store.save([user("go"), waitCall("w1")]);
    const a = agent(new ScriptedModel([[assistant("ok")]]), [], { wait: true });
    a.start();
    await a.idle();
    expect(store.load()[2]).toEqual(result("w1", "Nothing to wait for: no sub-agent or job is outstanding."));
  });
});

describe("a start reports lost jobs without ending a hold", () => {
  test("a held start delivers the lost job's message with the waking message", async () => {
    const job = store.startJob("npm test");
    store.save([user("run the tests", P), call("c1", "run_command"), result("c1", `Started ${job}.`), assistant("Running the tests.")]);
    const model = new ScriptedModel([[assistant("It never finished.")]]);
    const a = agent(model, [], { parent: P, wake: "w1" });
    a.start();
    await a.idle();
    expect(model.calls).toHaveLength(0);
    // Outstanding until the model has seen its message, though held.
    expect(store.owed()).toEqual([{ id: job, label: "npm test" }]);
    expect(a.working).toBe(false);
    a.accept(fromParent("how did it go?"));
    await a.idle();
    expect(model.calls[0]!.items.slice(-2)).toEqual([user(jobEnded("npm test", LOST), job), user("how did it go?", "")]);
    expect(store.owed()).toEqual([]);
    expect(jobEnded("npm test", LOST)).toBe("`npm test` ended without a result: the agent was stopped or restarted while it ran.");
  });

  test("a second start before the first delivery reports the lost job once", async () => {
    const job = store.startJob("npm test");
    store.save([user("run the tests", P), call("c1", "run_command"), result("c1", `Started ${job}.`), assistant("Running the tests.")]);
    agent(new ScriptedModel([]), [], { parent: P, wake: "w1" }).start();
    agent(new ScriptedModel([]), [], { parent: P, wake: "w2" }).start();
    expect(store.inbox()).toEqual([{ from: job, text: jobEnded("npm test", LOST) }]);
  });

  test("a job that reported before the stop isn't reported lost", async () => {
    const job = store.startJob("npm test");
    store.save([user("run the tests", P), call("c1", "run_command"), result("c1", `Started ${job}.`), assistant("Running the tests.")]);
    store.accept({ from: job, text: "`npm test` exited with code 0." });
    agent(new ScriptedModel([]), [], { parent: P, wake: "w1" }).start();
    expect(store.inbox()).toEqual([{ from: job, text: "`npm test` exited with code 0." }]);
  });

  test("an open wait on the lost job alone is answered by it", async () => {
    const job = store.startJob("npm test");
    store.save([user("go"), waitCall("w1")]);
    const a = agent(new ScriptedModel([[assistant("lost")]]), [], { wait: true });
    a.start();
    await a.idle();
    expect(store.load().slice(2, 4)).toEqual([result("w1", ALL_REPLIED), user(jobEnded("npm test", LOST), job)]);
  });
});

describe("every turn's final text is a reply, with work outstanding or not", () => {
  test("a sub-agent's reply while its job runs is posted, and so is the one after the job reports", async () => {
    const { sent, post } = poster();
    const model = new ScriptedModel([[assistant("Running the tests.")], [assistant("All tests pass.")]]);
    const a = agent(model, [], { parent: P, post });
    a.start();
    const job = store.startJob("npm test");
    a.accept(fromParent("run the tests"));
    await a.idle();
    expect(store.load().at(-1)).toEqual(assistant("Running the tests."));
    expect(sent).toEqual(["Running the tests."]);
    a.accept(plain("`npm test` exited with code 0.", job));
    await a.idle();
    expect(sent).toEqual(["Running the tests.", "All tests pass."]);
  });

  test("a reply says whether the agent is still working, and an empty turn end tells a parent that was told it was that it no longer is", async () => {
    const { sent, flags, post } = poster();
    const a = agent(new ScriptedModel([[assistant("Running the tests.")], [assistant("")]]), [], { parent: P, post });
    a.start();
    const job = store.startJob("npm test");
    a.accept(fromParent("run the tests"));
    await a.idle();
    a.accept(plain("`npm test` exited with code 0.", job));
    await a.idle();
    expect(sent).toEqual(["Running the tests.", ""]);
    expect(flags).toEqual([true, false]);
  });

  test("an empty message that ends the last of its work tells a parent that was told it was working that it no longer is", async () => {
    const { sent, flags, post } = poster();
    const model = new ScriptedModel([[assistant("Here's the draft.")]]);
    const a = agent(model, [], { parent: P, post });
    a.start();
    store.owe("a2");
    a.accept(fromParent("go"));
    await a.idle();
    a.accept(plain("", "a2"));
    await a.idle();
    expect(model.calls).toHaveLength(1);
    expect(sent).toEqual(["Here's the draft.", ""]);
    expect(flags).toEqual([true, false]);
    expect(a.working).toBe(false);
  });

  test("an empty turn end sends nothing when no reply is owed and the parent wasn't told the agent was working", async () => {
    const { sent, post } = poster();
    const a = agent(new ScriptedModel([[assistant("Done.")], [assistant("")]]), [], { parent: P, post });
    a.start();
    a.accept(fromParent("go"));
    await a.idle();
    store.owe("a1");
    a.accept(plain("noted", "a1"));
    await a.idle();
    expect(sent).toEqual(["Done."]);
  });

  test("a response with no message ends the turn with an empty one, and isn't run again", async () => {
    const model = new ScriptedModel([[assistant("KEY: 42")], []]);
    const a = agent(model);
    a.start();
    const job = store.startJob("true");
    a.accept(plain("go"));
    await a.idle();
    expect(store.load().at(-1)).toEqual(assistant("KEY: 42"));
    a.accept(plain("`true` exited with code 0.", job));
    await a.idle();
    expect(store.load().at(-1)).toEqual(assistant(""));
    expect(model.calls).toHaveLength(2);
    a.start();
    await a.idle();
    expect(model.calls).toHaveLength(2);
  });

  test("an empty reply after the turn ended is dropped and wakes nothing, and clears its sender", async () => {
    store.owe("a1");
    store.owe("a2");
    const model = new ScriptedModel([[assistant("Asked them both.")], [assistant("Both done.")]]);
    const a = agent(model);
    a.start();
    a.accept(plain("go"));
    await a.idle();
    a.accept(plain("", "a1"));
    await a.idle();
    expect(model.calls).toHaveLength(1);
    expect(store.inbox()).toEqual([]);
    expect(store.owed()).toEqual([{ id: "a2" }]);
    a.accept(plain("done", "a2"));
    await a.idle();
    expect(model.calls[1]!.items.at(-1)).toEqual(user("done", "a2"));
    expect(store.load().at(-1)).toEqual(assistant("Both done."));
  });
});

describe("every delivery ends with what's outstanding", () => {
  test("one job reports while another runs", async () => {
    const model = new ScriptedModel([[assistant("Lint still running.")]]);
    const a = agent(model);
    a.start();
    const first = store.startJob("npm test");
    const second = store.startJob("npm run lint");
    a.accept(plain("`npm test` exited with code 0.", first));
    await a.idle();
    expect(model.calls[0]!.items).toEqual([user("`npm test` exited with code 0.", first), user(`Still running: ${second} (npm run lint).`, "runtime")]);
  });

  test("a job and a sub-agent", async () => {
    const model = new ScriptedModel([[assistant("Still at it.")]]);
    const a = agent(model);
    a.start();
    const job = store.startJob("npm test");
    store.owe("a2");
    a.accept(plain("what are you running?"));
    await a.idle();
    expect(model.calls[0]!.items.at(-1)).toEqual(user(`Still running: ${job} (npm test). Still working: a2. If you can answer a question now, reply with the answer without calling wait. Report the result separately when it's ready: ending your turn doesn't stop ${job}, a2, which still wake you as each ends.`, "runtime"));
  });

  test("with nothing outstanding, nothing follows the message", async () => {
    const model = new ScriptedModel([[assistant("hi")]]);
    await run(model, [], "hello");
    expect(model.calls[0]!.items).toEqual([user("hello")]);
  });
});

describe("a start finds the sub-agents that owe a reply and can't give it", () => {
  const stopped = { from: "a1a1a1a1a1a1", text: "I was stopped." };

  test("check() asks at once and ends a wait with the stop, without waiting for the minute", async () => {
    store.owe(stopped.from);
    let gone = false;
    const a = agent(new ScriptedModel([[waitCall("w1")], [assistant("it stopped")]]), [], { wait: true, later: Infinity, unreachable: async () => (gone ? [stopped] : []) });
    a.check();
    a.start();
    a.accept(plain("wait for it"));
    await a.idle();
    expect(store.load().at(-1)).toMatchObject({ type: "tool_call", id: "w1" });
    gone = true;
    a.check();
    await vi.waitFor(() => expect(store.load().at(-1)).toEqual(assistant("it stopped")));
    expect(store.owed()).toEqual([]);
  });

  test("a check() puts off the minute's check rather than adding one, and close() ends it", async () => {
    vi.useFakeTimers();
    store.owe(stopped.from);
    let asked = 0;
    const a = agent(new ScriptedModel([]), [], { later: 60_000, unreachable: async () => (asked++, []) });
    a.start();
    await vi.advanceTimersByTimeAsync(0);
    expect(asked).toBe(1);
    // Three nudges between minutes, each a check of its own.
    for (let i = 0; i < 3; i++) {
      await vi.advanceTimersByTimeAsync(10_000);
      a.check();
      await vi.advanceTimersByTimeAsync(0);
    }
    expect(asked).toBe(4);
    // One minute after the last check, one more: not one for each nudge.
    await vi.advanceTimersByTimeAsync(60_000);
    expect(asked).toBe(5);
    a.close();
    await vi.advanceTimersByTimeAsync(180_000);
    a.check();
    await vi.advanceTimersByTimeAsync(0);
    expect(asked).toBe(5);
  });

  test("close() during a check ends it without the further check a nudge asked for", async () => {
    store.owe(stopped.from);
    const first = deferred<typeof stopped[]>();
    let asked = 0;
    const a = agent(new ScriptedModel([]), [], { later: Infinity, unreachable: async () => (++asked === 1 ? first.promise : []) });
    a.start();
    a.check();
    a.close();
    first.resolve([]);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(asked).toBe(1);
  });

  test("a check() during a check runs one more check after it, so a stop it raced isn't missed", async () => {
    store.owe(stopped.from);
    const first = deferred<typeof stopped[]>();
    const asked: number[] = [];
    const a = agent(new ScriptedModel([[assistant("it stopped")]]), [], {
      later: Infinity,
      unreachable: async () => {
        asked.push(asked.length + 1);
        return asked.length === 1 ? first.promise : [stopped];
      },
    });
    a.start();
    a.check();
    a.check();
    first.resolve([]);
    await vi.waitFor(() => expect(asked).toEqual([1, 2]));
    await vi.waitFor(() => expect(store.load()).toContainEqual(user(stopped.text, stopped.from)));
    expect(store.owed()).toEqual([]);
  });

  test("a held start saves each one's message without ending the hold, and the waking message brings it", async () => {
    store.owe(stopped.from);
    const asked: string[][] = [];
    const model = new ScriptedModel([[assistant("ok")]]);
    const a = agent(model, [], { wake: "w1", unreachable: async (ids) => (asked.push([...ids]), [stopped]) });
    a.start();
    await a.idle();
    expect(asked).toEqual([[stopped.from]]);
    expect(model.calls).toEqual([]);
    expect(store.inbox()).toEqual([stopped]);
    a.accept(plain("hello"));
    await a.idle();
    expect(model.calls[0]!.items).toContainEqual(user(stopped.text, stopped.from));
    expect(model.calls[0]!.items).toContainEqual(user("hello"));
    expect(store.owed()).toEqual([]);
  });

  test("a sub-agent whose message already waits isn't given another, and nothing is asked when only jobs are owed", async () => {
    store.owe(stopped.from);
    store.accept({ from: stopped.from, text: "done" });
    const a = agent(new ScriptedModel([[assistant("ok")]]), [], { wake: "w1", unreachable: async () => [stopped] });
    a.start();
    await a.idle();
    expect(store.inbox()).toEqual([{ from: stopped.from, text: "done" }]);

    const only = mkdtempSync(join(tmpdir(), "jen-loop-"));
    const jobs = openStore(join(only, "agent.db"));
    jobs.startJob("sleep 1");
    let calls = 0;
    const b = new Agent({ store: jobs, model: new ScriptedModel([]), tools: [], instructions: "", wake: "w2", later: Infinity, unreachable: async () => (calls++, []) });
    b.start();
    await b.idle();
    expect(calls).toBe(0);
    jobs.close();
    rmSync(only, { recursive: true, force: true });
  });

  test("an ask the runtime can't answer is tried again later", async () => {
    store.owe(stopped.from);
    let tries = 0;
    const unreachable = async () => {
      if (++tries === 1) throw new Error("the runtime is down");
      return [stopped];
    };
    const a = agent(new ScriptedModel([[assistant("ok")]]), [], { wake: "w1", later: 10, unreachable });
    a.start();
    await vi.waitFor(() => expect(store.inbox()).toEqual([stopped]));
    expect(tries).toBeGreaterThanOrEqual(2);
  });

  test("a sub-agent that stops while the agent runs is asked about again, and its message ends an open wait", async () => {
    store.save([user("go"), call("w1", "wait")]);
    store.owe(stopped.from);
    let gone = false;
    const a = agent(new ScriptedModel([[assistant("it stopped")]]), [], { wait: true, later: 10, unreachable: async () => (gone ? [stopped] : []) });
    a.start();
    await a.idle();
    expect(store.owed()).toEqual([{ id: stopped.from }]);
    gone = true;
    await vi.waitFor(() => expect(store.load()).toContainEqual(result("w1", ALL_REPLIED)));
    await a.idle();
    expect(store.owed()).toEqual([]);
    expect(a.working).toBe(false);
  });

  test("a reply marked working that waits doesn't keep a stopped sub-agent's message out", async () => {
    store.owe(stopped.from);
    const halfway = { from: stopped.from, text: "halfway there", working: true as const };
    store.accept(halfway);
    const a = agent(new ScriptedModel([[assistant("ok")]]), [], { wake: "w1", unreachable: async () => [stopped] });
    a.start();
    await a.idle();
    expect(store.inbox()).toEqual([halfway, stopped]);
  });

  test("an empty reply to an earlier send doesn't hide a later stop from an open wait", async () => {
    store.owe(stopped.from);
    store.accept({ from: stopped.from, text: "" });
    store.owe(stopped.from);
    store.save([user("go"), waitCall("w1")]);
    const a = agent(new ScriptedModel([[assistant("it stopped")]]), [], { wait: true, unreachable: async () => [stopped] });
    a.start();
    await a.idle();
    expect(store.load()).toContainEqual(result("w1", ALL_REPLIED));
    expect(a.working).toBe(false);
  });

  test("a stopped child's report wakes a parent that gave up while still working", async () => {
    store.owe(stopped.from);
    const ask = deferred<typeof stopped[]>();
    const replies: [string, boolean][] = [];
    const a = agent(failing(1, [[assistant("the child stopped")]]), [], {
      parent: P, delays: [], unreachable: () => ask.promise,
      post: async (text, _signal, working) => (replies.push([text, working]), "delivered"),
    });
    a.start();
    a.accept(plain("go", P));
    await vi.waitFor(() => expect(replies).toHaveLength(1));
    expect(replies[0]![1]).toBe(true);
    ask.resolve([stopped]);
    await a.idle();
    expect(replies[1]).toEqual(["the child stopped", false]);
  });

  test("a sub-agent whose reply ends its debt while the ask is out isn't reported", async () => {
    store.owe(stopped.from);
    let answer!: (found: { from: string; text: string }[]) => void;
    const model = new ScriptedModel([[assistant("thanks")]]);
    const a = agent(model, [], { unreachable: () => new Promise((resolve) => (answer = resolve)) });
    a.start();
    a.accept({ from: stopped.from, text: "done" });
    await vi.waitFor(() => expect(model.calls).toHaveLength(1));
    expect(store.owed()).toEqual([]);
    answer([stopped]);
    await a.idle();
    expect(store.load()).not.toContainEqual(user(stopped.text, stopped.from));
    expect(store.inbox()).toEqual([]);
  });

  test.each(["message_sub_agent", "start_agent"].flatMap((name) => [
    { name, when: "before", stillWaking: true },
    { name, when: "before", stillWaking: false },
    { name, when: "during", stillWaking: false },
  ]))("$name saved $when a periodic lookup keeps the debt (still waking: $stillWaking)", async ({ name, when, stillWaking }) => {
    vi.useFakeTimers();
    const sibling = plain("I was stopped too.", "b2b2b2b2b2b2");
    store.save([user("go"), assistant("delegated")]);
    store.owe(stopped.from);
    store.owe(sibling.from);
    store.close();
    store = openStore(join(dir, "agent.db"));

    const lookup = deferred<typeof stopped[]>();
    const waking = deferred();
    const woken = deferred();
    const wake = tool(name, async () => {
      if (name === "message_sub_agent") store.owe(stopped.from);
      waking.resolve();
      await woken.promise;
      return "done";
    });
    const asked: string[][] = [];
    const model = new HeldModel();
    const a = agent(model, [wake], {
      wait: true, later: 10, targets: subAgentTarget,
      unreachable: async (ids) => {
        asked.push([...ids]);
        if (asked.length === 1) return [];
        if (asked.length === 2) return (await lookup.promise).filter((report) => ids.includes(report.from));
        return [stopped];
      },
    });
    a.start();
    await a.idle();
    a.accept(plain("give it another task"));
    const first = await model.called(1);
    const startWake = async () => {
      const input: Json = name === "message_sub_agent" ? { to: stopped.from, text: "new work" } : { id: stopped.from };
      first.answer([call("s1", name, input), waitCall("w1")]);
      await waking.promise;
    };
    if (when === "before") await startWake();
    await vi.advanceTimersByTimeAsync(10);
    if (when === "during") {
      if (name === "message_sub_agent") a.accept(plain("", stopped.from));
      await startWake();
    }
    if (stillWaking) {
      lookup.resolve([stopped, sibling]);
      await vi.advanceTimersByTimeAsync(0);
    }
    woken.resolve();
    if (!stillWaking) {
      await a.idle();
      lookup.resolve([stopped, sibling]);
    }
    const second = await model.called(2);
    expect(second.items).toContainEqual(user(sibling.text, sibling.from));
    expect(second.items).not.toContainEqual(user(stopped.text, stopped.from));
    expect(second.items).toContainEqual(result("w1", ARRIVED));
    expect(store.owed()).toEqual([{ id: stopped.from }]);

    second.answer([waitCall("w2")]);
    await a.idle();
    await vi.advanceTimersByTimeAsync(10);
    const third = await model.called(3);
    expect(asked.at(-1)).toEqual([stopped.from]);
    expect(third.items).toContainEqual(user(stopped.text, stopped.from));
    expect(third.items).toContainEqual(result("w2", ALL_REPLIED));
    expect(store.owed()).toEqual([]);
    third.answer([assistant("it stopped")]);
    await a.idle();
  });

  test.each(["stop_agent", "delete_agent"])("a check while the agent's own %s is out doesn't tell it the stop as news", async (name) => {
    store.owe(stopped.from);
    const stopping = deferred();
    const done = deferred();
    const end = tool(name, async () => {
      stopping.resolve();
      await done.promise;
      store.clear(stopped.from);
      return "done";
    });
    let checks = 0;
    const model = new HeldModel();
    const a = agent(model, [end], {
      targets: subAgentTarget,
      // The first check, at start, finds it running.
      unreachable: async (ids) => (++checks === 1 ? [] : [stopped].filter((report) => ids.includes(report.from))),
    });
    a.start();
    await a.idle();
    a.accept(plain("stop it"));
    (await model.called(1)).answer([call("s1", name, { id: stopped.from })]);
    await stopping.promise;
    // The runtime has stopped the sub-agent, and a check looks before the
    // call returns.
    a.check();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(store.inbox()).toEqual([]);
    done.resolve();
    const second = await model.called(2);
    expect(second.items).toContainEqual(result("s1", "done"));
    expect(second.items).not.toContainEqual(user(stopped.text, stopped.from));
    expect(store.owed()).toEqual([]);
    second.answer([assistant("stopped it")]);
    await a.idle();
  });

  test("a stop found during a model request reaches the next step of the same turn", async () => {
    vi.useFakeTimers();
    const sibling = plain("I was stopped too.", "b2b2b2b2b2b2");
    store.save([user("go"), assistant("delegated")]);
    store.owe(stopped.from);
    store.owe(sibling.from);
    store.close();
    store = openStore(join(dir, "agent.db"));

    const model = new HeldModel();
    const send = tool("message_sub_agent");
    let checks = 0;
    const a = agent(model, [send], {
      wait: true, later: 10, targets: subAgentTarget,
      unreachable: async (ids) => {
        if (++checks === 1) return [];
        return [stopped, sibling].filter((report) => ids.includes(report.from));
      },
    });
    a.start();
    await a.idle();
    a.accept(plain("give it another task"));
    const first = await model.called(1);
    await vi.advanceTimersByTimeAsync(10);
    expect(checks).toBe(2);
    expect(store.inbox()).toEqual([]);

    first.answer([call("s1", send.name, { to: stopped.from, text: "new work" })]);
    const second = await model.called(2);
    expect(second.items).toContainEqual(result("s1", "MESSAGE_SUB_AGENT"));
    expect(second.items).toContainEqual(user(sibling.text, sibling.from));
    expect(second.items).not.toContainEqual(user(stopped.text, stopped.from));
    expect(store.owed()).toEqual([{ id: stopped.from }]);

    second.answer([waitCall("w2")]);
    await a.idle();
    await vi.advanceTimersByTimeAsync(10);
    const third = await model.called(3);
    expect(third.items).toContainEqual(result("w2", ALL_REPLIED));
    expect(store.owed()).toEqual([]);
    third.answer([assistant("it stopped")]);
    await a.idle();
  });

  test("a stop found during a failed model request reaches the retry", async () => {
    vi.useFakeTimers();
    store.owe(stopped.from);
    const model = new HeldModel();
    let checks = 0;
    const a = agent(model, [], { delays: [1], later: 10, unreachable: async () => (++checks === 1 ? [] : [stopped]) });
    a.start();
    await a.idle();
    a.accept(plain("go"));
    const first = await model.called(1);
    await vi.advanceTimersByTimeAsync(10);
    first.fail(new Error("model unavailable"));
    await vi.advanceTimersByTimeAsync(1);
    const retry = await model.called(2);
    expect(retry.items).toContainEqual(user(stopped.text, stopped.from));
    retry.answer([assistant("it stopped")]);
    await a.idle();
  });
});
