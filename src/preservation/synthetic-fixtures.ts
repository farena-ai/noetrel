// Synthetic-only time-relative fixture preparation utility for time-sensitive replay workflows.
//
// Hard safety guarantees:
// - Strictly synthetic-only: rejects any attempt to supply or retime real archived observations.
// - Computes and deep-freezes independent expected results BEFORE replay (zero circularity).
// - Preserves all real expiry rules and NEVER overrides the real wall observation clock.
// - NEVER treats silence (an expired or ineligible window producing zero deliveries) as an
//   acknowledged send.
import type { DynamicDeliveryCategory } from './dynamic-delivery.ts';
import type { OfflineProviderInputsFile } from './offline-rehearsal.ts';
import { digest } from './vault.ts';

export type TimeSensitiveReplayCategory =
  | 'local-conditions'
  | 'event-collection'
  | 'calendar-planning'
  | 'reminder-eligibility'
  | 'session-window';

export const CORE_TIME_SENSITIVE_CATEGORIES: readonly TimeSensitiveReplayCategory[] = [
  'local-conditions',
  'event-collection',
  'calendar-planning',
  'reminder-eligibility',
];

export type SyntheticWindowMode = 'fresh' | 'expired';

export interface SyntheticDbSeedRows {
  readonly reminders?: readonly { readonly id: string; readonly dueAt: string; readonly doneAt: string | null }[];
  readonly conversations?: readonly { readonly id: string; readonly title: string; readonly updatedAt: string }[];
  readonly messages?: readonly { readonly id: number; readonly conversationId: string; readonly role: 'user' | 'assistant'; readonly content: string; readonly createdAt: string }[];
}

export interface PrepareTimeRelativeFixtureOptions {
  /** Must be explicitly true to enforce synthetic-only usage. */
  syntheticOnly: true;
  /** Strictly synthetic isolated agent identifier. */
  agent: string;
  /** Time-sensitive operational category. */
  category: TimeSensitiveReplayCategory;
  /** Planned occurrence timestamp (epoch ms) around which synthetic relative windows are computed. */
  plannedOccurrenceMs: number;
  /** Whether to synthesize an active ('fresh') or expired/ineligible ('expired') window. */
  mode: SyntheticWindowMode;
  /** Optional deterministic tag to differentiate multiple synthetic cases. */
  caseTag?: string;
  /** Optional dynamic delivery category when preparing a dynamic-delivery slot (e.g. 'weather-warning' | 'traffic-alert' | 'local-news-summary' | 'calendar-update'). */
  dynamicCategory?: DynamicDeliveryCategory;
  /** Optional dynamic source scope bound to the workflow policy. */
  sourceScope?: string;
  /** Explicitly forbidden fields — supplying any archived/real observation input fails closed. */
  archivedObservation?: never;
  realRecord?: never;
  retimeRealObservation?: never;
  overrideWallClock?: never;
}

export interface FrozenTimeRelativeExpected {
  readonly area: TimeSensitiveReplayCategory;
  readonly mode: SyntheticWindowMode;
  readonly plannedOccurrenceMs: number;
  readonly frozenBeforeReplay: true;
  readonly expectedOutputs: Readonly<Record<string, unknown>>;
  readonly expectedOutputDigest: string;
  readonly expectedDeliveryOutcome: 'acknowledged' | 'silent-no-delivery';
  readonly expectedDeliveryCount: 0 | 1;
  readonly expectedDeliveryContains?: string;
  readonly silenceCountsAsAcknowledged: false;
  readonly expiryRulesPreserved: true;
  readonly realObservationClockOverridden: false;
  readonly referenceSource: string;
}

export interface PreparedTimeRelativeSyntheticFixture {
  readonly format: 'noetrel-synthetic-time-relative-fixture/1';
  readonly syntheticOnly: true;
  readonly agent: string;
  readonly category: TimeSensitiveReplayCategory;
  readonly mode: SyntheticWindowMode;
  readonly plannedOccurrenceMs: number;
  readonly processorParams: Readonly<Record<string, unknown>>;
  readonly providerSlotInput: Readonly<OfflineProviderInputsFile['bySlotId'][string]>;
  readonly syntheticDbSeed?: Readonly<SyntheticDbSeedRows>;
  readonly expected: FrozenTimeRelativeExpected;
}

function deepFreeze<T>(value: T): Readonly<T> {
  if (value && typeof value === 'object') {
    Object.freeze(value);
    for (const v of Object.values(value as Record<string, unknown>)) {
      if (v && typeof v === 'object' && !Object.isFrozen(v)) deepFreeze(v);
    }
  }
  return value as Readonly<T>;
}

const FORBIDDEN_REAL_DATA_KEYS = [
  'archivedObservation',
  'archivedObservations',
  'realRecord',
  'realRecords',
  'realSourcePath',
  'retimeRealObservation',
  'overrideWallClock',
  'sourceArchivePath',
  'hermesSnapshot',
];

/**
 * Prepares a strictly synthetic, time-relative fixture around `plannedOccurrenceMs` for either
 * a `fresh` or `expired` event window and computes its deep-frozen independent expected results
 * BEFORE any processor or scheduler replay runs.
 *
 * Never accepts or retimes real archived observations, never overrides wall observation clocks,
 * never weakens expiry semantics, and never counts silence as an acknowledged send.
 */
export function prepareTimeRelativeSyntheticFixture(
  opts: PrepareTimeRelativeFixtureOptions,
): PreparedTimeRelativeSyntheticFixture {
  if (!opts || typeof opts !== 'object') throw Error('Synthetic fixture options required');
  if (opts.syntheticOnly !== true) {
    throw Error('Time-relative fixture utility is strictly synthetic-only (syntheticOnly: true required)');
  }
  const raw = opts as unknown as Record<string, unknown>;
  for (const forbidden of FORBIDDEN_REAL_DATA_KEYS) {
    if (raw[forbidden] !== undefined) {
      throw Error(`Refusing to accept or retime real/archived data (${forbidden} is forbidden in synthetic fixture preparation)`);
    }
  }
  if (!opts.agent || !/^[a-z0-9-]{4,40}$/.test(opts.agent)) {
    throw Error(`Invalid synthetic agent id: ${opts.agent}`);
  }
  if (!Number.isSafeInteger(opts.plannedOccurrenceMs) || opts.plannedOccurrenceMs <= 0) {
    throw Error('plannedOccurrenceMs must be a positive epoch millisecond integer');
  }
  if (opts.mode !== 'fresh' && opts.mode !== 'expired') {
    throw Error(`Unsupported synthetic window mode: ${String(opts.mode)}`);
  }

  const tag = (opts.caseTag ?? `${opts.category}-${opts.mode}`).replace(/[^a-zA-Z0-9._-]/g, '-');
  const t0 = opts.plannedOccurrenceMs;
  const isFresh = opts.mode === 'fresh';

  let processorParams: Record<string, unknown>;
  let providerSlotInput: OfflineProviderInputsFile['bySlotId'][string];
  let syntheticDbSeed: SyntheticDbSeedRows | undefined;
  let expectedOutputs: Record<string, unknown>;
  let expectedDeliveryOutcome: 'acknowledged' | 'silent-no-delivery' = 'silent-no-delivery';
  let expectedDeliveryCount: 0 | 1 = 0;
  let expectedDeliveryContains: string | undefined;

  switch (opts.category) {
    case 'local-conditions': {
      const obsId = `syn-obs-${opts.agent}-${tag}`;
      const srcId = `syn-src-${tag}`;
      const title = isFresh
        ? `Synthetic ${tag} active advisory`
        : `Synthetic ${tag} expired advisory`;
      const beginTime = isFresh ? t0 - 5 * 60_000 : t0 - 4 * 3_600_000;
      const endTime = isFresh ? t0 + 2 * 3_600_000 : t0 - 5 * 60_000;
      processorParams = {
        area: { latitude: 39.1, longitude: -94.58, radiusMeters: 50_000 },
        observations: [
          {
            id: obsId,
            sourceId: srcId,
            title,
            latitude: 39.1,
            longitude: -94.58,
            active: true,
            verified: true,
            beginTime,
            endTime,
          },
        ],
      };
      const dynCat = opts.dynamicCategory ?? 'weather-warning';
      providerSlotInput = {
        dynamicInput: {
          category: dynCat,
          sourceScope: opts.sourceScope ?? `scope:${tag}`,
          params: processorParams,
          expiresInMs: 7_200_000,
        },
      };
      expectedOutputs = {
        eligible: isFresh ? [{ id: obsId, sourceId: srcId, title }] : [],
        suppressedDuplicate: 0,
        rateLimited: 0,
        outOfRange: 0,
        expired: isFresh ? 0 : 1,
      };
      if (isFresh) {
        expectedDeliveryOutcome = 'acknowledged';
        expectedDeliveryCount = 1;
        expectedDeliveryContains = title;
      } else {
        // Expired dynamic window MUST stay silent and NEVER count silence as acknowledged!
        expectedDeliveryOutcome = 'silent-no-delivery';
        expectedDeliveryCount = 0;
      }
      break;
    }

    case 'event-collection': {
      const evId = `syn-ev-${opts.agent}-${tag}`;
      const observedAt = isFresh ? t0 - 10 * 60_000 : t0 - 4 * 3_600_000;
      const ttlMs = isFresh ? 2 * 3_600_000 : 60 * 60_000;
      processorParams = {
        events: [
          {
            id: evId,
            observedAt,
            ttlMs,
            body: { kind: 'synthetic-event', tag, mode: opts.mode },
          },
        ],
      };
      providerSlotInput = { processorParams };
      expectedOutputs = {
        inserted: 1,
        deduped: 0,
        expired: isFresh ? 0 : 1,
        activeCount: isFresh ? 1 : 0,
        nextCursor: observedAt,
      };
      break;
    }

    case 'calendar-planning': {
      const evId = `syn-cal-${opts.agent}-${tag}`;
      const title = isFresh ? `Synthetic ${tag} upcoming briefing` : `Synthetic ${tag} past briefing`;
      const startMs = isFresh ? t0 + 2 * 3_600_000 : t0 - 4 * 3_600_000;
      const endMs = isFresh ? t0 + 3 * 3_600_000 : t0 - 3 * 3_600_000;
      const eventObj = { id: evId, title, startMs, endMs };
      const upcoming = isFresh ? [eventObj] : [];
      const conflicts: [string, string][] = [];
      const localDay = new Date(t0).toISOString().slice(0, 10);
      const planDigest = digest(JSON.stringify({ upcoming, conflicts }));
      const summaryText = `Daily schedule (${localDay}): ${upcoming.length} upcoming event(s), ${conflicts.length} conflict(s).`;
      processorParams = {
        horizonHours: 24,
        events: [eventObj],
      };
      if (opts.dynamicCategory) {
        providerSlotInput = {
          dynamicInput: {
            category: opts.dynamicCategory,
            sourceScope: opts.sourceScope ?? `scope:${tag}`,
            params: processorParams,
            expiresInMs: 7_200_000,
          },
        };
        expectedDeliveryOutcome = 'acknowledged';
        expectedDeliveryCount = 1;
        expectedDeliveryContains = summaryText;
      } else {
        providerSlotInput = { processorParams };
      }
      expectedOutputs = {
        upcomingCount: upcoming.length,
        conflicts,
        planDigest,
        summaryText,
      };
      break;
    }

    case 'reminder-eligibility': {
      const remId = `syn-rem-${opts.agent}-${tag}`;
      const convId = `syn-conv-${opts.agent}-${tag}`;
      const thresholdMs = 30 * 60_000;
      const dueAt = new Date(isFresh ? t0 - 10 * 60_000 : t0 + 2 * 3_600_000).toISOString();
      const msgAt = new Date(isFresh ? t0 - 45 * 60_000 : t0 - 5 * 60_000).toISOString();
      processorParams = {
        quietNow: false,
        unansweredThresholdMs: thresholdMs,
      };
      providerSlotInput = { processorParams };
      syntheticDbSeed = {
        reminders: [{ id: remId, dueAt, doneAt: null }],
        conversations: [{ id: convId, title: `Synthetic ${tag}`, updatedAt: msgAt }],
        messages: [{ id: 9001, conversationId: convId, role: 'user', content: `Synthetic unanswered check (${opts.mode})`, createdAt: msgAt }],
      };
      expectedOutputs = {
        dueReminders: isFresh ? [remId] : [],
        unansweredConversations: isFresh ? [convId] : [],
        quietSuppressed: false,
      };
      break;
    }

    case 'session-window': {
      const convId = `syn-sess-${opts.agent}-${tag}`;
      const windowHours = 48;
      const updatedAt = new Date(isFresh ? t0 - 2 * 3_600_000 : t0 - 72 * 3_600_000).toISOString();
      processorParams = { windowHours };
      providerSlotInput = { processorParams };
      syntheticDbSeed = {
        conversations: [{ id: convId, title: `Synthetic session ${tag}`, updatedAt }],
        messages: [{ id: 9002, conversationId: convId, role: 'user', content: `Synthetic window note (${opts.mode})`, createdAt: updatedAt }],
      };
      const sessions = isFresh ? [{ id: convId, messages: 1, updatedAt }] : [];
      expectedOutputs = {
        windowCount: sessions.length,
        messageCount: isFresh ? 1 : 0,
        sessions,
        checksum: digest(JSON.stringify(sessions)),
      };
      break;
    }

    default:
      throw Error(`Unsupported time-sensitive replay category: ${String(opts.category)}`);
  }

  const expectedOutputDigest = digest(JSON.stringify({ area: opts.category, agent: opts.agent, outputs: expectedOutputs }));
  const result: PreparedTimeRelativeSyntheticFixture = {
    format: 'noetrel-synthetic-time-relative-fixture/1',
    syntheticOnly: true,
    agent: opts.agent,
    category: opts.category,
    mode: opts.mode,
    plannedOccurrenceMs: t0,
    processorParams,
    providerSlotInput,
    ...(syntheticDbSeed ? { syntheticDbSeed } : {}),
    expected: {
      area: opts.category,
      mode: opts.mode,
      plannedOccurrenceMs: t0,
      frozenBeforeReplay: true,
      expectedOutputs,
      expectedOutputDigest,
      expectedDeliveryOutcome,
      expectedDeliveryCount,
      ...(expectedDeliveryContains ? { expectedDeliveryContains } : {}),
      silenceCountsAsAcknowledged: false,
      expiryRulesPreserved: true,
      realObservationClockOverridden: false,
      referenceSource: `synthetic-time-relative:${opts.category}:${opts.mode}:${tag}`,
    },
  };

  return deepFreeze(result);
}

/**
 * Convenience helper preparing paired `fresh` and `expired` synthetic fixtures for all four
 * core time-sensitive replay categories (`local-conditions`, `event-collection`,
 * `calendar-planning`, `reminder-eligibility`) with frozen independent expectations computed
 * strictly before replay.
 */
export function prepareAllTimeSensitiveSyntheticFixtures(opts: {
  syntheticOnly: true;
  agent: string;
  plannedOccurrenceMs: number;
}): Readonly<Record<TimeSensitiveReplayCategory, Readonly<{ fresh: PreparedTimeRelativeSyntheticFixture; expired: PreparedTimeRelativeSyntheticFixture }>>> {
  if (opts.syntheticOnly !== true) {
    throw Error('prepareAllTimeSensitiveSyntheticFixtures is strictly synthetic-only');
  }
  const categories: TimeSensitiveReplayCategory[] = [
    'local-conditions',
    'event-collection',
    'calendar-planning',
    'reminder-eligibility',
    'session-window',
  ];
  const out = {} as Record<
    TimeSensitiveReplayCategory,
    Readonly<{ fresh: PreparedTimeRelativeSyntheticFixture; expired: PreparedTimeRelativeSyntheticFixture }>
  >;
  for (const category of categories) {
    out[category] = Object.freeze({
      fresh: prepareTimeRelativeSyntheticFixture({
        syntheticOnly: true,
        agent: opts.agent,
        category,
        plannedOccurrenceMs: opts.plannedOccurrenceMs,
        mode: 'fresh',
      }),
      expired: prepareTimeRelativeSyntheticFixture({
        syntheticOnly: true,
        agent: opts.agent,
        category,
        plannedOccurrenceMs: opts.plannedOccurrenceMs,
        mode: 'expired',
      }),
    });
  }
  return Object.freeze(out);
}
