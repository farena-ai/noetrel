/**
 * 9.0.0 Pillar 4: Spatial Memory Palace & Counterfactual Time Machine.
 *
 * Synthesizes a live, spatial constellation graph uniting the owner, companions, Between-Us Hangouts,
 * Life Timeline milestones, and active Subconscious thoughts — with deterministic radial layout
 * coordinates for interactive SVG exploration and 1-click "Fork This Moment" payloads for Scenario Lab.
 * Strictly privacy-walled: excludes partner/guest external rooms from owner milestone leakage.
 */
import type { CommunityStore } from './community.ts';
import type { CompanionManager } from './companions.ts';
import { RealismCoachStore } from './realism-coach.ts';
import { SubconsciousStore } from './subconscious.ts';

export type PalaceNodeKind = 'owner' | 'companion' | 'hangout' | 'milestone' | 'thought';

export interface PalaceNode {
  id: string;
  kind: PalaceNodeKind;
  label: string;
  summary: string;
  at: string;
  x: number;
  y: number;
  forkable: boolean;
  meta?: Record<string, unknown>;
}

export interface PalaceEdge {
  from: string;
  to: string;
  label: string;
}

export interface MemoryPalaceGraph {
  generatedAt: string;
  nodes: PalaceNode[];
  edges: PalaceEdge[];
  counts: Record<PalaceNodeKind, number>;
}

export function buildMemoryPalaceGraph(
  cm: CompanionManager,
  cStore: CommunityStore,
  opts: { filter?: PalaceNodeKind | 'all'; limit?: number } = {},
): MemoryPalaceGraph {
  const mainApp = cm.main.app;
  const nowIso = mainApp.now().toISOString();
  const limit = Math.max(4, Math.min(40, opts.limit ?? 16));
  const nodes: PalaceNode[] = [];
  const edges: PalaceEdge[] = [];

  // Center node: Owner
  nodes.push({
    id: 'owner',
    kind: 'owner',
    label: 'You',
    summary: 'Center of your Living Personal AI OS',
    at: nowIso,
    x: 340,
    y: 180,
    forkable: false,
  });

  // Ring 1: Companions
  const comps = cm.all();
  comps.forEach((c, idx) => {
    const angle = (idx / Math.max(1, comps.length)) * Math.PI * 2 - Math.PI / 2;
    const id = `comp:${c.id}`;
    nodes.push({
      id,
      kind: 'companion',
      label: c.app.persona.name,
      summary: c.app.persona.summary.slice(0, 120),
      at: nowIso,
      x: Math.round(340 + Math.cos(angle) * 95),
      y: Math.round(180 + Math.sin(angle) * 75),
      forkable: false,
    });
    edges.push({ from: 'owner', to: id, label: 'bond' });
  });

  // Ring 2: Between-Us Hangouts (respecting non-spoiler display)
  const hangouts = cStore.listHangouts(Math.min(8, limit));
  hangouts.forEach((h, idx) => {
    const angle = (idx / Math.max(1, hangouts.length)) * Math.PI * 2 + 0.35;
    const id = `hangout:${h.id}`;
    nodes.push({
      id,
      kind: 'hangout',
      label: (h.title || `Hangout #${h.id}`).slice(0, 48),
      summary: (h.synopsis || h.summary || '').slice(0, 160),
      at: h.createdAt,
      x: Math.round(340 + Math.cos(angle) * 185),
      y: Math.round(180 + Math.sin(angle) * 120),
      forkable: true,
      meta: { hangoutId: h.id, memberIds: h.memberIds, explicit: Boolean(h.explicit) },
    });
    for (const mid of h.memberIds) {
      if (nodes.some((n) => n.id === `comp:${mid}`)) {
        edges.push({ from: `comp:${mid}`, to: id, label: 'room' });
      }
    }
  });

  // Ring 3: Life Timeline Milestones (privacy-walled in RealismCoachStore)
  const coachStore = new RealismCoachStore(mainApp.store.db);
  const timeline = coachStore.listTimeline(Math.min(8, limit));
  timeline.forEach((entry, idx) => {
    const angle = (idx / Math.max(1, timeline.length)) * Math.PI * 2 + 1.1;
    const id = `milestone:${entry.id}`;
    nodes.push({
      id,
      kind: 'milestone',
      label: entry.title.slice(0, 48),
      summary: entry.summary.slice(0, 160),
      at: entry.date,
      x: Math.round(340 + Math.cos(angle) * 255),
      y: Math.round(180 + Math.sin(angle) * 145),
      forkable: true,
      meta: { date: entry.date, category: entry.category },
    });
    edges.push({ from: 'owner', to: id, label: entry.category });
  });

  // Ring 3b: Recent Subconscious thoughts
  const subStore = new SubconsciousStore(cStore.db);
  const thoughts = subStore.listThoughts(Math.min(6, limit));
  thoughts.forEach((th, idx) => {
    const angle = (idx / Math.max(1, thoughts.length)) * Math.PI * 2 + 2.2;
    const id = `thought:${th.id}`;
    nodes.push({
      id,
      kind: 'thought',
      label: `${th.companionName}: ${th.category}`,
      summary: th.thought.slice(0, 150),
      at: th.createdAt,
      x: Math.round(340 + Math.cos(angle) * 225),
      y: Math.round(180 + Math.sin(angle) * 135),
      forkable: false,
      meta: { salience: th.salience, knocked: th.knocked },
    });
    edges.push({ from: `comp:${th.companionId}`, to: id, label: 'pulse' });
  });

  const filteredNodes =
    opts.filter && opts.filter !== 'all'
      ? nodes.filter((n) => n.kind === 'owner' || n.kind === opts.filter)
      : nodes;
  const keep = new Set(filteredNodes.map((n) => n.id));
  const filteredEdges = edges.filter((e) => keep.has(e.from) && keep.has(e.to));

  const counts: Record<PalaceNodeKind, number> = { owner: 0, companion: 0, hangout: 0, milestone: 0, thought: 0 };
  for (const n of nodes) counts[n.kind]++;

  return { generatedAt: nowIso, nodes: filteredNodes, edges: filteredEdges, counts };
}

/** Build a ready-to-launch Counterfactual Time Machine fork payload for Scenario Lab. */
export function preparePalaceFork(
  node: Pick<PalaceNode, 'id' | 'label' | 'summary' | 'meta'>,
  whatIf: string,
): {
  sourceNodeId: string;
  title: string;
  premise: string;
  whatIf: string;
  memberIds: string[];
} {
  const cleanWhatIf = String(whatIf || '').trim().slice(0, 300) || 'What if we had taken the opposite approach right here?';
  const rawMembers = Array.isArray(node.meta?.memberIds) ? (node.meta?.memberIds as string[]) : ['main'];
  return {
    sourceNodeId: node.id,
    title: `Fork: ${node.label}`.slice(0, 90),
    premise: `${node.summary || node.label}\nCounterfactual branch: ${cleanWhatIf}`.slice(0, 600),
    whatIf: cleanWhatIf,
    memberIds: rawMembers.length ? rawMembers : ['main'],
  };
}
