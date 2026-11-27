/**
 * @file installer.js
 * @description Orchestrates the full Noxio setup wizard installation sequence.
 * Installs Ollama, Python-based services (Whisper, Kokoro), ComfyUI, and
 * downloads all required AI models in the correct order.
 *
 * Design principles:
 *   - Never throws — all errors are caught and emitted as 'install-error' events
 *   - Each step is skipped if the service is already marked installed (idempotent)
 *   - Only steps relevant to the user's selected capabilities are executed
 *   - Progress is scaled per-step and emitted as 'install-progress' events (0–100 overall)
 *
 * Events emitted to renderer:
 *   install-progress        { step, percent, message }
 *   install-error           { step, message, retryable }
 *   install-service-complete { service, executablePath }
 */

'use strict';

const { execFile, spawn } = require('child_process');
const fs   = require('fs');
const path = require('path');
const logger = require('../utils/logger');
const { downloadModel } = require('../wizard/model-downloader');
const { isOllamaInstalled, installOllama } = require('../wizard/ollama-installer');
const { isPythonInstalled, installPython } = require('../wizard/python-installer');
const ollama = require('../services/ollama');
const processManager = require('./process-manager');
const manifest = require('./manifest');
const { getSettings } = require('../kernel/settings');
const {
  resolveSystemPython,
  installComfyUI,
  upgradeTorchForBlackwell,
  createVenv,
  downloadImageCheckpoint,
  downloadWhisperModel,
  downloadKokoroModel,
  IMAGE_CHECKPOINT_CATALOG,
} = require('../wizard/service-installer');

// ─── Per-step weight table ────────────────────────────────────────────────────
// Higher weights = more overall-percent budget allocated to the step.
const STEP_WEIGHTS = {
  'install-ollama':           5,
  'verify-python':            2,
  'install-comfyui':         12,
  'upgrade-torch-blackwell': 15, // ~2.5 GB PyTorch download
  'install-whisper':       5,
  'install-kokoro':        5,
  'download-flux':        20,
  'download-whisper-model': 8,
  'download-kokoro-model':  3,
  'install-searxng':        3,
  // LLM models: 20 points each (applied per capability)
};
const LLM_WEIGHT_PER_MODEL = 20;

// ─── Event emitters ───────────────────────────────────────────────────────────

/**
 * Emits an install-progress event to the caller's emit callback.
 * @param {(channel: string, payload: object) => void} emit
 * @param {string} step
 * @param {number} percent - Overall install progress 0–100
 * @param {string} message
 */
function emitProgress(emit, step, percent, message) {
  emit('install-progress', { step, percent, message });
}

/**
 * Emits an install-error event to the caller's emit callback.
 * @param {(channel: string, payload: object) => void} emit
 * @param {string} step
 * @param {string} message
 * @param {boolean} retryable
 */
function emitError(emit, step, message, retryable) {
  emit('install-error', { step, message, retryable });
}

/**
 * Emits an install-service-complete event to the caller's emit callback.
 * @param {(channel: string, payload: object) => void} emit
 * @param {string} service
 * @param {string|null} executablePath
 */
function emitServiceComplete(emit, service, executablePath) {
  emit('install-service-complete', { service, executablePath: executablePath ?? null });
}

// ─── Step progress scaler ─────────────────────────────────────────────────────

/**
 * Returns a progress callback that scales a step's 0–100 into the overall
 * percent range [rangeStart, rangeEnd] and emits an install-progress event.
 *
 * @param {(channel: string, payload: object) => void} emit
 * @param {string} stepName
 * @param {number} rangeStart - Overall percent where this step starts
 * @param {number} rangeEnd - Overall percent where this step ends
 * @param {string} message - Human-readable status message prefix
 * @returns {function(number): void}
 */
function makeStepProgress(emit, stepName, rangeStart, rangeEnd, message) {
  return (stepPercent) => {
    const clamped = Math.min(100, Math.max(0, stepPercent));
    const overall = Math.round(rangeStart + (clamped / 100) * (rangeEnd - rangeStart));
    emitProgress(emit, stepName, overall, `${message} ${clamped}%`);
  };
}

// ─── Step range calculator ────────────────────────────────────────────────────

/**
 * Computes [start, end] overall-percent ranges for each active step based on weights.
 *
 * @param {string[]} activeSteps - Ordered list of step keys
 * @param {Object.<string, number>} weights - Weight per step key
 * @returns {Object.<string, {start: number, end: number}>}
 */
function computeStepRanges(activeSteps, weights) {
  const totalWeight = activeSteps.reduce((sum, s) => sum + (weights[s] ?? 1), 0);
  const ranges = {};
  let cursor = 0;
  for (const step of activeSteps) {
    const weight = weights[step] ?? 1;
    const portion = (weight / totalWeight) * 100;
    ranges[step] = { start: Math.round(cursor), end: Math.round(cursor + portion) };
    cursor += portion;
  }
  return ranges;
}

// ─── Persistence helper ───────────────────────────────────────────────────────

/**
 * Writes a completed service to the settings store and keeps process-manager in sync
 * for the current session so that the orchestrator can start the service immediately
 * after installation without waiting for an app restart.
 *
 * @param {string} service - Service key (e.g. 'comfyui', 'whisper')
 * @param {string|null} execPath - Executable or venv python path; null for Ollama
 */
function persistServiceComplete(service, execPath) {
  if (execPath) getSettings().set(`settings.servicePaths.${service}`, execPath);
  getSettings().set(`settings.installedServices.${service}`, true);
  // Refresh process-manager's runtime maps so it uses the new path immediately
  const updatedPaths     = getSettings().get('settings.servicePaths', {});
  const updatedInstalled = getSettings().get('settings.installedServices', {});
  processManager.setPersistedPaths(updatedPaths, updatedInstalled);
}

// ─── Main orchestrator ────────────────────────────────────────────────────────

/**
 * Runs the full installation sequence for the selected capabilities and models.
 *
 * @param {Object} config
 * @param {string[]} config.capabilities - Selected capabilities e.g. ['chat', 'coding', 'image', 'voice']
 * @param {Object.<string, string>} config.models - { chat: 'qwen2.5:14b', coding: 'qwen2.5-coder:14b', ... }
 * @param {string} config.installDir - Absolute path to the chosen install root
 * @param {Object.<string, boolean>} [config.installedServices={}] - Already-installed services to skip
 * @param {(channel: string, payload: object) => void} [config.emit] - Receives install-progress, install-error and install-service-complete
 * @returns {Promise<{success: boolean}>}
 */
async function runInstallation({ capabilities = [], models = {}, installDir, installedServices = {}, emit = () => {} }) {
  logger.info('installer: starting full installation', { capabilities, installDir });

  // Persist the chosen install directory immediately so it survives a crash/retry
  getSettings().set('settings.installDir', installDir);

  const hasImage     = capabilities.includes('image');
  const hasVoice     = capabilities.includes('voice');
  const hasWebSearch = capabilities.includes('web-search');
  const llmCaps  = ['chat', 'coding'].filter((c) => capabilities.includes(c) && models[c]);

  // ── Build ordered list of active steps ──────────────────────────────────
  /** @type {string[]} */
  const activeSteps = [];

  activeSteps.push('install-ollama');
  activeSteps.push('verify-python');
  if (hasWebSearch) activeSteps.push('install-searxng');
  if (hasImage) activeSteps.push('install-comfyui');
  if (hasImage) activeSteps.push('upgrade-torch-blackwell');
  if (hasVoice) activeSteps.push('install-whisper');
  if (hasVoice) activeSteps.push('install-kokoro');
  if (hasImage) activeSteps.push('download-flux');
  if (hasVoice) activeSteps.push('download-whisper-model');
  if (hasVoice) activeSteps.push('download-kokoro-model');
  for (const cap of llmCaps) {
    activeSteps.push(`download-llm-${cap}`);
  }

  // Build weights map including dynamic LLM steps
  const weights = { ...STEP_WEIGHTS };
  for (const cap of llmCaps) {
    weights[`download-llm-${cap}`] = LLM_WEIGHT_PER_MODEL;
  }

  const ranges = computeStepRanges(activeSteps, weights);

  /** Python executable resolved in verify-python step, used by later venv steps */
  let pythonExe = null;

  // ── Step: install-ollama ─────────────────────────────────────────────────
  {
    const stepName = 'install-ollama';
    const { start, end } = ranges[stepName];
    const stepProgress = makeStepProgress(emit, stepName, start, end, 'Installing Ollama...');

    try {
      if (installedServices.ollama) {
        logger.info('installer: Ollama already installed — skipping');
        emitProgress(emit, stepName, end, 'Ollama already installed ✓');
      } else {
        const { installed } = await isOllamaInstalled();
        if (installed) {
          logger.info('installer: Ollama already present — skipping download');
          emitProgress(emit, stepName, end, 'Ollama already installed ✓');
        } else {
          emitProgress(emit, stepName, start, 'Downloading and installing Ollama...');
          await installOllama(stepProgress);
          emitProgress(emit, stepName, end, 'Ollama installed ✓');
        }
        emitServiceComplete(emit, 'ollama', null);
        persistServiceComplete('ollama', null);
        manifest.markServiceInstalled(getSettings(), 'ollama', null);
      }
    } catch (err) {
      logger.error(`installer: install-ollama failed — ${err.message}`);
      emitError(emit, stepName, `Failed to install Ollama: ${err.message}`, true);
      return { success: false };
    }
  }

  // ── Ensure Ollama HTTP API is running before model downloads ────────────
  // Ollama may be installed but not yet running (e.g. first launch after install,
  // or the user has it installed but hasn't started it). We must have the API up
  // before any ollama pull calls, otherwise they fail with ECONNREFUSED.
  {
    const isRunning = await ollama.checkRunning();
    if (!isRunning) {
      emitProgress(emit, 'install-ollama', ranges['install-ollama'].end, 'Starting Ollama...');
      try {
        await processManager.startService('ollama');
        // Poll up to 30s for the HTTP API to come up
        const deadline = Date.now() + 30_000;
        let up = false;
        while (Date.now() < deadline) {
          await new Promise((r) => setTimeout(r, 1_000));
          up = await ollama.checkRunning();
          if (up) break;
        }
        if (!up) {
          emitError(emit, 'install-ollama', 'Ollama was installed but could not be started. Please start Ollama manually and retry.', true);
          return { success: false };
        }
        logger.info('installer: Ollama is now running');
      } catch (err) {
        logger.error(`installer: failed to start Ollama — ${err.message}`);
        emitError(emit, 'install-ollama', `Could not start Ollama: ${err.message}`, true);
        return { success: false };
      }
    }
  }

  // ── Step: verify-python ──────────────────────────────────────────────────
  {
    const stepName = 'verify-python';
    const { start, end } = ranges[stepName];

    try {
      emitProgress(emit, stepName, start, 'Checking Python installation...');
      const { installed, path: existingPath } = await isPythonInstalled();

      if (installed) {
        pythonExe = existingPath;
        logger.info(`installer: Python found at "${pythonExe}"`);
        emitProgress(emit, stepName, end, 'Python 3.11+ found ✓');
      } else if (hasImage || hasVoice) {
        emitProgress(emit, stepName, start + 1, 'Python not found — installing automatically...');
        logger.info('installer: Python not found — running silent install via winget');
        const stepProgress = makeStepProgress(emit, stepName, start + 1, end, 'Installing Python 3.11...');
        pythonExe = await installPython(stepProgress);
        emitProgress(emit, stepName, end, 'Python 3.11 installed ✓');
      } else {
        logger.warn('installer: Python not found but image/voice not selected — skipping');
        emitProgress(emit, stepName, end, 'Python not found — skipping (not needed for selected capabilities)');
      }
    } catch (err) {
      logger.error(`installer: verify-python failed — ${err.message}`);
      emitError(
        emit,
        stepName,
        `Python installation failed: ${err.message}`,
        true
      );
      return { success: false };
    }
  }

  // ── Step: install-searxng ────────────────────────────────────────────────
  if (hasWebSearch) {
    const stepName = 'install-searxng';
    const { start, end } = ranges[stepName];

    try {
      emitProgress(emit, stepName, start, 'Checking Docker...');

      /** Run a docker command; converts daemon-not-running pipe errors into readable messages. */
      function dockerExec(args, opts = {}) {
        return new Promise((resolve, reject) => {
          execFile('docker', args, opts, (err, stdout, stderr) => {
            if (!err) { resolve(stdout); return; }
            const raw = (err.message + (stderr ?? '')).toLowerCase();
            if (raw.includes('pipe') || raw.includes('daemon') || raw.includes('connect') || raw.includes('linux engine')) {
              reject(Object.assign(new Error('daemon-not-running'), { daemonDown: true }));
            } else {
              reject(new Error(err.message.split('\n')[0]));
            }
          });
        });
      }

      /** Wait for Docker daemon to become responsive, polling every 3 s up to maxMs. */
      async function waitForDaemon(maxMs = 60_000) {
        const deadline = Date.now() + maxMs;
        while (Date.now() < deadline) {
          try {
            await new Promise((res, rej) =>
              execFile('docker', ['info'], { timeout: 5_000 }, (e) => e ? rej(e) : res())
            );
            return; // daemon is up
          } catch (_) {
            await new Promise((r) => setTimeout(r, 3_000));
          }
        }
        throw new Error('Docker Desktop did not start within 60 seconds. Please start it manually and retry.');
      }

      // 1. Verify Docker CLI is installed
      let versionOut;
      try {
        versionOut = await dockerExec(['--version'], { timeout: 10_000 });
      } catch (_) {
        throw new Error('Docker is not installed or not in PATH. Please install Docker Desktop first.');
      }
      logger.info(`installer: Docker found — ${versionOut.trim()}`);

      // 2. Check if daemon is running; if not, try to auto-start Docker Desktop
      emitProgress(emit, stepName, start, 'Starting Docker daemon...');
      const daemonRunning = await new Promise((res) =>
        execFile('docker', ['info'], { timeout: 5_000 }, (e) => res(!e))
      );

      if (!daemonRunning) {
        logger.info('installer: Docker daemon not running — attempting to auto-start Docker Desktop');
        emitProgress(emit, stepName, start, 'Starting Docker Desktop (this may take a moment)...');

        const desktopPaths = [
          path.join(process.env['ProgramFiles'] || 'C:\\Program Files', 'Docker', 'Docker', 'Docker Desktop.exe'),
          path.join(process.env['LOCALAPPDATA'] || '', 'Programs', 'Docker', 'Docker Desktop.exe'),
        ];
        const desktopExe = desktopPaths.find((p) => fs.existsSync(p));
        if (desktopExe) {
          spawn(desktopExe, [], { detached: true, stdio: 'ignore' }).unref();
        }
        await waitForDaemon(60_000); // throws if still down after 60 s
        logger.info('installer: Docker daemon ready');
      }

      // 3. Write a settings.yml that enables the JSON search format
      const searxngConfigDir = path.join(installDir, 'searxng');
      fs.mkdirSync(searxngConfigDir, { recursive: true });
      const settingsYml = path.join(searxngConfigDir, 'settings.yml');
      fs.writeFileSync(settingsYml,
        'use_default_settings: true\n\nsearch:\n  formats:\n    - html\n    - json\n',
        'utf8'
      );
      logger.info(`installer: wrote SearXNG settings.yml to ${settingsYml}`);

      // 4. Remove any existing container so the volume mount is applied cleanly
      const psOut = await dockerExec(['ps', '-a', '--filter', 'name=noxio-searxng', '--format', '{{.Names}}'], { timeout: 10_000 });
      const containerExists = psOut.trim() === 'noxio-searxng';

      if (containerExists) {
        logger.info('installer: removing existing noxio-searxng container to apply settings');
        emitProgress(emit, stepName, start + 1, 'Removing old SearXNG container...');
        await dockerExec(['rm', '-f', 'noxio-searxng'], { timeout: 15_000 });
      } else {
        emitProgress(emit, stepName, start + 1, 'Pulling SearXNG image...');
        await dockerExec(['pull', 'searxng/searxng'], { timeout: 300_000 });
      }

      emitProgress(emit, stepName, start + 2, 'Starting SearXNG container...');
      await dockerExec([
        'run', '-d',
        '--name', 'noxio-searxng',
        '-p', '8080:8080',
        '--restart', 'unless-stopped',
        '-v', `${searxngConfigDir}:/etc/searxng`,
        'searxng/searxng',
      ], { timeout: 30_000 });

      emitProgress(emit, stepName, end, 'SearXNG running on port 8080 ✓');
      manifest.markServiceInstalled(getSettings(), 'searxng', null);
    } catch (err) {
      logger.error(`installer: install-searxng failed — ${err.message}`);
      emitError(emit, stepName, err.message, true);
      return { success: false };
    }
  }

  // ── Step: install-comfyui ────────────────────────────────────────────────
  if (hasImage) {
    const stepName = 'install-comfyui';
    const { start, end } = ranges[stepName];
    const stepProgress = makeStepProgress(emit, stepName, start, end, 'Installing ComfyUI...');

    try {
      if (installedServices.comfyui) {
        logger.info('installer: ComfyUI already installed — skipping');
        emitProgress(emit, stepName, end, 'ComfyUI already installed ✓');
      } else {
        emitProgress(emit, stepName, start, 'Downloading ComfyUI portable package...');
        const batPath = await installComfyUI(installDir, stepProgress);
        emitProgress(emit, stepName, end, 'ComfyUI installed ✓');
        emitServiceComplete(emit, 'comfyui', batPath);
        persistServiceComplete('comfyui', batPath);
        manifest.markServiceInstalled(getSettings(), 'comfyui', batPath);
      }
    } catch (err) {
      logger.error(`installer: install-comfyui failed — ${err.message}`);
      emitError(emit, stepName, `Failed to install ComfyUI: ${err.message}`, true);
      return { success: false };
    }
  }

  // ── Step: upgrade-torch-blackwell ───────────────────────────────────────
  // Upgrades PyTorch in ComfyUI's python_embeded from cu126 → cu128.
  // Required for Blackwell (RTX 5080, sm_120) — cu126 lacks sm_120 kernels.
  // Idempotent (marker file prevents redundant re-downloads).
  if (hasImage) {
    const stepName = 'upgrade-torch-blackwell';
    const { start, end } = ranges[stepName];
    const stepProgress = makeStepProgress(emit, stepName, start, end, 'Upgrading PyTorch for GPU...');

    try {
      emitProgress(emit, stepName, start, 'Upgrading PyTorch to CUDA 12.8 (~2.5 GB)...');
      await upgradeTorchForBlackwell(installDir, stepProgress);
      emitProgress(emit, stepName, end, 'PyTorch CUDA 12.8 ready ✓');
    } catch (err) {
      logger.error(`installer: upgrade-torch-blackwell failed — ${err.message}`);
      emitError(emit, stepName, `Failed to upgrade PyTorch: ${err.message}`, true);
      return { success: false };
    }
  }

  // ── Step: install-whisper ────────────────────────────────────────────────
  if (hasVoice) {
    const stepName = 'install-whisper';
    const { start, end } = ranges[stepName];
    const stepProgress = makeStepProgress(emit, stepName, start, end, 'Installing Whisper...');

    try {
      if (installedServices.whisper) {
        logger.info('installer: Whisper already installed — skipping');
        emitProgress(emit, stepName, end, 'Whisper already installed ✓');
      } else {
        emitProgress(emit, stepName, start, 'Creating Whisper virtual environment...');
        const venvPython = await createVenv({
          service: 'whisper',
          installDir,
          pythonExe,
          packages: ['faster-whisper'],
          onProgress: stepProgress,
        });
        emitProgress(emit, stepName, end, 'Whisper installed ✓');
        emitServiceComplete(emit, 'whisper', venvPython);
        persistServiceComplete('whisper', venvPython);
        manifest.markServiceInstalled(getSettings(), 'whisper', venvPython);
      }
    } catch (err) {
      logger.error(`installer: install-whisper failed — ${err.message}`);
      emitError(emit, stepName, `Failed to install Whisper: ${err.message}`, true);
      return { success: false };
    }
  }

  // ── Step: install-kokoro ─────────────────────────────────────────────────
  if (hasVoice) {
    const stepName = 'install-kokoro';
    const { start, end } = ranges[stepName];
    const stepProgress = makeStepProgress(emit, stepName, start, end, 'Installing Kokoro TTS...');

    try {
      if (installedServices.kokoro) {
        logger.info('installer: Kokoro already installed — skipping');
        emitProgress(emit, stepName, end, 'Kokoro already installed ✓');
      } else {
        emitProgress(emit, stepName, start, 'Creating Kokoro virtual environment...');
        const venvPython = await createVenv({
          service: 'kokoro',
          installDir,
          pythonExe,
          packages: ['kokoro-onnx', 'soundfile'],
          onProgress: stepProgress,
        });
        emitProgress(emit, stepName, end, 'Kokoro installed ✓');
        emitServiceComplete(emit, 'kokoro', venvPython);
        persistServiceComplete('kokoro', venvPython);
        manifest.markServiceInstalled(getSettings(), 'kokoro', venvPython);
      }
    } catch (err) {
      logger.error(`installer: install-kokoro failed — ${err.message}`);
      emitError(emit, stepName, `Failed to install Kokoro: ${err.message}`, true);
      return { success: false };
    }
  }

  // ── Step: download-flux ──────────────────────────────────────────────────
  if (hasImage) {
    const stepName = 'download-flux';
    const { start, end } = ranges[stepName];

    // Determine which checkpoint the wizard recommended; fall back to FLUX.1-schnell
    const imageModelId = models.image || 'FLUX.1-schnell-fp8';
    const catalogEntry = IMAGE_CHECKPOINT_CATALOG[imageModelId] ?? IMAGE_CHECKPOINT_CATALOG['FLUX.1-schnell-fp8'];
    const resolvedModelId = IMAGE_CHECKPOINT_CATALOG[imageModelId] ? imageModelId : 'FLUX.1-schnell-fp8';

    const stepProgress = makeStepProgress(emit, stepName, start, end, `Downloading ${resolvedModelId}...`);

    try {
      const hfToken = getSettings().get('settings.hfToken', null) || null;
      logger.info(`installer: download-flux — model: ${resolvedModelId}, hfToken: ${hfToken ? 'present' : 'MISSING'}`);
      emitProgress(emit, stepName, start, `Downloading ${resolvedModelId} (≈${catalogEntry.sizeGB} GB)...`);
      await downloadImageCheckpoint(installDir, resolvedModelId, stepProgress, hfToken);
      emitProgress(emit, stepName, end, `${resolvedModelId} ready ✓`);

      const checkpointFilePath = path.join(
        installDir,
        'comfyui', 'ComfyUI_windows_portable', 'ComfyUI', 'models',
        catalogEntry.subfolder ?? 'checkpoints',
        catalogEntry.filename
      );
      manifest.markModelInstalled(getSettings(), {
        modelId: resolvedModelId,
        backend: 'comfyui',
        capability: 'image',
        sizeGB: catalogEntry.sizeGB,
        filePath: checkpointFilePath,
      });
      // Persist the image model ID so comfyui.js uses the correct checkpoint at runtime
      getSettings().set('settings.models.image', resolvedModelId);
    } catch (err) {
      logger.error(`installer: download-flux failed — ${err.message}`);
      emitError(emit, stepName, `Failed to download image model: ${err.message}`, true);
      return { success: false };
    }
  }

  // ── Step: download-whisper-model ─────────────────────────────────────────
  if (hasVoice) {
    const stepName = 'download-whisper-model';
    const { start, end } = ranges[stepName];
    const stepProgress = makeStepProgress(emit, stepName, start, end, 'Downloading Whisper model...');

    try {
      emitProgress(emit, stepName, start, 'Downloading Whisper medium model...');
      await downloadWhisperModel(installDir, stepProgress);
      emitProgress(emit, stepName, end, 'Whisper model ready ✓');
      const whisperModelDir = require('path').join(installDir, 'venvs', 'whisper', 'models');
      manifest.markModelInstalled(getSettings(), {
        modelId: 'whisper-medium',
        backend: 'whisper',
        capability: 'stt',
        sizeGB: 1.5,
        filePath: whisperModelDir,
      });
    } catch (err) {
      logger.error(`installer: download-whisper-model failed — ${err.message}`);
      emitError(emit, stepName, `Failed to download Whisper model: ${err.message}`, true);
      return { success: false };
    }
  }

  // ── Step: download-kokoro-model ──────────────────────────────────────────
  if (hasVoice) {
    const stepName = 'download-kokoro-model';
    const { start, end } = ranges[stepName];
    const stepProgress = makeStepProgress(emit, stepName, start, end, 'Downloading Kokoro model...');

    try {
      emitProgress(emit, stepName, start, 'Downloading Kokoro TTS model...');
      await downloadKokoroModel(installDir, stepProgress);
      emitProgress(emit, stepName, end, 'Kokoro model ready ✓');
      const kokoroModelDir = require('path').join(installDir, 'venvs', 'kokoro', 'models');
      manifest.markModelInstalled(getSettings(), {
        modelId: 'kokoro-v0.19',
        backend: 'kokoro',
        capability: 'tts',
        sizeGB: 0.3,
        filePath: kokoroModelDir,
      });
    } catch (err) {
      logger.error(`installer: download-kokoro-model failed — ${err.message}`);
      emitError(emit, stepName, `Failed to download Kokoro model: ${err.message}`, true);
      return { success: false };
    }
  }

  // ── Steps: download-llm-{cap} ────────────────────────────────────────────
  // Fetch the list of already-pulled models once before looping.
  // This lets us skip pulls for models the user already has, even if they were
  // pulled outside of Noxio (e.g. via the Ollama CLI directly).
  let pulledModels = [];
  try {
    const listed = await ollama.listModels();
    pulledModels = listed.map((m) => m.name);
  } catch (_) { /* non-fatal — proceed and let the pull succeed or fail naturally */ }

  for (const cap of llmCaps) {
    const stepName = `download-llm-${cap}`;
    const { start, end } = ranges[stepName];
    const model = models[cap];

    try {
      // Check if already present (exact tag match or same base name without tag)
      const alreadyPulled = pulledModels.some(
        (m) => m === model || m.startsWith(model.split(':')[0] + ':')
      );

      if (alreadyPulled) {
        logger.info(`installer: model "${model}" already pulled — skipping`);
        emitProgress(emit, stepName, end, `${model} already available ✓`);
        manifest.markModelInstalled(getSettings(), {
          modelId: model,
          backend: 'ollama',
          capability: cap,
          sizeGB: null,
          filePath: null,
        });
        continue;
      }

      emitProgress(emit, stepName, start, `Downloading ${model}...`);
      await downloadModel({
        model,
        source: 'ollama',
        onProgress: ({ percent }) => {
          const overall = Math.round(start + (percent / 100) * (end - start));
          emitProgress(emit, stepName, overall, `Downloading ${model}... ${percent}%`);
        },
      });
      emitProgress(emit, stepName, end, `${model} ready ✓`);
      manifest.markModelInstalled(getSettings(), {
        modelId: model,
        backend: 'ollama',
        capability: cap,
        sizeGB: null,
        filePath: null,
      });
    } catch (err) {
      logger.error(`installer: download-llm-${cap} failed — ${err.message}`);
      emitError(emit, stepName, `Failed to download ${model}: ${err.message}`, true);
      return { success: false };
    }
  }

  // ── Done ─────────────────────────────────────────────────────────────────
  emitProgress(emit, 'complete', 100, 'Installation complete ✓');
  logger.info('installer: all steps complete');
  return { success: true };
}

module.exports = { runInstallation };
