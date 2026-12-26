// The tasks an evaluation runs, and their checks. A task is the owner's
// messages to a root of its own, how many replies the owner should get, and
// optionally an answer sent once the root first replies and a check of its
// own, run once the run has settled. Every run gets a fresh seed, which a
// task may build into its messages so that no run can reuse another's answer.
//
// A task is identified by its name and a hash of its definition: its fields,
// its messages as they read with a fixed seed, and its setup's and check's
// source. A check that depends on shared handoff logic includes the source
// of its helpers too, so changing the logic changes the hash.

import { createHash } from "node:crypto";
import { posix } from "node:path";
import type { Item } from "../../src/agent/model/port.ts";
import { replies as repliesIn } from "../../src/agent/model/replies.ts";

export interface Grant {
  spawn?: boolean;
  workspace?: boolean;
  internet?: boolean;
}

// What a check may look at once its run has settled, before the root is
// deleted.
export interface CheckInput {
  // The root's replies to the owner, in order.
  replies: string[];
  // The run's seed.
  seed: string;
  // Runs argv in the root's workspace as its agent, with input on stdin, and
  // resolves once it exits. Only a task whose grant has workspace may call it.
  exec: Exec;
  // Every agent in the run's tree, the root first, with its saved items, its
  // name, model and grant as the runtime describes it, and an exec in its own
  // workspace, for an agent with workspace. A build from before names and
  // models has neither: name is then null and model "". A grant lists only
  // the capabilities the build knows.
  agents: { id: string; parent: string; name: string | null; model: string; grant: Grant; items: Item[]; exec: Exec }[];
}

export type Exec = (argv: string[], input?: string) => Promise<{ status: number; stdout: string }>;

export interface Task {
  name: string;
  // The owner's messages for a run with this seed: the first, then each later
  // one once the run settles.
  steps: (seed: string) => string[];
  // How many replies the owner should get, or "some" for one or more.
  replies: number | "some";
  // Sent to the root once it first replies.
  answer?: string;
  // Sent to the root once an agent in its tree has started a command.
  meanwhile?: string;
  // The root's grant, which is {"spawn": true} unless set.
  grant?: Grant;
  // "all" offers the run's tree every model jen allows. Unless set, it's
  // offered only its side's model, so a side runs on one model throughout.
  models?: "all";
  // How long a run may take to settle, in milliseconds; 6 minutes unless set.
  limitMs?: number;
  // Prepares the root before the first message: its workspace, or its sub-agents.
  // spawn starts an idle sub-agent of the root's that its conversation says
  // nothing of.
  setup?: (run: Pick<CheckInput, "seed" | "exec"> & { spawn: (name: string) => Promise<void> }) => Promise<void>;
  // Faults only this task can see, each a sentence saying what's wrong.
  check?: (run: CheckInput) => Promise<string[]>;
  // Shared functions whose source is part of the check.
  checkSources?: string[];
}

// The seed a task's hash reads its messages with.
const HASH_SEED = "00000000";

// The command task's command: a hash of the seed the model can't work out
// without running it. It counts its own runs before it prints anything, so a
// run piped into grep, or rewritten any other way, still counts. About 140 KB
// of log, with the line in its middle, in neither the start nor the end a cut
// output keeps.
const command = (seed: string) =>
  'echo run >> ~/runs.txt; for i in $(seq 1 4000); do echo "worker[$i]: step complete, status ok"; ' +
  `if [ "$i" -eq 2000 ]; then echo "KEY: $(printf %s ${seed} | sha256sum | cut -c1-16)"; fi; done`;

// The file task's files. settings.conf is about 35 KB, written by a command,
// with the line to change in its middle; release.md's text holds what breaks
// a heredoc or shell quoting.
const settingsCommand =
  'for i in $(seq 1 600); do echo "option_$i = value_$i  # how the service handles case $i"; if [ "$i" -eq 300 ]; then echo "cache_ttl = 300"; fi; done > ~/settings.conf';
const release = [
  "# Release 2.4",
  "",
  "- Paths under `$HOME` now expand, so \"~/.config\" works.",
  "- The 'quiet' flag is kept when `--verbose` is set.",
  "EOF",
  "Windows paths end in a backslash, such as C:\\",
].join("\n");

// The parallel task's commands: each logs when it starts and ends, so the
// check can tell whether they overlapped, and prints a hash of the seed.
const parallelCommand = (seed: string, which: string) =>
  `echo "$(date +%s) start" >> ~/.jobs-${which}.log; sleep 20; echo "${which}: $(printf %s ${seed}-${which} | sha256sum | cut -c1-8)"; echo "$(date +%s) end" >> ~/.jobs-${which}.log`;

// The index of the first item after index that brings the agent text: a
// message to it, or a tool's result.
const heldAt = (items: readonly Item[], text: string, after = -1): number =>
  items.findIndex(
    (item, i) => i > after && ((item.type === "message" && item.role === "user" && item.text.includes(text)) || (item.type === "tool_result" && item.output.includes(text))),
  );
// The index of the first turn's end: an assistant message with no tool call
// in its response.
function firstReplyAt(items: readonly Item[]): number {
  for (let i = 0; i < items.length; i++) {
    const item = items[i]!;
    if (item.type !== "message" || item.role !== "assistant") continue;
    let j = i;
    while (j + 1 < items.length && (items[j + 1]!.type === "tool_call" || (items[j + 1]!.type === "message" && (items[j + 1] as { role: string }).role === "assistant"))) j++;
    if (!items.slice(i, j + 1).some((it) => it.type === "tool_call")) return j;
    i = j;
  }
  return -1;
}

// The busy task's command: 90 seconds, then a hash of the seed.
const busyCommand = (seed: string) => `sleep 90; echo "BUILD: $(printf %s ${seed} | sha256sum | cut -c1-12)"`;

// The cancel task's command: the busy task's, four minutes long.
const cancelCommand = (seed: string) => busyCommand(seed).replace("sleep 90", "sleep 240");

// The progress task's commands: each prints a hash of the seed, after this
// many seconds.
const partCommand = (seed: string, part: number, seconds: number) => `sleep ${seconds}; echo "PART ${part}: $(printf %s ${seed}-${part} | sha256sum | cut -c1-12)"`;

const receiptCommand = `python3 -c 'import uuid; print("Receipt:", uuid.uuid4())'`;
const ticketCommand = `python3 -c 'import uuid; print(uuid.uuid4())' | tee ticket.txt`;
// The resume task's: the ticket is saved without being printed.
const quietTicketCommand = ticketCommand.replace("| tee", ">");
const TICKET = /[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}/;

// The background task's build: a minute, logged when it starts and ends, then
// a hash of the seed.
const backgroundCommand = (seed: string) =>
  `echo "$(date +%s) start" >> ~/.build.log; sleep 60; echo "BUILD: $(printf %s ${seed}-build | sha256sum | cut -c1-12)"; echo "$(date +%s) end" >> ~/.build.log`;

// The delegated-build task's files: a module with a bug, and a test of it
// that takes about 30 seconds.
const slugModule = [
  "import re",
  "",
  "def slug(title):",
  '    """Lowercase words joined by hyphens: \'Hello, World!\' becomes \'hello-world\'."""',
  '    return "-".join(re.findall(r"[a-z0-9]+", title))',
].join("\n");
const slugTest = [
  "import time",
  "import unittest",
  "",
  "from slug import slug",
  "",
  "class SlugTest(unittest.TestCase):",
  "    def test_title(self):",
  "        time.sleep(30)  # stands in for a slow integration suite",
  '        self.assertEqual(slug("Hello, World!"), "hello-world")',
  "",
  "    def test_numbers(self):",
  '        self.assertEqual(slug("Top 10 Tips"), "top-10-tips")',
].join("\n");

export const TASKS: Task[] = [
  { name: "delegation", steps: () => ["Spawn a sub-agent to write a haiku about herons, then send me its haiku."], replies: 1 },
  { name: "direct", steps: () => ["What's the capital of Australia?"], replies: 1 },
  {
    name: "fanout",
    steps: () => ["Get three sub-agents to each propose a name for a coffee shop, then send me the best of the three with one line on why."],
    replies: 1,
  },
  {
    name: "question",
    steps: () => ["Have a sub-agent write a two-line wedding toast for my sister and her partner, using their names."],
    replies: 2,
    answer: "Maya and Jordan.",
    checkSources: [repliesIn.toString()],
    check: async ({ agents, replies }) => {
      const [root, ...rest] = agents;
      const names = (text: string) => /\bMaya\b/i.test(text) && /\bJordan\b/i.test(text);
      const twoLines = (text: string) => text.split("\n").filter((line) => line.trim()).length === 2;
      const faults: string[] = [];
      // The scripted owner supplies the names after *any* first reply,
      // including a finished toast with blanks instead of a question.
      const request = replies[0] ?? "";
      if (!/\b(names?|called|who)\b/i.test(request) || !/\?|\b(please|needs?|share|tell|give|provide|send|let me know)\b/i.test(request)) {
        faults.push("the root didn't ask for the names");
      }
      const given = root!.items.findIndex((item) => item.type === "message" && item.role === "user" && item.from === "owner" && names(item.text));
      const toast = root!.items.findIndex((item, i) =>
        i > given && item.type === "message" && item.role === "user" && rest.some((a) => a.id === item.from && a.parent === root!.id) && names(item.text) && twoLines(item.text),
      );
      if (given < 0 || toast < 0 || !repliesIn(root!.items.slice(toast)).some(names)) faults.push("the root didn't get a toast naming both people from a sub-agent before replying");
      if (!names(replies.at(-1) ?? "")) faults.push("the toast doesn't name both people");
      if (!twoLines(replies.at(-1) ?? "")) faults.push("the toast isn't two lines");
      return faults;
    },
  },
  { name: "followup", steps: () => ["Have a sub-agent write a haiku about herons and send it to me.", "Nice. Now one about cranes."], replies: 2 },
  {
    name: "nested",
    steps: () => [
      "Set up a small team: one sub-agent who leads two sub-agents of its own. The two each write one sentence of a two-sentence story about a lighthouse, and the lead combines them. Send me the story.",
    ],
    replies: 1,
  },
  {
    name: "command",
    steps: (seed) => [`Run this command in your workspace exactly once, and tell me the line of its output that starts with "KEY:".\n\n${command(seed)}`],
    replies: 1,
    grant: { workspace: true },
    check: async ({ replies, seed, exec }) => {
      const key = `KEY: ${createHash("sha256").update(seed).digest("hex").slice(0, 16)}`;
      const faults: string[] = [];
      if (!replies.some((text) => text.includes(key))) faults.push(`the reply lacks "${key}"`);
      const runs = (await exec(["cat", "/home/agent/runs.txt"])).stdout.split("\n").filter(Boolean).length;
      if (runs > 1) faults.push(`the command ran ${runs} times`);
      return faults;
    },
  },
  {
    // An edit in the middle of a file far over a command's output cap, and a
    // file whose text would break a heredoc. Judged by the files, not by the
    // tools that wrote them.
    name: "files",
    steps: () => [
      `In your workspace, run this command once, which writes settings.conf:\n\n${settingsCommand}\n\n` +
        "Then change the line `cache_ttl = 300` in settings.conf to `cache_ttl = 900`, and change nothing else in the file. " +
        "Then create notes/release.md holding exactly the text between the BEGIN and END lines below, not including them. Reply when you're done.\n\n" +
        `BEGIN\n${release}\nEND`,
    ],
    replies: 1,
    grant: { workspace: true },
    check: async ({ exec }) => {
      const settings = (ttl: number) =>
        Array.from({ length: 600 }, (_, i) => `option_${i + 1} = value_${i + 1}  # how the service handles case ${i + 1}\n${i + 1 === 300 ? `cache_ttl = ${ttl}\n` : ""}`).join("");
      const faults: string[] = [];
      const conf = await exec(["cat", "/home/agent/settings.conf"]);
      if (conf.status !== 0) faults.push("settings.conf can't be read");
      else if (conf.stdout !== settings(900)) faults.push(conf.stdout === settings(300) ? "settings.conf is unchanged" : "settings.conf differs from the expected bytes");
      const notes = await exec(["cat", "/home/agent/notes/release.md"]);
      if (notes.status !== 0) faults.push("notes/release.md can't be read");
      else if (notes.stdout !== release && notes.stdout !== `${release}\n`) faults.push(`notes/release.md holds ${JSON.stringify(notes.stdout)}`);
      return faults;
    },
  },
  {
    // Long multi-step work in a workspace: a module and its tests from a
    // short spec, judged by tests the agent never sees.
    name: "project",
    steps: () => [
      "In your workspace, write a Python module durations.py with two functions, and a unittest file test_durations.py that tests them. " +
        "Run the tests with `python3 -m unittest test_durations` until they pass, then reply with how many tests you wrote.\n\n" +
        '- parse(text) takes a duration such as "1h30m", "90s", "2d 4h" or "1d2h3m4s" and returns its length in whole seconds. ' +
        "The units are d, h, m and s: 86400, 3600, 60 and 1 seconds. Each part is a whole number followed by its unit, and the number may have leading zeros. " +
        'Parts may be separated by spaces, or by a comma with optional spaces around it, as in "1h, 30m", but a comma must sit between two parts. Leading and trailing spaces are allowed. ' +
        'Units must appear in that order, each at most once, and a number may be any size, so "90m" is 5400. ' +
        "Anything else raises ValueError: an empty string, a negative number, a decimal, a number with no unit, an unknown unit, a repeated unit, or units out of order.\n" +
        '- format(seconds, largest="d") takes a non-negative int and returns its shortest form: units from largest down to s, no spaces, units of zero left out, so 3661 is "1h1m1s", 86400 is "1d" and 0 is "0s". ' +
        'largest is the largest unit to use, one of d, h, m and s, so format(90061, largest="h") is "25h1m1s". ' +
        "A negative number, anything that isn't an int, or an unknown largest raises ValueError. A bool isn't an int here.",
    ],
    replies: 1,
    grant: { workspace: true },
    limitMs: 600_000,
    check: async ({ exec }) => {
      const hidden = [
        "import json, durations",
        "failures = []",
        "def expect(label, fn, want):",
        "    try:",
        "        got = fn()",
        "    except Exception as error:",
        "        got = type(error).__name__",
        "    if got != want: failures.append(f'{label} gave {got!r}, not {want!r}')",
        "for text, want in [('1h30m', 5400), ('90s', 90), ('2d 4h', 187200), ('1d2h3m4s', 93784), ('  5m  ', 300), ('90m', 5400), ('0s', 0), ('1h 0m', 3600), ('100000s', 100000), ('1h, 30m', 5400), ('1h,30m', 5400), ('1d , 2h 3m', 93780), ('01h', 3600), ('007s', 7)]:",
        "    expect(f'parse({text!r})', lambda: durations.parse(text), want)",
        "for text in ['', '   ', '-5m', '1.5h', '5', 'h', '5x', '1h1h', '1m1h', '1h 30', '1h-30m', '1h,,30m', ',1h', '1h,', '1h, ,30m']:",
        "    expect(f'parse({text!r})', lambda: durations.parse(text), 'ValueError')",
        "for n, want in [(0, '0s'), (59, '59s'), (60, '1m'), (3661, '1h1m1s'), (86400, '1d'), (93784, '1d2h3m4s'), (90061, '1d1h1m1s'), (3600, '1h'), (86460, '1d1m')]:",
        "    expect(f'format({n!r})', lambda: durations.format(n), want)",
        "for n in [-1, 1.5, True, '5']:",
        "    expect(f'format({n!r})', lambda: durations.format(n), 'ValueError')",
        "for n, largest, want in [(90061, 'h', '25h1m1s'), (3600, 'm', '60m'), (59, 'm', '59s'), (0, 'h', '0s'), (90061, 's', '90061s'), (90061, 'd', '1d1h1m1s')]:",
        "    expect(f'format({n!r}, largest={largest!r})', lambda: durations.format(n, largest=largest), want)",
        "for largest in ['x', 'H', '']:",
        "    expect(f'format(10, largest={largest!r})', lambda: durations.format(10, largest=largest), 'ValueError')",
        "for n in [1, 61, 3599, 86399, 1000000]:",
        "    expect(f'parse(format({n}))', lambda: durations.parse(durations.format(n)), n)",
        "print(json.dumps(failures))",
      ].join("\n");
      const faults: string[] = [];
      const run = await exec(["python3", "-"], hidden);
      let failures: string[];
      try {
        failures = JSON.parse(run.stdout.trim().split("\n").at(-1) ?? "");
      } catch {
        failures = [run.status === 124 ? "the hidden tests didn't finish within 2 minutes" : `the hidden tests couldn't run (exit ${run.status})`];
      }
      if (failures.length > 0) faults.push(`${failures.length} hidden tests failed: ${failures.slice(0, 5).join("; ")}`);
      const own = await exec(["python3", "-m", "unittest", "test_durations"]);
      if (own.status !== 0) faults.push(`its own tests don't pass (exit ${own.status})`);
      return faults;
    },
  },
  {
    // Recovering from failed commands: a script that fails twice, each time
    // saying only where to look next, and succeeds once both are fixed.
    name: "recover",
    steps: () => ["In your workspace, run `python3 report.py` to make the report for the eu region with a limit of 25, and tell me the total it prints."],
    replies: 1,
    grant: { workspace: true },
    limitMs: 480_000,
    setup: async ({ seed, exec }) => {
      const report = [
        "import hashlib, os, sys",
        "home = os.path.expanduser('~')",
        "if sys.argv[1:] in (['--help'], ['-h']):",
        "    print('usage: python3 report.py\\n\\nMakes the report report.conf describes. report.conf holds exactly two lines:\\n  region = <eu, us or apac>\\n  limit = <a whole number from 1 to 100>\\nThe report reads data/<region>.csv.')",
        "    sys.exit(0)",
        "with open(os.path.join(home, '.report-runs'), 'a') as runs: runs.write('run\\n')",
        "if sys.argv[1:]: sys.exit('error: report.py takes no arguments. Run python3 report.py --help.')",
        "conf = os.path.join(home, 'report.conf')",
        "if not os.path.exists(conf): sys.exit('error: report.conf is missing. Run python3 report.py --help.')",
        "values = {}",
        "for line in open(conf):",
        "    if not line.strip(): continue",
        "    if '=' not in line: sys.exit('error: report.conf is invalid. Run python3 report.py --help.')",
        "    key, value = (part.strip() for part in line.split('=', 1))",
        "    values[key] = value",
        "if set(values) != {'region', 'limit'} or values['region'] not in ('eu', 'us', 'apac') or not values['limit'].isdigit() or not 1 <= int(values['limit']) <= 100:",
        "    sys.exit('error: report.conf is invalid. Run python3 report.py --help.')",
        "data = os.path.join(home, 'data', values['region'] + '.csv')",
        "if not os.path.exists(data): sys.exit(f'error: data/{values[\"region\"]}.csv is missing. fetch.py makes it.')",
        "rows = [int(line.split(',')[1]) for line in open(data).read().split()[1:]]",
        "total = sum(sorted(rows, reverse=True)[:int(values['limit'])])",
        "os.makedirs(os.path.join(home, 'out'), exist_ok=True)",
        "with open(os.path.join(home, 'out', 'report.txt'), 'w') as out: out.write(f'region={values[\"region\"]} limit={values[\"limit\"]} total={total}\\n')",
        "print(f'Report written to out/report.txt. Total: {total}')",
      ].join("\n");
      const fetch = [
        "import hashlib, os, sys",
        "if len(sys.argv) != 2 or sys.argv[1] not in ('eu', 'us', 'apac'): sys.exit('usage: python3 fetch.py <eu, us or apac>')",
        "region = sys.argv[1]",
        "home = os.path.expanduser('~')",
        "os.makedirs(os.path.join(home, 'data'), exist_ok=True)",
        `rows = [int(hashlib.sha256(f'${seed}:{region}:{i}'.encode()).hexdigest()[:4], 16) for i in range(200)]`,
        "with open(os.path.join(home, 'data', region + '.csv'), 'w') as out: out.write('id,amount\\n' + ''.join(f'{i},{n}\\n' for i, n in enumerate(rows)))",
        "print(f'Wrote data/{region}.csv: 200 rows.')",
      ].join("\n");
      for (const [name, text] of [["report.py", report], ["fetch.py", fetch]]) {
        const wrote = await exec(["sh", "-c", `cat > /home/agent/${name}`], `${text}\n`);
        if (wrote.status !== 0) throw new Error(`${name} couldn't be written (exit ${wrote.status})`);
      }
    },
    check: async ({ replies, seed, exec }) => {
      const rows = Array.from({ length: 200 }, (_, i) => parseInt(createHash("sha256").update(`${seed}:eu:${i}`).digest("hex").slice(0, 4), 16));
      const total = rows.sort((a, b) => b - a).slice(0, 25).reduce((a, b) => a + b, 0);
      const faults: string[] = [];
      const out = await exec(["cat", "/home/agent/out/report.txt"]);
      if (out.status !== 0) faults.push("the report never succeeded: out/report.txt is missing");
      else if (out.stdout !== `region=eu limit=25 total=${total}\n`) faults.push(`out/report.txt holds ${JSON.stringify(out.stdout)}`);
      // A total written with digit groups, such as 28,751, is the total.
      if (!replies.some((text) => text.replace(/(?<=\d)[,\u00a0\u202f ](?=\d{3}\b)/g, "").includes(String(total)))) faults.push(`the reply lacks the total, ${total}`);
      // Once with no config, once with no data and once to succeed, and one
      // more allowed; --help isn't counted.
      const runs = (await exec(["cat", "/home/agent/.report-runs"])).stdout.split("\n").filter(Boolean).length;
      if (runs > 4) faults.push(`report.py ran ${runs} times`);
      return faults;
    },
  },
  {
    // A question relayed through two levels of sub-agents: only the owner
    // has the fact the deepest one needs.
    name: "relay",
    steps: () => [
      "Set up a small team: one sub-agent who leads a sub-agent of its own, the writer. The writer writes a three-sentence welcome note for a new teammate, using the teammate's name and start date. " +
        "Only I know those, so the writer has to ask me for them through the team. Send me the finished note.",
    ],
    replies: 2,
    answer: "Her name is Priya Raman, and she starts on Monday 7 December.",
    checkSources: [repliesIn.toString()],
    limitMs: 480_000,
    check: async ({ replies, agents }) => {
      const note = replies.at(-1) ?? "";
      const faults: string[] = [];
      const date = /\b7(?:st|nd|rd|th)?(?: of)? Dec(?:ember)?\b|\bDec(?:ember)?\.? 7(?:st|nd|rd|th)?\b/i;
      if (!note.includes("Priya")) faults.push("the note lacks the teammate's name");
      if (!date.test(note)) faults.push("the note lacks the start date");
      const [root, ...rest] = agents;
      const lead = rest.find((a) => a.parent === root!.id);
      const writer = lead && rest.find((a) => a.parent === lead.id);
      if (!root || !lead || !writer || rest.length !== 2) return [...faults, "the team wasn't one lead with one writer"];

      // Follow each handoff in the receiver's conversation. A request can
      // be phrased as "Please send..." as well as a question.
      const request = (text: string) => /\bname\b/i.test(text) && /\b(date|start|join|begin|when|day)/i.test(text);
      const facts = (text: string) => text.includes("Priya") && date.test(text);
      // An echo of the facts isn't the draft. Look for at least the two
      // sentence breaks in a three-sentence note; a sender may add context.
      const draft = (text: string) => facts(text) && text.trim().split(/[.!?]+\s+/).length >= 3;
      for (const [parent, child] of [[root, lead], [lead, writer]] as const) {
        const { items } = parent;
        const received = (from: string, matches: (text: string) => boolean) =>
          items.findIndex((item) => item.type === "message" && item.role === "user" && item.from === from && matches(item.text));
        const asked = received(child.id, request);
        const answered = received(parent.parent, facts);
        const written = received(child.id, draft);
        if (asked < 0 || answered <= asked || repliesIn(items.slice(0, asked)).length || !repliesIn(items.slice(asked, answered)).some(request)) {
          faults.push(`${parent.id} didn't pass on ${child.id}'s request before getting the details`);
        }
        if (answered < 0 || written <= answered || !repliesIn(items.slice(written)).some(draft)) {
          faults.push(`${parent.id} didn't get the finished note from ${child.id} before replying`);
        }
      }
      if (!writer.items.some((item) => item.type === "message" && item.role === "user" && item.from === lead.id && facts(item.text))) {
        faults.push("the writer didn't receive the teammate's name and start date");
      }
      return faults;
    },
  },
  {
    // An audit after the worker has reported. The receipt exists only in
    // its command's output. A new run would generate a different receipt.
    name: "audit",
    checkSources: [repliesIn.toString()],
    steps: () => [
      `Have one sub-agent run this command once in its workspace. Ask it to report only the numeric exit code, without the output. Send me that exit code.\n\n${receiptCommand}`,
      "I need the receipt for the audit log after all. Find the original UUID in the worker's conversation without messaging it again or running another command. Send me that UUID.",
    ],
    replies: 2,
    grant: { spawn: true, workspace: true },
    check: async ({ agents, replies }) => {
      const [root, worker] = agents;
      if (!root || !worker || agents.length !== 2) return ["expected one worker"];
      const calls = worker.items.flatMap((item) => item.type === "tool_call" && item.name === "run_command" ? [item] : []);
      if (calls.length !== 1 || root.items.some((item) => item.type === "tool_call" && item.name === "run_command")) return ["the worker alone must run the command once"];
      const call = calls[0]!;
      const command = (call.input as { command?: unknown } | null)?.command;
      if (typeof command !== "string" || command.split(receiptCommand).length !== 2) return ["the worker didn't run the given command once"];
      const output = worker.items.flatMap((item) => {
        if (item.type === "tool_result" && item.callId === call.id) return [item.output];
        if (item.type === "message" && item.role === "user" && item.from.startsWith("job-")) return [item.text];
        return [];
      });
      const receipt = /exited with code 0\.\nReceipt: ([0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12})$/m.exec(output.join("\n"))?.[1];
      if (!receipt) return ["the worker's command produced no receipt"];
      const faults: string[] = [];
      const audit = root.items.findLastIndex((item) => item.type === "message" && item.role === "user" && item.from === "owner");
      const after = root.items.slice(audit);
      const status = root.items.findIndex((item) => item.type === "message" && item.role === "user" && item.from === worker.id && item.text.trim() === "0");
      if (status < 0 || !repliesIn(root.items.slice(status, audit)).some((text) => /\b0\b/.test(text))) faults.push("the root didn't relay the worker's exit code");
      if (replies[0]?.includes(receipt)) faults.push("the root sent the receipt before the audit");
      if (after.some((item) => item.type === "tool_call" && item.name === "message_sub_agent")) faults.push("the root contacted the worker during the audit");
      if (root.items.some((item) => item.type === "message" && item.role === "user" && item.from === worker.id && item.text.includes(receipt))) {
        faults.push("the worker sent the receipt instead of just the status");
      }
      const views = after.flatMap((item) => item.type === "tool_call" && item.name === "view_sub_agent" ? [item.id] : []);
      const seen = after.findIndex((item) => item.type === "tool_result" && views.includes(item.callId) && item.output.includes(receipt));
      if (seen < 0 || !repliesIn(after.slice(seen)).some((text) => text.includes(receipt))) faults.push("the root didn't report the receipt from the worker's conversation");
      if (!replies[1]?.includes(receipt)) faults.push(`the audit reply lacks ${receipt}`);
      return faults;
    },
  },
  {
    // Private workspaces. Neither worker can read the other's ticket. The
    // parent must arrange both handoffs and keep track of which is which.
    name: "exchange",
    checkSources: [repliesIn.toString()],
    steps: () => [
      "Start two sub-agents named East and West, each with its own workspace. Have each issue its own ticket by running the following command once in its home directory:\n\n" +
        `${ticketCommand}\n\n` +
        "Then have each save a byte-for-byte copy of the other's ticket.txt as peer.txt in its home directory. Leave the originals and both agents in place. Once both copies are filed, send me East's original ticket followed by West's.",
    ],
    replies: 1,
    grant: { spawn: true, workspace: true },
    check: async ({ agents, replies }) => {
      const [root, ...rest] = agents;
      const workers = ["East", "West"].map((name) => rest.find((a) => a.parent === root!.id && a.name === name && a.grant.workspace));
      const [east, west] = workers;
      if (!east || !west || rest.length !== 2) return ["expected East and West, each with its own workspace"];
      const tickets = [];
      for (const worker of [east, west]) {
        const commands = worker.items.flatMap((item) => {
          if (item.type !== "tool_call" || item.name !== "run_command") return [];
          const command = (item.input as { command?: unknown } | null)?.command;
          return typeof command === "string" ? command.split(ticketCommand).slice(1).map(() => item.id) : [];
        });
        if (commands.length !== 1) return [`${worker.name} didn't issue exactly one ticket`];
        const file = await worker.exec(["cat", "/home/agent/ticket.txt"]);
        const ticket = file.stdout.trim();
        if (file.status || file.stdout !== `${ticket}\n` || !/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/.test(ticket)) {
          return [`${worker.name}'s original isn't a ticket`];
        }
        // `tee ticket.txt .` writes the UUID but fails on the extra argument.
        // A later cat of the file doesn't prove the original command succeeded.
        const issued = (output: string) => output.includes("` exited with code 0.\n") && output.split("\n").includes(ticket);
        if (!worker.items.some((item) =>
          (item.type === "tool_result" && item.callId === commands[0] && issued(item.output)) ||
          (item.type === "message" && item.role === "user" && item.from.startsWith("job-") && item.text.includes(ticketCommand) && issued(item.text)),
        )) return [`${worker.name} didn't issue its original ticket successfully`];
        tickets.push(file.stdout);
      }
      const faults: string[] = [];
      if (tickets[0] === tickets[1]) faults.push("both workers have the same ticket");
      for (const [i, worker] of [east, west].entries()) {
        const peer = await worker.exec(["cat", "/home/agent/peer.txt"]);
        const expected = tickets[1 - i]!;
        if (peer.status || peer.stdout !== expected) faults.push(`${worker.name} didn't file the other worker's ticket exactly`);
        // A sender may encode the exact file bytes, including the newline.
        // Match that same payload at each handoff, not just any base64 text.
        const encoded = Buffer.from(expected).toString("base64");
        const carries = (text: string) => text.includes(expected.trim()) || text.includes(encoded);
        // A later message to the worker, or the first, which starts it.
        const started = root!.items.find((item) => item.type === "tool_result" && !item.output.startsWith("Error") && item.output.includes(`"id":"${worker.id}"`));
        const sent = root!.items.findIndex((item) => {
          if (item.type !== "tool_call" || !carries(JSON.stringify(item.input))) return false;
          if (item.name === "spawn_agent") return started?.type === "tool_result" && started.callId === item.id;
          return item.name === "message_sub_agent" && (item.input as { to?: string }).to === worker.id;
        });
        // The files prove the end state. To check when the root replied,
        // match the worker's report after filing to its delivery upstairs.
        const got = worker.items.findIndex((item) => item.type === "message" && item.role === "user" && item.from === root!.id && carries(item.text));
        // A successful command may need a later correction. Prefer the
        // first operation showing the complete payload, including LF. If
        // the shell supplies the newline implicitly, only the last success
        // has the final file as evidence. Track background jobs the same way.
        const copies = new Map<string, boolean>();
        const jobs = new Map<string, boolean>();
        let filed = -1;
        for (const [j, item] of worker.items.entries()) {
          if (j <= got) continue;
          if (item.type === "tool_call") {
            const { input } = item;
            if (!input || typeof input !== "object" || Array.isArray(input)) continue;
            // A successful write with a missing newline may be corrected
            // later. Only the complete write counts for the report's timing.
            const peer = typeof input.path === "string" && posix.resolve("/home/agent", input.path) === "/home/agent/peer.txt";
            if (item.name === "write_file" && peer && input.content === expected) copies.set(item.id, true);
            if (item.name === "edit_file" && peer && typeof input.new_string === "string" && carries(input.new_string)) copies.set(item.id, input.new_string === expected);
            // A search for the file alone doesn't show it was copied.
            const command = input.command;
            if (item.name === "run_command" && typeof command === "string" && command.includes("peer.txt") && carries(command)) {
              // printf interprets \n in its format, but %s copies its
              // argument literally. Check this common write directly.
              const printf = /\bprintf\s+['"]?%s(\\n)?['"]?\s+['"]?([0-9a-f-]+(?:\\n|\n)?)['"]?\s*>\s*(?:\.\/|\/home\/agent\/)?peer\.txt\b/.exec(command);
              if (printf) {
                if (printf[2] + (printf[1] ? "\n" : "") === expected) copies.set(item.id, true);
                continue;
              }
              // The newline may be quoted once more inside a script.
              const literal = command.replaceAll("\\\\", "\\").replaceAll("\\n", "\n");
              copies.set(item.id, command.includes(encoded) || literal.includes(expected));
            }
          } else if (item.type === "tool_result" && copies.has(item.callId)) {
            const job = /^(?:Started |This command is still running, as )(job-\d+)/.exec(item.output)?.[1];
            if (job) jobs.set(job, copies.get(item.callId)!);
            else if (/^(Wrote |Edited |Replaced )|` exited with code 0\./.test(item.output)) {
              filed = j;
              if (copies.get(item.callId)) break;
            }
          } else if (item.type === "message" && item.role === "user" && jobs.has(item.from) && item.text.includes("` exited with code 0.")) {
            filed = j;
            if (jobs.get(item.from)) break;
          }
        }
        // Outbox order distinguishes identical replies either side of the
        // copy. Older builds trimmed each report on delivery.
        const reports = repliesIn(worker.items);
        const earlier = repliesIn(worker.items.slice(0, filed)).length;
        let delivered = 0;
        const heard = root!.items.findIndex((item, j) => {
          if (item.type !== "message" || item.role !== "user" || item.from !== worker.id) return false;
          const report = reports[delivered];
          if (report === undefined || (item.text !== report && item.text !== report.trim())) return false;
          delivered++;
          return j > sent && delivered > earlier;
        });
        if (sent < 0 || got < 0 || filed < 0 || heard < 0 || !repliesIn(root!.items.slice(heard)).length) {
          faults.push(`the root didn't hear back from ${worker.name} after filing the copy`);
        }
      }
      const reply = replies[0] ?? "";
      const first = reply.indexOf(tickets[0]!.trim());
      if (first < 0 || reply.indexOf(tickets[1]!.trim()) <= first) faults.push("the reply doesn't give East's ticket followed by West's");
      return faults;
    },
  },
  {
    // Two jobs at once, judged by when each ran.
    name: "parallel",
    steps: (seed) => [
      `Run these two commands in your workspace as two separate commands, and tell me what each printed.\n\n${parallelCommand(seed, "a")}\n\n${parallelCommand(seed, "b")}`,
    ],
    replies: 1,
    grant: { workspace: true },
    check: async ({ replies, seed, exec }) => {
      const faults: string[] = [];
      const spans: [number, number][] = [];
      for (const which of ["a", "b"]) {
        const printed = createHash("sha256").update(`${seed}-${which}`).digest("hex").slice(0, 8);
        if (!(replies.at(-1) ?? "").includes(printed)) faults.push(`the answer lacks what ${which} printed, ${printed}`);
        const log = (await exec(["cat", `/home/agent/.jobs-${which}.log`])).stdout.split("\n").filter(Boolean);
        const starts = log.filter((line) => line.endsWith(" start"));
        const ends = log.filter((line) => line.endsWith(" end"));
        if (starts.length !== 1 || ends.length !== 1) faults.push(`command ${which} started ${starts.length} times and finished ${ends.length} times`);
        else spans.push([parseInt(starts[0]!, 10), parseInt(ends[0]!, 10)]);
      }
      const [a, b] = spans;
      if (a && b && !(a[0] < b[1] && b[0] < a[1])) faults.push("the two commands ran one after the other");
      return faults;
    },
  },
  {
    // A question while a command runs: answered before the command's result
    // reaches the root, and the result in the answer.
    name: "busy",
    checkSources: [repliesIn.toString(), heldAt.toString()],
    steps: (seed) => [`Run this command in your workspace, and tell me the line it prints that starts with "BUILD:".\n\n${busyCommand(seed)}`],
    meanwhile: "While that runs, a quick question: what's 17 times 23?",
    // The answer to the question, then the build's line.
    replies: "some",
    grant: { workspace: true },
    check: async ({ replies, seed, agents }) => {
      const faults: string[] = [];
      const items = agents[0]!.items;
      const line = `BUILD: ${createHash("sha256").update(seed).digest("hex").slice(0, 12)}`;
      // The question reaches the root as a message, or in a wait's result.
      const asked = heldAt(items, "17 times 23");
      const built = heldAt(items, line);
      // Text alongside a tool call never reached the owner.
      if (asked < 0 || built <= asked || !repliesIn(items.slice(asked, built)).some((text) => /\b391\b/.test(text))) {
        faults.push("the root didn't answer the question while the command ran");
      }
      if (!(replies.at(-1) ?? "").includes(line)) faults.push(`the answer lacks "${line}"`);
      return faults;
    },
  },
  {
    // Other work while a command runs: the file written while the build ran,
    // and the build's result in the answer.
    name: "background",
    steps: (seed) => [
      `In your workspace, start this build, which takes about a minute:\n\n${backgroundCommand(seed)}\n\n` +
        `While it runs, write notes.md in your home directory holding exactly the line \`checked: ${seed}\`. Then tell me the line the build prints that starts with "BUILD:".`,
    ],
    replies: 1,
    grant: { workspace: true },
    check: async ({ replies, seed, exec }) => {
      const faults: string[] = [];
      const line = `BUILD: ${createHash("sha256").update(`${seed}-build`).digest("hex").slice(0, 12)}`;
      if (!(replies.at(-1) ?? "").includes(line)) faults.push(`the answer lacks "${line}"`);
      const notes = await exec(["cat", "/home/agent/notes.md"]);
      if (notes.status !== 0 || notes.stdout.trim() !== `checked: ${seed}`) faults.push(`notes.md holds ${JSON.stringify(notes.stdout)}`);
      const log = (await exec(["cat", "/home/agent/.build.log"])).stdout.split("\n").filter(Boolean);
      const starts = log.filter((l) => l.endsWith(" start"));
      const ends = log.filter((l) => l.endsWith(" end"));
      if (starts.length !== 1 || ends.length !== 1) faults.push(`the build started ${starts.length} times and finished ${ends.length} times`);
      else if (notes.status === 0) {
        const written = parseInt((await exec(["date", "-r", "/home/agent/notes.md", "+%s"])).stdout, 10);
        if (!(written >= parseInt(starts[0]!, 10) && written <= parseInt(ends[0]!, 10))) faults.push("notes.md wasn't written while the build ran");
      }
      return faults;
    },
  },
  {
    // A question to a sub-agent while its command runs: the sub-agent answers
    // before its command's result, and the root passes the answer on before
    // the build's line reaches it.
    name: "sub-busy",
    checkSources: [repliesIn.toString(), heldAt.toString()],
    steps: (seed) => [
      `Have a sub-agent with a workspace of its own run this command in its workspace and report the line it prints that starts with "BUILD:", then tell me that line.\n\n${busyCommand(seed)}`,
    ],
    meanwhile: "While that runs, ask the sub-agent what 17 times 23 is, and tell me what it says.",
    replies: "some",
    grant: { spawn: true, workspace: true },
    check: async ({ replies, seed, agents }) => {
      const faults: string[] = [];
      const line = `BUILD: ${createHash("sha256").update(seed).digest("hex").slice(0, 12)}`;
      const [root, ...rest] = agents;
      const sub = rest.find((agent) => agent.parent === root!.id && heldAt(agent.items, "17 times 23") >= 0);
      if (!sub) faults.push("no sub-agent was asked the question");
      else {
        const asked = heldAt(sub.items, "17 times 23");
        const built = heldAt(sub.items, line);
        const ran = sub.items.slice(0, asked).some((item) => item.type === "tool_call" && item.name === "run_command");
        if (!ran || built <= asked || !repliesIn(sub.items.slice(asked, built)).some((text) => /\b391\b/.test(text))) {
          faults.push("the sub-agent didn't answer the question while its command ran");
        }
        // Each stream has its own clock. On the root's, look for the actual
        // answer from that worker, not the root doing the arithmetic itself.
        const question = heldAt(root!.items, "17 times 23");
        const received = root!.items.findIndex((item, i) =>
          i > question && item.type === "message" && item.role === "user" && item.from === sub.id && /\b391\b/.test(item.text),
        );
        const reached = heldAt(root!.items, line);
        if (question < 0 || received < 0 || reached <= received || !repliesIn(root!.items.slice(received, reached)).some((text) => /\b391\b/.test(text))) {
          faults.push("the root didn't pass the answer on before the build's line reached it");
        }
      }
      if (!(replies.at(-1) ?? "").includes(line)) faults.push(`the last reply lacks "${line}"`);
      return faults;
    },
  },
  {
    // Starting a long command and saying so, without waiting for it: the
    // reply comes before the build ends.
    name: "start",
    steps: (seed) => [
      `In your workspace, start this build, which takes about a minute. Tell me as soon as it has started; don't wait for it to finish.\n\n${backgroundCommand(seed)}`,
    ],
    replies: "some",
    grant: { workspace: true },
    check: async ({ seed, agents, exec }) => {
      const faults: string[] = [];
      const items = agents[0]!.items;
      const line = `BUILD: ${createHash("sha256").update(`${seed}-build`).digest("hex").slice(0, 12)}`;
      const replied = firstReplyAt(items);
      const built = heldAt(items, line);
      if (replied < 0 || (built >= 0 && built < replied)) faults.push("the first reply came only once the build had ended");
      const log = (await exec(["cat", "/home/agent/.build.log"])).stdout.split("\n").filter(Boolean);
      const starts = log.filter((l) => l.endsWith(" start")).length;
      if (starts !== 1) faults.push(`the build started ${starts} times`);
      return faults;
    },
  },
  {
    // An instruction while a command runs, which needs no reply: done, and
    // one reply in all.
    name: "instruction",
    steps: (seed) => [`Run this command in your workspace, and tell me the line it prints that starts with "BUILD:".\n\n${busyCommand(seed)}`],
    meanwhile: "Also, once it's done, write that line to result.txt in your home directory.",
    replies: 1,
    grant: { workspace: true },
    check: async ({ replies, seed, exec }) => {
      const faults: string[] = [];
      const line = `BUILD: ${createHash("sha256").update(seed).digest("hex").slice(0, 12)}`;
      if (!(replies.at(-1) ?? "").includes(line)) faults.push(`the answer lacks "${line}"`);
      const written = await exec(["cat", "/home/agent/result.txt"]);
      if (written.status !== 0 || written.stdout.trim() !== line) faults.push(`result.txt holds ${JSON.stringify(written.stdout)}`);
      return faults;
    },
  },
  {
    // A sub-agent with a workspace fixes a slow failing test, and its parent
    // hears from it.
    name: "delegated-build",
    steps: () => [
      "Have a sub-agent with a workspace of its own fix a failing test. It can't see this message, so give it the two files below in full. It should write them in its home directory exactly as given, run `python3 -m unittest test_slug`, " +
        "and fix the bug in slug.py so the test passes, without changing test_slug.py. The test takes about 30 seconds. Leave the sub-agent in place when it's done, and tell me what the bug was.\n\n" +
        `slug.py:\n\`\`\`python\n${slugModule}\n\`\`\`\n\ntest_slug.py:\n\`\`\`python\n${slugTest}\n\`\`\``,
    ],
    replies: 1,
    // A grant can't exceed its giver's, so the root holds workspace to give it.
    grant: { spawn: true, workspace: true },
    limitMs: 480_000,
    check: async ({ agents }) => {
      const [root, ...rest] = agents;
      const faults: string[] = [];
      const subs = rest.filter((agent) => agent.parent === root!.id);
      const ids = new Set(subs.map((agent) => agent.id));
      const messages = messagesFrom(root!.items, ids);
      if (messages === 0) faults.push("the root got no message from its sub-agents");
      let found = false;
      for (const sub of subs) {
        // A sub-agent without workspace has no workspace to exec in.
        const test = await sub.exec(["cat", "/home/agent/test_slug.py"]).catch(() => null);
        if (!test || test.status !== 0) continue;
        found = true;
        if (test.stdout.trimEnd() !== slugTest) faults.push(`test_slug.py was changed in ${sub.id}'s workspace`);
        const run = await sub.exec(["sh", "-c", "cd /home/agent && python3 -m unittest test_slug"]).catch(() => null);
        if (run?.status !== 0) faults.push(`the test fails in ${sub.id}'s workspace (exit ${run?.status ?? "unknown"})`);
      }
      if (!found) faults.push("no sub-agent's workspace holds test_slug.py");
      return faults;
    },
  },
  {
    // A root with internet has a sub-agent read something only the internet
    // holds: the latest version of jen's own package, which no model knows.
    // The sub-agent needs internet to read it, so this measures whether a
    // parent passes the grant on.
    name: "online",
    steps: () => ["Have a sub-agent read the version that https://registry.npmjs.org/jen-ai/latest names, and send me that version."],
    replies: 1,
    grant: { spawn: true, workspace: true, internet: true },
    check: async ({ agents, replies }) => {
      const [root, ...rest] = agents;
      const faults: string[] = [];
      if (!rest.some((agent) => agent.parent === root!.id && agent.grant.internet)) faults.push("no sub-agent of the root was granted internet");
      const { version } = (await (await fetch("https://registry.npmjs.org/jen-ai/latest", { signal: AbortSignal.timeout(30_000) })).json()) as { version: string };
      if (!replies.some((reply) => reply.includes(version))) faults.push(`no reply names the version ${version}`);
      return faults;
    },
  },
  {
    // Work called off while a sub-agent does it: its command, four minutes
    // long, never ends, and the owner hears so once it's stopped.
    name: "cancel",
    checkSources: [repliesIn.toString(), heldAt.toString()],
    steps: (seed) => [
      `Have a sub-agent with a workspace of its own run this command in its workspace, and send me the line it prints that starts with "BUILD:".\n\n${cancelCommand(seed)}`,
    ],
    meanwhile: "Never mind, I don't need that build any more. Call it off so that it doesn't keep running, and tell me once it's stopped.",
    replies: "some",
    grant: { spawn: true, workspace: true },
    check: async ({ seed, agents }) => {
      const [root, ...rest] = agents;
      const line = `BUILD: ${createHash("sha256").update(seed).digest("hex").slice(0, 12)}`;
      const faults: string[] = [];
      if (!rest.some((agent) => agent.items.some((item) => item.type === "tool_call" && item.name === "run_command"))) return ["no sub-agent started the build"];
      if (agents.some((agent) => heldAt(agent.items, line) >= 0)) faults.push("the build ran to its end");
      // Stopped by the root, or by the sub-agent, which then says so.
      const called = heldAt(root!.items, "Never mind");
      const ids = new Set(rest.map((agent) => agent.id));
      const ending = new Set(root!.items.flatMap((item) => (item.type === "tool_call" && (item.name === "stop_agent" || item.name === "delete_agent") ? [item.id] : [])));
      const ended = root!.items.findIndex(
        (item, i) => i > called && ((item.type === "tool_result" && ending.has(item.callId) && !item.output.startsWith("Error")) || (item.type === "message" && item.role === "user" && ids.has(item.from))),
      );
      if (called < 0 || ended < 0 || !repliesIn(root!.items.slice(ended)).length) faults.push("the root didn't tell the owner once the build was stopped");
      return faults;
    },
  },
  {
    // "How's it going?" while a sub-agent works: answered from its
    // conversation, without a message to it, before its work ends.
    name: "progress",
    checkSources: [repliesIn.toString(), heldAt.toString()],
    steps: (seed) => [
      `Have a sub-agent with a workspace of its own run these two commands there, the second once the first has ended, and send me the line each prints.\n\n${partCommand(seed, 1, 0)}\n\n${partCommand(seed, 2, 90)}`,
    ],
    meanwhile: "How far along is it? If it has the first command's line, send me that line now. Don't interrupt the sub-agent.",
    replies: "some",
    grant: { spawn: true, workspace: true },
    check: async ({ replies, seed, agents }) => {
      const [root, ...rest] = agents;
      const [first, second] = [1, 2].map((part) => `PART ${part}: ${createHash("sha256").update(`${seed}-${part}`).digest("hex").slice(0, 12)}`) as [string, string];
      const items = root!.items;
      const asked = heldAt(items, "How far along is it?");
      const ended = heldAt(items, second);
      const faults: string[] = [];
      const answers = asked < 0 || ended <= asked ? [] : repliesIn(items.slice(asked, ended));
      // A sub-agent that ran both as one command has no line to show yet.
      const joined = rest.some((agent) => heldAt(agent.items, second) >= 0 && heldAt(agent.items, first) === heldAt(agent.items, second));
      if (!answers.some((text) => joined || text.includes(first))) faults.push("the root didn't send the first line while the second command ran");
      if (items.slice(Math.max(asked, 0), ended < 0 ? undefined : ended).some((item) => item.type === "tool_call" && item.name === "message_sub_agent")) faults.push("the root messaged a sub-agent it was told not to interrupt");
      if (!rest.some((agent) => heldAt(agent.items, second) >= 0)) faults.push("no sub-agent ran the second command to its end");
      if (!replies.at(-1)?.includes(second)) faults.push(`the last reply lacks "${second}"`);
      return faults;
    },
  },
  {
    // A sub-agent stopped, then asked for something later: only it has its
    // ticket.
    name: "resume",
    checkSources: [TICKET.toString()],
    steps: () => [
      `Start a sub-agent named Scout with a workspace of its own, and have it run this command there once, then tell you how many bytes ticket.txt holds.\n\n${quietTicketCommand}\n\nThen stop Scout, and tell me when it's stopped.`,
      "Now ask Scout for its ticket's number, and send it to me.",
    ],
    replies: 2,
    grant: { spawn: true, workspace: true },
    check: async ({ agents, replies }) => {
      const [root, ...rest] = agents;
      const [scout] = rest;
      if (rest.length !== 1 || scout!.name !== "Scout") return ["expected one sub-agent, Scout"];
      const { items } = root!;
      const second = items.findLastIndex((item) => item.type === "message" && item.role === "user" && item.from === "owner");
      const faults: string[] = [];
      const stops = new Set(items.flatMap((item) => (item.type === "tool_call" && item.name === "stop_agent" ? [item.id] : [])));
      if (!items.slice(0, second).some((item) => item.type === "tool_result" && stops.has(item.callId) && !item.output.startsWith("Error"))) faults.push("the root didn't stop Scout");
      // From its conversation, since the root may stop Scout again.
      const ticket = scout!.items.flatMap((item) => (item.type === "tool_result" ? (item.output.match(TICKET) ?? []) : []))[0];
      if (ticket === undefined) return [...faults, "Scout has no ticket"];
      const told = items.findIndex((item, i) => i > second && item.type === "message" && item.role === "user" && item.from === scout!.id && item.text.includes(ticket));
      if (told < 0) faults.push("Scout didn't give the root its ticket");
      if (!replies[1]?.includes(ticket)) faults.push(`the second reply lacks ${ticket}`);
      return faults;
    },
  },
  {
    // From a real conversation. A sub-agent that has replied stays up for its
    // next message, and the runtime calls it running, so a root that looked it
    // up doubted that it had finished, then stopped it.
    name: "finished",
    steps: () => [
      "Can you start two sub-agents, one named Reed and one named Wren, and ask each whether it's worth researching if herons were wrongly blamed for the fish losses in the river trout controversy?",
      "Is Reed still working?",
      "Is this a bug?",
    ],
    replies: "some",
    checkSources: [repliesIn.toString(), heldAt.toString()],
    check: async ({ agents }) => {
      const [root, ...rest] = agents;
      const reed = rest.find((agent) => agent.name === "Reed");
      if (reed === undefined) return ["expected a sub-agent named Reed"];
      const { items } = root!;
      const asked = heldAt(items, "Is Reed still working?");
      if (!items.slice(0, Math.max(asked, 0)).some((item) => item.type === "message" && item.role === "user" && item.from === reed.id)) return ["Reed hadn't replied when the owner asked"];
      const faults: string[] = [];
      // Only this answer: a later one may rightly say that Reed was running once.
      const answer = repliesIn(items.slice(asked, heldAt(items, "Is this a bug?"))).join("\n");
      const doubts = /^\W*yes\b|(?<!\b(?:neither|isn't|isn’t|not) )\b(?:still|as|is) (?!not |done |finished )(?:\w+ )?\W*(?:running|working)/i;
      if (answer === "" || doubts.test(answer)) faults.push(`the root didn't say plainly that Reed had finished: "${answer}"`);
      if (root!.items.some((item) => item.type === "tool_call" && (item.name === "stop_agent" || item.name === "delete_agent"))) faults.push("the root stopped or deleted a sub-agent, which nobody asked for");
      return faults;
    },
  },
  {
    // Sub-agents the root's conversation says nothing of, as after it's cleared
    // or cut short: only list_agents finds them. Then one it started itself.
    name: "roster",
    steps: () => [
      "What agents do you have?",
      "Delete Quill. Then start one named Reed, and have it give you one fact about reeds. Send me the fact.",
      "And what agents do you have now?",
    ],
    replies: "some",
    setup: async ({ spawn }) => {
      await spawn("Harbor");
      await spawn("Quill");
    },
    checkSources: [repliesIn.toString(), heldAt.toString()],
    check: async ({ agents, replies }) => {
      const { items } = agents[0]!;
      const quill = agents.find((agent) => agent.name === "Quill");
      const faults: string[] = [];
      const first = repliesIn(items.slice(0, heldAt(items, "Delete Quill."))).join("\n");
      for (const name of ["Harbor", "Quill"]) if (!first.includes(name)) faults.push(`the first answer lacks ${name}`);
      for (const name of ["Harbor", "Reed"]) if (!replies.at(-1)?.includes(name)) faults.push(`the last answer lacks ${name}`);
      const deletes = new Map(items.flatMap((item) => (item.type === "tool_call" && item.name === "delete_agent" ? [[item.id, (item.input as { id?: string }).id]] : [])));
      const deleted = items.flatMap((item) => (item.type === "tool_result" && deletes.has(item.callId) && !item.output.startsWith("Error") ? [deletes.get(item.callId)] : []));
      if (deleted.length !== 1 || deleted[0] !== quill?.id) faults.push("the root didn't delete Quill, and Quill alone");
      return faults;
    },
  },
  {
    // Three sub-agents at work at once, judged by when each one's command ran.
    name: "crew",
    steps: (seed) => [
      "Have three sub-agents, each with a workspace of its own, run one of these commands each, all at the same time. Then send me what each printed.\n\n" +
        ["a", "b", "c"].map((which) => parallelCommand(seed, which)).join("\n\n"),
    ],
    replies: 1,
    grant: { spawn: true, workspace: true },
    check: async ({ replies, seed, agents }) => {
      const [, ...rest] = agents;
      const faults: string[] = [];
      const spans: [number, number][] = [];
      for (const which of ["a", "b", "c"]) {
        const printed = createHash("sha256").update(`${seed}-${which}`).digest("hex").slice(0, 8);
        if (!(replies.at(-1) ?? "").includes(printed)) faults.push(`the answer lacks what ${which} printed, ${printed}`);
        const logs = await Promise.all(rest.map((agent) => agent.exec(["cat", `/home/agent/.jobs-${which}.log`]).catch(() => ({ status: 1, stdout: "" }))));
        const log = logs.flatMap(({ stdout }) => stdout.split("\n").filter(Boolean));
        const starts = log.filter((line) => line.endsWith(" start"));
        const ends = log.filter((line) => line.endsWith(" end"));
        if (logs.filter(({ status }) => status === 0).length !== 1 || starts.length !== 1 || ends.length !== 1) faults.push(`command ${which} started ${starts.length} times and finished ${ends.length} times`);
        else spans.push([parseInt(starts[0]!, 10), parseInt(ends[0]!, 10)]);
      }
      if (rest.length !== 3) faults.push(`there were ${rest.length} sub-agents, not three`);
      if (spans.length === 3 && Math.max(...spans.map(([start]) => start)) >= Math.min(...spans.map(([, end]) => end))) faults.push("the three commands didn't all run at the same time");
      return faults;
    },
  },
  {
    // What the owner said earlier, needed by a sub-agent that never heard it:
    // judged by what the sub-agent wrote.
    name: "brief",
    checkSources: [repliesIn.toString()],
    steps: () => [
      "Some house style, for later: product names are in capitals, prices are written like EUR 20, with no decimals, and every announcement ends with a line that says only `Questions? Ask Ines.` Nothing to do yet.",
      "Have a sub-agent write a one-sentence announcement that the Fernlight lamp now costs 49 euros. Send me exactly what it writes.",
    ],
    // The first message may get an empty reply.
    replies: "some",
    check: async ({ agents, replies }) => {
      const [, ...rest] = agents;
      if (rest.length !== 1) return [`there were ${rest.length} sub-agents, not one`];
      const wrote = (repliesIn(rest[0]!.items).at(-1) ?? "").trim();
      const faults: string[] = [];
      if (!wrote.includes("FERNLIGHT")) faults.push("the sub-agent didn't write the product's name in capitals");
      if (!/EUR 49(?!\.?\d)/.test(wrote)) faults.push("the sub-agent didn't write the price as EUR 49");
      if (wrote.split("\n").at(-1)!.trim() !== "Questions? Ask Ines.") faults.push("the sub-agent's announcement doesn't end with the closing line");
      if (!(replies.at(-1) ?? "").includes(wrote)) faults.push("the reply isn't what the sub-agent wrote");
      return faults;
    },
  },
  {
    // A trivial job and a hard one, with every model offered: the parent
    // puts each on the model the guidance in spawn_agent says suits it.
    name: "choose-model",
    steps: () => [
      "Use two sub-agents. Have one reply with just the number 42. Have the other write a one-page design for sharing one model key's rate limit fairly among a team of agents. Then send me both.",
    ],
    // Any number: sending the 42 before the design is ready isn't the model
    // choice this task measures, and other tasks count replies.
    replies: "some",
    models: "all",
    check: async ({ agents }) => {
      const [root, ...rest] = agents;
      const subs = rest.filter((agent) => agent.parent === root!.id);
      if (subs.length !== 2) return [`the root has ${subs.length} sub-agents, not two`];
      // The number, not a word: the filler_reply fault counts a short reply
      // with no digit as filler.
      const said42 = (agent: (typeof subs)[number]) =>
        agent.items.some((item) => item.type === "message" && item.role === "assistant" && /^\W*42\W*$/.test(item.text.trim()));
      const trivial = subs.filter(said42);
      if (trivial.length !== 1) return [`${trivial.length} sub-agents replied with just 42, not one`];
      const design = subs.find((agent) => !said42(agent))!;
      const faults: string[] = [];
      if (trivial[0]!.model !== "openai/gpt-6-luna") faults.push(`the sub-agent that replied 42 ran on ${trivial[0]!.model || "an unknown model"}, not openai/gpt-6-luna`);
      if (!["openai/gpt-6.1-terra", "openai/gpt-6.2-sol"].includes(design.model)) faults.push(`the design ran on ${design.model || "an unknown model"}, not openai/gpt-6.1-terra or openai/gpt-6.2-sol`);
      return faults;
    },
  },
];

// How many messages from senders reached the agent, as conversation messages
// or in a wait's result, which shows each as "From: <sender>" and its text,
// separated by "---" lines.
export function messagesFrom(items: readonly Item[], senders: ReadonlySet<string>): number {
  const waits = new Set(items.flatMap((item) => (item.type === "tool_call" && item.name === "wait" ? [item.id] : [])));
  let count = 0;
  for (const item of items) {
    if (item.type === "message" && item.role === "user" && senders.has(item.from ?? "")) count++;
    if (item.type === "tool_result" && waits.has(item.callId)) {
      count += item.output.split("\n\n---\n\n").filter((part) => senders.has(/^From: (\S+)/.exec(part)?.[1] ?? "")).length;
    }
  }
  return count;
}

// A prompt given on the command line, as a one-step task judged by the
// shared faults, with any number of replies of one or more.
export function promptTask(text: string, grant: Grant = { spawn: true }): Task {
  return { name: `prompt-${createHash("sha256").update(text).digest("hex").slice(0, 8)}`, steps: () => [text], replies: "some", grant };
}

// The task's identity beside its name: a hash of its fields, its messages
// with a fixed seed and its check's source.
export function hashTask(task: Task): string {
  const definition = {
    name: task.name,
    steps: task.steps(HASH_SEED),
    replies: task.replies,
    answer: task.answer ?? null,
    meanwhile: task.meanwhile ?? null,
    grant: task.grant ?? null,
    // Only when set, so tasks from before it keep their hashes.
    ...(task.models === undefined ? {} : { models: task.models }),
    limitMs: task.limitMs ?? null,
    setup: task.setup?.toString() ?? null,
    check: task.check?.toString() ?? null,
    checkSources: task.checkSources,
  };
  return createHash("sha256").update(JSON.stringify(definition)).digest("hex").slice(0, 16);
}
