# Proposal

[JEN-32](https://linear.app/reveer/issue/JEN-32): harden how agents, sub-agents and their workspaces work together. [JEN-13](https://linear.app/reveer/issue/JEN-13), letting agents view their sub-agents' work, is folded in.

## Why

While an agent runs a command, nobody can talk to it. `run_command` blocks until the command exits or its timeout kills it, up to 10 minutes, and a message waits in the inbox until then. Only an urgent message cuts in, and only a parent can send one: neither `jen` nor the web shell ever does. So an agent running a build can't answer its owner, can't run a second build alongside it, and can't keep a server up while it works. An agent should be able to start work, keep operating while it runs, and be told when it's done.

jen already works that way for delegation. A send returns at once and the reply arrives later in the inbox. Commands are the exception. This change makes everything that reaches an agent work the same way, so jen has one model of how agents operate:

- **One kind of agent.** A root and a sub-agent behave the same. The only difference is who's above it: the owner, or a parent.
- **One input.** Everything reaches an agent as an item in its conversation, with a sender: the owner or its parent, its sub-agents, its commands and the runtime. Any of them wakes it.
- **One way to start work without blocking.** A command and a sub-agent both start work whose result arrives later as a message.
- **One way to stop.** The agent ends its turn. What that turn's text means depends on whether anything is still outstanding.
- **One record, looked at by whoever is above.** An agent's conversation is its chat window. The owner looks at a root's, and a parent looks at a sub-agent's.

The maintainer's opencode session of 2026-12-01 showed this shape working on `gpt-6.2-sol`. Parallel commands, a message answered while two sleeps ran, and each completion waking the agent to report it.

## What Changes

- **A command is always a job.** **BREAKING:** `run_command` starts the command and returns at once with the job's ID, however quick the command is. When the job exits, its exit code and output, capped as today, reach the agent as a message from the job. Commands started together run at the same time, as in two terminal tabs. `&&` chains them. A new `stop_command` kills a job. A fixed bound caps the jobs running at once in a workspace. The file tools stay synchronous, since they're quick and bounded.
- **Ending a turn is the one way to stop, and `wait` is removed if the evaluation shows it isn't needed.** **BREAKING:** an agent with nothing to do ends its turn, and any message wakes it again. Every wake tells the agent what's still outstanding: its running jobs and the sub-agents that owe it a reply. That's current state on the message that woke it, not a message of its own, so it wakes no one. The branch builds everything else with `wait` still there, ending on any message including a job's result, then removes it in a commit of its own. The evaluation compares the two builds, so it measures exactly what removing `wait` costs. `wait` goes only if the build without it holds up.
- **Urgent messages are removed.** **BREAKING:** there's one kind of message. Urgency existed so a message needn't wait behind long work. Once commands are jobs, a plain message waits at most for one model call or one quick file tool. A running job is stopped by the agent itself with `stop_command` once it reads the message, and `stop_agent` remains for an emergency. The loop's cancelling and skipping of calls, their two error results, and the `urgent` field on `message_sub_agent` and `POST /messages` all go. **Supersedes in part** the 2026-11-04 decision on three ways to reach a busy agent.
- **A turn's text is an answer or a note, decided by fact.** **BREAKING:** when a turn ends with nothing outstanding, its text is an answer, as a reply is today. It goes to the parent and wakes it, or reaches the owner. When a turn ends with a job running or a sub-agent working, its text is a note. It's saved in the agent's conversation and notifies no one, the owner included. The model sets no flag. Whether work is outstanding is a fact the agent already records.
- **An agent views its sub-agents' conversations.** A new tool returns the latest part of a sub-agent's conversation, newest at the bottom, and pages back on request. It's a clean view for a model: who said what, each tool call on one line, long output cut, no reasoning. It reads the sub-agent's stored conversation, the same items the owner sees on a root's event stream, so nothing new is stored. A stopped sub-agent's conversation can be viewed too.
- **Owner clients follow answers, not notes.** `jen @<name>` shows notes as progress and ends on the answer. A root that wakes later, when a job finishes, reaches the owner the same way.
- **The rest of the audit happens in the design.** JEN-32 asks where this flow falls short in the code as well. The design audits the code paths this change touches, and this change fixes what it finds in them.

Left for the design to settle:

- Jobs meant to run until killed, such as a dev server, and how they avoid counting as outstanding forever.
- How the agent learns of a job that died without a result, because its agent stopped or the runtime restarted.
- Whether a stopped sub-agent's conversation is read through the runtime or by starting it.
- Whether the owner needs a way to interrupt. Once commands don't block, the longest an agent is busy is one model call or one file tool.

## Capabilities

### New Capabilities

None. Jobs belong to `agent-workspace`, and viewing sub-agents to `agent-delegation`.

### Modified Capabilities

- `agent-workspace`: the command route and `run_command` start a job and return its ID. A job's result reaches its agent as a message, `stop_command` kills a job, and running jobs are bounded. "A command ends with its caller", "Background processes outlive their call" and the timeout requirements change to fit.
- `agent-loop`: `wait` is removed. Every wake carries what's outstanding. A turn's text is an answer or a note, decided by whether jobs or sub-agents are outstanding, and only an answer is sent or notifies.
- `agent-store`: jobs are recorded with what's owed, and a wait's delivery is removed.
- `agent-delegation`: the new tool to view a sub-agent's conversation. The instructions describe ending the turn, notes and answers, and looking at a sub-agent instead of asking it.
- `agent-protocol`: messages from jobs, and reading a conversation from a given position backwards.
- `agent-runtime`: whatever the design decides for job messages and for reading a stopped agent's conversation.
- `jen-command`: a query ends on the root's answer, not its first turn's text.
- `model-port`: an assistant message can be marked as a note, and a job is a sender.
- `openai-responses-adapter`: a note is sent as any assistant message.
- `agent-evaluation`: runs count answers, not notes, as the owner's replies, and a run doesn't settle while an agent's last turn was a note. New tasks cover parallel commands, a message answered during a long command, and a sub-agent running a build.

## Impact

- **Agent code:** `src/agent/loop.ts`, `store.ts`, `workspace.ts`, `delegation.ts`, `server.ts`.
- **Runtime code:** `src/runtime/workspace.ts` and `runtime.ts`, for jobs, their results and their bounds.
- **Owner clients:** `src/cli/`, and the web shell where it reads a reply.
- **Behavior:** this changes what models see and what tool calls do, so it's evaluated against `main` on `openai/gpt-6-luna` with `npm run eval`, existing tasks and new ones. The bet is that ending the turn holds up on Luna without `wait`. [JEN-12](https://linear.app/reveer/issue/JEN-12) found it didn't, when ending the turn meant answering. Here a note doesn't answer, but only the evaluation can say whether that's enough. It's done when the evaluation shows no task worse than `main` and the new tasks pass.
- **Docs:** `docs/architecture.html` and `docs/interactions.html`, where they show `wait` or a blocking command.
- **Record:** JEN-12's decisions on `wait` and on a turn's text as the reply are superseded in part.
- **Saved conversations** with an open `wait` aren't migrated, since jen has no adopters.
