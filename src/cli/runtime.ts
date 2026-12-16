// Starting, checking, replacing and stopping the runtime's container. Every
// command but config, uninstall and help calls ensureRuntime() first, which
// starts the runtime when it isn't running and leaves it running after.

import { Api } from "./api.ts";
import type { ContainerInfo, Docker } from "./docker.ts";
import { DockerError } from "./docker.ts";
import type { Machine } from "./machine.ts";
import {
  alive,
  askSettings,
  checkModel,
  egressContainer,
  IMAGE_KEYS,
  mask,
  MissingImage,
  pulls,
  readSettings,
  Refusal,
  REGISTRY,
  registryRepository,
  settingsVolume,
  runningRuntime,
  runtimeContainer,
  TARGETS,
  writeSettings,
  type ImageKey,
  type Names,
  type Settings,
  type Terminal,
} from "./settings.ts";

export interface Context {
  docker: Docker;
  names: Names;
  terminal: Terminal;
  // Writes a line to stderr.
  say: (line: string) => void;
  // Writes a line to stdout.
  print: (line: string) => void;
  fetch: typeof fetch;
  sleep: (ms: number) => Promise<void>;
  now: () => number;
  // jen's machine, on macOS.
  machine?: Machine;
}

// How long the runtime may take to answer once started.
export const READY_MS = 15_000;
const POLL_MS = 200;

// The current IDs of the images keys name. An installed jen's own that are
// missing are pulled, under one line naming each by its target, once every
// missing one it doesn't pull has failed, naming how to build it. pulled says
// whether it pulled any.
async function imageIds<K extends ImageKey>(ctx: Context, keys: readonly K[]): Promise<{ ids: Record<K, string>; pulled: boolean }> {
  const { docker, names } = ctx;
  const missingImage = (key: K) => new MissingImage(names[key], TARGETS[key], ctx.machine?.docker().env.DOCKER_HOST);
  const ids = {} as Record<K, string>;
  const missing: K[] = [];
  for (const key of keys) {
    const id = await docker.imageId(names[key]);
    if (id !== undefined) ids[key] = id;
    else if (pulls(names, key)) missing.push(key);
    else throw missingImage(key);
  }
  if (missing.length === 0) return { ids, pulled: false };
  ctx.say(`pulling images: ${missing.map((key) => TARGETS[key]).join(", ")}...`);
  for (const key of missing) {
    await docker.pull(names[key]);
    const id = await docker.imageId(names[key]);
    if (id === undefined) throw missingImage(key);
    ids[key] = id;
  }
  return { ids, pulled: true };
}

// Fails naming the runtime's image when it's missing and isn't pulled, since
// the settings are read and written with it.
export async function requireRuntimeImage(ctx: Context) {
  await imageIds(ctx, ["runtimeImage"]);
}

// A client of the running runtime, once it's up.
export async function ensureRuntime(ctx: Context): Promise<Api> {
  const { docker, names } = ctx;
  const { ids, pulled } = await imageIds(ctx, IMAGE_KEYS);
  const runtime = await docker.inspect(runtimeContainer(names.name));
  const running = runtime !== undefined && alive(runtime.state);
  const theirs = (await docker.containers([`jen.runtime=${names.name}`])).filter((c) => alive(c.state));
  if (!stale(ids, running ? runtime : undefined, theirs)) {
    const api = running ? await connect(ctx) : await start(ctx);
    if (pulled) await removeOtherVersions(ctx);
    return api;
  }

  // A runtime that will be started or replaced needs a model jen allows, so
  // that's checked before any root is stopped.
  if (!running || runtime.image !== ids.runtimeImage) {
    const settings = await readSettings(docker, names);
    if (settings) checkModel(settings);
  }

  // Agents started from an image that has since changed are stopped, through
  // the runtime, since the tree is its to change. Each starts on the current
  // image at its next message, whichever image changed, so that's all jen
  // says, and only when a root was running.
  let api = running ? await connect(ctx) : await start(ctx);
  const stopped = await stopRoots(api);
  // A proxy on an earlier image is removed once nothing goes through it, and
  // the runtime starts it again on the current one when it's next needed.
  const proxy = theirs.find((c) => "jen.egress" in c.labels);
  if (proxy && proxy.image !== ids.egressImage) await docker.remove(proxy.id);
  if (running && runtime.image !== ids.runtimeImage) {
    await docker.remove(runtimeContainer(names.name));
    api = await start(ctx);
  }
  if (stopped > 0) ctx.say(stoppedRoots(stopped));
  await removeOtherVersions(ctx);
  return api;
}

// Once nothing runs on them, an installed jen removes the registry's images
// of its other versions, which an upgrade leaves behind. One a container
// still uses is passed over, as is any other failure: it's tidying, and the
// next upgrade tries again.
async function removeOtherVersions(ctx: Context) {
  const { names } = ctx;
  if (names.version === undefined) return;
  const keep = IMAGE_KEYS.filter((key) => pulls(names, key));
  if (keep.length === 0) return;
  try {
    for (const listed of await ctx.docker.listImages(`${REGISTRY}/jen-*`)) {
      const ours = keep.some((key) => listed.startsWith(`${registryRepository(key)}:`));
      if (ours && !listed.endsWith(`:${names.version}`)) await ctx.docker.removeImage(listed).catch(() => {});
    }
  } catch {}
}

// Whether a running container of jen's isn't on its image any more.
function stale(ids: Record<ImageKey, string>, runtime: ContainerInfo | undefined, theirs: ContainerInfo[]): boolean {
  if (runtime && runtime.image !== ids.runtimeImage) return true;
  return theirs.some(
    (c) =>
      ("jen.agent" in c.labels && c.image !== ids.agentImage) ||
      ("jen.workspace" in c.labels && c.image !== ids.workspaceImage) ||
      ("jen.egress" in c.labels && c.image !== ids.egressImage),
  );
}

// Stops every root, which stops everything under it, and answers how many
// were running. A stopped root is stopped too, since a stopped agent's reader
// may be running under it.
export async function stopRoots(api: Api): Promise<number> {
  const roots = (await api.list()).filter((a) => a.parent === null);
  for (const root of roots) await api.stop(root.id);
  return roots.filter((a) => a.state === "running").length;
}

// A client of the runtime that's running, or being started by another jen,
// once it answers.
async function connect(ctx: Context): Promise<Api> {
  const deadline = ctx.now() + READY_MS;
  const container = runtimeContainer(ctx.names.name);
  for (;;) {
    const found = await runningRuntime(ctx.docker, ctx.names);
    if (found) {
      const api = new Api(`http://127.0.0.1:${found.port}`, found.token, ctx.fetch);
      if (await answers(ctx, api)) return api;
    } else {
      const details = await ctx.docker.inspect(container);
      if (details && (details.state === "exited" || details.state === "dead")) {
        const logs = await ctx.docker.logs(container, 20);
        throw new Refusal(`the runtime exited as it started${logs ? `:\n${logs}` : "."}`);
      }
      if (!details) throw new Refusal("the runtime's container was removed as it started. Try again.");
    }
    if (ctx.now() >= deadline) throw new Refusal(`the runtime didn't answer within ${READY_MS / 1000} seconds. Its output is in: docker logs ${container}`);
    await ctx.sleep(POLL_MS);
  }
}

// Whether the runtime answers at all: any HTTP answer, such as 401, will do.
async function answers(ctx: Context, api: Api): Promise<boolean> {
  try {
    await ctx.fetch(`${api.base}/agents`, { signal: AbortSignal.timeout(1_000) }).then((res) => res.body?.cancel());
    return true;
  } catch {
    return false;
  }
}

// The settings, asking for them from a terminal when there are none, or no
// base URL, from before it was required. The rest are kept, the token too.
async function settingsOrAsk(ctx: Context): Promise<Settings> {
  const settings = await readSettings(ctx.docker, ctx.names);
  if (settings && settings.baseURL !== "") return settings;
  if (!ctx.terminal.interactive) throw new Refusal(settings ? "jen's settings have no base URL. Run jen config set to set it." : "jen has no settings yet. Run jen config set to set the model, its base URL and its key.");
  ctx.say(settings ? "jen needs the model's base URL before it can start." : "jen needs a model, its base URL and its key before it can start.");
  const asked = await askSettings(ctx.terminal, settings);
  // A blank line between the answers and what follows.
  ctx.say("");
  await writeSettings(ctx.docker, ctx.names, asked);
  return asked;
}

// Starts the runtime's container, which isn't running, and waits for it.
export async function start(ctx: Context): Promise<Api> {
  const { docker, names } = ctx;
  const settings = await settingsOrAsk(ctx);
  checkModel(settings);
  const container = runtimeContainer(names.name);
  // Whatever is left of it, such as a container that exited.
  const left = await docker.inspect(container);
  if (left && !alive(left.state)) await docker.remove(container);

  const run = (port: number | undefined) =>
    docker.run(
      [
        "-d",
        "--name",
        container,
        "--label",
        `jen.runtime=${names.name}`,
        "-v",
        "/var/run/docker.sock:/var/run/docker.sock",
        "-p",
        port === undefined ? "127.0.0.1::8080" : `127.0.0.1:${port}:8080`,
        ...["JEN_OWNER_TOKEN", "JEN_MODEL", "JEN_API_KEY", "JEN_BASE_URL", "JEN_RUNTIME_NAME", "JEN_AGENT_IMAGE", "JEN_WORKSPACE_IMAGE", "JEN_EGRESS_IMAGE"].flatMap((n) => ["-e", n]),
        names.runtimeImage,
      ],
      {
        env: { JEN_MODEL: settings.model, JEN_BASE_URL: settings.baseURL, JEN_RUNTIME_NAME: names.name, JEN_AGENT_IMAGE: names.agentImage, JEN_WORKSPACE_IMAGE: names.workspaceImage, JEN_EGRESS_IMAGE: names.egressImage },
        secrets: { JEN_OWNER_TOKEN: settings.ownerToken, JEN_API_KEY: settings.apiKey },
      },
    );
  // A name already in use means another jen is starting the runtime.
  const conflict = (stderr: string) => /Conflict\. The container name .* is already in use/.test(stderr);

  // On a Mac, jen chooses a port the Mac has free, since the machine's engine
  // can't tell whether the Mac's is.
  const port = async (preferred: number | undefined) => (ctx.machine ? ctx.machine.port(preferred) : preferred);
  let output = await run(await port(settings.port));
  if (output.code !== 0 && !conflict(output.stderr) && settings.port !== undefined) {
    // The saved port is taken, most likely. Docker, or on a Mac jen, chooses
    // another.
    await docker.remove(container);
    output = await run(await port(undefined));
  }
  if (output.code !== 0 && !conflict(output.stderr)) {
    await docker.remove(container);
    throw new DockerError(["run"], output);
  }
  const api = await connect(ctx);
  if (output.code === 0) {
    // Keeping the port keeps a UI's URL the same across restarts.
    const port = Number(new URL(api.base).port);
    if (port !== settings.port) await writeSettings(docker, names, { ...settings, port });
  }
  return api;
}

// jen config: prints the settings, with the key masked, and jen's version.
// It asks nothing, so a script can read them.
export async function showConfig(ctx: Context): Promise<void> {
  // With no settings volume there's nothing to read, so no image is needed.
  let settings: Settings | undefined;
  if (await ctx.docker.volumeExists(settingsVolume(ctx.names.name))) {
    await requireRuntimeImage(ctx);
    settings = await readSettings(ctx.docker, ctx.names);
  }
  if (!settings) return ctx.print("jen has no settings yet. Set them with: jen config set");
  const rows: [string, string][] = [
    ["model", settings.model],
    ["base URL", settings.baseURL],
    ["model key", mask(settings.apiKey)],
    ["version", ctx.names.version ?? "from a checkout"],
  ];
  for (const [label, value] of rows) ctx.print(`${label.padEnd(9)}  ${value}`);
}

// jen config set: asks for the settings and saves them, then replaces a
// running runtime with one that has them. Agents keep running through that,
// since the runtime sets the model on every call itself.
export async function setConfig(ctx: Context): Promise<void> {
  if (!ctx.terminal.interactive) throw new Refusal("jen config set asks for the settings, so it needs a terminal.");
  await requireRuntimeImage(ctx);
  const current = await readSettings(ctx.docker, ctx.names);
  const settings = await askSettings(ctx.terminal, current);
  ctx.say("");
  await writeSettings(ctx.docker, ctx.names, settings);
  ctx.print("saved jen's settings.");
  if (await runningRuntime(ctx.docker, ctx.names)) {
    await ctx.docker.remove(runtimeContainer(ctx.names.name));
    await start(ctx);
    ctx.print("restarted the runtime with them. Running agents keep running.");
  }
}

// Stops every agent through the runtime, then removes the runtime and the
// egress proxy. Every volume is kept. A running runtime is used as it is,
// whatever its image, since it's removed right after: stopping needs only its
// list and stop. Only agents running without one need a runtime started
// first. Answers how many roots it stopped, or undefined when no agent or
// runtime was running, and whether a proxy was running, which is removed on
// every path, such as one left running when the engine restarted without the
// runtime. Once the runtime is removed, nothing of jen's runs on another
// version's images, so they're removed too: the runtime stopped here may have
// been an earlier version's, which no later command would find stale.
async function stopEverything(ctx: Context): Promise<{ roots: number | undefined; proxy: boolean }> {
  const { docker, names } = ctx;
  const runtime = await docker.inspect(runtimeContainer(names.name));
  const running = runtime !== undefined && alive(runtime.state);
  const agents = (await docker.containers([`jen.runtime=${names.name}`, "jen.agent"])).filter((c) => alive(c.state));
  const removeProxy = async () => {
    const found = await docker.inspect(egressContainer(names.name));
    if (found) await docker.remove(egressContainer(names.name));
    return found !== undefined && alive(found.state);
  };
  if (!running && agents.length === 0) {
    if (runtime) await docker.remove(runtimeContainer(names.name));
    return { roots: undefined, proxy: await removeProxy() };
  }
  const api = running ? await connect(ctx) : await ensureRuntime(ctx);
  const roots = await stopRoots(api);
  // The runtime before the proxy, so it starts no proxy again.
  await docker.remove(runtimeContainer(names.name));
  const proxy = await removeProxy();
  await removeOtherVersions(ctx);
  return { roots, proxy };
}

const rootsUnder = (stopped: number) => (stopped === 1 ? "1 root agent and everything under it" : `${stopped} root agents and everything under them`);
const stoppedRoots = (stopped: number) => `stopped ${rootsUnder(stopped)}. Each starts again at its next message.`;

// jen stop all: stops every agent and the runtime, and on macOS then jen's
// machine.
export async function stopAll(ctx: Context, machine?: Machine): Promise<void> {
  const { roots: stopped, proxy } = await stopEverything(ctx);
  ctx.print(stopped === undefined ? (proxy ? "stopped jen's egress proxy." : "nothing of jen's is running.") : stopped === 0 ? "stopped the runtime. Every conversation and file is kept." : `stopped ${rootsUnder(stopped)}, and the runtime. Their conversations and files are kept.`);
  if (machine && (await machine.stop(ctx))) ctx.print("stopped jen's machine.");
}

// Restarts jen's machine on the version jen holds, when it booted another,
// stopping every agent through the runtime first, as a new image does. The
// machine's data is kept.
export async function upgradeMachine(ctx: Context, machine: Machine): Promise<void> {
  if (!(await machine.outdated())) return;
  ctx.say("updating jen's machine...");
  const { roots: stopped } = await stopEverything(ctx);
  if (stopped) ctx.say(stoppedRoots(stopped));
  await machine.stop(ctx);
  await machine.ensure({ start: true, say: ctx.say, sleep: ctx.sleep, now: ctx.now });
}
