// A Mac for the command's tests, with jen's machine behind a stand-in
// launcher: launching it records the process and the system it boots, and its
// engine answers bootPolls checks later. A clock that sleep moves on. It boots
// no VM and runs no engine, and its engine answers only whether it's up: the
// machine's live check (machine.live.test.ts) and the command's on a Mac
// (jen.live.test.ts) run the real ones.

import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { EngineError, type Runner } from "./docker.ts";
import { Machine, PLATFORM_PACKAGE, type MachineHost } from "./machine.ts";

// What an installed jen without its platform package says.
export const MISSING = `jen's machine is missing, since npm didn't install its package, ${PLATFORM_PACKAGE}. Reinstall jen with: npm install -g jen-ai`;

export type FakeMac = ReturnType<typeof fakeMac>;

// The Mac, with its home and the machine's files in dir, the system at
// version.
export function fakeMac(dir: string, { bootPolls = 3, arm64 = true, version = "a1" } = {}) {
  const system = join(dir, "pkg", "machine");
  mkdirSync(system, { recursive: true });
  writeFileSync(join(system, "version"), `${version}\n`);
  const pkg = { system, launcher: join(dir, "pkg", "bin", "jen-machine"), docker: join(dir, "pkg", "bin", "docker") };
  const launches: string[][] = [];
  const signals: [number, string | 0][] = [];
  const said: string[] = [];
  let clock = 0;
  let nextPid = 4000;
  // The running launcher's process and how many more checks until its engine
  // answers, or undefined.
  let launcher: { pid: number; polls: number; exited: boolean } | undefined;
  // Other running processes, such as a jen holding the start lock.
  const others = new Set<number>();
  const run: Runner = async (program, args, options) => {
    if (program === "sysctl") return { code: 0, stdout: arm64 ? "1\n" : "0\n", stderr: "" };
    if (program !== pkg.docker || options?.env?.DOCKER_HOST !== `unix://${machine.folder}/engine.sock`) {
      throw new Error(`the Mac ran ${program} at ${options?.env?.DOCKER_HOST}, not the machine's docker at its engine`);
    }
    if (launcher && !launcher.exited && launcher.polls-- <= 0) return { code: 0, stdout: "29.9.3\n", stderr: "" };
    return { code: 1, stdout: "", stderr: "Cannot connect to the Docker daemon" };
  };
  const host: Partial<MachineHost> = {
    home: join(dir, "home"),
    files: () => pkg,
    run,
    launch: (program, args) => {
      launches.push([program, ...args]);
      launcher = { pid: nextPid++, polls: bootPolls, exited: false };
      writeFileSync(join(args[0]!, "launcher.pid"), `${launcher.pid}\n`);
      writeFileSync(join(args[0]!, "version"), readFileSync(join(args[1]!, "version")));
      const started = launcher;
      return { exitCode: () => (started.exited ? 1 : null) };
    },
    lookup: async (pid) => (launcher && !launcher.exited && launcher.pid === pid ? "jen-machine" : others.has(pid) || pid === process.pid ? "node" : undefined),
    kill: (pid, signal) => {
      signals.push([pid, signal]);
      if (signal === 0) return others.has(pid) || pid === process.pid || launcher?.pid === pid;
      if (launcher?.pid !== pid || launcher.exited) return false;
      launcher.exited = true;
      return true;
    },
  };
  const machine = new Machine("jen", host);
  const options = { start: true, say: (line: string) => void said.push(line), sleep: async (ms: number) => void (clock += ms), now: () => clock };
  return {
    machine,
    host,
    pkg,
    options,
    launches,
    signals,
    said,
    others,
    elapsed: () => clock,
    get launcher() {
      return launcher;
    },
    crash: () => launcher && (launcher.exited = true),
    // The same machine as a jen without its files for it sees it, as after
    // npm installed jen-ai without its platform package over a jen whose
    // machine is still running.
    withoutFiles: () =>
      new Machine("jen", {
        ...host,
        files: () => {
          throw new EngineError(MISSING);
        },
      }),
  };
}
