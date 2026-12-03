/**
 * @file image-api-server.js
 * @description Local HTTP API for image generation, in OpenAI's format.
 *
 *   POST   /v1/images/generations  OpenAI-compatible; waits for the images
 *   POST   /v1/images/edits        OpenAI-compatible with multipart reference images
 *   POST   /v1/images/jobs         Queues a job and returns its ID straight away
 *   GET    /v1/images/jobs         Lists known jobs
 *   GET    /v1/images/jobs/:id     Job status and results
 *   DELETE /v1/images/jobs/:id     Cancels a job
 *   GET    /v1/images/files/:name  Downloads a saved image
 *   GET    /v1/models              The active image model
 *
 * Binds to loopback only. Requests with a browser Origin or a foreign Host header
 * are refused, so a website the user visits can't drive the API.
 */

'use strict';

const fs = require('fs');
const http = require('http');
const path = require('path');
const logger = require('../utils/logger');
const { ASPECT_SIZES } = require('../services/comfyui');

/** Default port for the local API */
const DEFAULT_API_PORT = 11200;

/** Largest accepted request body. Reference images travel inline as base64. */
const MAX_BODY_BYTES = 200 * 1024 * 1024;

const MAX_IMAGES_PER_JOB = 100;
const MAX_REFERENCE_IMAGES = 4;
const MAX_SEED = 2 ** 32;

/** Accepted quality names, including OpenAI's, mapped to Noxio's presets */
const QUALITY_PRESETS = {
  draft: 'draft', standard: 'standard', high: 'high',
  low: 'draft', medium: 'standard', auto: 'standard',
};

const IMAGE_MIME_TYPES = {
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp',
};

/** Failure codes that mean "the GPU side isn't ready", which callers may retry */
const SERVICE_ERROR_CODES = new Set(['model_not_loaded', 'out_of_vram', 'gpu_unavailable', 'service_unavailable', 'generation_timeout']);

/** An error that maps directly to an HTTP response in OpenAI's error format. */
class ApiError extends Error {
  /**
   * @param {number} status - HTTP status
   * @param {string} code - Stable machine-readable code
   * @param {string} message - Human-readable explanation
   * @param {string|null} [param] - The request field at fault
   */
  constructor(status, code, message, param = null) {
    super(message);
    this.status = status;
    this.code = code;
    this.param = param;
  }
}

/** Returns the ApiError for a bad request field. */
function invalid(param, message) {
  return new ApiError(400, 'invalid_request', message, param);
}

/**
 * Turns a reference given as a file path or data URL into a data URL.
 *
 * @param {*} reference
 * @returns {{ dataUrl: string, source: string }}
 */
function loadReference(reference) {
  if (typeof reference !== 'string' || !reference) {
    throw invalid('reference_images', 'Each reference image must be a file path or data URL');
  }
  if (reference.startsWith('data:')) {
    if (!/^data:image\/[a-z+]+;base64,/.test(reference)) {
      throw invalid('reference_images', 'Reference data URLs must be base64-encoded images');
    }
    return { dataUrl: reference, source: 'inline' };
  }

  const mimeType = IMAGE_MIME_TYPES[path.extname(reference).toLowerCase()];
  if (!mimeType) {
    throw invalid('reference_images', `Unsupported reference image type: ${reference}`);
  }
  try {
    return { dataUrl: `data:${mimeType};base64,${fs.readFileSync(reference).toString('base64')}`, source: reference };
  } catch (err) {
    throw invalid('reference_images', `Could not read reference image: ${reference}`);
  }
}

/**
 * Validates a request body into queue settings.
 *
 * @param {Object} body - Parsed request fields
 * @param {string} imageModel - The active image model
 * @returns {Object} Settings for the image queue
 * @throws {ApiError} If any field is invalid
 */
function parseImageRequest(body, imageModel) {
  const { prompt, model, seed, reference_images: rawReferences = [] } = body;

  if (typeof prompt !== 'string' || !prompt.trim()) throw invalid('prompt', 'prompt is required');

  const n = body.n === undefined ? 1 : Number(body.n);
  if (!Number.isInteger(n) || n < 1 || n > MAX_IMAGES_PER_JOB) {
    throw invalid('n', `n must be between 1 and ${MAX_IMAGES_PER_JOB}`);
  }

  if (model !== undefined && model !== imageModel) {
    throw invalid('model', `Only the active image model can be used: ${imageModel}`);
  }

  const quality = QUALITY_PRESETS[body.quality ?? 'standard'];
  if (!quality) throw invalid('quality', 'quality must be draft, standard or high');

  let aspectRatio = '1:1';
  if (body.aspect_ratio !== undefined) {
    if (!ASPECT_SIZES[body.aspect_ratio]) {
      throw invalid('aspect_ratio', `aspect_ratio must be one of ${Object.keys(ASPECT_SIZES).join(', ')}`);
    }
    aspectRatio = body.aspect_ratio;
  } else if (body.size !== undefined && body.size !== 'auto') {
    const match = Object.entries(ASPECT_SIZES).find(([, s]) => `${s.width}x${s.height}` === body.size);
    if (!match) {
      const sizes = Object.values(ASPECT_SIZES).map((s) => `${s.width}x${s.height}`).join(', ');
      throw invalid('size', `size must be one of ${sizes}`);
    }
    [aspectRatio] = match;
  }

  const isKlein = imageModel.startsWith('FLUX.2-klein');
  if (!isKlein && aspectRatio !== '1:1') {
    throw invalid('aspect_ratio', `${imageModel} only generates square images`);
  }

  const parsedSeed = seed === undefined || seed === null ? null : Number(seed);
  if (parsedSeed !== null && (!Number.isInteger(parsedSeed) || parsedSeed < 0 || parsedSeed >= MAX_SEED)) {
    throw invalid('seed', `seed must be a whole number from 0 to ${MAX_SEED - 1}`);
  }

  if (!Array.isArray(rawReferences)) throw invalid('reference_images', 'reference_images must be an array');
  const maxReferences = isKlein ? MAX_REFERENCE_IMAGES : 1;
  if (rawReferences.length > maxReferences) {
    throw invalid('reference_images', `${imageModel} accepts at most ${maxReferences} reference image(s)`);
  }
  const loaded = rawReferences.map(loadReference);

  return {
    prompt: prompt.trim(),
    n,
    model: imageModel,
    aspect_ratio: aspectRatio,
    quality,
    ...(parsedSeed === null ? {} : { seed: parsedSeed }),
    references: loaded.map((r) => r.dataUrl),
    referenceSources: loaded.map((r) => r.source),
  };
}

/**
 * Reads a request body, enforcing the size limit.
 *
 * @param {http.IncomingMessage} req
 * @returns {Promise<Buffer>}
 */
function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        reject(new ApiError(413, 'request_too_large', 'Request body is too large'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

/**
 * Parses a JSON request body.
 *
 * @param {http.IncomingMessage} req
 * @returns {Promise<Object>}
 */
async function readJson(req) {
  if (!(req.headers['content-type'] ?? '').startsWith('application/json')) {
    throw new ApiError(415, 'unsupported_media_type', 'Content-Type must be application/json');
  }
  try {
    const parsed = JSON.parse((await readBody(req)).toString('utf8'));
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('not an object');
    return parsed;
  } catch (err) {
    if (err instanceof ApiError) throw err;
    throw new ApiError(400, 'invalid_json', 'Request body must be a JSON object');
  }
}

/**
 * Parses OpenAI's multipart /v1/images/edits body into the JSON request shape.
 *
 * @param {http.IncomingMessage} req
 * @returns {Promise<Object>}
 */
async function readEditsForm(req) {
  const contentType = req.headers['content-type'] ?? '';
  if (!contentType.startsWith('multipart/form-data')) {
    throw new ApiError(415, 'unsupported_media_type', 'Content-Type must be multipart/form-data');
  }

  let form;
  try {
    form = await new Response(await readBody(req), { headers: { 'content-type': contentType } }).formData();
  } catch (err) {
    if (err instanceof ApiError) throw err;
    throw new ApiError(400, 'invalid_form', 'Could not parse the multipart form');
  }

  if (form.has('mask')) throw invalid('mask', 'Masks are not supported');

  const files = [...form.getAll('image'), ...form.getAll('image[]')];
  if (files.length === 0 || files.some((file) => typeof file === 'string')) {
    throw invalid('image', 'At least one image file is required');
  }

  const fields = {};
  for (const [key, value] of form.entries()) {
    if (typeof value === 'string') fields[key] = value;
  }
  fields.reference_images = await Promise.all(files.map(async (file) => {
    const base64 = Buffer.from(await file.arrayBuffer()).toString('base64');
    return `data:${file.type || 'image/png'};base64,${base64}`;
  }));
  return fields;
}

/**
 * Creates the API server. Nothing listens until listen() is called.
 *
 * @param {Object} deps
 * @param {Object} deps.queue - From createImageQueue
 * @param {() => string|null} deps.getImageModel - The model chosen in settings
 * @param {(imageModel: string) => void} deps.assertModelAvailable - Throws if the model's files are missing
 * @param {() => string|null} deps.getBlockedReason - Why the GPU can't be used right now, if so
 * @param {() => string} deps.getOutputDir - Folder that saved images go in
 * @returns {{ listen: Function, close: Function, port: Function }}
 */
function createImageApiServer({ queue, getImageModel, assertModelAvailable, getBlockedReason, getOutputDir }) {
  let boundPort = null;

  /** Sends a JSON response. */
  function sendJson(res, status, body) {
    res.writeHead(status, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(body));
  }

  /** Sends an error in OpenAI's format. */
  function sendError(res, status, code, message, param = null) {
    sendJson(res, status, { error: { message, type: status >= 500 ? 'server_error' : 'invalid_request_error', code, param } });
  }

  /** Returns the download URL for a saved image. */
  function fileUrl(imagePath) {
    return `http://127.0.0.1:${boundPort}/v1/images/files/${encodeURIComponent(path.basename(imagePath))}`;
  }

  /** Validates a request and adds it to the queue. */
  function submit(body) {
    const blocked = getBlockedReason();
    if (blocked) throw new ApiError(503, 'gpu_unavailable', blocked);

    const imageModel = getImageModel();
    if (!imageModel) throw new ApiError(503, 'model_not_loaded', 'No image model is set up in Noxio');

    const request = parseImageRequest(body, imageModel);
    try {
      assertModelAvailable(imageModel);
    } catch (err) {
      throw new ApiError(503, err.code ?? 'model_not_loaded', err.message);
    }
    return queue.submit(request);
  }

  /** Adds download URLs to a job's images. */
  function withUrls(job) {
    return { ...job, images: job.images.map((image) => ({ ...image, url: fileUrl(image.path) })) };
  }

  /** Runs a job to completion and answers in OpenAI's image response format. */
  async function respondOpenAi(res, body) {
    const responseFormat = body.response_format ?? 'b64_json';
    if (!['b64_json', 'url'].includes(responseFormat)) {
      throw invalid('response_format', 'response_format must be b64_json or url');
    }

    const job = await submit(body).done;
    if (job.status !== 'succeeded') {
      const code = job.error?.code ?? 'cancelled';
      const status = SERVICE_ERROR_CODES.has(code) ? 503 : 500;
      throw new ApiError(status, code, job.error?.message ?? 'The job was cancelled');
    }

    sendJson(res, 200, {
      created: Math.floor(job.created_at / 1000),
      id: job.id,
      data: job.images.map((image) => ({
        ...(responseFormat === 'url'
          ? { url: fileUrl(image.path) }
          : { b64_json: fs.readFileSync(image.path).toString('base64') }),
        revised_prompt: job.settings.prompt,
        path: image.path,
        seed: image.seed,
        settings: image.settings,
      })),
    });
  }

  /** Streams a saved image, refusing anything outside the output folder. */
  function sendFile(res, encodedName) {
    let name;
    try {
      name = decodeURIComponent(encodedName);
    } catch (err) {
      throw new ApiError(404, 'not_found', 'File not found');
    }
    const filePath = path.join(getOutputDir(), name);
    if (name !== path.basename(name) || !name.endsWith('.png') || !fs.existsSync(filePath)) {
      throw new ApiError(404, 'not_found', 'File not found');
    }
    res.writeHead(200, { 'Content-Type': 'image/png' });
    fs.createReadStream(filePath).pipe(res);
  }

  /** Routes one request. */
  async function route(req, res) {
    const { pathname } = new URL(req.url, 'http://127.0.0.1');
    const jobMatch = pathname.match(/^\/v1\/images\/jobs\/([^/]+)$/);
    const fileMatch = pathname.match(/^\/v1\/images\/files\/([^/]+)$/);
    const key = `${req.method} ${jobMatch ? '/v1/images/jobs/:id' : pathname}`;

    if (fileMatch && req.method === 'GET') {
      sendFile(res, fileMatch[1]);
      return;
    }

    switch (key) {
      case 'POST /v1/images/generations':
        await respondOpenAi(res, await readJson(req));
        return;
      case 'POST /v1/images/edits':
        await respondOpenAi(res, await readEditsForm(req));
        return;
      case 'POST /v1/images/jobs':
        sendJson(res, 202, withUrls(queue.get(submit(await readJson(req)).id)));
        return;
      case 'GET /v1/images/jobs':
        sendJson(res, 200, { object: 'list', data: queue.list().map(withUrls) });
        return;
      case 'GET /v1/images/jobs/:id':
      case 'DELETE /v1/images/jobs/:id': {
        const id = decodeURIComponent(jobMatch[1]);
        const job = req.method === 'GET' ? queue.get(id) : queue.cancel(id);
        if (!job) throw new ApiError(404, 'not_found', `No job with id ${id}`);
        sendJson(res, 200, withUrls(job));
        return;
      }
      case 'GET /v1/models': {
        const imageModel = getImageModel();
        sendJson(res, 200, {
          object: 'list',
          data: imageModel ? [{ id: imageModel, object: 'model', created: 0, owned_by: 'noxio' }] : [],
        });
        return;
      }
      default:
        throw new ApiError(404, 'not_found', `No route for ${req.method} ${pathname}`);
    }
  }

  const server = http.createServer((req, res) => {
    const host = (req.headers.host ?? '').toLowerCase();
    if (req.headers.origin || (host !== `127.0.0.1:${boundPort}` && host !== `localhost:${boundPort}`)) {
      sendError(res, 403, 'forbidden', 'This API only accepts local, non-browser requests');
      return;
    }

    route(req, res).catch((err) => {
      if (!(err instanceof ApiError)) logger.error(`image-api: ${req.method} ${req.url} failed — ${err.message}`);
      if (res.headersSent) {
        res.destroy();
        return;
      }
      if (err instanceof ApiError) sendError(res, err.status, err.code, err.message, err.param);
      else sendError(res, 500, 'internal_error', err.message);
    });
  });

  return {
    /**
     * Starts listening on loopback.
     * @param {number} [port] - 0 picks a free port
     * @returns {Promise<void>}
     */
    listen(port = DEFAULT_API_PORT) {
      return new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(port, '127.0.0.1', () => {
          boundPort = server.address().port;
          logger.info(`image-api: listening on 127.0.0.1:${boundPort}`);
          resolve();
        });
      });
    },
    /**
     * Stops listening and drops open connections.
     * @returns {Promise<void>}
     */
    close() {
      return new Promise((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      });
    },
    /**
     * Returns the bound port, or null if not listening.
     * @returns {number|null}
     */
    port() {
      return boundPort;
    },
  };
}

module.exports = { createImageApiServer, parseImageRequest, DEFAULT_API_PORT };
