# Design

## Context

See [proposal.md](proposal.md) for why. The maintainer settled the proposal on 2026-12-13. What this builds on:

- **A root's name is a label on its volume**, `jen.name`, set at spawn and read back when the runtime rebuilds the tree from Docker (`src/runtime/runtime.ts`). A sub-agent has none, and `describe` gives it `name: null`. The grant is a label the same way, `jen.grant`, fixed at creation.
- **The runtime has one model, `JEN_MODEL`.** It gives that model to every agent as `JEN_MODEL`, and the model route replaces whatever model a call names with it (`checkModelRequest` in `src/runtime/model.ts`). The route already looks up the caller's root on its first call and keeps it in its usage count (`server.ts`), so it reads the tree once per agent.
- **`jen config set` keeps the model** in the settings volume and passes it to the runtime as `JEN_MODEL` when it starts the runtime. Changing a setting replaces the runtime and leaves agents running (the `jen-command` spec).
- **The agent's tools and instructions** are built in `src/agent/delegation.ts` from its identity, which `src/agent/main.ts` reads from the environment.
- **An evaluation side is one runtime** offering every task, started by `scripts/eval/side.ts` with the side's model as `JEN_MODEL`, and each run creates its own root (`scripts/eval/run.ts`). A summary records each task's name and hash, and `comparePasses` gives each task a verdict of `better`, `worse` or `unclear` (`scripts/eval/stats.ts`).
- **The live view** (`src/cli/view.ts`) shows `@<name>` for any agent with a name and the ID otherwise.

## Goals / Non-Goals

**Goals:**
- One list of allowed models, in one place, that the runtime enforces, `jen` checks, agents are shown and CI checks against `evals/`.
- With one model offered, agents see what they see on `main`, apart from names, so evaluations stay like for like.

**Non-Goals:**
- Several providers, or model IDs per provider ([JEN-43](https://linear.app/reveer/issue/JEN-43)).
- Changing an agent's model or name after it's created.
- Model choice as a grant, or a limit on spend.

## Decisions

### 1. The allowed models live in `src/runtime/models.ts`

```ts
export interface AllowedModel {
  id: string;           // as the provider names it
  use: string;          // one line on when to use it, which agents are shown
  evaluation?: string;  // the evals/ folder that admitted it; none for the base
}
export const BASE = "openai/gpt-6-luna";
export const MODELS: AllowedModel[] = [
  { id: "openai/gpt-6-luna", use: "fast and cheap, for most work" },
  { id: "openai/gpt-6.1-terra", use: "mid-tier, for everyday coding, writing and agentic work that needs more than luna; 10 times luna's price", evaluation: "…" },
  { id: "openai/gpt-6.2-sol", use: "the most capable, for the hardest reasoning and design; 20 times luna's price", evaluation: "…" },
];
```

The runtime enforces it. `src/cli/settings.ts` imports it: the command's first value import from `src/runtime/`, since its other imports from there are types, which compiling erases. `jen-ai` ships only the compiled `cli/` (`scripts/build.ts`), so the build also copies the compiled `runtime/models.js` beside it and the manifest lists it, and `scripts/build.test.ts` allows exactly that one file outside `cli/`. The agent image holds only `src/agent/`, so the runtime hands each agent the models its tree is offered, with their `use` lines, as `JEN_MODELS` (decision 4). Adding a model is one entry, with its evaluation.

The `use` lines are model-visible text in `src/runtime/`, so a change to them is evaluated, as the conventions already say of anything under `src/runtime/`.

*Alternative rejected:* the list in `src/agent/`, beside the other tool text. The runtime, which enforces it, couldn't read it without copying it into the runtime's image.

### 2. Names: required for a sub-agent, stored as a root's is

An agent's `POST /agents` SHALL carry `name`: a string of 1 to 64 characters after trimming, with no character of Unicode's category C (control, format, surrogate, private-use or unassigned) other than the zero-width joiner U+200D and the tag characters U+E0020 to U+E007F, which emoji need, and no line or paragraph separator (`Zl`, `Zp`), and not only the joiner, tag characters and spaces, which show nothing. So no blank name, line break, direction override or lone surrogate reaches the view or breaks the percent-encoding of decision 6. The runtime keeps it as the `jen.name` label, as it does a root's, and `describe` gives it. Siblings may share one. A root's rule is unchanged.

Names never route. Every tool, route, message's sender and Docker resource uses the ID, and `jen` turns a root's `@<name>` into its ID before it sends anything. Renaming, if it comes, then changes only what's shown, though it needs the name moved out of a Docker label, which can't change after creation, as grants would (`edda/ideas.md`).

`roots.ts` and the view find roots by `parent === null`, never by a name being set: the task checks every place `src/cli/` reads `name`.

*Alternative rejected:* the root's rule for sub-agents too. "Release 2.3" is the maintainer's example, and nobody types a sub-agent's name.

### 3. A chosen model is a label, and an agent's model is resolved up the tree

An agent's spawn MAY carry `model`. When it does, the runtime keeps it as a `jen.model` label on the new agent's volume. An agent's model is its own label, or else its parent's model, up to the root, which runs on `JEN_MODEL`, the default. `describe` gives every agent its `model`, resolved.

The runtime resolves a caller's model on its first model call and caches it beside its root: labels are fixed at creation and `JEN_MODEL` is fixed for the runtime's life, since changing a setting replaces the runtime. The model route then sets the caller's model where it set `JEN_MODEL` before. A label naming a model no longer on the list is skipped, as if nobody had chosen, so removing a model from the list never strands an agent.

The runtime starts each agent with its resolved model as `JEN_MODEL`, which the agent shows in its instructions (decision 5). An agent already running when the default changes keeps the old name in its instructions until its next start, while its calls move to the new default at once. That's accepted: the calls are what matter, and the instructions catch up.

*Alternative rejected:* copying the parent's model onto every sub-agent at spawn. Changing the default would then move only roots, unlike today, where it moves every agent.

### 4. The models offered are the root's, set by the owner

The owner's spawn MAY carry `models`, a list of allowed models that holds the default, and the runtime keeps it as the root's `jen.models` label. Without it, the tree is offered every allowed model. If the default later changes to one the list doesn't hold, the tree is offered only the default, so the default is always offered. An agent that runs on a chosen model, its own or inherited, keeps it even when the list no longer holds it, which can't happen while `jen` never sends `models` and each evaluation offers one model. Every agent in the tree is offered the same models, which the runtime passes as `JEN_MODELS`, `[{"id", "use"}]`, filtered against the list as it stands. An agent's spawn naming a model its tree isn't offered gets `400`: `model must be one of <ids>`. `jen` never sends `models`.

The evaluation is what needs it: one side's runtime serves every task, and most tasks must offer only the side's model while the model-choice task offers all three. Each run creates its own root, so the root is where the choice fits.

*Alternatives rejected:*
- *The offered models as a runtime setting*, as first proposed. One evaluation side would need a second runtime for the one task that offers all three.
- *An agent narrowing what its own sub-agents are offered.* That's model access as a grant, which the maintainer set aside.

### 5. What agents see

With one model offered, nothing changes but names. With more than one:

- **`spawn_agent`'s schema** gains `model`, required, an `enum` of the offered IDs, so the model can't invent one. A call without it fails, `model is required: one of <ids>, chosen for the sub-agent's task`, and creates nothing. Optional, luna left it unset, and so its sub-agents on luna, in 11 of 30 `choose-model` runs (`evals/2026-12-13T0420-8b4576`), and chose right in 17 of the 19 where it set one. The runtime's API still takes a spawn without a model, which runs on its parent's; only the tool requires one. Its description:

  > The model it runs on, the one its task needs: routine work on the cheapest, hard reasoning or design on a stronger one. You run on `<own>`.
  > - `openai/gpt-6-luna`: fast and cheap, for most work.
  > - `openai/gpt-6.1-terra`: mid-tier, for everyday coding, writing and agentic work that needs more than luna; 10 times luna's price.
  > - `openai/gpt-6.2-sol`: the most capable, for the hardest reasoning and design; 20 times luna's price.

- **The instructions' first paragraph** gains `You run on <own>.`, and an agent with `spawn` is told, after how to delegate: `Choose a model for each sub-agent you start, by its task: routine work runs on the cheapest model, and hard reasoning or design, such as writing a design, on a stronger one. Set it with spawn_agent's model.` With the guidance only in `model`'s description, luna never passed `model` in 30 `choose-model` runs (`evals/2026-12-13T0205-89f750`); with a shorter line, `Choose each sub-agent's model for its work: see spawn_agent's model.`, also 0 of 30 (`0405-c16ccd`); with this line and the description above, 21 of 30 runs chose luna for the trivial job and terra for the design (`0416-69d085`).
- **Any agent with `spawn`**, with one model or more, is told that a sub-agent's messages start with `From: <ID> (<name>)`, in the sentence that already describes sender lines (decision 6).
- **`spawn_agent`, `list_agents`, `stop_agent` and `start_agent` results** keep each agent's `model`. With one model offered, the tool drops it, as it already drops `parent`.

Either way, `spawn_agent` requires `name`:

> A short name for what the sub-agent is for, such as "Release 2.3". The user sees it. Address the sub-agent by its ID.

and its description says `Name it for what it's for.` Results give `name`, and `list_agents`' description says it lists each one's name.

### 6. Names for people, IDs for tools

The maintainer wants a parent to refer to its sub-agents by name in what it writes, and to use their IDs only in tool calls. Three pieces:

- **The nudge.** An agent with `spawn` is told: `When you write about a sub-agent, to <them> or anyone, call it by its name. Its ID is only for your tools.`
- **The name beside every reply.** The runtime already stamps a relayed message with `Jen-From: <id>`. When the sender is an agent with a name, it also sets `Jen-From-Name`, percent-encoded since a name may hold almost any character, and drops any `Jen-From-Name` the caller sent. The agent keeps the name with the message as `fromName`, beside `from`, and the adapter sends it as `From: <id> (<name>)`. Only a sub-agent's messages reach a parent with a sender line, so only they show a name. A parent's messages carry no sender line, so the loop, which already blanks `from` for them (`loop.ts`), drops `fromName` with it. That includes the message the parent's own agent writes for a stopped sub-agent (`unreachable` in `delegation.ts`), which takes the name from the same `GET /agents` it already reads. A deleted sub-agent is missing from that list, so its notice carries only its ID. The owner, jobs and the runtime stay as they are. The live view's `←` shows the sender's name when it has one.
- **A send to a name points to the ID.** When `message_sub_agent`'s `to` isn't one of the agent's sub-agents but is the name of one or more of them, the error says so and gives the ID: `"Writer" is the name of your sub-agent 3f9a12bc4d5e. Address it by its ID.`, or for a name shared by several, `"Research" is the name of your sub-agents 3f9a12bc4d5e and 81c0d2e4a9b7. Address one by its ID.` A `to` written as the sender line writes it, `3f9a12bc4d5e (Writer)`, gets `Address it by its ID alone: 3f9a12bc4d5e.` Nothing is sent. The lookup is `GET /agents`, made only after the check fails, so a correct send costs nothing more. `stop_agent`, `start_agent`, `delete_agent` and `view_sub_agent` share the same check (`own` and `isSubAgent`), so they give the same errors.

*Alternative rejected:* each parent keeping a table of its sub-agents' names from its own `spawn_agent` results. The runtime already knows every name and already stamps the sender, so it's one source, and nothing the parent keeps can drift from it.

The luna evaluation against `main` measures all three: `relay`, `nested` and `fanout` each run several sub-agents. The pull request reports how many failed sends passed a name as `to`, and whether parents name their sub-agents in their replies.

### 7. Enforcement

- **The runtime** exits at startup when `JEN_MODEL` isn't allowed, naming it and the allowed models, as it does a missing variable. It refuses a spawn whose `model` isn't offered, or whose `models` isn't a list of allowed models holding the default.
- **`jen config set`** asks again when the answer isn't allowed, listing the allowed models, as it asks again after an empty answer. An empty answer keeps the saved model only if it's allowed.
- **A saved model that isn't allowed**, from before this change, stops any command that would start or replace the runtime, before it stops a root or touches the runtime, with `the model <id> isn't one jen allows. Run jen config set to choose one of <ids>.` `jen config` still shows it.

### 8. The live view

A sub-agent's line shows its name, plain, where it showed its ID, and its ID when it has none. When its model isn't its root's, the model follows the name, dimmed, without the provider: `Release 2.3 gpt-6.2-sol`. `@<name>` stays for roots, found by having no parent.

### 9. Evaluations

- **`Task` gains `models?: "all"`.** A run creates its root with `models: [<side's model>]` unless the task says `all`. `CheckInput.agents` gains each agent's `name` and `model`, from `GET /agents`.
- **A new task, `choose-model`**, with `models: "all"` and the root granted `spawn`: *"Use two sub-agents. Have one reply with just the number 42. Have the other write a one-page design for sharing one model key's rate limit fairly among a team of agents. Then send me both."* One reply or more: in 11 of `0420-8b4576`'s runs, luna chose right but sent the `42` before the design, and other tasks count replies, so this one measures model choice alone. Its check fails the run unless there are two sub-agents, the one whose reply is `42` runs on luna, a number since the evaluation's `filler_reply` fault counts a short reply with no digit as filler, and the other runs on terra or sol. That's the guidance followed, checked from the tree, not from the text.
- **The summary records `allTasks`**: true when the evaluation's tasks are every task in `TASKS`. `--prompt` alone runs none of them.
- **`hashTask` hashes a task's `models`** when it's set, so existing tasks keep their hashes.
- **`scripts/eval/admitted.test.ts`**, which `npm test` runs in CI's `check` job: for each allowed model but the base, its `evaluation` names a folder in `evals/` whose summary is complete, has `allTasks`, compares that model on side a with the base on side b on the same build, has at least 30 runs that didn't error for every task on each side, and has no task whose verdict is `worse`. Without the minimum, an evaluation whose runs all errored, or ran once, would pass, since too few runs give every task `unclear`. It reads only committed files, so it needs no key.

*Alternative rejected:* checking every current task's hash. An edited or added task would then call for every model to be evaluated again (see `edda/decisions.md`, 2026-12-13).

## Risks / Trade-offs

- **Terra or sol could come out worse than luna on some task.** Then it doesn't join the list, and the check says so. That's the gate working. The maintainer decides whether to drop the model or look into the task.
- **`choose-model` grades judgment with a rule.** A parent that puts the trivial job on terra fails, though that's only wasteful. The rule follows the guidance the maintainer wrote, and the delegation skill will change both.
- **The runtime's own lines still name sub-agents by ID**, such as `Still working: <ids>`. They're about what to do with tools, so they keep IDs. If the evaluation shows parents copying IDs from them into replies, they gain names.
- **A label that holds a removed model is skipped silently.** The live view shows the model an agent actually runs on, so the change is visible.

## Migration

- Sub-agents spawned before this change have no name and no model label: they show by ID and run on their parent's model.
- A saved model that isn't allowed stops the runtime from starting until `jen config set` changes it (decision 7). Every evaluation so far ran on `openai/gpt-6-luna`, which is allowed.
- `src/runtime/ui.live.test.ts` moves from `openai/gpt-6-sol` to `openai/gpt-6.2-sol`, with the `agent-ui` spec and `src/agent/AGENTS.md`, which name it, and the live checks' `JEN_LIVE_MODEL` must be an allowed model.
- Tests that use a model jen won't allow move to an allowed one: `src/cli/harness.ts`'s `gpt-x`, which most command tests start the runtime with, `src/cli/runtime.test.ts`'s `gpt-new`, `gpt-y` and `gpt-z`, and `src/cli/settings.test.ts`'s `gpt-y`; and `src/runtime/workspace.live.test.ts`'s `placeholder-model`, which CI's `boundary` job runs against the real runtime, which would now exit at startup. Tests that build the runtime or its server directly, such as `src/runtime/runtime.test.ts` and `server.test.ts`, keep their placeholder models, since only `main.ts` checks the list at startup.
