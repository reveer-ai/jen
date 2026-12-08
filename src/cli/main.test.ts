import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, expect, test } from "vitest";
import { harness } from "./harness.ts";
import { parse, run, USAGE, type Deps } from "./main.ts";

test.each([
  [["new", "home"], { kind: "new", name: "home" }],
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

test.each([[[]], [["start"]], [["new"]], [["new", "a", "b"]], [["list", "x"]], [["stop"]], [["stop", "home"]], [["@home"]], [["@"]], [["help", "me"]], [["update", "x"]], [["config", "x"]], [["config", "set", "x"]], [["delete"]], [["delete", "home"]], [["delete", "@"]], [["delete", "@home", "now"]]])("%j prints the usage", (args) => {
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
  jen new <name>            create a root agent named <name>
  jen @<name> <message>     send <message> to that root, show its progress and print its reply
  jen @<name> open          open that root's UI in the browser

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

test("src/cli imports only types from src/runtime and src/agent", () => {
  const dir = join(import.meta.dirname);
  for (const file of readdirSync(dir).filter((f) => f.endsWith(".ts") && !f.endsWith(".test.ts"))) {
    const source = readFileSync(join(dir, file), "utf8");
    for (const [, statement] of source.matchAll(/^(import [^;]*?from "\.\.\/(?:runtime|agent)\/[^"]+";)$/gms)) {
      expect(statement, `${file}: ${statement}`).toMatch(/^import type /);
    }
  }
});
