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
  careful: { id: 'careful', label: 'Careful', stepDelayMs: 420, maxBatchSteps: 3, waitPollMs: 350, autoReticle: true },
  default: { id: 'default', label: 'Default', stepDelayMs: 180, maxBatchSteps: 5, waitPollMs: 220, autoReticle: true },
  fast: { id: 'fast', label: 'Fast', stepDelayMs: 75, maxBatchSteps: 8, waitPollMs: 140, autoReticle: true },
  turbo: { id: 'turbo', label: 'Turbo', stepDelayMs: 25, maxBatchSteps: 8, waitPollMs: 90, autoReticle: false },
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

/** Compact spatial map for text-only or fast local models so ANY model can aim accurately. */
export function formatSpatialGrounding(items: readonly DesktopItem[], screen?: { w: number; h: number }): string {
  if (!items.length) return '';
  const dims = screen ? ` (${screen.w}x${screen.h})` : '';
  const lines = items.slice(0, 80).map((it) => {
    const box = it.box ? ` @(${it.box[0]},${it.box[1]} ${it.box[2]}x${it.box[3]})` : '';
    const label = it.name ? ` "${it.name.slice(0, 60)}"` : '';
    const val = it.secret ? ' [secret]' : it.value ? ` = "${it.value.slice(0, 40)}"` : '';
    const flags = `${it.focused ? ' *focused' : ''}${it.disabled ? ' *disabled' : ''}`;
    return `  ${it.ref} [${it.role}]${label}${val}${box}${flags}`;
  });
  return `Spatial element map${dims} (${items.length} controls, usable by any model for pc_guide_point / pc_click / pc_pilot_batch):\n${lines.join('\n')}`;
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
  promptNote(conversationId: string): string {
    const s = this.#sessions.get(conversationId);
    if (!s) return '';
    const prof = PILOT_SPEED_PROFILES[s.speed];
    if (s.mode === 'guide') {
      return `[Live Pilot — GUIDE ME MODE (${prof.label} speed): The owner wants visual guidance WITHOUT mouse/keyboard takeover. Use pc_look to inspect their screen/elements and pc_guide_point to draw click-through highlight boxes, arrows, numbered step badges, or callouts directly on their desktop. Do NOT click, type, or take over their cursor unless they explicitly ask you to switch to Execute mode or do it for them.]`;
    }
    return `[Live Pilot — EXECUTE MODE (${prof.label} speed, max ${prof.maxBatchSteps} batched steps): You can combine multi-step desktop sequences with pc_pilot_batch, wait locally for UI changes with pc_wait, manage windows with pc_window_manage, read/write masked clipboard with pc_clipboard, and highlight targets with pc_guide_point. Keep spoken/text progress updates crisp (1 short sentence) and adapt immediately to any mid-task voice/text steer.]`;
  }
}

export const livePilotHub = new LivePilotHub();
