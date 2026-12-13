# Tasks

## 1. The allowed models

- [ ] 1.1 Write `src/runtime/models.ts` (decision 1): `AllowedModel`, `BASE`, `MODELS` with luna, terra and sol and their `use` lines, terra's and sol's `evaluation` left empty until section 6, and `isAllowed`. Verify with a unit test that the IDs are exact and unique and the base is on the list.

## 2. The runtime

- [ ] 2.1 Refuse to start when `JEN_MODEL` isn't allowed, naming it and the allowed models, in `src/runtime/main.ts`. Verify with the runtime's startup test beside the existing ones for missing variables.
- [ ] 2.2 Names for sub-agents (decision 2): an agent's spawn requires `name`, 1 to 64 characters once trimmed and no control characters, kept as `jen.name`; drop the refusal of a sub-agent's name; read it back with the tree. Verify in `src/runtime/runtime.test.ts`: a missing, empty, too long or multi-line name refused with nothing created, siblings sharing a name, the name surviving a restart, and a sub-agent without the label described with `name` null.
- [ ] 2.3 Models chosen and offered (decisions 3 and 4): an agent's `model`, checked against its tree's offered models and kept as `jen.model`; the owner's `models`, checked against the list and the default and kept as `jen.models`; `model` from the owner and `models` from an agent refused; `describe` giving the resolved `model`; each agent started with its model as `JEN_MODEL` and its tree's offered models as `JEN_MODELS`. Verify in `runtime.test.ts` and `src/runtime/server.test.ts` against the fake Docker: each refusal with nothing created, inheritance two levels down, a removed model counting as unchosen, the default moving unchosen agents after a restart with a new `JEN_MODEL` and not chosen ones, and `JEN_MODELS` with the root's models or every allowed one.
- [ ] 2.4 Set each call's model from the caller (decision 3): resolve and cache it beside the caller's root, and pass it to `checkModelRequest` in place of `JEN_MODEL`. Verify in `server.test.ts` that a call from a sub-agent on sol reaches the stubbed provider with sol, whatever model it names, and a call from its sibling without a model with the default.

## 3. The agent

- [ ] 3.1 Read `JEN_MODEL` and `JEN_MODELS` into the identity in `src/agent/main.ts` and its identity reader, failing on a missing or malformed value. Pass both from the runtime's fakes and every test that starts an agent. Verify with the agent's identity tests.
- [ ] 3.2 What agents see (decision 5), in `src/agent/delegation.ts`: `spawn_agent`'s required `name` and its description, its `model` `enum` and description only when more than one model is offered, `You run on <model>.` in the instructions then, names in every result, and models in results only then. Verify in `src/agent/delegation.test.ts`: the schema and the instructions with one model and with three, a spawn without a name failing, a chosen model reaching the runtime, and with one model no `model` anywhere in tools, results or instructions.

## 4. The command

- [ ] 4.1 In `src/cli/settings.ts`, ask for the model again when it isn't allowed, listing the allowed models; and before any command starts the runtime, refuse a saved model that isn't allowed with the message in decision 6. Verify with `settings.test.ts` and `main.test.ts`: the answer refused and asked again, nothing saved meanwhile, the refusal with no runtime started, and `jen config` still showing the saved model.
- [ ] 4.2 Check every place in `src/cli/` that reads an agent's `name`, so roots are found by having no parent. Show a sub-agent's name, or its ID without one, and its model without the provider, dimmed, when it isn't its root's (decision 7), in `view.ts`. Extend `fake-runtime.ts` with names and models, saying beside it what the real runtime does that it doesn't. Verify with `view.test.ts`, `watch.test.ts` and `roots.test.ts`.
- [ ] 4.3 Check that the packed `jen-ai` holds `src/runtime/models.ts`, with `npm pack --dry-run`, and that an installed `jen` runs `jen config` with it, recorded in the pull request.

## 5. Evaluations

- [ ] 5.1 In `scripts/eval/`: `Task.models`, the root created offered only the side's model unless the task is offered every model, `CheckInput.agents` with each agent's `name` and `model`, and `allTasks` in the summary (decision 8). Verify with `run.test.ts` and `results.test.ts`.
- [ ] 5.2 Add `choose-model` to `tasks.ts` with its check (decision 8). Verify with `tasks.test.ts`: the check passing the tree in the spec's scenario, and failing a tree with one sub-agent, the `ready` job on terra, or the design on luna.
- [ ] 5.3 Write `scripts/eval/admitted.test.ts` (decision 8). Verify that it passes on committed results and fails, naming the model, on a fixture with no evaluation, a partial one, one without every task, sides on different builds, and a `worse` verdict.
- [ ] 5.4 Move `src/runtime/ui.live.test.ts` to `openai/gpt-6.2-sol`. Run the runtime, UI and command live checks on Linux with `JEN_LIVE_MODEL=openai/gpt-6-luna`, recorded in the pull request.

## 6. Evaluate

- [ ] 6.1 Run `npm run eval -- --against main --runs 30` on luna, every task, with only luna offered, and commit it. `main` can't choose models, so `choose-model` fails there and is read on this branch's side alone. Read every failure against `main`'s, and record what the comparison shows in `edda/decisions.md`. Stop and ask if any task comes out worse.
- [ ] 6.2 Run `npm run eval -- --model openai/gpt-6.1-terra --against-model openai/gpt-6-luna --runs 30` and the same for `openai/gpt-6.2-sol`, every task, and commit both. If neither has a task that comes out `worse`, name each in its `evaluation` in `models.ts` and run `npm test`. If one does, stop and ask the maintainer whether to drop the model or look into the task.

## 7. Docs and record

- [ ] 7.1 Update `README.md` and any view in `docs/` that describes spawning, the settings or the live view. Verify by reading each against the specs.
- [ ] 7.2 Update `edda/environment.md` where it describes the runtime's API, the settings, `JEN_LIVE_MODEL` and how a model joins the list. Verify with `grep -n "JEN_MODEL\|name\` is null\|sub-agent has no name" edda/environment.md` finding nothing stale.
