# Proposal

[JEN-32](https://linear.app/reveer/issue/JEN-32): harden how agents, sub-agents and their workspaces work together. [JEN-13](https://linear.app/reveer/issue/JEN-13), letting agents view their sub-agents' work, is folded in.

## Why

While an agent runs a command, nobody can talk to it. `run_command` blocks until the command exits or its timeout kills it, up to 10 minutes, and a message waits in the inbox until then. Only an urgent message cuts in, and only a parent can send one: neither `jen` nor the web shell ever does. So an agent running a build can't answer its owner, can't run a second build alongside it, and can't keep a server up while it works. An agent should be able to start work, keep operating while it runs, and be told when it's done.

jen already works that way for delegation: a send returns at once and the reply arrives later in the inbox. This change gives commands the same footing, so jen has one model of how agents operate:

- **One kind of agent.** A root and a sub-agent behave the same. The only difference is who's above it: the owner, or a parent.
- **One input.** Everything reaches an agent as an item in its conversation, with a sender: the owner or its parent, its sub-agents, its commands and the runtime. Any of them wakes it.
- **One record of what's outstanding.** A command and a sub-agent both start work whose result arrives later as a message, and the agent knows what it's still waiting on.
- **One way to stop.** The agent ends its turn, and its text is its reply.
- **One record, looked at by whoever is above.** An agent's conversation is its chat window. The owner looks at a root's, and a parent looks at a sub-agent's.

The maintainer's opencode session of 2026-12-01 showed this shape working on `gpt-6.2-sol`. Parallel commands, a message answered while two sleeps ran, and each completion waking the agent to report it.

## What Changes

- **A command is a job, and a message moves it to the background.** **BREAKING:** `run_command` starts the command as a job and holds its call until the job ends, so a command still returns its result. Any message that arrives first answers the call at once: the job carries on in the background, and its result reaches the agent later as a message from the job. `background: true` returns at once. Commands in one response run at the same time. A new `stop_command` kills a job. A fixed bound caps the jobs running at once in a workspace. The file tools stay synchronous, since they're quick and bounded.
- **One record of what's outstanding.** Jobs join the sub-agents that owe a reply. Every wake ends with what's still outstanding, and, when a message may need an answer, says to answer it now rather than wait. `wait` reads the same record, and is offered to any agent with `spawn` or `workspace`.
- **Urgent messages are removed.** **BREAKING:** there's one kind of message. Urgency existed so a message needn't wait behind long work. Once a message moves a command to the background, a plain message waits at most for one model call or one quick tool. A running job is stopped by the agent itself with `stop_command` once it reads the message, and `stop_agent` remains for an emergency. The loop's cancelling and skipping of calls, their two error results, and the `urgent` field on `message_sub_agent` and `POST /messages` all go. **Supersedes in part** the 2026-11-04 decision on three ways to reach a busy agent.
- **A reply says whether the agent is still working.** A turn's final text is its reply, as before. A reply sent while anything is outstanding is marked working, and the parent keeps waiting on the sender until a reply that isn't. Every agent's event stream says whether it's working, so `jen` and the web shell can show it.
- **An agent views its sub-agents' conversations.** A new tool returns the latest part of a sub-agent's conversation, newest at the bottom, and pages back on request. It's a clean view for a model: who said what, each tool call on one line, long output cut, no reasoning. It reads the sub-agent's stored conversation, the same items the owner sees on a root's event stream, so nothing new is stored. A stopped sub-agent's conversation can be viewed too.
- **Owner clients say when the root is still working.** `jen @<name>` ends on the root's reply and, when the root is still working, says it may reply again and how to open it.
- **The rest of the audit happens in the design.** JEN-32 asks where this flow falls short in the code as well. The design audits the code paths this change touches, and this change fixes what it finds in them.

## Capabilities

### New Capabilities

None. Jobs belong to `agent-workspace`, and viewing sub-agents to `agent-delegation`.

### Modified Capabilities

- `agent-workspace`: `run_command` starts a job, held in the foreground or returned at once with `background`. A job's result reaches its agent as a message, `stop_command` kills a job, and running jobs are bounded. "A command ends with its caller" and the timeout requirements change to fit.
- `agent-loop`: a held command, moved to the background by a message. Every wake carries what's outstanding and says to answer a message now. A reply is marked working while anything is outstanding. An agent says whether it's working.
- `agent-store`: jobs and held calls are recorded with what's owed, and replies and messages carry whether the agent is working.
- `agent-delegation`: the new tool to view a sub-agent's conversation, `wait` for agents with `workspace` too, and instructions about replies and waiting.
- `agent-protocol`: a message can be marked working, `synced` says whether the agent is working, and a conversation is read from a given position backwards.
- `agent-runtime`: relaying a conversation read, which starts a stopped agent held.
- `jen-command`: a query says when the root is still working after its reply.
- `model-port`: a job is a sender.
- `openai-responses-adapter`: an empty assistant message, which marks a turn's end, is left out.
- `agent-evaluation`: runs settle once no agent is working, and new tasks cover parallel commands, a question or instruction during a long command, other work during a build, a reply on starting one, a question to a sub-agent during its command, and a sub-agent running a build.

## Impact

- **Agent code:** `src/agent/loop.ts`, `store.ts`, `workspace.ts`, `delegation.ts`, `server.ts`.
- **Runtime code:** `src/runtime/workspace.ts` and `runtime.ts`, for jobs, their results and their bounds.
- **Owner clients:** `src/cli/`, and the web shell where it reads a reply.
- **Behavior:** this changes what models see and what tool calls do, so it's evaluated against `main` on `openai/gpt-6-luna` with `npm run eval`, existing tasks and new ones. It's done when the evaluation shows no task worse than `main` and the new tasks pass.
- **Docs:** `docs/architecture.html` and `docs/interactions.html`, where they show `wait` or a blocking command.
- **Record:** JEN-12's rule that an empty reply clears its sender is superseded in part: one marked working doesn't.
- **Saved conversations** with an open `wait` aren't migrated, since jen has no adopters.
