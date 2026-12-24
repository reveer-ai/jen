# Design

## Context

The [proposal](proposal.md) covers the failures that led to this change. References such as `662a4d:45` mean line 45 of `runs.jsonl` under the evaluation ending in `-662a4d`. Both sides of each comparison run the checkout's checks. The original baseline used the earlier checks.

## Goals / Non-Goals

Give an agent enough information to act on the work it delegated. Keep the decisions to delegate, wait, ask and answer with the model. Keep the existing tools, grants and message routes. This change introduces no shared workspace, routing rules or extra model calls.

## Decisions

### Make each handoff observable

In `662a4d:45` the parent did the arithmetic itself. In `62fd45:252` it even attributed the answer to the worker. Looking for `391` in both streams gave both runs credit. Instead, use the worker's own conversation to check that it answered while its command ran, and the parent's to check that it received the answer and then relayed it before the build result arrived. The recorder can receive different agents' events out of order. Text beside a tool call never reached the recipient (`ac1fc8:53`).

Use the same rule on `busy`, `question` and `relay`. The latter two also check for the requested facts and the shape of the work. A template triggered the scripted owner's response in `662a4d:217`. A writer echoed the facts in `b1cae1:111`. The checks can recognize those mistakes without judging the writing.

Two tasks put information outside the parent's reach:

- In `audit`, the only copy of a random receipt is in the worker's conversation. Check the exit code first, then look for that same receipt in the view and in the reply to the follow-up.
- In `exchange`, read the two originals and both copies directly from the workers' workspaces. Trace the bytes' route separately. A command can create a file and still fail (`0f4cf4:3`), a copy can arrive as base64 (`614e4e:186`), and a command can return before it finishes in the background. Require successful issuance and a successful operation on the peer file before crediting a worker's report.

### Remind the agent running the command

The reminder to answer now helped workers interrupted mid-command. It also encouraged parents waiting only on workers to answer for them. Keep the list of outstanding work after both ordinary delivery and `wait`. Append the reminder only when a job is still running and an owner or agent sent a nonempty message. In `781899`, `sub-busy` went from 13/30 to 30/30. The control asking the parent an independent question stayed at 30/30.

### Keep the text that was sent

In `779419:9` the worker included the final newline and jen removed it. The loop now uses the same reply reader as the checks. Join assistant messages without a separator and test for blankness only after joining. An all-whitespace turn still follows the empty-reply rules. The outbox, relay, inbox and adapter already carry the text intact.

The `exchange` check recognizes the exact report or its trimmed form on older builds (`6697a0:1161`). It follows each worker's outbox order. In `6697a0:341` West sent the same text before and after copying; only the second delivery proves the parent heard back after the copy. The file check still rejects a missing newline. Filler length still excludes surrounding whitespace.

### Show the work behind an answer

In the first `audit` screen all 20 parents looked in the right place. A background job appeared as a message, but a foreground job answered a call directly and the view skipped all tool results. Save the job ID alongside that result in the same transaction. The view can now show either path once, including when the call is on an earlier page. Guessing from output text could expose unrelated results. Copying the result into a message would deliver it twice.

The view uses `parent` for the viewer and the viewed agent's ID for its own words. It skips runtime notices and uses names for the next generation's senders and call targets. In `27aee4:152` both exposed a grandchild's address. Leave message bodies and command output intact: a string resembling an ID there could be part of the answer.

When a model addresses a sub-agent, save the name beside the call, outside its arguments. The conversation already in memory has the names in sender labels and the results of calls that return agent records. A fresh list at viewing time would lose deleted agents. Reading back to the original spawn could require the whole conversation. The stored name works on an isolated page, even for a call deleting the agent. The adapter sends the original arguments and output.

### Keep guidance where agents act on it

In `0f4cf4` workers ran a stray full stop in 100 of 472 commands sent in prose and none of 248 marked as code. General advice still let punctuation through (`ce9593`). Put the quoting hint on the message text. After that change, seven of 210 workers' tasks started without a required workspace. Explain that grant on `spawn_agent` itself. The next 210 had no omissions. This was a before/after observation; the grant wording was part of a combined comparison.

Only agents with workspaces get the hints. Shorter general instructions lost questions (`776dbe`), collecting replies before further assignments hurt both `exchange` and `relay` (`a91039`), and even a change to the view description coincided with fewer successful `question` runs (`de5f78`). Keep the general instructions, the view description and `wait`. The rule on when to wait already covers commands, so the workspace paragraph can omit its second copy.

## Risks / Trade-offs

- **Older conversations.** The two new fields are optional. A result with no job marker stays hidden, and a call with no target name shows `sub-agent`. Names can repeat. They are labels for the viewer; addressing still uses IDs. No migration or rewrite of saved conversations is needed.
- **Context and work per call.** The view still limits an item to a 200-character preview and the page to about 8 KiB. Naming addressed calls walks the history already loaded for the model and parses only results of agent-record tools. It costs no additional runtime requests.
- **Limits of the checks.** A successful operation mentioning the path and ticket is evidence of when the copy was made. It can miss an unusual shell program. In `6697a0:1151` the files were right, but verification was still pending at the report. The check counts the miss. Saved evaluations include transcripts; a later replay cannot independently recover the private files.
