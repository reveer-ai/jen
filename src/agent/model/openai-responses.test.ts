import { expect, test } from "vitest";
import { OpenAIResponsesModel } from "./openai-responses.ts";
import type { Item, ToolSpec } from "./port.ts";

interface Sent {
  url: string;
  headers: Headers;
  body: Record<string, unknown>;
}

// A fetch that records each request and answers with the given status and
// body, which a test writes as the provider's: the live checks call real
// providers.
function stubFetch(status: number, body: unknown) {
  const sent: Sent[] = [];
  const fetch = async (url: string | URL | Request, init?: RequestInit) => {
    sent.push({ url: String(url), headers: new Headers(init?.headers), body: JSON.parse(String(init?.body)) });
    return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
  };
  return { fetch: fetch as typeof globalThis.fetch, sent };
}

function response(output: unknown[]) {
  return { id: "resp_1", object: "response", created_at: 0, model: "m", status: "completed", output };
}

const outputMessage = (text: string) => ({
  type: "message",
  id: "msg_1",
  role: "assistant",
  status: "completed",
  content: [{ type: "output_text", text, annotations: [] }],
});

const lookup: ToolSpec = {
  name: "lookup",
  description: "Look up a key.",
  inputSchema: { type: "object", properties: { key: { type: "string" } }, required: ["key"] },
};

const exchange: Item[] = [
  { type: "message", role: "user", from: "owner", text: "what is a?" },
  { type: "tool_call", id: "c1", name: "lookup", input: { key: "a" } },
  { type: "tool_result", callId: "c1", output: "42" },
  { type: "message", role: "assistant", text: "a is 42" },
  { type: "message", role: "user", from: "a1b2c3d4e5f6", text: "thanks" },
];

test("defaults to OpenAI's endpoint, with the key and the model", async () => {
  const { fetch, sent } = stubFetch(200, response([outputMessage("hi")]));
  await new OpenAIResponsesModel({ model: "gpt-x", apiKey: "sk-test", fetch }).next(exchange, [], "");
  expect(sent[0]!.url).toBe("https://api.openai.com/v1/responses");
  expect(sent[0]!.headers.get("authorization")).toBe("Bearer sk-test");
  expect(sent[0]!.body.model).toBe("gpt-x");
});

test("sends every request to a configured base URL", async () => {
  const { fetch, sent } = stubFetch(200, response([outputMessage("hi")]));
  const baseURL = "https://openrouter.ai/api/v1";
  await new OpenAIResponsesModel({ model: "openai/gpt-x", apiKey: "sk-or", baseURL, fetch }).next(exchange, [], "");
  expect(sent[0]!.url).toBe("https://openrouter.ai/api/v1/responses");
});

test("the saved foreground job ID is for the view alone", async () => {
  const { fetch, sent } = stubFetch(200, response([outputMessage("hi")]));
  await new OpenAIResponsesModel({ model: "m", apiKey: "k", fetch }).next([
    { type: "tool_call", id: "c2", name: "run_command", input: { command: "pwd" } },
    { type: "tool_result", callId: "c2", output: "/home/agent", job: "job-1" },
  ], [], "");
  expect(sent[0]!.body.input).toEqual([
    { type: "function_call", call_id: "c2", name: "run_command", arguments: JSON.stringify({ command: "pwd" }) },
    { type: "function_call_output", call_id: "c2", output: "/home/agent" },
  ]);
});

test("sends the whole conversation with storage off and no stored references", async () => {
  const { fetch, sent } = stubFetch(200, response([outputMessage("hi")]));
  await new OpenAIResponsesModel({ model: "m", apiKey: "k", fetch }).next(exchange, [lookup], "");
  const body = sent[0]!.body;
  expect(body.store).toBe(false);
  expect(body).not.toHaveProperty("previous_response_id");
  expect(body).not.toHaveProperty("conversation");
  expect(body.input).toEqual([
    { role: "user", content: "From: owner\n\nwhat is a?" },
    { type: "function_call", call_id: "c1", name: "lookup", arguments: JSON.stringify({ key: "a" }) },
    { type: "function_call_output", call_id: "c1", output: "42" },
    { role: "assistant", content: "a is 42" },
    { role: "user", content: "From: a1b2c3d4e5f6\n\nthanks" },
  ]);
  for (const item of body.input as Record<string, unknown>[]) expect(item).not.toHaveProperty("id");
});

test("an assistant message an older store marked a note is sent as any, with nothing marking it", async () => {
  const { fetch, sent } = stubFetch(200, response([outputMessage("hi")]));
  const items: Item[] = [
    { type: "message", role: "user", from: "owner", text: "run the tests" },
    { type: "message", role: "assistant", text: "Running the tests.", note: true } as Item,
  ];
  await new OpenAIResponsesModel({ model: "m", apiKey: "k", fetch }).next(items, [], "");
  expect(sent[0]!.body.input).toEqual([
    { role: "user", content: "From: owner\n\nrun the tests" },
    { role: "assistant", content: "Running the tests." },
  ]);
});

test("an empty assistant message, which only marks a turn's end, isn't sent", async () => {
  const { fetch, sent } = stubFetch(200, response([outputMessage("hi")]));
  const items: Item[] = [
    { type: "message", role: "user", from: "", text: "thanks" },
    { type: "message", role: "assistant", text: "" },
    { type: "message", role: "user", from: "", text: "one more thing" },
  ];
  await new OpenAIResponsesModel({ model: "m", apiKey: "k", fetch }).next(items, [], "");
  expect(sent[0]!.body.input).toEqual([
    { role: "user", content: "thanks" },
    { role: "user", content: "one more thing" },
  ]);
});

test("offers each tool as a non-strict function tool", async () => {
  const { fetch, sent } = stubFetch(200, response([outputMessage("hi")]));
  await new OpenAIResponsesModel({ model: "m", apiKey: "k", fetch }).next(exchange, [lookup], "");
  expect(sent[0]!.body.tools).toEqual([
    { type: "function", name: "lookup", description: "Look up a key.", parameters: lookup.inputSchema, strict: false },
  ]);
});

test("maps output messages and function calls in order, and drops reasoning it can't return", async () => {
  const { fetch } = stubFetch(
    200,
    response([
      { type: "reasoning", id: "rs_1", summary: [] },
      {
        ...outputMessage("check"),
        content: [
          { type: "output_text", text: "check", annotations: [] },
          { type: "output_text", text: "ing", annotations: [] },
        ],
      },
      { type: "function_call", id: "fc_1", call_id: "c1", name: "lookup", arguments: '{"key":"a"}', status: "completed" },
    ]),
  );
  const items = await new OpenAIResponsesModel({ model: "m", apiKey: "k", fetch }).next(exchange, [lookup], "");
  expect(items).toEqual([
    { type: "message", role: "assistant", text: "checking" },
    { type: "tool_call", id: "c1", name: "lookup", input: { key: "a" } },
  ]);
});

test("keeps the model's reasoning with the item it led to, and returns it there", async () => {
  const { fetch, sent } = stubFetch(
    200,
    response([
      { type: "reasoning", id: "rs_1", summary: [], encrypted_content: "why-c1" },
      { type: "function_call", id: "fc_1", call_id: "c1", name: "lookup", arguments: '{"key":"a"}', status: "completed" },
      { type: "function_call", id: "fc_2", call_id: "c2", name: "lookup", arguments: '{"key":"b"}', status: "completed" },
      { type: "reasoning", id: "rs_2", summary: [], encrypted_content: "why-text" },
      outputMessage("checking"),
    ]),
  );
  const model = new OpenAIResponsesModel({ model: "m", apiKey: "k", fetch });
  const items = await model.next(exchange, [lookup], "");
  expect(items).toEqual([
    { type: "tool_call", id: "c1", name: "lookup", input: { key: "a" }, reasoning: ["why-c1"] },
    { type: "tool_call", id: "c2", name: "lookup", input: { key: "b" } },
    { type: "message", role: "assistant", text: "checking", reasoning: ["why-text"] },
  ]);
  await model.next([...items, { type: "message", role: "assistant", text: "", reasoning: ["unsent"] }], [lookup], "");
  expect(sent[1]!.body.include).toEqual(["reasoning.encrypted_content"]);
  expect(sent[1]!.body.input).toEqual([
    { type: "reasoning", encrypted_content: "why-c1", summary: [] },
    { type: "function_call", call_id: "c1", name: "lookup", arguments: '{"key":"a"}' },
    { type: "function_call", call_id: "c2", name: "lookup", arguments: '{"key":"b"}' },
    { type: "reasoning", encrypted_content: "why-text", summary: [] },
    { role: "assistant", content: "checking" },
  ]);
});

test("a call refused with reasoning is made again without it", async () => {
  const sent: Record<string, unknown>[] = [];
  const fetch = (async (_url: string | URL | Request, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body));
    sent.push(body);
    const refused = "include" in body;
    const answer = refused ? { error: { code: "invalid_encrypted_content", message: "The encrypted content could not be verified." } } : response([outputMessage("hi")]);
    return new Response(JSON.stringify(answer), { status: refused ? 400 : 200, headers: { "content-type": "application/json" } });
  }) as typeof globalThis.fetch;
  const items: Item[] = [{ type: "message", role: "user", from: "", text: "hi" }, { type: "message", role: "assistant", text: "checking", reasoning: ["another account's"] }];
  expect(await new OpenAIResponsesModel({ model: "m", apiKey: "k", fetch }).next(items, [], "")).toEqual([{ type: "message", role: "assistant", text: "hi" }]);
  expect(sent).toHaveLength(2);
  expect(sent[1]!.input).toEqual([{ role: "user", content: "hi" }, { role: "assistant", content: "checking" }]);
});

test("keeps a refusal's explanation as the assistant's text", async () => {
  const { fetch } = stubFetch(
    200,
    response([{ ...outputMessage(""), content: [{ type: "refusal", refusal: "I can't help with that." }] }]),
  );
  const items = await new OpenAIResponsesModel({ model: "m", apiKey: "k", fetch }).next(exchange, [], "");
  expect(items).toEqual([{ type: "message", role: "assistant", text: "I can't help with that." }]);
});

test("fails on an output type it doesn't map, naming the type", async () => {
  const { fetch } = stubFetch(200, response([{ type: "web_search_call", id: "ws_1", status: "completed" }]));
  await expect(new OpenAIResponsesModel({ model: "m", apiKey: "k", fetch }).next(exchange, [], "")).rejects.toThrow(
    /web_search_call/,
  );
});

test("fails on arguments that aren't valid JSON, naming the tool", async () => {
  const { fetch } = stubFetch(
    200,
    response([{ type: "function_call", id: "fc_1", call_id: "c1", name: "lookup", arguments: "{key:", status: "completed" }]),
  );
  await expect(new OpenAIResponsesModel({ model: "m", apiKey: "k", fetch }).next(exchange, [lookup], "")).rejects.toThrow(
    /lookup/,
  );
});

test("wraps provider failures in a plain Error with the provider's message and error as cause", async () => {
  const { fetch } = stubFetch(401, { error: { message: "Incorrect API key provided", type: "invalid_request_error" } });
  const error = await new OpenAIResponsesModel({ model: "m", apiKey: "bad", fetch }).next(exchange, [], "").catch((e) => e);
  expect(error.constructor).toBe(Error);
  expect(error.message).toMatch(/Incorrect API key provided/);
  expect(error.cause).toBeInstanceOf(Error);
  expect(error.cause.constructor.name).toBe("AuthenticationError");
});

test("fails when the provider reports a failed generation in a successful response", async () => {
  const providerError = { code: "server_error", message: "Generation failed" };
  const { fetch } = stubFetch(200, { ...response([]), status: "failed", error: providerError });
  const error = await new OpenAIResponsesModel({ model: "m", apiKey: "k", fetch }).next(exchange, [], "").catch((e) => e);
  expect(error.constructor).toBe(Error);
  expect(error.message).toMatch(/Generation failed/);
  expect(error.cause).toEqual(providerError);
});

test("a received message is sent as a user message naming its sender", async () => {
  const { fetch, sent } = stubFetch(200, response([outputMessage("hello")]));
  await new OpenAIResponsesModel({ model: "m", apiKey: "k", fetch }).next(
    [{ type: "message", role: "user", from: "a1b2c3d4e5f6", text: "hi" }],
    [],
    "",
  );
  expect(sent[0]!.body.input).toEqual([{ role: "user", content: "From: a1b2c3d4e5f6\n\nhi" }]);
});

test("a received message from a named sender names both", async () => {
  const { fetch, sent } = stubFetch(200, response([outputMessage("hello")]));
  await new OpenAIResponsesModel({ model: "m", apiKey: "k", fetch }).next([{ type: "message", role: "user", from: "a1b2c3d4e5f6", fromName: "Writer", text: "  hi\n" }], [], "");
  expect(sent[0]!.body.input).toEqual([{ role: "user", content: "From: a1b2c3d4e5f6 (Writer)\n\n  hi\n" }]);
});

test("a received message with an empty sender and a name is sent as its text alone", async () => {
  const { fetch, sent } = stubFetch(200, response([outputMessage("hello")]));
  await new OpenAIResponsesModel({ model: "m", apiKey: "k", fetch }).next([{ type: "message", role: "user", from: "", fromName: "home", text: "hi" }], [], "");
  expect(sent[0]!.body.input).toEqual([{ role: "user", content: "hi" }]);
});

test("a received message with an empty sender is sent as its text alone", async () => {
  const { fetch, sent } = stubFetch(200, response([outputMessage("hello")]));
  await new OpenAIResponsesModel({ model: "m", apiKey: "k", fetch }).next([{ type: "message", role: "user", from: "", text: "hi" }], [], "");
  expect(sent[0]!.body.input).toEqual([{ role: "user", content: "hi" }]);
});

test("sends the system instructions as the request's instructions", async () => {
  const { fetch, sent } = stubFetch(200, response([outputMessage("hi")]));
  await new OpenAIResponsesModel({ model: "m", apiKey: "k", fetch }).next(exchange, [], "You are agent a1.");
  expect(sent[0]!.body.instructions).toBe("You are agent a1.");
});

test("a cancelled call aborts its request and fails with a cancellation error", async () => {
  let aborted = false;
  let started!: () => void;
  const waiting = new Promise<void>((resolve) => (started = resolve));
  // A provider that never answers, until its request is aborted.
  const fetch = ((_url: string | URL | Request, init?: RequestInit) =>
    new Promise<Response>((_resolve, reject) => {
      started();
      init?.signal?.addEventListener("abort", () => {
        aborted = true;
        reject(init.signal!.reason);
      });
    })) as typeof globalThis.fetch;
  const abort = new AbortController();
  const call = new OpenAIResponsesModel({ model: "m", apiKey: "k", fetch }).next(exchange, [], "", abort.signal);
  await waiting;
  abort.abort();
  await expect(call).rejects.toMatchObject({ name: "AbortError" });
  expect(aborted).toBe(true);
});
