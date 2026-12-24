// The jen command, run on the user's machine, outside any container. It parses
// its arguments and dispatches to the module for each command. It's a client
// of the runtime's API as the owner, and reaches the engine only through a
// docker command: the user's on Linux, and on macOS its own, against jen's
// machine. It imports only types from src/runtime/ and
// src/agent/, so none of their code runs here. Every module it needs is
// imported here, at startup, so jen uninstall can remove the command's own
// files while it finishes.

import { spawn, spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { emitKeypressEvents } from "node:readline";
import { createInterface } from "node:readline/promises";
import { fileURLToPath } from "node:url";
import { ApiError, Unanswered } from "./api.ts";
import { createDocker, DockerError, EngineError, runProcess, type Docker, type Runner } from "./docker.ts";
import { Machine } from "./machine.ts";
import { deleteRoot, listRoots, newRoot, openRoot, send, stopRoot, watchRoots } from "./roots.ts";
import { setConfig, showConfig, stopAll, upgradeMachine, type Context } from "./runtime.ts";
import { MissingImage, namesFrom, Refusal, type Terminal } from "./settings.ts";
import { uninstall } from "./uninstall.ts";
import { update } from "./update.ts";
import type { Terminal as Screen } from "./view.ts";

export const USAGE = `  jen                       watch your roots work, read their replies, and message them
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

  jen help                  show this`;

export type Command =
  | { kind: "help" }
  | { kind: "usage" }
  // jen, or jen @<name>: the full-screen view, on the overview or that
  // root's page.
  | { kind: "watch"; name?: string }
  | { kind: "new"; name: string; offline: boolean }
  | { kind: "list" }
  | { kind: "stop"; name: string }
  | { kind: "stop-all" }
  | { kind: "delete"; name: string }
  | { kind: "config" }
  | { kind: "config-set" }
  | { kind: "uninstall" }
  | { kind: "update" }
  | { kind: "open"; name: string }
  | { kind: "message"; name: string; text: string };

export function parse(args: string[]): Command {
  const [first, ...rest] = args;
  const only = (command: Command) => (rest.length === 0 ? command : { kind: "usage" as const });
  if (first === undefined) return { kind: "watch" };
  if (first.startsWith("@") && first.length > 1 && rest.length === 0) return { kind: "watch", name: first.slice(1) };
  if (first === "help") return only({ kind: "help" });
  if (first === "list") return only({ kind: "list" });
  if (first === "config" && rest.length === 0) return { kind: "config" };
  if (first === "config" && rest.length === 1 && rest[0] === "set") return { kind: "config-set" };
  if (first === "uninstall") return only({ kind: "uninstall" });
  if (first === "update") return only({ kind: "update" });
  if (first === "new" && rest.length === 1 && rest[0] !== "--offline") return { kind: "new", name: rest[0]!, offline: false };
  if (first === "new" && rest.length === 2 && rest.filter((a) => a === "--offline").length === 1) return { kind: "new", name: rest.find((a) => a !== "--offline")!, offline: true };
  if (first === "stop" && rest.length === 1) {
    if (rest[0] === "all") return { kind: "stop-all" };
    if (rest[0]!.startsWith("@") && rest[0]!.length > 1) return { kind: "stop", name: rest[0]!.slice(1) };
  }
  if (first === "delete" && rest.length === 1 && rest[0]!.startsWith("@") && rest[0]!.length > 1) return { kind: "delete", name: rest[0]!.slice(1) };
  if (first?.startsWith("@") && first.length > 1 && rest.length > 0) {
    const name = first.slice(1);
    if (rest.length === 1 && rest[0] === "open") return { kind: "open", name };
    return { kind: "message", name, text: rest.join(" ") };
  }
  return { kind: "usage" };
}

export interface Deps {
  docker: Docker;
  env: NodeJS.ProcessEnv;
  terminal: Terminal;
  stdout: (text: string) => void;
  stderr: (text: string) => void;
  fetch: typeof fetch;
  sleep: (ms: number) => Promise<void>;
  now: () => number;
  columns: number;
  // Ctrl-C, while a message is followed.
  interrupt: AbortSignal;
  // stderr when it's a terminal, for the live view, with stdin's keys when
  // stdin is one too.
  screen?: Screen;
  mainPath: string;
  npm: Runner;
  // Runs the installed command's entry as jen update, with this process's
  // stdio and environment, and answers its exit code.
  handOff: (entry: string) => Promise<number>;
  open?: (url: string) => Promise<boolean>;
  // jen's machine, on macOS, which docker reaches.
  machine?: Machine;
}

// Runs the command and answers its exit code.
export async function run(command: Command, deps: Deps): Promise<number> {
  // The full-screen view needs a terminal to draw on and one to type in.
  if (command.kind === "watch" && !deps.screen?.keys) command = { kind: "usage" };
  if (command.kind === "help" || command.kind === "usage") {
    (command.kind === "help" ? deps.stdout : deps.stderr)(`${USAGE}\n`);
    return command.kind === "help" ? 0 : 2;
  }
  const ctx: Context = {
    docker: deps.docker,
    names: namesFrom(deps.env),
    terminal: deps.terminal,
    say: (line) => deps.stderr(`${line}\n`),
    print: (line) => deps.stdout(`${line}\n`),
    fetch: deps.fetch,
    sleep: deps.sleep,
    now: deps.now,
    machine: deps.machine,
  };
  const engine = { say: ctx.say, sleep: deps.sleep, now: deps.now };
  const { machine } = deps;
  try {
    await machine?.check();
    // Stopping starts no engine: with it down, nothing of jen's runs.
    if (command.kind === "stop" || command.kind === "stop-all") {
      if (!(await deps.docker.ensureEngine({ ...engine, start: false }))) {
        ctx.print(machine ? "jen's machine isn't running, so nothing of jen's is." : "docker isn't running, so nothing of jen's is.");
        return 0;
      }
    } else if (command.kind !== "update" && !(command.kind === "uninstall" && machine)) {
      // Uninstalling on macOS deletes the machine without starting it.
      // Updating checks npm before it starts the engine, and moves jen's
      // machine itself, once it has noted the running roots.
      await deps.docker.ensureEngine({ ...engine, start: true });
      if (machine) await upgradeMachine(ctx, machine);
    }
    switch (command.kind) {
      case "new":
        await newRoot(ctx, command.name, command.offline);
        return 0;
      case "list":
        await listRoots(ctx);
        return 0;
      case "stop":
        await stopRoot(ctx, command.name);
        return 0;
      case "stop-all":
        await stopAll(ctx, machine);
        return 0;
      case "delete":
        return await deleteRoot(ctx, command.name);
      case "config":
        await showConfig(ctx);
        return 0;
      case "config-set":
        await setConfig(ctx);
        return 0;
      case "uninstall":
        return await uninstall(ctx, { mainPath: deps.mainPath, npm: deps.npm, machine });
      case "update":
        return await update(ctx, {
          mainPath: deps.mainPath,
          npm: deps.npm,
          engine: (start) => deps.docker.ensureEngine({ ...engine, start }),
          handOff: deps.handOff,
          machine,
        });
      case "open":
        await openRoot(ctx, command.name, deps.open);
        return 0;
      case "message":
        return await send(ctx, command.name, command.text, { interrupt: deps.interrupt, columns: deps.columns, write: deps.stdout, screen: deps.screen });
      case "watch":
        return await watchRoots(ctx, command.name, deps.screen as Screen & { keys: NonNullable<Screen["keys"]> });
    }
  } catch (error) {
    if ([Refusal, MissingImage, EngineError, ApiError, DockerError, Unanswered].some((type) => error instanceof type)) {
      deps.stderr(`jen: ${(error as Error).message}\n`);
      return 1;
    }
    throw error;
  }
}

// Asks on stderr, reading from stdin. A hidden answer is read with echo off.
// lead() runs before each question is written.
function terminal(lead: () => void): Terminal {
  const ask = async (question: string) => {
    lead();
    const rl = createInterface({ input: process.stdin, output: process.stderr, terminal: true });
    try {
      return await rl.question(question);
    } catch (error) {
      // Ctrl-C, or Ctrl-D, as a hidden question takes Ctrl-C.
      if ((error as { code?: string }).code === "ABORT_ERR") {
        process.stderr.write("\n");
        process.exit(130);
      }
      throw error;
    } finally {
      rl.close();
    }
  };
  const askHidden = (question: string) =>
    new Promise<string>((resolve) => {
      lead();
      process.stderr.write(question);
      const stdin = process.stdin;
      emitKeypressEvents(stdin);
      stdin.setRawMode(true);
      stdin.resume();
      let answer = "";
      const onKey = (text: string | undefined, key: { name?: string; ctrl?: boolean } = {}) => {
        if (key.ctrl && key.name === "c") {
          stdin.setRawMode(false);
          process.stderr.write("\n");
          process.exit(130);
        }
        if (key.name === "return" || key.name === "enter") {
          stdin.off("keypress", onKey);
          stdin.setRawMode(false);
          stdin.pause();
          process.stderr.write("\n");
          return resolve(answer);
        }
        if (key.name === "backspace") answer = answer.slice(0, -1);
        else if (text && !key.ctrl && text >= " ") answer += text;
      };
      stdin.on("keypress", onKey);
    });
  return { interactive: process.stdin.isTTY === true, ask, askHidden };
}

// Whether jen is the terminal's foreground job, from its process group and
// its terminal's foreground group, or from Linux's /proc/self/stat, which
// holds both. When it can't tell, it counts as foreground.
export function foreground(stat?: string): boolean {
  let tpgid: string | undefined;
  let pgid: string | undefined;
  if (stat !== undefined) {
    // After the command's name, which may hold spaces and parentheses:
    // state, ppid, pgrp, session, tty_nr, tpgid.
    [, , pgid, , , tpgid] = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
  } else if (process.platform === "linux") {
    try {
      return foreground(readFileSync("/proc/self/stat", "utf8"));
    } catch {
      return true;
    }
  } else {
    const ps = spawnSync("ps", ["-o", "tpgid=", "-o", "pgid=", "-p", String(process.pid)], { encoding: "utf8", timeout: 2000 });
    if (ps.status === 0) [tpgid, pgid] = ps.stdout.trim().split(/\s+/);
  }
  return tpgid === undefined || tpgid === "-1" || tpgid === pgid;
}

// Whether the command may draw the view on stderr. A background job that
// puts the terminal in raw mode is stopped by it, and one that draws would
// draw over the shell, so a message sent in the background writes progress
// lines. jen and jen @<name> are stopped, as any program that reads keys is,
// until fg. The foreground is checked last: on a Mac it runs ps.
export function drawsView(command: Command, terminal: boolean, foreground: () => boolean): boolean {
  return terminal && (command.kind !== "message" || foreground());
}

// stderr as the live view's terminal, when it is one, with stdin's keys in
// raw mode when stdin is one too. lead() runs before the first frame.
function screen(lead: () => void): Screen | undefined {
  const err = process.stderr;
  if (!err.isTTY) return undefined;
  const stdin = process.stdin;
  return {
    out: {
      write: (text) => (lead(), err.write(text)),
      get columns() {
        return err.columns || 80;
      },
      get rows() {
        return err.rows || 24;
      },
    },
    onResize: (listener) => {
      err.on("resize", listener);
      return () => err.off("resize", listener);
    },
    keys: stdin.isTTY
      ? (listener) => {
          stdin.setRawMode(true);
          stdin.setEncoding("utf8");
          stdin.on("data", listener);
          stdin.resume();
          return () => {
            stdin.off("data", listener);
            stdin.setRawMode(false);
            stdin.pause();
          };
        }
      : undefined,
    onExit: onExit,
  };
}

// Calls listener as the process exits, however it ends, until the returned
// function is called. A signal that would end the process without its exit
// event ends it through exit: SIGINT too, sent from outside while raw mode
// takes Ctrl-C as a key, unless the command handles it. The listener runs
// before the closing blank line's, which would move the cursor off the view.
export function onExit(listener: () => void): () => void {
  const signals: Record<string, number> = { SIGTERM: 143, SIGHUP: 129 };
  if (process.listenerCount("SIGINT") === 0) signals.SIGINT = 130;
  const handlers = Object.entries(signals).map(([signal, code]) => [signal, () => process.exit(code)] as const);
  for (const [signal, handler] of handlers) process.on(signal, handler);
  process.prependListener("exit", listener);
  return () => {
    for (const [signal, handler] of handlers) process.off(signal, handler);
    process.off("exit", listener);
  };
}

// Runs the command in process.argv, as jen.ts does once Node's version passes.
export async function start(): Promise<void> {
  // In a terminal, a blank line sets jen's output apart from the command
  // typed above it, written with the first output so the two arrive
  // together, and another from the next prompt, however jen exits, unless
  // a jen it handed off to wrote that.
  let led = !process.stderr.isTTY;
  let handedOff = false;
  const lead = () => {
    if (led) return;
    led = true;
    process.stderr.write("\n");
    process.on("exit", () => handedOff || process.stderr.write("\n"));
  };
  const interrupt = new AbortController();
  const command = parse(process.argv.slice(2));
  // Only a followed message handles Ctrl-C, by leaving the root working.
  if (command.kind === "message") process.on("SIGINT", () => interrupt.abort());
  const machine = process.platform === "darwin" ? new Machine(namesFrom(process.env).name) : undefined;
  const code = await run(command, {
    docker: createDocker(runProcess, machine),
    machine,
    env: process.env,
    terminal: terminal(lead),
    stdout: (text) => (lead(), process.stdout.write(text)),
    stderr: (text) => (lead(), process.stderr.write(text)),
    fetch: globalThis.fetch,
    sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
    now: Date.now,
    columns: process.stderr.columns || 80,
    interrupt: interrupt.signal,
    screen: drawsView(command, process.stderr.isTTY === true, foreground) ? screen(lead) : undefined,
    mainPath: fileURLToPath(import.meta.url),
    npm: runProcess,
    handOff: (entry) =>
      new Promise((resolve) => {
        handedOff = true;
        const child = spawn(process.execPath, [entry, "update"], { stdio: "inherit" });
        child.on("error", (error) => {
          process.stderr.write(`jen: couldn't run ${entry}: ${error.message}\n`);
          resolve(1);
        });
        child.on("exit", (code, signal) => resolve(code ?? (signal === "SIGINT" ? 130 : 1)));
      }),
  });
  process.exitCode = code;
  // An open stream or a keep-alive connection would hold the process.
  process.stdout.write("", () => process.exit(code));
}
