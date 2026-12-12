# Proposal

[JEN-34](https://linear.app/reveer/issue/JEN-34) · Retrospective

## Why

Luna sometimes asks a question twice, holds an answer until a command finishes, or guesses the exact text of a file it just wrote. The investigation found four places where jen can give the agent better information at the point it chooses its next action.

## What Changes

- Tell a sender when to wait and that the reply may be a question to pass on.
- When work is outstanding, remind the agent to answer a question it can answer now and report the result separately.
- When all replies have arrived, explain how to return a ready result without assuming the work is complete.
- Show numbered lines after a small write so a later edit can use the text actually written.

## Capabilities

### New Capabilities

None.

### Modified Capabilities

- `agent-delegation`: the receipt for a successful `message_sub_agent`.
- `agent-loop`: the result of a completed wait and the reminder after an interruption.
- `agent-workspace`: the bounded preview in a successful `write_file` result.

## Impact

The change affects model-visible text in `src/agent/`. It uses the existing tools, message routes and stored results. Small writes add context tokens. The evaluation tasks and scoring stay the same so the [comparisons](../../../../edda/decisions.md#2026-12-12) remain comparable to `main`.
