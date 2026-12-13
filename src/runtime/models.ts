// The models jen allows, each by its exact ID as the provider names it. The
// runtime refuses to start on a default that isn't one, and refuses a spawn
// that chooses one that isn't; `jen config set` refuses one too. Agents are
// shown each model's `use` when they may choose, and CI's admission check
// (scripts/eval/admitted.test.ts) fails unless each model but the base names
// the evaluation in evals/ that admitted it against the base.
//
// The `use` lines are what agents read to choose, so changing one changes
// how agents act: evaluate it against main, as any change under src/runtime/.
//
// The command imports this file, the one value it imports from src/runtime/,
// so the package ships it beside cli/ (scripts/build.ts). It imports nothing.

export interface AllowedModel {
  // As the provider names it.
  id: string;
  // One line on when to use it, which agents are shown.
  use: string;
  // The folder in evals/ whose evaluation admitted it. None for the base.
  evaluation?: string;
}

// The model every other is evaluated against.
export const BASE = "openai/gpt-6-luna";

export const MODELS: readonly AllowedModel[] = [
  { id: "openai/gpt-6-luna", use: "fast and cheap, for most work" },
  {
    id: "openai/gpt-6.1-terra",
    use: "mid-tier, for everyday coding, writing and agentic work that needs more than luna; 10 times luna's price",
    evaluation: "2026-12-13T0544-0fa374",
  },
  {
    id: "openai/gpt-6.2-sol",
    use: "the most capable, for the hardest reasoning and design; 20 times luna's price",
    evaluation: "2026-12-13T0725-2b36ae",
  },
];

export function isAllowed(id: unknown): id is string {
  return typeof id === "string" && MODELS.some((m) => m.id === id);
}

// The allowed models' IDs, for an error that lists them.
export function allowedList(): string {
  return MODELS.map((m) => m.id).join(", ");
}
