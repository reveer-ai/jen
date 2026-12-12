# Tasks

## 1. Delegation and interruptions

- [x] 1.1 Trace baseline failures in `13f4ad` and compare the new delivery receipt with `main`. Check the receipt in `delegation.test.ts` and the question route in `0662df`.
- [x] 1.2 Update the outstanding-work reminder and check both interruption and partial delivery in `loop.test.ts`. Count delayed answers in `02b503`.
- [x] 1.3 Condition the last wait's guidance on a ready result. Check its placement in `loop.test.ts` and verify the requested writes in `instruction` in `a7b085`.
- [x] 1.4 Describe receipt, reply and wait timing in `docs/interactions.html` and compare against the message order in the recorded runs.

## 2. Workspace feedback

- [x] 2.1 Return numbered lines after small writes. Check the preview against `read_file` and verify empty, boundary and over-limit writes in `workspace.test.ts`.
- [x] 2.2 Document the preview bounds in `docs/architecture.html` and compare edit misses and token costs in `54fdf9`.

## 3. Integrated verification

- [x] 3.1 Run `npm run check` and `npm test -- --maxWorkers=2` across the combined implementation.
- [x] 3.2 Compare all 18 tasks on Luna with `npm run eval -- --against main --runs 30 --parallel 8`. Verify the retained source matches `a7b085` and record remaining failures and rejected candidates in `edda/decisions.md`.
