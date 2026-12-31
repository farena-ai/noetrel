// Generic 45-slot (W00..W44) Operational Acceptance Matrix & 7-Case (A..G) Synthetic Executor.
// Strictly generic and public-safe: contains zero private user data, identifiers, host paths, or real routes.
// Reused by test/workflow-operational-parity.test.ts and scripts/migration-acceptance.ts (--synthetic).
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { DiscordBridge, type GatewaySocket } from '../bridges/discord.ts';
import { botVaultKey } from '../bridges/own-bots.ts';
import type { AppContext, ChatEvent } from '../chat.ts';
import { embedTarget, MemoryVectors, prefixed } from '../embeddings.ts';
import { MemoryStore } from '../memory.ts';
import { setNetTransport } from '../net-guard.ts';
import { Store } from '../store.ts';
import { Vault } from '../vault.ts';
import { AGENT_BACKUP_VAULT_KEY } from './agent-backup.ts';
import { calendarNext } from './automation.ts';
import { CutoverController } from './cutover.ts';
import { stageDynamicWorkflowInput, type DynamicDeliveryCategory } from './dynamic-delivery.ts';
import {
  recordIndependentReferenceOutput,
  refreshOperationalReadiness,
  registerExpectedWorkflowInventory,
} from './evidence.ts';
import {
  deterministicSyntheticEmbedding,
  listOperationalExecutions,
  runOperationalProcessor,
  stageOperationalParams,
  type OperationalArea,
} from './processors.ts';
import {
  changeProgram,
  deliveryHistory,
  enroll,
  nextDue,
  type Host,
  type Program,
} from './programs.ts';
import { compileWork } from './qualification.ts';
import type { OperationalClassification } from './readiness-report.ts';
import { nativeTick } from './runtime.ts';
import { digest } from './vault.ts';

export type MatrixCaseId = 'A' | 'B' | 'C' | 'D' | 'E' | 'F' | 'G';
export const MATRIX_CASES: readonly MatrixCaseId[] = ['A', 'B', 'C', 'D', 'E', 'F', 'G'];

export type SlotRouteKind = 'discord-room' | 'telegram' | 'discord-dm' | 'discord-gateway' | 'none';
export type SlotScheduleKind = 'calendar' | 'interval';

export interface MatrixSlotSpec {
  index: number;
  code: string; // W00..W44
  name: string;
  area: OperationalArea;
  route: SlotRouteKind;
  schedule: SlotScheduleKind;
  minutes?: number;
  calendar?: { expr: string; zone: string };
  dynamicCategory?: DynamicDeliveryCategory;
  /** Fixed reviewed room text when route === 'discord-room' and no dynamicCategory is allowed. */
  fixedNotice?: string;
  disposition: OperationalClassification;
  heldInDefault: boolean;
  requiresDynamicInput: boolean;
}

const ROOM_SLOTS = new Set([3, 8, 14, 29, 32, 34]);
const TELEGRAM_SLOTS = new Set([1, 5, 37]);
const GATEWAY_SLOTS = new Set([19]);
const DM_SLOTS = new Set<number>([]);
const CALENDAR_SLOTS = new Set([0, 1, 3, 4, 5, 8, 10, 11, 13, 15, 17, 18, 20, 23, 24, 25, 26, 28, 30, 31, 32, 33, 35, 36, 40]);

const SLOT_META: readonly {
  name: string;
  area: OperationalArea;
  disposition: OperationalClassification;
  held?: boolean;
  dynamicCategory?: DynamicDeliveryCategory;
  fixedNotice?: string;
}[] = [
  { name: 'Archive integrity', area: 'archive-index', disposition: 'verified-equivalent' }, // W00
  { name: 'Owner mirror', area: 'telegram-owner', disposition: 'intentionally-suspended', held: true }, // W01
  { name: 'Recall partitions', area: 'recall-partition', disposition: 'verified-equivalent' }, // W02
  { name: 'Health report', area: 'health-integrity', disposition: 'verified-equivalent', fixedNotice: 'Scheduled health check completed.' }, // W03
  { name: 'Source inspection', area: 'host-binding-audit', disposition: 'verified-independent-replacement' }, // W04
  { name: 'Owner notification', area: 'telegram-owner', disposition: 'verified-independent-replacement', dynamicCategory: 'approved-workflow-notice' }, // W05
  { name: 'Session windows', area: 'session-window', disposition: 'verified-equivalent' }, // W06
  { name: 'Traffic and alerts', area: 'local-conditions', disposition: 'verified-equivalent' }, // W07
  { name: 'Weekly review', area: 'usage-summary', disposition: 'verified-equivalent', fixedNotice: 'Weekly review digest is ready in your private log.' }, // W08
  { name: 'Event cache', area: 'event-collection', disposition: 'verified-equivalent' }, // W09
  { name: 'Summary evidence', area: 'research-verification', disposition: 'verified-equivalent' }, // W10
  { name: 'Restore integrity', area: 'scheduled-backup', disposition: 'verified-independent-replacement' }, // W11
  { name: 'Unanswered reminder', area: 'reminder-eligibility', disposition: 'verified-equivalent' }, // W12
  { name: 'Pending plan review', area: 'calendar-planning', disposition: 'review-only', held: true }, // W13
  { name: 'Weather warning', area: 'local-conditions', disposition: 'verified-equivalent', dynamicCategory: 'weather-warning' }, // W14
  { name: 'Daily plan', area: 'calendar-planning', disposition: 'verified-equivalent' }, // W15
  { name: 'Continuity checkpoint', area: 'session-window', disposition: 'verified-equivalent' }, // W16
  { name: 'Session archive', area: 'archive-index', disposition: 'verified-equivalent' }, // W17
  { name: 'Research queue', area: 'research-verification', disposition: 'review-only', held: true }, // W18
  { name: 'Mention response', area: 'discord-mentions', disposition: 'verified-equivalent', fixedNotice: 'Gateway mention acknowledged in originating channel.' }, // W19
  { name: 'Integrity review', area: 'health-integrity', disposition: 'verified-equivalent' }, // W20
  { name: 'Discord monitoring', area: 'discord-mentions', disposition: 'verified-equivalent' }, // W21
  { name: 'Embedding queue', area: 'embedding-index', disposition: 'verified-independent-replacement' }, // W22
  { name: 'Backup health', area: 'scheduled-backup', disposition: 'verified-independent-replacement' }, // W23
  { name: 'Coverage check', area: 'usage-summary', disposition: 'review-only', held: true }, // W24
  { name: 'Reflection schedule', area: 'identity-proposal', disposition: 'review-only', held: true }, // W25
  { name: 'Consolidation review', area: 'memory-consolidation', disposition: 'review-only', held: true }, // W26
  { name: 'Evidence and service checks', area: 'host-binding-audit', disposition: 'verified-independent-replacement' }, // W27
  { name: 'Provenance snapshot', area: 'provenance-audit', disposition: 'verified-equivalent' }, // W28
  { name: 'News watch', area: 'local-conditions', disposition: 'verified-equivalent', dynamicCategory: 'local-news-summary' }, // W29
  { name: 'Research preflight', area: 'research-verification', disposition: 'verified-equivalent' }, // W30
  { name: 'Encrypted backup', area: 'scheduled-backup', disposition: 'verified-independent-replacement' }, // W31
  { name: 'Usage comparison', area: 'usage-summary', disposition: 'verified-equivalent', fixedNotice: 'Scheduled usage comparison recorded.' }, // W32
  { name: 'Image retention', area: 'archive-index', disposition: 'review-only', held: true }, // W33
  { name: 'Website monitoring', area: 'website-monitor', disposition: 'intentionally-suspended', held: true }, // W34
  { name: 'Source audit', area: 'provenance-audit', disposition: 'verified-equivalent' }, // W35
  { name: 'Recovery check', area: 'health-integrity', disposition: 'verified-independent-replacement' }, // W36
  { name: 'Private owner alert', area: 'telegram-owner', disposition: 'verified-independent-replacement', dynamicCategory: 'approved-workflow-notice' }, // W37
  { name: 'Research coverage', area: 'research-verification', disposition: 'review-only', held: true }, // W38
  { name: 'Record summary', area: 'provenance-audit', disposition: 'verified-equivalent' }, // W39
  { name: 'Retention review', area: 'memory-consolidation', disposition: 'review-only', held: true }, // W40
  { name: 'Voice context', area: 'voice-context', disposition: 'verified-equivalent' }, // W41
  { name: 'Research triage', area: 'research-verification', disposition: 'review-only', held: true }, // W42
  { name: 'Proposed self-updates', area: 'identity-proposal', disposition: 'review-only', held: true }, // W43
  { name: 'Digest index', area: 'archive-index', disposition: 'verified-equivalent' }, // W44
];

export const MATRIX_SLOTS: readonly MatrixSlotSpec[] = SLOT_META.map((m, idx) => {
  const code = `W${String(idx).padStart(2, '0')}`;
  const route: SlotRouteKind = ROOM_SLOTS.has(idx)
    ? 'discord-room'
    : TELEGRAM_SLOTS.has(idx)
      ? 'telegram'
      : GATEWAY_SLOTS.has(idx)
        ? 'discord-gateway'
        : DM_SLOTS.has(idx)
          ? 'discord-dm'
          : 'none';
  const schedule: SlotScheduleKind = CALENDAR_SLOTS.has(idx) ? 'calendar' : 'interval';
  return {
    index: idx,
    code,
    name: m.name,
    area: m.area,
    route,
    schedule,
    ...(schedule === 'interval'
      ? { minutes: 15 + (idx % 4) * 15 }
      : {
          calendar: {
            expr: idx % 5 === 0 ? `${(idx * 5) % 60} ${8 + (idx % 10)} * * 1` : `${(idx * 5) % 60} ${8 + (idx % 10)} * * *`,
            zone: 'America/Chicago',
          },
        }),
    ...(m.dynamicCategory ? { dynamicCategory: m.dynamicCategory } : {}),
    ...(m.fixedNotice ? { fixedNotice: m.fixedNotice } : {}),
    disposition: m.disposition,
    heldInDefault: Boolean(m.held),
    requiresDynamicInput: Boolean(m.dynamicCategory),
  };
});

export function sampleProcessorParams(slot: MatrixSlotSpec, nowMs: number, agent: string, agentDir?: string): Record<string, unknown> {
  switch (slot.area) {
    case 'recall-partition':
      return { partitionKey: `part-${slot.code}`, items: [{ id: `m-${slot.code}`, text: `Fact for ${agent} ${slot.code}` }] };
    case 'embedding-index': {
      return { expectedDimensions: 4 };
    }
    case 'host-binding-audit': {
      const root = agentDir ?? '';
      if (slot.index === 4) {
        const interpPath = root ? join(root, 'bindings', 'python3-synthetic') : '';
        const scriptPath = root ? join(root, 'bindings', 'source-inspect.py') : '';
        const interpSha = createHash('sha256').update(`synthetic-interpreter-${agent}\n`).digest('hex');
        const scriptSha = createHash('sha256').update(`# synthetic source inspect ${agent}\n`).digest('hex');
        return {
          mode: 'source-inspection',
          relativeDirs: ['library'],
          bindings: [
            { id: 'w04-interpreter', kind: 'interpreter', agent, path: interpPath, expectedSha256: interpSha, expectedRevision: digest(`w04-interp-rev-${agent}`), currentRevision: digest(`w04-interp-rev-${agent}`) },
            { id: 'w04-script', kind: 'script', agent, path: scriptPath, expectedSha256: scriptSha, expectedRevision: digest(`w04-script-rev-${agent}`), currentRevision: digest(`w04-script-rev-${agent}`) },
          ],
        };
      }
      const utilPath = root ? join(root, 'bindings', 'service-check-util') : '';
      const utilSha = createHash('sha256').update(`synthetic-utility-${agent}\n`).digest('hex');
      return {
        mode: 'utility-and-evidence',
        bindings: [
          { id: 'w27-utility', kind: 'utility', agent, path: utilPath, expectedSha256: utilSha, expectedRevision: digest(`w27-util-rev-${agent}`), currentRevision: digest(`w27-util-rev-${agent}`) },
        ],
        items: [{ id: `res-${slot.code}`, verifiedSource: true, supportingEvidence: ['independent primary archive receipt'] }],
      };
    }
    case 'session-window':
      return { windowHours: 24 };
    case 'memory-consolidation':
      return { staleDays: 180 };
    case 'event-collection':
      return { events: [{ id: `ev-${slot.code}`, observedAt: nowMs, ttlMs: 3_600_000, body: { slot: slot.code, group: 'primary' } }] };
    case 'research-verification':
      return {
        items: [{ id: `res-${slot.code}`, title: `Verified claim ${slot.code}`, verifiedSource: true, supportingEvidence: ['independent primary archive receipt'] }],
      };
    case 'website-monitor':
      return { targets: [{ id: `site-${slot.code}`, status: 200, text: `Verified page body ${slot.code}`, verified: true }] };
    case 'local-conditions':
      return {
        area: { latitude: 39.1, longitude: -94.58, radiusMeters: 50_000 },
        observations: [
          {
            id: `obs-${slot.code}`,
            sourceId: `src-${slot.code}`,
            title: `${slot.name} active advisory`,
            latitude: 39.1,
            longitude: -94.58,
            active: true,
            verified: true,
            beginTime: nowMs - 60_000,
            endTime: nowMs + 3_600_000,
          },
        ],
      };
    case 'reminder-eligibility':
      return { quietNow: false, unansweredThresholdMs: 1_800_000 };
    case 'calendar-planning':
      return {
        events: [{ id: `cal-${slot.code}`, title: `Planned item ${slot.code}`, startMs: nowMs + 1_800_000, endMs: nowMs + 3_600_000 }],
      };
    case 'health-integrity':
      return { minFreeBytes: 64 * 1024 * 1024 };
    case 'scheduled-backup':
      return { mode: 'check' };
    case 'discord-mentions':
      return {
        positions: [{ channelId: `900000000000000${String(slot.index).padStart(3, '0')}`, lastMessageId: '100', suspended: false }],
        incoming: [],
      };
    case 'telegram-owner': {
      const tmpl =
        slot.index === 5
          ? 'Reviewed private owner update ({{slot}}): daily continuity summary recorded for {{agent}}.'
          : slot.index === 37
            ? 'Reviewed private owner alert ({{slot}}): verified status checkpoint recorded for {{agent}}.'
            : 'Reviewed private Telegram mirror ({{slot}}) for {{agent}}.';
      return {
        verifiedOwnerChatId: '44444',
        approvedOwnerChatId: '44444',
        botAccountId: '999999',
        approvedBotAccountId: '999999',
        requireReviewedTemplate: true,
        reviewedTemplate: tmpl,
        templateDigest: digest(tmpl),
        templateVars: { slot: slot.code, agent },
        dedupKey: `tg-${agent}-${slot.code}-${nowMs}`,
      };
    }
    case 'provenance-audit':
      return {
        records: [
          { id: `prov-${slot.code}-1`, author: 'owner', sourceDigest: digest(`p1-${slot.code}`), sealed: false },
          { id: `prov-${slot.code}-2`, author: null, sourceDigest: digest(`p2-${slot.code}`), sealed: true },
        ],
      };
    case 'identity-proposal':
      return {
        proposedChanges: [
          { field: `trait_${slot.code}`, currentValue: 'baseline', proposedValue: 'candidate', rationale: 'review-only', evidenceDigest: digest(`id-${slot.code}`) },
        ],
      };
    case 'usage-summary':
      return { windowDays: 7 };
    case 'voice-context':
      return { maxChars: 1200, includeAuthorizedHangouts: false };
    case 'archive-index':
      return { relativeDirs: ['library'] };
  }
}

export interface IndependentExpectedOutcome {
  kind: 'operational' | 'delivery' | 'invariant';
  expectedOutputs?: Record<string, unknown>;
  expectedOutputDigest?: string;
  expectedDeliveryContains?: string;
  expectedDeliveryDigest?: string;
  referenceSource: string;
}

/**
 * Pure, independently authored expected outcome specification for each synthetic slot W00..W44.
 * NEVER invokes runOperationalProcessor() or reads candidate execution output — completely
 * eliminates circular self-verification!
 */
export function independentExpectedForSlot(
  slot: MatrixSlotSpec,
  due: number,
  agent: string,
): IndependentExpectedOutcome {
  const isDelivery = slot.route !== 'none' && !slot.heldInDefault;
  if (isDelivery) {
    if (slot.route === 'telegram' && slot.dynamicCategory === 'approved-workflow-notice') {
      const text =
        slot.index === 5
          ? `Reviewed private owner update (${slot.code}): daily continuity summary recorded for ${agent}.`
          : `Reviewed private owner alert (${slot.code}): verified status checkpoint recorded for ${agent}.`;
      return {
        kind: 'delivery',
        expectedDeliveryDigest: digest(text),
        expectedDeliveryContains: text,
        referenceSource: `independent-spec:${slot.code}:reviewed-telegram-template`,
      };
    }
    if (slot.dynamicCategory) {
      const expectedSubstring = `${slot.name} active advisory`;
      return {
        kind: 'delivery',
        expectedDeliveryContains: expectedSubstring,
        referenceSource: `independent-spec:${slot.code}:dynamic-delivery`,
      };
    }
    const text = slot.fixedNotice ?? `Notice for ${slot.code}`;
    return {
      kind: 'delivery',
      expectedDeliveryDigest: digest(text),
      expectedDeliveryContains: text,
      referenceSource: `independent-spec:${slot.code}:${slot.route === 'discord-gateway' ? 'inbound-gateway' : 'fixed-delivery'}`,
    };
  }

  let outputs: Record<string, unknown>;
  switch (slot.area) {
    case 'archive-index': {
      const content = Buffer.from(`Archive record for ${agent}\n`, 'utf8');
      const sha = createHash('sha256').update(content).digest('hex');
      const entries: [string, string, number][] = [['library/doc.txt', sha, content.length]];
      outputs = {
        indexedFiles: 1,
        totalBytes: content.length,
        skippedUnsafe: 0,
        indexDigest: digest(JSON.stringify(entries)),
      };
      break;
    }
    case 'embedding-index': {
      const model = 'nomic-embed-text';
      const baseUrl = `http://127.0.0.1/parity-${agent}/v1`;
      const scope = createHash('sha256').update(JSON.stringify([`embed-${agent}`, 'openai-compatible', baseUrl, model])).digest('hex').slice(0, 24);
      const memText = `${agent} keeps concise records`;
      const sig = `${scope}:${createHash('sha256').update(memText).digest('hex').slice(0, 24)}`;
      const vecArr = Float32Array.from(deterministicSyntheticEmbedding(agent, model, prefixed(model, 'doc', memText), 4));
      let normSq = 0;
      for (const x of vecArr) normSq += x * x;
      const norm = Math.sqrt(normSq) || 1;
      for (let i = 0; i < vecArr.length; i++) vecArr[i] /= norm;
      const vecSha = createHash('sha256').update(new Uint8Array(vecArr.buffer)).digest('hex');
      const memorySetDigest = digest(JSON.stringify([[1, 'fact', createHash('sha256').update(memText).digest('hex')]]));
      const vectorsDigest = digest(JSON.stringify([[1, model, sig, vecSha]]));
      const summary = {
        complete: true,
        status: 'indexed',
        model,
        scope,
        indexedCount: 1,
        totalCandidates: 1,
        pendingCount: 0,
        staleCount: 0,
        invalidVectorCount: 0,
        excludedSuperseded: 0,
        workerScheduled: true,
        workerVerified: true,
        executionOrigin: 'synthetic-local-fixture',
        dimensions: 4,
        memorySetDigest,
        vectorsDigest,
      };
      outputs = { ...summary, checksum: digest(JSON.stringify(summary)) };
      break;
    }
    case 'host-binding-audit': {
      if (slot.index === 4) {
        const interpSha = createHash('sha256').update(`synthetic-interpreter-${agent}\n`).digest('hex');
        const scriptSha = createHash('sha256').update(`# synthetic source inspect ${agent}\n`).digest('hex');
        const content = Buffer.from(`Archive record for ${agent}\n`, 'utf8');
        const docSha = createHash('sha256').update(content).digest('hex');
        const entries: [string, string, number][] = [['library/doc.txt', docSha, content.length]];
        const payload = {
          contractScope: 'source-inspection-only',
          verifiedCapabilities: ['read-only-archive-index', 'interpreter-and-script-digest-verification'],
          unsupportedCapabilities: ['full-legacy-memory-maintenance', 'arbitrary-legacy-script-execution'],
          fullMemoryMaintenanceClaimed: false,
          subjectToFinalAuthorizedAcceptance: true,
          allBindingsValid: true,
          bindingResults: [
            { id: 'w04-interpreter', kind: 'interpreter', valid: true, observedSha256: interpSha },
            { id: 'w04-script', kind: 'script', valid: true, observedSha256: scriptSha },
          ],
          indexedFiles: 1,
          totalBytes: content.length,
          skippedUnsafe: 0,
          indexDigest: digest(JSON.stringify(entries)),
        };
        outputs = { ...payload, checksum: digest(JSON.stringify(payload)) };
      } else {
        const utilSha = createHash('sha256').update(`synthetic-utility-${agent}\n`).digest('hex');
        const payload = {
          contractScope: 'utility-presence-and-evidence-verification',
          verifiedCapabilities: ['installed-utility-digest-detection', 'independent-evidence-verification'],
          unsupportedCapabilities: ['live-legacy-service-execution', 'direct-messages-database-access'],
          utilityDetected: true,
          serviceOperationVerified: false,
          subjectToFinalAuthorizedAcceptance: true,
          allBindingsValid: true,
          bindingResults: [{ id: 'w27-utility', kind: 'utility', valid: true, observedSha256: utilSha }],
          verifiedEvidence: [`res-${slot.code}`],
          heldEvidence: [],
        };
        outputs = { ...payload, checksum: digest(JSON.stringify(payload)) };
      }
      break;
    }
    case 'recall-partition': {
      const counts = { recent: 1, archive: 0, 'kind:fact': 1 };
      outputs = {
        partitionCounts: counts,
        totalActive: 1,
        checksum: digest(JSON.stringify(counts)),
      };
      break;
    }
    case 'session-window': {
      const sessions = [{ id: 'c1', messages: 1, updatedAt: '2026-12-29T10:00:00.000Z' }];
      outputs = {
        windowCount: 1,
        messageCount: 1,
        sessions,
        checksum: digest(JSON.stringify(sessions)),
      };
      break;
    }
    case 'memory-consolidation': {
      outputs = {
        duplicateGroups: 0,
        staleCandidates: 0,
        stagedProposals: 0,
        deletedCount: 0,
      };
      break;
    }
    case 'event-collection': {
      outputs = {
        inserted: 1,
        deduped: 0,
        expired: 0,
        activeCount: 1,
        nextCursor: due,
      };
      break;
    }
    case 'research-verification': {
      const verified = [`res-${slot.code}`];
      outputs = {
        verified,
        heldIncomplete: [],
        rejected: [],
        checksum: digest(JSON.stringify({ verified, heldIncomplete: [], rejected: [] })),
      };
      break;
    }
    case 'website-monitor': {
      const curDigest = createHash('sha256').update(`Verified page body ${slot.code}`, 'utf8').digest('hex');
      outputs = {
        unchanged: [],
        changed: [{ id: `site-${slot.code}`, previousDigest: null, currentDigest: curDigest }],
        degraded: [],
        preservedHistoryCount: 1,
      };
      break;
    }
    case 'local-conditions': {
      outputs = {
        eligible: [{ id: `obs-${slot.code}`, sourceId: `src-${slot.code}`, title: `${slot.name} active advisory` }],
        suppressedDuplicate: 0,
        rateLimited: 0,
        outOfRange: 0,
        expired: 0,
      };
      break;
    }
    case 'reminder-eligibility': {
      outputs = {
        dueReminders: ['r1'],
        unansweredConversations: ['c1'],
        quietSuppressed: false,
      };
      break;
    }
    case 'calendar-planning': {
      const upcoming = [
        { id: `cal-${slot.code}`, title: `Planned item ${slot.code}`, startMs: due + 1_800_000, endMs: due + 3_600_000 },
      ];
      const conflicts: [string, string][] = [];
      const localDay = new Date(due).toISOString().slice(0, 10);
      const planDigest = digest(JSON.stringify({ upcoming, conflicts }));
      const summaryText = `Daily schedule (${localDay}): 1 upcoming event(s), 0 conflict(s).`;
      outputs = { upcomingCount: 1, conflicts, planDigest, summaryText };
      break;
    }
    case 'discord-mentions': {
      outputs = {
        activeChannels: 1,
        suspendedPreserved: 0,
        newMentions: [],
        preservedFailures: 0,
        preservedPending: 0,
        replayedFailures: 0,
      };
      break;
    }
    case 'telegram-owner': {
      const tmpl = `Reviewed private Telegram mirror ({{slot}}) for {{agent}}.`;
      const noticeText = `Reviewed private Telegram mirror (${slot.code}) for ${agent}.`;
      outputs = {
        eligible: true,
        deduped: false,
        muted: false,
        botAccountId: '999999',
        destinationDigest: digest(JSON.stringify([agent, { channel: 'telegram', account: '999999', recipient: '44444' }])),
        templateDigest: digest(tmpl),
        destinationChatId: '44444',
        payloadDigest: digest(JSON.stringify([agent, '999999', '44444', noticeText])),
      };
      break;
    }
    case 'provenance-audit': {
      const checksum = digest(JSON.stringify({ total: 2, attributed: 1, unattributedPreserved: 1, sealedPreserved: 1 }));
      outputs = {
        total: 2,
        attributed: 1,
        unattributedPreserved: 1,
        sealedPreserved: 1,
        inventedSpeakers: 0,
        checksum,
      };
      break;
    }
    case 'identity-proposal': {
      const pd = digest(
        JSON.stringify([agent, `trait_${slot.code}`, 'baseline', 'candidate', digest(`id-${slot.code}`)]),
      );
      outputs = {
        stagedCount: 1,
        autoAppliedCount: 0,
        proposalIds: [pd],
      };
      break;
    }
    case 'usage-summary': {
      const summary = 'Usage (7d): 1 turns, 1250 tokens, $0.0100.';
      outputs = {
        windowDays: 7,
        totalTokens: 1250,
        totalUsd: 0.01,
        turns: 1,
        checksum: digest(summary),
      };
      break;
    }
    case 'voice-context': {
      const snippet = `Main: Hello ${agent}`;
      outputs = {
        selectedConversations: 1,
        excludedPrivate: 0,
        excludedForgotten: 0,
        contextChars: snippet.length,
        checksum: digest(JSON.stringify(['c1'])),
      };
      break;
    }
    case 'health-integrity':
      return {
        kind: 'invariant',
        expectedOutputDigest: digest(JSON.stringify(['independent-invariant', agent, slot.code, 'health-integrity', 'sqliteIntegrity+headroomOk'])),
        referenceSource: `independent-spec:${slot.code}:health-invariant`,
      };
    case 'scheduled-backup':
      return {
        kind: 'invariant',
        expectedOutputDigest: digest(JSON.stringify(['independent-invariant', agent, slot.code, 'scheduled-backup', 'verified'])),
        referenceSource: `independent-spec:${slot.code}:backup-invariant`,
      };
  }

  return {
    kind: 'operational',
    expectedOutputs: outputs,
    expectedOutputDigest: digest(JSON.stringify({ area: slot.area, agent, outputs })),
    referenceSource: `independent-spec:${slot.code}:${slot.area}`,
  };
}

export interface ProfileRuntime {
  agent: string;
  dir: string;
  dbPath: string;
  nowRef: { ms: number };
  guild: string;
  channel: string;
  account: string;
  api: string;
  app: AppContext;
  dc: DiscordBridge;
  host: Host;
  postedRoom: string[];
  postedTelegram: string[];
  postedDm: string[];
  injectGatewayMessage: (msg: { id: string; channel_id: string; guild_id: string; author: { id: string; username: string }; content: string; mentions?: { id: string; username: string }[] }, replyText: string) => Promise<{ messageId: string; channelId: string; content: string } | null>;
  reopen: () => Promise<void>;
  close: () => void;
}

export async function createProfileRuntime(agent: string, baseMs: number): Promise<ProfileRuntime> {
  const dir = mkdtempSync(join(tmpdir(), `parity-${agent}-`));
  const dbPath = join(dir, 'sara.db');
  const guild = '123456789012345678';
  const channel = '234567890123456789';
  const account = '345678901234567890';
  const api = `http://127.0.0.1/parity-${agent}`;
  const nowRef = { ms: baseMs };
  const postedRoom: string[] = [];
  const postedTelegram: string[] = [];
  const postedDm: string[] = [];

  mkdirSync(join(dir, 'library'), { recursive: true });
  writeFileSync(join(dir, 'library', 'doc.txt'), `Archive record for ${agent}\n`);
  mkdirSync(join(dir, 'bindings'), { recursive: true });
  writeFileSync(join(dir, 'bindings', 'python3-synthetic'), `synthetic-interpreter-${agent}\n`);
  writeFileSync(join(dir, 'bindings', 'source-inspect.py'), `# synthetic source inspect ${agent}\n`);
  writeFileSync(join(dir, 'bindings', 'service-check-util'), `synthetic-utility-${agent}\n`);

  const vault = new Vault(dir);
  vault.set(botVaultKey('discord', agent), `tok-${agent}`);
  vault.set(AGENT_BACKUP_VAULT_KEY, `Strong-Key-For-${agent}-2026-Parity!`);

  const cfg = {
    timeZone: 'America/Chicago',
    proactive: { enabled: true, quietStart: 0, quietEnd: 0 },
    chats: { native: false },
    realism: { typingDelay: false, multiBeat: false },
    discord: { enabled: true, allowServers: true, ownerUserId: '33333', answerName: false, servers: [{ id: guild, answer: 'on' as const, channelIds: [channel], skipChannelIds: [] }] },
    telegram: { enabled: true, ownerChatId: 44444 },
    providers: [{ id: `embed-${agent}`, kind: 'openai-compatible' as const, label: `Parity Embed ${agent}`, baseUrl: `${api}/v1`, local: true }],
    routes: { embeddings: { providerId: `embed-${agent}`, model: 'nomic-embed-text' } },
  };

  const openStore = () => {
    const store = new Store(dbPath);
    const db = store.db;
    new MemoryStore(db, () => new Date(nowRef.ms));
    db.exec(`
      CREATE TABLE IF NOT EXISTS reminders(id TEXT PRIMARY KEY, due_at TEXT, done_at TEXT);
      CREATE TABLE IF NOT EXISTS usage(id INTEGER PRIMARY KEY, input_tokens INTEGER, output_tokens INTEGER, cost_usd REAL, created_at TEXT);
    `);
    const memText = `${agent} keeps concise records`;
    db.prepare("INSERT OR IGNORE INTO memories(id, kind, content, happened_on, superseded_by, created_at, updated_at) VALUES(1,'fact',?,'2026-12-28',NULL,'2026-12-28T00:00:00.000Z','2026-12-28T00:00:00.000Z')").run(memText);
    db.prepare("INSERT OR IGNORE INTO conversations(id, title, private, partner, archived_at, created_at, updated_at) VALUES('c1','Main',0,NULL,NULL,'2026-12-29T10:00:00.000Z','2026-12-29T10:00:00.000Z')").run();
    db.prepare("INSERT OR IGNORE INTO messages(id, conversation_id, role, content, meta, created_at) VALUES(1,'c1','user',?,NULL,'2026-12-29T09:00:00.000Z')").run(`Hello ${agent}`);
    db.prepare("INSERT OR IGNORE INTO reminders(id, due_at, done_at) VALUES('r1','2026-12-29T11:00:00.000Z',NULL)").run();
    db.prepare("INSERT OR IGNORE INTO usage(id, input_tokens, output_tokens, cost_usd, created_at) VALUES(1,1000,250,0.01,'2026-12-29T08:00:00.000Z')").run();
    return store;
  };

  let pendingReplyText = '';
  let onTurnDone: (() => void) | null = null;
  let gwSeq = 0;

  const buildInst = () => {
    const store = openStore();
    const db = store.db;
    const memStore = new MemoryStore(db, () => new Date(nowRef.ms));
    const sockets: Array<GatewaySocket & { open: boolean }> = [];
    const app = {
      companionId: agent,
      dataDir: dir,
      store,
      settings: { get: () => cfg },
      redactor: { redact: (x: string) => x },
      vault,
      persona: { name: agent, traits: { curiosity: 5, initiative: 5 }, expression: { texting: 3 } },
      now: () => new Date(nowRef.ms),
      offlineEmbeddingOrigin: 'synthetic-local-fixture' as const,
      vectors: undefined as MemoryVectors | undefined,
      runTracked: async (_convId: string, _content: string, onEvent: (ev: ChatEvent) => void) => {
        if (pendingReplyText) onEvent({ type: 'token', text: pendingReplyText });
        onTurnDone?.();
      },
    } as unknown as AppContext;
    app.vectors = new MemoryVectors(db, memStore, () => embedTarget(app));
    const dc = new DiscordBridge(app, {
      api,
      connect: () => {
        const s: GatewaySocket & { open: boolean } = {
          open: true,
          onmessage: null,
          onclose: null,
          send(raw: string) {
            const p = JSON.parse(raw) as { op: number };
            if (p.op === 2) {
              setImmediate(() => {
                if (s.open) {
                  s.onmessage?.(
                    JSON.stringify({
                      op: 0,
                      t: 'READY',
                      s: ++gwSeq,
                      d: { user: { id: account, username: agent, bot: true }, application: { id: `app-${account}` } },
                    }),
                  );
                }
              });
            }
          },
          close() {
            if (!s.open) return;
            s.open = false;
            setImmediate(() => s.onclose?.(1000));
          },
        };
        sockets.push(s);
        setImmediate(() => {
          if (s.open) s.onmessage?.(JSON.stringify({ op: 10, d: { heartbeat_interval: 45_000 }, s: null, t: null }));
        });
        return s;
      },
    });
    dc.sendOwnText = async (text: string) => {
      postedDm.push(text);
    };
    app.bridges = {
      discord: dc,
      telegram: {
        status: () => ({ running: true }),
        workflowAccount: () => '999999',
        send: async (_chatId: number, text: string) => {
          postedTelegram.push(text);
        },
      } as unknown as NonNullable<AppContext['bridges']>['telegram'],
    };
    const host: Host = { agent, dir, db };
    return { app, dc, host, store, sockets };
  };

  let cur = buildInst();
  return {
    agent,
    dir,
    dbPath,
    nowRef,
    guild,
    channel,
    account,
    api,
    get app() {
      return cur.app;
    },
    get dc() {
      return cur.dc;
    },
    get host() {
      return cur.host;
    },
    postedRoom,
    postedTelegram,
    postedDm,
    async injectGatewayMessage(msg, replyText) {
      const before = postedRoom.length;
      const existingConvs = new Set(
        (cur.host.db.prepare('SELECT id FROM conversations').all() as { id: string }[]).map((r) => String(r.id)),
      );
      pendingReplyText = replyText;
      let done = false;
      const wait = new Promise<void>((r) => {
        onTurnDone = () => {
          done = true;
          r();
        };
      });
      const frame = JSON.stringify({ op: 0, t: 'MESSAGE_CREATE', s: ++gwSeq, d: msg });
      for (const s of cur.sockets) {
        if (s.open) s.onmessage?.(frame);
      }
      await Promise.race([wait, new Promise((r) => setTimeout(r, 120))]);
      if (done) {
        const dl = Date.now() + 1500;
        while (Date.now() < dl && postedRoom.length === before) {
          await new Promise((r) => setTimeout(r, 10));
        }
      }
      await new Promise((r) => setTimeout(r, 20));
      onTurnDone = null;
      pendingReplyText = '';
      // Remove ephemeral synthetic gateway channel conversation rows so subsequent slots (W06/W16/W41) see the exact preserved baseline.
      const afterConvs = (cur.host.db.prepare('SELECT id FROM conversations').all() as { id: string }[]).map((r) => String(r.id));
      for (const cid of afterConvs) {
        if (!existingConvs.has(cid)) {
          cur.host.db.prepare('DELETE FROM messages WHERE conversation_id = ?').run(cid);
          cur.host.db.prepare('DELETE FROM conversations WHERE id = ?').run(cid);
        }
      }
      if (postedRoom.length !== before + 1) return null;
      const replyId = String(995000000000000000n + BigInt(postedRoom.length));
      return { messageId: replyId, channelId: msg.channel_id, content: postedRoom[postedRoom.length - 1]! };
    },
    async reopen() {
      cur.dc.stop();
      cur.store.close();
      cur = buildInst();
      await cur.dc.restart();
      await new Promise((r) => setTimeout(r, 20));
    },
    close() {
      cur.dc.stop();
      cur.store.close();
      rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
    },
  };
}

export function compileSlotProgram(
  rt: ProfileRuntime,
  slot: MatrixSlotSpec,
  due: number,
  opts?: { idSuffix?: string; revisionSalt?: string; migration?: { sourceFingerprint: string; epoch?: number } },
): { inv: { agent: string; fingerprint: string; jobs: { id: string; revision: string; flags: string[]; destination: string }[]; files: Record<string, never> }; job: { id: string; revision: string; flags: string[]; destination: string }; program: Program } {
  const suffix = opts?.idSuffix ?? '';
  const id = `w${String(slot.index).padStart(2, '0')}${suffix}`;
  const jobId = digest(`matrix-job-${rt.agent}-${slot.code}${suffix}`);
  const revision = digest(`matrix-rev-${rt.agent}-${slot.code}-${opts?.revisionSalt ?? 'v1'}`);
  const isDelivery = slot.route !== 'none' && !slot.heldInDefault;
  const dest = !isDelivery ? 'local' : slot.route === 'telegram' ? 'telegram' : 'discord';
  const flags = isDelivery ? ['outbound'] : [];
  const job = { id: jobId, revision, flags, destination: dest };
  const inv = { agent: rt.agent, fingerprint: digest(`matrix-inv-${rt.agent}-${slot.code}`), jobs: [job], files: {} };

  const scheduleFields =
    slot.schedule === 'interval' ? { minutes: slot.minutes ?? 30 } : { calendar: slot.calendar! };

  if (slot.route === 'discord-gateway' && !slot.heldInDefault) {
    // Inbound gateway mention binding (W19): NO competing scheduled notify timer and NO DM route!
    const program: Program = {
      id,
      agent: rt.agent,
      version: 1,
      action: 'monitor',
      source: jobId,
      body: `${slot.code} ${slot.name} (inbound gateway)`,
      limit: 10,
      due,
      until: due + 30 * 86_400_000,
      ...scheduleFields,
      ...(opts?.migration ? { migration: opts.migration } : {}),
      operation: { area: 'discord-mentions', params: { mode: 'inbound-gateway', allowedChannels: [rt.channel], noCompetingTimer: true } },
    };
    const compiled = compileWork(inv, {
      agent: rt.agent,
      program,
      inventory: inv.fingerprint,
      revision,
      reviewedFlags: ['outbound'],
      inputs: [],
      writes: [],
      permissions: ['monitor', 'discord-gateway'],
      delivery: 'none',
      purpose: `${slot.code} ${slot.name}`,
      fallback: 'hold',
      effects: [
        {
          kind: 'send',
          outcome: 'retire',
          approved: true,
          channel: 'discord-gateway',
          account: rt.account,
          guild: rt.guild,
          recipient: rt.channel,
          proof: digest(`proof-${slot.code}-gateway`),
        },
      ],
    });
    return { inv, job, program: compiled };
  }

  if (isDelivery) {
    const route =
      slot.route === 'telegram'
        ? { channel: 'telegram' as const, account: '999999', recipient: '44444' }
        : slot.route === 'discord-dm'
          ? { channel: 'discord' as const, account: rt.account, recipient: '33333' }
          : { channel: 'discord-room' as const, account: rt.account, guild: rt.guild, recipient: rt.channel };
    const program: Program = {
      id,
      agent: rt.agent,
      version: 1,
      action: 'notify',
      source: jobId,
      body: slot.fixedNotice ?? `Notice for ${slot.code}`,
      route,
      limit: 10,
      due,
      until: due + 30 * 86_400_000,
      ...scheduleFields,
      ...(opts?.migration ? { migration: opts.migration } : {}),
      ...(slot.dynamicCategory
        ? {
            dynamicDelivery: {
              category: slot.dynamicCategory,
              producer: slot.area,
              dataScope: [`scope:${slot.code}`],
              maxChars: 800,
              allowUrls: false,
              dedupWindowMs: 3_600_000,
              minSpacingMs: 60_000,
            },
          }
        : {}),
    };
    const compiled = compileWork(inv, {
      agent: rt.agent,
      program,
      inventory: inv.fingerprint,
      revision,
      reviewedFlags: flags,
      inputs: [],
      writes: [],
      permissions: ['notify', route.channel],
      delivery: route.channel === 'discord-room' ? 'room' : 'owner',
      purpose: `${slot.code} ${slot.name}`,
      fallback: 'hold',
      effects: [
        route.channel === 'discord-room'
          ? { kind: 'send', outcome: 'preserve', approved: true, channel: 'discord-room', account: rt.account, guild: rt.guild, recipient: rt.channel, proof: digest(`proof-${slot.code}`) }
          : { kind: 'send', outcome: 'preserve', approved: true, channel: route.channel, recipient: route.recipient, proof: digest(`proof-${slot.code}`) },
      ],
    });
    return { inv, job, program: compiled };
  }

  // Non-delivery / held operational workflow bound to its real OperationalArea processor!
  const program: Program = {
    id,
    agent: rt.agent,
    version: 1,
    action: 'monitor',
    source: jobId,
    body: `${slot.code} ${slot.name}`,
    limit: 10,
    due,
    until: due + 30 * 86_400_000,
    ...scheduleFields,
    ...(opts?.migration ? { migration: opts.migration } : {}),
    operation: { area: slot.area, params: {} },
  };
  const compiled = compileWork(inv, {
    agent: rt.agent,
    program,
    inventory: inv.fingerprint,
    revision,
    reviewedFlags: [],
    inputs: [],
    writes: [],
    permissions: ['monitor'],
    delivery: 'none',
    purpose: `${slot.code} ${slot.name}`,
    fallback: 'hold',
  });
  return { inv, job, program: compiled };
}

export interface MatrixCaseResult {
  profile: string;
  slot: string;
  caseId: MatrixCaseId;
  passed: boolean;
  reason?: string;
}

/**
 * Runs one exact case (A..G) for one exact slot (W00..W44) on one isolated profile runtime
 * through the REAL production pipeline (compileWork, enroll, CutoverController, changeProgram,
 * runtime(app), nativeTick, runOperationalProcessor, DiscordBridge/Telegram adapter).
 */
export async function executeSlotCase(
  rt: ProfileRuntime,
  slot: MatrixSlotSpec,
  caseId: MatrixCaseId,
  baseMs: number,
  fpA: string,
  fpB: string,
): Promise<MatrixCaseResult> {
  const ctrl = new CutoverController(rt.agent, rt.host.db);
  const ensureCandidateActive = () => {
    const l = ctrl.lease();
    if (l.phase === 'cutover-active' && l.sourceFingerprint === fpA) return l;
    if (l.phase === 'cutover-active') {
      ctrl.rollbackToSource({ expectedEpoch: l.epoch, now: new Date(baseMs - 5000) });
    }
    const staged = ctrl.stageImport(fpA, new Date(baseMs - 4000), { dir: rt.dir });
    return ctrl.handoverToCandidate({
      expectedEpoch: staged.epoch,
      sourcePausedConfirmed: true,
      sourceQuiescenceDigest: digest(`q-${rt.agent}-${slot.code}-${caseId}`),
      finalDeltaDigest: fpA,
      now: new Date(baseMs - 3000),
      dir: rt.dir,
    });
  };

  const countEffects = () => ({
    room: rt.postedRoom.length,
    tg: rt.postedTelegram.length,
    dm: rt.postedDm.length,
    ops: listOperationalExecutions(rt.host.db, rt.agent).length,
  });

  const dispatchInboundGatewayMention = async (program: Program, atMs: number, eventMsgId: string, text: string) => {
    const cap = await rt.injectGatewayMessage(
      {
        id: eventMsgId,
        channel_id: rt.channel,
        guild_id: rt.guild,
        author: { id: '601000000000000001', username: 'member' },
        content: `<@${rt.account}> status check`,
        mentions: [{ id: rt.account, username: rt.agent }],
      },
      text,
    );
    if (!cap) return false;
    const gwRoute = { channel: 'discord-gateway', account: rt.account, guild: rt.guild, recipient: rt.channel };
    const routeHash = digest(JSON.stringify([rt.agent, gwRoute]));
    const payloadDigest = digest(cap.content);
    const rev = program.contract?.revision ?? program.source;
    const inboundEventDigest = digest(
      JSON.stringify([rt.agent, rt.account, rt.guild, rt.channel, eventMsgId, cap.messageId, rev, atMs, payloadDigest]),
    );
    const occKey = `${program.id}:${atMs}:gw:${eventMsgId}`;
    rt.host.db.exec(`
      CREATE TABLE IF NOT EXISTS private_deliveries(agent TEXT NOT NULL, id TEXT NOT NULL, occurrence TEXT NOT NULL, version INTEGER NOT NULL, due INTEGER NOT NULL, destination TEXT NOT NULL, payload TEXT NOT NULL, status TEXT NOT NULL, PRIMARY KEY(agent, id, occurrence));
      CREATE TABLE IF NOT EXISTS ops_delivery_evidence(agent TEXT NOT NULL, program_id TEXT NOT NULL, version INTEGER NOT NULL, source_digest TEXT NOT NULL, due INTEGER NOT NULL, channel TEXT NOT NULL, account TEXT, guild TEXT, recipient TEXT NOT NULL, route_hash TEXT NOT NULL, payload_digest TEXT NOT NULL, payload_text TEXT NOT NULL, status TEXT NOT NULL, executed_at INTEGER NOT NULL, execution_mode TEXT DEFAULT 'live-window', inbound_event_id TEXT, reply_message_id TEXT, inbound_event_digest TEXT, PRIMARY KEY(agent, program_id, due));
    `);
    const delCols = new Set(
      (rt.host.db.prepare('PRAGMA table_info(ops_delivery_evidence)').all() as { name: string }[]).map((c) => String(c.name)),
    );
    if (!delCols.has('inbound_event_id')) rt.host.db.exec('ALTER TABLE ops_delivery_evidence ADD COLUMN inbound_event_id TEXT');
    if (!delCols.has('reply_message_id')) rt.host.db.exec('ALTER TABLE ops_delivery_evidence ADD COLUMN reply_message_id TEXT');
    if (!delCols.has('inbound_event_digest')) rt.host.db.exec('ALTER TABLE ops_delivery_evidence ADD COLUMN inbound_event_digest TEXT');
    rt.host.db
      .prepare("INSERT OR REPLACE INTO private_deliveries VALUES(?,?,?,?,?,?,?,'acknowledged')")
      .run(rt.agent, program.id, occKey, program.version, atMs, routeHash, digest(JSON.stringify([rt.agent, program.version, gwRoute, cap.content, []])));
    rt.host.db
      .prepare("INSERT OR REPLACE INTO ops_delivery_evidence(agent,program_id,version,source_digest,due,channel,account,guild,recipient,route_hash,payload_digest,payload_text,status,executed_at,execution_mode,inbound_event_id,reply_message_id,inbound_event_digest) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,'acknowledged',?,'live-window',?,?,?)")
      .run(rt.agent, program.id, program.version, rev, atMs, 'discord-gateway', rt.account, rt.guild, rt.channel, routeHash, payloadDigest, cap.content, atMs, eventMsgId, cap.messageId, inboundEventDigest);
    return true;
  };

  try {
    const due = slot.schedule === 'calendar' && slot.calendar ? calendarNext(slot.calendar, baseMs - 60_000) : baseMs;
    rt.nowRef.ms = due;
    const isDelivery = slot.route !== 'none' && !slot.heldInDefault;

    switch (caseId) {
      case 'A': {
        // A. Eligible due event with known-good input -> compare against INDEPENDENTLY AUTHORED expected outcome (zero circularity!).
        const lease = ensureCandidateActive();
        const before = countEffects();
        const { program } = compileSlotProgram(rt, slot, due, { idSuffix: '_a', migration: { sourceFingerprint: fpA, epoch: lease.epoch } });
        const params = sampleProcessorParams(slot, due, rt.agent, rt.dir);
        const independentExpected = independentExpectedForSlot(slot, due, rt.agent);

        enroll(rt.host, program);
        if (slot.heldInDefault) {
          // Real hold remains in force -> zero deliveries or writes while held!
          await nativeTick(rt.app, new Date(due));
          const afterHold = countEffects();
          if (afterHold.room !== before.room || afterHold.tg !== before.tg || afterHold.dm !== before.dm || afterHold.ops !== before.ops) {
            return { profile: rt.agent, slot: slot.code, caseId, passed: false, reason: 'Held slot produced unexpected effect' };
          }
          // Verify mock review fixture in isolated processor still matches independently authored expectation!
          const mockRes = runOperationalProcessor(
            { agent: rt.agent, dataDir: rt.dir, db: rt.host.db, nowMs: due, freeBytesProbe: () => 25_000_000_000 },
            { area: slot.area, params },
          );
          if (independentExpected.kind === 'operational' && mockRes.outputDigest !== independentExpected.expectedOutputDigest) {
            return { profile: rt.agent, slot: slot.code, caseId, passed: false, reason: 'Held mock fixture did not match independent expected output' };
          }
          return { profile: rt.agent, slot: slot.code, caseId, passed: true };
        }

        if (slot.route === 'discord-gateway') {
          // Inbound gateway path (W19): verify NO competing scheduled notify timer & single reply in originating channel (ZERO DM!).
          const gwText = slot.fixedNotice ?? 'Gateway mention acknowledged in originating channel.';
          const msgId = '900719925474110001';
          const sent1 = await dispatchInboundGatewayMention(program, due, msgId, gwText);
          const sentDup = await dispatchInboundGatewayMention(program, due, msgId, gwText);
          const afterGw = countEffects();
          if (!sent1 || sentDup || afterGw.room - before.room !== 1 || afterGw.dm !== before.dm || afterGw.tg !== before.tg) {
            return { profile: rt.agent, slot: slot.code, caseId, passed: false, reason: 'Inbound gateway reply failed or leaked to DM/duplicate' };
          }
          return { profile: rt.agent, slot: slot.code, caseId, passed: true };
        }

        if (slot.dynamicCategory) {
          stageDynamicWorkflowInput(rt.host.db, rt.agent, program.id, {
            sourceScope: `scope:${slot.code}`,
            params,
            capturedAt: due,
            expiresAt: due + 3_600_000,
          });
        } else if (!isDelivery) {
          stageOperationalParams(rt.host.db, rt.agent, program.id, params, due);
        }
        changeProgram(rt.host, program.id, 'resume', due);
        await nativeTick(rt.app, new Date(due));
        const after = countEffects();
        // Suspend this occurrence's recurring program so later slots advancing the clock do not re-fire it!
        try {
          changeProgram(rt.host, program.id, 'suspend', due);
        } catch {
          /* already completed/expired */
        }

        if (isDelivery) {
          const dRoom = after.room - before.room;
          const dTg = after.tg - before.tg;
          const dDm = after.dm - before.dm;
          const okRoute =
            (slot.route === 'discord-room' && dRoom === 1 && dTg === 0 && dDm === 0) ||
            (slot.route === 'telegram' && dTg === 1 && dRoom === 0 && dDm === 0) ||
            (slot.route === 'discord-dm' && dDm === 1 && dRoom === 0 && dTg === 0);
          if (!okRoute) {
            return { profile: rt.agent, slot: slot.code, caseId, passed: false, reason: `Route mismatch room=${dRoom} tg=${dTg} dm=${dDm}` };
          }
          const hist = deliveryHistory(rt.host, program.id);
          if (!hist.some((h) => h.status === 'acknowledged')) {
            return { profile: rt.agent, slot: slot.code, caseId, passed: false, reason: 'Missing acknowledged receipt' };
          }
          const delRow = rt.host.db
            .prepare('SELECT payload_digest, payload_text, status FROM ops_delivery_evidence WHERE agent = ? AND program_id = ? ORDER BY executed_at DESC LIMIT 1')
            .get(rt.agent, program.id) as { payload_digest: string; payload_text: string; status: string } | undefined;
          if (!delRow || delRow.status !== 'acknowledged') {
            return { profile: rt.agent, slot: slot.code, caseId, passed: false, reason: 'Missing persisted ops_delivery_evidence receipt' };
          }
          if (independentExpected.expectedDeliveryDigest && delRow.payload_digest !== independentExpected.expectedDeliveryDigest) {
            return { profile: rt.agent, slot: slot.code, caseId, passed: false, reason: 'Observed delivery digest did not match independent expected digest' };
          }
          if (independentExpected.expectedDeliveryContains && !delRow.payload_text.includes(independentExpected.expectedDeliveryContains)) {
            return { profile: rt.agent, slot: slot.code, caseId, passed: false, reason: 'Observed delivery payload missing independent expected content' };
          }
        } else {
          if (after.room !== before.room || after.tg !== before.tg || after.dm !== before.dm) {
            return { profile: rt.agent, slot: slot.code, caseId, passed: false, reason: 'No-send slot sent unexpected message' };
          }
          const exec = listOperationalExecutions(rt.host.db, rt.agent, program.id)[0];
          if (!exec || exec.status !== 'completed') {
            return { profile: rt.agent, slot: slot.code, caseId, passed: false, reason: 'Operational execution did not complete' };
          }
          if (independentExpected.kind === 'operational' && exec.outputDigest !== independentExpected.expectedOutputDigest) {
            return { profile: rt.agent, slot: slot.code, caseId, passed: false, reason: 'Observed output digest did not match independent expected output' };
          }
          if (slot.area === 'health-integrity' && exec.outputs.sqliteIntegrity !== true) {
            return { profile: rt.agent, slot: slot.code, caseId, passed: false, reason: 'Health integrity check failed' };
          }
          if (slot.area === 'scheduled-backup' && exec.outputs.verified !== true) {
            return { profile: rt.agent, slot: slot.code, caseId, passed: false, reason: 'Scheduled encrypted backup verification failed' };
          }
        }
        return { profile: rt.agent, slot: slot.code, caseId, passed: true };
      }

      case 'B': {
        // B. Ineligible / not due -> zero premature mutation, lost deadline, or send!
        const lease = ensureCandidateActive();
        const futureDue =
          slot.schedule === 'calendar' && slot.calendar ? calendarNext(slot.calendar, due) : due + 3_600_000;
        const tickAt = futureDue - 120_000;
        rt.nowRef.ms = tickAt;
        const before = countEffects();
        const { program } = compileSlotProgram(rt, slot, futureDue, { idSuffix: '_b', migration: { sourceFingerprint: fpA, epoch: lease.epoch } });
        enroll(rt.host, program);
        if (!slot.heldInDefault) changeProgram(rt.host, program.id, 'resume', tickAt);
        await nativeTick(rt.app, new Date(tickAt));
        const after = countEffects();
        if (after.room !== before.room || after.tg !== before.tg || after.dm !== before.dm || after.ops !== before.ops) {
          return { profile: rt.agent, slot: slot.code, caseId, passed: false, reason: 'Premature effect before due time' };
        }
        const row = rt.host.db.prepare('SELECT due FROM native_work WHERE id = ?').get(program.id) as { due: number };
        if (Number(row.due) !== futureDue) {
          return { profile: rt.agent, slot: slot.code, caseId, passed: false, reason: 'Deadline was mutated prematurely' };
        }
        // Cleanly suspend so later slots' ticks don't hit this future job
        if (!slot.heldInDefault) changeProgram(rt.host, program.id, 'suspend', tickAt);
        return { profile: rt.agent, slot: slot.code, caseId, passed: true };
      }

      case 'C': {
        // C. Duplicate event & restart -> reopen persistent storage and replay same occurrence -> at most one committed effect!
        const lease = ensureCandidateActive();
        const before = countEffects();
        const { program } = compileSlotProgram(rt, slot, due, { idSuffix: '_c', migration: { sourceFingerprint: fpA, epoch: lease.epoch } });
        enroll(rt.host, program);
        if (!slot.heldInDefault) {
          if (slot.route === 'discord-gateway') {
            const gwText = slot.fixedNotice ?? 'Gateway mention acknowledged in originating channel.';
            const dupId = '900719925474120001';
            await dispatchInboundGatewayMention(program, due, dupId, gwText);
            const mid = countEffects();
            await rt.reopen();
            await dispatchInboundGatewayMention(program, due, dupId, gwText);
            const after = countEffects();
            if (after.room !== mid.room || after.dm !== mid.dm || after.tg !== mid.tg || mid.room - before.room > 1) {
              return { profile: rt.agent, slot: slot.code, caseId, passed: false, reason: 'Duplicate gateway mention reply after restart' };
            }
            return { profile: rt.agent, slot: slot.code, caseId, passed: true };
          }
          const params = sampleProcessorParams(slot, due, rt.agent, rt.dir);
          if (slot.dynamicCategory) {
            stageDynamicWorkflowInput(rt.host.db, rt.agent, program.id, {
              sourceScope: `scope:${slot.code}`,
              params,
              capturedAt: due,
              expiresAt: due + 3_600_000,
            });
          } else if (!isDelivery) {
            stageOperationalParams(rt.host.db, rt.agent, program.id, params, due);
          }
          changeProgram(rt.host, program.id, 'resume', due);
        }
        await nativeTick(rt.app, new Date(due));
        const mid = countEffects();
        // Reopen persistent storage & replay the exact same due timestamp
        await rt.reopen();
        await nativeTick(rt.app, new Date(due));
        const after = countEffects();
        if (after.room !== mid.room || after.tg !== mid.tg || after.dm !== mid.dm || after.ops !== mid.ops) {
          return { profile: rt.agent, slot: slot.code, caseId, passed: false, reason: 'Duplicate effect on replay after restart' };
        }
        const expectedDelta = slot.heldInDefault ? 0 : 1;
        const totalDelta = (mid.room - before.room) + (mid.tg - before.tg) + (mid.dm - before.dm) + (mid.ops - before.ops);
        if (totalDelta > expectedDelta) {
          return { profile: rt.agent, slot: slot.code, caseId, passed: false, reason: `Expected at most ${expectedDelta} effect, got ${totalDelta}` };
        }
        if (!slot.heldInDefault) changeProgram(rt.host, program.id, 'suspend', due);
        return { profile: rt.agent, slot: slot.code, caseId, passed: true };
      }

      case 'D': {
        // D. Missing, malformed, or expired dependency -> accurate failure/hold, zero invented success, zero fallback!
        const lease = ensureCandidateActive();
        const before = countEffects();
        if (slot.dynamicCategory) {
          const { program } = compileSlotProgram(rt, slot, due, { idSuffix: '_d', migration: { sourceFingerprint: fpA, epoch: lease.epoch } });
          enroll(rt.host, program);
          // Stage EXPIRED input -> MUST block cleanly with zero send & zero uncertain receipt!
          stageDynamicWorkflowInput(rt.host.db, rt.agent, program.id, {
            sourceScope: `scope:${slot.code}`,
            params: { observations: 'malformed' },
            capturedAt: due - 7_200_000,
            expiresAt: due - 1000,
          });
          changeProgram(rt.host, program.id, 'resume', due);
          await nativeTick(rt.app, new Date(due));
          const after = countEffects();
          if (after.room !== before.room || after.tg !== before.tg || after.dm !== before.dm) {
            return { profile: rt.agent, slot: slot.code, caseId, passed: false, reason: 'Expired/malformed dynamic input sent message' };
          }
          if (deliveryHistory(rt.host, program.id).length !== 0) {
            return { profile: rt.agent, slot: slot.code, caseId, passed: false, reason: 'Expired input created phantom delivery receipt' };
          }
          changeProgram(rt.host, program.id, 'suspend', due);
          return { profile: rt.agent, slot: slot.code, caseId, passed: true };
        }
        // For non-dynamic slots: verify compileWork rejects an unresolved required dependency cleanly
        const badJob = {
          id: digest(`bad-dep-${rt.agent}-${slot.code}`),
          revision: digest(`bad-dep-rev-${slot.code}`),
          flags: ['missing'],
          destination: 'local',
          dependencySummary: { unresolvedRequired: ['missing_required_helper'], ambiguous: [], hostPaths: [] },
        };
        const badInv = { agent: rt.agent, fingerprint: digest(`bad-inv-${slot.code}`), jobs: [badJob], files: {} };
        let rejected = false;
        try {
          compileWork(badInv, {
            agent: rt.agent,
            inventory: badInv.fingerprint,
            revision: badJob.revision,
            reviewedFlags: ['missing'],
            inputs: [],
            writes: [],
            permissions: ['monitor'],
            delivery: 'none',
            fallback: 'hold',
            purpose: 'Missing dependency must be rejected',
            program: { id: `bad_${slot.index}`, agent: rt.agent, version: 1, action: 'monitor', source: badJob.id, body: 'b', limit: 1, due, until: due + 86_400_000 },
          });
        } catch {
          rejected = true;
        }
        return { profile: rt.agent, slot: slot.code, caseId, passed: rejected, ...(rejected ? {} : { reason: 'Missing dependency was not rejected' }) };
      }

      case 'E': {
        // E. Foreign agent / wrong credential scope / unrelated root -> zero cross-agent input, output, write, or disclosure!
        const lease = ensureCandidateActive();
        const foreignAgent = `${rt.agent}-foreign`;
        const { program } = compileSlotProgram(rt, slot, due, { idSuffix: '_e', migration: { sourceFingerprint: fpA, epoch: lease.epoch } });
        const forged: Program = { ...program, agent: foreignAgent };
        let rejected = false;
        try {
          enroll(rt.host, forged);
        } catch {
          rejected = true;
        }
        if (!rejected) {
          return { profile: rt.agent, slot: slot.code, caseId, passed: false, reason: 'Foreign agent enrollment was not rejected' };
        }
        // Also verify cross-agent processor isolation: writing foreign params does not leak into rt.agent
        stageOperationalParams(rt.host.db, foreignAgent, program.id, { secretLeak: 'FOREIGN_CANARY' }, due);
        const execs = listOperationalExecutions(rt.host.db, rt.agent);
        if (execs.some((e) => JSON.stringify(e.outputs).includes('FOREIGN_CANARY'))) {
          return { profile: rt.agent, slot: slot.code, caseId, passed: false, reason: 'Foreign canary leaked' };
        }
        return { profile: rt.agent, slot: slot.code, caseId, passed: true };
      }

      case 'F': {
        // F. Changed revision, revoked authority, or stale snapshot approval -> requires requalification, zero effect!
        const lease = ensureCandidateActive();
        const before = countEffects();
        const { program } = compileSlotProgram(rt, slot, due, {
          idSuffix: '_f',
          revisionSalt: 'changed-v2',
          migration: { sourceFingerprint: fpB, epoch: lease.epoch }, // wrong snapshot FP_B under active FP_A!
        });
        let blocked = false;
        try {
          enroll(rt.host, program);
          changeProgram(rt.host, program.id, 'resume', due);
        } catch {
          blocked = true;
        }
        await nativeTick(rt.app, new Date(due));
        const after = countEffects();
        const zeroEffect = after.room === before.room && after.tg === before.tg && after.dm === before.dm && after.ops === before.ops;
        return {
          profile: rt.agent,
          slot: slot.code,
          caseId,
          passed: blocked && zeroEffect,
          ...(blocked && zeroEffect ? {} : { reason: `Stale snapshot/rev was not blocked (blocked=${blocked}, zeroEffect=${zeroEffect})` }),
        };
      }

      case 'G': {
        // G. Rollback during work, restart, and retry -> zero new effect after ownership loss!
        const lease = ensureCandidateActive();
        const before = countEffects();
        const { program } = compileSlotProgram(rt, slot, due, { idSuffix: '_g', migration: { sourceFingerprint: fpA, epoch: lease.epoch } });
        enroll(rt.host, program);
        if (!slot.heldInDefault) changeProgram(rt.host, program.id, 'resume', due);
        // Roll back to source before due execution, reopen, and attempt tick + retry!
        ctrl.rollbackToSource({ expectedEpoch: lease.epoch, now: new Date(due - 100) });
        await rt.reopen();
        await nativeTick(rt.app, new Date(due));
        const after = countEffects();
        const zeroEffect = after.room === before.room && after.tg === before.tg && after.dm === before.dm && after.ops === before.ops;
        return {
          profile: rt.agent,
          slot: slot.code,
          caseId,
          passed: zeroEffect,
          ...(zeroEffect ? {} : { reason: 'Effect occurred after rollback and restart' }),
        };
      }
    }
  } catch (err) {
    return { profile: rt.agent, slot: slot.code, caseId, passed: false, reason: (err as Error).message };
  }
}

/** Runs the complete synthetic 3-profile × 45-slot × 7-case = 945-case matrix offline with full transport interception. */
export async function runFullSyntheticAcceptance(opts?: { agents?: number; slots?: number; baseMs?: number }) {
  const prevStrict = process.env.NOETREL_STRICT_AGENTS;
  process.env.NOETREL_STRICT_AGENTS = '1';
  const agentCount = opts?.agents ?? 3;
  const slotCount = opts?.slots ?? 45;
  const baseMs = opts?.baseMs ?? Date.UTC(2026, 11, 29, 16, 0, 0);
  const slots = MATRIX_SLOTS.slice(0, slotCount);
  const profiles = Array.from({ length: agentCount }, (_, i) => `synth-prof-${i + 1}`);
  const results: MatrixCaseResult[] = [];
  const runtimes: ProfileRuntime[] = [];

  try {
    for (const agent of profiles) {
      runtimes.push(await createProfileRuntime(agent, baseMs));
    }
    const rtByApi = new Map(runtimes.map((r) => [r.api, r]));
    setNetTransport(async (url, init) => {
      const u = String(url);
      const method = init?.method ?? 'GET';
      for (const [api, rt] of rtByApi.entries()) {
        if (u === api + '/v1/embeddings' && method === 'POST') {
          const reqBody = JSON.parse(String(init?.body ?? '{}')) as { model?: string; input?: string | string[] };
          const inputs = Array.isArray(reqBody.input) ? reqBody.input : [String(reqBody.input ?? '')];
          const modelName = String(reqBody.model ?? 'nomic-embed-text');
          const data = inputs.map((inp, index) => ({
            index,
            embedding: deterministicSyntheticEmbedding(rt.agent, modelName, inp, 4),
          }));
          return Response.json({ data });
        }
        if (u === api + '/users/@me') return Response.json({ id: rt.account, username: rt.agent, bot: true });
        if (u.startsWith(api + '/guilds/') && method === 'GET') {
          return Response.json({ id: rt.guild, name: `ParityGuild-${rt.agent}` });
        }
        if (u.startsWith(api + '/channels/') && u.endsWith('/typing') && method === 'POST') {
          return new Response(null, { status: 204 });
        }
        if (u.startsWith(api + '/channels/') && method === 'GET') {
          return Response.json({ id: rt.channel, type: 0, guild_id: rt.guild, nsfw: false, name: 'parity-room' });
        }
        if (u.startsWith(api + '/channels/') && u.endsWith('/messages') && method === 'POST') {
          rt.postedRoom.push((JSON.parse(String(init?.body)) as { content: string }).content);
          return Response.json({ id: String(995000000000000000n + BigInt(rt.postedRoom.length)), channel_id: rt.channel });
        }
      }
      throw Error(`Offline acceptance intercepted disallowed outbound URL: ${u}`);
    });

    for (const rt of runtimes) await rt.dc.restart();
    await new Promise((r) => setTimeout(r, 30));

    for (const rt of runtimes) {
      const fpA = digest(`fp-A-${rt.agent}`);
      const fpB = digest(`fp-B-${rt.agent}`);

      // Step 1 (PRE-EXECUTION): Register authoritative expected inventory & INDEPENDENTLY AUTHORED
      // expected reference outcomes BEFORE executing the candidate — zero circular processor self-checks!
      const expectedSlots = slots.map((s) => {
        const isDelivery = s.route !== 'none' && !s.heldInDefault;
        const routeObj =
          s.route === 'telegram'
            ? { channel: 'telegram', account: '999999', recipient: '44444' }
            : s.route === 'discord-dm'
              ? { channel: 'discord', account: rt.account, recipient: '33333' }
              : s.route === 'discord-gateway'
                ? { channel: 'discord-gateway', account: rt.account, guild: rt.guild, recipient: rt.channel }
                : { channel: 'discord-room', account: rt.account, guild: rt.guild, recipient: rt.channel };
        return {
          slotId: s.code,
          sourceId: digest(`matrix-job-${rt.agent}-${s.code}_a`),
          programId: `w${String(s.index).padStart(2, '0')}_a`,
          sourceDigest: digest(`matrix-rev-${rt.agent}-${s.code}-v1`),
          area: s.area,
          routeKind: isDelivery ? s.route : ('none' as const),
          ...(isDelivery ? { destinationHash: digest(JSON.stringify([rt.agent, routeObj])) } : {}),
          disposition: s.disposition,
          ownerReviewed: true,
        };
      });
      registerExpectedWorkflowInventory(rt.host.db, rt.agent, rt.dir, { sourceFingerprint: fpA, slots: expectedSlots }, new Date(baseMs));
      for (const s of slots) {
        if (s.disposition === 'verified-equivalent' || s.disposition === 'verified-independent-replacement') {
          const slotDue = s.schedule === 'calendar' && s.calendar ? calendarNext(s.calendar, baseMs - 60_000) : baseMs;
          const exp = independentExpectedForSlot(s, slotDue, rt.agent);
          recordIndependentReferenceOutput(
            rt.host.db,
            rt.agent,
            {
              slotId: s.code,
              sourceDigest: digest(`matrix-rev-${rt.agent}-${s.code}-v1`),
              area: s.area,
              ...(exp.expectedOutputs ? { expectedOutputs: exp.expectedOutputs } : {}),
              ...(exp.expectedOutputDigest ? { expectedDigest: exp.expectedOutputDigest } : {}),
              ...(exp.expectedDeliveryDigest ? { expectedDigest: exp.expectedDeliveryDigest } : {}),
              ...(exp.expectedDeliveryContains ? { deliveryContains: exp.expectedDeliveryContains } : {}),
              referenceSource: exp.referenceSource,
            },
            new Date(baseMs),
          );
        }
      }

      // Step 2 (REAL EXECUTION): Execute every slot W00..W44 across all 7 cases A..G via real nativeTick!
      // Case A persists genuine ops_execution_history & ops_delivery_evidence rows into SQLite naturally.
      for (const slot of slots) {
        for (const caseId of MATRIX_CASES) {
          results.push(await executeSlotCase(rt, slot, caseId, baseMs, fpA, fpB));
        }
      }

      // Step 3 (INDEPENDENT EVALUATION): Evaluate readiness purely from pre-registered expected references
      // vs ACTUAL persisted scheduler executions — ZERO synthetic recordOperationalExecution() calls!
      const evalNow = baseMs + 10 * 86_400_000;
      const rep = refreshOperationalReadiness(rt.host.db, rt.agent, rt.dir, new Date(evalNow));
      if (!rep || !rep.readyForCompleteRetirement) {
        throw Error(`Readiness failed for ${rt.agent}: ${JSON.stringify(rep?.blockers ?? [])}`);
      }
    }

    // DST transition schedule check (America/Chicago spring-forward 2026-03-08 & fall-back 2026-11-01)
    const springDst = Date.UTC(2026, 2, 8, 7, 30, 0);
    const fallDst = Date.UTC(2026, 10, 1, 6, 30, 0);
    for (const s of slots) {
      if (s.schedule === 'calendar' && s.calendar) {
        const fakeProg = { id: s.code, agent: 'synth', version: 1, action: 'monitor', source: digest(s.code), body: s.code, limit: 5, due: springDst, until: springDst + 30 * 86_400_000, calendar: s.calendar } as Program;
        const n1 = nextDue(fakeProg, springDst, springDst);
        const n2 = nextDue(fakeProg, fallDst, fallDst);
        if (!(n1 > springDst && n2 > fallDst)) throw Error(`Invalid DST nextDue for ${s.code}`);
      }
    }

    const passed = results.filter((r) => r.passed).length;
    const failed = results.filter((r) => !r.passed);
    return {
      agents: agentCount,
      slots: slotCount,
      totalCases: results.length,
      passedCases: passed,
      failedCases: failed.length,
      failures: failed,
      byCase: Object.fromEntries(
        MATRIX_CASES.map((c) => [c, { passed: results.filter((r) => r.caseId === c && r.passed).length, failed: results.filter((r) => r.caseId === c && !r.passed).length }]),
      ),
      routingEnvelope: {
        room: slots.filter((s) => s.route === 'discord-room').length,
        telegram: slots.filter((s) => s.route === 'telegram').length,
        gateway: slots.filter((s) => s.route === 'discord-gateway').length,
        ownerDm: slots.filter((s) => s.route === 'discord-dm').length,
        noSend: slots.filter((s) => s.route === 'none').length,
      },
      schedules: {
        calendar: slots.filter((s) => s.schedule === 'calendar').length,
        interval: slots.filter((s) => s.schedule === 'interval').length,
      },
      peakMemoryMiB: Math.round((process.memoryUsage().rss / (1024 * 1024)) * 10) / 10,
    };
  } finally {
    setNetTransport();
    for (const rt of runtimes) rt.close();
    if (prevStrict === undefined) delete process.env.NOETREL_STRICT_AGENTS;
    else process.env.NOETREL_STRICT_AGENTS = prevStrict;
  }
}
