// Throwaway forwarder from the JEN-41 experiment on 2026-12-15: 127.0.0.1:1080
// to the agent's socket, for tun2proxy. Not jen's code.
import net from "node:net";
net.createServer((c) => { const u = net.connect("/run/jen-egress/proxy.sock"); c.pipe(u).pipe(c); u.on("error", () => c.destroy()); c.on("error", () => u.destroy()); }).listen(1080, "127.0.0.1", () => console.log("forwarding"));
