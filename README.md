# jen

jen runs AI agents on your machine. Each agent runs in its own container, delegates work to sub-agents of its own kind, and presents itself to you through a UI it builds, which you open in your browser. You talk to your agents from the terminal or that UI.

## What you need

- **Node 26** or later, from [nodejs.org](https://nodejs.org).
- **On Linux, Docker Engine** 28.0 or later: [Docker Engine](https://docs.docker.com/engine/install/), or [Docker Desktop](https://docs.docker.com/desktop/), which jen starts itself when it isn't running. On a Mac, jen brings its own engine, so you need no Docker.
- **A key for a model provider that serves OpenAI's Responses API and names models as OpenRouter does**, such as OpenRouter. Agents use hosted models and run none of their own.

jen runs on Linux, and on Macs with Apple silicon. Its model calls ignore a proxy your environment sets, and don't trust the certificates a company adds to inspect TLS, so on a network that requires either, they fail.

## Install

```sh
npm install -g jen-ai
```

The command is `jen`. In zsh, a `?` or `*` in a message is a pattern, so add this to `~/.zshrc` to pass them to jen as typed:

```sh
alias jen='noglob jen'
```

## Use

```sh
jen new home
jen @home Remember the word heron.
jen
jen @home open
```

`jen new home` creates an agent named `home`. The first time, jen pulls its images and asks for the model, one of `openai/gpt-6-luna`, `openai/gpt-6.1-terra` and `openai/gpt-6.2-sol`, its base URL, such as `https://openrouter.ai/api/v1`, and your key. Each agent you create runs on that model, and an agent picks one of the three for each sub-agent it starts. `jen config` shows them, and `jen config set` changes them. On a Mac, agents run in jen's machine, a small Linux VM of its own, which the first command that needs it starts. `jen @home <message>` sends `home` a message, shows it working and prints its reply. `jen` takes over the terminal while it's open. It shows every agent and its sub-agents working, live, each sub-agent by the name its parent gave it, with its model when it isn't its root's, and each agent's last reply in full. It takes messages to them: start one with `@home`. Select an agent with ↑ and ↓ and press Enter, or click it, to open its page. The page shows everything you've sent it, from anywhere, and every reply, and messages typed there go to it. `jen @home` opens `home`'s page. Scroll with the wheel, PgUp and PgDn. Esc goes back, and on the overview leaves. The agents keep working, and the terminal is left as it was. While `jen` is open, your terminal's own text selection may need a key held, such as Shift, or may not work. `jen @home open` opens its UI in your browser.

Agents keep running until you stop them, and keep their conversations and files when stopped. `jen stop all` stops every agent, and on a Mac jen's machine. `jen delete @home` deletes `home` and everything under it, with their conversations and files. `jen help` lists every command.

## Update

```sh
jen update
```

It installs jen's latest release and moves jen onto it before it exits: its new images, and on a Mac its machine. Agents that were running start again on it, each carrying on from its last saved step. It asks first only when an agent is working, since updating stops it and ends any command it's running.

## Uninstall

```sh
jen uninstall
```

It deletes every agent, its conversation and files, jen's settings and images, and then the command itself. `npm uninstall -g jen-ai` alone would leave all of that behind, in Docker on Linux and in jen's machine on a Mac.

## Contributing

Issues and pull requests are welcome: see [CONTRIBUTING.md](CONTRIBUTING.md). Report a security problem privately, as [SECURITY.md](SECURITY.md) says.

## License

jen is open source, under the [Apache License 2.0](LICENSE). Copyright 2026 reveer.
