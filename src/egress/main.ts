// jen's egress proxy, the one way out for granted workspaces. It runs in a
// container of its own, on a network nothing else joins, holding no secret.
// Each granted agent has a folder under /egress/agents/, and the proxy serves
// SOCKS5 on a Unix socket in it, which the agent's helper reaches through a
// read-only mount of that folder alone. So a connection's agent is the folder
// it came through.
//
// It takes only CONNECT to an IPv4 address, and never resolves a name. The
// workspace resolves names itself, through real DNS carried as UDP, so its
// relay always asks for an address. Checking the address it is asked for, and
// connecting to exactly that address, leaves nothing between the check and the
// connection: no lookup whose answers could mix public and private addresses,
// and no DNS rebinding, since what is checked is what is connected to. Every
// address outside the public IPv4 ranges is refused.
//
// UDP arrives in tun2proxy's udpgw framing, inside a CONNECT to the reserved
// address 192.0.2.1:7300, and each datagram is checked as a connection is.
// Every connection, flow, lookup and refusal is written to /egress/log/.

import dgram from "node:dgram";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";

// Fixed bounds, not settings.
export const MAX_CONNECTIONS = 256; // open TCP connections per agent
export const MAX_FLOWS = 512; // UDP flows per agent
export const MAX_STREAMS = 1024; // udpgw streams per agent
// Open sockets per agent, of every kind: connections and streams, with room
// for those still in their handshake.
export const MAX_SOCKETS = MAX_CONNECTIONS + MAX_STREAMS + 256;
export const HANDSHAKE_TIMEOUT = 10_000;
export const CONNECT_TIMEOUT = 30_000;
export const FLOW_IDLE = 30_000;
export const LOG_MAX = 10 * 1024 * 1024;
export const LOG_KEPT = 2;

export const UDPGW = { address: "192.0.2.1", port: 7300 };

// Every IPv4 range that isn't public. The proxy's network has no IPv6.
export const NON_PUBLIC: [string, number][] = [
  ["0.0.0.0", 8],
  ["10.0.0.0", 8],
  ["100.64.0.0", 10],
  ["127.0.0.0", 8],
  ["169.254.0.0", 16],
  ["172.16.0.0", 12],
  ["192.0.0.0", 24],
  ["192.0.2.0", 24],
  ["192.88.99.0", 24],
  ["192.168.0.0", 16],
  ["198.18.0.0", 15],
  ["198.51.100.0", 24],
  ["203.0.113.0", 24],
  ["224.0.0.0", 4],
  ["240.0.0.0", 4],
];
const blocked = new net.BlockList();
for (const [address, prefix] of NON_PUBLIC) blocked.addSubnet(address, prefix, "ipv4");

export function isPublic(address: string): boolean {
  return net.isIPv4(address) && !blocked.check(address, "ipv4");
}

// SOCKS5 replies.
const SUCCEEDED = 0x00;
const GENERAL_FAILURE = 0x01;
const NOT_ALLOWED = 0x02;
const NETWORK_UNREACHABLE = 0x03;
const HOST_UNREACHABLE = 0x04;
const CONNECTION_REFUSED = 0x05;
const COMMAND_NOT_SUPPORTED = 0x07;
const ADDRESS_NOT_SUPPORTED = 0x08;

// udpgw flags.
const KEEPALIVE = 0x01;
const DATA = 0x02;
const CLOSE = 0x04;

export interface ProxyOptions {
  // The volume's root, /egress in the container.
  root: string;
  // Where a checked address is actually reached: a TCP connection's socket,
  // and where a datagram is sent. Tests stand local servers in for public
  // addresses; the proxy itself always reaches the address it checked.
  dial?: (address: string, port: number) => net.Socket;
  route?: (address: string, port: number) => { address: string; port: number };
}

export interface Proxy {
  // The agents served, by folder.
  agents(): string[];
  close(): Promise<void>;
}

interface Agent {
  id: string;
  server: net.Server;
  sockets: Set<net.Socket>;
  connections: number;
  flows: number;
  streams: number;
  closers: Set<() => void>;
}

export async function startProxy(options: ProxyOptions): Promise<Proxy> {
  const route = options.route ?? ((address: string, port: number) => ({ address, port }));
  const dial = options.dial ?? ((address: string, port: number) => net.connect({ host: address, port, family: 4, allowHalfOpen: true }));
  const agentsDir = path.join(options.root, "agents");
  const logDir = path.join(options.root, "log");
  fs.mkdirSync(agentsDir, { recursive: true });
  fs.mkdirSync(logDir, { recursive: true });
  const record = createRecord(path.join(logDir, "connections.jsonl"));
  const agents = new Map<string, Agent>();

  function scan() {
    let present: Set<string>;
    try {
      present = new Set(fs.readdirSync(agentsDir, { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => e.name));
    } catch {
      present = new Set();
    }
    for (const id of present) if (!agents.has(id) && /^[A-Za-z0-9_-]{1,64}$/.test(id)) serve(id);
    for (const id of [...agents.keys()]) if (!present.has(id)) drop(id);
  }

  function serve(id: string) {
    const socketPath = path.join(agentsDir, id, "proxy.sock");
    const agent: Agent = { id, server: net.createServer({ allowHalfOpen: true }), sockets: new Set(), connections: 0, flows: 0, streams: 0, closers: new Set() };
    agents.set(id, agent);
    agent.server.on("connection", (socket) => {
      socket.on("error", () => socket.destroy());
      if (agent.sockets.size >= MAX_SOCKETS) {
        record.write({ agent: agent.id, proto: "tcp", verdict: "refused", reason: `over ${MAX_SOCKETS} sockets` });
        return socket.destroy();
      }
      agent.sockets.add(socket);
      socket.on("close", () => agent.sockets.delete(socket));
      handshake(agent, socket);
    });
    // A folder that can't be served stays listed, unserved, so it's tried
    // again only once it's removed and made anew, and it costs no other agent
    // its socket.
    agent.server.on("error", (error) => process.stderr.write(`jen-egress: can't serve ${id}: ${error.message}\n`));
    // A socket file a previous run left refuses connections until replaced.
    try {
      fs.rmSync(socketPath, { force: true });
    } catch (error) {
      process.stderr.write(`jen-egress: can't serve ${id}: ${error instanceof Error ? error.message : String(error)}\n`);
      return;
    }
    agent.server.listen(socketPath, () => {
      try {
        fs.chmodSync(socketPath, 0o666);
      } catch {}
    });
  }

  function drop(id: string) {
    const agent = agents.get(id);
    if (!agent) return;
    agents.delete(id);
    agent.server.close();
    for (const close of agent.closers) close();
    for (const socket of agent.sockets) socket.destroy();
  }

  function handshake(agent: Agent, client: net.Socket) {
    let buffer = Buffer.alloc(0);
    let greeted = false;
    // A client that never finishes its request holds nothing for long.
    const deadline = setTimeout(() => client.destroy(), HANDSHAKE_TIMEOUT);
    client.on("close", () => clearTimeout(deadline));
    const onData = (chunk: Buffer) => {
      buffer = Buffer.concat([buffer, chunk]);
      if (!greeted) {
        if (buffer.length < 2) return;
        if (buffer[0] !== 5) return client.destroy();
        const methods = buffer[1];
        if (buffer.length < 2 + methods) return;
        const offered = buffer.subarray(2, 2 + methods);
        buffer = buffer.subarray(2 + methods);
        if (!offered.includes(0x00)) {
          clearTimeout(deadline);
          client.end(Buffer.from([5, 0xff]), () => client.destroy());
          return;
        }
        client.write(Buffer.from([5, 0x00]));
        greeted = true;
      }
      const request = parseRequest(buffer);
      if (request === "incomplete") return;
      clearTimeout(deadline);
      client.off("data", onData);
      client.pause();
      if (request === "malformed") return client.destroy();
      const rest = buffer.subarray(request.length);
      if (request.command !== 1) {
        record.write({ agent: agent.id, proto: "tcp", verdict: "refused", reason: "not CONNECT", command: request.command });
        return reply(client, COMMAND_NOT_SUPPORTED, true);
      }
      if (request.type !== "ipv4") {
        record.write({ agent: agent.id, proto: "tcp", host: request.host, port: request.port, verdict: "refused", reason: request.type === "name" ? "a name, not an address" : "IPv6" });
        return reply(client, ADDRESS_NOT_SUPPORTED, true);
      }
      if (request.host === UDPGW.address && request.port === UDPGW.port) return udpgw(agent, client, rest);
      connect(agent, client, request.host, request.port, rest);
    };
    client.on("data", onData);
  }

  function connect(agent: Agent, client: net.Socket, address: string, port: number, rest: Buffer) {
    if (!isPublic(address)) {
      record.write({ agent: agent.id, proto: "tcp", address, port, verdict: "refused", reason: "not public" });
      return reply(client, NOT_ALLOWED, true);
    }
    if (agent.connections >= MAX_CONNECTIONS) {
      record.write({ agent: agent.id, proto: "tcp", address, port, verdict: "refused", reason: `over ${MAX_CONNECTIONS} connections` });
      return reply(client, GENERAL_FAILURE, true);
    }
    agent.connections++;
    let counted = true;
    const release = () => {
      if (counted) agent.connections--;
      counted = false;
    };
    const upstream = dial(address, port);
    let opened = false;
    let sent = 0;
    let received = 0;
    const timer = setTimeout(() => {
      upstream.destroy();
      if (!opened) {
        release();
        record.write({ agent: agent.id, proto: "tcp", address, port, verdict: "failed", reason: "no answer in 30 seconds" });
        reply(client, HOST_UNREACHABLE, true);
      }
    }, CONNECT_TIMEOUT);
    const closer = () => upstream.destroy();
    agent.closers.add(closer);
    upstream.once("connect", () => {
      clearTimeout(timer);
      opened = true;
      record.write({ agent: agent.id, proto: "tcp", address, port, verdict: "allowed" });
      reply(client, SUCCEEDED, false);
      if (rest.length) {
        sent += rest.length;
        upstream.write(rest);
      }
      client.on("data", (d: Buffer) => (sent += d.length));
      upstream.on("data", (d: Buffer) => (received += d.length));
      client.pipe(upstream);
      upstream.pipe(client);
      client.resume();
    });
    upstream.on("error", (error: NodeJS.ErrnoException) => {
      if (opened) return client.destroy();
      clearTimeout(timer);
      release();
      record.write({ agent: agent.id, proto: "tcp", address, port, verdict: "failed", reason: error.code ?? error.message });
      reply(client, error.code === "ECONNREFUSED" ? CONNECTION_REFUSED : error.code === "ENETUNREACH" ? NETWORK_UNREACHABLE : error.code === "EHOSTUNREACH" ? HOST_UNREACHABLE : GENERAL_FAILURE, true);
    });
    upstream.on("close", () => {
      agent.closers.delete(closer);
      if (opened) {
        release();
        record.write({ agent: agent.id, proto: "tcp", address, port, closed: true, bytesOut: sent, bytesIn: received });
        // What the upstream sent is still owed to the client: close it once
        // that's written, not before.
        if (client.writableFinished) client.destroy();
        else {
          client.once("finish", () => client.destroy());
          client.end();
        }
      }
    });
    client.on("close", () => upstream.destroy());
  }

  // tun2proxy's udpgw stream: LEN(2) FLAGS(1) CONN_ID(2) [ATYP ADDR PORT] DATA,
  // big-endian. Each CONN_ID is a flow, sent from a UDP socket of its own.
  function udpgw(agent: Agent, client: net.Socket, rest: Buffer) {
    if (agent.streams >= MAX_STREAMS) {
      record.write({ agent: agent.id, proto: "udp", verdict: "refused", reason: `over ${MAX_STREAMS} udpgw streams` });
      return reply(client, GENERAL_FAILURE, true);
    }
    agent.streams++;
    reply(client, SUCCEEDED, false);
    interface Flow {
      socket?: dgram.Socket;
      idle?: NodeJS.Timeout;
      destinations: Map<string, { address: string; port: number; packetsOut: number; bytesOut: number; packetsIn: number; bytesIn: number }>;
      refused: Set<string>;
    }
    const flows = new Map<number, Flow>();
    let buffer = rest;

    const frame = (flags: number, id: number, body?: Buffer) => {
      const head = Buffer.alloc(5);
      head.writeUInt16BE(3 + (body?.length ?? 0), 0);
      head[2] = flags;
      head.writeUInt16BE(id, 3);
      if (client.destroyed) return;
      // A client that reads nothing holds no more than a buffer's worth: a
      // datagram for it is dropped, as UDP may be, and its own frames aren't
      // read until it catches up.
      if (client.writableNeedDrain && flags === DATA) return;
      if (!client.write(body ? Buffer.concat([head, body]) : head) && !client.isPaused()) {
        client.pause();
        client.once("drain", () => client.resume());
      }
    };

    const closeFlow = (id: number) => {
      const flow = flows.get(id);
      if (!flow) return;
      flows.delete(id);
      agent.flows--;
      clearTimeout(flow.idle);
      flow.socket?.close();
      for (const d of flow.destinations.values()) {
        record.write({ agent: agent.id, proto: "udp", address: d.address, port: d.port, closed: true, packetsOut: d.packetsOut, bytesOut: d.bytesOut, packetsIn: d.packetsIn, bytesIn: d.bytesIn });
      }
    };
    const touch = (id: number, flow: Flow) => {
      clearTimeout(flow.idle);
      flow.idle = setTimeout(() => closeFlow(id), FLOW_IDLE);
    };

    const datagram = (id: number, frameBody: Buffer) => {
      let flow = flows.get(id);
      if (!flow) {
        if (agent.flows >= MAX_FLOWS) {
          record.write({ agent: agent.id, proto: "udp", verdict: "refused", reason: `over ${MAX_FLOWS} flows` });
          return;
        }
        flow = { destinations: new Map(), refused: new Set() };
        flows.set(id, flow);
        agent.flows++;
      }
      touch(id, flow);
      const target = parseAddress(frameBody, 0);
      if (typeof target === "string") return;
      const data = frameBody.subarray(target.length);
      const key = `${target.host}:${target.port}`;
      if (target.type !== "ipv4" || !isPublic(target.host)) {
        if (!flow.refused.has(key)) {
          flow.refused.add(key);
          record.write({ agent: agent.id, proto: "udp", ...(target.type === "ipv4" ? { address: target.host } : { host: target.host }), port: target.port, verdict: "refused", reason: target.type === "ipv4" ? "not public" : target.type === "name" ? "a name, not an address" : "IPv6" });
        }
        return;
      }
      if (!flow.socket) {
        const socket = dgram.createSocket("udp4");
        flow.socket = socket;
        const current = flow;
        socket.on("error", () => {});
        socket.on("message", (message, from) => {
          if (flows.get(id) !== current) return;
          touch(id, current);
          const back = [...current.destinations.values()].find((d) => {
            const r = route(d.address, d.port);
            return r.address === from.address && r.port === from.port;
          });
          if (!back) return;
          back.packetsIn++;
          back.bytesIn += message.length;
          frame(DATA, id, Buffer.concat([encodeAddress(back.address, back.port), message]));
        });
      }
      let destination = flow.destinations.get(key);
      if (!destination) {
        destination = { address: target.host, port: target.port, packetsOut: 0, bytesOut: 0, packetsIn: 0, bytesIn: 0 };
        flow.destinations.set(key, destination);
        record.write({ agent: agent.id, proto: "udp", address: target.host, port: target.port, verdict: "allowed" });
      }
      destination.packetsOut++;
      destination.bytesOut += data.length;
      if (target.port === 53) {
        const query = parseDnsQuery(data);
        if (query) record.write({ agent: agent.id, proto: "udp", address: target.host, port: 53, dns: query.name, type: query.type });
      }
      const r = route(target.host, target.port);
      flow.socket.send(data, r.port, r.address);
    };

    const onData = (chunk: Buffer) => {
      buffer = buffer.length ? Buffer.concat([buffer, chunk]) : chunk;
      while (buffer.length >= 2) {
        const length = buffer.readUInt16BE(0);
        if (buffer.length < 2 + length) break;
        const body = buffer.subarray(2, 2 + length);
        buffer = buffer.subarray(2 + length);
        if (length < 3) continue;
        const flags = body[0];
        const id = body.readUInt16BE(1);
        if (flags & KEEPALIVE) frame(KEEPALIVE, id);
        else if (flags & CLOSE) closeFlow(id);
        else if (flags & DATA) datagram(id, body.subarray(3));
      }
    };
    const closeAll = () => {
      for (const id of [...flows.keys()]) closeFlow(id);
    };
    agent.closers.add(closeAll);
    client.on("close", () => {
      agent.streams--;
      agent.closers.delete(closeAll);
      closeAll();
    });
    client.on("data", onData);
    if (buffer.length) {
      const pending = buffer;
      buffer = Buffer.alloc(0);
      onData(pending);
    }
    client.resume();
  }

  // Watch first, then scan, so a folder made between the two isn't missed.
  const watcher = fs.watch(agentsDir, () => scan());
  watcher.on("error", (error) => process.stderr.write(`jen-egress: watching ${agentsDir} failed: ${error.message}\n`));
  scan();

  return {
    agents: () => [...agents.keys()],
    async close() {
      watcher.close();
      await Promise.all(
        [...agents.values()].map((agent) => {
          drop(agent.id);
          return new Promise<void>((resolve) => agent.server.close(() => resolve()));
        }),
      );
      record.close();
    },
  };
}

function reply(client: net.Socket, code: number, end: boolean) {
  const message = Buffer.from([5, code, 0, 1, 0, 0, 0, 0, 0, 0]);
  // A refusal ends the connection, whether or not the client ends its side.
  if (end) client.end(message, () => client.destroy());
  else client.write(message);
}

type Target = { type: "ipv4" | "ipv6" | "name"; host: string; port: number; length: number };

// ATYP ADDR PORT at offset, as SOCKS5 and udpgw both encode it.
function parseAddress(buffer: Buffer, offset: number): Target | "incomplete" | "malformed" {
  if (buffer.length < offset + 1) return "incomplete";
  const atyp = buffer[offset];
  let host: string;
  let end: number;
  let type: Target["type"];
  if (atyp === 1) {
    end = offset + 5;
    if (buffer.length < end + 2) return "incomplete";
    host = [...buffer.subarray(offset + 1, end)].join(".");
    type = "ipv4";
  } else if (atyp === 3) {
    if (buffer.length < offset + 2) return "incomplete";
    end = offset + 2 + buffer[offset + 1];
    if (buffer.length < end + 2) return "incomplete";
    host = buffer.subarray(offset + 2, end).toString("latin1");
    type = "name";
  } else if (atyp === 4) {
    end = offset + 17;
    if (buffer.length < end + 2) return "incomplete";
    const words = [];
    for (let i = offset + 1; i < end; i += 2) words.push(buffer.readUInt16BE(i).toString(16));
    host = words.join(":");
    type = "ipv6";
  } else {
    return "malformed";
  }
  return { type, host, port: buffer.readUInt16BE(end), length: end + 2 - offset };
}

function parseRequest(buffer: Buffer): (Target & { command: number }) | "incomplete" | "malformed" {
  if (buffer.length < 4) return "incomplete";
  if (buffer[0] !== 5) return "malformed";
  const target = parseAddress(buffer, 3);
  if (typeof target === "string") return target;
  return { ...target, command: buffer[1], length: 3 + target.length };
}

function encodeAddress(address: string, port: number): Buffer {
  return Buffer.from([1, ...address.split(".").map(Number), port >> 8, port & 255]);
}

const DNS_TYPES: Record<number, string> = { 1: "A", 2: "NS", 5: "CNAME", 6: "SOA", 12: "PTR", 15: "MX", 16: "TXT", 28: "AAAA", 33: "SRV", 64: "SVCB", 65: "HTTPS", 255: "ANY" };

// The first question of a DNS query: its name and type.
export function parseDnsQuery(data: Buffer): { name: string; type: string } | undefined {
  if (data.length < 12 || data.readUInt16BE(4) < 1) return undefined;
  const labels: string[] = [];
  let i = 12;
  while (i < data.length) {
    const n = data[i];
    if (n === 0) {
      if (i + 3 > data.length) return undefined;
      const type = data.readUInt16BE(i + 1);
      return { name: labels.join(".") || ".", type: DNS_TYPES[type] ?? String(type) };
    }
    if (n > 63 || i + 1 + n > data.length) return undefined;
    labels.push(data.subarray(i + 1, i + 1 + n).toString("latin1"));
    i += 1 + n;
  }
  return undefined;
}

// JSON lines, rotated at LOG_MAX with LOG_KEPT older files.
function createRecord(file: string) {
  let fd = fs.openSync(file, "a");
  let size = fs.fstatSync(fd).size;
  let closed = false;
  return {
    write(entry: Record<string, unknown>) {
      // Connections closing after the proxy does write nothing: the number
      // may already be another file's.
      if (closed) return;
      const line = Buffer.from(JSON.stringify({ time: new Date().toISOString(), ...entry }) + "\n");
      try {
        if (size + line.length > LOG_MAX && size > 0) {
          fs.closeSync(fd);
          for (let n = LOG_KEPT; n >= 1; n--) {
            const from = n === 1 ? file : `${file}.${n - 1}`;
            if (fs.existsSync(from)) fs.renameSync(from, `${file}.${n}`);
          }
          fd = fs.openSync(file, "a");
          size = 0;
        }
        fs.writeSync(fd, line);
        size += line.length;
      } catch (error) {
        process.stderr.write(`jen-egress: can't write the record: ${error instanceof Error ? error.message : String(error)}\n`);
      }
    },
    close() {
      closed = true;
      fs.closeSync(fd);
    },
  };
}

if (import.meta.main) {
  process.on("SIGINT", () => process.exit(130));
  process.on("SIGTERM", () => process.exit(143));
  await startProxy({ root: "/egress" });
  process.stderr.write("jen-egress: serving\n");
}
