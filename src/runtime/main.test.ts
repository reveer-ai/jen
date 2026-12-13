import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { expect, test } from "vitest";

// The entrypoint, run as the container runs it, with everything else it
// needs. Each case fails before it reaches the engine, so none is needed.
function main(overrides: Record<string, string | undefined>) {
  const vars: Record<string, string | undefined> = {
    ...process.env,
    JEN_OWNER_TOKEN: "owner",
    JEN_MODEL: "openai/gpt-6-luna",
    JEN_API_KEY: "sk-test",
    DOCKER_HOST: "unix:///nonexistent/docker.sock",
    ...overrides,
  };
  for (const [name, value] of Object.entries(vars)) if (value === undefined) delete vars[name];
  return spawnSync(process.execPath, [join(import.meta.dirname, "main.ts")], { env: vars as NodeJS.ProcessEnv, encoding: "utf8", timeout: 10_000 });
}

test.each([
  ["JEN_OWNER_TOKEN", { JEN_OWNER_TOKEN: undefined }],
  ["JEN_MODEL", { JEN_MODEL: undefined }],
  ["JEN_MODEL", { JEN_MODEL: "" }],
  ["JEN_API_KEY", { JEN_API_KEY: undefined }],
])("exits non-zero naming %s when it's missing", (name, overrides) => {
  const run = main(overrides);
  expect(run.status).toBe(1);
  expect(run.stderr).toContain(name);
});

test.each(["openai/gpt-6-luna-fast", "openai/gpt-6-sol", "gpt-6-luna"])("exits non-zero when the default is %s, naming the allowed models", (model) => {
  const run = main({ JEN_MODEL: model });
  expect(run.status).toBe(1);
  expect(run.stderr).toContain("JEN_MODEL");
  expect(run.stderr).toContain(model);
  for (const allowed of ["openai/gpt-6-luna", "openai/gpt-6.1-terra", "openai/gpt-6.2-sol"]) expect(run.stderr).toContain(allowed);
  expect(run.stderr).not.toContain("listening");
});
