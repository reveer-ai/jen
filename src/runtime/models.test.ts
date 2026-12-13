import { describe, expect, it } from "vitest";
import { BASE, isAllowed, MODELS } from "./models.ts";

describe("the allowed models", () => {
  it("are luna, terra and sol, each by its exact ID, once", () => {
    expect(MODELS.map((m) => m.id)).toEqual(["openai/gpt-6-luna", "openai/gpt-6.1-terra", "openai/gpt-6.2-sol"]);
    expect(new Set(MODELS.map((m) => m.id)).size).toBe(MODELS.length);
  });

  it("hold the base, with no evaluation of its own", () => {
    expect(BASE).toBe("openai/gpt-6-luna");
    expect(MODELS.find((m) => m.id === BASE)?.evaluation).toBeUndefined();
  });

  it("give each a line on when to use it", () => {
    for (const m of MODELS) expect(m.use.trim()).not.toBe("");
  });

  it("match only exactly", () => {
    expect(isAllowed("openai/gpt-6-luna")).toBe(true);
    for (const id of ["openai/gpt-6-luna-fast", "openai/gpt-6-luna-pro", "gpt-6-luna", "openai/gpt-5.6-luna", "OPENAI/GPT-6-LUNA", " openai/gpt-6-luna", 1, undefined]) {
      expect(isAllowed(id)).toBe(false);
    }
  });
});
