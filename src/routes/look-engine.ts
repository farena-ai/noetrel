// C15: the Look page's engine picker and the checks in front of every engine (src/routes/her.ts calls
// these). The adult and minors checks stay where they were (before any engine is called); here:
//   - which engine makes her look's edits (PUT /api/look/engine), owner only, never on the demo;
//   - an uploaded-photo look asks once before it goes to an engine other than Grok Imagine;
//   - a whole set on a paid engine (OpenAI) is confirmed with its price first;
//   - ComfyUI's pre-flight on request (GET /api/look/engine/check), in plain words.
import { comfyBaseUrl } from '../alive-comfy.ts';
import type { AppContext } from '../chat.ts';
import { HttpError } from '../http.ts';
import { listComfyWorkflows } from '../image-engines.ts';
import { comfyLookCheck, readComfyLookOptions } from '../look-comfy.ts';
import { gpuGate } from '../gpu-queue.ts';
import { LOOK_ENGINES, type LookEngineId, NO_OPENAI_KEY } from '../look-engines.ts';
import type { LookBuilder } from '../look.ts';
import { photoSettings, type LookComfyLora, type LookComfySettings } from '../photos.ts';
import type { SettingsStore } from '../settings.ts';
import { mcpToolName } from '../tools/mcp.ts';

/** What the Look page shows about the engine (ids and numbers; the page has the words). */
export function lookEngineView(look: LookBuilder, settings?: SettingsStore) {
  const per = look.editUsd();
  const comfy = settings ? (photoSettings(settings).lookComfy ?? {}) : {};
  return {
    id: look.engineId(),
    ready: { grok: true, openai: false, comfyui: false, ...look.engineReady() },
    perPicture: per,
    wholeSet: Math.round(per * look.rebuildCount * 100) / 100,
    paid: look.paidEdits(),
    needsUploadOk: look.needsUploadOk(),
    comfy,
  };
}

/** Saves the engine picked for her look (Grok Imagine stays the default). */
export function setLookEngine(look: LookBuilder, settings: SettingsStore, raw: unknown): void {
  const id = raw as LookEngineId;
  if (!LOOK_ENGINES.includes(id)) throw new HttpError(400, 'Pick Grok Imagine, OpenAI images or ComfyUI on your PC.');
  if (id === 'openai' && look.engineReady().openai === false) throw new HttpError(400, NO_OPENAI_KEY);
  const cur = photoSettings(settings);
  settings.update({ photos: { ...cur, lookEngine: id } });
}

/** Validates and normalizes ComfyUI Look model, workflow, and LoRA preferences. */
export function cleanLookComfy(raw: unknown): LookComfySettings {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new HttpError(400, 'Invalid ComfyUI look settings.');
  const o = raw as Record<string, unknown>;
  const next: LookComfySettings = {};
  if (typeof o.checkpoint === 'string' && o.checkpoint.trim()) next.checkpoint = o.checkpoint.trim().slice(0, 300);
  if (typeof o.workflow === 'string' && o.workflow.trim()) {
    const wf = o.workflow.trim().slice(0, 200);
    if (!/\.json$/i.test(wf) || wf.includes('..')) throw new HttpError(400, 'Pick a saved ComfyUI workflow (.json) or leave it on Built-in.');
    next.workflow = wf;
  }
  if (Array.isArray(o.loras)) {
    const loras: LookComfyLora[] = [];
    for (const item of o.loras.slice(0, 3)) {
      if (!item || typeof item !== 'object') continue;
      const r = item as Record<string, unknown>;
      const name = typeof r.name === 'string' ? r.name.trim().slice(0, 300) : '';
      if (!name) continue;
      const strengthNum = Number(r.strength ?? 0.8);
      if (!Number.isFinite(strengthNum)) throw new HttpError(400, 'LoRA strength must be a number between -2 and 2.');
      loras.push({ name, strength: Math.max(-2, Math.min(2, Math.round(strengthNum * 100) / 100)) });
    }
    if (loras.length) next.loras = loras;
  }
  return next;
}

/** Saves per-companion ComfyUI Look checkpoint, workflow, and LoRAs. */
export function setLookComfy(settings: SettingsStore, raw: unknown): LookComfySettings {
  const next = cleanLookComfy(raw);
  const cur = photoSettings(settings);
  settings.update({ photos: { ...cur, lookComfy: next } });
  return next;
}

/** Is ComfyUI on his PC there, with the nodes and model the look workflow needs? T212: on a GPU host only. */
export async function checkLookComfy(settings: SettingsStore, fetch?: (url: string, init?: RequestInit) => Promise<Response>) {
  return comfyLookCheck({
    base: () => comfyBaseUrl(settings.get()),
    options: () => photoSettings(settings).lookComfy,
    defaultCheckpoint: () => (settings.get() as { media?: { checkpoint?: string } }).media?.checkpoint,
    ...(fetch ? { fetch } : {}),
    gpu: gpuGate(settings, fetch ? { fetch } : {}),
  });
}

/** Lists checkpoints, LoRAs, and saved workflows available on the connected ComfyUI server for the Look page. */
export async function lookComfyOptions(app: Pick<AppContext, 'settings' | 'tools'>, fetch?: (url: string, init?: RequestInit) => Promise<Response>) {
  const s = app.settings.get();
  const named = (s.mcpServers ?? []).find((m) => /comfy/i.test(`${m.name} ${(m as { args?: string[] }).args?.join(' ') ?? ''}`));
  const server = s.photos?.comfy?.server || named?.name || 'comfyui';
  const listWorkflows = app.tools.get(mcpToolName(server, 'get_workflow'))
    ? () => listComfyWorkflows({ tools: { get: (n) => app.tools.get(n), permission: (n) => app.tools.permission(n, app.settings.get().toolPermissions) } }, server)
    : undefined;
  const opts = await readComfyLookOptions({ base: () => comfyBaseUrl(s), ...(fetch ? { fetch } : {}), gpu: gpuGate(app.settings, fetch ? { fetch } : {}) }, listWorkflows);
  return { ...opts, selected: photoSettings(app.settings).lookComfy ?? {} };
}

/**
 * An uploaded-photo look asks once before it goes to an engine other than Grok Imagine. `consent: true`
 * in the body is the owner's OK (kept with the look); without it a 400 the page answers with a question.
 */
export function uploadOkGate(look: LookBuilder, body: Record<string, unknown>, now: Date): void {
  if (!look.needsUploadOk()) return;
  if (body.consent !== true) throw new HttpError(400, 'This look was made from an uploaded photo. Before it goes to {engine}, confirm the picture is AI-made, of you, or used with permission.', { params: { engine: engineName(look.engineId()) }, needsUploadOk: true });
  look.confirmUpload(now);
}

/** A whole set (or the missing pictures) on a paid engine is confirmed with its price first. */
export function costGate(look: LookBuilder, body: Record<string, unknown>, pictures: number): void {
  if (!look.paidEdits() || pictures <= 0 || body.confirm === true) return;
  const usd = look.editUsd() * pictures;
  throw new HttpError(400, 'This makes {n} pictures with {engine}, about {usd}. Confirm first.', { params: { n: String(pictures), engine: engineName(look.engineId()), usd: `$${usd.toFixed(2)}` }, needsCost: true });
}

function engineName(id: LookEngineId): string {
  return id === 'openai' ? 'OpenAI images' : id === 'comfyui' ? 'ComfyUI on your PC' : 'Grok Imagine';
}
