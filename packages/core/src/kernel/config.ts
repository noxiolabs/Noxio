/**
 * @file config.ts
 * @description The headless core's config file (`<home>/config.json`). One
 * format for every machine: a hub lists the nodes it controls; a node only
 * lists who may call it. Created with safe defaults (and a random token) on
 * first run.
 */

import fs from 'fs';
import os from 'os';
import path from 'path';
import crypto from 'crypto';

/** A remote Noxio core this hub sends work to (e.g. one system of the PC). */
export interface NodeConfig {
  /** Short name used in model ids: `<model>@<id>`, e.g. 'xwin'. */
  id: string;
  /** Base URL tried first, e.g. the direct cable 'http://10.0.0.3:11200'. */
  url: string;
  /** Tried in order when `url` doesn't answer (e.g. Tailscale). */
  fallbackUrls?: string[];
  /** The node's own token (from its config.json). */
  token: string;
  /** Nodes that share one machine share a slot; only one of them runs at a time. */
  slot?: string;
  /** Whether uncensored models may run here. Default false. */
  allowUncensored?: boolean;
  /** Jobs run at once on this node. Default 1 (one GPU). */
  maxConcurrent?: number;
  /** One line for the orchestrator: what this system is for. */
  description?: string;
  /** Model used when a job for this node doesn't name one. */
  defaultModel?: string;
  /** Chat models on this node get tools that act on it (commands, files); the node needs `tools.enabled`. */
  tools?: boolean;
}

/** A machine that runs one system at a time (the PC: main | xwin | xubuntu). */
export interface SlotConfig {
  id: string;
  /** Id of the power controller (from a plugin) that boots and switches it. */
  power?: string;
  /** Boot the machine when a job needs it and it's off. Default true. */
  autoPowerOn?: boolean;
  /** Seconds without keyboard/mouse input before the user counts as away. Default 600. */
  userIdleSeconds?: number;
  /** When a node can't tell whether the user is active: 'ask' (default) or 'idle'. */
  unknownActivity?: 'ask' | 'idle';
  /** GPU use (%) with no Noxio job running that counts as "busy with your own work". Default 20. */
  gpuBusyPercent?: number;
  /** Network traffic (KB/s, received + sent, last-minute average) that counts as busy: a download, copy or sync. Default 500. */
  netBusyKBps?: number;
  /** CPU use (%, last-minute average) that counts as busy. Default 60. */
  cpuBusyPercent?: number;
  /**
   * Shut the machine down after it has sat idle this long on one of `systems`
   * (no Noxio jobs, nothing held awake, nobody using it, GPU quiet). For
   * machines that can be woken from off but not from sleep. Off by default.
   */
  idleOff?: { systems: string[]; minutes: number };
}

export interface ModelConfig {
  uncensored?: boolean;
  /** Ollama thinking mode. Default false (the eval showed it hurts small models). */
  think?: boolean;
  numCtx?: number;
}

export interface NoxioConfig {
  /** This machine/system's name, e.g. 'g14', 'xwin'. */
  nodeId: string;
  /** One line for the orchestrator about this machine, e.g. 'always on, 6GB GPU: short, light jobs only'. */
  description?: string;
  server: { host: string | string[]; port: number };
  /** Every request except GET /health must send `Authorization: Bearer <token>`. */
  token: string;
  /** Client IPs allowed besides loopback. Empty = any address (the token is still required). */
  allowedClients: string[];
  ollama: {
    url: string;
    keepAlive?: string;
    /** Context for every request. Unset: Ollama's default, raised automatically for long prompts up to maxAutoCtx. */
    numCtx?: number;
    /** Cap for the automatic context (default 32768). Lower it on small GPUs. */
    maxAutoCtx?: number;
    /** Start and keep `ollama serve` running if nothing answers at `url` (machines that boot unattended). */
    manage?: boolean;
    /** The ollama binary for `manage` (default 'ollama' on PATH). */
    command?: string;
    /** OLLAMA_MODELS for a managed Ollama, e.g. 'L:\\models\\ollama'. */
    modelsDir?: string;
  };
  openaiCompat: { id: string; url: string; apiKey?: string }[];
  claude: {
    enabled: boolean;
    /** The Claude Code CLI. On Windows this may need the full path to claude.exe. */
    command: string;
    /** Extra arguments before Noxio's own (e.g. a script path when command is node). */
    commandArgs?: string[];
    defaultModel?: string;
    /** Hard timeout for one Claude call. */
    timeoutSeconds: number;
    /** Background (non-interactive) Claude calls allowed per day, so jobs never use up the user's limit. */
    dailyBackgroundLimit: number;
    /**
     * Background calls stop once a usage window is this full (0-1), leaving the rest for the user.
     * Read from the CLI's own rate-limit report after every call.
     */
    backgroundReserve: { fiveHour: number; sevenDay: number };
    /**
     * Folder where Claude works as a full Claude Code agent when a chat-page chat is with Claude
     * (its tools, CLAUDE.md and memory; edits and commands wait for Approve in the chat).
     * Unset: chat-page Claude only talks.
     */
    agentDir?: string;
    /** One agent turn's limit, approvals included (default 60). */
    agentTimeoutMinutes?: number;
    /** How long an edit/command waits for Approve before it's denied (default 30). */
    approvalWaitMinutes?: number;
  };
  /** Per-model settings, keyed by the exact model name. */
  models: Record<string, ModelConfig>;
  nodes: NodeConfig[];
  slots: SlotConfig[];
  /** Plugin modules to load: a path, or { path, options }. */
  plugins: (string | { path: string; options?: Record<string, unknown> })[];
  /** Whether this machine, as a node, accepts uncensored models. */
  allowUncensored: boolean;
  /**
   * Task jobs (try-and-fail coding loops) run model-written code through the
   * submitter's check command, so they are off unless enabled for this machine.
   */
  /** On a node: let the hub run commands and file tools here for chat models (as this service's user). */
  tools?: {
    enabled: boolean;
    /** Where relative paths and commands start (e.g. 'L:\\' on xwin). Default: the Noxio home. */
    workDir?: string;
  };
  tasks: {
    enabled: boolean;
    /** Model for tasks that don't name one. Default: the node's defaultModel / orchestrator model. */
    model?: string;
  };
  /** The chat model behind the virtual model id 'noxio'. */
  orchestrator: {
    model: string;
    maxToolRounds: number;
    /** web_search and read_page tools (default on). */
    webTools?: boolean;
    /** Extra rules appended to the orchestrator's built-in ones. */
    rules?: string[];
    /** Local model for 'laptop' jobs when none is named. Default: the orchestrator model. */
    localJobModel?: string;
    /** Where the 'auto' model sends real work: a node (its default model) or model@node. Default: the first node with a default model that allows uncensored models. */
    autoPc?: string;
  };
}

export const DEFAULT_PORT = 11200;

/** Where the core keeps its config and data. NOXIO_HOME overrides. */
export function noxioHome(): string {
  if (process.env.NOXIO_HOME) return path.resolve(process.env.NOXIO_HOME);
  if (process.platform === 'win32') {
    return path.join(process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming'), 'Noxio', 'core');
  }
  return path.join(process.env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config'), 'noxio');
}

export function defaultConfig(): NoxioConfig {
  return {
    nodeId: os.hostname().toLowerCase(),
    server: { host: '127.0.0.1', port: DEFAULT_PORT },
    token: crypto.randomBytes(24).toString('base64url'),
    allowedClients: [],
    ollama: { url: 'http://127.0.0.1:11434', keepAlive: '10m' },
    openaiCompat: [],
    claude: { enabled: true, command: 'claude', timeoutSeconds: 600, dailyBackgroundLimit: 40, backgroundReserve: { fiveHour: 0.6, sevenDay: 0.75 } },
    models: {},
    nodes: [],
    slots: [],
    plugins: [],
    allowUncensored: false,
    tasks: { enabled: false },
    orchestrator: { model: 'orchestrator', maxToolRounds: 6 },
  };
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

/** Deep-merges `over` onto `base` (objects merge, arrays and scalars replace). */
export function mergeConfig<T>(base: T, over: unknown): T {
  if (!isPlainObject(base) || !isPlainObject(over)) return (over === undefined ? base : over) as T;
  const out: Record<string, unknown> = { ...base };
  for (const [k, v] of Object.entries(over)) {
    out[k] = isPlainObject(v) && isPlainObject(out[k]) ? mergeConfig(out[k], v) : v;
  }
  return out as T;
}

export class ConfigError extends Error {}

/** Checks the fields the core depends on; throws ConfigError with every problem found. */
export function validateConfig(c: NoxioConfig): NoxioConfig {
  const problems: string[] = [];
  if (!c.nodeId || !/^[a-z0-9][a-z0-9-]*$/i.test(c.nodeId)) problems.push('nodeId must be letters, digits and dashes');
  if (!Number.isInteger(c.server?.port) || c.server.port < 1 || c.server.port > 65535) problems.push('server.port must be 1-65535');
  if (!c.token || c.token.length < 16) problems.push('token must be at least 16 characters');
  const ids = new Set<string>();
  for (const n of c.nodes ?? []) {
    if (!n.id || !/^[a-z0-9][a-z0-9-]*$/i.test(n.id)) problems.push(`node id '${n.id}' must be letters, digits and dashes`);
    if (ids.has(n.id)) problems.push(`node id '${n.id}' is listed twice`);
    ids.add(n.id);
    if (!/^https?:\/\//.test(n.url ?? '')) problems.push(`node '${n.id}': url must start with http:// or https://`);
    if (!n.token) problems.push(`node '${n.id}': token is required`);
    if (n.slot && !(c.slots ?? []).some((s) => s.id === n.slot)) problems.push(`node '${n.id}': slot '${n.slot}' is not in slots`);
  }
  if (problems.length) throw new ConfigError(`invalid config:\n  - ${problems.join('\n  - ')}`);
  return c;
}

/**
 * Loads `<home>/config.json`, creating it with defaults when missing.
 * The file is written with owner-only permissions because it holds tokens.
 */
export function loadConfig(file = path.join(noxioHome(), 'config.json')): { config: NoxioConfig; file: string; created: boolean } {
  let created = false;
  let raw: unknown = {};
  if (fs.existsSync(file)) {
    try {
      // Strip a UTF-8 byte-order mark (Windows PowerShell and Notepad write one).
      raw = JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
    } catch (err) {
      throw new ConfigError(`${file} is not valid JSON: ${(err as Error).message}`);
    }
  } else {
    const fresh = defaultConfig();
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify(fresh, null, 2) + '\n', { mode: 0o600 });
    raw = fresh;
    created = true;
  }
  const config = validateConfig(mergeConfig(defaultConfig(), raw));
  return { config, file, created };
}
