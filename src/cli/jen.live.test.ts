// Runs the jen command as a user installs it, against real Docker and a real
// model, under a runtime name and image tags of its own, so it touches nothing
// of the user's jen. On macOS, its engine is a machine of its own, started
// from the checkout's dist/machine/, which npm run build:machine writes. It
// builds and packs the package at a test version, with the platform package on
// macOS, and installs it globally into a temporary npm prefix. It sets the
// settings with jen config set and reads them with jen config, creates a root,
// gets a reply and a tool call's progress line, gets a reply with stderr on a
// pseudo-terminal and sees the live view's line for a tool call there, opens
// jen @<name> on one and sends a message through its line, opens the UI with no browser
// and fetches its page, lists, deletes a second root with a sub-agent, updates
// to a later test version from a stand-in npm registry of its own with the
// root running, gets a reply on it, stops the root, stops everything and
// uninstalls, then finds nothing of its runtime left and the package gone from
// the prefix. jen config set, jen delete and jen uninstall ask in a terminal,
// so they run in-process, from source, with a scripted one; every other
// command runs as the installed jen. Its image names are overridden, so
// it pulls nothing. Skipped when the key or model is missing; with them set, a
// missing Docker, or on macOS a machine that isn't built, fails the check.

import { spawn, spawnSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "vitest";
import { build, buildPlatform } from "../../scripts/build.ts";
import { createDocker, runProcess, type Runner } from "./docker.ts";
import { fakeTerminal } from "./harness.ts";
import { Machine } from "./machine.ts";
import { parse, run, type Deps } from "./main.ts";

const apiKey = process.env.JEN_LIVE_API_KEY;
const model = process.env.JEN_LIVE_MODEL;
// jen asks for a base URL, so OpenAI's is given when none is set.
const baseURL = process.env.JEN_LIVE_BASE_URL || "https://api.openai.com/v1";
const checkout = join(import.meta.dirname, "../..");
// The version the package is built and installed at, and the later one
// jen update installs.
const VERSION = "0.0.1";
const LATER = "0.0.2";
const mac = process.platform === "darwin";
// The docker the check runs itself: the user's, and on macOS pointed at the
// check's machine. Only DOCKER_HOST is replaced, so docker build keeps the
// user's buildx.
let engine: Record<string, string> = {};

test.skipIf(!apiKey || !model)("jen creates, talks to, opens, lists, stops and uninstalls a root", { timeout: 900_000 }, async () => {
  const tag = `live-${randomBytes(4).toString("hex")}`;
  const name = `jen-${tag}`;
  const images = { runtime: `jen-runtime:${tag}`, agent: `jen-agent:${tag}`, workspace: `jen-workspace:${tag}`, egress: `jen-egress:${tag}` };
  // The package, installed as npm install -g installs it, into a prefix of
  // the check's own.
  const temp = mkdtempSync(join(tmpdir(), "jen-live-"));
  const prefix = join(temp, "prefix");
  // Each version's packages, as npm pack writes them, by package name.
  const packed = (version: string) => {
    build(version, join(temp, version, "dist"));
    npm(["pack", join(temp, version, "dist"), "--pack-destination", temp]);
    const packages: Record<string, string> = { "jen-ai": join(temp, `jen-ai-${version}.tgz`) };
    if (mac) {
      buildPlatform(version, join(checkout, "dist", "machine"), join(temp, version, "platform"));
      npm(["pack", join(temp, version, "platform"), "--pack-destination", temp]);
      packages["@jen-ai/darwin-arm64"] = join(temp, `jen-ai-darwin-arm64-${version}.tgz`);
    }
    return packages;
  };
  const versions = { [VERSION]: packed(VERSION), [LATER]: packed(LATER) };
  npm(["install", "-g", "--prefix", prefix, ...Object.values(versions[VERSION]!)]);
  const bin = join(prefix, "bin", "jen");
  const installed = join(prefix, "lib", "node_modules", "jen-ai");
  // npm acts on the check's prefix, not the user's global folder.
  const npmInPrefix: Runner = (program, args, options = {}) => runProcess(program, args, { ...options, env: { ...options.env, npm_config_prefix: prefix } });
  // The check's machine, from the checkout's dist/machine/, which the installed
  // platform package holds a copy of, so the installed jen finds it running.
  const machine = mac ? new Machine(name) : undefined;
  const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
  const env: NodeJS.ProcessEnv = { ...process.env, JEN_RUNTIME_NAME: name, JEN_RUNTIME_IMAGE: images.runtime, JEN_AGENT_IMAGE: images.agent, JEN_WORKSPACE_IMAGE: images.workspace, JEN_EGRESS_IMAGE: images.egress };
  // No browser is opened: on Linux there's no display, and on macOS, where
  // open would launch one, the opener fails, which leaves the printed URL too.
  delete env.DISPLAY;
  delete env.WAYLAND_DISPLAY;
  if (process.platform === "darwin") env.BROWSER = "false";
  else delete env.BROWSER;

  // jen as the user runs it: the installed command, on the path.
  const jen = (args: string[], timeoutMs = 300_000, extra: NodeJS.ProcessEnv = {}) =>
    new Promise<{ code: number | null; stdout: string; stderr: string }>((resolve) => {
      const child = spawn(bin, args, { env: { ...env, ...extra }, stdio: ["ignore", "pipe", "pipe"] });
      let stdout = "";
      let stderr = "";
      child.stdout.setEncoding("utf8").on("data", (c: string) => (stdout += c));
      child.stderr.setEncoding("utf8").on("data", (c: string) => (stderr += c));
      const timer = setTimeout(() => child.kill("SIGKILL"), timeoutMs);
      child.on("close", (code) => {
        clearTimeout(timer);
        resolve({ code, stdout, stderr });
      });
    });
  // jen on a pseudo-terminal of 100 by 30, made by script, which takes
  // different arguments on Linux and macOS, with stdout to stdoutFile when
  // given. What the terminal shows is screen(), and type() types into it.
  const onTerminal = (args: string[], stdoutFile?: string) => {
    const quote = (arg: string) => `'${arg.replaceAll("'", `'\\''`)}'`;
    const line = `stty cols 100 rows 30; ${[bin, ...args].map(quote).join(" ")}${stdoutFile === undefined ? "" : ` > ${quote(stdoutFile)}`}`;
    const child = spawn("script", mac ? ["-q", "/dev/null", "sh", "-c", line] : ["-qefc", line, "/dev/null"], { env: { ...env, TERM: "xterm-256color" }, stdio: ["pipe", "pipe", "pipe"] });
    let screen = "";
    child.stdout.setEncoding("utf8").on("data", (c: string) => (screen += c));
    child.stderr.setEncoding("utf8").on("data", (c: string) => (screen += c));
    const timer = setTimeout(() => child.kill("SIGKILL"), 300_000);
    const code = new Promise<number | null>((resolve) =>
      child.on("close", (exit) => {
        clearTimeout(timer);
        resolve(exit);
      }),
    );
    // The full-screen view's rows, from every row it addressed since it last
    // cleared the screen.
    const rows = () => {
      const at: string[] = [];
      const drawn = screen.slice(screen.lastIndexOf("\x1b[2J") + 1);
      for (const m of drawn.matchAll(/\x1b\[(\d+);1H(.*?)\x1b\[K/g)) at[Number(m[1]) - 1] = m[2]!.replace(/\x1b\[[0-9;]*m/g, "");
      return Array.from(at, (row) => row ?? "");
    };
    return { screen: () => screen.replace(/\x1b\[[0-9;?]*[A-Za-z]/g, ""), raw: () => screen, rows, type: (text: string) => child.stdin.write(text), code };
  };
  const until = async (what: string, check: () => boolean | Promise<boolean>, timeoutMs = 240_000) => {
    const deadline = Date.now() + timeoutMs;
    while (!(await check())) {
      if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
      await sleep(250);
    }
  };
  // jen in-process, answering its questions from answers.
  const scripted = async (args: string[], answers: string[]) => {
    const out: string[] = [];
    const err: string[] = [];
    const deps: Deps = {
      docker: createDocker(runProcess, machine),
      machine,
      env,
      terminal: fakeTerminal(answers).terminal,
      stdout: (t) => out.push(t),
      stderr: (t) => err.push(t),
      fetch: globalThis.fetch,
      sleep,
      now: Date.now,
      columns: 120,
      interrupt: new AbortController().signal,
      mainPath: join(installed, "cli", "main.js"),
      npm: npmInPrefix,
      handOff: async () => {
        throw new Error("jen update runs as the installed jen");
      },
    };
    return { code: await run(parse(args), deps), stdout: out.join(""), stderr: err.join("") };
  };
  // The runtime's API as the owner, with the token jen started it with.
  const owner = async <T = { id: string; parent: string | null; name: string | null }[]>(path: string): Promise<T> => {
    const port = docker(["port", `${name}-runtime`, "8080/tcp"]).trim().split(":").at(-1);
    const token = JSON.parse(docker(["inspect", "-f", "{{json .Config.Env}}", `${name}-runtime`]))
      .find((e: string) => e.startsWith("JEN_OWNER_TOKEN="))
      .slice("JEN_OWNER_TOKEN=".length);
    const res = await fetch(`http://127.0.0.1:${port}${path}`, { headers: { authorization: `Bearer ${token}` } });
    expect(res.status).toBe(200);
    return (await res.json()) as T;
  };
  const left = () => ({
    containers: docker(["ps", "-aq", "--filter", `label=jen.runtime=${name}`]).trim() + docker(["ps", "-aq", "--filter", `name=^${name}-runtime$`]).trim(),
    volumes: docker(["volume", "ls", "-q", "--filter", `label=jen.runtime=${name}`]).trim(),
    network: docker(["network", "ls", "-q", "--filter", `name=^${name}$`, "--filter", `name=^${name}-out$`]).trim(),
    images: Object.values(images).filter((image) => spawnSync("docker", ["image", "inspect", image], { env: { ...process.env, ...engine }, timeout: 30_000 }).status === 0),
  });

  try {
    if (machine) {
      await machine.ensure({ start: true, say: () => {}, sleep, now: Date.now });
      engine = { DOCKER_HOST: machine.docker().env.DOCKER_HOST! };
    }
    for (const [target, image] of Object.entries(images)) {
      docker(["build", "-q", "--target", target, "-t", `jen-${target}`, checkout], 300_000);
      docker(["tag", `jen-${target}`, image]);
    }
    const configured = await scripted(["config", "set"], [model!, baseURL, apiKey!]);
    expect(configured, configured.stderr).toMatchObject({ code: 0 });
    expect(docker(["volume", "inspect", "-f", "{{json .Labels}}", `${name}-settings`]).trim()).toBe(JSON.stringify({ "jen.runtime": name, "jen.settings": "" }));
    const shown = await jen(["config"]);
    expect(shown, shown.stderr).toMatchObject({ code: 0, stdout: `model      ${model}\nbase URL   ${baseURL}\nmodel key  …${apiKey!.slice(-4)}\nversion    ${VERSION}\n` });

    const created = await jen(["new", "live"]);
    expect(created, created.stderr).toMatchObject({ code: 0, stdout: "created @live. Message it with: jen @live <message>\n" });
    expect((await jen(["new", "live"])).code).toBe(1);

    const heron = await jen(["@live", "Reply with just the word heron."]);
    expect(heron.code, heron.stderr).toBe(0);
    expect(heron.stdout.endsWith("\n")).toBe(true);
    expect(heron.stdout.trim().toLowerCase().replace(/[.!*"]/g, "")).toBe("heron");
    // The runtime keeps running after the reply.
    expect(docker(["inspect", "-f", "{{.State.Status}}", `${name}-runtime`]).trim()).toBe("running");

    const command = await jen(["@live", "Use run_command to run `uname -s` in your workspace, then reply with just its output."]);
    expect(command.code, command.stderr).toBe(0);
    expect(command.stderr).toMatch(/^→ run_command /m);
    expect(command.stdout).toMatch(/linux/i);
    // Nothing of the first message's turn is written again.
    expect(command.stdout).not.toMatch(/heron/i);

    // With stderr a terminal, the view shows the tool call in place of a
    // progress line, and stdout holds only the reply.
    const replyFile = join(temp, "reply.txt");
    const viewed = onTerminal(["@live", "Use run_command to run `uname -m` in your workspace, then reply with just its output."], replyFile);
    expect(await viewed.code, viewed.screen()).toBe(0);
    expect(viewed.screen()).toMatch(/@live \d+s {2}→ run_command uname -m/);
    expect(viewed.screen()).not.toMatch(/^→ run_command/m);
    expect(viewed.raw()).toMatch(/\x1b\[\?7h\x1b\[\?25h/);
    expect(readFileSync(replyFile, "utf8")).toMatch(/^(x86_64|aarch64|arm64)\n$/);

    // jen @live: the full-screen view opens on @live's page, and a message
    // typed into its line reaches the root as the owner, its reply shown
    // there in full. Esc goes to the overview, and Esc again leaves,
    // restoring the terminal.
    const live = (await owner("/agents")).find((a) => a.parent === null && a.name === "live")!;
    const watching = onTerminal(["@live"]);
    await until("the page of @live", () => watching.rows().some((row) => row.includes("Message @live")));
    expect(watching.raw()).toContain("\x1b[?1049h");
    expect(watching.rows()[0]).toBe(" ‹ @live");
    const ask = "Reply with three lines and nothing else: kestrel, then plover, then avocet.";
    watching.type(`${ask}\r`);
    const messages = async () => (await owner<{ items: { item: { type: string; role?: string; from?: string; text?: string } }[] }>(`/agents/${live.id}/conversation?limit=20`)).items.map((e) => e.item);
    await until("the message in @live's conversation", async () => (await messages()).some((i) => i.role === "user" && i.from === "owner" && i.text === ask));
    await until("the page to show the message", () => watching.rows().join("\n").includes(` you\n   ${ask}`));
    await until("every line of the reply on the page", () => ["kestrel", "plover", "avocet"].every((word) => watching.rows().some((row) => new RegExp(`^   \\W*${word}\\W*$`, "i").test(row))));
    expect(watching.rows().filter((row) => /^ @live/.test(row)).length, watching.rows().join("\n")).toBeGreaterThan(0);
    watching.type("\x1b");
    await until("the overview", () => watching.rows()[0] === " jen");
    expect(watching.rows()[2]).toMatch(/^ \S @live/);
    watching.type("\x1b");
    expect(await watching.code, watching.screen()).toBe(0);
    expect(watching.raw()).toContain("\x1b[?1006l\x1b[?1000l\x1b[?2004l\x1b[?7h\x1b[?25h\x1b[?1049l");

    const opened = await jen(["@live", "open"]);
    expect(opened.code, opened.stderr).toBe(0);
    const url = opened.stdout.trim();
    expect(url).toMatch(new RegExp(`^http://127\\.0\\.0\\.1:\\d+/agents/[0-9a-f]{12}/page#token=[0-9a-f]{64}$`));
    const page = await fetch(url.split("#")[0]!);
    expect(page.status).toBe(200);
    expect(page.headers.get("content-type")).toMatch(/^text\/html/);

    expect(await jen(["list"])).toMatchObject({ code: 0, stdout: "@live  running\n" });

    // A second root with a sub-agent, deleted with everything under it.
    expect((await jen(["new", "doomed"])).code).toBe(0);
    const spawned = await jen(["@doomed", "Call spawn_agent once, with the message: Reply with just the word ready. Then reply to me with just the word done, without waiting for the sub-agent."]);
    expect(spawned.code, spawned.stderr).toBe(0);
    const tree = await owner("/agents");
    const doomed = tree.find((a) => a.parent === null && a.name === "doomed")!;
    const under = tree.filter((a) => a.parent === doomed.id).map((a) => a.id);
    expect(under).toHaveLength(1);
    const deleted = await scripted(["delete", "@doomed"], ["y"]);
    expect(deleted, deleted.stderr).toMatchObject({ code: 0, stdout: "deleted @doomed and everything under it.\n" });
    const ids = (await owner("/agents")).map((a) => a.id);
    for (const id of [doomed.id, ...under]) {
      expect(ids).not.toContain(id);
      expect(docker(["volume", "ls", "-q", "--filter", `label=jen.workspace=${id}`]).trim()).toBe("");
      expect(docker(["volume", "ls", "-q", "--filter", `label=jen.agent=${id}`]).trim()).toBe("");
      expect(docker(["ps", "-aq", "--filter", `label=jen.agent=${id}`]).trim()).toBe("");
      expect(docker(["ps", "-aq", "--filter", `label=jen.workspace=${id}`]).trim()).toBe("");
    }
    expect(await jen(["list"])).toMatchObject({ code: 0, stdout: "@live  running\n" });

    // npm in the check's prefix, reaching only the stand-in registry, whose
    // latest is the later version, with a cache of the check's own.
    const registry = await serveRegistry(versions, LATER);
    try {
      const updated = await jen(["update"], 300_000, { npm_config_prefix: prefix, npm_config_registry: registry.url, npm_config_cache: join(temp, "npm-cache") });
      expect(updated.code, updated.stderr).toBe(0);
      expect(updated.stderr).toContain(`installing jen-ai ${LATER}...\n`);
      expect(updated.stdout).toBe(`jen is up to date, at ${LATER}.\n`);
    } finally {
      await registry.close();
    }
    expect(JSON.parse(readFileSync(join(installed, "package.json"), "utf8")).version).toBe(LATER);
    expect(await jen(["list"])).toMatchObject({ code: 0, stdout: "@live  running\n" });
    const after = await jen(["@live", "Reply with just the word egret."]);
    expect(after.code, after.stderr).toBe(0);
    expect(after.stdout.trim().toLowerCase().replace(/[.!*"]/g, "")).toBe("egret");

    expect(await jen(["stop", "@live"])).toMatchObject({ code: 0 });
    expect(await jen(["list"])).toMatchObject({ code: 0, stdout: "@live  stopped\n" });

    const port = docker(["port", `${name}-runtime`, "8080/tcp"]).trim();
    const stopped = await jen(["stop", "all"]);
    expect(stopped).toMatchObject({ code: 0 });
    if (machine) {
      // On macOS the machine stops too, keeping its data.
      expect(stopped.stdout).toMatch(/\nstopped jen's machine\.\n$/);
      expect(await machine.answers()).toBe(false);
      expect(existsSync(join(machine.folder, "data.img"))).toBe(true);
    } else {
      expect(left().containers).toBe("");
      expect(left().volumes).not.toBe("");
    }
    // The next command starts the runtime again, on the port it had.
    const listed = await jen(["list"]);
    expect(listed).toMatchObject({ code: 0, stdout: "@live  stopped\n" });
    if (machine) expect(listed.stderr).toMatch(/starting jen's machine\.\.\./);
    expect(docker(["port", `${name}-runtime`, "8080/tcp"]).trim()).toBe(port);
    expect(await jen(["stop", "all"])).toMatchObject({ code: 0 });
    expect(await jen(["stop", "all"])).toMatchObject({ code: 0, stdout: machine ? "jen's machine isn't running, so nothing of jen's is.\n" : "nothing of jen's is running.\n" });

    const uninstalled = await scripted(["uninstall"], ["y"]);
    expect(uninstalled.code, uninstalled.stderr).toBe(0);
    expect(uninstalled.stdout).toMatch(machine ? /^deleted jen's machine, with every agent's/ : /^removed 1 agent with/);
    expect(uninstalled.stdout).toMatch(/uninstalled the jen-ai package\. jen is gone\.\n$/);
    if (machine) expect(existsSync(machine.folder)).toBe(false);
    else expect(left()).toEqual({ containers: "", volumes: "", network: "", images: [] });
    expect([existsSync(installed), existsSync(bin)]).toEqual([false, false]);
  } finally {
    // On macOS everything of the check's is in its machine.
    if (machine) await machine.remove({ sleep, now: Date.now });
    else {
      const quiet = (args: string[]) => spawnSync("docker", args, { encoding: "utf8", timeout: 60_000 });
      const ids = (args: string[]) => quiet(args).stdout.split("\n").filter(Boolean);
      const containers = ids(["ps", "-aq", "--filter", `label=jen.runtime=${name}`]);
      quiet(["rm", "-f", `${name}-runtime`, ...containers]);
      const volumes = ids(["volume", "ls", "-q", "--filter", `label=jen.runtime=${name}`]);
      if (volumes.length > 0) quiet(["volume", "rm", ...volumes]);
      quiet(["network", "rm", name, `${name}-out`]);
      quiet(["image", "rm", ...Object.values(images)]);
    }
    rmSync(temp, { recursive: true, force: true });
  }
});

// A stand-in npm registry on 127.0.0.1 serving each version's packages, with
// latest as npm's latest tag: each package's document, and its tarballs. It
// serves every package at once, where npm serves a publish once it has
// processed it, the platform package up to an hour after jen-ai: the
// release's install from npm (scripts/release.ts served) covers that.
async function serveRegistry(versions: Record<string, Record<string, string>>, latest: string) {
  const documents = new Map<string, unknown>();
  const tarballs = new Map<string, string>();
  const server = http.createServer((req, res) => {
    const path = decodeURIComponent((req.url ?? "/").split("?")[0]!);
    const document = documents.get(path);
    if (document !== undefined) return res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(document));
    const tarball = tarballs.get(path);
    if (tarball !== undefined) return res.writeHead(200, { "content-type": "application/octet-stream" }).end(readFileSync(tarball));
    res.writeHead(404, { "content-type": "application/json" }).end(JSON.stringify({ error: "Not found" }));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  for (const [version, packages] of Object.entries(versions)) {
    for (const [name, file] of Object.entries(packages)) {
      const bytes = readFileSync(file);
      const manifest = JSON.parse(spawnSync("tar", ["-xOzf", file, "package/package.json"], { encoding: "utf8" }).stdout);
      const path = `/${name}/-/${name.split("/").at(-1)}-${version}.tgz`;
      tarballs.set(path, file);
      const document = (documents.get(`/${name}`) ?? { name, "dist-tags": { latest }, versions: {} }) as { versions: Record<string, unknown> };
      document.versions[version] = {
        ...manifest,
        dist: { tarball: `${url}${path}`, shasum: createHash("sha1").update(bytes).digest("hex"), integrity: `sha512-${createHash("sha512").update(bytes).digest("base64")}` },
      };
      documents.set(`/${name}`, document);
    }
  }
  return { url, close: () => new Promise<void>((resolve) => (server.closeAllConnections(), server.close(() => resolve()))) };
}

function npm(args: string[]) {
  const result = spawnSync("npm", args, { encoding: "utf8", timeout: 120_000 });
  if (result.status !== 0) throw new Error(`npm ${args.join(" ")} failed: ${result.stderr || result.error?.message}`);
}

function docker(args: string[], timeout = 60_000): string {
  const result = spawnSync("docker", args, { encoding: "utf8", env: { ...process.env, ...engine }, timeout });
  if (result.status !== 0) throw new Error(`docker ${args.join(" ")} failed: ${result.stderr || result.error?.message}`);
  return result.stdout;
}
