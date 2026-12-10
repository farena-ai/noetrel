import { resolveSpace } from './spaces.ts';

export interface NlSettingApp {
  settings: {
    get(): Record<string, any>;
    update(patch: Record<string, any>): void;
  };
  workspaces?: {
    list(): Array<{ name: string }>;
  };
}

export interface NlSettingResult {
  ok: boolean;
  applied: string[];
  space?: string;
  sandbox?: boolean;
  autoUpdate?: boolean;
  updateBackup?: boolean;
  nextAsk?: 'on' | 'off';
  discordAlwaysRespond?: boolean;
  summary: string;
}

function clauseFor(text: string, re: RegExp): string {
  const parts = text.split(/\s+(?:and|but|then)\s+|[,;]+/i);
  return parts.find((p) => re.test(p)) ?? text;
}

function wantsOff(text: string): boolean {
  return /\b(off|disable|disabled|stop|mute|hide|false|no)\b/i.test(text);
}

function wantsOn(text: string): boolean {
  return /\b(on|enable|enabled|start|show|true|yes|turn on)\b/i.test(text);
}

/**
 * 5.0.0: Deterministic natural-language settings parser & applier for the
 * Quick Controls "Configure by asking" bar. Only modifies explicit, safe
 * user preferences and returns a structured summary of every applied change.
 */
export function applyNaturalLanguageSetting(
  app: NlSettingApp,
  rawPrompt: string,
  activeWorkspace?: string,
): NlSettingResult {
  const text = String(rawPrompt || '').trim();
  if (!text) {
    return { ok: false, applied: [], summary: 'Tell me which setting you want to change.' };
  }

  const lower = text.toLowerCase();
  const applied: string[] = [];
  const result: NlSettingResult = { ok: false, applied, summary: '' };
  const s = app.settings.get() as Record<string, any>;
  const patch: Record<string, any> = {};

  // 1. Switch Space
  if (/\b(deep\s*code|personal|homelab|creative|studio)\b/i.test(lower) && /\b(space|mode|switch|theme|use|go to)\b/i.test(lower)) {
    const id = /personal/i.test(lower)
      ? 'personal'
      : /homelab/i.test(lower)
        ? 'homelab'
        : /creative|studio/i.test(lower)
          ? 'studio'
          : 'deep-code';
    const sp = resolveSpace(id);
    patch.activeSpace = sp.id;
    result.space = sp.id;
    applied.push(`Space: ${sp.name}`);
  }

  // 2. Container Sandbox
  if (/\bsandbox\b/i.test(lower)) {
    const cl = clauseFor(lower, /\bsandbox\b/i);
    const enable = wantsOff(cl) ? false : wantsOn(cl) ? true : true;
    const wsName = activeWorkspace || app.workspaces?.list()[0]?.name || 'default';
    patch.workspaceSandbox = { ...(s.workspaceSandbox || {}), [wsName]: enable };
    result.sandbox = enable;
    applied.push(`Container Sandbox (${wsName}): ${enable ? 'ON' : 'OFF'}`);
  }

  // 3. Opt-in Auto-Update
  if (/\bauto[\s-]?update\b/i.test(lower)) {
    const cl = clauseFor(lower, /\bauto[\s-]?update\b/i);
    const enable = wantsOff(cl) ? false : true;
    patch.autoUpdate = { ...(s.autoUpdate || {}), enabled: enable };
    result.autoUpdate = enable;
    applied.push(`Auto-update: ${enable ? 'ON' : 'OFF'}`);
  }

  // 4. Pre-Update Backup
  if (/\b(pre[\s-]?update\s*)?backup\b/i.test(lower) && !/\bprune\b/i.test(lower)) {
    const cl = clauseFor(lower, /\b(pre[\s-]?update\s*)?backup\b/i);
    const enable = wantsOff(cl) ? false : true;
    patch.updateBackup = enable;
    result.updateBackup = enable;
    applied.push(`Pre-update backup: ${enable ? 'ON' : 'OFF'}`);
  }

  // 5. Predictive Next-Ask
  if (/\b(next[\s-]?ask|predictive)\b/i.test(lower)) {
    const cl = clauseFor(lower, /\b(next[\s-]?ask|predictive)\b/i);
    const mode: 'on' | 'off' = wantsOff(cl) ? 'off' : 'on';
    patch.nextAsk = { ...(s.nextAsk || {}), mode };
    result.nextAsk = mode;
    applied.push(`Predictive response: ${mode.toUpperCase()}`);
  }

  // 6. Discord Always Respond
  if (/\bdiscord\b/i.test(lower) && /\b(always\s*respond|natural|personality)\b/i.test(lower)) {
    const cl = clauseFor(lower, /\bdiscord\b/i);
    const enable = wantsOff(cl) ? false : true;
    const prevDc = (s.discord || {}) as Record<string, any>;
    const servers = (prevDc.servers || {}) as Record<string, any>;
    const updatedServers: Record<string, any> = {};
    for (const [gid, cfg] of Object.entries(servers)) {
      updatedServers[gid] = { ...(cfg as Record<string, any>), alwaysRespond: enable };
    }
    patch.discord = { ...prevDc, alwaysRespond: enable, servers: updatedServers };
    result.discordAlwaysRespond = enable;
    applied.push(`Discord Always Respond: ${enable ? 'ON' : 'OFF'}`);
  }

  if (Object.keys(patch).length > 0) {
    app.settings.update(patch);
  }

  if (applied.length === 0) {
    return {
      ok: false,
      applied: [],
      summary: 'Try asking to toggle Sandbox, Discord Always Respond, Auto-update, Pre-update backup, Predictive response, or switch Space.',
    };
  }

  result.ok = true;
  result.summary = `Updated: ${applied.join(' · ')}`;
  return result;
}
