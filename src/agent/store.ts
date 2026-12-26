import { DatabaseSync } from "node:sqlite";
import type { Item } from "./model/port.ts";

// A message accepted into the inbox and not yet delivered. working is set
// on a sub-agent's reply when it still has work to do, so its sender stays
// outstanding: something it started, or a message it hadn't read.
export interface Inbound {
  from: string;
  // The sending agent's name, when it has one.
  fromName?: string;
  text: string;
  working?: true;
}

// An empty final reply already cleared its debt on arrival. Applying it
// again at delivery could clear work sent to the same sub-agent since then.
export const endsDebtOnDelivery = (message: Inbound) => message.text !== "" && !message.working;

// An entry in the outbox: a reply waiting to be posted to the parent, with
// working set when the agent still had work outstanding as it replied.
export interface Outgoing {
  seq: number;
  text: string;
  working?: true;
}

// Something the agent waits on: a sub-agent that owes it a reply, or a job,
// whose label is its command, cut to JOB_LABEL characters. A job run in the
// foreground has call, the ID of the run_command call its result answers.
export interface Owed {
  id: string;
  label?: string;
  call?: string;
}

// A published UI: its version, from 1, and its document as published.
export interface Ui {
  version: number;
  document: string;
}

// The most of a job's command the store keeps as its label.
export const JOB_LABEL = 80;

// Whether an owed row is a job's. Job IDs can't collide with agent IDs, which
// are 12 hex characters, or with "owner" and "runtime".
export const isJob = (owed: Owed) => owed.label !== undefined;

// The conversation, kept in SQLite as one JSON row per item, beside the inbox
// of messages waiting to join it, the outbox of replies waiting to reach the
// parent, what the agent waits on (the sub-agents that owe it a reply and its
// jobs), and the latest UI the agent published.
export interface Store {
  load(): Item[];
  // Returns the items saved after position seq, in order, each with its
  // position, and at most limit of them when it's given. Positions only grow
  // and never change, so after(0) is everything.
  after(seq: number, limit?: number): { seq: number; item: Item }[];
  // Returns the last limit items saved before position seq, or before the
  // end when seq is undefined, oldest first, each with its position.
  before(seq: number | undefined, limit: number): { seq: number; item: Item }[];
  // Saves one step's items, such as a model response or a tool result, whole
  // or not at all.
  save(items: readonly Item[]): void;
  // Saves a response with no tool calls, which ends the turn, in one
  // transaction with what ending a turn changes: reply goes into the outbox,
  // unless it's empty, no reply was owed and the parent doesn't think the
  // agent is still working. It's marked working while anything is outstanding
  // or a message waits unread, so a parent whose message crossed the reply
  // still waits for its answer. The owed reply is cleared, and empty messages
  // are dropped. A root has no outbox and gives no reply.
  endTurn(items: readonly Item[], reply?: string): void;
  // Saves a message to the inbox, and with it wake, the ID of the hold it
  // ends. A message marked working never clears its sender's row. Otherwise
  // an empty message clears it at once, since it may never be delivered, and
  // any other clears it when it's delivered, so what the model hasn't seen
  // stays outstanding. A discarded message, always empty,
  // clears the row and saves the wake ID, but isn't saved itself.
  accept(message: Inbound, wake?: string, discard?: boolean): void;
  // The inbox, in arrival order.
  inbox(): Inbound[];
  // When the inbox holds a non-empty message, moves every inbox message into
  // the conversation, in arrival order, then the message from "runtime" that
  // status renders from what's still outstanding and the messages delivered,
  // unless it's empty, all in one transaction. Returns how many items it
  // saved. Otherwise empty messages stay until a wait shows them or they're
  // dropped. A message from parent records a reply owed, in the same
  // transaction.
  deliver(parent: string | undefined, status: (owed: Owed[], messages: Inbound[]) => string): number;
  // Answers the wait call callId, then delivers every inbox message, empty
  // ones too, in arrival order, then the message from "runtime" that status
  // renders, unless it's empty, all in one transaction. The
  // call's result is rendered from the messages and what's outstanding after
  // them. A message from parent records a reply owed, in the same transaction.
  answerWait(
    callId: string,
    parent: string | undefined,
    render: (messages: Inbound[], owed: Owed[]) => string,
    status: (owed: Owed[], messages: Inbound[]) => string,
  ): void;
  // Removes every empty message from the inbox. When nothing is outstanding
  // any more and the parent was told this agent is working, also queues an
  // empty reply that says it no longer is, and returns true.
  dropEmpty(): boolean;
  // Whether a non-empty message from the parent was delivered since the last
  // turn that ended in an answer.
  replyOwed(): boolean;
  // Puts text in the outbox, as it is, as a reply from an agent that has
  // stopped working: marked working while a job or sub-agent it started is
  // outstanding, since that one's message can start it again.
  queue(text: string): void;
  // The outbox, in the order saved.
  outbox(): Outgoing[];
  // Deletes an outbox entry once the parent has it, or can never have it.
  sent(seq: number): void;
  // Records, before a message is sent to id, that it will owe a reply, so one
  // that comes back fast can't land before its debt. The debt is unsent until
  // sentTo, unless id already owed one. A reply from id that waits in the inbox
  // came before this message, so it's marked working and doesn't end this debt.
  owe(id: string): void;
  // Records that the message to id arrived.
  sentTo(id: string): void;
  // Clears the unsent debts: a message that never arrived is owed no reply.
  // One that did arrive after all is answered as any is: late, not lost.
  clearUnsent(): void;
  // Records a new job running command, numbered from 1 for this agent and
  // never reused, as outstanding, and returns its ID, job-<n>.
  startJob(command: string): string;
  // Records that the result of job answers the run_command call callId.
  hold(job: string, callId: string): void;
  // Saves the result of a held job's call from the job's message in the
  // inbox, and clears the job, in one transaction.
  answerCall(job: string): void;
  // Saves output as the result of a held job's call, and leaves the job
  // outstanding, now in the background, in one transaction.
  release(job: string, output: string): void;
  // Clears a sub-agent's reply debt. Has no effect on a job.
  clear(id: string): void;
  // Clears a job that was stopped, saving output as the result of the call it
  // holds, if any, in one transaction.
  stop(job: string, output: string): void;
  // What's outstanding, in the order it came to be.
  owed(): Owed[];
  // Whether a message was saved with this wake ID.
  woken(wake: string): boolean;
  // Saves document as the next UI version, counting from 1, in one
  // transaction, and returns its number. Only the latest is kept.
  publish(document: string): number;
  // The latest published UI, or undefined when none has been published.
  latestUi(): Ui | undefined;
  close(): void;
}

// Opens the store at path, creating the file and its tables when they don't
// exist, and bringing a store made by an earlier jen up to date.
export function openStore(path: string): Store {
  const db = new DatabaseSync(path);
  db.exec(`
    CREATE TABLE IF NOT EXISTS items (seq INTEGER PRIMARY KEY, item TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS inbox (seq INTEGER PRIMARY KEY, sender TEXT NOT NULL, text TEXT NOT NULL, working INTEGER NOT NULL DEFAULT 0, sender_name TEXT);
    CREATE TABLE IF NOT EXISTS wakes (id TEXT PRIMARY KEY);
    CREATE TABLE IF NOT EXISTS outbox (seq INTEGER PRIMARY KEY, text TEXT NOT NULL, working INTEGER NOT NULL DEFAULT 0);
    CREATE TABLE IF NOT EXISTS reported_working (one INTEGER PRIMARY KEY CHECK (one = 1));
    CREATE TABLE IF NOT EXISTS owed (seq INTEGER PRIMARY KEY, id TEXT NOT NULL UNIQUE, label TEXT);
    CREATE TABLE IF NOT EXISTS jobs (one INTEGER PRIMARY KEY CHECK (one = 1), last INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS reply_owed (one INTEGER PRIMARY KEY CHECK (one = 1));
    CREATE TABLE IF NOT EXISTS ui (one INTEGER PRIMARY KEY CHECK (one = 1), version INTEGER NOT NULL, document TEXT NOT NULL);
  `);
  // Urgent messages are gone, and owed rows gained a label for jobs.
  const columns = (table: string) => db.prepare(`PRAGMA table_info(${table})`).all().map((row) => row.name as string);
  if (columns("inbox").includes("urgent")) db.exec("ALTER TABLE inbox DROP COLUMN urgent");
  // Replies gained whether their sender is still working.
  if (!columns("inbox").includes("working")) db.exec("ALTER TABLE inbox ADD COLUMN working INTEGER NOT NULL DEFAULT 0");
  if (!columns("inbox").includes("sender_name")) db.exec("ALTER TABLE inbox ADD COLUMN sender_name TEXT");
  if (!columns("outbox").includes("working")) db.exec("ALTER TABLE outbox ADD COLUMN working INTEGER NOT NULL DEFAULT 0");
  if (!columns("owed").includes("label")) db.exec("ALTER TABLE owed ADD COLUMN label TEXT");
  if (!columns("owed").includes("call")) db.exec("ALTER TABLE owed ADD COLUMN call TEXT");
  if (!columns("owed").includes("unsent")) db.exec("ALTER TABLE owed ADD COLUMN unsent INTEGER NOT NULL DEFAULT 0");

  const select = db.prepare("SELECT item FROM items ORDER BY seq");
  const selectAfter = db.prepare("SELECT seq, item FROM items WHERE seq > ? ORDER BY seq LIMIT ?");
  const selectBefore = db.prepare("SELECT seq, item FROM items WHERE seq < ? ORDER BY seq DESC LIMIT ?");
  const insert = db.prepare("INSERT INTO items (item) VALUES (?)");
  const selectInbox = db.prepare("SELECT sender, sender_name, text, working FROM inbox ORDER BY seq");
  const insertInbox = db.prepare("INSERT INTO inbox (sender, sender_name, text, working) VALUES (?, ?, ?, ?)");
  const clearInbox = db.prepare("DELETE FROM inbox");
  const clearEmpty = db.prepare("DELETE FROM inbox WHERE text = ''");
  const selectOutbox = db.prepare("SELECT seq, text, working FROM outbox ORDER BY seq");
  const insertOutbox = db.prepare("INSERT INTO outbox (text, working) VALUES (?, ?)");
  // Whether the last reply queued said the agent was still working.
  const setReported = db.prepare("INSERT OR IGNORE INTO reported_working (one) VALUES (1)");
  const clearReported = db.prepare("DELETE FROM reported_working");
  const selectReported = db.prepare("SELECT 1 FROM reported_working");
  const deleteOutbox = db.prepare("DELETE FROM outbox WHERE seq = ?");
  const insertOwed = db.prepare("INSERT OR IGNORE INTO owed (id, label) VALUES (?, ?)");
  const deleteOwed = db.prepare("DELETE FROM owed WHERE id = ?");
  const deleteSubAgentDebt = db.prepare("DELETE FROM owed WHERE id = ? AND label IS NULL");
  const setUnsent = db.prepare("UPDATE owed SET unsent = ? WHERE id = ?");
  const deleteUnsent = db.prepare("DELETE FROM owed WHERE unsent = 1");
  const selectOwed = db.prepare("SELECT id, label, call FROM owed ORDER BY seq");
  const setCall = db.prepare("UPDATE owed SET call = ? WHERE id = ?");
  const selectCall = db.prepare("SELECT call FROM owed WHERE id = ?");
  const selectFrom = db.prepare("SELECT text FROM inbox WHERE sender = ? ORDER BY seq");
  const deleteFrom = db.prepare("DELETE FROM inbox WHERE sender = ?");
  const keepWorking = db.prepare("UPDATE inbox SET working = 1 WHERE sender = ? AND text <> '' AND working = 0");
  const nextJob = db.prepare("INSERT INTO jobs (one, last) VALUES (1, 1) ON CONFLICT (one) DO UPDATE SET last = last + 1 RETURNING last");
  const setReplyOwed = db.prepare("INSERT OR IGNORE INTO reply_owed (one) VALUES (1)");
  const clearReplyOwed = db.prepare("DELETE FROM reply_owed");
  const selectReplyOwed = db.prepare("SELECT 1 FROM reply_owed");
  const insertWake = db.prepare("INSERT OR IGNORE INTO wakes (id) VALUES (?)");
  const selectWake = db.prepare("SELECT 1 FROM wakes WHERE id = ?");
  const selectUi = db.prepare("SELECT version, document FROM ui");
  const upsertUi = db.prepare(
    "INSERT INTO ui (one, version, document) VALUES (1, 1, ?) ON CONFLICT (one) DO UPDATE SET version = version + 1, document = excluded.document",
  );

  function transaction<T>(body: () => T): T {
    db.exec("BEGIN");
    try {
      const result = body();
      db.exec("COMMIT");
      return result;
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
  }

  const inbox = () =>
    selectInbox.all().map((row): Inbound => {
      const m: Inbound = { from: row.sender as string, text: row.text as string };
      if (row.sender_name !== null) m.fromName = row.sender_name as string;
      if (row.working) m.working = true;
      return m;
    });
  // Queues a reply, recording whether it said the agent is still working.
  const queueReply = (text: string, working: boolean) => {
    insertOutbox.run(text, working ? 1 : 0);
    if (working) setReported.run();
    else clearReported.run();
  };
  const owed = () =>
    selectOwed.all().map((row) => {
      const o: Owed = { id: row.id as string };
      if (row.label !== null) o.label = row.label as string;
      if (row.call !== null) o.call = row.call as string;
      return o;
    });
  const callOf = (job: string) => {
    const call = selectCall.get(job)?.call;
    if (typeof call !== "string") throw new Error(`${job} answers no call`);
    return call;
  };
  const saveItem = (item: Item) => insert.run(JSON.stringify(item));
  // Saves a message from "runtime" unless it's empty, and returns how many
  // items it saved.
  const saveStatus = (text: string): number => {
    if (text === "") return 0;
    saveItem({ type: "message", role: "user", from: "runtime", text });
    return 1;
  };
  // A delivered message as the conversation keeps it, with its sender's name
  // when it has one.
  const received = ({ from, fromName, text }: Inbound): Item => (fromName === undefined ? { type: "message", role: "user", from, text } : { type: "message", role: "user", from, fromName, text });
  const withSeq = (row: Record<string, unknown>) => ({ seq: row.seq as number, item: JSON.parse(row.item as string) as Item });
  // Records a reply owed when messages hold a non-empty one from the parent.
  const owing = (messages: Inbound[], parent: string | undefined) => {
    if (parent !== undefined && messages.some((m) => m.from === parent && m.text !== "")) setReplyOwed.run();
  };

  return {
    load: () => select.all().map((row) => JSON.parse(row.item as string) as Item),
    // LIMIT -1 is no limit in SQLite.
    after: (seq, limit = -1) => selectAfter.all(seq, limit).map(withSeq),
    before: (seq, limit) => selectBefore.all(seq ?? Number.MAX_SAFE_INTEGER, limit).map(withSeq).reverse(),
    save(items) {
      transaction(() => items.forEach(saveItem));
    },
    endTurn(items, reply) {
      transaction(() => {
        items.forEach(saveItem);
        const working = owed().length > 0 || inbox().some((m) => m.text !== "");
        // An empty reply still goes when one is owed, or to tell a parent
        // that was told this agent is working that it no longer is.
        const due = selectReplyOwed.get() !== undefined || (!working && selectReported.get() !== undefined);
        if (reply !== undefined && (reply !== "" || due)) queueReply(reply, working);
        clearReplyOwed.run();
        clearEmpty.run();
      });
    },
    accept({ from, fromName, text, working }, wake, discard = false) {
      transaction(() => {
        if (!discard) insertInbox.run(from, fromName ?? null, text, working ? 1 : 0);
        if (wake !== undefined) insertWake.run(wake);
        if (text === "" && !working) deleteOwed.run(from);
      });
    },
    inbox,
    deliver(parent, status) {
      return transaction(() => {
        const messages = inbox();
        if (!messages.some((m) => m.text !== "")) return 0;
        for (const message of messages) {
          saveItem(received(message));
          if (endsDebtOnDelivery(message)) deleteOwed.run(message.from);
        }
        owing(messages, parent);
        clearInbox.run();
        return messages.length + saveStatus(status(owed(), messages));
      });
    },
    answerWait(callId, parent, render, status) {
      transaction(() => {
        const messages = inbox();
        for (const m of messages) if (endsDebtOnDelivery(m)) deleteOwed.run(m.from);
        const outstanding = owed();
        saveItem({ type: "tool_result", callId, output: render(messages, outstanding) });
        for (const message of messages) saveItem(received(message));
        owing(messages, parent);
        clearInbox.run();
        if (messages.length > 0) saveStatus(status(outstanding, messages));
      });
    },
    dropEmpty: () =>
      transaction(() => {
        clearEmpty.run();
        const done = owed().length === 0 && selectReported.get() !== undefined;
        if (done) queueReply("", false);
        return done;
      }),
    replyOwed: () => selectReplyOwed.get() !== undefined,
    queue: (text) => transaction(() => queueReply(text, owed().length > 0)),
    outbox: () =>
      selectOutbox.all().map((row): Outgoing => {
        const o: Outgoing = { seq: row.seq as number, text: row.text as string };
        if (row.working) o.working = true;
        return o;
      }),
    sent: (seq) => void deleteOutbox.run(seq),
    owe(id) {
      transaction(() => {
        const answered = keepWorking.run(id).changes > 0;
        if (insertOwed.run(id, null).changes > 0 || answered) setUnsent.run(1, id);
      });
    },
    sentTo: (id) => void setUnsent.run(0, id),
    clearUnsent: () => void deleteUnsent.run(),
    startJob(command) {
      return transaction(() => {
        const id = `job-${(nextJob.get() as { last: number }).last}`;
        insertOwed.run(id, command.slice(0, JOB_LABEL));
        return id;
      });
    },
    hold: (job, callId) => void setCall.run(callId, job),
    answerCall(job) {
      transaction(() => {
        const callId = callOf(job);
        const output = selectFrom.all(job).map((row) => row.text as string).join("\n\n");
        saveItem({ type: "tool_result", callId, output, job });
        deleteFrom.run(job);
        deleteOwed.run(job);
      });
    },
    release(job, output) {
      transaction(() => {
        saveItem({ type: "tool_result", callId: callOf(job), output });
        setCall.run(null, job);
      });
    },
    clear: (id) => void deleteSubAgentDebt.run(id),
    stop(job, output) {
      transaction(() => {
        const callId = owed().find((o) => o.id === job)?.call;
        if (callId !== undefined) saveItem({ type: "tool_result", callId, output });
        deleteOwed.run(job);
      });
    },
    owed,
    woken: (wake) => selectWake.get(wake) !== undefined,
    publish(document) {
      return transaction(() => {
        upsertUi.run(document);
        return (selectUi.get() as { version: number }).version;
      });
    },
    latestUi() {
      const row = selectUi.get();
      return row === undefined ? undefined : { version: row.version as number, document: row.document as string };
    },
    close: () => db.close(),
  };
}
