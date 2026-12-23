import { afterEach, expect, test, vi } from "vitest";
import type { Item } from "../agent/model/port.ts";
import { Api, ApiError } from "./api.ts";
import { FakeRuntime } from "./fake-runtime.ts";
import { FullScreen, initialState, input, layout, openScreen, scroll, wrap, type ScreenOptions, type ScreenTree, type ViewState } from "./screen.ts";
import { Thread } from "./thread.ts";
import { Watcher, type Action, type Watched } from "./watch.ts";

const owner = (text: string): Item => ({ type: "message", role: "user", from: "owner", text });
const from = (sender: string, text: string): Item => ({ type: "message", role: "user", from: sender, text });
const assistant = (text: string): Item => ({ type: "message", role: "assistant", text });
const call = (id: string): Item => ({ type: "tool_call", id, name: "run_command", input: {} });
const result = (callId: string): Item => ({ type: "tool_result", callId, output: "ok" });

const MODEL = "openai/gpt-6-luna";
const NOW = 1_000_000;
const plain = (line: string) => line.replace(/\x1b\[[0-9;]*m/g, "");

// A thread that has read items, all of the conversation unless start is false.
function thread(items: Item[], { start = true, working = false } = {}): Thread {
  const t = new Thread();
  t.latest(
    items.map((item, i) => ({ seq: i + 1, item })),
    start ? items.length + 1 : items.length,
  );
  if (working) t.synced(items.length, true);
  return t;
}

function root(name: string, o: Partial<Watched> = {}): Watched {
  return { id: name, parent: null, name, model: MODEL, state: "running", working: false, thread: thread([]), ...o };
}
function sub(parent: string, name: string, o: Partial<Watched> = {}): Watched {
  return { id: `${parent}-${name}`, parent, name, model: MODEL, state: "running", working: true, since: NOW - 3000, ...o };
}

// A tree of agents, with the reads it was asked for.
function tree(...agents: Watched[]): ScreenTree & { reads: string[]; earliers: string[] } {
  const reads: string[] = [];
  const earliers: string[] = [];
  return {
    reads,
    earliers,
    roots: () => agents.filter((a) => a.parent === null).sort((a, b) => a.name!.localeCompare(b.name!)),
    children: (id) => agents.filter((a) => a.parent === id),
    read: (id) => void reads.push(id),
    earlier: (id) => void earliers.push(id),
  };
}

const overview = (o: Partial<ViewState> = {}): ViewState => ({ ...initialState({ kind: "overview" }), ...o });
const onPage = (id: string, o: Partial<ViewState> = {}): ViewState => ({ ...initialState({ kind: "page", root: id }), ...o });
const draw = (t: ScreenTree, s: ViewState, columns = 60, rows = 24) => layout(t, s, { columns, rows }, NOW);
const text = (t: ScreenTree, s: ViewState, columns = 60, rows = 24) => draw(t, s, columns, rows).lines.map(plain);
// The lines between the header and the footer, with blank lines at the end
// left off.
const body = (lines: string[]) => {
  const out = lines.slice(2, lines.findIndex((l) => l.startsWith(" › ")));
  while (out.at(-1) === "") out.pop();
  return out;
};

const BUILD = "The build broke because formatDate moved to src/time.ts, and two imports still point at the old file.";

test("the overview: a header, each root in name order with its sub-agents and its last reply, and the message line", () => {
  const t = tree(
    root("notes", { thread: thread([owner("list"), assistant("Two items:\n\n- one\n- two")]) }),
    root("home", { working: true, since: NOW - 8000, latest: { kind: "call", name: "run_command", text: "npm test", seq: 5 }, thread: thread([owner("Why?"), assistant(BUILD)], { working: true }) }),
    sub("home", "Check the tests", { latest: { kind: "call", name: "run_command", text: "npm test" } }),
    root("archive", { state: "stopped", thread: new Thread() }),
  );
  const lines = text(t, overview());
  expect(lines.slice(0, 2)).toEqual([" jen", "─".repeat(59)]);
  expect(body(lines)).toEqual([
    " · @archive",
    "",
    " ⠋ @home 8s  → run_command npm test",
    "   ⠋ Check the tests 3s  → run_command npm test",
    "",
    "    The build broke because formatDate moved to",
    "    src/time.ts, and two imports still point at the old",
    "    file.",
    "    still working, and may reply again",
    "",
    " ○ @notes",
    "",
    "    Two items:",
    "",
    "    - one",
    "    - two",
  ]);
  expect(lines.slice(-2)).toEqual([" ›  @name and a message", "─".repeat(59)]);
  expect(lines).toHaveLength(24);
  // The still-working line is dimmed.
  expect(draw(t, overview()).lines).toContain("\x1b[2m    still working, and may reply again\x1b[0m");
});

test("the overview dims a reply while a newer message from the owner waits, and shows an empty answer dimmed", () => {
  const t = tree(
    root("home", { thread: thread([owner("a"), assistant("Done."), owner("b")]) }),
    root("notes", { thread: thread([owner("stop"), assistant("")]) }),
  );
  const lines = draw(t, overview()).lines;
  expect(lines).toContain("    \x1b[2mDone.\x1b[0m");
  expect(lines).toContain("    \x1b[2manswered with no text\x1b[0m");
  // A pending message from the view dims it too.
  const fresh = thread([owner("a"), assistant("Done.")]);
  fresh.accept(fresh.send("c"));
  expect(draw(tree(root("home", { thread: fresh })), overview()).lines).toContain("    \x1b[2mDone.\x1b[0m");
});

test("the overview shows a root's notice that it gave up in red in place of its reply, once", () => {
  const before = thread([owner("a"), assistant("Done."), owner("b")]);
  before.gaveUp("My model is failing.");
  before.gaveUp("My model is failing.");
  const t = tree(root("home", { latest: { kind: "error", text: "My model is failing.", gaveUp: true }, thread: before }));
  const lines = draw(t, overview()).lines;
  expect(body(lines.map(plain))).toEqual([" ○ @home", "", "    My model is failing."]);
  expect(lines).toContain("    \x1b[31mMy model is failing.\x1b[0m");
  // Giving up before any reply shows it too.
  const first = thread([owner("a")]);
  first.gaveUp("My model is failing.");
  expect(body(text(tree(root("home", { thread: first })), overview()))).toEqual([" ○ @home", "", "    My model is failing."]);
});

test("an idle root's line keeps only an action newer than what's under it, and a working one keeps it", () => {
  const items = [owner("go"), assistant("Done."), from("ab12cd34ef56", "finished"), assistant("")];
  const reply: Action = { kind: "text", text: "Done.", seq: 2 };
  const woken: Action = { kind: "in", from: "Check", text: "finished", seq: 3 };
  const line = (latest: Action, working = false) => body(text(tree(root("home", { latest, working, since: NOW, thread: thread(items) })), overview()))[0];
  expect(line(reply)).toBe(" ○ @home");
  expect(line(woken)).toBe(" ○ @home  ← Check: finished");
  expect(line({ kind: "error", text: "529", gaveUp: false })).toBe(" ○ @home");
  expect(line(reply, true)).toBe(" ⠋ @home 0s  Done.");
  // With nothing under it, the line keeps its action.
  expect(body(text(tree(root("home", { latest: { kind: "in", from: "you", text: "go", seq: 1 }, thread: thread([owner("go")]) })), overview()))).toEqual([" ○ @home  ← you: go"]);
  // An answer with no text keeps the older message off the line.
  const empty = tree(root("home", { latest: { kind: "in", from: "you", text: "stop", seq: 1 }, thread: thread([owner("stop"), assistant("")]) }));
  expect(body(text(empty, overview()))[0]).toBe(" ○ @home");
});

test("the selected root's name is reversed", () => {
  const t = tree(root("home"), root("notes"));
  expect(draw(t, overview({ selected: "notes" })).lines).toContain(" \x1b[2m○\x1b[0m \x1b[7m@notes\x1b[0m");
});

test("every row of a root, its sub-agents' and its reply's, opens it when clicked", () => {
  const t = tree(root("home", { working: true, thread: thread([owner("a"), assistant("Done.")]) }), sub("home", "Check"), root("notes"));
  const at = draw(t, overview());
  expect(at.clicks.slice(2, 10)).toEqual(["home", "home", "home", "home", undefined, "notes", undefined, undefined]);
});

test("a root's page: its thread under labels, the root's work at its end, and the message line", () => {
  const items = [owner("Why did the build break?"), call("c1"), result("c1"), assistant(BUILD), owner("stop"), assistant(""), owner("Push it.")];
  const t = tree(root("home", { working: true, since: NOW - 3000, latest: { kind: "call", name: "run_command", text: "git push", seq: 8 }, thread: thread(items, { working: true }) }));
  const lines = text(t, onPage("home"), 60, 30);
  expect(lines.slice(0, 2)).toEqual([" ‹ @home", "─".repeat(59)]);
  expect(body(lines).filter((l, i, all) => l !== "" || all.slice(0, i).some((x) => x !== ""))).toEqual([
    " you",
    "   Why did the build break?",
    "",
    " @home",
    "   The build broke because formatDate moved to src/time.ts,",
    "   and two imports still point at the old file.",
    "",
    " you",
    "   stop",
    "",
    " @home",
    "   answered with no text",
    "",
    " you",
    "   Push it.",
    "",
    " ⠋ @home 3s  → run_command git push",
  ]);
  expect(lines.slice(-2)).toEqual([" ›  Message @home", "─".repeat(59)]);
  const styled = draw(t, onPage("home"), 60, 30).lines;
  expect(styled).toContain("\x1b[2m ‹ \x1b[0m\x1b[1m@home\x1b[0m");
  expect(styled).toContain("\x1b[2m you\x1b[0m");
  expect(styled).toContain("\x1b[1m @home\x1b[0m");
  expect(styled).toContain("   \x1b[2manswered with no text\x1b[0m");
});

test("a page says a reply's root is still working, shows a notice in red and a pending message dimmed", () => {
  const t1 = thread([owner("go"), assistant("Started.")], { working: true });
  expect(draw(tree(root("home", { thread: t1 })), onPage("home")).lines).toContain("\x1b[1m @home\x1b[0m\x1b[2m  still working, and may reply again\x1b[0m");
  const t2 = thread([owner("go")]);
  t2.gaveUp("My model is failing.");
  t2.accept(t2.send("try again"));
  const lines = draw(tree(root("home", { thread: t2 })), onPage("home")).lines;
  expect(body(lines.map(plain)).filter((l) => l !== "")).toEqual([" you", "   go", " @home", "   My model is failing.", " you", "   try again"]);
  expect(lines).toContain("   \x1b[31mMy model is failing.\x1b[0m");
  expect(lines).toContain("   \x1b[2mtry again\x1b[0m");
});

test("a thread not yet read shows the blank space, and a stopped root's page asks for it", () => {
  const t = tree(root("archive", { state: "stopped", thread: new Thread() }));
  const at = draw(t, onPage("archive"));
  expect(body(at.lines.map(plain))).toEqual([]);
  expect(at.read).toEqual(["archive"]);
  expect(draw(tree(root("home", { thread: new Thread() })), onPage("home")).read).toEqual([]);
});

test("text wraps at spaces, keeping its line breaks, list items hanging and long words broken", () => {
  const rows = (s: string, cols = 24, indent = 3) => wrap(s, cols, indent).map((r) => r.segs.map((x) => x.t).join(""));
  expect(rows("one two three four five six seven")).toEqual(["   one two three four", "   five six seven"]);
  expect(rows("a\n\nb")).toEqual(["   a", "", "   b"]);
  expect(rows("- an item that runs over the line\n12. another that runs over too")).toEqual(["   - an item that runs", "     over the line", "   12. another that runs", "       over too"]);
  expect(rows("see https://example.com/a/very/long/path/indeed ok")).toEqual(["   see", "   https://example.com/a", "   /very/long/path/indee", "   d ok"]);
  // Code points, not UTF-16 units.
  expect(rows("é".repeat(25), 24, 3)).toEqual([`   ${"é".repeat(21)}`, "   éééé"]);
});

// A thread of n exchanges, each a one-line message and a one-line reply.
const exchanges = (n: number, from = 0) => Array.from({ length: n }, (_, i) => [owner(`message ${from + i}`), assistant(`reply ${from + i}`)]).flat();

test("a long page follows its end, and says how many rows lie above", () => {
  const t = tree(root("home", { thread: thread(exchanges(10)) }));
  const lines = text(t, onPage("home"), 60, 12);
  // The indicator takes a row, so counts it.
  expect(lines.slice(2, 10)).toEqual([" ↑ 54 more", "", " you", "   message 9", "", " @home", "   reply 9", ""]);
});

test("a page held up stays still as rows arrive below, and says how many lie below", () => {
  const th = thread(exchanges(10));
  const t = tree(root("home", { thread: th }));
  const end = draw(t, onPage("home"), 60, 12);
  const held = scroll(onPage("home"), end, -10);
  expect(held.page).toMatchObject({ mode: "held" });
  const before = text(t, held, 60, 12);
  expect(before[9]).toBe(" ↓ 11 more, end goes to the latest");
  th.item(21, owner("more"));
  th.item(22, assistant("Sure."));
  th.synced(22, false);
  const after = text(t, held, 60, 12);
  expect(after.slice(2, 9)).toEqual(before.slice(2, 9));
  expect(after[9]).toBe(" ↓ 17 more, end goes to the latest");
  // Scrolling back to the end follows it again.
  expect(scroll(held, draw(t, held, 60, 12), 100).page).toEqual({ mode: "end" });
});

test("a page held up stays still as earlier rows are read above it, and across a resize", () => {
  const all = exchanges(20);
  const th = new Thread();
  th.latest(all.slice(20).map((item, i) => ({ seq: 21 + i, item })), 20);
  const t = tree(root("home", { thread: th }));
  const held = scroll(onPage("home"), draw(t, onPage("home"), 60, 12), -30);
  const before = text(t, held, 60, 12);
  expect(before[2]).not.toBe(" ↑ earlier messages");
  th.earlier(all.slice(0, 20).map((item, i) => ({ seq: 1 + i, item })), 20);
  const after = text(t, held, 60, 12);
  expect(after.slice(3, 9)).toEqual(before.slice(3, 9));
  const wider = text(t, held, 80, 20);
  expect(wider[3]).toBe(before[3]);
});

test("a page at its top says earlier messages are still to read, and asks for them while fewer than a screen of rows lie above", () => {
  const all = exchanges(20);
  const th = new Thread();
  th.latest(all.slice(36).map((item, i) => ({ seq: 37 + i, item })), 4);
  const t = tree(root("home", { thread: th }));
  const at = draw(t, onPage("home"), 60, 30);
  expect(plain(at.lines[2]!)).toBe(" ↑ earlier messages");
  expect(at.earlier).toEqual(["home"]);
  // Home holds the page at its top as the earlier pages are read.
  const top = scroll(onPage("home"), at, -Infinity);
  expect(top.page).toEqual({ mode: "top" });
  th.earlier(all.slice(16, 36).map((item, i) => ({ seq: 17 + i, item })), 20);
  const more = draw(t, top, 60, 12);
  expect(plain(more.lines[2]!)).toBe(" ↑ earlier messages");
  expect(more.lines.map(plain)[4]).toBe("   message 8");
  expect(more.earlier).toEqual(["home"]);
  // Scrolled more than a screen down from the top, it asks for nothing.
  expect(draw(t, onPage("home"), 60, 12).earlier).toEqual([]);
  th.earlier(all.slice(0, 16).map((item, i) => ({ seq: 1 + i, item })), 20);
  const start = draw(t, top, 60, 12);
  expect(start.lines.map(plain)[3]).toBe(" you");
  expect(start.lines.map(plain)[4]).toBe("   message 0");
  expect(start.earlier).toEqual([]);
});

test("the overview asks for a running root's earlier pages until a reply that shows, a notice or the start", () => {
  const read = (items: Item[], start: boolean, state: Watched["state"] = "running") => draw(tree(root("home", { state, thread: thread(items, { start }) })), overview()).earlier;
  expect(read([owner("a"), call("c1"), result("c1")], false)).toEqual(["home"]);
  // A reply with no text that doesn't show isn't one.
  expect(read([from("ab12cd34ef56", "done"), assistant("")], false)).toEqual(["home"]);
  expect(read([assistant("Done."), owner("b")], false)).toEqual(["home"]);
  expect(read([owner("a"), assistant("Done."), owner("b")], false)).toEqual([]);
  expect(read([owner("a"), call("c1")], true)).toEqual([]);
  expect(read([owner("a")], false, "stopped")).toEqual([]);
  const notice = thread([owner("a")], { start: false });
  notice.gaveUp("gave up");
  expect(draw(tree(root("home", { thread: notice })), overview()).earlier).toEqual([]);
});

test("the overview scrolls, saying how many rows lie above and below", () => {
  const roots = Array.from({ length: 10 }, (_, i) => root(`r${i}`));
  const t = tree(...roots);
  const at = draw(t, overview(), 60, 10);
  expect(at.lines.map(plain).slice(2, 8)).toEqual([" ○ @r0", "", " ○ @r1", "", " ○ @r2", " ↓ 14 more"]);
  const down = scroll(overview(), at, 3);
  expect(text(t, down, 60, 10).slice(2, 8)).toEqual([" ↑ 4 more", " ○ @r2", "", " ○ @r3", "", " ↓ 11 more"]);
  expect(scroll(overview(), at, Infinity).top).toBe(at.max);
});

test("the footer: the message line and divider, then a note in yellow or sending… dimmed, the rows above one fewer", () => {
  const t = tree(root("home"));
  const typed = (o: Partial<ViewState["line"]>) => draw(t, overview({ line: { input: "@home hi", note: "", pasting: false, ...o } }), 40, 10).lines;
  expect(typed({}).slice(-2).map(plain)).toEqual([" › @home hi ", "─".repeat(39)]);
  expect(typed({}).at(-2)).toBe(" › @home hi\x1b[7m \x1b[0m");
  expect(typed({ note: "No root is named @work." }).slice(-3)).toEqual([" › @home hi\x1b[7m \x1b[0m", `\x1b[2m${"─".repeat(39)}\x1b[0m`, "\x1b[33m No root is named @work.\x1b[0m"]);
  expect(typed({ sending: true }).at(-1)).toBe("\x1b[2m sending…\x1b[0m");
  expect(typed({ sending: true })).toHaveLength(10);
  // A line longer than the terminal shows its end.
  expect(plain(typed({ input: `@home ${"x".repeat(60)}` }).at(-2)!)).toBe(` › …${"x".repeat(34)} `);
});

test("a page whose root is gone draws the overview", () => {
  expect(text(tree(root("notes")), onPage("home"))[0]).toBe(" jen");
});

// ---------------------------------------------------------------- input

// Three roots, home with a sub-agent and a reply, and a long thread for
// notes, at 60 by 12.
function inputs() {
  const t = tree(
    root("archive", { state: "stopped", thread: new Thread() }),
    root("home", { working: true, thread: thread([owner("a"), assistant("Done.")]) }),
    sub("home", "Check"),
    root("notes", { thread: thread(exchanges(10)) }),
  );
  // Types data on the screen s, with the layout drawn for it.
  const type = (data: string, s: ViewState, o: { timeout?: boolean } = {}) => input(data, s, draw(t, s, 60, 12), { roots: t.roots(), layout: (s) => draw(t, s, 60, 12), ...o });
  return { t, type };
}

const mouse = (button: number, y: number, end = "M") => `\x1b[<${button};5;${y}${end}`;

test("on the overview, ↓ selects the first root and ↑ the last, then each moves the selection, and Enter opens it", () => {
  const { type } = inputs();
  expect(type("\x1b[B", overview()).state.selected).toBe("archive");
  expect(type("\x1b[A", overview()).state.selected).toBe("notes");
  expect(type("\x1b[B\x1b[B", overview()).state.selected).toBe("home");
  expect(type("\x1bOB\x1bOB\x1bOB\x1bOB", overview()).state.selected).toBe("notes");
  expect(type("\x1b[B\x1b[B\r", overview()).state).toMatchObject({ where: { kind: "page", root: "home" }, page: { mode: "end" } });
  // With something typed, Enter is the message line's.
  expect(type("\r", overview({ selected: "home", line: { input: "@home hi", note: "", pasting: false } })).action).toEqual({ kind: "send", to: "home", text: "hi" });
  // With nothing selected, Enter does nothing.
  expect(type("\r", overview())).toMatchObject({ state: { where: { kind: "overview" } }, action: { kind: "none" } });
});

test("moving the selection to a root not wholly shown scrolls the overview to its first row", () => {
  const { type } = inputs();
  // notes's rows are 7 to 9, and 8 show: the overview scrolls as far as it
  // goes, 2.
  const s = type("\x1b[A", overview()).state;
  expect(s).toMatchObject({ selected: "notes", top: 2 });
  expect(type("\x1b[A\x1b[A", s).state).toMatchObject({ selected: "archive", top: 0 });
});

test("a click on the overview opens the root whose row it is, its sub-agents' and its reply's included", () => {
  const { type } = inputs();
  // Rows from 1: the header, the divider, then @archive, a blank line, @home.
  expect(type(mouse(0, 3), overview()).state.where).toEqual({ kind: "page", root: "archive" });
  expect(type(mouse(0, 4), overview()).state.where).toEqual({ kind: "overview" });
  expect(type(mouse(0, 6), overview()).state.where).toEqual({ kind: "page", root: "home" });
  expect(type(mouse(0, 8), overview()).state.where).toEqual({ kind: "page", root: "home" });
  // A release and a middle click do nothing.
  expect(type(mouse(0, 6, "m"), overview()).state.where).toEqual({ kind: "overview" });
  expect(type(mouse(1, 6), overview()).state.where).toEqual({ kind: "overview" });
});

test("on a page, a click on the header or Esc with nothing typed goes back, with the root selected and the line cleared", () => {
  const { type } = inputs();
  const page = onPage("notes", { line: { input: "", note: "x", pasting: false } });
  expect(type(mouse(0, 1), page).state).toMatchObject({ where: { kind: "overview" }, selected: "notes", line: { input: "", note: "" } });
  expect(type(mouse(0, 2), page).state.where).toEqual({ kind: "page", root: "notes" });
  expect(type("\x1b", page, { timeout: true }).state).toMatchObject({ where: { kind: "overview" }, selected: "notes" });
  // With something typed, Esc clears it.
  expect(type("\x1b", onPage("notes", { line: { input: "hi", note: "", pasting: false } }), { timeout: true }).state).toMatchObject({ where: { kind: "page" }, line: { input: "" } });
  // Opening a page clears the line too.
  expect(type("\r", overview({ selected: "home", line: { input: " ", note: "", pasting: false } })).state.line.input).toBe("");
});

test("Esc with nothing typed leaves the overview, and Ctrl-C and Ctrl-D leave either screen", () => {
  const { type } = inputs();
  expect(type("\x1b", overview(), { timeout: true }).action).toEqual({ kind: "leave" });
  for (const key of ["\x03", "\x04"]) {
    expect(type(key, overview()).action, JSON.stringify(key)).toEqual({ kind: "leave" });
    expect(type(key, onPage("home")).action, JSON.stringify(key)).toEqual({ kind: "leave" });
  }
  expect(type("\x03", onPage("home", { line: { input: "hi", note: "", pasting: false } })).action).toEqual({ kind: "leave" });
});

test("an ESC alone at a chunk's end is held: read with the next chunk when it comes in time, and Esc when it doesn't", () => {
  const { type } = inputs();
  const held = type("\x1b", onPage("notes"));
  expect(held).toMatchObject({ state: { held: "\x1b", where: { kind: "page" } }, action: { kind: "none" } });
  // The rest of an arrow: a scroll, not Esc.
  const next = type("[A", held.state);
  expect(next.state).toMatchObject({ held: "", where: { kind: "page" }, page: { mode: "held" } });
  expect(type("", held.state, { timeout: true }).state.where).toEqual({ kind: "overview" });
  // Two ESCs: the first is Esc.
  expect(type("\x1b\x1b[B", overview({ line: { input: "hi", note: "", pasting: false } })).state).toMatchObject({ line: { input: "" }, selected: "archive" });
});

test("a mouse sequence or a key's split across two chunks is held for the next", () => {
  const { type } = inputs();
  const first = type("\x1b[<0;5", overview());
  expect(first.state).toMatchObject({ held: "\x1b[<0;5", where: { kind: "overview" }, line: { input: "" } });
  expect(type(";6M", first.state).state.where).toEqual({ kind: "page", root: "home" });
  const ss3 = type("\x1bO", overview());
  expect(ss3.state.held).toBe("\x1bO");
  expect(type("A", ss3.state).state.selected).toBe("notes");
});

test("the wheel scrolls three rows, PgUp and PgDn half the rows shown, Home and End to the top and bottom", () => {
  const { type, t } = inputs();
  const end = draw(t, onPage("notes"), 60, 12);
  const up = type(mouse(64, 5), onPage("notes")).state;
  expect(up.page).toMatchObject({ mode: "held", top: end.top - 3 });
  expect(type(mouse(65, 5), up).state.page).toEqual({ mode: "end" });
  expect(type("\x1b[5~", onPage("notes")).state.page).toMatchObject({ mode: "held", top: end.top - 4 });
  expect(type("\x1b[A\x1b[A", onPage("notes")).state.page).toMatchObject({ mode: "held", top: end.top - 2 });
  expect(type("\x1b[H", onPage("notes")).state.page).toEqual({ mode: "top" });
  expect(type("\x1b[1~", onPage("notes")).state.page).toEqual({ mode: "top" });
  expect(type("\x1b[F", up).state.page).toEqual({ mode: "end" });
  expect(type("\x1b[4~", up).state.page).toEqual({ mode: "end" });
  // The overview scrolls from its top.
  const many = tree(...Array.from({ length: 10 }, (_, i) => root(`r${i}`)));
  const go = (data: string, s: ViewState) => input(data, s, draw(many, s, 60, 12), { roots: many.roots(), layout: (s) => draw(many, s, 60, 12) }).state.top;
  expect(go(mouse(65, 5), overview())).toBe(3);
  expect(go(`${mouse(65, 5)}${mouse(65, 5)}`, overview())).toBe(6);
  expect(go("\x1b[6~", overview())).toBe(4);
  expect(go("\x1b[F", overview())).toBe(draw(many, overview(), 60, 12).max);
  expect(go("\x1b[H", overview({ top: 5 }))).toBe(0);
});

test("a paste is passed through whole, its sequences and line breaks text, and keys around it still work", () => {
  const { type } = inputs();
  const pasted = type("\x1b[200~fix\x1b[A the\r\ntests\x1b[201~\x1b[B", overview({ line: { input: "@home ", note: "", pasting: false } }));
  // In a paste, an arrow's sequence is text, as keys reads it, without its ESC.
  expect(pasted.state.line.input).toBe("@home fix[A the tests");
  expect(pasted.state.selected).toBe("archive");
  // Split across chunks.
  const a = type("\x1b[200~fix\r", onPage("home"));
  expect(a.state.line).toMatchObject({ input: "fix ", pasting: true });
  const b = type("the tests\x1b[201~\r", a.state);
  expect(b.action).toEqual({ kind: "send", to: "home", text: "fix the tests" });
});

test("typing goes to the message line, and on a page Enter sends to its root", () => {
  const { type } = inputs();
  expect(type("@ho\t", overview()).state.line.input).toBe("@home ");
  expect(type("hello\r", onPage("notes")).action).toEqual({ kind: "send", to: "notes", text: "hello" });
  expect(type("fix it\r", overview()).state.line.note).toBe("Start with the @name of the root it's for.");
});

// ---------------------------------------------------------------- drawing

test("the display enters the alternate screen with its first frame, writes only rows that changed, redraws all after a resize, and restores the terminal before its last line", () => {
  const written: string[] = [];
  const out = { write: (t: string) => void written.push(t), columns: 80, rows: 3 };
  const display = new FullScreen(out);
  display.draw(["a", "b", "c"]);
  display.draw(["a", "B", "c"]);
  out.columns = 60;
  display.draw(["a", "B", "c"]);
  display.close("@home is still working. Run jen to watch again.");
  display.close("again");
  display.draw(["x"]);
  expect(written).toEqual([
    // Synchronized: the alternate screen, the cursor hidden, autowrap off,
    // bracketed paste and mouse reporting on, then each row addressed.
    "\x1b[?2026h\x1b[?1049h\x1b[?25l\x1b[?7l\x1b[?2004h\x1b[?1000h\x1b[?1006h\x1b[1;1Ha\x1b[K\x1b[2;1Hb\x1b[K\x1b[3;1Hc\x1b[K\x1b[?2026l",
    "\x1b[?2026h\x1b[2;1HB\x1b[K\x1b[?2026l",
    "\x1b[?2026h\x1b[2J\x1b[1;1Ha\x1b[K\x1b[2;1HB\x1b[K\x1b[3;1Hc\x1b[K\x1b[?2026l",
    // Mouse reporting and paste off, autowrap and the cursor on, the user's
    // screen back, and only then the line.
    "\x1b[?1006l\x1b[?1000l\x1b[?2004l\x1b[?7h\x1b[?25h\x1b[?1049l@home is still working. Run jen to watch again.\n",
  ]);
  // Closed before it drew, it only writes the line.
  const quiet: string[] = [];
  new FullScreen({ write: (t) => void quiet.push(t), columns: 80, rows: 3 }).close("bye");
  expect(quiet).toEqual(["bye\n"]);
});

// A terminal whose writes, keys, resizes and exit a test drives, with the
// screen its writes leave.
function fakeTerminal(columns = 60, rows = 16) {
  const written: string[] = [];
  let key: (data: string) => void = () => {};
  let resize = () => {};
  let exit = () => {};
  const restored = { keys: false };
  const terminal: ScreenOptions["terminal"] = {
    out: { write: (t) => void written.push(t), columns, rows },
    onResize: (l) => ((resize = l), () => (resize = () => {})),
    keys: (l) => ((key = l), () => void (restored.keys = true)),
    onExit: (l) => ((exit = l), () => (exit = () => {})),
  };
  // The screen's rows, from every row written.
  const screen = () => {
    const rowsAt: string[] = Array.from({ length: terminal.out.rows }, () => "");
    for (const w of written) for (const m of w.matchAll(/\x1b\[(\d+);1H(.*?)\x1b\[K/g)) rowsAt[Number(m[1]) - 1] = plain(m[2]!);
    return rowsAt;
  };
  return { terminal, written, screen, restored, key: (d: string) => key(d), resize: () => resize(), exit: () => exit() };
}

afterEach(() => vi.useRealTimers());

test("the view draws while an agent works, and otherwise only on a change, a key or a resize, and closes once", () => {
  vi.useFakeTimers();
  const home = root("home");
  const t = fakeTerminal();
  const view = openScreen({ terminal: t.terminal, tree: tree(home), now: Date.now, send: async () => {}, onLeave: () => {} });
  expect(t.written).toHaveLength(1);
  vi.advanceTimersByTime(400);
  expect(t.written).toHaveLength(1);
  view.changed();
  vi.advanceTimersByTime(80);
  expect(t.written).toHaveLength(2);
  t.resize();
  t.key("a");
  expect(t.written).toHaveLength(4);
  home.working = true;
  vi.advanceTimersByTime(400);
  expect(t.written).toHaveLength(9);
  view.close();
  t.exit();
  expect(t.restored.keys).toBe(true);
  vi.advanceTimersByTime(400);
  expect(t.written).toHaveLength(10);
  expect(t.written.filter((w) => w.includes("\x1b[?1049l"))).toHaveLength(1);
});

test("the process exiting restores the terminal, and Esc on the overview leaves, after its wait", () => {
  vi.useFakeTimers();
  const t = fakeTerminal();
  let left = 0;
  openScreen({ terminal: t.terminal, tree: tree(root("home")), now: Date.now, send: async () => {}, onLeave: () => left++ });
  t.key("\x1b");
  expect(left).toBe(0);
  vi.advanceTimersByTime(50);
  expect(left).toBe(1);
  t.exit();
  expect(t.written.at(-1)).toBe("\x1b[?1006l\x1b[?1000l\x1b[?2004l\x1b[?7h\x1b[?25h\x1b[?1049l");
});

test("a message is shown on its root's page once accepted, then undimmed once saved, or kept with the runtime's reason", async () => {
  const t = fakeTerminal();
  const th = thread([owner("hi"), assistant("Hello.")]);
  const sent: [string, string][] = [];
  let refuse = false;
  let accept!: () => void;
  const view = openScreen({
    terminal: t.terminal,
    tree: tree(root("home", { thread: th })),
    now: Date.now,
    root: "home",
    onLeave: () => {},
    send: (to, text) => {
      if (refuse) return Promise.reject(new ApiError(409, "agent home is being deleted"));
      sent.push([to, text]);
      return new Promise<void>((resolve) => (accept = resolve));
    },
  });
  t.key("fix the tests\r");
  // Enter while it's sent sends nothing more.
  t.key("\r");
  expect(sent).toEqual([["home", "fix the tests"]]);
  expect(t.screen().slice(-3)).toEqual([" › fix the tests ", "─".repeat(59), " sending…"]);
  accept();
  await vi.waitFor(() => expect(t.screen().at(-2)).toBe(" ›  Message @home"));
  expect(t.screen().slice(-5, -3)).toEqual([" you", "   fix the tests"]);
  expect(t.written.at(-1)).toContain("\x1b[2mfix the tests\x1b[0m");
  th.item(3, owner("fix the tests"));
  view.changed();
  await vi.waitFor(() => expect(t.written.at(-1)).toContain("   fix the tests\x1b[K"));
  refuse = true;
  t.key("again\r");
  await vi.waitFor(() => expect(t.screen().at(-1)).toBe(" Not sent: agent home is being deleted"));
  expect(t.screen().at(-3)).toBe(" › again ");
  expect(th.entries().filter((e) => e.text === "again")).toEqual([]);
  view.close();
});

// The view of a fake runtime's roots, as jen runs it.
async function live(runtime: FakeRuntime, root?: string, size: [number, number] = [60, 16]) {
  const api = new Api(`http://127.0.0.1:${runtime.port}`, runtime.token);
  const t = fakeTerminal(...size);
  let view: ReturnType<typeof openScreen> | undefined;
  const watcher = new Watcher({ api, threads: true, pollMs: 20, retryMs: 10, onChange: () => view?.changed() });
  await watcher.start();
  const id = root === undefined ? undefined : [...runtime.agents.values()].find((a) => a.name === root)!.id;
  view = openScreen({ terminal: t.terminal, tree: watcher, now: Date.now, root: id, send: (to, text) => api.post(to, text), onLeave: () => {} });
  return { t, close: () => (view!.close(), watcher.close()) };
}

let runtime: FakeRuntime | undefined;
afterEach(async () => {
  await runtime?.close();
  runtime = undefined;
});

test("a page whose root is deleted goes back to the overview", async () => {
  runtime = new FakeRuntime();
  await runtime.listen();
  const home = runtime.add({ name: "home" });
  runtime.add({ name: "notes" });
  runtime.save(home.id, [owner("hi"), assistant("Hello.")]);
  const { t, close } = await live(runtime, "home");
  try {
    await vi.waitFor(() => expect(t.screen()[0]).toBe(" ‹ @home"));
    runtime.agents.delete(home.id);
    await vi.waitFor(() => expect(t.screen()[0]).toBe(" jen"));
    expect(t.screen()[2]).toBe(" ○ @notes");
  } finally {
    close();
  }
});

test("Home on the page of a root with more than 200 items reads back to its first message", async () => {
  runtime = new FakeRuntime();
  await runtime.listen();
  const home = runtime.add({ name: "home" });
  for (let i = 0; i < 300; i++) runtime.save(home.id, [owner(`message ${i}`), call(`c${i}`), result(`c${i}`), assistant(`reply ${i}`)]);
  const { t, close } = await live(runtime, "home");
  try {
    await vi.waitFor(() => expect(t.screen().slice(-6, -2)).toEqual(["", " @home", "   reply 299", ""]));
    t.key("\x1b[H");
    await vi.waitFor(() => expect(t.screen().slice(2, 5)).toEqual(["", " you", "   message 0"]), { timeout: 5000 });
    // Six full pages, then one that finds the start.
    expect(runtime.reads.length).toBe(7);
  } finally {
    close();
  }
});

test("the overview shows a reply more than 200 items back", async () => {
  runtime = new FakeRuntime();
  await runtime.listen();
  const home = runtime.add({ name: "home" });
  runtime.save(home.id, [owner("go"), assistant("Started, and I'll keep at it.")]);
  runtime.save(home.id, [from("ab12cd34ef56", "started the job")]);
  for (let i = 0; i < 150; i++) runtime.save(home.id, [call(`c${i}`), result(`c${i}`)]);
  const { t, close } = await live(runtime);
  try {
    await vi.waitFor(() => expect(t.screen().slice(2, 5)).toEqual([" ○ @home  → run_command", "", "    Started, and I'll keep at it."]));
    expect(runtime.reads.map((r) => r.query)).toEqual(["limit=200", "before=104&limit=200"]);
  } finally {
    close();
  }
});

// ---------------------------------------------------------------- found in review

test("the keys after one that switches screens in the same chunk are read against the screen switched to", () => {
  const long = Array.from({ length: 20 }, (_, i) => `line ${i}`).join("\n");
  const roots = Array.from({ length: 6 }, (_, i) => root(`r${i}`, { thread: thread([owner("a"), assistant(i === 1 ? long : "A reply.")]) }));
  const t = tree(...roots);
  const type = (data: string, s: ViewState) => input(data, s, draw(t, s, 60, 12), { roots: t.roots(), layout: (s) => draw(t, s, 60, 12) });
  expect(draw(t, overview(), 60, 12).max).toBeGreaterThan(0);
  // Enter opens r1's page, which the scroll then scrolls.
  for (const data of ["\r\x1b[A", "\r\x1b[5~", "\r\x1b[<64;3;3M"]) {
    const next = type(data, overview({ selected: "r1" }));
    expect(next.state.where, JSON.stringify(data)).toEqual({ kind: "page", root: "r1" });
    expect(next.state.page.mode, JSON.stringify(data)).toBe("held");
  }
  // Text, Ctrl-C and a paste go to the page's line.
  expect(type("\rhello", overview({ selected: "r1" })).state.line.input).toBe("hello");
  expect(type("\r\x03", overview({ selected: "r1" })).action).toEqual({ kind: "leave" });
  let s = overview({ selected: "r1" });
  for (const data of ["\r\x1b[200~first line\n", "second line\nthird", " line\x1b[201~"]) {
    const next = type(data, s);
    expect(next.action, JSON.stringify(data)).toEqual({ kind: "none" });
    s = next.state;
  }
  expect(s.line.input).toBe("first line second line third line");
  // A click opens a page, and the wheel then scrolls it.
  expect(type("\x1b[<0;3;3M\x1b[<64;3;3M", overview()).state).toMatchObject({ where: { kind: "page", root: "r0" }, page: { mode: "end" } });
  // Back on the overview, ↓ selects the next root.
  expect(type("\x1b\x1b[B", onPage("r2")).state).toMatchObject({ where: { kind: "overview" }, selected: "r3" });
});

test("a root selected below what's shown is scrolled to with its line in view, under the indicator", () => {
  const long = Array.from({ length: 12 }, (_, i) => `item ${i}`).join("\n");
  const t = tree(...["archive", "home", "notes"].map((name) => root(name, { thread: thread([owner("a"), assistant(long)]) })));
  let s = overview();
  for (let i = 0; i < 2; i++) s = input("\x1b[B", s, draw(t, s, 50, 20), { roots: t.roots(), layout: (s) => draw(t, s, 50, 20) }).state;
  expect(s.selected).toBe("home");
  const lines = draw(t, s, 50, 20).lines;
  expect(lines.map(plain).slice(2, 4)).toEqual([" ↑ 15 more", " ○ @home"]);
  expect(lines[3]).toContain("\x1b[7m@home\x1b[0m");
});

test("a reply's tabs show as spaces, and no control character or escape sequence in it reaches the terminal", () => {
  const t = tree(root("home", { latest: { kind: "text", text: "a\tb\x1b[2Jc" }, working: true, thread: thread([owner("build"), assistant("build:\n\tgo build ./...\n\x1b[31mred\x1b[0m\x07 done\r")]) }));
  const lines = draw(t, onPage("home"), 60, 16).lines;
  expect(lines.map(plain).filter((l) => l.startsWith("   "))).toEqual(["   build", "   build:", "           go build ./...", "   [31mred[0m done"]);
  expect(lines.join("")).not.toMatch(/\t|\x07|\r|\x1b\[(2J|31m)/);
  // The agents' lines too.
  expect(draw(t, overview(), 60, 16).lines.map(plain)[2]).toBe(" ⠋ @home  a b[2Jc");
  // And a tool's name, which the model chose.
  const called = tree(root("home", { latest: { kind: "call", name: "run\x1b[2J\tx", text: "cmd" }, working: true }));
  const line = draw(called, overview(), 60, 16).lines[2]!;
  expect(plain(line)).toBe(" ⠋ @home  → run[2J x cmd");
  expect(line).not.toMatch(/\t|\x1b\[2J/);
});

test("a sequence's start held at a chunk's end is read alone once its wait is up, so Alt+[ doesn't swallow the keys after it", () => {
  const { type } = inputs();
  const held = type("\x1b[", overview({ line: { input: "hi", note: "", pasting: false } }));
  expect(held.state.held).toBe("\x1b[");
  const alone = type("", held.state, { timeout: true });
  expect(alone.state.held).toBe("");
  expect(type("a", alone.state).state.line.input).toBe("hia");
  // Keys that could continue a paste's marker are typed too.
  let s = alone.state;
  for (const data of ["2", "0", "x"]) s = type(data, s).state;
  expect(s.line.input).toBe("hi20x");
  // As is what came with it.
  expect(type("", type("\x1b[2", s).state, { timeout: true }).state.line.input).toBe("hi20x2");
});

test("the view reads what it holds alone once its wait is up, with no key after it", () => {
  vi.useFakeTimers();
  const t = fakeTerminal();
  openScreen({ terminal: t.terminal, tree: tree(root("home", { thread: thread([owner("hi"), assistant("Hello.")]) })), now: Date.now, root: "home", send: async () => {}, onLeave: () => {} });
  t.key("\x1b[");
  vi.advanceTimersByTime(50);
  t.key("2");
  t.key("x");
  expect(t.screen()).toContain(" › 2x ");
});

test("a stopped root's page whose first read fails is read again with no key pressed", async () => {
  runtime = new FakeRuntime();
  await runtime.listen();
  const archive = runtime.add({ name: "archive", state: "stopped" });
  runtime.save(archive.id, [owner("hi"), assistant("Hello.")]);
  let failed = 0;
  runtime.intercept = (method, path) => (method === "GET" && path.includes("/conversation") && failed++ === 0 ? 500 : undefined);
  const { t, close } = await live(runtime, "archive");
  try {
    await vi.waitFor(() => expect(t.screen()).toContain("   Hello."));
    expect(failed).toBe(2);
  } finally {
    close();
  }
});

test("a click after the wheel in one chunk opens the root under the pointer once scrolled", () => {
  const t = tree(...Array.from({ length: 8 }, (_, i) => root(`r${i}`, { thread: thread([owner("hi"), assistant(`Reply from r${i}.`)]) })));
  const at = (s: ViewState) => draw(t, s, 60, 12);
  const type = (data: string, s: ViewState) => input(data, s, at(s), { roots: t.roots(), layout: at });
  const want = at(type("\x1b[<65;3;6M", overview()).state).clicks[5];
  expect(want).toBeDefined();
  expect(at(overview()).clicks[5]).not.toBe(want);
  expect(type("\x1b[<65;3;6M\x1b[<0;3;6M", overview()).state.where).toEqual({ kind: "page", root: want });
});

test("a click after Esc on a page in one chunk opens the root clicked on the overview", () => {
  const t = tree(...["r0", "r1", "r2"].map((n) => root(n, { thread: thread([owner("hi"), assistant(`Reply from ${n}.`)]) })));
  const at = (s: ViewState) => draw(t, s, 60, 12);
  expect(at(overview()).clicks[2]).toBe("r0");
  expect(input("\x1b\x1b[<0;3;3M", onPage("r2"), at(onPage("r2")), { roots: t.roots(), layout: at }).state.where).toEqual({ kind: "page", root: "r0" });
});

test("a root deleted since the last frame doesn't open, and the keys after it are read on the overview", () => {
  const all = tree(...Array.from({ length: 8 }, (_, i) => root(`r${i}`, { thread: thread([owner("hi"), assistant(`Reply from r${i}.`)]) })));
  const s = overview({ selected: "r1" });
  const last = draw(all, s, 60, 12);
  const t: ScreenTree = { ...all, roots: () => all.roots().filter((r) => r.id !== "r1") };
  const next = input("\r\x1b[<65;3;3M", s, last, { roots: t.roots(), layout: (s) => draw(t, s, 60, 12) });
  expect(next.state.where).toEqual({ kind: "overview" });
  expect(next.state.top).toBeGreaterThan(0);
});
