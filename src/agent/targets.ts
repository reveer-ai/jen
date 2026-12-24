import type { Item, Json } from "./model/port.ts";

function target(item: Item): string | undefined {
  if (item.type !== "tool_call") return;
  const { input } = item;
  if (!input || typeof input !== "object" || Array.isArray(input)) return;
  if (item.name === "message_sub_agent" && typeof input.to === "string") return input.to;
  if (["start_agent", "stop_agent", "delete_agent", "view_sub_agent"].includes(item.name) && typeof input.id === "string") return input.id;
}

// A view can't start or stop its target, so it doesn't affect the loop's
// check of who still owes a reply.
export function subAgentTarget(item: Item): string | undefined {
  return item.type === "tool_call" && item.name === "view_sub_agent" ? undefined : target(item);
}

// Save the name beside the call while the conversation that gave the model
// the ID is in hand. A later view may have only this page, and the sub-agent
// may have been deleted by then.
export function nameTargets(items: readonly Item[], response: Item[]): Item[] {
  if (!response.some(target)) return response;
  const names = new Map<string, string>();
  const calls = new Set<string>();
  for (const item of items) {
    if (item.type === "message" && item.role === "user" && item.fromName) names.set(item.from, item.fromName);
    if (item.type === "tool_call" && ["spawn_agent", "list_agents", "start_agent", "stop_agent"].includes(item.name)) calls.add(item.id);
    if (item.type !== "tool_result" || !calls.delete(item.callId)) continue;
    let result: Json;
    try {
      result = JSON.parse(item.output);
    } catch {
      // An error or interrupted call gave the model no agent record.
      continue;
    }
    for (const agent of Array.isArray(result) ? result : [result]) {
      if (agent && typeof agent === "object" && !Array.isArray(agent) && typeof agent.id === "string" && typeof agent.name === "string") names.set(agent.id, agent.name);
    }
  }
  return response.map((item) => {
    const id = target(item);
    const targetName = id && names.get(id);
    return targetName ? { ...item, targetName } : item;
  });
}
