// The model port: what jen needs from any model, in jen's own terms.
// No SDK type crosses it, and everything in it is plain JSON data.

export type Json = null | boolean | number | string | Json[] | { [key: string]: Json };

// A user message is one the agent received, and from is its sender: an agent's
// ID, one of the agent's job IDs, "owner" or "runtime", or empty for the
// agent's parent as its model sees it. fromName is the sending agent's name,
// when it has one. An assistant message is the agent's
// own. A store saved before 2026-12-03 may mark one a note, which every
// reader now treats as any assistant message. reasoning is what the model
// thought before an item of its own, in a form only the model can read: jen
// saves it and gives it back, so the model remembers why it did what it did,
// and shows it to no one.
export type Item =
  | { type: "message"; role: "user"; from: string; fromName?: string; text: string }
  | { type: "message"; role: "assistant"; text: string; reasoning?: string[] }
  | { type: "tool_call"; id: string; name: string; input: Json; reasoning?: string[] }
  // When a foreground command finishes, the result is its job's message.
  // Older stores kept only the call ID and output.
  | { type: "tool_result"; callId: string; output: string; job?: string };

export interface ToolSpec {
  name: string;
  description: string;
  inputSchema: Json;
}

export interface Model {
  // Takes the whole conversation, the tools and the system instructions, and
  // returns only the model's new items. Once signal fires, it fails promptly
  // with the signal's reason and returns nothing.
  next(items: readonly Item[], tools: readonly ToolSpec[], instructions: string, signal?: AbortSignal): Promise<Item[]>;
}
