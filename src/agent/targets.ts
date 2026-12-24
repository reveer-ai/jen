import type { Item } from "./model/port.ts";

export function addressField(tool: string): "to" | "id" | undefined {
  if (tool === "message_sub_agent") return "to";
  if (["start_agent", "stop_agent", "delete_agent", "view_sub_agent"].includes(tool)) return "id";
}

export function target(item: Item): string | undefined {
  if (item.type !== "tool_call") return;
  const { input } = item;
  if (!input || typeof input !== "object" || Array.isArray(input)) return;
  const field = addressField(item.name);
  if (field && typeof input[field] === "string") return input[field];
}

// A view can't start or stop its target, so it doesn't affect the loop's
// check of who still owes a reply.
export function subAgentTarget(item: Item): string | undefined {
  return item.type === "tool_call" && item.name === "view_sub_agent" ? undefined : target(item);
}
