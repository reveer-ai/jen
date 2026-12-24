// Plans a release of jen from the commit checked out, checks what it's about
// to publish, and waits for npm to serve it, for the release workflow
// (.github/workflows/release.yml):
//
//   node scripts/release.ts plan >> "$GITHUB_OUTPUT"
//   node scripts/release.ts unreleased <version>
//   node scripts/release.ts launcher <version> <dest>
//   node scripts/release.ts packed <new-folder> <jen-ai.tgz> <platform.tgz>
//   node scripts/release.ts machine <jen-ai-folder> [<jen-machine>]
//   node scripts/release.ts served <new-folder> <version> <package> [<dependency>...]
//
// plan prints `release`, true or false, and when true the `version`, the
// `launcher` and the `notes`, as the workflow's outputs, and says what it
// decided on stderr. The last release is the highest v<x.y.z> tag reachable
// from HEAD. What ships is the commits since then that change the package or
// the images. Their pull requests' labels choose the bump, and their subjects
// are the notes. It reads the labels from the GitHub API, with GITHUB_TOKEN,
// in GITHUB_REPOSITORY. The launcher is the last release's version when its
// folder is as that release's was, and otherwise `build`.
//
// unreleased fails when origin has the version's tag on another commit.
//
// launcher writes the signed launcher of that version's platform package on
// npm to dest.
//
// packed installs both packed packages into the folder as npm installs them
// on an Apple silicon Mac, whatever system it runs on.
//
// machine checks that an installed jen-ai finds a complete platform package,
// and with jen-machine, that its launcher is that file, byte for byte.
//
// served installs the package at the version from npm into the prefix, as a
// user's npm install -g on an Apple silicon Mac does, until it installs with
// each dependency at the same version, and leaves it installed there. It deletes the prefix before
// each try, so give it a folder of its own.

import { execFile } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { accessSync, chmodSync, constants, copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { PLATFORM_PACKAGE, type MachineFiles } from "../src/cli/machine.ts";
import { PACKAGE } from "../src/cli/npm.ts";
import { SYSTEM_FILES } from "./machine.ts";

// What ships: the packages and the images. README.md, LICENSE and NOTICE are
// in the packages, and LICENSE and NOTICE in the images too. The launcher's
// tests are Swift's, under its Tests/.
export const SHIPS = ["src", ":(exclude,glob)src/**/*.test.ts", ":(exclude,glob)src/machine/launcher/Tests/**", "package.json", "package-lock.json", "Dockerfile", "README.md", "LICENSE", "NOTICE"];
export const FIRST = "0.1.0";
// The launcher and its tests. The tests don't ship, but only a build runs
// them, so a change to them builds the launcher too.
const LAUNCHER = "src/machine/launcher";

export type Bump = "major" | "minor" | "patch";

export interface Deps {
  // Runs git with args in the repo, answering its stdout.
  git: (args: string[]) => Promise<string>;
  // A pull request's labels.
  labels: (pr: number) => Promise<string[]>;
}

export type Plan = { release: false; last?: string } | { release: true; last?: string; version: string; bump?: Bump; launcher: string; notes: string };

type Version = [number, number, number];
const parse = (tag: string): Version | undefined => {
  const match = /^v(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/.exec(tag);
  return match ? [Number(match[1]), Number(match[2]), Number(match[3])] : undefined;
};
const compare = (a: Version, b: Version) => a[0] - b[0] || a[1] - b[1] || a[2] - b[2];

export function bumped([major, minor, patch]: Version, bump: Bump): string {
  if (bump === "major") return `${major + 1}.0.0`;
  if (bump === "minor") return `${major}.${minor + 1}.0`;
  return `${major}.${minor}.${patch + 1}`;
}

export async function plan({ git, labels }: Deps): Promise<Plan> {
  const tags = (await git(["tag", "--merged", "HEAD", "--list", "v*"])).split("\n").map((t) => t.trim());
  const versions = tags.map(parse).filter((v): v is Version => v !== undefined).sort(compare);
  const last = versions.at(-1);
  const since = last ? `v${last.join(".")}..HEAD` : "HEAD";
  const commits = (await git(["log", "--format=%s", since, "--", ...SHIPS])).split("\n").filter((s) => s.trim() !== "");
  const lastName = last && last.join(".");
  if (commits.length === 0) return { release: false, ...(lastName ? { last: lastName } : {}) };
  const notes = commits.map((subject) => `- ${subject}`).join("\n");
  if (!last) return { release: true, version: await untaken(git, FIRST), launcher: "build", notes };

  let bump: Bump = "patch";
  for (const subject of commits) {
    // A squash merge's subject ends with its pull request's number.
    const pr = /\(#(\d+)\)$/.exec(subject)?.[1];
    if (pr === undefined) continue;
    const found = await labels(Number(pr));
    if (found.includes("major")) bump = "major";
    else if (found.includes("minor") && bump === "patch") bump = "minor";
  }
  const changed = (await git(["diff", "--name-only", `v${lastName}`, "HEAD", "--", LAUNCHER])).trim() !== "";
  return { release: true, last: lastName!, version: await untaken(git, bumped(last, bump)), bump, launcher: changed ? "build" : lastName!, notes };
}

// The version, unless a release on a commit HEAD doesn't reach has it, as
// when an older failed run is rerun after a later one released its changes:
// releasing it again would push its images over that release's.
async function untaken(git: Deps["git"], version: string): Promise<string> {
  const tagged = (await git(["rev-list", "-n", "1", `refs/tags/v${version}`]).catch(() => "")).trim();
  if (tagged !== "") throw new Error(`v${version} is already released, from ${tagged}, which holds this commit's changes, so there's nothing to release`);
  return version;
}

// Fails when origin has the version's tag on another commit than HEAD. The
// plan refuses that too, but rerunning only a release's failed jobs keeps the
// plan it made before a later release took the version.
export async function unreleased(git: Deps["git"], version: string): Promise<void> {
  const head = (await git(["rev-parse", "HEAD"])).trim();
  const tag = `refs/tags/v${version}`;
  // An annotated tag's own line comes first, then its commit's, ending ^{}.
  const tagged = (await git(["ls-remote", "origin", tag, `${tag}^{}`])).trim().split("\n").at(-1)!.split("\t")[0]!;
  if (tagged !== "" && tagged !== head) throw new Error(`v${version} is already released, from ${tagged}, not ${head}. Rerun all jobs, which plans again.`);
}

// The plan as GitHub Actions outputs, the notes in its multiline form.
export function outputs(planned: Plan, delimiter = `NOTES_${randomBytes(8).toString("hex")}`): string {
  if (!planned.release) return "release=false\n";
  return `release=true\nversion=${planned.version}\nlauncher=${planned.launcher}\nnotes<<${delimiter}\n${planned.notes}\n${delimiter}\n`;
}

export function describe(planned: Plan): string {
  const since = planned.last ? `since v${planned.last}` : "in any release";
  if (!planned.release) return `nothing that ships changed ${since}, so nothing is released.`;
  const why = planned.bump ? `, a ${planned.bump} release` : ", the first release";
  return `releasing ${planned.version}${why}, with what changed ${since}:\n${planned.notes}\n${planned.launcher === "build" ? "The launcher is built on a Mac." : `The launcher is ${planned.launcher}'s, unchanged since.`}`;
}

const run = promisify(execFile);

export const realGit: Deps["git"] = async (args) => (await run("git", args, { maxBuffer: 64 * 1024 * 1024 })).stdout;

export function githubLabels(repository: string, token: string | undefined, fetcher: typeof fetch = fetch): Deps["labels"] {
  return async (pr) => {
    const res = await fetcher(`https://api.github.com/repos/${repository}/issues/${pr}/labels`, {
      headers: { accept: "application/vnd.github+json", "x-github-api-version": "2022-11-28", ...(token ? { authorization: `Bearer ${token}` } : {}) },
    });
    // A number that isn't a pull request's, or no longer exists, has none.
    if (res.status === 404) return [];
    if (!res.ok) throw new Error(`GitHub answered ${res.status} for #${pr}'s labels: ${await res.text()}`);
    return ((await res.json()) as { name: string }[]).map((label) => label.name);
  };
}

// Runs npm with args, answering its exit code and output.
export type Npm = (args: string[]) => Promise<{ code: number; stdout: string; stderr: string }>;

// npm chooses optional dependencies by these, as on an Apple silicon Mac. It
// checks a package named directly against the system it runs on whatever they
// say, so only --force installs the platform package by name on Linux.
const AS_A_MAC = ["--os=darwin", "--cpu=arm64"];
const QUIET = ["--no-audit", "--no-fund"];

async function npmOutput(npm: Npm, args: string[]): Promise<string> {
  const { code, stdout, stderr } = await npm(args);
  if (code !== 0) throw new Error(`npm ${args[0]} failed: ${reason(stderr) || `it exited ${code}`}`);
  return stdout.trim();
}

// Writes the launcher in version's platform package on npm to dest. Its
// signature is in the file, so the same bytes are signed. npm pack checks the
// package against npm's hash too, and this says so in the release's log.
export async function launcher(npm: Npm, version: string, dest: string, say: (line: string) => void): Promise<void> {
  const spec = `${PLATFORM_PACKAGE}@${version}`;
  const dir = mkdtempSync(join(tmpdir(), "jen-launcher-"));
  try {
    await npmOutput(npm, ["pack", spec, "--pack-destination", dir]);
    const tarball = join(dir, readdirSync(dir).find((file) => file.endsWith(".tgz"))!);
    const integrity = await npmOutput(npm, ["view", spec, "dist.integrity"]);
    const hash = `sha512-${createHash("sha512").update(readFileSync(tarball)).digest("base64")}`;
    if (hash !== integrity) throw new Error(`${spec} is ${hash}, not the ${integrity || "hash"} npm names`);
    await run("tar", ["-xzf", tarball, "-C", dir, "package/bin/jen-machine"]);
    copyFileSync(join(dir, "package", "bin", "jen-machine"), dest);
    chmodSync(dest, 0o755);
    say(`took the launcher of ${spec}, which matches npm's ${integrity}.`);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

// Installs both packed packages into folder, a new one. jen-ai is the only
// one named, with its optional dependency pointed at the other tarball, so
// npm leaves out a platform package a user's Mac would leave out.
export async function packed(npm: Npm, folder: string, jenAi: string, platform: string): Promise<void> {
  mkdirSync(folder);
  const file = (path: string) => `file:${resolve(path)}`;
  writeFileSync(join(folder, "package.json"), JSON.stringify({ private: true, dependencies: { [PACKAGE]: file(jenAi) }, overrides: { [PLATFORM_PACKAGE]: file(platform) } }));
  await npmOutput(npm, ["install", "--prefix", folder, ...AS_A_MAC, ...QUIET]);
}

// Checks that the jen-ai installed in folder finds its platform package, by
// its own machineFiles, at the version it names, and that the package is
// complete. Given signed, its launcher is that file, byte for byte.
export async function machine(folder: string, signed?: string): Promise<void> {
  const { machineFiles } = (await import(pathToFileURL(resolve(folder, "cli", "machine.js")).href)) as { machineFiles: () => MachineFiles };
  const files = machineFiles();
  const json = (path: string) => JSON.parse(readFileSync(path, "utf8")) as { version: string; optionalDependencies: Record<string, string> };
  const wrong: string[] = [];
  const named = json(join(folder, "package.json")).optionalDependencies[PLATFORM_PACKAGE];
  const version = json(join(dirname(files.system), "package.json")).version;
  if (version !== named) wrong.push(`it's ${version}, and ${PACKAGE} names ${named}`);
  for (const file of [...SYSTEM_FILES, "version"]) if (!existsSync(join(files.system, file))) wrong.push(`it has no machine/${file}`);
  for (const [name, path] of [["jen-machine", files.launcher], ["docker", files.docker]] as const) if (!executable(path)) wrong.push(`its ${name} isn't there or can't be run`);
  if (existsSync(files.launcher)) {
    const bytes = readFileSync(files.launcher);
    if (!bytes.includes(ENTITLEMENT)) wrong.push(`its jen-machine isn't signed with ${ENTITLEMENT}`);
    if (signed !== undefined && !bytes.equals(readFileSync(signed))) wrong.push(`its jen-machine isn't ${signed}`);
  }
  if (wrong.length > 0) throw new Error(`the ${PLATFORM_PACKAGE} installed with ${PACKAGE} is wrong: ${wrong.join("; ")}`);
}

// The signature holds the entitlement as text, which nothing else in the
// launcher does. Only a Mac can check the signature itself.
const ENTITLEMENT = "com.apple.security.virtualization";

function executable(path: string): boolean {
  try {
    accessSync(path, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

// How long npm may take to serve a package a release published, and how
// often a release tries installing it meanwhile. npm takes a publish at once
// and serves it later: the platform package, over 100 MB, took from 23 to 54
// minutes longer than jen-ai from 0.2.0 to 0.2.5.
export const SERVED_MS = 2 * 60 * 60_000;
export const SERVED_POLL_MS = 30_000;

export interface ServedDeps {
  npm: Npm;
  sleep: (ms: number) => Promise<void>;
  now: () => number;
  // Writes a line to stderr.
  say: (line: string) => void;
}

// The version of pkg installed globally in prefix, or of dependency as Node
// resolves it from there, as jen finds its platform package, or undefined.
export function installed(prefix: string, pkg: string, dependency?: string): string | undefined {
  const root = join(prefix, "lib", "node_modules", pkg);
  try {
    const path = dependency === undefined ? join(root, "package.json") : createRequire(join(root, "package.json")).resolve(`${dependency}/package.json`);
    return (JSON.parse(readFileSync(path, "utf8")) as { version?: string }).version;
  } catch {
    return undefined;
  }
}

// Installs pkg at version from npm into prefix, fresh each time, until it
// installs with each dependency at the same version, and leaves it there.
// npm installs an optional dependency it doesn't serve yet as nothing, so the
// install alone proves nothing. Fails once SERVED_MS has passed.
export async function served({ npm, sleep, now, say }: ServedDeps, prefix: string, pkg: string, version: string, dependencies: string[] = []): Promise<void> {
  const what = `${pkg} ${version}${dependencies.length > 0 ? ` with ${dependencies.join(", ")}` : ""}`;
  const force = pkg === PLATFORM_PACKAGE ? ["--force"] : [];
  const start = now();
  say(`installing ${what} from npm...`);
  for (;;) {
    rmSync(prefix, { recursive: true, force: true });
    const output = await npm(["install", "--global", "--prefix", prefix, "--prefer-online", ...AS_A_MAC, ...force, ...QUIET, `${pkg}@${version}`]);
    const why = output.code === 0 ? lacking(prefix, pkg, version, dependencies) : reason(output.stderr) || `npm exited ${output.code}`;
    const minutes = Math.round((now() - start) / 60_000);
    const after = `${minutes} minute${minutes === 1 ? "" : "s"}`;
    if (why === undefined) return say(`npm serves ${what}, ${after} after the first try.`);
    if (now() - start >= SERVED_MS) throw new Error(`npm didn't serve ${what} within ${SERVED_MS / 60_000} minutes: ${why}`);
    say(`not yet, after ${after}: ${why}`);
    await sleep(SERVED_POLL_MS);
  }
}

// What an install of pkg at version in prefix lacks of the dependencies at
// that version, or undefined when it has them all.
function lacking(prefix: string, pkg: string, version: string, dependencies: string[]): string | undefined {
  const without = dependencies.filter((dependency) => installed(prefix, pkg, dependency) !== version);
  return without.length > 0 ? `npm installed it without ${without.join(", ")} ${version}` : undefined;
}

// npm's first error line that says why, past its code and before the path
// to its log.
const reason = (stderr: string) => stderr.split("\n").find((line) => line.startsWith("npm error ") && !/^npm error (code |A complete log)/.test(line))?.trim();

export const realNpm: Npm = (args) =>
  new Promise((resolve) =>
    execFile("npm", args, { maxBuffer: 64 * 1024 * 1024 }, (error, stdout, stderr) => resolve({ code: error ? (typeof error.code === "number" ? error.code : 1) : 0, stdout, stderr })),
  );

const USAGE = `usage: node scripts/release.ts plan
       node scripts/release.ts unreleased <version>
       node scripts/release.ts launcher <version> <dest>
       node scripts/release.ts packed <new-folder> <jen-ai.tgz> <platform.tgz>
       node scripts/release.ts machine <jen-ai-folder> [<jen-machine>]
       node scripts/release.ts served <new-folder> <version> <package> [<dependency>...]
`;

if (import.meta.main) {
  const [command, ...args] = process.argv.slice(2);
  const say = (line: string) => void process.stderr.write(`${line}\n`);
  try {
    if (command === "plan" && args.length === 0) {
      const planned = await plan({ git: realGit, labels: githubLabels(process.env.GITHUB_REPOSITORY || "reveer-ai/jen", process.env.GITHUB_TOKEN) });
      say(describe(planned));
      process.stdout.write(outputs(planned));
    } else if (command === "unreleased" && args.length === 1) {
      await unreleased(realGit, args[0]!);
    } else if (command === "launcher" && args.length === 2) {
      await launcher(realNpm, args[0]!, args[1]!, say);
    } else if (command === "packed" && args.length === 3) {
      await packed(realNpm, args[0]!, args[1]!, args[2]!);
    } else if (command === "machine" && (args.length === 1 || args.length === 2)) {
      await machine(args[0]!, args[1]);
    } else if (command === "served" && args.length >= 3) {
      const [prefix, version, pkg, ...dependencies] = args as [string, string, string, ...string[]];
      await served({ npm: realNpm, sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)), now: Date.now, say }, prefix, pkg, version, dependencies);
    } else {
      process.stderr.write(USAGE);
      process.exit(2);
    }
  } catch (error) {
    process.stderr.write(`release: ${(error as Error).message}\n`);
    process.exit(1);
  }
}
