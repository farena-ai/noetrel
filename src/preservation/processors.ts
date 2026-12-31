// 9.4.2 Priority 2: Reusable, per-agent native operational workflow processors.
// Strictly isolated per agent (never executes imported code, never reads another agent's database or files).
// Every processor declares all 12 operational contract dimensions and produces deterministic, auditable outputs.
import { createHash } from 'node:crypto';
import { existsSync, lstatSync, readdirSync, readFileSync, statfsSync, statSync } from 'node:fs';
import { join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { checkAgentRoot, strictAgents } from '../agent-boundary.ts';
import { runScheduledAgentBackup, sha256FileBounded } from './agent-backup.ts';
import type { Program } from './programs.ts';
import { digest } from './vault.ts';

export type OperationalArea =
  | 'recall-partition'
  | 'embedding-index'
  | 'host-binding-audit'
  | 'session-window'
  | 'memory-consolidation'
  | 'event-collection'
  | 'research-verification'
  | 'website-monitor'
  | 'local-conditions'
  | 'reminder-eligibility'
  | 'calendar-planning'
  | 'health-integrity'
  | 'scheduled-backup'
  | 'discord-mentions'
  | 'telegram-owner'
  | 'provenance-audit'
  | 'identity-proposal'
  | 'usage-summary'
  | 'voice-context'
  | 'archive-index';

export interface OperationalContract {
  area: OperationalArea;
  category: 'model-dependent' | 'state-dependent' | 'network-dependent' | 'host-dependent' | 'legacy-replacement';
  requiredInputs: readonly string[];
  credentialsAndPermissions: readonly string[];
  sourceDependencyBindings: readonly string[];
  processingBehavior: string;
  databaseEffects: readonly string[];
  expectedOutputs: readonly string[];
  destinationRequirements: string;
  scheduleSemantics: string;
  retryAndRecovery: string;
  duplicatePrevention: string;
  rollbackRequirements: string;
  agentIsolation: string;
}

export const OPERATIONAL_CONTRACTS: Record<OperationalArea, OperationalContract> = {
  'recall-partition': {
    area: 'recall-partition',
    category: 'state-dependent',
    requiredInputs: ['agent.db:memories', 'partitionWindowDays'],
    credentialsAndPermissions: ['agent-local-sqlite-rw'],
    sourceDependencyBindings: ['agent.store.db'],
    processingBehavior: 'Partitions active non-superseded agent memories into deterministic recency and kind buckets in ops_recall_partitions.',
    databaseEffects: ['upsert ops_recall_partitions'],
    expectedOutputs: ['partitionCounts', 'totalActive', 'checksum'],
    destinationRequirements: 'local-only (no outbound delivery)',
    scheduleSemantics: 'idempotent interval or calendar timer',
    retryAndRecovery: 'transactional rebuild per run; safe on restart',
    duplicatePrevention: 'keyed by (agent, partition_key)',
    rollbackRequirements: 'delete or replace ops_recall_partitions rows for run',
    agentIsolation: 'strictly scoped to agent dataDir and sara.db',
  },
  'embedding-index': {
    area: 'embedding-index',
    category: 'model-dependent',
    requiredInputs: ['agent.db:memories', 'agent.db:memory_vectors', 'embeddingModel', 'embeddingScope'],
    credentialsAndPermissions: ['agent-local-sqlite-rw', 'agent-own-embedding-endpoint'],
    sourceDependencyBindings: ['src/embeddings.ts:MemoryVectors', 'agent.store.db:memory_vectors'],
    processingBehavior: 'Drives and audits the separate per-agent embedding worker over active non-superseded memories; detects edited notes, model/endpoint changes, and missing bindings (recall partition counts cannot substitute for indexing).',
    databaseEffects: ['upsert memory_vectors via MemoryVectors.index()'],
    expectedOutputs: ['complete', 'status', 'model', 'indexedCount', 'totalCandidates', 'pendingCount', 'excludedSuperseded', 'workerScheduled', 'checksum'],
    destinationRequirements: 'local agent vector index only',
    scheduleSemantics: 'per-agent background worker (everyJob embeddings) + scheduled audit',
    retryAndRecovery: 'retries transient 503/timeout cleanly on next tick; persists vector signatures across restart',
    duplicatePrevention: 'primary key memory_id with endpoint+model+content signature',
    rollbackRequirements: 're-index vectors from surviving memories without mutating memory rows',
    agentIsolation: 'separate MemoryVectors instance, settings route, and sara.db per companion',
  },
  'host-binding-audit': {
    area: 'host-binding-audit',
    category: 'host-dependent',
    requiredInputs: ['mode', 'bindings[{kind, agent, path, expectedSha256, expectedRevision, currentRevision}]'],
    credentialsAndPermissions: ['read-only-host-binding-check (never executes legacy scripts or opens Messages)'],
    sourceDependencyBindings: ['src/preservation/processors.ts:host-binding-audit'],
    processingBehavior: 'Verifies explicit replacement contracts for W04 (source-inspection-only vs full memory maintenance) and W27 (installed utility detection vs service operation) using strictly read-only SHA-256 and revision checks.',
    databaseEffects: ['upsert ops_archive_index (when relativeDirs inspected)'],
    expectedOutputs: ['contractScope', 'verifiedCapabilities', 'unsupportedCapabilities', 'bindingResults', 'allBindingsValid', 'subjectToFinalAuthorizedAcceptance', 'checksum'],
    destinationRequirements: 'local audit report only (no execution or outbound delivery)',
    scheduleSemantics: 'calendar or on-demand audit',
    retryAndRecovery: 'stateless read-only digest verification',
    duplicatePrevention: 'deterministic binding digest',
    rollbackRequirements: 'read-only against host files',
    agentIsolation: 'rejects wrong-agent bindings and symlink escapes; strictly scoped to requesting agent',
  },
  'session-window': {
    area: 'session-window',
    category: 'state-dependent',
    requiredInputs: ['agent.db:conversations', 'agent.db:messages', 'windowHours'],
    credentialsAndPermissions: ['agent-local-sqlite-rw'],
    sourceDependencyBindings: ['agent.store.db'],
    processingBehavior: 'Summarizes active non-private, non-partner conversation windows while excluding forgotten messages.',
    databaseEffects: ['upsert ops_session_windows'],
    expectedOutputs: ['windowCount', 'messageCount', 'sessions', 'checksum'],
    destinationRequirements: 'local-only (no outbound delivery)',
    scheduleSemantics: 'idempotent sliding-window timer',
    retryAndRecovery: 'deterministic recompute on restart',
    duplicatePrevention: 'keyed by (agent, conversation_id)',
    rollbackRequirements: 'restore prior ops_session_windows snapshot',
    agentIsolation: 'reads only this agent store; excludes partner/private/forgotten items',
  },
  'memory-consolidation': {
    area: 'memory-consolidation',
    category: 'model-dependent',
    requiredInputs: ['agent.db:memories', 'staleDays'],
    credentialsAndPermissions: ['agent-local-sqlite-rw', 'review-proposal-only'],
    sourceDependencyBindings: ['agent.store.db'],
    processingBehavior: 'Detects duplicate normalized memories and stale candidates; stages review proposals without deleting any memory.',
    databaseEffects: ['insert ops_retention_proposals (never deletes memories)'],
    expectedOutputs: ['duplicateGroups', 'staleCandidates', 'stagedProposals', 'deletedCount'],
    destinationRequirements: 'review-only (zero destructive deletion without owner approval)',
    scheduleSemantics: 'calendar or daily timer',
    retryAndRecovery: 'deduplicated proposal hashes prevent duplicate review items',
    duplicatePrevention: 'unique proposal_key per (agent, memory_id, reason)',
    rollbackRequirements: 'drop pending proposals; source memories untouched',
    agentIsolation: 'strictly scoped to requesting agent memories',
  },
  'event-collection': {
    area: 'event-collection',
    category: 'network-dependent',
    requiredInputs: ['events[]', 'maxCacheAgeMs', 'cursor'],
    credentialsAndPermissions: ['reviewed-source-snapshots'],
    sourceDependencyBindings: ['ops_event_cache'],
    processingBehavior: 'Ingests structured event snapshots, deduplicates by stable event ID, expires stale cache entries, and advances cursor.',
    databaseEffects: ['upsert ops_event_cache', 'prune expired ops_event_cache'],
    expectedOutputs: ['inserted', 'deduped', 'expired', 'activeCount', 'nextCursor'],
    destinationRequirements: 'local-cache or reviewed dynamic delivery downstream',
    scheduleSemantics: 'interval timer with completion anchor',
    retryAndRecovery: 'idempotent event_id primary key; cursor advances only after commit',
    duplicatePrevention: 'primary key (agent, event_id)',
    rollbackRequirements: 'restore prior ops_event_cache and cursor',
    agentIsolation: 'partitioned by agent id in agent database',
  },
  'research-verification': {
    area: 'research-verification',
    category: 'network-dependent',
    requiredInputs: ['items[]', 'requiredEvidenceFields', 'topics[]'],
    credentialsAndPermissions: ['reviewed-evidence-verifier'],
    sourceDependencyBindings: ['ops_research_queue'],
    processingBehavior: 'Verifies candidate research items against category/topic filters and independent supporting evidence; holds incomplete items for review.',
    databaseEffects: ['upsert ops_research_queue'],
    expectedOutputs: ['verified', 'heldIncomplete', 'rejected', 'checksum'],
    destinationRequirements: 'review-only or reviewed report summary',
    scheduleSemantics: 'calendar or interval timer',
    retryAndRecovery: 're-evaluates deterministically by item digest',
    duplicatePrevention: 'keyed by (agent, item_digest)',
    rollbackRequirements: 'mark unapproved queue entries withdrawn',
    agentIsolation: 'isolated per agent store; zero shared research queue',
  },
  'website-monitor': {
    area: 'website-monitor',
    category: 'network-dependent',
    requiredInputs: ['targets[{id, url, status, text, verified, challengeDetected}]'],
    credentialsAndPermissions: ['reviewed-url-allowlist'],
    sourceDependencyBindings: ['ops_website_digests'],
    processingBehavior: 'Computes UTF-8 SHA-256 digests, rejects challenge/error pages without overwriting baseline, and preserves BOTH previous and new digests on verified change.',
    databaseEffects: ['upsert ops_website_digests (preserves previous_digest + current_digest + history)'],
    expectedOutputs: ['unchanged', 'changed', 'degraded', 'preservedHistoryCount'],
    destinationRequirements: 'local state + optional reviewed dynamic website-update delivery',
    scheduleSemantics: 'interval timer with backoff on HTTP errors',
    retryAndRecovery: 'inaccessible pages preserve previous valid state',
    duplicatePrevention: 'change alerts deduplicated per (agent, target_id, current_digest)',
    rollbackRequirements: 'restore previous_digest as active baseline',
    agentIsolation: 'isolated per agent database',
  },
  'local-conditions': {
    area: 'local-conditions',
    category: 'network-dependent',
    requiredInputs: ['area{latitude,longitude,radiusMeters}', 'observations[]', 'supplementalSources[]', 'minSourceSpacingMs'],
    credentialsAndPermissions: ['reviewed-feed-sources'],
    sourceDependencyBindings: ['ops_condition_alerts'],
    processingBehavior: 'Filters traffic, weather, and local news by geofence radius, active validity window, verified publisher, supplemental source policy, and provider rate-limit pacing.',
    databaseEffects: ['upsert ops_condition_alerts', 'upsert ops_source_pacing'],
    expectedOutputs: ['eligible', 'suppressedDuplicate', 'rateLimited', 'outOfRange', 'expired'],
    destinationRequirements: 'reviewed dynamic delivery (weather-warning / traffic-alert / local-news-summary)',
    scheduleSemantics: 'interval timer respecting per-source spacing',
    retryAndRecovery: 'pacing table survives restart; duplicate alert ids never re-fire',
    duplicatePrevention: 'keyed by (agent, alert_id, revision_digest)',
    rollbackRequirements: 'clear unconfirmed alert staging rows',
    agentIsolation: 'per-agent geofence, pacing, and dedup state',
  },
  'reminder-eligibility': {
    area: 'reminder-eligibility',
    category: 'state-dependent',
    requiredInputs: ['nowMs', 'quietHours', 'unansweredThresholdMs'],
    credentialsAndPermissions: ['agent-local-sqlite-r'],
    sourceDependencyBindings: ['agent.store.db:reminders', 'agent.store.db:messages'],
    processingBehavior: 'Determines due reminders and unanswered owner messages while respecting quiet hours and already-acknowledged records.',
    databaseEffects: ['read-only evaluation + ops_reminder_checks audit row'],
    expectedOutputs: ['dueReminders', 'unansweredConversations', 'quietSuppressed'],
    destinationRequirements: 'local-only or reviewed owner notification',
    scheduleSemantics: 'short interval timer',
    retryAndRecovery: 'pure evaluation against current store state',
    duplicatePrevention: 'tracks acknowledged reminder IDs and last message IDs',
    rollbackRequirements: 'no destructive mutation performed',
    agentIsolation: 'reads only requesting agent reminders and conversations',
  },
  'calendar-planning': {
    area: 'calendar-planning',
    category: 'model-dependent',
    requiredInputs: ['events[]', 'horizonHours', 'timeZone'],
    credentialsAndPermissions: ['agent-own-calendar-or-planner'],
    sourceDependencyBindings: ['ops_daily_plans'],
    processingBehavior: 'Builds daily schedule agenda, detects overlapping time conflicts, and emits deterministic preparation checklist.',
    databaseEffects: ['upsert ops_daily_plans'],
    expectedOutputs: ['upcomingCount', 'conflicts', 'planDigest', 'summaryText'],
    destinationRequirements: 'local planner or reviewed dynamic calendar-update delivery',
    scheduleSemantics: 'daily calendar timer in agent timezone',
    retryAndRecovery: 'idempotent per (agent, local_day)',
    duplicatePrevention: 'primary key (agent, local_day)',
    rollbackRequirements: 'delete or replace ops_daily_plans row',
    agentIsolation: 'never reads another companion calendar or planner',
  },
  'health-integrity': {
    area: 'health-integrity',
    category: 'host-dependent',
    requiredInputs: ['minFreeBytes'],
    credentialsAndPermissions: ['agent-local-sqlite-r', 'fs-statfs-r'],
    sourceDependencyBindings: ['agent.store.db', 'agent.dataDir'],
    processingBehavior: 'Runs PRAGMA integrity_check(1), inspects WAL/DB byte sizes, table counts, pending failures, and filesystem disk headroom.',
    databaseEffects: ['insert ops_health_snapshots'],
    expectedOutputs: ['sqliteIntegrity', 'dbBytes', 'walBytes', 'freeBytes', 'headroomOk', 'tableCounts'],
    destinationRequirements: 'local health report or reviewed weekly-report delivery',
    scheduleSemantics: 'periodic interval timer',
    retryAndRecovery: 'read-only probe with append-only snapshot',
    duplicatePrevention: 'bounded snapshot retention per agent',
    rollbackRequirements: 'no state mutation beyond health log',
    agentIsolation: 'checks only requesting agent root and store',
  },
  'scheduled-backup': {
    area: 'scheduled-backup',
    category: 'host-dependent',
    requiredInputs: ['backupConfig', 'passphraseAvailable', 'minFreeBytes'],
    credentialsAndPermissions: ['agent-backup-encryption-key'],
    sourceDependencyBindings: ['src/preservation/agent-backup.ts'],
    processingBehavior: 'Validates encryption key and disk capacity preflight, records readiness or executes encrypted per-agent backup & read-only verification.',
    databaseEffects: ['record backup status in ops_backup_runs'],
    expectedOutputs: ['status', 'archivePath', 'manifestDigest', 'verified'],
    destinationRequirements: 'local encrypted backup directory only',
    scheduleSemantics: 'disabled by default until explicitly enabled by owner',
    retryAndRecovery: 'atomic write preserves previous valid backup on any failure',
    duplicatePrevention: 'unique backupId per timestamp + agent',
    rollbackRequirements: 'previous valid backups remain intact',
    agentIsolation: 'strictly per-agent archive with AAD bound to agentId',
  },
  'discord-mentions': {
    area: 'discord-mentions',
    category: 'network-dependent',
    requiredInputs: ['positions[{channelId, lastMessageId, suspended}]', 'incoming[]', 'failedDeliveries[]', 'pendingObservations[]'],
    credentialsAndPermissions: ['agent-own-discord-bot'],
    sourceDependencyBindings: ['ops_discord_positions'],
    processingBehavior: 'Advances active channel positions monotonically, preserves suspended channels untouched, detects new mentions, and NEVER replays historical failures or pending observations.',
    databaseEffects: ['upsert ops_discord_positions (active only; suspended frozen)'],
    expectedOutputs: ['activeChannels', 'suspendedPreserved', 'newMentions', 'preservedFailures', 'preservedPending'],
    destinationRequirements: 'reviewed discord-room or originating channel only',
    scheduleSemantics: 'interval timer with rate-limit backoff',
    retryAndRecovery: 'monotonic snowflake cursor prevents regression or duplicate handling',
    duplicatePrevention: 'monotonic message_id watermark per (agent, channel_id)',
    rollbackRequirements: 'never rewind confirmed delivery watermark',
    agentIsolation: 'per-agent bot token hash and channel allowlist',
  },
  'telegram-owner': {
    area: 'telegram-owner',
    category: 'legacy-replacement',
    requiredInputs: ['verifiedOwnerChatId', 'botAccountId', 'noticeText', 'dedupKey'],
    credentialsAndPermissions: ['agent-own-telegram-bot', 'verified-owner-pairing'],
    sourceDependencyBindings: ['ops_telegram_notices'],
    processingBehavior: 'Replaces legacy private messaging by preparing bounded, deduplicated notices strictly bound to the verified private Telegram owner chat.',
    databaseEffects: ['insert ops_telegram_notices (deduped)'],
    expectedOutputs: ['eligible', 'deduped', 'destinationChatId', 'payloadDigest'],
    destinationRequirements: 'verified private Telegram owner chat only (zero fallback)',
    scheduleSemantics: 'event-driven or reviewed timer',
    retryAndRecovery: 'uncertain deliveries held without automatic retry',
    duplicatePrevention: 'unique (agent, dedup_key)',
    rollbackRequirements: 'mark pending notice cancelled before transport dispatch',
    agentIsolation: 'per-agent Telegram bot and ownerChatId binding',
  },
  'provenance-audit': {
    area: 'provenance-audit',
    category: 'state-dependent',
    requiredInputs: ['records[{id, author, sourceDigest, sealed}]'],
    credentialsAndPermissions: ['agent-local-sqlite-r'],
    sourceDependencyBindings: ['ops_provenance_audits'],
    processingBehavior: 'Audits relationship and historical provenance links, counting attributed, unattributed, and sealed records without inventing missing speakers or authors.',
    databaseEffects: ['insert ops_provenance_audits'],
    expectedOutputs: ['total', 'attributed', 'unattributedPreserved', 'sealedPreserved', 'checksum'],
    destinationRequirements: 'local audit report only',
    scheduleSemantics: 'weekly or on-demand review timer',
    retryAndRecovery: 'deterministic read-only audit',
    duplicatePrevention: 'keyed by audit timestamp + input digest',
    rollbackRequirements: 'read-only against source records',
    agentIsolation: 'scoped strictly to requesting agent records',
  },
  'identity-proposal': {
    area: 'identity-proposal',
    category: 'model-dependent',
    requiredInputs: ['proposedChanges[{field, currentValue, proposedValue, rationale, evidenceDigest}]'],
    credentialsAndPermissions: ['review-proposal-only (zero identity write permission)'],
    sourceDependencyBindings: ['ops_identity_proposals'],
    processingBehavior: 'Stages proposed identity or knowledge updates as immutable pending reviews requiring explicit owner approval; NEVER mutates persona or identity directly.',
    databaseEffects: ['insert ops_identity_proposals (status=pending, applied=0)'],
    expectedOutputs: ['stagedCount', 'autoAppliedCount', 'proposalIds'],
    destinationRequirements: 'owner review queue only',
    scheduleSemantics: 'weekly or explicit trigger',
    retryAndRecovery: 'idempotent by proposal digest',
    duplicatePrevention: 'unique (agent, proposal_digest)',
    rollbackRequirements: 'decline/withdraw proposal; persona unchanged',
    agentIsolation: 'strictly scoped to requesting agent persona',
  },
  'usage-summary': {
    area: 'usage-summary',
    category: 'state-dependent',
    requiredInputs: ['windowDays'],
    credentialsAndPermissions: ['agent-local-sqlite-r'],
    sourceDependencyBindings: ['agent.store.db:usage'],
    processingBehavior: 'Aggregates per-agent token, USD cost, and run counts over the configured window.',
    databaseEffects: ['upsert ops_usage_summaries'],
    expectedOutputs: ['windowDays', 'totalTokens', 'totalUsd', 'turns', 'checksum'],
    destinationRequirements: 'local report or reviewed dynamic weekly-report delivery',
    scheduleSemantics: 'daily or weekly calendar timer',
    retryAndRecovery: 'deterministic aggregation from usage ledger',
    duplicatePrevention: 'keyed by (agent, period_key)',
    rollbackRequirements: 'replace period summary row',
    agentIsolation: 'reads only requesting agent usage table',
  },
  'voice-context': {
    area: 'voice-context',
    category: 'model-dependent',
    requiredInputs: ['maxChars', 'includeAuthorizedHangouts'],
    credentialsAndPermissions: ['agent-local-sqlite-r', 'authorized-hangouts-only'],
    sourceDependencyBindings: ['agent.store.db', 'src/community.ts:authorizedHangoutsFor'],
    processingBehavior: 'Selects bounded recent non-private, non-forgotten conversation context strictly owned by the requesting companion.',
    databaseEffects: ['read-only selection'],
    expectedOutputs: ['selectedConversations', 'excludedPrivate', 'excludedForgotten', 'contextChars', 'checksum'],
    destinationRequirements: 'local voice session initialization only',
    scheduleSemantics: 'on-demand or pre-call refresh',
    retryAndRecovery: 'stateless deterministic selection',
    duplicatePrevention: 'deduplicated by conversation_id',
    rollbackRequirements: 'none (read-only)',
    agentIsolation: 'never reads sibling companions or unauthorized hangouts',
  },
  'archive-index': {
    area: 'archive-index',
    category: 'host-dependent',
    requiredInputs: ['relativeDirs[]'],
    credentialsAndPermissions: ['agent-local-fs-r', 'agent-local-sqlite-rw'],
    sourceDependencyBindings: ['ops_archive_index'],
    processingBehavior: 'Indexes private documents and archives strictly inside the agent directory (rejecting symlinks and traversal) with SHA-256 content digests.',
    databaseEffects: ['upsert ops_archive_index'],
    expectedOutputs: ['indexedFiles', 'totalBytes', 'skippedUnsafe', 'indexDigest'],
    destinationRequirements: 'local agent index only',
    scheduleSemantics: 'interval or on-change timer',
    retryAndRecovery: 'recomputes SHA-256 safely without mutating source files',
    duplicatePrevention: 'primary key (agent, rel_path)',
    rollbackRequirements: 'rebuild ops_archive_index from disk',
    agentIsolation: 'confined strictly inside agent dataDir; symlinks & .. rejected',
  },
};

export type EmbeddingExecutionOrigin =
  | 'live-model-binding'
  | 'synthetic-local-fixture'
  | 'verified-supplied-vectors';

export interface VerifiedEmbeddingWorkerProof {
  agent: string;
  model: string;
  scope: string;
  dimensions: number;
  executionOrigin: EmbeddingExecutionOrigin;
}

export interface ProcessorContext {
  agent: string;
  dataDir: string;
  db: DatabaseSync;
  nowMs: number;
  strictRequired?: boolean;
  /** Optional disk-space probe override for deterministic tests. */
  freeBytesProbe?: (dir: string) => number;
  /** Optional temp filesystem disk-space probe override for deterministic tests. */
  tempFreeBytesProbe?: (dir: string) => number;
  /** Per-agent backup encryption passphrase resolved securely from the agent's own vault (never logged). */
  backupPassphrase?: string;
  /** Optional pre-write ownership assertion invoked right before consequential DB mutations. */
  beforeWrite?: () => void;
  /** Enforces authenticated reviewed-notice template/owner/bot/revision/scope binding in migrated dynamic delivery paths. */
  requireReviewedNoticeBinding?: boolean;
  /** Bound route account from the compiled Program (verified against approvedBotAccountId). */
  expectedRouteAccount?: string;
  /** Bound route recipient from the compiled Program (verified against approvedOwnerChatId). */
  expectedRouteRecipient?: string;
  /** Bound source revision from the compiled Program (verified against approvedSourceRevision when provided). */
  expectedSourceRevision?: string;
  /** Bound source scope from dynamic delivery input (verified against approvedScope when provided). */
  expectedScope?: string;
  /** Authentic worker execution proof populated directly by runtime.ts after executing real MemoryVectors.index(). */
  verifiedEmbeddingWorker?: VerifiedEmbeddingWorkerProof;
}

export interface ProcessorInput {
  area: OperationalArea;
  params?: Record<string, unknown>;
}

export type ProcessorFailureKind = 'missing-input' | 'incomplete' | 'failed';

export interface ProcessorResult {
  area: OperationalArea;
  agent: string;
  ok: boolean;
  contractSatisfied: boolean;
  failureKind?: ProcessorFailureKind;
  failureReason?: string;
  at: number;
  outputs: Record<string, unknown>;
  outputDigest: string;
  /** Optional bounded text candidate eligible for Priority 4 reviewed dynamic delivery. */
  dynamicNotice?: string;
}

function ensureOpsTables(db: DatabaseSync): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS ops_recall_partitions(agent TEXT, partition_key TEXT, item_count INTEGER, digest TEXT, updated_at INTEGER, PRIMARY KEY(agent, partition_key));
    CREATE TABLE IF NOT EXISTS ops_session_windows(agent TEXT, conversation_id TEXT, msg_count INTEGER, latest_at TEXT, updated_at INTEGER, PRIMARY KEY(agent, conversation_id));
    CREATE TABLE IF NOT EXISTS ops_retention_proposals(agent TEXT, proposal_key TEXT, memory_id TEXT, reason TEXT, status TEXT, created_at INTEGER, PRIMARY KEY(agent, proposal_key));
    CREATE TABLE IF NOT EXISTS ops_event_cache(agent TEXT, event_id TEXT, payload_digest TEXT, observed_at INTEGER, expires_at INTEGER, PRIMARY KEY(agent, event_id));
    CREATE TABLE IF NOT EXISTS ops_research_queue(agent TEXT, item_digest TEXT, status TEXT, reason TEXT, updated_at INTEGER, PRIMARY KEY(agent, item_digest));
    CREATE TABLE IF NOT EXISTS ops_website_digests(agent TEXT, target_id TEXT, current_digest TEXT, previous_digest TEXT, history_json TEXT, status TEXT, updated_at INTEGER, PRIMARY KEY(agent, target_id));
    CREATE TABLE IF NOT EXISTS ops_condition_alerts(agent TEXT, alert_key TEXT, source_id TEXT, revision_digest TEXT, expires_at INTEGER, recorded_at INTEGER, PRIMARY KEY(agent, alert_key));
    CREATE TABLE IF NOT EXISTS ops_source_pacing(agent TEXT, source_id TEXT, last_polled_at INTEGER, PRIMARY KEY(agent, source_id));
    CREATE TABLE IF NOT EXISTS ops_daily_plans(agent TEXT, local_day TEXT, plan_digest TEXT, conflict_count INTEGER, updated_at INTEGER, PRIMARY KEY(agent, local_day));
    CREATE TABLE IF NOT EXISTS ops_health_snapshots(id INTEGER PRIMARY KEY AUTOINCREMENT, agent TEXT, integrity TEXT, db_bytes INTEGER, wal_bytes INTEGER, free_bytes INTEGER, captured_at INTEGER);
    CREATE TABLE IF NOT EXISTS ops_discord_positions(agent TEXT, channel_id TEXT, last_message_id TEXT, suspended INTEGER, updated_at INTEGER, PRIMARY KEY(agent, channel_id));
    CREATE TABLE IF NOT EXISTS ops_preserved_deliveries(agent TEXT NOT NULL, record_id TEXT NOT NULL, channel TEXT, status TEXT NOT NULL, payload_digest TEXT, recorded_at INTEGER NOT NULL, PRIMARY KEY(agent, record_id));
    CREATE TABLE IF NOT EXISTS ops_pending_observations(agent TEXT NOT NULL, record_id TEXT NOT NULL, status TEXT NOT NULL, payload_digest TEXT, recorded_at INTEGER NOT NULL, PRIMARY KEY(agent, record_id));
    CREATE TABLE IF NOT EXISTS ops_telegram_notices(agent TEXT, dedup_key TEXT, chat_id TEXT, payload_digest TEXT, status TEXT, created_at INTEGER, PRIMARY KEY(agent, dedup_key));
    CREATE TABLE IF NOT EXISTS ops_provenance_audits(id INTEGER PRIMARY KEY AUTOINCREMENT, agent TEXT, total INTEGER, attributed INTEGER, unattributed INTEGER, sealed INTEGER, digest TEXT, created_at INTEGER);
    CREATE TABLE IF NOT EXISTS ops_identity_proposals(agent TEXT, proposal_digest TEXT, field TEXT, status TEXT, applied INTEGER, created_at INTEGER, PRIMARY KEY(agent, proposal_digest));
    CREATE TABLE IF NOT EXISTS ops_usage_summaries(agent TEXT, period_key TEXT, total_tokens INTEGER, total_usd REAL, turns INTEGER, updated_at INTEGER, PRIMARY KEY(agent, period_key));
    CREATE TABLE IF NOT EXISTS ops_archive_index(agent TEXT, rel_path TEXT, sha256 TEXT, size_bytes INTEGER, updated_at INTEGER, PRIMARY KEY(agent, rel_path));
    CREATE TABLE IF NOT EXISTS ops_execution_history(
      agent TEXT NOT NULL,
      program_id TEXT NOT NULL,
      area TEXT NOT NULL,
      version INTEGER NOT NULL,
      source_digest TEXT NOT NULL,
      due INTEGER NOT NULL,
      status TEXT NOT NULL,
      output_digest TEXT NOT NULL,
      output_json TEXT NOT NULL,
      executed_at INTEGER NOT NULL,
      execution_mode TEXT NOT NULL DEFAULT 'live-window',
      reason TEXT,
      PRIMARY KEY(agent, program_id, due)
    );
    CREATE TABLE IF NOT EXISTS ops_program_inputs(
      agent TEXT NOT NULL,
      program_id TEXT NOT NULL,
      params_json TEXT NOT NULL,
      updated_at INTEGER NOT NULL,
      PRIMARY KEY(agent, program_id)
    );
    CREATE TABLE IF NOT EXISTS ops_embedding_worker_runs(
      agent TEXT NOT NULL,
      model TEXT NOT NULL,
      scope TEXT NOT NULL,
      dimensions INTEGER NOT NULL,
      indexed_count INTEGER NOT NULL,
      total_candidates INTEGER NOT NULL,
      memory_set_digest TEXT NOT NULL,
      vectors_digest TEXT NOT NULL,
      execution_origin TEXT NOT NULL,
      executed_at INTEGER NOT NULL,
      PRIMARY KEY(agent, model, scope)
    );
    CREATE TABLE IF NOT EXISTS ops_preserved_vector_metadata(
      agent TEXT NOT NULL,
      memory_id INTEGER NOT NULL,
      model TEXT NOT NULL,
      sig TEXT NOT NULL,
      has_vector_bytes INTEGER NOT NULL DEFAULT 0,
      provenance_digest TEXT,
      imported_at INTEGER NOT NULL,
      PRIMARY KEY(agent, memory_id)
    );
  `);
}

export function operationBinding(p: Program): string {
  if (!p.operation || !OPERATIONAL_CONTRACTS[p.operation.area]) throw Error('Invalid operational processor binding');
  return digest(
    JSON.stringify([
      'operation-v1',
      p.agent,
      p.id,
      p.version,
      p.source,
      p.action,
      p.operation.area,
      p.operation.params ?? null,
      p.minutes ?? null,
      p.calendar ?? null,
      p.limit,
      p.contract?.inventory ?? null,
      p.contract?.revision ?? null,
      p.contract?.approval ?? null,
    ]),
  );
}

export function verifyOperationContract(p: Program): void {
  if (!p.operation) return;
  if (!OPERATIONAL_CONTRACTS[p.operation.area]) throw Error('Unsupported operational area');
  if (!p.contract?.operation || p.contract.operation !== operationBinding(p)) {
    throw Error('Operational workflow approval required or stale');
  }
}

export function stageOperationalParams(db: DatabaseSync, agent: string, programId: string, params: Record<string, unknown>, nowMs = Date.now()): void {
  ensureOpsTables(db);
  db.prepare(
    'INSERT INTO ops_program_inputs(agent,program_id,params_json,updated_at) VALUES(?,?,?,?) ON CONFLICT(agent,program_id) DO UPDATE SET params_json=excluded.params_json,updated_at=excluded.updated_at',
  ).run(agent, programId, JSON.stringify(params), nowMs);
}

export function readOperationalParams(db: DatabaseSync, agent: string, programId: string): Record<string, unknown> | undefined {
  if (!hasTable(db, 'ops_program_inputs')) return undefined;
  const row = db.prepare('SELECT params_json FROM ops_program_inputs WHERE agent = ? AND program_id = ?').get(agent, programId) as { params_json: string } | undefined;
  if (!row) return undefined;
  return JSON.parse(row.params_json) as Record<string, unknown>;
}

export function recordOperationalExecution(
  db: DatabaseSync,
  rec: {
    agent: string;
    programId: string;
    area: OperationalArea;
    version: number;
    sourceDigest: string;
    due: number;
    status: string;
    outputDigest: string;
    outputs: Record<string, unknown>;
    executedAt: number;
    executionMode?: 'live-window' | 'projected-schedule';
    reason?: string;
  },
): void {
  ensureOpsTables(db);
  const cols = new Set(
    (db.prepare('PRAGMA table_info(ops_execution_history)').all() as { name: string }[]).map((c) => String(c.name)),
  );
  if (!cols.has('execution_mode')) db.exec("ALTER TABLE ops_execution_history ADD COLUMN execution_mode TEXT NOT NULL DEFAULT 'live-window'");
  if (!cols.has('reason')) db.exec('ALTER TABLE ops_execution_history ADD COLUMN reason TEXT');
  db.prepare(
    `INSERT OR REPLACE INTO ops_execution_history(agent,program_id,area,version,source_digest,due,status,output_digest,output_json,executed_at,execution_mode,reason)
     VALUES(?,?,?,?,?,?,?,?,?,?,?,?)`,
  ).run(
    rec.agent,
    rec.programId,
    rec.area,
    rec.version,
    rec.sourceDigest,
    rec.due,
    rec.status,
    rec.outputDigest,
    JSON.stringify(rec.outputs),
    rec.executedAt,
    rec.executionMode ?? 'live-window',
    rec.reason ?? null,
  );
}

export function listOperationalExecutions(db: DatabaseSync, agent: string, programId?: string) {
  if (!hasTable(db, 'ops_execution_history')) return [];
  const cols = new Set(
    (db.prepare('PRAGMA table_info(ops_execution_history)').all() as { name: string }[]).map((c) => String(c.name)),
  );
  const selReason = cols.has('reason') ? 'reason' : 'NULL AS reason';
  const rows = (
    programId
      ? db.prepare(`SELECT agent, program_id, area, version, source_digest, due, status, output_digest, output_json, executed_at, ${selReason} FROM ops_execution_history WHERE agent = ? AND program_id = ? ORDER BY executed_at DESC LIMIT 100`).all(agent, programId)
      : db.prepare(`SELECT agent, program_id, area, version, source_digest, due, status, output_digest, output_json, executed_at, ${selReason} FROM ops_execution_history WHERE agent = ? ORDER BY executed_at DESC LIMIT 200`).all(agent)
  ) as {
    agent: string;
    program_id: string;
    area: OperationalArea;
    version: number;
    source_digest: string;
    due: number;
    status: string;
    output_digest: string;
    output_json: string;
    executed_at: number;
    reason: string | null;
  }[];
  return rows.map((r) => ({
    agent: r.agent,
    programId: r.program_id,
    area: r.area,
    version: Number(r.version),
    sourceDigest: r.source_digest,
    due: Number(r.due),
    status: r.status,
    outputDigest: r.output_digest,
    outputs: JSON.parse(r.output_json) as Record<string, unknown>,
    executedAt: Number(r.executed_at),
    ...(r.reason ? { reason: r.reason } : {}),
  }));
}

function hasTable(db: DatabaseSync, table: string): boolean {
  return Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(table));
}

function haversineMeters(lat1: number, lon1: number, lat2: number, lon2: number): number {
  const R = 6_371_000;
  const toRad = (d: number) => (d * Math.PI) / 180;
  const dLat = toRad(lat2 - lat1);
  const dLon = toRad(lon2 - lon1);
  const a = Math.sin(dLat / 2) ** 2 + Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLon / 2) ** 2;
  return 2 * R * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

function probeFreeBytes(dir: string, override?: (d: string) => number): number {
  if (override) return override(dir);
  try {
    const st = statfsSync(dir);
    return Number(st.bavail) * Number(st.bsize);
  } catch {
    return -1;
  }
}

function isForgottenOrInvalidMeta(meta: string | null | undefined): boolean {
  if (meta == null) return false;
  try {
    const parsed = JSON.parse(meta);
    return !parsed || typeof parsed !== 'object' || Array.isArray(parsed) || Boolean((parsed as { forgotten?: unknown }).forgotten);
  } catch {
    return true;
  }
}

const EMBEDDING_ELIGIBLE_KINDS = new Set([
  'fact',
  'self',
  'decision',
  'promise',
  'milestone',
  'reflection',
  'summary',
  'lesson',
  'preference',
  'event',
  'person',
]);
const HEX64_RE = /^[0-9a-f]{64}$/;

export const TELEGRAM_PLACEHOLDER_RE = /(?:\b(?:TODO|TBD|PLACEHOLDER|LOREM IPSUM)\b|\{\{[^}]*\}\}|\$\{[^}]*\}|<[A-Z0-9_ -]{2,}>|^Notice for (?:W\d{2}|S_[0-9a-f]+)$)/i;

const VALID_EMBEDDING_ORIGINS: ReadonlySet<string> = new Set([
  'live-model-binding',
  'synthetic-local-fixture',
  'verified-supplied-vectors',
]);

/**
 * Pure deterministic local synthetic embedding generator for isolated offline fixture tests.
 * Produces normalized finite Float32 values derived from SHA-256 of (agent, model, text).
 * Never touches live networks or private records.
 */
export function deterministicSyntheticEmbedding(
  agent: string,
  model: string,
  inputText: string,
  dimensions = 4,
): number[] {
  const dim = Math.max(2, Math.min(4096, Math.trunc(dimensions)));
  const raw = new Float32Array(dim);
  let normSq = 0;
  for (let i = 0; i < dim; i++) {
    const h = createHash('sha256').update(`${agent}|${model}|${i}|${inputText}`).digest();
    const u32 = h.readUInt32LE(0);
    // Map cleanly to [-1, 1] avoiding exact zeros
    const v = (u32 / 0xffffffff) * 1.8 - 0.9;
    raw[i] = Math.abs(v) < 0.01 ? 0.125 : v;
    normSq += raw[i]! * raw[i]!;
  }
  const norm = Math.sqrt(normSq) || 1;
  const out: number[] = new Array(dim);
  for (let i = 0; i < dim; i++) out[i] = raw[i]! / norm;
  return out;
}

export interface EmbeddingIndexAudit {
  totalCandidates: number;
  excludedSuperseded: number;
  indexedCount: number;
  pendingCount: number;
  staleCount: number;
  invalidVectorCount: number;
  dimensions: number | null;
  memorySetDigest: string;
  vectorsDigest: string;
}

/**
 * Independently audits active non-superseded memories against persisted `memory_vectors` bytes:
 * validates model, content-bound scope signature, Float32 alignment (no truncation), finite values
 * (rejects NaN/Infinity), consistent/expected dimensions, and computes canonical digests.
 * Explicitly does NOT reject equal vectors on equality alone.
 */
export function inspectMemoryVectorsAudit(
  db: DatabaseSync,
  model: string | null,
  scope: string | null,
  expectedDimensions?: number,
): EmbeddingIndexAudit {
  let totalCandidates = 0;
  let excludedSuperseded = 0;
  const candidateRows: { id: number; kind: string; content: string }[] = [];
  if (hasTable(db, 'memories')) {
    const allMems = db.prepare('SELECT id, kind, content, superseded_by FROM memories ORDER BY id ASC').all() as {
      id: number;
      kind?: string;
      content: string;
      superseded_by: number | null;
    }[];
    for (const m of allMems) {
      if (m.superseded_by !== null) {
        excludedSuperseded++;
        continue;
      }
      const kind = String(m.kind ?? 'fact');
      if (m.kind && !EMBEDDING_ELIGIBLE_KINDS.has(kind)) continue;
      totalCandidates++;
      candidateRows.push({ id: Number(m.id), kind, content: String(m.content ?? '') });
    }
  }

  const memorySetDigest = digest(
    JSON.stringify(candidateRows.map((c) => [c.id, c.kind, createHash('sha256').update(c.content).digest('hex')])),
  );

  if (!model || !scope) {
    return {
      totalCandidates,
      excludedSuperseded,
      indexedCount: 0,
      pendingCount: totalCandidates,
      staleCount: 0,
      invalidVectorCount: 0,
      dimensions: null,
      memorySetDigest,
      vectorsDigest: digest(JSON.stringify([])),
    };
  }

  const vecMap = new Map<number, { model: string; sig: string; vec: Uint8Array | null }>();
  if (hasTable(db, 'memory_vectors')) {
    const vecRows = db.prepare('SELECT memory_id, model, sig, vec FROM memory_vectors').all() as {
      memory_id: number;
      model: string;
      sig: string;
      vec: Uint8Array | null;
    }[];
    for (const v of vecRows) {
      vecMap.set(Number(v.memory_id), {
        model: String(v.model),
        sig: String(v.sig),
        vec: v.vec instanceof Uint8Array ? v.vec : null,
      });
    }
  }

  let indexedCount = 0;
  let staleCount = 0;
  let invalidVectorCount = 0;
  let observedDim: number | null = null;
  const validEntries: Array<[number, string, string, string]> = [];

  for (const c of candidateRows) {
    const expectedSig = `${scope}:${createHash('sha256').update(c.content).digest('hex').slice(0, 24)}`;
    const existing = vecMap.get(c.id);
    if (!existing) continue;
    if (existing.model !== model || existing.sig !== expectedSig) {
      staleCount++;
      continue;
    }
    const buf = existing.vec;
    if (!buf || buf.byteLength < 8 || buf.byteLength % 4 !== 0) {
      invalidVectorCount++;
      continue;
    }
    const dim = buf.byteLength / 4;
    if (expectedDimensions !== undefined && dim !== expectedDimensions) {
      invalidVectorCount++;
      continue;
    }
    if (observedDim !== null && dim !== observedDim) {
      invalidVectorCount++;
      continue;
    }
    const dv = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
    let allFinite = true;
    for (let k = 0; k < dim; k++) {
      if (!Number.isFinite(dv.getFloat32(k * 4, true))) {
        allFinite = false;
        break;
      }
    }
    if (!allFinite) {
      invalidVectorCount++;
      continue;
    }
    observedDim = dim;
    indexedCount++;
    validEntries.push([c.id, existing.model, existing.sig, createHash('sha256').update(buf).digest('hex')]);
  }

  const pendingCount = Math.max(0, totalCandidates - indexedCount);
  const vectorsDigest = digest(JSON.stringify(validEntries));
  return {
    totalCandidates,
    excludedSuperseded,
    indexedCount,
    pendingCount,
    staleCount,
    invalidVectorCount,
    dimensions: observedDim,
    memorySetDigest,
    vectorsDigest,
  };
}

export function recordEmbeddingWorkerRun(
  db: DatabaseSync,
  rec: {
    agent: string;
    model: string;
    scope: string;
    dimensions: number;
    indexedCount: number;
    totalCandidates: number;
    memorySetDigest: string;
    vectorsDigest: string;
    executionOrigin: EmbeddingExecutionOrigin;
    executedAt: number;
  },
): void {
  ensureOpsTables(db);
  db.prepare(
    `INSERT OR REPLACE INTO ops_embedding_worker_runs(
      agent, model, scope, dimensions, indexed_count, total_candidates, memory_set_digest, vectors_digest, execution_origin, executed_at
    ) VALUES(?,?,?,?,?,?,?,?,?,?)`,
  ).run(
    rec.agent,
    rec.model,
    rec.scope,
    rec.dimensions,
    rec.indexedCount,
    rec.totalCandidates,
    rec.memorySetDigest,
    rec.vectorsDigest,
    rec.executionOrigin,
    rec.executedAt,
  );
}

/**
 * Single source of truth distinguishing a diagnostic execution from actual workflow contract satisfaction.
 * Enforced identically across processors, runtime, offline candidate preparation, evidence refresh,
 * and independent protected acceptance verification.
 */
export function evaluateOperationalContractSatisfaction(
  area: OperationalArea,
  outputs: Record<string, unknown>,
): { satisfied: boolean; kind?: ProcessorFailureKind; reason?: string } {
  switch (area) {
    case 'embedding-index': {
      const model = typeof outputs.model === 'string' && outputs.model.trim().length > 0;
      const scope = typeof outputs.scope === 'string' && outputs.scope.trim().length > 0;
      const complete = outputs.complete === true;
      const workerScheduled = outputs.workerScheduled === true;
      const workerVerified = outputs.workerVerified === true;
      const pending = Number(outputs.pendingCount ?? 0);
      const stale = Number(outputs.staleCount ?? 0);
      const invalidVecs = Number(outputs.invalidVectorCount ?? 0);
      const total = Number(outputs.totalCandidates ?? 0);
      const dims = outputs.dimensions === null || outputs.dimensions === undefined ? null : Number(outputs.dimensions);
      const origin = String(outputs.executionOrigin ?? '');
      const status = String(outputs.status ?? '');
      if (status === 'incomplete-wrong-agent') {
        return { satisfied: false, kind: 'failed', reason: 'Embedding worker binding belongs to a different agent' };
      }
      if (!model || !scope || status === 'incomplete-missing-model') {
        return { satisfied: false, kind: 'missing-input', reason: 'Missing configured per-agent embedding model or scope' };
      }
      if (!workerScheduled || !workerVerified || status === 'incomplete-unverified-worker' || !VALID_EMBEDDING_ORIGINS.has(origin)) {
        return {
          satisfied: false,
          kind: 'incomplete',
          reason: 'Per-agent embedding worker execution is unverified (provider metadata/booleans alone cannot prove indexing)',
        };
      }
      if (invalidVecs > 0 || status === 'incomplete-invalid-vectors') {
        return {
          satisfied: false,
          kind: 'failed',
          reason: `Embedding index contains ${invalidVecs} truncated, non-finite, or mismatched-dimension vector(s)`,
        };
      }
      if (total > 0 && (dims === null || !Number.isSafeInteger(dims) || dims < 2)) {
        return { satisfied: false, kind: 'failed', reason: 'Missing valid embedding vector dimensions (>= 2)' };
      }
      if (!HEX64_RE.test(String(outputs.memorySetDigest ?? '')) || !HEX64_RE.test(String(outputs.vectorsDigest ?? ''))) {
        return { satisfied: false, kind: 'incomplete', reason: 'Missing canonical memorySetDigest or vectorsDigest proof' };
      }
      if (!complete || status !== 'indexed' || pending > 0 || stale > 0) {
        return {
          satisfied: false,
          kind: 'incomplete',
          reason: `Embedding index incomplete (status=${status || 'unknown'}, pending=${pending}, stale=${stale})`,
        };
      }
      return { satisfied: true };
    }
    case 'host-binding-audit': {
      const results = Array.isArray(outputs.bindingResults)
        ? (outputs.bindingResults as { id?: string; kind?: string; valid?: boolean; reason?: string }[])
        : [];
      const scope = String(outputs.contractScope ?? '');
      if (outputs.allBindingsValid !== true || results.length === 0) {
        const failedDesc = results
          .filter((r) => !r.valid)
          .map((r) => `${r.id ?? r.kind ?? 'binding'}:${r.reason ?? 'invalid'}`)
          .join(', ');
        return {
          satisfied: false,
          kind: results.length === 0 ? 'missing-input' : 'incomplete',
          reason: failedDesc
            ? `Host binding contract unsatisfied (${failedDesc})`
            : `Missing required host bindings for ${scope || 'host-binding-audit'}`,
        };
      }
      if (results.some((r) => r.valid !== true)) {
        return { satisfied: false, kind: 'incomplete', reason: 'One or more host bindings failed digest/revision/agent verification' };
      }
      if (scope === 'source-inspection-only') {
        const hasInterp = results.some((r) => r.kind === 'interpreter' && r.valid === true);
        const hasScript = results.some((r) => r.kind === 'script' && r.valid === true);
        if (!hasInterp || !hasScript) {
          return {
            satisfied: false,
            kind: 'incomplete',
            reason: 'Source-inspection contract requires both a valid interpreter binding AND a valid script binding',
          };
        }
        if (outputs.fullMemoryMaintenanceClaimed !== false) {
          return {
            satisfied: false,
            kind: 'failed',
            reason: 'Static source-inspection audit cannot claim full legacy memory maintenance',
          };
        }
        return { satisfied: true };
      }
      if (scope === 'utility-presence-and-evidence-verification') {
        const hasUtil = results.some((r) => r.kind === 'utility' && r.valid === true);
        if (!hasUtil || outputs.utilityDetected !== true) {
          return {
            satisfied: false,
            kind: 'incomplete',
            reason: 'Utility-audit contract requires a valid utility binding with matching digest and revision',
          };
        }
        if (outputs.serviceOperationVerified !== false) {
          return {
            satisfied: false,
            kind: 'failed',
            reason: 'Static utility presence audit cannot infer verified external service operation',
          };
        }
        return { satisfied: true };
      }
      return { satisfied: false, kind: 'failed', reason: `Unsupported host-binding-audit contractScope: ${scope}` };
    }
    case 'health-integrity': {
      if (outputs.sqliteIntegrity !== true) {
        return { satisfied: false, kind: 'failed', reason: 'SQLite integrity_check failed' };
      }
      if (outputs.headroomOk !== true) {
        return { satisfied: false, kind: 'failed', reason: 'Insufficient disk headroom for health-integrity contract' };
      }
      return { satisfied: true };
    }
    case 'scheduled-backup': {
      if (outputs.verified !== true) {
        const st = String(outputs.status ?? 'unverified');
        return {
          satisfied: false,
          kind: st === 'missing-key' ? 'missing-input' : 'incomplete',
          reason: `Scheduled backup not verified (status=${st})`,
        };
      }
      return { satisfied: true };
    }
    default:
      return { satisfied: true };
  }
}

function stableResult(
  area: OperationalArea,
  agent: string,
  at: number,
  outputs: Record<string, unknown>,
  dynamicNotice?: string,
  contract?: { satisfied: boolean; kind?: ProcessorFailureKind; reason?: string },
): ProcessorResult {
  const outputDigest = digest(JSON.stringify({ area, agent, outputs }));
  const evalRes = contract ?? evaluateOperationalContractSatisfaction(area, outputs);
  return {
    area,
    agent,
    ok: evalRes.satisfied,
    contractSatisfied: evalRes.satisfied,
    ...(!evalRes.satisfied && evalRes.kind ? { failureKind: evalRes.kind } : {}),
    ...(!evalRes.satisfied && evalRes.reason ? { failureReason: evalRes.reason } : {}),
    at,
    outputs,
    outputDigest,
    ...(dynamicNotice ? { dynamicNotice } : {}),
  };
}

/** Runs one generic per-agent operational workflow processor deterministically inside the agent's isolated boundary. */
export function runOperationalProcessor(ctx: ProcessorContext, input: ProcessorInput): ProcessorResult {
  if (!ctx.agent || !/^[a-z0-9-]{4,40}$/.test(ctx.agent)) throw Error('Invalid agent id');
  if (ctx.strictRequired && !strictAgents()) throw Error('Strict agent isolation required');
  checkAgentRoot(ctx.dataDir);
  ctx.beforeWrite?.();
  ensureOpsTables(ctx.db);
  const { agent, db, nowMs } = ctx;
  const params = input.params ?? {};

  switch (input.area) {
    case 'recall-partition': {
      const windowDays = Math.max(1, Number(params.partitionWindowDays ?? 30));
      const cutoffIso = new Date(nowMs - windowDays * 86_400_000).toISOString().slice(0, 10);
      const counts: Record<string, number> = { recent: 0, archive: 0 };
      if (hasTable(db, 'memories')) {
        const rows = db.prepare('SELECT id, kind, happened_on FROM memories WHERE superseded_by IS NULL').all() as { id: number; kind?: string; happened_on?: string }[];
        for (const r of rows) {
          const bucket = String(r.happened_on ?? '') >= cutoffIso ? 'recent' : 'archive';
          counts[bucket] = (counts[bucket] ?? 0) + 1;
          const k = `kind:${String(r.kind ?? 'fact')}`;
          counts[k] = (counts[k] ?? 0) + 1;
        }
      }
      const upsert = db.prepare('INSERT INTO ops_recall_partitions(agent,partition_key,item_count,digest,updated_at) VALUES(?,?,?,?,?) ON CONFLICT(agent,partition_key) DO UPDATE SET item_count=excluded.item_count,digest=excluded.digest,updated_at=excluded.updated_at');
      for (const [k, n] of Object.entries(counts)) {
        upsert.run(agent, k, n, digest(JSON.stringify([agent, k, n])), nowMs);
      }
      const totalActive = counts.recent + counts.archive;
      return stableResult('recall-partition', agent, nowMs, {
        partitionCounts: counts,
        totalActive,
        checksum: digest(JSON.stringify(counts)),
      });
    }

    case 'embedding-index': {
      const model = typeof params.embeddingModel === 'string' && params.embeddingModel.trim() ? params.embeddingModel.trim() : null;
      const scope = typeof params.embeddingScope === 'string' && params.embeddingScope.trim() ? params.embeddingScope.trim() : null;
      const expectedDimensions =
        params.expectedDimensions !== undefined && Number.isSafeInteger(Number(params.expectedDimensions)) && Number(params.expectedDimensions) >= 2
          ? Number(params.expectedDimensions)
          : undefined;
      const wrongAgent =
        (params.embeddingAgent !== undefined && String(params.embeddingAgent) !== agent) ||
        (params.workerAgent !== undefined && String(params.workerAgent) !== agent) ||
        (ctx.verifiedEmbeddingWorker !== undefined && ctx.verifiedEmbeddingWorker.agent !== agent);
      const bindingConfigured = Boolean(model && scope && !wrongAgent);

      const audit = inspectMemoryVectorsAudit(db, bindingConfigured ? model : null, bindingConfigured ? scope : null, expectedDimensions);

      if (wrongAgent) {
        const summary = {
          complete: false,
          status: 'incomplete-wrong-agent',
          model: null,
          scope: null,
          indexedCount: 0,
          totalCandidates: audit.totalCandidates,
          pendingCount: audit.totalCandidates,
          staleCount: 0,
          invalidVectorCount: 0,
          excludedSuperseded: audit.excludedSuperseded,
          workerScheduled: false,
          workerVerified: false,
          executionOrigin: 'unverified',
          dimensions: null,
          memorySetDigest: audit.memorySetDigest,
          vectorsDigest: audit.vectorsDigest,
        };
        return stableResult('embedding-index', agent, nowMs, {
          ...summary,
          checksum: digest(JSON.stringify(summary)),
        });
      }

      if (!bindingConfigured) {
        const summary = {
          complete: false,
          status: 'incomplete-missing-model',
          model: null,
          scope: null,
          indexedCount: 0,
          totalCandidates: audit.totalCandidates,
          pendingCount: audit.totalCandidates,
          staleCount: 0,
          invalidVectorCount: 0,
          excludedSuperseded: audit.excludedSuperseded,
          workerScheduled: false,
          workerVerified: false,
          executionOrigin: 'unverified',
          dimensions: null,
          memorySetDigest: audit.memorySetDigest,
          vectorsDigest: audit.vectorsDigest,
        };
        return stableResult('embedding-index', agent, nowMs, {
          ...summary,
          checksum: digest(JSON.stringify(summary)),
        });
      }

      // Establish authentic worker execution proof (NEVER accept a bare provider boolean alone!).
      let workerVerified = false;
      let executionOrigin: string = 'unverified';
      const expectedDimsMatch = expectedDimensions === undefined || audit.dimensions === null || audit.dimensions === expectedDimensions;

      if (
        ctx.verifiedEmbeddingWorker &&
        ctx.verifiedEmbeddingWorker.agent === agent &&
        ctx.verifiedEmbeddingWorker.model === model &&
        ctx.verifiedEmbeddingWorker.scope === scope &&
        expectedDimsMatch &&
        (audit.totalCandidates === 0 || ctx.verifiedEmbeddingWorker.dimensions === audit.dimensions)
      ) {
        workerVerified = true;
        executionOrigin = ctx.verifiedEmbeddingWorker.executionOrigin;
      } else if (hasTable(db, 'ops_embedding_worker_runs')) {
        const wRow = db
          .prepare('SELECT dimensions, indexed_count, total_candidates, memory_set_digest, vectors_digest, execution_origin FROM ops_embedding_worker_runs WHERE agent = ? AND model = ? AND scope = ?')
          .get(agent, model, scope) as
          | {
              dimensions: number;
              indexed_count: number;
              total_candidates: number;
              memory_set_digest: string;
              vectors_digest: string;
              execution_origin: string;
            }
          | undefined;
        if (
          wRow &&
          VALID_EMBEDDING_ORIGINS.has(wRow.execution_origin) &&
          wRow.memory_set_digest === audit.memorySetDigest &&
          wRow.vectors_digest === audit.vectorsDigest &&
          Number(wRow.indexed_count) === audit.indexedCount &&
          Number(wRow.total_candidates) === audit.totalCandidates &&
          expectedDimsMatch &&
          (audit.totalCandidates === 0 || (Number(wRow.dimensions) === audit.dimensions && Number(wRow.dimensions) >= 2))
        ) {
          workerVerified = true;
          executionOrigin = wRow.execution_origin;
        }
      }

      if (!workerVerified && params.suppliedVectorProvenance && typeof params.suppliedVectorProvenance === 'object') {
        const prov = params.suppliedVectorProvenance as { provenanceDigest?: unknown; dimensions?: unknown; agent?: unknown };
        const provDims = Number(prov.dimensions ?? audit.dimensions ?? 0);
        const expectedProvDigest = digest(
          JSON.stringify([agent, model, scope, provDims, audit.memorySetDigest, audit.vectorsDigest]),
        );
        if (
          prov.agent === agent &&
          typeof prov.provenanceDigest === 'string' &&
          prov.provenanceDigest === expectedProvDigest &&
          audit.invalidVectorCount === 0 &&
          audit.pendingCount === 0 &&
          audit.staleCount === 0 &&
          (audit.totalCandidates > 0 ? provDims === audit.dimensions && provDims >= 2 : Boolean(params.allowEmpty))
        ) {
          workerVerified = true;
          executionOrigin = 'verified-supplied-vectors';
          recordEmbeddingWorkerRun(db, {
            agent,
            model: model!,
            scope: scope!,
            dimensions: audit.dimensions ?? provDims,
            indexedCount: audit.indexedCount,
            totalCandidates: audit.totalCandidates,
            memorySetDigest: audit.memorySetDigest,
            vectorsDigest: audit.vectorsDigest,
            executionOrigin: 'verified-supplied-vectors',
            executedAt: nowMs,
          });
        }
      }

      const workerScheduled = workerVerified && (ctx.verifiedEmbeddingWorker !== undefined || params.workerScheduled !== false);
      const allowEmpty = params.allowEmpty === true;
      const complete =
        workerVerified &&
        workerScheduled &&
        audit.invalidVectorCount === 0 &&
        audit.pendingCount === 0 &&
        audit.staleCount === 0 &&
        (audit.totalCandidates > 0 ? audit.dimensions !== null && audit.dimensions >= 2 : allowEmpty);

      const status =
        audit.invalidVectorCount > 0
          ? 'incomplete-invalid-vectors'
          : audit.staleCount > 0
            ? 'incomplete-stale-vectors'
            : audit.pendingCount > 0
              ? 'incomplete-pending-vectors'
              : audit.totalCandidates === 0 && !allowEmpty
                ? 'empty'
                : !workerVerified || !workerScheduled
                  ? 'incomplete-unverified-worker'
                  : 'indexed';

      const summary = {
        complete,
        status,
        model,
        scope,
        indexedCount: audit.indexedCount,
        totalCandidates: audit.totalCandidates,
        pendingCount: audit.pendingCount,
        staleCount: audit.staleCount,
        invalidVectorCount: audit.invalidVectorCount,
        excludedSuperseded: audit.excludedSuperseded,
        workerScheduled,
        workerVerified,
        executionOrigin,
        dimensions: audit.dimensions,
        memorySetDigest: audit.memorySetDigest,
        vectorsDigest: audit.vectorsDigest,
      };
      return stableResult('embedding-index', agent, nowMs, {
        ...summary,
        checksum: digest(JSON.stringify(summary)),
      });
    }

    case 'host-binding-audit': {
      const mode =
        params.mode === 'utility-and-evidence' || params.mode === 'utility'
          ? 'utility-and-evidence'
          : 'source-inspection';
      const bindings = Array.isArray(params.bindings)
        ? (params.bindings as {
            id?: string;
            kind: 'interpreter' | 'script' | 'utility';
            agent: string;
            path: string;
            expectedSha256: string;
            expectedRevision: string;
            currentRevision: string;
          }[])
        : [];

      const bindingResults: {
        id: string;
        kind: string;
        valid: boolean;
        reason?: string;
        observedSha256?: string | null;
      }[] = [];

      const allowedKinds = mode === 'source-inspection' ? new Set(['interpreter', 'script']) : new Set(['utility']);
      for (let i = 0; i < bindings.length; i++) {
        const b = bindings[i]!;
        const id = String(b.id ?? `${b.kind}-${i}`);
        if (b.agent !== agent) {
          bindingResults.push({ id, kind: b.kind, valid: false, reason: 'wrong-agent', observedSha256: null });
          continue;
        }
        if (!b.expectedRevision || b.currentRevision !== b.expectedRevision) {
          bindingResults.push({ id, kind: b.kind, valid: false, reason: 'stale-revision', observedSha256: null });
          continue;
        }
        if (!b.path || !existsSync(b.path)) {
          bindingResults.push({ id, kind: b.kind, valid: false, reason: 'missing', observedSha256: null });
          continue;
        }
        const lst = lstatSync(b.path);
        if (lst.isSymbolicLink() || !lst.isFile()) {
          bindingResults.push({ id, kind: b.kind, valid: false, reason: 'unsafe-non-regular-file', observedSha256: null });
          continue;
        }
        if (!HEX64_RE.test(String(b.expectedSha256 ?? ''))) {
          bindingResults.push({ id, kind: b.kind, valid: false, reason: 'invalid-expected-digest', observedSha256: null });
          continue;
        }
        const observedSha256 = sha256FileBounded(b.path);
        if (observedSha256 !== b.expectedSha256) {
          bindingResults.push({ id, kind: b.kind, valid: false, reason: 'changed', observedSha256 });
          continue;
        }
        if (!allowedKinds.has(b.kind)) {
          bindingResults.push({ id, kind: b.kind, valid: false, reason: 'wrong-binding-kind', observedSha256 });
          continue;
        }
        bindingResults.push({ id, kind: b.kind, valid: true, observedSha256 });
      }

      const requiredKindsSatisfied =
        mode === 'source-inspection'
          ? bindingResults.some((r) => r.kind === 'interpreter' && r.valid) && bindingResults.some((r) => r.kind === 'script' && r.valid)
          : bindingResults.some((r) => r.kind === 'utility' && r.valid);
      const allBindingsValid = bindings.length > 0 && bindingResults.every((r) => r.valid) && requiredKindsSatisfied;

      if (mode === 'source-inspection') {
        const relDirs = Array.isArray(params.relativeDirs) ? params.relativeDirs.map(String) : [];
        let indexedFiles = 0;
        let totalBytes = 0;
        let skippedUnsafe = 0;
        const entries: [string, string, number][] = [];
        const upsert = db.prepare('INSERT INTO ops_archive_index(agent,rel_path,sha256,size_bytes,updated_at) VALUES(?,?,?,?,?) ON CONFLICT(agent,rel_path) DO UPDATE SET sha256=excluded.sha256,size_bytes=excluded.size_bytes,updated_at=excluded.updated_at');
        const walkSafe = (relBase: string) => {
          if (!relBase || relBase.startsWith('/') || relBase.includes('..') || relBase.includes('\\')) {
            skippedUnsafe++;
            return;
          }
          const abs = join(ctx.dataDir, ...relBase.split('/'));
          if (!existsSync(abs)) return;
          if (lstatSync(abs).isSymbolicLink()) {
            skippedUnsafe++;
            return;
          }
          for (const ent of readdirSync(abs, { withFileTypes: true })) {
            const childRel = `${relBase}/${ent.name}`;
            const childAbs = join(abs, ent.name);
            if (ent.isSymbolicLink()) {
              skippedUnsafe++;
              continue;
            }
            if (ent.isDirectory()) {
              if (childRel.split('/').length < 8) walkSafe(childRel);
            } else if (ent.isFile()) {
              const st = statSync(childAbs);
              const sha = sha256FileBounded(childAbs);
              upsert.run(agent, childRel, sha, st.size, nowMs);
              entries.push([childRel, sha, st.size]);
              indexedFiles++;
              totalBytes += st.size;
            }
          }
        };
        for (const d of relDirs) walkSafe(d);
        entries.sort((a, b) => a[0].localeCompare(b[0]));

        const payload = {
          contractScope: 'source-inspection-only',
          verifiedCapabilities: ['read-only-archive-index', 'interpreter-and-script-digest-verification'],
          unsupportedCapabilities: ['full-legacy-memory-maintenance', 'arbitrary-legacy-script-execution'],
          fullMemoryMaintenanceClaimed: false,
          subjectToFinalAuthorizedAcceptance: true,
          allBindingsValid,
          bindingResults,
          indexedFiles,
          totalBytes,
          skippedUnsafe,
          indexDigest: digest(JSON.stringify(entries)),
        };
        return stableResult('host-binding-audit', agent, nowMs, {
          ...payload,
          checksum: digest(JSON.stringify(payload)),
        });
      }

      const utilityDetected = bindingResults.some((r) => r.kind === 'utility' && r.valid);
      const evidenceItems = Array.isArray(params.items)
        ? (params.items as { id: string; verifiedSource?: boolean; supportingEvidence?: string[] }[])
        : [];
      const verifiedEvidence: string[] = [];
      const heldEvidence: string[] = [];
      for (const it of evidenceItems) {
        const hasSupport = Array.isArray(it.supportingEvidence) && it.supportingEvidence.filter((e) => typeof e === 'string' && e.trim().length >= 8).length > 0;
        if (it.verifiedSource && hasSupport) verifiedEvidence.push(it.id);
        else heldEvidence.push(it.id);
      }

      const payload = {
        contractScope: 'utility-presence-and-evidence-verification',
        verifiedCapabilities: ['installed-utility-digest-detection', 'independent-evidence-verification'],
        unsupportedCapabilities: ['live-legacy-service-execution', 'direct-messages-database-access'],
        utilityDetected,
        serviceOperationVerified: false,
        subjectToFinalAuthorizedAcceptance: true,
        allBindingsValid,
        bindingResults,
        verifiedEvidence,
        heldEvidence,
      };
      return stableResult('host-binding-audit', agent, nowMs, {
        ...payload,
        checksum: digest(JSON.stringify(payload)),
      });
    }

    case 'session-window': {
      const windowHours = Math.max(1, Number(params.windowHours ?? 48));
      const cutoff = new Date(nowMs - windowHours * 3_600_000).toISOString();
      const sessions: { id: string; messages: number; updatedAt: string }[] = [];
      let totalMsgs = 0;
      if (hasTable(db, 'conversations') && hasTable(db, 'messages')) {
        const convs = db
          .prepare('SELECT id, updated_at FROM conversations WHERE private = 0 AND partner IS NULL AND archived_at IS NULL AND updated_at >= ? ORDER BY updated_at DESC LIMIT 100')
          .all(cutoff) as { id: string; updated_at: string }[];
        const upsert = db.prepare('INSERT INTO ops_session_windows(agent,conversation_id,msg_count,latest_at,updated_at) VALUES(?,?,?,?,?) ON CONFLICT(agent,conversation_id) DO UPDATE SET msg_count=excluded.msg_count,latest_at=excluded.latest_at,updated_at=excluded.updated_at');
        for (const c of convs) {
          const rows = db.prepare('SELECT id, meta FROM messages WHERE conversation_id = ? ORDER BY id ASC').all(c.id) as { id: number; meta: string | null }[];
          if (!rows.length) continue;
          // If the latest turn is forgotten or has unreadable metadata, exclude this conversation from session windows.
          if (isForgottenOrInvalidMeta(rows[rows.length - 1]!.meta)) continue;
          const nonForgotten = rows.filter((r) => !isForgottenOrInvalidMeta(r.meta)).length;
          if (!nonForgotten) continue;
          totalMsgs += nonForgotten;
          sessions.push({ id: c.id, messages: nonForgotten, updatedAt: c.updated_at });
          upsert.run(agent, c.id, nonForgotten, c.updated_at, nowMs);
        }
      }
      return stableResult('session-window', agent, nowMs, {
        windowCount: sessions.length,
        messageCount: totalMsgs,
        sessions,
        checksum: digest(JSON.stringify(sessions)),
      });
    }

    case 'memory-consolidation': {
      const staleDays = Math.max(1, Number(params.staleDays ?? 180));
      const staleCutoff = new Date(nowMs - staleDays * 86_400_000).toISOString().slice(0, 10);
      const seen = new Map<string, number[]>();
      const staleIds: number[] = [];
      let staged = 0;
      if (hasTable(db, 'memories')) {
        const rows = db.prepare('SELECT id, content, happened_on FROM memories WHERE superseded_by IS NULL ORDER BY id ASC').all() as { id: number; content: string; happened_on?: string }[];
        for (const r of rows) {
          const norm = String(r.content ?? '').toLowerCase().replace(/\s+/g, ' ').trim();
          const list = seen.get(norm) ?? [];
          list.push(r.id);
          seen.set(norm, list);
          if (r.happened_on && r.happened_on < staleCutoff) staleIds.push(r.id);
        }
      }
      const dupGroups = [...seen.values()].filter((g) => g.length > 1);
      const ins = db.prepare("INSERT OR IGNORE INTO ops_retention_proposals(agent,proposal_key,memory_id,reason,status,created_at) VALUES(?,?,?,?,'pending',?)");
      for (const g of dupGroups) {
        for (const id of g.slice(1)) {
          staged += Number(ins.run(agent, digest(`dup:${agent}:${id}`), String(id), 'duplicate', nowMs).changes);
        }
      }
      for (const id of staleIds) {
        staged += Number(ins.run(agent, digest(`stale:${agent}:${id}`), String(id), 'stale', nowMs).changes);
      }
      // Strictly non-destructive: zero automatic deletions without explicit owner approval.
      return stableResult('memory-consolidation', agent, nowMs, {
        duplicateGroups: dupGroups.length,
        staleCandidates: staleIds.length,
        stagedProposals: staged,
        deletedCount: 0,
      });
    }

    case 'event-collection': {
      if (params.events !== undefined && !Array.isArray(params.events)) {
        throw Error('Malformed events input');
      }
      const events = Array.isArray(params.events) ? (params.events as { id: string; observedAt: number; ttlMs?: number; body: unknown }[]) : [];
      const maxCacheAgeMs = Math.max(60_000, Number(params.maxCacheAgeMs ?? 7 * 86_400_000));
      let inserted = 0;
      let deduped = 0;
      let maxObserved = Number(params.cursor ?? 0);
      const ins = db.prepare('INSERT OR IGNORE INTO ops_event_cache(agent,event_id,payload_digest,observed_at,expires_at) VALUES(?,?,?,?,?)');
      for (const ev of events) {
        if (!ev || typeof ev.id !== 'string' || !ev.id) continue;
        const obs = Number.isFinite(ev.observedAt) ? ev.observedAt : nowMs;
        const exp = obs + Math.max(60_000, Number(ev.ttlMs ?? maxCacheAgeMs));
        const ch = ins.run(agent, ev.id, digest(JSON.stringify(ev.body ?? null)), obs, exp).changes;
        if (ch) inserted++;
        else deduped++;
        if (obs > maxObserved) maxObserved = obs;
      }
      const expired = Number(db.prepare('DELETE FROM ops_event_cache WHERE agent = ? AND expires_at <= ?').run(agent, nowMs).changes);
      const activeCount = Number((db.prepare('SELECT count(*) n FROM ops_event_cache WHERE agent = ?').get(agent) as { n: number }).n);
      return stableResult('event-collection', agent, nowMs, {
        inserted,
        deduped,
        expired,
        activeCount,
        nextCursor: maxObserved,
      });
    }

    case 'research-verification': {
      if (params.items !== undefined && !Array.isArray(params.items)) {
        throw Error('Malformed research items input');
      }
      const items = Array.isArray(params.items)
        ? (params.items as { id: string; category?: string; title?: string; abstract?: string; supportingEvidence?: string[]; verifiedSource?: boolean }[])
        : [];
      const requiredCategories = Array.isArray(params.categories) ? new Set(params.categories.map(String)) : undefined;
      const verified: string[] = [];
      const heldIncomplete: string[] = [];
      const rejected: string[] = [];
      const upsert = db.prepare('INSERT INTO ops_research_queue(agent,item_digest,status,reason,updated_at) VALUES(?,?,?,?,?) ON CONFLICT(agent,item_digest) DO UPDATE SET status=excluded.status,reason=excluded.reason,updated_at=excluded.updated_at');
      for (const it of items) {
        const key = digest(JSON.stringify([agent, it.id, it.title ?? '']));
        if (requiredCategories && requiredCategories.size && !requiredCategories.has(String(it.category ?? ''))) {
          rejected.push(it.id);
          upsert.run(agent, key, 'rejected', 'category-mismatch', nowMs);
          continue;
        }
        const hasSupport = Array.isArray(it.supportingEvidence) && it.supportingEvidence.filter((e) => typeof e === 'string' && e.trim().length >= 8).length > 0;
        if (!it.verifiedSource || !hasSupport) {
          heldIncomplete.push(it.id);
          upsert.run(agent, key, 'held', 'incomplete-evidence', nowMs);
          continue;
        }
        verified.push(it.id);
        upsert.run(agent, key, 'verified', 'supported', nowMs);
      }
      return stableResult('research-verification', agent, nowMs, {
        verified,
        heldIncomplete,
        rejected,
        checksum: digest(JSON.stringify({ verified, heldIncomplete, rejected })),
      });
    }

    case 'website-monitor': {
      if (params.targets !== undefined && !Array.isArray(params.targets)) {
        throw Error('Malformed website targets input');
      }
      const targets = Array.isArray(params.targets)
        ? (params.targets as { id: string; status: number; text?: string; verified?: boolean; challengeDetected?: boolean }[])
        : [];
      const unchanged: string[] = [];
      const changed: { id: string; previousDigest: string | null; currentDigest: string }[] = [];
      const degraded: { id: string; reason: string; preservedBaseline: string | null }[] = [];
      let preservedHistoryCount = 0;
      const getRow = db.prepare('SELECT current_digest, previous_digest, history_json FROM ops_website_digests WHERE agent = ? AND target_id = ?');
      const upsert = db.prepare('INSERT INTO ops_website_digests(agent,target_id,current_digest,previous_digest,history_json,status,updated_at) VALUES(?,?,?,?,?,?,?) ON CONFLICT(agent,target_id) DO UPDATE SET current_digest=excluded.current_digest,previous_digest=excluded.previous_digest,history_json=excluded.history_json,status=excluded.status,updated_at=excluded.updated_at');
      for (const t of targets) {
        const prev = getRow.get(agent, t.id) as { current_digest: string; previous_digest: string | null; history_json: string } | undefined;
        const prevHist: string[] = prev ? JSON.parse(prev.history_json) : [];
        if (t.challengeDetected || !t.verified || t.status < 200 || t.status >= 300 || !t.text?.trim()) {
          // Preserve previous valid baseline untouched when a page is inaccessible, rate-limited, or challenge-gated.
          degraded.push({ id: t.id, reason: t.challengeDetected ? 'challenge' : `http-${t.status}`, preservedBaseline: prev?.current_digest ?? null });
          preservedHistoryCount += prevHist.length;
          continue;
        }
        const curDigest = createHash('sha256').update(t.text, 'utf8').digest('hex');
        if (prev && prev.current_digest === curDigest) {
          unchanged.push(t.id);
          preservedHistoryCount += prevHist.length;
          continue;
        }
        // Preserve BOTH previous and new digests in history on verified change.
        const nextHist = [...prevHist, ...(prev && !prevHist.includes(prev.current_digest) ? [prev.current_digest] : []), ...(prevHist.includes(curDigest) ? [] : [curDigest])];
        upsert.run(agent, t.id, curDigest, prev?.current_digest ?? null, JSON.stringify(nextHist), prev ? 'changed' : 'baseline', nowMs);
        changed.push({ id: t.id, previousDigest: prev?.current_digest ?? null, currentDigest: curDigest });
        preservedHistoryCount += nextHist.length;
      }
      const notice = changed.length
        ? `Website monitor detected ${changed.length} verified page update(s): ${changed.map((c) => `${c.id} (${c.currentDigest.slice(0, 8)})`).join(', ')}.`
        : undefined;
      return stableResult('website-monitor', agent, nowMs, { unchanged, changed, degraded, preservedHistoryCount }, notice);
    }

    case 'local-conditions': {
      const area = (params.area ?? { latitude: 0, longitude: 0, radiusMeters: 50_000 }) as { latitude: number; longitude: number; radiusMeters: number };
      const minSpacing = Math.max(0, Number(params.minSourceSpacingMs ?? 60_000));
      const allowedSources = Array.isArray(params.allowedSources) ? new Set(params.allowedSources.map(String)) : undefined;
      if (params.observations !== undefined && !Array.isArray(params.observations)) {
        throw Error('Malformed observations input');
      }
      const observations = Array.isArray(params.observations)
        ? (params.observations as { id: string; sourceId: string; title: string; latitude: number; longitude: number; active: boolean; verified: boolean; beginTime: number; endTime: number; revision?: string }[])
        : [];
      const eligible: { id: string; sourceId: string; title: string }[] = [];
      let suppressedDuplicate = 0;
      let rateLimited = 0;
      let outOfRange = 0;
      let expired = 0;
      const getPace = db.prepare('SELECT last_polled_at FROM ops_source_pacing WHERE agent = ? AND source_id = ?');
      const setPace = db.prepare('INSERT INTO ops_source_pacing(agent,source_id,last_polled_at) VALUES(?,?,?) ON CONFLICT(agent,source_id) DO UPDATE SET last_polled_at=excluded.last_polled_at');
      const insAlert = db.prepare('INSERT OR IGNORE INTO ops_condition_alerts(agent,alert_key,source_id,revision_digest,expires_at,recorded_at) VALUES(?,?,?,?,?,?)');
      const polledThisRun = new Set<string>();
      const rateLimitedSources = new Set<string>();

      for (const obs of observations) {
        if (allowedSources && allowedSources.size && !allowedSources.has(obs.sourceId)) continue;
        if (!polledThisRun.has(obs.sourceId)) {
          polledThisRun.add(obs.sourceId);
          const pace = getPace.get(agent, obs.sourceId) as { last_polled_at: number } | undefined;
          if (pace && nowMs - pace.last_polled_at < minSpacing) {
            rateLimitedSources.add(obs.sourceId);
          } else {
            setPace.run(agent, obs.sourceId, nowMs);
          }
        }
        if (rateLimitedSources.has(obs.sourceId)) {
          rateLimited++;
          continue;
        }
        if (!obs.active || !obs.verified || nowMs < obs.beginTime || nowMs >= obs.endTime) {
          expired++;
          continue;
        }
        const dist = haversineMeters(area.latitude, area.longitude, obs.latitude, obs.longitude);
        if (dist > area.radiusMeters) {
          outOfRange++;
          continue;
        }
        const rev = obs.revision ?? digest(JSON.stringify([obs.id, obs.title, obs.beginTime, obs.endTime]));
        const key = digest(JSON.stringify([agent, obs.sourceId, obs.id, rev]));
        const ch = insAlert.run(agent, key, obs.sourceId, rev, obs.endTime, nowMs).changes;
        if (!ch) {
          suppressedDuplicate++;
          continue;
        }
        eligible.push({ id: obs.id, sourceId: obs.sourceId, title: obs.title });
      }
      const notice = eligible.length ? `Local alert (${eligible.length}): ${eligible.map((e) => e.title).join(' | ').slice(0, 320)}` : undefined;
      return stableResult('local-conditions', agent, nowMs, { eligible, suppressedDuplicate, rateLimited, outOfRange, expired }, notice);
    }

    case 'reminder-eligibility': {
      const quiet = Boolean(params.quietNow);
      const unansweredMs = Math.max(60_000, Number(params.unansweredThresholdMs ?? 3_600_000));
      const dueReminders: string[] = [];
      const unansweredConversations: string[] = [];
      if (!quiet) {
        if (hasTable(db, 'reminders')) {
          const rows = db.prepare("SELECT id, due_at FROM reminders WHERE done_at IS NULL AND due_at <= ? ORDER BY id ASC").all(new Date(nowMs).toISOString()) as { id: string }[];
          for (const r of rows) dueReminders.push(String(r.id));
        }
        if (hasTable(db, 'conversations') && hasTable(db, 'messages')) {
          const latest = db.prepare('SELECT role, created_at, meta FROM messages WHERE conversation_id = ? ORDER BY id DESC LIMIT 1');
          const convs = db.prepare('SELECT id FROM conversations WHERE private = 0 AND partner IS NULL AND archived_at IS NULL ORDER BY id ASC').all() as { id: string }[];
          for (const c of convs) {
            const last = latest.get(c.id) as { role: string; created_at: string; meta: string | null } | undefined;
            // A forgotten turn must not prompt a follow-up, even if earlier turns are still visible.
            if (last?.meta != null) {
              try {
                const meta = JSON.parse(last.meta);
                if (!meta || typeof meta !== 'object' || Array.isArray(meta) || meta.forgotten) continue;
              } catch { continue; }
            }
            if (last && last.role === 'user' && nowMs - Date.parse(last.created_at) >= unansweredMs) {
              unansweredConversations.push(c.id);
            }
          }
        }
      }
      return stableResult('reminder-eligibility', agent, nowMs, {
        dueReminders,
        unansweredConversations,
        quietSuppressed: quiet,
      });
    }

    case 'calendar-planning': {
      const events = Array.isArray(params.events)
        ? (params.events as { id: string; title: string; startMs: number; endMs: number }[]).slice().sort((a, b) => a.startMs - b.startMs)
        : [];
      const horizonMs = Math.max(3_600_000, Number(params.horizonHours ?? 24) * 3_600_000);
      const upcoming = events.filter((e) => e.endMs > nowMs && e.startMs <= nowMs + horizonMs);
      const conflicts: [string, string][] = [];
      for (let i = 0; i < upcoming.length; i++) {
        for (let j = i + 1; j < upcoming.length; j++) {
          if (upcoming[j].startMs < upcoming[i].endMs) conflicts.push([upcoming[i].id, upcoming[j].id]);
        }
      }
      const localDay = new Date(nowMs).toISOString().slice(0, 10);
      const planDigest = digest(JSON.stringify({ upcoming, conflicts }));
      db.prepare('INSERT INTO ops_daily_plans(agent,local_day,plan_digest,conflict_count,updated_at) VALUES(?,?,?,?,?) ON CONFLICT(agent,local_day) DO UPDATE SET plan_digest=excluded.plan_digest,conflict_count=excluded.conflict_count,updated_at=excluded.updated_at').run(agent, localDay, planDigest, conflicts.length, nowMs);
      const summaryText = `Daily schedule (${localDay}): ${upcoming.length} upcoming event(s), ${conflicts.length} conflict(s).`;
      return stableResult('calendar-planning', agent, nowMs, { upcomingCount: upcoming.length, conflicts, planDigest, summaryText }, summaryText);
    }

    case 'health-integrity': {
      const minFreeBytes = Math.max(0, Number(params.minFreeBytes ?? 512 * 1024 * 1024));
      const checkRow = db.prepare('PRAGMA integrity_check(1)').get() as { integrity_check?: string } | undefined;
      const sqliteIntegrity = checkRow?.integrity_check === 'ok';
      const dbPath = join(ctx.dataDir, 'sara.db');
      const dbBytes = existsSync(dbPath) ? statSync(dbPath).size : 0;
      const walBytes = existsSync(`${dbPath}-wal`) ? statSync(`${dbPath}-wal`).size : 0;
      const freeBytes = probeFreeBytes(ctx.dataDir, ctx.freeBytesProbe);
      const headroomOk = freeBytes < 0 ? false : freeBytes >= minFreeBytes;
      const tableCounts: Record<string, number> = {};
      for (const tbl of ['conversations', 'messages', 'memories', 'native_work']) {
        tableCounts[tbl] = hasTable(db, tbl) ? Number((db.prepare(`SELECT count(*) n FROM ${tbl}`).get() as { n: number }).n) : 0;
      }
      db.prepare('INSERT INTO ops_health_snapshots(agent,integrity,db_bytes,wal_bytes,free_bytes,captured_at) VALUES(?,?,?,?,?,?)').run(agent, sqliteIntegrity ? 'ok' : 'failed', dbBytes, walBytes, freeBytes, nowMs);
      return stableResult('health-integrity', agent, nowMs, { sqliteIntegrity, dbBytes, walBytes, freeBytes, headroomOk, tableCounts });
    }

    case 'scheduled-backup': {
      // Execute the REAL encrypted backup & disposable restore verification when passphrase is supplied;
      // preflight-only mode explicitly reports verified:false and never fakes a verified backup.
      if (ctx.backupPassphrase && params.executeBackup !== false) {
        const res = runScheduledAgentBackup({
          agentId: agent,
          agentDir: ctx.dataDir,
          passphrase: ctx.backupPassphrase,
          now: new Date(nowMs),
          ...(ctx.freeBytesProbe ? { availableBytesProbe: ctx.freeBytesProbe } : {}),
          ...(ctx.tempFreeBytesProbe ? { tempAvailableBytesProbe: ctx.tempFreeBytesProbe } : {}),
        });
        if (!res.ok) throw Error(res.error ?? 'Scheduled backup failed');
        return stableResult('scheduled-backup', agent, nowMs, {
          status: 'verified',
          file: res.file ?? null,
          archiveSizeBytes: res.archiveSizeBytes ?? 0,
          manifestDigest: res.manifest?.manifestDigest ?? null,
          chainLength: res.chainLength ?? 1,
          restoreDurationMs: res.restoreDurationMs ?? 0,
          verified: true,
        });
      }
      const minFreeBytes = Math.max(0, Number(params.minFreeBytes ?? 512 * 1024 * 1024));
      const freeBytes = probeFreeBytes(ctx.dataDir, ctx.freeBytesProbe);
      const keyAvailable = Boolean(params.passphraseAvailable || ctx.backupPassphrase);
      const ready = keyAvailable && freeBytes >= minFreeBytes;
      return stableResult('scheduled-backup', agent, nowMs, {
        status: ready ? 'preflight-ready' : !keyAvailable ? 'missing-key' : 'insufficient-disk',
        freeBytes,
        minFreeBytes,
        keyAvailable,
        verified: false,
      });
    }

    case 'discord-mentions': {
      const positions = Array.isArray(params.positions)
        ? (params.positions as { channelId: string; lastMessageId: string; suspended?: boolean }[])
        : [];
      const incoming = Array.isArray(params.incoming)
        ? (params.incoming as { channelId: string; messageId: string; mentionsBot?: boolean }[])
        : [];
      const failedDeliveries = Array.isArray(params.failedDeliveries) ? params.failedDeliveries : [];
      const pendingObservations = Array.isArray(params.pendingObservations) ? params.pendingObservations : [];
      // A supplied checkpoint seeds an unknown room only. Once stored, the agent's
      // cursor and suspension state are authoritative across provider refreshes.
      const find = db.prepare('SELECT last_message_id, suspended FROM ops_discord_positions WHERE agent=? AND channel_id=?');
      const seed = db.prepare('INSERT OR IGNORE INTO ops_discord_positions(agent,channel_id,last_message_id,suspended,updated_at) VALUES(?,?,?,?,?)');
      const freeze = db.prepare('UPDATE ops_discord_positions SET suspended=1, updated_at=? WHERE agent=? AND channel_id=? AND suspended=0');
      const advance = db.prepare('UPDATE ops_discord_positions SET last_message_id=?,updated_at=? WHERE agent=? AND channel_id=? AND suspended=0');
      const activeSet = new Set<string>();
      let suspendedPreserved = 0;
      const newMentions: { channelId: string; messageId: string }[] = [];
      const snowflake = (id: string) => {
        if (typeof id !== 'string' || !/^(0|[1-9][0-9]{0,19})$/.test(id)) throw Error('Invalid Discord checkpoint');
        return BigInt(id);
      };
      const batches = new Map<string, Map<bigint, boolean>>();
      for (const pos of positions) {
        if (!pos.channelId || batches.has(pos.channelId)) throw Error('Invalid or repeated Discord room');
        batches.set(pos.channelId, new Map());
      }
      for (const msg of incoming) {
        const batch = batches.get(msg.channelId);
        if (!batch) continue;
        const id = snowflake(msg.messageId);
        batch.set(id, batch.get(id) === true || msg.mentionsBot === true);
      }
      db.exec('SAVEPOINT discord_checkpoints');
      try {
        for (const pos of positions) {
          const channel = pos.channelId;
          const initial = snowflake(pos.lastMessageId || '0');
          seed.run(agent, channel, String(initial), pos.suspended ? 1 : 0, nowMs);
          if (pos.suspended) freeze.run(nowMs, agent, channel);
          const saved = find.get(agent, channel);
          if (!saved || saved.suspended !== 0) {
            suspendedPreserved++;
            continue;
          }
          activeSet.add(channel);
          const floor = snowflake(String(saved.last_message_id));
          let high = floor;
          const batch = batches.get(channel)!;
          for (const id of [...batch.keys()].sort((a, b) => a < b ? -1 : a > b ? 1 : 0)) {
            if (id <= floor) continue;
            high = id;
            if (batch.get(id)) newMentions.push({ channelId: channel, messageId: String(id) });
          }
          if (high > floor) advance.run(String(high), nowMs, agent, channel);
        }
        ctx.beforeWrite?.();
        db.exec('RELEASE discord_checkpoints');
      } catch (err) {
        db.exec('ROLLBACK TO discord_checkpoints; RELEASE discord_checkpoints');
        throw err;
      }
      return stableResult('discord-mentions', agent, nowMs, {
        activeChannels: activeSet.size,
        suspendedPreserved,
        newMentions,
        preservedFailures: failedDeliveries.length,
        preservedPending: pendingObservations.length,
        replayedFailures: 0,
      });
    }

    case 'telegram-owner': {
      const strictReviewed =
        ctx.requireReviewedNoticeBinding === true ||
        params.requireReviewedTemplate === true ||
        params.reviewedTemplate !== undefined;
      const chatId = String(params.verifiedOwnerChatId ?? '').trim();
      const botAccountId = String(params.botAccountId ?? '').trim();
      if (params.approvalStale === true) {
        throw Error('Stale Telegram notice approval requires re-review');
      }
      if (!/^[1-9][0-9]{0,21}$/.test(chatId) || !/^[1-9][0-9]{0,21}$/.test(botAccountId)) {
        throw Error('Unverified Telegram owner destination');
      }

      const rawApprovedChat = params.approvedOwnerChatId !== undefined ? String(params.approvedOwnerChatId).trim() : '';
      const rawApprovedBot = params.approvedBotAccountId !== undefined ? String(params.approvedBotAccountId).trim() : '';
      if (strictReviewed) {
        // Migrated reviewed-notice path: NEVER self-approve owner or bot bindings via fallback defaults!
        if (!rawApprovedChat || !/^[1-9][0-9]{0,21}$/.test(rawApprovedChat)) {
          throw Error('Missing explicit approvedOwnerChatId for reviewed Telegram owner notice');
        }
        if (!rawApprovedBot || !/^[1-9][0-9]{0,21}$/.test(rawApprovedBot)) {
          throw Error('Missing explicit approvedBotAccountId for reviewed Telegram owner notice');
        }
      }
      const approvedChatId = rawApprovedChat || chatId;
      const approvedBotAccountId = rawApprovedBot || botAccountId;
      if (chatId !== approvedChatId) {
        throw Error('Telegram owner chat ID does not match approved owner destination');
      }
      if (botAccountId !== approvedBotAccountId) {
        throw Error('Telegram bot account ID does not match approved bot binding');
      }
      if (ctx.expectedRouteRecipient && chatId !== ctx.expectedRouteRecipient) {
        throw Error('Telegram owner chat ID does not match compiled workflow route recipient');
      }
      if (ctx.expectedRouteAccount && botAccountId !== ctx.expectedRouteAccount) {
        throw Error('Telegram bot account ID does not match compiled workflow route account');
      }
      if (params.approvedAgent !== undefined && String(params.approvedAgent).trim() !== agent) {
        throw Error('Telegram notice approvedAgent does not match executing companion');
      }
      if (params.approvedSourceRevision !== undefined) {
        const rev = String(params.approvedSourceRevision).trim();
        if (!HEX64_RE.test(rev) || (ctx.expectedSourceRevision && rev !== ctx.expectedSourceRevision)) {
          throw Error('Telegram notice approvedSourceRevision does not match bound workflow revision');
        }
      }
      if (params.approvedScope !== undefined) {
        const sc = String(params.approvedScope).trim();
        if (!sc || (ctx.expectedScope && sc !== ctx.expectedScope)) {
          throw Error('Telegram notice approvedScope does not match bound dynamic data scope');
        }
      }

      let renderedText = '';
      let templateDigest: string | undefined;
      if (strictReviewed) {
        const tmpl = typeof params.reviewedTemplate === 'string' ? params.reviewedTemplate.trim() : '';
        if (!tmpl) throw Error('Missing separately reviewed Telegram notice template');
        templateDigest = digest(tmpl);
        const suppliedDigest = typeof params.templateDigest === 'string' ? params.templateDigest.trim() : '';
        if (!HEX64_RE.test(suppliedDigest)) {
          throw Error('Missing required 64-hex templateDigest for reviewed Telegram notice');
        }
        if (suppliedDigest !== templateDigest) {
          throw Error('Telegram notice template digest mismatch (template changed after review)');
        }
        const vars = params.templateVars && typeof params.templateVars === 'object' && !Array.isArray(params.templateVars)
          ? (params.templateVars as Record<string, unknown>)
          : {};
        renderedText = tmpl.replace(/\{\{([a-zA-Z0-9_.-]+)\}\}/g, (_m, k: string) => {
          const v = vars[k];
          return v === undefined || v === null ? `{{${k}}}` : String(v);
        }).trim();
      } else {
        renderedText = String(params.noticeText ?? '').trim();
      }

      if (!renderedText || renderedText.length < 8 || TELEGRAM_PLACEHOLDER_RE.test(renderedText)) {
        throw Error('Refused empty or placeholder Telegram owner notice');
      }

      const destinationDigest = digest(JSON.stringify([agent, { channel: 'telegram', account: botAccountId, recipient: chatId }]));
      const payloadDigest = digest(JSON.stringify([agent, botAccountId, chatId, renderedText]));

      if (params.muted === true) {
        return stableResult('telegram-owner', agent, nowMs, {
          eligible: false,
          deduped: false,
          muted: true,
          botAccountId,
          destinationChatId: chatId,
          destinationDigest,
          payloadDigest,
          ...(templateDigest ? { templateDigest } : {}),
        });
      }

      const dedupKey = String(params.dedupKey ?? digest(renderedText));
      const ch = db
        .prepare("INSERT OR IGNORE INTO ops_telegram_notices(agent,dedup_key,chat_id,payload_digest,status,created_at) VALUES(?,?,?,?,'staged',?)")
        .run(agent, dedupKey, chatId, payloadDigest, nowMs).changes;
      return stableResult(
        'telegram-owner',
        agent,
        nowMs,
        {
          eligible: ch === 1,
          deduped: ch === 0,
          ...(strictReviewed ? { muted: false, botAccountId, destinationDigest, ...(templateDigest ? { templateDigest } : {}) } : {}),
          destinationChatId: chatId,
          payloadDigest,
        },
        ch === 1 ? renderedText.slice(0, 1000) : undefined,
      );
    }

    case 'provenance-audit': {
      const records = Array.isArray(params.records)
        ? (params.records as { id: string; author?: string | null; sourceDigest?: string; sealed?: boolean }[])
        : [];
      let attributed = 0;
      let unattributedPreserved = 0;
      let sealedPreserved = 0;
      for (const r of records) {
        if (r.sealed) sealedPreserved++;
        if (r.author && String(r.author).trim()) attributed++;
        else unattributedPreserved++;
      }
      const checksum = digest(JSON.stringify({ total: records.length, attributed, unattributedPreserved, sealedPreserved }));
      db.prepare('INSERT INTO ops_provenance_audits(agent,total,attributed,unattributed,sealed,digest,created_at) VALUES(?,?,?,?,?,?,?)').run(agent, records.length, attributed, unattributedPreserved, sealedPreserved, checksum, nowMs);
      return stableResult('provenance-audit', agent, nowMs, {
        total: records.length,
        attributed,
        unattributedPreserved,
        sealedPreserved,
        inventedSpeakers: 0,
        checksum,
      });
    }

    case 'identity-proposal': {
      const proposals = Array.isArray(params.proposedChanges)
        ? (params.proposedChanges as { field: string; currentValue: string; proposedValue: string; rationale: string; evidenceDigest: string }[])
        : [];
      const proposalIds: string[] = [];
      const ins = db.prepare("INSERT OR IGNORE INTO ops_identity_proposals(agent,proposal_digest,field,status,applied,created_at) VALUES(?,?,?,'pending',0,?)");
      for (const pr of proposals) {
        if (!pr.field || !pr.evidenceDigest) continue;
        const pd = digest(JSON.stringify([agent, pr.field, pr.currentValue, pr.proposedValue, pr.evidenceDigest]));
        if (ins.run(agent, pd, pr.field, nowMs).changes) proposalIds.push(pd);
      }
      return stableResult('identity-proposal', agent, nowMs, {
        stagedCount: proposalIds.length,
        autoAppliedCount: 0,
        proposalIds,
      });
    }

    case 'usage-summary': {
      const windowDays = Math.max(1, Number(params.windowDays ?? 7));
      const sinceIso = new Date(nowMs - windowDays * 86_400_000).toISOString();
      let totalTokens = 0;
      let totalUsd = 0;
      let turns = 0;
      if (hasTable(db, 'usage')) {
        const row = db
          .prepare('SELECT count(*) turns, coalesce(sum(input_tokens + output_tokens), 0) tokens, coalesce(sum(cost_usd), 0) usd FROM usage WHERE created_at >= ?')
          .get(sinceIso) as { turns: number; tokens: number; usd: number } | undefined;
        turns = Number(row?.turns ?? 0);
        totalTokens = Number(row?.tokens ?? 0);
        totalUsd = Math.round(Number(row?.usd ?? 0) * 10000) / 10000;
      }
      const periodKey = `${new Date(nowMs).toISOString().slice(0, 10)}:${windowDays}d`;
      db.prepare('INSERT INTO ops_usage_summaries(agent,period_key,total_tokens,total_usd,turns,updated_at) VALUES(?,?,?,?,?,?) ON CONFLICT(agent,period_key) DO UPDATE SET total_tokens=excluded.total_tokens,total_usd=excluded.total_usd,turns=excluded.turns,updated_at=excluded.updated_at').run(agent, periodKey, totalTokens, totalUsd, turns, nowMs);
      const summary = `Usage (${windowDays}d): ${turns} turns, ${totalTokens} tokens, $${totalUsd.toFixed(4)}.`;
      return stableResult('usage-summary', agent, nowMs, { windowDays, totalTokens, totalUsd, turns, checksum: digest(summary) }, summary);
    }

    case 'voice-context': {
      const maxChars = Math.max(200, Math.min(8000, Number(params.maxChars ?? 2000)));
      let selectedConversations = 0;
      let excludedPrivate = 0;
      let excludedForgotten = 0;
      let used = 0;
      const picked: string[] = [];
      if (hasTable(db, 'conversations') && hasTable(db, 'messages')) {
        const convs = db.prepare('SELECT id, title, private, partner FROM conversations WHERE archived_at IS NULL ORDER BY updated_at DESC LIMIT 30').all() as { id: string; title: string; private: number; partner: string | null }[];
        for (const c of convs) {
          if (c.private || c.partner) {
            excludedPrivate++;
            continue;
          }
          const msgs = db.prepare('SELECT content, meta FROM messages WHERE conversation_id = ? ORDER BY id DESC LIMIT 6').all(c.id) as { content: string; meta: string | null }[];
          if (msgs.some((m) => isForgottenOrInvalidMeta(m.meta))) {
            excludedForgotten++;
            continue;
          }
          const snippet = `${c.title}: ${msgs.map((m) => m.content.slice(0, 80)).join(' / ')}`;
          if (used + snippet.length > maxChars) break;
          used += snippet.length;
          picked.push(c.id);
          selectedConversations++;
        }
      }
      return stableResult('voice-context', agent, nowMs, {
        selectedConversations,
        excludedPrivate,
        excludedForgotten,
        contextChars: used,
        checksum: digest(JSON.stringify(picked)),
      });
    }

    case 'archive-index': {
      const relDirs = Array.isArray(params.relativeDirs) ? params.relativeDirs.map(String) : ['library', 'uploads'];
      let indexedFiles = 0;
      let totalBytes = 0;
      let skippedUnsafe = 0;
      const entries: [string, string, number][] = [];
      const trackChanges = Boolean(params.trackChanges);
      const prevShas = new Map<string, string>();
      if (trackChanges) {
        const prevRows = db.prepare('SELECT rel_path, sha256 FROM ops_archive_index WHERE agent = ?').all(agent) as { rel_path: string; sha256: string }[];
        for (const r of prevRows) prevShas.set(r.rel_path, r.sha256);
      }
      const changedFiles: string[] = [];
      const upsert = db.prepare('INSERT INTO ops_archive_index(agent,rel_path,sha256,size_bytes,updated_at) VALUES(?,?,?,?,?) ON CONFLICT(agent,rel_path) DO UPDATE SET sha256=excluded.sha256,size_bytes=excluded.size_bytes,updated_at=excluded.updated_at');

      const walkSafe = (relBase: string) => {
        if (!relBase || relBase.startsWith('/') || relBase.includes('..') || relBase.includes('\\')) {
          skippedUnsafe++;
          return;
        }
        const abs = join(ctx.dataDir, ...relBase.split('/'));
        if (!existsSync(abs)) return;
        if (lstatSync(abs).isSymbolicLink()) {
          skippedUnsafe++;
          return;
        }
        for (const ent of readdirSync(abs, { withFileTypes: true })) {
          const childRel = `${relBase}/${ent.name}`;
          const childAbs = join(abs, ent.name);
          if (ent.isSymbolicLink()) {
            skippedUnsafe++;
            continue;
          }
          if (ent.isDirectory()) {
            if (childRel.split('/').length < 8) walkSafe(childRel);
          } else if (ent.isFile()) {
            const st = statSync(childAbs);
            const sha = sha256FileBounded(childAbs);
            if (trackChanges && prevShas.get(childRel) !== sha) changedFiles.push(childRel);
            upsert.run(agent, childRel, sha, st.size, nowMs);
            entries.push([childRel, sha, st.size]);
            indexedFiles++;
            totalBytes += st.size;
          }
        }
      };
      for (const d of relDirs) walkSafe(d);
      entries.sort((a, b) => a[0].localeCompare(b[0]));
      changedFiles.sort();
      return stableResult('archive-index', agent, nowMs, {
        indexedFiles,
        totalBytes,
        skippedUnsafe,
        indexDigest: digest(JSON.stringify(entries)),
        ...(trackChanges ? { changedFiles, entries } : {}),
      });
    }
  }
}

/** Compares actual processor output against expected output digest on isolated fixtures. */
export function verifyProcessorEquivalence(
  ctx: ProcessorContext,
  input: ProcessorInput,
  expectedOutputs: Record<string, unknown>,
): { matched: boolean; actualDigest: string; expectedDigest: string; actual: ProcessorResult } {
  const actual = runOperationalProcessor(ctx, input);
  const expectedDigest = digest(JSON.stringify({ area: input.area, agent: ctx.agent, outputs: expectedOutputs }));
  return {
    matched: actual.outputDigest === expectedDigest,
    actualDigest: actual.outputDigest,
    expectedDigest,
    actual,
  };
}
