// 4.8.0 / 5.6.0: Noetrel Spaces — 1-click environment profiles & strict per-Space isolation.
// Pure zero-cycle module defining default spaces, SpaceProfile types, and active Space lookup.
import type { DatabaseSync } from 'node:sqlite';

export type SpaceAutonomy = 'copilot' | 'ask-external' | 'autonomous';
export type SpaceMemoryScope = 'isolated' | 'shared';

export interface SpaceProfile {
  spaceId: string;
  name: string;
  accent: string;
  tone: 'engineering' | 'companion';
  autonomy: SpaceAutonomy;
  memoryScope: SpaceMemoryScope;
  brandKitSlug: string;
  playbook: string;
  modelMatrix: { coding?: string; comms?: string; image?: string; localOnly?: boolean };
  blueprintId: string;
  updatedAt: string;
}

export interface NoetrelSpace {
  id: string;
  name: string;
  accent: string;
  tone: 'engineering' | 'companion';
  description: string;
  icon: string;
}

export const DEFAULT_SPACES: readonly NoetrelSpace[] = [
  {
    id: 'deep-code',
    name: 'Deep Code',
    accent: '#7C5CFC',
    tone: 'engineering',
    description: 'Crisp engineering tone with Git, Terminal, Mission Control, and Repo Map front and center.',
    icon: '⌘',
  },
  {
    id: 'personal',
    name: 'Personal',
    accent: '#EC4899',
    tone: 'companion',
    description: 'Warm companion voice, personal Today widgets, and everyday conversation.',
    icon: '✦',
  },
  {
    id: 'homelab',
    name: 'Homelab Ops',
    accent: '#06B6D4',
    tone: 'engineering',
    description: 'Server health, Docker/Podman sandboxes, backups, and infrastructure routines.',
    icon: '◈',
  },
  {
    id: 'studio',
    name: 'Creative Studio',
    accent: '#F59E0B',
    tone: 'companion',
    description: 'Live Canvas co-creation, writing, visual prototyping, and brainstorming.',
    icon: '❖',
  },
];

export function resolveSpace(id: string | null | undefined): NoetrelSpace {
  const clean = String(id ?? '').trim().toLowerCase();
  return DEFAULT_SPACES.find((s) => s.id === clean) ?? DEFAULT_SPACES[0]!;
}

/** Pure helper formatting a SpaceProfile into a silent turn-level isolation & SOP Playbook directive. */
export function spaceProfilePromptLine(profile: SpaceProfile): string {
  const rules: string[] = [
    `Space: "${profile.name}" (${profile.spaceId})`,
    `Autonomy: ${profile.autonomy}`,
    `Memory scope: ${profile.memoryScope === 'isolated' ? 'STRICTLY ISOLATED (do not mix personal or unrelated space facts into this workspace)' : 'shared'}`,
  ];
  if (profile.playbook.trim()) {
    rules.push(`Playbook SOP:\n${profile.playbook.trim().slice(0, 1200)}`);
  }
  return `[Active Space Isolation & Playbook:\n${rules.join('\n')}]`;
}

/** Zero-cycle SQLite lookup for the active SpaceProfile (used by src/chat.ts). */
export function lookupSpaceProfile(db: DatabaseSync, spaceId: string | undefined | null): SpaceProfile | undefined {
  const sid = String(spaceId ?? '').trim().toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40);
  if (!sid) return undefined;
  try {
    const row = db.prepare('SELECT * FROM space_profiles WHERE space_id = ?').get(sid) as Record<string, unknown> | undefined;
    if (!row) return undefined;
    let matrix: SpaceProfile['modelMatrix'] = {};
    try {
      matrix = JSON.parse(String(row.model_matrix_json ?? '{}'));
    } catch {
      matrix = {};
    }
    return {
      spaceId: String(row.space_id),
      name: String(row.name),
      accent: String(row.accent ?? '#7c5cfc'),
      tone: String(row.tone) === 'companion' ? 'companion' : 'engineering',
      autonomy: (['copilot', 'ask-external', 'autonomous'].includes(String(row.autonomy)) ? String(row.autonomy) : 'ask-external') as SpaceAutonomy,
      memoryScope: String(row.memory_scope) === 'shared' ? 'shared' : 'isolated',
      brandKitSlug: String(row.brand_kit_slug ?? ''),
      playbook: String(row.playbook ?? ''),
      modelMatrix: matrix,
      blueprintId: String(row.blueprint_id ?? ''),
      updatedAt: String(row.updated_at ?? ''),
    };
  } catch {
    return undefined;
  }
}
