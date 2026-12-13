// The agent's loop. All of its state is in its store: whether it has work, and
// what that work is, is read from the conversation and the inbox, so a
// restart resumes exactly where the last saved step left off. One step
// settles the outstanding tool calls, delivers the inbox, then calls the model.
// A turn's final text is the agent's reply to its parent, posted from the
// store's outbox, whether or not anything it started is still outstanding:
// what's outstanding wakes it again when it reports. A wait call is answered by the loop from the inbox, and
// while it's open the loop holds nothing in memory. So is a command run in
// the foreground: its call stays open until its job's result arrives, or,
// when any other message arrives first, it's answered that the job carries on
// in the background, and the message follows on its own.

import { EventEmitter } from "node:events";
import type { Item, Json, Model, ToolSpec } from "./model/port.ts";
import { endsDebtOnDelivery, isJob, type Inbound, type Owed, type Store } from "./store.ts";

export interface Tool extends ToolSpec {
  // Runs the tool. Once signal fires, its result is no longer wanted. A
  // result that's a job leaves the call open until the job ends.
  run(input: Json, signal: AbortSignal): Promise<string | Held>;
  // Undoes what a run a stop cut short may have left half done. It can run
  // again if the agent stops before saving the interrupted result.
  interrupted?(input: Json): void;
}

// A tool's result that's still to come: the job whose message answers it.
export interface Held {
  job: string;
}

// What a held call's result says once a message ends it before its job does:
// only what happened to the call. The message follows on its own, and after it
// the status line, which says what's outstanding and that it still wakes the
// agent.
export const MOVED = (job: string) => `This command is still running, as ${job}, now in the background, since a message arrived. Don't run it again.`;

export const WAIT: ToolSpec = {
  name: "wait",
  description:
    "Wait for the next messages to arrive. Call it when you can't go on until someone answers, usually a sub-agent you've sent work to or a job you started. Any message ends the wait: a reply, a job's result, a message from your parent, or one from the runtime. The messages follow its result. Call it again if you're still waiting on others.",
  inputSchema: { type: "object", properties: {} },
};

export const INTERRUPTED = "Error: interrupted before its result was saved, so whether it took effect is unknown.";
export const NOT_RUN_STOPPED = "Error: not run, because the agent was stopped first. Call it again if it's still wanted.";
export const WAITED = "Error: you already waited in this batch.";
export const STILL_WORKING = (ids: readonly string[]) => `Still working: ${ids.join(", ")}.`;
export const ALL_REPLIED = "Every sub-agent and job you started has reported back. Their messages follow. When your result is ready, end your turn with it as text, without calling a tool.";
// A wait's result when messages ended it and something is still outstanding.
export const ARRIVED = "Messages arrived. They follow.";
export const NOTHING_TO_WAIT_FOR = "Nothing to wait for: no sub-agent or job is outstanding.";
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
// The line that follows a message from an agent while anything is
// outstanding: answer it now rather than wait.
export function answerNow(owed: readonly Owed[]): string {
  const ids = owed.map((o) => o.id);
  const wakes = ids.length === 1 ? `${ids[0]}, which still wakes you when it ends` : `${ids.join(", ")}, which still wake you as each ends`;
  return `If you can answer a question now, reply with the answer without calling wait. Report the result separately when it's ready: ending your turn doesn't stop ${wakes}.`;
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
  // Offers the model the wait tool, answered by the loop.
  wait?: boolean;
  // Posts an outbox entry to the parent, with whether the agent was still
  // working as it replied, and resolves "gone" when the parent no longer
  // exists. signal aborts the attempt once its deadline passes. A root agent
  // has none: its parent, the owner, reads its replies on its event stream.
  post?: (text: string, signal: AbortSignal, working: boolean) => Promise<"delivered" | "gone">;
  // How long to wait before each retry of a failed model call or post.
  delays?: readonly number[];
  // How long one post may take before it counts as failed.
  postDeadline?: number;
  // How long after a post fails every retry the outbox is tried again, and
  // after a failed ask the sub-agents are asked about again.
  later?: number;
  // What each of these sub-agents, which owe the agent a reply, says if it
  // can't give one, being stopped or gone. Rejects if the runtime can't say.
  // Asked as the agent starts, when check() is called, and a later after
  // each check.
  unreachable?: (ids: readonly string[]) => Promise<Inbound[]>;
  // The sub-agent a saved tool call acts on, if any. A check doesn't report a
  // sub-agent such a call may have started, stopped or deleted since it looked.
  targets?: (item: Item) => string | undefined;
}

export const POST_DEADLINE_MS = 60_000;
// An outbox entry that fails every retry is tried again this often, and the
// sub-agents that owe a reply are asked about this often, so a reply reaches a
// parent waiting on it, and a sub-agent that can't reply is found, even when
// nothing else happens here.
export const LATER_MS = 60_000;

// Emits "saved" after each save, "failure" with the message of each failed
// model call, "gaveUp" with a root's notice that it stopped trying after its
// model kept failing, and "notice" with the notice that a reply to the parent
// couldn't be sent.
export class Agent extends EventEmitter {
  readonly #o: AgentOptions & { delays: readonly number[] };
  readonly #specs: ToolSpec[];
  #started = false;
  #closed = false;
  #held: boolean;
  #running = false;
  #loop: Promise<void> = Promise.resolve();
  #gaveUp?: string;
  // Whether the agent gave up on its model, until a non-empty message arrives.
  #stalled = false;
  #unsent?: string;
  #posting = false;
  #outbox: Promise<void> = Promise.resolve();
  #asking: Promise<void> = Promise.resolve();
  #checking = false;
  #again = false;
  #later?: NodeJS.Timeout;
  #modelStep?: { report?: () => void };

  constructor(options: AgentOptions) {
    super();
    this.#o = { delays: RETRY_DELAYS_MS, ...options };
    this.#specs = options.tools.map(({ name, description, inputSchema }) => ({ name, description, inputSchema }));
    if (options.wait) this.#specs.push(WAIT);
    this.#held = options.wake !== undefined && !options.store.woken(options.wake);
  }

  // The notice watchers should see: that a root gave up, or that a reply to
  // the parent is stuck in the outbox.
  get notice(): string | undefined {
    return this.#gaveUp ?? this.#unsent;
  }

  // Whether the agent is working: in a turn, with messages waiting, or with a
  // job or sub-agent it started still outstanding. An agent held until a
  // message arrives, or that gave up on its model, isn't.
  get working(): boolean {
    if (this.#held || this.#stalled) return false;
    const { store } = this.#o;
    const last = store.before(undefined, 1).map((e) => e.item);
    return store.owed().length > 0 || hasMessage(store) || (last.length > 0 && !ended(last));
  }

  // Whether the notice is a root's that it gave up.
  get gaveUp(): boolean {
    return this.#gaveUp !== undefined;
  }

  // Posts the outbox, settles the batch a stop interrupted, gives each job
  // still outstanding its message, since its request died with the agent's
  // last process, then runs unless the start is held. Those messages don't
  // end the hold, so they reach the model with the waking message. An open
  // wait that's the batch's only call stays open.
  start() {
    const { store } = this.#o;
    this.#post();
    // A held call stays open, and its job's lost message answers it.
    const held = new Set(store.owed().flatMap((o) => (o.call === undefined ? [] : [o.call])));
    const calls = this.#order(outstandingCalls(store.load())).filter((call) => !held.has(call.id));
    const cut = calls[0];
    if (cut !== undefined && !(calls.length === 1 && this.#isWait(cut))) {
      // Clean up before saving any result, so another stop retries cleanup
      // of the same call. Save the batch together so no skipped call becomes
      // the first outstanding one on the next start.
      this.#o.tools.find((t) => t.name === cut.name)?.interrupted?.(cut.input);
      store.save(calls.map((call, i) => ({ type: "tool_result", callId: call.id, output: i === 0 ? INTERRUPTED : NOT_RUN_STOPPED })));
      this.#saved();
    }
    // A job whose message already waits in the inbox reported before the
    // stop, or was reported lost at an earlier start.
    const reported = new Set(store.inbox().map((m) => m.from));
    for (const job of store.owed().filter(isJob)) if (!reported.has(job.id)) store.accept({ from: job.id, text: jobEnded(job.label!, LOST) });
    this.#started = true;
    this.#kick();
    this.#asking = this.#ask();
  }

  // Ends the agent's timers: no later check and no later retry of the
  // outbox. The process ending does the same, so only tests need it.
  close() {
    this.#closed = true;
    clearTimeout(this.#later);
  }

  // Checks now on the sub-agents that owe a reply, as when the runtime says
  // one stopped or was deleted. A check under way is followed by another, so
  // what changed during it is seen.
  check() {
    if (!this.#started || this.#closed) return;
    if (this.#checking) this.#again = true;
    else void this.#ask();
  }

  // Asks about the sub-agents that owe a reply as the agent starts, when
  // check() is called, and a minute after each check ends, since a nudge can
  // be lost, and one stopped with the agent gets none.
  async #ask() {
    const { unreachable, later = LATER_MS } = this.#o;
    if (!unreachable) return;
    clearTimeout(this.#later);
    this.#checking = true;
    try {
      do {
        this.#again = false;
        try {
          await this.#askOnce(unreachable);
        } catch {
          // Asked again a minute from now.
        }
      } while (this.#again && !this.#closed);
    } finally {
      this.#checking = false;
    }
    if (Number.isFinite(later) && !this.#closed) this.#later = setTimeout(() => this.check(), later).unref();
  }

  // Saves a message from each sub-agent that owes a reply and can't give it,
  // stopped or gone, unless it no longer owes one or a message from it that
  // ends its debt already waits. Like a lost job's message, it doesn't end a
  // hold.
  async #askOnce(unreachable: NonNullable<AgentOptions["unreachable"]>) {
    const { store } = this.#o;
    const owing = store.owed().filter((o) => !isJob(o)).map((o) => o.id);
    if (owing.length === 0) return;
    const target = this.#o.targets ?? (() => undefined);
    // A call can start a stopped sub-agent or end what it owes. Exclude its
    // target if the call was pending at lookup start or has been saved since.
    const position = store.before(undefined, 1)[0]?.seq ?? 0;
    const pending = new Set(outstandingCalls(store.load()).map(target));
    const asked = new Set(owing.filter((id) => !pending.has(id)));
    if (asked.size === 0) return;
    const found = await unreachable([...asked]);
    const report = () => {
      if (found.length === 0) return;
      for (const { item } of store.after(position)) {
        const acted = target(item);
        if (acted !== undefined) asked.delete(acted);
      }
      const still = new Set(store.owed().map((o) => o.id));
      const ending = new Set(store.inbox().filter(endsDebtOnDelivery).map((m) => m.from));
      const told = found.filter((m) => asked.has(m.from) && still.has(m.from) && !ending.has(m.from));
      for (const m of told) store.accept(m);
      if (told[0]) this.#received(told[0]);
    };
    // An unsaved response can still introduce a call on the child.
    // Keep the latest successful lookup for the model step's checkpoint.
    if (this.#modelStep) this.#modelStep.report = report;
    else report();
  }

  #finishModelStep() {
    const report = this.#modelStep?.report;
    this.#modelStep = undefined;
    try {
      report?.();
    } catch {
      // Tried again by the next check, as with an immediate report.
    }
  }

  // Saves a message to the inbox, ending any hold. An empty one that arrives
  // after the turn ended is dropped, since the agent has moved on.
  accept(message: Inbound) {
    const empty = message.text === "";
    const discard = empty && ended(this.#o.store.load());
    this.#o.store.accept(message, this.#held ? this.#o.wake : undefined, discard);
    this.#held = false;
    this.#received(message);
  }

  #received(message: Inbound) {
    // A message makes an agent that gave up try again. An empty one doesn't,
    // but one that ends the last of its work tells its parent so.
    if (message.text !== "") {
      this.#gaveUp = undefined;
      this.#stalled = false;
    } else if (this.#stalled && this.#o.store.dropEmpty()) this.#post();
    // Watchers see the change in whether the agent is working.
    this.emit("saved");
    this.#kick();
  }

  // Resolves once the first ask about sub-agents is done, the loop has nothing
  // left to do, and the outbox nothing it can post.
  async idle(): Promise<void> {
    await this.#asking;
    await this.#loop;
    await this.#outbox;
  }

  #kick() {
    if (!this.#started || this.#held || this.#running || this.#stalled) return;
    this.#loop = this.#run().catch((error) => void this.emit("failure", message(error)));
  }

  async #run() {
    this.#running = true;
    try {
      const { store, model, instructions, delays } = this.#o;
      let failures = 0;
      for (;;) {
        // The open wait is checked with no await before the return, so a
        // message accepted after the check starts the loop again.
        const wait = await this.#settle();
        if (!this.#close()) return;
        if (wait !== undefined && !this.#answer(wait)) return;
        if (store.deliver(this.#o.parent, (owed, messages) => this.#status(outstanding(owed), owed, messages)) > 0) this.#saved();
        const items = store.load();
        if (!needsModel(items)) {
          // An empty message never wakes the agent, though one that ends
          // what it was working on is passed on to its parent.
          if (ended(items) && store.dropEmpty()) this.#saved();
          return;
        }

        let response: Item[];
        this.#modelStep = {};
        try {
          response = await model.next(this.#forModel(items), this.#specs, instructions);
        } catch (error) {
          this.#finishModelStep();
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
          this.#finishModelStep();
          this.#saved();
          continue;
        }
        // The turn ends, and its final text is the reply. A response with no
        // message, such as reasoning alone, ends it with an empty one, so the
        // end is on the event stream and isn't run again.
        const reply = response.map((item) => (item.type === "message" && item.role === "assistant" ? item.text : "")).join("").trim();
        const turn: Item[] = response.some(isAssistant) ? response : [...response, { type: "message", role: "assistant", text: "" }];
        store.endTurn(turn, this.#o.post ? reply : undefined);
        this.#finishModelStep();
        this.#saved();
        if (!hasMessage(store)) return;
      }
    } finally {
      this.#modelStep = undefined;
      this.#running = false;
    }
  }

  // Runs the outstanding calls in order, saving each result before the next
  // starts, or holding the call open on its job, and returns the batch's wait
  // for the caller to answer.
  async #settle(): Promise<ToolCall | undefined> {
    const { store } = this.#o;
    const held = new Set(store.owed().flatMap((o) => (o.call === undefined ? [] : [o.call])));
    const calls = this.#order(outstandingCalls(store.load())).filter((call) => !held.has(call.id));
    const waits = calls.filter((call) => this.#isWait(call));
    for (const call of calls.filter((call) => !this.#isWait(call))) {
      const result = await runTool(this.#o.tools, call);
      if (typeof result === "string") this.#result(call, result);
      else store.hold(result.job, call.id);
    }
    for (const extra of waits.slice(1)) this.#result(extra, WAITED);
    return waits[0];
  }

  // Answers each held call whose job has ended from the job's message. Once
  // any other message that isn't empty arrives, answers the rest that their
  // jobs carry on in the background. Returns whether no call is still held.
  #close(): boolean {
    const { store } = this.#o;
    const held = store.owed().filter((o) => o.call !== undefined);
    if (held.length === 0) return true;
    const ended = new Set(store.inbox().map((m) => m.from));
    const open = held.filter((o) => !ended.has(o.id));
    for (const o of held) if (ended.has(o.id)) store.answerCall(o.id);
    if (open.length > 0 && hasMessage(store)) for (const o of open) store.release(o.id, MOVED(o.id));
    else if (open.length > 0) {
      if (open.length < held.length) this.#saved();
      return false;
    }
    this.#saved();
    return true;
  }

  // Answers a wait once the inbox holds a non-empty message, or once nothing
  // is outstanding, and delivers the inbox after it, so a message reaches the
  // model as a message however it arrives. Returns whether it answered.
  #answer(call: ToolCall): boolean {
    const { store, parent } = this.#o;
    if (store.owed().length > 0 && !hasMessage(store)) return false;
    store.answerWait(
      call.id,
      parent,
      (messages, owed) => (messages.length === 0 ? NOTHING_TO_WAIT_FOR : owed.length > 0 ? ARRIVED : ALL_REPLIED),
      (owed, messages) => this.#status(outstanding(owed), owed, messages),
    );
    this.#saved();
    return true;
  }

  // A status line, followed, when messages hold one from an agent, which may
  // ask something, by the line that says to answer it now.
  #status(line: string, owed: readonly Owed[], messages: readonly Inbound[]): string {
    const asks = messages.some((m) => m.text !== "" && m.from !== "runtime" && !/^job-\d+$/.test(m.from));
    return asks ? `${line} ${answerNow(owed)}` : line;
  }

  // The order the loop runs a batch's calls in: its waits after the rest.
  #order(calls: ToolCall[]): ToolCall[] {
    return [...calls.filter((call) => !this.#isWait(call)), ...calls.filter((call) => this.#isWait(call))];
  }

  #isWait(call: ToolCall): boolean {
    return this.#o.wait === true && call.name === WAIT.name;
  }

  // The conversation as the model sees it: the parent's messages have no
  // sender, and so no sender's name.
  #forModel(items: Item[]): Item[] {
    const { parent } = this.#o;
    return items.map((item) => {
      if (!(item.type === "message" && item.role === "user" && item.from === parent)) return item;
      const { fromName: _name, ...rest } = item;
      return { ...rest, from: "" };
    });
  }

  async #giveUp(error: string) {
    const text = `My model is failing, so I've stopped working. Error: ${error}. Message me to try again.`;
    this.#stalled = true;
    if (this.#o.post) {
      this.#o.store.queue(text);
      // Watchers see that it stopped working.
      this.emit("saved");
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
  // entry that fails every retry stays, and is tried again after later,
  // or at the next save or start if that comes first.
  #post() {
    if (this.#posting || !this.#o.post) return;
    this.#outbox = this.#drain();
  }

  async #drain() {
    const { store, post, delays, postDeadline = POST_DEADLINE_MS, later = LATER_MS } = this.#o;
    this.#posting = true;
    try {
      for (let next = store.outbox()[0]; next !== undefined; next = store.outbox()[0]) {
        for (let failures = 0; ; failures++) {
          try {
            await attempt(post!, next.text, next.working === true, postDeadline);
            break;
          } catch (error) {
            if (failures === delays.length) {
              this.#unsent = `A reply to my parent couldn't be sent. It stays in my outbox, and is tried again every minute. Error: ${message(error)}.`;
              this.emit("notice", this.#unsent);
              if (Number.isFinite(later)) setTimeout(() => this.#closed || this.#post(), later).unref();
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
async function attempt(post: NonNullable<AgentOptions["post"]>, text: string, working: boolean, deadline: number) {
  const signal = AbortSignal.timeout(deadline);
  const expired = new Promise<never>((_, reject) => {
    signal.addEventListener("abort", () => reject(new Error(`no answer within ${deadline / 1000} seconds`)), { once: true });
  });
  expired.catch(() => {});
  return Promise.race([post(text, signal, working), expired]);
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

function isAssistant(item: Item): boolean {
  return item.type === "message" && item.role === "assistant";
}

// Whether the conversation awaits the model: it has something the model
// hasn't answered yet.
function needsModel(items: readonly Item[]): boolean {
  const last = items.at(-1);
  return last !== undefined && !(last.type === "message" && last.role === "assistant");
}

// Whether the agent's last turn has ended, and it has started no other.
function ended(items: readonly Item[]): boolean {
  const last = items.at(-1);
  return last !== undefined && last.type === "message" && last.role === "assistant";
}

// Whether the inbox holds a message that isn't empty.
function hasMessage(store: Store): boolean {
  return store.inbox().some((m) => m.text !== "");
}

async function runTool(tools: readonly Tool[], call: ToolCall): Promise<string | Held> {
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
