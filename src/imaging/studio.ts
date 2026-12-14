// T212 D item I1 (docs/IMAGE_STUDIO.md): the Image studio, one place for pictures. Make (from words, in a
// style, of a character, in a project's brand colours, or with a workflow from the library), edit (the
// U4.28 editor: inpaint, outpaint, upscale, remove the background, restyle; src/media-studio.ts), the
// history of every picture she made, and two versions side by side. Characters (I3), styles and the
// workflow library (I2), training a style (I4) and brand kits (I5) feed the same Make.
//
// The GPU rule: drawing runs ONLY on the GPU host the owner connected (src/gpu-host.ts), one job at a time
// through the GPU queue (src/gpu-queue.ts: limits, Cancel, the time limit, the jobs strip). With no host,
// nothing is sent anywhere: the page shows the shared "Connect a GPU (remote ComfyUI)" card. OpenAI images
// (a cloud engine he already uses) stays an option for words-only pictures when he has an OpenAI key.
// Owner only: members, kids and the demo get nothing (403 on /api/studio, no tools).
import { authorizedBasalt, grantFor, preferredBasalt, nativeInput, type NativeInput } from './basalt-access.ts';
import { discoverBasalt, renderBasalt } from './basalt.ts';
import { randomBytes } from 'node:crypto';
import type { AppContext } from '../chat.ts';
import { vaultKeyFor } from '../chat.ts';
import { creationsFor } from '../creating/creations.ts';
import { measure } from '../documents/images.ts';
import { gpuGate, GpuQueueError, type GpuGate, type GpuSlot } from '../gpu-queue.ts';
import type { GpuConnectState } from '../gpu-host.ts';
import { cleanGpuUrl } from '../gpu-host.ts';
import { grokPhoto, openaiPhoto, providerPhoto } from '../image-engines.ts';
import { PHOTO_KEY_VAULT, xaiImageKey } from '../photos.ts';
import { mediaAskProblem } from '../media-studio.ts';
import { isLoopbackHost, privateLocalOn } from '../net-guard.ts';
import { ToolError } from '../tools/types.ts';
import { brandPromptWords, getBrand } from './brand.ts';
import { characterWords, mainReference } from './characters.ts';
import { checkText, checkWorkflow, fetchPicture, objectInfo, optionsOf, queuePrompt, uploadPicture, waitRun, type ComfyHost, type WorkflowCheck } from './comfy.ts';
import { fillTrainWorkflow, pickCheckpoint, pickPreset, SIZES, sheetPrompt, trainWorkflow, txt2img, type LoraUse, type SizeName } from './recipes.ts';
import { ImagingStore, type Character, type Style, type Training } from './store.ts';
import { findLora, loraFileOf, loraPlaceNote, trainingPictures } from './train.ts';
import { fillSaved, styledPrompt } from './workflows.ts';

type FetchLike = (url: string, init?: RequestInit) => Promise<Response>;

export interface StudioDeps {
  /** The GPU host check and queue; main.ts and studioFor pass the real one (tests a fake ComfyUI behind it). */
  gpu?: GpuGate;
  /** How ComfyUI is reached (tests: the fake). */
  fetch?: FetchLike;
  sleep?: (ms: number) => Promise<void>;
  pollMs?: number;
  random?: () => number;
  openaiKey?: () => string | undefined;
  openaiFetch?: FetchLike;
}

export const CLOUD_COMFY_VAULT = 'studio:cloud-comfy-key';

export type StudioEngine = 'comfyui' | 'comfyui-cloud' | 'openai' | 'grok' | 'provider';
export interface MakeAsk {
  /** Internal replay receives the already composed prompt, including any project branding. */
  composed?: boolean;
  native?: NativeInput;
  automatic?: boolean;
  prompt: string;
  engine?: StudioEngine | 'auto';
  /** 5.1.0: Specific provider id when engine === 'provider'. */
  providerId?: string;
  styleId?: number;
  characterId?: number;
  /** A project whose brand kit colours go into the picture. */
  projectId?: number;
  /** A library workflow to draw with instead of the built-in one. */
  workflowId?: number;
  size?: SizeName;
  /** 1-4 pictures in one go. */
  count?: number;
  seed?: number;
  /** The picture this is "more like" (history groups them). */
  parent?: number;
  conversationId?: string;
}

export type StudioJobKind = 'make' | 'sheet' | 'train';
export type StudioJobStatus = 'running' | 'done' | 'failed' | 'cancelled';
export type StudioPhase = 'queued' | 'sending' | 'working' | 'saving';
export interface StudioJob {
  providerId?: string;
  id: string;
  kind: StudioJobKind;
  engine: StudioEngine;
  status: StudioJobStatus;
  phase: StudioPhase;
  prompt: string;
  libraryIds: number[];
  seed?: number;
  error?: string;
  characterId?: number;
  trainingId?: number;
  startedAt: string;
  endedAt?: string;
}

export interface StudioStatus {
  /** No GPU host (or only a CPU): the connect card's state. */
  gpu?: GpuConnectState;
  host?: { url: string; device?: string };
  /** ComfyUI on the host did not answer /object_info. */
  why?: string;
  checkpoints: string[];
  loras: string[];
  /** The IP-Adapter nodes (characters by reference) are installed. */
  ipadapter: boolean;
  /** ComfyUI's LoRA training nodes are installed. */
  training: boolean;
  /** OpenAI images can make words-only pictures. */
  openai: boolean;
  /** 5.1.0: Grok Imagine (xAI key or signed-in Grok subscription) is available. */
  grok?: boolean;
  /** 5.1.0: Cloud ComfyUI endpoint status. */
  cloudComfy?: { configured: boolean; url?: string };
  /** 5.1.0: Owner-declared image-capable OpenAI-compatible providers. */
  imageProviders?: { id: string; label: string; imageModel?: string }[];
  /** 5.1.0: Active default engine preference & vision self-critique toggle. */
  defaultEngine?: string;
  visionVerify?: boolean;
  checkpoint?: string;
}

/** Settings → the studio's remembered choices (settings.imageStudio). */
export interface StudioPrefs {
  checkpoint?: string;
  size?: SizeName;
  /** 5.1.0: 'auto' | 'comfyui' | 'comfyui-cloud' | 'openai' | 'grok' | 'provider:<id>' */
  defaultEngine?: string;
  /** 5.1.0: Cloud ComfyUI URL (e.g. https://cloud.comfy.org or hosted ComfyUI endpoint). */
  cloudComfyUrl?: string;
  /** 5.1.0: Automatically inspect & auto-refine generated images with a vision model (default true). */
  visionVerify?: boolean;
}

/** 5.1.0: True when the prompt explicitly asks for legible typography, postmarks, stamps, quotes, or signage. */
export function needsCrispText(prompt: string): boolean {
  const s = String(prompt || '');
  return /\b(postcard|postmark|postage stamp|reading\s+["'“]|says\s+["'“]|text\s+["'“]|title|headline|logo|poster|invitation|flyer|banner|signage|label|certificate|diagram|infographic|typography|lettering|wish you were here|2-line|two-line|caption|quote)\b/i.test(s) || /["“][^"”]{3,60}["”]/.test(s);
}

const LIVE_LIMIT = 3;

export class ImageStudio {
  readonly store: ImagingStore;
  readonly #app: AppContext;
  readonly #deps: StudioDeps;
  readonly #jobs = new Map<string, StudioJob & { ctl: AbortController }>();
  #status?: { at: number; s: StudioStatus };

  constructor(app: AppContext, deps: StudioDeps = {}) {
    this.#app = app;
    this.#deps = deps;
    this.store = new ImagingStore(app.store.db, app.now);
  }

  get #gate(): GpuGate {
    return this.#deps.gpu ?? gpuGate(this.#app.settings, { vault: this.#app.vault });
  }

  prefs(): StudioPrefs {
    return { size: 'square', defaultEngine: 'auto', visionVerify: true, ...((this.#app.settings.get() as { imageStudio?: StudioPrefs }).imageStudio ?? {}) };
  }

  setPrefs(p: Partial<StudioPrefs>): StudioPrefs {
    const next: StudioPrefs = { ...this.prefs() };
    if (p.checkpoint !== undefined) next.checkpoint = String(p.checkpoint).slice(0, 300) || undefined;
    if (p.size !== undefined && p.size in SIZES) next.size = p.size;
    if (p.defaultEngine !== undefined) {
      const v = String(p.defaultEngine).trim().slice(0, 80);
      if (['auto', 'comfyui', 'comfyui-cloud', 'openai', 'grok'].includes(v) || v.startsWith('provider:')) next.defaultEngine = v;
    }
    if (p.cloudComfyUrl !== undefined) {
      const cleaned = p.cloudComfyUrl ? cleanGpuUrl(p.cloudComfyUrl) : undefined;
      next.cloudComfyUrl = cleaned;
    }
    if (p.visionVerify !== undefined) next.visionVerify = Boolean(p.visionVerify);
    this.#app.settings.update({ imageStudio: next } as never);
    this.#status = undefined;
    return next;
  }

  setCloudComfyKey(key: string | null | undefined): void {
    if (key && key.trim()) this.#app.vault.set(CLOUD_COMFY_VAULT, key.trim());
    else if (key === '' || key === null) this.#app.vault.delete(CLOUD_COMFY_VAULT);
    this.#status = undefined;
  }

  #cloudComfyKey(): string | undefined {
    return this.#app.vault.get(CLOUD_COMFY_VAULT);
  }

  #openaiKey(): string | undefined {
    if (this.#deps.openaiKey) return this.#deps.openaiKey();
    const p = this.#app.settings.get().providers?.find((x) => /api\.openai\.com/.test(x.baseUrl) && x.kind === 'openai-compatible');
    return p ? this.#app.vault.get(vaultKeyFor(p.id)) : undefined;
  }

  #xaiProviderKey(): string | undefined {
    const p = this.#app.settings.get().providers?.find((x) => /api\.x\.ai/i.test(x.baseUrl) && x.kind === 'openai-compatible');
    return p ? this.#app.vault.get(vaultKeyFor(p.id)) : undefined;
  }

  #hasGrokSync(): boolean {
    return Boolean(this.#app.vault.get(PHOTO_KEY_VAULT) || this.#app.subscriptions?.grokStatus?.().signedIn || this.#xaiProviderKey());
  }

  async #grokKey(): Promise<string | undefined> {
    return xaiImageKey({
      vault: this.#app.vault,
      xaiProviderKey: () => this.#xaiProviderKey(),
      grokToken: async () => (await this.#app.subscriptions?.grokAccessToken?.()) ?? undefined,
    });
  }

  imageProviders(): { id: string; label: string; baseUrl: string; imageModel?: string; hasKey: boolean }[] {
    return (this.#app.settings.get().providers ?? [])
      .filter((p) => p.kind === 'openai-compatible' && p.imageCapable === true && Boolean(p.baseUrl) && !grantFor(this.#app,p.id))
      .map((p) => ({
        id: p.id,
        label: p.label,
        baseUrl: p.baseUrl,
        ...(p.imageModel ? { imageModel: p.imageModel } : {}),
        hasKey: Boolean(!p.needsKey || this.#app.vault.get(vaultKeyFor(p.id))),
      }));
  }

  #host(base: string, apiKey?: string): ComfyHost {
    return { base, ...(apiKey ? { apiKey } : {}), ...(this.#deps.fetch ? { fetch: this.#deps.fetch } : {}), ...(this.#deps.sleep ? { sleep: this.#deps.sleep } : {}), ...(this.#deps.pollMs ? { pollMs: this.#deps.pollMs } : {}) };
  }

  /** 5.1.0: Smart engine resolver honoring explicit requests, user's defaultEngine setting, and text-accuracy auto-routing. */
  preferred() { return preferredBasalt(this.#app,this.prefs().defaultEngine); }

  async resolveEngine(ask: { prompt?: string; engine?: string; providerId?: string; wordsOnly?: boolean }): Promise<{ engine: StudioEngine; providerId?: string; reason: string }> {
    const prefs = this.prefs();
    const requested = ask.engine === 'provider' ? ask.providerId : ask.engine?.startsWith('provider:') ? ask.engine.slice(9) : undefined;
    const id = !ask.engine || ask.engine==='auto' ? this.preferred() : requested;
    if (id && !this.#app.settings.get().providers.some(p=>p.id===id)) throw new ToolError('The selected image provider was removed. Choose another in Settings.');
    if (id && grantFor(this.#app,id)) {
      authorizedBasalt(this.#app,id,false,!requested);
      return {engine:'provider',providerId:id,reason:'Basalt'};
    }
    if (requested && !this.imageProviders().some(p=>p.id===requested && p.hasKey)) throw new ToolError('That image provider is unavailable.');
    const st = await this.status();
    const wordsOnly = ask.wordsOnly !== false;
    const localReady = !st.gpu && !st.why;
    const cloudReady = Boolean(st.cloudComfy?.configured);
    const openaiReady = Boolean(st.openai);
    const grokReady = Boolean(st.grok);
    const readyProviders = this.imageProviders().filter((p) => p.hasKey);

    const pickIfReady = (spec: string | undefined, pid?: string): { engine: StudioEngine; providerId?: string; reason: string } | undefined => {
      if (!spec || spec === 'auto') return undefined;
      if (spec.startsWith('provider:')) {
        const id = spec.slice('provider:'.length);
        const found = readyProviders.find((p) => p.id === id);
        if (found && wordsOnly) return { engine: 'provider', providerId: found.id, reason: `provider:${found.label}` };
        return undefined;
      }
      if (spec === 'provider') {
        const found = (pid ? readyProviders.find((p) => p.id === pid) : readyProviders[0]);
        if (found && wordsOnly) return { engine: 'provider', providerId: found.id, reason: `provider:${found.label}` };
        return undefined;
      }
      if (spec === 'openai' && openaiReady && wordsOnly) return { engine: 'openai', reason: 'openai' };
      if (spec === 'grok' && grokReady && wordsOnly) return { engine: 'grok', reason: 'grok' };
      if (spec === 'comfyui-cloud' && cloudReady) return { engine: 'comfyui-cloud', reason: 'comfyui-cloud' };
      if (spec === 'comfyui' && localReady) return { engine: 'comfyui', reason: 'comfyui' };
      return undefined;
    };

    // 1. Explicit request
    const explicit = pickIfReady(ask.engine, ask.providerId);
    if (explicit) return explicit;
    // 2. Owner's configured default engine
    const prefPick = pickIfReady(prefs.defaultEngine);
    if (prefPick) return prefPick;
    // 3. Smart auto-routing: text/typography/postcards strongly prefer text-accurate cloud engines when available.
    if (wordsOnly && needsCrispText(ask.prompt ?? '')) {
      if (openaiReady) return { engine: 'openai', reason: 'auto-text:openai' };
      if (grokReady) return { engine: 'grok', reason: 'auto-text:grok' };
      if (readyProviders.length) return { engine: 'provider', providerId: readyProviders[0].id, reason: `auto-text:${readyProviders[0].label}` };
      if (cloudReady) return { engine: 'comfyui-cloud', reason: 'auto-text:comfyui-cloud' };
      if (localReady) return { engine: 'comfyui', reason: 'auto-text:comfyui' };
    } else {
      if (localReady) return { engine: 'comfyui', reason: 'auto:comfyui' };
      if (cloudReady) return { engine: 'comfyui-cloud', reason: 'auto:comfyui-cloud' };
      if (wordsOnly && grokReady) return { engine: 'grok', reason: 'auto:grok' };
      if (wordsOnly && openaiReady) return { engine: 'openai', reason: 'auto:openai' };
      if (wordsOnly && readyProviders.length) return { engine: 'provider', providerId: readyProviders[0].id, reason: `auto:${readyProviders[0].label}` };
    }
    return { engine: 'comfyui', reason: 'fallback:comfyui' };
  }

  /** "Nothing leaves this computer" is on and the GPU host is another computer. */
  #privateBlocks(url: string): boolean {
    if (!privateLocalOn()) return false;
    try {
      return !isLoopbackHost(new URL(url).hostname);
    } catch {
      return true;
    }
  }

  /** What can be made right now: the GPU host, its models and nodes, OpenAI. */
  async status(fresh = false): Promise<StudioStatus> {
    // A ready host's answer is kept a minute; "not connected" is always asked again (it may just have been set up).
    if (!fresh && this.#status && !this.#status.s.gpu && Date.now() - this.#status.at < 60_000) return this.#status.s;
    const openai = Boolean(this.#openaiKey());
    const grok = this.#hasGrokSync();
    const p = this.prefs();
    const cloudComfy = { configured: Boolean(p.cloudComfyUrl), ...(p.cloudComfyUrl ? { url: p.cloudComfyUrl } : {}) };
    const imageProviders = this.imageProviders().filter((x) => x.hasKey).map(({ id, label, imageModel }) => ({ id, label, ...(imageModel ? { imageModel } : {}) }));
    const base: StudioStatus = { checkpoints: [], loras: [], ipadapter: false, training: false, openai, grok, cloudComfy, imageProviders, defaultEngine: p.defaultEngine ?? 'auto', visionVerify: p.visionVerify !== false };
    const ready = await this.#gate.ready('image');
    let s: StudioStatus;
    if (!ready.ok) s = { ...base, gpu: ready.state };
    else if (this.#privateBlocks(ready.host.url)) s = { ...base, host: { url: ready.host.url }, why: 'private' };
    else {
      try {
        const info = await objectInfo(this.#host(ready.host.url));
        const checkpoints = optionsOf(info, 'CheckpointLoaderSimple', 'ckpt_name');
        s = {
          ...base,
          host: { url: ready.host.url, ...(ready.host.device?.name ? { device: ready.host.device.name } : {}) },
          checkpoints,
          loras: optionsOf(info, 'LoraLoader', 'lora_name'),
          ipadapter: 'IPAdapterUnifiedLoader' in info && 'IPAdapter' in info,
          training: 'TrainLoraNode' in info && 'SaveLoRANode' in info,
          ...(pickCheckpoint(info, this.prefs().checkpoint) ? { checkpoint: pickCheckpoint(info, this.prefs().checkpoint) } : {}),
        };
      } catch (err) {
        s = { ...base, host: { url: ready.host.url }, why: (err as Error).message };
      }
    }
    this.#status = { at: Date.now(), s };
    return s;
  }

  // ------------------------------------------------------------------ jobs

  job(id: string): StudioJob | undefined {
    const j = this.#jobs.get(id);
    if (!j) return undefined;
    const { ctl: _c, ...rest } = j;
    return { ...rest, libraryIds: [...rest.libraryIds] };
  }

  jobs(): StudioJob[] {
    return [...this.#jobs.keys()].reverse().map((id) => this.job(id)!).slice(0, 20);
  }

  revoke(id:string) {
    for (const j of this.#jobs.values()) if (j.providerId===id) this.cancel(j.id);
  }

  cancel(id: string): StudioJob | undefined {
    const j = this.#jobs.get(id);
    if (j?.status === 'running') {
      j.ctl.abort();
      if (j.providerId) { j.status='cancelled'; j.error='Stopped waiting. The image engine may still finish the render.'; }
    }
    return this.job(id);
  }

  async wait(id: string, ms: number, signal?: AbortSignal): Promise<StudioJob> {
    const end = Date.now() + ms;
    for (;;) {
      const j = this.job(id)!;
      if (j.status !== 'running' || Date.now() > end) return j;
      if (signal?.aborted) return this.cancel(id)!;
      await new Promise((r) => setTimeout(r, 200));
    }
  }

  #newJob(kind: StudioJobKind, engine: StudioEngine, prompt: string, extra: Partial<StudioJob> = {}): StudioJob & { ctl: AbortController } {
    if ([...this.#jobs.values()].filter((x) => x.status === 'running').length >= LIVE_LIMIT) throw new ToolError('Three studio jobs are already running; wait for one to finish or cancel one.');
    const j = { id: randomBytes(6).toString('hex'), kind, engine, status: 'running' as StudioJobStatus, phase: (engine === 'comfyui' ? 'queued' : 'sending') as StudioPhase, prompt, libraryIds: [] as number[], startedAt: this.#app.now().toISOString(), ctl: new AbortController(), ...extra };
    this.#jobs.set(j.id, j);
    if (this.#jobs.size>40) {
      const old=[...this.#jobs.values()].find(job=>job.status!=='running');
      if (old) this.#jobs.delete(old.id);
    }
    return j;
  }

  #end(j: StudioJob & { ctl: AbortController }, err?: unknown, slot?: GpuSlot): void {
    if (err === undefined) j.status = 'done';
    else if (slot?.timedOut) {
      j.status = 'failed';
      j.error = 'Stopped: it ran longer than the minutes a GPU job may take (Settings → Models & usage → GPU (remote ComfyUI)).';
    } else if (j.ctl.signal.aborted || (err instanceof GpuQueueError && err.code === 'cancelled')) j.status = 'cancelled';
    else {
      j.status = 'failed';
      j.error = (err as Error).message.slice(0, 500);
    }
    j.endedAt = this.#app.now().toISOString();
    this.#app.events?.publish({ type: 'library', id: j.libraryIds[0] ?? 0 });
  }

  /** One turn on the GPU host: build the workflow (with the host's /object_info), check it, run it, keep the pictures. */
  #gpuRun(j: StudioJob & { ctl: AbortController }, spec: { label: string; payload?: Record<string, unknown>; kind?: 'image' | 'train' }, work: (h: ComfyHost, slot: GpuSlot) => Promise<void>, onEnd?: (j: StudioJob) => void): void {
    void (async () => {
      let used: GpuSlot | undefined;
      try {
        await this.#gate.run({ kind: spec.kind ?? 'image', label: spec.label.slice(0, 120), source: spec.kind === 'train' ? 'train' : 'studio', ...(spec.payload ? { payload: spec.payload } : {}), signal: j.ctl.signal }, async (slot) => {
          used = slot;
          if (this.#privateBlocks(slot.host)) throw new ToolError('"Nothing leaves this computer" is on and the GPU host is another computer, so the studio cannot draw.');
          j.phase = 'sending';
          await work(this.#host(slot.host), slot);
          if (slot.timedOut) throw new GpuQueueError('timeout', 'Stopped at the GPU time limit.');
        });
        this.#end(j);
      } catch (err) {
        this.#end(j, err, used);
      }
      onEnd?.(j);
    })();
  }

  /** Checks it against the host, queues it, waits, and returns the finished files. */
  async #runChecked(h: ComfyHost, slot: GpuSlot, info: Record<string, unknown>, wf: Parameters<typeof checkWorkflow>[1], j: StudioJob): Promise<Awaited<ReturnType<typeof waitRun>>> {
    const c = checkWorkflow(info, wf);
    if (!c.ok) throw new ToolError(checkText(c));
    const id = await queuePrompt(h, c.workflow, slot.signal);
    slot.setPromptId(id);
    j.phase = 'working';
    return waitRun(h, id, slot.signal);
  }

  /** Puts a finished picture in the Library and in Everything she made. Returns its Library id. */
  #keep(bytes: Buffer, o: { name: string; prompt: string; engine: StudioEngine; model: string; seed?: number; params: Record<string, unknown>; conversationId?: string }): number {
    const lib = this.#app.library;
    if (!lib) throw new ToolError('The Library is not available here.');
    const pic = measure(bytes);
    const ext = pic?.mime === 'image/jpeg' ? 'jpg' : pic?.mime === 'image/webp' ? 'webp' : 'png';
    const base = o.name.replace(/[\\/:*?"<>|]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 80) || 'picture';
    const doc = lib.add({ name: `${base}.${ext}`, bytes, keep: true, origin: 'library', learn: false, conversationId: null });
    lib.setRead(doc.id, { kind: 'image', title: base, parts: [{ text: `Picture made in the Image studio (${o.engine}): ${o.prompt}`.slice(0, 1500), where: 'picture' }], warnings: [] });
    try {
      creationsFor(this.#app).record({ kind: 'picture', source: 'other', engine: o.engine, model: o.model, prompt: o.prompt, seed: o.seed === undefined ? null : String(o.seed), ref: `library:${doc.id}`, title: base, params: { studio: true, ...o.params }, ...(o.conversationId ? { conversationId: o.conversationId } : {}) });
    } catch {
      /* the list is a convenience */
    }
    this.#app.libraryNudge?.();
    return doc.id;
  }

  #seed(asked?: number): number {
    return Number.isFinite(asked) && asked! >= 0 ? Math.floor(asked!) % 2 ** 48 : Math.floor((this.#deps.random ?? Math.random)() * 2 ** 48);
  }

  #libBytes(id: number): Buffer {
    const doc = this.#app.library?.get(id);
    const bytes = doc ? this.#app.library!.file(doc) : undefined;
    if (!bytes || !measure(bytes)) throw new ToolError(`There is no picture #${id} in the Library.`);
    return bytes;
  }

  async #native(a: MakeAsk, prompt: string, ref: number | undefined, count: number, size: SizeName): Promise<StudioJob> {
    const providerId = a.providerId!;
    const opts = nativeInput(a.native ?? {});
    const ids = [...(opts.referenceIds ?? [])];
    if (ref && !ids.includes(ref)) ids.push(ref);
    if (ids.length > 2) throw new ToolError('Choose up to two reference pictures, including the character.');
    const photos = Boolean(ids.length || opts.sourceId);
    const problem = mediaAskProblem(this.#app, [prompt,opts.negativePrompt].join(' '), {fromPicture:photos});
    if (problem) throw new ToolError(problem);
    const access = () => {
      const auth = authorizedBasalt(this.#app,providerId,photos,a.automatic);
      if (a.conversationId) {
        const conv = this.#app.store.getConversation(a.conversationId);
        if (!conv || conv.channel !== 'web' || conv.mode !== 'chat' || conv.partner || conv.archivedAt ||
            (a.projectId && conv.projectId !== a.projectId)) throw new ToolError('Use your own active chat for these pictures.');
        if (conv.private && !isLoopbackHost(new URL(auth.config.baseUrl).hostname)) throw new ToolError('Private chat requires an image engine on this server.');
      }
      return auth;
    };
    const {config,key,grant} = access();
    const picture = (id:number) => {
      const doc = this.#app.library?.get(id);
      if (!doc || doc.status==='failed' || (doc.conversationId ? doc.conversationId !== a.conversationId : !doc.keep))
        throw new ToolError('That picture is missing or unavailable in this chat. Select it again.');
      return this.#libBytes(id);
    };
    if (a.seed !== undefined && (!Number.isSafeInteger(a.seed) || a.seed < 0 || a.seed + count - 1 > 2147483647))
      throw new ToolError('Choose a seed from 0 to 2147483647 with room for each variation.');
    const j = this.#newJob('make','provider',prompt,{providerId});
    void (async () => {
      try {
        const signal = j.ctl.signal;
        const models = await discoverBasalt(config,key,signal);
        const suitable = models.filter(m => (!ids.length || m.references) && (!opts.sourceId || m.edit) &&
          (!opts.loras || Object.keys(opts.loras).every(k => m.loras.includes(k))) &&
          (opts.strength === undefined || !m.references));
        const pref = ids.length ? grant.reference : opts.sourceId ? grant.edit : grant.generation;
        const model = opts.model ? suitable.find(m=>m.id===opts.model) :
          suitable.find(m=>m.id===pref) ?? (pref && !opts.loras ? undefined : suitable.find(m=>m.default) ?? suitable[0]);
        if (!model) throw new ToolError('No compatible model for those references or settings. Refresh the models or choose another.');
        const dimensions = opts.dimensions || SIZES[size].join('x');
        const {sourceId,maskId,referenceIds: _ids,dimensions: _size,...tuning} = opts;
        for (let i=0;i<count;i++) {
          signal.throwIfAborted();
          const auth = access();
          if (auth.key!==key || JSON.stringify(auth.grant)!==JSON.stringify(grant)) throw new ToolError('Connection changed. Start a new request.');
          const image = sourceId ? picture(sourceId) : undefined;
          const mask = maskId ? picture(maskId) : undefined;
          const references = ids.map(picture);
          j.phase='working';
          const result = await renderBasalt(config,key,{...tuning,model:model.id,prompt,size:dimensions,
            ...(image?{image}:{}), ...(mask?{mask}:{}), ...(ids.length?{references}:{}),
            ...(a.seed !== undefined ? {seed:a.seed+i}:{})},signal,models);
          signal.throwIfAborted();
          access();
          for (const id of [sourceId,maskId,...ids]) if (id) picture(id);
          j.phase='saving';
          const output = measure(result.bytes)!;
          const native = {...opts,model:model.id,referenceIds:ids,dimensions};
          const params = {kind:'make',providerId,native,operation:opts.expand?'expand':maskId?'inpaint':sourceId?'edit':ids.length?'reference':'generate',
            parent:sourceId ?? a.parent, projectId:a.projectId, nativeSize:result.nativeSize, width:output.width,height:output.height,status:'done'};
          j.seed=result.seed;
          j.libraryIds.push(this.#keep(result.bytes,{name:prompt.slice(0,60),prompt,engine:'provider',model:model.id,seed:result.seed,params,
            ...(a.conversationId?{conversationId:a.conversationId}:{})}));
        }
        this.#end(j);
      } catch (err) { this.#end(j,err instanceof ToolError ? err : new ToolError('The local image could not be completed. Check the provider and Library.')); }
    })();
    return this.job(j.id)!;
  }

  // ------------------------------------------------------------------ I1 make

  /** Starts a picture (or up to four). The GPU host when ComfyUI; OpenAI for words-only when asked. */
  async make(a: MakeAsk): Promise<StudioJob | { gpu: GpuConnectState }> {
    if ((!a.engine || a.engine==='auto') && this.preferred()) a = {...a,engine:'provider',providerId:this.preferred()!,automatic:true};
    const native = a.engine==='provider' && a.providerId ? grantFor(this.#app,a.providerId) : undefined;
    if (a.automatic && a.providerId && !native && this.preferred()===a.providerId) throw new ToolError('The selected provider is unavailable. Choose another in Settings.');
    if (a.native && !native) throw new ToolError('Enable Basalt for these image options.');
    const raw = String(a.prompt ?? '').trim().slice(0, native ? 4001 : 1500);
    if (native && raw.length>4000) throw new ToolError('Keep the image prompt under 4,001 characters.');
    const style = a.styleId ? this.store.style(Number(a.styleId)) : undefined;
    if (a.styleId && !style) throw new ToolError('That style is gone.');
    const character = a.characterId ? this.store.character(Number(a.characterId)) : undefined;
    if (a.characterId && !character) throw new ToolError('That character is gone.');
    const workflow = a.workflowId ? this.store.workflow(Number(a.workflowId)) : style?.workflowId ? this.store.workflow(style.workflowId) : undefined;
    if (a.workflowId && !workflow) throw new ToolError('That workflow is not in the library.');
    if (!raw && !character && !workflow) throw new ToolError('Say what the picture should show.');
    const project = a.projectId ? this.#app.planner?.projects().find((p) => p.id === Number(a.projectId) && !p.builtin) : undefined;
    if (a.projectId && !project) throw new ToolError('That project is not here.');
    const brand = project ? getBrand(this.#app, project) : undefined;
    const words = native && a.composed ? raw : [character ? characterWords(character) : '', raw, brand?.use.images ? brandPromptWords(brand) : ''].filter(Boolean).join(', ');
    const styled = styledPrompt(words, style);
    const ref = character?.method === 'reference' ? mainReference(character) : undefined;
    const why = mediaAskProblem(this.#app, `${raw} ${styled.prompt}`, { fromPicture: Boolean(ref) });
    if (why) throw new ToolError(why);
    const engine: StudioEngine = a.engine && a.engine !== 'auto' ? a.engine : 'comfyui';
    const count = Math.min(4, Math.max(1, Math.round(Number(a.count) || 1)));
    const size: SizeName = a.size && a.size in SIZES ? a.size : (this.prefs().size ?? 'square');
    const params = { kind: 'make', size, ...(style ? { styleId: style.id } : {}), ...(character ? { characterId: character.id } : {}), ...(project ? { projectId: project.id } : {}), ...(workflow ? { workflowId: workflow.id } : {}), ...(a.parent ? { parent: Number(a.parent) } : {}) };
    if (engine === 'openai') {
      if (character && character.method !== 'words') throw new ToolError('OpenAI images make pictures from words only; a character held by a reference picture or a LoRA needs the GPU host.');
      if (workflow || style?.lora) throw new ToolError('Workflows and LoRA styles run on the GPU host only; pick ComfyUI.');
      const key = this.#openaiKey();
      if (!key) throw new ToolError('No OpenAI key: add OpenAI in Settings → Models to make pictures with it.');
      const j = this.#newJob('make', 'openai', styled.prompt);
      void (async () => {
        try {
          for (let i = 0; i < count && !j.ctl.signal.aborted; i++) {
            const bytes = await openaiPhoto({ openaiKey: () => key, ...(this.#deps.openaiFetch ? { fetch: this.#deps.openaiFetch } : {}) }, styled.prompt, undefined, { signal: j.ctl.signal, size });
            j.phase = 'saving';
            j.libraryIds.push(this.#keep(bytes, { name: (raw || character?.name || 'picture').slice(0, 60), prompt: styled.prompt, engine: 'openai', model: 'gpt-image-1', params, ...(a.conversationId ? { conversationId: a.conversationId } : {}) }));
          }
          this.#end(j, j.ctl.signal.aborted ? new Error('cancelled') : undefined);
        } catch (err) {
          this.#end(j, err);
        }
      })();
      return this.job(j.id)!;
    }
    if (engine === 'grok') {
      if (character && character.method !== 'words') throw new ToolError('Grok Imagine makes pictures from words only; a character held by a reference picture or a LoRA needs ComfyUI.');
      if (workflow || style?.lora) throw new ToolError('Workflows and LoRA styles run on ComfyUI only.');
      const key = await this.#grokKey();
      if (!key) throw new ToolError('No Grok / xAI key: sign in to Grok or add an xAI API key in Settings → Models.');
      const j = this.#newJob('make', 'grok', styled.prompt);
      void (async () => {
        try {
          for (let i = 0; i < count && !j.ctl.signal.aborted; i++) {
            const bytes = await grokPhoto({ key: () => key, ...(this.#deps.openaiFetch ? { fetch: this.#deps.openaiFetch } : {}) }, styled.prompt, undefined, { signal: j.ctl.signal, size });
            j.phase = 'saving';
            j.libraryIds.push(this.#keep(bytes, { name: (raw || character?.name || 'picture').slice(0, 60), prompt: styled.prompt, engine: 'grok', model: 'grok-imagine-image', params, ...(a.conversationId ? { conversationId: a.conversationId } : {}) }));
          }
          this.#end(j, j.ctl.signal.aborted ? new Error('cancelled') : undefined);
        } catch (err) {
          this.#end(j, err);
        }
      })();
      return this.job(j.id)!;
    }
    if (native) {
      if (workflow || style?.lora || character?.method==='lora') throw new ToolError('Use a configured image model adapter instead of a workflow or ComfyUI LoRA.');
      if (character?.method==='reference' && !ref) throw new ToolError('Select a reference portrait for this character.');
      return this.#native(a,styled.prompt,ref,count,a.size ? size : native.size as SizeName);
    }
    if (engine === 'provider') {
      if (character && character.method!=='words' || workflow || style?.lora) throw new ToolError('This provider only supports words. Choose an authorized image reference model.');
      const prov = (a.providerId ? this.imageProviders().find((p) => p.id === a.providerId) : this.imageProviders().find((p) => p.hasKey));
      if (!prov) throw new ToolError('No image-capable provider is configured. Mark a provider as image-capable in Settings → Models & usage → GPU & Image Engines.');
      const key = this.#app.vault.get(vaultKeyFor(prov.id));
      const j = this.#newJob('make', 'provider', styled.prompt);
      void (async () => {
        try {
          for (let i = 0; i < count && !j.ctl.signal.aborted; i++) {
            const bytes = await providerPhoto({ baseUrl: prov.baseUrl, key, model: prov.imageModel, label: prov.label, ...(this.#deps.openaiFetch ? { fetch: this.#deps.openaiFetch } : {}) }, styled.prompt, { signal: j.ctl.signal, size });
            j.phase = 'saving';
            j.libraryIds.push(this.#keep(bytes, { name: (raw || character?.name || 'picture').slice(0, 60), prompt: styled.prompt, engine: 'provider', model: prov.imageModel || prov.label, params: { ...params, providerId: prov.id }, ...(a.conversationId ? { conversationId: a.conversationId } : {}) }));
          }
          this.#end(j, j.ctl.signal.aborted ? new Error('cancelled') : undefined);
        } catch (err) {
          this.#end(j, err);
        }
      })();
      return this.job(j.id)!;
    }
    if (engine === 'comfyui-cloud') {
      const cloudUrl = this.prefs().cloudComfyUrl;
      if (!cloudUrl) throw new ToolError('Cloud ComfyUI is not configured yet. Add your Cloud ComfyUI URL and API key in Settings → Models & usage → GPU & Image Engines.');
      if (this.#privateBlocks(cloudUrl)) throw new ToolError('"Nothing leaves this computer" is on, so Cloud ComfyUI cannot be used.');
      const seed = this.#seed(character?.seed ?? a.seed);
      const j = this.#newJob('make', 'comfyui-cloud', styled.prompt, { seed, ...(character ? { characterId: character.id } : {}) });
      const h = this.#host(cloudUrl, this.#cloudComfyKey());
      void (async () => {
        try {
          j.phase = 'sending';
          const info = await objectInfo(h, j.ctl.signal);
          let wf;
          let model: string;
          if (workflow) {
            wf = fillSaved(workflow, styled.prompt, seed);
            model = workflow.name;
          } else {
            const checkpoint = pickCheckpoint(info, style?.checkpoint || this.prefs().checkpoint);
            if (!checkpoint) throw new ToolError('No checkpoint model found on your Cloud ComfyUI endpoint.');
            const loras: LoraUse[] = [];
            if (style?.lora) loras.push({ name: style.lora, strength: style.loraStrength });
            if (character?.method === 'lora' && character.lora) loras.push({ name: character.lora, strength: character.loraStrength });
            const [width, height] = SIZES[size];
            wf = txt2img({ checkpoint, prompt: styled.prompt, ...(styled.negative ? { negative: styled.negative } : {}), width, height, seed, loras, batch: count, prefix: 'sara-studio/make' });
            model = checkpoint;
          }
          const c = checkWorkflow(info, wf);
          if (!c.ok) throw new ToolError(checkText(c));
          const pid = await queuePrompt(h, c.workflow, j.ctl.signal);
          j.phase = 'working';
          const files = await waitRun(h, pid, j.ctl.signal);
          j.phase = 'saving';
          const pics = files.filter((f) => /\.(png|jpe?g|webp)$/i.test(f.filename) && f.type === 'output').slice(0, count);
          if (!pics.length) throw new ToolError('Cloud ComfyUI finished but saved no picture.');
          for (const f of pics) {
            const bytes = await fetchPicture(h, [f], j.ctl.signal);
            j.libraryIds.push(this.#keep(bytes, { name: (raw || character?.name || workflow?.name || 'picture').slice(0, 60), prompt: styled.prompt, engine: 'comfyui-cloud', model, seed, params, ...(a.conversationId ? { conversationId: a.conversationId } : {}) }));
          }
          this.#end(j, j.ctl.signal.aborted ? new Error('cancelled') : undefined);
        } catch (err) {
          this.#end(j, err);
        }
      })();
      return this.job(j.id)!;
    }
    const ready = await this.#gate.ready('image');
    if (!ready.ok) return { gpu: ready.state };
    const seed = this.#seed(character?.seed ?? a.seed);
    const j = this.#newJob('make', 'comfyui', styled.prompt, { seed, ...(character ? { characterId: character.id } : {}) });
    const resume = { type: 'make', prompt: raw, ...(a.styleId ? { styleId: Number(a.styleId) } : {}), ...(a.characterId ? { characterId: Number(a.characterId) } : {}), ...(a.projectId ? { projectId: Number(a.projectId) } : {}), ...(a.workflowId ? { workflowId: Number(a.workflowId) } : {}), size, count };
    this.#gpuRun(j, { label: `Image studio: ${(raw || character?.name || workflow?.name || 'a picture').slice(0, 60)}`, payload: resume }, async (h, slot) => {
      const info = await objectInfo(h, slot.signal);
      let wf;
      let model: string;
      if (workflow) {
        wf = fillSaved(workflow, styled.prompt, seed);
        model = workflow.name;
      } else {
        const checkpoint = pickCheckpoint(info, style?.checkpoint || this.prefs().checkpoint);
        if (!checkpoint) throw new ToolError('No picture model (checkpoint) is installed in ComfyUI on the GPU host. Put one in its models/checkpoints folder.');
        const loras: LoraUse[] = [];
        if (style?.lora) loras.push({ name: style.lora, strength: style.loraStrength });
        if (character?.method === 'lora' && character.lora) loras.push({ name: character.lora, strength: character.loraStrength });
        let reference: { image: string; weight: number; preset: string } | undefined;
        if (ref) {
          const preset = pickPreset(info);
          if (!preset) throw new ToolError('Characters held by a reference picture need ComfyUI_IPAdapter_plus on the GPU host (install it with ComfyUI Manager), or hold this character with a LoRA or words instead.');
          reference = { image: await uploadPicture(h, this.#libBytes(ref), `ref-${ref}.png`, 'sara-studio', slot.signal), weight: character!.weight, preset };
        }
        const [width, height] = SIZES[size];
        wf = txt2img({ checkpoint, prompt: styled.prompt, ...(styled.negative ? { negative: styled.negative } : {}), width, height, seed, loras, ...(reference ? { reference } : {}), batch: count, prefix: 'sara-studio/make' });
        model = checkpoint;
      }
      const files = await this.#runChecked(h, slot, info, wf, j);
      j.phase = 'saving';
      const pics = files.filter((f) => /\.(png|jpe?g|webp)$/i.test(f.filename) && f.type === 'output').slice(0, count);
      if (!pics.length) throw new ToolError('ComfyUI finished but the workflow saved no picture: check it ends in Save Image.');
      for (const f of pics) {
        const bytes = await fetchPicture(h, [f], slot.signal);
        j.libraryIds.push(this.#keep(bytes, { name: (raw || character?.name || workflow?.name || 'picture').slice(0, 60), prompt: styled.prompt, engine: 'comfyui', model, seed, params, ...(a.conversationId ? { conversationId: a.conversationId } : {}) }));
      }
    });
    return this.job(j.id)!;
  }

  // ------------------------------------------------------------------ I3 the reference sheet

  /** Draws the character's reference sheet (front, side, back, faces) and keeps it with the character. */
  async sheet(characterId: number): Promise<StudioJob | { gpu: GpuConnectState }> {
    const c = this.store.character(Number(characterId));
    if (!c) throw new ToolError('That character is gone.');
    const prompt = sheetPrompt(c);
    const ref = c.method === 'reference' ? c.refs[0] : undefined;
    const why = mediaAskProblem(this.#app, prompt, { fromPicture: Boolean(ref) });
    if (why) throw new ToolError(why);
    const ready = await this.#gate.ready('image');
    if (!ready.ok) return { gpu: ready.state };
    const seed = this.#seed(c.seed ?? undefined);
    const j = this.#newJob('sheet', 'comfyui', prompt, { seed, characterId: c.id });
    this.#gpuRun(j, { label: `Character sheet: ${c.name}`.slice(0, 80), payload: { type: 'sheet', characterId: c.id } }, async (h, slot) => {
      const info = await objectInfo(h, slot.signal);
      const checkpoint = pickCheckpoint(info, this.prefs().checkpoint);
      if (!checkpoint) throw new ToolError('No picture model (checkpoint) is installed in ComfyUI on the GPU host. Put one in its models/checkpoints folder.');
      let reference: { image: string; weight: number; preset: string } | undefined;
      if (ref) {
        const preset = pickPreset(info);
        if (!preset) throw new ToolError('Characters held by a reference picture need ComfyUI_IPAdapter_plus on the GPU host (install it with ComfyUI Manager), or hold this character with a LoRA or words instead.');
        reference = { image: await uploadPicture(h, this.#libBytes(ref), `ref-${ref}.png`, 'sara-studio', slot.signal), weight: Math.min(c.weight, 0.7), preset };
      }
      const loras: LoraUse[] = c.method === 'lora' && c.lora ? [{ name: c.lora, strength: c.loraStrength }] : [];
      const [width, height] = SIZES.wide;
      const files = await this.#runChecked(h, slot, info, txt2img({ checkpoint, prompt, width, height, seed, loras, ...(reference ? { reference } : {}), prefix: 'sara-studio/sheet' }), j);
      j.phase = 'saving';
      const bytes = await fetchPicture(h, files, slot.signal);
      const id = this.#keep(bytes, { name: `${c.name} reference sheet`, prompt, engine: 'comfyui', model: checkpoint, seed, params: { kind: 'sheet', characterId: c.id } });
      j.libraryIds.push(id);
      const now = this.store.character(c.id);
      if (now) this.store.saveCharacter({ ...now, sheetId: id });
    });
    return this.job(j.id)!;
  }

  // ------------------------------------------------------------------ I2 checks

  /** Checks a library workflow against the GPU host (missing nodes and models), and keeps the result. */
  async checkSaved(id: number): Promise<WorkflowCheck | { gpu: GpuConnectState }> {
    const w = this.store.workflow(Number(id));
    if (!w) throw new ToolError('That workflow is not in the library.');
    const ready = await this.#gate.ready('image');
    if (!ready.ok) return { gpu: ready.state };
    if (this.#privateBlocks(ready.host.url)) throw new ToolError('"Nothing leaves this computer" is on and the GPU host is another computer.');
    const c = checkWorkflow(await objectInfo(this.#host(ready.host.url)), w.workflow);
    this.store.updateWorkflow(w.id, { lastCheck: { at: this.#app.now().toISOString(), ok: c.ok, missingNodes: c.missingNodes, missingModels: c.missingModels, problems: c.problems } });
    return c;
  }

  // ------------------------------------------------------------------ I4 training

  /** Starts a prepared training on the GPU host (kind "train" in the GPU queue). */
  async train(trainingId: number): Promise<StudioJob | { gpu: GpuConnectState }> {
    const t = this.store.training(Number(trainingId));
    if (!t) throw new ToolError('That training is gone.');
    if (t.status === 'queued' || t.status === 'running') throw new ToolError('It is already training.');
    if (t.status === 'done') throw new ToolError('This style is already trained.');
    if (!t.consent?.own || !t.consent?.others) throw new ToolError('Training needs your consent first.');
    const pictures = trainingPictures(this.#app, t);
    const ready = await this.#gate.ready('train');
    if (!ready.ok) return { gpu: ready.state };
    const j = this.#newJob('train', 'comfyui', `Train a style: ${t.name}`, { trainingId: t.id });
    this.store.setTraining(t.id, { status: 'queued', error: '', startedAt: null, endedAt: null });
    this.#gpuRun(j, { kind: 'train', label: `Train a style: ${t.name}`.slice(0, 80), payload: { type: 'train', trainingId: t.id } }, async (h, slot) => {
      this.store.setTraining(t.id, { status: 'running', startedAt: this.#app.now().toISOString(), gpuJob: slot.id, error: '', loraPlace: '' });
      const folder = `sara-train-${t.id}`;
      const info = await objectInfo(h, slot.signal);
      const checkpoint = pickCheckpoint(info, this.prefs().checkpoint);
      if (!checkpoint) throw new ToolError('No picture model (checkpoint) is installed in ComfyUI on the GPU host to train on.');
      const prefix = `loras/noetrel-${t.trigger}-${t.id}`;
      const params = { checkpoint, folder, trigger: t.trigger, steps: t.steps, rank: t.rank, learningRate: 0.0003, seed: this.#seed(), prefix };
      const own = t.workflowId ? this.store.workflow(t.workflowId) : undefined;
      const wf = own ? fillTrainWorkflow(own.workflow, params) : trainWorkflow(params);
      // The node names are checked against what this host's ComfyUI reports, before anything is sent: a
      // missing node is a plain "missing nodes" state with their names, not a failed training.
      const pre = checkWorkflow(info, wf);
      if (pre.missingNodes.length) {
        const msg = `ComfyUI on the GPU host is missing nodes this training needs: ${pre.missingNodes.join(', ')}. Update ComfyUI (its training nodes come with it) or install them with ComfyUI Manager, then press Start training. Nothing was sent.`;
        this.store.setTraining(t.id, { status: 'missing-nodes', error: msg, endedAt: this.#app.now().toISOString() });
        j.error = msg;
        return;
      }
      for (const p of pictures) await uploadPicture(h, p.bytes, `${t.trigger}-${p.id}.${p.ext}`, folder, slot.signal);
      // Again now the pictures are there (the folder list of LoadImageSetFromFolderNode changed).
      const files = await this.#runChecked(h, slot, await objectInfo(h, slot.signal), wf, j);
      // ComfyUI saves it under its output folder (its API cannot write models/loras). If the host lists
      // that folder as a loras folder (extra_model_paths.yaml) it is ready; otherwise the card says where it is.
      const listed = findLora(optionsOf(await objectInfo(h, slot.signal).catch(() => ({})), 'LoraLoader', 'lora_name'), prefix);
      const loraFile = listed ?? loraFileOf(files, prefix);
      this.store.setTraining(t.id, { status: 'done', loraFile, loraPlace: listed ? 'loras' : 'output', error: listed ? '' : loraPlaceNote(loraFile), endedAt: this.#app.now().toISOString() });
      this.store.saveStyle({ name: t.name, words: t.trigger, negative: '', lora: listed ?? (loraFile.split('/').pop() ?? loraFile), loraStrength: 0.8, workflowId: null, checkpoint, trainingId: t.id });
    }, (done) => {
      const cur = this.store.training(t.id);
      if (cur && cur.status !== 'done' && cur.status !== 'missing-nodes') this.store.setTraining(t.id, { status: done.status === 'cancelled' ? 'cancelled' : 'failed', error: done.error ?? '', endedAt: this.#app.now().toISOString() });
    });
    return this.job(j.id)!;
  }

  /** Looks again for a finished LoRA among the GPU host's loras (after he moved it there). */
  async checkLora(trainingId: number): Promise<Training | { gpu: GpuConnectState }> {
    const t = this.store.training(Number(trainingId));
    if (!t) throw new ToolError('That training is gone.');
    if (t.status !== 'done') throw new ToolError('That style is not trained yet.');
    const ready = await this.#gate.ready('train');
    if (!ready.ok) return { gpu: ready.state };
    if (this.#privateBlocks(ready.host.url)) throw new ToolError('"Nothing leaves this computer" is on and the GPU host is another computer.');
    const prefix = `loras/noetrel-${t.trigger}-${t.id}`;
    const listed = findLora(optionsOf(await objectInfo(this.#host(ready.host.url)), 'LoraLoader', 'lora_name'), prefix);
    if (!listed) return this.store.setTraining(t.id, { loraPlace: 'output', error: loraPlaceNote(t.loraFile) })!;
    for (const st of this.store.styles()) if (st.trainingId === t.id && st.lora !== listed) this.store.saveStyle({ ...st, lora: listed });
    return this.store.setTraining(t.id, { loraFile: listed, loraPlace: 'loras', error: '' })!;
  }

  /** Cancels a training (its job, waiting or running). */
  cancelTraining(trainingId: number): Training | undefined {
    for (const j of this.#jobs.values()) if (j.trainingId === Number(trainingId) && j.status === 'running') j.ctl.abort();
    return this.store.training(Number(trainingId));
  }

  // ------------------------------------------------------------------ I1 history

  async replay(id:number, vary=false) {
    const row = creationsFor(this.#app).byRef('other','library:'+id);
    if (!row?.params.native || !this.#app.library?.get(id)) throw new ToolError('The original image or its settings are unavailable.');
    return this.make({composed:true,prompt:row.prompt,engine:'provider',providerId:String(row.params.providerId),
      native:nativeInput(row.params.native), parent:id,...(!vary && row.seed!==null?{seed:Number(row.seed)}:{}),
      ...(row.params.projectId?{projectId:Number(row.params.projectId)}:{}),
      ...(row.conversationId?{conversationId:row.conversationId}:{})});
  }

  /** Every Library picture she made (studio, edits, her photos kept there), newest first. */
  history(o: { q?: string; limit?: number; offset?: number } = {}): { items: HistoryItem[]; total: number } {
    const { items, total } = creationsFor(this.#app).list({ kind: 'picture', ...(o.q ? { q: o.q } : {}), limit: Math.min(120, o.limit ?? 60), offset: o.offset ?? 0 });
    const lib = this.#app.library;
    const out: HistoryItem[] = [];
    for (const c of items) {
      if (!c.ref.startsWith('library:')) continue;
      const id = Number(c.ref.slice(8));
      if (!lib?.get(id)) continue;
      out.push({ ...(c.params.native?{native:c.params.native as NativeInput,providerId:String(c.params.providerId),operation:String(c.params.operation),width:Number(c.params.width),height:Number(c.params.height),...(c.conversationId?{conversationId:c.conversationId}:{})}:{}), libraryId: id, title: c.title, prompt: c.prompt, engine: c.engine, model: c.model, seed: c.seed, createdAt: c.createdAt, parent: Number((c.params as { parent?: unknown; sourceId?: unknown }).parent ?? (c.params as { sourceId?: unknown }).sourceId) || undefined });
    }
    return { items: out, total };
  }

  /** Run again after a restart (a GPU queue review row). */
  async resume(p: Record<string, unknown>): Promise<unknown> {
    if (p.type === 'make') return this.make({ prompt: String(p.prompt ?? ''), ...(p.styleId ? { styleId: Number(p.styleId) } : {}), ...(p.characterId ? { characterId: Number(p.characterId) } : {}), ...(p.projectId ? { projectId: Number(p.projectId) } : {}), ...(p.workflowId ? { workflowId: Number(p.workflowId) } : {}), ...(typeof p.size === 'string' ? { size: p.size as SizeName } : {}), ...(p.count ? { count: Number(p.count) } : {}) });
    if (p.type === 'sheet') return this.sheet(Number(p.characterId));
    if (p.type === 'train') {
      const t = this.store.training(Number(p.trainingId));
      if (t && (t.status === 'queued' || t.status === 'running')) this.store.setTraining(t.id, { status: 'failed', error: 'The server stopped while it was training.' });
      return this.train(Number(p.trainingId));
    }
    throw new ToolError('This job cannot be started again from here; ask for it again.');
  }

  /** The words she says about one ended job (her tools). */
  jobText(j: StudioJob): string {
    if (j.status === 'done') return j.kind === 'train' ? 'The style is trained.' : `${j.libraryIds.length > 1 ? `${j.libraryIds.length} pictures are` : 'The picture is'} ready in the Library (${j.libraryIds.map((x) => `#${x}`).join(', ')}) and in Image studio → History.`;
    if (j.status === 'cancelled') return j.error ?? 'Stopped; nothing was saved.';
    if (j.status === 'failed') throw new ToolError(j.error ?? 'It failed.');
    return 'It is still being made on the GPU host; it will be in Image studio → History and the Library when it is done (the jobs strip shows its progress).';
  }
}

export interface HistoryItem {
  native?: NativeInput;
  providerId?: string;
  operation?: string;
  width?: number;
  height?: number;
  conversationId?: string;
  libraryId: number;
  title: string;
  prompt: string;
  engine: string;
  model: string;
  seed: string | null;
  createdAt: string;
  /** The picture it came from (an edit's original, or "more like this"). */
  parent?: number;
}

export type { Character, Style };

const studios = new WeakMap<object, ImageStudio>();
/** The owner's studio (undefined for household members, kids and the demo). */
export function studioFor(app: AppContext, deps?: StudioDeps): ImageStudio | undefined {
  if (app.member || app.demo) return undefined;
  let s = studios.get(app.store.db);
  if (!s || deps) studios.set(app.store.db, (s = new ImageStudio(app, deps ?? {})));
  return s;
}
