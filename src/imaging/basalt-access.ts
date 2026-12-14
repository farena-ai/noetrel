import { createHash } from 'node:crypto';
import { vaultKeyFor, type AppContext } from '../chat.ts';
import { ToolError } from '../tools/types.ts';
import { privateLocalOn, isLoopbackHost } from '../net-guard.ts';
import type { ProviderConfig } from '../providers/types.ts';
import { discoverBasaltInfo, type BasaltModel } from './basalt.ts';

export interface BasaltGrant {
  id: string;
  binding: string;
  enabled: boolean;
  automatic: boolean;
  photos: boolean;
  loopbackOnly: boolean;
  generation: string;
  edit: string;
  reference: string;
  priority: number;
  size: string;
}
const slot = (id: string) => 'studio:basalt:' + id;
export function revokeBasalt(app: AppContext, id: string) {
  const grant = grantFor(app, id);
  if (!grant) return;
  // The same ID may be created again. Preserve only the routing block, never consent or a destination.
  app.vault.set(
    slot(id),
    JSON.stringify({
      id,
      binding: '',
      enabled: false,
      automatic: grant.automatic,
      photos: false,
      loopbackOnly: false,
      priority: grant.priority,
      generation: '',
      edit: '',
      reference: '',
      size: 'square',
    }),
  );
}
function owner(app: AppContext) {
  if (app.member || app.demo || app.offRecord) throw new ToolError('Only the owner can use this image connection.');
}
function binding(p: ProviderConfig) {
  return createHash('sha256')
    .update(JSON.stringify([p.id, p.baseUrl, p.kind, p.local]))
    .digest('hex');
}
export function grantFor(app: AppContext, id: string): BasaltGrant | undefined {
  owner(app);
  const saved = app.vault.get(slot(id));
  if (!saved) return;
  const p = app.settings.get().providers.find((x) => x.id === id);
  const g = JSON.parse(saved) as BasaltGrant;
  if (!p || binding(p) !== g.binding) return { ...g, enabled: false };
  return g;
}
export function preferredBasalt(app: AppContext, pref?: string) {
  if (app.member || app.demo || app.offRecord) return;
  if (pref?.startsWith('provider:')) {
    const id = pref.slice(9);
    if (!app.settings.get().providers.some((p) => p.id === id)) return id;
    return grantFor(app, id) ? id : undefined;
  }
  if (pref && pref !== 'auto') return;
  return app.settings
    .get()
    .providers.map((p) => grantFor(app, p.id))
    .filter((g): g is BasaltGrant => !!g?.automatic)
    .sort((a, b) => b.priority - a.priority)[0]?.id;
}
function connection(app: AppContext, id: string, loopbackOnly: boolean) {
  owner(app);
  const config = app.settings.get().providers.find((p) => p.id === id);
  if (!config || config.kind !== 'openai-compatible' || !config.local) throw new ToolError('Choose an existing local compatible provider.');
  if ((privateLocalOn() || loopbackOnly) && !isLoopbackHost(new URL(config.baseUrl).hostname))
    throw new ToolError('This privacy setting allows only Basalt on the Noetrel server itself.');
  const key = app.vault.get(vaultKeyFor(id));
  if (!key) throw new ToolError('Save the Basalt API key in Providers and plans first.');
  return { config, key };
}
export function authorizedBasalt(app: AppContext, id: string, photos: boolean, automatic = false) {
  const g = grantFor(app, id);
  if (!g?.enabled) throw new ToolError('This Basalt connection is disabled. Enable it in Image Engines or choose another engine.');
  if (photos && !g.photos) throw new ToolError('Photo processing is off for this connection. Allow photos in Image Engines first.');
  if (automatic && !g.automatic) throw new ToolError('Automatic image requests are off. Enable them or use Image Studio.');
  return { ...connection(app, id, g.loopbackOnly), grant: g };
}
export async function inspectBasalt(app: AppContext, id: string, x?: Record<string, unknown>) {
  const previous = grantFor(app, id);
  if (x?.enabled === false) {
    if (previous) app.vault.set(slot(id), JSON.stringify({ ...previous, enabled: false, photos: false, loopbackOnly: previous.loopbackOnly }));
    return { disabled: true };
  }
  const { config, key } = connection(app, id, x ? x.loopbackOnly === true : previous?.loopbackOnly === true);
  const info = await discoverBasaltInfo(config, key);
  if (!x) return info;
  if (x.enabled !== true) throw new ToolError('Confirm access to enable this provider.');
  const select = (value: unknown, ok: (m: BasaltModel) => boolean) => {
    if (!value) return '';
    if (typeof value !== 'string' || !info.models.some((m) => m.id === value && ok(m)))
      throw new ToolError('Refresh and choose a compatible image model.');
    return value;
  };
  const grant: BasaltGrant = {
    id,
    binding: binding(config),
    enabled: true,
    automatic: x.automatic === true,
    loopbackOnly: x.loopbackOnly === true,
    photos: x.photos === true,
    generation: select(x.generation, () => true),
    edit: select(x.edit, (m) => m.edit),
    reference: select(x.reference, (m) => m.references),
    priority: Number.isInteger(x.priority) ? Math.max(0, Math.min(100, Number(x.priority))) : 50,
    size: ['square', 'portrait', 'landscape', 'wide'].includes(String(x.size)) ? String(x.size) : 'square',
  };
  const current = connection(app, id, grant.loopbackOnly);
  if (binding(current.config) !== grant.binding || current.key !== key || JSON.stringify(previous) !== JSON.stringify(grantFor(app, id)))
    throw new ToolError('Connection changed. Test it again.');
  app.vault.set(slot(id), JSON.stringify(grant));
  return info;
}
export interface NativeInput {
  sourceId?: number;
  referenceIds?: number[];
  maskId?: number;
  model?: string;
  dimensions?: string;
  negativePrompt?: string;
  expand?: boolean;
  cfg?: number;
  steps?: number;
  sampler?: string;
  strength?: number;
  upscale?: number;
  loras?: Record<string, number>;
}
export function nativeInput(data: unknown): NativeInput {
  if (!data || typeof data !== 'object' || Array.isArray(data)) throw new ToolError('Invalid image options.');
  const x = data as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  const validId = (a: unknown) => Number.isSafeInteger(a) && Number(a) > 0;
  for (const [key, value] of Object.entries(x)) {
    if (value === undefined) continue;
    const ok =
      key === 'sourceId' || key === 'maskId'
        ? validId(value)
        : key === 'referenceIds'
          ? Array.isArray(value) && value.length <= 2 && value.every(validId)
          : key === 'expand'
            ? typeof value === 'boolean'
            : ['cfg', 'steps', 'strength', 'upscale'].includes(key)
              ? Number.isFinite(value)
              : ['model', 'dimensions', 'negativePrompt', 'sampler'].includes(key)
                ? typeof value === 'string' && value.length <= (key === 'negativePrompt' ? 2000 : 160)
                : key === 'loras' &&
                  !!value &&
                  typeof value === 'object' &&
                  !Array.isArray(value) &&
                  Object.keys(value).length <= 3 &&
                  Object.entries(value).every(([k, v]) => k.length <= 120 && Number.isFinite(v));
    if (!ok) throw new ToolError('Invalid image options. Check the model, settings and selected images.');
    out[key] = value;
  }
  if (((out.maskId || out.expand) && !out.sourceId) || (out.maskId && out.expand))
    throw new ToolError('Use a source photo with either a mask or canvas expansion.');
  return out;
}
