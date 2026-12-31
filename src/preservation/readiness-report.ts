// 9.4.2 Priority 2: Machine-readable operational readiness report distinguishing all 8 workflow states.
// A suspended, unverified, missing-integration, review-only, or unsupported workflow NEVER counts as fully operational.
import { digest } from './vault.ts';
import { OPERATIONAL_CONTRACTS, type OperationalArea } from './processors.ts';

export type OperationalClassification =
  | 'verified-equivalent'
  | 'verified-independent-replacement'
  | 'reviewed-reduced-replacement'
  | 'review-only'
  | 'intentionally-suspended'
  | 'missing-required-integration'
  | 'unverified-external-dependency'
  | 'unsupported';

export const ALL_CLASSIFICATIONS: readonly OperationalClassification[] = [
  'verified-equivalent',
  'verified-independent-replacement',
  'reviewed-reduced-replacement',
  'review-only',
  'intentionally-suspended',
  'missing-required-integration',
  'unverified-external-dependency',
  'unsupported',
];

export interface WorkflowOperationalEntry {
  slotId: string;
  sourceDigest: string;
  /** Optional agent tag on evidence; if provided and different from report agent, claim is rejected/downgraded. */
  agent?: string;
  area?: OperationalArea;
  classification: OperationalClassification;
  ownerReviewed: boolean;
  /** Optional approved source revision digest; if different from sourceDigest, verification is invalidated as stale. */
  approvedSourceDigest?: string;
  /** Required for verified-equivalent and verified-independent-replacement: actual vs expected output digests. */
  equivalence?: {
    expectedDigest: string;
    actualDigest: string;
    fixtureTested: boolean;
    /** Optional provenance bindings on the equivalence evidence to prevent replay/cross-agent substitution. */
    agent?: string;
    slotId?: string;
    sourceDigest?: string;
    evidenceId?: string;
  };
  missingIntegrations?: string[];
  unverifiedExternalDependencies?: string[];
  notes?: string;
}

export interface OperationalReadinessOptions {
  /** Authoritative map of expected inventory slotId -> current sourceDigest. Missing or changed slots block retirement. */
  expectedInventory?: Record<string, string>;
  /** Optional signed source inventory fingerprint tied to this report. */
  sourceFingerprint?: string;
}

export interface OperationalReadinessReport {
  format: 'noetrel-operational-readiness/1';
  agent: string;
  generatedAt: string;
  sourceFingerprint?: string;
  expectedWorkflowCount?: number;
  totalWorkflows: number;
  counts: Record<OperationalClassification, number>;
  /** Strictly workflows with verified live/fixture output equivalence or verified independent replacement. */
  fullyOperationalCount: number;
  /** Workflows that are explicitly handled (fully operational + owner-reviewed reduced/review-only/suspended). */
  accountedForCount: number;
  /** Workflows blocking complete retirement of the source harness. */
  blockers: { slotId: string; reason: string; classification: OperationalClassification }[];
  readyForCompleteRetirement: boolean;
  reportDigest: string;
  workflows: Array<
    WorkflowOperationalEntry & {
      effectiveClassification: OperationalClassification;
      fullyOperational: boolean;
      contractDeclared: boolean;
      downgradeReason?: string;
    }
  >;
}

const HEX64 = /^[0-9a-f]{64}$/;

/**
 * Computes an honest, tamper-evident operational readiness report.
 * Refuses to classify any workflow as `verified-equivalent` or `verified-independent-replacement`
 * unless an isolated fixture equivalence test actually ran, belongs to the same agent & current source revision,
 * is not replayed from another slot, and its actualDigest matched expectedDigest.
 */
export function buildOperationalReadinessReport(
  agent: string,
  entries: readonly WorkflowOperationalEntry[],
  now = new Date(),
  opts?: OperationalReadinessOptions,
): OperationalReadinessReport {
  if (!agent || !/^[a-z0-9-]{4,40}$/.test(agent)) throw Error('Invalid agent id');
  const seen = new Set<string>();
  const seenEvidenceIds = new Set<string>();
  const counts: Record<OperationalClassification, number> = {
    'verified-equivalent': 0,
    'verified-independent-replacement': 0,
    'reviewed-reduced-replacement': 0,
    'review-only': 0,
    'intentionally-suspended': 0,
    'missing-required-integration': 0,
    'unverified-external-dependency': 0,
    unsupported: 0,
  };
  const blockers: OperationalReadinessReport['blockers'] = [];
  const workflows: OperationalReadinessReport['workflows'] = [];
  const expectedInv = opts?.expectedInventory;

  for (const e of entries) {
    if (!e.slotId || seen.has(e.slotId) || !HEX64.test(e.sourceDigest)) throw Error(`Invalid workflow entry: ${e.slotId}`);
    seen.add(e.slotId);
    let effective: OperationalClassification = e.classification;
    let downgradeReason: string | undefined;
    const contractDeclared = Boolean(e.area && OPERATIONAL_CONTRACTS[e.area]);
    const expectedDigestForSlot = expectedInv?.[e.slotId];
    const foreignSlot = Boolean(expectedInv && !(e.slotId in expectedInv));
    const revisionChanged =
      (expectedDigestForSlot !== undefined && expectedDigestForSlot !== e.sourceDigest) ||
      (e.approvedSourceDigest !== undefined && e.approvedSourceDigest !== e.sourceDigest) ||
      (e.equivalence?.sourceDigest !== undefined && e.equivalence.sourceDigest !== e.sourceDigest);
    const wrongAgent =
      (e.agent !== undefined && e.agent !== agent) ||
      (e.equivalence?.agent !== undefined && e.equivalence.agent !== agent);
    const wrongSlot = e.equivalence?.slotId !== undefined && e.equivalence.slotId !== e.slotId;
    const labelOnlyDigest = Boolean(
      e.equivalence?.expectedDigest && e.equivalence.expectedDigest === digest(e.slotId),
    );
    const replayedEvidence = Boolean(e.equivalence?.evidenceId && seenEvidenceIds.has(e.equivalence.evidenceId));
    if (e.equivalence?.evidenceId) seenEvidenceIds.add(e.equivalence.evidenceId);

    // Never allow claiming verified equivalence without real fixture digest comparison, matching agent/revision, and a declared contract!
    if (foreignSlot) {
      effective = 'unverified-external-dependency';
      downgradeReason = 'Foreign workflow slot not present in expected inventory';
    } else if (effective === 'verified-equivalent' || effective === 'verified-independent-replacement') {
      const eq = e.equivalence;
      const validEq =
        Boolean(eq?.fixtureTested) &&
        HEX64.test(eq?.expectedDigest ?? '') &&
        HEX64.test(eq?.actualDigest ?? '') &&
        eq!.expectedDigest === eq!.actualDigest;
      if (wrongAgent) {
        effective = 'unverified-external-dependency';
        downgradeReason = 'Equivalence evidence belongs to a different agent';
      } else if (wrongSlot) {
        effective = 'unverified-external-dependency';
        downgradeReason = 'Equivalence evidence belongs to a different workflow slot';
      } else if (labelOnlyDigest) {
        effective = 'unverified-external-dependency';
        downgradeReason = 'Rejected slot-label digest as equivalence proof';
      } else if (replayedEvidence) {
        effective = 'unverified-external-dependency';
        downgradeReason = 'Replayed equivalence evidence identifier detected';
      } else if (revisionChanged) {
        effective = 'unverified-external-dependency';
        downgradeReason = 'Source revision changed after approval or verification';
      } else if (!contractDeclared) {
        effective = 'unsupported';
        downgradeReason = 'Missing declared operational contract';
      } else if (!e.ownerReviewed) {
        effective = 'unverified-external-dependency';
        downgradeReason = 'Missing owner review';
      } else if (!validEq) {
        effective = 'unverified-external-dependency';
        downgradeReason = 'Missing or mismatched equivalence verification digest';
      } else if (e.missingIntegrations?.length) {
        effective = 'missing-required-integration';
        downgradeReason = `Missing integration(s): ${e.missingIntegrations.join(', ')}`;
      } else if (e.unverifiedExternalDependencies?.length) {
        effective = 'unverified-external-dependency';
        downgradeReason = `Unverified external dependency: ${e.unverifiedExternalDependencies.join(', ')}`;
      }
    } else if (effective === 'reviewed-reduced-replacement' && (!e.ownerReviewed || revisionChanged || wrongAgent)) {
      effective = 'unverified-external-dependency';
      downgradeReason = wrongAgent
        ? 'Evidence belongs to a different agent'
        : revisionChanged
          ? 'Source revision changed after reduced-replacement approval'
          : 'Reduced replacement requires owner review';
    } else if ((effective === 'review-only' || effective === 'intentionally-suspended') && revisionChanged) {
      effective = 'unverified-external-dependency';
      downgradeReason = 'Source revision changed after workflow review';
    }

    counts[effective]++;
    const fullyOperational = effective === 'verified-equivalent' || effective === 'verified-independent-replacement';

    if (effective === 'missing-required-integration' || effective === 'unverified-external-dependency' || effective === 'unsupported') {
      blockers.push({
        slotId: e.slotId,
        classification: effective,
        reason: downgradeReason ?? e.notes ?? effective,
      });
    }

    workflows.push({
      ...e,
      effectiveClassification: effective,
      fullyOperational,
      contractDeclared,
      ...(downgradeReason ? { downgradeReason } : {}),
    });
  }

  // Missing workflows from the authoritative inventory are ALWAYS blockers and prevent retirement readiness.
  if (expectedInv) {
    for (const slotId of Object.keys(expectedInv).sort()) {
      if (!seen.has(slotId)) {
        counts['missing-required-integration']++;
        blockers.push({
          slotId,
          classification: 'missing-required-integration',
          reason: 'Workflow present in source inventory is missing from operational readiness evidence',
        });
      }
    }
  }

  const fullyOperationalCount = counts['verified-equivalent'] + counts['verified-independent-replacement'];
  const accountedForCount =
    fullyOperationalCount +
    counts['reviewed-reduced-replacement'] +
    counts['review-only'] +
    counts['intentionally-suspended'];
  const expectedWorkflowCount = expectedInv ? Object.keys(expectedInv).length : undefined;
  const completeInventory = expectedWorkflowCount === undefined || seen.size >= expectedWorkflowCount;

  const body = {
    format: 'noetrel-operational-readiness/1' as const,
    agent,
    generatedAt: now.toISOString(),
    ...(opts?.sourceFingerprint ? { sourceFingerprint: opts.sourceFingerprint } : {}),
    ...(expectedWorkflowCount !== undefined ? { expectedWorkflowCount } : {}),
    totalWorkflows: workflows.length,
    counts,
    fullyOperationalCount,
    accountedForCount,
    blockers,
    readyForCompleteRetirement: workflows.length > 0 && completeInventory && blockers.length === 0,
    workflows,
  };
  return {
    ...body,
    reportDigest: digest(JSON.stringify({ agent, sourceFingerprint: opts?.sourceFingerprint ?? null, totalWorkflows: body.totalWorkflows, counts, blockers })),
  };
}
