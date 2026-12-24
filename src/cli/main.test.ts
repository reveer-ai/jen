import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, expect, test, vi } from "vitest";
import { harness } from "./harness.ts";
import { drawsView, foreground, onExit, parse, run, USAGE, type Deps } from "./main.ts";
import type { Terminal as Screen } from "./view.ts";

test.each([
  [[], { kind: "watch" }],
  [["@home"], { kind: "watch", name: "home" }],
  [["new", "home"], { kind: "new", name: "home", offline: false }],
  [["new", "home", "--offline"], { kind: "new", name: "home", offline: true }],
  [["new", "--offline", "home"], { kind: "new", name: "home", offline: true }],
  [["list"], { kind: "list" }],
  [["stop", "@home"], { kind: "stop", name: "home" }],
  [["stop", "all"], { kind: "stop-all" }],
  [["delete", "@home"], { kind: "delete", name: "home" }],
  [["config"], { kind: "config" }],
  [["config", "set"], { kind: "config-set" }],
  [["uninstall"], { kind: "uninstall" }],
  [["update"], { kind: "update" }],
  [["help"], { kind: "help" }],
  [["@home", "open"], { kind: "open", name: "home" }],
  [["@home", "what", "is", "up?"], { kind: "message", name: "home", text: "what is up?" }],
  [["@home", "open", "the", "notes"], { kind: "message", name: "home", text: "open the notes" }],
  [["@home", "Reply with just the word heron."], { kind: "message", name: "home", text: "Reply with just the word heron." }],
])("%j parses as %j", (args, command) => {
  expect(parse(args)).toEqual(command);
});

test.each([[["start"]], [["new"]], [["new", "a", "b"]], [["new", "--offline"]], [["new", "home", "--offline", "--offline"]], [["list", "--offline"]], [["stop", "@home", "--offline"]], [["--offline"]], [["list", "x"]], [["stop"]], [["stop", "home"]], [["@"]], [["help", "me"]], [["update", "x"]], [["config", "x"]], [["config", "set", "x"]], [["delete"]], [["delete", "home"]], [["delete", "@"]], [["delete", "@home", "now"]]])("%j prints the usage", (args) => {
  expect(parse(args)).toEqual({ kind: "usage" });
});

let close: (() => Promise<void>) | undefined;
afterEach(() => close?.());

async function deps(): Promise<{ deps: Deps; out: string[]; err: string[]; h: Awaited<ReturnType<typeof harness>> }> {
  const h = await harness();
  close = () => h.api.close();
  const out: string[] = [];
  const err: string[] = [];
  return {
    h,
    out,
    err,
    deps: {
      docker: h.docker,
      env: {},
      terminal: h.ctx.terminal,
      stdout: (t) => out.push(t),
      stderr: (t) => err.push(t),
      fetch: globalThis.fetch,
      sleep: h.ctx.sleep,
      now: Date.now,
      columns: 80,
      interrupt: new AbortController().signal,
      mainPath: "/nowhere",
      npm: async () => ({ code: 1, stdout: "", stderr: "" }),
      handOff: async () => {
        throw new Error("nothing is installed to hand off to");
      },
      open: async () => true,
    },
  };
}

test("jen help prints the usage in its groups, and exits 0 without Docker", async () => {
  const { deps: d, out, h } = await deps();
  h.docker.reachable = false;
  expect(await run({ kind: "help" }, d)).toBe(0);
  expect(out.join("")).toBe(`\
  jen                       watch your roots work, read their replies, and message them
  jen @<name>               open that root's conversation with you, and message it
  jen @<name> <message>     send <message> to that root, show its progress and print its reply
  jen @<name> open          open that root's UI in the browser

  jen new <name>            create a root agent named <name>, whose commands reach the internet
  jen new <name> --offline  create one whose commands reach nothing beyond its workspace
  jen list                  list the roots and whether each is running
  jen stop @<name>          stop that root and everything under it
  jen stop all              stop every agent and the runtime, and on a Mac jen's machine
  jen delete @<name>        delete that root and everything under it, with their conversations and files

  jen config                show jen's settings
  jen config set            set the model, the base URL and the model key
  jen update                update jen to its latest release
  jen uninstall             delete every agent, setting and image of jen's, then jen itself

  jen help                  show this
`);
});

test("jen @home hi with a saved model jen doesn't allow exits 1 naming the allowed models and jen config set, starting no runtime", async () => {
  const { deps: d, err, h } = await deps();
  const files = h.docker.volumes_.get("jen-settings")!.files;
  files.set("settings.json", JSON.stringify({ ...JSON.parse(files.get("settings.json")!), model: "openai/gpt-6-sol" }));
  expect(await run(parse(["@home", "hi"]), d)).toBe(1);
  expect(err.join("")).toBe("jen: the model openai/gpt-6-sol isn't one jen allows. Run jen config set to choose one of openai/gpt-6-luna, openai/gpt-6.1-terra, openai/gpt-6.2-sol.\n");
  expect(h.docker.find("jen-runtime")).toBeUndefined();
});

test("jen start prints the usage to stderr and exits 2", async () => {
  const { deps: d, err } = await deps();
  expect(await run(parse(["start"]), d)).toBe(2);
  expect(err.join("")).toBe(`${USAGE}\n`);
});

test("without Docker, every other command fails saying so, having changed nothing", async () => {
  const { deps: d, err, h } = await deps();
  h.docker.reachable = false;
  for (const command of [parse(["list"]), parse(["new", "home"]), parse(["config"]), parse(["uninstall"]), parse(["@home", "hi"]), parse(["@home", "open"])]) {
    expect(await run(command, d)).toBe(1);
  }
  expect(err.filter((line) => line !== "starting docker...\n").every((line) => /^jen: docker isn't running, and jen couldn't start it/.test(line))).toBe(true);
  expect(h.docker.calls.filter((c) => c !== "ensureEngine")).toEqual([]);
});

test("a command that needs the engine starts Docker when it can, and carries on", async () => {
  const { deps: d, out, err, h } = await deps();
  h.docker.reachable = false;
  h.docker.startable = true;
  expect(await run(parse(["list"]), d)).toBe(0);
  expect(err[0]).toBe("starting docker...\n");
  expect(out.join("")).toBe("no root agents yet. Create one with: jen new <name>\n");
});

test.each([[["stop", "all"]], [["stop", "@home"]]])("jen %j with Docker down starts nothing, says nothing of jen's is running and exits 0", async (args) => {
  const { deps: d, out, err, h } = await deps();
  h.docker.reachable = false;
  h.docker.startable = true;
  expect(await run(parse(args), d)).toBe(0);
  expect(out.join("")).toBe("docker isn't running, so nothing of jen's is.\n");
  expect(err).toEqual([]);
  expect(h.docker.reachable).toBe(false);
  expect(h.docker.calls).toEqual(["checkEngine"]);
});

test("jen update from a checkout refuses saying how to update it, without starting the engine", async () => {
  const { deps: d, err, h } = await deps();
  h.docker.reachable = false;
  h.docker.startable = true;
  expect(await run(parse(["update"]), d)).toBe(1);
  expect(err.join("")).toBe("jen: jen runs from a checkout here, so update it there: git pull, then rebuild the images.\n");
  expect(h.docker.calls).toEqual([]);
});

test("a missing image fails naming it and its docker build command", async () => {
  const { deps: d, err, h } = await deps();
  h.docker.images.delete("jen-workspace");
  expect(await run(parse(["list"]), d)).toBe(1);
  expect(err.join("")).toMatch(/jen-workspace.*docker build --target workspace -t jen-workspace \./);
});

test("a command's result goes to stdout", async () => {
  const { deps: d, out } = await deps();
  expect(await run(parse(["new", "home"]), d)).toBe(0);
  expect(await run(parse(["list"]), d)).toBe(0);
  expect(out.join("")).toBe("created @home. Message it with: jen @home <message>\n@home  running\n");
});

test("the runtime's refusal is shown and exits 1", async () => {
  const { deps: d, err } = await deps();
  await run(parse(["new", "home"]), d);
  expect(await run(parse(["new", "home"]), d)).toBe(1);
  expect(err.join("")).toBe("jen: a root agent is already named home\n");
});

// stderr as a terminal, with stdin's keys unless keys is false, recording
// what's drawn.
function screen({ keys = true } = {}) {
  const drawn: string[] = [];
  let key: ((data: string) => void) | undefined;
  const s: Screen = {
    out: { write: (t) => void drawn.push(t), columns: 80, rows: 24 },
    onResize: () => () => {},
    keys: keys ? (l) => ((key = l), () => (key = undefined)) : undefined,
    onExit: () => () => {},
  };
  const plain = () => drawn.join("").replace(/\x1b\[[0-9;?]*[A-Za-z]/g, "");
  // The full-screen view's rows, from every row it addressed.
  const rows = () => {
    const at: string[] = Array.from({ length: s.out.rows }, () => "");
    for (const w of drawn) for (const m of w.matchAll(/\x1b\[(\d+);1H(.*?)\x1b\[K/g)) at[Number(m[1]) - 1] = m[2]!.replace(/\x1b\[[0-9;]*m/g, "");
    return at;
  };
  return { screen: s, drawn, plain, rows, press: (data: string) => key!(data), listening: () => key !== undefined };
}

test.each([[[]], [["@home"]]])("jen %j without a terminal to draw on and type in prints the usage and exits 2", async (args) => {
  const { deps: d, err, h } = await deps();
  expect(await run(parse(args), d)).toBe(2);
  expect(await run(parse(args), { ...d, screen: screen({ keys: false }).screen })).toBe(2);
  expect(err.join("")).toBe(`${USAGE}\n${USAGE}\n`);
  expect(h.docker.calls).toEqual([]);
});

test("jen with no roots says how to create one, and exits 0", async () => {
  const { deps: d, err } = await deps();
  const s = screen();
  expect(await run(parse([]), { ...d, screen: s.screen })).toBe(0);
  expect(err.join("")).toBe("no root agents yet. Create one with: jen new <name>\n");
  expect(s.drawn).toEqual([]);
});

test("jen @<name> with no such root fails as a message does", async () => {
  const { deps: d, err } = await deps();
  await run(parse(["new", "home"]), d);
  const s = screen();
  expect(await run(parse(["@work"]), { ...d, screen: s.screen })).toBe(1);
  expect(err.join("")).toBe("jen: no root agent is named work. Create it with: jen new work\n");
  expect(s.drawn).toEqual([]);
});

test("jen opens the overview on the alternate screen, sends a message from its line, and leaves restoring the terminal, saying which roots are still working", async () => {
  const { deps: d, h } = await deps();
  await run(parse(["new", "home"]), d);
  await run(parse(["new", "notes"]), d);
  const s = screen();
  const exit = run(parse([]), { ...d, screen: s.screen });
  await vi.waitFor(() => expect(s.listening()).toBe(true));
  expect(s.drawn[0]).toContain("\x1b[?1049h");
  await vi.waitFor(() => expect(s.rows().slice(0, 5)).toEqual([" jen", "─".repeat(79), " ○ @home", "", " ○ @notes"]));
  expect(s.rows().slice(-2)).toEqual([" ›  @name and a message", "─".repeat(79)]);
  const home = [...h.api.agents.values()].find((a) => a.name === "home")!;
  h.api.onMessage = (id, text) => {
    h.api.working.add(id);
    h.api.save(id, [{ type: "message", role: "user", from: "owner", text }]);
  };
  s.press("@home fix the tests\r");
  await vi.waitFor(() => expect(h.api.messages).toEqual([{ id: home.id, text: "fix the tests" }]));
  await vi.waitFor(() => expect(s.rows()[2]).toMatch(/@home 0s {2}← you: fix the tests/));
  s.press("\x03");
  expect(await exit).toBe(0);
  // The terminal is restored, then the line written.
  expect(s.drawn.at(-1)).toBe("\x1b[?1006l\x1b[?1000l\x1b[?2004l\x1b[?7h\x1b[?25h\x1b[?1049l@home is still working. Run jen to watch again.\n");
});

test("jen @<name> opens that root's page, sends the whole line to it, and goes to the overview of every root with Esc", async () => {
  const { deps: d, h } = await deps();
  await run(parse(["new", "home"]), d);
  await run(parse(["new", "notes"]), d);
  const home = [...h.api.agents.values()].find((a) => a.name === "home")!;
  h.api.save(home.id, [
    { type: "message", role: "user", from: "owner", text: "hi" },
    { type: "message", role: "assistant", text: "Hello." },
  ]);
  const s = screen();
  const exit = run(parse(["@home"]), { ...d, screen: s.screen });
  await vi.waitFor(() => expect(s.rows().filter((r) => r !== "")).toEqual([" ‹ @home", "─".repeat(79), " you", "   hi", " @home", "   Hello.", " ›  Message @home", "─".repeat(79)]));
  s.press("@notes hi\r");
  await vi.waitFor(() => expect(h.api.messages).toEqual([{ id: home.id, text: "@notes hi" }]));
  await vi.waitFor(() => expect(s.rows().filter((r) => r !== "").slice(-4, -2)).toEqual([" you", "   @notes hi"]));
  s.press("\x1b");
  await vi.waitFor(() => expect(s.rows()[0]).toBe(" jen"));
  expect(s.rows().filter((r) => r.includes("@notes"))).toEqual([" ○ @notes"]);
  s.press("\x03");
  expect(await exit).toBe(0);
});

// A root named home that runs a command on each message, then replies when
// reply is called.
async function working() {
  const { deps: d, out, err, h } = await deps();
  await run(parse(["new", "home"]), d);
  const home = [...h.api.agents.values()].find((a) => a.name === "home")!;
  h.api.onMessage = (id, text) => {
    h.api.working.add(id);
    h.api.save(id, [{ type: "message", role: "user", from: "owner", text }]);
    setTimeout(() => h.api.save(id, [{ type: "tool_call", id: "c1", name: "run_command", input: { command: "npm test" } }]), 5);
  };
  const reply = () => {
    h.api.working.delete(home.id);
    h.api.save(home.id, [{ type: "tool_result", callId: "c1", output: "ok" }]);
    h.api.save(home.id, [{ type: "message", role: "assistant", text: "the tests pass" }]);
  };
  return { d, out, err, h, home, reply };
}

test("jen @<name> <message> in a terminal shows the root working, then clears it and writes only the reply", async () => {
  const { d, out, err, reply } = await working();
  const s = screen();
  const exit = run(parse(["@home", "run", "the", "tests"]), { ...d, screen: s.screen });
  await vi.waitFor(() => expect(s.plain()).toMatch(/@home \d+s {2}→ run_command npm test\n\nq leave/));
  reply();
  expect(await exit).toBe(0);
  expect(out).toEqual(["created @home. Message it with: jen @home <message>\n", "the tests pass\n"]);
  // No progress lines: the view showed the work.
  expect(err).toEqual([]);
  expect(s.drawn.at(-1)).toMatch(/^\r(\x1b\[\d+A)?\x1b\[J\x1b\[\?7h\x1b\[\?25h$/);
  // Nothing drawn after the view was cleared.
  expect(s.listening()).toBe(false);
});

test.each([["q"], ["\x1b"], ["\x03"]])("jen @<name> <message>: %j leaves the root working, clearing the view, and exits 130", async (key) => {
  const { d, err, h, home } = await working();
  const s = screen();
  const exit = run(parse(["@home", "run", "the", "tests"]), { ...d, screen: s.screen });
  await vi.waitFor(() => expect(s.plain()).toContain("→ run_command npm test"));
  s.press(key);
  expect(await exit).toBe(130);
  // The view is cleared, then the line goes to stderr as without one.
  expect(s.drawn.at(-1)).toMatch(/\x1b\[J\x1b\[\?7h\x1b\[\?25h$/);
  expect(err).toEqual(["@home is still working. To see it, run: jen @home open\n"]);
  expect(h.api.messages).toEqual([{ id: home.id, text: "run the tests" }]);
  expect(h.api.agents.get(home.id)!.state).toBe("running");
});

test("jen @<name> <message> without a terminal for keys still shows the view, and leaves on Ctrl-C's signal", async () => {
  const { d, err, h } = await working();
  const s = screen({ keys: false });
  const interrupt = new AbortController();
  const exit = run(parse(["@home", "run", "the", "tests"]), { ...d, screen: s.screen, interrupt: interrupt.signal });
  await vi.waitFor(() => expect(s.plain()).toContain("→ run_command npm test\n\nctrl-c leave"));
  expect(h.api.messages).toHaveLength(1);
  interrupt.abort();
  expect(await exit).toBe(130);
  expect(s.drawn.at(-1)).toMatch(/\x1b\[J\x1b\[\?7h\x1b\[\?25h$/);
  expect(err).toEqual(["@home is still working. To see it, run: jen @home open\n"]);
});

test("jen @<name> <message> without a terminal writes today's progress lines", async () => {
  const { d, out, err, reply } = await working();
  const exit = run(parse(["@home", "run", "the", "tests"]), d);
  await vi.waitFor(() => expect(err).toEqual(["→ run_command npm test\n"]));
  reply();
  expect(await exit).toBe(0);
  expect(out.at(-1)).toBe("the tests pass\n");
});

test("jen is in the foreground when its process group is its terminal's", () => {
  // pid (comm) state ppid pgrp session tty_nr tpgid …, the command's name
  // holding a space and parentheses.
  const stat = (pgrp: number, tpgid: number) => `4242 (node (jen) x) S 4000 ${pgrp} 4000 34817 ${tpgid} 4194560 0 0`;
  expect(foreground(stat(4242, 4242))).toBe(true);
  expect(foreground(stat(4242, 4100))).toBe(false);
  // No terminal: nothing to be in the background of.
  expect(foreground(stat(4242, -1))).toBe(true);
});

test("the view's exit listener runs before any other, and a signal ends the process through it", () => {
  // Another listener first, as the closing blank line's may be.
  const earlier = () => {};
  process.on("exit", earlier);
  const before = { exit: process.listeners("exit"), SIGINT: process.listenerCount("SIGINT"), SIGTERM: process.listenerCount("SIGTERM") };
  const listener = () => {};
  const off = onExit(listener);
  expect(process.listeners("exit").slice(0, 2)).toEqual([listener, earlier]);
  expect([process.listenerCount("SIGINT"), process.listenerCount("SIGTERM")]).toEqual([before.SIGINT + (before.SIGINT === 0 ? 1 : 0), before.SIGTERM + 1]);
  off();
  expect(process.listeners("exit")).toEqual(before.exit);
  expect([process.listenerCount("SIGINT"), process.listenerCount("SIGTERM")]).toEqual([before.SIGINT, before.SIGTERM]);
  // A command that handles SIGINT itself keeps it.
  const own = () => {};
  process.on("SIGINT", own);
  const off2 = onExit(listener);
  expect(process.listenerCount("SIGINT")).toBe(before.SIGINT + 1);
  expect(process.listeners("SIGINT").at(-1)).toBe(own);
  off2();
  process.off("SIGINT", own);
  process.off("exit", earlier);
});

test("only a message sent in the background skips the view; the foreground is checked only for one", () => {
  let checked = 0;
  const background = () => (checked++, false);
  expect(drawsView(parse(["@home", "hi"]), true, background)).toBe(false);
  expect(drawsView(parse(["@home", "hi"]), true, () => true)).toBe(true);
  // jen and jen @<name> read keys, so the terminal stops them in the background.
  expect(drawsView(parse([]), true, background)).toBe(true);
  expect(drawsView(parse(["@home"]), true, background)).toBe(true);
  expect(checked).toBe(1);
  // Without a terminal on stderr, nothing is checked.
  expect(drawsView(parse(["@home", "hi"]), false, background)).toBe(false);
  expect(checked).toBe(1);
});

// The package ships only cli/ and, beside it, the allowed models (scripts/build.ts).
test("src/cli imports only types from src/runtime and src/agent, but the allowed models", () => {
  const dir = join(import.meta.dirname);
  for (const file of readdirSync(dir).filter((f) => f.endsWith(".ts") && !f.endsWith(".test.ts"))) {
    const source = readFileSync(join(dir, file), "utf8");
    for (const [, statement] of source.matchAll(/^(import [^;]*?from "\.\.\/(?:runtime|agent)\/[^"]+";)$/gms)) {
      if (statement!.endsWith('from "../runtime/models.ts";')) continue;
      expect(statement, `${file}: ${statement}`).toMatch(/^import type /);
    }
  }
});
