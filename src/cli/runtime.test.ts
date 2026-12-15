import { afterEach, describe, expect, test } from "vitest";
import { harness, SETTINGS } from "./harness.ts";
import { ensureRuntime, READY_MS, setConfig, showConfig, stopAll } from "./runtime.ts";
import { DockerError } from "./docker.ts";
import { IMAGE_KEYS, MissingImage, namesFrom, Refusal } from "./settings.ts";

let close: (() => Promise<void>) | undefined;
async function setup(options: Parameters<typeof harness>[0] = {}) {
  const h = await harness(options);
  close = () => h.api.close();
  return h;
}
afterEach(() => close?.());

const runtimeRuns = (docker: Awaited<ReturnType<typeof harness>>["docker"]) => docker.runs.filter((r) => r.args[0] === "-d");

describe("ensureRuntime", () => {
  test.each([
    ["jen-runtime", "runtime"],
    ["jen-agent", "agent"],
    ["jen-workspace", "workspace"],
    ["jen-egress", "egress"],
  ])("a missing %s is named with its docker build command, and nothing is started", async (image, target) => {
    const { docker, ctx } = await setup();
    docker.images.delete(image);
    const error = await ensureRuntime(ctx).catch((e) => e);
    expect(error).toBeInstanceOf(MissingImage);
    expect(error.message).toContain(`docker build --target ${target} -t ${image} .`);
    expect(docker.runs).toEqual([]);
  });

  test("starts the runtime published on 127.0.0.1 with the settings passed by name, and saves the port Docker chose", async () => {
    const { docker, ctx, api } = await setup();
    const client = await ensureRuntime(ctx);
    const [run] = runtimeRuns(docker);
    expect(run!.args).toEqual([
      "-d", "--name", "jen-runtime", "--label", "jen.runtime=jen", "-v", "/var/run/docker.sock:/var/run/docker.sock", "-p", "127.0.0.1::8080",
      "-e", "JEN_OWNER_TOKEN", "-e", "JEN_MODEL", "-e", "JEN_API_KEY", "-e", "JEN_BASE_URL", "-e", "JEN_RUNTIME_NAME", "-e", "JEN_AGENT_IMAGE", "-e", "JEN_WORKSPACE_IMAGE", "-e", "JEN_EGRESS_IMAGE",
      "jen-runtime",
    ]);
    expect(run!.options.secrets).toEqual({ JEN_OWNER_TOKEN: SETTINGS.ownerToken, JEN_API_KEY: SETTINGS.apiKey });
    expect(run!.options.env).toMatchObject({ JEN_MODEL: "openai/gpt-6-luna", JEN_BASE_URL: "https://api.test/v1", JEN_RUNTIME_NAME: "jen", JEN_AGENT_IMAGE: "jen-agent", JEN_WORKSPACE_IMAGE: "jen-workspace", JEN_EGRESS_IMAGE: "jen-egress" });
    expect(client.base).toBe(`http://127.0.0.1:${api.port}`);
    expect(docker.settings().port).toBe(api.port);
    expect(docker.find("jen-runtime")!.state).toBe("running");
  });

  test("the runtime is published again on the port it had", async () => {
    const { docker, ctx } = await setup();
    const first = await ensureRuntime(ctx);
    await docker.remove("jen-runtime");
    const second = await ensureRuntime(ctx);
    expect(second.base).toBe(first.base);
    expect(runtimeRuns(docker)[1]!.args).toContain(`127.0.0.1:${new URL(first.base).port}:8080`);
  });

  test("a saved port that's taken is retried once on a port Docker chooses, which is saved", async () => {
    const { docker, ctx, api } = await setup({ settings: { ...SETTINGS, port: 4321 } });
    docker.taken.add(4321);
    await ensureRuntime(ctx);
    expect(runtimeRuns(docker).map((r) => r.args[8])).toEqual(["127.0.0.1:4321:8080", "127.0.0.1::8080"]);
    expect(docker.settings().port).toBe(api.port);
  });

  test("a running runtime is reached with no container started", async () => {
    const { docker, ctx } = await setup();
    await ensureRuntime(ctx);
    const before = docker.runs.length;
    await ensureRuntime(ctx);
    expect(docker.runs.length).toBe(before);
  });

  test("a name conflict means another jen is starting it, and this one waits for it", async () => {
    const { docker, ctx, api } = await setup();
    docker.beforeRuntime = () => {
      // The other jen's runtime, published a moment later.
      const other = docker.add({ name: "jen-runtime", state: "created", env: [`JEN_OWNER_TOKEN=${SETTINGS.ownerToken}`] });
      setTimeout(async () => {
        api.token = SETTINGS.ownerToken;
        other.port = await api.listen();
        other.state = "running";
      }, 50);
      return { code: 125, stdout: "", stderr: 'docker: Error response from daemon: Conflict. The container name "/jen-runtime" is already in use by container "x".' };
    };
    const client = await ensureRuntime(ctx);
    expect(client.base).toBe(`http://127.0.0.1:${api.port}`);
    expect(docker.containers_.size).toBe(1);
  });

  test("a runtime that exits as it starts fails, showing its last lines", async () => {
    const { docker, ctx } = await setup();
    docker.onRuntime = async (container) => {
      container.state = "exited";
      docker.logs_.set("jen-runtime", "jen-runtime: JEN_API_KEY is not set");
      return undefined;
    };
    const error = await ensureRuntime(ctx).catch((e) => e);
    expect(error).toBeInstanceOf(Refusal);
    expect(error.message).toMatch(/exited as it started:\njen-runtime: JEN_API_KEY is not set/);
  });

  test("a runtime that never answers fails after the time a start may take", async () => {
    const { docker, ctx } = await setup();
    docker.onRuntime = async () => 1;
    let now = 0;
    ctx.now = () => (now += READY_MS / 4);
    await expect(ensureRuntime(ctx)).rejects.toThrow(/didn't answer within 15 seconds/);
  });

  test("with no settings and a terminal, it asks, saves them and starts", async () => {
    const { docker, ctx, asked } = await setup({ settings: null, answers: ["openai/gpt-6.2-sol", "https://z.test/v1", "sk-z-123456789"] });
    await ensureRuntime(ctx);
    expect(asked).toHaveLength(3);
    expect(docker.settings()).toMatchObject({ model: "openai/gpt-6.2-sol", apiKey: "sk-z-123456789", ownerToken: expect.stringMatching(/^[0-9a-f]{64}$/) });
    expect(docker.volumes_.get("jen-settings")!.labels).toEqual({ "jen.runtime": "jen", "jen.settings": "" });
  });

  test("settings saved without a base URL ask only for it, keeping the rest and the token", async () => {
    const { docker, ctx, asked } = await setup({ settings: { ...SETTINGS, baseURL: "" }, answers: ["", "https://b.test/v1", ""] });
    await ensureRuntime(ctx);
    expect(asked).toHaveLength(3);
    expect(docker.settings()).toMatchObject({ ...SETTINGS, baseURL: "https://b.test/v1" });
  });

  test("settings saved without a base URL and no terminal fail saying to run jen config set, and start nothing", async () => {
    const { docker, ctx } = await setup({ settings: { ...SETTINGS, baseURL: "" }, interactive: false });
    await expect(ensureRuntime(ctx)).rejects.toThrow(/no base URL\. Run jen config set to set it/);
    expect(runtimeRuns(docker)).toEqual([]);
  });

  test("with no settings and no terminal, it fails saying to run jen config set, and starts nothing", async () => {
    const { docker, ctx } = await setup({ settings: null, interactive: false });
    await expect(ensureRuntime(ctx)).rejects.toThrow(/Run jen config set to set the model/);
    expect(runtimeRuns(docker)).toEqual([]);
  });

  test("the runtime's name and images come from the environment, and the agent images are passed on", async () => {
    const env = { JEN_RUNTIME_NAME: "jt", JEN_RUNTIME_IMAGE: "r:t", JEN_AGENT_IMAGE: "a:t", JEN_WORKSPACE_IMAGE: "w:t" };
    const { docker, ctx } = await setup({ env });
    for (const image of ["r:t", "a:t", "w:t"]) docker.build(image);
    await ensureRuntime(ctx);
    const [run] = runtimeRuns(docker);
    expect(run!.args.slice(0, 5)).toEqual(["-d", "--name", "jt-runtime", "--label", "jen.runtime=jt"]);
    expect(run!.args.at(-1)).toBe("r:t");
    expect(run!.options.env).toMatchObject({ JEN_RUNTIME_NAME: "jt", JEN_AGENT_IMAGE: "a:t", JEN_WORKSPACE_IMAGE: "w:t" });
    expect(docker.settings("jt")).toBeDefined();
  });
});

describe("a new image", () => {
  test("a rebuilt agent image stops every running root through the runtime, and says so", async () => {
    const { docker, ctx, api, err } = await setup();
    await ensureRuntime(ctx);
    const home = api.add({ name: "home" });
    const work = api.add({ name: "work" });
    docker.add({ name: `jen-agent-${home.id}`, image: docker.images.get("jen-agent")!, labels: { "jen.runtime": "jen", "jen.agent": home.id } });
    docker.build("jen-agent");
    await ensureRuntime(ctx);
    expect(api.requests.filter((r) => r.includes("/stop")).sort()).toEqual([`POST /agents/${home.id}/stop`, `POST /agents/${work.id}/stop`].sort());
    expect(err).toEqual(["stopped 2 root agents and everything under them. Each starts again at its next message."]);
    // A second command finds nothing stale.
    api.requests.length = 0;
    docker.containers_.delete(docker.find(`jen-agent-${home.id}`)!.id);
    await ensureRuntime(ctx);
    expect(api.requests.filter((r) => r.includes("/stop"))).toEqual([]);
  });

  test("a rebuilt runtime image stops every root before the runtime is removed, then starts it on the new image", async () => {
    const { docker, ctx, api, err } = await setup();
    await ensureRuntime(ctx);
    const home = api.add({ name: "home" });
    const order: string[] = [];
    api.onMessage = () => {};
    const removed = docker.onRemove;
    docker.onRemove = async (c) => {
      order.push(`remove ${c.name}`);
      await removed(c);
    };
    const intercept = api.intercept;
    api.intercept = (method, path) => {
      if (path.endsWith("/stop")) order.push("stop");
      return intercept(method, path);
    };
    const id = docker.build("jen-runtime");
    await ensureRuntime(ctx);
    expect(order).toEqual(["stop", "remove jen-runtime"]);
    expect(docker.find("jen-runtime")!.image).toBe(id);
    expect(api.agents.get(home.id)!.state).toBe("stopped");
    expect(err).toEqual(["stopped 1 root agent and everything under it. Each starts again at its next message."]);
  });

  const unallowed = "the model openai/gpt-6-sol isn't one jen allows. Run jen config set to choose one of openai/gpt-6-luna, openai/gpt-6.1-terra, openai/gpt-6.2-sol.";
  const saveModel = (docker: Awaited<ReturnType<typeof harness>>["docker"], model: string) => {
    const files = docker.volumes_.get("jen-settings")!.files;
    files.set("settings.json", JSON.stringify({ ...JSON.parse(files.get("settings.json")!), model }));
  };

  test("a saved model jen doesn't allow is refused, naming the allowed models, and no runtime is started", async () => {
    const { docker, ctx } = await setup({ settings: { ...SETTINGS, model: "openai/gpt-6-sol" } });
    const error = await ensureRuntime(ctx).catch((e) => e);
    expect(error).toBeInstanceOf(Refusal);
    expect(error.message).toBe(unallowed);
    expect(runtimeRuns(docker)).toEqual([]);
    expect(docker.find("jen-runtime")).toBeUndefined();
  });

  test("an upgrade with a saved model jen doesn't allow is refused before it stops a root, leaving the old runtime running", async () => {
    const { docker, ctx, api } = await setup();
    await ensureRuntime(ctx);
    const home = api.add({ name: "home" });
    const old = docker.find("jen-runtime")!;
    saveModel(docker, "openai/gpt-6-sol");
    docker.build("jen-runtime");
    const error = await ensureRuntime(ctx).catch((e) => e);
    expect(error.message).toBe(unallowed);
    expect(api.agents.get(home.id)!.state).toBe("running");
    expect(api.requests.filter((r) => r.endsWith("/stop"))).toEqual([]);
    expect(docker.find("jen-runtime")).toBe(old);
    expect(old.state).toBe("running");
  });

  test("a runtime already running on its image is used, whatever model was saved since", async () => {
    const { docker, ctx } = await setup();
    await ensureRuntime(ctx);
    saveModel(docker, "openai/gpt-6-sol");
    await expect(ensureRuntime(ctx)).resolves.toBeDefined();
  });

  test("a new runtime image with no root running replaces the runtime, saying nothing", async () => {
    const { docker, ctx, api, err } = await setup();
    await ensureRuntime(ctx);
    api.add({ name: "home", state: "stopped" });
    const id = docker.build("jen-runtime");
    await ensureRuntime(ctx);
    expect(docker.find("jen-runtime")!.image).toBe(id);
    expect(err).toEqual([]);
  });

  test("agents on an old image without a runtime are stopped through one started first", async () => {
    const { docker, ctx, api } = await setup();
    const home = api.add({ name: "home" });
    docker.add({ name: `jen-agent-${home.id}`, image: "sha256:old", labels: { "jen.runtime": "jen", "jen.agent": home.id } });
    await ensureRuntime(ctx);
    expect(api.agents.get(home.id)!.state).toBe("stopped");
    expect(runtimeRuns(docker)).toHaveLength(1);
  });

  test("a stale workspace counts as well", async () => {
    const { docker, ctx, api, err } = await setup();
    const home = api.add({ name: "home" });
    docker.add({ name: `jen-workspace-${home.id}`, image: "sha256:old", labels: { "jen.runtime": "jen", "jen.workspace": home.id } });
    await ensureRuntime(ctx);
    expect(api.agents.get(home.id)!.state).toBe("stopped");
    expect(err).toEqual(["stopped 1 root agent and everything under it. Each starts again at its next message."]);
  });

  // The proxy, as the runtime starts it.
  const proxy = (docker: Awaited<ReturnType<typeof harness>>["docker"], image: string) =>
    docker.add({ name: "jen-egress", image, labels: { "jen.runtime": "jen", "jen.egress": "" } });

  test("a proxy on a rebuilt image is removed once the roots are stopped, so the next command stops nothing", async () => {
    const { docker, ctx, api, err } = await setup();
    await ensureRuntime(ctx);
    const home = api.add({ name: "home" });
    const old = proxy(docker, docker.images.get("jen-egress")!);
    const order: string[] = [];
    docker.onRemove = async (c) => void order.push(`remove ${c.name}`);
    const intercept = api.intercept;
    api.intercept = (method, path) => {
      if (path.endsWith("/stop")) order.push("stop");
      return intercept(method, path);
    };
    docker.build("jen-egress");
    await ensureRuntime(ctx);
    expect(order).toEqual(["stop", "remove jen-egress"]);
    expect(docker.find(old.id)).toBeUndefined();
    expect(api.agents.get(home.id)!.state).toBe("stopped");
    expect(err).toEqual(["stopped 1 root agent and everything under it. Each starts again at its next message."]);
    err.length = 0;
    api.requests.length = 0;
    await ensureRuntime(ctx);
    expect(api.requests.filter((r) => r.endsWith("/stop"))).toEqual([]);
    expect(err).toEqual([]);
  });

  test("a proxy on its current image is left running", async () => {
    const { docker, ctx, api } = await setup();
    await ensureRuntime(ctx);
    const home = api.add({ name: "home" });
    const current = proxy(docker, docker.images.get("jen-egress")!);
    await ensureRuntime(ctx);
    expect(docker.find(current.id)!.state).toBe("running");
    expect(api.agents.get(home.id)!.state).toBe("running");
  });
});

describe("an installed jen's images", () => {
  const V = "0.1.0";
  const image = (target: string, version = V) => `ghcr.io/reveer-ai/jen-${target}:${version}`;

  test("missing ones are pulled from the registry, saying so, before the runtime starts on them", async () => {
    const { docker, ctx, err } = await setup({ version: V });
    await ensureRuntime(ctx);
    expect(err).toEqual(["pulling images: runtime, agent, workspace, egress..."]);
    expect(docker.calls.indexOf("pull")).toBeLessThan(docker.calls.indexOf("run"));
    const [run] = runtimeRuns(docker);
    expect(run!.args.at(-1)).toBe(image("runtime"));
    expect(run!.options.env).toMatchObject({ JEN_AGENT_IMAGE: image("agent"), JEN_WORKSPACE_IMAGE: image("workspace"), JEN_EGRESS_IMAGE: image("egress") });
    // Once pulled, they're used as they are.
    err.length = 0;
    await ensureRuntime(ctx);
    expect(err).toEqual([]);
  });

  test("only the missing ones are pulled, named under one line", async () => {
    const { docker, ctx, err } = await setup({ version: V });
    docker.images.set(image("agent"), "sha256:agent");
    await ensureRuntime(ctx);
    expect(err).toEqual(["pulling images: runtime, workspace, egress..."]);
  });

  test("a missing image that isn't pulled fails before any pull", async () => {
    const { docker, ctx } = await setup({ version: V, env: { JEN_WORKSPACE_IMAGE: "w:t" } });
    const error = await ensureRuntime(ctx).catch((e) => e);
    expect(error).toBeInstanceOf(MissingImage);
    expect(docker.calls).not.toContain("pull");
  });

  test("a pull that fails stops the command with Docker's reason, having started nothing", async () => {
    const { docker, ctx } = await setup({ version: V });
    docker.registry.delete(image("agent"));
    const error = await ensureRuntime(ctx).catch((e) => e);
    expect(error).toBeInstanceOf(DockerError);
    expect(error.message).toBe(`docker pull failed: Error response from daemon: manifest unknown: ${image("agent")}`);
    expect(docker.runs).toEqual([]);
    expect(docker.containers_.size).toBe(0);
  });

  test("an image the environment names is never pulled, and a missing one is named with its docker build command", async () => {
    const { docker, ctx } = await setup({ version: V, env: { JEN_WORKSPACE_IMAGE: "w:t" } });
    docker.registry.add("w:t");
    const error = await ensureRuntime(ctx).catch((e) => e);
    expect(error).toBeInstanceOf(MissingImage);
    expect(error.message).toContain("docker build --target workspace -t w:t .");
    expect(docker.images.has("w:t")).toBe(false);
  });

  test("jen config set pulls the runtime's image it keeps the settings with", async () => {
    const { docker, ctx, err } = await setup({ version: V, answers: ["", "", ""] });
    await setConfig(ctx);
    expect(err[0]).toBe("pulling images: runtime...");
    expect(docker.images.has(image("runtime"))).toBe(true);
  });

  test("jen config set fails with Docker's reason when that pull fails", async () => {
    const { docker, ctx } = await setup({ version: V, answers: ["", "", ""] });
    docker.registry.clear();
    await expect(setConfig(ctx)).rejects.toThrow(`docker pull failed: Error response from daemon: manifest unknown: ${image("runtime")}`);
  });

  test("an upgrade stops every agent onto the new version, then removes the other versions' images, and nothing else", async () => {
    const old = await setup({ version: "0.0.9" });
    await ensureRuntime(old.ctx);
    const home = old.api.add({ name: "home" });
    old.docker.add({ name: `jen-agent-${home.id}`, image: old.docker.images.get(image("agent", "0.0.9"))!, labels: { "jen.runtime": "jen", "jen.agent": home.id } });
    // The agent's container goes as the runtime stops it.
    old.api.intercept = (method, path) => {
      const c = path.endsWith("/stop") ? old.docker.find(`jen-agent-${path.split("/")[2]}`) : undefined;
      if (c) old.docker.containers_.delete(c.id);
      return undefined;
    };
    old.docker.images.set("ghcr.io/reveer-ai/jen-other:0.0.9", "sha256:other");
    old.docker.images.set("postgres", "sha256:pg");
    // 0.1.0, installed over it, on the same engine.
    const ctx = { ...old.ctx, names: namesFrom({}, V) };
    for (const key of IMAGE_KEYS) old.docker.registry.add(ctx.names[key]);
    await ensureRuntime(ctx);
    expect(old.api.agents.get(home.id)!.state).toBe("stopped");
    expect(old.docker.find("jen-runtime")!.image).toBe(old.docker.images.get(image("runtime")));
    expect([...old.docker.images.keys()].sort()).toEqual([image("agent"), "ghcr.io/reveer-ai/jen-other:0.0.9", image("runtime"), image("workspace"), image("egress"), "postgres"].sort());
  });

  test("an upgrade with nothing running removes the other versions' images once it pulls its own", async () => {
    const { docker, ctx } = await setup({ version: V });
    docker.images.set(image("agent", "0.0.9"), "sha256:old-agent");
    docker.images.set(image("workspace", "0.0.9"), "sha256:old-workspace");
    await ensureRuntime(ctx);
    expect([...docker.images.keys()].sort()).toEqual([image("agent"), image("egress"), image("runtime"), image("workspace")]);
  });

  test("an old version's image a container still uses is passed over", async () => {
    const { docker, ctx } = await setup({ version: V });
    docker.images.set(image("agent", "0.0.9"), "sha256:old");
    docker.add({ name: "someone", image: "sha256:old" });
    await ensureRuntime(ctx);
    expect(docker.images.has(image("agent", "0.0.9"))).toBe(true);
    expect(docker.find("jen-runtime")!.state).toBe("running");
  });

  test("a checkout, or an installed jen whose images the environment names, removes no registry image", async () => {
    for (const options of [{}, { version: V, env: { JEN_RUNTIME_IMAGE: "r:t", JEN_AGENT_IMAGE: "a:t", JEN_WORKSPACE_IMAGE: "w:t", JEN_EGRESS_IMAGE: "e:t" } }]) {
      const { docker, ctx } = await setup(options);
      for (const name of ["r:t", "a:t", "w:t", "e:t"]) docker.build(name);
      docker.images.set(image("agent", "0.0.9"), "sha256:old");
      docker.build("jen-agent");
      await ensureRuntime(ctx);
      expect(docker.images.has(image("agent", "0.0.9"))).toBe(true);
      await close?.();
    }
  });
});

describe("jen config", () => {
  test("still shows a saved model jen doesn't allow", async () => {
    const { ctx, out } = await setup({ settings: { ...SETTINGS, model: "openai/gpt-6-sol" }, interactive: false });
    await showConfig(ctx);
    expect(out[0]).toBe("model      openai/gpt-6-sol");
  });

  test("shows the model, the base URL, the key's last four characters and no more, and the version, asking nothing", async () => {
    const { docker, ctx, out, asked } = await setup({ interactive: false, version: "0.3.0" });
    await showConfig(ctx);
    expect(out).toEqual(["model      openai/gpt-6-luna", "base URL   https://api.test/v1", "model key  …6789", "version    0.3.0"]);
    expect(out.join("\n")).not.toContain(SETTINGS.apiKey.slice(0, -4));
    expect(asked).toEqual([]);
    expect(runtimeRuns(docker)).toEqual([]);
  });

  test("from a checkout, the version says so", async () => {
    const { ctx, out } = await setup();
    await showConfig(ctx);
    expect(out.at(-1)).toBe("version    from a checkout");
  });

  test("with no settings, it says how to set them, asking nothing and pulling nothing, even offline", async () => {
    const { docker, ctx, out, err, asked } = await setup({ settings: null, version: "0.3.0" });
    docker.registry.clear();
    await showConfig(ctx);
    expect(out).toEqual(["jen has no settings yet. Set them with: jen config set"]);
    expect([err, asked]).toEqual([[], []]);
    expect(docker.calls).not.toContain("pull");
  });
});

describe("jen config set", () => {
  test("first settings are saved in a labelled volume with an owner token", async () => {
    const { docker, ctx, err } = await setup({ settings: null, answers: ["openai/gpt-6.1-terra", "https://y.test/v1", "sk-y-123456789"] });
    await setConfig(ctx);
    // A blank line between the answers and what follows.
    expect(err).toEqual([""]);
    expect(docker.volumes_.get("jen-settings")!.labels).toEqual({ "jen.runtime": "jen", "jen.settings": "" });
    expect(docker.settings()).toEqual({ model: "openai/gpt-6.1-terra", baseURL: "https://y.test/v1", apiKey: "sk-y-123456789", ownerToken: expect.stringMatching(/^[0-9a-f]{64}$/) });
    expect(runtimeRuns(docker)).toEqual([]);
  });

  test("an empty key keeps the key and the token", async () => {
    const { docker, ctx } = await setup({ answers: ["openai/gpt-6.2-sol", "", ""] });
    await setConfig(ctx);
    expect(docker.settings()).toEqual({ ...SETTINGS, model: "openai/gpt-6.2-sol" });
  });

  test("without a terminal it fails, and the settings are unchanged", async () => {
    const { docker, ctx } = await setup({ interactive: false });
    await expect(setConfig(ctx)).rejects.toThrow(/needs a terminal/);
    expect(docker.settings()).toEqual(SETTINGS);
    expect(docker.runs).toEqual([]);
  });

  test("without the runtime's image it fails naming it", async () => {
    const { docker, ctx } = await setup({ answers: ["", "", ""] });
    docker.images.delete("jen-runtime");
    await expect(setConfig(ctx)).rejects.toThrow("docker build --target runtime -t jen-runtime .");
  });

  test("a running runtime is replaced with one that has the new settings, and no agent is stopped", async () => {
    const { docker, ctx, api } = await setup({ answers: ["openai/gpt-6.2-sol", "", ""] });
    await ensureRuntime(ctx);
    const home = api.add({ name: "home" });
    const before = docker.find("jen-runtime")!.id;
    await setConfig(ctx);
    const after = docker.find("jen-runtime")!;
    expect(after.id).not.toBe(before);
    expect(after.env).toContain("JEN_MODEL=openai/gpt-6.2-sol");
    expect(api.requests.filter((r) => r.includes("/stop"))).toEqual([]);
    expect(api.agents.get(home.id)!.state).toBe("running");
  });
});

describe("jen stop all", () => {
  test("with nothing running, it says so", async () => {
    const { docker, ctx, out } = await setup();
    await stopAll(ctx);
    expect(out).toEqual(["nothing of jen's is running."]);
    expect(docker.runs).toEqual([]);
  });

  test("stops every root through the runtime, then removes it, keeping every volume", async () => {
    const { docker, ctx, api, out } = await setup();
    await ensureRuntime(ctx);
    api.add({ name: "home" });
    api.add({ name: "work", state: "stopped" });
    docker.volumes_.set("jen-agent-x", { labels: { "jen.runtime": "jen", "jen.agent": "x" }, files: new Map() });
    await stopAll(ctx);
    expect([...api.agents.values()].map((a) => a.state)).toEqual(["stopped", "stopped"]);
    // The stopped root too, since a reader may run under it.
    expect(api.requests.filter((r) => r.includes("/stop"))).toHaveLength(2);
    expect(docker.find("jen-runtime")).toBeUndefined();
    expect([...docker.volumes_.keys()].sort()).toEqual(["jen-agent-x", "jen-settings"]);
    expect(out.at(-1)).toBe("stopped 1 root agent and everything under it, and the runtime. Their conversations and files are kept.");
  });

  test("more than one root stopped is counted as them", async () => {
    const { ctx, api, out } = await setup();
    await ensureRuntime(ctx);
    api.add({ name: "home" });
    api.add({ name: "work" });
    await stopAll(ctx);
    expect(out.at(-1)).toBe("stopped 2 root agents and everything under them, and the runtime. Their conversations and files are kept.");
  });

  test("a root on an old image is stopped through the runtime as it is, pulling and starting nothing", async () => {
    const old = await setup({ version: "0.0.9" });
    await ensureRuntime(old.ctx);
    const home = old.api.add({ name: "home" });
    // 0.1.0, installed over it, whose images aren't pulled yet.
    const ctx = { ...old.ctx, names: namesFrom({}, "0.1.0") };
    for (const key of IMAGE_KEYS) old.docker.registry.add(ctx.names[key]);
    old.docker.calls.length = 0;
    await stopAll(ctx);
    expect(old.api.agents.get(home.id)!.state).toBe("stopped");
    expect(old.docker.calls).not.toContain("pull");
    expect(runtimeRuns(old.docker)).toHaveLength(1);
    expect(old.docker.find("jen-runtime")).toBeUndefined();
  });

  test("an earlier version's images are removed once the runtime on them is stopped, even with the new ones already pulled", async () => {
    const old = await setup({ version: "0.0.9" });
    await ensureRuntime(old.ctx);
    old.api.add({ name: "home" });
    const ctx = { ...old.ctx, names: namesFrom({}, "0.1.0") };
    for (const key of IMAGE_KEYS) old.docker.registry.add(ctx.names[key]);
    for (const key of IMAGE_KEYS) await old.docker.pull(ctx.names[key]);
    await stopAll(ctx);
    expect([...old.docker.images.keys()].filter((i) => i.endsWith(":0.0.9"))).toEqual([]);
  });

  test("with no root running, it says it stopped the runtime", async () => {
    const { ctx, api, out } = await setup();
    await ensureRuntime(ctx);
    api.add({ name: "home", state: "stopped" });
    await stopAll(ctx);
    expect(out).toEqual(["stopped the runtime. Every conversation and file is kept."]);
  });

  test("agents running without a runtime are stopped through one started for it", async () => {
    const { docker, ctx, api } = await setup();
    const home = api.add({ name: "home" });
    docker.add({ name: `jen-agent-${home.id}`, image: docker.images.get("jen-agent")!, labels: { "jen.runtime": "jen", "jen.agent": home.id } });
    await stopAll(ctx);
    expect(runtimeRuns(docker)).toHaveLength(1);
    expect(api.agents.get(home.id)!.state).toBe("stopped");
    expect(docker.find("jen-runtime")).toBeUndefined();
  });

  const proxy = (docker: Awaited<ReturnType<typeof harness>>["docker"]) =>
    docker.add({ name: "jen-egress", image: docker.images.get("jen-egress")!, labels: { "jen.runtime": "jen", "jen.egress": "" }, volumes: ["jen-egress"] });

  test("the proxy is removed after the runtime, keeping its volume", async () => {
    const { docker, ctx, api, out } = await setup();
    await ensureRuntime(ctx);
    api.add({ name: "home" });
    proxy(docker);
    docker.volumes_.set("jen-egress", { labels: { "jen.runtime": "jen" }, files: new Map() });
    const order: string[] = [];
    docker.onRemove = async (c) => void order.push(c.name);
    await stopAll(ctx);
    expect(order).toEqual(["jen-runtime", "jen-egress"]);
    expect(docker.volumes_.has("jen-egress")).toBe(true);
    expect(out).toEqual(["stopped 1 root agent and everything under it, and the runtime. Their conversations and files are kept."]);
  });

  test("a proxy left running without its runtime is removed, and jen says it stopped it", async () => {
    const { docker, ctx, out } = await setup();
    proxy(docker);
    await stopAll(ctx);
    expect(docker.find("jen-egress")).toBeUndefined();
    expect(docker.runs).toEqual([]);
    expect(out).toEqual(["stopped jen's egress proxy."]);
  });

  test("a proxy that exited is removed, and jen says nothing of jen's was running", async () => {
    const { docker, ctx, out } = await setup();
    proxy(docker).state = "exited";
    await stopAll(ctx);
    expect(docker.find("jen-egress")).toBeUndefined();
    expect(out).toEqual(["nothing of jen's is running."]);
  });
});
