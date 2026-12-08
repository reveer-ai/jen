// jen update: takes a jen installed with npm install -g to the release npm's
// latest tag names, and leaves what was running running on it. A jen older
// than that installs it, asking first only when a root is working, then runs
// the installed version's jen update and exits with its code. A jen that is
// the latest finishes: it moves jen onto its own images and, on a Mac, its
// machine, as any command does, then starts again each root that was running.
// The hand-off between the two is the command alone, so a jen installed by
// hand finishes the same way.

import { dirname, extname, join } from "node:path";
import { Api } from "./api.ts";
import type { Runner } from "./docker.ts";
import type { Machine } from "./machine.ts";
import { installedWithNpm, PACKAGE } from "./npm.ts";
import { roots, type Root } from "./roots.ts";
import { ensureRuntime, upgradeMachine, type Context } from "./runtime.ts";
import { Refusal, runningRuntime } from "./settings.ts";

// How long a running root's stream has to say whether it's working before
// it's taken to be.
export const WORKING_MS = 5_000;

export interface UpdateDeps {
  mainPath: string;
  npm: Runner;
  // Ensures the engine answers, starting it when start is set, and answers
  // whether it does.
  engine: (start: boolean) => Promise<boolean>;
  // Runs the installed command's entry as jen update, with this process's
  // stdio and environment, and answers its exit code.
  handOff: (entry: string) => Promise<number>;
  machine?: Machine;
}

// The exit code: 0 once jen is up to date with every root that was running
// running again, 1 when the user declined or a root didn't start again.
export async function update(ctx: Context, deps: UpdateDeps): Promise<number> {
  const { version } = ctx.names;
  if (version === undefined) throw new Refusal("jen runs from a checkout here, so update it there: git pull, then rebuild the images.");
  if (!(await installedWithNpm(deps.mainPath, deps.npm))) {
    throw new Refusal("the jen command wasn't installed with npm install -g, most likely because it runs through npx, so jen update can't update it. Get the latest with: npx jen-ai@latest");
  }
  const latest = await npm(deps.npm, ["view", PACKAGE, "version"]);
  if (latest === version) {
    await deps.engine(true);
    return finish(ctx, deps.machine, version);
  }

  // With the engine down, no root runs, so none is working.
  const working = (await deps.engine(false)) ? await workingRoots(ctx) : [];
  if (working.length > 0) {
    const named = list(working.map(label));
    const one = working.length === 1;
    if (!ctx.terminal.interactive) {
      throw new Refusal(`${named} ${one ? "is" : "are"} working, and updating would stop ${one ? "it" : "them"}, so jen update asks first and needs a terminal. Run it in one, or stop ${one ? "that root" : "those roots"} first.`);
    }
    const question = `updating to jen ${latest} stops ${named}, which ${one ? "is" : "are"} working, and ends any command ${one ? "it's" : "they're"} running. ${one ? "It starts" : "They start"} again on ${latest}. Continue? [y/N] `;
    const answer = (await ctx.terminal.ask(question)).trim();
    // A blank line between the answer and what follows.
    ctx.say("");
    if (answer !== "y") {
      ctx.print("nothing was updated.");
      return 1;
    }
  }

  ctx.say(`installing ${PACKAGE} ${latest}...`);
  await npm(deps.npm, ["install", "-g", `${PACKAGE}@${latest}`]);
  // The new version's entry, beside this one's main, which npm replaced.
  return deps.handOff(join(dirname(deps.mainPath), `jen${extname(deps.mainPath)}`));
}

// Moves jen onto this version, which is the latest, then starts again each
// root that was running before and isn't now.
async function finish(ctx: Context, machine: Machine | undefined, version: string): Promise<number> {
  const found = await runningRuntime(ctx.docker, ctx.names);
  const noted = found ? roots(await new Api(`http://127.0.0.1:${found.port}`, found.token, ctx.fetch).list()).filter((a) => a.state === "running") : [];
  if (machine) await upgradeMachine(ctx, machine);
  const api = await ensureRuntime(ctx);
  const now = new Map((await api.list()).map((a) => [a.id, a.state]));
  const started: string[] = [];
  let failed = false;
  for (const root of noted) {
    if (now.get(root.id) === "running") continue;
    try {
      await api.start(root.id);
      started.push(label(root));
    } catch (error) {
      failed = true;
      ctx.say(`jen: couldn't start ${label(root)} again: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  if (started.length > 0) ctx.print(`started ${list(started)} again.`);
  ctx.print(`jen is up to date, at ${version}.`);
  return failed ? 1 : 0;
}

// The running roots that are working, as each one's stream first says, or
// that don't say within WORKING_MS. None when the runtime isn't running.
async function workingRoots(ctx: Context): Promise<Root[]> {
  const found = await runningRuntime(ctx.docker, ctx.names);
  if (!found) return [];
  const api = new Api(`http://127.0.0.1:${found.port}`, found.token, ctx.fetch);
  const running = roots(await api.list()).filter((a) => a.state === "running");
  const working = await Promise.all(running.map((root) => isWorking(ctx, api, root.id)));
  return running.filter((_, i) => working[i]);
}

async function isWorking(ctx: Context, api: Api, id: string): Promise<boolean> {
  const controller = new AbortController();
  void ctx.sleep(WORKING_MS).then(() => controller.abort());
  try {
    for await (const event of await api.events(id, { signal: controller.signal })) {
      if (event.type === "synced") return event.working !== false;
    }
  } catch {
    // Any failure is a doubt, which asks.
  } finally {
    controller.abort();
  }
  return true;
}

// npm's output, trimmed, or a refusal with its reason.
async function npm(run: Runner, args: string[]): Promise<string> {
  const output = await run("npm", args);
  if (output.code !== 0) throw new Refusal(`npm ${args.join(" ")} failed: ${output.stderr.trim() || `it exited with ${output.code}`}`);
  return output.stdout.trim();
}

const label = (root: Root) => `@${root.name}`;

const list = (items: string[]) => (items.length <= 1 ? items.join("") : `${items.slice(0, -1).join(", ")} and ${items.at(-1)}`);
