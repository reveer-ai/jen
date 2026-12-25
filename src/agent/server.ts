// The agent's protocol over HTTP. POST /messages saves a message to the inbox
// and answers 202. GET /events streams the conversation's saved items as
// Server-Sent Events, resuming after Last-Event-ID, along with an error event
// for each failed model call and each notice, marked {"gaveUp": true} when
// it's a root's that it stopped trying, and a synced event, {"seq": <n>,
// "working": <bool>}, each time it has sent every item saved so far: when it
// opens, after each later step, and when whether the agent is working
// changes. n is the position of the last item sent, or 0, and working is
// whether the agent is in a turn or has work it started outstanding. While it
// is, the event also says "workingFor": the milliseconds since the agent last
// started working, so a watcher can show how long without the agent's clock
// and its own agreeing. GET /conversation answers a
// page of the saved items, read backwards from before or from the end, each
// with its position. GET /page serves jen's fixed page, which runs
// the agent's UI in a sandboxed frame (see ui/page.html), and GET /ui the
// latest UI the agent published, or the textbox, version 0, before it has
// published any. POST /check, which only the runtime sends, has the agent check
// now on the sub-agents that owe it a reply. Every request needs the agent's bearer token, and a message
// needs its sender in Jen-From, which only the runtime sets. A message may say
// {"working": true}: its sender, a sub-agent, still has work outstanding.

import { createHash, timingSafeEqual } from "node:crypto";
import http from "node:http";
import type { Agent } from "./loop.ts";
import type { Item } from "./model/port.ts";
import type { Store } from "./store.ts";
import { PAGE, TEXTBOX } from "./ui.ts";

const KEEPALIVE_MS = 15_000;
// How many items a stream reads from the store at a time.
const BATCH = 100;
// How many items a page of the conversation holds unless asked, and at most.
export const PAGE_SIZE = 50;
export const MAX_PAGE = 200;
// The most a message body may hold. A child can message its parent, so no
// agent may make another buffer an arbitrary upload.
export const MAX_MESSAGE = 1024 * 1024;
// How long a reader waits for another read before it ends.
export const READER_IDLE_MS = 10 * 60_000;
// The page's policy. A srcdoc frame inherits it, so it allows whatever the
// frame needs but network access, which only the page has (connect-src
// 'self'). frame-ancestors 'none' stops another site framing the page.
export const PAGE_POLICY =
  "default-src 'none'; script-src 'unsafe-inline' data:; style-src 'unsafe-inline' data:; img-src data: blob:; font-src data:; " +
  "media-src data: blob:; connect-src 'self'; frame-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'";

// An error event's data.
type Problem = { message: string; gaveUp?: true };

export function createServer({ store, agent, token }: { store: Store; agent: Agent; token: string }): http.Server {
  const expected = digest(`Bearer ${token}`);
  // Each open stream, with the position of the last item it was sent, the
  // error events waiting until it has every item saved before them, and the
  // position its last synced event named, if it has been sent one.
  const streams = new Map<http.ServerResponse, { seq: number; errors: Problem[]; synced?: number; working?: boolean }>();

  // When the agent last started working, while it is. Each change in whether
  // it's working comes with one of the agent's events, so it's checked on each
  // of them, whether or not a stream is open, and as a stream reads it. An
  // agent already working as its process starts counts from then.
  let since: number | undefined;
  const track = () => {
    const working = agent.working;
    since = working ? (since ?? Date.now()) : undefined;
    return working;
  };
  track();
  for (const event of ["saved", "failure", "notice", "gaveUp"]) agent.on(event, track);

  // Sends a stream the items saved since its last one, then its waiting error
  // events, then, once it has every item saved so far and has been sent any
  // since its last synced, a synced event naming the last. Called when a
  // stream opens, after each save, after each error, and when a slow reader's
  // socket drains; the store is synchronous, so no step can be saved partway
  // through, and a synced never comes between one step's items. A stream
  // whose buffer is full gets nothing more until it drains, so a reader that
  // stops reading holds at most one event beyond the socket's buffer.
  function deliver(res: http.ServerResponse) {
    const stream = streams.get(res)!;
    let caughtUp = false;
    while (!res.writableNeedDrain) {
      const page = store.after(stream.seq, BATCH);
      if (page.length === 0) {
        caughtUp = true;
        break;
      }
      for (const { seq, item } of page) {
        stream.seq = seq;
        if (!res.write(`id: ${seq}\nevent: item\ndata: ${JSON.stringify(shown(item))}\n\n`)) return;
      }
    }
    while (!res.writableNeedDrain && stream.errors.length > 0) {
      res.write(`event: error\ndata: ${JSON.stringify(stream.errors.shift())}\n\n`);
    }
    const working = track();
    if (caughtUp && !res.writableNeedDrain && (stream.synced !== stream.seq || stream.working !== working)) {
      stream.synced = stream.seq;
      stream.working = working;
      const data = working ? { seq: stream.seq, working, workingFor: Date.now() - since! } : { seq: stream.seq, working };
      res.write(`event: synced\ndata: ${JSON.stringify(data)}\n\n`);
    }
  }

  const deliverAll = () => {
    for (const res of streams.keys()) deliver(res);
  };
  const sendError = (problem: Problem) => {
    for (const [res, stream] of streams) {
      stream.errors.push(problem);
      deliver(res);
    }
  };
  agent.on("saved", deliverAll);
  agent.on("failure", (message: string) => sendError({ message }));
  agent.on("notice", (message: string) => sendError({ message }));
  agent.on("gaveUp", (message: string) => sendError({ message, gaveUp: true }));

  async function messages(req: http.IncomingMessage, res: http.ServerResponse) {
    const body = await readBody(req);
    if (body === undefined) {
      // Closing the connection leaves the rest of the upload unread.
      res.setHeader("Connection", "close");
      return json(res, 413, { error: `the body is larger than ${MAX_MESSAGE} bytes` });
    }
    const from = req.headers["jen-from"];
    if (typeof from !== "string" || from === "") return json(res, 400, { error: "Jen-From must name the sender" });
    let parsed: { text?: unknown; working?: unknown };
    try {
      parsed = JSON.parse(body) ?? {};
    } catch {
      return json(res, 400, { error: "the body is not JSON" });
    }
    // Any other field, such as an old urgent, is ignored.
    const { text, working } = parsed;
    // Empty text is an empty reply.
    if (typeof text !== "string") return json(res, 400, { error: "text must be a string" });
    // A sub-agent's reply says whether it's still working.
    if (working !== undefined && typeof working !== "boolean") return json(res, 400, { error: "working must be true or false" });

    // The runtime sets the sender's name, percent-encoded, when the sender is
    // an agent with one. One that doesn't decode is left out.
    let fromName: string | undefined;
    const encoded = req.headers["jen-from-name"];
    if (typeof encoded === "string" && encoded !== "") {
      try {
        fromName = decodeURIComponent(encoded);
      } catch {
        fromName = undefined;
      }
    }
    agent.accept({ from, ...(fromName === undefined ? {} : { fromName }), text, ...(working ? { working } : {}) });
    res.writeHead(202).end();
  }

  function events(req: http.IncomingMessage, res: http.ServerResponse) {
    const lastEventId = Number(req.headers["last-event-id"]);
    res.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-cache" });
    // An empty conversation writes nothing yet, so send the headers now.
    res.flushHeaders();
    // A root agent that gave up shows its notice to every watcher, after the
    // saved items.
    const seq = Number.isSafeInteger(lastEventId) && lastEventId > 0 ? lastEventId : 0;
    const { notice } = agent;
    streams.set(res, { seq, errors: notice === undefined ? [] : [agent.gaveUp ? { message: notice, gaveUp: true } : { message: notice }] });
    res.on("drain", () => deliver(res));
    deliver(res);
    // A stream waiting to drain is still alive, and has data queued anyway.
    const keepalive = setInterval(() => res.writableNeedDrain || res.write(": keepalive\n\n"), KEEPALIVE_MS);
    res.on("close", () => {
      clearInterval(keepalive);
      streams.delete(res);
    });
  }

  async function route(req: http.IncomingMessage, res: http.ServerResponse) {
    if (!authorized(req, res, expected)) return;
    const path = pathOf(req);
    if (req.method === "POST" && path === "/messages") return messages(req, res);
    if (req.method === "GET" && path === "/events") return events(req, res);
    if (req.method === "GET" && path === "/conversation") return conversation(store, req, res);
    // The runtime's nudge: a sub-agent stopped or was deleted, so check now.
    if (req.method === "POST" && path === "/check") {
      agent.check();
      return void res.writeHead(202).end();
    }
    if (req.method === "GET" && path === "/page") {
      return void res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Content-Security-Policy": PAGE_POLICY, "Cache-Control": "no-store" }).end(PAGE);
    }
    // JSON, so no route renders the document at the runtime's origin.
    if (req.method === "GET" && path === "/ui") return json(res, 200, store.latestUi() ?? { version: 0, document: TEXTBOX });
    json(res, 404, { error: `no route for ${req.method} ${path}` });
  }

  return serve(route);
}

// The server of a stopped agent's reader: GET /conversation alone, with the
// same token. Nothing here runs the loop or changes the store.
// A reader that has served nothing for idleMs calls onIdle, which by default
// ends its process, so a reader lasts only as long as someone reads.
export function createReaderServer({
  store,
  token,
  idleMs = READER_IDLE_MS,
  onIdle = () => process.exit(0),
}: {
  store: Store;
  token: string;
  idleMs?: number;
  onIdle?: () => void;
}): http.Server {
  const expected = digest(`Bearer ${token}`);
  let idle: NodeJS.Timeout | undefined;
  const rest = () => {
    clearTimeout(idle);
    idle = setTimeout(onIdle, idleMs);
  };
  const server = serve(async (req, res) => {
    rest();
    if (!authorized(req, res, expected)) return;
    const path = pathOf(req);
    if (req.method === "GET" && path === "/conversation") return conversation(store, req, res);
    json(res, 404, { error: `no route for ${req.method} ${path} while the agent is stopped` });
  });
  server.on("listening", rest).on("close", () => clearTimeout(idle));
  return server;
}

// A request that fails unexpectedly ends with that request, never the agent.
function serve(route: (req: http.IncomingMessage, res: http.ServerResponse) => Promise<void>): http.Server {
  return http.createServer((req, res) => {
    route(req, res).catch((error) => {
      if (res.headersSent) return void res.destroy();
      json(res, 500, { error: error instanceof Error ? error.message : String(error) });
    });
  });
}

// Whether the request carries the token, answering 401 if it doesn't.
function authorized(req: http.IncomingMessage, res: http.ServerResponse, expected: Buffer): boolean {
  if (timingSafeEqual(digest(req.headers.authorization ?? ""), expected)) return true;
  res.setHeader("WWW-Authenticate", "Bearer");
  json(res, 401, { error: "a valid bearer token is required" });
  return false;
}

// The request target up to its query. Parsing it as a URL would read a target
// such as "//" as a host, and throw.
const pathOf = (req: http.IncomingMessage) => (req.url ?? "/").split("?")[0];

// A page of the conversation, read backwards: the items before position
// before, or the latest, at most limit of them, oldest first.
function conversation(store: Store, req: http.IncomingMessage, res: http.ServerResponse) {
  const query = new URLSearchParams((req.url ?? "").split("?")[1] ?? "");
  const number = (name: string, max: number) => {
    const value = query.get(name);
    if (value === null) return undefined;
    const n = /^\d+$/.test(value) ? Number(value) : NaN;
    return Number.isSafeInteger(n) && n >= 1 && n <= max ? n : null;
  };
  const before = number("before", Number.MAX_SAFE_INTEGER);
  const limit = number("limit", MAX_PAGE);
  if (before === null) return json(res, 400, { error: "before must be a whole number from 1" });
  if (limit === null) return json(res, 400, { error: `limit must be a whole number from 1 to ${MAX_PAGE}` });
  json(res, 200, { items: store.before(before, limit ?? PAGE_SIZE).map(({ seq, item }) => ({ seq, item: shown(item) })) });
}

// An item as a reader sees it: without the model's reasoning, which only the
// model can read.
function shown(item: Item): Item {
  if (!("reasoning" in item)) return item;
  const { reasoning: _reasoning, ...rest } = item;
  return rest;
}

// Hashing both sides gives them equal lengths for timingSafeEqual.
function digest(value: string): Buffer {
  return createHash("sha256").update(value).digest();
}

// The body, or undefined once it would pass MAX_MESSAGE: a declared length is
// refused unread, and a chunked one stops being read where it crosses.
function readBody(req: http.IncomingMessage): Promise<string | undefined> {
  if (Number(req.headers["content-length"] ?? 0) > MAX_MESSAGE) return Promise.resolve(undefined);
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    const done = (body: string | undefined) => {
      req.off("data", data).off("end", end).off("error", reject);
      resolve(body);
    };
    const data = (chunk: Buffer) => {
      size += chunk.length;
      if (size <= MAX_MESSAGE) return void chunks.push(chunk);
      req.pause();
      done(undefined);
    };
    const end = () => done(Buffer.concat(chunks).toString("utf8"));
    req.on("data", data).on("end", end).on("error", reject);
  });
}

function json(res: http.ServerResponse, status: number, body: object) {
  res.writeHead(status, { "Content-Type": "application/json" }).end(JSON.stringify(body));
}
