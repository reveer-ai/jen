// Watches a tree of agents for jen's live view: the roots it's given and the
// agents under them, each with whether it's working, since when, and its
// latest action. The list of agents comes from GET /agents, read as the watch
// starts and each second after. Each running agent's latest action comes
// first from a page of its conversation, then from its stream, opened after
// the page and reopened after its last position whenever it ends. A stopped
// agent is neither read nor streamed: a read would start a reader for it.

import { Api, type Agent, type Item, type StreamEvent } from "./api.ts";
import { summary } from "./follow.ts";

// What an agent did last, as its line shows it.
export type Action =
  | { kind: "call"; name: string; text: string }
  // A message it received, from is its sender's label: you, @<name>, or an ID.
  | { kind: "in"; from: string; text: string }
  | { kind: "text"; text: string }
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
}

export interface WatchOptions {
  api: Api;
  // The root to watch, by ID; every root when left out.
  root?: string;
  // Called after anything watched changes.
  onChange?: () => void;
  now?: () => number;
  pollMs?: number;
  retryMs?: number;
}

// How many items of an agent's conversation are read for its latest action.
export const PAGE = 50;
const POLL_MS = 1000;
const RETRY_MS = 500;

export class Watcher {
  readonly #o: Required<Omit<WatchOptions, "root">> & { root?: string };
  readonly #agents = new Map<string, Watched>();
  // Each running agent's stream, aborted when it stops, goes or the watch ends.
  readonly #streams = new Map<string, AbortController>();
  #poll?: NodeJS.Timeout;
  #closed = false;

  constructor(o: WatchOptions) {
    this.#o = { onChange: () => {}, now: Date.now, pollMs: POLL_MS, retryMs: RETRY_MS, ...o };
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
    return changed;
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
    void (async () => {
      let last: number | undefined;
      let read = false;
      while (live()) {
        try {
          if (!read) {
            const page = await api.conversation(a.id, PAGE);
            if (!live()) return;
            read = true;
            last = page.at(-1)?.seq;
            const latest = page.map(({ item }) => this.#action(a, item)).findLast((action) => action !== undefined);
            if (latest) this.#set(a, latest);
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
      const action = this.#action(a, event.item);
      if (action) this.#set(a, action);
    } else if (event.type === "synced") {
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
  #action(a: Watched, item: Item): Action | undefined {
    if (item.type === "tool_call") return { kind: "call", name: item.name, text: describe(item.name, item.input) };
    if (item.type !== "message") return undefined;
    if (item.role === "assistant") return item.text.trim() === "" ? undefined : { kind: "text", text: item.text };
    if (item.from === "runtime") return undefined;
    return { kind: "in", from: this.label(a, item.from, item.fromName), text: item.text };
  }
}

// A tool call's input in a few words, by tool.
export function describe(name: string, input: unknown): string {
  const o = (typeof input === "object" && input !== null && !Array.isArray(input) ? input : {}) as Record<string, unknown>;
  const text = (value: unknown) => (typeof value === "string" ? value : undefined);
  switch (name) {
    case "spawn_agent": {
      const grant = (typeof o.grant === "object" && o.grant !== null ? o.grant : {}) as Record<string, unknown>;
      return [grant.workspace === true && "workspace", grant.internet === true && "internet", grant.spawn === true && "spawn"].filter(Boolean).join(", ");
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
