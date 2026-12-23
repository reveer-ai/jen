import { mkdtempSync, rmSync } from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { RuntimeClient, RuntimeRefusal, type Identity } from "./delegation.ts";
import { Agent } from "./loop.ts";
import type { Item, Json } from "./model/port.ts";
import { ScriptedModel } from "./model/scripted.ts";
import { openStore, type Inbound, type Store } from "./store.ts";
import { MAX_COMMAND_BODY, OFFLINE, ONLINE, workspaceTools, type Jobs } from "./workspace.ts";

// A runtime that records each request, with its body's size as sent, and
// answers from answer, which may wait. closed records each request whose
// caller hung up before the answer. It runs no command: the boundary check
// (workspace.live.test.ts) runs them in a real workspace.
let runtime: http.Server;
let requests: { method: string; path: string; auth?: string; bytes: number; body: unknown }[];
let closed: string[];
let answer: () => { status: number; body?: unknown } | Promise<{ status: number; body?: unknown }>;
let client: RuntimeClient;
let dir: string;
let store: Store;
// Each message the job tools put in the inbox, in order.
let messages: Inbound[];
let arrived: () => void;
beforeEach(async () => {
  requests = [];
  closed = [];
  messages = [];
  arrived = () => {};
  answer = () => ({ status: 200, body: { exitCode: 0, output: "hi\n", timedOut: false } });
  runtime = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", async () => {
      const raw = Buffer.concat(chunks);
      const body = JSON.parse(raw.toString("utf8"));
      requests.push({ method: req.method!, path: req.url!, auth: req.headers.authorization, bytes: raw.length, body });
      res.on("close", () => res.writableFinished || closed.push(body.command));
      const given = await answer();
      if (!res.destroyed) res.writeHead(given.status, { "Content-Type": "application/json" }).end(JSON.stringify(given.body));
    });
  });
  await new Promise<void>((resolve) => runtime.listen(0, "127.0.0.1", resolve));
  client = new RuntimeClient(`http://127.0.0.1:${(runtime.address() as AddressInfo).port}`, "agent-token");
  dir = mkdtempSync(join(tmpdir(), "jen-workspace-"));
  store = openStore(join(dir, "agent.db"));
});
afterEach(async () => {
  runtime.closeAllConnections();
  await new Promise((resolve) => runtime.close(resolve));
  store.close();
  rmSync(dir, { recursive: true, force: true });
});

const worker: Identity = { id: "a1b2c3d4e5f6", parent: "owner", grant: { spawn: false, workspace: true, internet: false }, model: "openai/gpt-6-luna", models: [{ id: "openai/gpt-6-luna", use: "fast and cheap, for most work" }] };
const signal = new AbortController().signal;
// The job tools' view of the agent: the store, and an inbox that records.
const jobs: Jobs = {
  record: { startJob: (command) => store.startJob(command), stop: (job, output) => store.stop(job, output), owed: () => store.owed() },
  accept: (message) => {
    store.accept(message);
    messages.push(message);
    arrived();
  },
};
const tools = (runtimeClient = client) => workspaceTools(worker, runtimeClient, jobs);
const toolNamed = (name: string) => tools().find((t) => t.name === name)!;
const run = (input: Json) => tools()[0]!.run(input, signal);
// Resolves once n messages in all have arrived.
async function received(n: number): Promise<Inbound[]> {
  while (messages.length < n) await new Promise<void>((resolve) => (arrived = resolve));
  return messages;
}
// Runs a command and returns its job's message.
async function messageOf(input: Json): Promise<string> {
  const before = messages.length;
  await run(input);
  return (await received(before + 1))[before]!.text;
}
// A promise and the function that resolves it.
function deferred<T = void>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((res) => (resolve = res));
  return { promise, resolve };
}

describe("run_command starts a job", () => {
  test("posts the command with the agent's own token, and the timeout only when set", async () => {
    await run({ command: "echo hi" });
    await run({ command: "sleep 1", timeout: 30 });
    await received(2);
    expect(requests.map(({ method, path, auth, body }) => ({ method, path, auth, body }))).toEqual([
      { method: "POST", path: "/workspace/commands", auth: "Bearer agent-token", body: { command: "echo hi" } },
      { method: "POST", path: "/workspace/commands", auth: "Bearer agent-token", body: { command: "sleep 1", timeout: 30 } },
    ]);
  });

  test("in the foreground, the result is the job, which its message answers (loop.ts)", async () => {
    expect(await run({ command: "echo hi" })).toEqual({ job: "job-1" });
    expect(await received(1)).toEqual([{ from: "job-1", text: "`echo hi` exited with code 0.\nhi\n" }]);
  });

  test("in the background, the result names the job at once, before the runtime answers, and the job is outstanding with its command", async () => {
    const gate = deferred();
    answer = async () => (await gate.promise, { status: 200, body: { exitCode: 0, output: "", timedOut: false } });
    const result = await run({ command: "sleep 30", background: true });
    expect(result).toBe("Started job-1 in the background. Its output comes to you as a message from job-1 once it ends. Don't run it again.");
    expect(messages).toEqual([]);
    expect(store.owed()).toEqual([{ id: "job-1", label: "sleep 30" }]);
    gate.resolve();
    expect(await received(1)).toEqual([{ from: "job-1", text: "`sleep 30` exited with code 0.\n(no output)" }]);
    // Outstanding until its message is delivered to the model.
    expect(store.owed()).toEqual([{ id: "job-1", label: "sleep 30" }]);
    store.deliver(undefined, () => "");
    expect(store.owed()).toEqual([]);
  });

  test("two jobs run at the same time: both are posted before either answers", async () => {
    const gate = deferred();
    answer = async () => (await gate.promise, { status: 200, body: { exitCode: 0, output: "", timedOut: false } });
    await run({ command: "sleep 5" });
    await run({ command: "sleep 5; echo b" });
    await vi.waitFor(() => expect(requests).toHaveLength(2));
    expect(messages).toEqual([]);
    gate.resolve();
    expect((await received(2)).map((m) => m.from).sort()).toEqual(["job-1", "job-2"]);
  });

  test("an agent without workspace has no workspace tools", () => {
    expect(workspaceTools({ ...worker, grant: { spawn: true, workspace: false, internet: false } }, client, jobs)).toEqual([]);
  });
});

describe("a job's message", () => {
  test("names the command and gives the exit code, then the output", async () => {
    answer = () => ({ status: 200, body: { exitCode: 3, output: "hi\n", timedOut: false } });
    expect(await messageOf({ command: "echo hi; exit 3" })).toBe("`echo hi; exit 3` exited with code 3.\nhi\n");
  });

  test("says when there was no output", async () => {
    answer = () => ({ status: 200, body: { exitCode: 1, output: "", timedOut: false } });
    expect(await messageOf({ command: "false" })).toBe("`false` exited with code 1.\n(no output)");
  });

  test("says the command timed out and was killed, with the timeout it had", async () => {
    answer = () => ({ status: 200, body: { exitCode: null, output: "started\n", timedOut: true } });
    expect(await messageOf({ command: "echo started; sleep 100", timeout: 1 })).toBe("`echo started; sleep 100` timed out after 1 seconds and was killed.\nstarted\n");
    expect(await messageOf({ command: "sleep 700" })).toBe("`sleep 700` timed out after 600 seconds and was killed.\nstarted\n");
  });

  test("ends a cut with the full size and the file that holds it", async () => {
    answer = () => ({ status: 200, body: { exitCode: 0, output: "start…end", timedOut: false, cut: { bytes: 123456, file: "/home/agent/.jen/output/ab.log" } } });
    expect((await messageOf({ command: "seq 100000" })).split("\n")).toEqual([
      "`seq 100000` exited with code 0.",
      "start…end",
      "[The output was 123456 bytes, cut to its first 2 KB and last 6 KB. All of it is in /home/agent/.jen/output/ab.log.]",
    ]);
  });

  test("names a long command by its first 80 characters", async () => {
    const command = `echo ${"x".repeat(200)}`;
    expect(await messageOf({ command })).toBe(`\`${command.slice(0, 80)}\` exited with code 0.\nhi\n`);
  });

  test("a refusal from the runtime starts with Error: and holds its status", async () => {
    answer = () => ({ status: 429, body: { error: "16 commands are already running in this workspace" } });
    const text = await messageOf({ command: "ls" });
    expect(text).toMatch(/^Error: `ls` failed: the runtime answered 429: 16 commands are already running/);
  });

  test("a runtime that can't be reached ends the job without a result, saying whether it finished is unknown", async () => {
    const gone = http.createServer();
    await new Promise<void>((resolve) => gone.listen(0, "127.0.0.1", resolve));
    const port = (gone.address() as AddressInfo).port;
    await new Promise((resolve) => gone.close(resolve));
    await tools(new RuntimeClient(`http://127.0.0.1:${port}`, "t"))[0]!.run({ command: "npm test" }, signal);
    const [message] = await received(1);
    expect(message!.from).toBe("job-1");
    expect(message!.text).toMatch(/^`npm test` ended without a result: the runtime couldn't be reached \(.+\), so whether it finished is unknown\.$/);
  });

  test("in the foreground, is the call's result, which reaches the model in the same turn", async () => {
    answer = () => ({ status: 403, body: { error: "the caller has no workspace" } });
    const turn: Item[] = [{ type: "tool_call", id: "c1", name: "run_command", input: { command: "ls" } }];
    const model = new ScriptedModel([turn, [{ type: "message", role: "assistant", text: "No workspace." }]]);
    const agent: Agent = new Agent({ store, model, tools: workspaceTools(worker, client, { record: store, accept: (m) => agent.accept(m) }), instructions: "", parent: "owner" });
    agent.start();
    agent.accept({ from: "owner", text: "list" });
    await vi.waitFor(() => expect(model.calls).toHaveLength(2));
    await agent.idle();
    expect(store.load().slice(2)).toEqual([
      { type: "tool_result", callId: "c1", job: "job-1", output: "Error: `ls` failed: the runtime answered 403: the caller has no workspace." },
      { type: "message", role: "assistant", text: "No workspace." },
    ]);
  });

  test("in the background, reaches the model after the turn that started it ended", async () => {
    answer = () => ({ status: 403, body: { error: "the caller has no workspace" } });
    const turn: Item[] = [{ type: "tool_call", id: "c1", name: "run_command", input: { command: "ls", background: true } }];
    const model = new ScriptedModel([turn, [{ type: "message", role: "assistant", text: "Listing." }], [{ type: "message", role: "assistant", text: "No workspace." }]]);
    const agent: Agent = new Agent({ store, model, tools: workspaceTools(worker, client, { record: store, accept: (m) => agent.accept(m) }), instructions: "", parent: "owner" });
    agent.start();
    agent.accept({ from: "owner", text: "list" });
    await vi.waitFor(() => expect(model.calls).toHaveLength(3));
    await agent.idle();
    expect(store.load().slice(2, 5)).toEqual([
      { type: "tool_result", callId: "c1", output: expect.stringMatching(/^Started job-1 in the background\./) },
      { type: "message", role: "assistant", text: "Listing." },
      { type: "message", role: "user", from: "job-1", text: "Error: `ls` failed: the runtime answered 403: the caller has no workspace." },
    ]);
    expect(store.load().at(-1)).toEqual({ type: "message", role: "assistant", text: "No workspace." });
  });
});

describe("stop_command kills a job", () => {
  test("a job held in the foreground and stopped in the same response answers its call, and isn't run again", async () => {
    answer = () => new Promise(() => {});
    const turn: Item[] = [
      { type: "tool_call", id: "c1", name: "run_command", input: { command: "sleep 100" } },
      { type: "tool_call", id: "c2", name: "stop_command", input: { job: "job-1" } },
    ];
    const model = new ScriptedModel([turn, [{ type: "message", role: "assistant", text: "Stopped." }]]);
    const agent: Agent = new Agent({ store, model, tools: workspaceTools(worker, client, { record: store, accept: (m) => agent.accept(m) }), instructions: "", parent: "owner" });
    agent.start();
    agent.accept({ from: "owner", text: "start and stop" });
    await vi.waitFor(() => expect(model.calls).toHaveLength(2));
    await agent.idle();
    expect(store.load().slice(3, 5)).toEqual([
      { type: "tool_result", callId: "c1", output: "job-1 was stopped before it ended, so it has no result." },
      { type: "tool_result", callId: "c2", output: "Stopped job-1." },
    ]);
    expect(store.owed()).toEqual([]);
    // Only job-1 was ever started.
    expect(store.startJob("next")).toBe("job-2");
  });


  test("it ends the job's request, clears it, and no message arrives", async () => {
    answer = () => new Promise(() => {});
    const [runCommand, stop] = tools();
    await runCommand!.run({ command: "sleep 100" }, signal);
    await vi.waitFor(() => expect(requests).toHaveLength(1));
    expect(await stop!.run({ job: "job-1" }, signal)).toBe("Stopped job-1.");
    await vi.waitFor(() => expect(closed).toEqual(["sleep 100"]));
    expect(store.owed()).toEqual([]);
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(messages).toEqual([]);
  });

  test("an unknown or finished job is an error naming the jobs still running; one whose message waits says so", async () => {
    const stop = toolNamed("stop_command");
    await expect(stop.run({ job: "job-9" }, signal)).rejects.toThrow("job-9 isn't running. No job is running.");
    // One set of tools, sharing its running jobs, as the agent's do.
    const all = tools();
    await all[0]!.run({ command: "echo hi" }, signal);
    await received(1);
    answer = () => new Promise(() => {});
    await all[0]!.run({ command: "sleep 100" }, signal);
    expect(await all[1]!.run({ job: "job-1" }, signal)).toBe("job-1 has already ended. Its result is waiting for you, and reaches you next.");
    store.deliver(undefined, () => "");
    await expect(all[1]!.run({ job: "job-1" }, signal)).rejects.toThrow("job-1 isn't running. Running: job-2.");
    await all[1]!.run({ job: "job-2" }, signal);
  });
});

describe("run_command refuses what the runtime would, before any request or job", () => {
  test.each([0, 0.5, 3601, "60", -1])("a timeout of %j", async (timeout) => {
    await expect(run({ command: "true", timeout })).rejects.toThrow("timeout must be a number of seconds from 1 to 3600");
    expect(requests).toEqual([]);
    expect(store.owed()).toEqual([]);
  });

  test("a missing or empty command", async () => {
    await expect(run({})).rejects.toThrow("command");
    await expect(run({ command: "" })).rejects.toThrow("command");
    expect(requests).toEqual([]);
  });

  test("a 70 KiB heredoc, naming write_file", async () => {
    await expect(run({ command: `cat > big.txt <<'EOF'\n${"x".repeat(70 * 1024)}\nEOF` })).rejects.toThrow(/over the 64 KB limit\. Write files with write_file/);
    expect(requests).toEqual([]);
    expect(store.owed()).toEqual([]);
  });

  test("escaping counts: 64,000 bytes of short lines with quotes and backslashes are over the bound as sent", async () => {
    const command = 'a"b\\c\n'.repeat(64_000 / 7).padEnd(64_000, "x");
    expect(Buffer.byteLength(command)).toBe(64_000);
    await expect(run({ command, timeout: 600 })).rejects.toThrow(/write_file/);
    expect(requests).toEqual([]);
  });

  // A command of escaped characters whose body as sent, timeout included, is
  // bytes long.
  function bodyOf(bytes: number, timeout?: number): string {
    const base = 'é"\\\n\t'.repeat(3_000);
    const size = (command: string) => Buffer.byteLength(JSON.stringify(timeout === undefined ? { command } : { command, timeout }));
    return base + "x".repeat(bytes - size(base));
  }

  test.each([undefined, 600])("at the bound with timeout %j, a body as sent of exactly 64 KiB goes through, and one byte more doesn't", async (timeout) => {
    const input = (command: string): Json => (timeout === undefined ? { command } : { command, timeout });
    await run(input(bodyOf(MAX_COMMAND_BODY, timeout)));
    await expect(run(input(bodyOf(MAX_COMMAND_BODY + 1, timeout)))).rejects.toThrow(/write_file/);
    await received(1);
    expect(requests.map((r) => r.bytes)).toEqual([MAX_COMMAND_BODY]);
  });
});

describe("the job tools' descriptions say how the workspace works", () => {
  test("run_command names the limits and how to work within them", () => {
    const { description } = tools()[0]!;
    expect(description).toMatch(/bash/);
    expect(description).toMatch(/home directory/);
    expect(description).toMatch(/no network/);
    expect(description).toMatch(/no way to install anything/);
    expect(description).toMatch(/once it ends/);
    expect(description).toMatch(/If a message arrives for you before the command ends/);
    expect(description).toMatch(/Set background to true/);
    expect(description).toMatch(/at the same time/);
    expect(description).toMatch(/&&/);
    expect(description).toMatch(/10 minutes/);
    expect(description).toMatch(/60 minutes/);
    expect(description).toMatch(/detached with & and its output redirected/);
    expect(description).toMatch(/about 8 KB/);
    expect(description).toMatch(/saved to a file/);
    expect(description).toMatch(/64 KB as sent/);
    expect(description).toMatch(/write_file or edit_file/);
    expect(description).toMatch(/stop_command/);
    expect(description).toMatch(/python3 with pip, curl, ssh/);
  });

  test("run_command says the workspace is offline without internet", () => {
    const { description } = tools()[0]!;
    expect(description).toContain(OFFLINE);
    expect(description).not.toContain(ONLINE);
  });

  test("run_command says what reaches the internet, and what a refusal looks like, with it", () => {
    const { description } = workspaceTools({ ...worker, grant: { spawn: false, workspace: true, internet: true } }, client, jobs)[0]!;
    expect(description).toContain(ONLINE);
    expect(description).toMatch(/TCP and UDP, with DNS, but not ping or IPv6/);
    expect(description).toMatch(/a refused connection closes with no reply, and a refused UDP packet gets no answer/);
    expect(description).not.toMatch(/no network/);
    expect(description).not.toMatch(/no way to install anything/);
  });

  test("stop_command says it kills a job and that a stopped job sends no message", () => {
    expect(toolNamed("stop_command").description).toMatch(/Kill a job/);
    expect(toolNamed("stop_command").description).toMatch(/sends no message/);
  });
});

describe("the file tools", () => {
  // A RuntimeClient over an in-memory workspace: files by path, refusing a
  // read of a missing file with 404, as the runtime does. Each call is
  // recorded with the signal it was given. It has no workspace container:
  // the boundary check (workspace.live.test.ts) reads and writes through the
  // real file route.
  function fake(initial: Record<string, string | Buffer> = {}) {
    const files = new Map(Object.entries(initial).map(([path, content]) => [path, Buffer.from(content)]));
    const calls: { op: "read" | "write"; path: string; signal?: AbortSignal }[] = [];
    let refuse: RuntimeRefusal | undefined;
    const client = {
      async readFile(path: string, signal?: AbortSignal) {
        calls.push({ op: "read", path, signal });
        if (refuse) throw refuse;
        const file = files.get(path);
        if (!file) throw new RuntimeRefusal(404, `no file at ${path}`);
        return Buffer.from(file);
      },
      async writeFile(path: string, bytes: Buffer, signal?: AbortSignal) {
        calls.push({ op: "write", path, signal });
        if (refuse) throw refuse;
        files.set(path, Buffer.from(bytes));
      },
      async request() {
        throw new Error("the file tools make no JSON requests");
      },
    };
    const tools = workspaceTools(worker, client as unknown as RuntimeClient, jobs);
    // The file tools always answer at once, with text.
    const use = (name: string) => (input: Json) => tools.find((t) => t.name === name)!.run(input, signal) as Promise<string>;
    return {
      files,
      calls,
      refuse: (status: number, message: string) => (refuse = new RuntimeRefusal(status, message)),
      text: (path: string) => files.get(path)?.toString("utf8"),
      read: use("read_file"),
      write: use("write_file"),
      edit: use("edit_file"),
    };
  }
  const linesOf = (count: number, line = (n: number) => `line ${n}`) => Array.from({ length: count }, (_, i) => line(i + 1)).join("\n") + "\n";
  const num = (n: number, line: string) => `${String(n).padStart(6)}\t${line}`;

  test("with workspace, the model is offered run_command, stop_command, read_file, write_file and edit_file", () => {
    expect(tools().map((t) => t.name)).toEqual(["run_command", "stop_command", "read_file", "write_file", "edit_file"]);
  });

  test("each calls the runtime with the call's signal", async () => {
    const ws = fake({ "a.txt": "x\n" });
    await ws.read({ path: "a.txt" });
    await ws.write({ path: "b.txt", content: "y" });
    await ws.edit({ path: "a.txt", old_string: "x", new_string: "z" });
    expect(ws.calls.map(({ op, path, signal: s }) => [op, path, s === signal])).toEqual([
      ["read", "a.txt", true],
      ["write", "b.txt", true],
      ["read", "a.txt", true],
      ["write", "a.txt", true],
    ]);
  });

  test("calls the file route through RuntimeClient with the agent's own token", async () => {
    const seen: string[] = [];
    const files = http.createServer((req, res) => {
      seen.push(`${req.method} ${req.url} ${req.headers.authorization}`);
      req.resume();
      req.on("end", () => (req.method === "PUT" ? res.writeHead(204).end() : res.writeHead(200).end("hi\n")));
    });
    await new Promise<void>((resolve) => files.listen(0, "127.0.0.1", resolve));
    const real = new RuntimeClient(`http://127.0.0.1:${(files.address() as AddressInfo).port}`, "agent-token");
    const [, , read, write] = tools(real);
    expect(await read!.run({ path: "notes/a b.md" }, signal)).toBe(num(1, "hi"));
    await write!.run({ path: "notes/a b.md", content: "hi" }, signal);
    expect(seen).toEqual(["GET /workspace/files?path=notes%2Fa%20b.md Bearer agent-token", "PUT /workspace/files?path=notes%2Fa%20b.md Bearer agent-token"]);
    files.closeAllConnections();
    await new Promise((resolve) => files.close(resolve));
  });

  describe("read_file", () => {
    test("a small file is its lines, numbered, with no note", async () => {
      const ws = fake({ "a.txt": "one\ntwo\nthree\n" });
      expect(await ws.read({ path: "a.txt" })).toBe([num(1, "one"), num(2, "two"), num(3, "three")].join("\n"));
    });

    test("a last line without a newline is still a line", async () => {
      const ws = fake({ "a.txt": "one\ntwo" });
      expect(await ws.read({ path: "a.txt" })).toBe([num(1, "one"), num(2, "two")].join("\n"));
    });

    test("an empty file says so", async () => {
      expect(await fake({ e: "" }).read({ path: "e" })).toBe("e is empty.");
    });

    test("a 5000-line file without a range gives lines 1 to 2000 and a note to read on", async () => {
      // Short lines, so the line cap comes before the byte cap.
      const result = await fake({ big: linesOf(5000, (n) => String(n % 10)) }).read({ path: "big" });
      const lines = result.split("\n");
      expect(lines).toHaveLength(2001);
      expect(lines[0]).toBe(num(1, "1"));
      expect(lines[1999]).toBe(num(2000, "0"));
      expect(lines[2000]).toBe("[Lines 1 to 2000 of the file's 5000 lines. Read on with offset 2001.]");
    });

    test("a range gives its lines, numbered as in the file", async () => {
      const result = await fake({ f: linesOf(100) }).read({ path: "f", offset: 10, limit: 5 });
      expect(result.split("\n")).toEqual([...[10, 11, 12, 13, 14].map((n) => num(n, `line ${n}`)), "[Lines 10 to 14 of the file's 100 lines. Read on with offset 15.]"]);
    });

    test("a range that reaches the end says which lines these are, with no offset to read on from", async () => {
      const result = await fake({ f: linesOf(20) }).read({ path: "f", offset: 19 });
      expect(result.split("\n")).toEqual([num(19, "line 19"), num(20, "line 20"), "[Lines 19 to 20 of the file's 20 lines.]"]);
    });

    test("a limit over 2000 is held to 2000", async () => {
      const result = await fake({ big: linesOf(3000, () => "x") }).read({ path: "big", limit: 2500 });
      expect(result.split("\n").at(-1)).toBe("[Lines 1 to 2000 of the file's 3000 lines. Read on with offset 2001.]");
    });

    test("the result stops before 32 KiB, and says where to read on", async () => {
      const result = await fake({ wide: linesOf(500, () => "x".repeat(199)) }).read({ path: "wide" });
      expect(Buffer.byteLength(result)).toBeLessThan(32 * 1024 + 200);
      const shown = result.split("\n").slice(0, -1);
      expect(shown.reduce((size, line) => size + Buffer.byteLength(line) + 1, 0)).toBeLessThanOrEqual(32 * 1024);
      expect(result.split("\n").at(-1)).toBe(`[Lines 1 to ${shown.length} of the file's 500 lines. Read on with offset ${shown.length + 1}.]`);
    });

    test("a 50,000-character line comes back as its first 2000 characters, marked cut", async () => {
      const result = await fake({ "min.js": "a".repeat(50_000) }).read({ path: "min.js" });
      expect(result).toBe(num(1, `${"a".repeat(2000)} [line cut: it has 50000 characters]`));
    });

    test("an offset past the end, and an offset or limit that isn't a whole number from 1, are errors", async () => {
      const ws = fake({ f: linesOf(3) });
      await expect(ws.read({ path: "f", offset: 4 })).rejects.toThrow("f has 3 lines, so offset 4 is past its end");
      for (const bad of [{ offset: 0 }, { offset: 1.5 }, { limit: 0 }, { limit: "5" }] as Record<string, Json>[]) {
        await expect(ws.read({ path: "f", ...bad })).rejects.toThrow(/must be a whole number from 1/);
      }
      await expect(ws.read({ path: "" })).rejects.toThrow("path must be a non-empty string");
    });

    test("a missing file says there's no file at the path", async () => {
      await expect(fake().read({ path: "notes/release.md" })).rejects.toThrow("there's no file at notes/release.md.");
    });

    test("a binary file gives its size and names run_command", async () => {
      const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13]);
      await expect(fake({ "logo.png": png }).read({ path: "logo.png" })).rejects.toThrow(/logo\.png isn't text: it's 12 bytes and holds a NUL byte\. Inspect it with run_command/);
      await expect(fake({ latin: Buffer.from([0x63, 0x61, 0x66, 0xe9]) }).read({ path: "latin" })).rejects.toThrow(/4 bytes that aren't valid UTF-8\. Inspect it with run_command/);
    });

    test("a file over 16 MiB says to search it with run_command", async () => {
      const ws = fake();
      ws.refuse(413, "the file is 17825792 bytes, over the 16777216-byte limit");
      await expect(ws.read({ path: "big.log" })).rejects.toThrow(/over the 16 MB limit.*Search it with run_command/);
    });

    test("any other refusal is an error holding the runtime's status", async () => {
      const ws = fake();
      ws.refuse(400, "Permission denied");
      await expect(ws.read({ path: "/etc/shadow" })).rejects.toThrow("the runtime answered 400: Permission denied");
    });
  });

  describe("write_file", () => {
    test("writes the content as given, with what would break a heredoc, and names the path and size", async () => {
      const ws = fake();
      const content = 'Home is $HOME, not `pwd`.\nShe said "it\'s fine".\nEOF\nends with a backslash \\';
      const result = await ws.write({ path: "notes/release.md", content });
      const preview = await ws.read({ path: "notes/release.md" });
      expect(result).toBe(`Wrote ${Buffer.byteLength(content)} bytes to notes/release.md.\n${preview}`);
      expect(ws.text("notes/release.md")).toBe(content);
    });

    test("the write preview includes the last line at both limits", async () => {
      const ws = fake();
      const content = "x\n".repeat(98) + ("é".repeat(974) + "!\n").repeat(2);
      const result = await ws.write({ path: "exact", content });
      expect(result).toBe(`Wrote 4096 bytes to exact.\n${await ws.read({ path: "exact" })}`);
    });

    test("the write result omits large files by byte or line count without shortening the write", async () => {
      const ws = fake();
      for (const content of ["é".repeat(2049), "a\n".repeat(101)]) {
        expect(await ws.write({ path: "large", content })).toBe(`Wrote ${Buffer.byteLength(content)} bytes to large.`);
        expect(ws.text("large")).toBe(content);
      }
    });

    test("writes UTF-8, and an empty file", async () => {
      const ws = fake();
      await ws.write({ path: "u", content: "é ✓ 😀" });
      expect(ws.files.get("u")).toEqual(Buffer.from("é ✓ 😀", "utf8"));
      expect(await ws.write({ path: "e", content: "" })).toBe("Wrote 0 bytes to e.");
    });

    test("content over 16 MiB is refused without calling the runtime", async () => {
      const ws = fake();
      await expect(ws.write({ path: "big", content: "x".repeat(16 * 2 ** 20 + 1) })).rejects.toThrow(/over the 16 MB limit/);
      expect(ws.calls).toEqual([]);
    });

    test("content that isn't a string is refused, and a refusal holds the runtime's status", async () => {
      const ws = fake();
      await expect(ws.write({ path: "a" })).rejects.toThrow("content must be a string");
      ws.refuse(400, "Read-only file system");
      await expect(ws.write({ path: "/etc/jen-probe", content: "x" })).rejects.toThrow("the runtime answered 400: Read-only file system");
    });
  });

  describe("edit_file", () => {
    test("one match changes that and nothing else", async () => {
      const ws = fake({ "settings.conf": "a = 1\ncache_ttl = 300\nb = 2\n" });
      await ws.edit({ path: "settings.conf", old_string: "cache_ttl = 300", new_string: "cache_ttl = 900" });
      expect(ws.text("settings.conf")).toBe("a = 1\ncache_ttl = 900\nb = 2\n");
    });

    test("a string not in the file is an error saying the match must be exact, and the file is unchanged", async () => {
      const ws = fake({ f: "  indented\n" });
      await expect(ws.edit({ path: "f", old_string: "indented\n  ", new_string: "x" })).rejects.toThrow(
        "old_string isn't in f. It must match the file exactly, whitespace and indentation included, and without read_file's line numbers.",
      );
      expect(ws.text("f")).toBe("  indented\n");
      expect(ws.calls.map((c) => c.op)).toEqual(["read"]);
    });

    test("three matches without replace_all is an error saying 3, and the file is unchanged", async () => {
      const ws = fake({ f: "x\nx\nx\n" });
      await expect(ws.edit({ path: "f", old_string: "x", new_string: "y" })).rejects.toThrow(
        "old_string matches 3 times in f. Include more of the surrounding text to make it match once, or set replace_all to replace every match.",
      );
      expect(ws.text("f")).toBe("x\nx\nx\n");
    });

    test("replace_all replaces all three, and says 3 with the path", async () => {
      const ws = fake({ f: "x\nx\nx\n" });
      expect(await ws.edit({ path: "f", old_string: "x", new_string: "y", replace_all: true })).toBe("Replaced 3 matches in f.");
      expect(ws.text("f")).toBe("y\ny\ny\n");
    });

    test("the replacement text isn't a pattern", async () => {
      const ws = fake({ f: "price: X\n" });
      await ws.edit({ path: "f", old_string: "X", new_string: "$& and $1 and $$" });
      expect(ws.text("f")).toBe("price: $& and $1 and $$\n");
    });

    test("an empty old_string says to use write_file, and the same strings say there's nothing to change, before any call", async () => {
      const ws = fake({ f: "x\n" });
      await expect(ws.edit({ path: "f", old_string: "", new_string: "y" })).rejects.toThrow(/old_string is empty\. .*use write_file/);
      await expect(ws.edit({ path: "f", old_string: "x", new_string: "x" })).rejects.toThrow("new_string is the same as old_string");
      expect(ws.calls).toEqual([]);
    });

    test("a missing file says so and names write_file, and a binary file isn't edited", async () => {
      const ws = fake({ bin: Buffer.from([1, 0, 2]) });
      await expect(ws.edit({ path: "nope", old_string: "a", new_string: "b" })).rejects.toThrow("there's no file at nope. To create it, use write_file.");
      await expect(ws.edit({ path: "bin", old_string: "\u0001", new_string: "b" })).rejects.toThrow(/isn't text/);
      expect(ws.calls.map((c) => c.op)).toEqual(["read", "read"]);
    });

    test("a one-line edit on line 50 of 100 shows the path and lines 46 to 54", async () => {
      const ws = fake({ f: linesOf(100) });
      const result = await ws.edit({ path: "f", old_string: "line 50\n", new_string: "fifty\n" });
      expect(result.split("\n")).toEqual(["Edited f:", ...[46, 47, 48, 49].map((n) => num(n, `line ${n}`)), num(50, "fifty"), ...[51, 52, 53, 54].map((n) => num(n, `line ${n}`))]);
    });

    test("the edited lines span what new_string reaches, at most 40 lines in all, each cut at 2000 characters", async () => {
      const ws = fake({ f: linesOf(10) });
      const result = await ws.edit({ path: "f", old_string: "line 2", new_string: "two\nmore" });
      expect(result.split("\n")).toEqual(["Edited f:", num(1, "line 1"), num(2, "two"), num(3, "more"), ...[3, 4, 5, 6].map((n) => num(n + 1, `line ${n}`))]);
      const tall = fake({ f: linesOf(200) });
      const shown = (await tall.edit({ path: "f", old_string: "line 100\n", new_string: linesOf(60, (n) => `new ${n}`) })).split("\n");
      expect(shown).toHaveLength(41);
      expect(shown[1]).toBe(num(96, "line 96"));
      const wide = fake({ f: "a\nb\n" });
      expect(await wide.edit({ path: "f", old_string: "b", new_string: "w".repeat(3000) })).toBe(`Edited f:\n${num(1, "a")}\n${num(2, `${"w".repeat(2000)} [line cut: it has 3000 characters]`)}`);
    });

    test("an edit at the start, and one that empties the file, show their lines", async () => {
      const ws = fake({ f: "only\n" });
      expect(await ws.edit({ path: "f", old_string: "only", new_string: "first" })).toBe(`Edited f:\n${num(1, "first")}`);
      expect(await ws.edit({ path: "f", old_string: "first\n", new_string: "" })).toBe(`Edited f:\n${num(1, "")}`);
      expect(ws.text("f")).toBe("");
    });

    test("a byte-order mark is kept", async () => {
      const ws = fake({ f: Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from("a = 1\n")]) });
      await ws.edit({ path: "f", old_string: "1", new_string: "2" });
      expect(ws.files.get("f")).toEqual(Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from("a = 2\n")]));
    });
  });

  test("each file tool's description says what it does and its limits", () => {
    const [, , read, write, edit] = tools();
    expect(read!.description).toMatch(/number and a tab/);
    expect(read!.description).toMatch(/2000 lines and 32 KB/);
    expect(read!.description).toMatch(/offset to read on from/);
    expect(read!.description).toMatch(/run_command/);
    expect(write!.description).toMatch(/creating its folders/);
    expect(write!.description).toMatch(/16 MB/);
    expect(edit!.description).toMatch(/exactly, whitespace and indentation included, and without read_file's line numbers/);
    expect(edit!.description).toMatch(/replace_all/);
  });
});
