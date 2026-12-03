'use strict';

const logger = require('../utils/logger');

/** @type {AbortController|null} */
let _abortController = null;

/**
 * Streams a chat completion from an OpenAI-compatible endpoint (LM Studio, Jan, etc.)
 * to the renderer via IPC events. Sends 'stream-token' for each content chunk and
 * 'stream-complete' when done.
 *
 * @param {string} model
 * @param {Array<{role: string, content: string}>} messages
 * @param {(channel: string, ...args: any[]) => void} [emit] - Receives stream-token and stream-complete
 * @param {{systemPrompt?: string}} options
 * @param {string} baseUrl - e.g. 'http://localhost:1234'
 * @param {string} [apiKey] - sent as a Bearer token (e.g. a Noxio hub's token)
 * @returns {Promise<void>}
 */
/** Adds `Authorization: Bearer <key>` when a key is set. */
function authHeaders(apiKey, extra = {}) {
  return apiKey ? { ...extra, Authorization: `Bearer ${apiKey}` } : extra;
}

async function generateStream(model, messages, emit = () => {}, options = {}, baseUrl = 'http://localhost:1234', apiKey = '') {
  if (_abortController) {
    _abortController.abort();
  }
  _abortController = new AbortController();
  const { signal } = _abortController;

  let messagesWithSystem = messages;
  if (options.systemPrompt?.trim()) {
    messagesWithSystem = [{ role: 'system', content: options.systemPrompt }, ...messages];
  }

  let completeSent = false;
  function sendComplete() {
    if (completeSent) return;
    completeSent = true;
    emit('stream-complete');
    _abortController = null;
  }

  try {
    logger.info(`openai-compat: generateStream — model: ${model}, endpoint: ${baseUrl}`);
    const response = await fetch(`${baseUrl}/v1/chat/completions`, {
      method: 'POST',
      headers: authHeaders(apiKey, { 'Content-Type': 'application/json' }),
      body: JSON.stringify({ model, messages: messagesWithSystem, stream: true }),
      signal,
    });

    if (!response.ok) {
      const body = await response.json().catch(() => null);
      const msg = body?.error?.message ?? `HTTP ${response.status}`;
      emit('stream-error', response.status === 401 ? `${msg} (check the API key in Settings → Chat)` : msg);
      throw new Error(msg);
    }

    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';

    while (true) {
      const { done, value } = await reader.read();
      if (done) break;

      buffer += decoder.decode(value, { stream: true });
      const lines = buffer.split('\n');
      buffer = lines.pop();

      for (const line of lines) {
        const trimmed = line.trim();
        if (!trimmed || trimmed === 'data: [DONE]') continue;
        if (!trimmed.startsWith('data: ')) continue;

        try {
          const obj = JSON.parse(trimmed.slice(6));
          if (obj.error?.message) emit('stream-error', obj.error.message);
          const content = obj.choices?.[0]?.delta?.content;
          if (content) emit('stream-token', content);
        } catch (_) { /* skip malformed lines */ }
      }
    }
  } catch (err) {
    if (err.name !== 'AbortError') {
      logger.error(`openai-compat: generateStream error — ${err.message}`);
    }
  } finally {
    sendComplete();
  }
}

/**
 * Lists models available at the given OpenAI-compatible endpoint.
 * @param {string} baseUrl
 * @param {string} [apiKey]
 * @returns {Promise<Array<{name: string, size: number, modifiedAt: string}>>}
 */
async function listModels(baseUrl = 'http://localhost:1234', apiKey = '') {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 3000);
  try {
    const res = await fetch(`${baseUrl}/v1/models`, { signal: controller.signal, headers: authHeaders(apiKey) });
    if (!res.ok) return [];
    const data = await res.json();
    return (data.data ?? []).map((m) => ({ name: m.id, size: 0, modifiedAt: '' }));
  } catch (_) {
    return [];
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Aborts the currently active generateStream request, if any.
 */
function stopGeneration() {
  if (_abortController) {
    logger.info('openai-compat: stopGeneration() called');
    _abortController.abort();
    _abortController = null;
  }
}

module.exports = { generateStream, listModels, stopGeneration };
