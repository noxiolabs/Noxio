/**
 * @file model-recommender.js
 * @description VRAM-aware model recommendation algorithm. Given a VRAM tier and
 * selected capabilities, returns the best available model for each capability.
 * Also provides an alternatives catalog — all models from equal-or-lower VRAM
 * tiers across multiple model families — so the wizard and settings can offer
 * a rich swap dropdown without exceeding the user's GPU budget.
 *
 * Recommendation table (recommended defaults per tier):
 *   Tier       Chat              Coding                  Image
 *   18GB+      gemma4:31b        qwen3.8:27b             FLUX.2-klein-9b-fp8
 *   10–18GB    gemma4:26b        qwen3.5:9b              FLUX.2-klein-9b-fp8
 *   6–10GB     gemma4:e4b        qwen3.5:4b              FLUX.2-klein-4b-fp8
 *   3–6GB      gemma4:e2b        qwen3.5:2b              SDXL 4-bit
 *   <3GB       Cloud recommended Cloud recommended        Cloud recommended
 *
 * Alternatives catalog adds Qwen 3.5/3.6/3.8, Qwen3-Coder, Gemma 4 12B and
 * GPT-OSS so users can pick across model families.
 *
 * Refreshed 2026-10-25. Sizes are the default Ollama tag download (ollama.com/library).
 */

'use strict';

const logger = require('../utils/logger');

/**
 * Ordered list of tiers from highest VRAM requirement to lowest.
 * Position in this array determines which tiers are "equal-or-lower" for a given tier.
 * @type {string[]}
 */
const TIER_ORDER = ['18+', '10-18', '6-10', '3-6', '<3'];

/** @type {Record<string, {chat: Object, coding: Object, image: Object}>} */
const RECOMMENDATIONS = {
  '18+': {
    chat:   { model: 'gemma4:31b',            label: 'Gemma 4 31B',            company: 'Google',  sizeGB: 19.0 },
    coding: { model: 'qwen3.8:27b',           label: 'Qwen 3.8 27B',           company: 'Alibaba', sizeGB: 18.0 },
    image:  { model: 'FLUX.2-klein-9b-fp8',   label: 'FLUX.2 Klein 9B FP8',   company: 'BFL',     sizeGB: 9.0,  gated: true },
  },
  '10-18': {
    chat:   { model: 'gemma4:26b',            label: 'Gemma 4 26B',            company: 'Google',  sizeGB: 16.0 },
    coding: { model: 'qwen3.5:9b',            label: 'Qwen 3.5 9B',            company: 'Alibaba', sizeGB: 6.6  },
    image:  { model: 'FLUX.2-klein-9b-fp8',   label: 'FLUX.2 Klein 9B FP8',   company: 'BFL',     sizeGB: 9.0,  gated: true },
  },
  '6-10': {
    chat:   { model: 'gemma4:e4b',            label: 'Gemma 4 E4B',            company: 'Google',  sizeGB: 6.6  },
    coding: { model: 'qwen3.5:4b',            label: 'Qwen 3.5 4B',            company: 'Alibaba', sizeGB: 3.3  },
    image:  { model: 'FLUX.2-klein-4b-fp8',   label: 'FLUX.2 Klein 4B FP8',   company: 'BFL',     sizeGB: 4.0 },
  },
  '3-6': {
    chat:   { model: 'gemma4:e2b',         label: 'Gemma 4 E2B',         company: 'Google',    sizeGB: 4.6  },
    coding: { model: 'qwen3.5:2b',         label: 'Qwen 3.5 2B',         company: 'Alibaba',   sizeGB: 1.9  },
    image:  { model: 'SDXL-4bit',          label: 'SDXL 4-bit',           company: 'Stability', sizeGB: 3.5  },
  },
  '<3': {
    chat:   { model: null, cloudRecommended: true },
    coding: { model: null, cloudRecommended: true },
    image:  { model: null, cloudRecommended: true },
  },
};

/**
 * Curated list of alternative models per capability, tagged with the minimum
 * VRAM tier required to run them. `getAlternatives()` filters this list to only
 * include models that fit within the user's GPU budget.
 *
 * Each entry:
 *   model   — Ollama model tag (e.g. 'gemma4:e4b')
 *   label   — Human-readable display name shown in the wizard dropdown
 *   company — Model family company (used for grouping in the UI)
 *   sizeGB  — Approximate download/disk size in GB
 *   minTier — Minimum VRAM tier needed ('18+' | '10-18' | '6-10' | '3-6')
 *   notes   — Optional short note surfaced in the UI (context window, strengths, etc.)
 *
 * @type {Record<'chat'|'coding'|'image', Array>}
 */
const ALTERNATIVES_CATALOG = {
  chat: [
    // ── 18GB+ tier ────────────────────────────────────────────────────────────
    {
      model: 'gemma4:31b',
      label: 'Gemma 4 31B',
      company: 'Google',
      sizeGB: 19.0,
      minTier: '18+',
      notes: '256K context · vision · reasoning',
    },
    {
      model: 'qwen3.8:27b',
      label: 'Qwen 3.8 27B',
      company: 'Alibaba',
      sizeGB: 18.0,
      minTier: '18+',
      notes: '256K context · vision · thinking toggle',
    },
    {
      model: 'qwen3.6:35b',
      label: 'Qwen 3.6 35B (MoE)',
      company: 'Alibaba',
      sizeGB: 24.0,
      minTier: '18+',
      notes: '256K context · vision · 3B active params',
    },

    // ── 10–18GB tier ──────────────────────────────────────────────────────────
    {
      model: 'gemma4:26b',
      label: 'Gemma 4 26B (MoE)',
      company: 'Google',
      sizeGB: 16.0,
      minTier: '10-18',
      notes: '256K context · vision · 4B active params',
    },
    {
      model: 'gpt-oss:20b',
      label: 'GPT-OSS 20B (MoE)',
      company: 'OpenAI',
      sizeGB: 14.0,
      minTier: '10-18',
      notes: '128K context · strong reasoning',
    },
    {
      model: 'gemma4:12b',
      label: 'Gemma 4 12B',
      company: 'Google',
      sizeGB: 7.7,
      minTier: '10-18',
      notes: '256K context · vision · fast',
    },
    {
      model: 'qwen3.5:9b',
      label: 'Qwen 3.5 9B',
      company: 'Alibaba',
      sizeGB: 6.6,
      minTier: '10-18',
      notes: '256K context · vision · thinking toggle',
    },

    // ── 6–10GB tier ───────────────────────────────────────────────────────────
    {
      model: 'gemma4:e4b',
      label: 'Gemma 4 E4B',
      company: 'Google',
      sizeGB: 6.6,
      minTier: '6-10',
      notes: '128K context · vision · edge-optimised',
    },
    {
      model: 'qwen3.5:4b',
      label: 'Qwen 3.5 4B',
      company: 'Alibaba',
      sizeGB: 3.3,
      minTier: '6-10',
      notes: '256K context · vision · thinking toggle',
    },

    // ── 3–6GB tier ────────────────────────────────────────────────────────────
    {
      model: 'gemma4:e2b',
      label: 'Gemma 4 E2B',
      company: 'Google',
      sizeGB: 4.6,
      minTier: '3-6',
      notes: '128K context · vision · ultra-compact',
    },
    {
      model: 'qwen3.5:2b',
      label: 'Qwen 3.5 2B',
      company: 'Alibaba',
      sizeGB: 1.9,
      minTier: '3-6',
      notes: 'Fast · capable for its size',
    },
    {
      model: 'qwen3.5:0.8b',
      label: 'Qwen 3.5 0.8B',
      company: 'Alibaba',
      sizeGB: 1.2,
      minTier: '3-6',
      notes: 'Tiny · very fast',
    },
  ],

  coding: [
    // ── 18GB+ tier ────────────────────────────────────────────────────────────
    {
      model: 'qwen3.8:27b',
      label: 'Qwen 3.8 27B',
      company: 'Alibaba',
      sizeGB: 18.0,
      minTier: '18+',
      notes: 'Best local coding · agentic · 256K context',
    },
    {
      model: 'qwen3-coder:30b',
      label: 'Qwen3 Coder 30B (MoE)',
      company: 'Alibaba',
      sizeGB: 19.0,
      minTier: '18+',
      notes: 'Specialized coding model · 3B active params',
    },
    {
      model: 'qwen3.6:35b',
      label: 'Qwen 3.6 35B (MoE)',
      company: 'Alibaba',
      sizeGB: 24.0,
      minTier: '18+',
      notes: 'Agentic coding · 3B active params',
    },
    {
      model: 'gemma4:31b',
      label: 'Gemma 4 31B',
      company: 'Google',
      sizeGB: 19.0,
      minTier: '18+',
      notes: '256K context · strong at reasoning + code',
    },

    // ── 10–18GB tier ──────────────────────────────────────────────────────────
    {
      model: 'qwen3.5:9b',
      label: 'Qwen 3.5 9B',
      company: 'Alibaba',
      sizeGB: 6.6,
      minTier: '10-18',
      notes: '256K context · thinking toggle',
    },
    {
      model: 'gemma4:26b',
      label: 'Gemma 4 26B (MoE)',
      company: 'Google',
      sizeGB: 16.0,
      minTier: '10-18',
      notes: '256K context · vision · agentic workflows',
    },
    {
      model: 'gpt-oss:20b',
      label: 'GPT-OSS 20B (MoE)',
      company: 'OpenAI',
      sizeGB: 14.0,
      minTier: '10-18',
      notes: 'Strong at code + reasoning',
    },
    {
      model: 'gemma4:12b',
      label: 'Gemma 4 12B',
      company: 'Google',
      sizeGB: 7.7,
      minTier: '10-18',
      notes: '256K context · fast',
    },

    // ── 6–10GB tier ───────────────────────────────────────────────────────────
    {
      model: 'qwen3.5:4b',
      label: 'Qwen 3.5 4B',
      company: 'Alibaba',
      sizeGB: 3.3,
      minTier: '6-10',
      notes: 'Solid code for its size',
    },
    {
      model: 'gemma4:e4b',
      label: 'Gemma 4 E4B',
      company: 'Google',
      sizeGB: 6.6,
      minTier: '6-10',
      notes: '128K context · vision · edge-optimised',
    },

    // ── 3–6GB tier ────────────────────────────────────────────────────────────
    {
      model: 'qwen3.5:2b',
      label: 'Qwen 3.5 2B',
      company: 'Alibaba',
      sizeGB: 1.9,
      minTier: '3-6',
      notes: 'Fast · capable for its size',
    },
    {
      model: 'gemma4:e2b',
      label: 'Gemma 4 E2B',
      company: 'Google',
      sizeGB: 4.6,
      minTier: '3-6',
      notes: '128K context · vision · ultra-compact',
    },
  ],

  image: [
    // ── 18GB+ tier ────────────────────────────────────────────────────────────
    {
      model: 'FLUX.1-dev-fp8',
      label: 'FLUX.1 Dev FP8',
      company: 'BFL',
      sizeGB: 17.0,
      minTier: '18+',
      notes: 'Highest quality · slower · guidance-distilled',
    },
    {
      model: 'FLUX.1-schnell-fp8',
      label: 'FLUX.1 Schnell FP8',
      company: 'BFL',
      sizeGB: 9.0,
      minTier: '18+',
      notes: 'Fast · slightly lower quality than Dev',
    },

    // ── 10–18GB tier ──────────────────────────────────────────────────────────
    {
      model: 'FLUX.2-klein-9b-fp8',
      label: 'FLUX.2 Klein 9B FP8',
      company: 'BFL',
      sizeGB: 9.0,
      minTier: '10-18',
      notes: 'Recommended · efficient transformer architecture',
      gated: true,
    },
    {
      model: 'SDXL-lightning',
      label: 'SDXL Lightning',
      company: 'Stability AI',
      sizeGB: 6.5,
      minTier: '10-18',
      notes: 'Faster · lower VRAM · 1024×1024',
    },

    // ── 6–10GB tier ───────────────────────────────────────────────────────────
    {
      model: 'FLUX.2-klein-4b-fp8',
      label: 'FLUX.2 Klein 4B FP8',
      company: 'BFL',
      sizeGB: 4.0,
      minTier: '6-10',
      notes: 'Recommended · compact · efficient',
    },
    {
      model: 'SDXL-4bit',
      label: 'SDXL 4-bit',
      company: 'Stability AI',
      sizeGB: 3.5,
      minTier: '6-10',
      notes: 'Quantised · lower VRAM · 1024×1024',
    },
  ],
};

/**
 * Returns model recommendations for the given VRAM tier and selected capabilities.
 * @param {string} vramTier - '18+' | '10-18' | '6-10' | '3-6' | '<3'
 * @param {string[]} capabilities - subset of ['chat', 'coding', 'image', 'voice']
 * @returns {Object} Recommendation map keyed by capability
 */
function recommend(vramTier, capabilities) {
  logger.info(`model-recommender: recommend(tier=${vramTier}, caps=${capabilities})`);
  const tier = RECOMMENDATIONS[vramTier] || RECOMMENDATIONS['<3'];
  const result = {};

  if (capabilities.includes('chat'))   result.chat   = tier.chat;
  if (capabilities.includes('coding')) result.coding = tier.coding;
  if (capabilities.includes('image'))  result.image  = tier.image;
  if (capabilities.includes('voice'))  result.voice  = { stt: 'faster-whisper-large-v3', tts: 'kokoro', sizeGB: 1.5 };

  return result;
}

/**
 * Returns all alternative models for a given capability that fit within the user's
 * VRAM tier. Sources from the multi-family ALTERNATIVES_CATALOG rather than just
 * lower-tier variants, so the user gets real choice across model families.
 *
 * The recommended model for the given tier is excluded — it is the default and
 * will be shown separately in the UI. Voice capability has no alternatives.
 *
 * @param {string} vramTier - '18+' | '10-18' | '6-10' | '3-6' | '<3'
 * @param {string} capability - 'chat' | 'coding' | 'image' | 'voice'
 * @returns {Array<{model: string, label: string, company: string, sizeGB: number, tier: string, notes?: string}>}
 */
function getAlternatives(vramTier, capability) {
  if (capability === 'voice') return [];

  const userTierIndex = TIER_ORDER.indexOf(vramTier);
  if (userTierIndex === -1) return [];

  const catalog = ALTERNATIVES_CATALOG[capability] ?? [];
  if (!catalog.length) return [];

  const ownTierRec = (RECOMMENDATIONS[vramTier] || {})[capability];
  const recommendedModel = ownTierRec ? ownTierRec.model : null;

  return catalog.filter((entry) => {
    const entryTierIndex = TIER_ORDER.indexOf(entry.minTier);
    if (entryTierIndex === -1) return false;
    if (entryTierIndex < userTierIndex) return false;
    if (entry.model === recommendedModel) return false;
    return true;
  }).map((entry) => ({
    model:   entry.model,
    label:   entry.label,
    company: entry.company || 'Other',
    sizeGB:  entry.sizeGB,
    tier:    entry.minTier,
    ...(entry.notes ? { notes: entry.notes } : {}),
  }));
}

module.exports = { recommend, getAlternatives, RECOMMENDATIONS, TIER_ORDER, ALTERNATIVES_CATALOG };
