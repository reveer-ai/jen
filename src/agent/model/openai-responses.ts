// The OpenAI Responses adapter: the only module that imports the openai SDK.
// It reaches OpenAI, or a compatible endpoint such as OpenRouter by base URL.

import OpenAI from "openai";
import type {
  Response as OpenAIResponse,
  ResponseInputItem,
  ResponseOutputItem,
  Tool as FunctionTool,
} from "openai/resources/responses/responses";
import type { Item, Json, Model, ToolSpec } from "./port.ts";

export interface OpenAIResponsesOptions {
  model: string;
  apiKey: string;
  baseURL?: string;
  // Replaces the SDK's fetch. Tests use it to stub the network.
  fetch?: typeof globalThis.fetch;
}

export class OpenAIResponsesModel implements Model {
  readonly #model: string;
  readonly #client: OpenAI;

  constructor({ model, apiKey, baseURL, fetch }: OpenAIResponsesOptions) {
    this.#model = model;
    this.#client = new OpenAI({ apiKey, baseURL, fetch });
  }

  async next(items: readonly Item[], tools: readonly ToolSpec[], instructions: string, signal?: AbortSignal): Promise<Item[]> {
    // Nothing is stored with the provider, so the model's reasoning comes back
    // encrypted, for later calls to return.
    const send = (reasoning: boolean) =>
      this.#client.responses.create(
        {
          model: this.#model,
          instructions,
          input: items.flatMap((item) => toInput(item, reasoning)),
          tools: tools.map(toFunctionTool),
          store: false,
          ...(reasoning ? { include: ["reasoning.encrypted_content" as const] } : {}),
        },
        { signal },
      );
    let response: OpenAIResponse;
    try {
      response = await send(true).catch((error) => {
        // Only the account that got it can return reasoning, and not every
        // model has any, so a refused call is made again without it.
        if (error instanceof OpenAI.BadRequestError) return send(false);
        throw error;
      });
    } catch (error) {
      // A cancelled call fails with the signal's reason, as the port requires.
      signal?.throwIfAborted();
      throw new Error(error instanceof Error ? error.message : String(error), { cause: error });
    }
    // A generation can fail inside a successful HTTP response.
    if (response.status === "failed" || response.error) {
      const message = response.error?.message ?? "generation failed";
      throw new Error(`OpenAIResponsesModel: ${message}`, { cause: response.error });
    }
    return fromOutputs(response.output);
  }
}

// An item, after the reasoning that led to it. Reasoning is refused without
// the item that followed it, so one that isn't sent takes its reasoning along.
function toInput(item: Item, reasoning: boolean): ResponseInputItem[] {
  const own = toOwnInput(item);
  if (!reasoning || own.length === 0 || !("reasoning" in item)) return own;
  // The SDK's type requires an ID, which only a stored item has.
  const before = (item.reasoning ?? []).map((encrypted_content) => ({ type: "reasoning", encrypted_content, summary: [] }) as unknown as ResponseInputItem);
  return [...before, ...own];
}

function toOwnInput(item: Item): ResponseInputItem[] {
  switch (item.type) {
    case "message":
      // A received message names its sender in a header line, with the
      // sender's name when it has one, unless it has no sender. An empty
      // assistant message only marks where a turn ended.
      if (item.role === "user") {
        if (item.from === "") return [{ role: "user", content: item.text }];
        const sender = item.fromName === undefined ? item.from : `${item.from} (${item.fromName})`;
        return [{ role: "user", content: `From: ${sender}\n\n${item.text}` }];
      }
      return item.text === "" ? [] : [{ role: "assistant", content: item.text }];
    case "tool_call":
      return [{ type: "function_call", call_id: item.id, name: item.name, arguments: JSON.stringify(item.input) }];
    case "tool_result":
      return [{ type: "function_call_output", call_id: item.callId, output: item.output }];
  }
}

function toFunctionTool(tool: ToolSpec): FunctionTool {
  return {
    type: "function",
    name: tool.name,
    description: tool.description,
    parameters: tool.inputSchema as Record<string, Json>,
    strict: false,
  };
}

// Each item, with the reasoning that came before it.
function fromOutputs(output: readonly ResponseOutputItem[]): Item[] {
  let reasoning: string[] = [];
  return output.flatMap((out) => {
    if (out.type === "reasoning") {
      if (out.encrypted_content) reasoning.push(out.encrypted_content);
      return [];
    }
    const items = fromOutput(out);
    if (reasoning.length === 0) return items;
    const kept = { reasoning };
    reasoning = [];
    return items.map((item) => ({ ...item, ...kept }));
  });
}

function fromOutput(item: ResponseOutputItem): Item[] {
  switch (item.type) {
    case "message": {
      // A refusal's explanation is the reply, so it's kept as text.
      const text = item.content.map((part) => (part.type === "output_text" ? part.text : part.refusal)).join("");
      return [{ type: "message", role: "assistant", text }];
    }
    case "function_call": {
      let input: Json;
      try {
        input = JSON.parse(item.arguments);
      } catch (error) {
        throw new Error(`OpenAIResponsesModel: tool call "${item.name}" has arguments that aren't valid JSON`, { cause: error });
      }
      return [{ type: "tool_call", id: item.call_id, name: item.name, input }];
    }
    default:
      throw new Error(`OpenAIResponsesModel: unmapped output item type "${item.type}"`);
  }
}
