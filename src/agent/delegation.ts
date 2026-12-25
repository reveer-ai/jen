// What an agent needs to work in a tree: who it is, the tools it uses to work
// with other agents through the runtime's API, and the system instructions
// that tell its model how. Every call to the runtime carries the agent's own
// token, and the runtime enforces what the agent may do.

import http from "node:http";
import type { Item, Json } from "./model/port.ts";
import type { Tool } from "./loop.ts";
import type { Inbound, Store } from "./store.ts";
import { uiTools } from "./ui.ts";
import { workspaceTools } from "./workspace.ts";

export interface Grant {
  spawn: boolean;
  workspace: boolean;
  internet: boolean;
}

// A model the agent's tree is offered, with one line on when to use it.
export interface OfferedModel {
  id: string;
  use: string;
}

export interface Identity {
  id: string;
  // The parent's agent ID, or "owner" for a root agent.
  parent: string;
  grant: Grant;
  // The model the agent runs on, which the runtime sets on every call.
  model: string;
  // The models its tree is offered. With more than one, it may choose a
  // sub-agent's; with one, nothing it shows its model mentions models.
  models: OfferedModel[];
  // JEN_WAKE, when the runtime started the agent to deliver messages.
  wake?: string;
}

// Whether the agent may choose its sub-agents' models.
const chooses = (identity: Identity) => identity.models.length > 1;

// Reads the agent's identity from its environment, and throws an error naming
// the first variable that's missing, empty or malformed.
export function readIdentity(env: NodeJS.ProcessEnv): Identity {
  for (const name of ["JEN_AGENT_ID", "JEN_PARENT", "JEN_GRANT", "JEN_MODEL", "JEN_MODELS"]) {
    if (!env[name]) throw new Error(`${name} is not set`);
  }
  let grant: unknown;
  try {
    grant = JSON.parse(env.JEN_GRANT!);
  } catch {
    // Reported below, as any other text that isn't a grant.
  }
  if (!isGrant(grant)) throw new Error('JEN_GRANT must be a grant, such as {"spawn":false,"workspace":true}');
  let models: unknown;
  try {
    models = JSON.parse(env.JEN_MODELS!);
  } catch {
    // Reported below, as any other text that isn't a list of models.
  }
  if (!isModels(models)) throw new Error('JEN_MODELS must be a list of models, such as [{"id":"openai/gpt-6-luna","use":"fast and cheap, for most work"}]');
  if (env.JEN_WAKE === "") throw new Error("JEN_WAKE is set but empty");
  return {
    id: env.JEN_AGENT_ID!,
    parent: env.JEN_PARENT!,
    grant: { spawn: grant.spawn === true, workspace: grant.workspace === true, internet: grant.internet === true },
    model: env.JEN_MODEL!,
    models: models.map(({ id, use }) => ({ id, use })),
    wake: env.JEN_WAKE,
  };
}

// At least one model, each an object of a non-empty ID and a use.
function isModels(value: unknown): value is OfferedModel[] {
  return (
    Array.isArray(value) &&
    value.length > 0 &&
    value.every((m) => typeof m === "object" && m !== null && !Array.isArray(m) && typeof m.id === "string" && m.id !== "" && typeof m.use === "string")
  );
}

// Known capabilities with boolean values. One that's missing is false.
function isGrant(value: unknown): value is Partial<Grant> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  return Object.entries(value).every(([key, granted]) => (key === "spawn" || key === "workspace" || key === "internet") && typeof granted === "boolean");
}

export const DELIVERED = "Delivered. Call wait now to receive the reply, unless you have independent work to do. The reply may be a question for you to pass on.";
export const notSubAgent = (to: string) => `you have no sub-agent ${to}. Use an ID from spawn_agent or list_agents. To reply, end your turn with text.`;

// The error for an address that isn't one of the agent's sub-agents' IDs, given
// its sub-agents as the runtime lists them: one that points to the ID when the
// address is a sub-agent's name, or an ID followed by its name as a sender
// line writes it, and otherwise the usual one.
export function addressError(to: string, subAgents: readonly { id: string; name: string | null }[]): string {
  const line = /^(\S+) \((.*)\)$/s.exec(to.trim());
  if (line && subAgents.some((a) => a.id === line[1])) return `Address it by its ID alone: ${line[1]}.`;
  const named = subAgents.filter((a) => a.name !== null && a.name === to.trim()).map((a) => a.id);
  if (named.length === 1) return `"${to.trim()}" is the name of your sub-agent ${named[0]}. Address it by its ID.`;
  if (named.length > 1) return `"${to.trim()}" is the name of your sub-agents ${andList(named)}. Address one by its ID.`;
  return notSubAgent(to);
}

// GET /agents lists every descendant. Only a parent's own children can
// be addressed by that parent or named as targets in its conversation.
function childrenOf(all: Json | undefined, parent: string) {
  if (!Array.isArray(all)) throw new Error("the runtime returned an invalid agent list");
  const children: { id: string; name: string | null }[] = [];
  for (const agent of all) {
    const id = field(agent, "id");
    if (field(agent, "parent") !== parent || typeof id !== "string" || !id) continue;
    const name = field(agent, "name");
    children.push({ id, name: typeof name === "string" && name ? name : null });
  }
  return children;
}

// "a", "a and b", "a, b and c".
function andList(items: readonly string[]): string {
  return items.length === 1 ? items[0]! : `${items.slice(0, -1).join(", ")} and ${items.at(-1)}`;
}

// What a sub-agent that owes a reply says when its parent finds it can't reply.
export const STILL_STOPPED = "I was stopped, and I'm still stopped. Message me to start me again.";
export const GONE = "I was deleted, so no reply is coming from me.";
const ASK_DEADLINE_MS = 60_000;

// Finds, in one runtime list, which of these sub-agents are stopped or gone.
// A stopped one's notice carries its name, as its own messages do; a gone
// one's carries only its ID, since its name went with it. A list that fails
// or can't be read establishes nothing.
export function unreachable(runtime: RuntimeClient) {
  return async (ids: readonly string[]): Promise<Inbound[]> => {
    if (ids.length === 0) return [];
    const agents = await runtime.request("GET", "/agents", undefined, AbortSignal.timeout(ASK_DEADLINE_MS));
    if (!Array.isArray(agents)) throw new Error("the runtime returned an invalid agent list");
    const states = new Map<string, "running" | "stopped">();
    const names = new Map<string, string>();
    for (const agent of agents) {
      const id = field(agent, "id");
      const state = field(agent, "state");
      if (typeof id !== "string" || id === "" || states.has(id) || (state !== "running" && state !== "stopped")) {
        throw new Error("the runtime returned an invalid agent list");
      }
      states.set(id, state);
      const name = field(agent, "name");
      if (typeof name === "string" && name !== "") names.set(id, name);
    }
    return ids.flatMap((id): Inbound[] => {
      const state = states.get(id);
      if (state === "running") return [];
      if (state === undefined) return [{ from: id, text: GONE }];
      const name = names.get(id);
      return [name === undefined ? { from: id, text: STILL_STOPPED } : { from: id, fromName: name, text: STILL_STOPPED }];
    });
  };
}

function addressField(tool: string): "to" | "id" | undefined {
  if (tool === "message_sub_agent") return "to";
  if (["start_agent", "stop_agent", "delete_agent", "view_sub_agent"].includes(tool)) return "id";
}

// A view can't start or stop its target, so it doesn't affect the loop's
// check of who still owes a reply.
export function subAgentTarget(item: Item): string | undefined {
  if (item.type !== "tool_call" || item.name === "view_sub_agent") return;
  const key = addressField(item.name);
  const id = key && field(item.input, key);
  if (typeof id === "string") return id;
}

// A refusal from the runtime, with its status.
export class RuntimeRefusal extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(`the runtime answered ${status}: ${message}`);
    this.status = status;
  }
}

// The runtime's API, called with the agent's own token. A refusal throws a
// RuntimeRefusal with the runtime's status and message.
export class RuntimeClient {
  readonly #url: string;
  readonly #token: string;

  constructor(url: string, token: string) {
    this.#url = url;
    this.#token = token;
  }

  // The answer's body, parsed when it's JSON.
  async request(method: string, path: string, body?: Json, signal?: AbortSignal): Promise<Json | undefined> {
    const payload = body === undefined ? undefined : Buffer.from(JSON.stringify(body));
    return parse(await this.#send(method, path, payload && { type: "application/json", bytes: payload }, signal));
  }

  // The exact bytes of the file at path in the agent's own workspace.
  readFile(path: string, signal?: AbortSignal): Promise<Buffer> {
    return this.#send("GET", filePath(path), undefined, signal);
  }

  // Writes bytes as the whole file at path in the agent's own workspace.
  async writeFile(path: string, bytes: Buffer, signal?: AbortSignal): Promise<void> {
    await this.#send("PUT", filePath(path), { type: "application/octet-stream", bytes }, signal);
  }

  // The answer's body as sent, or a RuntimeRefusal for a refusal.
  #send(method: string, path: string, body: { type: string; bytes: Buffer } | undefined, signal?: AbortSignal): Promise<Buffer> {
    return new Promise((resolve, reject) => {
      const headers: http.OutgoingHttpHeaders = { authorization: `Bearer ${this.#token}` };
      if (body !== undefined) Object.assign(headers, { "content-type": body.type, "content-length": body.bytes.length });
      const req = http.request(new URL(path, this.#url), { method, headers, signal }, (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk: Buffer) => chunks.push(chunk));
        res.on("error", reject);
        res.on("end", () => {
          const answer = Buffer.concat(chunks);
          const status = res.statusCode ?? 0;
          if (status < 400) return resolve(answer);
          const parsed = parse(answer);
          const message = typeof parsed === "object" && parsed !== null && "error" in parsed ? parsed.error : parsed;
          reject(new RuntimeRefusal(status, typeof message === "string" ? message : JSON.stringify(message)));
        });
      });
      req.on("error", reject);
      req.end(body?.bytes);
    });
  }
}

const filePath = (path: string) => `/workspace/files?path=${encodeURIComponent(path)}`;

// A body parsed as JSON, or its text when it isn't, or undefined when empty.
function parse(body: Buffer): Json | undefined {
  const text = body.toString("utf8");
  if (text === "") return undefined;
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}

// Every tool the agent's grant allows: the delegation tools with spawn, the
// workspace tools with workspace, and publish_ui for a root with workspace.
// accept puts a message in the agent's inbox, where a job's result arrives.
export function toolsFor(
  identity: Identity,
  runtime: RuntimeClient,
  store: Pick<Store, "owe" | "clear" | "publish" | "startJob" | "stop" | "owed">,
  accept: (message: Inbound) => void,
): Tool[] {
  return [...delegationTools(identity, runtime, store), ...workspaceTools(identity, runtime, { record: store, accept }), ...uiTools(identity, runtime, store)];
}

// The delegation tools: with spawn, message_sub_agent and the tools that
// manage sub-agents, and without it none, since it has no one to send to.
// debts is the record of which sub-agents owe a reply. No result
// shows the model an ID it can't message, such as a sub-agent's parent, which
// is the agent itself.
export function delegationTools(identity: Identity, runtime: RuntimeClient, debts: Pick<Store, "owe" | "clear">): Tool[] {
  if (!identity.grant.spawn) return [];
  const id = (input: Json) => text(input, "id");
  const agentPath = (input: Json, action = "") => `/agents/${encodeURIComponent(id(input))}${action}`;
  const answer = (value: Json | undefined) => (value === undefined ? "done" : JSON.stringify(value));
  const isSubAgent = async (to: string, signal?: AbortSignal) => {
    try {
      return field((await runtime.request("GET", `/agents/${encodeURIComponent(to)}`, undefined, signal)) ?? null, "parent") === identity.id;
    } catch (error) {
      if (error instanceof RuntimeRefusal && error.status === 404) return false;
      throw error;
    }
  };
  // The error for an address that isn't a sub-agent's ID. Its sub-agents are
  // looked up only now, so a correct call costs nothing more; a lookup that
  // fails gives the usual error.
  const notOwn = async (to: string, signal?: AbortSignal) => {
    let subAgents: { id: string; name: string | null }[] = [];
    try {
      subAgents = childrenOf(await runtime.request("GET", "/agents", undefined, signal), identity.id);
    } catch {
      // The usual error, below.
    }
    return new Error(addressError(to, subAgents));
  };
  const choice = chooses(identity);
  // An agent's record as the model sees it: without its parent, and without
  // its model unless there's a choice of models.
  const shown = (agent: Json | undefined): Json => {
    const rest = withoutParent(agent);
    if (choice || typeof rest !== "object" || rest === null || Array.isArray(rest)) return rest;
    const { model: _model, ...without } = rest;
    return without;
  };

  const send: Tool = {
    name: "message_sub_agent",
    description:
      "Send a task or follow-up to a sub-agent you started. Its reply comes back to you.",
    inputSchema: {
      type: "object",
      properties: {
        to: { type: "string", description: "The exact ID returned by spawn_agent or list_agents." },
        text: { type: "string", description: identity.grant.workspace ? "The message. Put commands in backticks or a code block." : "The message." },
      },
      required: ["to", "text"],
    },
    async run(input, signal) {
      const to = text(input, "to");
      const message = text(input, "text");
      // The runtime delivers to the parent and to every descendant, so the
      // tool checks that the receiver is its own sub-agent: a grandchild's
      // reply would go to its own parent, and this agent would wait forever.
      if (!(await isSubAgent(to, signal))) throw await notOwn(to, signal);
      // Recorded first, so a reply that comes back fast can't land before its debt.
      const added = debts.owe(to);
      try {
        await runtime.request("POST", `/agents/${encodeURIComponent(to)}/messages`, { text: message }, signal);
      } catch (error) {
        if (added) debts.clear(to);
        if (error instanceof RuntimeRefusal && error.status === 404) throw new Error(notSubAgent(to));
        throw error;
      }
      return DELIVERED;
    },
    // A message a stop cut short may never have reached the sub-agent, which
    // would then never reply, so it owes nothing. A reply that does come is
    // delivered as any message is: late, not lost. A stop or delete cut short
    // needs nothing: the start finds the sub-agent stopped or gone if it took.
    interrupted(input) {
      const to = field(input, "to");
      const message = field(input, "text");
      // Only a valid send could have recorded a debt.
      if (typeof to === "string" && to !== "" && typeof message === "string" && message !== "") debts.clear(to);
    },
  };

  const byId = { type: "object", properties: { id: { type: "string", description: "The sub-agent's ID." } }, required: ["id"] };
  // Acts on the agent's own sub-agent only. The runtime lets an agent act on
  // any descendant, but a grandchild stopped or deleted from above would
  // leave its own parent waiting on it for good.
  const own = async (input: Json, signal: AbortSignal, request: () => Promise<Json | undefined>) => {
    if (!(await isSubAgent(id(input), signal))) throw await notOwn(id(input), signal);
    return request();
  };
  // Stopping or deleting a sub-agent ends what it owes.
  const ending = async (input: Json, signal: AbortSignal, request: () => Promise<Json | undefined>) => {
    const value = await own(input, signal, request);
    debts.clear(id(input));
    return answer(value === undefined ? undefined : shown(value));
  };
  return [
    send,
    {
      name: "spawn_agent",
      description:
        "Start a new sub-agent of your own, and get its ID. Name it for what it's for. With spawn true in its grant it may start sub-agents of its own; it can't have more than you. With `internet` (which needs `workspace`), its commands can reach the internet. It starts with an empty conversation, so send it its task.",
      inputSchema: {
        type: "object",
        properties: {
          name: { type: "string", description: 'A short name for what the sub-agent is for, such as "Release 2.3". The user sees it. Address the sub-agent by its ID.' },
          grant: {
            type: "object",
            properties: {
              spawn: { type: "boolean" },
              workspace: identity.grant.workspace ? { type: "boolean", description: "Required to run commands or work with files." } : { type: "boolean" },
              internet: { type: "boolean" },
            },
            required: ["spawn"],
          },
          ...(choice
            ? {
                model: {
                  type: "string",
                  enum: identity.models.map((m) => m.id),
                  description: [`The model it runs on, the one its task needs: routine work on the cheapest, hard reasoning or design on a stronger one. You run on \`${identity.model}\`.`, ...identity.models.map((m) => `- \`${m.id}\`: ${m.use}.`)].join("\n"),
                },
              }
            : {}),
        },
        // With a choice, model is required: left optional, luna left it
        // unset, and so on its own model, in 11 of 30 choose-model runs.
        required: choice ? ["name", "grant", "model"] : ["name", "grant"],
      },
      run: async (input, signal) => {
        const body: { [key: string]: Json } = { name: text(input, "name"), grant: field(input, "grant") ?? null };
        if (choice) {
          const model = field(input, "model");
          if (model === undefined) throw new Error(`model is required: one of ${identity.models.map((m) => m.id).join(", ")}, chosen for the sub-agent's task`);
          body.model = model;
        }
        return answer(shown(await runtime.request("POST", "/agents", body, signal)));
      },
    },
    {
      name: "list_agents",
      description: `List your sub-agents, with each one's name, ${choice ? "model, " : ""}grant and state.`,
      inputSchema: { type: "object", properties: {} },
      run: async (_input, signal) => {
        const all = await runtime.request("GET", "/agents", undefined, signal);
        const mine = Array.isArray(all) ? all.filter((agent) => field(agent, "parent") === identity.id) : [];
        return answer(mine.map(shown));
      },
    },
    {
      name: "stop_agent",
      description: "Stop a sub-agent and everything under it, keeping their conversations. Messaging a stopped agent starts it again.",
      inputSchema: byId,
      run: (input, signal) => ending(input, signal, () => runtime.request("POST", agentPath(input, "/stop"), undefined, signal)),
    },
    {
      name: "start_agent",
      description: "Start a stopped sub-agent from its conversation. Its own sub-agents stay stopped.",
      inputSchema: byId,
      run: async (input, signal) => answer(shown(await own(input, signal, () => runtime.request("POST", agentPath(input, "/start"), undefined, signal)))),
    },
    {
      name: "delete_agent",
      description: "Delete a sub-agent and everything under it, with their conversations. This can't be undone.",
      inputSchema: byId,
      run: (input, signal) => ending(input, signal, () => runtime.request("DELETE", agentPath(input), undefined, signal)),
    },
    {
      name: "view_sub_agent",
      description:
        "Look at one of your sub-agents' work: the latest part of its conversation, oldest first, one line per item, each with its position. " +
        "Use it only when you need to know how the work is going, never as a way of waiting: the sub-agent's reply comes to you as a message. " +
        "Set before to a position to see the items before it. Looking at a stopped sub-agent doesn't make it work.",
      inputSchema: {
        type: "object",
        properties: {
          id: { type: "string", description: "The sub-agent's ID." },
          before: { type: "number", description: "Show the items before this position. The latest unless set." },
        },
        required: ["id"],
      },
      async run(input, signal) {
        const sub = id(input);
        const before = field(input, "before");
        if (before !== undefined && (typeof before !== "number" || !Number.isInteger(before) || before < 1)) throw new Error("before must be a position, a whole number from 1");
        // One list checks ownership and supplies names for every page.
        const all = await runtime.request("GET", "/agents", undefined, signal);
        const mine = childrenOf(all, identity.id);
        if (!mine.some((agent) => agent.id === sub)) throw new Error(addressError(sub, mine));
        const names = new Map(childrenOf(all, sub).map(({ id, name }) => [id, name]));
        return view(sub, identity.id, names, (from, limit) => {
          const query = new URLSearchParams({ limit: String(limit), ...(from === undefined ? {} : { before: String(from) }) });
          return runtime.request("GET", `/agents/${encodeURIComponent(sub)}/conversation?${query}`, undefined, signal) as Promise<Json>;
        }, before);
      },
    },
  ];
}

// How much of a conversation view_sub_agent shows at most, in bytes, how many
// characters of one item's text, and how many items it reads at a time.
export const VIEW_BYTES = 8 * 1024;
export const VIEW_TEXT = 200;
const VIEW_PAGE = 50;

type Page = (before: number | undefined, limit: number) => Promise<Json>;
type Names = ReadonlyMap<string, string | null>;

// A sub-agent's conversation rendered for a model, read backwards from before
// or from the end until the rendering reaches VIEW_BYTES. parent is the
// sub-agent's parent, the viewing agent.
export async function view(sub: string, parent: string, names: Names, read: Page, before?: number): Promise<string> {
  const lines: string[] = [];
  let size = 0;
  let first: number | undefined;
  let older = false;
  for (let from = before; ; ) {
    const answer = await read(from, VIEW_PAGE);
    const items = Array.isArray(field(answer, "items")) ? (field(answer, "items") as Json[]) : [];
    for (const entry of [...items].reverse()) {
      const seq = field(entry, "seq") as number;
      const line = render(sub, parent, seq, field(entry, "item") as Item, names);
      if (line === undefined) {
        first = seq;
        continue;
      }
      const bytes = Buffer.byteLength(line) + 1;
      if (size + bytes > VIEW_BYTES && lines.length > 0) {
        older = true;
        break;
      }
      lines.unshift(line);
      size += bytes;
      first = seq;
    }
    if (older || items.length < VIEW_PAGE) break;
    from = first;
  }
  if (lines.length === 0) return before === undefined ? `${sub}'s conversation is empty.` : `Nothing in ${sub}'s conversation comes before ${before}.`;
  if (older) lines.push(`[Older items exist. To see them, call view_sub_agent again with before ${first}.]`);
  return lines.join("\n");
}

// Show a job's message whether it answered a foreground call or arrived
// later. Other tool results and runtime reminders can name agents the
// viewer can't address, as can sender lines and tool arguments.
function render(sub: string, parent: string, seq: number, item: Item, names: Names): string | undefined {
  const cut = (text: string) => {
    const flat = text.replace(/\s*\n\s*/g, " ↵ ");
    return flat.length > VIEW_TEXT ? `${flat.slice(0, VIEW_TEXT)}… [cut: ${text.length} characters]` : flat;
  };
  switch (item.type) {
    case "message":
      if (item.role === "assistant") return `[${seq}] ${sub}: ${cut(item.text)}`;
      if (item.from === "runtime") return undefined;
      const sender = item.from === parent ? "parent" : item.from.startsWith("job-") ? item.from : names.get(item.from) ?? "sub-agent";
      return `[${seq}] ${sender}: ${cut(item.text)}`;
    case "tool_call":
      return `[${seq}] → ${item.name} ${cut(summary(item, names))}`.trimEnd();
    case "tool_result":
      return item.job ? `[${seq}] ${item.job}: ${cut(item.output)}` : undefined;
  }
}

// Show only recognized arguments for addressed calls. Even a refused call
// can have an address in a misspelled field or as the entire input.
function summary({ name, input }: Extract<Item, { type: "tool_call" }>, names: Names): string {
  const key = addressField(name);
  if (key) {
    const id = field(input, key);
    const who = (typeof id === "string" && names.get(id)) || "sub-agent";
    const message = field(input, "text");
    const before = field(input, "before");
    if (name === "message_sub_agent" && typeof message === "string") return `${who} ${message}`;
    if (name === "view_sub_agent" && typeof before === "number") return `${who} ${before}`;
    return who;
  }
  if (typeof input !== "object" || input === null || Array.isArray(input)) return JSON.stringify(input);
  const { to: _to, id: _id, ...rest } = input;
  return Object.values(rest)
    .map((value) => (typeof value === "string" ? value : JSON.stringify(value)))
    .join(" ");
}

// Whether the agent is offered wait: with anything it can start that answers
// later, a sub-agent or a job.
export const offersWait = (grant: Grant): boolean => grant.spawn === true || grant.workspace === true;

// The system instructions: how agents work together. They name no agent ID,
// so the only IDs the model knows are its sub-agents'. They say nothing of a
// UI: publish_ui's description says what the agent needs (ui.ts).
export function instructions(identity: Identity): string {
  const { parent, grant } = identity;
  const them = parent === "owner" ? "the user" : "your parent";
  const lines = [
    `You are an agent in a tree of agents. Your parent is ${parent === "owner" ? "the user" : "the agent that started you"}. Your grant is ${JSON.stringify(grant)}${grant.spawn ? ", so you may start sub-agents of your own" : ", so you can't start sub-agents"}.${chooses(identity) ? ` You run on ${identity.model}.` : ""}`,
    `You work in turns. A turn begins when messages arrive and ends when you reply without calling a tool. Your reply goes to ${them}, and it's the only way to answer: when ${them} asks you to send or report something, reply with it. Ending your turn doesn't stop what you started: a command or sub-agent still running wakes you when it reports.`,
    `So end your turn when you have something for ${them}: your result, complete; the answer to a question ${them} asked, as soon as you have it, even while other work runs; or a question only ${them} can answer.${offersWait(grant) ? " When you have nothing for them yet and can't go on until a command or sub-agent you started reports, call wait." : ""} If more is coming after your reply, from work that's still running, say so. If the messages that woke you need nothing from you, end your turn with an empty reply.`,
    `Messages from others arrive as user messages that start with "From: <sender>"${grant.spawn ? ', a sub-agent\'s with "From: <ID> (<name>)"' : ""}, except messages from ${them}, which have no sender line.${grant.workspace ? ' A command\'s result comes from its job, "job-<n>".' : ""} Messages from "runtime" say what you started that's still outstanding.`,
  ];
  if (grant.workspace) lines.push("Each agent's workspace is private. Pass file contents in messages. While a job runs in the background, carry on with other work; its output reaches you between steps.");
  if (grant.spawn) {
    lines.push(
      "To delegate, call spawn_agent, then give its returned ID and the task to message_sub_agent. To start several tasks together, message their agents in one response. Let each sub-agent manage any sub-agents of its own. Ask it to reply with its result.",
      ...(chooses(identity) ? ["Choose a model for each sub-agent you start, by its task: routine work runs on the cheapest model, and hard reasoning or design, such as writing a design, on a stronger one. Set it with spawn_agent's model."] : []),
      `When you write about a sub-agent, to ${them} or anyone, call it by its name. Its ID is only for your tools.`,
      "While your sub-agents work, carry on with your own part; replies that arrive reach you between steps. When you can't go on without an answer, call wait. Until the answer comes, leave the work alone: don't re-ask the agent doing it, don't do its work yourself, and don't give it to another agent.",
      "When you need to know how a sub-agent's work is going, look at its conversation with view_sub_agent instead of asking it. Look only then, never as a way of waiting.",
      "If a sub-agent tells you it has stopped and you still need its work, start it again with start_agent, or delete it with delete_agent and do without it.",
      `If the work needs something only ${them} can tell you, ask for it before you hand the work out, by ending your turn with the question.`,
    );
  }
  lines.push("Every message wakes its receiver and costs it a model call, so send only a task, a question only the receiver can answer, or a result. Never acknowledge, thank or confirm, and never reply to a message that needs no reply.");
  return lines.join("\n\n");
}

// An agent's record from the runtime, without its parent.
function withoutParent(agent: Json | undefined): Json {
  if (typeof agent !== "object" || agent === null || Array.isArray(agent)) return agent ?? null;
  const { parent: _parent, ...rest } = agent;
  return rest;
}

function field(input: Json, name: string): Json | undefined {
  return typeof input === "object" && input !== null && !Array.isArray(input) ? input[name] : undefined;
}

function text(input: Json, name: string): string {
  const value = field(input, name);
  if (typeof value !== "string" || value === "") throw new Error(`${name} must be a non-empty string`);
  return value;
}
