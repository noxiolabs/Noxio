<div align="center">

# Noxio

**Your personal AI. Runs locally. Works privately. No subscriptions.**

A desktop app that installs and runs a complete local AI stack on your own GPU —
chat, coding help and image generation — without a terminal, Docker or config files.

![Version](https://img.shields.io/badge/version-0.1.0--alpha-blue)
![Platform](https://img.shields.io/badge/platform-Windows%2011-lightgrey)
![License](https://img.shields.io/badge/license-AGPL--3.0-green)

[Website](https://noxiolabs.dev) · [Download](https://github.com/noxiolabs/Noxio/releases) · [Report a bug](https://github.com/noxiolabs/Noxio/issues) · [Discussions](https://github.com/noxiolabs/Noxio/discussions)

</div>

---

<!-- TODO: replace with a screenshot or GIF of the setup wizard + chat -->

## Why Noxio

Running AI locally today usually means juggling Ollama, ComfyUI, Python venvs and model files by hand. Noxio does that for you:

- **One installer.** A setup wizard detects your GPU, recommends models that fit your VRAM, and downloads everything.
- **Private by default.** Conversations and images stay on your machine. No telemetry.
- **No usage caps.** No message limits, no monthly fees — your hardware, your models.
- **VRAM-aware.** Switching between chat and image generation automatically frees and reloads GPU memory.

## What's in the alpha

| | Feature | Status |
|---|---|---|
| 💬 | **Chat** — streaming chat with local models (Qwen 2.5), Markdown + code blocks, saved history | ✅ Working |
| 🧑‍💻 | **Coding** — a coding-tuned model (Qwen 2.5 Coder) | ✅ Working |
| 🎨 | **Create** — image generation with FLUX.1 schnell, style + quality presets | ✅ Working |
| ⚙️ | **Setup wizard** — hardware scan, model recommendations, automatic install | ✅ Working |
| 🧩 | **Capabilities** — add Chat, Coding or Images later from Settings | ✅ Working |
| ☁️ | **Cloud hybrid** — optional OpenAI / Anthropic / Google keys with monthly budget caps | 🚧 Settings UI done, routing in progress |
| 🎙️ | **Voice** — speech-to-text + text-to-speech | 🔜 v0.2 |

## Requirements

| Component | Minimum | Recommended |
|---|---|---|
| GPU | NVIDIA, 8 GB VRAM | NVIDIA RTX 3090 / 4080 / 5080, 16 GB+ |
| RAM | 16 GB | 32 GB |
| Storage | 30 GB free | 60 GB+ free (with image generation) |
| OS | Windows 11 | Windows 11 |

The wizard picks models by usable VRAM:

| Usable VRAM | Chat | Coding | Images |
|---|---|---|---|
| 18 GB+ | qwen2.5:32b | qwen2.5-coder:14b | FLUX.1 dev (fp8) |
| 10–18 GB | qwen2.5:14b | qwen2.5-coder:14b | FLUX.1 schnell (fp8) |
| 6–10 GB | qwen2.5:7b | qwen2.5-coder:7b | SDXL Lightning |
| 3–6 GB | qwen2.5:3b | qwen2.5-coder:3b | SDXL (4-bit) |

macOS and Linux are planned for later releases.

## Install

1. Download the latest installer from [Releases](https://github.com/noxiolabs/Noxio/releases).
2. Run it and follow the setup wizard — it installs Ollama and everything else it needs.
3. Start chatting.

> **Alpha software.** Expect rough edges. Please [open an issue](https://github.com/noxiolabs/Noxio/issues) with your GPU model if something breaks.

### Build from source

```bash
git clone https://github.com/noxiolabs/Noxio.git
cd Noxio
npm install
npm run dev        # run in development mode
npm test           # unit tests
npm run package    # build the Windows installer
```

## How it works

Noxio is an Electron app. The services below are installed into a folder you choose and are started, monitored and restarted by the app — you never see them.

```
Noxio (Electron + React)
├── Ollama    → local language models (chat, coding)
├── LiteLLM   → model routing layer (cloud fallback in progress)
└── ComfyUI   → image generation (FLUX.1)
```

Built with Electron, React 18, Redux Toolkit and Tailwind CSS.

## Roadmap

- **v0.1 alpha** — chat, coding, image generation, setup wizard, capability manager *(now)*
- **v0.1** — Windows installer, cloud routing with budget enforcement, gaming mode (one click to free the GPU)
- **v0.2** — voice (Whisper + Kokoro), local API / MCP server so other tools can use Noxio's models
- **Later** — macOS (Apple Silicon), Linux, AMD GPUs

## Contributing

Issues, ideas and PRs are welcome. The most useful things right now:

- **Test on your hardware** and report what worked (GPU model + VRAM help a lot)
- **File bugs** with steps to reproduce
- **Star the repo** to follow along

## FAQ

**Does it work offline?** Yes, once models are downloaded.

**Is my data sent anywhere?** No. Nothing leaves your machine unless you add a cloud API key and opt in.

**Where are API keys stored?** Only in memory in the app's main process — never written to disk. You re-enter them after a restart.

## License

[AGPL-3.0](LICENSE). Commercial licensing: [hello@noxiolabs.dev](mailto:hello@noxiolabs.dev).
