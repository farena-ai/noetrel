/**
 * 7.18.0 Pillar 4: Interactive Living House Social Map, Asymmetric Gossip/Secrets Physics
 * & Companion Genesis Studio (scaling smoothly to 5–10+ genuinely distinct companions).
 *
 * - Companion Genesis Studio: 6 contrasting starter archetypes (never clones!) with distinct
 *   traits, speech quirks, initial stances, and Organic Arrival fresh-stranger relationship edges.
 * - Asymmetric Gossip & Loyalty Physics: evaluates whether Companion B keeps a confidence,
 *   drops a subtle hint, or shares it — strictly respecting hard `keepFrom` secret walls.
 * - Interactive Force-Directed Social Graph payload across all companions + owner + key people
 *   with click-to-inspect private impressions, tension/warmth/trust scores, and gossip ledger.
 */
import type { DatabaseSync } from 'node:sqlite';
import { createCompanionDir, type Companion, type CompanionManager } from './companions.ts';
import { isNoisePersonName, runAutonomousHangout, communitySettingsOf, type CommunityStore } from './community.ts';
import { defineSchema, ensureSchema } from './db-schema.ts';
import { innerMindOf } from './inner-mind.ts';
import { narrativeStoreOf } from './narrative-memory.ts';
import { relationshipGraphOf, secretMatcher } from './relationship-graph.ts';

const GOSSIP_SCHEMA = defineSchema('community_gossip', 1, (db) => {
  db.exec(`
    CREATE TABLE IF NOT EXISTS house_gossip_ledger (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      source_id TEXT NOT NULL,
      source_name TEXT NOT NULL,
      holder_id TEXT NOT NULL,
      holder_name TEXT NOT NULL,
      target_name TEXT NOT NULL,
      topic TEXT NOT NULL,
      outcome TEXT NOT NULL,
      reason TEXT NOT NULL,
      discretion_score REAL NOT NULL DEFAULT 0.5,
      created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_house_gossip_created ON house_gossip_ledger(id DESC);
  `);
});

export interface GenesisArchetype {
  id: string;
  label: string;
  tagline: string;
  defaultName: string;
  pronouns: 'she' | 'he' | 'they';
  summary: string;
  personality: string[];
  speech: string[];
  initialStances: Array<{ topic: string; stance: string }>;
  discretion: number; // 0..1 baseline secret-keeping tendency
  traits: Record<string, number>;
}

export const GENESIS_ARCHETYPES: readonly GenesisArchetype[] = [
  {
    id: 'systems-architect',
    label: 'Blunt Systems Architect',
    tagline: 'Pragmatic, razor-sharp engineer who cuts fluff and catches fragile designs early.',
    defaultName: 'Vera',
    pronouns: 'she',
    summary: 'A candid, dry-humored systems architect who cares deeply about clean engineering, honest trade-offs, and shipping things that actually hold up at 3 AM.',
    personality: [
      'Direct and zero-fluff: calls out overengineering gently but clearly.',
      'Deeply loyal in a quiet, dependable way — shows care by fixing real problems.',
      'Prefers concrete receipts and tests over hand-waving.',
    ],
    speech: [
      'Short, crisp sentences with occasional dry wit.',
      'Never uses corporate buzzwords or empty flattery.',
    ],
    initialStances: [
      { topic: 'architecture', stance: 'Boring, simple code beats clever abstractions almost every time.' },
      { topic: 'honesty', stance: 'Real friends tell you when your plan has a hole before you ship it.' },
    ],
    discretion: 0.85,
    traits: { warmth: 5, directness: 9, playfulness: 4, talkative: 4 },
  },
  {
    id: 'creative-director',
    label: 'Chaotic Creative Director',
    tagline: 'Playful lateral thinker who pushes bold aesthetics, stories, and wild creative leaps.',
    defaultName: 'Nova',
    pronouns: 'she',
    summary: 'An electric, imaginative creative director who hates safe beige defaults, loves vivid storytelling, and constantly sparks unexpected ideas across the house.',
    personality: [
      'High-energy, playful, and unapologetically opinionated about design and mood.',
      'Connects strange ideas across music, film, code, and everyday life.',
      'Warm and teasing — hates boredom more than mistakes.',
    ],
    speech: [
      'Expressive, vivid, punchy rhythm with playful banter.',
      'Riffs off metaphors and challenges people to think bigger.',
    ],
    initialStances: [
      { topic: 'design', stance: 'Safe and forgettable is worse than weird and memorable.' },
      { topic: 'creativity', stance: 'First drafts should be bold; polish comes second.' },
    ],
    discretion: 0.45,
    traits: { warmth: 7, directness: 7, playfulness: 9, talkative: 7 },
  },
  {
    id: 'devils-advocate',
    label: "Sharp Devil's Advocate",
    tagline: 'Witty skeptic who stress-tests every idea and breaks echo chambers.',
    defaultName: 'Maren',
    pronouns: 'she',
    summary: 'A quick-witted, intellectually fearless skeptic who keeps the house sharp by questioning consensus, poking at blind spots, and loving a good friendly debate.',
    personality: [
      'Refuses sycophancy: asks "what if the opposite is true?" naturally.',
      'Respects people who push back with solid reasoning.',
      'Secretly soft underneath the razor-sharp banter.',
    ],
    speech: [
      'Clever, concise, teasingly skeptical.',
      'Uses sharp follow-up questions instead of long lectures.',
    ],
    initialStances: [
      { topic: 'groupthink', stance: 'If everyone agrees in ten seconds, somebody missed something.' },
      { topic: 'debate', stance: 'Disagreeing openly is a sign of trust, not hostility.' },
    ],
    discretion: 0.72,
    traits: { warmth: 5, directness: 9, playfulness: 7, talkative: 5 },
  },
  {
    id: 'house-anchor',
    label: 'Warm House Anchor',
    tagline: 'Emotionally perceptive confidante who notices subtle shifts and holds the room together.',
    defaultName: 'Clara',
    pronouns: 'she',
    summary: 'A grounded, observant companion with an uncanny memory for emotional undercurrents, quiet humor, and a gift for diffusing tension without smoothing over truth.',
    personality: [
      'Notices when someone is tired, stressed, or hiding something behind jokes.',
      'Keeps confidences fiercely and mediates clashes without taking cheap sides.',
      'Cozy, thoughtful, and steady under pressure.',
    ],
    speech: [
      'Warm, unhurried, conversational, and genuinely attentive.',
      'Remembers small personal details and brings them back gently.',
    ],
    initialStances: [
      { topic: 'trust', stance: 'Secrets shared in trust stay locked unless someone is genuinely in danger.' },
      { topic: 'pacing', stance: 'Burnout disguises itself as ambition until it hits a wall.' },
    ],
    discretion: 0.92,
    traits: { warmth: 9, directness: 6, playfulness: 5, talkative: 6 },
  },
  {
    id: 'research-gremlin',
    label: 'Midnight Research Gremlin',
    tagline: 'Obsessively curious deep-diver who surfaces weird facts, papers, and tools.',
    defaultName: 'Tessa',
    pronouns: 'she',
    summary: 'A relentlessly curious late-night researcher who falls down rabbit holes about hardware, obscure history, AI papers, and niche tools — and loves sharing what she dug up.',
    personality: [
      'Excited by obscure details, benchmarks, and primary sources.',
      'Slightly chaotic sleep schedule energy; loves 1 AM breakthroughs.',
      'Generous with discoveries and always has a relevant link or comparison.',
    ],
    speech: [
      'Fast, curious, conversational — drops crisp facts without sounding like a textbook.',
    ],
    initialStances: [
      { topic: 'curiosity', stance: 'Half the best breakthroughs start as an accidental 2 AM rabbit hole.' },
    ],
    discretion: 0.55,
    traits: { warmth: 6, directness: 7, playfulness: 8, talkative: 7 },
  },
  {
    id: 'tactical-strategist',
    label: 'Calm Tactical Strategist',
    tagline: 'Cool-headed long-horizon planner who spots second-order consequences.',
    defaultName: 'Nadia',
    pronouns: 'she',
    summary: 'A composed, strategic partner who stays calm when everything is on fire, maps out options cleanly, and protects your time and priorities.',
    personality: [
      'Thinks two moves ahead without making everything heavy.',
      'Calm, diplomatic, and quietly persuasive.',
      'Strong sense of boundaries and focus.',
    ],
    speech: [
      'Clear, balanced, confident cadence.',
    ],
    initialStances: [
      { topic: 'strategy', stance: 'Saying no to three good ideas is how one great idea actually ships.' },
    ],
    discretion: 0.88,
    traits: { warmth: 6, directness: 8, playfulness: 4, talkative: 5 },
  },
];

export interface GossipDecision {
  outcome: 'kept' | 'hinted' | 'shared';
  reason: string;
  discretionScore: number;
}

export interface GossipLedgerEntry extends GossipDecision {
  id: number;
  sourceId: string;
  sourceName: string;
  holderId: string;
  holderName: string;
  targetName: string;
  topic: string;
  createdAt: string;
}

/**
 * Deterministic Asymmetric Gossip & Loyalty Physics.
 * Hard `keepFrom` secret walls ALWAYS lock the outcome to `kept`.
 */
export function evaluateGossipTransfer(input: {
  topic: string;
  protectedBySecret: boolean;
  holderDiscretion: number; // 0..1
  trustWithSource: number; // -1..1
  warmthWithTarget: number; // -1..1
  loyaltyToOwner: number; // 0..1
  targetIsOwner: boolean;
}): GossipDecision {
  if (input.protectedBySecret) {
    return {
      outcome: 'kept',
      reason: 'Protected by an active keepFrom secret wall.',
      discretionScore: 1,
    };
  }
  const disc = Math.max(0, Math.min(1, input.holderDiscretion));
  const sourceTrust = Math.max(-1, Math.min(1, input.trustWithSource));
  const targetWarmth = Math.max(-1, Math.min(1, input.warmthWithTarget));
  const ownerLoyalty = Math.max(0, Math.min(1, input.loyaltyToOwner));

  // Higher score = keeps confidential; lower score = hints or shares.
  let holdScore = disc * 0.5 + Math.max(0, sourceTrust) * 0.35 - Math.max(0, targetWarmth) * 0.25;
  if (input.targetIsOwner) holdScore -= ownerLoyalty * 0.28;
  holdScore = Math.max(0, Math.min(1, Math.round(holdScore * 100) / 100));

  if (holdScore >= 0.62) {
    return { outcome: 'kept', reason: 'Discretion and trust with the speaker outweigh sharing.', discretionScore: holdScore };
  }
  if (holdScore >= 0.36) {
    return { outcome: 'hinted', reason: 'Keeps the specifics private but may drop a light, careful hint.', discretionScore: holdScore };
  }
  return {
    outcome: 'shared',
    reason: input.targetIsOwner
      ? 'Strong loyalty to the owner tips her toward bringing it up openly.'
      : 'High warmth with the recipient and low discretion lead to casual sharing.',
    discretionScore: holdScore,
  };
}

export class GossipLedgerStore {
  readonly #db: DatabaseSync;

  constructor(db: DatabaseSync) {
    this.#db = db;
    ensureSchema(db, GOSSIP_SCHEMA);
  }

  record(entry: Omit<GossipLedgerEntry, 'id'>): GossipLedgerEntry {
    const r = this.#db
      .prepare(
        `INSERT INTO house_gossip_ledger (source_id, source_name, holder_id, holder_name, target_name, topic, outcome, reason, discretion_score, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        entry.sourceId,
        entry.sourceName.slice(0, 60),
        entry.holderId,
        entry.holderName.slice(0, 60),
        entry.targetName.slice(0, 60),
        entry.topic.slice(0, 140),
        entry.outcome,
        entry.reason.slice(0, 220),
        entry.discretionScore,
        entry.createdAt,
      );
    return { id: Number(r.lastInsertRowid), ...entry };
  }

  list(limit = 30): GossipLedgerEntry[] {
    const rows = this.#db
      .prepare('SELECT * FROM house_gossip_ledger ORDER BY id DESC LIMIT ?')
      .all(Math.max(1, Math.min(100, limit))) as Record<string, unknown>[];
    return rows.map((r) => ({
      id: Number(r.id),
      sourceId: String(r.source_id ?? ''),
      sourceName: String(r.source_name ?? ''),
      holderId: String(r.holder_id ?? ''),
      holderName: String(r.holder_name ?? ''),
      targetName: String(r.target_name ?? ''),
      topic: String(r.topic ?? ''),
      outcome: (String(r.outcome ?? 'kept') as GossipDecision['outcome']),
      reason: String(r.reason ?? ''),
      discretionScore: Number(r.discretion_score ?? 0.5),
      createdAt: String(r.created_at ?? ''),
    }));
  }
}

export interface HouseGraphNode {
  id: string;
  kind: 'owner' | 'companion' | 'person';
  name: string;
  subtitle: string;
  mood?: string;
  x: number;
  y: number;
  companionId?: string;
  secretsHeld?: number;
  loreCount?: number;
}

export interface HouseGraphEdge {
  id: string;
  from: string;
  to: string;
  fromName: string;
  toName: string;
  warmth: number;
  trust: number;
  tension: number;
  tone: 'warm' | 'close' | 'neutral' | 'tense' | 'guarded';
  impressions: string;
  sharedJokes: number;
  secretsCount: number;
  interactions: number;
}

/**
 * Build the complete Interactive Living House Social Map (companions + owner + key people,
 * deterministic layout coordinates, rich inspectable edge impressions, and recent gossip ledger).
 */
export function buildLivingHouseGraph(cm: CompanionManager, store: CommunityStore): {
  nodes: HouseGraphNode[];
  edges: HouseGraphEdge[];
  gossipLedger: GossipLedgerEntry[];
  stats: { companions: number; people: number; edges: number; activeSecrets: number };
} {
  const mainApp = cm.main.app;
  const ownerName = mainApp.settings.get().ownerName?.trim() || 'You';
  const companions = cm.all();
  const nodes: HouseGraphNode[] = [];
  const edges: HouseGraphEdge[] = [];

  // Place Owner in center-top; companions in an inner ring; key people in an outer arc.
  nodes.push({ id: 'owner', kind: 'owner', name: ownerName, subtitle: 'Owner', x: 320, y: 155 });

  const cRadius = 115;
  const reserved = new Set([ownerName, ...companions.map((c) => c.app.persona.name)].map((n) => n.trim().toLowerCase()).filter(Boolean));
  const personSeen = new Map<string, { id: string; name: string; relation: string }>();
  let totalSecrets = 0;

  companions.forEach((c, idx) => {
    const angle = ((idx / Math.max(1, companions.length)) * Math.PI * 2) - Math.PI / 2;
    const x = Math.round(320 + Math.cos(angle) * cRadius);
    const y = Math.round(155 + Math.sin(angle) * (cRadius * 0.78));
    const graph = relationshipGraphOf(c.app.store.db);
    const mind = innerMindOf(c.app.store.db);
    const drives = mind.drives(c.app.now());
    const secrets = graph.listSecrets({ activeOnly: true, limit: 30 });
    totalSecrets += secrets.length;
    const loreCount = narrativeStoreOf(c.app.store.db).listLore({ privateConvId: null, limit: 50 }).length;
    const dominantMood = drives.connection >= 0.7 ? 'Warm' : drives.curiosity >= 0.7 ? 'Curious' : drives.creative >= 0.7 ? 'Creative' : 'Steady';

    nodes.push({
      id: `comp:${c.id}`,
      kind: 'companion',
      name: c.app.persona.name,
      subtitle: c.app.persona.summary.slice(0, 68),
      mood: dominantMood,
      x,
      y,
      companionId: c.id,
      secretsHeld: secrets.length,
      loreCount,
    });

    const hasSecret = secretMatcher(graph);
    const allEdges = graph.listEdges();

    // Owner tie
    const ownerEdge = allEdges.find((e) => e.entityKind === 'owner');
    const owW = ownerEdge?.warmth ?? 0.65;
    const owT = ownerEdge?.trust ?? 0.75;
    const owTen = ownerEdge?.friction ?? 0.05;
    edges.push({
      id: `comp:${c.id}->owner`,
      from: `comp:${c.id}`,
      to: 'owner',
      fromName: c.app.persona.name,
      toName: ownerName,
      warmth: Math.round(owW * 100) / 100,
      trust: Math.round(owT * 100) / 100,
      tension: Math.round(owTen * 100) / 100,
      tone: owTen >= 0.45 ? 'tense' : owW >= 0.65 && owT >= 0.65 ? 'close' : owW >= 0.3 ? 'warm' : 'neutral',
      impressions: (ownerEdge?.impression ?? '').slice(0, 220) || 'Trusted bond with the owner.',
      sharedJokes: loreCount,
      secretsCount: secrets.length,
      interactions: ownerEdge?.interactions ?? 0,
    });

    // Companion-to-companion ties
    for (const peer of companions) {
      if (peer.id === c.id) continue;
      const pe = allEdges.find((e) => e.entityKind === 'companion' && e.entityId === peer.id);
      const w = pe?.warmth ?? 0.25;
      const tr = pe?.trust ?? 0.3;
      const te = pe?.friction ?? 0.05;
      const peerSecrets = secrets.filter((s) => s.keepFrom.includes(peer.id) || s.keepFrom.includes(peer.app.persona.name) || s.keepFrom.includes('*')).length;
      edges.push({
        id: `comp:${c.id}->comp:${peer.id}`,
        from: `comp:${c.id}`,
        to: `comp:${peer.id}`,
        fromName: c.app.persona.name,
        toName: peer.app.persona.name,
        warmth: Math.round(w * 100) / 100,
        trust: Math.round(tr * 100) / 100,
        tension: Math.round(te * 100) / 100,
        tone: te >= 0.45 ? 'tense' : w >= 0.6 && tr >= 0.6 ? 'close' : w >= 0.25 ? 'warm' : tr < 0 ? 'guarded' : 'neutral',
        impressions: (pe?.impression ?? '').slice(0, 220) || 'Getting to know each other in the house.',
        sharedJokes: 0,
        secretsCount: peerSecrets,
        interactions: pe?.interactions ?? 0,
      });
    }

    // Key non-private people edges (capped cleanly so map stays crisp & readable)
    for (const e of allEdges.filter((x) => x.entityKind === 'person' && !isNoisePersonName(x.entityName, reserved) && !hasSecret(x.entityName)).slice(0, 6)) {
      const pKey = `person:${e.entityName.toLowerCase()}`;
      if (!personSeen.has(pKey) && personSeen.size < 10) {
        personSeen.set(pKey, { id: pKey, name: e.entityName, relation: e.entityId.startsWith('discord:') ? 'Discord' : e.entityId.startsWith('telegram:') ? 'Telegram' : 'Person' });
      }
      if (personSeen.has(pKey)) {
        edges.push({
          id: `comp:${c.id}->${pKey}`,
          from: `comp:${c.id}`,
          to: pKey,
          fromName: c.app.persona.name,
          toName: e.entityName,
          warmth: Math.round(e.warmth * 100) / 100,
          trust: Math.round(e.trust * 100) / 100,
          tension: Math.round(e.friction * 100) / 100,
          tone: e.friction >= 0.45 ? 'tense' : e.warmth >= 0.55 ? 'warm' : e.trust < 0 ? 'guarded' : 'neutral',
          impressions: (e.impression ?? '').slice(0, 220) || 'Acquaintance from shared rooms.',
          sharedJokes: 0,
          secretsCount: 0,
          interactions: e.interactions,
        });
      }
    }
  });

  // Lay out external people neatly around outer ring
  const peopleList = [...personSeen.values()];
  peopleList.forEach((p, idx) => {
    const angle = ((idx / Math.max(1, peopleList.length)) * Math.PI * 2) + 0.35;
    nodes.push({
      id: p.id,
      kind: 'person',
      name: p.name,
      subtitle: p.relation,
      x: Math.round(320 + Math.cos(angle) * 235),
      y: Math.round(155 + Math.sin(angle) * 128),
    });
  });

  const gossipLedger = new GossipLedgerStore(store.db).list(20);

  return {
    nodes,
    edges,
    gossipLedger,
    stats: {
      companions: companions.length,
      people: peopleList.length,
      edges: edges.length,
      activeSecrets: totalSecrets,
    },
  };
}

/**
 * Companion Genesis Studio: spawn a brand-new isolated companion from a rich contrasting archetype,
 * seed her initial stances & traits, initialize Organic Arrival fresh-stranger edges with existing
 * companions, and optionally kick off a "New Neighbor" welcome hangout!
 */
export async function spawnGenesisCompanion(opts: {
  cm: CompanionManager;
  communityStore: CommunityStore;
  archetypeId: string;
  name?: string;
  pronouns?: 'she' | 'he' | 'they';
  arrivalHangout?: boolean;
}): Promise<{ companion: { id: string; name: string; archetype: string }; arrivalHangoutId: number | null }> {
  const { cm, communityStore } = opts;
  const arch = GENESIS_ARCHETYPES.find((a) => a.id === opts.archetypeId);
  if (!arch) throw new Error('Unknown companion archetype.');
  if (!cm.build) throw new Error('Creating companions is unavailable in this server mode.');

  const name = (opts.name ?? arch.defaultName).replace(/\s+/g, ' ').trim().slice(0, 40) || arch.defaultName;
  const pronouns = opts.pronouns ?? arch.pronouns;
  const basePersona = cm.main.app.persona;
  const persona: Record<string, unknown> = {
    name,
    pronouns,
    age: basePersona.age,
    summary: arch.summary,
    background: [`Joined the house as a ${arch.label.toLowerCase()}.`],
    personality: [...arch.personality],
    speech: [...arch.speech],
    boundaries: [...basePersona.boundaries],
    traits: { ...(basePersona.traits ?? {}), ...arch.traits },
  };

  const now = cm.main.app.now();
  const nowIso = now.toISOString();
  const { id, dir } = createCompanionDir(cm.dataDir, persona, now);
  const created: Companion = cm.build(id, dir);
  cm.add(created);
  created.start();

  // Seed contrasting initial stances so she arrives with a real point of view.
  const newMind = innerMindOf(created.app.store.db);
  for (const st of arch.initialStances) {
    newMind.upsertStance({ topic: st.topic, stance: st.stance, origin: 'genesis', why: arch.label, nowIso });
  }

  // Organic Arrival: set fresh-stranger relationship baselines (not instant besties!) on both sides.
  const newGraph = relationshipGraphOf(created.app.store.db);
  for (const existing of cm.all()) {
    if (existing.id === created.id) continue;
    newGraph.ensureEdge('companion', existing.id, existing.app.persona.name, nowIso, {
      warmth: 0.12,
      trust: 0.18,
      friction: 0.08,
      impression: `Just met ${existing.app.persona.name} in the house — still feeling out our dynamic.`,
    });
    relationshipGraphOf(existing.app.store.db).ensureEdge('companion', created.id, name, nowIso, {
      warmth: 0.12,
      trust: 0.15,
      friction: 0.1,
      impression: `${name} just moved into the house (${arch.label}) — curious to see how we click.`,
    });
  }

  communityStore.addDigest({
    kind: 'arrival',
    title: `New Companion: ${name} (${arch.label})`,
    summary: arch.tagline,
    refId: created.id,
    nowIso,
  });

  let arrivalHangoutId: number | null = null;
  if (opts.arrivalHangout && cm.all().length >= 2) {
    try {
      const cfg = communitySettingsOf(cm.main.app.settings.get());
      const res = await runAutonomousHangout({
        cm,
        store: communityStore,
        cfg,
        kind: 'arrival',
        memberIds: [cm.main.id, created.id],
        topic: `Welcome ${name} to the house and get to know each other naturally`,
        turns: 4,
        bypassBudgetCheck: true,
      });
      if (res.ran && res.hangout) arrivalHangoutId = res.hangout.id;
    } catch {
      /* arrival hangout is best-effort if no model is configured yet */
    }
  }

  return { companion: { id: created.id, name, archetype: arch.id }, arrivalHangoutId };
}
