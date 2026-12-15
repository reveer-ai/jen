// Throwaway SOCKS5 proxy from the JEN-41 experiment on 2026-12-15 (see the
// design's Evidence): CONNECT plus tun2proxy's udpgw framing, public IPv4 only, on
// a Unix socket per agent folder, logging a line per connection. Not jen's code.
import net from "node:net"; import dgram from "node:dgram"; import dns from "node:dns/promises"; import fs from "node:fs";
const block = new net.BlockList();
for (const [a, p] of [["0.0.0.0",8],["10.0.0.0",8],["100.64.0.0",10],["127.0.0.0",8],["169.254.0.0",16],["172.16.0.0",12],["192.0.0.0",24],["192.0.2.0",24],["192.88.99.0",24],["192.168.0.0",16],["198.18.0.0",15],["198.51.100.0",24],["203.0.113.0",24],["224.0.0.0",4],["240.0.0.0",4]]) block.addSubnet(a, p, "ipv4");
const log = (o) => console.log(JSON.stringify({ t: new Date().toISOString(), ...o }));
// tun2proxy's udpgw framing: LEN(2) FLAGS(1) CONN_ID(2) [ATYP ADDR PORT] DATA, big-endian.
function udpgw(agent, c) {
  const socks = new Map(); let buf = Buffer.alloc(0);
  const send = (flags, id, addr, port, data) => {
    const a = Buffer.from([1, ...addr.split(".").map(Number), port >> 8, port & 255]);
    const body = Buffer.concat([Buffer.from([flags, id >> 8, id & 255]), a, data]);
    const len = Buffer.alloc(2); len.writeUInt16BE(body.length); c.write(Buffer.concat([len, body]));
  };
  c.on("data", async (d) => {
    buf = Buffer.concat([buf, d]);
    while (buf.length >= 2 && buf.length >= 2 + buf.readUInt16BE(0)) {
      const n = buf.readUInt16BE(0), f = buf.subarray(2, 2 + n); buf = buf.subarray(2 + n);
      const flags = f[0], id = f.readUInt16BE(1);
      if (flags & 4) { socks.get(id)?.close(); socks.delete(id); continue; }
      if (!(flags & 2)) continue;
      let host, o; const atyp = f[3];
      if (atyp === 1) { host = [...f.subarray(4, 8)].join("."); o = 8; }
      else if (atyp === 3) { const l = f[4]; host = f.subarray(5, 5 + l).toString(); o = 5 + l; }
      else { log({ agent, udp: true, refused: "IPv6" }); continue; }
      const port = f.readUInt16BE(o), data = f.subarray(o + 2);
      let addr;
      try { addr = net.isIPv4(host) ? host : (await dns.lookup(host, { family: 4 })).address; } catch { log({ agent, udp: true, host, port, refused: "no such host" }); continue; }
      if (block.check(addr, "ipv4")) { log({ agent, udp: true, host, port, address: addr, refused: "not public" }); continue; }
      let s = socks.get(id);
      if (!s) { s = dgram.createSocket("udp4"); socks.set(id, s); s.on("message", (m, r) => send(2, id, r.address, r.port, m)); s.on("error", () => {}); }
      s.send(data, port, addr); log({ agent, udp: true, host, port, address: addr, bytes: data.length });
    }
  });
  c.on("close", () => { for (const s of socks.values()) s.close(); });
  c.on("error", () => {});
}
function serve(agent) {
  const path = `/egress/agents/${agent}/proxy.sock`; fs.rmSync(path, { force: true });
  net.createServer((c) => {
    c.once("data", (hello) => {
      if (hello[0] !== 5) return c.destroy();
      c.write(Buffer.from([5, 0]));
      c.once("data", async (req) => {
        const [ver, cmd, , atyp] = req; let host, off;
        if (ver !== 5 || cmd !== 1) { c.end(Buffer.from([5, 7, 0, 1, 0,0,0,0, 0,0])); return log({ agent, refused: "not CONNECT", cmd }); }
        if (atyp === 1) { host = [...req.subarray(4, 8)].join("."); off = 8; }
        else if (atyp === 3) { const n = req[4]; host = req.subarray(5, 5 + n).toString(); off = 5 + n; }
        else { c.end(Buffer.from([5, 8, 0, 1, 0,0,0,0, 0,0])); return log({ agent, refused: "IPv6", atyp }); }
        const port = req.readUInt16BE(off);
        if (host === "192.0.2.1" && port === 7300) { c.write(Buffer.from([5, 0, 0, 1, 0,0,0,0, 0,0])); log({ agent, udpgw: "open" }); return udpgw(agent, c); }
        let addrs;
        try { addrs = net.isIPv4(host) ? [host] : (await dns.lookup(host, { all: true, family: 4 })).map((a) => a.address); }
        catch { c.end(Buffer.from([5, 4, 0, 1, 0,0,0,0, 0,0])); return log({ agent, host, port, refused: "no such host" }); }
        const bad = addrs.find((a) => block.check(a, "ipv4"));
        if (bad) { c.end(Buffer.from([5, 2, 0, 1, 0,0,0,0, 0,0])); return log({ agent, host, port, address: bad, refused: "not public" }); }
        const up = net.connect({ host: addrs[0], port, timeout: 30000 }, () => {
          up.setTimeout(0); c.write(Buffer.from([5, 0, 0, 1, 0,0,0,0, 0,0]));
          log({ agent, host, port, address: addrs[0], ok: true }); c.pipe(up).pipe(c);
        });
        up.on("error", () => { c.destroy(); log({ agent, host, port, failed: true }); });
        up.on("timeout", () => { up.destroy(); c.end(Buffer.from([5, 4, 0, 1, 0,0,0,0, 0,0])); });
        c.on("error", () => up.destroy());
      });
    });
  }).listen(path, () => { fs.chmodSync(path, 0o666); log({ listening: path }); });
}
fs.mkdirSync("/egress/agents", { recursive: true });
for (const a of fs.readdirSync("/egress/agents")) serve(a);
