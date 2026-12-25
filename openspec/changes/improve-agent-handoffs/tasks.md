# Tasks

## 1. Measure the handoffs

- [x] 1.1 Run a fresh Luna baseline and inspect passing and failing transcripts. Keep all 600 runs in `662a4d`.
- [x] 1.2 Check the order of real requests and replies in `busy`, `sub-busy`, `question` and `relay`. Reproduce false passes in `scripts/eval/tasks.test.ts`.
- [x] 1.3 Add `audit` and `exchange` with deterministic checks and regression tests. Screen each on the base build, below 20/20 (`d7ec3c`, `52e013`).

## 2. Deliver replies and command results

- [x] 2.1 Restrict the answer reminder to running jobs. Check ordinary delivery and waits in `loop.test.ts` and compare `sub-busy` and controls (`781899`).
- [x] 2.2 Keep the job ID with a foreground answer. Test a result separated from its call and compare `audit` (`0faa73`).
- [x] 2.3 Preserve nonblank text through the outbox. Test blank responses and joined text, both forms of report delivery and a missing newline in a peer file.
- [x] 2.4 Name targets in the view. Test all five addressed calls across a page boundary, interrupted spawn, deletion, reopening and malformed arguments. Check that stored items and model arguments stay unchanged.
- [x] 2.5 Compare target names with the preceding build and inspect the views in the saved transcripts (`236e48`). Check both workers' inboxes against the parent's answer.
- [x] 2.6 Check the updated architecture and interaction views against a recorded conversation, including text beside a tool call.

## 3. Keep only the guidance that helps

- [x] 3.1 Compare general instructions and workspace guidance. Check the quoting and grant descriptions under both grants in `delegation.test.ts`.
- [x] 3.2 Isolate untrimmed delivery with its obsolete explanation removed, the message whitespace hint, then the private workspace hint. Compare `exchange` and `question` at 150 runs per side on Luna, inspect transcripts and record the decisions (`4583c9`, `245df7`, `23548c`).

## 4. Verify the combination

- [x] 4.1 Compare the finished build against `origin/main` at 30 runs per task and side on Luna, `--parallel 12` (`84933c`). Commit every evaluation. Recount with and without `audit` and on the original tasks. Check the `relay` loss separately at 150 per side (`647ecb`).
- [x] 4.2 Run `npm run check`, `npm test`, the model adapter, agent container and runtime live checks, and strict OpenSpec validation.
