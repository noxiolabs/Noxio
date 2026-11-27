/**
 * @file image-api.test.js
 * @description Unit tests for the image job queue and the local image API.
 * The GPU session and generator are stubbed, so no ComfyUI is needed.
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';

const { createImageQueue } = require('../packages/core/dist/api/image-queue');
const { createImageApiServer } = require('../packages/core/dist/api/image-api-server');
const { ImageGenerationError } = require('../packages/core/dist/services/comfyui');

const PNG_DATA_URL = `data:image/png;base64,${Buffer.from('png-bytes').toString('base64')}`;
const SETTINGS = { model: 'FLUX.2-klein-9b-fp8', aspect_ratio: '4:5', quality: 'standard' };

let outputDir;
let sessions;
let generated;

/** Builds a queue whose generator can be swapped per test. */
function makeQueue(generate = async () => PNG_DATA_URL) {
  return createImageQueue({
    runSession: async (work) => {
      sessions += 1;
      await work({ cancelled: false });
    },
    generate: async (params) => {
      generated.push(params);
      return generate(params);
    },
    getOutputDir: () => outputDir,
    describeSettings: (s) => ({ ...s, steps: 8 }),
  });
}

beforeEach(() => {
  outputDir = fs.mkdtempSync(path.join(os.tmpdir(), 'noxio-api-'));
  sessions = 0;
  generated = [];
});

afterEach(() => {
  fs.rmSync(outputDir, { recursive: true, force: true });
});

describe('image queue', () => {
  it('saves each image with its seed and a settings sidecar', async () => {
    const queue = makeQueue();
    const job = await queue.submit({ ...SETTINGS, prompt: 'earring', n: 2, seed: 100, references: [] }).done;

    expect(job.status).toBe('succeeded');
    expect(job.images.map((i) => i.seed)).toEqual([100, 101]);
    expect(fs.existsSync(job.images[0].path)).toBe(true);

    const sidecar = JSON.parse(fs.readFileSync(job.images[1].path.replace(/\.png$/, '.json'), 'utf8'));
    expect(sidecar).toMatchObject({ prompt: 'earring', seed: 101, steps: 8, aspect_ratio: '4:5' });
  });

  it('picks a different random seed per image when none is given', async () => {
    const job = await makeQueue().submit({ ...SETTINGS, prompt: 'x', n: 3, references: [] }).done;
    expect(new Set(job.images.map((i) => i.seed)).size).toBe(3);
  });

  it('runs jobs in order inside one GPU session', async () => {
    const queue = makeQueue();
    const first = queue.submit({ ...SETTINGS, prompt: 'first', n: 1, references: [] });
    const second = queue.submit({ ...SETTINGS, prompt: 'second', n: 1, references: [] });
    await Promise.all([first.done, second.done]);

    expect(generated.map((g) => g.prompt)).toEqual(['first', 'second']);
    expect(sessions).toBe(1);
  });

  it('stops a batch at the first failure, keeping the code and earlier images', async () => {
    let calls = 0;
    const queue = makeQueue(async () => {
      calls += 1;
      if (calls === 2) throw new ImageGenerationError('out_of_vram', 'CUDA out of memory');
      return PNG_DATA_URL;
    });
    const job = await queue.submit({ ...SETTINGS, prompt: 'x', n: 3, references: [] }).done;

    expect(job.status).toBe('failed');
    expect(job.error.code).toBe('out_of_vram');
    expect(job.images).toHaveLength(1);
    expect(calls).toBe(2);
  });

  it('cancels a queued job before it runs', async () => {
    let release;
    const queue = makeQueue(() => new Promise((resolve) => { release = () => resolve(PNG_DATA_URL); }));
    const running = queue.submit({ ...SETTINGS, prompt: 'a', n: 1, references: [] });
    const waiting = queue.submit({ ...SETTINGS, prompt: 'b', n: 1, references: [] });

    expect(queue.cancel(waiting.id).status).toBe('cancelled');
    await new Promise((resolve) => setImmediate(resolve));
    release();
    await running.done;

    expect(generated.map((g) => g.prompt)).toEqual(['a']);
  });

  it('fails everything still queued when the GPU session is aborted', async () => {
    const signal = { cancelled: false };
    const queue = createImageQueue({
      runSession: (work) => work(signal),
      generate: async () => {
        signal.cancelled = true;
        throw new ImageGenerationError('cancelled', 'Image generation cancelled');
      },
      getOutputDir: () => outputDir,
      describeSettings: (s) => s,
    });
    const first = queue.submit({ ...SETTINGS, prompt: 'a', n: 1, references: [] });
    const second = queue.submit({ ...SETTINGS, prompt: 'b', n: 1, references: [] });

    expect((await first.done).error.code).toBe('cancelled');
    expect((await second.done).error.code).toBe('cancelled');
  });
});

describe('image API server', () => {
  let server;
  let base;

  async function start(overrides = {}) {
    server = createImageApiServer({
      queue: makeQueue(overrides.generate),
      getImageModel: () => 'FLUX.2-klein-9b-fp8',
      assertModelAvailable: overrides.assertModelAvailable ?? (() => {}),
      getBlockedReason: overrides.getBlockedReason ?? (() => null),
      getOutputDir: () => outputDir,
    });
    await server.listen(0);
    base = `http://127.0.0.1:${server.port()}`;
  }

  /** Polls a job until it reaches a final state. */
  async function waitForJob(id) {
    for (;;) {
      const job = await (await fetch(`${base}/v1/images/jobs/${id}`)).json();
      if (!['queued', 'running'].includes(job.status)) return job;
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
  }

  const postJson = (route, body, headers = {}) => fetch(`${base}${route}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body: JSON.stringify(body),
  });

  afterEach(async () => {
    await server.close();
  });

  it('accepts a job with references, aspect, seed and returns its result by id', async () => {
    await start();
    const refPath = path.join(outputDir, 'ref.png');
    fs.writeFileSync(refPath, 'ref');

    const res = await postJson('/v1/images/jobs', {
      prompt: 'earring', n: 2, aspect_ratio: '4:5', quality: 'high', seed: 7,
      reference_images: [refPath, PNG_DATA_URL],
    });
    expect(res.status).toBe(202);
    const accepted = await res.json();
    expect(accepted.id).toMatch(/^imgjob_/);

    const job = await waitForJob(accepted.id);
    expect(job.status).toBe('succeeded');
    expect(job.images.map((i) => i.seed)).toEqual([7, 8]);
    expect(job.images[0].settings).toMatchObject({ aspect_ratio: '4:5', quality: 'high', steps: 8 });
    expect(generated[0].references).toHaveLength(2);
    expect(generated[0].references[0]).toMatch(/^data:image\/png;base64,/);
  });

  it('answers /v1/images/generations in OpenAI format', async () => {
    await start();
    const res = await postJson('/v1/images/generations', { prompt: 'a cat', n: 1, size: '896x1120', quality: 'low' });
    expect(res.status).toBe(200);
    const body = await res.json();

    expect(body.created).toEqual(expect.any(Number));
    expect(Buffer.from(body.data[0].b64_json, 'base64').toString()).toBe('png-bytes');
    expect(generated[0]).toMatchObject({ aspect_ratio: '4:5', quality: 'draft' });
    expect(body.data[0].seed).toEqual(expect.any(Number));
  });

  it('serves a downloadable url when response_format is url', async () => {
    await start();
    const res = await postJson('/v1/images/generations', { prompt: 'a cat', response_format: 'url' });
    const { data } = await res.json();
    const file = await fetch(data[0].url);
    expect(file.status).toBe(200);
    expect(await file.text()).toBe('png-bytes');
  });

  it('accepts multipart reference images on /v1/images/edits', async () => {
    await start();
    const form = new FormData();
    form.append('prompt', 'earring');
    form.append('image[]', new Blob(['ref'], { type: 'image/jpeg' }), 'a.jpg');
    form.append('image[]', new Blob(['ref2'], { type: 'image/png' }), 'b.png');

    const res = await fetch(`${base}/v1/images/edits`, { method: 'POST', body: form });
    expect(res.status).toBe(200);
    expect(generated[0].references).toHaveLength(2);
    expect(generated[0].references[0]).toMatch(/^data:image\/jpeg;base64,/);
  });

  it('reports a failed OpenAI-format request with the distinct error code', async () => {
    await start({ generate: async () => { throw new ImageGenerationError('out_of_vram', 'CUDA out of memory'); } });
    const res = await postJson('/v1/images/generations', { prompt: 'a cat' });
    expect(res.status).toBe(503);
    expect((await res.json()).error.code).toBe('out_of_vram');
  });

  it('rejects up front when the model files are missing', async () => {
    await start({ assertModelAvailable: () => { throw new ImageGenerationError('model_not_loaded', 'missing'); } });
    const res = await postJson('/v1/images/jobs', { prompt: 'a cat' });
    expect(res.status).toBe(503);
    expect((await res.json()).error.code).toBe('model_not_loaded');
  });

  it('rejects new work while the GPU is reserved', async () => {
    await start({ getBlockedReason: () => 'Game mode is on' });
    const res = await postJson('/v1/images/jobs', { prompt: 'a cat' });
    expect(res.status).toBe(503);
    expect((await res.json()).error.code).toBe('gpu_unavailable');
  });

  it.each([
    [{ }, 'prompt'],
    [{ prompt: 'x', n: 0 }, 'n'],
    [{ prompt: 'x', n: 101 }, 'n'],
    [{ prompt: 'x', aspect_ratio: '2:1' }, 'aspect_ratio'],
    [{ prompt: 'x', size: '512x512' }, 'size'],
    [{ prompt: 'x', quality: 'ultra' }, 'quality'],
    [{ prompt: 'x', seed: -1 }, 'seed'],
    [{ prompt: 'x', model: 'dall-e-3' }, 'model'],
    [{ prompt: 'x', reference_images: ['C:/does/not/exist.png'] }, 'reference_images'],
  ])('rejects invalid input %j', async (body, param) => {
    await start();
    const res = await postJson('/v1/images/jobs', body);
    expect(res.status).toBe(400);
    expect((await res.json()).error.param).toBe(param);
  });

  it('returns 404 for an unknown job and cancels with DELETE', async () => {
    await start();
    expect((await fetch(`${base}/v1/images/jobs/imgjob_nope`)).status).toBe(404);

    const { id } = await (await postJson('/v1/images/jobs', { prompt: 'a' })).json();
    const res = await fetch(`${base}/v1/images/jobs/${id}`, { method: 'DELETE' });
    expect(res.status).toBe(200);
  });

  it('refuses browser origins and foreign Host headers', async () => {
    await start();
    expect((await postJson('/v1/images/jobs', { prompt: 'a' }, { origin: 'https://evil.example' })).status).toBe(403);

    const http = require('http');
    const status = await new Promise((resolve) => {
      http.get({ host: '127.0.0.1', port: server.port(), path: '/v1/models', headers: { host: 'evil.example' } }, (r) => {
        r.resume();
        resolve(r.statusCode);
      });
    });
    expect(status).toBe(403);
  });

  it('does not serve files outside the output folder', async () => {
    await start();
    const res = await fetch(`${base}/v1/images/files/..%2F..%2Fsecret.txt`);
    expect(res.status).toBe(404);
  });

  it('lists the active image model', async () => {
    await start();
    const body = await (await fetch(`${base}/v1/models`)).json();
    expect(body).toMatchObject({ object: 'list', data: [{ id: 'FLUX.2-klein-9b-fp8', object: 'model' }] });
  });
});
