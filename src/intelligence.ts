import type { AppContext } from './chat.ts';

export function cleanIntelligence(value: unknown) {
  const o = value && typeof value === 'object' ? (value as Record<string, unknown>) : {};
  const pick = <T extends string>(key: string, values: readonly T[]): T => values.find((v) => v === o[key]) ?? values[0];
  const channels = Array.isArray(o.channels) ? o.channels : typeof o.channels === 'string' ? o.channels.split(/[\s,]+/) : [];
  return {
    channels: [...new Set(channels.filter((s): s is string => typeof s === 'string' && /^\d{1,22}$/.test(s)))].slice(0, 50),
    awareness: pick('awareness', ['off', 'context', 'media'] as const),
    participation: pick('participation', ['normal', 'selective', 'direct'] as const),
    depth: pick('depth', ['balanced', 'quick', 'deep'] as const),
    recall: pick('recall', ['balanced', 'strict', 'rich'] as const),
    cacheMinutes: typeof o.cacheMinutes === 'number' && Number.isFinite(o.cacheMinutes) ? Math.max(0, Math.min(60, Math.round(o.cacheMinutes))) : 15,
    delay: o.delay === 800 || o.delay === 2000 ? o.delay : 0,
    social: o.social !== false,
    routing: o.routing !== false,
    ocr: o.ocr !== false,
  };
}
export type Intelligence = ReturnType<typeof cleanIntelligence>;
export function intelligence(app: Pick<AppContext, 'settings'>): Intelligence {
  return cleanIntelligence(app.settings?.get()?.intelligence);
}
export const watching = (cfg: Intelligence, channel: string) => cfg.awareness !== 'off' && cfg.channels.includes(channel);
type Analysis = { name: string; status: 'ready' | 'partial' | 'failed' | 'skipped'; detail: string; at: number };
const logs = new WeakMap<object, Analysis[]>();
export function recordAnalysis(app: object, name: string, status: Analysis['status'], detail = '') {
  const at = Date.now();
  const row = { name: name.slice(0, 30), status, detail: detail.slice(0, 90), at };
  logs.set(app, [row, ...analysisLog(app)].slice(0, 50));
}
export function analysisLog(app: object) {
  return (logs.get(app) ?? []).filter((x) => Date.now() - x.at < 3600000);
}
