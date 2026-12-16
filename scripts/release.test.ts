import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, expect, test } from "vitest";
import { describe as describePlan, githubLabels, installed, outputs, plan, served, SERVED_MS, SERVED_POLL_MS, type Deps, type ServedDeps } from "./release.ts";

// A git repo of its own for each test, whose commits stand in for merges.
let dir: string;
let labels: Map<number, string[]>;
let asked: number[];
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "jen-release-"));
  git("init", "-q", "-b", "main");
  git("config", "user.email", "test@example.com");
  git("config", "user.name", "test");
  git("config", "commit.gpgsign", "false");
  git("config", "tag.gpgsign", "false");
  labels = new Map();
  asked = [];
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

function git(...args: string[]) {
  return execFileSync("git", args, { cwd: dir, encoding: "utf8" });
}

// A squash merge that changes files, labelled as given.
function merge(subject: string, files: string[], prLabels: string[] = []) {
  for (const file of files) {
    mkdirSync(join(dir, dirname(file)), { recursive: true });
    writeFileSync(join(dir, file), `${subject}\n${Math.random()}\n`);
  }
  git("add", "-A");
  git("commit", "-q", "-m", subject);
  const pr = /\(#(\d+)\)$/.exec(subject)?.[1];
  if (pr) labels.set(Number(pr), prLabels);
}

// The labels stand in for GitHub's API, which only a release's plan reads.
const deps: Deps = {
  git: async (args) => git(...args),
  labels: async (pr) => (asked.push(pr), labels.get(pr) ?? []),
};

test("the first release is 0.1.0, with every shipped merge in its notes", async () => {
  merge("JEN-1: Start (#1)", ["src/cli/main.ts", "package.json"]);
  merge("JEN-2: Plan it (#2)", ["openspec/changes/x/proposal.md"]);
  merge("JEN-3: Add the agent (#3)", ["src/agent/main.ts"], ["major"]);
  expect(await plan(deps)).toEqual({ release: true, version: "0.1.0", notes: "- JEN-3: Add the agent (#3)\n- JEN-1: Start (#1)" });
});

test("a merge with no label raises the patch number", async () => {
  merge("JEN-1: Start (#1)", ["src/cli/main.ts"]);
  git("tag", "v0.1.0");
  merge("JEN-5: Fix the list (#5)", ["src/cli/roots.ts"]);
  expect(await plan(deps)).toMatchObject({ release: true, last: "0.1.0", version: "0.1.1", bump: "patch", notes: "- JEN-5: Fix the list (#5)" });
});

test("a merge labelled minor raises the minor number", async () => {
  merge("JEN-1: Start (#1)", ["src/cli/main.ts"]);
  git("tag", "v0.1.1");
  merge("JEN-6: Show sub-agents (#6)", ["src/cli/roots.ts"], ["minor", "enhancement"]);
  expect(await plan(deps)).toMatchObject({ version: "0.2.0", bump: "minor" });
});

test("a merge labelled major raises the major number", async () => {
  merge("JEN-1: Start (#1)", ["src/cli/main.ts"]);
  git("tag", "v0.3.2");
  merge("JEN-7: Change the protocol (#7)", ["src/runtime/server.ts"], ["major"]);
  expect(await plan(deps)).toMatchObject({ version: "1.0.0", bump: "major" });
});

test("several merges in one release take the largest label", async () => {
  merge("JEN-1: Start (#1)", ["src/cli/main.ts"]);
  git("tag", "v0.2.0");
  merge("JEN-8: A feature (#8)", ["src/agent/loop.ts"], ["minor"]);
  merge("JEN-9: A fix (#9)", ["src/agent/loop.ts"]);
  expect(await plan(deps)).toMatchObject({ version: "0.3.0", bump: "minor", notes: "- JEN-9: A fix (#9)\n- JEN-8: A feature (#8)" });
});

test("a merge of only docs, skills, OpenSpec or tests releases nothing", async () => {
  merge("JEN-1: Start (#1)", ["src/cli/main.ts"]);
  git("tag", "v0.1.0");
  merge("JEN-10: Specify it (#10)", ["openspec/specs/x/spec.md", "openspec/changes/x/proposal.md"]);
  merge("JEN-11: Tend (#11)", ["docs/architecture.html", ".agents/skills/tend/SKILL.md", "AGENTS.md"]);
  merge("JEN-12: Test more (#12)", ["src/cli/main.test.ts", "src/agent/loop.live.test.ts", "src/machine/launcher/Tests/JenMachineTests/MirrorTests.swift"]);
  expect(await plan(deps)).toEqual({ release: false, last: "0.1.0" });
  expect(asked).toEqual([]);
  expect(describePlan(await plan(deps))).toBe("nothing that ships changed since v0.1.0, so nothing is released.");
});

test.each([["package.json"], ["package-lock.json"], ["Dockerfile"], ["README.md"], ["LICENSE"], ["NOTICE"], ["src/agent/ui/page.html"], ["src/machine/launcher/Sources/jen-machine/main.swift"], ["src/machine/NOTICE"]])("a change to %s ships", async (file) => {
  merge("JEN-1: Start (#1)", ["src/cli/main.ts"]);
  git("tag", "v0.1.0");
  merge("JEN-13: Change it (#13)", [file]);
  expect(await plan(deps)).toMatchObject({ release: true, version: "0.1.1" });
});

test("the notes are the shipped merges' subjects, one line each, leaving out what doesn't ship", async () => {
  merge("JEN-1: Start (#1)", ["src/cli/main.ts"]);
  git("tag", "v0.1.0");
  merge("JEN-30: Show sub-agents in jen list (#40)", ["src/cli/roots.ts", "src/cli/roots.test.ts", "docs/architecture.html"]);
  merge("JEN-31: Explain the runtime (#41)", ["docs/architecture.html"]);
  const planned = await plan(deps);
  expect(planned).toMatchObject({ notes: "- JEN-30: Show sub-agents in jen list (#40)" });
  // GitHub links #40 to its pull request in a release's notes.
  expect(outputs(planned, "EOF_X")).toBe("release=true\nversion=0.1.1\nnotes<<EOF_X\n- JEN-30: Show sub-agents in jen list (#40)\nEOF_X\n");
});

test("a commit with no pull request bumps the patch number", async () => {
  merge("JEN-1: Start (#1)", ["src/cli/main.ts"]);
  git("tag", "v0.1.0");
  merge("Fix a typo by hand", ["src/cli/main.ts"]);
  expect(await plan(deps)).toMatchObject({ version: "0.1.1", notes: "- Fix a typo by hand" });
  expect(asked).toEqual([]);
});

test("the last release is the highest v<x.y.z> tag reachable from HEAD", async () => {
  merge("JEN-1: Start (#1)", ["src/cli/main.ts"]);
  git("tag", "v0.2.0");
  git("tag", "v0.10.0");
  git("tag", "v0.9.1");
  git("tag", "v1.0");
  git("tag", "v2.0.0-beta.1");
  git("tag", "backup/v9.0.0");
  // A tag on a commit outside HEAD's history, as the local v0.1.0 to v0.5.0 are.
  git("checkout", "-q", "-b", "elsewhere");
  merge("Elsewhere", ["src/cli/other.ts"]);
  git("tag", "v5.0.0");
  git("checkout", "-q", "main");
  merge("JEN-2: Next (#2)", ["src/cli/main.ts"]);
  expect(await plan(deps)).toMatchObject({ last: "0.10.0", version: "0.10.1" });
});

test("an older commit whose version a later commit released plans nothing, pushing nothing", async () => {
  merge("JEN-1: Start (#1)", ["src/cli/main.ts"]);
  git("tag", "v0.1.0");
  merge("JEN-2: A (#2)", ["src/cli/a.ts"]);
  const older = git("rev-parse", "HEAD").trim();
  merge("JEN-3: B (#3)", ["src/cli/b.ts"]);
  git("tag", "v0.1.1");
  const later = git("rev-parse", "HEAD").trim();
  git("checkout", "-q", older);
  await expect(plan(deps)).rejects.toThrow(`v0.1.1 is already released, from ${later}, which holds this commit's changes, so there's nothing to release`);
});

test("the plan's outputs say when nothing is released", () => {
  expect(outputs({ release: false, last: "0.1.0" })).toBe("release=false\n");
});

test("labels come from the GitHub API, and a number that isn't a pull request has none", async () => {
  const requests: { url: string; headers: Record<string, string> }[] = [];
  const fetcher = (async (url: string, init: RequestInit) => {
    requests.push({ url, headers: init.headers as Record<string, string> });
    return url.endsWith("/40/labels") ? Response.json([{ name: "minor" }, { name: "bug" }]) : new Response("Not Found", { status: 404 });
  }) as typeof fetch;
  const read = githubLabels("reveer-ai/jen", "t0ken", fetcher);
  expect(await read(40)).toEqual(["minor", "bug"]);
  expect(await read(41)).toEqual([]);
  expect(requests[0]).toMatchObject({ url: "https://api.github.com/repos/reveer-ai/jen/issues/40/labels", headers: { authorization: "Bearer t0ken" } });
});

test("any other answer from the API fails the plan", async () => {
  const fetcher = (async () => new Response("rate limited", { status: 403 })) as unknown as typeof fetch;
  await expect(githubLabels("reveer-ai/jen", undefined, fetcher)(40)).rejects.toThrow(/GitHub answered 403 for #40's labels: rate limited/);
});

// npm's registry as a release meets it: it serves each package version only
// from the time given, as npm serves a publish once it has processed it, and
// installs jen-ai's optional dependency on the platform package as nothing
// while it doesn't serve that, writing what it installs as npm install -g
// lays it out. It fails only as npm does on a version it doesn't serve, and
// has no cache or CDN: the release's own run of served installs from npm.
const PLATFORM = "@jen-ai/darwin-arm64";
function registry(servedAt: Record<string, number>) {
  let clock = 0;
  const said: string[] = [];
  const installs: string[] = [];
  const write = (path: string, json: object) => (mkdirSync(dirname(path), { recursive: true }), writeFileSync(path, JSON.stringify(json)));
  const npm: ServedDeps["npm"] = async (args) => {
    const prefix = args[args.indexOf("--prefix") + 1]!;
    const spec = args.at(-1)!;
    installs.push(spec);
    const [, name, version] = /^(@?[^@]+)@(.+)$/.exec(spec)!;
    const serves = (pkg: string) => clock >= (servedAt[`${pkg}@${version}`] ?? Infinity);
    if (!serves(name!)) return { code: 1, stdout: "", stderr: `npm error code ETARGET\nnpm error notarget No matching version found for ${spec}.\nnpm error notarget In most cases you or one of your dependencies are requesting\nnpm error A complete log of this run can be found in: /tmp/npm.log\n` };
    const root = join(prefix, "lib", "node_modules", name!);
    write(join(root, "package.json"), { name, version });
    if (name === "jen-ai" && serves(PLATFORM)) write(join(root, "node_modules", PLATFORM, "package.json"), { name: PLATFORM, version });
    return { code: 0, stdout: "", stderr: "" };
  };
  const deps: ServedDeps = { npm, sleep: async (ms) => void (clock += ms), now: () => clock, say: (line) => void said.push(line) };
  return { deps, said, installs, elapsed: () => clock };
}

const MINUTE = 60_000;

test("a package npm serves at once is installed once, and left installed", async () => {
  const r = registry({ [`${PLATFORM}@0.2.5`]: 0 });
  const prefix = join(dir, "served");
  await served(r.deps, prefix, PLATFORM, "0.2.5");
  expect(r.installs).toEqual([`${PLATFORM}@0.2.5`]);
  expect(r.said).toEqual([`installing ${PLATFORM} 0.2.5 from npm...`, `npm serves ${PLATFORM} 0.2.5, 0 minutes after the first try.`]);
  expect(installed(prefix, PLATFORM)).toBe("0.2.5");
});

test("a package npm took but doesn't serve yet is tried again until it installs", async () => {
  const r = registry({ [`${PLATFORM}@0.2.5`]: 23 * MINUTE });
  const prefix = join(dir, "served");
  await served(r.deps, prefix, PLATFORM, "0.2.5");
  expect(r.elapsed()).toBeGreaterThanOrEqual(23 * MINUTE);
  expect(r.elapsed()).toBeLessThan(23 * MINUTE + SERVED_POLL_MS);
  expect(r.said[1]).toBe(`not yet, after 0 minutes: npm error notarget No matching version found for ${PLATFORM}@0.2.5.`);
  expect(r.said[2]).toBe(`not yet, after 1 minute: npm error notarget No matching version found for ${PLATFORM}@0.2.5.`);
  expect(r.said.at(-1)).toBe(`npm serves ${PLATFORM} 0.2.5, 23 minutes after the first try.`);
  expect(installed(prefix, PLATFORM)).toBe("0.2.5");
});

// As npm installed 0.2.4 for 54 minutes after its release.
test("jen-ai installed without its platform package isn't served yet, and is tried again until it comes with it", async () => {
  const r = registry({ "jen-ai@0.2.5": 0, [`${PLATFORM}@0.2.5`]: 54 * MINUTE });
  const prefix = join(dir, "served");
  await served(r.deps, prefix, "jen-ai", "0.2.5", [PLATFORM]);
  expect(r.said[1]).toBe(`not yet, after 0 minutes: npm installed it without ${PLATFORM} 0.2.5`);
  expect(r.elapsed()).toBeGreaterThanOrEqual(54 * MINUTE);
  expect(installed(prefix, "jen-ai")).toBe("0.2.5");
  expect(installed(prefix, "jen-ai", PLATFORM)).toBe("0.2.5");
});

test("a try that fails leaves nothing of itself for the next", async () => {
  const r = registry({ "jen-ai@0.2.5": 0, [`${PLATFORM}@0.2.5`]: MINUTE });
  const prefix = join(dir, "served");
  // An earlier try's install left in the prefix, with the platform package.
  mkdirSync(join(prefix, "lib", "node_modules", "jen-ai", "node_modules", PLATFORM), { recursive: true });
  writeFileSync(join(prefix, "lib", "node_modules", "jen-ai", "node_modules", PLATFORM, "package.json"), JSON.stringify({ version: "0.2.5" }));
  await served(r.deps, prefix, "jen-ai", "0.2.5", [PLATFORM]);
  expect(r.installs.length).toBeGreaterThan(1);
});

test("what npm doesn't serve within two hours fails the release, naming why", async () => {
  const r = registry({ "jen-ai@0.2.5": 0 });
  const error = await served(r.deps, join(dir, "served"), "jen-ai", "0.2.5", [PLATFORM]).catch((e) => e);
  expect(error.message).toBe(`npm didn't serve jen-ai 0.2.5 with ${PLATFORM} within 120 minutes: npm installed it without ${PLATFORM} 0.2.5`);
  expect(r.elapsed()).toBeGreaterThanOrEqual(SERVED_MS);
});
