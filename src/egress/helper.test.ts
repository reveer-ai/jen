import { EventEmitter } from "node:events";
import type { ChildProcess } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { afterEach, expect, test } from "vitest";
import { IP_STEPS, runHelper, TUN2PROXY_ARGS } from "./helper.ts";

// The helper with tun2proxy, the device and ip stood in for. The boundary
// check (src/runtime/workspace.live.test.ts) runs the real helper beside a
// real workspace.

let cleanup: (() => void)[] = [];
afterEach(() => {
  for (const c of cleanup.reverse()) c();
  cleanup = [];
});

// A child that exits when told to, or when killed.
class FakeChild extends EventEmitter {
  killed: string[] = [];
  exit(code: number | null, signal: string | null = null) {
    this.emit("exit", code, signal);
  }
  kill(signal: string) {
    this.killed.push(signal);
    queueMicrotask(() => this.exit(null, signal));
    return true;
  }
}

async function freePort(): Promise<number> {
  const s = net.createServer();
  await new Promise<void>((r) => s.listen(0, "127.0.0.1", r));
  const { port } = s.address() as net.AddressInfo;
  await new Promise((r) => s.close(r));
  return port;
}

async function setup({ tunAfter = 0, ipFails = false }: { tunAfter?: number; ipFails?: boolean } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "jen-helper-"));
  const socket = path.join(dir, "proxy.sock");
  const upstream = net.createServer((s) => s.on("data", (d: Buffer) => s.write(Buffer.concat([Buffer.from("up:"), d]))));
  await new Promise<void>((r) => upstream.listen(socket, r));
  const port = await freePort();
  const child = new FakeChild();
  const spawned: { command: string; args: string[] }[] = [];
  const steps: string[][] = [];
  const started = Date.now();
  const done = runHelper({
    socket,
    forward: { host: "127.0.0.1", port },
    tun2proxy: "/usr/local/bin/tun2proxy",
    spawn: (command, args) => {
      spawned.push({ command, args });
      return child as unknown as ChildProcess;
    },
    tunExists: () => Date.now() - started >= tunAfter,
    ip: async (args) => {
      steps.push(args);
      if (ipFails) throw new Error("ip link set tun0 up: Operation not permitted");
    },
    tunTimeout: 1000,
  });
  cleanup.push(() => {
    upstream.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return { child, spawned, steps, done, port };
}

const until = async (check: () => boolean) => {
  for (const deadline = Date.now() + 3000; !check(); ) {
    if (Date.now() > deadline) throw new Error("timed out");
    await new Promise((r) => setTimeout(r, 10));
  }
};

test("tun2proxy runs on tun0 without --setup, through the forwarder, with real DNS and the proxy's bounds", async () => {
  const { spawned, child, done } = await setup();
  await until(() => spawned.length > 0);
  expect(spawned).toEqual([{ command: "/usr/local/bin/tun2proxy", args: TUN2PROXY_ARGS }]);
  expect(TUN2PROXY_ARGS.join(" ")).toBe(
    "--tun tun0 --proxy socks5://127.0.0.1:1080 --dns direct --dns-addr 8.8.8.8 --udpgw-server 192.0.2.1:7300 --tcp-timeout 86400 --udp-timeout 30 --max-sessions 1024",
  );
  expect(TUN2PROXY_ARGS).not.toContain("--setup");
  child.exit(0);
  await done;
});

test("once tun0 appears, it's addressed, brought up and given the default route, in that order", async () => {
  const { steps, child, done } = await setup({ tunAfter: 150 });
  await new Promise((r) => setTimeout(r, 50));
  expect(steps).toEqual([]);
  await until(() => steps.length === 3);
  expect(steps).toEqual(IP_STEPS);
  expect(IP_STEPS.map((s) => s.join(" "))).toEqual(["addr add 10.0.0.2/24 dev tun0", "link set tun0 up", "route add default dev tun0"]);
  child.exit(0);
  await done;
});

test("the forwarder carries bytes both ways between 127.0.0.1:1080 and the agent's socket", async () => {
  const { port, child, done, steps } = await setup();
  await until(() => steps.length === 3);
  const c = net.connect(port, "127.0.0.1");
  const got: Buffer[] = [];
  c.on("data", (d: Buffer) => got.push(d));
  await new Promise((r) => c.once("connect", r));
  c.write("hello");
  await until(() => Buffer.concat(got).toString() === "up:hello");
  c.destroy();
  child.exit(0);
  await done;
});

test("the helper exits with tun2proxy's code, and stops forwarding", async () => {
  const { child, done, port, steps } = await setup();
  await until(() => steps.length === 3);
  child.exit(3);
  expect(await done).toBe(3);
  const refused = await new Promise<boolean>((r) => {
    const c = net.connect(port, "127.0.0.1");
    c.once("connect", () => (c.destroy(), r(false)));
    c.once("error", () => r(true));
  });
  expect(refused).toBe(true);
});

test("a tun2proxy that exits before tun0 appears ends the helper, setting nothing up", async () => {
  const { child, done, steps } = await setup({ tunAfter: 60_000 });
  child.exit(1);
  expect(await done).toBe(1);
  expect(steps).toEqual([]);
});

test("a tun0 that never appears, or an ip step that fails, kills tun2proxy and fails the helper", async () => {
  const late = await setup({ tunAfter: 60_000 });
  expect(await late.done).toBe(1);
  expect(late.child.killed).toEqual(["SIGTERM"]);
  const failing = await setup({ ipFails: true });
  expect(await failing.done).toBe(1);
  expect(failing.child.killed).toEqual(["SIGTERM"]);
});
