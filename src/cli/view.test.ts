import { afterEach, expect, test, vi } from "vitest";
import { ApiError } from "./api.ts";
import { Display, duration, emptyLine, frame, keys, leaves, leaving, openView, SPINNER, type Line, type Terminal, type Tree } from "./view.ts";
import type { Watched } from "./watch.ts";

const plain = (text: string) => text.replace(/\x1b\[[0-9;?]*[A-Za-z]/g, "");
const NOW = 1_000_000;

// A tree of agents: each as [agent, its children].
function tree(...roots: [Watched, Watched[]?][]): Tree {
  const all = new Map<string, Watched[]>();
  const add = (a: Watched, children: Watched[] = []) => all.set(a.id, children);
  for (const [root, children] of roots) add(root, children);
  return { roots: () => roots.map(([r]) => r), children: (id) => all.get(id) ?? [] };
}
const agent = (a: Partial<Watched> & { id: string }): Watched => ({ parent: null, name: null, model: "openai/gpt-6-luna", state: "running", working: false, ...a });
const size = { columns: 100, rows: 30, now: NOW };

test("each root, a blank line between, with the agents under it indented by depth", () => {
  const deeper = agent({ id: "bbbbbbbbbbbb", parent: "aaaaaaaaaaaa" });
  const sub = agent({ id: "aaaaaaaaaaaa", parent: "h" });
  const t: Tree = {
    roots: () => [agent({ id: "a", name: "archive", state: "stopped" }), agent({ id: "h", name: "home" }), agent({ id: "n", name: "notes" })],
    children: (id) => (id === "h" ? [sub] : id === "aaaaaaaaaaaa" ? [deeper] : []),
  };
  expect(frame(t, { ...size, line: emptyLine() }).map(plain)).toEqual([
    "· @archive",
    "",
    "○ @home",
    "  ○ aaaaaaaaaaaa",
    "    ○ bbbbbbbbbbbb",
    "",
    "○ @notes",
    "",
    "›  @name and a message",
    "",
    "esc leave",
  ]);
});

test("a stopped root is dimmed with nothing under it, and a stopped sub-agent doesn't show", () => {
  const t = tree(
    [agent({ id: "a", name: "archive", state: "stopped", latest: { kind: "text", text: "old" } }), [agent({ id: "s1", state: "stopped" })]],
    [agent({ id: "h", name: "home" }), [agent({ id: "s2", state: "stopped" }), agent({ id: "s3" })]],
  );
  const lines = frame(t, size);
  expect(lines[0]).toBe("\x1b[2m·\x1b[0m \x1b[2m@archive\x1b[0m");
  expect(lines.map(plain)).toEqual(["· @archive", "", "○ @home", "  ○ s3", "", "q leave"]);
  // A running root's name is bold.
  expect(lines[2]).toContain("\x1b[1m@home\x1b[0m");
});

test("a sub-agent shows its name plain, its model without the provider, dimmed, when it isn't its root's, and its ID without a name", () => {
  const t = tree([
    agent({ id: "h", name: "home" }),
    [
      agent({ id: "s1", parent: "h", name: "Release 2.3", model: "openai/gpt-6.2-sol" }),
      agent({ id: "s2", parent: "h", name: "Notes" }),
      agent({ id: "aaaaaaaaaaaa", parent: "h", name: null }),
    ],
  ]);
  const lines = frame(t, size);
  expect(lines.map(plain).slice(0, 4)).toEqual(["○ @home", "  ○ Release 2.3 gpt-6.2-sol", "  ○ Notes", "  ○ aaaaaaaaaaaa"]);
  expect(lines[1]).toContain(" Release 2.3\x1b[2m gpt-6.2-sol\x1b[0m");
  // A sub-agent's name isn't bold, as a root's is.
  expect(lines[1]).not.toContain("\x1b[1m");
});

test("a sub-agent under a sub-agent on another model shows the model it runs on, against its root's", () => {
  const lead = agent({ id: "s1", parent: "h", name: "Lead", model: "openai/gpt-6.1-terra" });
  const t: Tree = {
    roots: () => [agent({ id: "h", name: "home" })],
    children: (id) => (id === "h" ? [lead] : id === "s1" ? [agent({ id: "s2", parent: "s1", name: "Helper", model: "openai/gpt-6.1-terra" })] : []),
  };
  expect(frame(t, size).map(plain).slice(0, 3)).toEqual(["○ @home", "  ○ Lead gpt-6.1-terra", "    ○ Helper gpt-6.1-terra"]);
});

test("a working agent has a cyan spinner and its time, dimmed; an idle one neither", () => {
  const t = tree([agent({ id: "h", name: "home", working: true, since: NOW - 8_000 })], [agent({ id: "n", name: "notes", since: NOW - 8_000 })]);
  const lines = frame(t, size);
  expect(lines[0]).toBe(`\x1b[36m${SPINNER[Math.floor(NOW / 80) % SPINNER.length]}\x1b[0m \x1b[1m@home\x1b[0m\x1b[2m 8s\x1b[0m`);
  expect(plain(lines[2]!)).toBe("○ @notes");
  expect(duration(59_999)).toBe("59s");
  expect(duration(61_000)).toBe("1m 01s");
  expect(duration(3_725_000)).toBe("1h 02m");
});

test("each kind of action, its symbol and its color", () => {
  const line = (latest: Watched["latest"]) => frame(tree([agent({ id: "h", name: "home", latest })]), size)[0]!;
  expect(plain(line({ kind: "call", name: "run_command", text: "npm test" }))).toBe("○ @home  → run_command npm test");
  expect(plain(line({ kind: "call", name: "wait", text: "" }))).toBe("○ @home  → wait");
  expect(plain(line({ kind: "in", from: "you", text: "fix the\ntests" }))).toBe("○ @home  ← you: fix the tests");
  expect(line({ kind: "text", text: "done" })).toContain("\x1b[2mdone\x1b[0m");
  expect(line({ kind: "error", text: "529 Overloaded", gaveUp: false })).toContain("\x1b[33m! 529 Overloaded\x1b[0m");
  expect(line({ kind: "error", text: "I've stopped working", gaveUp: true })).toContain("\x1b[31m! I've stopped working\x1b[0m");
});

test("a line wider than the terminal is cut with …", () => {
  const t = tree([agent({ id: "h", name: "home", latest: { kind: "text", text: "x".repeat(200) } })]);
  const lines = frame(t, { ...size, columns: 40 });
  expect(plain(lines[0]!)).toBe(`○ @home  ${"x".repeat(29)}…`);
  expect([...plain(lines[0]!)].length).toBe(39);
});

test("a tree taller than the terminal ends with how many lines are left out", () => {
  const subs = Array.from({ length: 30 }, (_, i) => agent({ id: `s${i}` }));
  const lines = frame(tree([agent({ id: "h", name: "home" }), subs]), { ...size, rows: 12, line: emptyLine() });
  expect(lines).toHaveLength(11);
  expect(plain(lines[6]!)).toBe("… 25 more lines. Make the terminal taller to see them.");
  expect(plain(lines[5]!)).toBe("  ○ s4");
});

test("a terminal too short for the view loses the blank lines, then the tree's last lines", () => {
  const t = tree([agent({ id: "h", name: "home" }), [agent({ id: "s1" }), agent({ id: "s2" })]]);
  const at = (rows: number, line?: Line) => frame(t, { ...size, rows, line }).map(plain);
  expect(at(4, emptyLine())).toEqual(["… 3 more lines. Make the terminal taller to see them.", "›  @name and a message", "esc leave"]);
  expect(at(3, emptyLine())).toEqual(["›  @name and a message", "esc leave"]);
  expect(at(5, emptyLine())).toEqual(["○ @home", "… 2 more lines. Make the terminal taller to see them.", "›  @name and a message", "esc leave"]);
  expect(at(6, emptyLine())).toEqual(["… 3 more lines. Make the terminal taller to see them.", "", "›  @name and a message", "", "esc leave"]);
  expect(at(3)).toEqual(["… 3 more lines. Make the terminal taller to see them.", "q leave"]);
  expect(at(1)).toEqual(["q leave"]);
  // Without keys, only Ctrl-C leaves.
  expect(frame(t, { ...size, keys: false }).map(plain).at(-1)).toBe("ctrl-c leave");
  // A frame ends without a line break, so it takes only its own rows, and
  // one is always spared.
  for (const rows of [2, 3, 4, 5, 6, 7]) expect(at(rows, emptyLine()).length, String(rows)).toBeLessThan(rows);
});

test("the message line: its placeholder for one root, what's typed, a note, and its end when it's long", () => {
  const t = tree([agent({ id: "h", name: "home" })]);
  const at = (line: Partial<Line>, single?: string, columns = 100) => frame(t, { ...size, columns, line: { ...emptyLine(), ...line }, single }).slice(-3).map(plain);
  expect(at({}, "home")).toEqual(["›  Message @home", "", "esc leave"]);
  expect(at({ input: "@home hi" })).toEqual(["› @home hi ", "", "enter send  esc clear"]);
  expect(at({ input: "hi", note: "Start with the @name of the root it's for." })).toEqual(["› hi ", "", "Start with the @name of the root it's for."]);
  expect(at({ input: `@home ${"a".repeat(50)}end` }, undefined, 30)[0]).toBe(`› …${"a".repeat(22)}end `);
});

test("leaving names the roots still working and how to watch them again", () => {
  const home = agent({ id: "h", name: "home", working: true });
  const notes = agent({ id: "n", name: "notes", working: true });
  const work = agent({ id: "w", name: "work", working: true });
  expect(leaving([home])).toBe("@home is still working. Run jen to watch again.");
  expect(leaving([home], "home")).toBe("@home is still working. Run jen @home to watch again.");
  expect(leaving([home, notes, work])).toBe("@home, @notes and @work are still working. Run jen to watch again.");
  expect(leaving([agent({ id: "x", name: "x" })])).toBeUndefined();
});

// ---------------------------------------------------------------- keys

const roots = { roots: ["home", "notes"] };
const type = (data: string, line: Partial<Line> = {}, o = roots) => keys(data, { ...emptyLine(), ...line }, o);

test("typing, Backspace and Ctrl-U", () => {
  expect(type("héllo").line.input).toBe("héllo");
  expect(type("\x7f", { input: "ab😀" }).line.input).toBe("ab");
  expect(type("\b", { input: "ab" }).line.input).toBe("a");
  expect(type("\x15", { input: "abc" }).line.input).toBe("");
  expect(type("ab").action).toEqual({ kind: "none" });
});

test("Tab completes a root's @name, or lists those it could be", () => {
  expect(type("\t", { input: "@ho" }).line.input).toBe("@home ");
  expect(type("\t", { input: "" }).line).toMatchObject({ input: "@", note: "@home  @notes" });
  expect(type("\t", { input: "@h" }, { roots: ["home", "hotel"] }).line).toMatchObject({ input: "@ho", note: "@home  @hotel" });
  expect(type("\t", { input: "hi" }).line.input).toBe("hi");
  expect(type("\t", { input: "" }, { roots: ["home"], single: "home" } as never).line.input).toBe("");
});

test("a paste is taken whole, its line breaks as spaces, and nothing in it is a key", () => {
  expect(type("\x1b[200~line one\r\nline two\nthree\x1b[201~", { input: "@home " }).line.input).toBe("@home line one line two three");
  // A paste split across chunks.
  const first = type("\x1b[200~a\r", { input: "" });
  expect(first.line.pasting).toBe(true);
  expect(keys("b\x1b\x03\x1b[201~", first.line, roots).line).toMatchObject({ input: "a b", pasting: false });
});

test("a paste's markers split between chunks are still seen", () => {
  // The end marker split: the paste ends, and Enter is a key again.
  const a = type("\x1b[200~fix the\ntests\x1b[20", { input: "@home " });
  expect(a.line).toMatchObject({ input: "@home fix the tests", pasting: true, pending: "\x1b[20" });
  const b = keys("1~\r", a.line, roots);
  expect(b).toMatchObject({ line: { pasting: false }, action: { kind: "send", to: "home", text: "fix the tests" } });
  expect(b.line.pending).toBeUndefined();
  // The start marker split: the paste's line breaks are spaces, not Enter.
  const c = type("\x1b[20", { input: "@home " });
  expect(c.action).toEqual({ kind: "none" });
  expect(keys("0~first line\nsecond line\x1b[201~", c.line, roots).line).toMatchObject({ input: "@home first line second line", pasting: false });

  // The end marker split right after its ESC: in a paste, ESC can only start it.
  const d = type("\x1b[200~fix the\ntests\x1b", { input: "@home " });
  expect(d.line).toMatchObject({ pasting: true, pending: "\x1b" });
  expect(keys("[201~\r", d.line, roots).action).toEqual({ kind: "send", to: "home", text: "fix the tests" });
  // Outside a paste, Esc alone at a chunk's end is still Esc.
  expect(type("\x1b").action).toEqual({ kind: "leave" });
});

test("Alt+[ at a read's end doesn't swallow the next key", () => {
  const altBracket = type("\x1b[", { input: "@home hi" });
  expect(keys("\r", altBracket.line, roots).action).toEqual({ kind: "send", to: "home", text: "hi" });
  for (const next of ["h", "@", "12 tests"]) expect(keys(next, type("\x1b[", { input: "a" }).line, roots).line, next).toMatchObject({ input: `a${next}` });
  // A key's sequence comes in one write: read whole, it does nothing.
  expect(type("\x1b[A", { input: "a" }).line.input).toBe("a");
});

test("arrows and other sequences do nothing", () => {
  expect(type("\x1b[A\x1b[D\x1bOH\x1b[3~", { input: "hi" })).toEqual({ line: { input: "hi", note: "", pasting: false }, action: { kind: "none" } });
});

test("Enter sends a message to the root it names, with every root shown", () => {
  expect(type("\r", { input: "@home  fix the tests " })).toMatchObject({ action: { kind: "send", to: "home", text: "fix the tests" }, line: { input: "@home  fix the tests " } });
  expect(type("\r", { input: "   " }).action).toEqual({ kind: "none" });
});

test("Enter sends the whole line to the one root shown", () => {
  expect(type("\r", { input: "@notes hi" }, { roots: ["home", "notes"], single: "home" } as never).action).toEqual({ kind: "send", to: "home", text: "@notes hi" });
});

test("a message that doesn't start with @<name> isn't sent", () => {
  expect(type("\r", { input: "fix the tests" })).toEqual({ line: { input: "fix the tests", note: "Start with the @name of the root it's for.", pasting: false }, action: { kind: "none" } });
});

test("a message to an unknown root isn't sent, and the note names the roots", () => {
  expect(type("\r", { input: "@work hi" }).line).toMatchObject({ input: "@work hi", note: "No root is named @work. The roots are @home, @notes." });
});

test("a message with only a name isn't sent", () => {
  expect(type("\r", { input: "@home " }).line).toMatchObject({ input: "@home ", note: "Write a message after @home." });
});

test("a note lasts until the next key", () => {
  expect(type("x", { input: "hi", note: "Start with the @name of the root it's for." }).line.note).toBe("");
});

test("Esc clears what's typed, or leaves; Ctrl-C leaves; Ctrl-D leaves on an empty line", () => {
  expect(type("\x1b", { input: "hi" })).toMatchObject({ line: { input: "" }, action: { kind: "none" } });
  expect(type("\x1b").action).toEqual({ kind: "leave" });
  expect(type("\x03", { input: "hi" }).action).toEqual({ kind: "leave" });
  expect(type("\x04", { input: "hi" })).toMatchObject({ line: { input: "hi" }, action: { kind: "none" } });
  expect(type("\x04").action).toEqual({ kind: "leave" });
});

test("without a message line, q, Esc, Ctrl-C and Ctrl-D leave, and other keys don't", () => {
  for (const key of ["q", "Q", "\x1b", "\x03", "\x04"]) expect(leaves(key), JSON.stringify(key)).toBe(true);
  for (const key of ["a", "\r", "\x1b[A"]) expect(leaves(key), JSON.stringify(key)).toBe(false);
});

// ---------------------------------------------------------------- drawing

test("frames are drawn over each other from the view's first line, and closing restores the terminal", () => {
  const written: string[] = [];
  const display = new Display({ write: (t) => written.push(t), columns: 80, rows: 24 }, { paste: true });
  display.draw(["a", "b", "c"]);
  display.draw(["a", "b"]);
  display.close("@home is still working. Run jen to watch again.");
  display.close("again");
  expect(written).toEqual([
    // Synchronized, the cursor hidden, autowrap off and bracketed paste on,
    // from the start of the line, clearing below.
    "\x1b[?2026h\x1b[?25l\x1b[?7l\x1b[?2004h\r\x1b[Ja\nb\nc\x1b[?2026l",
    // Back up two lines to the first, clearing below.
    "\x1b[?2026h\r\x1b[2A\x1b[Ja\nb\x1b[?2026l",
    "\r\x1b[1A\x1b[J@home is still working. Run jen to watch again.\n\x1b[?2004l\x1b[?7h\x1b[?25h",
  ]);
});

test("after the window narrows, the next frame moves up past the lines the terminal rewrapped", () => {
  const written: string[] = [];
  const out = { write: (t: string) => void written.push(t), columns: 80, rows: 24 };
  const display = new Display(out);
  display.draw([`\x1b[1m${"a".repeat(70)}\x1b[0m`, "", "b".repeat(30), "q leave"]);
  out.columns = 40;
  display.draw(["c"]);
  // The 70-column line takes two rows at 40: five rows, so four up.
  expect(written[1]).toBe("\x1b[?2026h\r\x1b[4A\x1b[Jc\x1b[?2026l");
  // Widening rewraps nothing that was drawn.
  out.columns = 100;
  display.draw(["d"]);
  expect(written[2]).toBe("\x1b[?2026h\r\x1b[Jd\x1b[?2026l");
});

test("a terminal shorter than the last frame gets the next frame a row down, off the top row its move up stopped at", () => {
  const written: string[] = [];
  const out = { write: (t: string) => void written.push(t), columns: 80, rows: 24 };
  const display = new Display(out);
  display.draw(["a", "b", "c", "d", "e"]);
  out.rows = 4;
  display.draw(["a", "b", "c"]);
  expect(written[1]).toBe("\x1b[?2026h\r\x1b[4A\x1b[J\na\nb\nc\x1b[?2026l");
  display.draw(["a", "b", "c"]);
  expect(written[2]).toBe("\x1b[?2026h\r\x1b[2A\x1b[Ja\nb\nc\x1b[?2026l");
  // A terminal still taller than the frame: it's off the top row, so no step down.
  display.draw(["a", "b"]);
  out.rows = 3;
  display.draw(["a", "b"]);
  expect(written[4]).toBe("\x1b[?2026h\r\x1b[1A\x1b[Ja\nb\x1b[?2026l");
});

// A terminal whose writes, resizes, keys and exit a test drives.
function fakeTerminal({ keys: hasKeys = true } = {}) {
  const written: string[] = [];
  let resize = () => {};
  let key: ((data: string) => void) | undefined;
  let exit = () => {};
  const restored = { keys: false };
  const terminal: Terminal = {
    out: { write: (t) => void written.push(t), columns: 80, rows: 24 },
    onResize: (l) => ((resize = l), () => (resize = () => {})),
    keys: hasKeys ? (l) => ((key = l), () => void (restored.keys = true)) : undefined,
    onExit: (l) => ((exit = l), () => (exit = () => {})),
  };
  return { terminal, written, resize: () => resize(), key: (d: string) => key!(d), exit: () => exit(), restored };
}

afterEach(() => vi.useRealTimers());

test("a view draws while an agent works, and otherwise only on a change, a key or a resize", () => {
  vi.useFakeTimers();
  const home = agent({ id: "h", name: "home" });
  const t = fakeTerminal();
  const view = openView({ terminal: t.terminal, tree: tree([home]), now: Date.now, onLeave: () => {}, send: async () => {} });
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
  expect(t.restored.keys).toBe(true);
  vi.advanceTimersByTime(400);
  expect(t.written).toHaveLength(10);
});

test("a message is sent from the line and cleared once accepted, or kept with the runtime's reason", async () => {
  const t = fakeTerminal();
  const sent: [string, string][] = [];
  let refuse = false;
  const view = openView({
    terminal: t.terminal,
    tree: tree([agent({ id: "h", name: "home" })]),
    now: Date.now,
    onLeave: () => {},
    send: async (to, text) => {
      if (refuse) throw new ApiError(409, "agent h is being deleted");
      sent.push([to, text]);
    },
  });
  t.key("@home hi\r");
  await vi.waitFor(() => expect(sent).toEqual([["home", "hi"]]));
  await vi.waitFor(() => expect(plain(t.written.at(-1)!)).toContain("›  @name and a message"));
  refuse = true;
  t.key("@home again\r");
  await vi.waitFor(() => expect(plain(t.written.at(-1)!)).toContain("› @home again \n\nNot sent: agent h is being deleted"));
  view.close();
});

test("Enter while a message is being sent doesn't send it again, and the hint says it's sending", async () => {
  const t = fakeTerminal();
  const sent: string[] = [];
  let accept!: () => void;
  const view = openView({
    terminal: t.terminal,
    tree: tree([agent({ id: "h", name: "home" })]),
    now: Date.now,
    onLeave: () => {},
    send: (_to, text) => {
      sent.push(text);
      return new Promise<void>((resolve) => (accept = resolve));
    },
  });
  t.key("@home hi\r");
  t.key("\r");
  expect(sent).toEqual(["hi"]);
  expect(plain(t.written.at(-1)!)).toContain("› @home hi \n\nsending…");
  accept();
  await vi.waitFor(() => expect(plain(t.written.at(-1)!)).toContain("›  @name and a message\n\nesc leave"));
  t.key("@home again\r");
  expect(sent).toEqual(["hi", "again"]);
  view.close();
});

test("leaving, and the process exiting, both restore the terminal once", () => {
  const t = fakeTerminal();
  let left = 0;
  const view = openView({ terminal: t.terminal, tree: tree([agent({ id: "h", name: "home" })]), now: Date.now, onLeave: () => left++, send: async () => {} });
  t.key("\x1b");
  expect(left).toBe(1);
  view.close("bye");
  t.exit();
  expect(t.written.filter((w) => w.includes("\x1b[?25h"))).toHaveLength(1);

  // Without a close, the exit restores it.
  const u = fakeTerminal({ keys: false });
  openView({ terminal: u.terminal, tree: tree([agent({ id: "h", name: "home" })]), now: Date.now, onLeave: () => {} });
  u.exit();
  expect(u.written.at(-1)).toBe("\r\x1b[2A\x1b[J\x1b[?7h\x1b[?25h");
});
