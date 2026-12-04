# Tasks

Groups 1 to 9 build build A, with `wait` kept. Group 10 evaluates it. Group 11 removes `wait` in a commit of its own, and keeps that commit only if its evaluation holds up. Group 12 reworks build A into the final design: commands held until their result, and replies marked working in place of notes (see `edda/decisions.md`, 2026-12-03).

## 1. Urgent messages go

- [x] 1.1 Remove urgency from the agent: the `urgent` field of `Inbound` and the inbox table in `src/agent/store.ts`, dropping the column from a store opened with it; the abort on accept, the batch skip, `NOT_RUN_URGENT` and `CANCELLED` in `src/agent/loop.ts`, keeping the abort signal tools take; `urgent` in `POST /messages` in `src/agent/server.ts`, which now ignores it. Verify with `loop.test.ts`, `store.test.ts` and `server.test.ts`: the urgent cases are gone, a message during a tool call waits for the batch, a body with `"urgent": "yes"` gets 202, and a store file made with the old table opens and accepts messages.
- [x] 1.2 Remove `urgent` from `message_sub_agent`'s schema, description and post, and the urgent paragraph from the instructions, in `src/agent/delegation.ts`. Verify with `delegation.test.ts`: the schema has `to` and `text` only, and the instructions don't mention urgency.
- [x] 1.3 Replace the runtime spec's urgent scenario in `src/runtime/server.test.ts` or `runtime.test.ts` if one asserts on it, and update `edda/environment.md`'s runtime API paragraph (`POST /messages`) and its `src/agent/` description, and `docs/architecture.html`'s two mentions of an urgent message and its orange arrow. Verify by searching the repo for `urgent`: only the archived changes, the record's decisions and this change mention it.

## 2. One record of what's outstanding

- [x] 2.1 Give the store's `owed` table a label column and job rows: `owe(id, label?)`, `owed()` returning each row with its label, and a counter for job numbers that survives reopening and never reuses one. A store opened with the old table gets the column. Verify with `store.test.ts`: a job's message clears it, numbers aren't reused across a reopen, and a 200-character command is kept as its first 80.
- [x] 2.2 Make the loop read "outstanding" from that record: an open `wait` stays open while any row exists, and its status lines become those `agent-loop` gives, naming jobs and sub-agents. Verify with `loop.test.ts`: a `wait` on a job alone is answered by the job's message, and the status line names a job still running.

## 3. Jobs

- [x] 3.1 In `src/runtime/workspace.ts` and `runtime.ts`, raise `MAX_TIMEOUT` to 3600 and refuse a command with `429` while 16 from the same workspace run, counted in the runtime's memory and released when each answers or is killed. In `src/runtime/server.ts`, default `timeout` to 600 and accept up to 3600. Verify with `runtime.test.ts` (the 17th command refused, a slot freed by an answer and by a hang-up) and `server.test.ts` (3600 accepted, 3601 refused, the default sent as 600).
- [x] 3.2 Make `run_command` in `src/agent/workspace.ts` start a job: check the input as now, record `job-<n>` with its command, post without awaiting, return `Started job-<n>.` with the line the design gives, and when the request settles, accept a message from `job-<n>` into the agent's inbox, formatted as `agent-workspace` requires for an exit, a timeout, a cut, a refusal and a failed request. The tool needs the agent's `accept`, wired in `src/agent/main.ts`. Verify with `workspace.test.ts` against a stub runtime: the result returns before the stub answers, each message shape, two jobs overlapping, and a refusal becoming the job's message.
- [x] 3.3 Add `stop_command` (`job`): abort that job's request, clear its row, return that it stopped, and send no message; fail naming the outstanding jobs for anything else. Verify with `workspace.test.ts`: the stub sees the request aborted, no message arrives, and an unknown or finished job is an `Error:`.
- [x] 3.4 On `Agent.start`, put a message from each job still outstanding into the inbox, saying it ended without a result because the agent was stopped or restarted, without ending a waking start's hold. Verify with `loop.test.ts`: a held start delivers the lost job's message with the waking message, and an open `wait` on the job alone is answered by it.
- [x] 3.5 Rewrite `run_command`'s description, and write `stop_command`'s, to say what `agent-workspace` requires. Verify with `workspace.test.ts` that the description names each required item.
- [x] 3.6 Extend `src/runtime/workspace.live.test.ts` with the 17th command's `429`, and run once, outside CI, a 20-minute command through the route that answers. Verify the boundary check passes, and record the 20-minute run's result in the pull request.
- [x] 3.7 Update `edda/environment.md`'s runtime API paragraph for the command route's timeout and `429`, and `docs/architecture.html` where it shows `run_command` holding its call. Verify both against the spec.

## 4. Notes and answers

- [x] 4.1 Add an optional `note: true` to the assistant message item in `src/agent/model/port.ts`, and make the Responses adapter send a note as any assistant message. Verify with the adapter's test: a note's request input carries no mark.
- [x] 4.2 In the store, end a turn as a note or an answer in one transaction: a note marks each assistant message, puts nothing in the outbox, keeps `reply_owed` and keeps empty inbox messages; an answer does what ending a turn does now. Deliver empty messages along with a non-empty one, and drop them only on an answer or when accepted after one. Verify with `store.test.ts` for each case in `agent-store`'s delta.
- [x] 4.3 In the loop, end a turn as a note while anything is outstanding, and, when a delivery leaves something outstanding, save the message from `runtime` with what's outstanding after the delivered messages, in the same transaction. Verify with `loop.test.ts` for each scenario in `agent-loop`'s delta: a sub-agent's note posts nothing, the answer after notes posts once, the snapshot's text for jobs and sub-agents, none when nothing's outstanding, and an empty reply after a note reaching the model with the next delivery.
- [x] 4.4 Update `src/agent/model/replies.ts`, and anything else that reads a reply from a stream, to skip notes. Verify with its tests.

## 5. The instructions

- [x] 5.1 Rewrite the instructions in `src/agent/delegation.ts` for `agent-delegation`'s two instruction requirements: ending the turn, notes, answers, the snapshot from `runtime`, and `view_sub_agent` instead of asking. Verify with `delegation.test.ts`, and leave wording beyond the mechanism to [JEN-34](https://linear.app/reveer/issue/JEN-34).

## 6. Viewing a sub-agent

- [x] 6.1 Serve `GET /conversation` in `src/agent/server.ts` with `before` and `limit`, reading the store backwards. Verify with `server.test.ts` and `store.test.ts` for the latest page, paging back, a bad limit and a note.
- [x] 6.2 Relay `GET /agents/:id/conversation` in `src/runtime/server.ts` with the query, to whoever may read the agent's stream, starting a stopped agent held first, as a message's start does. Verify with `server.test.ts` and `runtime.test.ts`: a parent reads its sub-agent, a stopped one is started with `JEN_WAKE` and makes no model call, and a non-ancestor gets `404`.
- [x] 6.3 Add `view_sub_agent` to `src/agent/delegation.ts` with the direct sub-agent check `message_sub_agent` uses, reading pages until the rendering passes about 8 KB, and the rendering `agent-delegation` gives. Verify with `delegation.test.ts`: the rendered example, a cut line, the paging hint, and a refusal for the parent's ID.
- [x] 6.4 Add the route and the tool to `edda/environment.md` and `docs/architecture.html`. Verify against the spec.

## 7. The jen command

- [x] 7.1 In `src/cli/follow.ts`, write each note to stderr as a progress line and end on the first answer, and show a message from a job as one from a sub-agent is. Verify with `follow.test.ts`: two notes then an answer write two progress lines and one reply, and the reply isn't a note's text.

## 8. The evaluation

- [x] 8.1 In `scripts/eval/run.ts`, count only answers as replies, and settle only once no agent in the tree last ended a turn in a note. Verify with `run.test.ts`: notes aren't replies, and a long job holds a run open.
- [x] 8.2 Add `parallel`, `busy` and `delegated-build` to `scripts/eval/tasks.ts` with the checks `agent-evaluation` gives, reading jobs' timing and the sub-agent's test from the workspaces with `docker exec`. Verify with `tasks.test.ts`, and that each check fails on a run made to break it.

## 9. Build A, whole

- [x] 9.1 Run `npm run check` and the live checks the change touches: the boundary check, the runtime and container live checks, and the delegation live check. Verify all pass, and fix any failure at its cause.
- [x] 9.2 Update `docs/interactions.html` and the rest of `docs/architecture.html` for jobs, notes, the snapshot and the view, and the `wait` they still show. Verify by reading each against the design.

## 10. Evaluate build A

- [x] 10.1 Commit build A, then run `npm run eval -- --against main --model openai/gpt-6-luna` with every task, and commit the results to `evals/`. Verify no task is worse than `main` by the report's comparison, and the three new tasks pass. If one is worse, find out why, change the mechanism or its wording, and evaluate again, committing every run.

## 11. Remove `wait`, if the evaluation allows

- [x] 11.1 In a commit of its own: remove `wait` from the loop, the store and the instructions, add its removal to this change's `agent-loop`, `agent-store` and `agent-delegation` deltas, and update `docs/`. Verify `npm run check` and the live checks pass.
- [x] 11.2 Run `npm run eval -- --build HEAD --against HEAD~1 --model openai/gpt-6-luna` with every task, and commit the results. Verify by the report: keep the commit if no task is worse than build A, and otherwise revert it and record in the design and `edda/decisions.md` why `wait` stays.

## 12. Held commands and working replies

- [x] 12.1 Hold a foreground `run_command` call on its job in `src/agent/loop.ts` and `store.ts`, answered by the job's message or moved to the background by any non-empty message first, and add `background` to `run_command` in `src/agent/workspace.ts`. Held calls survive a restart, and a lost job answers its own. Verify with `loop.test.ts`, `store.test.ts` and `workspace.test.ts`: the job ends first, a message arrives first, one of two has ended, an empty message, a restart, and two commands in one response.
- [x] 12.2 Offer `wait` to an agent with `spawn` or `workspace`, and rewrite the instructions in `src/agent/delegation.ts` for replies and `wait`. Verify with `delegation.test.ts`.
- [x] 12.3 Remove notes: every turn's final text is a reply, in `src/agent/store.ts`, `loop.ts`, `model/port.ts`, `model/replies.ts`, the view and `src/cli/follow.ts`. Verify with their tests.
- [x] 12.4 Mark a reply working while anything is outstanding, keep its sender outstanding in the parent until a reply that isn't, and send an empty reply when a parent told the agent is working should hear it no longer is, including when an empty message ends the agent's last work. Carry `working` on `POST /messages` and on the stream's `synced` events, and have `jen` say when the root is still working. Verify with `store.test.ts`, `loop.test.ts`, `server.test.ts`, `api.test.ts` and `follow.test.ts`.
- [x] 12.5 Follow each delivery's and `wait`'s status line with the line that says to answer a message now, in one wording for any agent's message, and say the same in the moved result. Verify with `loop.test.ts`.
- [x] 12.6 Settle evaluation runs on the agents' working flags, send a task's `meanwhile` once any agent has started a command, and add the `background`, `sub-busy`, `start` and `instruction` tasks. Verify with `run.test.ts` and `tasks.test.ts`.
- [x] 12.7 Evaluate against `main` on Luna, and commit every run. Verify no task is worse than `main` by the report's comparison.
- [x] 12.8 Bring this change's proposal, design and specs, `docs/` and `edda/` up to the final design. Verify `openspec validate` passes, and read each docs view against the design.
- [ ] 12.9 Run `npm run check`, `npm test` and the live checks the change touches. Verify all pass.

## Workflow follow-up

- Run `flo-review` once 11.2 is settled, then `deliver-change`.
- On approval, `deliver-change` archives this change, which updates the main specs, and merges.
