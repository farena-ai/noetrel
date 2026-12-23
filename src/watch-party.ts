/**
 * 7.18.0 Pillar 5: Live Visual Co-Presence — Multi-Companion Watch Party & Delta Frame Watcher.
 *
 * Lets 1–3 companions continuously watch a shared browser tab, movie, YouTube video, game,
 * or coding window alongside the owner without burning tokens on static frames:
 * - Fast perceptual byte-sample fingerprint skips unchanged frames (0 tokens!).
 * - Cooldown gating per session keeps cost tiny (default 20s between spontaneous reactions).
 * - Multi-companion coordination: Companion 1 reacts first; Companion 2 sees what Companion 1
 *   just said and can tease, agree, or `(pass)` quietly so it feels like a real couch watch party.
 * - Strictly honors Private Local mode (never sends frames to cloud providers when enabled) and
 *   runs hard minor-safety checks on titles/notes.
 */
import { createHash } from 'node:crypto';
import { resolveChain } from './chat.ts';
import type { Companion, CompanionManager } from './companions.ts';
import { privateLocalOn } from './net-guard.ts';
import { detectMinorSexualContent, MINOR_BLOCK_REPLY } from './safety.ts';
import { backgroundConversation } from './store.ts';
import type { ImageData } from './providers/types.ts';

export interface WatchFrameInput {
  sessionId: string;
  title?: string;
  note?: string;
  memberIds: string[];
  imageBase64: string;
  mime?: string;
  force?: boolean;
  minIntervalMs?: number;
}

export interface WatchPartyReaction {
  companionId: string;
  name: string;
  text: string;
  passed: boolean;
  model?: string;
}

export interface WatchPartySessionState {
  sessionId: string;
  title: string;
  memberIds: string[];
  lastFingerprint: number[];
  lastReactAt: number;
  framesSeen: number;
  reactionsSent: number;
  recentReactions: Array<{ name: string; text: string; at: string }>;
}

const MAX_SESSIONS = 16;
const MAX_IMAGE_BYTES = 4 * 1024 * 1024;
const ALLOWED_MIMES = new Set(['image/jpeg', 'image/png', 'image/webp']);

/**
 * Compute a lightweight 64-bin byte-energy signature across an image buffer so static or near-static
 * screens are detected in <1ms with zero external dependencies and zero LLM tokens.
 */
export function frameFingerprint(bytes: Buffer): number[] {
  const bins = 64;
  if (!bytes.length) return new Array<number>(bins).fill(0);
  // Skip file header (first ~128 bytes) where metadata can vary while pixels stay identical.
  const start = Math.min(128, Math.floor(bytes.length / 8));
  const span = Math.max(1, bytes.length - start);
  const out = new Array<number>(bins).fill(0);
  for (let i = 0; i < bins; i++) {
    const pos = start + Math.floor((i * span) / bins);
    let acc = 0;
    const sample = Math.min(32, bytes.length - pos);
    for (let j = 0; j < sample; j++) acc += bytes[pos + j]!;
    out[i] = Math.round(acc / Math.max(1, sample));
  }
  return out;
}

/** Normalized delta ratio 0..1 between two frame fingerprints (0 = identical, 1 = completely different). */
export function frameDeltaRatio(a: number[], b: number[]): number {
  if (!a.length || a.length !== b.length) return 1;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff += Math.abs(a[i]! - b[i]!);
  return Math.round((diff / (a.length * 255)) * 1000) / 1000;
}

export type VisionReactor = (companion: Companion, image: ImageData, systemPrompt: string, userPrompt: string) => Promise<{ text: string; model?: string }>;

export class WatchPartyHub {
  readonly #sessions = new Map<string, WatchPartySessionState>();

  status(): Array<{
    sessionId: string;
    title: string;
    memberIds: string[];
    framesSeen: number;
    reactionsSent: number;
    lastReactAt: string | null;
    recentReactions: Array<{ name: string; text: string; at: string }>;
  }> {
    return [...this.#sessions.values()].map((s) => ({
      sessionId: s.sessionId,
      title: s.title,
      memberIds: s.memberIds,
      framesSeen: s.framesSeen,
      reactionsSent: s.reactionsSent,
      lastReactAt: s.lastReactAt > 0 ? new Date(s.lastReactAt).toISOString() : null,
      recentReactions: s.recentReactions.slice(-8),
    }));
  }

  clearSession(sessionId: string): boolean {
    return this.#sessions.delete(sessionId);
  }

  async processFrame(
    cm: CompanionManager,
    input: WatchFrameInput,
    opts: { nowMs?: number; react?: VisionReactor; deltaThreshold?: number } = {},
  ): Promise<{
    changed: boolean;
    delta: number;
    cooldownBlocked: boolean;
    reactions: WatchPartyReaction[];
  }> {
    const nowMs = opts.nowMs ?? cm.main.app.now().getTime();
    const sessionId = (input.sessionId || 'default').replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 48) || 'default';
    const title = (input.title ?? 'Shared screen').replace(/\s+/g, ' ').trim().slice(0, 120);
    const note = (input.note ?? '').replace(/\s+/g, ' ').trim().slice(0, 240);
    if (detectMinorSexualContent(`${title} ${note}`, { owner: true })) {
      throw new Error(MINOR_BLOCK_REPLY);
    }

    const mime = ALLOWED_MIMES.has(String(input.mime ?? '').toLowerCase()) ? String(input.mime).toLowerCase() : 'image/jpeg';
    const cleanB64 = String(input.imageBase64 ?? '').replace(/^data:image\/[a-z+.-]+;base64,/i, '').trim();
    const bytes = Buffer.from(cleanB64, 'base64');
    if (!bytes.length || bytes.length > MAX_IMAGE_BYTES) {
      throw new Error('Frame image is empty or exceeds the 4 MB limit.');
    }

    const companions = [...new Set(input.memberIds)]
      .map((id) => cm.get(id))
      .filter((c): c is Companion => Boolean(c))
      .slice(0, 3);
    if (!companions.length) throw new Error('Pick at least 1 companion for Watch Party.');

    let sess = this.#sessions.get(sessionId);
    if (!sess) {
      if (this.#sessions.size >= MAX_SESSIONS) {
        const oldest = this.#sessions.keys().next().value;
        if (oldest) this.#sessions.delete(oldest);
      }
      sess = {
        sessionId,
        title,
        memberIds: companions.map((c) => c.id),
        lastFingerprint: [],
        lastReactAt: 0,
        framesSeen: 0,
        reactionsSent: 0,
        recentReactions: [],
      };
      this.#sessions.set(sessionId, sess);
    }
    sess.title = title;
    sess.memberIds = companions.map((c) => c.id);
    sess.framesSeen++;

    const fp = frameFingerprint(bytes);
    const delta = sess.lastFingerprint.length ? frameDeltaRatio(sess.lastFingerprint, fp) : 1;
    const threshold = opts.deltaThreshold ?? 0.045;
    const minIntervalMs = Math.max(5_000, Math.min(180_000, input.minIntervalMs ?? 20_000));
    const changed = Boolean(input.force) || delta >= threshold;
    const cooldownBlocked = !input.force && sess.lastReactAt > 0 && (nowMs - sess.lastReactAt) < minIntervalMs;

    if (!changed || cooldownBlocked) {
      return { changed, delta, cooldownBlocked, reactions: [] };
    }

    sess.lastFingerprint = fp;
    sess.lastReactAt = nowMs;

    const image: ImageData = { data: bytes.toString('base64'), mime };
    const reactor = opts.react ?? defaultVisionReactor;
    const reactions: WatchPartyReaction[] = [];
    const priorSpoken: Array<{ name: string; text: string }> = [];

    for (const comp of companions) {
      const peerNote = priorSpoken.length
        ? `Other companions watching with you just said: ${priorSpoken.map((p) => `${p.name}: "${p.text}"`).join(' | ')}. Build on them or tease naturally — don't repeat them.`
        : `You are watching live beside ${cm.main.app.settings.get().ownerName?.trim() || 'the owner'}.`;
      const sysPrompt = [
        `You are ${comp.app.persona.name}. ${comp.app.persona.summary.slice(0, 220)}`,
        `You are in a live Watch Party / Screen Co-Presence session watching "${title}".`,
        peerNote,
        `Give ONE crisp, natural, human reaction (1–2 short sentences max) about what just changed on screen — like a friend sitting on the couch or over your shoulder.`,
        `If nothing noteworthy is happening or you have nothing to add, reply with exactly (pass).`,
      ].join('\n');
      const userPrompt = note
        ? `Current frame from "${title}". Owner note: ${note}`
        : `Current frame from "${title}". React briefly if something catches your eye, or reply (pass).`;

      try {
        const res = await reactor(comp, image, sysPrompt, userPrompt);
        const text = (res.text ?? '').replace(/\s+/g, ' ').trim().slice(0, 320);
        const passed = !text || /^\(pass\)$/i.test(text);
        reactions.push({ companionId: comp.id, name: comp.app.persona.name, text: passed ? '' : text, passed, model: res.model });
        if (!passed) {
          priorSpoken.push({ name: comp.app.persona.name, text });
          sess.reactionsSent++;
          sess.recentReactions.push({ name: comp.app.persona.name, text, at: new Date(nowMs).toISOString() });
          if (sess.recentReactions.length > 20) sess.recentReactions.splice(0, sess.recentReactions.length - 20);
        }
      } catch (err) {
        reactions.push({
          companionId: comp.id,
          name: comp.app.persona.name,
          text: `(Vision unavailable: ${err instanceof Error ? err.message : String(err)})`,
          passed: true,
        });
      }
    }

    return { changed: true, delta, cooldownBlocked: false, reactions };
  }
}

async function defaultVisionReactor(
  comp: Companion,
  image: ImageData,
  systemPrompt: string,
  userPrompt: string,
): Promise<{ text: string; model?: string }> {
  const app = comp.app;
  const s = app.settings.get();
  const hasVisionRoute = Boolean(s.routes?.vision && s.providers.some((p) => p.id === s.routes!.vision!.providerId));
  const chain = resolveChain(app, backgroundConversation(app.store, 'Watch Party'), hasVisionRoute ? 'vision' : 'turn');
  const candidate = chain.find((c) => !privateLocalOn() || c.provider.config.local === true);
  if (!candidate) {
    throw new Error(privateLocalOn() ? 'Private Local mode is on and no local vision model is configured.' : 'No vision-capable model is configured.');
  }
  let text = '';
  for await (const ev of candidate.provider.stream({
    model: candidate.model,
    messages: [
      { role: 'system', content: systemPrompt },
      { role: 'user', content: userPrompt, images: [image] },
    ],
    maxTokens: 160,
  })) {
    if (ev.type === 'text') text += ev.text;
  }
  return { text, model: `${candidate.provider.config.label}/${candidate.model}` };
}

/** Shared server-wide Watch Party hub. */
export const watchPartyHub = new WatchPartyHub();

/** Utility hash for deterministic tests. */
export function frameDigest(bytes: Buffer): string {
  return createHash('sha256').update(bytes).digest('hex').slice(0, 16);
}
