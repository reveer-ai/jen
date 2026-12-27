# Proposal

[JEN-53](https://linear.app/reveer/issue/JEN-53): make agents work together better with less harness around them.

## Why

jen tells an agent that can do everything 2,803 characters of instructions and offers it 14 tools described in 9,047 more, and much of that explains what a capable model does unasked. The maintainer's brief for JEN-53 is that logic lives in the model's weights, not in jen's code, and that removing harness with no loss on the evaluation is the best result there is. Measuring that on `openai/gpt-6-luna` also found places where jen itself gets in the way:

- **A sub-agent is started without its task.** `spawn_agent` creates an empty agent and `message_sub_agent` then sends the work. In between, a parent tends to forget what only it has heard. Told a house style and then asked to have a sub-agent write an announcement, main's root passed the style on in 15 of 30 runs (`evals/2026-12-25T1745-af3bab`).
- **jen says a sub-agent that has finished is running.** `list_agents` gives the runtime's state, which says that the container is up. In a conversation the maintainer had with jen on 2026-12-25, a root said that its sub-agent had finished but was still listed as running, then stopped it unasked. It was stopped unasked in 3 of 60 runs of a task made from that conversation (`evals/2026-12-25T2114-3dcd54`).
- **A reply that crosses a message settles both.** When a parent sends a second message while the reply to its first is on its way, jen counts the first reply as the answer to the second, and the parent's `wait` says that nothing is outstanding.
- **jen works out what a sub-agent owes from the conversation.** When a stop cuts a message short, the next start reads the interrupted call back out of the conversation and clears the receiver's debt, along with any it had from an earlier message that did arrive.

## What Changes

- **`spawn_agent` takes a first message and sends it**, through the same code as `message_sub_agent` and with the same fields, so whatever a message can hold, a sub-agent's first one can too. The message is required: an agent with nothing to do does nothing, so there's no reason to start one without it. The runtime still creates agents with no message, as `jen new` does for a root.
- **A sub-agent owes a reply only to a message that reached it.** The store keeps a debt as unsent until the runtime confirms the message, and clears the unsent ones when the send fails or the agent starts. Nothing reads the conversation to find out.
- **A reply that crosses a message no longer ends the wait for the answer to it**, once either one waits unread in an inbox. One order is still open: a reply on its way as the parent sends (see [design](design.md#risks--trade-offs)).
- **`list_agents` says what each sub-agent is doing**: `working`, `idle` once it has replied, or `stopped`. So do the results of `spawn_agent` and `stop_agent`.
- **`start_agent` goes.** A message already starts a stopped sub-agent.
- **`spawn_agent`'s grant offers only what the agent has**, since it can't give more.
- **The runtime's `Still working: <ids>.` goes.** The reminder of running jobs stays, with its advice to answer a question now.
- **One error covers every wrong ID**, and lists the agent's sub-agents with their IDs. The four that told a name from an ID with its name after it, and the lookups behind them, go.
- **Instructions shrink from 2,803 characters to 1,171** for an agent that can do everything, and from 1,347 to 414 for one with no tools. `run_command`'s and `wait`'s descriptions shrink too. What's left is said once, where the model needs it.
- **jen's live view shows a sub-agent's first message** on its parent's line.
- **The evaluation gains seven delegation tasks**, each with a check that uses no model, and its `list_agents` fault now means polling rather than any look.

*Alternatives, each rejected:*
- *No `list_agents` at all.* The first build of this change did without it, and no task was the worse for it. But an agent whose conversation is one day cut short or cleared, or whose sub-agents outlive what it remembers, would have no way to learn that they exist. Asked about sub-agents its conversation doesn't mention, a root passed none of 30 runs without the tool, 18 of 30 with it (`evals/2026-12-26T2109-9a0795`), and 29 of 30 once its instructions said that it may have some (`evals/2026-12-27T0108-9d65ff`).
- *A `task` field of `spawn_agent`'s own, with its own recovery.* Built first. A stop halfway through left a debt that the next start found by searching the conversation for the call and its result. The maintainer ruled that out on 2026-12-26: nothing in jen should work by looking through the conversation, and starting a sub-agent should send a message the way messages are sent.
- *A first message that's optional.* Every use of it is a second call that a required one saves, and forgetting it is what `brief` measures.
- *Numbered messages, with each reply naming the one it answers.* It would settle crossed replies in every order, with more machinery than so rare a case needs. The maintainer had it kept as an idea in the project record.
- *Sending the model its own reasoning back on each call.* It looked like a gain among other changes and made no difference alone (`evals/2026-12-25T1536-99b464`).

## Capabilities

### New Capabilities

None.

### Modified Capabilities

- `agent-delegation`: a sub-agent is started with its first message, a debt needs a message that arrived, states say what a sub-agent is doing, `start_agent` goes, one error covers wrong IDs, and the instructions shrink.
- `agent-loop`: a reply sent while a message waits is marked working, a start clears unsent debts from the store, and the runtime's message names running jobs only.
- `agent-store`: unsent debts, and what recording one does to a reply already waiting.
- `agent-workspace`: `run_command`'s shorter description.
- `agent-evaluation`: seven tasks, the `list_agents` fault, and a sub-agent's first message counted as one sent to it.

## Impact

- **Code:** `src/agent/` (`delegation.ts`, `loop.ts`, `store.ts`, `workspace.ts`), one line of `src/cli/watch.ts`, and `scripts/eval/`. The runtime and its API don't change.
- **Existing agents:** the store gains one column, added when an agent next starts. Their conversations may hold `start_agent` calls, which are only history.
- **Docs:** `docs/architecture.html` and `docs/interactions.html`, whose recorded conversations are taken again.
