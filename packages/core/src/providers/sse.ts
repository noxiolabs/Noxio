/**
 * @file sse.ts
 * @description Readers for the two streaming formats the core consumes:
 * server-sent events (OpenAI-style `data: {...}` lines) and NDJSON.
 */

/** Yields the JSON payload of every `data:` event until `[DONE]` or the end. */
export async function* readSse(body: ReadableStream<Uint8Array>): AsyncGenerator<any> {
  for await (const line of readLines(body)) {
    if (!line.startsWith('data:')) continue;
    const data = line.slice(5).trim();
    if (data === '[DONE]') return;
    try { yield JSON.parse(data); } catch { /* skip malformed events */ }
  }
}

/** Yields one parsed object per NDJSON line. */
export async function* readNdjson(body: ReadableStream<Uint8Array>): AsyncGenerator<any> {
  for await (const line of readLines(body)) {
    if (!line) continue;
    try { yield JSON.parse(line); } catch { /* skip malformed lines */ }
  }
}

async function* readLines(body: ReadableStream<Uint8Array>): AsyncGenerator<string> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buf = '';
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      buf += decoder.decode(value, { stream: true });
      let nl: number;
      while ((nl = buf.indexOf('\n')) >= 0) {
        yield buf.slice(0, nl).replace(/\r$/, '').trim();
        buf = buf.slice(nl + 1);
      }
    }
    if (buf.trim()) yield buf.trim();
  } finally {
    reader.releaseLock();
  }
}
