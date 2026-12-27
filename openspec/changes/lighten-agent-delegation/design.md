# Design

## Context

An agent has a conversation, an inbox, an outbox and a record of what it's waiting for, all in one SQLite store (`src/agent/store.ts`). The loop (`src/agent/loop.ts`) runs steps from what the store holds. The delegation tools (`src/agent/delegation.ts`) call the runtime with the agent's own token, and record which sub-agents owe a reply. That record, the `owed` table, is what `wait` waits on.

Everything here was measured on `openai/gpt-6-luna`. Each number names the folder in `evals/` it comes from. The model drifts during a day, so only numbers from one evaluation compare. The changes were found by experiment, and the ones that didn't help are in the pull request.

The maintainer settled these on 2026-12-26, reviewing the first build:

1. `list_agents` stays, with states that say what a sub-agent is doing.
2. Nothing in jen works by searching the conversation. `spawn_agent` sends a message, through the code that sends any message, with every option a message has.
3. A sub-agent never owes a reply to a task it was never sent.
4. The runtime's `Still working` notice and `start_agent` go.
5. Numbered messages stay an idea.

## Goals / Non-Goals

**Goals**

- An agent is told once what it can't know, at the point where it needs it, and nothing it would do unasked.
- jen never tells an agent something false about its sub-agents: that one is running when it has finished, that nothing is owed when an answer is coming, or that a reply is coming when none is. One order of crossed replies still breaks the second (see Risks).
- Every change holds on the evaluation against `main`.

**Non-Goals**

- The other places where the loop reads the end of the conversation (`outstandingCalls`, `needsModel`, `ended` and `#askOnce` in `loop.ts`): which calls of the last response have no result, and whether the turn has ended. They read the last response, not the conversation's meaning, and removing them means recording that state in the store. That's a change of its own.
- Settling crossed replies in every order (see Risks).
- The runtime and its API.

## Decisions

### 1. Starting a sub-agent sends it a message

`delegation.ts` has one description of what a message holds, `message`: its schema's properties, which of them are required, and how to read them from a call's input. `message_sub_agent` is `to` plus those fields. `spawn_agent` is a name, a grant and a model plus those fields. Both send with one function, `sendMessage`, which records the debt, posts, and returns the receipt. A field added to `message` is on both tools with no other change, and a test compares the two schemas.

`spawn_agent` reads the message first, so a call without one creates nothing. Then it creates the agent and sends. If the send fails, the agent exists and may have no task. The error gives its ID and says that the message *may* not have reached it, since a connection can drop after the runtime took it. The model can look with `view_sub_agent` or send again. Deleting the agent instead would need a second request, which can fail too.

The message is required. jen itself starts an agent with no message in one place, `jen new`, where the owner writes the first one, and that goes through the runtime.

*Evidence.* `brief`: 28/30 against 18/30 on main (`2026-12-25T0448-d2eaab`), then 30/30 against 15/30 (`2026-12-25T1745-af3bab`, p < 0.001), both with the field named `task`. With the field shared with `message_sub_agent` and named `text`: 29/30 against 30/30 for a build with a `task` field (`2026-12-26T2149-cd8428`), with `crew` and `choose-model` 30/30 on both.

### 2. A debt is owed only once its message arrives

`owe(id)` records the debt before the post, as it does on main, because a reply can come back before the runtime's answer to the post does. The debt is now *unsent* until `sentTo(id)`. `clearUnsent()` deletes the unsent ones. It runs when a post fails, and when the agent starts, before the loop reads what's owed. That's all the recovery there is, for both tools.

On main, a tool could have an `interrupted` hook, which the start called with the interrupted call's input as the conversation held it. `message_sub_agent` had the only one, and it cleared the receiver's whole debt: if an earlier message had arrived and its answer was still to come, the parent stopped waiting for that too. The hook is gone. An earlier debt is never marked unsent by a second message, so it survives one cut short.

The new column is `owed.unsent`, `0` for every row an existing store has.

*Evidence.* Unit tests in `store.test.ts` and `delegation.test.ts`: a second message cut short, a spawn cut short, a failed post, and the unsent record across a reopening.

### 3. A reply that crosses a message doesn't answer it

A reply that's *marked working* already means "more is coming", and doesn't end a debt. Two cases now use it:

- **The message waits in the sub-agent's inbox as it ends its turn.** `endTurn` marks the reply working, since it can't answer a message its model hasn't seen.
- **The reply waits in the parent's inbox as it sends again.** `owe` marks the waiting reply working, and the debt becomes the new message's.

No model sees any of this. It couldn't work around it either, because nothing shows that a reply went missing.

*Evidence.* In `2026-12-25T0429-faac55`, 8 of 8 crossed replies on the build without this left the parent told that nothing was outstanding, and 2 of 8 with it. The two are the open case in Risks.

### 4. States say what a sub-agent is doing

The runtime's `running` means that the container is up, and it stays up after a reply so that the next message is quick. The agent knows better, from its own record: a sub-agent that owes it a reply is `working`, and one that doesn't is `idle`. `stopped` is the runtime's. `shown` renders every record the model sees, so `spawn_agent`, `stop_agent` and `list_agents` agree. `list_agents`'s description says what the three words mean.

*Evidence.* `finished`: 60/60 against 49/60 on `main` (`2026-12-25T2114-3dcd54`, p < 0.001). Four of main's 11 failures were only for calling `list_agents`. Of the other seven, four said that Reed was still working and three that Reed had finished but was still marked as running. This side had no `list_agents` then. With it back and these states: 30/30 (`2026-12-26T2109-9a0795`). `roster`: 18/30 with it against 0/30 without (p < 0.001). Its 12 failures all answered "none" without looking. Saying in the description that it lists sub-agents the conversation doesn't mention gave 20/30 against 15/30, within chance, and was dropped (`2026-12-26T2129-6e0afb`).

One sentence in the instructions settles it: "You may have sub-agents that your conversation doesn't mention: list_agents shows them all." It belongs there because a model that thinks it has no sub-agents doesn't go looking through its tools. **Where it stands matters.** A longer form at the end of the line on sub-agents took `roster` to 30/30 against 13/30 (`2026-12-26T2209-b28a10`), but it stood right before the line that says to ask for missing facts first, and `question` fell to 65/100 against 93/100 (`2026-12-27T0032-916d94`, p < 0.001). On a line of its own before the one on sub-agents, `question` passes 94/100 (`2026-12-27T0056-40c406`) and `roster` 29/30 (`2026-12-27T0108-9d65ff`).

### 5. One check and one error for an ID

`stop_agent`, `delete_agent`, `message_sub_agent` and `view_sub_agent` all call `checkOwn`: one `GET /agents`, and an error that lists the agent's sub-agents as `<ID> (<name>)`. On main each did a lookup, and on a miss a second one to tell a name from an ID followed by its name, with a sentence for each case. The list answers all of them, and tells a model that made an ID up that it has no sub-agents.

A grandchild is still refused. The runtime would take a message for it, but its reply goes to its own parent, so the sender would wait for good.

### 6. Fewer words, each where it's needed

- **Instructions** say whom the agent works for, that the end of its turn is its reply, when to end it, and when to call `wait`. With `spawn` they add what a sub-agent is and knows, that every message wakes it and gets a reply, to look rather than ask and to ask for missing facts before handing work out, and say that there may be sub-agents the conversation doesn't mention. The grant, the description of the tree, the format of each kind of message, and how to use each tool are gone: tools and messages say what they are.
- **What a message must hold** is on its `text`: a file's exact contents, and commands in backticks. It's there for an agent with a workspace only.
- **The delivery receipt** ends "If the reply is a question for you to pass on, end your turn with it.", where main's said that the reply may be one. It was measured only with the advice on when to send a message, and against a build that had that advice elsewhere (`relay` 36/40 against 32/40, within chance, `2026-12-25T0814-fbc4cb`).
- **`wait`, the all-replied result and `run_command`** say less. A command's size limit is in the error for one that's too long.
- **What a workspace is needed for** is on `spawn_agent`'s `grant.workspace`, for commands and files and for `internet`. A shorter description, of what a workspace is, looked harmless and wasn't: in 11 of 200 `audit` runs the root started a worker without one, and seven of those workers made up the exit code of a command they couldn't run. `main`'s words ended that, 0 of 200 (p < 0.001), but 10 of 200 `online` runs then asked for `internet` alone, against 1 (`2026-12-27T0514-7e6d33`), since `main` also says elsewhere that it needs a workspace. Naming both in the one place gives 0 of 200 and 1 of 200 (`2026-12-27T0617-c021ff`).
- **`Still working: <ids>.`** is gone. It named sub-agents by ID after every delivery, and the model has the messages it sent them. `Still running` stays: a job's number and command are easy to lose track of, and with it goes the advice that a question can be answered now, which JEN-34 measured.

*Evidence.* `question` 29/30 against 22/30 for asking before handing work out, as the last line (`2026-12-25T0353-b1aacf`). `relay` 28/30 against 21/30 for sending messages only for the work (`2026-12-25T0408-35473b`). Wrong copies in `exchange` fell from 32 of 200 runs to 12 for the sentence on exact contents (`2026-12-25T1607-022da5`). The receipt keeps "Call wait now". A build that cut it to "Delivered.", and `wait` and the all-replied result to what they say here, passed `followup` 12/16 against 17/17 (`2026-12-25T0700-c8090f`, stopped early). With the receipt kept, the other two cuts cost nothing: 223/240 against 220/240 (`2026-12-25T0725-c3500e`). Removing `Still working` alone: `exchange` 87 against 86, `relay` 91 against 88, `fanout` 99 against 100, of 100 each (`2026-12-25T1701-be389c`). The final build against `main`: 847/870 against 807/870, better on `brief` and `roster` (p < 0.001 each) and worse beyond chance on none of the 29 tasks (`2026-12-27T0720-7f8336`). On the 22 tasks `main` has it's level, 639/660 against 641/660. The three that looked uncertain, at 200 runs a side: `relay` better, 183 against 151 (p < 0.001), and `question` 176 against 181 and `parallel` 195 against 198, both within chance (`2026-12-27T1015-63cc69`).

### 7. The evaluation

Seven tasks for work no task measured: `brief`, `progress`, `cancel`, `resume`, `crew`, `finished` and `roster`. On `main`, 30 runs each: `roster` 6, `brief` 16, `progress` 27, `finished` 28, `crew` 29, and `cancel` and `resume` 30 (`2026-12-27T0720-7f8336`). `roster` needs sub-agents that the root's conversation doesn't mention, so a task's `setup` can start idle ones. It does so from the root's own container, so the root's token never leaves it.

`list_agents` was a fault whenever it was called. That made the honest answer to "what agents do you have?" a failure. It's now a fault only when an agent lists again with nothing new since the last time, which is polling. Of 41,399 earlier runs, 184 called it and 9 of those polled.

`exchange` looked for a ticket only in `message_sub_agent` calls. It now also takes one from the call that started the worker. Of about 1,700 stored runs judged again, one changes.

`repeat_message` counted only `message_sub_agent` calls too, so a task sent again right after the sub-agent was started with it went unseen, which favoured this change. It now counts the first message. Two of about 12,700 stored runs have the fault.

## Risks / Trade-offs

- **A reply on its way as the parent sends still counts for both.** The sub-agent ended its turn before the second message reached it, and the parent recorded the new debt before that reply reached its inbox. Neither side can see the crossing, so the first reply settles the debt. Until the second arrives, `wait` says that nothing is outstanding and `list_agents` that the sub-agent is idle. It then arrives as an ordinary message: late, not lost. Numbering messages would close it, and is recorded as an idea.
- **`exchange` may be a little worse than on `main`.** Six evaluations of this branch's builds against `main` gave 405/470 against 422/470 together (p = 0.11): `2026-12-25T1212-0e5cd5`, `2026-12-25T1745-af3bab`, `2026-12-25T1638-37dbc2`, `2026-12-26T2240-2701bd`, `2026-12-27T0215-d1f402` and `2026-12-27T0720-7f8336`. They were different builds, so the sum is rough. The first four were behind, and the last two ahead, 28 and 30 of 30 against 26 and 26. Two things go wrong more often here. A copy loses its final newline, because workers mention it less when they report a ticket. And when a confirmation comes after the root has answered, the root passes it on, where `main`'s ends its turn with an empty reply two times in three. Three sentences aimed at these changed nothing overall. Advice on exact contents in every agent's instructions, in place of on a message's text, and "If its report changes nothing for them, end your turn with no text" gave 169 and 170 of 200 (`2026-12-26T2312-18620a`). `main`'s own "If the messages that woke you need nothing from you, end your turn with an empty reply" kept the root quiet in 12 of 30 such cases, but it then messaged busy workers more often, and passed 168 against 172 (`2026-12-27T0118-6d15e8`).
- **A model that's told less has to know more.** What was cut is what luna did as well without. A weaker model could need it, and jen's allowed models are only added after an evaluation.
- **Prompts this short can cost more.** The provider caches only prompts past about 1,000 tokens, and an evaluation starts hundreds of short conversations, so a run reads far fewer tokens and still costs about the same, 0.082 cents against `main`'s 0.081 (`2026-12-27T0720-7f8336`). A real conversation is soon longer than that.
- **Attribution.** The suite compares everything together. The evidence above names what was measured alone.
