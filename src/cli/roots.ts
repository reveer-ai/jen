// The commands that act on root agents by name: new, list, stop @<name>,
// delete @<name>, @<name> open and @<name> <message>, and the full-screen
// view of jen and jen @<name>. Each starts the runtime
// first if it isn't running. A root is found by its name in the owner's list
// of agents.

import type { Agent, Api } from "./api.ts";
import { openURL } from "./browser.ts";
import { follow } from "./follow.ts";
import { ensureRuntime, type Context } from "./runtime.ts";
import { Refusal } from "./settings.ts";
import { openScreen, type ScreenView } from "./screen.ts";
import { leaving, openView, type Terminal as Screen, type View } from "./view.ts";
import { Watcher } from "./watch.ts";

export type Root = Agent & { name: string };

// The roots among agents. A root without a name, which only a runtime from
// before roots had names can hold, is left out: jen can't address it.
export const roots = (agents: Agent[]): Root[] => agents.filter((a): a is Root => a.parent === null && a.name !== null);

// The root named name, or a refusal suggesting jen new.
export async function findRoot(api: Api, name: string): Promise<Root> {
  const root = roots(await api.list()).find((a) => a.name === name);
  if (!root) throw new Refusal(`no root agent is named ${name}. Create it with: jen new ${name}`);
  return root;
}

// A new root can delegate, work in its workspace and publish a UI, and its
// commands reach the internet unless it's offline.
export async function newRoot(ctx: Context, name: string, offline = false): Promise<void> {
  const api = await ensureRuntime(ctx);
  await api.spawn(name, offline ? { spawn: true, workspace: true } : { spawn: true, workspace: true, internet: true });
  ctx.print(`created @${name}. Message it with: jen @${name} <message>`);
}

// The roots by name, with whether each is running.
export async function listRoots(ctx: Context): Promise<void> {
  const api = await ensureRuntime(ctx);
  const found = roots(await api.list()).sort((a, b) => a.name.localeCompare(b.name));
  if (found.length === 0) return ctx.print("no root agents yet. Create one with: jen new <name>");
  const width = Math.max(...found.map((r) => r.name.length + 1));
  for (const r of found) ctx.print(`${`@${r.name}`.padEnd(width)}  ${r.state}`);
}

// Stops the root and everything under it, keeping their state, and leaves
// the runtime running.
export async function stopRoot(ctx: Context, name: string): Promise<void> {
  const api = await ensureRuntime(ctx);
  const root = await findRoot(api, name);
  await api.stop(root.id);
  ctx.print(`stopped @${name} and everything under it. Its conversation and files are kept.`);
}

// Deletes the root and everything under it, with their conversations and
// files, once the user confirms. The exit code: 0 once deleted, 1 when the
// user declined.
export async function deleteRoot(ctx: Context, name: string): Promise<number> {
  const api = await ensureRuntime(ctx);
  const root = await findRoot(api, name);
  if (!ctx.terminal.interactive) throw new Refusal("jen delete asks before it deletes anything, so it needs a terminal.");
  const answer = (await ctx.terminal.ask(`this deletes @${name} and everything under it, with their conversations and files, and can't be undone. Continue? [y/N] `)).trim();
  // A blank line between the answer and what follows.
  ctx.say("");
  if (answer !== "y") {
    ctx.print("nothing was deleted.");
    return 1;
  }
  await api.delete(root.id);
  ctx.print(`deleted @${name} and everything under it.`);
  return 0;
}

// Prints the URL of the root's page, with the owner token in its fragment,
// and opens it where the system can. The page starts nothing, so a stopped
// root is started first.
export async function openRoot(ctx: Context, name: string, open: (url: string) => Promise<boolean> = openURL): Promise<void> {
  const api = await ensureRuntime(ctx);
  const root = await findRoot(api, name);
  if (root.state === "stopped") await api.start(root.id);
  const url = `${api.base}/agents/${root.id}/page#token=${api.token}`;
  ctx.print(url);
  if (!(await open(url))) ctx.say("open that URL in a browser to see the UI.");
}

// Sends the message and follows the root's work until its reply. With stderr
// a terminal, the live view of the root shows its work in place of progress
// lines, and q, Esc and Ctrl-C leave it as Ctrl-C does; it's cleared before
// anything follow writes.
export async function send(
  ctx: Context,
  name: string,
  text: string,
  { interrupt, columns, write, screen }: { interrupt: AbortSignal; columns: number; write: (text: string) => void; screen?: Screen },
): Promise<number> {
  const api = await ensureRuntime(ctx);
  const root = await findRoot(api, name);
  const options = { api, root, message: text, say: ctx.say, write, columns, interrupt, sleep: ctx.sleep, now: ctx.now };
  if (!screen) return follow(options);
  const left = new AbortController();
  let view: View | undefined;
  const watcher = new Watcher({ api, root: root.id, onChange: () => view?.changed() });
  try {
    await watcher.start();
    view = openView({ terminal: screen, tree: watcher, now: ctx.now, onLeave: () => left.abort() });
    const cleared = <T extends unknown[]>(f: (...args: T) => void) => (...args: T) => (view!.close(), f(...args));
    return await follow({ ...options, say: cleared(ctx.say), write: cleared(write), progress: () => {}, interrupt: AbortSignal.any([interrupt, left.signal]) });
  } finally {
    watcher.close();
    view?.close();
  }
}

// jen and jen @<name>: the full-screen view of every root, on the overview
// or that root's page, with a line for messages to them, until the user
// leaves. The exit code is 0.
export async function watchRoots(ctx: Context, name: string | undefined, screen: Screen & { keys: NonNullable<Screen["keys"]> }): Promise<number> {
  const api = await ensureRuntime(ctx);
  const root = name === undefined ? undefined : await findRoot(api, name);
  if (!root && roots(await api.list()).length === 0) {
    ctx.say("no root agents yet. Create one with: jen new <name>");
    return 0;
  }
  let view: ScreenView | undefined;
  const watcher = new Watcher({ api, threads: true, onChange: () => view?.changed() });
  try {
    await watcher.start();
    await new Promise<void>((resolve) => {
      view = openScreen({
        terminal: screen,
        tree: watcher,
        now: ctx.now,
        root: root?.id,
        send: (id, text) => api.post(id, text),
        onLeave: () => {
          view!.close(leaving(watcher.roots()));
          resolve();
        },
      });
    });
    return 0;
  } finally {
    watcher.close();
    view?.close();
  }
}
