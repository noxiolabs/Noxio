# CLAUDE.md — Noxio

This file gives Claude full context to work on Noxio without needing a briefing every session. Read this before doing anything else.

---

## What Noxio Is

A local-first AI desktop application. One app replaces ChatGPT, Midjourney, ElevenLabs, and cloud AI agents — running entirely on the user's GPU. No cloud required, no subscriptions, no data leaving the machine.

**Core principle:** Your personal AI. Runs locally. Works privately. No subscriptions.

**Capabilities (v0.1):**
- **Think** — chat, reason, write (local LLMs via Ollama)
- **Code** — coding-optimised model routing
- **Create** — image generation via ComfyUI (FLUX.1, SDXL)
- **Voice** — deferred to post-v0.1 (shown but disabled everywhere)
- **Act** — deferred indefinitely (shown but disabled everywhere)

**Alpha is local-only.** Cloud support (API keys, hybrid routing) is deferred to v0.2.

---

## Product Positioning (Updated March 2026)

Noxio is a **local AI environment**, not an AI agent platform.

The goal is to be the infrastructure layer that makes local AI accessible — alongside cloud AI tools, not competing with them. Claude, GPT, and future tools are the agents. Noxio is the local runtime they can connect to. Think "localhost for AI": LLMs, image generation, voice, and future capabilities running privately on the user's hardware.

- Noxio replaces ChatGPT/Midjourney/ElevenLabs subscriptions for users who want local
- Noxio does not out-agent Claude Code, GPT Actions, or similar tools
- Future integration: MCP server and local API surface so external agents can use Noxio's services
- Agent panel is **deferred indefinitely** — the agentic ecosystem is moving fast; re-evaluate when the right complementary role is clear

---

## Cloud Routing

**Removed for alpha (2026-03-27).** LiteLLM removed due to supply chain attack; cloud API calls and all cloud provider config subsequently stripped for the alpha release. All LLM requests go directly to local Ollama.

Cloud support will be re-evaluated for v0.2. When re-added: local-first, privacy-gated, budget-capped. Re-implement Redux state, Settings UI, and IPC handlers from scratch when the routing approach is decided.

---

## Project Identity

| | |
|---|---|
| Repo | github.com/noxiolabs/Noxio |
| License | AGPL-3.0 |
| Website | noxiolabs.dev |
| Product doc | noxio-product-doc.docx (external, v1.6) — CLAUDE.md is source of truth for sessions |

---

## Tech Stack

| Layer | Technology |
|---|---|
| App shell | Electron |
| UI | React 18 |
| State | Redux Toolkit |
| Chat UI | @chatscope/chat-ui-kit-react |
| Styling | Tailwind CSS |
| Packaging | electron-builder (Windows .exe) |
| LLM serving | Ollama (native Windows, port 11434) |
| Image gen | ComfyUI (native Windows, port 8188) |
| Speech-to-text | faster-whisper (native pip, port 10300) — deferred |
| Text-to-speech | Kokoro FastAPI (native pip, port 8880) — deferred |

**v0.1 is fully native Windows — no Docker, no WSL exposed to users.** All background services spawned and managed by the Electron main process.

---

## Repository Structure

```
packages/core/                # @noxio/core — the runtime. Plain Node, NO Electron imports.
  src/                        # JS + TypeScript (allowJs); built by `npm run build:core` → dist/
    index.ts                  # Public entry: kernel exports
    kernel/
      events.ts               # Event bus (service-status, vram-update, mode-ready) + Emit type
      settings.ts             # Settings store injected by the host (setSettingsStore/getSettings)
    infrastructure/
      detector.js             # GPU/VRAM/RAM/OS/driver detection
      installer.js            # Silent install orchestration (progress via an emit callback)
      process-manager.js      # Start/stop/monitor all background services
      orchestrator.js         # VRAM-aware mode switching
      health-checker.js       # Polls service endpoints, publishes status on the bus
      manifest.js             # Install-state manifest in the settings store
    services/                 # ollama, comfyui, whisper, kokoro, openai-compat, web-search
    wizard/                   # hardware-scan, model-recommender, model-downloader, installers
    api/                      # Local OpenAI-compatible image API (port 11200) + job queue
    utils/logger.js
  scripts/                    # whisper_server.py, kokoro_server.py (spawned by process-manager)

main/                         # The Electron app — a client of the core
  index.js                    # Electron entry: window, tray; injects electron-store into the core
                              # and forwards every core bus event to the renderer
  preload.js                  # contextBridge security bridge → window.electronAPI
  ipc/
    handlers.js               # ALL IPC channel definitions; passes per-request `emit`
                              # callbacks (chat tokens, install progress) to core functions

renderer/
  store/
    slices/
      infrastructure.js       # Service statuses, VRAM, hardware, current mode
      chat.js                 # Conversations, messages, streaming state
      create.js               # Prompt, style, quality, output gallery
      voice.js                # Recording state, transcript
      settings.js             # Setup state, model config, cloud API keys
    middleware/
      ipc-middleware.js       # Bridges IPC events ↔ Redux. Also handles conversation persistence.
  pages/
    Setup/                    # 7-screen setup wizard
    Chat/                     # Chat panel: streaming, model selector, history
    Create/                   # Create panel: prompt, style presets, gallery
    Voice/                    # Coming-soon placeholder
    Agent/                    # Coming-soon placeholder
  components/
    Sidebar.jsx               # Mode nav: Chat / Create / Voice(disabled) / Agent(disabled)
    StatusBar.jsx             # VRAM meter, service health dots (filtered to installed services)
    ErrorBoundary.jsx         # Supports panel={true} for scoped per-panel crash recovery
```

---

## The Three Electron Processes

Never blur these boundaries.

| Process | What it is | Can do | Cannot do |
|---|---|---|---|
| Main process | Node.js | Full system: spawn processes, files, network | Cannot render UI |
| Renderer process | Chromium | React UI, IPC calls | Cannot use Node.js APIs directly |
| Preload script | Bridge | Expose safe IPC subset via contextBridge | Cannot be bypassed by renderer |

**Rule:** All service management in main process. React UI only makes IPC calls. Non-negotiable.

**Core rule:** `packages/core` never imports `electron` or `electron-store`, and never holds a window. Status that any client may want goes on the bus (`events.emit`); per-request output takes an `emit(channel, ...args)` callback from the caller; settings go through `getSettings()`. `tests/core-kernel.test.js` fails if a core module stops loading in plain Node. The app requires the core from `packages/core/dist`, so the core is built before `dev`, `build` and `test` (the npm scripts do this).

---

## IPC Channels

The authoritative list is in `main/ipc/handlers.js` (every handler is JSDoc'd). Key channels:

**Renderer → Main (invoke):** `get-hardware-info`, `get-service-statuses`, `switch-mode`, `send-chat-message`, `stop-stream`, `generate-image`, `start-installation`, `complete-setup`, `save-cloud-provider`, `get-settings`, `list-models`, `pull-model`, `delete-model`, `get-cloud-usage`, `save-chat-history`, `load-chat-history`, `validate-install-dir`, `open-settings`

**Main → Renderer (events):** `service-status`, `stream-token`, `stream-complete`, `vram-update`, `mode-ready`, `install-progress`, `download-progress`, `image-progress`, `routing-decision`, `budget-warning`, `manifest-verified`, `model-pull-progress`, `model-pull-complete`, `model-pull-error`

---

## VRAM Auto-Management

On 16GB VRAM (RTX 5080), only one major workload at a time.

| User action | Background | User sees |
|---|---|---|
| Chat → Create | Ollama paused (if running), ComfyUI started | Brief loading, then Create ready |
| Create → Chat | ComfyUI paused, Ollama resumed | Brief loading, then Chat ready |
| /image in Chat | Ollama paused, image generated, Ollama resumed | Inline image in chat |

---

## Model Recommendation Algorithm (by usable VRAM)

| Usable VRAM | Chat | Coding | Image |
|---|---|---|---|
| 18GB+ | gemma4:31b | qwen3.8:27b | FLUX.2-klein-9b-fp8 |
| 10–18GB | gemma4:26b | qwen3.5:9b | FLUX.2-klein-9b-fp8 |
| 6–10GB | gemma4:e4b | qwen3.5:4b | FLUX.2-klein-4b-fp8 |
| 3–6GB | gemma4:e2b | qwen3.5:2b | SDXL 4-bit |
| <3GB | Cloud API recommended | Cloud API recommended | Cloud API recommended |

_Refreshed 2026-10-25 — `packages/core/src/wizard/model-recommender.js` is the source of truth; keep this table in sync._

RTX 5080: 16GB VRAM, display consumes ~989MiB → ~15GB usable → effective tier: 10–18GB.

---

## Setup Wizard Flow (7 screens)

0. **PrereqScreen** — Checks Ollama and NVIDIA GPU. Ollama installed automatically if missing (no user action needed). NVIDIA GPU is informational only. Continue is never blocked.
1. **Welcome** — name, tagline, Get Started
2. **Hardware** — GPU, VRAM, RAM detected in background
3. **Capabilities** — Chat, Coding, Images. Voice and Agent show "coming soon" and are non-selectable.
4. **Models** — recommended model per capability, swap option, cloud API key input
5. **Installing** — progress bar with step messages
6. **Ready** — health-checker confirms all services up

`settings.setupComplete` (Redux, persisted) gates wizard vs. main app shell.

---

## Branch Strategy

**MANDATORY: Never commit development work directly to `main`. Always create a branch before starting any work.**

Before writing any code:
1. Check current branch: `git branch`
2. If on `main`, create and switch: `git checkout -b feature/[name]` or `fix/[name]`
3. Only merge to `main` via PR after review — owner only

| Branch | Purpose | Who merges |
|---|---|---|
| main | Stable, tagged releases only | Owner only |
| develop | Active development | Owner after PR review |
| feature/[name] | Individual features | PR to develop |
| fix/[name] | Bug fixes | PR to develop |
| release/[version] | Release preparation | PR to main + develop |

---

## Commit Convention

Format: `type(scope): description`

Types: `feat`, `fix`, `chore`, `docs`, `refactor`, `test`, `style`

---

## Code Quality Rules

- No `console.log` in production — use the logger
- All IPC handlers must have error handling
- All process spawning must handle crashes and restart gracefully
- Redux state must never be mutated directly
- Components must be under 200 lines — split if larger
- Every new file needs a JSDoc comment at the top
- Every public function needs a JSDoc comment
- Never expose WSL terminal, Docker CLI, port numbers, or container names to the user
- Never let the renderer spawn system processes — always IPC to main
- Never hardcode model paths or port numbers in the renderer
- Never use `docker-compose` — fully native Windows only

---

## Scripts

| Command | Purpose |
|---|---|
| `npm run dev` | Build the core, then run core watch + Vite + Electron with hot reload |
| `npm run build:core` | Compile `packages/core/src` → `packages/core/dist` |
| `npm run build` | Build the core and the React renderer for production |
| `npm run package` | Package as Windows .exe installer |
| `npm run lint` | Run ESLint |
| `npm test` | Build the core, then run unit tests. `NOXIO_INTEGRATION=1` also runs the installer tests (real installs and model pulls) |

---

## Key Technical Facts (Critical — Don't Repeat These Mistakes)

**RTX 5080 / Blackwell (sm_120):**
- Most pre-2025 Docker/CUDA images don't include sm_120 kernels — will fail silently
- Do NOT use secondary GPU (GTX 1650 Super) for display — causes PCIe frame copy, kills gaming FPS

**Ollama configuration:**
- Default context on 14B = 32768 → requires 48GB total. Always set `num_ctx 4096` in Modelfile
- `OLLAMA_HOST=0.0.0.0` — so any routing layer or external service can reach Ollama
- `OLLAMA_KEEP_ALIVE=-1`, `OLLAMA_NUM_GPU=999`, `OLLAMA_FLASH_ATTENTION=1`
- Set env vars via Admin PowerShell: `[System.Environment]::SetEnvironmentVariable("NAME","VALUE","Machine")`
- GGUF Q4: 14B model ~8GB vs ~28GB in FP16

**Why Ollama over vLLM:** vLLM reserves all KV cache upfront — hard-fails if insufficient. Ollama auto CPU-offloads and hot-swaps models in 10–15s.

**Model formats → backends:**
- GGUF (LLMs) → Ollama
- SafeTensors (FLUX, SDXL) → ComfyUI
- CTranslate2 (Whisper) → faster-whisper
- ONNX/PyTorch (Kokoro) → Kokoro FastAPI

**WMIC is removed on Windows 11 23H2+ — use PowerShell:**
- RAM: `Get-CimInstance Win32_OperatingSystem | Select-Object TotalVisibleMemorySize,FreePhysicalMemory | ConvertTo-Json`
- CPU: `Get-CimInstance Win32_Processor | Select-Object Name,NumberOfLogicalProcessors | ConvertTo-Json`
- Run via `powershell.exe -NoProfile -NonInteractive -Command "..."`

---

## Phase 2 Implementation Notes

**nvidia-smi path search (detector.js):**
1. `C:\Program Files\NVIDIA Corporation\NVSMI\nvidia-smi.exe`
2. `nvidia-smi` on PATH
- Primary GPU = highest `vramTotalMB` on multi-GPU systems
- All subprocess calls use `execFile` (never `shell: true`), 10s timeout
- Failures return zeroed fields — never throw

**`num_ctx: 4096` enforcement (ollama.js):** Hardcoded in every `generateStream` call. Do not remove or make configurable without solving OOM — default on 14B requires ~48GB.

**Process manager (process-manager.js):**
- All services spawned with `spawn()`, `windowsHide: true`, never `shell: true`
- Ollama path: `%APPDATA%\Local\Programs\Ollama\ollama.exe` → `C:\Program Files\Ollama\ollama.exe` → PATH
- Python for services: `python` → `python3`
- Restart backoff: `min(1000 * 2^restartCount, 30000)ms`, max 5 retries, resets after 30s stable
- Shutdown order (reverse): kokoro → whisper → comfyui → ollama
- Shutdown: SIGTERM → 8s wait → SIGKILL
- `not-installed` status: if `_installedServices[name] === false`, emits `not-installed` and returns — no crash loop. Ollama is exempt.

**Health checker (health-checker.js):**
- Poll interval: 5s. Node `http` module only. Per-request timeout: 3s.
- `service-status` emitted only on state transitions, not every tick
- Returns `'not-installed'` directly when process-manager state is `not-installed`

**Startup sequence (main/index.js):**
```
events.onAny(→ win.webContents.send); processManager.init()
processManager.setPersistedPaths(...)   // MUST be before any startService()
healthChecker.startPolling()
detectHardware()                         // eager warm-up, result cached
processManager.startService('ollama')
```

---

## Phase 3 Implementation Notes

**hardware-scan.js:** Returns `{ vramTier, canRunChat, canRunImage, canRunVoice, canRunCoding, needsCloud }`. `needsCloud` true only when VRAM < 3GB.

**model-recommender.js:** Takes capabilities array + hardware object → one recommended model per capability. Model lists must match the Model Recommendation Algorithm table above.

**model-downloader.js:** Sequential Ollama pulls. Emits `download-progress` events. Does not download SafeTensors — handled by installer.js.

**PrereqScreen:** Checks Ollama binary and NVIDIA GPU only. Python check was removed — the installer creates isolated venvs so system Python is not required. Ollama missing shows info state (blue), not warning — "will be installed automatically."

---

## Phase 4 Implementation Notes

**Chat panel file ownership:**
- `Chat/index.jsx` — stream lifecycle, 60s timeout
- `Chat/ConversationSidebar.jsx` — conversation list, two-step delete confirm (3s auto-reset)
- `Chat/MessageList.jsx` — message feed, auto-scroll
- `Chat/MessageBubble.jsx` — Markdown via `react-markdown` + `remark-gfm`
- `Chat/ChatInput.jsx` — disabled while `isStreaming`
- `Chat/ModelSelector.jsx` — fetches models once on mount, does NOT re-fetch on model change

**Conversation ID pre-generation:** ID generated in component BEFORE Redux dispatch. Ensures `createConversation` is processed before IPC call fires stream-token events for that ID.

**60-second stream timeout:** `setTimeout` in `Chat/index.jsx`. Cleared on `stream-complete`. Fires `finaliseStream()` directly if Ollama hangs. `finaliseStream` in `chat.js` is idempotent — checks `state.isStreaming` before applying.

**Auto-title:** First 50 chars of first user message. No LLM call. Pure string slicing.

**Conversation persistence (C3):** `ipc-middleware.js` calls `loadChatHistory` on startup → dispatches `hydrateConversations` to chat slice. Subscribes to store with 500ms debounce → calls `saveChatHistory` on any chat state change. Handlers in `handlers.js`, exposed in `preload.js`.

**Full conversation history per request:** Every `send-chat-message` sends the full `messages[]` array. No summarisation or windowing.

---

## Real Installer Implementation Notes

**Service install layout (`service-installer.js`):**
- ComfyUI: `{installDir}/comfyui/ComfyUI_windows_portable/`
- Python venvs: `{installDir}/venvs/{service}/` — one per service
- Venv Python: `{installDir}/venvs/{service}/Scripts/python.exe`
- Whisper models: `{installDir}/venvs/whisper/models/`
- Kokoro models: `{installDir}/venvs/kokoro/models/`
- FLUX model: `{installDir}/comfyui/ComfyUI_windows_portable/ComfyUI/models/checkpoints/flux1-schnell-fp8.safetensors`

**ComfyUI launch:** Run `run_nvidia_gpu.bat` directly. `cwd` must be the directory containing that .bat — it uses relative paths internally.

**Python minimum version:** 3.11+. Windows App Store Python stubs (`WindowsApps` in path) are explicitly rejected — silently fail as real interpreter. Path resolved via PowerShell `Get-Command`.

**Per-service pip packages:**
- Whisper: `faster-whisper`
- Kokoro: `kokoro-onnx`, `soundfile`
All installed with `pip install --upgrade`.

**electron-store:** Store name `noxio-settings` → `noxio-settings.json` in userData. Fields read at startup: `setupComplete`, `servicePaths`, `installedServices`, `installDir`. Pinned to exact version `8.2.0` in package.json (prevent ESM breakage from minor bump).

**`setPersistedPaths()` call order:** Must be before any `startService()`. Populates `_servicePaths` and `_installedServices` in process-manager. Without it, venv services (Whisper, Kokoro) fail PATH resolution.

**Download URLs:**
- Ollama: `https://ollama.com/download/OllamaSetup.exe` (NSIS `/S` silent)
- ComfyUI zip: `https://github.com/Comfy-Org/ComfyUI/releases/latest/download/ComfyUI_windows_portable_nvidia_cu126.7z` — `cu126` deliberate (no cu128 portable yet; backwards-compatible on Blackwell)
- FLUX model: `https://huggingface.co/Comfy-Org/flux1-schnell/resolve/main/flux1-schnell-fp8.safetensors` — min 9 GB; smaller = corrupt, re-download

**FLUX `.part` pattern:** Downloaded to `{dest}.part`, atomically renamed on completion. Idempotency check only looks at final path.

**Whisper/Kokoro model download:** Run a temporary Python script (`os.tmpdir()/noxio-dl-{ts}.py`) in the service venv. Whisper uses `faster_whisper.WhisperModel("medium", ...)` to trigger HuggingFace download. Kokoro uses `kokoro_onnx.Kokoro.from_pretrained(...)`. 300s timeout each.

**Ollama post-install poll:** Polls `GET http://127.0.0.1:11434/api/tags` every 1s for up to 15s after installer exits. Installer .exe deleted in `finally` regardless. Download progress callbacks throttled to ≥ 2% change.

**installer.js step weights:** LLM downloads = 20pts each, FLUX = 20pts, ComfyUI zip = 12pts. Skipped capabilities excluded from active steps — bar always reaches 100%.

---

## Development Rhythm

- **Monday** — Review week plan, create feature branches
- **Tue–Thu** — Implementation, commit frequently
- **Friday** — PR review, merge to develop, update README

---

## Definition of Done

1. Works on reference hardware (RTX 5080, 32GB RAM, Windows 11)
2. Handles error cases gracefully
3. Manually tested
4. README status table updated
5. Commit follows Conventional Commits

---

## Reference Hardware

| Component | Specification |
|---|---|
| GPU | NVIDIA RTX 5080 16GB (Blackwell sm_120) |
| RAM | 32GB DDR5 7200MHz |
| CPU | AMD Ryzen 9 9950X3D |
| Storage | 2× SSD (C: system, E: AI workload) |
| OS | Windows 11 |
| Secondary GPU | GTX 1650 Super 4GB — NOT used for display |

---

## Remaining Open Items (pre-v0.1)

_Last updated: 2026-04-03. Items below are genuinely open — completed items have been removed._

| # | Priority | Finding | File |
|---|---|---|---|
| W7 | HIGH | No way to add capabilities post-wizard. Needs `install-additional-capability` IPC handler + "Manage capabilities" section in Settings. | `main/ipc/handlers.js`, `SettingsOverlay.jsx` |
| S2 | MEDIUM | No Services/Capabilities section in Settings. Users can't see installed services or add new ones. | `renderer/components/SettingsOverlay.jsx` |
| N4 | LOW | Settings gear always opens on Models tab. Should remember last active section. | `renderer/components/Sidebar.jsx` |
| C5 | LOW | Code blocks in MessageBubble have no copy-to-clipboard button. | `Chat/MessageBubble.jsx` |
| C6 | LOW | Conversations can't be renamed. Add inline double-click rename. | `Chat/ConversationSidebar.jsx` |
| CR5 | LOW | No negative prompt field. Add expandable Advanced section. | `Create/index.jsx` |

_Resolved since last update: W3 (progress dots), W6 (JSDoc screen numbers), S3 (openExternal — cloud removed), S6 (context length wired), C7 (cloud button — cloud removed), CR4 (save image confirmed working)._

---

## Open Questions

- **Website** — noxiolabs.dev needs a landing page.
- **Twitter/X @noxiolabs** — Waiting on domain email setup.
- **Voice re-integration** — Deferred. Whisper STT + Kokoro TTS had orchestrator race condition and missing Python server scripts. Re-approach as a standalone debug session before v0.2.
- **W7 implementation approach** — Capability management post-setup needs design decision: full re-run of install steps for the new capability, or a targeted `install-additional-capability` flow?
- **Cloud routing (v0.2)** — LiteLLM removed (supply chain attack, 2026-03-27), cloud calls stripped for alpha. Options for v0.2: direct provider SDK calls per-request in main process, a vetted alternative proxy, or a minimal in-house router.
