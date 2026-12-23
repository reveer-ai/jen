// A root's thread: its conversation with the owner, as the full-screen view
// shows it. It's built from pages of the conversation read backwards and the
// root's stream, each item kept only as a mark of what the thread needs, and
// holds the owner's messages, the root's replies and its notices that it gave
// up. Responses, the rule that finds a reply, is shared with follow.

import type { Item } from "./api.ts";

// An item as the thread keeps it: its position, and the text of an owner's
// message or the root's own text. Tool results, which can be whole files,
// and every other item are kept only as what kind they are.
export type Mark = { seq: number; kind: "owner" | "text"; text: string } | { seq: number; kind: "call" | "other" };

export function mark(seq: number, item: Item): Mark {
  if (item.type === "tool_call") return { seq, kind: "call" };
  if (item.type !== "message") return { seq, kind: "other" };
  if (item.role === "assistant") return { seq, kind: "text", text: item.text };
  return item.from === "owner" ? { seq, kind: "owner", text: item.text } : { seq, kind: "other" };
}

// One model response: its text, whether it called a tool, and the position
// of its last item.
export interface Response {
  text: string;
  called: boolean;
  seq: number;
}

// Reads whole responses: a response is a run of the agent's text and tool
// calls, saved in one step, and whole once another item or a synced follows
// it. A response with no tool call ends the agent's turn, and its text is a
// reply.
export class Responses {
  #open?: Response;

  // Takes the next item, answering the response it ends, if any.
  add(m: Mark): Response | undefined {
    if (m.kind !== "text" && m.kind !== "call") return this.end();
    this.#open ??= { text: "", called: false, seq: m.seq };
    if (m.kind === "text") this.#open.text += m.text;
    else this.#open.called = true;
    this.#open.seq = m.seq;
    return undefined;
  }

  // A synced: the response arriving, if any, is whole.
  end(): Response | undefined {
    const ended = this.#open;
    this.#open = undefined;
    return ended;
  }
}

export type Entry =
  // pending: sent from this view and accepted, but not yet taken in.
  | { kind: "owner"; text: string; seq?: number; pending?: true }
  // text is "" for a reply with no text. working: the root is still working.
  | { kind: "reply"; text: string; seq: number; working?: true }
  | { kind: "gaveUp"; text: string };

// A message sent from the view, until it's found in the conversation.
export interface Pending {
  readonly text: string;
}

interface Sent extends Pending {
  // The thread's last position when it was sent, or undefined before the
  // first read.
  after?: number;
  accepted: boolean;
}

export class Thread {
  // What's been read, in order, from the first position read to the last.
  #marks: Mark[] = [];
  #read = false;
  // Whether the conversation's first item has been read.
  #start = false;
  // The position through which every response is whole.
  #whole = 0;
  #working = false;
  // Each notice that the root gave up, after the position it came at.
  #notices: { after: number; text: string }[] = [];
  #sent: Sent[] = [];
  #entries?: Entry[];

  // Whether the latest page has been read.
  get read(): boolean {
    return this.#read;
  }
  get start(): boolean {
    return this.#start;
  }
  // The first position read, which the next earlier page is read before.
  get first(): number | undefined {
    return this.#marks[0]?.seq;
  }
  // The last position read, which the stream opens after.
  get last(): number | undefined {
    return this.#marks.at(-1)?.seq;
  }

  // The latest page, of at most limit items, read as the thread starts. A
  // page shorter than asked holds the conversation's start.
  latest(items: { seq: number; item: Item }[], limit: number) {
    if (this.#read) return;
    this.#read = true;
    this.#marks = items.map(({ seq, item }) => mark(seq, item));
    this.#start = items.length < limit;
    this.#whole = Math.max(this.#whole, this.last ?? 0);
    // A message sent before there was a thread is the last such message in
    // this page, or the first after it.
    for (const sent of this.#sent) {
      if (sent.after !== undefined) continue;
      const found = this.#marks.findLast((m) => m.kind === "owner" && m.text === sent.text);
      sent.after = found ? found.seq - 1 : (this.last ?? 0);
    }
    this.#changed();
  }

  // The page before the first position read.
  earlier(items: { seq: number; item: Item }[], limit: number) {
    const first = this.first;
    const before = first === undefined ? items : items.filter((x) => x.seq < first);
    this.#marks = [...before.map(({ seq, item }) => mark(seq, item)), ...this.#marks];
    if (items.length < limit) this.#start = true;
    this.#changed();
  }

  // An item from the stream, after the last position read.
  item(seq: number, item: Item) {
    if (seq <= (this.last ?? 0)) return;
    this.#marks.push(mark(seq, item));
    this.#changed();
  }

  // A synced from the stream: every response up to seq is whole, and whether
  // the root is working.
  synced(seq: number, working: boolean) {
    this.#whole = Math.max(this.#whole, seq);
    this.#working = working;
    this.#changed();
  }

  // The root stopped, so it isn't working.
  stopped() {
    this.#working = false;
    this.#changed();
  }

  // A notice that the root gave up, which every stream opened while it stays
  // given up sends, so it's kept once.
  gaveUp(text: string) {
    const last = this.entries().findLast((e) => !(e.kind === "owner" && e.pending));
    if (last?.kind === "gaveUp" && last.text === text) return;
    this.#notices.push({ after: this.last ?? 0, text });
    this.#changed();
  }

  // A message sent from the view as Enter is pressed. It shows once
  // accepted, until the first owner message with its text after the thread's
  // last position now is found, whether that's read before or after.
  send(text: string): Pending {
    const sent: Sent = { text, after: this.#read ? (this.last ?? 0) : undefined, accepted: false };
    this.#sent.push(sent);
    this.#changed();
    return sent;
  }
  accept(p: Pending) {
    (p as Sent).accepted = true;
    this.#changed();
  }
  refuse(p: Pending) {
    this.#sent = this.#sent.filter((s) => s !== p);
    this.#changed();
  }

  // The thread's entries, oldest first.
  entries(): Entry[] {
    return (this.#entries ??= this.#build());
  }

  #changed() {
    this.#entries = undefined;
    // A sent message found in what's been read is shown from there.
    const claimed = new Set<number>();
    this.#sent = this.#sent.filter((sent) => {
      if (sent.after === undefined) return true;
      const found = this.#marks.find((m) => m.seq > sent.after! && m.kind === "owner" && m.text === sent.text && !claimed.has(m.seq));
      if (!found) return true;
      claimed.add(found.seq);
      return false;
    });
  }

  #build(): Entry[] {
    const out: Entry[] = [];
    const responses = new Responses();
    const notices = [...this.#notices];
    const reply = (r: Response | undefined) => {
      if (!r || r.called) return;
      const text = r.text.trim();
      // A reply with no text answers only the owner's message before it, and
      // one with nothing before it read yet waits until there is.
      if (text === "" && out.at(-1)?.kind !== "owner") return;
      out.push({ kind: "reply", text, seq: r.seq });
    };
    let i = 0;
    // A page read backwards may start partway through a response, missing
    // whether its earlier items called a tool, so its leading run waits for
    // the page before it.
    if (!this.#start) while (i < this.#marks.length && (this.#marks[i]!.kind === "text" || this.#marks[i]!.kind === "call")) i++;
    for (; i < this.#marks.length; i++) {
      const m = this.#marks[i]!;
      while (notices.length > 0 && notices[0]!.after < m.seq) out.push({ kind: "gaveUp", text: notices.shift()!.text });
      reply(responses.add(m));
      if (m.kind === "owner") out.push({ kind: "owner", text: m.text, seq: m.seq });
    }
    if ((this.last ?? 0) <= this.#whole) reply(responses.end());
    for (const notice of notices) out.push({ kind: "gaveUp", text: notice.text });
    for (const sent of this.#sent) if (sent.accepted) out.push({ kind: "owner", text: sent.text, pending: true });
    const last = out.at(-1);
    if (this.#working && last?.kind === "reply") out[out.length - 1] = { ...last, working: true };
    return out;
  }
}
