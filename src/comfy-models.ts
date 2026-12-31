// Universal ComfyUI model discovery & diffusion-model (UNET) workflow wiring.
// Reads ComfyUI's /object_info so models in checkpoints/, diffusion_models/ (UNETLoader),
// unet_gguf/ (UnetLoaderGGUF), loras/, text_encoders/, and vae/ are all discovered and runnable
// without manual JSON editing, on both local and remote/proxied ComfyUI servers.
import type { ComfyWorkflow } from './image-engines.ts';

export const VIDEO_MODEL_NAME = /ltx|wan2|wan_|hunyuan|svd|video|cosmos|mochi|i2v|t2v/i;

function nodeInputList(info: Record<string, unknown>, node: string, field: string): string[] {
  const n = info?.[node] as { input?: { required?: Record<string, unknown[]>; optional?: Record<string, unknown[]> } } | undefined;
  const raw = n?.input?.required?.[field]?.[0] ?? n?.input?.optional?.[field]?.[0];
  return Array.isArray(raw) ? raw.filter((x): x is string => typeof x === 'string' && x.trim().length > 0) : [];
}

const uniq = (...lists: string[][]): string[] => [...new Set(lists.flat())];

/** Reads installed model filenames directly from ComfyUI's GET /object_info (works on remote & proxied servers where /models is unavailable). */
export function readModelsFromObjectInfo(info: Record<string, unknown>): Record<string, string[]> {
  const out: Record<string, string[]> = {};
  const set = (k: string, vals: string[]) => {
    if (vals.length) out[k] = vals;
  };
  set('checkpoints', uniq(nodeInputList(info, 'CheckpointLoaderSimple', 'ckpt_name'), nodeInputList(info, 'CheckpointLoaderNF4', 'ckpt_name')));
  set(
    'diffusion_models',
    uniq(
      nodeInputList(info, 'UNETLoader', 'unet_name'),
      nodeInputList(info, 'UnetLoaderGGUF', 'unet_name'),
      nodeInputList(info, 'DiffusionModelLoader', 'model_name'),
    ),
  );
  set('loras', uniq(nodeInputList(info, 'LoraLoader', 'lora_name'), nodeInputList(info, 'LoraLoaderModelOnly', 'lora_name')));
  set('vae', uniq(nodeInputList(info, 'VAELoader', 'vae_name')));
  set(
    'text_encoders',
    uniq(
      nodeInputList(info, 'CLIPLoader', 'clip_name'),
      nodeInputList(info, 'CLIPLoaderGGUF', 'clip_name'),
      nodeInputList(info, 'DualCLIPLoader', 'clip_name1'),
      nodeInputList(info, 'DualCLIPLoader', 'clip_name2'),
    ),
  );
  set('clip_vision', uniq(nodeInputList(info, 'CLIPVisionLoader', 'clip_name')));
  set('upscale_models', uniq(nodeInputList(info, 'UpscaleModelLoader', 'model_name')));
  return out;
}

/**
 * Combined image model list across both all-in-one checkpoints and standalone diffusion/UNET models.
 * Non-video models come first; when `includeVideo` is false, pure video models (Wan/LTX/Hunyuan/SVD) are omitted.
 */
export function allImageModels(models: Record<string, string[]>, includeVideo = false): string[] {
  const raw = uniq(models.checkpoints ?? [], models.diffusion_models ?? [], models.unet ?? []);
  const image = raw.filter((x) => !VIDEO_MODEL_NAME.test(x));
  if (!includeVideo) return image;
  return [...image, ...raw.filter((x) => VIDEO_MODEL_NAME.test(x))];
}

export interface DiffusionModelSpec {
  loaderNode: 'UNETLoader' | 'UnetLoaderGGUF';
  unetName: string;
  clipNode: 'CLIPLoader' | 'DualCLIPLoader';
  clipInputs: Record<string, unknown>;
  vaeName: string;
  latentNode: 'EmptyLatentImage' | 'EmptySD3LatentImage' | 'EmptyFlux2LatentImage';
  steps: number;
  cfg: number;
  sampler: string;
  scheduler: string;
  zeroNeg: boolean;
}

function folderPrefix(name: string): string {
  const norm = name.replace(/\\/g, '/');
  const idx = norm.lastIndexOf('/');
  return idx > 0 ? norm.slice(0, idx + 1).toLowerCase() : '';
}

function sameFolder(list: string[], prefix: string): string[] {
  if (!prefix) return [];
  return list.filter((x) => x.replace(/\\/g, '/').toLowerCase().startsWith(prefix));
}

function pickBest(list: string[], ...matchers: ((x: string) => boolean)[]): string | undefined {
  for (const fn of matchers) {
    const found = list.find(fn);
    if (found) return found;
  }
  return undefined;
}

/**
 * When `modelName` is a standalone diffusion/UNET model (in UNETLoader or UnetLoaderGGUF rather than
 * CheckpointLoaderSimple), inspects ComfyUI's `/object_info` to pair it with its matching text encoder,
 * VAE, latent node, and sampler parameters. Returns `undefined` if `modelName` is a normal checkpoint.
 */
export function resolveDiffusionModelSpec(
  modelName: string,
  info: Record<string, unknown>,
  mode: 'make' | 'edit' = 'make',
): DiffusionModelSpec | undefined {
  const ckpts = uniq(nodeInputList(info, 'CheckpointLoaderSimple', 'ckpt_name'), nodeInputList(info, 'CheckpointLoaderNF4', 'ckpt_name'));
  if (ckpts.includes(modelName)) return undefined;

  const unets = nodeInputList(info, 'UNETLoader', 'unet_name');
  const ggufs = nodeInputList(info, 'UnetLoaderGGUF', 'unet_name');
  const inUnet = unets.includes(modelName);
  const inGguf = !inUnet && ggufs.includes(modelName);
  if (!inUnet && !inGguf) return undefined;

  const loaderNode: 'UNETLoader' | 'UnetLoaderGGUF' = inGguf ? 'UnetLoaderGGUF' : 'UNETLoader';
  const clips = uniq(nodeInputList(info, 'CLIPLoader', 'clip_name'), nodeInputList(info, 'CLIPLoaderGGUF', 'clip_name'));
  const vaes = nodeInputList(info, 'VAELoader', 'vae_name').filter((x) => x !== 'pixel_space');
  const clipTypes = nodeInputList(info, 'CLIPLoader', 'type');
  const dualClipTypes = nodeInputList(info, 'DualCLIPLoader', 'type');
  const hasNode = (name: string) => Boolean(info?.[name]);

  const lower = modelName.toLowerCase();
  const folder = folderPrefix(modelName);
  const folderClips = sameFolder(clips, folder);
  const folderVaes = sameFolder(vaes, folder);
  const isFast = /(?:turbo|schnell|dmd|lightning|lcm|hyper|distill)/i.test(lower);

  const pickClip = (...res: RegExp[]) =>
    pickBest(
      clips,
      ...res.map((r) => (x: string) => folderClips.includes(x) && r.test(x)),
      (x) => folderClips.includes(x),
      ...res.map((r) => (x: string) => r.test(x)),
    ) ?? clips[0];

  const pickVae = (...res: RegExp[]) =>
    pickBest(
      vaes,
      ...res.map((r) => (x: string) => folderVaes.includes(x) && r.test(x)),
      (x) => folderVaes.includes(x),
      ...res.map((r) => (x: string) => r.test(x)),
    ) ?? vaes[0];

  const chooseLatent = (want: 'EmptyFlux2LatentImage' | 'EmptySD3LatentImage' | 'EmptyLatentImage') =>
    hasNode(want) ? want : hasNode('EmptySD3LatentImage') ? 'EmptySD3LatentImage' : 'EmptyLatentImage';

  // Family-specific pairings (all matched dynamically against what is actually installed on the server).
  if (/krea2/.test(lower)) {
    const clip = pickClip(/qwen3/i, /qwen/i);
    const vae = pickVae(/qwen.*image/i, /krea/i);
    if (!clip || !vae) return undefined;
    return {
      loaderNode,
      unetName: modelName,
      clipNode: 'CLIPLoader',
      clipInputs: { clip_name: clip, type: clipTypes.includes('krea2') ? 'krea2' : 'qwen_image', device: 'default' },
      vaeName: vae,
      latentNode: chooseLatent('EmptySD3LatentImage'),
      steps: isFast ? 6 : 20,
      cfg: 1,
      sampler: 'euler',
      scheduler: 'beta',
      zeroNeg: hasNode('ConditioningZeroOut'),
    };
  }

  if (/qwen.?image/.test(lower)) {
    const clip =
      mode === 'edit'
        ? pickClip(/qwen.*image.*i2i/i, /qwen.*image/i, /qwen3\.?5/i, /qwen/i)
        : pickClip(/qwen.*image.*t2i/i, /qwen.*image/i, /qwen3\.?5/i, /qwen/i);
    const vae = pickVae(/qwen.*image.*2\.1/i, /qwen.*image/i);
    if (!clip || !vae) return undefined;
    return {
      loaderNode,
      unetName: modelName,
      clipNode: 'CLIPLoader',
      clipInputs: { clip_name: clip, type: clipTypes.includes('qwen_image') ? 'qwen_image' : 'stable_diffusion', device: 'default' },
      vaeName: vae,
      latentNode: chooseLatent('EmptySD3LatentImage'),
      steps: isFast ? 6 : 20,
      cfg: isFast ? 1 : 4,
      sampler: 'euler',
      scheduler: 'simple',
      zeroNeg: isFast && hasNode('ConditioningZeroOut'),
    };
  }

  if (/moss/.test(lower)) {
    const clip = pickClip(/qwen3\.?5/i, /qwen/i);
    const vae = pickVae(/flux2/i, /moss/i);
    if (!clip || !vae) return undefined;
    return {
      loaderNode,
      unetName: modelName,
      clipNode: 'CLIPLoader',
      clipInputs: { clip_name: clip, type: clipTypes.includes('moss_image') ? 'moss_image' : 'qwen_image', device: 'default' },
      vaeName: vae,
      latentNode: chooseLatent(/flux2/i.test(vae) ? 'EmptyFlux2LatentImage' : 'EmptySD3LatentImage'),
      steps: isFast ? 6 : 16,
      cfg: 1,
      sampler: 'euler',
      scheduler: 'simple',
      zeroNeg: hasNode('ConditioningZeroOut'),
    };
  }

  if (/flux[-_.]?2/.test(lower)) {
    const clip = pickClip(/mistral|qwen|t5/i);
    const vae = pickVae(/flux2/i, /ae\./i);
    if (!clip || !vae) return undefined;
    return {
      loaderNode,
      unetName: modelName,
      clipNode: 'CLIPLoader',
      clipInputs: { clip_name: clip, type: clipTypes.includes('flux2') ? 'flux2' : 'stable_diffusion', device: 'default' },
      vaeName: vae,
      latentNode: chooseLatent('EmptyFlux2LatentImage'),
      steps: isFast ? 4 : 20,
      cfg: 1,
      sampler: 'euler',
      scheduler: 'simple',
      zeroNeg: hasNode('ConditioningZeroOut'),
    };
  }

  if (/flux/.test(lower)) {
    const t5 = clips.find((x) => /t5xxl|t5/i.test(x));
    const clipL = clips.find((x) => /clip[_-]?l/i.test(x));
    const vae = pickVae(/^ae\.|flux.*vae|\/ae\./i);
    if (!vae) return undefined;
    const isSchnell = /schnell/.test(lower);
    if (t5 && clipL && dualClipTypes.includes('flux')) {
      return {
        loaderNode,
        unetName: modelName,
        clipNode: 'DualCLIPLoader',
        clipInputs: { clip_name1: t5, clip_name2: clipL, type: 'flux' },
        vaeName: vae,
        latentNode: chooseLatent('EmptySD3LatentImage'),
        steps: isSchnell ? 4 : 20,
        cfg: 1,
        sampler: 'euler',
        scheduler: 'simple',
        zeroNeg: hasNode('ConditioningZeroOut'),
      };
    }
    const single = pickClip(/t5|clip/i);
    if (!single) return undefined;
    return {
      loaderNode,
      unetName: modelName,
      clipNode: 'CLIPLoader',
      clipInputs: { clip_name: single, type: clipTypes.includes('flux2') ? 'flux2' : 'sd3', device: 'default' },
      vaeName: vae,
      latentNode: chooseLatent('EmptySD3LatentImage'),
      steps: isSchnell ? 4 : 20,
      cfg: 1,
      sampler: 'euler',
      scheduler: 'simple',
      zeroNeg: hasNode('ConditioningZeroOut'),
    };
  }

  // Generic UNET fallback: match any CLIPLoader type mentioned in the model filename/folder.
  const matchedType = clipTypes.find((ct) => ct.length >= 3 && lower.includes(ct.toLowerCase().replace(/_/g, ''))) ??
    clipTypes.find((ct) => ct.length >= 3 && lower.includes(ct.toLowerCase())) ??
    'stable_diffusion';
  const clip = pickClip(new RegExp(matchedType.replace(/[_-]/g, '.?'), 'i'));
  const vae = pickVae(new RegExp(matchedType.replace(/[_-]/g, '.?'), 'i'));
  if (!clip || !vae) return undefined;
  return {
    loaderNode,
    unetName: modelName,
    clipNode: 'CLIPLoader',
    clipInputs: { clip_name: clip, type: matchedType, device: 'default' },
    vaeName: vae,
    latentNode: chooseLatent(/flux2/i.test(vae) ? 'EmptyFlux2LatentImage' : 'EmptySD3LatentImage'),
    steps: isFast ? 6 : 20,
    cfg: isFast ? 1 : 4,
    sampler: 'euler',
    scheduler: 'simple',
    zeroNeg: isFast && hasNode('ConditioningZeroOut'),
  };
}

/**
 * Replaces a workflow's `CheckpointLoaderSimple` node with `UNETLoader` (or `UnetLoaderGGUF`) +
 * `CLIPLoader`/`DualCLIPLoader` + `VAELoader`, rewires CLIP (`[ckpt, 1]`) and VAE (`[ckpt, 2]`) links,
 * upgrades `EmptyLatentImage` to the required latent node, sets sampler params, and zeroes negative
 * conditioning when CFG=1 distilled models prefer `ConditioningZeroOut`.
 */
export function upgradeWorkflowForDiffusionModel(template: ComfyWorkflow, spec: DiffusionModelSpec): ComfyWorkflow {
  const wf = structuredClone(template);
  const ckptEntry = Object.entries(wf).find(([, n]) => n?.class_type === 'CheckpointLoaderSimple');
  if (!ckptEntry) return wf;
  const [ckptId] = ckptEntry;

  wf[ckptId] = {
    class_type: spec.loaderNode,
    _meta: { title: 'Diffusion model' },
    inputs: spec.loaderNode === 'UNETLoader' ? { unet_name: spec.unetName, weight_dtype: 'default' } : { unet_name: spec.unetName },
  };
  const clipId = 'sara_clip';
  const vaeId = 'sara_vae';
  wf[clipId] = {
    class_type: spec.clipNode,
    _meta: { title: 'Text encoder' },
    inputs: { ...spec.clipInputs },
  };
  wf[vaeId] = {
    class_type: 'VAELoader',
    _meta: { title: 'VAE' },
    inputs: { vae_name: spec.vaeName },
  };

  for (const [id, node] of Object.entries(wf)) {
    if (id === ckptId || id === clipId || id === vaeId || !node?.inputs) continue;
    for (const [k, v] of Object.entries(node.inputs)) {
      if (!Array.isArray(v) || v.length !== 2 || v[0] !== ckptId) continue;
      if (v[1] === 1) node.inputs[k] = [clipId, 0];
      else if (v[1] === 2) node.inputs[k] = [vaeId, 0];
    }
    if (node.class_type === 'EmptyLatentImage') node.class_type = spec.latentNode;
    if (node._meta?.title === 'SARA_SAMPLER' || node.class_type === 'KSampler') {
      node.inputs.steps = spec.steps;
      node.inputs.cfg = spec.cfg;
      node.inputs.sampler_name = spec.sampler;
      node.inputs.scheduler = spec.scheduler;
    }
  }

  if (spec.zeroNeg) {
    const posEntry = Object.entries(wf).find(([, n]) => n?._meta?.title === 'SARA_PROMPT') ??
      Object.entries(wf).find(([, n]) => n?.class_type === 'CLIPTextEncode');
    const negEntry = Object.entries(wf).find(([, n]) => n?._meta?.title === 'SARA_NEG') ??
      Object.entries(wf).find(([id, n]) => n?.class_type === 'CLIPTextEncode' && id !== posEntry?.[0]);
    if (posEntry && negEntry) {
      wf[negEntry[0]] = {
        class_type: 'ConditioningZeroOut',
        _meta: { title: negEntry[1]?._meta?.title ?? 'SARA_NEG' },
        inputs: { conditioning: [posEntry[0], 0] },
      };
    }
  }

  return wf;
}
