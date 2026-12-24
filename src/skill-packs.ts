// 8.2.0: Curated native AgentSkills Packs — 5 ready-to-use packs covering Engineering Superpowers,
// Deep Research & Synthesis, Architecture & Diagrams, Security & DevSecOps, and Founder/Creator Ops.
// Every skill lives under skills/<name>/SKILL.md (MIT, open AgentSkills format) and carries
// metadata["sara-pack"] so owners can inspect and toggle whole packs in one click.
import { en } from './i18n.ts';
import type { SkillStore, SkillView } from './skill-store.ts';

export interface SkillPackSpec {
  id: 'engineering-superpowers' | 'deep-research' | 'architecture-diagrams' | 'security-devsecops' | 'founder-ops';
  name: string;
  summary: string;
  skills: readonly string[];
}

export const SKILL_PACKS: readonly SkillPackSpec[] = [
  {
    id: 'engineering-superpowers',
    name: en('Engineering Superpowers'),
    summary: en('TDD Red-Green-Refactor, Plan Before Code, Pre-Ship Verification, PR Review, Debugging, Changelogs, Safe DB Migrations and Git Worktree Hygiene.'),
    skills: [
      'test-driven-development',
      'plan-before-code',
      'pre-ship-verification',
      'debug-a-failing-test',
      'review-a-pull-request',
      'write-a-changelog-entry',
      'safe-database-migration',
      'git-worktree-hygiene',
    ],
  },
  {
    id: 'deep-research',
    name: en('Deep Research & Synthesis'),
    summary: en('Multi-source cited investigations with contradiction checks, Competitor Teardowns, Technical RFCs/ADRs, Paper & PDF Critiques and Fact-Checking.'),
    skills: [
      'deep-research-brief',
      'competitor-teardown',
      'technical-rfc-writer',
      'paper-and-pdf-critique',
      'fact-check-and-verify',
    ],
  },
  {
    id: 'architecture-diagrams',
    name: en('Architecture & Diagrams'),
    summary: en('C4 Context/Container/Component diagrams, API Sequence Maps, Database ERDs and Blameless Incident Postmortems.'),
    skills: [
      'architecture-c4-diagram',
      'api-sequence-mapper',
      'database-erd-designer',
      'incident-postmortem',
    ],
  },
  {
    id: 'security-devsecops',
    name: en('Security & DevSecOps'),
    summary: en('OWASP Top 10 code audits, STRIDE threat modeling, CVE & dependency supply-chain triage, Auth/OAuth 2.1 reviews and Docker/Linux hardening.'),
    skills: [
      'owasp-security-audit',
      'threat-model-stride',
      'dependency-supply-chain-triage',
      'auth-oauth-security-review',
      'docker-server-hardening',
    ],
  },
  {
    id: 'founder-ops',
    name: en('Founder, Creator & Daily Ops'),
    summary: en('Inbox Zero triage, Meeting Notes to Actions, Content & Thread Pipelines, Subscription & Expense Audits, Daily Executive Briefs, Weekly Reviews and Trip Planning.'),
    skills: [
      'inbox-zero-triage',
      'meeting-notes-to-actions',
      'content-thread-pipeline',
      'subscription-and-expense-audit',
      'daily-executive-brief',
      'weekly-review',
      'plan-a-trip',
      'write-a-skill',
    ],
  },
];

export interface SkillPackStatus {
  id: SkillPackSpec['id'];
  name: string;
  summary: string;
  skills: string[];
  total: number;
  enabled: number;
  allEnabled: boolean;
}

export function skillPacksStatus(store: SkillStore): SkillPackStatus[] {
  const builtins = new Map<string, SkillView>();
  for (const s of store.list()) {
    if (s.scope === 'builtin') builtins.set(s.name, s);
  }
  return SKILL_PACKS.map((pack) => {
    const present = pack.skills.filter((name) => builtins.has(name));
    const enabled = present.filter((name) => builtins.get(name)?.enabled).length;
    return {
      id: pack.id,
      name: pack.name,
      summary: pack.summary,
      skills: [...present],
      total: present.length,
      enabled,
      allEnabled: present.length > 0 && enabled === present.length,
    };
  });
}

export function toggleSkillPack(store: SkillStore, packId: string, enabled: boolean): SkillPackStatus | undefined {
  const pack = SKILL_PACKS.find((p) => p.id === packId);
  if (!pack) return undefined;
  for (const name of pack.skills) {
    if (store.get('builtin', name)) {
      store.setSwitches('builtin', name, { enabled });
    }
  }
  return skillPacksStatus(store).find((p) => p.id === pack.id);
}
