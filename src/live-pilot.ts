// Noetrel 9.1.0 — Live Pilot ("Skydive"-class, model-agnostic Computer Use coordinator).
//
// Works with ANY model (local Qwen/Gemma/Ollama/GB10, Claude, Gemini, OpenAI, xAI, OpenRouter —
// vision or text-only):
// - Dual modes: 'guide' (click-through visual overlays/arrows/badges, zero mouse takeover) vs
//   'execute' (live cursor/target reticles, compound batch actions, local change waits).
// - Speed profiles: 'careful' | 'default' | 'fast' | 'turbo'.
// - Real-time mid-task steering (voice barge-in or typed redirect) injected directly into the
//   active tool loop between steps without killing or restarting the task.
// - Spatial Set-of-Mark + accessibility grounding formatter so text-only models pilot accurately.
import type { DesktopItem } from './hands-desktop.ts';
import { maskDesktopText } from './hands-desktop.ts';

export type PilotMode = 'guide' | 'execute';
export type PilotSpeed = 'careful' | 'default' | 'fast' | 'turbo';
export type PilotAnnotationKind = 'box' | 'arrow' | 'spotlight' | 'badge' | 'reticle' | 'callout';

export interface PilotAnnotation {
  kind: PilotAnnotationKind;
  x: number;
  y: number;
  w?: number;
  h?: number;
  toX?: number;
  toY?: number;
  label?: string;
  step?: number;
  color?: string;
  ttlMs?: number;
}

export interface PilotSpeedProfile {
  id: PilotSpeed;
  label: string;
  stepDelayMs: number;
  maxBatchSteps: number;
  waitPollMs: number;
  autoReticle: boolean;
}

export const PILOT_SPEEDS: readonly PilotSpeed[] = ['careful', 'default', 'fast', 'turbo'] as const;
export const PILOT_MODES: readonly PilotMode[] = ['guide', 'execute'] as const;

export const PILOT_SPEED_PROFILES: Record<PilotSpeed, PilotSpeedProfile> = {
  careful: { id: 'careful', label: 'Careful', stepDelayMs: 360, maxBatchSteps: 4, waitPollMs: 300, autoReticle: true },
  default: { id: 'default', label: 'Default', stepDelayMs: 140, maxBatchSteps: 8, waitPollMs: 180, autoReticle: true },
  fast: { id: 'fast', label: 'Fast', stepDelayMs: 55, maxBatchSteps: 12, waitPollMs: 110, autoReticle: true },
  turbo: { id: 'turbo', label: 'Turbo', stepDelayMs: 15, maxBatchSteps: 16, waitPollMs: 70, autoReticle: false },
};

export interface PilotSteerEntry {
  id: string;
  at: string;
  source: 'voice' | 'text';
  text: string;
  immediate?: 'stop' | 'guide' | 'execute' | PilotSpeed;
}

export interface PilotStepEntry {
  at: string;
  mode: PilotMode;
  what: string;
  detail?: string;
}

export interface PilotSession {
  conversationId: string;
  mode: PilotMode;
  speed: PilotSpeed;
  deviceId: string;
  annotations: PilotAnnotation[];
  annotationsUntil: number;
  pendingSteers: PilotSteerEntry[];
  recentSteers: PilotSteerEntry[];
  steps: PilotStepEntry[];
  updatedAt: number;
}

const VALID_KINDS = new Set<PilotAnnotationKind>(['box', 'arrow', 'spotlight', 'badge', 'reticle', 'callout']);
const COLOR_RE = /^#[0-9a-fA-F]{6}$/;

export function cleanAnnotations(raw: unknown, maxCount = 12): PilotAnnotation[] {
  if (!Array.isArray(raw)) return [];
  const out: PilotAnnotation[] = [];
  for (const item of raw.slice(0, maxCount)) {
    if (!item || typeof item !== 'object') continue;
    const o = item as Record<string, unknown>;
    const kind = VALID_KINDS.has(o.kind as PilotAnnotationKind) ? (o.kind as PilotAnnotationKind) : 'box';
    const x = Math.round(Number(o.x));
    const y = Math.round(Number(o.y));
    if (!Number.isFinite(x) || !Number.isFinite(y)) continue;
    const ann: PilotAnnotation = { kind, x: Math.max(0, Math.min(16_000, x)), y: Math.max(0, Math.min(16_000, y)) };
    if (o.w !== undefined && Number.isFinite(Number(o.w))) ann.w = Math.max(4, Math.min(8000, Math.round(Number(o.w))));
    if (o.h !== undefined && Number.isFinite(Number(o.h))) ann.h = Math.max(4, Math.min(8000, Math.round(Number(o.h))));
    if (o.toX !== undefined && Number.isFinite(Number(o.toX))) ann.toX = Math.max(0, Math.min(16_000, Math.round(Number(o.toX))));
    if (o.toY !== undefined && Number.isFinite(Number(o.toY))) ann.toY = Math.max(0, Math.min(16_000, Math.round(Number(o.toY))));
    if (typeof o.label === 'string' && o.label.trim()) {
      ann.label = maskDesktopText(o.label.replace(/[\u0000-\u001f\u007f]+/g, ' ').trim()).slice(0, 140);
    }
    if (o.step !== undefined && Number.isFinite(Number(o.step))) {
      ann.step = Math.max(1, Math.min(99, Math.round(Number(o.step))));
    }
    if (typeof o.color === 'string' && COLOR_RE.test(o.color.trim())) {
      ann.color = o.color.trim();
    }
    if (o.ttlMs !== undefined && Number.isFinite(Number(o.ttlMs))) {
      ann.ttlMs = Math.max(1000, Math.min(60_000, Math.round(Number(o.ttlMs))));
    }
    out.push(ann);
  }
  return out;
}

/** Detect quick verbal/text commands inside a live mid-task steer. */
export function detectImmediateSteer(text: string): PilotSteerEntry['immediate'] {
  const t = text.trim().toLowerCase();
  if (/^(?:stop|cancel|abort|halt|freeze|stop that|hold everything)\b/.test(t)) return 'stop';
  if (/\b(?:guide(?:\s+me)?\s+mode|just\s+show\s+me|don'?t\s+click|hands\s+off|point\s+only)\b/.test(t)) return 'guide';
  if (/\b(?:execute\s+mode|do\s+it\s+for\s+me|take\s+over|go\s+ahead\s+and\s+click)\b/.test(t)) return 'execute';
  if (/\b(?:turbo\s+speed|max\s+speed|fastest)\b/.test(t)) return 'turbo';
  if (/\b(?:go\s+faster|speed\s+up|fast\s+mode)\b/.test(t)) return 'fast';
  if (/\b(?:slow\s+down|be\s+careful|careful\s+mode)\b/.test(t)) return 'careful';
  return undefined;
}

const INTERACTIVE_ROLES = new Set(['button', 'edit', 'combobox', 'link', 'menuitem', 'tab', 'checkbox', 'radio', 'slider', 'listitem', 'treeitem', 'spinner', 'document', 'row']);

/**
 * 9.2.0 Multi-strategy target resolver so ANY model (vision or text-only, local or cloud) can aim by
 * ref ("e5"), visible text ("Export PDF"), role + text, placeholder hint, or automation id with fuzzy fallback.
 */
export function resolveDesktopTarget(
  items: readonly DesktopItem[],
  query: { ref?: string; target?: string; role?: string },
): { item: DesktopItem; matchKind: 'ref' | 'exact' | 'substring' | 'fuzzy'; score: number } | undefined {
  const ref = typeof query.ref === 'string' ? query.ref.trim() : '';
  if (ref) {
    const hit = items.find((i) => i.ref === ref);
    if (hit) return { item: hit, matchKind: 'ref', score: 100 };
  }
  const rawTarget = typeof query.target === 'string' ? query.target.trim() : '';
  if (!rawTarget) return undefined;
  const want = rawTarget.toLowerCase().replace(/\s+/g, ' ');
  const wantRole = typeof query.role === 'string' ? query.role.trim().toLowerCase() : '';
  const wantTokens = want.split(/[^a-z0-9]+/i).filter((t) => t.length >= 2);

  let best: { item: DesktopItem; matchKind: 'exact' | 'substring' | 'fuzzy'; score: number } | undefined;
  for (const it of items) {
    if (it.secret) continue;
    const name = (it.name ?? '').toLowerCase().replace(/\s+/g, ' ').trim();
    const hint = (it.hint ?? '').toLowerCase().trim();
    const aid = (it.aid ?? '').toLowerCase().trim();
    const role = (it.role ?? '').toLowerCase();
    if (!name && !hint && !aid) continue;

    let score = 0;
    let matchKind: 'exact' | 'substring' | 'fuzzy' = 'fuzzy';
    if (name === want || hint === want || aid === want) {
      score = 100;
      matchKind = 'exact';
    } else if (name.includes(want) || hint.includes(want) || aid.includes(want)) {
      const lenDelta = Math.abs((name || hint || aid).length - want.length);
      score = 82 - Math.min(20, lenDelta * 0.4);
      matchKind = 'substring';
    } else if (want.includes(name) && name.length >= 3) {
      score = 72;
      matchKind = 'substring';
    } else if (wantTokens.length) {
      const hay = `${name} ${hint} ${aid}`;
      const matched = wantTokens.filter((tk) => hay.includes(tk)).length;
      if (matched > 0) {
        score = Math.round((matched / wantTokens.length) * 65);
        matchKind = 'fuzzy';
      }
    }
    if (score < 42) continue;
    if (wantRole && role === wantRole) score += 12;
    else if (wantRole && role !== wantRole) score -= 8;
    if (INTERACTIVE_ROLES.has(role)) score += 6;
    if (it.focused) score += 4;
    if (it.disabled) score -= 25;
    if (!best || score > best.score) best = { item: it, matchKind, score };
  }
  return best;
}

/** Compact spatial map for text-only or fast local models so ANY model can aim accurately. */
export function formatSpatialGrounding(items: readonly DesktopItem[], screen?: { w: number; h: number }): string {
  if (!items.length) return '';
  const dims = screen ? ` (${screen.w}x${screen.h})` : '';
  // Prioritize focused & interactive controls first while keeping original order inside each tier.
  const prioritized = [
    ...items.filter((it) => it.focused),
    ...items.filter((it) => !it.focused && INTERACTIVE_ROLES.has(it.role.toLowerCase())),
    ...items.filter((it) => !it.focused && !INTERACTIVE_ROLES.has(it.role.toLowerCase())),
  ].slice(0, 140);
  const lines = prioritized.map((it) => {
    const cx = it.box ? Math.round(it.box[0] + it.box[2] / 2) : undefined;
    const cy = it.box ? Math.round(it.box[1] + it.box[3] / 2) : undefined;
    const box = it.box ? ` @(${it.box[0]},${it.box[1]} ${it.box[2]}x${it.box[3]}) ctr(${cx},${cy})` : '';
    const label = it.name ? ` "${it.name.slice(0, 64)}"` : '';
    const hint = it.hint && it.hint !== it.name ? ` (hint: "${it.hint.slice(0, 40)}")` : '';
    const val = it.secret ? ' [secret]' : it.value ? ` = "${it.value.slice(0, 44)}"` : '';
    const flags = `${it.focused ? ' *focused' : ''}${it.disabled ? ' *disabled' : ''}`;
    return `  ${it.ref} [${it.role}]${label}${hint}${val}${box}${flags}`;
  });
  return `Spatial element map${dims} (${items.length} controls, showing ${prioritized.length}; usable by any model for pc_guide_point / pc_click / pc_type / pc_pilot_batch by ref OR target text):\n${lines.join('\n')}`;
}

export class LivePilotHub {
  readonly #sessions = new Map<string, PilotSession>();
  #seq = 0;

  get(conversationId: string): PilotSession {
    let s = this.#sessions.get(conversationId);
    if (!s) {
      s = {
        conversationId,
        mode: 'execute',
        speed: 'default',
        deviceId: '',
        annotations: [],
        annotationsUntil: 0,
        pendingSteers: [],
        recentSteers: [],
        steps: [],
        updatedAt: Date.now(),
      };
      this.#sessions.set(conversationId, s);
    }
    if (s.annotationsUntil > 0 && Date.now() > s.annotationsUntil) {
      s.annotations = [];
      s.annotationsUntil = 0;
    }
    return s;
  }

  has(conversationId: string): boolean {
    return this.#sessions.has(conversationId);
  }

  configure(conversationId: string, patch: { mode?: PilotMode; speed?: PilotSpeed; deviceId?: string }): PilotSession {
    const s = this.get(conversationId);
    if (patch.mode && PILOT_MODES.includes(patch.mode)) s.mode = patch.mode;
    if (patch.speed && PILOT_SPEEDS.includes(patch.speed)) s.speed = patch.speed;
    if (typeof patch.deviceId === 'string') s.deviceId = patch.deviceId;
    s.updatedAt = Date.now();
    return s;
  }

  setAnnotations(conversationId: string, annotations: PilotAnnotation[], ttlMs = 12_000, deviceId?: string): PilotSession {
    const s = this.get(conversationId);
    s.annotations = annotations;
    s.annotationsUntil = annotations.length ? Date.now() + Math.max(1000, Math.min(60_000, ttlMs)) : 0;
    if (deviceId) s.deviceId = deviceId;
    s.updatedAt = Date.now();
    return s;
  }

  clearAnnotations(conversationId: string): PilotSession {
    const s = this.get(conversationId);
    s.annotations = [];
    s.annotationsUntil = 0;
    s.updatedAt = Date.now();
    return s;
  }

  recordStep(conversationId: string, what: string, detail?: string): void {
    const s = this.get(conversationId);
    s.steps.push({ at: new Date().toISOString(), mode: s.mode, what: what.slice(0, 140), ...(detail ? { detail: detail.slice(0, 180) } : {}) });
    if (s.steps.length > 40) s.steps.splice(0, s.steps.length - 40);
    s.updatedAt = Date.now();
  }

  pushSteer(conversationId: string, text: string, source: 'voice' | 'text' = 'text'): PilotSteerEntry {
    const clean = text.replace(/[\u0000-\u001f\u007f]+/g, ' ').trim().slice(0, 600);
    const s = this.get(conversationId);
    const immediate = detectImmediateSteer(clean);
    if (immediate === 'guide' || immediate === 'execute') s.mode = immediate;
    else if (immediate === 'careful' || immediate === 'fast' || immediate === 'turbo') s.speed = immediate;
    const entry: PilotSteerEntry = {
      id: `st_${++this.#seq}`,
      at: new Date().toISOString(),
      source,
      text: clean,
      ...(immediate ? { immediate } : {}),
    };
    s.pendingSteers.push(entry);
    s.recentSteers.push(entry);
    if (s.recentSteers.length > 15) s.recentSteers.splice(0, s.recentSteers.length - 15);
    s.updatedAt = Date.now();
    return entry;
  }

  /** Drain queued live steers for injection into the active chat tool loop. */
  consumeSteers(conversationId: string): PilotSteerEntry[] {
    const s = this.#sessions.get(conversationId);
    if (!s || !s.pendingSteers.length) return [];
    const out = s.pendingSteers.splice(0, s.pendingSteers.length);
    s.updatedAt = Date.now();
    return out;
  }

  view(conversationId: string) {
    const s = this.get(conversationId);
    const profile = PILOT_SPEED_PROFILES[s.speed];
    return {
      conversationId: s.conversationId,
      mode: s.mode,
      speed: s.speed,
      profile,
      deviceId: s.deviceId || null,
      annotations: s.annotations,
      annotationsActive: s.annotations.length > 0,
      pendingSteerCount: s.pendingSteers.length,
      recentSteers: s.recentSteers.slice(-8),
      steps: s.steps.slice(-20),
      updatedAt: s.updatedAt,
    };
  }

  /** Concise prompt guidance injected when a computer is connected or Live Pilot is configured. */
  promptNote(conversationId: string, opts?: { allowAll?: boolean }): string {
    const s = this.#sessions.get(conversationId);
    if (!s) return '';
    const prof = PILOT_SPEED_PROFILES[s.speed];
    const trustNote = opts?.allowAll ? ' Always Allow Everything is ON: act decisively without asking redundant permission questions.' : '';
    const bridge = ' Full Talk-Through Capabilities: (1) Documents — create Word/PDF/Excel/PowerPoint/HTML with make_document or doc_from_template, then deliver & open right on their PC via pc_deliver_file(docId, open:true) or edit live in Word/Docs; (2) Coding — use workspace tools + pc_files (reads code) + pc_write_file + pc_run + live IDE/browser piloting (Ctrl+Shift+P, F5, F12, etc.); (3) Images & Media — create via image_make / ComfyUI / MCP, then pc_deliver_file(libraryId, open:true) to open directly on their desktop for live edits; (4) Smart Grounding — aim by ref OR visible text (target:"Button Name") in pc_click/pc_type/pc_keys/pc_guide_point/pc_pilot_batch.';
    if (s.mode === 'guide') {
      return `[Live Pilot — GUIDE ME MODE (${prof.label} speed): The owner wants visual guidance WITHOUT mouse/keyboard takeover. Use pc_look to inspect their screen/elements and pc_guide_point to draw click-through highlight boxes, arrows, numbered step badges, or callouts directly on their desktop (by ref OR target text). Do NOT click, type, or take over their cursor unless they explicitly ask you to switch to Execute mode or do it for them.${bridge}]`;
    }
    return `[Live Pilot — EXECUTE MODE (${prof.label} speed, max ${prof.maxBatchSteps} batched steps): Combine multi-step desktop sequences with pc_pilot_batch (returns fresh verified elements automatically!), aim by ref OR target text, wait locally with pc_wait, manage windows with pc_window_manage, read/write masked clipboard with pc_clipboard, write/deliver files directly onto their computer with pc_write_file / pc_deliver_file, and highlight targets with pc_guide_point.${trustNote}${bridge} Keep progress updates crisp (1 short sentence) and adapt immediately to any mid-task voice/text steer.]`;
  }
}

export const livePilotHub = new LivePilotHub();
