// A granted workspace's helper: a container that shares only the workspace's
// network namespace, holding NET_ADMIN there, /dev/net/tun, and a read-only
// mount of the agent's folder in the proxy's volume, which is the namespace's
// only way out.
//
// It starts tun2proxy, which creates tun0 and turns every TCP connection routed
// into it into a SOCKS5 CONNECT, and every UDP datagram into tun2proxy's udpgw
// framing. tun2proxy runs without --setup, which would write /etc/resolv.conf
// on a read-only root, so this entry point brings tun0 up and routes all but
// loopback into it. tun2proxy speaks only to a TCP proxy, so this also
// forwards 127.0.0.1:1080 to the agent's socket. It exits when tun2proxy does.

import { execFile, spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import net from "node:net";

export const TUN = "tun0";
export const TUN_ADDRESS = "10.0.0.2/24";
export const FORWARD = { host: "127.0.0.1", port: 1080 };
export const SOCKET = "/run/jen-egress/proxy.sock";

// tun2proxy's defaults would cut an idle TCP connection after 600 seconds, a
// UDP flow after 10, and hold 200 sessions; these match the proxy's bounds.
export const TUN2PROXY_ARGS = [
  "--tun", TUN,
  "--proxy", `socks5://${FORWARD.host}:${FORWARD.port}`,
  "--dns", "direct",
  "--dns-addr", "8.8.8.8",
  "--udpgw-server", "192.0.2.1:7300",
  "--tcp-timeout", "86400",
  "--udp-timeout", "30",
  "--max-sessions", "1024",
];

export const IP_STEPS = [
  ["addr", "add", TUN_ADDRESS, "dev", TUN],
  ["link", "set", TUN, "up"],
  ["route", "add", "default", "dev", TUN],
];

export interface HelperOptions {
  tun2proxy?: string;
  socket?: string;
  forward?: { host: string; port: number };
  // Whether the device exists yet.
  tunExists?: () => boolean;
  ip?: (args: string[]) => Promise<void>;
  spawn?: (command: string, args: string[]) => ChildProcess;
  // How long to wait for tun0, polling every 50 ms.
  tunTimeout?: number;
}

// Runs the helper, resolving with tun2proxy's exit code once it exits.
export async function runHelper(options: HelperOptions = {}): Promise<number> {
  const socket = options.socket ?? SOCKET;
  const forward = options.forward ?? FORWARD;
  const tunExists = options.tunExists ?? (() => fs.existsSync(`/sys/class/net/${TUN}`));
  const ip = options.ip ?? ((args) => run("ip", args));
  const start = options.spawn ?? ((command, args) => spawn(command, args, { stdio: "inherit" }));

  const forwarder = net.createServer({ allowHalfOpen: true }, (client) => {
    const upstream = net.connect({ path: socket, allowHalfOpen: true });
    client.pipe(upstream).pipe(client);
    upstream.on("error", () => client.destroy());
    client.on("error", () => upstream.destroy());
    upstream.on("close", () => client.destroy());
    client.on("close", () => upstream.destroy());
  });
  await new Promise<void>((resolve, reject) => {
    forwarder.once("error", reject);
    forwarder.listen(forward.port, forward.host, () => resolve());
  });

  const child = start(options.tun2proxy ?? "tun2proxy", TUN2PROXY_ARGS);
  const exited = new Promise<number>((resolve) => {
    child.once("exit", (code, signal) => resolve(code ?? (signal ? 128 : 1)));
    child.once("error", (error) => {
      process.stderr.write(`jen-egress helper: tun2proxy failed to start: ${error.message}\n`);
      resolve(1);
    });
  });
  let done = false;
  void exited.then(() => (done = true));

  try {
    const deadline = Date.now() + (options.tunTimeout ?? 10_000);
    while (!tunExists()) {
      if (done) break;
      if (Date.now() > deadline) throw new Error(`${TUN} didn't appear`);
      await new Promise((r) => setTimeout(r, 50));
    }
    if (!done) for (const step of IP_STEPS) await ip(step);
  } catch (error) {
    process.stderr.write(`jen-egress helper: ${error instanceof Error ? error.message : String(error)}\n`);
    child.kill("SIGTERM");
    await exited;
    forwarder.close();
    return 1;
  }

  const code = await exited;
  forwarder.close();
  return code;
}

function run(command: string, args: string[]): Promise<void> {
  return new Promise((resolve, reject) => {
    execFile(command, args, (error, _stdout, stderr) => {
      if (error) reject(new Error(`${command} ${args.join(" ")}: ${stderr.trim() || error.message}`));
      else resolve();
    });
  });
}

if (import.meta.main) {
  // The helper is the container's first process, so tun2proxy ends with it.
  process.on("SIGTERM", () => process.exit(143));
  process.on("SIGINT", () => process.exit(130));
  process.exit(await runHelper());
}
