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

**Anthropic format.** `POST /v1/messages` speaks the Anthropic Messages API (text, images, tools, streaming), so Claude Code and the Anthropic SDKs can run on these models too. The token works as `ANTHROPIC_AUTH_TOKEN` (or `x-api-key`):

```
ANTHROPIC_BASE_URL=http://127.0.0.1:11200 ANTHROPIC_AUTH_TOKEN=$(noxio token) \
ANTHROPIC_MODEL=qwen3.5-35b-heretic@xwin ANTHROPIC_DEFAULT_HAIKU_MODEL=orchestrator claude
```

Claude Code's system prompt and tools take ~20k tokens. Noxio raises Ollama's context automatically for long prompts (up to `ollama.maxAutoCtx`, default 32k; or set `models.<name>.numCtx`). Tested: Claude Code with Qwen3.5-35B-A3B on a 16GB GPU read a file, edited it with its Edit tool and answered, in ~11s warm. Claude Code warns that it doesn't know the model's context window; see its docs on custom model ids.

## Status page

`GET /ui` on any machine: its machines (and for a hub, the PC and each system on it), Claude's state, the job list, live output of any job, approve/cancel, and a box to queue a job. `noxio ui` prints the link with the token in it; the page keeps the token in the browser and sends it with every call.

`GET /chat` is a chat page that works on a phone: talk to `noxio` (the orchestrator, which can check and switch the PC and send jobs) or pick any model. Chats stay in that browser. The orchestrator can also research: `web_search` (SearXNG on localhost:8080 if it runs, else DuckDuckGo, else Wikipedia) and `read_page` (public pages only; local and Tailscale addresses are refused). `orchestrator.webTools: false` turns them off. To use it away from home, add the machine's Tailscale address to `server.host` and the phone's Tailscale address to `allowedClients`, then open `http://<tailscale address>:11200/chat` and paste the token once (or add `#token=…` to the link). "Add to home screen" makes it open like an app.

The 📎 button attaches a file: the page uploads it with `POST /v1/uploads?name=<file name>` (raw body, 10 MB max, token required), the hub saves it under `<home>/uploads` (files older than 7 days are removed), and the page adds `(attached file: <path>)` to the message so a tool can open it, e.g. a plugin's download tool with a `.torrent` file.

## Jobs

`POST /noxio/jobs { model, prompt | messages, title?, priority?, fallbackModel? }`. Each job keeps every event (`GET /noxio/jobs/:id/events?after=<seq>&follow=1`, NDJSON), so a dropped connection resumes where it stopped. A job that's waiting always says why ("waiting for xubuntu to finish 1 job").

CLI: `noxio run MODEL "prompt" --wait`, `noxio jobs`, `noxio jobs watch ID`, `noxio jobs approve ID`, `noxio chat`.

### Task jobs (try and fail)

For work a local model can grind through: you give instructions, the starting files and a **check command** that exits 0 when the work is right. The model edits files in a private work folder (`<home>/work/<job id>`) and runs the check, again and again, until it passes or runs out of attempts (`maxAttempts`, default 8).

```
POST /noxio/jobs { "model": "qwen3.5-35b-heretic@xubuntu",
  "task": { "instructions": "…", "check": "python -m pytest -q", "files": { "test_x.py": "…" }, "maxAttempts": 8, "escalate": 1 } }

noxio task qwen3.5-35b-heretic@xubuntu --dir ./problem --check "python -m pytest -q" "make the tests pass"
```

When the model gets stuck (attempts used up, or it gives up), the hub asks Claude for **one hint** and lets it try again, up to `escalate` times (default 1; Claude's background limits apply). The result has `passed`, the files, and the last check output; `noxio task` writes the files to `--out` (never over the input folder). From Claude Code, the MCP tool `noxio_run_task` does the same.

The check runs code the model wrote, so a machine runs tasks only when its config has `"tasks": { "enabled": true }` (off by default). The model can only write inside the work folder and only run your check command, but that command can do anything the Noxio user can: enable tasks on a lab machine, under a user without admin rights.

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

**Models on nodes.** `noxio pull MODEL@NODE --as SHORTNAME` downloads a model into that node's Ollama through the hub, with progress. Nodes that start Ollama themselves (`ollama.manage`) keep models where `ollama.modelsDir` says, so systems sharing a disk can share models.

**Sleep.** While a machine runs a job or a download, Noxio keeps it awake (Windows: the system-required execution state; Linux: a logind sleep inhibitor) and lets it sleep normally afterwards. Windows' idle sleep doesn't count a busy GPU as activity, so without this an unattended PC falls asleep mid-job. A Linux node running as a system user needs a polkit rule to hold sleep off (see below).

**Running a node unattended.** Start it at boot as a service. If it runs task jobs, give it its own user without admin rights (Windows: a standard local user with "log on as a batch job"; Linux: a system user, `NoNewPrivileges`, `ProtectSystem`, plus a polkit rule allowing it `org.freedesktop.login1.inhibit-block-sleep`), since task checks run model-written code with that user's rights.

Noxio reads how long you've been away from the machine: on Windows from the input timer (inside your session) or `quser` (as a service), on Linux from `xprintidle`, GNOME's idle monitor or logind. A system with nobody logged in (only SSH sessions, or the login screen) counts as idle, so a node can run as a boot-time service.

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

Tools: `noxio_models`, `noxio_status`, `noxio_run`, `noxio_run_task`, `noxio_submit_job`, `noxio_job`, `noxio_jobs`, `noxio_cancel_job`. Approving jobs and switching machines are deliberately not exposed.

## Plugins

A plugin is a module exporting `{ name, activate(ctx) }`. `ctx` can register providers, power controllers, orchestrator tools and routes under `/plugins/<name>/`. Types: `import type { NoxioPlugin } from '@noxio/core'`. Plugins run with full permissions, so load only code you trust. Example: `tests/fixtures/sim-power-plugin.js`.
