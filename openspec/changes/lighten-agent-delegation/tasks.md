# Tasks

The changes were found by experiment, so most of this was built before it was written down. The evidence is in [design.md](design.md) and `evals/`.

## 1. What a sub-agent owes

- [x] 1.1 Keep a debt unsent in the store until its message arrives, with a column added to an existing store, clear the unsent when a post fails and when the agent starts, and drop the `interrupted` hook (design 2). Verify with `store.test.ts`, `loop.test.ts` and `delegation.test.ts`: a failed post, a message that arrived and is still owed a reply after a restart, a message cut short, a second message cut short with the first still owed, a batch of sends stopped twice, and a reopened store.
- [x] 1.2 Mark a reply working when a message waits as the turn ends, and one that waits in the inbox when its sender is sent another (design 3). Verify with `store.test.ts`: each case, and that an empty message doesn't count.

## 2. The tools

- [x] 2.1 Describe a message's fields once and send every message with one function, and have `spawn_agent` take those fields and send (design 1). Verify with `delegation.test.ts`: the two schemas compared, the message posted alike by both, no agent created without a message, a send that fails naming the new agent, and a spawn cut short. Show the message in jen's live view, verified by `watch.test.ts`.
- [x] 2.2 Show each sub-agent as `working`, `idle` or `stopped`, remove `start_agent`, and offer in `grant` only what the agent has (design 4). Verify with `delegation.test.ts`.
- [x] 2.3 Make one check and one error for a sub-agent's ID (design 5). Verify with `delegation.test.ts`: a name, a parent, a grandchild, an agent with no sub-agents, and a sub-agent deleted before the post.

## 3. What an agent reads

- [x] 3.1 Cut the instructions, the descriptions of `wait`, `run_command`, `stop_command` and `view_sub_agent`, the delivery receipt, the all-replied result and the runtime's message (design 6). Verify with the tests in `delegation.test.ts`, `loop.test.ts` and `workspace.test.ts` for what each must still say, and by evaluation.

## 4. The evaluation

- [x] 4.1 Add `brief`, `progress`, `cancel`, `resume`, `crew`, `finished` and `roster`, and let a task start idle sub-agents of the root's before its first message (design 7). Verify with `tasks.test.ts`, a pass and each fault of each check. 5.2 runs each on `main`.
- [x] 4.2 Count as a `list_agents` fault only a call with nothing new since the last. Verify with `run.test.ts` and by judging the stored runs again.
- [x] 4.3 Count a sub-agent's first message as one sent to it, in `exchange`'s check and in the `repeat_message` fault. Verify with `tasks.test.ts` and `run.test.ts`, and by judging the stored runs again.

## 5. Verification

- [x] 5.1 Run `npm run check` and `npm test`.
- [ ] 5.2 Run every task against `main`, 30 runs a side, and commit the results to `evals/`.
- [x] 5.3 Run the live checks of what changed, which are all but the UI's and the machine's: runtime, workspace, model, container, sandbox and the `jen` command.
- [ ] 5.4 Update `docs/architecture.html` and `docs/interactions.html`, and record the interactions page's conversations from 5.2's runs. Verify by reading each against the specs.

## Workflow follow-up

- When this is archived, `agent-delegation`'s Purpose still names starting sub-agents among its tools, which a delta can't change. Drop the word then.
