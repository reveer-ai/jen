// Watches a tree of agents for jen's live view: the roots it's given and the
// agents under them, each with whether it's working, since when, and its
// latest action. The list of agents comes from GET /agents, read as the watch
// starts and each second after. Each running agent's latest action comes
// first from a page of its conversation, then from its stream, opened after
// the page and reopened after its last position whenever it ends. A stopped
// agent is neither read nor streamed: a read would start a reader for it.
// Asked to, it keeps each root's thread too (thread.ts): a running root's
// first read is then a page of 200, which gives both, earlier pages are read
// as a screen asks for them, and a stopped root's latest page only when asked.

import { Api, type Agent, type Item, type StreamEvent } from "./api.ts";
import { summary } from "./follow.ts";
import { Thread } from "./thread.ts";

// What an agent did last, as its line shows it, with the position of the
// item it came from. An error, which isn't saved, has none.
export type Action =
  | { kind: "call"; name: string; text: string; seq?: number }
  // A message it received, from is its sender's label: you, @<name>, or an ID.
  | { kind: "in"; from: string; text: string; seq?: number }
  | { kind: "text"; text: string; seq?: number }
  // A failed model call or notice, or, given up, a root's notice that it
  // stopped trying.
  | { kind: "error"; text: string; gaveUp: boolean };

export interface Watched {
  id: string;
  parent: string | null;
  // A root's name follows @; a sub-agent's is shown as its parent gave it.
  // null only for an agent from before it had to be named.
  name: string | null;
  // The model it runs on.
  model: string;
  state: Agent["state"];
  working: boolean;
  // When it started working, on this machine's clock, while it is.
  since?: number;
  latest?: Action;
  // A root's thread, when the watch keeps them.
  thread?: Thread;
}

export interface WatchOptions {
  api: Api;
  // The root to watch, by ID; every root when left out.
  root?: string;
  // Whether to keep each root's thread.
  threads?: boolean;
  // Called after anything watched changes.
  onChange?: () => void;
  now?: () => number;
  pollMs?: number;
  retryMs?: number;
}

// How many items of an agent's conversation are read for its latest action.
export const PAGE = 50;
// How many are read in each page of a root's thread: the most an agent
// serves.
export const THREAD_PAGE = 200;
const POLL_MS = 1000;
const RETRY_MS = 500;

export class Watcher {
  readonly #o: Required<Omit<WatchOptions, "root">> & { root?: string };
  // The read of a root's thread under way, one at a time for each root.
  readonly #reads = new Map<string, Promise<void>>();
  readonly #agents = new Map<string, Watched>();
  // Each running agent's stream, aborted when it stops, goes or the watch ends.
  readonly #streams = new Map<string, AbortController>();
  #poll?: NodeJS.Timeout;
  #closed = false;

  constructor(o: WatchOptions) {
    this.#o = { onChange: () => {}, now: Date.now, pollMs: POLL_MS, retryMs: RETRY_MS, threads: false, ...o };
  }

  // Reads the list once, throwing if the runtime refuses or doesn't answer,
  // then keeps watching until close.
  async start(): Promise<void> {
    this.#update(await this.#o.api.list());
    const tick = async () => {
      try {
        this.#update(await this.#o.api.list());
      } catch {
        // The next poll tries again.
      }
      if (!this.#closed) this.#poll = setTimeout(tick, this.#o.pollMs);
    };
    this.#poll = setTimeout(tick, this.#o.pollMs);
  }

  close() {
    this.#closed = true;
    clearTimeout(this.#poll);
    for (const controller of this.#streams.values()) controller.abort();
    this.#streams.clear();
  }

  // The roots watched, by name.
  roots(): Watched[] {
    return [...this.#agents.values()].filter((a) => a.parent === null).sort((a, b) => (a.name ?? a.id).localeCompare(b.name ?? b.id));
  }

  // The agents directly under id, in the order the runtime lists them.
  children(id: string): Watched[] {
    return [...this.#agents.values()].filter((a) => a.parent === id);
  }

  get(id: string): Watched | undefined {
    return this.#agents.get(id);
  }

  // How a message's sender shows on the line of the agent that received it:
  // a root as @<name>, a sub-agent by its name, and any other sender by the
  // name its message carries, or its ID.
  label(to: Watched, from: string, fromName?: string): string {
    if (from === "owner") return "you";
    if (from === "" && to.parent !== null) return this.label(to, to.parent);
    const sender = this.#agents.get(from);
    if (sender?.name) return sender.parent === null ? `@${sender.name}` : sender.name;
    return fromName ?? from;
  }

  #update(list: Agent[]) {
    const byId = new Map(list.map((a) => [a.id, a]));
    // The root each agent is under. A root without a name, which only a
    // runtime from before roots had names can hold, is left out, as
    // everywhere jen lists roots.
    const rootOf = (a: Agent): string | undefined => {
      for (let at: Agent | undefined = a, depth = 0; at && depth <= list.length; at = byId.get(at.parent!), depth++) {
        if (at.parent === null) return at.name === null ? undefined : at.id;
      }
      return undefined;
    };
    let changed = false;
    const seen = new Set<string>();
    for (const a of list) {
      const root = rootOf(a);
      if (root === undefined || (this.#o.root !== undefined && root !== this.#o.root)) continue;
      seen.add(a.id);
      let watched = this.#agents.get(a.id);
      if (!watched) {
        watched = { id: a.id, parent: a.parent, name: a.name, model: a.model, state: a.state, working: false };
        if (this.#o.threads && a.parent === null) watched.thread = new Thread();
        this.#agents.set(a.id, watched);
        changed = true;
      } else if (watched.state !== a.state) {
        watched.state = a.state;
        changed = true;
      }
      if (a.state === "running" && !this.#streams.has(a.id)) this.#open(watched);
      if (a.state === "stopped") changed = this.#stop(watched) || changed;
    }
    for (const id of this.#agents.keys()) {
      if (seen.has(id)) continue;
      this.#streams.get(id)?.abort();
      this.#streams.delete(id);
      this.#agents.delete(id);
      changed = true;
    }
    if (changed) this.#o.onChange();
  }

  // Stops watching a stopped agent, returning whether its line changes.
  #stop(a: Watched): boolean {
    this.#streams.get(a.id)?.abort();
    this.#streams.delete(a.id);
    const changed = a.working || a.latest !== undefined;
    a.working = false;
    a.since = undefined;
    a.latest = undefined;
    a.thread?.stopped();
    return changed;
  }

  // Reads a stopped root's latest page of its thread, once, which starts a
  // reader for it. A running root's is read as its stream opens.
  read(id: string) {
    const a = this.#agents.get(id);
    if (!a?.thread || a.thread.read || a.state !== "stopped") return;
    this.#reading(a, async (thread) => {
      if (!thread.read) thread.latest(await this.#o.api.conversation(a.id, THREAD_PAGE), THREAD_PAGE);
    });
  }

  // Reads the page of a root's thread before what's been read, unless its
  // start has been, or a read of its thread is under way.
  earlier(id: string) {
    const a = this.#agents.get(id);
    if (!a?.thread?.read || a.thread.start) return;
    this.#reading(a, async (thread) => {
      if (thread.start || thread.first === undefined) return;
      thread.earlier(await this.#o.api.conversation(a.id, THREAD_PAGE, thread.first), THREAD_PAGE);
    });
  }

  // Runs a read of a's thread unless one is under way. One that fails is
  // let go after a pause, and a change then has the screen ask again, even
  // with nothing else to draw it.
  #reading(a: Watched, read: (thread: Thread) => Promise<void>) {
    if (this.#reads.has(a.id)) return;
    const thread = a.thread!;
    const done = (async () => {
      try {
        await read(thread);
      } catch {
        await new Promise((resolve) => setTimeout(resolve, this.#o.retryMs));
      } finally {
        this.#reads.delete(a.id);
      }
      if (!this.#closed) this.#o.onChange();
    })();
    this.#reads.set(a.id, done);
  }

  // Reads a running agent's latest action from a page of its conversation,
  // then follows its stream after the page, reopening it after its last
  // position each time it ends, until the agent stops or goes.
  #open(a: Watched) {
    const controller = new AbortController();
    const { signal } = controller;
    this.#streams.set(a.id, controller);
    const { api, retryMs } = this.#o;
    const live = () => !signal.aborted && this.#agents.get(a.id) === a && a.state === "running";
    const thread = a.thread;
    void (async () => {
      let last: number | undefined;
      let read = false;
      while (live()) {
        try {
          // A thread read before, while the root was stopped, or read now,
          // is where the stream opens, with no other read.
          await this.#reads.get(a.id);
          if (!read && thread?.read) {
            read = true;
            last = thread.last;
          }
          if (!read) {
            const limit = thread ? THREAD_PAGE : PAGE;
            const page = await api.conversation(a.id, limit);
            if (!live()) return;
            read = true;
            last = page.at(-1)?.seq;
            thread?.latest(page, limit);
            const latest = page.map(({ seq, item }) => this.#action(a, seq, item)).findLast((action) => action !== undefined);
            if (latest) this.#set(a, latest);
            else if (thread) this.#o.onChange();
          }
          for await (const event of await api.events(a.id, { lastEventId: last, signal })) {
            if (!live()) return;
            if (event.type === "item" || event.type === "synced") last = event.seq;
            this.#event(a, event);
          }
        } catch {
          // A runtime that doesn't answer or an agent that's restarting is
          // tried again, until the list says it stopped or went.
        }
        await new Promise((resolve) => setTimeout(resolve, retryMs));
      }
    })();
  }

  #event(a: Watched, event: StreamEvent) {
    if (event.type === "item") {
      a.thread?.item(event.seq, event.item);
      const action = this.#action(a, event.seq, event.item);
      if (action) this.#set(a, action);
      else if (a.thread) this.#o.onChange();
    } else if (event.type === "synced") {
      if (a.thread) {
        a.thread.synced(event.seq, event.working === true);
        this.#o.onChange();
      }
      const now = this.#o.now();
      const working = event.working === true;
      // The agent says how long; counting from its clock would need it to
      // agree with this one. Small differences in delivery are ignored, so the
      // time doesn't jump back and forth by a second.
      const since = event.workingFor === undefined ? (a.since ?? now) : now - event.workingFor;
      const next = working ? (a.since !== undefined && Math.abs(a.since - since) < 1000 ? a.since : since) : undefined;
      if (working === a.working && next === a.since) return;
      a.working = working;
      a.since = next;
      this.#o.onChange();
    } else if (event.type === "error") {
      if (event.gaveUp) a.thread?.gaveUp(event.message);
      this.#set(a, { kind: "error", text: event.message, gaveUp: event.gaveUp });
    }
  }

  #set(a: Watched, action: Action) {
    a.latest = action;
    this.#o.onChange();
  }

  // An item as an action, or undefined for one that doesn't show: a tool
  // result or a message from the runtime says nothing its call or reply
  // doesn't.
  #action(a: Watched, seq: number, item: Item): Action | undefined {
    if (item.type === "tool_call") return { kind: "call", name: item.name, text: describe(item.name, item.input), seq };
    if (item.type !== "message") return undefined;
    if (item.role === "assistant") return item.text.trim() === "" ? undefined : { kind: "text", text: item.text, seq };
    if (item.from === "runtime") return undefined;
    return { kind: "in", from: this.label(a, item.from, item.fromName), text: item.text, seq };
  }
}

// A tool call's input in a few words, by tool.
export function describe(name: string, input: unknown): string {
  const o = (typeof input === "object" && input !== null && !Array.isArray(input) ? input : {}) as Record<string, unknown>;
  const text = (value: unknown) => (typeof value === "string" ? value : undefined);
  switch (name) {
    case "spawn_agent": {
      const grant = (typeof o.grant === "object" && o.grant !== null ? o.grant : {}) as Record<string, unknown>;
      const grants = [grant.workspace === true && "workspace", grant.internet === true && "internet", grant.spawn === true && "spawn"].filter(Boolean).join(", ");
      return [grants, text(o.task)].filter(Boolean).join(": ");
    }
    case "message_sub_agent":
      if (text(o.to) !== undefined && text(o.text) !== undefined) return `${o.to} ${o.text}`;
      break;
    case "run_command":
      if (text(o.command) !== undefined) return o.command as string;
      break;
    case "read_file":
    case "write_file":
    case "edit_file":
      if (text(o.path) !== undefined) return o.path as string;
      break;
  }
  return summary(input);
}
