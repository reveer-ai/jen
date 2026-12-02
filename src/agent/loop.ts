// The agent's loop. All of its state is in its store: whether it has work, and
// what that work is, is read from the conversation and the inbox, so a
// restart resumes exactly where the last saved step left off. One step
// settles the outstanding tool calls, delivers the inbox, then calls the model.
// A turn that ends with a job or sub-agent outstanding ends in a note, which
// reaches no one. One that ends with nothing outstanding ends in an answer,
// whose final text is the agent's reply to its parent, posted from the
// store's outbox. An agent waiting on what it started has ended its turn:
// each report wakes it, and the loop holds nothing in memory meanwhile.

import { EventEmitter } from "node:events";
import type { Item, Json, Model, ToolSpec } from "./model/port.ts";
import { isJob, type Inbound, type Owed, type Store } from "./store.ts";

export interface Tool extends ToolSpec {
  // Runs the tool. Once signal fires, its result is no longer wanted.
  run(input: Json, signal: AbortSignal): Promise<string>;
}

export const INTERRUPTED = "Error: interrupted before its result was saved, so whether it took effect is unknown.";
export const NOT_RUN_STOPPED = "Error: not run, because the agent was stopped first. Call it again if it's still wanted.";
export const STILL_WORKING = (ids: readonly string[]) => `Still working: ${ids.join(", ")}.`;
// A job's message when it ended without the runtime's answer.
export const jobEnded = (command: string, reason: string) => `\`${command}\` ended without a result: ${reason}.`;
export const LOST = "the agent was stopped or restarted while it ran";

// The message from "runtime" that ends every delivery while anything is
// outstanding: the running jobs with their commands, then the sub-agents
// still working, leaving out a part that names nothing.
export function outstanding(owed: readonly Owed[]): string {
  const jobs = owed.filter(isJob);
  const agents = owed.filter((o) => !isJob(o));
  const parts: string[] = [];
  if (jobs.length > 0) parts.push(`Still running: ${jobs.map((j) => `${j.id} (${j.label})`).join(", ")}.`);
  if (agents.length > 0) parts.push(STILL_WORKING(agents.map((a) => a.id)));
  return parts.join(" ");
}
// How long to wait before each retry of a failed model call.
export const RETRY_DELAYS_MS = [1_000, 5_000, 25_000];

export interface AgentOptions {
  store: Store;
  model: Model;
  tools: readonly Tool[];
  instructions: string;
  // JEN_WAKE: the loop holds until a message is saved with this ID.
  wake?: string;
  // The parent's ID. Its messages reach the model with an empty sender.
  parent?: string;
  // Posts an outbox entry to the parent, and resolves "gone" when the parent
  // no longer exists. signal aborts the attempt once its deadline passes. A
  // root agent has none: its parent, the owner, reads its replies on its
  // event stream.
  post?: (text: string, signal: AbortSignal) => Promise<"delivered" | "gone">;
  // How long to wait before each retry of a failed model call or post.
  delays?: readonly number[];
  // How long one post may take before it counts as failed.
  postDeadline?: number;
}

export const POST_DEADLINE_MS = 60_000;

// Emits "saved" after each save, "failure" with the message of each failed
// model call, "gaveUp" with a root's notice that it stopped trying after its
// model kept failing, and "notice" with the notice that a reply to the parent
// couldn't be sent.
export class Agent extends EventEmitter {
  readonly #o: AgentOptions & { delays: readonly number[] };
  readonly #specs: ToolSpec[];
  #started = false;
  #held: boolean;
  #running = false;
  #loop: Promise<void> = Promise.resolve();
  #gaveUp?: string;
  #unsent?: string;
  #posting = false;
  #outbox: Promise<void> = Promise.resolve();

  constructor(options: AgentOptions) {
    super();
    this.#o = { delays: RETRY_DELAYS_MS, ...options };
    this.#specs = options.tools.map(({ name, description, inputSchema }) => ({ name, description, inputSchema }));
    this.#held = options.wake !== undefined && !options.store.woken(options.wake);
  }

  // The notice watchers should see: that a root gave up, or that a reply to
  // the parent is stuck in the outbox.
  get notice(): string | undefined {
    return this.#gaveUp ?? this.#unsent;
  }

  // Whether the notice is a root's that it gave up.
  get gaveUp(): boolean {
    return this.#gaveUp !== undefined;
  }

  // Posts the outbox, settles the batch a stop interrupted, gives each job
  // still outstanding its message, since its request died with the agent's
  // last process, then runs unless the start is held. Those messages don't
  // end the hold, so they reach the model with the waking message.
  start() {
    const { store } = this.#o;
    this.#post();
    outstandingCalls(store.load()).forEach((call, i) => this.#result(call, i === 0 ? INTERRUPTED : NOT_RUN_STOPPED));
    // A job whose message already waits in the inbox reported before the
    // stop, or was reported lost at an earlier start.
    const reported = new Set(store.inbox().map((m) => m.from));
    for (const job of store.owed().filter(isJob)) if (!reported.has(job.id)) store.accept({ from: job.id, text: jobEnded(job.label!, LOST) });
    this.#started = true;
    this.#kick();
  }

  // Saves a message to the inbox, ending any hold. An empty one that arrives
  // after a turn ended in an answer is dropped, since the agent has moved on.
  accept(message: Inbound) {
    const empty = message.text === "";
    const discard = empty && answered(this.#o.store.load());
    this.#o.store.accept(message, this.#held ? this.#o.wake : undefined, discard);
    this.#held = false;
    // A message makes a root that gave up try again.
    if (!empty) this.#gaveUp = undefined;
    this.#kick();
  }

  // Resolves once the loop has nothing left to do and the outbox nothing it
  // can post.
  async idle(): Promise<void> {
    await this.#loop;
    await this.#outbox;
  }

  #kick() {
    if (!this.#started || this.#held || this.#running) return;
    this.#loop = this.#run().catch((error) => void this.emit("failure", message(error)));
  }

  async #run() {
    this.#running = true;
    try {
      const { store, model, instructions, delays } = this.#o;
      let failures = 0;
      for (;;) {
        await this.#settle();
        if (store.deliver(this.#o.parent, outstanding) > 0) this.#saved();
        const items = store.load();
        if (!needsModel(items)) {
          // After a note, an empty message waits to go with the next one.
          if (answered(items)) store.dropEmpty();
          return;
        }

        let response: Item[];
        try {
          response = await model.next(this.#forModel(items), this.#specs, instructions);
        } catch (error) {
          this.emit("failure", message(error));
          if (failures === delays.length) {
            // A message that arrived during the retries is tried in full,
            // so the agent gives up only with none waiting.
            if (!hasMessage(store)) {
              await this.#giveUp(message(error));
              // One that arrived while it gave up resumes the work.
              if (!hasMessage(store)) return;
            }
            failures = 0;
          } else {
            await sleep(delays[failures++]!);
          }
          continue;
        }
        failures = 0;
        if (response.some((item) => item.type === "tool_call")) {
          store.save(response);
          this.#saved();
          continue;
        }
        // The turn ends, in a note while anything is outstanding, and
        // otherwise in an answer, whose final text is the reply. A response
        // with no message, such as reasoning alone, ends it with an empty
        // one, so the end is on the event stream and isn't run again.
        const reply = response.map((item) => (item.type === "message" && item.role === "assistant" ? item.text : "")).join("").trim();
        const ended: Item[] = response.some(isAssistant) ? response : [...response, { type: "message", role: "assistant", text: "" }];
        store.endTurn(ended, this.#o.post ? reply : undefined);
        this.#saved();
        if (!hasMessage(store)) return;
      }
    } finally {
      this.#running = false;
    }
  }

  // Runs the outstanding calls in order, saving each result before the next
  // starts.
  async #settle() {
    for (const call of outstandingCalls(this.#o.store.load())) this.#result(call, await runTool(this.#o.tools, call));
  }

  // The conversation as the model sees it: the parent's messages have no sender.
  #forModel(items: Item[]): Item[] {
    const { parent } = this.#o;
    return items.map((item) => (item.type === "message" && item.role === "user" && item.from === parent ? { ...item, from: "" } : item));
  }

  async #giveUp(error: string) {
    const text = `My model is failing, so I've stopped working. Error: ${error}. Message me to try again.`;
    if (this.#o.post) {
      this.#o.store.queue(text);
      return this.#post();
    }
    this.#gaveUp = text;
    this.emit("gaveUp", text);
  }

  #result(call: ToolCall, output: string) {
    this.#o.store.save([{ type: "tool_result", callId: call.id, output }]);
    this.#saved();
  }

  #saved() {
    this.emit("saved");
    this.#post();
  }

  // Posts the outbox to the parent, in order, unless a post is under way. An
  // entry that fails every retry stays, and the next save or start tries again.
  #post() {
    if (this.#posting || !this.#o.post) return;
    this.#outbox = this.#drain();
  }

  async #drain() {
    const { store, post, delays, postDeadline = POST_DEADLINE_MS } = this.#o;
    this.#posting = true;
    try {
      for (let next = store.outbox()[0]; next !== undefined; next = store.outbox()[0]) {
        for (let failures = 0; ; failures++) {
          try {
            await attempt(post!, next.text, postDeadline);
            break;
          } catch (error) {
            if (failures === delays.length) {
              this.#unsent = `A reply to my parent couldn't be sent. It stays in my outbox, and is sent again after my next step or start. Error: ${message(error)}.`;
              this.emit("notice", this.#unsent);
              return;
            }
            await new Promise((resolve) => setTimeout(resolve, delays[failures]!));
          }
        }
        store.sent(next.seq);
      }
      this.#unsent = undefined;
    } finally {
      this.#posting = false;
    }
  }
}

// One post, failed once its deadline passes, even by a post that ignores the
// signal, so an unanswered request can't hold the outbox.
async function attempt(post: NonNullable<AgentOptions["post"]>, text: string, deadline: number) {
  const signal = AbortSignal.timeout(deadline);
  const expired = new Promise<never>((_, reject) => {
    signal.addEventListener("abort", () => reject(new Error(`no answer within ${deadline / 1000} seconds`)), { once: true });
  });
  expired.catch(() => {});
  return Promise.race([post(text, signal), expired]);
}

type ToolCall = Extract<Item, { type: "tool_call" }>;
type ToolResult = Extract<Item, { type: "tool_result" }>;

// The tool calls of the most recent model response that have no saved
// result, matched by ID. The conversation ends with that response, then the
// results saved so far, since messages are delivered only once every call
// has its result.
export function outstandingCalls(items: readonly Item[]): ToolCall[] {
  const answered = new Set<string>();
  let end = items.length;
  while (end > 0 && items[end - 1]!.type === "tool_result") answered.add((items[--end] as ToolResult).callId);
  let start = end;
  while (start > 0 && fromModel(items[start - 1]!)) start--;
  return items.slice(start, end).filter((item): item is ToolCall => item.type === "tool_call" && !answered.has(item.id));
}

const fromModel = (item: Item) => item.type === "tool_call" || (item.type === "message" && item.role === "assistant");

// Whether the conversation awaits the model: it has something the model
// hasn't answered yet.
function isAssistant(item: Item): boolean {
  return item.type === "message" && item.role === "assistant";
}

function needsModel(items: readonly Item[]): boolean {
  const last = items.at(-1);
  return last !== undefined && !(last.type === "message" && last.role === "assistant");
}

// Whether the agent's last turn ended in an answer, and it has started no
// other.
function answered(items: readonly Item[]): boolean {
  const last = items.at(-1);
  return last !== undefined && last.type === "message" && last.role === "assistant" && last.note !== true;
}

// Whether the inbox holds a message that isn't empty.
function hasMessage(store: Store): boolean {
  return store.inbox().some((m) => m.text !== "");
}

async function runTool(tools: readonly Tool[], call: ToolCall): Promise<string> {
  const tool = tools.find((t) => t.name === call.name);
  if (tool === undefined) return `Error: unknown tool "${call.name}"`;
  try {
    // Nothing cancels a call once it runs, so its signal never fires.
    return await tool.run(call.input, new AbortController().signal);
  } catch (error) {
    return `Error: ${message(error)}`;
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
