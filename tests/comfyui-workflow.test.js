/**
 * @file comfyui-workflow.test.js
 * @description Unit tests for ComfyUI workflow selection. Covers FLUX.2 Klein
 * reference images, which must condition the model rather than seed the canvas.
 */

import { describe, it, expect } from 'vitest';
const { buildWorkflow, classifyExecutionError } = require('../packages/core/dist/services/comfyui');

const KLEIN = 'FLUX.2-klein-9b-fp8';

/** Returns every node of the given class in a workflow. */
function nodesOf(workflow, classType) {
  return Object.values(workflow).filter((node) => node.class_type === classType);
}

describe('buildWorkflow — FLUX.2 Klein with a reference image', () => {
  const workflow = buildWorkflow('earring', 'photorealistic', 'standard', 'ref.jpg', 0.5, KLEIN, '4:5');

  it('feeds the reference through ReferenceLatent on both conditionings', () => {
    expect(nodesOf(workflow, 'ReferenceLatent')).toHaveLength(2);
  });

  it('starts sampling from an empty latent at the requested aspect, not the photo', () => {
    const [latent] = nodesOf(workflow, 'EmptyFlux2LatentImage');
    expect(latent.inputs).toMatchObject({ width: 896, height: 1120 });

    const [sampler] = nodesOf(workflow, 'SamplerCustomAdvanced');
    const [latentNodeId] = sampler.inputs.latent_image;
    expect(workflow[latentNodeId].class_type).toBe('EmptyFlux2LatentImage');
  });

  it('honours the quality preset for step count', () => {
    const steps = (quality) => nodesOf(
      buildWorkflow('earring', 'photorealistic', quality, 'ref.jpg', 0.5, KLEIN, '4:5'),
      'Flux2Scheduler'
    )[0].inputs.steps;
    expect([steps('draft'), steps('standard'), steps('high')]).toEqual([4, 8, 20]);
  });

  it('scales the reference down before encoding', () => {
    expect(nodesOf(workflow, 'ImageScaleToTotalPixels')).toHaveLength(1);
  });
});

describe('buildWorkflow — API options', () => {
  it('chains several reference images onto the conditioning', () => {
    const workflow = buildWorkflow('earring', 'photorealistic', 'standard', ['a.jpg', 'b.jpg'], 0.5, KLEIN, '4:5');
    expect(nodesOf(workflow, 'LoadImage').map((n) => n.inputs.image)).toEqual(['a.jpg', 'b.jpg']);
    expect(nodesOf(workflow, 'ReferenceLatent')).toHaveLength(4);

    const [guider] = nodesOf(workflow, 'CFGGuider');
    const lastPositive = workflow[guider.inputs.positive[0]];
    expect(workflow[lastPositive.inputs.conditioning[0]].class_type).toBe('ReferenceLatent');
  });

  it('applies a fixed seed to every workflow type', () => {
    const seedOf = (workflow) => Object.values(workflow)
      .map((node) => node.inputs.seed ?? node.inputs.noise_seed)
      .find((value) => value !== undefined);

    expect(seedOf(buildWorkflow('x', 'photorealistic', 'standard', ['a.jpg'], 0.5, KLEIN, '4:5', 123))).toBe(123);
    expect(seedOf(buildWorkflow('x', 'photorealistic', 'standard', null, 0.5, KLEIN, '4:5', 123))).toBe(123);
    expect(seedOf(buildWorkflow('x', 'photorealistic', 'standard', null, 0.5, 'FLUX.1-schnell-fp8', '1:1', 123))).toBe(123);
  });
});

describe('classifyExecutionError', () => {
  it.each([
    [{ exception_type: 'torch.OutOfMemoryError', exception_message: 'Allocation failed' }, 'out_of_vram'],
    [{ exception_type: 'RuntimeError', exception_message: 'CUDA out of memory. Tried to allocate 2 GiB' }, 'out_of_vram'],
    [{ exception_type: 'RuntimeError', exception_message: 'Allocation on device' }, 'out_of_vram'],
    [{ exception_type: 'ValueError', exception_message: 'bad shape' }, 'generation_failed'],
    [undefined, 'generation_failed'],
  ])('classifies %j as %s', (details, code) => {
    expect(classifyExecutionError(details).code).toBe(code);
  });
});

describe('buildWorkflow — other paths', () => {
  it('applies the aspect to Klein text-to-image', () => {
    const workflow = buildWorkflow('a cat', 'photorealistic', 'standard', null, 0.5, KLEIN, '16:9');
    expect(nodesOf(workflow, 'EmptyLatentImage')[0].inputs).toMatchObject({ width: 1360, height: 768 });
  });

  it('falls back to square for an unknown aspect', () => {
    const workflow = buildWorkflow('a cat', 'photorealistic', 'standard', null, 0.5, KLEIN, 'nope');
    expect(nodesOf(workflow, 'EmptyLatentImage')[0].inputs).toMatchObject({ width: 1024, height: 1024 });
  });

  it('keeps denoise-based img2img for FLUX.1', () => {
    const workflow = buildWorkflow('a cat', 'photorealistic', 'standard', 'ref.jpg', 0.5, 'FLUX.1-schnell-fp8');
    expect(nodesOf(workflow, 'ReferenceLatent')).toHaveLength(0);
    expect(nodesOf(workflow, 'KSampler')[0].inputs.denoise).toBe(0.5);
  });
});
