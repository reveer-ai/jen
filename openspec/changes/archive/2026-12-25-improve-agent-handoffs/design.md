# Design

## Context

The [proposal](proposal.md) covers the failures that led to this change. References such as `662a4d:45` mean line 45 of `runs.jsonl` under the evaluation ending in `-662a4d`. Both sides of each comparison run the checkout's checks. The original baseline used the earlier checks.

## Goals / Non-Goals

Give an agent enough information to act on the work it delegated. Keep the decisions to delegate, wait, ask and answer with the model. Keep the existing tools, grants and message routes. This change introduces no shared workspace, routing rules or extra model calls.

## Decisions

### Make each handoff observable

In `662a4d:45` the parent did the arithmetic itself. In `62fd45:252` it even attributed the answer to the worker. Looking for `391` in both streams gave both runs credit. Instead, use the worker's own conversation to check that it answered while its command ran, and the parent's to check that it received the answer and then relayed it before the build result arrived. The recorder can receive different agents' events out of order. Text beside a tool call never reached the recipient (`ac1fc8:53`).

Use the same rule on `busy`, `question` and `relay`. The latter two also check for the requested facts and the shape of the work. A template triggered the scripted owner's response in `662a4d:217`. A writer echoed the facts in `b1cae1:111`. The checks can recognize those mistakes without judging the writing. Include the shared reply reader's source in each handoff task's hash, along with the delivery lookup where used, so a change to either is visible in comparisons.

Two tasks put information outside the parent's reach:

- In `audit`, the only copy of a random receipt is in the worker's conversation. Check the exit code first, then look for that same receipt in the view and in the reply to the follow-up.
- In `exchange`, read the two originals and both copies directly from the workers' workspaces. Trace the bytes' route separately. A command can create a file and still fail (`0f4cf4:3`), a copy can arrive as base64 (`614e4e:186`), and a command can return before it finishes in the background. Require successful issuance and a successful operation on the peer file before crediting a worker's report.

### Remind the agent running the command

The reminder to answer now helped workers interrupted mid-command. It also encouraged parents waiting only on workers to answer for them. Keep the list of outstanding work after both ordinary delivery and `wait`. Append the reminder only when a job is still running and an owner or agent sent a nonempty message. In `781899`, `sub-busy` went from 13/30 to 30/30. The control asking the parent an independent question stayed at 30/30.

### Keep the text that was sent

In `779419:9` the worker included the final newline and jen removed it. The loop now uses the same reply reader as the checks. Join assistant messages without a separator and test for blankness only after joining. An all-whitespace turn still follows the empty-reply rules. The outbox, relay, inbox and adapter already carry the text intact.

The `exchange` check recognizes the exact report or its trimmed form on older builds (`6697a0:1161`). It follows each worker's outbox order. In `6697a0:341` West sent the same text before and after copying; only the second delivery proves the parent heard back after the copy. The file check still rejects a missing newline. Filler length still excludes surrounding whitespace.

In `4583c9:244` both workers sent a UUID and newline and the parent got both intact. The control lost both newlines in `:160`. With the trimming explanation removed, `exchange` scored 140/150 against 139 and `question` 144 against 140. Neither change was significant. Exact delivery fixes the loss in transit. It cannot recover a newline the worker never sent (`:187`).

### Show the work behind an answer

In the first `audit` screen all 20 parents looked in the right place. A background job appeared as a message, but a foreground job answered a call directly and the view skipped all tool results. Save the job ID alongside that result in the same transaction. The view can now show either path once, including when the call is on an earlier page. Guessing from output text could expose unrelated results. Copying the result into a message would deliver it twice.

The view uses `parent` for the viewer and the viewed agent's ID for its own words. It skips runtime notices and uses names for the next generation's senders and call targets. In `27aee4:152` both exposed a grandchild's address. Leave message bodies and command output intact: a string resembling an ID there could be part of the answer.

When the view opens, call `GET /agents` once. The runtime lists all the viewer's descendants. Check that the requested agent is a direct child of the viewer before reading any conversation. Use the same list to name only that agent's own children on every page. The view can resolve a call even if the spawn result is on another page or was lost to an interruption. If the viewer supplied a name in place of an ID, the list also supplies the usual correction.

The first version kept a name for every child in its parent's database and added it to conversation pages. A label after deletion wasn't worth permanent storage and a change to the page format. The current list covers stopped agents. A deleted or unnamed child appears as `sub-agent` on both calls and sender lines.

Show the name, then only the message text or the numeric page position where applicable. Falling back to printing arbitrary arguments on a malformed call could reveal the address.

In `236e48:2` the parent saw exactly which case went to Cedar and which went to Elm. In `:43` it saw two messages without recipients and couldn't tell. The two recipients were visible in 30/30 views with the change and 0/30 without it. Checking the answers against the workers' inboxes, 30 vs 23 parents gave both assignments. All 60 leads chose the same order, so a guess could be right. This was a one-off prompt; its shared checks alone don't test the mapping.

In `1fd655`, we compared looking up names at view time with keeping them in the database (`68d2dc9`). Both builds recovered 30/30 receipts and showed both recipients in 30/30 assignment runs. Every answer matched the workers' inboxes. The shared checks scored 29 vs 30: in `:105` the lead tried to message `parent`, got a refusal and replied normally, all before the parent opened the view. Neither task showed a significant difference in pass rate, time or tokens. The unit test that opens the same view before and after deletion covers the accepted loss of a name.

### Keep guidance where agents act on it

In `0f4cf4` workers ran a stray full stop in 100 of 472 commands sent in prose and none of 248 marked as code. General advice still let punctuation through (`ce9593`). Put the quoting hint on the message text. After that change, seven of 210 workers' tasks started without a required workspace. Explain that grant on `spawn_agent` itself. The next 210 had no omissions. This was a before/after observation; the grant wording was part of a combined comparison.

Only agents with workspaces get the hints. Shorter general instructions lost questions (`776dbe`), collecting replies before further assignments hurt both `exchange` and `relay` (`a91039`), and even a change to the view description coincided with fewer successful `question` runs (`de5f78`). Keep the general instructions, the view description and `wait`. The rule on when to wait already covers commands, so the workspace paragraph can omit its second copy.

Drop the request to preserve whitespace in files. Without it, `245df7` had three runs with mismatched files against four with it. Both sides still lost final newlines (`:83`, `:352`). The differences in passes (129 against 136 on `exchange`, 131 against 138 on `question`, each of 150), time and tokens were inconclusive. The `question` agents have no workspace and see identical instructions and tools.

Keep the two sentences about private workspaces and passing file contents. In `23548c`, with them versus without them, `exchange` took 19.14 vs 19.73 seconds at the median (p=.016) and used 47,556 vs 48,829 tokens (p=.036). The pass counts were inconclusive: 135 vs 140 of 150 on `exchange` and 142 vs 138 on `question`. A worker can still search for a private file or start a long sleep and forget it (`:304`). The time and token savings, measured across all runs, justify the hint.

## Combined result

In `84933c`, before the switch to live names, the branch passed 640/660 against 598/660 on `main`. Showing the receipt accounted for 30 of the 42 extra passes (`:28` vs `:27`). Without `audit` it was 610 vs 598 of 630; on the original 20 tasks, 585 vs 576 of 600. Neither smaller difference was significant. In `sub-busy`, parents gave the answer before receiving it in 0 vs 11 runs. Two of those controls still passed by relaying the answer a second time (`:830,1095`).

`relay` fell from 28 to 21 of 30 (p=.042). The lead sometimes asked before hearing from the writer (`:373`); repeated questions could prompt the root to ask the owner several times (`:461`). A separate comparison on the same builds (`647ecb`) found 115 vs 105 of 150 (p=.240). Neither comparison had any worker text with surrounding whitespace on `relay`. Leave the general delegation instructions alone.

## Risks / Trade-offs

- **Older conversations.** A result with no job marker stays hidden. Names can repeat. They are labels for the viewer; addressing still uses IDs.
- **Context and work per call.** The view still limits an item to a 200-character preview and the page to about 8 KiB. Fetching the list replaces the lookup of one agent and costs more bytes on a large tree. The next view picks up changes to the tree.
- **Dating a copy.** For `write_file`, require the right path and exact contents. West reported a 36-byte write and then corrected it in `6697a0:772`. Both commands succeeded in `84ee90:114`, but only the second included the newline. For the common `printf` writes, distinguish a newline supplied by the format (`0f4cf4:283`) from a literal backslash in a `%s` argument. A later verification or redundant write can follow a correct report (`4583c9:29,42`).
- **Limits of the checks.** Other commands and edits are harder to date. Use the first successful operation showing the complete payload, or the last successful one mentioning the path and ticket if none shows the newline. This can miss a repair like `92bac8:479`, where a separate command appended just the newline. In `6697a0:1151` verification was still pending at the report. The check counts both as misses. The evaluation reads the actual files; a later transcript replay cannot recover them independently.
