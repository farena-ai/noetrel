// 4.8.0: Noetrel Spaces — 1-click environment profiles for both coding & companion workflows.
// Each Space defines a visual accent, tone mode ('engineering' | 'companion'), and description.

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
