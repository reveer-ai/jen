import { afterEach, expect, test } from "vitest";
import { ApiError } from "./api.ts";
import { harness } from "./harness.ts";
import { deleteRoot, listRoots, newRoot, openRoot, send, stopRoot } from "./roots.ts";
import { ensureRuntime } from "./runtime.ts";
import { Refusal } from "./settings.ts";

let close: (() => Promise<void>) | undefined;
async function setup(options: Parameters<typeof harness>[0] = {}) {
  const h = await harness(options);
  close = () => h.api.close();
  return h;
}
afterEach(() => close?.());

test("jen new creates a running root with spawn, workspace and internet", async () => {
  const { ctx, api, out } = await setup();
  await newRoot(ctx, "home");
  expect([...api.agents.values()]).toEqual([{ id: expect.any(String), parent: null, name: "home", grant: { spawn: true, workspace: true, internet: true }, model: "openai/gpt-6-luna", state: "running" }]);
  expect(out).toEqual(["created @home. Message it with: jen @home <message>"]);
});

test("jen new --offline creates a running root with spawn and workspace, and not internet", async () => {
  const { ctx, api } = await setup();
  await newRoot(ctx, "vault", true);
  expect([...api.agents.values()]).toMatchObject([{ name: "vault", grant: { spawn: true, workspace: true, internet: false }, state: "running" }]);
});

test("a name in use, or a malformed one, is the runtime's refusal, and creates nothing", async () => {
  const { ctx, api } = await setup();
  await newRoot(ctx, "home");
  await expect(newRoot(ctx, "home")).rejects.toMatchObject({ status: 409, message: "a root agent is already named home" });
  await expect(newRoot(ctx, "Home")).rejects.toBeInstanceOf(ApiError);
  expect(api.agents.size).toBe(1);
});

test("jen list shows the roots by name with their state, and leaves out a root without a name", async () => {
  const { ctx, api, out } = await setup();
  await ensureRuntime(ctx);
  api.add({ name: "work", state: "stopped" });
  const home = api.add({ name: "home" });
  api.add({ parent: home.id, name: null });
  api.add({ id: "0123456789ab", name: null, state: "stopped" });
  await listRoots(ctx);
  expect(out).toEqual(["@home  running", "@work  stopped"]);
});

test("jen list with no roots says how to make one", async () => {
  const { ctx, out } = await setup();
  await listRoots(ctx);
  expect(out).toEqual(["no root agents yet. Create one with: jen new <name>"]);
});

test("jen stop @home stops home and its sub-agents, and leaves work and the runtime running", async () => {
  const { ctx, api, docker } = await setup();
  await ensureRuntime(ctx);
  const home = api.add({ name: "home" });
  const sub = api.add({ parent: home.id, name: null });
  const work = api.add({ name: "work" });
  await stopRoot(ctx, "home");
  expect([home, sub, work].map((a) => api.agents.get(a.id)!.state)).toEqual(["stopped", "stopped", "running"]);
  expect(docker.find("jen-runtime")!.state).toBe("running");
});

test("an unknown name suggests jen new, and sends nothing", async () => {
  const { ctx, api } = await setup();
  await ensureRuntime(ctx);
  const error = await send(ctx, "work", "hi", { interrupt: new AbortController().signal, columns: 80, write: () => {} }).catch((e) => e);
  expect(error).toBeInstanceOf(Refusal);
  expect(error.message).toBe("no root agent is named work. Create it with: jen new work");
  await expect(stopRoot(ctx, "work")).rejects.toThrow("jen new work");
  expect(api.messages).toEqual([]);
  expect(api.requests.filter((r) => r.startsWith("POST"))).toEqual([]);
});

test("jen delete @home, answered y, deletes home and its sub-agent, and leaves work", async () => {
  const { ctx, api, out, asked } = await setup({ answers: ["y"] });
  await ensureRuntime(ctx);
  const home = api.add({ name: "home" });
  api.add({ parent: home.id, name: null });
  const work = api.add({ name: "work" });
  expect(await deleteRoot(ctx, "home")).toBe(0);
  expect([...api.agents.keys()]).toEqual([work.id]);
  expect(asked.map((a) => a.question)).toEqual(["this deletes @home and everything under it, with their conversations and files, and can't be undone. Continue? [y/N] "]);
  expect(out).toEqual(["deleted @home and everything under it."]);
});

test.each([[""], ["n"], ["yes"]])("jen delete @home answered %j deletes nothing and exits 1", async (answer) => {
  const { ctx, api, out } = await setup({ answers: [answer] });
  await ensureRuntime(ctx);
  api.add({ name: "home" });
  expect(await deleteRoot(ctx, "home")).toBe(1);
  expect(api.agents.size).toBe(1);
  expect(out).toEqual(["nothing was deleted."]);
  expect(api.requests.filter((r) => r.startsWith("DELETE"))).toEqual([]);
});

test("jen delete without a terminal refuses, deleting nothing", async () => {
  const { ctx, api } = await setup({ interactive: false });
  await ensureRuntime(ctx);
  api.add({ name: "home" });
  await expect(deleteRoot(ctx, "home")).rejects.toThrow("jen delete asks before it deletes anything, so it needs a terminal.");
  expect(api.agents.size).toBe(1);
});

test("jen delete of an unknown root suggests jen new, without asking", async () => {
  const { ctx, api, asked } = await setup();
  await ensureRuntime(ctx);
  api.add({ name: "home" });
  await expect(deleteRoot(ctx, "work")).rejects.toThrow("no root agent is named work. Create it with: jen new work");
  expect(asked).toEqual([]);
  expect(api.agents.size).toBe(1);
});

test("jen @home open starts a stopped home, prints its page's URL with the owner token, and opens it", async () => {
  const { ctx, api, out } = await setup();
  await ensureRuntime(ctx);
  const home = api.add({ name: "home", state: "stopped" });
  const opened: string[] = [];
  await openRoot(ctx, "home", async (url) => (opened.push(url), true));
  const url = `http://127.0.0.1:${api.port}/agents/${home.id}/page#token=${api.token}`;
  expect(out).toEqual([url]);
  expect(opened).toEqual([url]);
  expect(api.agents.get(home.id)!.state).toBe("running");
});

test("with no browser to open, the URL is the result", async () => {
  const { ctx, api, out, err } = await setup();
  await ensureRuntime(ctx);
  api.add({ name: "home" });
  await openRoot(ctx, "home", async () => false);
  expect(out).toHaveLength(1);
  expect(err).toEqual(["open that URL in a browser to see the UI."]);
});

test("a message is sent to the root by name and its reply returned", async () => {
  const { ctx, api } = await setup();
  await ensureRuntime(ctx);
  const home = api.add({ name: "home" });
  api.onMessage = (id, text) => {
    api.save(id, [{ type: "message", role: "user", from: "owner", text }]);
    api.save(id, [{ type: "message", role: "assistant", text: "heron" }]);
  };
  let written = "";
  expect(await send(ctx, "home", "Reply with just the word heron.", { interrupt: new AbortController().signal, columns: 80, write: (t) => (written += t) })).toBe(0);
  expect(written).toBe("heron\n");
  expect(api.messages).toEqual([{ id: home.id, text: "Reply with just the word heron." }]);
});
