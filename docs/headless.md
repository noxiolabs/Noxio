# Headless Noxio (`noxio serve`)

The Noxio runtime (`packages/core`) runs without the desktop app, on Windows or Linux. One machine is the **hub**: it chats with you, keeps the job list, and sends work to **nodes** (other machines or other OSes on one machine). Every machine runs the same `noxio serve`; what it does depends on its config.

```
npm run build:core
node packages/core/dist/cli/main.js serve        # or put `noxio` on PATH
```

First run creates `config.json` with a random token in `~/.config/noxio/` (Linux) or `%APPDATA%\Noxio\core\` (Windows). `NOXIO_HOME` overrides the folder. Jobs, their output and runtime state live next to it.

## Models

One OpenAI-compatible API (`POST /v1/chat/completions`, `GET /v1/models`) for every engine:

| Model id | Runs on |
|---|---|
| `gemma4:e4b` | this machine's Ollama (thinking off unless the request or `models.<name>.think` turns it on) |
| `<provider>/<model>` | an OpenAI-compatible server from `openaiCompat` (LM Studio, llama.cpp, NIM…) |
| `claude`, `claude/opus`, `claude/sonnet`, `claude/haiku` | Claude through your subscription (see below) |
| `<model>@<node>` | a model on a node, e.g. `qwen3.5:35b@xwin`. Runs as a job, so it queues fairly and shows in the job list |
| `noxio` | the orchestrator: a local chat model with tools (send jobs, switch the PC, ask Claude, status) |

Any OpenAI client works: point it at `http://<hub>:11200/v1` with the token as the API key.

## Jobs

`POST /noxio/jobs { model, prompt | messages, title?, priority?, fallbackModel? }`. Each job keeps every event (`GET /noxio/jobs/:id/events?after=<seq>&follow=1`, NDJSON), so a dropped connection resumes where it stopped. A job that's waiting always says why ("waiting for xubuntu to finish 1 job").

CLI: `noxio run MODEL "prompt" --wait`, `noxio jobs`, `noxio jobs watch ID`, `noxio jobs approve ID`, `noxio chat`.

## Nodes and slots

A hub lists its nodes in `nodes`. **The hub always calls nodes; nodes never call the hub.** Each request carries the node's token, and a node can restrict callers with `allowedClients`.

A **slot** is one machine that runs one system at a time (one PC with Windows + Linux). The hub keeps one queue per slot:

- Jobs for the running system start. Jobs for another system wait.
- The running system finishes its current batch, then the system with the oldest waiting job gets its turn. Nobody waits forever.
- The hub switches only when the running system is **idle**: no Noxio jobs, GPU not busy with something you started, and no keyboard/mouse input for `userIdleSeconds` (default 10 min).
- If the node can't tell whether you're there (or the running OS has no Noxio, e.g. while gaming), the job **asks** (`needs-approval`) instead of switching. `noxio jobs approve ID` (or `/approve ID` in `noxio chat`) says yes.
- Booting and switching are done by a **power controller** from a plugin. The core has none built in.

```json
{
  "nodeId": "hub",
  "server": { "host": ["127.0.0.1", "10.0.0.1"], "port": 11200 },
  "nodes": [
    { "id": "win", "url": "http://10.0.0.3:11200", "token": "…", "slot": "pc", "defaultModel": "qwen3.5:35b" },
    { "id": "linux", "url": "http://10.0.0.4:11200", "token": "…", "slot": "pc" }
  ],
  "slots": [{ "id": "pc", "power": "my-power-plugin-id" }],
  "plugins": ["./plugins/my-power.js"]
}
```

On a node, run Noxio **inside your desktop session** (at logon, not as a system service) so it can see keyboard/mouse idle time. On Linux it uses `xprintidle` when installed.

**Uncensored models** run only where allowed: `allowUncensored` on the machine itself, and per node in the hub's `nodes`. Models are recognised by name (abliterated, heretic, uncensored) or `models.<name>.uncensored`.

## Claude

Claude runs through the official Claude Code CLI (`claude -p`), using your subscription login. Noxio never reads that login, and it removes `ANTHROPIC_API_KEY` from the CLI's environment so it can't turn into paid API use.

- After every call the CLI reports how full the 5-hour and 7-day windows are. When one is exhausted, Claude is `limited` until it resets: chats get an immediate `429` with `Retry-After`, and jobs wait for the reset (or run their `fallbackModel`, labelled in `note`). Nothing retries in a loop and nothing hangs.
- Background jobs stop earlier, at `claude.backgroundReserve` (default 60% of the 5-hour window, 75% of the week), and after `claude.dailyBackgroundLimit` calls, so background work never uses up what you need.
- Every call has a hard timeout (`claude.timeoutSeconds`).

## MCP (Claude Code → Noxio)

```
claude mcp add noxio -- noxio mcp --url http://<hub>:11200 --token <hub token>
```

Tools: `noxio_models`, `noxio_status`, `noxio_run`, `noxio_submit_job`, `noxio_job`, `noxio_jobs`, `noxio_cancel_job`. Approving jobs and switching machines are deliberately not exposed.

## Plugins

A plugin is a module exporting `{ name, activate(ctx) }`. `ctx` can register providers, power controllers, orchestrator tools and routes under `/plugins/<name>/`. Types: `import type { NoxioPlugin } from '@noxio/core'`. Plugins run with full permissions, so load only code you trust. Example: `tests/fixtures/sim-power-plugin.js`.
