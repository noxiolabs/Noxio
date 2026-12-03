/**
 * @file image-queue.js
 * @description FIFO queue for image jobs requested through the local API. Runs one
 * image at a time inside a single GPU session, so a batch doesn't swap services
 * between images. Finished jobs stay in memory for status lookups and are lost when
 * the app quits; the saved images and their JSON sidecars remain on disk.
 */

'use strict';

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const logger = require('../utils/logger');

/** Finished jobs kept in memory for status lookups */
const MAX_FINISHED_JOBS = 200;

/** Largest seed ComfyUI's samplers accept here (matches the app's own 32-bit seeds) */
const MAX_RANDOM_SEED = 2 ** 32;

/**
 * Creates an image queue.
 *
 * @param {Object} deps
 * @param {(work: (signal: {cancelled: boolean}) => Promise<void>) => Promise<void>} deps.runSession - Reserves the GPU while work runs
 * @param {(params: Object) => Promise<string>} deps.generate - Generates one image, resolving to a PNG data URL
 * @param {() => string} deps.getOutputDir - Folder that saved images go in
 * @param {(settings: Object) => Object} deps.describeSettings - Adds derived settings such as step count
 * @returns {{ submit: Function, get: Function, list: Function, cancel: Function }}
 */
function createImageQueue({ runSession, generate, getOutputDir, describeSettings }) {
  /** @type {Map<string, Object>} All known jobs, oldest first */
  const jobs = new Map();
  /** @type {Object[]} Jobs waiting to run */
  const waiting = [];
  let draining = false;

  /** Settles a job and forgets the oldest finished jobs past the limit. */
  function finish(job, status, error = null) {
    job.status = status;
    job.error = error;
    job.finished_at = Date.now();
    job.references = null; // reference images can be large; only needed while running
    job.resolve(toPublic(job));

    const finished = [...jobs.values()].filter((j) => j.finished_at);
    for (const old of finished.slice(0, Math.max(0, finished.length - MAX_FINISHED_JOBS))) {
      jobs.delete(old.id);
    }
  }

  /** Returns the JSON-safe view of a job. */
  function toPublic(job) {
    return {
      id: job.id,
      object: 'image.job',
      status: job.status,
      created_at: job.created_at,
      started_at: job.started_at,
      finished_at: job.finished_at,
      queue_position: job.status === 'queued' ? waiting.indexOf(job) + 1 : null,
      progress: { completed: job.images.length, total: job.settings.n },
      settings: job.settings,
      images: job.images,
      error: job.error,
    };
  }

  /** Generates and saves every image in a job, stopping at the first failure. */
  async function runJob(job, signal) {
    job.status = 'running';
    job.started_at = Date.now();
    const dir = getOutputDir();
    fs.mkdirSync(dir, { recursive: true });

    for (let index = job.images.length; index < job.settings.n; index += 1) {
      if (job.cancelRequested) {
        finish(job, 'cancelled');
        return;
      }

      const seed = job.settings.seed !== null
        ? job.settings.seed + index
        : crypto.randomInt(MAX_RANDOM_SEED);

      try {
        const base = { ...job.settings };
        delete base.n;
        delete base.seed;
        const dataUrl = await generate({ ...base, references: job.references, seed, abortSignal: signal });
        const imageSettings = describeSettings({ ...base, seed });

        const stem = path.join(dir, `noxio_${job.id}_${index + 1}_${seed}`);
        fs.writeFileSync(`${stem}.png`, Buffer.from(dataUrl.split(',')[1], 'base64'));
        fs.writeFileSync(`${stem}.json`, JSON.stringify(imageSettings, null, 2));

        job.images.push({ index, path: `${stem}.png`, seed, settings: imageSettings });
      } catch (err) {
        logger.error(`image-queue: job ${job.id} failed — ${err.message}`);
        finish(job, err.code === 'cancelled' ? 'cancelled' : 'failed', {
          code: err.code ?? 'generation_failed',
          message: err.message,
        });
        return;
      }
    }

    finish(job, 'succeeded');
  }

  /** Runs queued jobs until none remain, then releases the GPU. */
  async function drain() {
    if (draining) return;
    draining = true;

    try {
      while (waiting.length > 0) {
        try {
          await runSession(async (signal) => {
            while (waiting.length > 0) {
              if (signal.cancelled) {
                const error = { code: 'cancelled', message: 'Image generation was cancelled because the GPU was released' };
                for (const job of waiting.splice(0)) finish(job, 'cancelled', error);
                return;
              }
              await runJob(waiting.shift(), signal);
            }
          });
        } catch (err) {
          // The session itself failed (e.g. ComfyUI wouldn't start), so nothing queued can run
          const error = { code: err.code ?? 'service_unavailable', message: err.message };
          for (const job of waiting.splice(0)) finish(job, 'failed', error);
        }
      }
    } finally {
      draining = false;
    }
  }

  /**
   * Adds a job to the queue.
   *
   * @param {Object} request
   * @param {string} request.prompt
   * @param {number} request.n - Images to generate
   * @param {number} [request.seed] - Base seed; image i uses seed + i. Random per image if omitted.
   * @param {string[]} request.references - Reference images as data URLs
   * @param {string[]} [request.referenceSources] - Where each reference came from, recorded in settings
   * @returns {{ id: string, done: Promise<Object> }}
   */
  function submit({ references, referenceSources = [], ...settings }) {
    const job = {
      id: `imgjob_${crypto.randomUUID().replace(/-/g, '')}`,
      status: 'queued',
      created_at: Date.now(),
      started_at: null,
      finished_at: null,
      settings: { ...settings, seed: settings.seed ?? null, reference_images: referenceSources },
      references,
      images: [],
      error: null,
      cancelRequested: false,
    };
    const done = new Promise((resolve) => { job.resolve = resolve; });

    jobs.set(job.id, job);
    waiting.push(job);
    drain().catch((err) => logger.error(`image-queue: drain failed — ${err.message}`));
    return { id: job.id, done };
  }

  /**
   * Returns a job's current state, or null if unknown.
   * @param {string} id
   * @returns {Object|null}
   */
  function get(id) {
    const job = jobs.get(id);
    return job ? toPublic(job) : null;
  }

  /**
   * Returns every known job, oldest first.
   * @returns {Object[]}
   */
  function list() {
    return [...jobs.values()].map(toPublic);
  }

  /**
   * Cancels a job. A queued job stops immediately; a running one stops after its
   * current image, keeping what it has already saved.
   *
   * @param {string} id
   * @returns {Object|null} The job's state, or null if unknown
   */
  function cancel(id) {
    const job = jobs.get(id);
    if (!job) return null;

    const position = waiting.indexOf(job);
    if (position !== -1) {
      waiting.splice(position, 1);
      finish(job, 'cancelled');
    } else if (job.status === 'running') {
      job.cancelRequested = true;
    }
    return toPublic(job);
  }

  return { submit, get, list, cancel };
}

module.exports = { createImageQueue };
