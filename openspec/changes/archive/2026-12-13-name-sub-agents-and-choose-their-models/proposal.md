# Proposal

[JEN-40](https://linear.app/reveer/issue/JEN-40): let a parent name its sub-agents and choose their models.

## Why

Two gaps show up as soon as a tree of agents does real work:
- **Sub-agents have no names.** A sub-agent shows only as its 12-character ID: in `jen`'s live view, in `list_agents` and in a parent's conversation. The ID says nothing about what the sub-agent is for, which matters more as agents come to stand for lasting things, like a team, a product or a release, and not just one-off jobs.
- **Every agent runs on one model.** jen's settings hold a single model, and the runtime sets it on every call. A parent can't put a quick lookup on a cheap model and a hard design on a capable one. On OpenRouter, sol costs 20 times what luna does for input.

## What Changes

- **A parent names every sub-agent it spawns.** `spawn_agent` requires a `name`: free text from 1 to 64 characters on one line, such as `Release 2.3`. Siblings may share a name, because the ID stays the address every tool takes. A name is fixed once given. A root's name keeps its own rule (lowercase letters, digits and hyphens, unique among roots), because the user types it as `@<name>`.
- **Names are for people, IDs for tools.** A parent's instructions tell it to call its sub-agents by name in what it writes, to its parent or the user, and to use IDs only in tool calls. A sub-agent's messages arrive as `From: <id> (<name>)`, so the name is beside every reply. A message sent to a sub-agent's name fails with an error that gives its ID.
- **A parent chooses each sub-agent's model.** `spawn_agent` takes a `model`, required when the parent has more than one to pick from, so it chooses every time. Its description lists the allowed models, each with one line on when to use it. That's brief guidance, which a delegation skill will replace later. The parent decides for itself.
- **An agent without a chosen model runs on its parent's**, all the way up to the default, which is the model in jen's settings. A root always runs on the default. So changing the default moves every agent that nobody chose a model for, as changing the model does for every agent today, and leaves the ones with a chosen model where they are. A chosen model is fixed at spawn and kept with the agent, as its grant is.
- **jen allows three models: `openai/gpt-6-luna`, `openai/gpt-6.1-terra` and `openai/gpt-6.2-sol`.** They're written as OpenRouter writes them, the one provider assumed until [JEN-43](https://linear.app/reveer/issue/JEN-43). The list is enforced at three points:
  - **`jen config set`** refuses a default that isn't on the list and names the ones that are.
  - **The runtime** refuses to start with a default that isn't on the list.
  - **A spawn** whose model isn't on the list is refused, with the reason and the allowed models, so the parent can choose again.

  A model call still gets its model from the runtime, never from the agent: the calling agent's own model, where today it's the runtime's one model.
- **A root's tree may be offered a subset of the allowed models**, which the owner sets when it creates the root. `jen` offers all three. When only one model is offered, there's no choice to make: `spawn_agent` has no `model` field and nothing an agent sees mentions models, so it sees what it sees on `main` today, apart from names.
- **An evaluation offers only its side's model**, so a luna side is luna all the way down and a comparison stays like for like. A task opts into the full list when choosing is what it measures.
- **Agents see the models when they have a choice.** `spawn_agent` and `list_agents` give each sub-agent's name, and its model when more than one is offered. An agent's instructions then also say which model it runs on itself.
- **`jen`'s live view shows a sub-agent by its name**, in place of its ID, and its model beside the name when it isn't the default.
- **A model joins the list with an evaluation, and CI checks it.** The pull request that adds a model commits an evaluation of it against luna on every task, and a check that runs on every push fails unless each listed model other than luna has one, complete, with no task clearly worse than luna's. CI never runs an evaluation itself: it has no model key. This change adds terra and sol, so it runs both. Changes that could affect performance, especially to prompts, are still evaluated on luna against `main`, as now.

*Alternatives, each rejected:*
- *Model choice as a grant, narrowing down the tree.* Set by the maintainer: not now. Model access as a grant stays an open question in the plan.
- *Advice in place of enforcement at spawn.* The list check costs nothing more at spawn than on the default, and without it a sub-agent could run on a model no evaluation covered.
- *Several providers at once.* Split into [JEN-43](https://linear.app/reveer/issue/JEN-43), which adds a store of providers and each model's ID on each one.
- *Matching models by family, such as any ID containing `luna`.* That would let in `gpt-5.6-luna`, `gpt-6-luna-fast` and `gpt-6-luna-pro`. Exact IDs only.
- *Astra and the `-fast` variants.* Left out by the maintainer for now.
- *Re-evaluating every listed model whenever tasks or prompts change.* Its cost grows with the list. A model is evaluated when it joins, and luna stands for the rest.
- *Names unique among siblings, or names as addresses.* The ID already addresses a sub-agent, and the parent gets it from `spawn_agent`.
- *Names as addresses, even when unique.* An address that works only while it's unique fails in confusing ways, and names would then have to route.
- *Refusing other models during evaluations.* A parent that tries sol and is refused retries, which adds calls `main` never makes. With one model offered, the choice never comes up.
- *The offered models in `jen config set`.* Left out until the maintainer wants to narrow choice in their own jen, such as to luna alone to save cost.
- *Changing a sub-agent's model after spawning.* Not needed yet. [JEN-42](https://linear.app/reveer/issue/JEN-42), which works past a model's context limit, may want it, and nothing here rules it out.

## Capabilities

### New Capabilities

None.

### Modified Capabilities

- `agent-delegation`: `spawn_agent`'s required name and model, referring to sub-agents by name, the error for a send to a name, the allowed models and the guidance in its description, `list_agents` giving names and models, and an agent told its own model.
- `agent-runtime`: a spawn's name and model, a relayed message carrying its sender's name, the allowed models and the subset offered, a model inherited up the tree, each agent's model calls made with its own model, and refusing to start with a default that isn't allowed.
- `jen-command`: `jen config set` refusing a model that isn't allowed, and the live view showing a sub-agent's name and model, and its name as a sender.
- `agent-protocol`, `model-port` and `openai-responses-adapter`: a message from a named agent carries the name, and the model sees it in the `From:` line.
- `agent-evaluation`: each side offering only its own model unless a task opts into the full list, and the CI check that each allowed model has an evaluation against luna.

## Impact

- **Code:** `src/agent/delegation.ts` (the tools and the instructions), `src/runtime/` (spawning, labels, the tree read back from Docker, the model route, startup), `src/cli/` (settings and the view), the list of allowed models in one module that the runtime and the command share, and the CI check under `scripts/`, which `npm test` runs in CI's existing `check` job.
- **Behavior:** this changes what models see, so it's evaluated against `main` on luna, on every task, with only luna offered, plus a new task, offered all three models, in which a parent puts a trivial job and a hard one on sub-agents, to check that it uses the guidance. Terra and sol are each evaluated against luna, which is how they join the list.
- **Existing agents:** a sub-agent made before this change has no name and no chosen model. It shows by its ID, as now, and runs on its parent's model.
- **Existing settings:** a default that isn't allowed stops the runtime from starting, and `jen` says to change it with `jen config set`. The UI check (`src/runtime/ui.live.test.ts`) runs on `openai/gpt-6-sol` and moves to `openai/gpt-6.2-sol`.
- **Docs:** `README.md` and any view in `docs/` that describes spawning, the settings or the live view.
- **Record:** `edda/decisions.md`, `edda/environment.md` (the runtime's API and the settings), `edda/plan.md`, and `edda/product.md`, which gains the maintainer's direction that an agent stands for a lasting thing with its own files and data, like a company, a team, a product or a release.
