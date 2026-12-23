// jen's live view of a root and the agents under it, drawn in place at the
// bottom of the terminal on stderr, without a screen of its own, for jen
// @<name> <message> until the reply. Its layout is a pure function from
// state to lines, Display writes the lines, and openView runs them against a
// watcher. The agents' lines and the message line's keys are shared with the
// full-screen view of jen and jen @<name> (screen.ts).

import type { Action, Watched } from "./watch.ts";

// ---------------------------------------------------------------- layout

// The tree the view draws: a Watcher, or a test's stand-in.
export interface Tree {
  roots(): Watched[];
  children(id: string): Watched[];
}

// The full-screen view's message line: what's typed, and a refusal or list of
// matches shown under it until the next key.
export interface Line {
  input: string;
  note: string;
  // Inside a bracketed paste.
  pasting: boolean;
  // The start of a paste's marker the last chunk ended in, read with the
  // next, so a marker split between reads is still seen.
  pending?: string;
  // A message is being sent, so Enter waits.
  sending?: boolean;
}

export const emptyLine = (): Line => ({ input: "", note: "", pasting: false });

export interface FrameOptions {
  columns: number;
  rows: number;
  now: number;
  // Whether keys reach the view. Without them, only Ctrl-C leaves it.
  keys?: boolean;
}

export const DIM = "2";
export const BOLD = "1";
const CYAN = "36";
export const YELLOW = "33";
export const RED = "31";
export const REVERSE = "7";
export const SPINNER = "⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏";
// How often the spinner turns, and the view is drawn while an agent works.
export const FRAME_MS = 80;

// A run of text, styled with an SGR code or not.
export interface Seg {
  t: string;
  s?: string;
}
export const seg = (t: string, s?: string): Seg => ({ t, s });
// Text as it may reach the terminal: each tab as the spaces to the next stop
// of eight, and no other control character, which would move the cursor or
// write a sequence of its own. Line breaks stay.
export function printable(text: string): string {
  return text
    .split("\n")
    .map((line) => {
      let out = "";
      for (const ch of line) {
        if (ch === "\t") out += " ".repeat(8 - ([...out].length % 8));
        else if (!/[\x00-\x1f\x7f-\x9f]/.test(ch)) out += ch;
      }
      return out;
    })
    .join("\n");
}
const flat = (text: string) => printable(text.replace(/\s+/g, " ")).trim();
// Width in code points: a wide character takes two columns, so a line holding
// one may be clipped by the terminal, which autowrap being off allows.
export const width = (text: string) => [...text].length;

// The view's lines: the tree, a blank line, then the hint.
export function frame(tree: Tree, o: FrameOptions): string[] {
  const cols = Math.max(20, o.columns - 1);
  // The lines after the tree, and one row to spare. A terminal too short for
  // them loses the blank line, then the tree's last lines.
  const chrome = 2;
  const compact = o.rows - chrome - 1 < 1;
  const max = Math.max(1, o.rows - (compact ? chrome / 2 : chrome) - 1);
  const rows: Seg[][] = [];
  tree.roots().forEach((root, i) => {
    if (i > 0) rows.push([]);
    block(tree, root, 0, o.now, rows);
  });
  let lines = rows;
  if (lines.length > max) lines = [...lines.slice(0, max - 1), [seg(`… ${lines.length - max + 1} more lines. Make the terminal taller to see them.`, DIM)]];
  const out = lines.map((l) => fit(l, cols));
  const gap = compact ? [] : [""];
  // A row is always spared: a frame from the terminal's top row would make
  // some terminals, tmux among them, save the screen to their scrollback
  // each time it's cleared. Only a terminal of three rows or fewer is too
  // short for one line of the tree.
  const fits = (all: string[]) => all.slice(-Math.max(1, o.rows - 1));
  return fits([...out, ...gap, fit([seg(o.keys === false ? "ctrl-c leave" : "q leave", DIM)], cols)]);
}

// How a root's own line is drawn: its name reversed while it's selected, and
// without its latest action when bare.
export interface RootLook {
  chosen?: boolean;
  bare?: boolean;
}

// An agent's line, then each running agent under it the same way, indented.
// A stopped root has nothing under it, and a stopped sub-agent doesn't show.
// rootModel is the model of the root the agent is under.
export function block(tree: Tree, a: Watched, indent: number, now: number, out: Seg[][], rootModel = a.model, look: RootLook = {}) {
  out.push(row(a, indent, now, rootModel, look));
  if (a.state === "stopped") return;
  for (const child of tree.children(a.id)) if (child.state !== "stopped") block(tree, child, indent + 2, now, out, rootModel);
}

// The agent's symbol and name, its model when it isn't its root's, how long
// it has been working while it is, and its latest action, two spaces after.
// A root is @<name>; a sub-agent shows its name plain, or its ID without one.
function row(a: Watched, indent: number, now: number, rootModel: string, look: RootLook): Seg[] {
  const stopped = a.state === "stopped";
  const working = !stopped && a.working;
  const symbol = stopped ? seg("·", DIM) : working ? seg(SPINNER[Math.floor(now / FRAME_MS) % SPINNER.length]!, CYAN) : seg("○", DIM);
  const name = a.parent === null ? seg(a.name === null ? a.id : `@${a.name}`, look.chosen ? REVERSE : stopped ? DIM : BOLD) : seg(a.name ?? a.id);
  const line = [seg(" ".repeat(indent)), symbol, seg(" "), name];
  if (a.model !== rootModel) line.push(seg(` ${a.model.slice(a.model.lastIndexOf("/") + 1)}`, DIM));
  if (working && a.since !== undefined) line.push(seg(` ${duration(now - a.since)}`, DIM));
  if (!stopped && a.latest && !look.bare) line.push(seg("  "), action(a.latest));
  return line;
}

function action(e: Action): Seg {
  switch (e.kind) {
    case "call":
      return seg(`→ ${flat(e.name)}${flat(e.text) ? ` ${flat(e.text)}` : ""}`);
    case "in":
      return seg(`← ${e.from}: ${flat(e.text)}`);
    case "text":
      return seg(flat(e.text), DIM);
    case "error":
      return seg(`! ${flat(e.text)}`, e.gaveUp ? RED : YELLOW);
  }
}

export function duration(ms: number): string {
  const s = Math.max(0, Math.floor(ms / 1000));
  if (s < 60) return `${s}s`;
  if (s < 3600) return `${Math.floor(s / 60)}m ${String(s % 60).padStart(2, "0")}s`;
  return `${Math.floor(s / 3600)}h ${String(Math.floor(s / 60) % 60).padStart(2, "0")}m`;
}

// One line of at most cols characters, cut with an ellipsis.
export function fit(segs: Seg[], cols: number): string {
  const total = segs.reduce((n, x) => n + width(x.t), 0);
  const limit = total <= cols ? Infinity : cols - 1;
  let out = "";
  let used = 0;
  for (const x of segs) {
    let chars = [...x.t];
    if (used + chars.length > limit) chars = chars.slice(0, Math.max(0, limit - used));
    if (chars.length > 0) out += x.s ? `\x1b[${x.s}m${chars.join("")}\x1b[0m` : chars.join("");
    used += chars.length;
    if (used >= limit) return `${out}…`;
  }
  return out;
}

// The message line: its end, cut from the left, so the cursor stays in view.
export function fitEnd(segs: Seg[], cols: number): string {
  const total = segs.reduce((n, x) => n + width(x.t), 0);
  const [lead, text, cursor] = segs;
  if (total <= cols || width(text!.t) === 0 || cursor!.s !== REVERSE) return fit(segs, cols);
  const chars = [...text!.t];
  const keep = Math.max(0, cols - width(lead!.t) - 2);
  return fit([lead!, seg("…"), seg(chars.slice(chars.length - keep).join("")), cursor!], cols);
}

// What's left to say when the user leaves the full-screen view: the roots
// still working, and how to watch them again.
export function leaving(roots: Watched[]): string | undefined {
  const busy = roots.filter((r) => r.state === "running" && r.working).map((r) => `@${r.name}`);
  if (busy.length === 0) return undefined;
  const names = busy.length === 1 ? busy[0]! : `${busy.slice(0, -1).join(", ")} and ${busy.at(-1)}`;
  return `${names} ${busy.length === 1 ? "is" : "are"} still working. Run jen to watch again.`;
}

// ---------------------------------------------------------------- keys

// escape is Esc with nothing typed, which the view decides what to do with;
// leave is Ctrl-C, or Ctrl-D with nothing typed.
export type KeyAction = { kind: "none" } | { kind: "send"; to: string; text: string } | { kind: "escape" } | { kind: "leave" };

export interface KeyOptions {
  // The names of the roots there are.
  roots: string[];
  // The one root shown, when only one is.
  single?: string;
}

const PASTE_START = "\x1b[200~";
const PASTE_END = "\x1b[201~";

// What a chunk of raw input does to the message line. A chunk may hold many
// keys, a paste or part of one; a send or leave ends it, and the rest of the
// chunk is dropped.
export function keys(chunk: string, line: Line, o: KeyOptions): { line: Line; action: KeyAction } {
  let { input, pasting } = line;
  let note = "";
  let pending: string | undefined;
  // A key's sequence comes in one write, so what was held is read with this
  // chunk only if the two make a paste's marker, or its start; otherwise it
  // was a key, such as Alt+[, and is dropped.
  const joined = (line.pending ?? "") + chunk;
  const data = line.pending === undefined || [PASTE_START, PASTE_END].some((m) => joined.startsWith(m) || m.startsWith(joined)) ? joined : chunk;
  const done = (action: KeyAction) => ({ line: { input, note, pasting, ...(pending === undefined ? {} : { pending }), ...(line.sending ? { sending: true } : {}) }, action });
  for (let i = 0; i < data.length; ) {
    // A paste's marker cut off by the chunk's end waits for the next. Esc
    // alone can't wait, being a key, except in a paste, where it can only
    // start the paste's end.
    if (data[i] === "\x1b" && (i + 1 < data.length || pasting) && marker(data.slice(i))) {
      pending = data.slice(i);
      break;
    }
    if (data.startsWith(PASTE_START, i)) {
      pasting = true;
      i += PASTE_START.length;
      continue;
    }
    if (data.startsWith(PASTE_END, i)) {
      pasting = false;
      i += PASTE_END.length;
      continue;
    }
    const ch = String.fromCodePoint(data.codePointAt(i)!);
    i += ch.length;
    if (pasting) {
      // A paste is text: its line breaks are spaces, and nothing in it is a key.
      if (ch === "\r" || ch === "\n") {
        if (data[i - 1] === "\r" && data[i] === "\n") i++;
        input += " ";
      } else if (ch >= " " && ch !== "\x7f") input += ch;
      else if (ch === "\t") input += " ";
      continue;
    }
    if (ch === "\x1b") {
      const rest = escapeLength(data, i);
      // Esc alone: clears what's typed, or escapes.
      if (rest === 0) {
        if (input === "") return done({ kind: "escape" });
        input = "";
        continue;
      }
      // Arrows and every other key sent as a sequence do nothing.
      i += rest;
      continue;
    }
    if (ch === "\x03") return done({ kind: "leave" });
    if (ch === "\x04") {
      if (input === "") return done({ kind: "leave" });
      continue;
    }
    if (ch === "\r" || ch === "\n") {
      if (line.sending) continue;
      const sent = submit(input, o);
      if ("note" in sent) note = sent.note;
      else return done({ kind: "send", ...sent });
      continue;
    }
    if (ch === "\x7f" || ch === "\b") input = [...input].slice(0, -1).join("");
    else if (ch === "\x15") input = "";
    else if (ch === "\t") ({ input, note } = complete(input, o));
    else if (ch >= " ") input += ch;
  }
  return done({ kind: "none" });
}

// Whether rest, from an ESC, is the start of a paste's marker, cut off before
// its end.
function marker(rest: string): boolean {
  return (PASTE_START.startsWith(rest) || PASTE_END.startsWith(rest)) && rest.length < PASTE_START.length;
}

// The length of the escape sequence after an ESC at i, or 0 for Esc alone:
// CSI (ESC [ params final) and SS3 (ESC O char), or Alt and a key.
function escapeLength(data: string, i: number): number {
  if (i >= data.length) return 0;
  if (data[i] === "[") {
    // Parameters and intermediates, then a final byte, if the next is one.
    let j = i + 1;
    while (j < data.length && /[\x20-\x3f]/.test(data[j]!)) j++;
    return (j < data.length && /[\x40-\x7e]/.test(data[j]!) ? j + 1 : j) - i;
  }
  if (data[i] === "O") return Math.min(2, data.length - i);
  if (data[i] === "\x1b") return 0;
  return 1;
}

// The message Enter sends, or the note saying why it isn't sent.
function submit(input: string, o: KeyOptions): { to: string; text: string } | { note: string } {
  const text = input.trim();
  if (text === "") return { note: "" };
  if (o.single !== undefined) return { to: o.single, text };
  const named = /^@(\S+)\s*([\s\S]*)$/.exec(text);
  if (!named) return { note: "Start with the @name of the root it's for." };
  const [, name, body] = named as unknown as [string, string, string];
  if (!o.roots.includes(name)) {
    if (o.roots.length === 0) return { note: `No root is named @${name}.` };
    return { note: `No root is named @${name}. The roots are ${o.roots.map((r) => `@${r}`).join(", ")}.` };
  }
  if (body.trim() === "") return { note: `Write a message after @${name}.` };
  return { to: name, text: body.trim() };
}

// Tab: completes a root's @name at the start of the line, or lists the roots
// it could be.
function complete(input: string, o: KeyOptions): { input: string; note: string } {
  if (o.single !== undefined) return { input, note: "" };
  const m = /^@(\S*)$/.exec(input);
  if (!m && input !== "") return { input, note: "" };
  const prefix = m?.[1] ?? "";
  const hits = o.roots.filter((r) => r.startsWith(prefix)).sort();
  if (hits.length === 1) return { input: `@${hits[0]} `, note: "" };
  if (hits.length === 0) return { input, note: "" };
  // As far as every match agrees, then the matches.
  let common = hits[0]!;
  for (const hit of hits) while (!hit.startsWith(common)) common = common.slice(0, -1);
  return { input: `@${common.length > prefix.length ? common : prefix}`, note: hits.map((r) => `@${r}`).join("  ") };
}

// What a key does to the view without a message line: q, Esc, Ctrl-C and
// Ctrl-D leave.
export function leaves(data: string): boolean {
  return data === "q" || data === "Q" || data === "\x1b" || data.includes("\x03") || data === "\x04";
}

// ---------------------------------------------------------------- drawing

// The terminal the view writes to: stderr.
export interface Out {
  write(text: string): void;
  columns: number;
  rows: number;
}

export const SYNC_START = "\x1b[?2026h";
export const SYNC_END = "\x1b[?2026l";
const HIDE_CURSOR = "\x1b[?25l";
const SHOW_CURSOR = "\x1b[?25h";
const WRAP_OFF = "\x1b[?7l";
const WRAP_ON = "\x1b[?7h";

// Draws frames over each other from the view's first line, and restores the
// terminal once, however the view ends. Most terminals rewrap the lines
// already drawn when the window narrows, so after a narrowing each line of
// the last frame is counted at the rows it takes at the new width; a terminal
// that clips them instead loses as many lines above the view.
export class Display {
  readonly #out: Out;
  // The last frame's lines, by width in columns, and the size it was drawn at.
  #widths: number[] = [];
  #columns = 0;
  #rows = 0;
  #open = false;
  #closed = false;

  constructor(out: Out) {
    this.#out = out;
  }

  get open(): boolean {
    return this.#open;
  }

  // The rows the last frame takes now, rewrapped if the terminal narrowed.
  #height(): number {
    const columns = Math.max(1, this.#out.columns);
    return this.#widths.reduce((n, w) => n + (columns < this.#columns ? Math.max(1, Math.ceil(w / columns)) : 1), 0);
  }

  // Back to the view's first line, clearing to the end of the screen.
  #toTop(): string {
    const rows = this.#height();
    return `\r${rows > 1 ? `\x1b[${rows - 1}A` : ""}\x1b[J`;
  }

  draw(lines: string[]) {
    if (this.#closed) return;
    let lead = "";
    if (!this.#open) {
      this.#open = true;
      lead = `${HIDE_CURSOR}${WRAP_OFF}`;
    }
    // After the terminal gets shorter than the last frame, that frame's move
    // up stopped at the top row, so this one starts a row down, sparing it.
    const down = this.#out.rows < this.#rows && this.#height() >= this.#out.rows ? "\n" : "";
    this.#out.write(`${SYNC_START}${lead}${this.#toTop()}${down}${lines.join("\n")}${SYNC_END}`);
    this.#widths = lines.map((line) => width(line.replace(/\x1b\[[0-9;]*m/g, "")));
    this.#columns = this.#out.columns;
    this.#rows = this.#out.rows;
  }

  // Clears the view, writes what's left to say, if anything, and restores
  // the terminal. Nothing after the first call.
  close(last?: string) {
    if (this.#closed) return;
    this.#closed = true;
    if (!this.#open) return void (last === undefined || this.#out.write(`${last}\n`));
    this.#open = false;
    this.#out.write(`${this.#toTop()}${last === undefined ? "" : `${last}\n`}${WRAP_ON}${SHOW_CURSOR}`);
    this.#widths = [];
  }
}

// ---------------------------------------------------------------- running

// The terminal the view runs in: stderr to draw on, and stdin for keys when
// it's a terminal.
export interface Terminal {
  out: Out;
  // Called with stderr's new size.
  onResize(listener: () => void): () => void;
  // Puts stdin in raw mode and calls listener with each chunk, until the
  // returned function restores it. Undefined when stdin isn't a terminal.
  keys?: (listener: (data: string) => void) => () => void;
  // Called once as the process exits, whatever ends it.
  onExit(listener: () => void): () => void;
}

export interface ViewOptions {
  terminal: Terminal;
  tree: Tree & { roots(): Watched[] };
  now: () => number;
  // Called when the user leaves.
  onLeave: () => void;
}

// A view running: it draws each frame and handles keys until close.
export interface View {
  // Drawn on the next tick: the tree changed.
  changed(): void;
  close(last?: string): void;
}

export function openView(o: ViewOptions): View {
  const { terminal, tree } = o;
  const display = new Display(terminal.out);
  let dirty = true;
  let closed = false;
  const working = () => {
    const any = (a: Watched): boolean => (a.state === "running" && a.working) || tree.children(a.id).some(any);
    return tree.roots().some(any);
  };
  const draw = () => {
    if (closed) return;
    display.draw(frame(tree, { columns: terminal.out.columns, rows: terminal.out.rows, now: o.now(), keys: terminal.keys !== undefined }));
    dirty = false;
  };
  const tick = setInterval(() => (dirty || working()) && draw(), FRAME_MS);
  const offResize = terminal.onResize(draw);
  const offExit = terminal.onExit(() => close());
  const offKeys = terminal.keys?.((data) => leaves(data) && o.onLeave());

  function close(last?: string) {
    if (closed) return;
    closed = true;
    clearInterval(tick);
    offResize();
    offKeys?.();
    offExit();
    display.close(last);
  }
  draw();
  return {
    changed: () => void (dirty = true),
    close,
  };
}
