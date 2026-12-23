// jen's full-screen view, for jen and jen @<name>, on the terminal's
// alternate screen: the overview of every root, with its sub-agents and its
// last reply, and a page for each root, with its thread. Its layout and its
// input are pure functions, from the view's state to rows and from a chunk
// of input to the next state; FullScreen draws the rows, and openScreen runs
// them against a watcher. The inline view of jen @<name> <message> is in
// view.ts, which both share the agents' lines and the message line's keys
// with.

import { ApiError, Unanswered } from "./api.ts";
import type { Entry, Thread } from "./thread.ts";
import { block, BOLD, DIM, emptyLine, printable, fit, fitEnd, FRAME_MS, keys, RED, REVERSE, seg, SYNC_END, SYNC_START, width, YELLOW, type KeyAction, type Line, type Out, type Seg, type Terminal, type Tree } from "./view.ts";
import type { Watched } from "./watch.ts";

// ---------------------------------------------------------------- state

// The screen shown: the overview, or a root's page, by the root's ID.
export type Where = { kind: "overview" } | { kind: "page"; root: string };

// Where a page is scrolled to: following its end, held at its top while
// earlier pages are read, or held on the row it was scrolled to, as the
// entry there and the row within it, with that row's index as it was in case
// the entry goes.
export type PageScroll = { mode: "end" } | { mode: "top" } | { mode: "held"; key: string; sub: number; top: number };

export interface ViewState {
  where: Where;
  // The root selected on the overview, by ID.
  selected?: string;
  line: Line;
  // The overview's first row shown.
  top: number;
  page: PageScroll;
  // Input held for the next chunk: an escape sequence cut off by a chunk's
  // end, or an ESC that may start one.
  held: string;
}

export const initialState = (where: Where): ViewState => ({ where, selected: where.kind === "page" ? where.root : undefined, line: emptyLine(), top: 0, page: { mode: "end" }, held: "" });

// The tree the view draws, and the reads of threads it asks for: a Watcher
// keeping threads, or a test's stand-in.
export interface ScreenTree extends Tree {
  // A stopped root's latest page, read once.
  read(id: string): void;
  // The page before what's been read of a root's thread.
  earlier(id: string): void;
}

// ---------------------------------------------------------------- layout

// A row of the screen, with what it belongs to: the root a click on it opens,
// and on a page the entry it's part of, as key, and its row within it.
interface Row {
  segs: Seg[];
  root?: string;
  key?: string;
  sub?: number;
}

export interface Layout {
  // One line for each row of the terminal.
  lines: string[];
  // On the overview, the root each row opens when clicked, by ID.
  clicks: (string | undefined)[];
  // On a page, the row whose click goes back.
  back?: number;
  // The rows between the header and the footer: how many show, the first
  // shown, and the last it can be.
  room: number;
  top: number;
  max: number;
  // On a page, each row's entry and row within it, for holding still.
  keys: { key: string; sub: number }[];
  // On the overview, each root's first and last rows.
  roots: Map<string, { first: number; last: number }>;
  // The roots whose earlier page the screen asks for, and the stopped roots
  // whose latest page it does.
  earlier: string[];
  read: string[];
}

export interface Size {
  columns: number;
  rows: number;
}

const blank = (o: Omit<Row, "segs"> = {}): Row => ({ segs: [], ...o });

// The screen's lines and what they hold.
export function layout(tree: ScreenTree, s: ViewState, size: Size, now: number): Layout {
  const cols = Math.max(20, size.columns - 1);
  const root = s.where.kind === "page" ? tree.roots().find((r) => r.id === (s.where as { root: string }).root) : undefined;
  nextFrame(root ? "page" : "overview");
  return root ? page(tree, root, s, size, cols, now) : overview(tree, s, size, cols, now);
}

// What shows under a running root on the overview: the last reply, dimmed
// when a newer message from the owner waits for its answer, or the notice
// that it gave up when that's its last word.
function under(thread: Thread | undefined): { entry: Entry; stale: boolean } | undefined {
  const entries = thread?.entries() ?? [];
  const last = entries.at(-1);
  if (last?.kind === "gaveUp") return { entry: last, stale: false };
  const reply = entries.findLast((e) => e.kind === "reply");
  return reply ? { entry: reply, stale: last?.kind === "owner" } : undefined;
}

function overview(tree: ScreenTree, s: ViewState, size: Size, cols: number, now: number): Layout {
  const head: Row[] = [{ segs: [seg(" jen", BOLD)] }, rule(cols)];
  const body: Row[] = [];
  const roots = new Map<string, { first: number; last: number }>();
  const earlier: string[] = [];
  for (const r of tree.roots()) {
    if (body.length > 0) body.push(blank());
    const first = body.length;
    const running = r.state === "running";
    const shown = running ? under(r.thread) : undefined;
    // An idle root's line says only what came after what shows under it.
    const seq = shown?.entry.kind === "gaveUp" ? undefined : shown?.entry.seq;
    const newer = r.latest !== undefined && "seq" in r.latest && r.latest.seq !== undefined && seq !== undefined && r.latest.seq > seq;
    const lines: Seg[][] = [];
    block(tree, r, 0, now, lines, r.model, { chosen: s.selected === r.id, bare: running && !r.working && shown !== undefined && !newer });
    for (const line of lines) body.push({ segs: [seg(" "), ...line], root: r.id });
    if (shown) {
      body.push(blank({ root: r.id }));
      const { entry, stale } = shown;
      const style = entry.kind === "gaveUp" ? RED : stale || entry.text === "" ? DIM : undefined;
      for (const row of wrap(entry.text === "" ? "answered with no text" : entry.text, cols, 4, style)) body.push({ ...row, root: r.id });
      if (entry.kind === "reply" && entry.working) body.push({ segs: [seg("    still working, and may reply again", DIM)], root: r.id });
    }
    roots.set(r.id, { first, last: body.length - 1 });
    // Read back until there's a reply, a notice or the start.
    const thread = r.thread;
    if (running && thread?.read && !thread.start && !thread.entries().some((e) => e.kind === "reply" || e.kind === "gaveUp")) earlier.push(r.id);
  }
  const foot = footer(s.line, cols, "@name and a message");
  const room = Math.max(0, size.rows - head.length - foot.length);
  const max = Math.max(0, body.length - room);
  const top = Math.min(Math.max(0, s.top), max);
  const shown = body.slice(top, top + room);
  while (shown.length < room) shown.push(blank());
  if (top > 0 && room > 0) shown[0] = { segs: [seg(` ↑ ${top + 1} more`, DIM)] };
  if (top < max && room > 1) shown[room - 1] = { segs: [seg(` ↓ ${body.length - top - room + 1} more`, DIM)] };
  const all = [...head, ...shown, ...foot].slice(-size.rows);
  return { lines: all.map((r) => fitRow(r, cols)), clicks: all.map((r) => r.root), room, top, max, keys: [], roots, earlier, read: [] };
}

function page(tree: ScreenTree, r: Watched, s: ViewState, size: Size, cols: number, now: number): Layout {
  const head: Row[] = [{ segs: [seg(" ‹ ", DIM), seg(`@${r.name}`, BOLD)] }, rule(cols)];
  const thread = r.thread;
  const body: Row[] = [];
  let notices = 0;
  let pending = 0;
  for (const e of thread?.entries() ?? []) {
    const key = e.kind === "gaveUp" ? `g${notices++}` : e.kind === "owner" && e.pending ? `p${pending++}` : `${e.kind}${e.seq}`;
    const rows: Row[] = [blank()];
    if (e.kind === "owner") {
      rows.push({ segs: [seg(" you", DIM)] }, ...wrap(e.text, cols, 3, e.pending ? DIM : undefined));
    } else {
      const label = [seg(` @${r.name}`, BOLD)];
      if (e.kind === "reply" && e.working) label.push(seg("  still working, and may reply again", DIM));
      rows.push({ segs: label });
      if (e.kind === "gaveUp") rows.push(...wrap(e.text, cols, 3, RED));
      else rows.push(...wrap(e.text === "" ? "answered with no text" : e.text, cols, 3, e.text === "" ? DIM : undefined));
    }
    rows.forEach((row, sub) => body.push({ ...row, key, sub }));
  }
  // While the root works, its work ends the thread, where its reply will be.
  if (r.state === "running" && r.working) {
    const lines: Seg[][] = [];
    block(tree, r, 0, now, lines);
    [blank(), ...lines.map((line) => ({ segs: [seg(" "), ...line] }))].forEach((row, sub) => body.push({ ...row, key: "w", sub }));
  }
  body.push(blank({ key: "end", sub: 0 }));
  const foot = footer(s.line, cols, `Message @${r.name}`);
  const room = Math.max(0, size.rows - head.length - foot.length);
  const max = Math.max(0, body.length - room);
  let top = max;
  if (s.page.mode === "top") top = 0;
  else if (s.page.mode === "held") {
    const { key, sub } = s.page;
    const first = body.findIndex((row) => row.key === key);
    const rows = body.filter((row) => row.key === key).length;
    top = first < 0 ? s.page.top : first + Math.min(sub, rows - 1);
  }
  top = Math.min(Math.max(0, top), max);
  const shown = body.slice(top, top + room);
  while (shown.length < room) shown.unshift(blank());
  const more = thread?.read === true && !thread.start;
  if (room > 0 && top === 0 && more) shown[0] = { segs: [seg(" ↑ earlier messages", DIM)] };
  else if (room > 0 && top > 0) shown[0] = { segs: [seg(` ↑ ${top + 1} more`, DIM)] };
  if (top < max && room > 1) shown[room - 1] = { segs: [seg(` ↓ ${body.length - top - room + 1} more, end goes to the latest`, DIM)] };
  const all = [...head, ...shown, ...foot];
  const cut = Math.max(0, all.length - size.rows);
  const lines = all.slice(cut).map((row) => fitRow(row, cols));
  return {
    lines,
    clicks: lines.map(() => undefined),
    back: cut === 0 ? 0 : undefined,
    room,
    top,
    max,
    keys: body.map((row) => ({ key: row.key!, sub: row.sub! })),
    roots: new Map(),
    // Read back while fewer than a screen of rows lie above what's shown.
    earlier: more && top < room ? [r.id] : [],
    read: thread && !thread.read && r.state === "stopped" ? [r.id] : [],
  };
}

const rule = (cols: number): Row => ({ segs: [seg("─".repeat(cols), DIM)] });

const fitRow = (row: Row, cols: number) => (row.key === "prompt" ? fitEnd(row.segs, cols) : fit(row.segs, cols));

// The bottom of each screen: the message line, a divider, and under it a
// refusal, Tab's matches or sending…, only while there's one.
function footer(line: Line, cols: number, placeholder: string): Row[] {
  const prompt: Row = { segs: line.input === "" ? [seg(" › "), seg(" ", REVERSE), seg(placeholder, DIM)] : [seg(" › "), seg(line.input), seg(" ", REVERSE)], key: "prompt" };
  const note = line.note ? [{ segs: [seg(` ${line.note}`, YELLOW)] }] : line.sending ? [{ segs: [seg(" sending…", DIM)] }] : [];
  return [prompt, rule(cols), ...note];
}

// Text wrapped at spaces to the width left after indent, keeping its own
// line breaks. A word longer than the width is broken where it reaches it,
// and a list item's later rows line up under its text.
export function wrap(text: string, cols: number, indent: number, style?: string): Row[] {
  // Every frame lays out the whole thread, so a text is wrapped again only
  // when the shape it's shown at changes.
  const shape = `${cols} ${indent} ${style ?? ""}`;
  let shapes = wrapped.get(text);
  if (!shapes) wrapped.set(text, (shapes = new Map()));
  let rows = shapes.get(shape);
  if (!rows) shapes.set(shape, (rows = previous.get(text)?.get(shape) ?? wrapAnew(text, cols, indent, style)));
  return rows;
}

// Wrapped rows by text and shape, for each screen: those its frame being
// laid out has used, and those its frame before used. What neither has used
// is let go, so they hold the overview's texts and the last page's at the
// widths they're shown at, and no more, and a page opened again from the
// overview is drawn without wrapping it again.
type Wrapped = Map<string, Map<string, Row[]>>;
const screens = { overview: { wrapped: new Map(), previous: new Map() }, page: { wrapped: new Map(), previous: new Map() } } as Record<Where["kind"], { wrapped: Wrapped; previous: Wrapped }>;
let wrapped: Wrapped = screens.overview.wrapped;
let previous: Wrapped = screens.overview.previous;
function nextFrame(screen: Where["kind"]): void {
  const c = screens[screen];
  c.previous = c.wrapped;
  c.wrapped = new Map();
  ({ wrapped, previous } = c);
}

function wrapAnew(text: string, cols: number, indent: number, style?: string): Row[] {
  const room = Math.max(10, cols - indent);
  const rows: Row[] = [];
  for (const para of printable(text).split("\n")) {
    if (para.trim() === "") {
      rows.push(blank());
      continue;
    }
    const hang = Math.min(width(/^(\s*(?:[-*]|\d+\.)\s+)/.exec(para)?.[1] ?? ""), room - 1);
    let line = "";
    let first = true;
    const push = () => {
      rows.push({ segs: [seg(" ".repeat(indent + (first ? 0 : hang))), seg(line.trimEnd(), style)] });
      first = false;
      line = "";
    };
    const max = () => room - (first ? 0 : hang);
    for (const word of para.split(/(?<=\s)(?=\S)/)) {
      if (line !== "" && width(line) + width(word.trimEnd()) > max()) push();
      let rest = first || line !== "" ? word : word.trimStart();
      while (width(line) + width(rest.trimEnd()) > max()) {
        const chars = [...rest];
        const take = max() - width(line);
        line += chars.slice(0, take).join("");
        rest = chars.slice(take).join("");
        push();
      }
      line += rest;
    }
    if (line.trim() !== "" || first) push();
  }
  return rows;
}

// ---------------------------------------------------------------- input

const PASTE_START = "\x1b[200~";
const PASTE_END = "\x1b[201~";
// How long input held at a chunk's end waits for the rest of its sequence.
export const ESC_MS = 50;

export interface InputOptions {
  // The roots there are.
  roots: Watched[];
  // Lays out a screen, for the keys after one that switches to it.
  layout: (s: ViewState) => Layout;
  // What was held from the last chunk has waited long enough: an ESC alone
  // is Esc, and the start of a sequence is read alone.
  timeout?: boolean;
}

// What a chunk of raw input does to the view. The view's own keys and the
// mouse are taken first, in order, and the rest goes to the message line's
// keys, except inside a paste, which is all text. A send or leave ends the
// chunk. The keys after a switch of screens are read against the screen
// switched to. An escape sequence cut off by the chunk's end is held for the
// next, or until ESC_MS, and then read alone.
export function input(chunk: string, s: ViewState, at: Layout, o: InputOptions): { state: ViewState; action: KeyAction } {
  let state: ViewState = { ...s, held: "" };
  const data = s.held + chunk;
  let text = "";
  const single = () => (state.where.kind === "page" ? o.roots.find((r) => r.id === (state.where as { root: string }).root)?.name ?? undefined : undefined);
  // Gives text to the message line, answering its action unless it's none.
  const flush = (): KeyAction | undefined => {
    if (text === "") return undefined;
    const next = keys(text, state.line, { roots: o.roots.map((r) => r.name!), single: single() });
    text = "";
    state = { ...state, line: next.line };
    if (next.action.kind === "escape") {
      if (state.where.kind === "overview") return { kind: "leave" };
      state = back(state);
      at = o.layout(state);
      return undefined;
    }
    return next.action.kind === "none" ? undefined : next.action;
  };
  // Applies one of the view's own keys, laying out the screen again for the
  // keys after it if it switched screens or scrolled the overview, whose
  // clicks are by row. A root deleted since the last frame doesn't open.
  const own = (f: () => ViewState): KeyAction | undefined => {
    const action = flush();
    if (action) return action;
    const before = state;
    state = f();
    const where = state.where;
    if (where !== before.where && where.kind === "page" && !o.roots.some((r) => r.id === where.root)) state = before;
    if (state.where !== before.where || (state.where.kind === "overview" && state.top !== before.top)) at = o.layout(state);
    return undefined;
  };
  for (let i = 0; i < data.length; ) {
    let action: KeyAction | undefined;
    if (state.line.pasting) {
      // A paste is text up to its end, which keys finds even when it's split.
      const end = data.indexOf(PASTE_END, i);
      text += end < 0 ? data.slice(i) : data.slice(i, end + PASTE_END.length);
      i = end < 0 ? data.length : end + PASTE_END.length;
      if ((action = flush())) return { state, action };
      continue;
    }
    const ch = data[i]!;
    if (ch === "\r" || ch === "\n") {
      // Enter with nothing typed opens the selected root.
      if (state.where.kind === "overview" && state.line.input.trim() === "" && state.selected !== undefined && !state.line.sending) {
        if ((action = own(() => open(state, state.selected!)))) return { state, action };
        i += ch === "\r" && data[i + 1] === "\n" ? 2 : 1;
        continue;
      }
      text += ch;
      i++;
      continue;
    }
    if (ch !== "\x1b") {
      text += ch;
      i++;
      continue;
    }
    // An ESC: a sequence, Alt and a key, or Esc alone.
    const next = data[i + 1];
    if (next === undefined) {
      if (!o.timeout) {
        state = { ...state, held: "\x1b" };
        break;
      }
      text += ch;
      if ((action = flush())) return { state, action };
      i++;
      continue;
    }
    if (next === "\x1b") {
      text += ch;
      if ((action = flush())) return { state, action };
      i++;
      continue;
    }
    if (next === "O") {
      if (i + 2 >= data.length) {
        if (o.timeout) {
          text += data.slice(i);
          break;
        }
        state = { ...state, held: data.slice(i) };
        break;
      }
      const seq = data.slice(i, i + 3);
      const key = { A: "up", B: "down", H: "home", F: "end" }[data[i + 2]!];
      if (key) action = own(() => press(state, at, o, key));
      else text += seq;
      if (action) return { state, action };
      i += 3;
      continue;
    }
    if (next !== "[") {
      text += data.slice(i, i + 2);
      i += 2;
      continue;
    }
    let j = i + 2;
    while (j < data.length && /[\x30-\x3f]/.test(data[j]!)) j++;
    while (j < data.length && /[\x20-\x2f]/.test(data[j]!)) j++;
    if (j >= data.length) {
      // Waited for long enough, it's Alt+[, which does nothing, and what
      // was typed after it.
      if (o.timeout) {
        text += data.slice(i + 2);
        break;
      }
      state = { ...state, held: data.slice(i) };
      break;
    }
    const seq = data.slice(i, j + 1);
    i = j + 1;
    if (seq === PASTE_START) {
      // The message line takes the paste from here.
      text += seq;
      if ((action = flush())) return { state, action };
      continue;
    }
    const mouse = /^\x1b\[<(\d+);(\d+);(\d+)([Mm])$/.exec(seq);
    const key = { "\x1b[A": "up", "\x1b[B": "down", "\x1b[H": "home", "\x1b[F": "end", "\x1b[1~": "home", "\x1b[4~": "end", "\x1b[7~": "home", "\x1b[8~": "end", "\x1b[5~": "pageup", "\x1b[6~": "pagedown" }[seq];
    if (mouse) action = own(() => click(state, at, Number(mouse[1]), Number(mouse[3]), mouse[4] === "M"));
    else if (key) action = own(() => press(state, at, o, key));
    else text += seq;
    if (action) return { state, action };
  }
  const action = flush();
  return { state, action: action ?? { kind: "none" } };
}

// Opens a root's page, at its end, with the message line cleared.
function open(s: ViewState, root: string): ViewState {
  return { ...s, where: { kind: "page", root }, selected: root, page: { mode: "end" }, line: cleared(s.line) };
}

// Back to the overview, with the page's root selected.
function back(s: ViewState): ViewState {
  if (s.where.kind !== "page") return s;
  return { ...s, where: { kind: "overview" }, selected: s.where.root, line: cleared(s.line) };
}

// What's typed for one screen isn't for the other, but a message being sent
// is still being sent.
const cleared = (line: Line): Line => ({ ...emptyLine(), ...(line.sending ? { sending: true } : {}) });

function press(s: ViewState, at: Layout, o: InputOptions, key: string): ViewState {
  const half = Math.max(1, Math.floor(at.room / 2));
  if (key === "pageup") return scroll(s, at, -half);
  if (key === "pagedown") return scroll(s, at, half);
  if (key === "home") return scroll(s, at, -Infinity);
  if (key === "end") return scroll(s, at, Infinity);
  if (s.where.kind === "page") return scroll(s, at, key === "up" ? -1 : 1);
  return select(s, at, o.roots, key === "up" ? -1 : 1);
}

// Moves the overview's selection, scrolling to its first row when the root
// isn't wholly shown. Down from none is the first root, and up the last.
function select(s: ViewState, at: Layout, roots: Watched[], by: number): ViewState {
  if (roots.length === 0) return s;
  const now = roots.findIndex((r) => r.id === s.selected);
  const next = roots[now < 0 ? (by > 0 ? 0 : roots.length - 1) : Math.min(roots.length - 1, Math.max(0, now + by))]!;
  const rows = at.roots.get(next.id);
  const top = Math.min(s.top, at.max);
  // The rows the indicators above and below don't take.
  const first = top > 0 ? top + 1 : top;
  const last = top + at.room - 1 - (top < at.max ? 1 : 0);
  const shown = rows !== undefined && rows.first >= first && rows.last <= last;
  // Scrolled to the blank line before its first, so ↑ <n> more takes that.
  return { ...s, selected: next.id, top: rows === undefined || shown ? top : Math.min(Math.max(0, rows.first - 1), at.max) };
}

// Scrolls by n rows, up when negative; Infinity is the end, and -Infinity
// the top. A page scrolled to its end follows it, Home holds it at its top,
// and anywhere else it holds the row at its top still.
export function scroll(s: ViewState, at: Layout, n: number): ViewState {
  if (s.where.kind === "overview") return { ...s, top: n === -Infinity ? 0 : Math.min(at.max, Math.max(0, Math.min(s.top, at.max) + n)) };
  if (n === -Infinity) return { ...s, page: { mode: "top" } };
  const top = Math.max(0, pageTop(s.page, at) + n);
  if (top >= at.max) return { ...s, page: { mode: "end" } };
  const { key, sub } = at.keys[top]!;
  return { ...s, page: { mode: "held", key, sub, top } };
}

// The page's first row shown, as s puts it in the rows at holds: the same as
// at.top unless an earlier key in the same chunk scrolled it.
function pageTop(page: PageScroll, at: Layout): number {
  if (page.mode === "end") return at.max;
  if (page.mode === "top") return 0;
  const first = at.keys.findIndex((k) => k.key === page.key);
  const rows = at.keys.filter((k) => k.key === page.key).length;
  return Math.min(at.max, first < 0 ? page.top : first + Math.min(page.sub, rows - 1));
}

// A mouse event at column x, row y, from 1: the wheel scrolls, and a press
// of the first button opens the root clicked on the overview, or goes back
// on a page's header. Anything else does nothing.
function click(s: ViewState, at: Layout, button: number, y: number, press: boolean): ViewState {
  if (button === 64) return scroll(s, at, -3);
  if (button === 65) return scroll(s, at, 3);
  if (button !== 0 || !press) return s;
  if (s.where.kind === "page") return y - 1 === at.back ? back(s) : s;
  const root = at.clicks[y - 1];
  return root === undefined ? s : open(s, root);
}

// ---------------------------------------------------------------- drawing

const ENTER = "\x1b[?1049h\x1b[?25l\x1b[?7l\x1b[?2004h\x1b[?1000h\x1b[?1006h";
// Mouse reporting and paste off, then wrapping and the cursor on, then the
// screen the user had.
const EXIT = "\x1b[?1006l\x1b[?1000l\x1b[?2004l\x1b[?7h\x1b[?25h\x1b[?1049l";

// Draws frames on the alternate screen, each row addressed and only the rows
// that changed written, and restores the terminal once, however the view
// ends.
export class FullScreen {
  readonly #out: Out;
  #last: string[] = [];
  #columns = 0;
  #rows = 0;
  #open = false;
  #closed = false;

  constructor(out: Out) {
    this.#out = out;
  }

  draw(lines: string[]) {
    if (this.#closed) return;
    let text = SYNC_START;
    let all = false;
    if (!this.#open) {
      this.#open = true;
      text += ENTER;
      all = true;
    } else if (this.#out.columns !== this.#columns || this.#out.rows !== this.#rows) {
      text += "\x1b[2J";
      all = true;
    }
    lines.forEach((line, i) => {
      if (all || this.#last[i] !== line) text += `\x1b[${i + 1};1H${line}\x1b[K`;
    });
    text += SYNC_END;
    this.#out.write(text);
    this.#last = lines;
    this.#columns = this.#out.columns;
    this.#rows = this.#out.rows;
  }

  // Gives the terminal back, then writes what's left to say, if anything, on
  // the screen the user had. Nothing after the first call.
  close(last?: string) {
    if (this.#closed) return;
    this.#closed = true;
    this.#out.write(`${this.#open ? EXIT : ""}${last === undefined ? "" : `${last}\n`}`);
    this.#open = false;
  }
}

// ---------------------------------------------------------------- running

export interface ScreenOptions {
  terminal: Terminal & { keys: NonNullable<Terminal["keys"]> };
  tree: ScreenTree;
  now: () => number;
  // The root whose page opens first, by ID, or the overview.
  root?: string;
  // Sends a message to a root, by ID.
  send: (to: string, text: string) => Promise<void>;
  // Called when the user leaves.
  onLeave: () => void;
}

export interface ScreenView {
  // Drawn on the next tick: the tree changed.
  changed(): void;
  close(last?: string): void;
}

export function openScreen(o: ScreenOptions): ScreenView {
  const { terminal, tree } = o;
  const display = new FullScreen(terminal.out);
  let state = initialState(o.root === undefined ? { kind: "overview" } : { kind: "page", root: o.root });
  let at: Layout | undefined;
  let dirty = true;
  let closed = false;
  let wait: NodeJS.Timeout | undefined;
  const working = () => {
    const any = (a: Watched): boolean => (a.state === "running" && a.working) || tree.children(a.id).some(any);
    return tree.roots().some(any);
  };
  const draw = () => {
    if (closed) return;
    // A page whose root is gone goes back to the overview, and a selection
    // of a root that's gone is let go.
    const ids = new Set(tree.roots().map((r) => r.id));
    if (state.where.kind === "page" && !ids.has(state.where.root)) state = { ...state, where: { kind: "overview" }, line: cleared(state.line) };
    if (state.selected !== undefined && !ids.has(state.selected)) state = { ...state, selected: undefined };
    at = layout(tree, state, { columns: terminal.out.columns, rows: terminal.out.rows }, o.now());
    display.draw(at.lines);
    dirty = false;
    for (const id of at.read) tree.read(id);
    for (const id of at.earlier) tree.earlier(id);
  };
  const tick = setInterval(() => (dirty || working()) && draw(), FRAME_MS);
  const offResize = terminal.onResize(draw);
  const offExit = terminal.onExit(() => close());
  const onKey = (data: string, timeout = false) => {
    clearTimeout(wait);
    if (closed) return;
    if (!at) draw();
    const size = () => ({ columns: terminal.out.columns, rows: terminal.out.rows });
    const next = input(data, state, at!, { roots: tree.roots(), timeout, layout: (s) => layout(tree, s, size(), o.now()) });
    const sent = state.where.kind === "page" && next.action.kind === "send";
    state = next.state;
    if (state.held !== "") wait = setTimeout(() => onKey("", true), ESC_MS);
    // Sending from a page follows its end again.
    if (sent) state = { ...state, page: { mode: "end" } };
    draw();
    if (next.action.kind === "leave") return o.onLeave();
    if (next.action.kind === "send") void send(next.action.to, next.action.text);
  };
  // Sends the message, showing it on its root's thread once the runtime
  // accepts it, and clearing the line then if it still holds the message, or
  // keeping it with the runtime's reason.
  const send = async (name: string, text: string) => {
    const root = tree.roots().find((r) => r.name === name);
    const typed = state.line.input;
    state = { ...state, line: { ...state.line, sending: true } };
    draw();
    const pending = root?.thread?.send(text);
    try {
      if (!root) throw new ApiError(404, `no root agent is named ${name}`);
      await o.send(root.id, text);
      if (pending) root.thread!.accept(pending);
      state = { ...state, line: { ...state.line, sending: false, ...(state.line.input === typed ? { input: "" } : {}) } };
    } catch (error) {
      if (pending) root!.thread!.refuse(pending);
      state = { ...state, line: { ...state.line, sending: false } };
      if (!(error instanceof ApiError || error instanceof Unanswered)) throw error;
      state = { ...state, line: { ...state.line, note: `Not sent: ${error.message}` } };
    }
    draw();
  };
  const offKeys = terminal.keys((data) => onKey(data));

  function close(last?: string) {
    if (closed) return;
    closed = true;
    clearInterval(tick);
    clearTimeout(wait);
    offResize();
    offKeys();
    offExit();
    display.close(last);
  }
  draw();
  return {
    changed: () => void (dirty = true),
    close,
  };
}
