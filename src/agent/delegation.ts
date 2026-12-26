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

// Without its second sentence, luna ended its turn to say it had asked
// (followup, evals/2026-12-25T0700-c8090f). Its third keeps a parent given a
// question to pass on from answering its sub-agent first. relay passed 36 of 40
// with it here and 32 of 40 with it in a tool's description, which is within
// chance (evals/2026-12-25T0814-fbc4cb).
export const DELIVERED = "Delivered. Call wait now to receive the reply, unless you have independent work to do. If the reply is a question for you to pass on, end your turn with it.";

interface SubAgent {
  id: string;
  name: string | null;
}

// The error for an ID that isn't one of the agent's own sub-agents', which
// lists those it has: whatever the model wrote in its place, such as a name,
// the ID it meant is there.
export function notSubAgent(to: string, subAgents: readonly SubAgent[]): string {
  const own = subAgents.map(({ id, name }) => (name === null ? id : `${id} (${name})`));
  return `you have no sub-agent with the ID "${to}". ${own.length === 0 ? "You have no sub-agents." : `Your sub-agents: ${own.join(", ")}.`} To reply, end your turn with text.`;
}

// GET /agents lists every descendant. Only a parent's own children can
// be addressed by that parent or named as targets in its conversation.
function childrenOf(all: Json | undefined, parent: string) {
  if (!Array.isArray(all)) throw new Error("the runtime returned an invalid agent list");
  const children: SubAgent[] = [];
  for (const agent of all) {
    const id = field(agent, "id");
    if (field(agent, "parent") !== parent || typeof id !== "string" || !id) continue;
    const name = field(agent, "name");
    children.push({ id, name: typeof name === "string" && name ? name : null });
  }
  return children;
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
  if (["stop_agent", "delete_agent", "view_sub_agent"].includes(tool)) return "id";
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
  store: Pick<Store, "owe" | "clear" | "publish" | "startJob" | "stop" | "owed" | "load">,
  accept: (message: Inbound) => void,
): Tool[] {
  return [...delegationTools(identity, runtime, store), ...workspaceTools(identity, runtime, { record: store, accept }), ...uiTools(identity, runtime, store)];
}

// The delegation tools: with spawn, message_sub_agent and the tools that
// manage sub-agents, and without it none, since it has no one to send to.
// debts is the record of which sub-agents owe a reply. No result
// shows the model an ID it can't message, such as a sub-agent's parent, which
// is the agent itself.
export function delegationTools(identity: Identity, runtime: RuntimeClient, debts: Pick<Store, "owe" | "clear" | "owed" | "load">): Tool[] {
  if (!identity.grant.spawn) return [];
  const id = (input: Json) => text(input, "id");
  const agentPath = (input: Json, action = "") => `/agents/${encodeURIComponent(id(input))}${action}`;
  const answer = (value: Json | undefined) => (value === undefined ? "done" : JSON.stringify(value));
  // Fails unless it's the agent's own sub-agent, and otherwise returns every
  // descendant. The runtime lets an agent reach them all, but a grandchild's
  // reply goes to its own parent, so this agent would wait for it forever, and
  // one stopped or deleted from above would leave its parent waiting instead.
  const checkOwn = async (sub: string, signal: AbortSignal) => {
    const all = await runtime.request("GET", "/agents", undefined, signal);
    const own = childrenOf(all, identity.id);
    if (!own.some((agent) => agent.id === sub)) throw new Error(notSubAgent(sub, own));
    return all;
  };
  const choice = chooses(identity);
  // A sub-agent can't read the agent's files, or another's, so what they hold
  // travels in messages. Without this, luna copied a file wrongly more often,
  // mostly by leaving out its final newline (exchange,
  // evals/2026-12-25T1607-022da5).
  const exact = identity.grant.workspace ? " Give a file's contents exactly, whitespace and final newline included." : "";
  // Without quotes, luna added a full stop to a command that ended a task
  // (crew, evals/2026-12-25T0448-d2eaab).
  const quoting = identity.grant.workspace ? " Put each command in backticks or a code block, so that nothing around it is run with it." : "";
  // A sub-agent's record as the model sees it: without its parent, without its
  // model unless there's a choice of models, and with its state in terms of its
  // work. The runtime calls it running for as long as its container is up, and
  // luna took one that had replied to be still at work, and at times stopped it
  // (finished, evals/2026-12-25T2114-3dcd54).
  const shown = (agent: Json | undefined): Json => {
    const rest = withoutParent(agent);
    if (typeof rest !== "object" || rest === null || Array.isArray(rest)) return rest;
    const { model, state, ...record } = rest;
    const works = debts.owed().some((owing) => owing.id === rest.id);
    return { ...record, ...(choice && model !== undefined ? { model } : {}), state: state === "stopped" ? "stopped" : works ? "working" : "idle" };
  };

  // Sends a sub-agent a message, and records that it owes a reply. Recorded
  // first, so a reply that comes back fast can't land before its debt.
  const deliver = async (to: string, message: string, signal: AbortSignal) => {
    const added = debts.owe(to);
    try {
      await runtime.request("POST", `/agents/${encodeURIComponent(to)}/messages`, { text: message }, signal);
    } catch (error) {
      if (added) debts.clear(to);
      throw error;
    }
  };

  const send: Tool = {
    name: "message_sub_agent",
    description: "Send a message to a sub-agent you started, such as a follow-up. Its reply comes back to you as a message.",
    inputSchema: {
      type: "object",
      properties: {
        to: { type: "string", description: "The sub-agent's ID, from spawn_agent or list_agents." },
        text: { type: "string", description: `The message.${exact}${quoting}` },
      },
      required: ["to", "text"],
    },
    async run(input, signal) {
      const to = text(input, "to");
      const message = text(input, "text");
      await checkOwn(to, signal);
      await deliver(to, message, signal);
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

  const byId = { type: "object", properties: { id: { type: "string", description: "The sub-agent's ID, from spawn_agent or list_agents." } }, required: ["id"] };
  // Stopping or deleting a sub-agent ends what it owes.
  const ending = async (input: Json, signal: AbortSignal, request: () => Promise<Json | undefined>) => {
    await checkOwn(id(input), signal);
    const value = await request();
    debts.clear(id(input));
    return answer(value === undefined ? undefined : shown(value));
  };
  return [
    send,
    {
      name: "spawn_agent",
      description:
        "Start a new sub-agent of your own on a task. Its reply comes back to you as a message.",
      inputSchema: {
        type: "object",
        properties: {
          name: { type: "string", description: 'A short name for what the sub-agent is for, such as "Release 2.3". The user sees it. Address the sub-agent by its ID.' },
          task: { type: "string", description: `Its first message: the task, with everything it needs to know, since it sees nothing of your conversation.${quoting}` },
          grant: {
            type: "object",
            description: "What it may do.",
            // Only what the agent has, since it can't give more.
            properties: {
              spawn: { type: "boolean", description: "Start sub-agents of its own." },
              ...(identity.grant.workspace ? { workspace: { type: "boolean", description: "Run commands and work with files, in a workspace of its own." } } : {}),
              ...(identity.grant.internet ? { internet: { type: "boolean", description: "Let its commands reach the internet. Needs `workspace`." } } : {}),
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
        required: choice ? ["name", "task", "grant", "model"] : ["name", "task", "grant"],
      },
      run: async (input, signal) => {
        const task = text(input, "task");
        const body: { [key: string]: Json } = { name: text(input, "name"), grant: field(input, "grant") ?? null };
        if (choice) {
          const model = field(input, "model");
          if (model === undefined) throw new Error(`model is required: one of ${identity.models.map((m) => m.id).join(", ")}, chosen for the sub-agent's task`);
          body.model = model;
        }
        const agent = (await runtime.request("POST", "/agents", body, signal)) ?? null;
        const started = text(agent, "id");
        try {
          await deliver(started, task, signal);
        } catch (error) {
          throw new Error(`${started} started, but its task didn't reach it: ${error instanceof Error ? error.message : String(error)}. Send it with message_sub_agent.`);
        }
        return `${answer(shown(agent))}\n${DELIVERED}`;
      },
      // A stop may have cut the call short with the reply recorded as owed and
      // the task never sent. No result told the model of that sub-agent, so
      // nothing is waited for: a reply that does come is late, not lost.
      interrupted() {
        const told = debts.load().flatMap((item) => (item.type === "tool_result" ? [item.output] : []));
        for (const { id: owing, label } of debts.owed()) if (label === undefined && !told.some((output) => output.includes(owing))) debts.clear(owing);
      },
    },
    {
      // An agent's conversation names the sub-agents it started, but not one
      // whose start a stop cut short, nor what others did to them, and one
      // that's cleared or cut short would name none.
      name: "list_agents",
      description: `List your sub-agents, with each one's name, ${choice ? "model, " : ""}grant and state: working, idle once it has replied, or stopped.`,
      inputSchema: { type: "object", properties: {} },
      run: async (_input, signal) => {
        const all = await runtime.request("GET", "/agents", undefined, signal);
        const own = Array.isArray(all) ? all.filter((agent) => field(agent, "parent") === identity.id) : [];
        return answer(own.map(shown));
      },
    },
    {
      name: "stop_agent",
      description: "Stop a sub-agent and everything under it, keeping their conversations. Messaging a stopped agent starts it again.",
      inputSchema: byId,
      run: (input, signal) => ending(input, signal, () => runtime.request("POST", agentPath(input, "/stop"), undefined, signal)),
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
        "Show the latest part of a sub-agent's conversation, oldest first, one line per item, each with its position. This doesn't interrupt the sub-agent. " +
        "Never use it as a way of waiting: the sub-agent's reply comes to you as a message.",
      inputSchema: {
        type: "object",
        properties: {
          id: { type: "string", description: "The sub-agent's ID, from spawn_agent or list_agents." },
          before: { type: "number", description: "Show the items before this position. The latest unless set." },
        },
        required: ["id"],
      },
      async run(input, signal) {
        const sub = id(input);
        const before = field(input, "before");
        if (before !== undefined && (typeof before !== "number" || !Number.isInteger(before) || before < 1)) throw new Error("before must be a position, a whole number from 1");
        const names = new Map(childrenOf(await checkOwn(sub, signal), sub).map(({ id, name }) => [id, name]));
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
    `You are an agent. ${parent === "owner" ? "You work for the user." : "Another agent, your parent, started you, and you work for it."}${chooses(identity) ? ` You run on ${identity.model}.` : ""}`,
    `Messages wake you, and the text you end your turn with is your reply to ${them}, the only thing of yours they see. So end your turn when you have what they need: the result, the answer to something they asked while you work, or a question only they can answer.${offersWait(grant) ? " What you started keeps running after your turn ends, and wakes you when it reports. If you have nothing for them until it does, call wait instead." : ""}`,
    `A message from anyone but ${them} starts with "From: <sender>".`,
  ];
  if (grant.spawn) {
    lines.push(
      `Sub-agents are agents like you. Each has its own conversation and workspace, and knows only what you tell it. Every message wakes it and gets a reply, so send one only for its work, never to acknowledge or to say you're waiting. While a sub-agent works, leave its work to it. To see how it's going, look at its conversation with view_sub_agent instead of asking it. Refer to sub-agents by name: IDs are only for your tools.`,
      `If the work needs something only ${them} can tell you, ask for it before you hand the work out, by ending your turn with the question.`,
      ...(chooses(identity) ? ["Choose a model for each sub-agent you start, by its task: routine work runs on the cheapest model, and hard reasoning or design, such as writing a design, on a stronger one. Set it with spawn_agent's model."] : []),
    );
  }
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
