import { createHash } from "node:crypto";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, test, vi } from "vitest";
import { DockerError } from "./docker.ts";
import { FakeDocker, type FakeExec } from "./fake-docker.ts";
import { MODELS } from "./models.ts";
import { nudgeAgent, Runtime, RuntimeError, waitForConnection, type RuntimeOptions } from "./runtime.ts";
import { MAX_FILE, READ_SCRIPT, WRITE_SCRIPT, type CommandResult } from "./workspace.ts";

const model = "m";

// A runtime on a fake engine, started from its own container.
// nudged records each agent the runtime nudges, by its ID.
async function setup(options: Partial<RuntimeOptions> = {}) {
  const docker = new FakeDocker();
  const self = docker.add({ name: "jen-runtime" });
  const nudged: string[] = [];
  const nudge = async (url: string, token: string) => {
    const c = [...docker.containers.values()].find((c) => url === `http://${c.name}:8080` && c.env.includes(`JEN_TOKEN=${token}`))!;
    nudged.push(c.labels["jen.agent"]!);
  };
  const runtime = new Runtime({ docker, name: "jen", image: "jen", workspaceImage: "jen-workspace", egressImage: "jen-egress", model, maxDepth: 3, maxAgents: 10, ready: async () => {}, nudge, ...options });
  await runtime.startup(self.id);
  // The startup's own execs, in the egress proxy, aren't what a test looks at.
  docker.execs.length = 0;
  // An agent as a caller, with its current token.
  const as = (id: string) => ({ id, credential: sha256(tokenOf(docker, id)) });
  return { docker, runtime, self, as, nudged };
}

// How many volumes and containers there are besides the egress proxy's,
// which every runtime keeps.
const volumes = (docker: FakeDocker) => [...docker.volumes.keys()].filter((v) => !v.endsWith("-egress")).length;
const containers = (docker: FakeDocker) => [...docker.containers.values()].filter((c) => c.labels["jen.egress"] === undefined).length;

const envOf = (env: string[], name: string) => env.find((e) => e.startsWith(`${name}=`))?.slice(name.length + 1);
const wakeOf = (docker: FakeDocker, id: string) => envOf(container(docker, id)!.env, "JEN_WAKE");

const container = (docker: FakeDocker, id: string, name = "jen") => docker.find(`${name}-agent-${id}`);
const tokenOf = (docker: FakeDocker, id: string, name = "jen") =>
  container(docker, id, name)!.env.find((e) => e.startsWith("JEN_TOKEN="))!.slice("JEN_TOKEN=".length);
const sha256 = (value: string) => createHash("sha256").update(value).digest("hex");

// A root's name no other root in the test has.
let roots = 0;
const named = () => `root-${++roots}`;

async function refused(promise: Promise<unknown>, status: number) {
  const error = (await promise.catch((e) => e)) as RuntimeError;
  expect(error).toBeInstanceOf(RuntimeError);
  expect(error.status).toBe(status);
  return error;
}

describe("spawn", () => {
  test("the owner spawns a running root agent with fixed settings", async () => {
    const { docker, runtime } = await setup();
    const agent = await runtime.spawn(null, { spawn: true }, "home");
    expect(agent).toEqual({ id: expect.stringMatching(/^[0-9a-f]{12}$/), parent: null, name: "home", grant: { spawn: true, workspace: false, internet: false }, model: "m", state: "running" });

    expect(docker.volumes.get(`jen-agent-${agent.id}`)!.labels).toEqual({
      "jen.runtime": "jen",
      "jen.agent": agent.id,
      "jen.parent": "",
      "jen.name": "home",
      "jen.grant": '{"spawn":true,"workspace":false,"internet":false}',
    });
    const c = container(docker, agent.id)!;
    const token = tokenOf(docker, agent.id);
    expect(token).toMatch(/^[0-9a-f]{64}$/);
    expect(c.state).toBe("running");
    expect(c.spec).toEqual({
      image: "jen",
      env: [
        "JEN_MODEL=m",
        `JEN_MODELS=${JSON.stringify(MODELS.map(({ id, use }) => ({ id, use })))}`,
        `JEN_TOKEN=${token}`,
        "JEN_RUNTIME_URL=http://runtime:8080",
        `JEN_AGENT_ID=${agent.id}`,
        "JEN_PARENT=owner",
        'JEN_GRANT={"spawn":true,"workspace":false,"internet":false}',
      ],
      labels: { "jen.runtime": "jen", "jen.agent": agent.id, "jen.credential": sha256(token) },
      volume: { name: `jen-agent-${agent.id}`, path: "/state" },
      network: "jen",
      restart: { maxRetries: 3 },
    });
  });

  test("no agent is given the model's key or endpoint", async () => {
    vi.stubEnv("JEN_API_KEY", "sk-owner-key-7f3a");
    vi.stubEnv("JEN_BASE_URL", "https://provider.example.test/v1");
    try {
      const { docker, runtime, as } = await setup();
      const root = await runtime.spawn(null, { spawn: true, workspace: true }, named());
      await runtime.spawn(as(root.id), { spawn: false }, "sub");
      const agents = [...docker.containers.values()].filter((c) => c.labels["jen.agent"]);
      expect(agents).toHaveLength(2);
      for (const c of agents) {
        const config = JSON.stringify([c.env, c.spec]);
        for (const held of ["sk-owner-key-7f3a", "provider.example.test", "JEN_API_KEY", "JEN_BASE_URL"]) expect(config).not.toContain(held);
      }
    } finally {
      vi.unstubAllEnvs();
    }
  });

  test("an agent spawns a sub-agent with its own token", async () => {
    const { docker, runtime } = await setup();
    const root = await runtime.spawn(null, { spawn: true }, named());
    const caller = await runtime.identify(tokenOf(docker, root.id));
    expect(caller).toEqual({ id: root.id, credential: sha256(tokenOf(docker, root.id)) });
    const child = await runtime.spawn(caller!, { spawn: false }, "sub");
    expect(child).toMatchObject({ parent: root.id, grant: { spawn: false }, state: "running" });
    expect(docker.volumes.get(`jen-agent-${child.id}`)!.labels["jen.parent"]).toBe(root.id);
  });

  test("a caller without spawn is refused and nothing is created", async () => {
    const { docker, runtime, as } = await setup();
    const root = await runtime.spawn(null, { spawn: false }, named());
    const before = [volumes(docker), containers(docker)];
    await refused(runtime.spawn(as(root.id), { spawn: false }, "sub"), 403);
    expect([volumes(docker), containers(docker)]).toEqual(before);
  });

  test("a caller without workspace can't pass it on, and nothing is created", async () => {
    const { docker, runtime, as } = await setup();
    const root = await runtime.spawn(null, { spawn: true }, named());
    const before = [volumes(docker), containers(docker)];
    const error = await refused(runtime.spawn(as(root.id), { workspace: true }, "sub"), 403);
    expect(error.message).toBe("the grant exceeds the caller's: workspace");
    expect([volumes(docker), containers(docker)]).toEqual(before);
  });

  test("a caller with workspace passes it on, and a missing capability is false", async () => {
    const { runtime, as } = await setup();
    const root = await runtime.spawn(null, { spawn: true, workspace: true }, named());
    expect(root.grant).toEqual({ spawn: true, workspace: true, internet: false });
    expect((await runtime.spawn(as(root.id), { workspace: true }, "sub")).grant).toEqual({ spawn: false, workspace: true, internet: false });
  });

  test("internet without workspace is refused with 400 before the caller's grant, and nothing is created", async () => {
    const { docker, runtime, as } = await setup();
    const root = await runtime.spawn(null, { spawn: true }, named());
    const before = [volumes(docker), containers(docker)];
    expect((await refused(runtime.spawn(null, { internet: true }, named()), 400)).message).toBe("internet needs workspace");
    // The caller lacks workspace and internet, and still gets 400, not 403.
    expect((await refused(runtime.spawn(as(root.id), { internet: true }, "sub"), 400)).message).toBe("internet needs workspace");
    expect([volumes(docker), containers(docker)]).toEqual(before);
  });

  test("a caller without internet can't pass it on, and nothing is created", async () => {
    const { docker, runtime, as } = await setup();
    const root = await runtime.spawn(null, { spawn: true, workspace: true }, named());
    const before = [volumes(docker), containers(docker)];
    const error = await refused(runtime.spawn(as(root.id), { workspace: true, internet: true }, "sub"), 403);
    expect(error.message).toBe("the grant exceeds the caller's: internet");
    expect([volumes(docker), containers(docker)]).toEqual(before);
  });

  test("an agent stored before internet reads it as false", async () => {
    const { docker, runtime } = await setup();
    docker.volumes.set("jen-agent-cccccccccccc", { name: "jen-agent-cccccccccccc", labels: { "jen.runtime": "jen", "jen.agent": "cccccccccccc", "jen.parent": "", "jen.name": "old", "jen.grant": '{"spawn":true,"workspace":true}' } });
    expect((await runtime.get(null, "cccccccccccc")).grant).toEqual({ spawn: true, workspace: true, internet: false });
  });

  test("a spawn deeper than the maximum depth is refused", async () => {
    const { runtime, as } = await setup({ maxDepth: 2 });
    const root = await runtime.spawn(null, { spawn: true }, named());
    const child = await runtime.spawn(as(root.id), { spawn: true }, "sub");
    await refused(runtime.spawn(as(child.id), { spawn: false }, "sub"), 403);
  });

  test("stopped agents count toward the maximum number", async () => {
    const { runtime } = await setup({ maxAgents: 2 });
    const first = await runtime.spawn(null, { spawn: false }, named());
    await runtime.spawn(null, { spawn: false }, named());
    await runtime.stop(null, first.id);
    await refused(runtime.spawn(null, { spawn: false }, named()), 403);
  });

  test("concurrent spawns run one at a time, so they can't pass the bound together", async () => {
    const { runtime } = await setup({ maxAgents: 2 });
    const results = await Promise.allSettled([1, 2, 3].map(() => runtime.spawn(null, { spawn: false }, named())));
    expect(results.map((r) => r.status)).toEqual(["fulfilled", "fulfilled", "rejected"]);
    expect(await runtime.list(null)).toHaveLength(2);
  });

  test("a spawn whose start fails leaves nothing behind", async () => {
    const { docker, runtime } = await setup();
    vi.spyOn(docker, "startContainer").mockRejectedValueOnce(new DockerError(500, "cannot start"));
    const error = await refused(runtime.spawn(null, { spawn: false }, named()), 500);
    expect(error.agent).toBeUndefined();
    expect(error.message).toContain("cannot start");
    expect(await runtime.list(null)).toEqual([]);
    expect(volumes(docker)).toBe(0);
    expect(containers(docker)).toBe(1); // the runtime's own
  });

  test("a spawn whose start response is lost removes the container it started", async () => {
    const { docker, runtime } = await setup();
    const start = docker.startContainer.bind(docker);
    vi.spyOn(docker, "startContainer").mockImplementationOnce(async (name) => {
      await start(name);
      throw new Error("socket hang up");
    });
    await refused(runtime.spawn(null, { spawn: false }, named()), 500);
    expect(await runtime.list(null)).toEqual([]);
    expect(volumes(docker)).toBe(0);
    expect(containers(docker)).toBe(1);
  });

  test("a spawn whose cleanup also fails names the agent it left", async () => {
    const { docker, runtime } = await setup();
    vi.spyOn(docker, "startContainer").mockRejectedValueOnce(new DockerError(500, "cannot start"));
    vi.spyOn(docker, "removeVolume").mockRejectedValueOnce(new DockerError(500, "cannot remove"));
    const error = await refused(runtime.spawn(null, { spawn: false }, "home"), 500);
    expect(error.agent).toMatch(/^[0-9a-f]{12}$/);
    expect(await runtime.list(null)).toEqual([{ id: error.agent, parent: null, name: "home", grant: { spawn: false, workspace: false, internet: false }, model: "m", state: "stopped" }]);
  });

  test("a caller deleted while its spawn waited is refused", async () => {
    const { runtime, as } = await setup();
    const root = await runtime.spawn(null, { spawn: true }, named());
    const child = await runtime.spawn(as(root.id), { spawn: true }, "sub");
    const [, spawned] = await Promise.allSettled([runtime.delete(null, root.id), runtime.spawn(as(child.id), { spawn: false }, "sub")]);
    expect(spawned.status).toBe("rejected");
    expect(await runtime.list(null)).toEqual([]);
  });
});

describe("a caller's token is checked when the operation runs", () => {
  test("a caller stopped, or stopped and started, since it authenticated is refused, and nothing changes", async () => {
    for (const restart of [false, true]) {
      const { docker, runtime, as } = await setup();
      const root = await runtime.spawn(null, { spawn: true }, named());
      const child = await runtime.spawn(as(root.id), { spawn: false }, "sub");
      const stale = as(root.id);
      await runtime.stop(null, root.id);
      await runtime.start(null, child.id);
      if (restart) await runtime.start(null, root.id);
      const before = [volumes(docker), containers(docker)];
      await refused(runtime.spawn(stale, { spawn: false }, "sub"), 401);
      await refused(runtime.stop(stale, child.id), 401);
      await refused(runtime.start(stale, child.id), 401);
      await refused(runtime.delete(stale, child.id), 401);
      await refused(runtime.target(stale, child.id), 401);
      await refused(runtime.messageTarget(stale, child.id), 401);
      await refused(runtime.get(stale, child.id), 401);
      await refused(runtime.list(stale), 401);
      expect([volumes(docker), containers(docker)]).toEqual(before);
      expect((await runtime.get(null, child.id)).state).toBe("running");
    }
  });
});

describe("reach", () => {
  test("an agent can't reach its sibling, by any route", async () => {
    const { docker, runtime, as } = await setup();
    const a = await runtime.spawn(null, { spawn: true }, named());
    const b = await runtime.spawn(null, { spawn: true }, named());
    await refused(runtime.get(as(a.id), b.id), 404);
    await refused(runtime.stop(as(a.id), b.id), 404);
    await refused(runtime.start(as(a.id), b.id), 404);
    await refused(runtime.delete(as(a.id), b.id), 404);
    await refused(runtime.target(as(a.id), b.id), 404);
    expect(container(docker, b.id)!.state).toBe("running");
  });

  test("an agent can't reach itself", async () => {
    const { runtime, as } = await setup();
    const a = await runtime.spawn(null, { spawn: true }, named());
    await refused(runtime.stop(as(a.id), a.id), 404);
    expect((await runtime.get(null, a.id)).state).toBe("running");
  });

  test("an ID that doesn't exist is not found", async () => {
    const { runtime } = await setup();
    await refused(runtime.get(null, "000000000000"), 404);
  });

  test("an agent lists exactly its descendants", async () => {
    const { runtime, as } = await setup();
    const root = await runtime.spawn(null, { spawn: true }, named());
    const sibling = await runtime.spawn(null, { spawn: true }, named());
    const child = await runtime.spawn(as(root.id), { spawn: true }, "sub");
    const grandchild = await runtime.spawn(as(child.id), { spawn: false }, "sub");
    const ids = async (id: string | null) => (await runtime.list(id === null ? null : as(id))).map((a) => a.id).sort();
    expect(await ids(root.id)).toEqual([child.id, grandchild.id].sort());
    expect(await ids(child.id)).toEqual([grandchild.id]);
    expect(await ids(null)).toEqual([root.id, sibling.id, child.id, grandchild.id].sort());
    expect(await runtime.get(as(root.id), grandchild.id)).toMatchObject({ parent: child.id });
  });
});

describe("stop, start and delete", () => {
  test("stopping a parent stops its child and keeps both", async () => {
    const { docker, runtime, as } = await setup();
    const root = await runtime.spawn(null, { spawn: true }, named());
    const child = await runtime.spawn(as(root.id), { spawn: false }, "sub");
    expect(await runtime.stop(null, root.id)).toMatchObject({ id: root.id, state: "stopped" });
    expect(container(docker, root.id)).toBeUndefined();
    expect(container(docker, child.id)).toBeUndefined();
    expect(docker.volumes.has(`jen-agent-${root.id}`) && docker.volumes.has(`jen-agent-${child.id}`)).toBe(true);
    expect((await runtime.list(null)).map((a) => a.state)).toEqual(["stopped", "stopped"]);
  });

  test("stop works deepest first", async () => {
    const { docker, runtime, as } = await setup();
    const root = await runtime.spawn(null, { spawn: true }, named());
    const child = await runtime.spawn(as(root.id), { spawn: true }, "sub");
    const grandchild = await runtime.spawn(as(child.id), { spawn: false }, "sub");
    const removed = vi.spyOn(docker, "removeContainer");
    await runtime.stop(null, root.id);
    expect(removed.mock.calls.map(([name]) => name)).toEqual([grandchild.id, child.id, root.id].map((id) => `jen-agent-${id}`));
  });

  test("stopping a stopped agent succeeds", async () => {
    const { runtime } = await setup();
    const root = await runtime.spawn(null, { spawn: false }, named());
    await runtime.stop(null, root.id);
    expect(await runtime.stop(null, root.id)).toMatchObject({ state: "stopped" });
  });

  test("starting resumes from the same volume and leaves descendants alone", async () => {
    const { docker, runtime, as } = await setup();
    const root = await runtime.spawn(null, { spawn: true }, named());
    const child = await runtime.spawn(as(root.id), { spawn: false }, "sub");
    await runtime.stop(null, root.id);
    expect(await runtime.start(null, root.id)).toMatchObject({ state: "running" });
    expect(container(docker, root.id)!.spec!.volume.name).toBe(`jen-agent-${root.id}`);
    expect((await runtime.get(null, child.id)).state).toBe("stopped");
  });

  test("an agent starts whatever its parent's state", async () => {
    const { runtime, as } = await setup();
    const root = await runtime.spawn(null, { spawn: true }, named());
    const child = await runtime.spawn(as(root.id), { spawn: false }, "sub");
    await runtime.stop(null, root.id);
    await runtime.start(null, child.id);
    expect((await runtime.get(null, child.id)).state).toBe("running");
    expect((await runtime.get(null, root.id)).state).toBe("stopped");
  });

  test("starting a running agent changes nothing", async () => {
    const { docker, runtime } = await setup();
    const root = await runtime.spawn(null, { spawn: false }, named());
    const before = container(docker, root.id)!.id;
    expect(await runtime.start(null, root.id)).toMatchObject({ state: "running" });
    expect(container(docker, root.id)!.id).toBe(before);
  });

  test("starting removes a leftover container, such as one the engine gave up restarting", async () => {
    const { docker, runtime, as } = await setup();
    const root = await runtime.spawn(null, { spawn: false }, named());
    const crashed = container(docker, root.id)!;
    crashed.state = "exited";
    expect((await runtime.get(null, root.id)).state).toBe("stopped");
    await runtime.start(null, root.id);
    expect(docker.containers.has(crashed.id)).toBe(false);
    expect(container(docker, root.id)!.state).toBe("running");
  });

  test("a start that fails after create leaves the agent stopped with its state", async () => {
    const { docker, runtime, as } = await setup();
    const root = await runtime.spawn(null, { spawn: false }, named());
    await runtime.stop(null, root.id);
    vi.spyOn(docker, "startContainer").mockRejectedValueOnce(new DockerError(500, "cannot start"));
    await refused(runtime.start(null, root.id), 500);
    expect(container(docker, root.id)).toBeUndefined();
    expect(docker.volumes.has(`jen-agent-${root.id}`)).toBe(true);
    expect((await runtime.get(null, root.id)).state).toBe("stopped");
  });

  test("deleting a parent removes both, and frees their places", async () => {
    const { docker, runtime, as } = await setup({ maxAgents: 2 });
    const root = await runtime.spawn(null, { spawn: true }, named());
    await runtime.spawn(as(root.id), { spawn: false }, "sub");
    await runtime.delete(null, root.id);
    expect(await runtime.list(null)).toEqual([]);
    expect(volumes(docker)).toBe(0);
    expect(containers(docker)).toBe(1);
    await runtime.spawn(null, { spawn: false }, named());
    await runtime.spawn(null, { spawn: false }, named());
  });

  test("repeating an interrupted delete finishes it", async () => {
    const { docker, runtime, as } = await setup();
    const root = await runtime.spawn(null, { spawn: true }, named());
    const child = await runtime.spawn(as(root.id), { spawn: false }, "sub");
    vi.spyOn(docker, "removeVolume").mockRejectedValueOnce(new DockerError(500, "interrupted"));
    await expect(runtime.delete(null, root.id)).rejects.toThrow("interrupted");
    // The child went first, so whatever remains still has its parent.
    expect((await runtime.list(null)).every((a) => a.parent === null || a.parent === root.id)).toBe(true);
    await runtime.delete(null, root.id);
    expect(await runtime.list(null)).toEqual([]);
    expect(docker.volumes.has(`jen-agent-${child.id}`)).toBe(false);
  });

  test("an agent restarting after a crash is running, and its child is untouched", async () => {
    const { docker, runtime, as } = await setup();
    const root = await runtime.spawn(null, { spawn: true }, named());
    const child = await runtime.spawn(as(root.id), { spawn: false }, "sub");
    container(docker, root.id)!.state = "restarting";
    expect((await runtime.get(null, root.id)).state).toBe("running");
    expect(container(docker, child.id)!.state).toBe("running");
  });
});

describe("tokens", () => {
  test("starting gives a new token, and the old one no longer identifies the agent", async () => {
    const { docker, runtime } = await setup();
    const root = await runtime.spawn(null, { spawn: false }, named());
    const old = tokenOf(docker, root.id);
    await runtime.stop(null, root.id);
    expect(await runtime.identify(old)).toBeUndefined();
    await runtime.start(null, root.id);
    const current = tokenOf(docker, root.id);
    expect(current).not.toBe(old);
    expect(await runtime.identify(old)).toBeUndefined();
    expect((await runtime.identify(current))?.id).toBe(root.id);
  });

  test("an unknown token identifies no one", async () => {
    const { runtime } = await setup();
    await runtime.spawn(null, { spawn: false }, named());
    expect(await runtime.identify("nope")).toBeUndefined();
  });

  test("the relay target is the agent's container and current token", async () => {
    const { docker, runtime } = await setup();
    const root = await runtime.spawn(null, { spawn: false }, named());
    expect(await runtime.target(null, root.id)).toEqual({ url: `http://jen-agent-${root.id}:8080`, token: tokenOf(docker, root.id) });
    await runtime.stop(null, root.id);
    await refused(runtime.target(null, root.id), 409);
  });
});

describe("roots' names", () => {
  test("a missing or malformed name from the owner is refused, creating nothing", async () => {
    const { docker, runtime } = await setup();
    for (const name of [undefined, "", "Home", "1home", "-home", "home_1", "a".repeat(33), "hé"]) {
      await refused(runtime.spawn(null, { spawn: true }, name), 400);
    }
    expect(await runtime.spawn(null, { spawn: false }, "a")).toMatchObject({ name: "a" });
    expect(await runtime.spawn(null, { spawn: false }, `a${"-1".repeat(15)}0`)).toMatchObject({ state: "running" });
    expect(volumes(docker)).toBe(2);
  });

  test("a name another root has is refused, creating nothing", async () => {
    const { docker, runtime } = await setup();
    await runtime.spawn(null, { spawn: true }, "home");
    const error = await refused(runtime.spawn(null, { spawn: true }, "home"), 409);
    expect(error.message).toMatch(/home/);
    expect(volumes(docker)).toBe(1);
  });

  test("of two spawns of one name at once, only one passes", async () => {
    const { docker, runtime } = await setup();
    const results = await Promise.allSettled([runtime.spawn(null, { spawn: false }, "home"), runtime.spawn(null, { spawn: false }, "home")]);
    expect(results.map((r) => r.status).sort()).toEqual(["fulfilled", "rejected"]);
    expect(((results.find((r) => r.status === "rejected") as PromiseRejectedResult).reason as RuntimeError).status).toBe(409);
    expect(volumes(docker)).toBe(1);
  });

  test("a name survives a runtime started again, and still blocks the name", async () => {
    const { docker, runtime, self } = await setup();
    const root = await runtime.spawn(null, { spawn: true }, "home");
    const again = new Runtime({ docker, name: "jen", image: "jen", workspaceImage: "jen-workspace", egressImage: "jen-egress", model, maxDepth: 3, maxAgents: 10, ready: async () => {} });
    await again.startup(self.id);
    expect(await again.get(null, root.id)).toMatchObject({ name: "home" });
    await refused(again.spawn(null, { spawn: false }, "home"), 409);
  });

  test("a root without a name label reads as null and blocks no name", async () => {
    const { docker, runtime } = await setup();
    const id = "aaaaaaaaaaaa";
    docker.volumes.set(`jen-agent-${id}`, { name: `jen-agent-${id}`, labels: { "jen.runtime": "jen", "jen.agent": id, "jen.parent": "", "jen.grant": '{"spawn":true}' } });
    docker.volumes.set("jen-agent-bbbbbbbbbbbb", { name: "jen-agent-bbbbbbbbbbbb", labels: { "jen.runtime": "jen", "jen.agent": "bbbbbbbbbbbb", "jen.parent": "", "jen.name": "", "jen.grant": "{}" } });
    expect((await runtime.get(null, id)).name).toBeNull();
    expect((await runtime.get(null, "bbbbbbbbbbbb")).name).toBeNull();
    expect(await runtime.spawn(null, { spawn: false }, "home")).toMatchObject({ name: "home" });
  });
});

describe("sub-agents' names", () => {
  test("a sub-agent has the name its parent gives, trimmed, in its volume's label", async () => {
    const { docker, runtime, as } = await setup();
    const root = await runtime.spawn(null, { spawn: true }, "home");
    const child = await runtime.spawn(as(root.id), { spawn: false }, "  Release 2.3 ");
    expect(child.name).toBe("Release 2.3");
    expect(docker.volumes.get(`jen-agent-${child.id}`)!.labels["jen.name"]).toBe("Release 2.3");
    expect((await runtime.list(null)).map((a) => a.name).sort()).toEqual(["Release 2.3", "home"]);
  });

  test("a missing, empty, too long, unprintable or invisible name is refused, saying which, creating nothing", async () => {
    const { docker, runtime, as } = await setup();
    const root = await runtime.spawn(null, { spawn: true }, "home");
    const before = [volumes(docker), containers(docker)];
    for (const name of [undefined, "", "   "]) {
      const error = await refused(runtime.spawn(as(root.id), { spawn: false }, name), 400);
      expect(error.message).toMatch(/^name is required/);
    }
    // Joiners, tag characters and spaces alone show nothing.
    for (const name of ["a".repeat(65), "Release\n2.3", "Release\u20282.3", "Release\u20292.3", "Release\r2.3", "\u202eRelease", "Release \ud800", "Tab\there", "\u0000x", "private\ue000", "\u200d", "\u{E0041}\u{E0042}", " \u200d\u{E007F} ", "\u200d \u200d", "\u200d\u3000\u200d", "\u{E0041} \u{E0042}"]) {
      const error = await refused(runtime.spawn(as(root.id), { spawn: false }, name), 400);
      expect(error.message, JSON.stringify(name)).toBe("name must be 1 to 64 characters on one line, with something visible and no control or format characters, saying what the sub-agent is for");
    }
    expect([volumes(docker), containers(docker)]).toEqual(before);
  });

  test("a name of 64 characters, emoji with a joiner and a subdivision flag, and any script are accepted", async () => {
    const { runtime, as } = await setup();
    const root = await runtime.spawn(null, { spawn: true }, "home");
    const flag = "\u{1F3F4}\u{E0067}\u{E0062}\u{E0065}\u{E006E}\u{E0067}\u{E007F}";
    for (const name of ["👩‍💻 Builder", `${flag} Team`, "a".repeat(64), "Équipe données", "数据团队", "🎉".repeat(64)]) {
      expect((await runtime.spawn(as(root.id), { spawn: false }, name)).name).toBe(name);
    }
  });

  test("siblings may share a name", async () => {
    const { runtime, as } = await setup();
    const root = await runtime.spawn(null, { spawn: true }, "home");
    const a = await runtime.spawn(as(root.id), { spawn: false }, "Research");
    const b = await runtime.spawn(as(root.id), { spawn: false }, "Research");
    expect(a.id).not.toBe(b.id);
    expect([a.name, b.name]).toEqual(["Research", "Research"]);
  });

  test("a name survives a runtime started again", async () => {
    const { docker, runtime, self, as } = await setup();
    const root = await runtime.spawn(null, { spawn: true }, "home");
    const child = await runtime.spawn(as(root.id), { spawn: false }, "Writer");
    const again = new Runtime({ docker, name: "jen", image: "jen", workspaceImage: "jen-workspace", egressImage: "jen-egress", model, maxDepth: 3, maxAgents: 10, ready: async () => {} });
    await again.startup(self.id);
    expect(await again.get(null, child.id)).toMatchObject({ name: "Writer" });
  });

  test("a sub-agent without a name label reads as null", async () => {
    const { docker, runtime } = await setup();
    const root = await runtime.spawn(null, { spawn: true }, "home");
    const id = "cccccccccccc";
    docker.volumes.set(`jen-agent-${id}`, { name: `jen-agent-${id}`, labels: { "jen.runtime": "jen", "jen.agent": id, "jen.parent": root.id, "jen.grant": "{}" } });
    expect(await runtime.get(null, id)).toMatchObject({ parent: root.id, name: null, model: "m" });
  });
});

describe("models", () => {
  const LUNA = "openai/gpt-6-luna";
  const TERRA = "openai/gpt-6.1-terra";
  const SOL = "openai/gpt-6.2-sol";
  const offered = (...ids: string[]) => JSON.stringify(ids.map((id) => ({ id, use: MODELS.find((m) => m.id === id)!.use })));
  const env = (docker: FakeDocker, id: string, name: string) => envOf(container(docker, id)!.env, name);

  test("an agent chooses its sub-agent's model, kept as a label and given to the sub-agent", async () => {
    const { docker, runtime, as } = await setup({ model: LUNA });
    const root = await runtime.spawn(null, { spawn: true }, "home");
    const child = await runtime.spawn(as(root.id), { spawn: false }, "Designer", { model: SOL });
    expect(child.model).toBe(SOL);
    expect(docker.volumes.get(`jen-agent-${child.id}`)!.labels["jen.model"]).toBe(SOL);
    expect(env(docker, child.id, "JEN_MODEL")).toBe(SOL);
    expect(env(docker, root.id, "JEN_MODEL")).toBe(LUNA);
    expect(await runtime.lookup(child.id)).toEqual({ root: root.id, name: "Designer", model: SOL });
  });

  test("a model off the list, or not offered, is refused naming the offered models, creating nothing", async () => {
    const { docker, runtime, as } = await setup({ model: LUNA });
    const all = await runtime.spawn(null, { spawn: true }, "all");
    const one = await runtime.spawn(null, { spawn: true }, "one", { models: [LUNA] });
    const before = [volumes(docker), containers(docker)];
    const error = await refused(runtime.spawn(as(all.id), { spawn: false }, "x", { model: "openai/gpt-6-luna-pro" }), 400);
    expect(error.message).toBe(`model must be one of ${LUNA}, ${TERRA}, ${SOL}`);
    const narrowed = await refused(runtime.spawn(as(one.id), { spawn: false }, "x", { model: SOL }), 400);
    expect(narrowed.message).toBe(`model must be one of ${LUNA}`);
    expect([volumes(docker), containers(docker)]).toEqual(before);
  });

  test("the owner's spawn may not choose a model, and an agent's may not set the models offered", async () => {
    const { docker, runtime, as } = await setup({ model: LUNA });
    await refused(runtime.spawn(null, { spawn: true }, "home", { model: SOL }), 400);
    const root = await runtime.spawn(null, { spawn: true }, "home");
    const before = [volumes(docker), containers(docker)];
    await refused(runtime.spawn(as(root.id), { spawn: true }, "x", { models: [LUNA] }), 400);
    expect([volumes(docker), containers(docker)]).toEqual(before);
  });

  test("the owner's models must be allowed and hold the default, or nothing is created", async () => {
    const { docker, runtime } = await setup({ model: LUNA });
    for (const models of [[], [SOL], [LUNA, "openai/gpt-6-sol"], ["gpt-6-luna"]]) {
      const error = await refused(runtime.spawn(null, { spawn: true }, "home", { models }), 400);
      expect(error.message).toContain(LUNA);
    }
    expect(volumes(docker)).toBe(0);
    const root = await runtime.spawn(null, { spawn: true }, "home", { models: [LUNA, SOL, LUNA] });
    expect(docker.volumes.get(`jen-agent-${root.id}`)!.labels["jen.models"]).toBe(JSON.stringify([LUNA, SOL]));
  });

  test("an agent without a chosen model runs on its parent's, two levels down", async () => {
    const { docker, runtime, as } = await setup({ model: LUNA });
    const root = await runtime.spawn(null, { spawn: true }, "home");
    const child = await runtime.spawn(as(root.id), { spawn: true }, "Lead", { model: TERRA });
    const grandchild = await runtime.spawn(as(child.id), { spawn: false }, "Helper");
    expect(grandchild.model).toBe(TERRA);
    expect(docker.volumes.get(`jen-agent-${grandchild.id}`)!.labels).not.toHaveProperty("jen.model");
    expect(env(docker, grandchild.id, "JEN_MODEL")).toBe(TERRA);
    expect((await runtime.list(null)).map((a) => [a.name, a.model])).toEqual(expect.arrayContaining([["home", LUNA], ["Lead", TERRA], ["Helper", TERRA]]));
  });

  test("a chosen model jen no longer allows counts as unchosen", async () => {
    const { docker, runtime, as } = await setup({ model: LUNA });
    const root = await runtime.spawn(null, { spawn: true }, "home");
    const child = await runtime.spawn(as(root.id), { spawn: false }, "Old");
    docker.volumes.get(`jen-agent-${child.id}`)!.labels["jen.model"] = "openai/gpt-6-sol";
    expect((await runtime.get(null, child.id)).model).toBe(LUNA);
    await runtime.stop(null, child.id);
    await runtime.start(null, child.id);
    expect(env(docker, child.id, "JEN_MODEL")).toBe(LUNA);
  });

  test("a new default moves every agent nobody chose a model for, and not the chosen", async () => {
    const { docker, runtime, self, as } = await setup({ model: LUNA });
    const root = await runtime.spawn(null, { spawn: true }, "home");
    const plain = await runtime.spawn(as(root.id), { spawn: false }, "Plain");
    const chosen = await runtime.spawn(as(root.id), { spawn: false }, "Chosen", { model: SOL });
    const again = new Runtime({ docker, name: "jen", image: "jen", workspaceImage: "jen-workspace", egressImage: "jen-egress", model: TERRA, maxDepth: 3, maxAgents: 10, ready: async () => {} });
    await again.startup(self.id);
    const models = Object.fromEntries((await again.list(null)).map((a) => [a.name, a.model]));
    expect(models).toEqual({ home: TERRA, Plain: TERRA, Chosen: SOL });
    for (const id of [root.id, plain.id, chosen.id]) {
      await again.stop(null, id);
      await again.start(null, id);
    }
    expect([root.id, plain.id, chosen.id].map((id) => env(docker, id, "JEN_MODEL"))).toEqual([TERRA, TERRA, SOL]);
  });

  test("a tree is offered its root's models, every allowed one without them, and only the default once they don't hold it", async () => {
    const { docker, runtime, self, as } = await setup({ model: LUNA });
    const all = await runtime.spawn(null, { spawn: true }, "all");
    const two = await runtime.spawn(null, { spawn: true }, "two", { models: [LUNA, SOL] });
    const sub = await runtime.spawn(as(two.id), { spawn: false }, "Sub", { model: SOL });
    const allSub = await runtime.spawn(as(all.id), { spawn: false }, "Sub");
    expect(env(docker, all.id, "JEN_MODELS")).toBe(offered(LUNA, TERRA, SOL));
    expect(env(docker, allSub.id, "JEN_MODELS")).toBe(offered(LUNA, TERRA, SOL));
    expect(env(docker, two.id, "JEN_MODELS")).toBe(offered(LUNA, SOL));
    expect(env(docker, sub.id, "JEN_MODELS")).toBe(offered(LUNA, SOL));

    // The default moves to one the root's models don't hold.
    const again = new Runtime({ docker, name: "jen", image: "jen", workspaceImage: "jen-workspace", egressImage: "jen-egress", model: TERRA, maxDepth: 3, maxAgents: 10, ready: async () => {} });
    await again.startup(self.id);
    for (const id of [two.id, sub.id]) {
      await again.stop(null, id);
      await again.start(null, id);
    }
    expect(env(docker, two.id, "JEN_MODELS")).toBe(offered(TERRA));
    expect(env(docker, sub.id, "JEN_MODELS")).toBe(offered(TERRA));
    // A chosen model keeps running though it's no longer offered.
    expect(env(docker, sub.id, "JEN_MODEL")).toBe(SOL);
    const parent = { id: two.id, credential: sha256(tokenOf(docker, two.id)) };
    expect((await refused(again.spawn(parent, { spawn: false }, "x", { model: SOL }), 400)).message).toBe(`model must be one of ${TERRA}`);
  });

  test("a root from before models is offered every allowed model and runs on the default", async () => {
    const { docker, runtime } = await setup({ model: LUNA });
    const id = "dddddddddddd";
    docker.volumes.set(`jen-agent-${id}`, { name: `jen-agent-${id}`, labels: { "jen.runtime": "jen", "jen.agent": id, "jen.parent": "", "jen.name": "old", "jen.grant": "{}" } });
    await runtime.start(null, id);
    expect(env(docker, id, "JEN_MODEL")).toBe(LUNA);
    expect(env(docker, id, "JEN_MODELS")).toBe(offered(LUNA, TERRA, SOL));
  });
});

describe("runtimes with different names", () => {
  test("neither sees the other's agents", async () => {
    const docker = new FakeDocker();
    const make = async (name: string) => {
      const self = docker.add({ name: `${name}-runtime` });
      const runtime = new Runtime({ docker, name, image: "jen", workspaceImage: "jen-workspace", egressImage: "jen-egress", model, maxDepth: 3, maxAgents: 10, ready: async () => {} });
      await runtime.startup(self.id);
      return runtime;
    };
    const one = await make("one");
    const two = await make("two");
    const a = await one.spawn(null, { spawn: false }, named());
    expect(await two.list(null)).toEqual([]);
    await refused(two.stop(null, a.id), 404);
    expect((await one.identify(tokenOf(docker, a.id, "one")))?.id).toBe(a.id);
    expect(await two.identify(tokenOf(docker, a.id, "one"))).toBeUndefined();
  });
});

describe("startup", () => {
  // A fake engine with the runtime's container under a name of Docker's choosing.
  function engine() {
    const docker = new FakeDocker();
    const self = docker.add({ name: "eager_turing" });
    const runtime = new Runtime({ docker, name: "jen", image: "jen", workspaceImage: "jen-workspace", egressImage: "jen-egress", model, maxDepth: 3, maxAgents: 10, ready: async () => {} });
    return { docker, self, runtime };
  }

  // Adds an agent's volume, and its container in the given state.
  function agent(docker: FakeDocker, id: string, parent: string | null, state?: string) {
    const name = `jen-agent-${id}`;
    docker.volumes.set(name, { name, labels: { "jen.runtime": "jen", "jen.agent": id, "jen.parent": parent ?? "", "jen.grant": '{"spawn":true}' } });
    if (state) docker.add({ name, state, labels: { "jen.runtime": "jen", "jen.agent": id, "jen.credential": "x" }, volume: name });
  }

  test("claims the runtime's name, creates the network and joins it as runtime", async () => {
    const { docker, self, runtime } = engine();
    await runtime.startup(self.id);
    expect(self.name).toBe("jen-runtime");
    expect(docker.networks.get("jen")).toMatchObject({ labels: { "jen.runtime": "jen" } });
    expect(docker.networks.get("jen")!.aliases.get(self.id)).toEqual(["runtime"]);
  });

  test("a restarted runtime that already holds its name and network changes nothing", async () => {
    const { docker, self, runtime } = engine();
    await runtime.startup(self.id);
    const connect = vi.spyOn(docker, "connectNetwork");
    const rename = vi.spyOn(docker, "renameContainer");
    await new Runtime({ docker, name: "jen", image: "jen", workspaceImage: "jen-workspace", egressImage: "jen-egress", model, maxDepth: 3, maxAgents: 10, ready: async () => {} }).startup(self.id);
    expect(connect).not.toHaveBeenCalled();
    expect(rename).not.toHaveBeenCalled();
  });

  test("exits when a live runtime holds the name, having changed nothing", async () => {
    const { docker, self, runtime } = engine();
    const holder = docker.add({ name: "jen-runtime", state: "running" });
    agent(docker, "aaaaaaaaaaaa", "gone00000000", "exited");
    await expect(runtime.startup(self.id)).rejects.toThrow(`another runtime named jen is running, in container ${holder.id.slice(0, 12)}`);
    expect(self.name).toBe("eager_turing");
    expect(docker.networks.size).toBe(0);
    expect(volumes(docker)).toBe(1);
    expect(containers(docker)).toBe(3);
  });

  test("a restarting holder counts as live", async () => {
    const { docker, self, runtime } = engine();
    docker.add({ name: "jen-runtime", state: "restarting" });
    await expect(runtime.startup(self.id)).rejects.toThrow("another runtime named jen is running");
  });

  test("replaces a dead runtime that holds the name", async () => {
    const { docker, self, runtime } = engine();
    const holder = docker.add({ name: "jen-runtime", state: "exited" });
    await runtime.startup(self.id);
    expect(docker.containers.has(holder.id)).toBe(false);
    expect(self.name).toBe("jen-runtime");
  });

  test("exits when another runtime wins the race for the name", async () => {
    const { docker, self, runtime } = engine();
    vi.spyOn(docker, "renameContainer").mockRejectedValueOnce(new DockerError(409, "name in use"));
    await expect(runtime.startup(self.id)).rejects.toThrow("another runtime named jen claimed the name first");
  });

  test("exits when it isn't running in a container", async () => {
    const { runtime } = engine();
    await expect(runtime.startup("laptop")).rejects.toThrow("the runtime must run in a container");
  });

  test("joins a network that already exists", async () => {
    const { docker, self, runtime } = engine();
    await docker.createNetwork("jen", {});
    await runtime.startup(self.id);
    expect(self.networks).toEqual(["jen"]);
  });

  test("leaves running and restarting agents alone, and removes leftover containers", async () => {
    const { docker, self, runtime } = engine();
    agent(docker, "aaaaaaaaaaaa", null, "running");
    agent(docker, "bbbbbbbbbbbb", "aaaaaaaaaaaa", "restarting");
    agent(docker, "cccccccccccc", null, "exited");
    agent(docker, "dddddddddddd", null, "created");
    await runtime.startup(self.id);
    expect(container(docker, "aaaaaaaaaaaa")!.state).toBe("running");
    expect(container(docker, "bbbbbbbbbbbb")!.state).toBe("restarting");
    expect(container(docker, "cccccccccccc")).toBeUndefined();
    expect(container(docker, "dddddddddddd")).toBeUndefined();
    expect((await runtime.list(null)).map((a) => [a.id, a.state])).toEqual([
      ["aaaaaaaaaaaa", "running"],
      ["bbbbbbbbbbbb", "running"],
      ["cccccccccccc", "stopped"],
      ["dddddddddddd", "stopped"],
    ]);
  });

  test("an agent stored before workspaces recovers without one", async () => {
    const { docker, self, runtime } = engine();
    agent(docker, "aaaaaaaaaaaa", null, "running");
    await runtime.startup(self.id);
    expect((await runtime.get(null, "aaaaaaaaaaaa")).grant).toEqual({ spawn: true, workspace: false, internet: false });
  });

  test("removes a container whose agent has no volume", async () => {
    const { docker, self, runtime } = engine();
    const stray = docker.add({ name: "jen-agent-eeeeeeeeeeee", labels: { "jen.runtime": "jen", "jen.agent": "eeeeeeeeeeee" } });
    await runtime.startup(self.id);
    expect(docker.containers.has(stray.id)).toBe(false);
  });

  test("deletes a detached agent and its subtree before serving", async () => {
    const { docker, self, runtime } = engine();
    agent(docker, "aaaaaaaaaaaa", "000000000000", "running");
    agent(docker, "bbbbbbbbbbbb", "aaaaaaaaaaaa", "running");
    agent(docker, "cccccccccccc", "bbbbbbbbbbbb");
    agent(docker, "dddddddddddd", null, "running");
    await runtime.startup(self.id);
    expect((await runtime.list(null)).map((a) => a.id)).toEqual(["dddddddddddd"]);
    expect([...docker.volumes.keys()].filter((v) => v !== "jen-egress")).toEqual(["jen-agent-dddddddddddd"]);
    expect(container(docker, "aaaaaaaaaaaa")).toBeUndefined();
    expect(container(docker, "bbbbbbbbbbbb")).toBeUndefined();
  });

  test("a detached agent with internet is deleted even while the proxy is broken, and the rest serve", async () => {
    const { docker, self, runtime } = engine();
    agent(docker, "bbbbbbbbbbbb", "aaaaaaaaaaaa");
    docker.volumes.get("jen-agent-bbbbbbbbbbbb")!.labels["jen.grant"] = '{"spawn":true,"workspace":true,"internet":true}';
    agent(docker, "dddddddddddd", null, "running");
    docker.onExec = (e) => e.end();
    await runtime.startup(self.id);
    expect((await runtime.list(null)).map((a) => a.id)).toEqual(["dddddddddddd"]);
  });

  test("ignores volumes and containers of other runtimes and unlabelled volumes", async () => {
    const { docker, self, runtime } = engine();
    docker.volumes.set("jen-state", { name: "jen-state", labels: {} });
    const other = docker.add({ name: "two-agent-aaaaaaaaaaaa", state: "exited", labels: { "jen.runtime": "two", "jen.agent": "aaaaaaaaaaaa" } });
    await runtime.startup(self.id);
    expect(docker.volumes.has("jen-state")).toBe(true);
    expect(docker.containers.has(other.id)).toBe(true);
    expect(await runtime.list(null)).toEqual([]);
  });
});

describe("readiness", () => {
  test("spawn and start wait until the agent accepts connections, at its address", async () => {
    const waited: string[] = [];
    const { docker, runtime } = await setup({ ready: async (url) => void waited.push(url) });
    const root = await runtime.spawn(null, { spawn: false }, named());
    await runtime.stop(null, root.id);
    await runtime.start(null, root.id);
    expect(waited).toEqual([`http://jen-agent-${root.id}:8080`, `http://jen-agent-${root.id}:8080`]);
    expect(container(docker, root.id)!.state).toBe("running");
  });

  test("a spawn whose agent never comes up leaves nothing behind", async () => {
    const { docker, runtime } = await setup({ ready: async () => Promise.reject(new Error("never came up")) });
    const error = await refused(runtime.spawn(null, { spawn: false }, named()), 500);
    expect(error.message).toContain("never came up");
    expect(volumes(docker)).toBe(0);
    expect(containers(docker)).toBe(1);
  });

  test("a start whose agent never comes up leaves it stopped with its state", async () => {
    let up = true;
    const { docker, runtime, as } = await setup({ ready: async () => (up ? undefined : Promise.reject(new Error("never came up"))) });
    const root = await runtime.spawn(null, { spawn: false }, named());
    await runtime.stop(null, root.id);
    up = false;
    await refused(runtime.start(null, root.id), 500);
    expect(container(docker, root.id)).toBeUndefined();
    expect(docker.volumes.has(`jen-agent-${root.id}`)).toBe(true);
    expect((await runtime.get(null, root.id)).state).toBe("stopped");
  });

  test("waitForConnection resolves once something listens, even if it starts late", async () => {
    const server = http.createServer();
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const { port } = server.address() as AddressInfo;
    await new Promise((resolve) => server.close(resolve));
    const waiting = waitForConnection(`http://127.0.0.1:${port}`, 5_000);
    await new Promise((resolve) => setTimeout(resolve, 300));
    await new Promise<void>((resolve) => server.listen(port, "127.0.0.1", resolve));
    await waiting;
    await new Promise((resolve) => server.close(resolve));
  });

  test("waitForConnection gives up when nothing listens", async () => {
    const server = http.createServer();
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const { port } = server.address() as AddressInfo;
    await new Promise((resolve) => server.close(resolve));
    await expect(waitForConnection(`http://127.0.0.1:${port}`, 300)).rejects.toThrow("didn't accept connections within 0.3 seconds");
  });
});

describe("each agent is told who it is", () => {
  test("a sub-agent's container has its ID, its parent's and its grant", async () => {
    const { docker, runtime, as } = await setup();
    const root = await runtime.spawn(null, { spawn: true }, named());
    const child = await runtime.spawn(as(root.id), { spawn: false }, "sub");
    const env = container(docker, child.id)!.env;
    expect(envOf(env, "JEN_AGENT_ID")).toBe(child.id);
    expect(envOf(env, "JEN_PARENT")).toBe(root.id);
    expect(envOf(env, "JEN_GRANT")).toBe('{"spawn":false,"workspace":false,"internet":false}');
    expect(envOf(env, "JEN_WAKE")).toBeUndefined();
  });

  test("a restarted agent is told again", async () => {
    const { docker, runtime } = await setup();
    const root = await runtime.spawn(null, { spawn: false }, named());
    await runtime.stop(null, root.id);
    await runtime.start(null, root.id);
    expect(envOf(container(docker, root.id)!.env, "JEN_PARENT")).toBe("owner");
  });
});

describe("the owner and the runtime have reserved IDs", () => {
  test("no route reaches owner or runtime", async () => {
    const { runtime, as } = await setup();
    const root = await runtime.spawn(null, { spawn: true }, named());
    for (const id of ["owner", "runtime"]) {
      for (const caller of [null, as(root.id)]) {
        await refused(runtime.messageTarget(caller, id), 404);
        await refused(runtime.target(caller, id), 404);
        await refused(runtime.get(caller, id), 404);
        await refused(runtime.stop(caller, id), 404);
      }
    }
  });
});

describe("an agent can message its parent", () => {
  test("a child reaches its parent to message it, and nothing else of it", async () => {
    const { runtime, as } = await setup();
    const root = await runtime.spawn(null, { spawn: true }, named());
    const child = await runtime.spawn(as(root.id), { spawn: false }, "sub");
    expect(await runtime.messageTarget(as(child.id), root.id)).toMatchObject({ url: `http://jen-agent-${root.id}:8080` });
    await refused(runtime.stop(as(child.id), root.id), 404);
    await refused(runtime.target(as(child.id), root.id), 404);
    await refused(runtime.get(as(child.id), root.id), 404);
    expect((await runtime.get(null, root.id)).state).toBe("running");
  });

  test("a grandchild can't message its grandparent, and a sibling can't message a sibling", async () => {
    const { runtime, as } = await setup();
    const root = await runtime.spawn(null, { spawn: true }, named());
    const child = await runtime.spawn(as(root.id), { spawn: true }, "sub");
    const grandchild = await runtime.spawn(as(child.id), { spawn: false }, "sub");
    const sibling = await runtime.spawn(as(root.id), { spawn: false }, "sub");
    await refused(runtime.messageTarget(as(grandchild.id), root.id), 404);
    await refused(runtime.messageTarget(as(sibling.id), child.id), 404);
    await refused(runtime.messageTarget(as(root.id), root.id), 404);
  });
});

describe("a message to a stopped agent starts it", () => {
  test("a child's question wakes its stopped parent, held for the message", async () => {
    const { docker, runtime, as } = await setup();
    const root = await runtime.spawn(null, { spawn: true }, named());
    const child = await runtime.spawn(as(root.id), { spawn: false }, "sub");
    // The root's crash restarts ran out while its child kept running.
    container(docker, root.id)!.state = "exited";
    const target = await runtime.messageTarget(as(child.id), root.id);
    expect((await runtime.get(null, root.id)).state).toBe("running");
    expect(target).toEqual({ url: `http://jen-agent-${root.id}:8080`, token: tokenOf(docker, root.id) });
    expect(wakeOf(docker, root.id)).toMatch(/^[0-9a-f]{32}$/);
  });

  test("a woken agent's stopped children stay stopped", async () => {
    const { docker, runtime, as } = await setup();
    const root = await runtime.spawn(null, { spawn: true }, named());
    const child = await runtime.spawn(as(root.id), { spawn: false }, "sub");
    await runtime.stop(null, root.id);
    expect(await runtime.messageTarget(null, root.id)).toEqual({ url: `http://jen-agent-${root.id}:8080`, token: tokenOf(docker, root.id) });
    expect(wakeOf(docker, root.id)).toBeDefined();
    expect((await runtime.get(null, child.id)).state).toBe("stopped");
  });

  test("each wake gets a new wake ID, and a running target is reached without a start", async () => {
    const { docker, runtime } = await setup();
    const root = await runtime.spawn(null, { spawn: false }, named());
    await runtime.stop(null, root.id);
    await runtime.messageTarget(null, root.id);
    const first = wakeOf(docker, root.id);
    const running = container(docker, root.id)!.id;
    await runtime.messageTarget(null, root.id);
    expect(container(docker, root.id)!.id).toBe(running);
    await runtime.stop(null, root.id);
    await runtime.messageTarget(null, root.id);
    expect(wakeOf(docker, root.id)).not.toBe(first);
  });

  test("a wake whose start fails fails as a start does, leaving the agent stopped", async () => {
    const { docker, runtime } = await setup();
    const root = await runtime.spawn(null, { spawn: false }, named());
    await runtime.stop(null, root.id);
    vi.spyOn(docker, "startContainer").mockRejectedValueOnce(new DockerError(500, "cannot start"));
    const error = await refused(runtime.messageTarget(null, root.id), 500);
    expect(error.message).toContain("starting failed");
    expect((await runtime.get(null, root.id)).state).toBe("stopped");
  });

  test("watching a stopped agent doesn't wake it", async () => {
    const { runtime } = await setup();
    const root = await runtime.spawn(null, { spawn: false }, named());
    await runtime.stop(null, root.id);
    await refused(runtime.target(null, root.id), 409);
    expect((await runtime.get(null, root.id)).state).toBe("stopped");
  });
});

describe("reading a stopped agent's conversation starts a reader, and the agent stays stopped", () => {
  test("a parent's read of its stopped sub-agent starts a reader with no credential or workspace, and nothing under it", async () => {
    const { docker, runtime, as } = await setup();
    const root = await runtime.spawn(null, { spawn: true, workspace: true }, named());
    const child = await runtime.spawn(as(root.id), { spawn: true, workspace: true }, "sub");
    const grandchild = await runtime.spawn(as(child.id), { spawn: false }, "sub");
    await runtime.stop(as(root.id), child.id);
    const target = await runtime.conversationTarget(as(root.id), child.id);
    const reader = container(docker, child.id)!;
    expect(target).toEqual({ url: `http://jen-agent-${child.id}:8080`, token: tokenOf(docker, child.id) });
    expect(envOf(reader.env, "JEN_READ_ONLY")).toBe("1");
    expect(wakeOf(docker, child.id)).toBeUndefined();
    expect(reader.labels["jen.credential"]).toBeUndefined();
    expect(docker.find(`jen-workspace-${child.id}`)).toBeUndefined();
    expect((await runtime.get(null, child.id)).state).toBe("stopped");
    expect((await runtime.list(as(root.id))).find((a) => a.id === child.id)?.state).toBe("stopped");
    expect((await runtime.get(null, grandchild.id)).state).toBe("stopped");
    // A second read reuses the reader.
    await runtime.conversationTarget(as(root.id), child.id);
    expect(container(docker, child.id)!.id).toBe(reader.id);
  });

  test("a reader's token is good for nothing at the runtime", async () => {
    const { runtime, as } = await setup();
    const root = await runtime.spawn(null, { spawn: true }, named());
    const child = await runtime.spawn(as(root.id), { spawn: true }, "sub");
    await runtime.stop(null, child.id);
    await runtime.conversationTarget(null, child.id);
    await refused(runtime.list(as(child.id)), 401);
    await refused(runtime.messageTarget(as(child.id), root.id), 401);
  });

  test.each(["message", "start"])("a %s replaces the reader with the agent", async (how) => {
    const { docker, runtime, as } = await setup();
    const root = await runtime.spawn(null, { spawn: true, workspace: true }, named());
    const child = await runtime.spawn(as(root.id), { workspace: true }, "sub");
    await runtime.stop(null, child.id);
    await runtime.conversationTarget(null, child.id);
    const reader = container(docker, child.id)!.id;
    if (how === "message") await runtime.messageTarget(as(root.id), child.id);
    else await runtime.start(as(root.id), child.id);
    const agent = container(docker, child.id)!;
    expect(agent.id).not.toBe(reader);
    expect(envOf(agent.env, "JEN_READ_ONLY")).toBeUndefined();
    expect(agent.labels["jen.credential"]).toBe(sha256(tokenOf(docker, child.id)));
    expect(wakeOf(docker, child.id) !== undefined).toBe(how === "message");
    expect(docker.find(`jen-workspace-${child.id}`)?.state).toBe("running");
    expect((await runtime.get(null, child.id)).state).toBe("running");
  });

  test("a stop removes the reader", async () => {
    const { docker, runtime } = await setup();
    const root = await runtime.spawn(null, { spawn: false }, named());
    await runtime.stop(null, root.id);
    await runtime.conversationTarget(null, root.id);
    await runtime.stop(null, root.id);
    expect(container(docker, root.id)).toBeUndefined();
  });

  test("a running agent is reached without a start, and one out of reach gets 404", async () => {
    const { docker, runtime, as } = await setup();
    const root = await runtime.spawn(null, { spawn: true }, named());
    const child = await runtime.spawn(as(root.id), { spawn: false }, "sub");
    const running = container(docker, child.id)!.id;
    await runtime.conversationTarget(as(root.id), child.id);
    expect(container(docker, child.id)!.id).toBe(running);
    await refused(runtime.conversationTarget(as(child.id), root.id), 404);
  });
});

describe("an explicit start doesn't hold the agent", () => {
  test("a plain start, with no stopped children, sets no wake ID", async () => {
    const { docker, runtime } = await setup();
    const root = await runtime.spawn(null, { spawn: false }, named());
    await runtime.stop(null, root.id);
    await runtime.start(null, root.id);
    expect(wakeOf(docker, root.id)).toBeUndefined();
  });

  test("an explicit start with stopped children holds nothing, and they stay stopped", async () => {
    const { docker, runtime, as } = await setup();
    const root = await runtime.spawn(null, { spawn: true }, named());
    const a = await runtime.spawn(as(root.id), { spawn: false }, "sub");
    await runtime.stop(null, root.id);
    await runtime.start(null, root.id);
    expect(wakeOf(docker, root.id)).toBeUndefined();
    expect((await runtime.get(null, a.id)).state).toBe("stopped");
  });
});

describe("a parent is nudged when a sub-agent stops or goes", () => {
  test("an exhausted child loses its workspace, and its running parent is nudged, with nothing started", async () => {
    const { docker, runtime, as, nudged } = await setup();
    const root = await runtime.spawn(null, { spawn: true, workspace: true }, named());
    const child = await runtime.spawn(as(root.id), { workspace: true }, "sub");
    using start = vi.spyOn(docker, "startContainer");
    const stopWatching = runtime.watch();
    try {
      docker.exit(container(docker, child.id)!.id, { restart: false });
      await vi.waitFor(() => expect(nudged).toEqual([root.id]));
      expect(docker.find(`jen-workspace-${child.id}`)).toBeUndefined();
      expect(docker.volumes.has(`jen-workspace-${child.id}`)).toBe(true);
      expect((await runtime.get(null, child.id)).state).toBe("stopped");
      expect((await runtime.get(null, root.id)).state).toBe("running");
      expect(start).not.toHaveBeenCalled();
    } finally {
      stopWatching();
    }
  });

  test("a read that finds a child exited before the watch saw it nudges the running parent, but a reader's exit doesn't", async () => {
    const { docker, runtime, as, nudged } = await setup();
    const root = await runtime.spawn(null, { spawn: true }, named());
    const child = await runtime.spawn(as(root.id), { spawn: false }, "sub");
    // Not watching, as when the read is queued ahead of the exit.
    docker.exit(container(docker, child.id)!.id, { restart: false });
    await runtime.conversationTarget(as(root.id), child.id);
    await vi.waitFor(() => expect(nudged).toEqual([root.id]));
    expect(container(docker, child.id)!.env).toContain("JEN_READ_ONLY=1");
    docker.exit(container(docker, child.id)!.id, { restart: false });
    await runtime.conversationTarget(as(root.id), child.id);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(nudged).toEqual([root.id]);
  });

  test("the owner's stop and delete of a child nudge its running parent, once each", async () => {
    const { runtime, as, nudged } = await setup();
    const root = await runtime.spawn(null, { spawn: true }, named());
    const child = await runtime.spawn(as(root.id), { spawn: true }, "sub");
    await runtime.spawn(as(child.id), { spawn: false }, "sub");
    await runtime.stop(null, child.id);
    await vi.waitFor(() => expect(nudged).toEqual([root.id]));
    await runtime.delete(null, child.id);
    await vi.waitFor(() => expect(nudged).toEqual([root.id, root.id]));
  });

  test("a parent's own stop or delete of its child doesn't nudge it", async () => {
    const { runtime, as, nudged } = await setup();
    const root = await runtime.spawn(null, { spawn: true }, named());
    const a = await runtime.spawn(as(root.id), { spawn: false }, "sub");
    const b = await runtime.spawn(as(root.id), { spawn: false }, "sub");
    await runtime.stop(as(root.id), a.id);
    await runtime.delete(as(root.id), b.id);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(nudged).toEqual([]);
  });

  test("nothing is nudged for a root, a stopped parent, an agent already stopped, or a reader's exit", async () => {
    const { docker, runtime, as, nudged } = await setup();
    runtime.watch();
    const root = await runtime.spawn(null, { spawn: true }, named());
    const child = await runtime.spawn(as(root.id), { spawn: false }, "sub");
    await runtime.stop(null, root.id);
    await runtime.stop(null, child.id);
    await runtime.start(null, root.id);
    await runtime.stop(null, child.id);
    await runtime.conversationTarget(null, child.id);
    docker.exit(container(docker, child.id)!.id, { restart: false });
    await refused(runtime.start(null, "missing"), 404);
    const other = await runtime.spawn(null, { spawn: false }, named());
    await runtime.stop(null, other.id);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(nudged).toEqual([]);
  });

  test("a nudge that fails is reported, and holds up nothing", async () => {
    const failed: unknown[] = [];
    const { runtime, as } = await setup({ nudge: async () => { throw new Error("no answer"); } });
    runtime.watch((error) => failed.push(error));
    const root = await runtime.spawn(null, { spawn: true }, named());
    const child = await runtime.spawn(as(root.id), { spawn: false }, "sub");
    await runtime.stop(null, child.id);
    await vi.waitFor(() => expect(failed).toHaveLength(1));
    expect((await runtime.stop(null, root.id)).state).toBe("stopped");
  });

  test("nudgeAgent posts /check with the agent's token, and fails on anything but 202 or no answer", async () => {
    const seen: { method?: string; url?: string; auth?: string }[] = [];
    let status = 202;
    const server = http.createServer((req, res) => {
      seen.push({ method: req.method, url: req.url, auth: req.headers.authorization });
      if (status === 0) return void req.resume();
      res.writeHead(status).end();
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    try {
      await nudgeAgent(url, "t");
      expect(seen).toEqual([{ method: "POST", url: "/check", auth: "Bearer t" }]);
      status = 404;
      await expect(nudgeAgent(url, "t")).rejects.toThrow(/404/);
      status = 0;
      await expect(nudgeAgent(url, "t", 100)).rejects.toThrow();
    } finally {
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
    }
  });

  test("an exit handled after a queued stop doesn't start the stopped parent again", async () => {
    let hold: Promise<void> | undefined;
    const { docker, runtime, as } = await setup({ ready: () => hold ?? Promise.resolve() });
    runtime.watch();
    const root = await runtime.spawn(null, { spawn: true }, named());
    const child = await runtime.spawn(as(root.id), { spawn: false }, "sub");
    let release!: () => void;
    hold = new Promise((resolve) => (release = resolve));
    // A spawn held in the queue, then a stop queued behind it, then the exit.
    const spawning = runtime.spawn(null, { spawn: false }, named());
    const stopping = runtime.stop(null, root.id);
    docker.exit(`jen-agent-${child.id}`, { restart: false });
    hold = undefined;
    release();
    await spawning;
    expect((await stopping).state).toBe("stopped");
    await refused(runtime.start(null, "missing"), 404);
    expect((await runtime.get(null, root.id)).state).toBe("stopped");
  });

  test("an exit of a container since replaced leaves the new workspace running", async () => {
    let hold: Promise<void> | undefined;
    const { docker, runtime, as } = await setup({ ready: () => hold ?? Promise.resolve() });
    runtime.watch();
    const root = await runtime.spawn(null, { spawn: true, workspace: true }, named());
    const child = await runtime.spawn(as(root.id), { workspace: true }, "sub");
    let release!: () => void;
    hold = new Promise((resolve) => (release = resolve));
    const spawning = runtime.spawn(null, { spawn: false }, named());
    // The child's restarts run out, and a start of it is queued before the
    // engine's exit event arrives.
    const old = container(docker, child.id)!.id;
    container(docker, child.id)!.state = "exited";
    const starting = runtime.start(null, child.id);
    docker.exit(old, { restart: false });
    // Leave the old container inspectable without taking the new one's name.
    await docker.renameContainer(old, "stale-agent-container");
    hold = undefined;
    release();
    await spawning;
    await starting;
    await refused(runtime.start(null, "missing"), 404);
    expect(container(docker, child.id)!.id).not.toBe(old);
    expect(docker.find(`jen-workspace-${child.id}`)?.state).toBe("running");
  });
});

describe("the workspace follows what's done to its agent", () => {
  const ws = (id: string) => `jen-workspace-${id}`;
  const agentName = (id: string) => `jen-agent-${id}`;
  // Records each engine call that creates, starts or removes something, in order.
  function record(docker: FakeDocker) {
    const calls: string[] = [];
    for (const method of ["createVolume", "createContainer", "startContainer", "removeContainer", "removeVolume"] as const) {
      const original = (docker[method] as (...args: any[]) => Promise<unknown>).bind(docker);
      vi.spyOn(docker, method).mockImplementation((async (...args: any[]) => {
        calls.push(`${method} ${args[0]}`);
        return original(...args);
      }) as any);
    }
    return calls;
  }

  test("spawning creates the record, then the workspace volume, starts the workspace, then the agent", async () => {
    const { docker, runtime } = await setup();
    const calls = record(docker);
    const agent = await runtime.spawn(null, { workspace: true }, named());
    const id = agent.id;
    expect(calls).toEqual([
      `createVolume ${agentName(id)}`,
      `createVolume ${ws(id)}`,
      `createContainer ${ws(id)}`,
      `startContainer ${ws(id)}`,
      `createContainer ${agentName(id)}`,
      `startContainer ${agentName(id)}`,
    ]);
    expect(docker.volumes.get(ws(id))!.labels).toEqual({ "jen.runtime": "jen", "jen.workspace": id });
    const c = docker.find(ws(id))!;
    expect(c.state).toBe("running");
    expect(c.labels).toEqual({ "jen.runtime": "jen", "jen.workspace": id });
    expect(c.spec).toEqual({
      image: "jen-workspace",
      env: [],
      labels: { "jen.runtime": "jen", "jen.workspace": id },
      volume: { name: ws(id), path: "/home/agent" },
      network: "none",
      restart: "unless-stopped",
      sandbox: { user: "agent", tmp: { path: "/tmp", bytes: 512 * 2 ** 20 }, shmBytes: 64 * 2 ** 20, memoryBytes: 2 * 2 ** 30, nanoCpus: 2e9, pids: 512 },
    });
    expect(envOf(container(docker, id)!.env, "JEN_GRANT")).toBe('{"spawn":false,"workspace":true,"internet":false}');
  });

  test("an agent without workspace touches no workspace object", async () => {
    const { docker, runtime, as } = await setup();
    const calls = record(docker);
    const root = await runtime.spawn(null, { spawn: true }, named());
    await runtime.spawn(as(root.id), { spawn: false }, "sub");
    await runtime.stop(null, root.id);
    await runtime.start(null, root.id);
    await runtime.delete(null, root.id);
    expect(calls.some((c) => c.includes("workspace"))).toBe(false);
    expect(calls.length).toBeGreaterThan(0);
  });

  test("starting starts the workspace first, and stopping removes the agent, then its workspace, deepest first", async () => {
    const { docker, runtime, as } = await setup();
    const root = await runtime.spawn(null, { spawn: true, workspace: true }, named());
    const child = await runtime.spawn(as(root.id), { workspace: true }, "sub");
    const calls = record(docker);
    await runtime.stop(null, root.id);
    expect(calls.splice(0)).toEqual([
      `removeContainer ${agentName(child.id)}`,
      `removeContainer ${ws(child.id)}`,
      `removeContainer ${agentName(root.id)}`,
      `removeContainer ${ws(root.id)}`,
    ]);
    expect(docker.volumes.has(ws(root.id)) && docker.volumes.has(ws(child.id))).toBe(true);
    await runtime.start(null, root.id);
    expect(calls.splice(0)).toEqual([
      `removeContainer ${agentName(root.id)}`,
      `removeContainer ${ws(root.id)}`,
      `createContainer ${ws(root.id)}`,
      `startContainer ${ws(root.id)}`,
      `createContainer ${agentName(root.id)}`,
      `startContainer ${agentName(root.id)}`,
    ]);
    expect(docker.find(ws(root.id))!.spec!.volume.name).toBe(ws(root.id));
    expect(docker.find(ws(child.id))).toBeUndefined();
  });

  test("deleting removes both containers, then the workspace volume, then the record", async () => {
    const { docker, runtime } = await setup();
    const root = await runtime.spawn(null, { workspace: true }, named());
    const calls = record(docker);
    await runtime.delete(null, root.id);
    expect(calls).toEqual([`removeContainer ${agentName(root.id)}`, `removeContainer ${ws(root.id)}`, `removeVolume ${ws(root.id)}`, `removeVolume ${agentName(root.id)}`]);
    expect(volumes(docker)).toBe(0);
    expect(containers(docker)).toBe(1);
  });

  test("an interrupted delete still finds the agent by its record, and repeating it finishes", async () => {
    const { docker, runtime } = await setup();
    const root = await runtime.spawn(null, { workspace: true }, named());
    vi.spyOn(docker, "removeVolume").mockRejectedValueOnce(new DockerError(500, "interrupted"));
    await expect(runtime.delete(null, root.id)).rejects.toThrow("interrupted");
    expect((await runtime.list(null)).map((a) => a.id)).toEqual([root.id]);
    await runtime.delete(null, root.id);
    expect(volumes(docker)).toBe(0);
  });

  test.each([
    ["creating the workspace volume", "createVolume"],
    ["creating the workspace container", "createContainer"],
    ["starting the workspace container", "startContainer"],
  ] as const)("a spawn that fails %s leaves no container, volume or list entry", async (_step, method) => {
    const { docker, runtime } = await setup();
    const original = (docker[method] as (...args: any[]) => Promise<unknown>).bind(docker);
    vi.spyOn(docker, method).mockImplementation((async (...args: any[]) => {
      if (String(args[0]).includes("workspace")) throw new DockerError(500, "cannot");
      return original(...args);
    }) as any);
    await refused(runtime.spawn(null, { workspace: true }, named()), 500);
    expect(await runtime.list(null)).toEqual([]);
    expect(volumes(docker)).toBe(0);
    expect(containers(docker)).toBe(1);
  });

  test("a spawn whose workspace start is lost, or whose agent fails after the workspace started, leaves nothing", async () => {
    for (const fail of ["workspace", "agent"]) {
      const { docker, runtime } = await setup();
      const start = docker.startContainer.bind(docker);
      vi.spyOn(docker, "startContainer").mockImplementation(async (name) => {
        await start(name);
        if (name.includes(fail)) throw new Error("socket hang up");
      });
      await refused(runtime.spawn(null, { workspace: true }, named()), 500);
      expect(await runtime.list(null)).toEqual([]);
      expect(volumes(docker)).toBe(0);
      expect(containers(docker)).toBe(1);
    }
  });

  test("a start whose workspace fails leaves the agent stopped, with no workspace running", async () => {
    const { docker, runtime } = await setup();
    const root = await runtime.spawn(null, { workspace: true }, named());
    await runtime.stop(null, root.id);
    vi.spyOn(docker, "startContainer").mockRejectedValueOnce(new DockerError(500, "cannot start"));
    await refused(runtime.start(null, root.id), 500);
    expect(docker.find(ws(root.id))).toBeUndefined();
    expect(docker.find(agentName(root.id))).toBeUndefined();
    expect(docker.volumes.has(ws(root.id))).toBe(true);
    expect((await runtime.get(null, root.id)).state).toBe("stopped");
  });

  test("an exhausted root and an exhausted child each lose their workspace container and keep its volume", async () => {
    const { docker, runtime, as } = await setup();
    runtime.watch();
    const root = await runtime.spawn(null, { spawn: true, workspace: true }, named());
    const child = await runtime.spawn(as(root.id), { workspace: true }, "sub");
    docker.exit(agentName(root.id), { restart: false });
    await vi.waitFor(() => expect(docker.find(ws(root.id))).toBeUndefined());
    docker.exit(agentName(child.id), { restart: false });
    await vi.waitFor(() => expect(docker.find(ws(child.id))).toBeUndefined());
    expect((await runtime.get(null, root.id)).state).toBe("stopped");
    expect(docker.find(ws(root.id))).toBeUndefined();
    expect(docker.volumes.has(ws(root.id)) && docker.volumes.has(ws(child.id))).toBe(true);
  });

  test("a crash the engine restarts leaves the agent's workspace running", async () => {
    const { docker, runtime, as } = await setup();
    runtime.watch();
    const root = await runtime.spawn(null, { spawn: true, workspace: true }, named());
    const child = await runtime.spawn(as(root.id), { workspace: true }, "sub");
    const before = [root.id, child.id].map((id) => docker.find(ws(id))!.id);
    docker.exit(agentName(root.id), { restart: true });
    docker.exit(agentName(child.id), { restart: true });
    await refused(runtime.start(null, "missing"), 404);
    expect([root.id, child.id].map((id) => docker.find(ws(id))?.id)).toEqual(before);
    expect([root.id, child.id].map((id) => docker.find(ws(id))!.state)).toEqual(["running", "running"]);
  });

  test("a workspace container's exit changes no agent state", async () => {
    const { docker, runtime, as } = await setup();
    runtime.watch();
    const root = await runtime.spawn(null, { spawn: true, workspace: true }, named());
    const child = await runtime.spawn(as(root.id), { workspace: true }, "sub");
    docker.exit(ws(child.id), { restart: false });
    docker.exit(ws(child.id), { restart: true });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect((await runtime.get(null, child.id)).state).toBe("running");
    expect((await runtime.get(null, root.id)).state).toBe("running");
  });

  test("startup removes workspaces left behind, and keeps a running agent's", async () => {
    const docker = new FakeDocker();
    const self = docker.add({ name: "eager_turing" });
    const runtime = new Runtime({ docker, name: "jen", image: "jen", workspaceImage: "jen-workspace", egressImage: "jen-egress", model, maxDepth: 3, maxAgents: 10, ready: async () => {} });
    const labels = (id: string) => ({ "jen.runtime": "jen", "jen.workspace": id });
    const agentVolume = (id: string) =>
      docker.volumes.set(agentName(id), { name: agentName(id), labels: { "jen.runtime": "jen", "jen.agent": id, "jen.parent": "", "jen.grant": '{"spawn":false,"workspace":true}' } });
    const workspace = (id: string, state = "running") => {
      docker.volumes.set(ws(id), { name: ws(id), labels: labels(id) });
      return docker.add({ name: ws(id), state, labels: labels(id), volume: ws(id) });
    };
    // Running, with its workspace.
    agentVolume("aaaaaaaaaaaa");
    docker.add({ name: agentName("aaaaaaaaaaaa"), labels: { "jen.runtime": "jen", "jen.agent": "aaaaaaaaaaaa", "jen.credential": "x" }, volume: agentName("aaaaaaaaaaaa") });
    const kept = workspace("aaaaaaaaaaaa");
    // Stopped, with its workspace container left running.
    agentVolume("bbbbbbbbbbbb");
    const stopped = workspace("bbbbbbbbbbbb");
    // Gone, with its workspace volume and container left.
    const orphan = workspace("cccccccccccc", "exited");
    await runtime.startup(self.id);
    expect(docker.containers.has(kept.id)).toBe(true);
    expect(docker.volumes.has(ws("aaaaaaaaaaaa"))).toBe(true);
    expect(docker.containers.has(stopped.id)).toBe(false);
    expect(docker.volumes.has(ws("bbbbbbbbbbbb"))).toBe(true);
    expect(docker.containers.has(orphan.id)).toBe(false);
    expect(docker.volumes.has(ws("cccccccccccc"))).toBe(false);
    expect((await runtime.list(null)).map((a) => [a.id, a.state])).toEqual([
      ["aaaaaaaaaaaa", "running"],
      ["bbbbbbbbbbbb", "stopped"],
    ]);
  });
});

describe("running a command", () => {
  // A runtime with a root agent that has a workspace. Each command exec is
  // driven by run, and each kill is recorded by what it kills.
  async function workspace() {
    const s = await setup();
    const agent = await s.runtime.spawn(null, { workspace: true }, named());
    const kills: string[][] = [];
    const script = { run: (exec: FakeExec) => exec.end() };
    s.docker.onExec = (exec) => {
      if (exec.spec.cmd[0] === "kill") {
        kills.push(exec.spec.cmd.slice(3));
        return exec.end();
      }
      script.run(exec);
    };
    const commands = () => s.docker.execs.filter((e) => e.spec.cmd[0] === "bash");
    return { ...s, agent, caller: s.as(agent.id), kills, script, commands };
  }
  const never = new AbortController().signal;
  // The wrapper's first line, as the wrapper with PID 7 prints it for a
  // command in process group 15.
  const head = (exec: FakeExec) => exec.write("7 15\n");
  const report = (exec: FakeExec, exitCode: number, output: string | Buffer, size = Buffer.byteLength(output)) => {
    exec.write(`${exitCode} ${size}\n`);
    exec.write(output);
  };

  test("the command is the wrapper's argument, never spliced into it, and runs as agent in its home", async () => {
    const { runtime, caller, script, commands } = await workspace();
    script.run = (exec) => (head(exec), report(exec, 0, ""));
    const command = `echo "$HOME" '; rm -rf ~' \\ $(id)`;
    await runtime.runCommand(caller, command, 120, never);
    const [exec] = commands();
    expect(exec!.container).toMatch(/^jen-workspace-[0-9a-f]{12}$/);
    expect(exec!.spec).toEqual({ user: "agent", workdir: "/home/agent", cmd: ["bash", "-c", expect.any(String), "jen", command, expect.stringMatching(/^\/home\/agent\/\.jen\/output\/[0-9a-f]{16}\.log$/)] });
    expect(exec!.spec.cmd[2]).not.toContain(command);
    expect(exec!.spec.cmd[2]).toContain('exec bash -c "$1"');
  });

  test("answers with the exit code and output once the report parses, then closes the stream", async () => {
    const { runtime, caller, script, kills, commands } = await workspace();
    // The stream stays open, as when a background process holds it.
    script.run = (exec) => (head(exec), report(exec, 3, "hi\nerr\n"), exec.write("more from the background"));
    expect(await runtime.runCommand(caller, "echo hi; echo err >&2; exit 3", 120, never)).toEqual({ exitCode: 3, output: "hi\nerr\n", timedOut: false });
    expect(commands()[0]!.stopped).toBe("aborted");
    expect(kills).toEqual([]);
  });

  test("a report that arrives in pieces is read whole", async () => {
    const { runtime, caller, script } = await workspace();
    script.run = (exec) => {
      for (const piece of ["7", " 1", "5\n0 ", "1", "1\nhello", " world"]) setTimeout(() => exec.write(piece), 1);
    };
    expect(await runtime.runCommand(caller, "echo hello world", 120, never)).toEqual({ exitCode: 0, output: "hello world", timedOut: false });
  });

  test("long output comes back as its start and end, with the size and the file that holds it", async () => {
    const { runtime, caller, script, commands } = await workspace();
    script.run = (exec) => (head(exec), report(exec, 0, "a".repeat(2048) + "b".repeat(6144), 100_000));
    const result = await runtime.runCommand(caller, "seq 100000", 120, never);
    expect(result).toEqual({ exitCode: 0, output: "a".repeat(2048) + "b".repeat(6144), timedOut: false, cut: { bytes: 100_000, file: commands()[0]!.spec.cmd[5] } });
  });

  test("a character split by the cut decodes as a replacement character", async () => {
    const { runtime, caller, script } = await workspace();
    const start = Buffer.concat([Buffer.alloc(2047, "a"), Buffer.from("é").subarray(0, 1)]);
    script.run = (exec) => (head(exec), report(exec, 0, Buffer.concat([start, Buffer.alloc(6144, "b")]), 9000));
    expect((await runtime.runCommand(caller, "x", 120, never)).output).toBe("a".repeat(2047) + "\ufffd" + "b".repeat(6144));
  });

  test("a report forged after the first line is answered as given, and kills nothing", async () => {
    const { runtime, caller, script, kills } = await workspace();
    script.run = (exec) => (head(exec), report(exec, 0, "all good"));
    expect(await runtime.runCommand(caller, "printf '0 8\\nall good' > /proc/$PPID/fd/1; sleep 100", 120, never)).toEqual({ exitCode: 0, output: "all good", timedOut: false });
    expect(kills).toEqual([]);
  });

  test("a malformed report gets 502 and kills the command's group", async () => {
    const { runtime, caller, script, kills } = await workspace();
    script.run = (exec) => (head(exec), exec.write("garbage\n"));
    const error = await refused(runtime.runCommand(caller, "x", 120, never), 502);
    expect(error.message).toContain("wrote around its output file");
    expect(kills).toEqual([["-15"]]);
  });

  test("a flood written around the output file closes the stream, kills the group, and gets 502 at once", async () => {
    for (const flood of ["1 " + "9".repeat(20_000), "x".repeat(1 << 20)]) {
      const { runtime, caller, script, kills, commands } = await workspace();
      script.run = (exec) => (head(exec), exec.write(flood));
      await refused(runtime.runCommand(caller, "x", 120, never), 502);
      expect(commands()[0]!.stopped).toBeDefined();
      expect(kills).toEqual([["-15"]]);
    }
  });

  test("the runtime reads no more than its bound, whatever the stream holds", async () => {
    const { docker, runtime, caller, script } = await workspace();
    const exec = vi.spyOn(docker, "exec");
    script.run = (e) => head(e);
    const abort = new AbortController();
    const running = runtime.runCommand(caller, "x", 120, abort.signal).catch(() => {});
    await vi.waitFor(() => expect(exec).toHaveBeenCalled());
    expect(exec.mock.calls[0]![2].bound).toBe(16 * 1024);
    abort.abort();
    await running;
  });

  test("a stream that ends without a report gets 502 while the workspace runs, and 409 once it's gone", async () => {
    const { docker, runtime, caller, script, agent, kills } = await workspace();
    script.run = (exec) => (head(exec), exec.end());
    await refused(runtime.runCommand(caller, "x", 120, never), 502);
    expect(kills).toEqual([["-15"]]);
    script.run = (exec) => head(exec);
    const running = runtime.runCommand(caller, "sleep 100", 120, never);
    await vi.waitFor(() => expect(docker.execs.filter((e) => e.spec.cmd[0] === "bash")).toHaveLength(2));
    await runtime.stop(null, agent.id);
    const error = await refused(running, 409);
    expect(error.message).toBe("the workspace stopped during the command");
  });

  test("a workspace that restarts during the command gets 409", async () => {
    const { docker, runtime, caller, script, agent } = await workspace();
    script.run = (exec) => head(exec);
    const running = runtime.runCommand(caller, "sleep 100", 120, never);
    await vi.waitFor(() => expect(docker.execs.some((e) => e.spec.cmd[0] === "bash")).toBe(true));
    docker.exit(`jen-workspace-${agent.id}`, { restart: true });
    docker.restarted(`jen-workspace-${agent.id}`);
    await refused(running, 409);
  });

  test("a stopped agent's workspace isn't reachable, and a running agent's missing workspace gets 409", async () => {
    const { docker, runtime, caller, agent } = await workspace();
    await docker.removeContainer(`jen-workspace-${agent.id}`);
    await refused(runtime.runCommand(caller, "x", 120, never), 409);
    await runtime.stop(null, agent.id);
    await refused(runtime.runCommand(caller, "x", 120, never), 401);
  });

  test("the owner gets 404, an agent without workspace 403, and a timeout out of range 400, and nothing runs", async () => {
    const { docker, runtime, caller } = await workspace();
    const plain = await runtime.spawn(null, { spawn: true }, named());
    const as = (id: string) => ({ id, credential: sha256(tokenOf(docker, id)) });
    await refused(runtime.runCommand(null, "x", 120, never), 404);
    await refused(runtime.runCommand(as(plain.id), "x", 120, never), 403);
    await refused(runtime.runCommand(caller, "x", 3601, never), 400);
    await refused(runtime.runCommand(caller, "x", 0, never), 400);
    expect(docker.execs).toEqual([]);
  });

  test("a workspace runs at most 16 commands: the 17th gets 429, and an answer or a hang-up frees a slot", async () => {
    const { runtime, caller, script, commands } = await workspace();
    const started: FakeExec[] = [];
    script.run = (exec) => (started.push(exec), head(exec));
    const hangUps = Array.from({ length: 16 }, () => new AbortController());
    const running = hangUps.map((abort) => runtime.runCommand(caller, "sleep 100", 120, abort.signal).catch((e) => e));
    await vi.waitFor(() => expect(commands()).toHaveLength(16));
    const error = await refused(runtime.runCommand(caller, "true", 120, never), 429);
    expect(error.message).toMatch(/16 commands are already running/);
    expect(commands()).toHaveLength(16);
    // An answer frees one.
    report(started[0]!, 0, "");
    expect(await running[0]).toEqual({ exitCode: 0, output: "", timedOut: false });
    const seventeenth = runtime.runCommand(caller, "sleep 100", 120, hangUps[0]!.signal).catch((e) => e);
    await vi.waitFor(() => expect(commands()).toHaveLength(17));
    await refused(runtime.runCommand(caller, "true", 120, never), 429);
    // So does a hang-up.
    hangUps[1]!.abort();
    await running[1];
    script.run = (exec) => (head(exec), report(exec, 0, "ok"));
    expect(await runtime.runCommand(caller, "echo ok", 120, never)).toEqual({ exitCode: 0, output: "ok", timedOut: false });
    for (const abort of hangUps) abort.abort();
    await Promise.all([...running, seventeenth]);
  });

  test("another workspace's commands don't count", async () => {
    const { runtime, caller, script, commands, as } = await workspace();
    script.run = (exec) => head(exec);
    const abort = new AbortController();
    const running = Array.from({ length: 16 }, () => runtime.runCommand(caller, "sleep 100", 120, abort.signal).catch((e) => e));
    await vi.waitFor(() => expect(commands()).toHaveLength(16));
    const other = await runtime.spawn(null, { workspace: true }, named());
    script.run = (exec) => (head(exec), report(exec, 0, ""));
    expect(await runtime.runCommand(as(other.id), "true", 120, never)).toEqual({ exitCode: 0, output: "", timedOut: false });
    abort.abort();
    await Promise.all(running);
  });

  test("a command doesn't hold the tree queue", async () => {
    const { runtime, caller, script } = await workspace();
    script.run = (exec) => head(exec);
    const abort = new AbortController();
    const running = runtime.runCommand(caller, "sleep 100", 120, abort.signal).catch((e) => e);
    expect((await runtime.spawn(null, { spawn: false }, named())).state).toBe("running");
    abort.abort();
    await running;
  });

  test("a caller that hangs up kills the command's group", async () => {
    const { runtime, caller, script, kills } = await workspace();
    script.run = (exec) => head(exec);
    const abort = new AbortController();
    const running = runtime.runCommand(caller, "sleep 100", 120, abort.signal);
    await vi.waitFor(() => expect(kills).toEqual([]));
    await new Promise((resolve) => setTimeout(resolve, 5));
    abort.abort();
    await refused(running, 499);
    expect(kills).toEqual([["-15"]]);
  });

  test("a caller that hangs up before the first line kills the group once the line comes", async () => {
    const { runtime, caller, script, kills } = await workspace();
    let started!: FakeExec;
    script.run = (exec) => (started = exec);
    const abort = new AbortController();
    const running = runtime.runCommand(caller, "sleep 100", 120, abort.signal);
    await vi.waitFor(() => expect(started).toBeDefined());
    abort.abort();
    head(started);
    await refused(running, 499);
    expect(kills).toEqual([["-15"]]);
  });

  describe("the deadline", () => {
    afterEach(() => vi.useRealTimers());

    test("at the timeout the group is killed, and the report that follows is answered as timed out", async () => {
      vi.useFakeTimers();
      const { runtime, caller, script, kills } = await workspace();
      let command!: FakeExec;
      script.run = (exec) => ((command = exec), head(exec));
      let result: CommandResult | undefined;
      void runtime.runCommand(caller, "sleep 100", 2, never).then((r) => (result = r));
      await vi.advanceTimersByTimeAsync(1_999);
      expect(kills).toEqual([]);
      await vi.advanceTimersByTimeAsync(1);
      expect(kills).toEqual([["-15"]]);
      report(command, 137, "partial");
      await vi.advanceTimersByTimeAsync(0);
      expect(result).toEqual({ exitCode: null, output: "partial", timedOut: true });
    });

    test("a first line that comes after the timeout gets its group killed, during the grace or after the answer", async () => {
      for (const late of [1_000, 6_000]) {
        vi.useFakeTimers();
        const { runtime, caller, script, kills } = await workspace();
        let command!: FakeExec;
        script.run = (exec) => (command = exec);
        let result: CommandResult | undefined;
        void runtime.runCommand(caller, "sleep 100", 1, never).then((r) => (result = r));
        await vi.advanceTimersByTimeAsync(late);
        head(command);
        await vi.advanceTimersByTimeAsync(6_000 - late);
        expect(result).toEqual({ exitCode: null, output: "", timedOut: true });
        expect(kills[0]).toEqual(late < 6_000 ? ["-15"] : ["-15", "7"]);
        await vi.advanceTimersByTimeAsync(5_000);
        expect(command.stopped).toBe("aborted");
        vi.useRealTimers();
      }
    });

    test("a first line that comes after a hang-up's grace still gets its group killed", async () => {
      vi.useFakeTimers();
      const { runtime, caller, script, kills } = await workspace();
      let command!: FakeExec;
      script.run = (exec) => (command = exec);
      const abort = new AbortController();
      const running = runtime.runCommand(caller, "sleep 100", 120, abort.signal).catch((e) => e);
      await vi.advanceTimersByTimeAsync(10);
      abort.abort();
      await vi.advanceTimersByTimeAsync(5_000);
      expect((await running).status).toBe(499);
      head(command);
      await vi.advanceTimersByTimeAsync(0);
      expect(kills).toEqual([["-15", "7"]]);
    });

    test("a first line that never comes stops being awaited after a second grace", async () => {
      vi.useFakeTimers();
      const { runtime, caller, script } = await workspace();
      let command!: FakeExec;
      script.run = (exec) => (command = exec);
      void runtime.runCommand(caller, "sleep 100", 1, never);
      await vi.advanceTimersByTimeAsync(6_000);
      expect(command.stopped).toBeUndefined();
      await vi.advanceTimersByTimeAsync(5_000);
      expect(command.stopped).toBe("aborted");
    });

    test("a stream that never ends with a wrapper that never reports is answered by its timeout plus 5 seconds", async () => {
      vi.useFakeTimers();
      const { runtime, caller, script, kills, commands } = await workspace();
      script.run = (exec) => head(exec);
      let result: CommandResult | undefined;
      void runtime.runCommand(caller, "kill -STOP $PPID; sleep 100", 1, never).then((r) => (result = r));
      await vi.advanceTimersByTimeAsync(5_999);
      expect(result).toBeUndefined();
      await vi.advanceTimersByTimeAsync(1);
      expect(result).toEqual({ exitCode: null, output: "", timedOut: true });
      expect(kills).toEqual([["-15"], ["7"]]);
      expect(commands()[0]!.stopped).toBe("aborted");
    });
  });
});

describe("reading and writing a file", () => {
  // A runtime with a root agent that has a workspace. Each file exec is
  // driven by script.run.
  async function workspace() {
    const s = await setup();
    const agent = await s.runtime.spawn(null, { workspace: true }, named());
    const script = { run: (exec: FakeExec) => exec.end() };
    s.docker.onExec = (exec) => script.run(exec);
    return { ...s, agent, caller: s.as(agent.id), script };
  }
  const never = new AbortController().signal;
  const bytes = Buffer.from(Array.from({ length: 256 }, (_, i) => i));

  test("a read runs the read script as agent in its home, with the path and the bound as arguments, never spliced in", async () => {
    const { docker, runtime, caller, script } = await workspace();
    script.run = (exec) => (exec.write("ok 0\n"), exec.end());
    const path = `notes/"$HOME" '; rm -rf ~'.md`;
    await runtime.readFile(caller, path, never);
    const [exec] = docker.execs;
    expect(exec!.container).toMatch(/^jen-workspace-[0-9a-f]{12}$/);
    expect(exec!.spec).toEqual({ user: "agent", workdir: "/home/agent", cmd: ["bash", "-c", READ_SCRIPT, "jen", path, String(MAX_FILE)] });
    expect(exec!.input).toBeUndefined();
    expect(READ_SCRIPT).not.toContain(path);
  });

  test("a write runs the write script with the path and the size as arguments, and sends the bytes as input", async () => {
    const { docker, runtime, caller, script } = await workspace();
    script.run = (exec) => (exec.write("ok\n"), exec.end());
    await runtime.writeFile(caller, "data/bytes.bin", bytes, never);
    const [exec] = docker.execs;
    expect(exec!.spec).toEqual({ user: "agent", workdir: "/home/agent", cmd: ["bash", "-c", WRITE_SCRIPT, "jen", "data/bytes.bin", "256"] });
    expect(exec!.input).toEqual(bytes);
  });

  test("a read answers with exactly the bytes reported, across chunks", async () => {
    const { runtime, caller, script } = await workspace();
    script.run = (exec) => {
      const stream = Buffer.concat([Buffer.from("ok 256\n"), bytes]);
      const cuts = [0, 3, 9, 100, stream.length];
      for (let i = 1; i < cuts.length; i++) setTimeout(() => exec.write(stream.subarray(cuts[i - 1], cuts[i])), 1);
      setTimeout(() => exec.end(), 5);
    };
    expect(await runtime.readFile(caller, "data/bytes.bin", never)).toEqual(bytes);
  });

  test("an empty file reads as no bytes", async () => {
    const { runtime, caller, script } = await workspace();
    script.run = (exec) => (exec.write("ok 0\n"), exec.end());
    expect(await runtime.readFile(caller, "empty", never)).toEqual(Buffer.alloc(0));
  });

  test("missing is 404, large 413, and error 400 with the workspace's message", async () => {
    const { runtime, caller, script } = await workspace();
    script.run = (exec) => (exec.write("missing\n"), exec.end());
    expect((await refused(runtime.readFile(caller, "notes/release.md", never), 404)).message).toBe("no file at notes/release.md");
    script.run = (exec) => (exec.write(`large ${17 * 2 ** 20}\n`), exec.end());
    expect((await refused(runtime.readFile(caller, "big.bin", never), 413)).message).toContain(String(17 * 2 ** 20));
    script.run = (exec) => (exec.write("error Is a directory\n"), exec.end());
    expect((await refused(runtime.readFile(caller, "/home/agent", never), 400)).message).toBe("Is a directory");
    script.run = (exec) => (exec.write("error Read-only file system\n"), exec.end());
    expect((await refused(runtime.writeFile(caller, "/etc/jen-probe", bytes, never), 400)).message).toBe("Read-only file system");
  });

  test("a write answers once its status is ok, and closes the stream", async () => {
    const { docker, runtime, caller, script } = await workspace();
    script.run = (exec) => exec.write("ok\n");
    await runtime.writeFile(caller, "a.txt", bytes, never);
    expect(docker.execs[0]!.stopped).toBe("aborted");
  });

  test("a status line that doesn't parse gets 502", async () => {
    for (const line of ["garbage\n", "ok\n", "ok -1\n", `ok ${MAX_FILE + 1}\n`, "large\n", "x".repeat(5000)]) {
      const { runtime, caller, script } = await workspace();
      script.run = (exec) => (exec.write(line), exec.end());
      await refused(runtime.readFile(caller, "a", never), 502);
    }
    for (const line of ["ok 3\n", "missing\n", "garbage\n"]) {
      const { runtime, caller, script } = await workspace();
      script.run = (exec) => (exec.write(line), exec.end());
      await refused(runtime.writeFile(caller, "a", bytes, never), 502);
    }
  });

  test("a status line that never ends is refused once it passes 4 KiB, without waiting for the stream", async () => {
    const { docker, runtime, caller, script } = await workspace();
    script.run = (exec) => exec.write("error " + "x".repeat(5000));
    await refused(runtime.readFile(caller, "a", never), 502);
    expect(docker.execs[0]!.stopped).toBe("aborted");
  });

  test("content longer than reported gets 502 at once, and closes the stream", async () => {
    const { docker, runtime, caller, script } = await workspace();
    script.run = (exec) => (exec.write("ok 3\nabc"), exec.write("d"));
    expect((await refused(runtime.readFile(caller, "a", never), 502)).message).toContain("more than");
    expect(docker.execs[0]!.stopped).toBe("aborted");
  });

  test("content shorter than reported gets 502 while the workspace runs", async () => {
    const { runtime, caller, script } = await workspace();
    script.run = (exec) => (exec.write("ok 10\nabc"), exec.end());
    expect((await refused(runtime.readFile(caller, "a", never), 502)).message).toContain("3 bytes of the 10-byte file");
  });

  test("the runtime reads no more than the file bound plus 64 KiB", async () => {
    const { docker, runtime, caller, script } = await workspace();
    const exec = vi.spyOn(docker, "exec");
    script.run = (e) => (e.write("ok 0\n"), e.end());
    await runtime.readFile(caller, "a", never);
    expect(exec.mock.calls[0]![2].bound).toBe(MAX_FILE + 64 * 1024);
    script.run = (e) => e.write(Buffer.alloc(MAX_FILE + 64 * 1024 + 1));
    await refused(runtime.readFile(caller, "a", never), 502);
  });

  test("a write over 16 MiB gets 413 and nothing runs", async () => {
    const { docker, runtime, caller } = await workspace();
    await refused(runtime.writeFile(caller, "big", Buffer.alloc(MAX_FILE + 1), never), 413);
    expect(docker.execs).toEqual([]);
  });

  test("a workspace that stops during the call gets 409, and one that isn't running gets 409", async () => {
    const { docker, runtime, caller, script, agent } = await workspace();
    script.run = () => {};
    const reading = runtime.readFile(caller, "a", never);
    const writing = runtime.writeFile(caller, "a", bytes, never);
    await vi.waitFor(() => expect(docker.execs).toHaveLength(2));
    docker.exit(`jen-workspace-${agent.id}`, { restart: true });
    docker.restarted(`jen-workspace-${agent.id}`);
    expect((await refused(reading, 409)).message).toBe("the workspace stopped during the read");
    expect((await refused(writing, 409)).message).toBe("the workspace stopped during the write");
    await docker.removeContainer(`jen-workspace-${agent.id}`);
    expect((await refused(runtime.readFile(caller, "a", never), 409)).message).toBe("the workspace isn't running");
  });

  test("an exec the engine refuses because the workspace is gone gets 409", async () => {
    const { docker, runtime, caller } = await workspace();
    vi.spyOn(docker, "exec").mockRejectedValue(new DockerError(409, "container is not running"));
    expect((await refused(runtime.writeFile(caller, "a", bytes, never), 409)).message).toBe("the workspace isn't running");
  });

  test("the owner gets 404 and an agent without workspace 403, and nothing runs", async () => {
    const { docker, runtime, as } = await workspace();
    const plain = await runtime.spawn(null, { spawn: true }, named());
    await refused(runtime.readFile(null, "a", never), 404);
    await refused(runtime.writeFile(null, "a", bytes, never), 404);
    await refused(runtime.readFile(as(plain.id), "a", never), 403);
    await refused(runtime.writeFile(as(plain.id), "a", bytes, never), 403);
    expect(docker.execs).toEqual([]);
  });

  test("a caller that hangs up gets 499, and the stream closes", async () => {
    const { docker, runtime, caller, script } = await workspace();
    script.run = () => {};
    const abort = new AbortController();
    const writing = runtime.writeFile(caller, "a", bytes, abort.signal);
    await vi.waitFor(() => expect(docker.execs).toHaveLength(1));
    abort.abort();
    await refused(writing, 499);
    expect(docker.execs[0]!.stopped).toBe("aborted");
  });

  describe("the deadline", () => {
    afterEach(() => vi.useRealTimers());

    test("a stream that never ends is answered 502 at 30 seconds, and closed", async () => {
      vi.useFakeTimers();
      const { docker, runtime, caller, script } = await workspace();
      script.run = (exec) => exec.write("ok 10\nabc");
      let error: RuntimeError | undefined;
      void runtime.readFile(caller, "a", never).catch((e) => (error = e));
      await vi.advanceTimersByTimeAsync(29_999);
      expect(error).toBeUndefined();
      await vi.advanceTimersByTimeAsync(1);
      expect(error).toMatchObject({ status: 502, message: "the workspace didn't finish the read within 30 seconds" });
      expect(docker.execs[0]!.stopped).toBe("aborted");
    });
  });
});

describe("only a running root with workspace has a page and a UI", () => {
  test("pageTarget gives a running root with workspace's address, and one 404 for anything else, starting nothing", async () => {
    const { docker, runtime, as } = await setup();
    const root = await runtime.spawn(null, { spawn: true, workspace: true }, named());
    expect(await runtime.pageTarget(root.id)).toEqual({ url: `http://jen-agent-${root.id}:8080`, token: tokenOf(docker, root.id) });

    const sub = await runtime.spawn(as(root.id), { spawn: false, workspace: true }, "sub");
    const bare = await runtime.spawn(null, { spawn: false }, named());
    const stopped = await runtime.spawn(null, { spawn: false, workspace: true }, named());
    await runtime.stop(null, stopped.id);
    const before = containers(docker);
    for (const id of [sub.id, bare.id, stopped.id, "0123456789ab", "owner", "runtime"]) {
      const error = (await runtime.pageTarget(id).catch((e) => e)) as RuntimeError;
      expect(error, id).toBeInstanceOf(RuntimeError);
      expect(error).toMatchObject({ status: 404, message: `no UI for agent ${id}` });
    }
    expect(containers(docker)).toBe(before);
    expect((await runtime.get(null, stopped.id)).state).toBe("stopped");
  });

  test("uiTarget needs a caller that reaches the agent, and refuses a sub-agent and a root without workspace with 403", async () => {
    const { docker, runtime, as } = await setup();
    const root = await runtime.spawn(null, { spawn: true, workspace: true }, named());
    const other = await runtime.spawn(null, { spawn: false, workspace: true }, named());
    const sub = await runtime.spawn(as(root.id), { spawn: false, workspace: true }, "sub");
    const bare = await runtime.spawn(null, { spawn: false }, named());
    expect(await runtime.uiTarget(null, root.id)).toEqual({ url: `http://jen-agent-${root.id}:8080`, token: tokenOf(docker, root.id) });
    await refused(runtime.uiTarget(as(other.id), root.id), 404);
    await refused(runtime.uiTarget(null, sub.id), 403);
    await refused(runtime.uiTarget(as(root.id), sub.id), 403);
    await refused(runtime.uiTarget(null, bare.id), 403);
    await runtime.stop(null, root.id);
    await refused(runtime.uiTarget(null, root.id), 409);
  });
});

describe("the egress proxy and each granted workspace's helper", () => {
  const ws = (id: string) => `jen-workspace-${id}`;
  const net = (id: string) => `jen-net-${id}`;
  const GRANTED = { spawn: true, workspace: true, internet: true };
  // Records each engine call that creates, starts or removes something, and
  // each exec, in order.
  function record(docker: FakeDocker) {
    const calls: string[] = [];
    for (const method of ["createVolume", "createContainer", "startContainer", "removeContainer", "removeVolume", "createNetwork"] as const) {
      const original = (docker[method] as (...args: any[]) => Promise<unknown>).bind(docker);
      vi.spyOn(docker, method).mockImplementation((async (...args: any[]) => {
        calls.push(`${method} ${args[0]}`);
        return original(...args);
      }) as any);
    }
    const original = docker.exec.bind(docker);
    vi.spyOn(docker, "exec").mockImplementation((container, spec, read) => {
      calls.push(`exec ${container} ${spec.cmd.join(" ")}`);
      return original(container, spec, read);
    });
    return calls;
  }
  const run = (runtime: Runtime, caller: ReturnType<Awaited<ReturnType<typeof setup>>["as"]>) => runtime.runCommand(caller, "true", 10, new AbortController().signal).catch((e) => e);

  test("a first start creates the proxy's network, volume and running container, on that network alone", async () => {
    const { docker } = await setup();
    expect(docker.networks.get("jen-out")).toMatchObject({ labels: { "jen.runtime": "jen" }, internal: false });
    expect(docker.volumes.get("jen-egress")!.labels).toEqual({ "jen.runtime": "jen" });
    const proxy = docker.find("jen-egress")!;
    expect(proxy.state).toBe("running");
    expect(proxy.networks).toEqual(["jen-out"]);
    expect(proxy.spec).toEqual({
      image: "jen-egress",
      env: [],
      labels: { "jen.runtime": "jen", "jen.egress": "" },
      volume: { name: "jen-egress", path: "/egress" },
      network: "jen-out",
      restart: "unless-stopped",
      confined: { user: "node", capAdd: [], memoryBytes: 512 * 2 ** 20, nanoCpus: 1e9, pids: 256 },
    });
  });

  test("a runtime started again finds the proxy and keeps it, and starts it if it's stopped", async () => {
    const { docker, self } = await setup();
    const first = docker.find("jen-egress")!.id;
    const again = () => new Runtime({ docker, name: "jen", image: "jen", workspaceImage: "jen-workspace", egressImage: "jen-egress", model, maxDepth: 3, maxAgents: 10, ready: async () => {} }).startup(self.id);
    await again();
    expect(docker.find("jen-egress")!.id).toBe(first);
    docker.find("jen-egress")!.state = "exited";
    await again();
    expect(docker.find("jen-egress")).toMatchObject({ id: first, state: "running" });
  });

  test("a proxy removed while the runtime runs is created again before a granted workspace", async () => {
    const { docker, runtime } = await setup();
    await docker.removeContainer("jen-egress");
    const calls = record(docker);
    const agent = await runtime.spawn(null, GRANTED, named());
    expect(calls.indexOf("createContainer jen-egress")).toBeGreaterThanOrEqual(0);
    expect(calls.indexOf("createContainer jen-egress")).toBeLessThan(calls.indexOf(`createContainer ${ws(agent.id)}`));
    expect(docker.find("jen-egress")!.state).toBe("running");
  });

  test("a granted start serves the agent's folder, runs the workspace naming only 8.8.8.8, then its helper, and waits for the route", async () => {
    const { docker, runtime } = await setup();
    const calls = record(docker);
    const { id } = await runtime.spawn(null, GRANTED, named());
    const steps = calls.filter((c) => !c.startsWith("createVolume") && !c.includes("jen-agent-"));
    expect(steps.map((c) => (c.startsWith("exec ") ? c.split(" ").slice(0, 3).join(" ") : c))).toEqual([
      "exec jen-egress sh",
      "exec jen-egress node",
      `createContainer ${ws(id)}`,
      `startContainer ${ws(id)}`,
      `removeContainer ${net(id)}`,
      `createContainer ${net(id)}`,
      `startContainer ${net(id)}`,
      `exec ${ws(id)} bash`,
    ]);
    expect(steps[0]).toBe(`exec jen-egress sh -c mkdir -p /egress/agents/${id} && echo ok`);
    expect(steps[7]).toContain("grep -q '^tun0[[:space:]]00000000' /proc/net/route");
    const socketCheck = docker.execs.find((e) => e.spec.cmd[0] === "node")!;
    expect(socketCheck.spec).toMatchObject({ user: "node" });
    expect(socketCheck.spec.cmd.at(-1)).toBe(`/egress/agents/${id}/proxy.sock`);
    expect(docker.execs.find((e) => e.container === ws(id))!.spec.user).toBe("agent");
    expect(docker.find(ws(id))!.spec).toMatchObject({ network: "none", dns: { servers: ["8.8.8.8"], search: ["."] }, sandbox: { user: "agent" } });
    expect(docker.find(net(id))!.spec).toEqual({
      image: "jen-egress",
      cmd: ["node", "/app/egress/helper.ts"],
      env: [],
      labels: { "jen.runtime": "jen", "jen.net": id },
      volume: { name: "jen-egress", path: "/run/jen-egress", subpath: `agents/${id}`, readOnly: true },
      network: `container:${ws(id)}`,
      devices: ["/dev/net/tun"],
      restart: "no",
      confined: { user: "root", capAdd: ["NET_ADMIN"], memoryBytes: 256 * 2 ** 20, nanoCpus: 5e8, pids: 64 },
    });
    expect(docker.find(net(id))!.state).toBe("running");
  });

  test("an offline workspace gets no helper, no resolver and nothing from the proxy", async () => {
    const { docker, runtime } = await setup();
    const { id } = await runtime.spawn(null, { spawn: true, workspace: true }, named());
    expect(docker.find(net(id))).toBeUndefined();
    expect(docker.find(ws(id))!.spec!.dns).toBeUndefined();
    expect(docker.execs).toEqual([]);
  });

  test("an agent with all three passes internet on, and its child's workspace gets a helper", async () => {
    const { docker, runtime, as } = await setup();
    const root = await runtime.spawn(null, GRANTED, named());
    const child = await runtime.spawn(as(root.id), { workspace: true, internet: true }, "sub");
    expect(child.grant).toEqual({ spawn: false, workspace: true, internet: true });
    expect(docker.find(net(child.id))!.state).toBe("running");
  });

  test.each([
    ["the proxy can't make the folder", (e: FakeExec) => e.spec.cmd.join(" ").includes("mkdir")],
    ["the proxy doesn't serve the socket", (e: FakeExec) => e.spec.cmd[0] === "node"],
    ["the route through tun0 never comes", (e: FakeExec) => e.spec.cmd.join(" ").includes("/proc/net/route")],
  ])("a start fails as any start does when %s, leaving the agent stopped and no helper or workspace", async (_, failing) => {
    const { docker, runtime } = await setup();
    docker.onExec = (e) => (failing(e) ? e.end() : docker.egressExec(e) || e.end());
    const error = await refused(runtime.spawn(null, GRANTED, named()), 500);
    expect(error.message).toMatch(/^spawning failed: /);
    expect([...docker.containers.values()].filter((c) => c.labels["jen.net"] !== undefined || c.labels["jen.workspace"] !== undefined)).toEqual([]);
  });

  test("a helper that can't be created fails the start, and the start removes what it made", async () => {
    const { docker, runtime } = await setup();
    const original = docker.createContainer.bind(docker);
    vi.spyOn(docker, "createContainer").mockImplementation(async (name, spec) => {
      if (name.startsWith("jen-net-")) throw new DockerError(500, "no /dev/net/tun");
      return original(name, spec);
    });
    const root = await runtime.spawn(null, { spawn: true, workspace: true }, named());
    await runtime.stop(null, root.id);
    const error = await refused(runtime.spawn(null, GRANTED, named()), 500);
    expect(error.message).toContain("no /dev/net/tun");
    expect([...docker.containers.values()].filter((c) => c.labels["jen.workspace"] !== undefined || c.labels["jen.net"] !== undefined)).toEqual([]);
  });

  test("stopping removes the agent, then the helper, then the workspace", async () => {
    const { docker, runtime } = await setup();
    const { id } = await runtime.spawn(null, GRANTED, named());
    const calls = record(docker);
    await runtime.stop(null, id);
    expect(calls.filter((c) => c.startsWith("removeContainer"))).toEqual([`removeContainer jen-agent-${id}`, `removeContainer ${net(id)}`, `removeContainer ${ws(id)}`]);
  });

  test("an agent whose process exits for good loses its helper, then its workspace", async () => {
    const { docker, runtime } = await setup();
    runtime.watch();
    const { id } = await runtime.spawn(null, GRANTED, named());
    const calls = record(docker);
    docker.exit(`jen-agent-${id}`, { restart: false });
    await vi.waitFor(() => expect(docker.find(ws(id))).toBeUndefined());
    expect(calls.filter((c) => c.startsWith("removeContainer"))).toEqual([`removeContainer ${net(id)}`, `removeContainer ${ws(id)}`]);
  });

  test("deleting removes the agent's folder in the proxy's volume before its record", async () => {
    const { docker, runtime } = await setup();
    const { id } = await runtime.spawn(null, GRANTED, named());
    const calls = record(docker);
    await runtime.delete(null, id);
    const rm = calls.indexOf(`exec jen-egress sh -c rm -rf /egress/agents/${id} && echo ok`);
    expect(rm).toBeGreaterThan(calls.indexOf(`removeContainer ${ws(id)}`));
    expect(rm).toBeLessThan(calls.indexOf(`removeVolume jen-agent-${id}`));
    expect(docker.execs.at(-1)!.spec.user).toBe("node");
  });

  test("deleting an offline agent asks nothing of the proxy", async () => {
    const { docker, runtime } = await setup();
    const { id } = await runtime.spawn(null, { workspace: true }, named());
    await runtime.delete(null, id);
    expect(docker.execs).toEqual([]);
  });

  test.each([
    ["missing", (docker: FakeDocker, id: string) => docker.removeContainer(net(id))],
    ["stopped", (docker: FakeDocker, id: string) => void (docker.find(net(id))!.state = "exited")],
    ["older than its workspace, which the engine restarted", (docker: FakeDocker, id: string) => docker.restarted(ws(id))],
  ])("a helper that's %s is recreated before a command or file call goes on", async (_, breakIt) => {
    const { docker, runtime, as } = await setup();
    const { id } = await runtime.spawn(null, GRANTED, named());
    const before = docker.find(net(id))?.id;
    await breakIt(docker, id);
    const calls = record(docker);
    await run(runtime, as(id));
    expect(calls.indexOf(`createContainer ${net(id)}`)).toBeGreaterThanOrEqual(0);
    expect(calls.indexOf(`createContainer ${net(id)}`)).toBeLessThan(calls.findIndex((c) => c.startsWith(`exec ${ws(id)} bash -c`) && !c.includes("/proc/net/route")));
    expect(docker.find(net(id))).toMatchObject({ state: "running" });
    expect(docker.find(net(id))!.id).not.toBe(before);
    // Whole again, so the next call leaves it.
    const now = docker.find(net(id))!.id;
    await runtime.readFile(as(id), "x", new AbortController().signal).catch(() => {});
    expect(docker.find(net(id))!.id).toBe(now);
  });

  test("a whole pair is left alone", async () => {
    const { docker, runtime, as } = await setup();
    const { id } = await runtime.spawn(null, GRANTED, named());
    const calls = record(docker);
    await run(runtime, as(id));
    expect(calls.some((c) => c.includes(net(id)))).toBe(false);
  });

  test("two calls that find the pair broken at once recreate the helper once", async () => {
    const { docker, runtime, as } = await setup();
    const { id } = await runtime.spawn(null, GRANTED, named());
    docker.restarted(ws(id));
    const calls = record(docker);
    await Promise.all([run(runtime, as(id)), runtime.readFile(as(id), "x", new AbortController().signal).catch(() => {})]);
    expect(calls.filter((c) => c === `createContainer ${net(id)}`)).toHaveLength(1);
  });

  test("a repair never follows a stop, and leaves no helper", async () => {
    const { docker, runtime, as } = await setup();
    const { id } = await runtime.spawn(null, GRANTED, named());
    await docker.removeContainer(net(id));
    const command = run(runtime, as(id));
    await runtime.stop(null, id);
    expect(await command).toMatchObject({ status: expect.any(Number) });
    expect(docker.find(net(id))).toBeUndefined();
    expect(docker.find(ws(id))).toBeUndefined();
  });

  test("a repair that fails removes the helper it made, and the call gets 502", async () => {
    const { docker, runtime, as } = await setup();
    const { id } = await runtime.spawn(null, GRANTED, named());
    docker.restarted(ws(id));
    docker.onExec = (e) => (e.spec.cmd.join(" ").includes("/proc/net/route") ? e.end() : docker.egressExec(e) || e.end());
    const error = (await run(runtime, as(id))) as RuntimeError;
    expect(error).toBeInstanceOf(RuntimeError);
    expect(error.status).toBe(502);
    expect(error.message).toMatch(/^the workspace's way out couldn't be restored: /);
    expect(docker.find(net(id))).toBeUndefined();
  });

  test("startup recreates a running granted workspace's missing helper, and removes helpers of agents that are gone", async () => {
    const { docker, runtime, self } = await setup();
    const { id } = await runtime.spawn(null, GRANTED, named());
    await docker.removeContainer(net(id));
    docker.add({ name: "jen-net-0123456789ab", labels: { "jen.runtime": "jen", "jen.net": "0123456789ab" } });
    await new Runtime({ docker, name: "jen", image: "jen", workspaceImage: "jen-workspace", egressImage: "jen-egress", model, maxDepth: 3, maxAgents: 10, ready: async () => {} }).startup(self.id);
    expect(docker.find(net(id))!.state).toBe("running");
    expect(docker.find("jen-net-0123456789ab")).toBeUndefined();
  });

  test("startup removes a helper whose agent stopped, and one whose workspace isn't running", async () => {
    const { docker, runtime, self } = await setup();
    const stopped = await runtime.spawn(null, GRANTED, named());
    const running = await runtime.spawn(null, GRANTED, named());
    docker.find(`jen-agent-${stopped.id}`)!.state = "exited";
    docker.find(ws(running.id))!.state = "exited";
    await new Runtime({ docker, name: "jen", image: "jen", workspaceImage: "jen-workspace", egressImage: "jen-egress", model, maxDepth: 3, maxAgents: 10, ready: async () => {} }).startup(self.id);
    expect(docker.find(net(stopped.id))).toBeUndefined();
    expect(docker.find(net(running.id))).toBeUndefined();
  });

  test("startup removes the folders of agents that don't exist, keeping granted agents' and leaving the record alone", async () => {
    const { docker, runtime, self } = await setup();
    const granted = await runtime.spawn(null, GRANTED, named());
    const stopped = await runtime.spawn(null, GRANTED, named());
    await runtime.stop(null, stopped.id);
    await runtime.spawn(null, { workspace: true }, named());
    docker.execs.length = 0;
    await new Runtime({ docker, name: "jen", image: "jen", workspaceImage: "jen-workspace", egressImage: "jen-egress", model, maxDepth: 3, maxAgents: 10, ready: async () => {} }).startup(self.id);
    const cleanup = docker.execs.find((e) => e.container === "jen-egress" && e.spec.cmd.join(" ").includes("rm -rf"))!;
    expect(cleanup.spec.user).toBe("node");
    expect(cleanup.spec.cmd.slice(0, 2)).toEqual(["sh", "-c"]);
    expect(cleanup.spec.cmd[2]).toMatch(/^cd \/egress\/agents && /);
    expect(cleanup.spec.cmd[2]).not.toContain("log");
    expect(cleanup.spec.cmd.slice(3).sort()).toEqual(["sh", granted.id, stopped.id].sort());
  });
  test.each([
    ["its network can't be made", (docker: FakeDocker) => vi.spyOn(docker, "createNetwork").mockRejectedValue(new Error("no address pool left"))],
    ["its execs fail", (docker: FakeDocker) => void (docker.onExec = (e) => e.end())],
  ])("a proxy that's broken at startup because %s costs offline agents nothing, and a granted start fails", async (_, breakIt) => {
    const { docker, runtime, self } = await setup();
    const offline = await runtime.spawn(null, { workspace: true }, named());
    await runtime.stop(null, offline.id);
    await docker.removeContainer("jen-egress");
    docker.networks.delete("jen-out");
    breakIt(docker);
    const again = new Runtime({ docker, name: "jen", image: "jen", workspaceImage: "jen-workspace", egressImage: "jen-egress", model, maxDepth: 3, maxAgents: 10, ready: async () => {} });
    await again.startup(self.id);
    await again.start(null, offline.id);
    await expect(again.spawn(null, GRANTED, named())).rejects.toThrow();
  });
});
