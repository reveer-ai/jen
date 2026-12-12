# Design

## Context

[JEN-34](proposal.md) began as an investigation. The contract here is what jen tells the model at four decision points. The model can still choose the wrong action. The unit tests in `src/agent/{delegation,loop,workspace}.test.ts` check the feedback; the Luna runs measure what agents did with it.

## Goals / Non-Goals

Give the model the information it needs in the result or notice it is already reading. Keep the same grants, turn boundaries, inbox ordering, job lifetimes and exact-match edit semantics. Avoid new system instructions, task-specific rules or routing guesses.

## Decisions

1. **Delivery is not a reply.** The receipt tells the sender to wait unless it has independent work, and that it may need to pass on a question. Forcing a wait would prevent fanout. Changing recipient labels and describing ID formats did not reliably prevent invalid sends. The receipt alone improved `relay` from 73 to 86 passes in 100 runs per side (`0662df`, two-sided Fisher p = 0.035).
2. **An interruption can be answered independently.** The existing runtime notice lists outstanding work. When a non-empty agent message arrived, it now says to answer a question without waiting and report the result separately. Putting this in the tool description alone did not help. In `02b503`, workers that waited after the question fell from 22 to two; `sub-busy` passed 356/360 versus 337/360 (p = 0.00024).
3. **All replies arrived does not mean all work is done.** The last `wait` result says how to reply *when the result is ready*. Naming a recipient led some agents to address `parent` as a sub-agent. Unconditionally directing them to finish without tools led to missed writes (`bed91d`, lines 519 and 796). A writer may also need another message before it can finish (`f8e3e9`, line 788).
4. **Show the bytes just written.** After a successful small write, format its UTF-8 bytes with the same line numbering and long-line cutoff as a read. This costs no extra runtime request and cannot accidentally preview a later write. Telling agents to read first often caused a read of the wrong file. The preview improved `project` from 75 to 87 passes in 100 runs per side (`54fdf9`, p = 0.046).

## Risks / Trade-offs

- **Context cost.** Limit previews to nonempty files of at most 4 KiB and 100 lines. Median `project` tokens rose 30% in the focused comparison and 19% in the final full run.
- **Attribution.** The four changes together passed `relay` 256/300 versus 221/300 (`b2402e`, p = 0.00055). This comparison includes provider errors and cannot isolate the effect of the final `wait` wording. The unchanged check can accept a skipped handoff. In 248 versus 208 passes, a writer message reached the lead and the lead's reply reached the root before its first answer.
- **Residual failures.** The [full run](../../../../evals/2026-12-12T1302-a7b085/summary.json) had no provider errors and no significant per-task differences at 30 runs a side. Six `relay` failures, one literal edit miss and one sequential command pair remain. The [decision log](../../../../edda/decisions.md#2026-12-12) records the discarded alternatives and transcript references.
