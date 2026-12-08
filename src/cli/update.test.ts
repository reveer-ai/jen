import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { EngineError, type Runner } from "./docker.ts";
import { fakeMac, MISSING } from "./fake-machine.ts";
import { harness } from "./harness.ts";
import { ensureRuntime } from "./runtime.ts";
import { Refusal } from "./settings.ts";
import { update, WORKING_MS, type UpdateDeps } from "./update.ts";

const V = "0.1.0";
const LATEST = "0.2.0";

let dir: string;
let close: (() => Promise<void>) | undefined;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "jen-update-"));
});
afterEach(async () => {
  await close?.();
  rmSync(dir, { recursive: true, force: true });
});

// jen-ai installed in a global npm folder in dir.
function installed() {
  const root = join(dir, "lib", "node_modules");
  const main = join(root, "jen-ai", "cli", "main.js");
  mkdirSync(join(main, ".."), { recursive: true });
  writeFileSync(main, "");
  return { root, main };
}

// An npm whose global folder is root and whose latest jen-ai is latest. fail
// makes the command starting with it fail with its stderr. It installs
// nothing: the command's live check (jen.live.test.ts) runs jen update with
// the real npm.
function scriptedNpm(root: string, latest: string, fail: Record<string, string> = {}) {
  const calls: string[][] = [];
  const npm: Runner = async (_, args) => {
    calls.push(args);
    const failed = fail[args[0]!];
    if (failed !== undefined) return { code: 1, stdout: "", stderr: `${failed}\n` };
    if (args[0] === "root") return { code: 0, stdout: `${root}\n`, stderr: "" };
    if (args[0] === "view") return { code: 0, stdout: `${latest}\n`, stderr: "" };
    return { code: 0, stdout: "", stderr: "" };
  };
  return { calls, npm };
}

// An installed jen at V, its runtime running with its images pulled, and
// npm's latest at latest.
async function setup({ latest = LATEST, answers = [] as string[], interactive = true, version = V as string | null, fail = {} as Record<string, string> } = {}) {
  const h = await harness({ answers, interactive, version: version ?? undefined });
  close = () => h.api.close();
  if (version !== null) await ensureRuntime(h.ctx);
  h.err.length = 0;
  h.docker.calls.length = 0;
  // A stream's limit runs out only where a test says so.
  h.ctx.sleep = (ms) => (ms === WORKING_MS ? new Promise(() => {}) : new Promise((resolve) => setTimeout(resolve, Math.min(ms, 20))));
  const { root, main } = installed();
  const { calls, npm } = scriptedNpm(root, latest, fail);
  const handedOff: string[] = [];
  const deps: UpdateDeps = {
    mainPath: main,
    npm,
    engine: (start) => h.docker.ensureEngine({ start, say: h.ctx.say, sleep: h.ctx.sleep, now: h.ctx.now }),
    handOff: async (entry) => (handedOff.push(entry), 7),
  };
  return { ...h, deps, calls, handedOff, main };
}

const stops = (requests: string[]) => requests.filter((r) => r.endsWith("/stop"));
const starts = (requests: string[]) => requests.filter((r) => r.endsWith("/start"));

describe("finishing, on the latest release", () => {
  test("with nothing to move, it says jen is up to date, and pulls, stops and starts nothing", async () => {
    const { ctx, api, docker, deps, out, err, calls } = await setup({ latest: V });
    api.add({ name: "home" });
    api.requests.length = 0;
    expect(await update(ctx, deps)).toBe(0);
    expect(out).toEqual([`jen is up to date, at ${V}.`]);
    expect(err).toEqual([]);
    expect(docker.calls).not.toContain("pull");
    expect(docker.calls).not.toContain("run");
    expect([...stops(api.requests), ...starts(api.requests)]).toEqual([]);
    expect(calls).toEqual([["root", "-g"], ["view", "jen-ai", "version"]]);
  });

  test("a stale image stops every root, and only those that were running start again", async () => {
    const { ctx, api, docker, deps, out, err } = await setup({ latest: V });
    const home = api.add({ name: "home" });
    const work = api.add({ name: "work" });
    const old = api.add({ name: "old", state: "stopped" });
    const sub = api.add({ parent: home.id });
    docker.add({ name: `jen-agent-${home.id}`, image: "sha256:old", labels: { "jen.runtime": "jen", "jen.agent": home.id } });
    api.requests.length = 0;
    expect(await update(ctx, deps)).toBe(0);
    expect(stops(api.requests).sort()).toEqual([home, work, old].map((a) => `POST /agents/${a.id}/stop`).sort());
    expect(starts(api.requests).sort()).toEqual([home, work].map((a) => `POST /agents/${a.id}/start`).sort());
    expect([home, work, old, sub].map((a) => api.agents.get(a.id)!.state)).toEqual(["running", "running", "stopped", "stopped"]);
    expect(err).toEqual(["stopped 2 root agents and everything under them. Each starts again at its next message."]);
    expect(out).toEqual(["started @home and @work again.", `jen is up to date, at ${V}.`]);
  });

  test("a root without a name isn't started again", async () => {
    const { ctx, api, docker, deps, out } = await setup({ latest: V });
    const home = api.add({ name: "home" });
    const nameless = api.add({ name: null });
    docker.add({ name: `jen-agent-${home.id}`, image: "sha256:old", labels: { "jen.runtime": "jen", "jen.agent": home.id } });
    api.requests.length = 0;
    expect(await update(ctx, deps)).toBe(0);
    expect(starts(api.requests)).toEqual([`POST /agents/${home.id}/start`]);
    expect(api.agents.get(nameless.id)!.state).toBe("stopped");
    expect(out).toEqual(["started @home again.", `jen is up to date, at ${V}.`]);
  });

  test("a root that fails to start is reported, and the others still start", async () => {
    const { ctx, api, docker, deps, out, err } = await setup({ latest: V });
    const home = api.add({ name: "home" });
    const work = api.add({ name: "work" });
    docker.add({ name: `jen-agent-${home.id}`, image: "sha256:old", labels: { "jen.runtime": "jen", "jen.agent": home.id } });
    api.intercept = (method, path) => (path === `/agents/${home.id}/start` ? 500 : undefined);
    expect(await update(ctx, deps)).toBe(1);
    expect(err).toContain("jen: couldn't start @home again: intercepted with 500");
    expect(api.agents.get(work.id)!.state).toBe("running");
    expect(out).toEqual(["started @work again.", `jen is up to date, at ${V}.`]);
  });

  test("with no runtime running, it starts the runtime and nothing else", async () => {
    const { ctx, api, docker, deps, out } = await setup({ latest: V });
    const home = api.add({ name: "home", state: "stopped" });
    await docker.remove("jen-runtime");
    api.requests.length = 0;
    expect(await update(ctx, deps)).toBe(0);
    expect(docker.find("jen-runtime")!.state).toBe("running");
    expect(starts(api.requests)).toEqual([]);
    expect(api.agents.get(home.id)!.state).toBe("stopped");
    expect(out).toEqual([`jen is up to date, at ${V}.`]);
  });

  test("with the engine down, it starts it and finishes", async () => {
    const { ctx, docker, deps, out } = await setup({ latest: V });
    docker.reachable = false;
    docker.startable = true;
    expect(await update(ctx, deps)).toBe(0);
    expect(docker.calls[0]).toBe("ensureEngine");
    expect(docker.reachable).toBe(true);
    expect(out).toEqual([`jen is up to date, at ${V}.`]);
  });

  test("on a Mac, an outdated machine is restarted after the running roots are noted, and they start again", async () => {
    const { ctx, api, docker, deps, out } = await setup({ latest: V });
    // The machine an earlier version booted, running, and this version's.
    const m = fakeMac(dir, { bootPolls: 0 });
    await m.machine.ensure(m.options);
    const before = m.launcher!.pid;
    writeFileSync(join(m.pkg.system, "version"), "b2\n");
    docker.machine = m.machine;
    const home = api.add({ name: "home" });
    // Whether the machine had been stopped each time the roots were listed.
    const stopped: boolean[] = [];
    const listed = api.intercept;
    api.intercept = (method, path) => {
      if (method === "GET" && path === "/agents") stopped.push(m.signals.some(([pid]) => pid === before));
      return listed(method, path);
    };
    expect(await update(ctx, { ...deps, machine: m.machine })).toBe(0);
    expect(stopped[0]).toBe(false);
    expect(m.signals).toContainEqual([before, "SIGTERM"]);
    expect(m.launches).toHaveLength(2);
    expect(await m.machine.outdated()).toBe(false);
    expect(api.agents.get(home.id)!.state).toBe("running");
    expect(out).toEqual(["started @home again.", `jen is up to date, at ${V}.`]);
  });

  // As after npm installed jen-ai without its platform package over a jen
  // whose machine is still running.
  test("on a Mac without its files for the machine, it fails at once naming them, and a machine an earlier jen started keeps running", async () => {
    const { ctx, docker, deps, calls } = await setup({ latest: V });
    const m = fakeMac(dir, { bootPolls: 0 });
    await m.machine.ensure(m.options);
    const machine = m.withoutFiles();
    docker.machine = machine;
    // On the Mac's clock, so a wait on the machine shows as time, not as a hung test.
    const error = await update(ctx, { ...deps, machine, engine: (start) => docker.ensureEngine({ ...m.options, start }) }).catch((e) => e);
    expect(error).toEqual(new EngineError(MISSING));
    expect(calls.map((c) => c[0])).toEqual(["root", "view"]);
    expect(m.elapsed()).toBe(0);
    expect(m.signals).toEqual([]);
    expect(await m.machine.launcher()).toBe(m.launcher!.pid);
  });
});

describe("installing, on an older release", () => {
  test("on a Mac without its files for the machine, it fails naming them before installing, and a machine an earlier jen started keeps running", async () => {
    const { ctx, docker, deps, calls, handedOff } = await setup();
    const m = fakeMac(dir, { bootPolls: 0 });
    await m.machine.ensure(m.options);
    const machine = m.withoutFiles();
    docker.machine = machine;
    // On the Mac's clock, so a wait on the machine shows as time, not as a hung test.
    const error = await update(ctx, { ...deps, machine, engine: (start) => docker.ensureEngine({ ...m.options, start }) }).catch((e) => e);
    expect(error).toEqual(new EngineError(MISSING));
    expect(calls.map((c) => c[0])).toEqual(["root", "view"]);
    expect(handedOff).toEqual([]);
    expect(m.signals).toEqual([]);
  });

  test("run from a checkout, it refuses saying to update with git, and runs no npm", async () => {
    const { ctx, deps, calls, docker } = await setup({ version: null });
    const error = await update(ctx, deps).catch((e) => e);
    expect(error).toEqual(new Refusal("jen runs from a checkout here, so update it there: git pull, then rebuild the images."));
    expect(calls).toEqual([]);
    expect(docker.calls).toEqual([]);
  });

  test("not installed with npm install -g, it refuses naming npx, and starts no engine", async () => {
    const { ctx, deps, calls, docker } = await setup();
    const error = await update(ctx, { ...deps, mainPath: join(dir, "elsewhere", "main.js") }).catch((e) => e);
    expect(error).toBeInstanceOf(Refusal);
    expect(error.message).toBe("the jen command wasn't installed with npm install -g, most likely because it runs through npx, so jen update can't update it. Get the latest with: npx jen-ai@latest");
    expect(calls).toEqual([["root", "-g"]]);
    expect(docker.calls).toEqual([]);
  });

  test("npm failing to answer the latest version fails with its reason, having installed and stopped nothing", async () => {
    const { ctx, api, deps, calls, handedOff } = await setup({ fail: { view: "npm error code ENOTFOUND" } });
    api.add({ name: "home" });
    api.requests.length = 0;
    const error = await update(ctx, deps).catch((e) => e);
    expect(error).toEqual(new Refusal("npm view jen-ai version failed: npm error code ENOTFOUND"));
    expect(calls.map((c) => c[0])).toEqual(["root", "view"]);
    expect(stops(api.requests)).toEqual([]);
    expect(handedOff).toEqual([]);
  });

  test("with every root idle, it asks nothing, installs the exact version and hands off to it once, exiting with its code", async () => {
    const { ctx, api, deps, calls, handedOff, asked, err, main } = await setup();
    api.add({ name: "home" });
    api.add({ name: "work" });
    api.requests.length = 0;
    expect(await update(ctx, deps)).toBe(7);
    expect(asked).toEqual([]);
    expect(calls).toEqual([["root", "-g"], ["view", "jen-ai", "version"], ["install", "-g", `jen-ai@${LATEST}`]]);
    expect(handedOff).toEqual([join(main, "..", "jen.js")]);
    expect(err).toEqual([`installing jen-ai ${LATEST}...`]);
    expect(stops(api.requests)).toEqual([]);
  });

  test("with the engine down, nothing runs, so it asks nothing and starts no engine", async () => {
    const { ctx, docker, deps, asked, handedOff } = await setup();
    docker.reachable = false;
    docker.startable = true;
    expect(await update(ctx, deps)).toBe(7);
    expect(asked).toEqual([]);
    expect(docker.reachable).toBe(false);
    expect(handedOff).toHaveLength(1);
  });

  test("a working root is named in the question, and y installs", async () => {
    const { ctx, api, deps, asked, handedOff, calls } = await setup({ answers: ["y"] });
    const home = api.add({ name: "home" });
    api.add({ name: "work" });
    api.working.add(home.id);
    expect(await update(ctx, deps)).toBe(7);
    expect(asked).toEqual([{ question: `updating to jen ${LATEST} stops @home, which is working, and ends any command it's running. It starts again on ${LATEST}. Continue? [y/N] `, hidden: false }]);
    expect(calls.at(-1)).toEqual(["install", "-g", `jen-ai@${LATEST}`]);
    expect(handedOff).toHaveLength(1);
  });

  test("a working sub-agent is not asked about, only its root", async () => {
    const { ctx, api, deps, asked } = await setup({ answers: ["y"] });
    const home = api.add({ name: "home" });
    api.working.add(api.add({ parent: home.id }).id);
    expect(await update(ctx, deps)).toBe(7);
    expect(asked).toEqual([]);
  });

  test("a working root without a name is not waited on or asked about", async () => {
    const { ctx, api, deps, asked } = await setup();
    api.working.add(api.add({ name: null }).id);
    expect(await update(ctx, deps)).toBe(7);
    expect(asked).toEqual([]);
  });

  test("several working roots are named together", async () => {
    const { ctx, api, deps, asked } = await setup({ answers: ["y"] });
    for (const name of ["home", "notes", "work"]) api.working.add(api.add({ name }).id);
    await update(ctx, deps);
    expect(asked[0]!.question).toMatch(/^updating to jen 0\.2\.0 stops @home, @notes and @work, which are working, and ends any command they're running\. They start again on 0\.2\.0\./);
  });

  test("a stream that says nothing within the limit counts as working", async () => {
    const { ctx, api, deps, asked } = await setup({ answers: ["y"] });
    api.silent.add(api.add({ name: "home" }).id);
    ctx.sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms === WORKING_MS ? 50 : Math.min(ms, 20)));
    expect(await update(ctx, deps)).toBe(7);
    expect(asked[0]!.question).toMatch(/stops @home, which is working/);
  });

  test.each(["n", "", "yes"])("answering %j exits 1, having installed and stopped nothing", async (answer) => {
    const { ctx, api, deps, calls, handedOff, out } = await setup({ answers: [answer] });
    api.working.add(api.add({ name: "home" }).id);
    api.requests.length = 0;
    expect(await update(ctx, deps)).toBe(1);
    expect(out).toEqual(["nothing was updated."]);
    expect(calls.map((c) => c[0])).toEqual(["root", "view"]);
    expect(stops(api.requests)).toEqual([]);
    expect(handedOff).toEqual([]);
  });

  test("without a terminal, a working root is refused, having installed and stopped nothing", async () => {
    const { ctx, api, deps, calls, handedOff } = await setup({ interactive: false });
    api.working.add(api.add({ name: "home" }).id);
    api.requests.length = 0;
    const error = await update(ctx, deps).catch((e) => e);
    expect(error).toBeInstanceOf(Refusal);
    expect(error.message).toMatch(/^@home is working, .*needs a terminal\. Run it in one, or stop that root first\.$/);
    expect(calls.map((c) => c[0])).toEqual(["root", "view"]);
    expect(stops(api.requests)).toEqual([]);
    expect(handedOff).toEqual([]);
  });

  test("without a terminal and with every root idle, it installs", async () => {
    const { ctx, api, deps, handedOff } = await setup({ interactive: false });
    api.add({ name: "home" });
    expect(await update(ctx, deps)).toBe(7);
    expect(handedOff).toHaveLength(1);
  });

  test("npm failing to install fails with its reason, handing off to nothing", async () => {
    const { ctx, api, deps, handedOff } = await setup({ fail: { install: "npm error code EACCES" } });
    api.add({ name: "home" });
    api.requests.length = 0;
    const error = await update(ctx, deps).catch((e) => e);
    expect(error).toEqual(new Refusal(`npm install -g jen-ai@${LATEST} failed: npm error code EACCES`));
    expect(stops(api.requests)).toEqual([]);
    expect(handedOff).toEqual([]);
  });
});
