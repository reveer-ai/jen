// What an agent started that hasn't reported yet, read from its items in
// order: each job it ran in the background or that was moved there, and each
// sub-agent it sent a message, until a message from it arrives, alone or in a
// wait's result. The jen command says so after a reply, and the evaluation
// waits on it.

import type { Item } from "../agent/model/port.ts";

export class Pending {
  readonly #ids = new Set<string>();
  // Each message_sub_agent call still to be answered, with its sub-agent.
  readonly #sends = new Map<string, string>();

  add(item: Item) {
    if (item.type === "tool_call" && item.name === "message_sub_agent") {
      const to = (item.input as { to?: unknown } | null)?.to;
      if (typeof to === "string") this.#sends.set(item.id, to);
    } else if (item.type === "tool_result") {
      const to = this.#sends.get(item.callId);
      this.#sends.delete(item.callId);
      // A message that was refused starts nothing.
      if (to !== undefined && !item.output.startsWith("Error")) this.#ids.add(to);
      const job = /^Started (job-\d+) in the background|^(job-\d+) is still running/.exec(item.output);
      if (job) this.#ids.add(job[1] ?? job[2]!);
      for (const from of item.output.matchAll(/^From: (\S+)/gm)) this.#ids.delete(from[1]!);
    } else if (item.type === "message" && item.role === "user") this.#ids.delete(item.from);
  }

  ids(): string[] {
    return [...this.#ids];
  }
}

// What an agent started that hasn't reported, from its items.
export function pendingIn(items: readonly Item[]): string[] {
  const pending = new Pending();
  for (const item of items) pending.add(item);
  return pending.ids();
}
