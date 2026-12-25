# Proposal

[JEN-51](https://linear.app/reveer/issue/JEN-51) · Retrospective

## Why

When asked what a worker said, a parent sometimes answered before hearing from it. The evaluation credited the right number either way. Even when the worker did the right thing, jen could lose a final newline in its reply or hide the only copy of a command's output from its parent.

## What Changes

- Keep the reminder to answer a question promptly while a command runs. When only sub-agents are outstanding, say who is still working and stop there.
- Deliver a worker's nonblank reply exactly as written.
- Show the parent a preview of command results whether the job finished in the foreground or the background. Look up the names of the worker's own sub-agents when the view opens. A deleted one appears as `sub-agent`.
- Tell agents with workspaces to pass file contents in messages. Explain the workspace grant where the parent assigns it and how to quote a command where the parent sends it. Remove duplicate advice on waiting.
- Check who asked, answered and passed work on. Add tasks for recovering a receipt and exchanging files across two workspaces.

## Capabilities

### New Capabilities

None.

### Modified Capabilities

- `agent-loop`: the reminder after delivery and the text sent to a parent.
- `agent-delegation`: workspace guidance and what a conversation view shows.
- `model-port`: the job on a foreground result.
- `agent-evaluation`: checks of replies and handoffs, `audit` and `exchange`.

## Impact

`src/agent/` keeps the same tools, message routes, database schema and conversation pages. `view_sub_agent` uses the runtime's existing list of descendants to check ownership and find names. `scripts/eval/` applies the same checks to both builds in a comparison. Earlier scores still describe the checks in use when they ran.
