// C15: her look's edits (outfits, expressions, blink and mouth frames, one-part changes) on ComfyUI on
// the owner's PC: image to image from her current portrait, free and private. Same HTTP API as the
// 3.52 Alive look (src/alive-comfy.ts), through netFetch:
//   POST /upload/image     her picture (and her locked face when the workflow has a SARA_FACE node)
//   POST /prompt           the workflow (assets/comfy/look-edit-img2img.json, filled by node title)
//   GET  /history/{id}     done? the SaveImage output file
//   GET  /view?...         the picture
// The shipped workflow was checked against a live ComfyUI 0.46 /object_info (T84) but not yet run. Before each
// picture the pre-flight matches its checkpoint to what ComfyUI lists (any subfolder, else an installed stand-in).
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { cleanBase, comfyError, comfyPreflight, type ComfyPreflight, UNREACHABLE_MESSAGE } from './alive-comfy.ts';
import { allImageModels, readModelsFromObjectInfo, resolveDiffusionModelSpec, upgradeWorkflowForDiffusionModel } from './comfy-models.ts';
import { promptNodes, type ComfyWorkflow } from './image-engines.ts';
import { netFetch } from './net-guard.ts';
import type { GpuConnectState } from './gpu-host.ts';
import type { GpuGate, GpuSlot } from './gpu-queue.ts';
import type { LookComfyLora, LookComfySettings } from './photos.ts';

type FetchLike = (url: string, init?: RequestInit) => Promise<Response>;

/** Why a look edit on an engine failed: refused (its safety check), no-key, unreachable, setup, failed. */
export class LookEngineError extends Error {
  readonly code: 'refused' | 'no-key' | 'unreachable' | 'setup' | 'failed';
  constructor(code: LookEngineError['code'], message: string) {
    super(message);
    this.name = 'LookEngineError';
    this.code = code;
  }
}

export const LOOK_EDIT_FILE = 'look-edit-img2img.json';
export const LOOK_MAKE_FILE = 'look-make-txt2img.json';
export const LOOK_EDIT_TITLES = ['SARA_IMAGE', 'SARA_PROMPT', 'SARA_NEG', 'SARA_SAMPLER', 'SARA_OUT'] as const;
export const LOOK_MAKE_TITLES = ['SARA_PROMPT', 'SARA_NEG', 'SARA_SAMPLER', 'SARA_OUT'] as const;
/** How much of the picture may change: small (expression, blink, mouth) keeps her face; large (clothes, place, a part). */
export const COMFY_DENOISE = { small: 0.35, large: 0.6 } as const;

/** The shipped face-keeping image-to-image workflow (keys starting with "_" are notes, not nodes). */
export function loadLookEditTemplate(rootDir: string = resolve(import.meta.dirname, '..')): ComfyWorkflow {
  const raw = JSON.parse(readFileSync(join(rootDir, 'assets', 'comfy', LOOK_EDIT_FILE), 'utf8')) as Record<string, unknown>;
  return Object.fromEntries(Object.entries(raw).filter(([k]) => !k.startsWith('_'))) as ComfyWorkflow;
}

/** The shipped first-portrait text-to-image workflow for ComfyUI Look drafting. */
export function loadLookMakeTemplate(rootDir: string = resolve(import.meta.dirname, '..')): ComfyWorkflow {
  const raw = JSON.parse(readFileSync(join(rootDir, 'assets', 'comfy', LOOK_MAKE_FILE), 'utf8')) as Record<string, unknown>;
  return Object.fromEntries(Object.entries(raw).filter(([k]) => !k.startsWith('_'))) as ComfyWorkflow;
}

export interface LookMakeFill {
  prompt: string;
  negative: string;
  seed: number;
  prefix: string;
}

/** Fills the txt2img portrait workflow by node title. */
export function fillLookMakeWorkflow(template: ComfyWorkflow, f: LookMakeFill): ComfyWorkflow {
  const wf = structuredClone(template);
  const byTitle = (t: string) => Object.values(wf).filter((n) => n?._meta?.title === t);
  const missing = LOOK_MAKE_TITLES.filter((t) => !byTitle(t).length);
  if (missing.length) throw new LookEngineError('setup', `The look workflow has no node titled ${missing.join(', ')}.`);
  const set = (t: string, keys: string[], v: unknown, optionalForZeroOut = false) => {
    for (const n of byTitle(t)) {
      if (optionalForZeroOut && n.class_type === 'ConditioningZeroOut') continue;
      const ins = (n.inputs ??= {});
      const k = keys.filter((x) => x in ins && !Array.isArray(ins[x]));
      if (!k.length) throw new LookEngineError('setup', `The look workflow's ${t} node has none of these inputs: ${keys.join(', ')}.`);
      for (const x of k) ins[x] = v;
    }
  };
  set('SARA_PROMPT', ['text', 'prompt', 'positive_prompt', 'value'], f.prompt);
  set('SARA_NEG', ['text', 'prompt', 'negative_prompt', 'value'], f.negative, true);
  set('SARA_SAMPLER', ['seed', 'noise_seed'], f.seed);
  set('SARA_OUT', ['filename_prefix'], f.prefix);
  return wf;
}

export interface LookEditFill {
  image: string;
  face?: string;
  prompt: string;
  negative: string;
  seed: number;
  denoise: number;
  prefix: string;
}

/** Fills the workflow by node title (the shipped template, or the owner's own export with the same titles). */
export function fillLookEditWorkflow(template: ComfyWorkflow, f: LookEditFill): ComfyWorkflow {
  const wf = structuredClone(template);
  const byTitle = (t: string) => Object.values(wf).filter((n) => n?._meta?.title === t);
  const missing = LOOK_EDIT_TITLES.filter((t) => !byTitle(t).length);
  if (missing.length) throw new LookEngineError('setup', `The look workflow has no node titled ${missing.join(', ')}.`);
  const set = (t: string, keys: string[], v: unknown, need = true, optionalForZeroOut = false) => {
    for (const n of byTitle(t)) {
      if (optionalForZeroOut && n.class_type === 'ConditioningZeroOut') continue;
      const ins = (n.inputs ??= {});
      const k = keys.filter((x) => x in ins && !Array.isArray(ins[x]));
      if (!k.length && need) throw new LookEngineError('setup', `The look workflow's ${t} node has none of these inputs: ${keys.join(', ')}.`);
      for (const x of k) ins[x] = v;
    }
  };
  set('SARA_IMAGE', ['image'], f.image);
  set('SARA_FACE', ['image'], f.face ?? f.image, false);
  set('SARA_PROMPT', ['text', 'prompt', 'positive_prompt', 'value'], f.prompt);
  set('SARA_NEG', ['text', 'prompt', 'negative_prompt', 'value'], f.negative, true, true);
  set('SARA_SAMPLER', ['seed', 'noise_seed'], f.seed);
  set('SARA_SAMPLER', ['denoise'], f.denoise);
  set('SARA_OUT', ['filename_prefix'], f.prefix);
  return wf;
}

/**
 * The look's edit wording is written for engines that follow instructions ("Edit this exact picture. Keep
 * everything identical... Only change the expression: a happy smile."). Image to image follows a
 * description instead: the "keep" sentences are dropped (the low denoise keeps those) and the change stays.
 */
export function comfyLookPrompt(prompt: string): string {
  const keep = /^(Edit this exact picture|Keep |The same person|Nothing else|The person's face must|Lighting on her may)/i;
  const change = prompt
    .split(/(?<=\.)\s+/)
    .filter((s) => s.trim() && !keep.test(s.trim()))
    .map((s) =>
      s
        .trim()
        .replace(/^Only (change|the mouth moves)[^:]*:\s*/i, '')
        .replace(/^change it to\s+/i, '')
        .replace(/^Redraw this exact picture as\s+/i, ''),
    )
    .join(' ')
    .trim();
  return `Head-and-shoulders portrait of the same adult person, the same face and hair. ${change} High quality, detailed.`.replace(/\s+/g, ' ').slice(0, 1200);
}

/** What the picture must never become (no minors ever; nothing explicit unless the look is adults-only with Adult mode on; anti-painting when photorealistic). */
export function comfyLookNegative(adult: boolean, photo = false): string {
  const art = photo ? ', painting, illustration, digital art, oil painting, watercolor, drawing, sketch, anime, cartoon, 3d render, cgi, painterly, airbrushed, plastic skin' : '';
  return `child, minor, teen, young-looking, different person, changed face, deformed face, extra fingers, blurry, text, watermark${art}${adult ? '' : ', nude, nsfw, explicit'}`;
}

/** True when the requested look prompt asks for a real photograph (triggers anti-painting negatives and camera cues). */
export function isPhotoLookPrompt(prompt: string): boolean {
  return /\b(?:realistic photograph|photoreal|photo-?realistic)\b/i.test(prompt);
}

/** Enhances a Look draft prompt when Photo-realistic is chosen so base SDXL/Flux models render a real photograph instead of a painting. */
export function comfyLookDraftPrompt(prompt: string): string {
  const clean = prompt.replace(/\s+/g, ' ').trim();
  const boosted = isPhotoLookPrompt(clean) ? `Raw candid DSLR photograph, 85mm portrait lens, natural skin texture and pores, realistic ambient lighting. ${clean}` : clean;
  return boosted.slice(0, 1400);
}

export interface ComfyLookDeps {
  base: () => string;
  fetch?: FetchLike;
  sleep?: (ms: number) => Promise<void>;
  template?: () => ComfyWorkflow;
  makeTemplate?: () => ComfyWorkflow;
  /** Per-companion ComfyUI Look model, saved workflow, and LoRA preferences. */
  options?: () => LookComfySettings | undefined;
  /** Fallback checkpoint (e.g. from Pictures from her → Model for picture edits) when Look model is on Automatic. */
  defaultCheckpoint?: () => string | undefined;
  /** Loads a saved workflow from ComfyUI by filename (through comfyui-mcp). */
  loadWorkflow?: (name: string) => Promise<ComfyWorkflow>;
  random?: () => number;
  pollMs?: number;
  /** Longest one picture is waited for. */
  maxMs?: number;
  /** T212: the GPU host check and queue (src/gpu-queue.ts gpuGate); main.ts passes it. */
  gpu?: GpuGate;
}

/**
 * Adapts built-in CheckpointLoaderSimple Look workflow sampler and latent nodes to match the chosen checkpoint family:
 * - Flux Schnell: 16-ch EmptySD3LatentImage, 4 steps, CFG 1, euler / simple
 * - Flux Dev / Flux: 16-ch EmptySD3LatentImage, 20 steps, CFG 1, euler / simple
 * - SD3 / SD3.5: 16-ch EmptySD3LatentImage, 24 steps, CFG 4.5, dpmpp_2m / sgm_uniform
 * - Turbo / DMD / Lightning / LCM / Hyper: 6 steps, CFG 1.5, euler / sgm_uniform
 * Standalone UNET/diffusion workflows (already configured by upgradeWorkflowForDiffusionModel) are left untouched.
 * Classic SDXL / SD1.5 checkpoints keep the shipped 28-step CFG-6 dpmpp_2m/karras settings.
 */
export function adaptLookWorkflowForModel(wf: ComfyWorkflow, ckptName?: string): ComfyWorkflow {
  if (Object.values(wf).some((n) => n?.class_type === 'UNETLoader' || n?.class_type === 'UnetLoaderGGUF')) return wf;
  const name = (ckptName ?? workflowModel(wf) ?? '').toLowerCase();
  if (!name) return wf;
  const out = structuredClone(wf);
  const isFluxSchnell = /flux/.test(name) && /schnell/.test(name);
  const isFlux = /flux/.test(name) && !isFluxSchnell;
  const isSd3 = /\bsd3(?:\.5)?\b|sd3_/.test(name);
  const isFast = !isFluxSchnell && !isFlux && /(?:turbo|dmd|lightning|lcm|hyper)/.test(name);
  if (!isFluxSchnell && !isFlux && !isSd3 && !isFast) return out;

  const needs16ch = isFluxSchnell || isFlux || isSd3;
  for (const n of Object.values(out)) {
    if (!n?.inputs) continue;
    if (needs16ch && n.class_type === 'EmptyLatentImage') {
      n.class_type = 'EmptySD3LatentImage';
    }
    if (n._meta?.title === 'SARA_SAMPLER' || n.class_type === 'KSampler') {
      if (isFluxSchnell) {
        n.inputs.steps = 4;
        n.inputs.cfg = 1;
        n.inputs.sampler_name = 'euler';
        n.inputs.scheduler = 'simple';
      } else if (isFlux) {
        n.inputs.steps = 20;
        n.inputs.cfg = 1;
        n.inputs.sampler_name = 'euler';
        n.inputs.scheduler = 'simple';
      } else if (isSd3) {
        n.inputs.steps = 24;
        n.inputs.cfg = 4.5;
        n.inputs.sampler_name = 'dpmpp_2m';
        n.inputs.scheduler = 'sgm_uniform';
      } else if (isFast) {
        n.inputs.steps = 6;
        n.inputs.cfg = 1.5;
        n.inputs.sampler_name = 'euler';
        n.inputs.scheduler = 'sgm_uniform';
      }
    }
  }
  return out;
}

/**
 * Applies the owner's selected ComfyUI checkpoint and up to 3 LoRAs onto a Look workflow.
 * Checkpoint overrides replace `ckpt_name` on CheckpointLoaderSimple (clearing fallback stand-ins so
 * preflight checks the chosen model). LoRAs are chained via `LoraLoader` (or `LoraLoaderModelOnly`
 * for UNET-only workflows) and rewire downstream model/clip links cleanly.
 */
export function applyLookComfyOverrides(template: ComfyWorkflow, o: { checkpoint?: string; loras?: LookComfyLora[] } = {}): ComfyWorkflow {
  const wf = structuredClone(template);
  const ckpt = o.checkpoint?.trim();
  if (ckpt) {
    for (const n of Object.values(wf)) {
      if (n?.class_type === 'CheckpointLoaderSimple' && n.inputs) {
        n.inputs.ckpt_name = ckpt;
        const meta = n._meta as (Record<string, unknown> & { sara_alternatives?: unknown }) | undefined;
        if (meta && 'sara_alternatives' in meta) delete meta.sara_alternatives;
      }
    }
  }
  const loras = (o.loras ?? [])
    .filter((l) => typeof l?.name === 'string' && l.name.trim().length > 0 && Number.isFinite(l.strength))
    .slice(0, 3)
    .map((l) => ({ name: l.name.trim(), strength: Math.max(-2, Math.min(2, Math.round(l.strength * 100) / 100)) }));
  if (!loras.length) return wf;

  const ckptEntry = Object.entries(wf).find(([, n]) => n?.class_type === 'CheckpointLoaderSimple');
  const unetEntry = !ckptEntry ? Object.entries(wf).find(([, n]) => n?.class_type === 'UNETLoader' || n?.class_type === 'UnetLoaderGGUF') : undefined;
  if (!ckptEntry && !unetEntry) return wf;

  const sourceId = (ckptEntry ?? unetEntry)![0];
  const isUnetOnly = !ckptEntry;
  const addedIds = new Set<string>();
  let prevId = sourceId;
  for (let i = 0; i < loras.length; i++) {
    const lora = loras[i]!;
    let nid = `sara_lora_${i + 1}`;
    while (nid in wf) nid = `${nid}_x`;
    addedIds.add(nid);
    wf[nid] = isUnetOnly
      ? {
          class_type: 'LoraLoaderModelOnly',
          _meta: { title: `LoRA ${i + 1}` },
          inputs: { model: [prevId, 0], lora_name: lora.name, strength_model: lora.strength },
        }
      : {
          class_type: 'LoraLoader',
          _meta: { title: `LoRA ${i + 1}` },
          inputs: { model: [prevId, 0], clip: [prevId, 1], lora_name: lora.name, strength_model: lora.strength, strength_clip: lora.strength },
        };
    prevId = nid;
  }
  for (const [id, node] of Object.entries(wf)) {
    if (id === sourceId || addedIds.has(id) || !node?.inputs) continue;
    for (const [k, v] of Object.entries(node.inputs)) {
      if (!Array.isArray(v) || v.length !== 2 || v[0] !== sourceId) continue;
      if (v[1] === 0) node.inputs[k] = [prevId, 0];
      else if (!isUnetOnly && v[1] === 1) node.inputs[k] = [prevId, 1];
    }
  }
  return wf;
}

/** Lists checkpoints, LoRAs (from ComfyUI /object_info) and saved workflows for the Look page picker. */
export async function readComfyLookOptions(
  d: Pick<ComfyLookDeps, 'base' | 'fetch' | 'gpu'>,
  listWorkflows?: () => Promise<string[]>,
): Promise<{ ok: boolean; message?: string; checkpoints: string[]; loras: string[]; workflows: string[]; gpu?: GpuConnectState }> {
  const ready = await d.gpu?.ready('image');
  if (ready && !ready.ok) return { ok: false, message: ready.state.message, checkpoints: [], loras: [], workflows: [], gpu: ready.state };
  let base: string;
  try {
    base = cleanBase(d.base());
  } catch (err) {
    return { ok: false, message: (err as Error).message, checkpoints: [], loras: [], workflows: [] };
  }
  try {
    const res = await (d.fetch ?? netFetch)(`${base}/object_info`, { signal: AbortSignal.timeout(20_000) });
    if (!res.ok) return { ok: false, message: `ComfyUI said ${res.status}.`, checkpoints: [], loras: [], workflows: [] };
    const info = (await res.json()) as Record<string, unknown>;
    const models = readModelsFromObjectInfo(info);
    const checkpoints = allImageModels(models, true);
    const loras = models.loras ?? [];
    const workflows = listWorkflows ? await listWorkflows().catch(() => []) : [];
    return { ok: true, checkpoints, loras, workflows };
  } catch {
    return { ok: false, message: UNREACHABLE_MESSAGE, checkpoints: [], loras: [], workflows: [] };
  }
}

async function call(d: ComfyLookDeps, path: string, init: RequestInit = {}, ms = 30_000, signal?: AbortSignal): Promise<Response> {
  try {
    return await (d.fetch ?? netFetch)(`${cleanBase(d.base())}${path}`, { ...init, signal: AbortSignal.any([AbortSignal.timeout(ms), ...(signal ? [signal] : [])]) });
  } catch (err) {
    if (signal?.aborted) throw err;
    if ((err as { code?: string }).code === 'setup') throw new LookEngineError('setup', (err as Error).message);
    throw new LookEngineError('unreachable', UNREACHABLE_MESSAGE);
  }
}

async function json<T>(d: ComfyLookDeps, path: string, init?: RequestInit, signal?: AbortSignal): Promise<T> {
  const res = await call(d, path, init, 30_000, signal);
  const text = await res.text();
  if (!res.ok) throw new LookEngineError(res.status >= 500 ? 'failed' : 'setup', `ComfyUI said ${res.status}: ${comfyError(text)}`);
  try {
    return JSON.parse(text) as T;
  } catch {
    throw new LookEngineError('failed', 'ComfyUI sent something that is not JSON.');
  }
}

async function upload(d: ComfyLookDeps, bytes: Buffer, name: string, signal?: AbortSignal): Promise<string> {
  const form = new FormData();
  const type = bytes[0] === 0x89 ? 'image/png' : bytes[0] === 0x52 ? 'image/webp' : 'image/jpeg';
  form.append('image', new Blob([new Uint8Array(bytes)], { type }), name);
  form.append('type', 'input');
  form.append('subfolder', 'sara-look');
  form.append('overwrite', 'true');
  const j = await json<{ name?: string; subfolder?: string }>(d, '/upload/image', { method: 'POST', body: form }, signal);
  if (!j.name) throw new LookEngineError('failed', 'ComfyUI took the picture but said no name.');
  return j.subfolder ? `${j.subfolder}/${j.name}` : j.name;
}

type HistoryEntry = { status?: { status_str?: string; completed?: boolean; messages?: [string, Record<string, unknown>][] }; outputs?: Record<string, Record<string, unknown>> };

/** One look at /history/{id}: the saved picture, still going, or why it failed. */
export function readLookHistory(all: Record<string, HistoryEntry>, id: string): { state: 'pending' } | { state: 'done'; file: { filename: string; subfolder: string; type: string } } | { state: 'error'; reason: string } {
  const h = all[id];
  if (!h) return { state: 'pending' };
  if (h.status?.status_str === 'error') {
    const msg = h.status.messages?.find((m) => m[0] === 'execution_error')?.[1] as { exception_message?: string; node_type?: string } | undefined;
    return { state: 'error', reason: `${msg?.exception_message ?? 'the workflow failed'}${msg?.node_type ? ` (${msg.node_type})` : ''}`.slice(0, 300) };
  }
  for (const out of Object.values(h.outputs ?? {})) {
    const files = out.images;
    if (!Array.isArray(files)) continue;
    const f = (files as { filename?: unknown; subfolder?: unknown; type?: unknown }[]).find((x) => typeof x?.filename === 'string' && /\.(png|jpe?g|webp)$/i.test(x.filename) && (x.type ?? 'output') === 'output');
    if (f) return { state: 'done', file: { filename: String(f.filename), subfolder: String(f.subfolder ?? ''), type: 'output' } };
  }
  if (h.status?.completed || h.status?.status_str === 'success') return { state: 'error', reason: 'ComfyUI finished but the workflow saved no picture: check it ends in Save Image.' };
  return { state: 'pending' };
}

/** The checkpoint (or diffusion model) file a workflow loads, without its folder. */
export function workflowModel(wf: ComfyWorkflow): string | undefined {
  for (const n of Object.values(wf)) {
    const v = n?.inputs?.ckpt_name ?? n?.inputs?.unet_name;
    if (typeof v === 'string') return v.split(/[\\/]/).pop();
  }
  return undefined;
}

/** The pre-flight for the look workflow: ComfyUI's address, nodes and models. */
async function lookPreflight(d: Pick<ComfyLookDeps, 'base' | 'fetch'>, template: ComfyWorkflow): Promise<ComfyPreflight & { badAddress?: boolean }> {
  let base: string;
  try {
    base = cleanBase(d.base());
  } catch (err) {
    return { ok: false, reachable: false, badAddress: true, message: (err as Error).message, missingNodes: [], missingModels: [] };
  }
  return comfyPreflight({ base, ...(d.fetch ? { fetch: d.fetch } : {}) }, template);
}

/** One brand-new portrait from words on ComfyUI (first look draft when ComfyUI is the Look engine). */
export async function comfyLookMake(d: ComfyLookDeps, prompt: string, o: { adult?: boolean; signal?: AbortSignal } = {}): Promise<Buffer> {
  if (!d.gpu) return lookMakeRun(d, prompt, o);
  const ready = await d.gpu.ready('image');
  if (!ready.ok) throw new LookEngineError('setup', ready.state.message);
  return d.gpu.run({ kind: 'image', label: 'Her look draft (ComfyUI)', source: 'look', maxWaitMs: 15 * 60_000, ...(o.signal ? { signal: o.signal } : {}) }, (slot) => lookMakeRun(d, prompt, { ...o, signal: slot.signal }, slot));
}

function hasTitles(wf: ComfyWorkflow, titles: readonly string[]): boolean {
  const seen = new Set(Object.values(wf).map((n) => n?._meta?.title).filter((x): x is string => typeof x === 'string'));
  return titles.every((t) => seen.has(t));
}

function fillGenericLookWorkflow(wf: ComfyWorkflow, f: { prompt: string; seed: number; prefix: string; image?: string }): ComfyWorkflow {
  const out = structuredClone(wf);
  const pNode = promptNodes(out)[0];
  if (!pNode) throw new LookEngineError('setup', 'The selected ComfyUI workflow has no text prompt node.');
  out[pNode.id]!.inputs![pNode.input] = f.prompt;
  if (f.image) {
    const loadNode = Object.values(out).find((n) => n?.class_type === 'LoadImage' && n.inputs && typeof n.inputs.image === 'string');
    if (loadNode?.inputs) loadNode.inputs.image = f.image;
  }
  for (const n of Object.values(out)) {
    if (!n?.inputs) continue;
    for (const k of ['seed', 'noise_seed']) if (typeof n.inputs[k] === 'number') n.inputs[k] = f.seed;
    if (n.class_type === 'SaveImage' && typeof n.inputs.filename_prefix === 'string') n.inputs.filename_prefix = f.prefix;
  }
  return out;
}

async function fetchObjectInfoQuiet(d: Pick<ComfyLookDeps, 'base' | 'fetch'>): Promise<Record<string, unknown> | undefined> {
  try {
    const base = cleanBase(d.base());
    const res = await (d.fetch ?? netFetch)(`${base}/object_info`, { signal: AbortSignal.timeout(15_000) });
    if (!res.ok) return undefined;
    return (await res.json()) as Record<string, unknown>;
  } catch {
    return undefined;
  }
}

async function resolveLookTemplate(d: ComfyLookDeps, kind: 'make' | 'edit'): Promise<{ template: ComfyWorkflow; isCustomWorkflow: boolean }> {
  const opts = d.options?.();
  let base: ComfyWorkflow | undefined;
  let isCustomWorkflow = false;
  if (opts?.workflow && d.loadWorkflow) {
    try {
      const custom = await d.loadWorkflow(opts.workflow);
      // For face-keeping edits, only use the custom workflow if it accepts an input image (SARA_IMAGE or LoadImage).
      const canEdit = hasTitles(custom, LOOK_EDIT_TITLES) || Object.values(custom).some((n) => n?.class_type === 'LoadImage' && typeof n.inputs?.image === 'string');
      if (kind === 'make' || canEdit) {
        base = custom;
        isCustomWorkflow = true;
      }
    } catch (err) {
      throw new LookEngineError('setup', `Could not load ComfyUI workflow "${opts.workflow}": ${(err as Error).message}`);
    }
  }
  const fallback = kind === 'make' ? (d.makeTemplate ?? loadLookMakeTemplate)() : (d.template ?? loadLookEditTemplate)();
  const effectiveCkpt = opts?.checkpoint?.trim() || d.defaultCheckpoint?.()?.trim() || undefined;
  let working = base ?? fallback;
  if (!isCustomWorkflow && effectiveCkpt) {
    const info = await fetchObjectInfoQuiet(d);
    const spec = info ? resolveDiffusionModelSpec(effectiveCkpt, info, kind) : undefined;
    if (spec) working = upgradeWorkflowForDiffusionModel(working, spec);
  }
  const overridden = applyLookComfyOverrides(working, { checkpoint: effectiveCkpt, loras: opts?.loras });
  return { template: isCustomWorkflow ? overridden : adaptLookWorkflowForModel(overridden, effectiveCkpt), isCustomWorkflow };
}

async function lookMakeRun(d: ComfyLookDeps, prompt: string, o: { adult?: boolean; signal?: AbortSignal }, slot?: GpuSlot): Promise<Buffer> {
  const { template: rawTemplate, isCustomWorkflow } = await resolveLookTemplate(d, 'make');
  const pre = await lookPreflight(d, rawTemplate);
  if (!pre.ok || !pre.workflow) {
    if (pre.reachable) throw new LookEngineError('setup', `ComfyUI on your PC isn't ready for her look: ${pre.message ?? 'its check failed'}`);
    throw pre.badAddress ? new LookEngineError('setup', pre.message ?? UNREACHABLE_MESSAGE) : new LookEngineError('unreachable', UNREACHABLE_MESSAGE);
  }
  const readyWf = isCustomWorkflow ? pre.workflow : adaptLookWorkflowForModel(pre.workflow);
  const photo = isPhotoLookPrompt(prompt);
  const cleanPrompt = comfyLookDraftPrompt(prompt);
  const seed = Math.floor((d.random ?? Math.random)() * 2 ** 48);
  const wf = hasTitles(readyWf, LOOK_MAKE_TITLES)
    ? fillLookMakeWorkflow(readyWf, {
        prompt: cleanPrompt,
        negative: comfyLookNegative(o.adult === true, photo),
        seed,
        prefix: 'sara-look-draft',
      })
    : fillGenericLookWorkflow(readyWf, { prompt: cleanPrompt, seed, prefix: 'sara-look-draft' });
  return runComfyLookWorkflow(d, wf, o.signal, slot);
}

/** One edited picture of her from ComfyUI on the owner's PC. */
export async function comfyLookEdit(d: ComfyLookDeps, from: Buffer, prompt: string, o: { face?: Buffer; change: 'small' | 'large'; adult?: boolean; signal?: AbortSignal }): Promise<Buffer> {
  // T212: only on a connected GPU host, in its turn in the GPU queue.
  if (!d.gpu) return lookEditRun(d, from, prompt, o);
  const ready = await d.gpu.ready('image');
  if (!ready.ok) throw new LookEngineError('setup', ready.state.message);
  return d.gpu.run({ kind: 'image', label: 'Her look (ComfyUI)', source: 'look', maxWaitMs: 15 * 60_000, ...(o.signal ? { signal: o.signal } : {}) }, (slot) => lookEditRun(d, from, prompt, { ...o, signal: slot.signal }, slot));
}

async function lookEditRun(d: ComfyLookDeps, from: Buffer, prompt: string, o: { face?: Buffer; change: 'small' | 'large'; adult?: boolean; signal?: AbortSignal }, slot?: GpuSlot): Promise<Buffer> {
  // Its model names as ComfyUI lists them (a checkpoint in a subfolder, or an installed stand-in); nothing is
  // uploaded or queued when a node or model is missing.
  const { template: rawTemplate, isCustomWorkflow } = await resolveLookTemplate(d, 'edit');
  const pre = await lookPreflight(d, rawTemplate);
  if (!pre.ok || !pre.workflow) {
    if (pre.reachable) throw new LookEngineError('setup', `ComfyUI on your PC isn't ready for her look: ${pre.message ?? 'its check failed'}`);
    throw pre.badAddress ? new LookEngineError('setup', pre.message ?? UNREACHABLE_MESSAGE) : new LookEngineError('unreachable', UNREACHABLE_MESSAGE);
  }
  const template = isCustomWorkflow ? pre.workflow : adaptLookWorkflowForModel(pre.workflow);
  const ext = (b: Buffer) => (b[0] === 0x89 ? 'png' : b[0] === 0x52 ? 'webp' : 'jpg');
  const image = await upload(d, from, `portrait.${ext(from)}`, o.signal);
  const hasFace = Object.values(template).some((n) => n?._meta?.title === 'SARA_FACE');
  const face = hasFace && o.face ? await upload(d, o.face, `face.${ext(o.face)}`, o.signal) : undefined;
  const seed = Math.floor((d.random ?? Math.random)() * 2 ** 48);
  const photo = isPhotoLookPrompt(prompt);
  const wf = hasTitles(template, LOOK_EDIT_TITLES)
    ? fillLookEditWorkflow(template, {
        image,
        ...(face ? { face } : {}),
        prompt: comfyLookPrompt(prompt),
        negative: comfyLookNegative(o.adult === true, photo),
        seed,
        denoise: COMFY_DENOISE[o.change],
        prefix: 'sara-look',
      })
    : fillGenericLookWorkflow(template, { prompt: comfyLookPrompt(prompt), seed, prefix: 'sara-look', image });
  return runComfyLookWorkflow(d, wf, o.signal, slot);
}

async function runComfyLookWorkflow(d: ComfyLookDeps, wf: ComfyWorkflow, signal?: AbortSignal, slot?: GpuSlot): Promise<Buffer> {
  const res = await call(d, '/prompt', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ prompt: wf, client_id: 'sara-look' }) }, 30_000, signal);
  const text = await res.text();
  if (!res.ok) throw new LookEngineError('setup', `ComfyUI didn't take the look workflow: ${comfyError(text)}`);
  let id: unknown;
  try {
    id = (JSON.parse(text) as { prompt_id?: unknown }).prompt_id;
  } catch {
    /* checked below */
  }
  if (typeof id !== 'string' || !/^[\w-]{1,100}$/.test(id)) throw new LookEngineError('failed', 'ComfyUI took the workflow but gave no prompt id.');
  slot?.setPromptId(id);
  const sleep = d.sleep ?? ((ms: number) => new Promise((r) => setTimeout(r, ms)));
  const poll = d.pollMs ?? 2_000;
  const tries = Math.max(1, Math.ceil((d.maxMs ?? 10 * 60_000) / poll));
  for (let i = 0; i < tries; i++) {
    if (signal?.aborted) throw new LookEngineError('failed', 'Stopped.');
    const run = readLookHistory(await json<Record<string, HistoryEntry>>(d, `/history/${encodeURIComponent(id)}`, undefined, signal), id);
    if (run.state === 'error') throw new LookEngineError('failed', `ComfyUI couldn't finish the picture: ${run.reason}`);
    if (run.state === 'done') {
      const q = new URLSearchParams(run.file);
      const got = await call(d, `/view?${q}`, {}, 60_000, signal);
      if (!got.ok) throw new LookEngineError('failed', `ComfyUI couldn't send the picture (${got.status}).`);
      const buf = Buffer.from(await got.arrayBuffer());
      if (buf.length < 8 || buf.length > 40 * 1024 * 1024) throw new LookEngineError('failed', 'The picture from ComfyUI is empty or too big.');
      return buf;
    }
    await sleep(poll);
  }
  throw new LookEngineError('failed', 'ComfyUI took too long for one picture; nothing was changed.');
}

/**
 * "Check my PC": is ComfyUI there with the nodes and model the look workflow needs? Plain words when not;
 * when it is, which model file makes her pictures (and the one it stands in for, when the named one is missing).
 */
export async function comfyLookCheck(d: Pick<ComfyLookDeps, 'base' | 'fetch' | 'template' | 'options' | 'defaultCheckpoint' | 'gpu'>): Promise<{ ok: boolean; message?: string; model?: string; insteadOf?: string; gpu?: GpuConnectState }> {
  // T212: no GPU host (or one that reports only a CPU): the plain connect state, nothing else asked.
  const ready = await d.gpu?.ready('image');
  if (ready && !ready.ok) return { ok: false, message: ready.state.message, gpu: ready.state };
  const opts = d.options?.();
  const effectiveCkpt = opts?.checkpoint?.trim() || d.defaultCheckpoint?.()?.trim() || undefined;
  let baseWf = (d.template ?? loadLookEditTemplate)();
  if (effectiveCkpt) {
    const info = await fetchObjectInfoQuiet(d);
    const spec = info ? resolveDiffusionModelSpec(effectiveCkpt, info, 'edit') : undefined;
    if (spec) baseWf = upgradeWorkflowForDiffusionModel(baseWf, spec);
  }
  const template = adaptLookWorkflowForModel(applyLookComfyOverrides(baseWf, { checkpoint: effectiveCkpt, loras: opts?.loras }), effectiveCkpt);
  const p = await lookPreflight(d, template);
  if (!p.ok || !p.workflow) return { ok: false, message: p.message ?? UNREACHABLE_MESSAGE };
  const model = workflowModel(p.workflow);
  const named = workflowModel(template);
  const standIn = (p.swaps ?? []).some((x) => x.standIn && (x.input === 'ckpt_name' || x.input === 'unet_name'));
  return { ok: true, ...(model ? { model } : {}), ...(standIn && named ? { insteadOf: named } : {}) };
}
