import { spawn } from "node:child_process";
import dgram from "node:dgram";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, test, vi } from "vitest";
import { HANDSHAKE_TIMEOUT, isPublic, LOG_KEPT, LOG_MAX, MAX_CONNECTIONS, MAX_FLOWS, MAX_SOCKETS, MAX_STREAMS, NON_PUBLIC, parseDnsQuery, startProxy, type Proxy } from "./main.ts";

// A real proxy on a temporary volume. Public addresses are stood in for by
// local servers: PUBLIC by a TCP echo server, and every UDP destination by a
// UDP echo server. The boundary check (src/runtime/workspace.live.test.ts)
// runs the proxy in its container, reaching real public hosts.
const PUBLIC = "93.184.215.14";

let cleanup: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  vi.useRealTimers();
  for (const c of cleanup.reverse()) await c();
  cleanup = [];
});

async function setup(options: { dial?: (address: string, port: number) => net.Socket; agents?: string[] } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "jen-egress-"));
  const echoed = new Set<net.Socket>();
  const echo = net.createServer({ allowHalfOpen: true }, (s) => {
    echoed.add(s);
    s.on("close", () => echoed.delete(s));
    s.pipe(s);
  });
  await new Promise<void>((r) => echo.listen(0, "127.0.0.1", r));
  const echoPort = (echo.address() as net.AddressInfo).port;
  const udp = dgram.createSocket("udp4");
  // It answers every datagram but "quiet".
  udp.on("message", (m, from) => m.toString() !== "quiet" && udp.send(Buffer.concat([Buffer.from("re:"), m]), from.port, from.address));
  await new Promise<void>((r) => udp.bind(0, "127.0.0.1", r));
  const udpPort = udp.address().port;
  const dialed: string[] = [];
  for (const a of options.agents ?? ["a1"]) fs.mkdirSync(path.join(root, "agents", a), { recursive: true });
  const proxy = await startProxy({
    root,
    dial:
      options.dial ??
      ((address, port) => {
        dialed.push(`${address}:${port}`);
        return net.connect({ host: "127.0.0.1", port: echoPort, allowHalfOpen: true });
      }),
    route: () => ({ address: "127.0.0.1", port: udpPort }),
  });
  const sockets: net.Socket[] = [];
  cleanup.push(async () => {
    for (const s of sockets) s.destroy();
    await proxy.close();
    for (const s of echoed) s.destroy();
    await new Promise((r) => echo.close(r));
    udp.close();
    fs.rmSync(root, { recursive: true, force: true });
  });
  const socketOf = (agent: string) => path.join(root, "agents", agent, "proxy.sock");
  for (const a of options.agents ?? ["a1"]) await until(() => accepts(socketOf(a)));
  return { root, proxy, socketOf, dialed, sockets, record: () => readRecord(root) };
}

function readRecord(root: string): Record<string, unknown>[] {
  const file = path.join(root, "log", "connections.jsonl");
  if (!fs.existsSync(file)) return [];
  return fs
    .readFileSync(file, "utf8")
    .split("\n")
    .filter(Boolean)
    .map((l) => JSON.parse(l));
}

// Polls without timers, which some tests fake.
async function settle(check: () => boolean, rounds = 10_000) {
  for (let i = 0; !check(); i++) {
    if (i > rounds) throw new Error("never settled");
    await new Promise((r) => setImmediate(r));
  }
}

async function until(check: () => boolean | Promise<boolean>, ms = 5000) {
  const deadline = Date.now() + ms;
  while (!(await check())) {
    if (Date.now() > deadline) throw new Error("timed out");
    await new Promise((r) => setTimeout(r, 20));
  }
}

function accepts(socketPath: string): Promise<boolean> {
  return new Promise((resolve) => {
    const s = net.connect(socketPath);
    s.once("connect", () => (s.destroy(), resolve(true)));
    s.once("error", () => resolve(false));
  });
}

// A socket that reads exactly what it's asked for.
class Reader {
  #buffer = Buffer.alloc(0);
  #waiters: (() => void)[] = [];
  closed = false;
  readonly socket: net.Socket;
  constructor(socket: net.Socket) {
    this.socket = socket;
    socket.on("data", (d: Buffer) => {
      this.#buffer = Buffer.concat([this.#buffer, d]);
      this.#wake();
    });
    socket.on("close", () => {
      this.closed = true;
      this.#wake();
    });
    socket.on("error", () => {});
  }
  #wake() {
    for (const w of this.#waiters.splice(0)) w();
  }
  async read(n: number, ms = 3000): Promise<Buffer> {
    const deadline = Date.now() + ms;
    while (this.#buffer.length < n) {
      if (this.closed) throw new Error(`closed after ${this.#buffer.length} of ${n} bytes`);
      if (Date.now() > deadline) throw new Error(`timed out after ${this.#buffer.length} of ${n} bytes`);
      await new Promise<void>((r) => {
        this.#waiters.push(r);
        setTimeout(r, 50);
      });
    }
    const out = this.#buffer.subarray(0, n);
    this.#buffer = this.#buffer.subarray(n);
    return out;
  }
  // Whether anything arrives within ms.
  async silent(ms: number): Promise<boolean> {
    await new Promise((r) => setTimeout(r, ms));
    return this.#buffer.length === 0;
  }
}

const ipv4 = (address: string, port: number) => Buffer.from([1, ...address.split(".").map(Number), port >> 8, port & 255]);

// Opens a SOCKS5 connection through the agent's socket and sends request,
// answering the reply's code and the reader for what follows.
async function socks(socketPath: string, request: Buffer, sockets?: net.Socket[]): Promise<{ code: number; reader: Reader }> {
  const socket = net.connect(socketPath);
  sockets?.push(socket);
  const reader = new Reader(socket);
  await new Promise<void>((r, j) => (socket.once("connect", () => r()), socket.once("error", j)));
  socket.write(Buffer.from([5, 1, 0]));
  expect([...(await reader.read(2))]).toEqual([5, 0]);
  socket.write(request);
  const reply = await reader.read(10);
  return { code: reply[1]!, reader };
}
const connect = (socketPath: string, address: string, port: number, sockets?: net.Socket[]) => socks(socketPath, Buffer.concat([Buffer.from([5, 1, 0]), ipv4(address, port)]), sockets);

function frame(flags: number, id: number, body = Buffer.alloc(0)) {
  const head = Buffer.alloc(5);
  head.writeUInt16BE(3 + body.length, 0);
  head[2] = flags;
  head.writeUInt16BE(id, 3);
  return Buffer.concat([head, body]);
}
const datagram = (id: number, address: string, port: number, data: Buffer) => frame(0x02, id, Buffer.concat([ipv4(address, port), data]));
async function readFrame(reader: Reader) {
  const length = (await reader.read(2)).readUInt16BE(0);
  const body = await reader.read(length);
  return { flags: body[0], id: body.readUInt16BE(1), rest: body.subarray(3) };
}

function dnsQuery(name: string, type = 1) {
  const head = Buffer.from([0x12, 0x34, 1, 0, 0, 1, 0, 0, 0, 0, 0, 0]);
  const labels = Buffer.concat(name.split(".").map((l) => Buffer.concat([Buffer.from([l.length]), Buffer.from(l)])));
  return Buffer.concat([head, labels, Buffer.from([0, type >> 8, type & 255, 0, 1])]);
}

// An address as a number, and back.
const toInt = (a: string) => a.split(".").reduce((n, o) => n * 256 + Number(o), 0);
const toAddress = (n: number) => [n >>> 24, (n >>> 16) & 255, (n >>> 8) & 255, n & 255].join(".");

describe("the address check", () => {
  test("the non-public ranges are these, so none can go missing unnoticed", () => {
    expect(NON_PUBLIC.map(([a, p]) => `${a}/${p}`)).toEqual([
      "0.0.0.0/8",
      "10.0.0.0/8",
      "100.64.0.0/10",
      "127.0.0.0/8",
      "169.254.0.0/16",
      "172.16.0.0/12",
      "192.0.0.0/24",
      "192.0.2.0/24",
      "192.88.99.0/24",
      "192.168.0.0/16",
      "198.18.0.0/15",
      "198.51.100.0/24",
      "203.0.113.0/24",
      "224.0.0.0/4",
      "240.0.0.0/4",
    ]);
  });

  test("every non-public range is refused at both edges, and the addresses just outside are allowed unless another range holds them", () => {
    const inRange = (n: number) => NON_PUBLIC.some(([a, p]) => n >>> (32 - p) === toInt(a) >>> (32 - p));
    for (const [address, prefix] of NON_PUBLIC) {
      const first = toInt(address);
      const last = first + 2 ** (32 - prefix) - 1;
      expect(isPublic(toAddress(first)), toAddress(first)).toBe(false);
      expect(isPublic(toAddress(last)), toAddress(last)).toBe(false);
      if (first > 0 && !inRange(first - 1)) expect(isPublic(toAddress(first - 1)), toAddress(first - 1)).toBe(true);
      if (last < 2 ** 32 - 1 && !inRange(last + 1)) expect(isPublic(toAddress(last + 1)), toAddress(last + 1)).toBe(true);
    }
  });

  test("172.16/12's edges", () => {
    expect(["172.15.255.255", "172.16.0.0", "172.31.255.255", "172.32.0.0"].filter(isPublic)).toEqual(["172.15.255.255", "172.32.0.0"]);
  });

  test("a literal IPv6 address, or anything else, isn't public", () => {
    for (const a of ["::1", "2606:4700::1", "::ffff:8.8.8.8", "example.com", ""]) expect(isPublic(a)).toBe(false);
    expect(isPublic("8.8.8.8")).toBe(true);
  });
});

describe("SOCKS5", () => {
  test("a CONNECT to a public address is answered 0x00 and carries bytes both ways", async () => {
    const { socketOf, dialed } = await setup();
    const { code, reader } = await connect(socketOf("a1"), PUBLIC, 443);
    expect(code).toBe(0);
    reader.socket.write("hello");
    expect((await reader.read(5)).toString()).toBe("hello");
    expect(dialed).toEqual([`${PUBLIC}:443`]);
  });

  test("any port goes through", async () => {
    const { socketOf, dialed } = await setup();
    const { code, reader } = await connect(socketOf("a1"), "140.82.112.3", 22);
    expect(code).toBe(0);
    reader.socket.write("SSH-2.0");
    expect((await reader.read(7)).toString()).toBe("SSH-2.0");
    expect(dialed).toEqual(["140.82.112.3:22"]);
  });

  test("bytes sent with the request are carried", async () => {
    const { socketOf } = await setup();
    const socket = net.connect(socketOf("a1"));
    const reader = new Reader(socket);
    await new Promise((r) => socket.once("connect", r));
    socket.write(Buffer.concat([Buffer.from([5, 1, 0, 5, 1, 0]), ipv4(PUBLIC, 80), Buffer.from("early")]));
    expect([...(await reader.read(2))]).toEqual([5, 0]);
    expect((await reader.read(10))[1]).toBe(0);
    expect((await reader.read(5)).toString()).toBe("early");
    socket.destroy();
  });

  test.each(["10.0.0.1", "169.254.169.254", "127.0.0.1", "172.16.0.0", "172.31.255.255", "192.168.1.1", "100.64.0.1"])("a CONNECT to %s is answered 0x02 and connects to nothing", async (address) => {
    const { socketOf, dialed } = await setup();
    const { code, reader } = await connect(socketOf("a1"), address, 80);
    expect(code).toBe(2);
    await until(() => reader.closed);
    expect(dialed).toEqual([]);
  });

  test("a CONNECT to a name is answered 0x08, resolving and connecting to nothing", async () => {
    const { socketOf, dialed, record } = await setup();
    const name = Buffer.from("example.com");
    const { code } = await socks(socketOf("a1"), Buffer.concat([Buffer.from([5, 1, 0, 3, name.length]), name, Buffer.from([1, 187])]));
    expect(code).toBe(8);
    expect(dialed).toEqual([]);
    expect(record()).toContainEqual(expect.objectContaining({ agent: "a1", host: "example.com", port: 443, verdict: "refused" }));
  });

  test("a CONNECT to IPv6 is answered 0x08, connecting to nothing", async () => {
    const { socketOf, dialed } = await setup();
    const loopback = Buffer.alloc(16);
    loopback[15] = 1;
    const { code } = await socks(socketOf("a1"), Buffer.concat([Buffer.from([5, 1, 0, 4]), loopback, Buffer.from([0, 80])]));
    expect(code).toBe(8);
    expect(dialed).toEqual([]);
  });

  test.each([2, 3])("command %i is answered 0x07", async (command) => {
    const { socketOf, dialed } = await setup();
    const { code } = await socks(socketOf("a1"), Buffer.concat([Buffer.from([5, command, 0]), ipv4(PUBLIC, 80)]));
    expect(code).toBe(7);
    expect(dialed).toEqual([]);
  });

  test("a client offering no 'no authentication' method is turned away", async () => {
    const { socketOf } = await setup();
    const socket = net.connect(socketOf("a1"));
    const reader = new Reader(socket);
    await new Promise((r) => socket.once("connect", r));
    socket.write(Buffer.from([5, 1, 2]));
    expect([...(await reader.read(2))]).toEqual([5, 0xff]);
    await until(() => reader.closed);
  });

  test("a client that half-closes and reads slowly gets every byte the host sent before closing", async () => {
    const size = 8 * 1024 * 1024;
    // It answers once the client has half-closed, as an HTTP/1.0 server may.
    const host = net.createServer({ allowHalfOpen: true }, (s) => {
      s.resume();
      s.on("end", () => s.end(Buffer.alloc(size, 7)));
    });
    await new Promise<void>((r) => host.listen(0, "127.0.0.1", r));
    cleanup.push(() => new Promise<void>((r) => host.close(() => r())));
    const hostPort = (host.address() as net.AddressInfo).port;
    const { socketOf } = await setup({ dial: () => net.connect({ host: "127.0.0.1", port: hostPort, allowHalfOpen: true }) });
    const socket = net.connect({ path: socketOf("a1"), allowHalfOpen: true });
    await new Promise((r) => socket.once("connect", r));
    socket.write(Buffer.concat([Buffer.from([5, 1, 0, 5, 1, 0]), ipv4(PUBLIC, 80)]));
    socket.end();
    // A pause after every read, so the proxy still holds bytes for it when
    // the host closes.
    let received = 0;
    socket.on("data", (d: Buffer) => {
      received += d.length;
      socket.pause();
      setTimeout(() => socket.resume(), 2);
    });
    await new Promise((r) => socket.once("close", r));
    expect(received).toBe(2 + 10 + size);
  }, 30_000);

  test("a client that stops halfway through its request is closed after the handshake's deadline", async () => {
    const { socketOf } = await setup();
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const socket = net.connect(socketOf("a1"));
    const reader = new Reader(socket);
    await new Promise((r) => socket.once("connect", r));
    socket.write(Buffer.from([5, 1]));
    await new Promise((r) => setImmediate(r));
    await vi.advanceTimersByTimeAsync(HANDSHAKE_TIMEOUT - 1000);
    expect(reader.closed).toBe(false);
    await vi.advanceTimersByTimeAsync(2000);
    await settle(() => reader.closed);
  });

  test("a request split across reads is one request", async () => {
    const { socketOf } = await setup();
    const socket = net.connect(socketOf("a1"));
    const reader = new Reader(socket);
    await new Promise((r) => socket.once("connect", r));
    const bytes = Buffer.concat([Buffer.from([5, 1, 0, 5, 1, 0]), ipv4(PUBLIC, 80)]);
    for (const b of bytes) {
      socket.write(Buffer.from([b]));
      await new Promise((r) => setTimeout(r, 2));
    }
    await reader.read(2);
    expect((await reader.read(10))[1]).toBe(0);
    socket.destroy();
  });
});

describe("UDP over udpgw", () => {
  async function stream(socketOf: (a: string) => string, sockets?: net.Socket[]) {
    const { code, reader } = await connect(socketOf("a1"), "192.0.2.1", 7300, sockets);
    expect(code).toBe(0);
    return reader;
  }

  test("a datagram to a public address is sent, and the answer framed back with the flow's ID and source", async () => {
    const { socketOf } = await setup();
    const reader = await stream(socketOf);
    reader.socket.write(datagram(7, "8.8.8.8", 53, dnsQuery("example.com")));
    const answer = await readFrame(reader);
    expect(answer.flags).toBe(0x02);
    expect(answer.id).toBe(7);
    expect([...answer.rest.subarray(0, 7)]).toEqual([...ipv4("8.8.8.8", 53)]);
    expect(answer.rest.subarray(7, 10).toString()).toBe("re:");
  });

  test("a datagram to a private address is dropped, and recorded once per destination", async () => {
    const { socketOf, record } = await setup();
    const reader = await stream(socketOf);
    for (let i = 0; i < 3; i++) reader.socket.write(datagram(7, "10.0.0.1", 53, dnsQuery("example.com")));
    expect(await reader.silent(300)).toBe(true);
    expect(record().filter((l) => l.address === "10.0.0.1")).toEqual([expect.objectContaining({ agent: "a1", proto: "udp", address: "10.0.0.1", port: 53, verdict: "refused" })]);
  });

  test("a datagram addressed by name or IPv6 is dropped", async () => {
    const { socketOf } = await setup();
    const reader = await stream(socketOf);
    const name = Buffer.from("example.com");
    reader.socket.write(frame(0x02, 1, Buffer.concat([Buffer.from([3, name.length]), name, Buffer.from([0, 53]), Buffer.from("q")])));
    reader.socket.write(frame(0x02, 2, Buffer.concat([Buffer.from([4]), Buffer.alloc(16), Buffer.from([0, 53]), Buffer.from("q")])));
    expect(await reader.silent(300)).toBe(true);
  });

  test("a keepalive is answered with a keepalive on the same flow", async () => {
    const { socketOf } = await setup();
    const reader = await stream(socketOf);
    reader.socket.write(frame(0x01, 7));
    expect(await readFrame(reader)).toEqual({ flags: 0x01, id: 7, rest: Buffer.alloc(0) });
  });

  test("a client that reads none of its answers stops being read, and gets every answer once it reads", async () => {
    const { socketOf } = await setup();
    const reader = await stream(socketOf);
    const count = 200_000;
    const keepalives = Buffer.concat(Array.from({ length: count }, () => frame(0x01, 1)));
    reader.socket.pause();
    reader.socket.write(keepalives);
    await new Promise((r) => setTimeout(r, 300));
    // The proxy holds back, so most of what was sent still waits here.
    expect(reader.socket.writableLength).toBeGreaterThan(0);
    reader.socket.resume();
    expect((await reader.read(keepalives.length, 10_000)).equals(keepalives)).toBe(true);
  }, 30_000);

  test("frames split across reads, and several in one, are each handled once", async () => {
    const { socketOf } = await setup();
    const reader = await stream(socketOf);
    const bytes = Buffer.concat([datagram(1, PUBLIC, 123, Buffer.from("a")), datagram(2, PUBLIC, 123, Buffer.from("b"))]);
    reader.socket.write(bytes.subarray(0, 3));
    await new Promise((r) => setTimeout(r, 20));
    reader.socket.write(bytes.subarray(3, 14));
    await new Promise((r) => setTimeout(r, 20));
    reader.socket.write(bytes.subarray(14));
    const got = [await readFrame(reader), await readFrame(reader)].map((f) => `${f.id}:${f.rest.subarray(7).toString()}`).sort();
    expect(got).toEqual(["1:re:a", "2:re:b"]);
  });

  test("a closed flow is recorded with its packets and bytes, and a new datagram on its ID opens another", async () => {
    const { socketOf, record } = await setup();
    const reader = await stream(socketOf);
    reader.socket.write(datagram(7, PUBLIC, 123, Buffer.from("abc")));
    await readFrame(reader);
    reader.socket.write(frame(0x04, 7));
    await until(() => record().some((l) => l.closed));
    expect(record().find((l) => l.closed)).toMatchObject({ agent: "a1", proto: "udp", address: PUBLIC, port: 123, packetsOut: 1, bytesOut: 3, packetsIn: 1, bytesIn: 6 });
    reader.socket.write(datagram(7, PUBLIC, 123, Buffer.from("x")));
    expect((await readFrame(reader)).id).toBe(7);
    expect(record().filter((l) => l.verdict === "allowed" && l.proto === "udp")).toHaveLength(2);
  });

  test("a flow idle for 30 seconds is closed", async () => {
    const { socketOf, record } = await setup();
    const reader = await stream(socketOf);
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    reader.socket.write(datagram(7, PUBLIC, 123, Buffer.from("quiet")));
    await settle(() => record().some((l) => l.verdict === "allowed"));
    await vi.advanceTimersByTimeAsync(29_000);
    expect(record().some((l) => l.closed)).toBe(false);
    await vi.advanceTimersByTimeAsync(2_000);
    expect(record().some((l) => l.closed)).toBe(true);
  });

  test("a lookup's name and type are recorded", async () => {
    const { socketOf, record } = await setup();
    const reader = await stream(socketOf);
    reader.socket.write(datagram(7, "8.8.8.8", 53, dnsQuery("example.com", 33)));
    await readFrame(reader);
    expect(record()).toContainEqual(expect.objectContaining({ agent: "a1", proto: "udp", address: "8.8.8.8", port: 53, dns: "example.com", type: "SRV" }));
  });
});

describe("the bounds", () => {
  test(`an agent holding ${MAX_CONNECTIONS} connections is refused one more, and the others stay open`, async () => {
    const { socketOf, sockets } = await setup();
    const open = [];
    for (let i = 0; i < MAX_CONNECTIONS; i++) open.push(await connect(socketOf("a1"), PUBLIC, 80, sockets));
    expect(open.every((c) => c.code === 0)).toBe(true);
    expect((await connect(socketOf("a1"), PUBLIC, 80, sockets)).code).toBe(1);
    const last = open.at(-1)!.reader;
    last.socket.write("still");
    expect((await last.read(5)).toString()).toBe("still");
    // A closed one makes room.
    open[0]!.reader.socket.destroy();
    await until(async () => {
      const c = await connect(socketOf("a1"), PUBLIC, 80, sockets);
      return c.code === 0;
    });
  }, 30_000);

  test(`an agent's ${MAX_FLOWS} flows are all it gets`, async () => {
    const { socketOf, record } = await setup();
    const { reader } = await connect(socketOf("a1"), "192.0.2.1", 7300);
    // In batches, so the stand-in server's receive buffer drops none.
    for (let id = 0; id < MAX_FLOWS; id += 64) {
      for (let i = id; i < id + 64; i++) reader.socket.write(datagram(i, PUBLIC, 123, Buffer.from("x")));
      for (let i = 0; i < 64; i++) await readFrame(reader);
    }
    reader.socket.write(datagram(MAX_FLOWS, PUBLIC, 123, Buffer.from("x")));
    expect(await reader.silent(300)).toBe(true);
    expect(record()).toContainEqual(expect.objectContaining({ agent: "a1", verdict: "refused", reason: `over ${MAX_FLOWS} flows` }));
    // An existing flow still works.
    reader.socket.write(datagram(0, PUBLIC, 123, Buffer.from("y")));
    expect((await readFrame(reader)).id).toBe(0);
  }, 30_000);

  test(`an agent's ${MAX_STREAMS} udpgw streams are all it gets`, async () => {
    const { socketOf, sockets } = await setup();
    for (let i = 0; i < MAX_STREAMS; i++) expect((await connect(socketOf("a1"), "192.0.2.1", 7300, sockets)).code).toBe(0);
    expect((await connect(socketOf("a1"), "192.0.2.1", 7300, sockets)).code).toBe(1);
    // Streams are counted apart from connections.
    expect((await connect(socketOf("a1"), PUBLIC, 80, sockets)).code).toBe(0);
  }, 60_000);

  test(`an agent holding ${MAX_SOCKETS} sockets of any kind is refused one more`, async () => {
    const { socketOf, sockets, record } = await setup();
    for (let i = 0; i < MAX_SOCKETS; i++) {
      const s = net.connect(socketOf("a1"));
      sockets.push(s);
      s.on("error", () => {});
      await new Promise((r) => s.once("connect", r));
    }
    const extra = new Reader(net.connect(socketOf("a1")));
    sockets.push(extra.socket);
    await until(() => extra.closed);
    expect(record()).toContainEqual(expect.objectContaining({ agent: "a1", verdict: "refused", reason: `over ${MAX_SOCKETS} sockets` }));
  }, 60_000);

  test("each agent has bounds of its own", async () => {
    const { socketOf, sockets } = await setup({ agents: ["a1", "a2"] });
    for (let i = 0; i < MAX_CONNECTIONS; i++) await connect(socketOf("a1"), PUBLIC, 80, sockets);
    expect((await connect(socketOf("a2"), PUBLIC, 80, sockets)).code).toBe(0);
  }, 30_000);

  test("a host that doesn't answer is given up after 30 seconds with 0x04", async () => {
    // A socket that never connects.
    let dialed = false;
    const { socketOf, record } = await setup({
      dial: () => {
        dialed = true;
        return new net.Socket();
      },
    });
    const socket = net.connect(socketOf("a1"));
    const reader = new Reader(socket);
    await new Promise((r) => socket.once("connect", r));
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    socket.write(Buffer.concat([Buffer.from([5, 1, 0, 5, 1, 0]), ipv4(PUBLIC, 80)]));
    await settle(() => dialed);
    await vi.advanceTimersByTimeAsync(29_000);
    expect(record().some((l) => l.verdict === "failed")).toBe(false);
    await vi.advanceTimersByTimeAsync(2_000);
    vi.useRealTimers();
    await reader.read(2);
    expect((await reader.read(10))[1]).toBe(4);
    expect(record()).toContainEqual(expect.objectContaining({ agent: "a1", address: PUBLIC, port: 80, verdict: "failed" }));
  });
});

describe("the sockets", () => {
  test("a folder made while the proxy runs is served, with a socket anyone may use", async () => {
    const { root, socketOf } = await setup();
    fs.mkdirSync(path.join(root, "agents", "a1b2c3d4e5f6"));
    await until(() => accepts(socketOf("a1b2c3d4e5f6")), 5000);
    expect(fs.statSync(socketOf("a1b2c3d4e5f6")).mode & 0o777).toBe(0o666);
  });

  test("a removed folder's connections and flows are closed, and nothing serves it", async () => {
    const { root, socketOf, proxy } = await setup({ agents: ["a1", "a2"] });
    const tcp = await connect(socketOf("a1"), PUBLIC, 80);
    const udp = await connect(socketOf("a1"), "192.0.2.1", 7300);
    const other = await connect(socketOf("a2"), PUBLIC, 80);
    fs.rmSync(path.join(root, "agents", "a1"), { recursive: true });
    await until(() => tcp.reader.closed && udp.reader.closed);
    expect(proxy.agents()).toEqual(["a2"]);
    expect(await accepts(socketOf("a1"))).toBe(false);
    other.reader.socket.write("ok");
    expect((await other.reader.read(2)).toString()).toBe("ok");
  });

  test.each(["a folder it can't write in", "a stale socket it can't remove"])("%s costs no other agent its socket, and is served once it's made anew", async (kind) => {
    const { root, socketOf, proxy } = await setup();
    const bad = path.join(root, "agents", "bad");
    fs.mkdirSync(bad);
    if (kind === "a stale socket it can't remove") fs.writeFileSync(path.join(bad, "proxy.sock"), "");
    fs.chmodSync(bad, 0o555);
    cleanup.push(() => fs.chmodSync(bad, 0o755));
    const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    fs.mkdirSync(path.join(root, "agents", "good"));
    await until(() => accepts(socketOf("good")));
    expect(stderr.mock.calls.some(([line]) => String(line).startsWith("jen-egress: can't serve bad: "))).toBe(true);
    stderr.mockRestore();
    expect(await accepts(socketOf("a1"))).toBe(true);
    fs.chmodSync(bad, 0o755);
    fs.rmSync(bad, { recursive: true });
    await until(() => !proxy.agents().includes("bad"));
    fs.mkdirSync(bad);
    await until(() => accepts(socketOf("bad")));
  });

  test("a fresh volume gets agents/ and log/, and a folder made right after is served", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "jen-egress-"));
    const proxy = await startProxy({ root });
    cleanup.push(async () => {
      await proxy.close();
      fs.rmSync(root, { recursive: true, force: true });
    });
    expect(fs.statSync(path.join(root, "agents")).isDirectory()).toBe(true);
    expect(fs.statSync(path.join(root, "log")).isDirectory()).toBe(true);
    fs.mkdirSync(path.join(root, "agents", "a1"));
    await until(() => accepts(path.join(root, "agents", "a1", "proxy.sock")));
  });

  test("after a restart, the sockets a previous run left are replaced and served", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "jen-egress-"));
    const socketOf = (a: string) => path.join(root, "agents", a, "proxy.sock");
    for (const a of ["a1", "a2"]) fs.mkdirSync(path.join(root, "agents", a), { recursive: true });
    // A proxy killed outright leaves its socket files, which nothing serves.
    for (const a of ["a1", "a2"]) {
      const child = spawn(process.execPath, ["-e", `require("net").createServer().listen(${JSON.stringify(socketOf(a))})`], { stdio: "ignore" });
      await until(() => fs.existsSync(socketOf(a)));
      child.kill("SIGKILL");
      await new Promise((r) => child.once("exit", r));
      expect(await accepts(socketOf(a))).toBe(false);
    }
    const proxy = await startProxy({ root });
    cleanup.push(async () => {
      await proxy.close();
      fs.rmSync(root, { recursive: true, force: true });
    });
    for (const a of ["a1", "a2"]) await until(() => accepts(socketOf(a)));
  });
});

describe("the record", () => {
  test("a connection's open and close, with the bytes each way, and a refusal", async () => {
    const { socketOf, record } = await setup();
    const { reader } = await connect(socketOf("a1"), PUBLIC, 443);
    reader.socket.write("abcd");
    await reader.read(4);
    reader.socket.end();
    await until(() => record().some((l) => l.closed));
    await connect(socketOf("a1"), "10.0.0.1", 80);
    await until(() => record().some((l) => l.verdict === "refused"));
    const lines = record();
    expect(lines).toEqual([
      { time: expect.any(String), agent: "a1", proto: "tcp", address: PUBLIC, port: 443, verdict: "allowed" },
      { time: expect.any(String), agent: "a1", proto: "tcp", address: PUBLIC, port: 443, closed: true, bytesOut: 4, bytesIn: 4 },
      { time: expect.any(String), agent: "a1", proto: "tcp", address: "10.0.0.1", port: 80, verdict: "refused", reason: "not public" },
    ]);
    expect(Number.isNaN(Date.parse(lines[0]!.time as string))).toBe(false);
  });

  test(`it's rotated at ${LOG_MAX} bytes with ${LOG_KEPT} older files kept`, async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "jen-egress-"));
    const file = path.join(root, "log", "connections.jsonl");
    fs.mkdirSync(path.join(root, "log"), { recursive: true });
    fs.mkdirSync(path.join(root, "agents", "a1"), { recursive: true });
    fs.writeFileSync(`${file}.2`, "oldest\n");
    fs.writeFileSync(`${file}.1`, "older\n");
    fs.writeFileSync(file, "x".repeat(LOG_MAX - 10) + "\n");
    const proxy = await startProxy({ root });
    cleanup.push(async () => {
      await proxy.close();
      fs.rmSync(root, { recursive: true, force: true });
    });
    await until(() => accepts(path.join(root, "agents", "a1", "proxy.sock")));
    await connect(path.join(root, "agents", "a1", "proxy.sock"), "10.0.0.1", 80);
    await until(() => fs.existsSync(file) && fs.readFileSync(file, "utf8").includes("10.0.0.1"));
    expect(fs.readFileSync(`${file}.1`, "utf8").length).toBe(LOG_MAX - 9);
    expect(fs.readFileSync(`${file}.2`, "utf8")).toBe("older\n");
    expect(fs.existsSync(`${file}.3`)).toBe(false);
  });
});

test("a DNS query's name and type are read, and anything else isn't", () => {
  expect(parseDnsQuery(dnsQuery("example.com"))).toEqual({ name: "example.com", type: "A" });
  expect(parseDnsQuery(dnsQuery("_mongodb._tcp.x.net", 33))).toEqual({ name: "_mongodb._tcp.x.net", type: "SRV" });
  expect(parseDnsQuery(dnsQuery("a.b", 999))).toEqual({ name: "a.b", type: "999" });
  expect(parseDnsQuery(Buffer.from("not dns"))).toBeUndefined();
  expect(parseDnsQuery(dnsQuery("example.com").subarray(0, 20))).toBeUndefined();
});
