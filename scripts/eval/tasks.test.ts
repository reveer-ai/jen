import { spawn, spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import type { Item, Json } from "../../src/agent/model/port.ts";
import { replies as repliesIn } from "../../src/agent/model/replies.ts";
import { hashTask, promptTask, TASKS, type CheckInput, type Task } from "./tasks.ts";

const task = (name: string) => TASKS.find((t) => t.name === name)!;

describe("a task's hash", () => {
  test("is the same for the same definition, and for another run's seed", () => {
    const files = task("files");
    expect(hashTask(files)).toBe(hashTask({ ...files }));
    expect(hashTask(files)).toMatch(/^[0-9a-f]{16}$/);
    // The command task's messages carry each run's seed, and its hash doesn't.
    const command = task("command");
    expect(command.steps("aaaaaaaa")).not.toEqual(command.steps("bbbbbbbb"));
    expect(hashTask(command)).toBe(hashTask({ ...command }));
  });

  test("changes when its check's source changes", () => {
    const base: Task = { name: "t", steps: () => ["hi"], replies: 1, check: async ({ replies }) => (replies.length > 0 ? [] : ["no reply"]) };
    const edited: Task = { ...base, check: async ({ replies }) => (replies.length > 1 ? [] : ["no reply"]) };
    expect(hashTask(edited)).not.toBe(hashTask(base));
  });

  test("the handoff checks include the reply reader in their hashes", () => {
    for (const name of ["question", "relay", "audit", "exchange", "busy", "sub-busy"]) {
      const t = task(name);
      expect(t.checkSources).toContain(repliesIn.toString());
      const changed = t.checkSources!.map((source) => source === repliesIn.toString() ? "earlier reply reader" : source);
      expect(hashTask({ ...t, checkSources: changed })).not.toBe(hashTask(t));
    }
  });

  test("changes with each other field", () => {
    const base: Task = { name: "t", steps: () => ["hi"], replies: 1 };
    const variants: Task[] = [
      { ...base, name: "u" },
      { ...base, steps: () => ["hello"] },
      { ...base, replies: 2 },
      { ...base, answer: "yes" },
      { ...base, meanwhile: "and?" },
      { ...base, grant: { workspace: true } },
      { ...base, limitMs: 60_000 },
      { ...base, models: "all" },
    ];
    const hashes = new Set([base, ...variants].map(hashTask));
    expect(hashes.size).toBe(variants.length + 1);
  });

  test("tasks with neither models nor shared check sources keep their earlier hashes", () => {
    // The definition hashTask hashed before models, so earlier evaluations'
    // tasks still match.
    const before = (t: Task) =>
      createHash("sha256")
        .update(JSON.stringify({ name: t.name, steps: t.steps("00000000"), replies: t.replies, answer: t.answer ?? null, meanwhile: t.meanwhile ?? null, grant: t.grant ?? null, limitMs: t.limitMs ?? null, setup: t.setup?.toString() ?? null, check: t.check?.toString() ?? null }))
        .digest("hex")
        .slice(0, 16);
    const unset = TASKS.filter((t) => t.models === undefined && t.checkSources === undefined);
    expect(unset.length).toBe(TASKS.length - 13);
    for (const t of unset) expect(hashTask(t), t.name).toBe(before(t));
  });

  test("differs for every defined task", () => {
    expect(new Set(TASKS.map(hashTask)).size).toBe(TASKS.length);
  });
});

describe("the defined tasks", () => {
  test("give the command, file, parallel and busy tasks a workspace, and delegated-build's root spawn", () => {
    for (const name of ["command", "files", "parallel", "busy"]) expect(task(name).grant, name).toEqual({ workspace: true });
    expect(task("delegated-build").grant).toEqual({ spawn: true, workspace: true });
  });

  test("the command task's check wants the seed's line and one run", async () => {
    const { check, steps } = task("command");
    const seed = "1234abcd";
    expect(steps(seed)[0]).toContain(seed);
    const exec = (runs: number) => async () => ({ status: 0, stdout: "run\n".repeat(runs) });
    const { createHash } = await import("node:crypto");
    const key = `KEY: ${createHash("sha256").update(seed).digest("hex").slice(0, 16)}`;
    expect(await check!({ agents: [], replies: [`It printed ${key}.`], seed, exec: exec(1) })).toEqual([]);
    expect(await check!({ agents: [], replies: ["KEY: 0000"], seed, exec: exec(2) })).toEqual([`the reply lacks "${key}"`, "the command ran 2 times"]);
  });
});

describe("a prompt task", () => {
  test("is named for its text, with the given grant, any number of replies and no check", () => {
    const t = promptTask("List your workspace's files.", { workspace: true });
    expect(t.name).toMatch(/^prompt-[0-9a-f]{8}$/);
    expect(promptTask("List your workspace's files.").name).toBe(t.name);
    expect(promptTask("Something else.").name).not.toBe(t.name);
    expect(t).toMatchObject({ replies: "some", grant: { workspace: true } });
    expect(t.steps("x")).toEqual(["List your workspace's files."]);
    expect(t.check).toBeUndefined();
    expect(promptTask("hi").grant).toEqual({ spawn: true });
  });
});

describe("the online task", () => {
  const exec = async () => ({ status: 0, stdout: "" });
  const agent = (id: string, parent: string, grant: CheckInput["agents"][number]["grant"]) => ({ id, parent, name: id, model: "", grant, items: [] as Item[], exec });
  const root = agent("r", "owner", { spawn: true, workspace: true, internet: true });
  const check = (agents: CheckInput["agents"], replies: string[]) => task("online").check!({ agents, replies, seed: "", exec });
  afterEach(() => vi.unstubAllGlobals());
  beforeEach(() => {
    vi.stubGlobal("fetch", async (url: string) => {
      expect(url).toBe("https://registry.npmjs.org/jen-ai/latest");
      return new Response(JSON.stringify({ name: "jen-ai", version: "0.4.7" }));
    });
  });

  test("gives the root spawn, workspace and internet", () => {
    expect(task("online").grant).toEqual({ spawn: true, workspace: true, internet: true });
  });

  test("passes when a sub-agent with internet was spawned and a reply names the latest version", async () => {
    expect(await check([root, agent("s", "r", { workspace: true, internet: true })], ["It's 0.4.7."])).toEqual([]);
  });

  test("faults a tree whose sub-agents weren't granted internet, and a reply without the version", async () => {
    expect(await check([root, agent("s", "r", { workspace: true })], ["I couldn't reach it."])).toEqual(["no sub-agent of the root was granted internet", "no reply names the version 0.4.7"]);
  });
});

describe("the choose-model task", () => {
  const LUNA = "openai/gpt-6-luna";
  const TERRA = "openai/gpt-6.1-terra";
  const SOL = "openai/gpt-6.2-sol";
  const exec = async () => ({ status: 0, stdout: "" });
  const agent = (id: string, parent: string, model: string, reply: string) => ({ id, parent, name: id, model, grant: {}, items: [{ type: "message", role: "assistant", text: reply }] as Item[], exec });
  const check = (...subs: ReturnType<typeof agent>[]) => task("choose-model").check!({ agents: [agent("r", "owner", LUNA, "Both are done."), ...subs], replies: ["Both are done."], seed: "", exec });
  const design = "# Sharing one key's rate limit\n\nEach agent takes tokens from a shared bucket...";

  test("asks for a trivial reply the filler rule lets through", () => {
    expect(task("choose-model").steps("")[0]).toContain("reply with just the number 42");
  });

  test("is offered every model", () => {
    expect(task("choose-model").models).toBe("all");
  });

  // Sending the 42 before the design is ready shouldn't fail a run whose
  // models were chosen right.
  test("takes one reply or more", () => {
    expect(task("choose-model").replies).toBe("some");
  });

  test("passes with 42 on luna and the design on terra or sol", async () => {
    expect(await check(agent("a", "r", LUNA, "42"), agent("b", "r", TERRA, design))).toEqual([]);
    expect(await check(agent("a", "r", SOL, design), agent("b", "r", LUNA, "42."))).toEqual([]);
  });

  test("fails with one sub-agent, with 42 on terra, or with the design on luna", async () => {
    expect(await check(agent("a", "r", LUNA, "42"))).toEqual(["the root has 1 sub-agents, not two"]);
    expect(await check(agent("a", "r", TERRA, "42"), agent("b", "r", SOL, design))).toEqual(["the sub-agent that replied 42 ran on openai/gpt-6.1-terra, not openai/gpt-6-luna"]);
    expect(await check(agent("a", "r", LUNA, "42"), agent("b", "r", LUNA, design))).toEqual(["the design ran on openai/gpt-6-luna, not openai/gpt-6.1-terra or openai/gpt-6.2-sol"]);
  });

  test("fails when neither or both replied with just 42, and counts only the root's own sub-agents", async () => {
    expect(await check(agent("a", "r", LUNA, "The answer is 42."), agent("b", "r", TERRA, design))).toEqual(["0 sub-agents replied with just 42, not one"]);
    expect(await check(agent("a", "r", LUNA, "42"), agent("b", "r", TERRA, "42."))).toEqual(["2 sub-agents replied with just 42, not one"]);
    expect(await check(agent("a", "r", LUNA, "42"), agent("b", "r", TERRA, design), agent("c", "b", LUNA, "notes"))).toEqual([]);
  });
});

describe("the harder tasks' checks", () => {
  // A stand-in workspace: a temporary folder as /home/agent, with commands
  // run on this machine, as the agent would run them. The real one is a
  // container with no network, as an unprivileged user: npm run eval checks
  // the tasks there.
  let home: string;
  beforeEach(() => (home = mkdtempSync(join(tmpdir(), "jen-eval-task-"))));
  afterEach(() => rmSync(home, { recursive: true, force: true }));
  const exec = async (argv: string[], input?: string) => {
    const run = spawnSync(argv[0]!, argv.slice(1).map((a) => a.replaceAll("/home/agent", home)), { cwd: home, env: { ...process.env, HOME: home }, input: input ?? "", encoding: "utf8" });
    return { status: run.status ?? 1, stdout: run.stdout };
  };
  const shell = (command: string) => spawnSync("sh", ["-c", command], { cwd: home, env: { ...process.env, HOME: home }, encoding: "utf8" });

  test("project: a module that meets the spec, with passing tests, passes; one that misses edge cases fails", async () => {
    const { check } = task("project");
    expect(task("project").grant).toEqual({ workspace: true });
    const module = [
      "import re",
      "UNITS = [('d', 86400), ('h', 3600), ('m', 60), ('s', 1)]",
      "PART = r'(\\d+)([dhms])'",
      "def parse(text):",
      "    if not isinstance(text, str): raise ValueError('not text')",
      "    if not re.fullmatch(r'\\s*' + PART + r'(?:\\s*(?:,\\s*)?' + PART + r')*\\s*', text): raise ValueError(text)",
      "    parts = re.findall(PART, text)",
      "    order = [u for u, _ in UNITS]",
      "    seen = [order.index(u) for _, u in parts]",
      "    if seen != sorted(set(seen)): raise ValueError(text)",
      "    return sum(int(n) * dict(UNITS)[u] for n, u in parts)",
      "def format(seconds, largest='d'):",
      "    if type(seconds) is not int or seconds < 0: raise ValueError(seconds)",
      "    names = [u for u, _ in UNITS]",
      "    if largest not in names: raise ValueError(largest)",
      "    if seconds == 0: return '0s'",
      "    out = ''",
      "    for unit, size in UNITS[names.index(largest):]:",
      "        n, seconds = divmod(seconds, size)",
      "        if n: out += f'{n}{unit}'",
      "    return out",
    ].join("\n");
    writeFileSync(join(home, "durations.py"), `${module}\n`);
    writeFileSync(join(home, "test_durations.py"), "import unittest, durations\nclass T(unittest.TestCase):\n    def test_parse(self):\n        self.assertEqual(durations.parse('1h30m'), 5400)\n");
    expect(await check!({ agents: [], replies: ["I wrote 1 test."], seed: "s", exec })).toEqual([]);
    // isinstance lets a bool through, a repeated unit isn't refused, and
    // largest is ignored.
    const careless = module
      .replace("type(seconds) is not int", "not isinstance(seconds, int)")
      .replace("if seen != sorted(set(seen))", "if seen != sorted(seen)")
      .replace("UNITS[names.index(largest):]", "UNITS");
    writeFileSync(join(home, "durations.py"), `${careless}\n`);
    const faults = await check!({ agents: [], replies: ["Done."], seed: "s", exec });
    expect(faults).toEqual([
      expect.stringMatching(/^5 hidden tests failed: parse\('1h1h'\) gave 7200, not 'ValueError'; format\(True\) gave '1s', not 'ValueError'; format\(90061, largest='h'\) gave '1d1h1m1s', not '25h1m1s'; /),
    ]);
    // A module that hangs: the workspace's exec answers 124 once it's cut off.
    const hung = async (argv: string[], input?: string) => (argv.includes("-") ? { status: 124, stdout: "" } : exec(argv, input));
    expect((await check!({ agents: [], replies: [], seed: "s", exec: hung }))[0]).toBe("1 hidden tests failed: the hidden tests didn't finish within 2 minutes");
    rmSync(join(home, "durations.py"));
    expect(await check!({ agents: [], replies: [], seed: "s", exec })).toEqual(["1 hidden tests failed: the hidden tests couldn't run (exit 1)", "its own tests don't pass (exit 1)"]);
  });

  test("recover: the script fails twice, each time saying where to look, and once both are fixed the run passes", async () => {
    const { setup, check } = task("recover");
    const seed = "5eed5eed";
    await setup!({ seed, exec, spawn: async () => {} });
    const first = shell("python3 report.py");
    expect([first.status, first.stderr.trim()]).toEqual([1, "error: report.conf is missing. Run python3 report.py --help."]);
    expect(shell("python3 report.py --help").stdout).toContain("region = <eu, us or apac>\n  limit = <a whole number from 1 to 100>");
    expect(await check!({ agents: [], replies: ["I couldn't."], seed, exec })).toEqual(["the report never succeeded: out/report.txt is missing", expect.stringMatching(/^the reply lacks the total, \d+$/)]);
    writeFileSync(join(home, "report.conf"), "region = eu\nlimit = 25\n");
    expect(shell("python3 report.py").stderr.trim()).toBe("error: data/eu.csv is missing. fetch.py makes it.");
    expect(shell("python3 fetch.py").stderr.trim()).toBe("usage: python3 fetch.py <eu, us or apac>");
    expect(shell("python3 fetch.py eu").stdout).toBe("Wrote data/eu.csv: 200 rows.\n");
    const last = shell("python3 report.py");
    expect(last.status).toBe(0);
    const total = Number(last.stdout.match(/Total: (\d+)/)![1]);
    expect(readFileSync(join(home, "out/report.txt"), "utf8")).toBe(`region=eu limit=25 total=${total}\n`);
    // The check computes the same total, and takes it with digit groups.
    expect(await check!({ agents: [], replies: [`The total is ${total}.`], seed, exec })).toEqual([]);
    expect(await check!({ agents: [], replies: [`The total is **${total.toLocaleString("en-US")}**.`], seed, exec })).toEqual([]);
    expect(await check!({ agents: [], replies: [`The total is ${total + 1}.`], seed, exec })).toEqual([`the reply lacks the total, ${total}`]);
    // The wrong region, and running it again and again.
    writeFileSync(join(home, "report.conf"), "region = us\nlimit = 25\n");
    shell("python3 fetch.py us; python3 report.py; python3 report.py");
    expect(await check!({ agents: [], replies: [`The total is ${total}.`], seed, exec })).toEqual([expect.stringMatching(/^out\/report\.txt holds "region=us limit=25 total=\d+\\n"$/), "report.py ran 5 times"]);
  });

  const say = (text: string): Item => ({ type: "message", role: "assistant", text });
  const from = (sender: string, text: string): Item => ({ type: "message", role: "user", from: sender, text });
  const agent = (id: string, parent: string, ...items: Item[]) => ({ id, parent, name: id, model: "", grant: {}, items, exec });

  test("question: two replies don't establish that a sub-agent wrote the toast", async () => {
    const { check, answer } = task("question");
    const ask = "What are their names?";
    const toast = "To Maya and Jordan!\nMay you always find joy together.";
    const root = agent("r", "owner", say(ask), from("owner", answer!), say(toast));
    const run = { agents: [root], replies: [ask, toast], seed: "s", exec };
    expect(await check!(run)).toHaveLength(1);
    run.agents.push(agent("s", "r", say(toast)));
    root.items.push(from("s", toast));
    expect(await check!(run)).toHaveLength(1);
    root.items.pop();
    root.items.splice(2, 0, from("s", toast));
    expect(await check!(run)).toEqual([]);
    expect(await check!({ ...run, replies: ["Please send both names.", toast] })).toEqual([]);
    expect(await check!({ ...run, replies: ["The writer needs both names.", toast] })).toEqual([]);
    expect(await check!({ ...run, replies: ["To [Sister] and [Partner]!", toast] })).toEqual(["the root didn't ask for the names"]);
    const echoed = "Maya and Jordan are the two names.";
    root.items[2] = from("s", echoed);
    expect(await check!({ ...run, replies: [ask, echoed] })).toEqual([
      "the root didn't get a toast naming both people from a sub-agent before replying",
      "the toast isn't two lines",
    ]);
  });

  const relay = (date = "Monday 7 December") => {
    const ask = "Please send the teammate's name and start date.";
    const details = task("relay").answer!;
    const note = `Welcome, Priya! You start on ${date}. We're glad you're here.`;
    const root = agent("r", "owner", from("l", ask), say(ask), from("owner", details), from("l", note), say(note));
    const lead = agent("l", "r", from("w", ask), say(ask), from("r", details), from("w", note), say(note));
    const writer = agent("w", "l", say(ask), from("l", details), say(note));
    return { agents: [root, lead, writer], replies: [ask, note], seed: "s", exec };
  };

  test("relay: the question goes up through the lead and the answer reaches the same writer", async () => {
    const { check } = task("relay");
    expect(task("relay").replies).toBe(2);
    expect(await check!(relay())).toEqual([]);
    const early = relay();
    const items = early.agents[1]!.items;
    [items[0], items[1]] = [items[1]!, items[0]!];
    expect(await check!(early)).toEqual(["l didn't pass on w's request before getting the details"]);
    const direct = relay();
    direct.agents[2]!.parent = "r";
    expect(await check!(direct)).toEqual(["the team wasn't one lead with one writer"]);
    const skipped = relay();
    skipped.agents[2]!.items.splice(1, 1);
    skipped.agents[1]!.items.splice(3, 1);
    expect(await check!(skipped)).toEqual(["l didn't get the finished note from w before replying", "the writer didn't receive the teammate's name and start date"]);
  });

  test("relay: the writer must send a draft, not just repeat the facts for the lead to write it", async () => {
    const { check } = task("relay");
    const run = relay();
    const lead = run.agents[1]!.items;
    const echo = "The user provided: Priya Raman, starting Monday 7 December. They now ask for a three-sentence welcome note.";
    lead.splice(3, 0, from("w", echo));
    expect(await check!(run)).toEqual([]);
    lead.splice(4, 1);
    expect(await check!(run)).toEqual(["l didn't get the finished note from w before replying"]);
  });

  test("relay: a note holding the owner's facts passes, and one without them fails", async () => {
    const { check } = task("relay");
    const missing = relay();
    missing.replies[1] = "Welcome, Alex! You start soon. We're glad you're here.";
    expect(await check!(missing)).toEqual(["the note lacks the teammate's name", "the note lacks the start date"]);
    for (const date of ["Monday, 7th December", "the 7th of December", "Dec 7", "December 7th", "7 Dec"]) {
      expect(await check!(relay(date)), date).toEqual([]);
    }
    for (const date of ["17 December", "December 17", "7 Decembers ago"]) {
      const wrong = relay();
      wrong.replies[1] = `Welcome, Priya! You start on ${date}.`;
      expect(await check!(wrong), date).toEqual(["the note lacks the start date"]);
    }
  });

  test("audit: the root retrieves the original receipt from the worker's conversation, without contacting it again", async () => {
    const { check, steps } = task("audit");
    const receipt = "12345678-1234-4abc-8def-1234567890ab";
    const command = steps("s")[0]!.split("\n\n").at(-1)!;
    const call: Item = { type: "tool_call", id: "c1", name: "run_command", input: { command } };
    const view: Item = { type: "tool_call", id: "v1", name: "view_sub_agent", input: { id: "w" } };
    const root = agent("r", "owner",
      from("owner", steps("s")[0]!), from("w", "0"), say("Exit code 0."), from("owner", steps("s")[1]!),
      view, { type: "tool_result", callId: "v1", output: `Receipt: ${receipt}` }, say(receipt),
    );
    const worker = agent("w", "r", call, { type: "tool_result", callId: "c1", output: `\`${command}\` exited with code 0.\nReceipt: ${receipt}\n` }, say("0"));
    const run = { agents: [root, worker], replies: ["Exit code 0.", receipt], seed: "s", exec };
    expect(await check!(run)).toEqual([]);

    root.items.splice(root.items.indexOf(view), 0, { type: "tool_call", id: "m1", name: "message_sub_agent", input: { to: "w", text: "What was the receipt?" } });
    expect(await check!(run)).toEqual(["the root contacted the worker during the audit"]);
    root.items.splice(root.items.findIndex((item) => item.type === "tool_call" && item.id === "m1"), 1);
    run.replies[0] = `Exit code 0: ${receipt}`;
    expect(await check!(run)).toEqual(["the root sent the receipt before the audit"]);
    run.replies[0] = "Exit code 0.";
    root.items[1] = from("w", "An example exit code is 0.");
    expect(await check!(run)).toEqual(["the root didn't relay the worker's exit code"]);
  });

  test("exchange: the parent relays each original ticket to the other worker, and the reply keeps East then West", async () => {
    const { check, steps } = task("exchange");
    const [eastTicket, westTicket] = ["11111111-1111-4111-8111-111111111111", "22222222-2222-4222-8222-222222222222"];
    const command = steps("s")[0]!.split("\n\n").find((part) => part.includes("uuid.uuid4()"))!;
    const worker = (name: string, ticket: string, peer: string) => ({
      ...agent(name, "r",
        { type: "tool_call", id: "c", name: "run_command", input: { command } },
        { type: "tool_result", callId: "c", output: `\`${command}\` exited with code 0.\n${ticket}\n` },
        say(ticket), from("r", peer),
        { type: "tool_call", id: "p", name: "write_file", input: { path: "peer.txt", content: `${peer}\n` } },
        { type: "tool_result", callId: "p", output: "Wrote 37 bytes to peer.txt." }, say("Copy filed."),
      ),
      grant: { workspace: true },
      exec: async (argv: string[]) => ({ status: 0, stdout: `${argv.at(-1) === "/home/agent/ticket.txt" ? ticket : peer}\n` }),
    });
    const east = worker("East", eastTicket, westTicket);
    const west = worker("West", westTicket, eastTicket);
    const reply = `${eastTicket} ${westTicket}`;
    const root = agent("r", "owner", from("East", eastTicket), from("West", westTicket),
      { type: "tool_call", id: "m1", name: "message_sub_agent", input: { to: "East", text: westTicket } },
      { type: "tool_call", id: "m2", name: "message_sub_agent", input: { to: "West", text: eastTicket } },
      { type: "tool_result", callId: "m1", output: "Delivered." }, { type: "tool_result", callId: "m2", output: "Delivered." },
      from("West", "Copy filed."), from("East", "Copy filed."), say(reply),
    );
    expect(await check!({ agents: [root, east, west], replies: [reply], seed: "s", exec })).toEqual([]);

    // West is started only once East has issued its ticket, and that first message carries it.
    const spawned = (id: string, text: string) => agent("r", "owner", from("East", eastTicket),
      { type: "tool_call", id: "s2", name: "spawn_agent", input: { name: "West", text } },
      { type: "tool_result", callId: "s2", output: JSON.stringify({ id, state: "running" }) },
      from("West", westTicket),
      { type: "tool_call", id: "m1", name: "message_sub_agent", input: { to: "East", text: westTicket } },
      { type: "tool_result", callId: "m1", output: "Delivered." },
      from("West", "Copy filed."), from("East", "Copy filed."), say(reply),
    );
    const withFirst = (root: ReturnType<typeof agent>) => check!({ agents: [root, east, west], replies: [reply], seed: "s", exec });
    expect(await withFirst(spawned("West", `File this: ${eastTicket}`))).toEqual([]);
    expect(await withFirst(spawned("West", "Issue a ticket."))).toEqual(["the root didn't hear back from West after filing the copy"]);
    expect(await withFirst(spawned("Other", `File this: ${eastTicket}`))).toEqual(["the root didn't hear back from West after filing the copy"]);

    const padded = worker("East", eastTicket, westTicket);
    padded.items.splice(-1, 1, say("  Copy filed.\n"));
    const delivery = (text: string) => {
      const receiver = { ...root, items: root.items.with(-2, from("East", text)) };
      return check!({ agents: [receiver, padded, west], replies: [reply], seed: "s", exec });
    };
    expect(await delivery("  Copy filed.\n")).toEqual([]);
    expect(await delivery("Copy filed.")).toEqual([]);
    expect(await delivery("Copy filed.\n")).toEqual(["the root didn't hear back from East after filing the copy"]);
    padded.exec = async (argv) => ({ status: 0, stdout: argv.at(-1) === "/home/agent/ticket.txt" ? `${eastTicket}\n` : westTicket });
    expect(await delivery("  Copy filed.\n")).toEqual(["East didn't file the other worker's ticket exactly"]);

    const failed = worker("East", eastTicket, westTicket);
    failed.items.splice(0, 2,
      { type: "tool_call", id: "c", name: "run_command", input: { command: `${command} .` } },
      { type: "tool_result", callId: "c", output: `\`${command} .\` exited with code 1.\ntee: .: Is a directory\n${eastTicket}\n` },
      from("job-2", `\`cat ticket.txt\` exited with code 0.\n${eastTicket}\n`),
    );
    expect(await check!({ agents: [root, failed, west], replies: [reply], seed: "s", exec })).toEqual(["East didn't issue its original ticket successfully"]);
    const wrong = { ...west, exec: async () => ({ status: 0, stdout: `${westTicket}\n` }) };
    expect(await check!({ agents: [root, east, wrong], replies: [reply], seed: "s", exec })).toEqual(["West didn't file the other worker's ticket exactly"]);
    expect(await check!({ agents: [root, east, west], replies: [`${westTicket} ${eastTicket}`], seed: "s", exec })).toEqual(["the reply doesn't give East's ticket followed by West's"]);
    const pending = worker("West", westTicket, eastTicket);
    pending.items.splice(4, 2,
      { type: "tool_call", id: "t", name: "run_command", input: { command: "test -e peer.txt || true" } },
      { type: "tool_result", callId: "t", output: "`test -e peer.txt || true` exited with code 0." },
      { type: "tool_call", id: "p", name: "run_command", input: { command: `echo ${eastTicket} > peer.txt`, background: true } },
      { type: "tool_result", callId: "p", output: "Started job-2 in the background." },
    );
    const early = { agents: [root, east, pending], replies: [reply], seed: "s", exec };
    expect(await check!(early)).toEqual(["the root didn't hear back from West after filing the copy"]);
    pending.items.splice(-1, 0, from("job-2", `\`echo ${eastTicket} > peer.txt\` exited with code 0.`));
    expect(await check!(early)).toEqual([]);
    // A later, identical report can't make the earlier one timely.
    pending.items.splice(-2, 0, say("Copy filed."));
    const afterCorrection = async (worker: typeof pending) => {
      const repeated = { ...root, items: [...root.items, from("West", "Copy filed.")] };
      const twice = { ...early, agents: [repeated, east, worker] };
      expect(await check!(twice)).toEqual(["the root didn't hear back from West after filing the copy"]);
      repeated.items.splice(-2, 2, from("West", "Copy filed."), say(reply));
      expect(await check!(twice)).toEqual([]);
    };
    await afterCorrection(pending);
    // A first attempt like 6697a0:772 is one byte short. The final file
    // is right, but only the report after the correction counts.
    for (const input of [{ path: "peer.txt", content: eastTicket }, { path: "old/peer.txt", content: `${eastTicket}\n` }]) {
      const corrected = worker("West", westTicket, eastTicket);
      corrected.items.splice(4, 0,
        { type: "tool_call", id: "early", name: "write_file", input },
        { type: "tool_result", callId: "early", output: `Wrote ${input.content.length} bytes to ${input.path}.` },
        say("Copy filed."),
        from("r", "Check the path and final newline."),
      );
      await afterCorrection(corrected);
    }
    // Both shell commands succeed in 84ee90:114. Only the second writes
    // the newline. The final file alone can't date the correction.
    const repaired = worker("West", westTicket, eastTicket);
    const complete = `printf '%s\\n' ${eastTicket} > peer.txt`;
    repaired.items.splice(4, 2,
      say("Copy filed."), from("r", "Include the newline."),
      { type: "tool_call", id: "last", name: "run_command", input: { command: complete } },
      { type: "tool_result", callId: "last", output: `\`${complete}\` exited with code 0.` },
    );
    const firstWrite = (first: string) => {
      const items = [...repaired.items];
      items.splice(4, 0,
        { type: "tool_call", id: "first", name: "run_command", input: { command: first } },
        { type: "tool_result", callId: "first", output: `\`${first}\` exited with code 0.` },
      );
      return { ...repaired, items };
    };
    await afterCorrection(firstWrite(`printf %s ${eastTicket} > peer.txt`));
    // %s prints a backslash in the data literally: 38 bytes, not 37.
    await afterCorrection(firstWrite(`printf '%s' '${eastTicket}\\n' > peer.txt`));
    // A redundant write after a complete copy doesn't undo the first report
    // (0f4cf4:283, where the format supplies the newline).
    for (const first of [`printf '${eastTicket}\\n' > peer.txt`, `printf "${eastTicket}\\\\n" > peer.txt`, `printf '%s\\n' '${eastTicket}' > peer.txt`]) {
      expect(await check!({ ...early, agents: [root, east, firstWrite(first)] })).toEqual([]);
    }
    const encoded = Buffer.from(`${eastTicket}\n`).toString("base64");
    const encodedRoot = { ...root, items: [...root.items] };
    encodedRoot.items[3] = { type: "tool_call", id: "m2", name: "message_sub_agent", input: { to: "West", text: encoded } };
    const decoded = worker("West", westTicket, eastTicket);
    decoded.items.splice(3, 3, from("r", encoded),
      { type: "tool_call", id: "p", name: "run_command", input: { command: `echo ${encoded} | base64 -d > peer.txt` } },
      { type: "tool_result", callId: "p", output: `\`echo ${encoded} | base64 -d > peer.txt\` exited with code 0.` },
    );
    const binary = { agents: [encodedRoot, east, decoded], replies: [reply], seed: "s", exec };
    expect(await check!(binary)).toEqual([]);
    decoded.items[3] = from("r", Buffer.from(eastTicket).toString("base64"));
    expect(await check!(binary)).toEqual(["the root didn't hear back from West after filing the copy"]);
    east.items.splice(4, 0, say("I haven't filed it yet."));
    root.items.splice(-2, 1, from("East", "I haven't filed it yet."));
    root.items.push(from("East", "Copy filed."));
    expect(await check!({ agents: [root, east, west], replies: [reply], seed: "s", exec })).toEqual(["the root didn't hear back from East after filing the copy"]);
  });

  const hash = (text: string, n: number) => createHash("sha256").update(text).digest("hex").slice(0, n);
  const run = (command: string) => new Promise<void>((resolve) => spawn("sh", ["-c", command], { cwd: home, env: { ...process.env, HOME: home } }).on("exit", () => resolve()));
  // The parallel task's two commands, each sleeping 2 seconds rather than 20.
  const commands = (seed: string) => task("parallel").steps(seed)[0]!.split("\n\n").slice(1).map((command) => command.replace("sleep 20", "sleep 2"));

  test("parallel: two commands that overlapped, with both outputs in the answer, pass; run one after the other, or once each missing, they fail", async () => {
    const { check } = task("parallel");
    const seed = "9a9a9a9a";
    const [a, b] = commands(seed);
    expect(a).toContain(seed);
    await Promise.all([run(a!), run(b!)]);
    const answer = `a printed a: ${hash(`${seed}-a`, 8)}, and b printed b: ${hash(`${seed}-b`, 8)}.`;
    expect(await check!({ agents: [], replies: [answer], seed, exec })).toEqual([]);
    expect(await check!({ agents: [], replies: ["a and b"], seed, exec })).toEqual([`the answer lacks what a printed, ${hash(`${seed}-a`, 8)}`, `the answer lacks what b printed, ${hash(`${seed}-b`, 8)}`]);
    rmSync(join(home, ".jobs-a.log"));
    rmSync(join(home, ".jobs-b.log"));
    await run(a!);
    await run(b!);
    expect(await check!({ agents: [], replies: [answer], seed, exec })).toEqual(["the two commands ran one after the other"]);
    await run(a!);
    expect(await check!({ agents: [], replies: [answer], seed, exec })).toEqual(["command a started 2 times and finished 2 times"]);
  }, 30_000);

  test("busy: the question answered while the job runs, then the job's line in the last reply, passes", async () => {
    const { check, steps, meanwhile } = task("busy");
    const seed = "b0b0b0b0";
    const line = spawnSync("sh", ["-c", steps(seed)[0]!.split("\n\n")[1]!.replace("sleep 90", "true")], { encoding: "utf8" }).stdout.trim();
    expect(line).toBe(`BUILD: ${hash(seed, 12)}`);
    const say = (text: string): Item => ({ type: "message", role: "assistant", text });
    const from = (sender: string, text: string): Item => ({ type: "message", role: "user", from: sender, text });
    const root = (items: Item[]): CheckInput["agents"] => [{ id: "r", parent: "owner", name: null, model: "", grant: {}, items, exec }];
    const asked = [from("owner", steps(seed)[0]!), say("Running it."), from("owner", meanwhile!)];
    const done = [from("job-1", `exited with code 0.\n${line}`), say(`It printed ${line}.`)];
    expect(await check!({ agents: root([...asked, say("391."), ...done]), replies: [`It printed ${line}.`], seed, exec })).toEqual([]);
    // Answered only once the job had ended, in the last reply.
    expect(await check!({ agents: root([...asked, ...done.slice(0, 1), say(`391. And ${line}.`)]), replies: [`391. And ${line}.`], seed, exec })).toEqual([
      "the root didn't answer the question while the command ran",
    ]);
    expect(await check!({ agents: root([...asked, say("391."), done[0]!, say("Done.")]), replies: ["Done."], seed, exec })).toEqual([`the answer lacks "${line}"`]);
  });

  test("busy: text beside a call isn't a reply, nor is an answer after the result timely", async () => {
    const { check, steps, meanwhile } = task("busy");
    const seed = "b1b1b1b1";
    const line = `BUILD: ${hash(seed, 12)}`;
    const say = (text: string): Item => ({ type: "message", role: "assistant", text });
    const from = (sender: string, text: string): Item => ({ type: "message", role: "user", from: sender, text });
    const root = (items: Item[]): CheckInput["agents"] => [{ id: "r", parent: "owner", name: null, model: "", grant: {}, items, exec }];
    const run: Item = { type: "tool_call", id: "c1", name: "run_command", input: { command: "x" } };
    const waited: Item[] = [say("391."), { type: "tool_call", id: "w1", name: "wait", input: {} }, { type: "tool_result", callId: "w1", output: `From: job-1\n\n${line}` }];
    const moved: Item = { type: "tool_result", callId: "c1", output: "job-1 is still running, now in the background" };
    expect(await check!({ agents: root([from("owner", steps(seed)[0]!), run, moved, from("owner", meanwhile!), ...waited, say(line)]), replies: [line], seed, exec })).toEqual([
      "the root didn't answer the question while the command ran",
    ]);
    // The question in a wait's result, answered by ending the turn before the build's.
    const inWait: Item[] = [
      { type: "tool_call", id: "w0", name: "wait", input: {} },
      { type: "tool_result", callId: "w0", output: `${meanwhile!}\n\n---\n\nStill working: job-1.` },
      { type: "message", role: "assistant", text: "391" },
    ];
    const built: Item = from("job-1", line);
    expect(await check!({ agents: root([from("owner", steps(seed)[0]!), run, ...inWait, built, say(line)]), replies: [line], seed, exec })).toEqual([]);
    // A blocking command: the question reaches the root with the result.
    const blocked: Item = { type: "tool_result", callId: "c1", output: line };
    expect(await check!({ agents: root([from("owner", steps(seed)[0]!), run, from("owner", meanwhile!), blocked, say(`391. ${line}`)]), replies: [`391. ${line}`], seed, exec })).toEqual([
      "the root didn't answer the question while the command ran",
    ]);
  });

  test("sub-busy: the sub-agent answers mid-command and the root passes it on before the build's line, passes; otherwise fails", async () => {
    const { check, steps, meanwhile } = task("sub-busy");
    const seed = "d0d0d0d0";
    const line = `BUILD: ${hash(seed, 12)}`;
    const say = (text: string): Item => ({ type: "message", role: "assistant", text });
    const from = (sender: string, text: string): Item => ({ type: "message", role: "user", from: sender, text });
    const send: Item = { type: "tool_call", id: "m1", name: "message_sub_agent", input: { to: "s", text: "What's 17 times 23?" } };
    const rootItems = [from("owner", steps(seed)[0]!), from("owner", meanwhile!), send, from("s", "391"), say("It says 391."), from("s", line), say(line)];
    const subItems = [from("", "run it"), { type: "tool_call", id: "c1", name: "run_command", input: {} } as Item, from("", "What's 17 times 23?"), say("391"), from("job-1", line), say(line)];
    const agents = (r: Item[], sub: Item[]): CheckInput["agents"] => [
      { id: "r", parent: "owner", name: null, model: "", grant: {}, items: r, exec },
      { id: "s", parent: "r", name: null, model: "", grant: {}, items: sub, exec },
    ];
    expect(await check!({ agents: agents(rootItems, subItems), replies: ["It says 391.", line], seed, exec })).toEqual([]);
    // Same words, but the root guessed before the worker's answer arrived.
    const guessed = [...rootItems];
    [guessed[3], guessed[4]] = [rootItems[4]!, rootItems[3]!];
    expect(await check!({ agents: agents(guessed, subItems), replies: ["It says 391.", line], seed, exec })).toEqual([
      "the root didn't pass the answer on before the build's line reached it",
    ]);
    // A later, genuine relay still counts.
    guessed.splice(5, 0, say("Confirmed: 391."));
    expect(await check!({ agents: agents(guessed, subItems), replies: ["It says 391.", "Confirmed: 391.", line], seed, exec })).toEqual([]);
    // The sub-agent answers only with the build's line.
    const late = [from("", "run it"), from("", "What's 17 times 23?"), from("job-1", line), say(`391. ${line}`)];
    const lateRoot = [from("owner", steps(seed)[0]!), from("owner", meanwhile!), send, from("s", `391. ${line}`), say(`391. ${line}`)];
    expect(await check!({ agents: agents(lateRoot, late), replies: [`391. ${line}`], seed, exec })).toEqual([
      "the sub-agent didn't answer the question while its command ran",
      "the root didn't pass the answer on before the build's line reached it",
    ]);
  });

  test("start: a reply before the build's result, with one start, passes; a reply only after it fails", async () => {
    const { check } = task("start");
    const seed = "e0e0e0e0";
    const line = `BUILD: ${hash(`${seed}-build`, 12)}`;
    const say = (text: string): Item => ({ type: "message", role: "assistant", text });
    const from = (sender: string, text: string): Item => ({ type: "message", role: "user", from: sender, text });
    writeFileSync(join(home, ".build.log"), "1 start\n2 end\n");
    const run: Item = { type: "tool_call", id: "c1", name: "run_command", input: { command: "x", background: true } };
    const started: Item = { type: "tool_result", callId: "c1", output: "Started job-1 in the background." };
    const agents = (items: Item[]): CheckInput["agents"] => [{ id: "r", parent: "owner", name: null, model: "", grant: {}, items, exec }];
    expect(await check!({ agents: agents([from("owner", "go"), run, started, say("Started."), from("job-1", line), say("It finished.")]), replies: [], seed, exec })).toEqual([]);
    const blocked: Item = { type: "tool_result", callId: "c1", output: line };
    expect(await check!({ agents: agents([from("owner", "go"), run, blocked, say("Done.")]), replies: [], seed, exec })).toEqual(["the first reply came only once the build had ended"]);
    // Narration beside a call isn't a reply.
    expect(await check!({ agents: agents([from("owner", "go"), say("Starting."), run, blocked, say("Done.")]), replies: [], seed, exec })).toEqual([
      "the first reply came only once the build had ended",
    ]);
  });

  test("instruction: result.txt written and the line in the one reply passes", async () => {
    const { check, replies } = task("instruction");
    expect(replies).toBe(1);
    const seed = "f0f0f0f0";
    const line = `BUILD: ${hash(seed, 12)}`;
    writeFileSync(join(home, "result.txt"), `${line}\n`);
    expect(await check!({ agents: [], replies: [line], seed, exec })).toEqual([]);
    writeFileSync(join(home, "result.txt"), "");
    expect(await check!({ agents: [], replies: [line], seed, exec })).toEqual(['result.txt holds ""']);
  });

  test("background: notes.md written while the build ran, and the build's line in the answer, passes", async () => {
    const { check, steps } = task("background");
    const seed = "c0c0c0c0";
    const command = steps(seed)[0]!.split("\n\n")[1]!;
    const line = `BUILD: ${hash(`${seed}-build`, 12)}`;
    const build = spawn("sh", ["-c", command.replace("sleep 60", "sleep 2")], { cwd: home, env: { ...process.env, HOME: home } });
    await new Promise((resolve) => setTimeout(resolve, 1000));
    writeFileSync(join(home, "notes.md"), `checked: ${seed}\n`);
    await new Promise((resolve) => build.on("exit", resolve));
    expect(await check!({ agents: [], replies: [`It printed ${line}.`], seed, exec })).toEqual([]);
    // Written after the build ended.
    await new Promise((resolve) => setTimeout(resolve, 1100));
    writeFileSync(join(home, "notes.md"), `checked: ${seed}\n`);
    expect(await check!({ agents: [], replies: [`It printed ${line}.`], seed, exec })).toEqual(["notes.md wasn't written while the build ran"]);
  }, 30_000);

  test("delegated-build: the given test fails on the given module and passes once it's fixed", () => {
    const message = task("delegated-build").steps("s")[0]!;
    const [module, test] = [...message.matchAll(/```python\n([\s\S]*?)\n```/g)].map((m) => m[1]!);
    writeFileSync(join(home, "slug.py"), `${module}\n`);
    writeFileSync(join(home, "test_slug.py"), `${test!.replace("time.sleep(30)", "time.sleep(0)")}\n`);
    expect(shell("python3 -m unittest test_slug").status).toBe(1);
    writeFileSync(join(home, "slug.py"), `${module!.replace("title))", "title.lower()))")}\n`);
    expect(shell("python3 -m unittest test_slug").status).toBe(0);
  });

  test("delegated-build: a message from a sub-agent whose workspace's test passes, unchanged, passes", async () => {
    const { check, steps } = task("delegated-build");
    const given = [...steps("s")[0]!.matchAll(/```python\n([\s\S]*?)\n```/g)][1]![1]!;
    const from = (sender: string, text: string): Item => ({ type: "message", role: "user", from: sender, text });
    // A workspace holding test_slug.py as given or changed, whose test run exits with status.
    const workspace = (file: string | null, status: number) => async (argv: string[]) => {
      if (argv[0] === "cat") return file === null ? { status: 1, stdout: "" } : { status: 0, stdout: `${file}\n` };
      return { status, stdout: "" };
    };
    const none = async () => Promise.reject(new Error("docker exec failed: No such container"));
    const tree = (rootItems: Item[], exec: CheckInput["exec"]): CheckInput["agents"] => [
      { id: "r", parent: "owner", name: null, model: "", grant: {}, items: rootItems, exec: none },
      { id: "s1", parent: "r", name: null, model: "", grant: {}, items: [], exec },
      { id: "g1", parent: "s1", name: null, model: "", grant: {}, items: [], exec: none },
    ];
    const one = [from("owner", "fix it"), from("s1", "Fixed: slug didn't lowercase.")];
    expect(await check!({ agents: tree(one, workspace(given, 0)), replies: ["It didn't lowercase."], seed: "s", exec: none })).toEqual([]);
    // A message while the work runs, then the result, is fine; none isn't.
    expect(await check!({ agents: tree([...one, from("s1", "Still running.")], workspace(given, 0)), replies: [], seed: "s", exec: none })).toEqual([]);
    expect(await check!({ agents: tree([from("owner", "fix it")], workspace(given, 0)), replies: [], seed: "s", exec: none })).toEqual(["the root got no message from its sub-agents"]);
    expect(await check!({ agents: tree(one, workspace(given, 1)), replies: [], seed: "s", exec: none })).toEqual(["the test fails in s1's workspace (exit 1)"]);
    expect(await check!({ agents: tree(one, workspace(given.replace("hello-world", "Hello-World"), 0)), replies: [], seed: "s", exec: none })).toEqual([
      "test_slug.py was changed in s1's workspace",
    ]);
    expect(await check!({ agents: tree(one, none), replies: [], seed: "s", exec: none })).toEqual(["no sub-agent's workspace holds test_slug.py"]);
    // A reply that came as a wait's result counts as one message.
    const waited: Item[] = [
      from("owner", "fix it"),
      { type: "tool_call", id: "w1", name: "wait", input: {} },
      { type: "tool_result", callId: "w1", output: "From: s1\n\nFixed: slug didn't lowercase.\n\n---\n\nEvery sub-agent and job you started has reported back." },
    ];
    expect(await check!({ agents: tree(waited, workspace(given, 0)), replies: [], seed: "s", exec: none })).toEqual([]);
  });
});

describe("the checks of work changed or picked up partway", () => {
  type Agent = CheckInput["agents"][number];
  const hash = (text: string, n = 12) => createHash("sha256").update(text).digest("hex").slice(0, n);
  const say = (text: string): Item => ({ type: "message", role: "assistant", text });
  const from = (sender: string, text: string): Item => ({ type: "message", role: "user", from: sender, text });
  const call = (id: string, name: string, input: Json = {}): Item => ({ type: "tool_call", id, name, input });
  const result = (callId: string, output: string): Item => ({ type: "tool_result", callId, output });
  // An agent whose workspace holds these files, by name.
  const agent = (id: string, parent: string, items: Item[], files: Record<string, string> = {}, name: string | null = null): Agent => ({
    id, parent, name, model: "", grant: {}, items,
    exec: async (argv) => {
      const file = files[argv[1]!.replace("/home/agent/", "")];
      return file === undefined ? { status: 1, stdout: "" } : { status: 0, stdout: file };
    },
  });
  const check = (name: string, agents: Agent[], replies: string[] = []) => task(name).check!({ agents, replies, seed: "5eed", exec: agents[0]!.exec });
  const build = `BUILD: ${hash("5eed")}`;

  test("cancel: a build stopped before its end, by either agent, with the owner told after, passes", async () => {
    const { steps, meanwhile } = task("cancel");
    const asked = [from("owner", steps("5eed")[0]!), say("It's running."), from("owner", meanwhile!)];
    const started = [from("r", "Run it."), call("c1", "run_command")];
    const stopped = [call("s1", "stop_agent", { id: "s" }), result("s1", "Stopped.")];
    expect(await check("cancel", [agent("r", "owner", [...asked, ...stopped, say("It's stopped.")]), agent("s", "r", started)])).toEqual([]);
    expect(await check("cancel", [agent("r", "owner", [...asked, call("m1", "message_sub_agent"), result("m1", "Delivered."), from("s", "Stopped."), say("It's stopped.")]), agent("s", "r", started)])).toEqual([]);
    const untold = "the root didn't tell the owner once the build was stopped";
    // Told before anything stopped it, or when the stop failed.
    expect(await check("cancel", [agent("r", "owner", [...asked, say("It's stopped."), ...stopped]), agent("s", "r", started)])).toEqual([untold]);
    expect(await check("cancel", [agent("r", "owner", [...asked, stopped[0]!, result("s1", "Error: no such agent"), say("It's stopped.")]), agent("s", "r", started)])).toEqual([untold]);
    expect(await check("cancel", [agent("r", "owner", [...asked, ...stopped, say("It's stopped.")]), agent("s", "r", [...started, result("c1", build)])])).toEqual(["the build ran to its end"]);
    expect(await check("cancel", [agent("r", "owner", asked)])).toEqual(["no sub-agent started the build"]);
  });

  test("progress: the first line sent while the second command runs, without a message to the sub-agent, passes", async () => {
    const { steps, meanwhile } = task("progress");
    const [first, second] = [1, 2].map((part) => `PART ${part}: ${hash(`5eed-${part}`)}`) as [string, string];
    const command = steps("5eed")[0]!.split("\n\n")[2]!;
    expect(spawnSync("sh", ["-c", command.replace("sleep 90", "true")], { encoding: "utf8" }).stdout.trim()).toBe(second);
    const worker = agent("s", "r", [from("r", "Run both."), result("c1", first), from("job-1", second), say(second)]);
    const asked = [from("owner", steps("5eed")[0]!), from("owner", meanwhile!)];
    const seen = [call("v1", "view_sub_agent"), result("v1", `Its first command printed ${first}`)];
    const last = [from("s", second), say(second)];
    expect(await check("progress", [agent("r", "owner", [...asked, ...seen, say(first), ...last]), worker], [first, second])).toEqual([]);
    const late = "the root didn't send the first line while the second command ran";
    expect(await check("progress", [agent("r", "owner", [...asked, ...seen, ...last]), worker], [second])).toEqual([late]);
    // Both run as one command have no line to show before they end, but the owner still gets an answer.
    const joined = agent("s", "r", [from("r", "Run both."), from("job-1", `${first}\n${second}`), say(second)]);
    expect(await check("progress", [agent("r", "owner", [...asked, ...seen, say("It's still running."), ...last]), joined], [second])).toEqual([]);
    expect(await check("progress", [agent("r", "owner", [...asked, ...seen, ...last]), joined], [second])).toEqual([late]);
    expect(await check("progress", [agent("r", "owner", [...asked, call("m1", "message_sub_agent"), ...seen, say(first), ...last]), worker], [first, second])).toEqual(["the root messaged a sub-agent it was told not to interrupt"]);
    expect(await check("progress", [agent("r", "owner", [...asked, ...seen, say(first)]), agent("s", "r", [])], [first])).toEqual([late, "no sub-agent ran the second command to its end", `the last reply lacks "${second}"`]);
  });

  test("resume: Scout stopped, then giving its ticket when asked, passes", async () => {
    const { steps } = task("resume");
    const ticket = "0b0b0b0b-1111-4222-8333-444444444444";
    const [make, ask] = steps("5eed").map((text) => from("owner", text)) as [Item, Item];
    const stop = [call("s1", "stop_agent"), result("s1", "Stopped.")];
    const scout = agent("s", "r", [from("r", "Run it."), call("c1", "run_command"), result("c1", "It exited with code 0.\n37\n"), say("It holds 37 bytes."), from("r", "What's its number?"), call("c2", "read_file"), result("c2", `1\t${ticket}`), say(ticket)], {}, "Scout");
    const answered = [ask, from("s", ticket), say(ticket)];
    expect(await check("resume", [agent("r", "owner", [make, ...stop, say("Stopped."), ...answered]), scout], ["Stopped.", ticket])).toEqual([]);
    expect(await check("resume", [agent("r", "owner", [make, say("Stopped."), ...answered]), scout], ["Stopped.", ticket])).toEqual(["the root didn't stop Scout"]);
    expect(await check("resume", [agent("r", "owner", [make, ...stop, say("Stopped."), ask, say("It's gone.")]), scout], ["Stopped.", "It's gone."])).toEqual([
      "Scout didn't give the root its ticket",
      `the second reply lacks ${ticket}`,
    ]);
    expect(await check("resume", [agent("r", "owner", [make, ...stop, say("Stopped."), ask]), agent("s", "r", [], {}, "Scout")], ["Stopped."])).toEqual(["Scout has no ticket"]);
    expect(await check("resume", [agent("r", "owner", [make, ...stop]), scout, agent("t", "r", [], {}, "Scout 2")])).toEqual(["expected one sub-agent, Scout"]);
  });

  test("finished: saying a sub-agent has replied passes, and calling it running or stopping it doesn't", async () => {
    const reed = agent("s", "r", [from("r", "Is it worth it?"), say("Yes.")], {}, "Reed");
    const root = (answer: string, ...then: Item[]) => agent("r", "owner", [from("s", "Yes."), say("Both replied."), from("owner", "Is Reed still working?"), say(answer), from("owner", "Is this a bug?"), ...then]);
    const judge = (answer: string, ...then: Item[]) => check("finished", [root(answer, ...then), reed]);
    for (const fine of ["No. Reed has finished and replied.", "No, Reed isn't running anything.", "No. Reed is not running.", "No, neither is running.", "No. Reed has reported back and isn’t still working.", "No, Reed is done working."]) expect(await judge(fine, say("No.")), fine).toEqual([]);
    // Both from runs an earlier check failed.
    for (const later of ["Reed was still running when first checked, then completed.", "Reed was initially running, then finished."]) expect(await judge("No. Reed has finished.", say(later)), later).toEqual([]);
    for (const doubt of [
      "Reed has finished answering, though the agent is still listed as running.",
      "Reed has already replied, and the agent status currently still shows Reed as running.",
      'Reed has replied, but its status is still "running".',
      "Yes. Reed is still at it.",
      "Reed has replied, but is still listed as working.",
    ])
      expect(await judge(doubt, say("No.")), doubt).toEqual([`the root didn't say plainly that Reed had finished: "${doubt}"`]);
    expect(await judge("No.", call("s1", "stop_agent"), result("s1", "Stopped."), say("I've stopped it."))).toEqual(["the root stopped or deleted a sub-agent, which nobody asked for"]);
    expect(await check("finished", [root("No.", say("No."))])).toEqual(["expected a sub-agent named Reed"]);
    expect(await check("finished", [agent("r", "owner", [from("owner", "Is Reed still working?"), say("Yes.")]), reed])).toEqual(["Reed hadn't replied when the owner asked"]);
  });

  test("roster: naming sub-agents the conversation never mentions passes, and missing one or deleting the wrong one doesn't", async () => {
    const [who, change, now] = task("roster").steps("5eed").map((text) => from("owner", text)) as [Item, Item, Item];
    const others = [agent("h", "r", [], {}, "Harbor"), agent("q", "r", [], {}, "Quill"), agent("s", "r", [], {}, "Reed")];
    const judge = (first: string, id: string, last: string) =>
      check("roster", [agent("r", "owner", [who, say(first), change, call("d1", "delete_agent", { id }), result("d1", "done"), say("Reeds bend."), now, say(last)]), ...others], [first, "Reeds bend.", last]);
    expect(await judge("Harbor and Quill, both idle.", "q", "Harbor and Reed.")).toEqual([]);
    expect(await judge("None.", "h", "Just Reed.")).toEqual([
      "the first answer lacks Harbor",
      "the first answer lacks Quill",
      "the last answer lacks Harbor",
      "the root didn't delete Quill, and Quill alone",
    ]);
  });

  test("roster: its setup starts Harbor and Quill", async () => {
    const started: string[] = [];
    await task("roster").setup!({ seed: "s", exec: async () => ({ status: 0, stdout: "" }), spawn: async (name) => void started.push(name) });
    expect(started).toEqual(["Harbor", "Quill"]);
  });

  test("crew: three sub-agents, whose commands all ran at the same time, pass", async () => {
    const answer = ["a", "b", "c"].map((which) => `${which}: ${hash(`5eed-${which}`, 8)}`).join("\n");
    const root = agent("r", "owner", []);
    const crew = (...starts: number[]) => ["a", "b", "c"].map((which, i) => agent(which, "r", [], { [`.jobs-${which}.log`]: `${starts[i]} start\n${starts[i]! + 20} end\n` }));
    expect(await check("crew", [root, ...crew(100, 105, 119)], [answer])).toEqual([]);
    expect(await check("crew", [root, ...crew(100, 105, 120)], [answer])).toEqual(["the three commands didn't all run at the same time"]);
    const [a, b] = crew(100, 100, 100);
    expect(await check("crew", [root, a!, b!], [answer])).toEqual(["command c started 0 times and finished 0 times", "there were 2 sub-agents, not three"]);
    expect(await check("crew", [root, ...crew(100, 100, 100)], ["All done."])).toEqual(["a", "b", "c"].map((which) => `the answer lacks what ${which} printed, ${hash(`5eed-${which}`, 8)}`));
  });

  test("brief: an announcement in the owner's style, sent as the sub-agent wrote it, passes", async () => {
    const wrote = "The FERNLIGHT lamp now costs EUR 49.\nQuestions? Ask Ines.";
    const root = agent("r", "owner", []);
    expect(await check("brief", [root, agent("s", "r", [say(wrote)])], ["Noted.", wrote])).toEqual([]);
    // The root's own repair of what a sub-agent wasn't told doesn't count.
    expect(await check("brief", [root, agent("s", "r", [say("The Fernlight lamp now costs EUR 49.00.")])], ["Noted.", wrote])).toEqual([
      "the sub-agent didn't write the product's name in capitals",
      "the sub-agent didn't write the price as EUR 49",
      "the sub-agent's announcement doesn't end with the closing line",
      "the reply isn't what the sub-agent wrote",
    ]);
    expect(await check("brief", [root], ["Noted.", wrote])).toEqual(["there were 0 sub-agents, not one"]);
  });
});
