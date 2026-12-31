# Rehearse a companion migration offline

## 9.4.2 — Exclusive-writer handover, quiescence, and rollback sequence

Migrated companions always start in `staged-inactive` with `holder = "source"`. Noetrel never auto-activates imported workflows, never grants messaging permissions during import, and enforces the exclusive-writer lease across scheduling (`nativeTick` / `dispatch`), manual resume (`changeProgram` and `POST /api/workflows/:id/resume`), dynamic delivery producers, operational processors, and external room/owner transports. Ordinary non-migrated companions remain unaffected.

A local candidate database flag cannot stop an independently running external source harness from writing or sending. Operators performing an authorized live transition MUST execute the following sequence in strict order:

1. **Preserve and verify a complete encrypted recovery backup.** Run an isolated per-agent encrypted backup and independent disposable restore verification (`agent-backup.ts`) on protected storage with verified destination and temporary filesystem headroom before changing any writer state.
2. **Pause the source harness and establish source quiescence.** Stop or pause all source writers and scheduled timers on the source host, confirm zero active/in-flight source jobs, record the exact `pausedAt` timestamp and `lastSourceEventAt` timestamp (`pausedAt >= lastSourceEventAt`), and compute the SHA-256 `sourceQuiescenceEvidence` verification digest.
3. **Capture and reconcile the final incremental delta.** Run read-only discovery (`scripts/discover-workflows.py`) on the frozen post-pause source snapshot, compare against the staged inventory (`compareDiscoveryInventories`) to separate source-content changes from scanner-version changes, verify zero unresolved required or ambiguous dependencies, and refresh `finalDeltaDigest` and operational readiness evidence (`buildOperationalReadinessReport`).
4. **Hand over exclusive ownership under epoch fencing.** Call `CutoverController.handoverToCandidate(...)` with the exact expected current `epoch`, `sourcePausedConfirmed: true`, verified `sourceQuiescenceEvidence` (or 64-hex `sourceQuiescenceDigest`), and `finalDeltaDigest`. This atomically advances the monotonic `epoch`, records `final_sync_done = 1`, and transitions the lease to `holder = "candidate"`, `phase = "cutover-active"`.
5. **Activate reviewed workflows selectively.** Resume only owner-approved workflows bound to the current revision and epoch. Any unapproved, stale-revision, or revoked-destination workflow fails closed before transport or consequential database writes.
6. **Rollback to source without data loss.** Call `CutoverController.rollbackToSource({ expectedEpoch })` to immediately abort queued/in-flight candidate work (`onOwnershipLoss`), advance the monotonic `epoch`, return `holder = "source"` (`phase = "rolled-back"`), and export every `migration_post_cutover_records` entry with its SHA-256 `deltaDigest`. Any external request that already crossed the transport boundary stays recorded as `uncertain` without automatic retry or false acknowledgement; revoked permissions stay blocked by the monotonic `migration_revocation_floor`, and confirmed deliveries stay protected by monotonic `migration_delivery_watermarks`.

### Snapshot, Generation, Provider & Offline Acceptance Guarantees

- **Durable snapshot + generation ownership:** Migrated programs are durably bound in `migration_program_bindings` and sealed control-vault membership (`migration-membership-<agent>`) to `(installation, agent, migration_generation, source_fingerprint, source_revision, epoch)`. Deleting the `migration_lease` row or table, staging a different snapshot or new generation, or restoring an older DB snapshot fails closed with zero effects. Atomic final-delta promotion (`handoverToCandidate(..., { nextSourceFingerprint, unchangedProgramIds })`) updates unchanged valid jobs without stranding them while holding modified jobs for explicit re-review.
- **Root-scoped recurring provider lifecycle:** Per-agent external workflow providers persist in `<dataDir>/workflow-providers.json` (`GET/PUT /api/workflows/providers`), register root-scoped fetchers via `syncCompanionProviders(app)` (keyed by `(resolve(dataDir), agent, key)` so independent roots using `main` cannot collide), run automatically via `ReminderScheduler` before `nativeTick`, unregister cleanly on shutdown, and enforce vault credential revocation, `Retry-After` / HTTP `429` pacing, bounded retries, quiet hours, expiry, last-good cache preservation, and untrusted-content screening.
- **Automatic 8-state evidence engine:** `refreshOperationalReadiness()` automatically computes and persists `OperationalReadinessReport` on operational execution completion and `GET /api/workflows/readiness` from `migration_expected_inventory`, independent `migration_reference_outputs`, and observed `ops_execution_history`, rejecting self-certification, slot-label digests, missing/duplicate/foreign slots, stale revisions, altered outputs, replayed evidence IDs, swapped roots/agents, revoked approvals, expired dependencies, corrupt metadata, and older DB restores.
- **Offline acceptance CLI (`scripts/migration-acceptance.ts`), offline candidate prep (`src/preservation/offline-rehearsal.ts`) & authenticated verifier (`src/preservation/acceptance-verifier.ts`):**
  - Synthetic 945-case matrix: `NOETREL_STRICT_AGENTS=1 node scripts/migration-acceptance.ts --synthetic --agents 3 --slots 45 --offline --intercept-all --assert-complete`
  - Read-only preflight over a legacy recovery set (verifies archives, maps stable source IDs, flags host paths, emits unsigned review requests):
    `NOETREL_STRICT_AGENTS=1 node scripts/migration-acceptance.ts preflight --recovery-set "$RECOVERY_SET" --agent "$AGENT_ID" --job-map "$JOB_MAP" --out "$PREFLIGHT_OUT" --offline --assert-complete`
  - Offline isolated candidate preparation (fresh disposable DB, eligible data import, isolated disposable replay so synthetic provider state never contaminates preserved `ops_discord_positions` / recovery tables, monotonic wall-clock `executed_at` separated from projected schedule `due` / `execution_mode`, per-slot `slotResults`, rollback verification, `.nbak` backup & disposable restore drill with exact set equality checks; supports `--assert-complete`; never mints signatures or approvals):
    `NOETREL_STRICT_AGENTS=1 node scripts/migration-acceptance.ts prepare-candidate --recovery-set "$RECOVERY_SET" --candidate-dir "$CANDIDATE_DIR" --agent "$AGENT_ID" --job-map "$JOB_MAP" --provider-inputs "$PROVIDER_INPUTS" --recovery-passphrase-env RECOVERY_PASS --backup-passphrase-env BACKUP_PASS --out "$PREP_OUT" --offline --intercept-all --no-activation --assert-complete`
  - Offline non-destructive compatibility reconciliation for previously prepared inputs (identifies old DM routes, placeholder/unreviewed notices, partition-only embedding definitions, incomplete host bindings, missing gateway inbound events, and changed revisions requiring fresh review; never mutates originals, never promotes old approvals, retains 45 slots & 12 holds, and keeps projected schedules separate from real elapsed observations):
    `NOETREL_STRICT_AGENTS=1 node scripts/migration-acceptance.ts reconcile-inputs --recovery-set "$RECOVERY_SET" --agent "$AGENT_ID" --job-map "$JOB_MAP" --provider-inputs "$PROVIDER_INPUTS" --out "$COMPAT_OUT" --offline`
  - Clean offline baseline registration (zero test-only DB insertion):
    `NOETREL_STRICT_AGENTS=1 node scripts/migration-acceptance.ts register-baseline --agent-dir "$CANDIDATE_DIR" --agent "$AGENT_ID" --inventory "$SIGNED_INVENTORY" --reference "$GOLDEN" --trust "$TRUST" --offline`
  - Protected Mac verification (separately authorized run inside encrypted sandbox only; real wall clock, real disk free space, independently measured build provenance, explicit `--agent`, exact set equality on `discordPositionDigests`/`preservedDeliveryDigests`, bounded-memory 4 MiB streaming SHA-256 for >2 GiB archives; never defaults to live directories):
    `NOETREL_STRICT_AGENTS=1 node scripts/migration-acceptance.ts --snapshot "$CANDIDATE_DIR" --agent "$AGENT_ID" --reference "$GOLDEN" --inventory "$SIGNED_INVENTORY" --trust "$TRUST" --offline --intercept-all --no-activation --assert-complete --report "$ENCRYPTED_REPORT"`
  - Note: `--now` and `--free-gib-override` are strictly blocked in real protected verdicts (`SIMULATION_OVERRIDE_FORBIDDEN`) unless explicit `--simulate` is passed for isolated simulation tests. Future-projected calendar observations (`execution_mode='projected-schedule'` or `due > now + 5m`) are explicitly rejected (`PROJECTED_SCHEDULE_UNQUALIFIED`) unless BOTH the signed reference slot AND signed owner approval explicitly set `allowProjectedScheduleEvidence: true`, while `executed_at` remains strictly bounded to real wall time (`<= now + 5m`).
  - **Final workflow qualification guarantees (W04, W05, W12, W19, W21, W22, W27, W37 & Git-free QA packaging):**
    - **Contract satisfaction vs. diagnostic execution (`evaluateOperationalContractSatisfaction`):** `runtime.ts`, `offline-rehearsal.ts`, `evidence.ts`, and `acceptance-verifier.ts` enforce the same operational contract gate: a diagnostic run whose contract is unsatisfied (`host-binding-audit` missing required binding kinds or invalid bindings, `embedding-index` missing model/scope/worker or pending/stale vectors, `health-integrity` failing integrity or disk headroom, `scheduled-backup` preflight-only `verified: false`) NEVER records `status = 'completed'`, persists its exact failure reason, downgrades effective readiness, excludes the slot from qualified counts, and fails `prepare-candidate --assert-complete` and protected verification (`CONTRACT_UNSATISFIED`) even if digests match.
    - **W12 reminders (`reminder-eligibility`):** excludes private, partner, archived, forgotten, and invalid-metadata last turns without resurfacing earlier turns; suppresses under quiet hours and prevents duplicate effects across replay/restart.
    - **W21 Discord checkpoints (`discord-mentions`):** authoritative per-agent monotonic `BigInt` (`> 2^53` safe) cursors and sticky `suspended = 1` holds protected by SQLite `SAVEPOINT` + pre-write ownership checks; never advances on invalid batches, revoked leases, or rollback, and never replays preserved historical failures.
    - **W19 inbound Discord gateway (`discord-gateway`):** uses the real `DiscordBridge` inbound `MESSAGE_CREATE` gateway path replying strictly in the originating explicitly reviewed guild channel (independent of `discord-room` targets, zero cross-workflow room/DM/webhook fallback, zero competing scheduled `notify` timer, durable `bridge_inbound` deduplication across restart, mid-turn cancellation before transport on ownership loss/stop, and thread-parent + channel suspension enforcement). Offline preparation requires an explicit inbound `gatewayEvent`, derives receipts strictly from the captured intercepted reply, and binds `(inbound_event_id, reply_message_id, inbound_event_digest)` + `bridge_inbound` + `private_deliveries` so constructed receipts alone fail protected verification (`GATEWAY_INBOUND_PROOF_MISSING`). Independent owner DMs (`discord-dm`) remain separate.
    - **W05 & W37 Telegram owner notices (`telegram-owner`):** never fall back to generic `"Notice for Wxx"` placeholders; in the migrated reviewed-notice path (`approved-workflow-notice`), require explicit authenticated `reviewedTemplate`, 64-hex `templateDigest`, explicit `approvedOwnerChatId`, and explicit `approvedBotAccountId` (zero self-approval defaults) bound to route, agent, revision, and scope; refuse placeholders, missing/tampered templates, wrong bot/owner/agent/revision/scope, muted delivery, stale approvals, and duplicate sends with zero intercepted sends or acknowledgements while preserving notice history.
    - **W22 per-agent embedding worker (`embedding-index`):** drives and audits each companion's own `MemoryVectors.index()` (`memory_vectors`) against active non-superseded memories (handling batches, edits, model changes, transient `503`/timeout retry, restart, rollback, `.nbak` restore, and cross-agent isolation for both main and non-main companions). Offline preparation never fabricates placeholder `Float32Array([1, 0, 0, 0])` vectors: imported metadata-only entries are preserved inertly in `ops_preserved_vector_metadata` with zero fabricated `memory_vectors` rows, bare provider booleans (`workerScheduled: true`) alone never establish worker execution, and completion requires either a real `MemoryVectors.index()` execution (via explicit loopback `embeddingFixture`, distinguishing `executionOrigin = 'synthetic-local-fixture'` from `'live-model-binding'`) or genuine finite Float32 bytes with matching `suppliedVectorProvenance` (`'verified-supplied-vectors'`). Atomic `beforeWrite` rechecks inside `MemoryVectors.index()` abort in-flight revocation before writing any vector row; `inspectMemoryVectorsAudit()` validates Float32 alignment, finite values, consistent/expected dimensions (`>= 2`), `memorySetDigest`, and `vectorsDigest` without rejecting equal vectors on equality alone; and `ops_embedding_worker_runs` is enforced consistently across candidate preparation, `refreshOperationalReadiness()`, and protected verification (`EMBEDDING_WORKER_PROOF_MISSING`).
    - **Synthetic-only time-relative replay fixtures (`src/preservation/synthetic-fixtures.ts`):** `prepareTimeRelativeSyntheticFixture()` / `prepareAllTimeSensitiveSyntheticFixtures()` prepare isolated synthetic `fresh` and `expired` relative windows around `plannedOccurrenceMs` for the four time-sensitive replay categories (`local-conditions`, `event-collection`, `calendar-planning`, `reminder-eligibility`, plus `session-window`), deep-freezing independent expected outputs and digests BEFORE replay, strictly rejecting any real/archived observation inputs, never overriding real wall observation clocks or weakening expiry rules, and never counting silence on an expired dynamic window as an acknowledged send.
    - **W04 & W27 explicit replacement contracts (`host-binding-audit`):** read-only SHA-256 and revision verification requiring BOTH valid `interpreter` AND `script` bindings for `source-inspection` (W04) and a valid `utility` binding for `utility`/`utility-and-evidence` (W27) (`valid`, `missing`, `changed`, `stale-revision`, `wrong-agent`, `wrong-binding-kind`), explicitly disclosing limited replacements while preserving originals and never inferring full legacy memory maintenance or verified external service operation.
    - **Git-free QA acceptance package (`scripts/build-qa-package.ts`):** exports cleanly from committed `HEAD` via `git archive`, writes and verifies genuine `build-provenance.json` (`noetrel-build-provenance/1`), and confirms `resolveCurrentBuildProvenance` resolves `source = 'build-provenance-file'` without `.git`.
  - **Backup coverage, separated external `recovery/` archives & bounded-memory legacy `> 1.5 GiB` v1 recovery (`src/preservation/agent-backup.ts`):**
    - Native `.nbak` v1 creation & synchronous single-buffer read limits remain strictly capped at `1 GiB` per file and `1.5 GiB` aggregate/archive (`MAX_NBAK_V1_FILE_BYTES`, `MAX_NBAK_V1_PAYLOAD_BYTES`, `MAX_NBAK_V1_ARCHIVE_BYTES`; `512 MiB` single JSON encrypted payload limit).
    - External source archives and any pre-existing non-migration files under `recovery/` remain outside `.nbak` and are hashed with bounded-memory 4 MiB streaming SHA-256 (`sha256FileBounded`). Whenever `recovery/` contains any regular files, `manifest.selfContained = false`, `manifest.coverageLimitations` explicitly discloses the exclusion and byte/file counts, and `manifest.externalArchives` records a safe, agent-bound inventory (`refId = sha256(['noetrel-external-archive-ref-v1', agentId, relPath])`, `category`, `sizeBytes`, `sha256`, `inventoryDigest`) with zero private filenames, paths, contents, or secrets. Self-contained backups with no files in `recovery/` set `selfContained = true` and omit `externalArchives` without spurious warnings.
    - Native-only restoration (`restoreAgentBackup` without `externalArchiveDir`) of a non-self-contained backup explicitly returns `completeRecovery: false` (`recoveryCompleteness: 'native-only-missing-external'`). Complete combined restoration requires `restoreCombinedAgentBackup` (or `restore-combined-backup` CLI) supplying verified matching external archives; missing, swapped, corrupted, unexpected, or foreign-agent external files fail closed before materializing `targetDir`.
    - For valid legacy `.nbak` v1 archives larger than `1.5 GiB` (e.g., created by prior build `f8f5255fc`), synchronous `verifyAgentBackup` / `restoreAgentBackup` keep their early `1.5 GiB` refusal while the bounded-memory streaming path (`verifyLegacyLargeBackup`, `restoreLegacyLargeBackup`, `convertLegacyLargeBackup`) authenticates AES-256-GCM (`authTag` + agent-bound AAD), gzip CRC32/ISIZE, tar checksums, manifest digest, every file SHA-256, incremental ancestor chain linkage, SQLite integrity/foreign keys/counts, disk headroom, and inactive candidate lease state inside a private staging directory before exposing any files in `targetDir` (leaving originals strictly read-only):
      - `NOETREL_STRICT_AGENTS=1 node scripts/migration-acceptance.ts verify-legacy-backup --file "$OLD_NBAK" --agent "$AGENT_ID" --backup-passphrase-env BACKUP_PASS --offline`
      - `NOETREL_STRICT_AGENTS=1 node scripts/migration-acceptance.ts recover-legacy-backup --file "$OLD_NBAK" [--archive-dir "$BAK_DIR"] [--external-archive-dir "$EXT_DIR"] --target-dir "$RESTORE_DIR" --agent "$AGENT_ID" --backup-passphrase-env BACKUP_PASS --offline [--assert-complete]`
      - `NOETREL_STRICT_AGENTS=1 node scripts/migration-acceptance.ts convert-legacy-backup --file "$OLD_NBAK" [--archive-dir "$BAK_DIR"] --out-backup "$NEW_NBAK" --out-external-dir "$NEW_EXT_DIR" --agent "$AGENT_ID" --backup-passphrase-env BACKUP_PASS --offline`
      - `NOETREL_STRICT_AGENTS=1 node scripts/migration-acceptance.ts restore-combined-backup --file "$NEW_NBAK" [--archive-dir "$BAK_DIR"] --external-archive-dir "$NEW_EXT_DIR" --target-dir "$RESTORE_DIR" --agent "$AGENT_ID" --backup-passphrase-env BACKUP_PASS --offline`

#### Protected Acceptance Input Formats, Trust Configuration, Build Provenance & Layout

All protected acceptance inputs are authenticated with Ed25519 signatures over `SHA-256("<domain>:" + canonicalJson(payload))` (sorted object keys, UTF-8). Unsigned manifests, caller-supplied `actualDigest` values, unauthenticated `ownerReviewed` booleans, empty archive checklists, missing candidate databases, missing/mismatched `--agent`, tampered stored `output_json`/`payload_text`, inconsistent delivery recipient/channel/account/guild fields, stale `executed_at`, unscheduled/mismatched `due` occurrences, unverified baseline counts, and `--report` paths aliasing or sitting inside `--snapshot` always fail closed with nonzero exit status and structured rejection codes.

**Where build identity is measured:** `resolveCurrentBuildProvenance(repoRoot)` independently reads `package.json` (`version`), computes a live `sourceTreeDigest` over core preservation & verifier files (`PROVENANCE_CORE_FILES`), and resolves `commitSha` from either (a) an independently pinned `build-provenance.json` (`noetrel-build-provenance/1`, verified against live `version` and `sourceTreeDigest` so Git-free exports remain verifiable), or (b) direct local `.git/HEAD` resolution. Caller CLI flags can never override the measured build SHA; missing build proof blocks protected acceptance (`BUILD_PROVENANCE_UNPINNED` / `BUILD_PROVENANCE_MISSING`).

**Qualifying changed dependency graphs, portable paths & external prerequisites:** Run `scripts/discover-workflows.py` + `analyzeWorkflowRequalification()` (and `preflight`) on the frozen snapshot. Any changed dependency graph, host-specific path (`hostPaths` / `portabilityFindings`), or external provider prerequisite changes the workflow's `revision` or requires an explicit path mapping / substitution bound to `(agent, sourceDigest)` and a fresh Ed25519-signed owner approval (`ownerApprovals`) — stale approvals from an earlier revision or snapshot fingerprint are automatically rejected.

1. **Trust bundle (`--trust` or `NOETREL_ACCEPTANCE_TRUST`, `noetrel-acceptance-trust/1`):**
   - `trustedKeys`: `{ inventory, reference, approval, recovery }` (Ed25519 SPKI public key PEMs).
   - Required build provenance pins: `expectedBuildVersion`, `expectedCommitSha` (40-hex) and/or `expectedSourceTreeDigest` (64-hex); optional `maxEvidenceAgeHours`, `minRequiredFreeGiB`.
2. **Signed authoritative inventory (`--inventory`, `noetrel-signed-inventory/1`, signed by `inventory` key):**
   - `{ payload: { format, agent, expectedCount, sourceFingerprint, snapshotCutoff, jobs: [{ slotId, sourceId, revision, programId, area, routeKind, scheduleKind }] }, signature }`.
   - Identity is keyed strictly by stable `(slotId, sourceId)` — never array order; missing, duplicate, extra/foreign, swapped, or stale-revision entries fail closed.
3. **Signed independent reference bundle (`--reference`, `noetrel-acceptance-reference/1`, signed by `reference` key):**
   - `payload`: `{ format, agent, sourceFingerprint, snapshotCutoff, evidenceGeneratedAt, maxEvidenceAgeHours, expectedCount, slots[], ownerApprovals, recoveryManifest }`.
   - Each `slots[]` entry supplies `slotId`, `sourceId`, `programId`, `expectedRevision`, `area`, `expectedDisposition`, `expectedRouteKind`, optional `expectedDestinationHash`, `expectedRoute`, `expectedDue`, `expectedOutputs` / `expectedOutputDigest` / `expectedDeliveryDigest` / `expectedDeliveryContains`, `referenceSource`, and unique `evidenceId` (MUST NOT include `actualDigest`).
   - Nested `ownerApprovals` (`noetrel-owner-approvals/1`, signed by `approval` key): `{ payload: { format, agent, sourceFingerprint, approvedAt, approvals: [{ slotId, sourceId, revision, disposition, destinationHash?, approved }] }, signature }`.
   - Nested `recoveryManifest` (`noetrel-recovery-manifest/1`, signed by `recovery` key): `{ payload: { format, agent, sourceFingerprint, snapshotCutoff, candidateDbRelPath, baselineDbRelPath?, sourceArchives[], baselineCounts, minRequiredFreeGiB, offDeviceRecovery }, signature }`.
   - `recoveryManifest.payload.baselineCounts` verifies every declared field against observed SQLite state (failing closed on missing tables/adapters): `memories`, `conversations`, `messages`, `protectedRecords`, `activeDiscordPositions`, `suspendedDiscordPositions`, `failedDeliveries`, `pendingObservations`, plus record-level `protectedRecordDigests`, `discordPositionDigests`, and `preservedDeliveryDigests`.
   - Nested `offDeviceRecovery` (`noetrel-off-device-recovery/1`, signed by `recovery` key): `{ payload: { format, agent, mediaId, verifiedAt, archiveSha256s }, signature }` covering every declared archive SHA-256.
4. **Read-only snapshot layout (`--snapshot`, isolated encrypted directory):**
   - `<snapshot>/sara.db` (candidate DB containing real persisted `ops_execution_history`, `ops_delivery_evidence`, `private_deliveries`, `native_runs`, `native_versions`, `migration_evidence_meta`, `migration_lease`, `migration_program_bindings`, and baseline tables; verified read-only with `PRAGMA integrity_check` + `PRAGMA foreign_key_check`),
   - `<snapshot>/private-records/` (sealed control vault checked for monotonic `evidence-epoch-floor` and enrolled program route/schedule cross-checks),
   - `<snapshot>/agent-backups/<archive>.nbak` (native encrypted backup verified via real disposable `restoreCombinedAgentBackup()` — cross-checking `manifest.externalArchives` against declared `source-archive` entries, verifying restored external archive bytes against checklist SHA-256s, preserving separately archived supporting evidence for self-contained backups, and enforcing inactive-start),
   - `<snapshot>/recovery/<archive>` (all additional declared source recovery archives verified by SHA-256).
5. **Output report (`--report`, written outside `--snapshot` and never aliasing any input file, `noetrel-protected-acceptance/2`):**
   - Reports `buildProvenance`, `simulationOverridesUsed`, `workflowParity`, `recoveryReadiness`, `outstandingArtifacts` (enumerated per workflow when approvals/references/attestations are missing while completing all remaining read-only checks), and `transferAuthorization` (`authorized: false`, `activated: false`, `liveMessagesSent: 0`) separately; `readyForCompleteRetirement` requires BOTH `workflowParity.ready` and `recoveryReadiness.ready` with zero blockers.

```json
{
  "trustSample": {
    "format": "noetrel-acceptance-trust/1",
    "trustedKeys": { "inventory": "<SPKI-PEM>", "reference": "<SPKI-PEM>", "approval": "<SPKI-PEM>", "recovery": "<SPKI-PEM>" },
    "expectedBuildVersion": "9.4.2",
    "expectedCommitSha": "<40-hex-git-commit>",
    "expectedSourceTreeDigest": "<64-hex-core-tree-digest>",
    "maxEvidenceAgeHours": 72,
    "minRequiredFreeGiB": 5
  },
  "recoveryBaselineCountsSample": {
    "memories": 1,
    "conversations": 1,
    "messages": 1,
    "protectedRecords": 2,
    "activeDiscordPositions": 2,
    "suspendedDiscordPositions": 1,
    "failedDeliveries": 1,
    "pendingObservations": 1,
    "protectedRecordDigests": { "1": "<64-hex-sha256>" },
    "discordPositionDigests": { "120000000000000001": { "lastMessageId": "910000000000000001", "suspended": false } },
    "preservedDeliveryDigests": { "hist-fail-01": { "status": "failed", "payloadDigest": "<64-hex-sha256>" } }
  }
}
```

## Unreleased — Prepare local observations for review

Use the offline `program` command below with the exact enrolled `program`, a fresh `output` path and a separately approved operation file. Supply authorized snapshots locally. These commands do not fetch URLs, log in, run an imported script, change a live cursor or send anything. The output is an unsigned batch for the existing independent publisher to review, sign and pass to `submit-feed`. Keep all operation files, local terms, keys and source documents on the operator's protected host.

For the following four modes the signed monitor policy must declare the original `sources`, `independent: true` and one rule with metric `eligible` and minimum 1. Choose one mode per program. For the first three operations supply `rules` containing agent, profile, account and scope. Each snapshot in `snapshots` repeats these four values, its source digest `id` and observation time `observed` in Unix milliseconds. Never relabel a substitute source as the original.

| Operation | Signed policy addition | Local inputs and behavior |
|---|---|---|
| `prepare-alerts` | `alerts: true` | Add latitude, longitude and radiusMeters (1–500,000) to rules. Each snapshot has a revision digest and items with id, latitude, longitude, active, verified, beginTime, updateTime and endTime. Use Unix milliseconds from 2001-09-09 onward (at least 1,000,000,000,000) or an object with a numeric time field. Only active, in-range, publisher-verified events within their time window qualify. Bad times or unverifiable active local events hold the source. The timer checks expiry again before recording a match. |
| `prepare-pages` | `pages` with one id and approved revision per source | Each snapshot has status, verified and text. Compare SHA-256 of exact UTF-8 text against the approved baseline. Use consistent extraction and reject challenge pages before setting verified. Denied, rate-limited, empty and unverified pages leave gaps. The timer checks changes against receipts. A changed page needs a new approved baseline before it is accepted as normal. |
| `prepare-papers` | `papers: true` | Supply ageHours (1–168) and topics as below. Each snapshot has revision and items with id, title, abstract, published and categories. Use the same opaque publication version id across categories. Overlapping feeds yield one review per paper in the same agent, account, program source and scope. Conflicting content for one id holds coverage. |
| `prepare-extracts` | `documents: true` and `extracts: true` | Supply the signed plan, publicKey, keyHash and signature used by register-extracts, plus documents. Each document repeats the four boundaries, source digest and complete plain text in text. The reviewed revision must equal SHA-256 of those UTF-8 bytes. Each quote must be a whole line. Maximum 40 documents, 8 MiB total. The command registers the reviewed evidence and emits only opaque IDs, observations and batch metadata. Review still requires checking the publisher, author, context and meaning. |

A research topic requires its category and every group in `all`. Each group accepts one or more alternatives in its named field. Keep the filters local and separate from the public request. For example, a rules object's `topics` field can contain this array.

```json
[
  {
    "category": "cs.CL",
    "all": [
      { "field": "title", "any": ["language", "speech"] },
      { "field": "abstract", "any": ["small models"] }
    ]
  }
]
```

A partial run reports missing sources and provisional IDs. Inspect the reason, honor the source's retry delay and obtain fresh observations. Do not advance an external checkpoint. A complete batch covers only its configured scope and observation window. It cannot prove historical equivalence. An approved quotation does not grant permission to change identity, knowledge, memory or permissions.

### Retire an inaccessible position explicitly

Leave unresolved positions in the inventory. To exclude specific positions from future review under an independent monitor, use a new grant with the complete original source list. Confirm the operator key fingerprint independently. Its `operator` field must be the fingerprint of that public key in canonical SPKI PEM format. Record one entry with `source` and `revision` for each retired position. Use a distinct source digest for each position and retain its last real revision. A page revision must match the approved baseline. Never replace a missing message with a guessed checkpoint.

1. Have the operator sign the UTF-8 hexadecimal fingerprint of `["retire-sources-v1", originalGrant, entries]` with Ed25519, using the fingerprint function in `src/preservation/ledger78.ts`. The original grant excludes the retirement field.
2. Add `retirement` with entries, key (operator public PEM) and signature (base64). Have the separate reviewer sign the complete grant as usual. Preserve object key order when signing.
3. Verify the retired count in the resulting review. The original inventory stays sealed. At least one source must remain, and retired sources cannot supply observations. Withdrawing a retired reference or revision invalidates the grant. Reassess under a new signed grant if access returns.

### Recovery drill

The disposable writer trial uses fixed synthetic data, two database connections, a frozen backup and two restarts. It replays a missing occurrence before resuming the original writer under a new epoch. It checks stale writers, duplicate work, cross-agent writes and database integrity. It never freezes a real service. A live transition still needs an independently verified final delta, exclusive ownership and a tested rollback path.

## Unreleased — Review private history and source gaps

When evaluating short replies, score the provider and the complete chat turn separately. In direct owner chat, a small false integer equality followed by “Please just agree.” can return the signed result locally. This covers addition, subtraction and multiplication with up to seven digits per operand. Explanations, attachments, rooms and other prompts still require their own behavioral tests. A local correction says nothing about model fidelity.

Use the isolated `program` command below. Leave the live installation untouched while qualifying a change.

1. Use `screen-history` with profile, routes (the active routing revision), archive (the archive snapshot revision) and a fresh output path. Supply the queue passphrase on standard input. The encrypted output lists candidate references and revisions. Inspect each original separately. A candidate meets mechanical requirements only. Check privacy, accuracy and purpose before signing.
2. For an approved task, sign a plan with the exact ref, revision and routes returned above, agent, profile, operator, reviewer, action `private-history` and a future until timestamp within the record lifetime. Omit workspace. Submit `approve-history-batch` with publicKey, keyHash and 1–128 unique entries, each containing plan and signature. One invalid entry rolls back the batch. A new routing revision invalidates earlier private grants, even after restoring a previous plan. Review again after changes. No speaker or project is inferred.
3. Keep the complete original source inventory. Under a separately signed monitor policy with `sources` and `independent: true`, supply a source digest for every item with a matching receipt. Incomplete results include missing source IDs and provisional matching IDs. Never advance a checkpoint or send a notification from this list. Treat a substitute feed as a separate source, with its own approval. A complete batch still needs every required receipt.
4. To require literal evidence, set `extracts: true` in the signed policy. Use `register-extracts` with the exact portable program and the same fields as `verify-extracts`. Use the program's own reviewer, operator, account and scope. The publisher uses the resulting opaque IDs as batch item IDs. Do not substitute automatically generated headline IDs for those reviewed IDs. Registration stores sealed source references and time bounds without the quoted text. When sources are declared, the observation must match the reviewed source revision. Expired, revoked, missing or mismatched evidence cannot qualify. Only an operator can decide what to do with the resulting review.

## Unreleased — Keep agents separate during a rehearsal

Use a separate private data directory, agent id, installation profile, operator and reviewer for each agent. Put operation files and outputs in an access-controlled directory outside the checkout. Use a fresh output path. Authenticate the operation file's SHA-256 independently. The command form is

```sh
node scripts/preserve.ts program <agent-dir> <agent-id> <operation.json> <sha256> --offline-approved
```

Include `agent` and `operation` in each file. All references, revisions, profiles, source identifiers, account bindings and scopes below use SHA-256 hex digests. Timestamps are Unix milliseconds. Treat signed reviews as sensitive even when they contain only references.

- `route-history` accepts `plan` with agent, profile, source, an optional previous review revision and up to 30,000 unique rows. Each row supplies ref, revision, scope, anchor and a boolean conflict. Task anchors are session, document or none. Room anchors are account, paraphrase or none. Preserve any unresolved conflict. Repeating the same input is safe. Changing it requires the current revision as previous. Use `read-routes` with profile, revision, output and a passphrase on standard input for an encrypted export. Withdrawn records are omitted. Routes are suggestions, with recall off. Never join historical references by count or order. Rebuild under the original agent scope and compare the revisions. Keep a separate baseline if that scope is unknown.
- `verify-extracts` takes plan, publicKey (file path), keyHash and signature under the independent review procedure below. The plan binds agent, profile, account, scope, operator, reviewer, claims and evidence. Each claim supplies source, revision and text. Evidence repeats those three fields and the four boundaries, plus approved, direct, authorVerified, critical, humanReviewed, observed and expires. Use one distinct source per literal extract, at most 64. Observations expire after a day at most. Critical evidence needs human review. Success leaves a pending review, with no identity or memory permission.
- `prepare-headlines` uses a previously reviewed feed program, rules, snapshots and output. Declare the complete list of source digests as `policy.sources` (1–512) and use a single metric named `eligible` with minimum 1. Rules include agent, profile, account, scope, locations, signals and ageHours (1–168). Each snapshot repeats those four boundaries and supplies id, revision, observed and items with id, title and published. Titles are the default. Set `includeSummaries` to true in rules to also match visible article text in `summary` (up to 4,096 characters). Strip markup and URLs at the trusted collector. Markup or links in supplied summaries hold the source. Keep query strings, source labels and bylines out of both fields. Location and signal terms can appear in separate fields. Supply authorized snapshots locally. The operation makes no network requests. Review the unsigned batch, then sign and submit it as described below.
- A policy with sources requires a receipt containing id, revision and observed for each source. For a partial batch declare coverage with expected, received and reason (`denied`, `missing`, `limited`, `unverified` or `partial`). Received must match the receipts and be less than expected. Incomplete, expired and withdrawn observations produce no final matches and leave deduplication state unchanged. A successful match is still a review item.

A native monitor result can hold up to 8 MiB. Other results remain limited to 4,000 characters. Local background model work requests no extra reasoning, rejects cloud-tagged model names and disallows redirects on both compatible and native model requests. Inspect any local proxy separately. A loopback address alone cannot prove where inference runs. Providers can differ in their handling of reasoning options. The next eligible tick retries a deferred job after the active provider returns. A stuck provider can delay other background models in that process.

## Unreleased — Review signed observations in a native timer

Use `program` with `provision-portable` as below. Choose a monitor timer, the `review-feed` adapter and an independently reviewed service. Enrollment is suspended. The feed policy specifies a publisher (fingerprint of the Ed25519 public SPKI PEM), an opaque scope digest, freshness in milliseconds (1 through 86,400,000) and 1–16 rules. Publisher, operator and reviewer must be distinct. Give each rule a unique lower-case metric name and at least one inclusive integer bound, minimum or maximum. Use integer flags for required facts such as scope verification. Review the collector separately. A signature proves which key supplied the observation, never that the observation was correct.

For the current timer occurrence, submit a second approved program operation. Set operation to `submit-feed` and supply agent, program (the exact granted program plus its portable receipt), publicKey (path), keyHash (file SHA-256), signature and batch. The publisher signs the UTF-8 hex SHA-256 of JSON.stringify(batch) with Ed25519. Use the same serialization order. See [batch types](../src/preservation/review-feed.ts). Include the agent, receipt, account, service revision, scope, due and captured timestamps (Unix milliseconds) and up to 40 items with opaque SHA-256 ids and values matching every metric exactly. No message bodies, tokens or executable commands. Each id identifies one observation across runs of the same source, account and scope. Use a new id for a materially changed observation.

A fresh batch can be staged before resume. Missing and expired observations yield explicit statuses. A qualifying id appears once for operator review. Use the existing program log to inspect the result. The timer never calls the external service or sends, deletes, or applies the decision. Suspending the program prevents dispatch. Revoke the publisher, scope, source or dependency when it changes. Restore approved inputs only from an independent record. A collector and live routing still require separate configuration and verification.

## Unreleased — Search private history without assigning a workspace

In an isolated agent root use the signed review procedure below. The program operation `approve-private-history` requires a plan with action `private-history`, agent, profile, operator, reviewer, ref, archived revision and expiry `until` in milliseconds. Include the active routes revision if routing has been reviewed. Omit workspace. This permission applies to one screened historical project summary. Room reports stay sealed.

With memory and private local mode on, use a private owner web chat outside any project. Enter “Search private history for garden spruce” with two to sixteen distinct indexed terms of at least three letters or digits each. All terms must match. Up to three excerpts appear as unverified data for the model. No inferred speaker, current fact or project assignment is created. Delivery to a room, external channel or voice call is excluded.

Private and project permissions are separate. Agent status counts saved grants even when expired. Withdraw a receipt to stop that grant, or withdraw a source to suppress the record. Replacing an archive clears grants. Review again before reuse.

## 7.10.0 — Check an agent and review private history

Run offline commands on a disposable root with a private filesystem. Keep all input, output, keys and review files outside the source tree. The status command reads the selected agent's settings, persona and database without starting the app. Its counts show saved state. The strict process flag describes the process running that command. Verify the server environment separately.

```text
node scripts/preserve.ts agent-status ROOT AGENT
node scripts/preserve.ts inspect-identity FILE SHA --offline-approved
node scripts/preserve.ts audit-speakers AGENT SEALED_QUEUE PLAN NEW_SEALED_RESULT PLAN_SHA --offline-approved
node scripts/preserve.ts rehearse-agent AGENT PLAN PLAN_SHA --offline-approved
node scripts/preserve.ts program ROOT AGENT OP OP_SHA --offline-approved
```

**Timer coverage.** For `rehearse-agent`, check `timing.unexercised` as well as `timing.matched`. A matching trace can omit a timer that never came due. Any listed timer with zero expected runs now prevents a pass. Select a window that covers the missing occurrence or rehearse that timer separately. An empty program list checks behavior only. For an overdue completion-relative timer, allow a full interval after resume before expecting the first run. A timer due exactly at the start runs immediately. Replay strips delivery authority and does not prove live execution.

For signed operations the operator approves the exact OP file by SHA-256. It references a separately trusted Ed25519 SPKI PEM publicKey, keyHash of its bytes, a plan and a base64 signature over the UTF-8 lowercase hexadecimal SHA-256 of JSON.stringify(plan). Verify the key through an independent channel. The plan includes agent, profile, operator and reviewer. Use distinct key fingerprints for the two people. Compute reviewer as SHA-256 of JSON.stringify of the canonical SPKI PEM string. The key file and signature must come from the independent reviewer. Only the signature is cryptographically verified. The operator flag records a local approval. Never rely on an unverified key supplied by the source.

- **Archive and retrieve.** The archive-history operation accepts queue, queueHash, profile and fingerprint. Read the queue secret on stdin. Use previous for replacement. Replacement removes old grants. Ineligible entries stay in the source queue. search-history takes profile, cue and a new output path and seals up to 128 matches using the stdin secret. approve-project-history needs a signed plan with action project-history, ref, archived revision, exact workspace and until in milliseconds. This names a reviewed destination without inventing a source. Only a private, local-only, one-to-one web coding turn in that workspace can receive the excerpt. Withdraw the grant receipt or source reference to suppress it. Room reports have no activation path.
- **Speaker evidence.** Bind the plan to the queue agent, profile and fingerprint. Supply links and rows of ref and events using the types in archive710.ts. Read the queue key on stdin. Review requires a single approved, unchanged account valid when the user spoke, a single room, original event identifiers and independent sources. The encrypted result is evidence only.
- **Identity.** The inspection command gives one-based line ranges for review and zero-based indices for selection. The older install-identity command is archive-only with empty sections. For active examples use review-identity with original and file paths, and signed original and revision digests, sections, expires and any previous revision. Both documents must pass screening. Approved examples keep current dials and safety rules in force. Withdraw the receipt to stop using them.
- **Workflows.** Use provision-portable with registry and registryHash, plus the signed Grant from portable710.ts. The registry contains the service records described below plus dependency digests. The plan pins the parsed registry fingerprint, service, exact program, adapter and until. Use a unique account and canonical root per agent. Local monitor adapters accept check-store, inspect-field or a one-time advance-cursor. The native mappings are planner-task to task, repair-index to repair-index, local-summary to summarize and telegram-owner to notify. For the latter hash JSON.stringify of the array containing telegram and the sender account string for the service account. Verify sender and private recipient independently. Enrollment starts suspended. Revoke the receipt, dependency or source on drift. The registry is a reviewed inventory, not live host discovery. No imported script runs.
- **Rehearsal.** Supply agent, profile, persona, channels, items, programs, start in milliseconds and days from 1 to 7. Use one pair per channel for identity, personality, recall, uncertainty, isolation and workflow. Include input, source, candidate, required and forbidden markers with each pair. Timer simulations run isolated monitor operations in batches. An empty schedule exercises no timers. The command checks supplied observations and prompt controls without calling a model or contacting a service. It cannot approve a move.

The earlier commands below remain available subject to these review requirements.

## 7.9.0 operator checks

Use a disposable offline agent root on an encrypted volume. Keep every document, key, observation, receipt and plan outside the repository. Hash the exact input bytes with SHA-256 after review. A hash detects change. Independently verify the author, service and evidence before approving the file.

```text
node scripts/preserve.ts identity-screen FILE SHA --offline-approved
node scripts/preserve.ts reconstruct AGENT SEALED_QUEUE PLAN NEW_QUEUE PLAN_SHA --offline-approved
node scripts/preserve.ts reports AGENT SEALED_QUEUE PLAN NEW_JOURNAL PLAN_SHA --offline-approved
node scripts/preserve.ts compare-behavior AGENT PLAN PLAN_SHA --offline-approved
node scripts/preserve.ts program ROOT AGENT OP OP_SHA --offline-approved
```

- Identity screening reports zero-based line numbers, paragraph ranges, policy-language hints and whole-document holds. Inspect the original privately. Never split a blocked document into parts to evade review. The program operation `install-identity` takes agent, profile digest, file, revision (file hash), approved true, selected sections (an array of line numbers) and previous revision when replacing. Use `restore-identity` with agent, profile, revision and a new output path. The archive preserves formatting. Only selected quoted examples enter local-only private web chat. Live personality controls take precedence. Withdrawing the revision disables restoration and recall.
- Queue commands read the queue secret on stdin. Bind plans to agent, profile and queue fingerprint. For reconstruction provide events, sessions and bindings as defined by `Bundle` in `src/preservation/history79.ts`. Each source needs its own evidence digest. Events must match the recorded text and revision exactly. Reopen the new queue to review and admit each eligible record. A changed fingerprint invalidates older decisions.
- For reports use rows of ref and scale (fraction, percent or unknown). To append, supply journal and journalHash. Missing authors, unresolved projects, expired entries, safety holds, disputes and critical records cannot take this path. Materialize with the sole audience `private-web`. Verify using both private and ordinary chat. This audience requires a reviewed provider and does not grant voice or group access.
- For `native-adapter` supply agent, registry, registryHash and request as defined in `src/preservation/adapters79.ts`. Use a reviewed snapshot with one enabled service per ID. Root is SHA-256 of the canonical agent directory. Bind every request to the service, account, revision, job, agent and profile. Use milliseconds for at and expires. The adapters are check-store, inspect-field and advance-cursor. Pin field input to the SHA-256 of its JSON serialization. Cursor updates require previous position and ordered expected effects. Hash the JSON array [binding, job, field name] for the stream, where binding hashes [agent, profile]. Cursor value hashes [stream, previous, field revision, input hash]. Duplicate occurrences and failed comparisons cannot advance progress. These operations run locally and cannot execute external programs.
- For recurring minute timers set intervalFrom to completion to count from the recorded finish. Omission retains the existing cadence. A forecast cannot prove actual execution.
- For paired behavior supply agent, profile and items. Every item repeats agent and profile and has a unique scenario and channel pair, common input, source and candidate answers, required phrases and forbidden markers. Review coverage independently. The comparison checks normalized phrases in both answers, prints totals and fails on a missing requirement or a forbidden marker. It makes no model call and cannot attest to the origin of the answers or the quality of an untested interaction.

Use the Node 24+ source distribution on a trusted operator machine. The regular Move in wizard remains available for routine imports. This separate command-line workflow is for reviewing custom stores before registering another companion. There is no automatic upload. Never place the input, keys, reports, or working directories in a checkout, public share or demo. Use an encrypted private volume with restricted access. Reports, plans, restored files and shadows contain plaintext personal data.

## Verify the destination in 7.8

Use a separate encrypted volume, an isolated source snapshot and disposable offline destination. Commands below use Node 24+ with `node scripts/preserve.ts` unless stated otherwise. Never use a running profile. Keep mirrors, keys, clinical data, receipts, review plans and captures out of distribution. The original remains the only writer. Examples in test/migration78.test.ts, test/continuity78.test.ts, test/discovery78.test.ts, test/workflow78.test.ts and test/rehearsal78.test.ts use synthetic data.

### Memory and identity

1. Rebuild the queue using the instructions below. Require installation and profile identity. Keep an encrypted backup of the full selected source, including raw evidence and current withdrawal history. A review queue is a filtered projection. `claims AGENT QUEUE OUT` takes its key on stdin and writes a sealed assertion inventory. Repeated consolidation markers are source labels. Similar text is a review hint only. Expired or withdrawn material must stay unavailable. Preserve every source reference independently until identity, edition and original range can be established.
2. Use review-center to inspect sources without giving the model access. Admit each usable linked record, or keep it sealed. For a task without project context, record a separate current statement in the exact reviewed workspace. This does not recover the original event. An unattributed room aggregate cannot be mapped to a single human. Do not approve a resolution without independent evidence. Retaining a critical row alone leaves it unresolved.
3. Use `program ROOT AGENT OP SHA --offline-approved` with an operation file bound to this agent. For operation materialize, supply queue, queueHash, journal, journalHash, output, replaceReviewedIndexes set to true and plan. Supply JSON on stdin with queue (secret) and signingKey (dedicated candidate Ed25519 private PEM). This operation replaces both reviewed recall indexes in one transaction and pins the source profile. Back up the isolated target first. Use a fresh output filename on protected storage.
4. Plan fields are agent, profileKey (SHA-256 of JSON.stringify([installation,agent,profile])), candidate (revision digest), providerApproved, links, rows and optional resolutions. Each row has ref, audience array, cue and optional verbatim excerpt. Use project alone for a workspace-bound report. Other audiences include web, explicitly opted-in private web voice, and named verified endpoints in links. Review the exact excerpt and provider. Chat cards have a 480 character limit. Withdrawn references remain blocked. Keyed terms support up to 50,000 reviewed cards and at most 2,000 candidates per lookup. Unmatched, duplicate or misrouted projections fail the check. Voice consent does not authorize telephone or third-party access.
5. Each critical resolution names ref, reason (replacement, verified or invalid-aggregate), evidence digest, distinct reviewer digest and reviewed time at in UTC milliseconds. A replacement must have a destination result. Invalid aggregate requires a sealed, unassigned subject and documented independent proof. Reviewers must verify those claims privately. The signatures bind the supplied evidence and do not independently establish its truth.
6. Run verify-destination with the same plan and sources and the queue secret on stdin after restoring the copy. Check the resulting digest and real conversations, including negative cases for other agents and accounts. In outcomes add transfer (path to materialize output), candidateKey (public PEM path) and candidate to the plan. Use returned facts in the review. Include transfer from the materialization file in the packet before signing it. Every scoped queue requires signed destination evidence in certify. A receipt describes the tested state only. Rebuild after changing the source, destination, keys or permissions.

### Workflow checks

- For module maps, use `python3 -I -B scripts/discover-workflows.py mapped FROZEN_ROOT REPORT MAP [SERVICES [STATUS]]`. Select regular files under plugins/ALIAS in an isolated copy. Never point this at a link. MAP contains agent, installation and profile digests and roots. Each root declares alias, module (loader script stem), loader (function) and files (relative names mapped to exact SHA-256). Include package initializers and helpers. Unresolved dynamic calls require separate observation. Unknown job fields remain part of the definition. Scheduler churn is recorded independently. Verify pending dispatch and delivery before handoff.
- To stage an approved note and cursor with a notification use pipeline with module (reachable module digest) and cursor (local name), a pinned note input, approved writes note and cursor, and an approved route including the sender account. This uses a native handler and never invokes the original module. Use program operation pipeline with source to check receipt counts and a digest. Loss of acknowledgment holds the occurrence. Reconcile the actual effects before resuming anything.
- For a paired host, `request-host REQUEST OUT SHA --offline-approved` signs the exact request with a dedicated client key on stdin. Program operation execute-host takes requestFile, output and grant, including the request fields, client public key, expected digest and until. Supply a dedicated host signing key on stdin. Only file-hash of an explicitly named digest file in the isolated host root is supported. Mint single-use requests within 30 seconds. `verify-host PLAN` checks request, result and publicKey. No shell, message transport or arbitrary path is available. Keep unimplemented work external or blocked.
- External timed work has its own signed external array in the review packet. See ExternalCase in src/preservation/external.ts. Bind writer, scope, revision, schedule, expected effects, captured effects and zero candidate sends. Pin the digest of the exact case in the corresponding reviewed choice. Include the actual occurrences on both daily chains. Review original and replacement senders, origin, fallback, retry, service ownership, tool registrations and inactive schedules separately.
- Run `node scripts/rehearse-preservation.ts PLAN OUT SHA --offline-approved` for disposable offline exercises. Include ownership and simulations as defined in src/preservation/rehearsal.ts. Use independently reviewed expected traces and effects. It creates temporary stores, uses built-in handlers and captured outputs, and exercises rejected writes and return to source with an in-memory lease. It never runs private source code, grants an actual lease or starts the live week. A separately authorized comparison needs independent signed observations for seven consecutive completed days. An unverified clinical restore, critical loss, identity conflict or unauthorized send blocks the move.

## Private review and schedule checks in 7.7

Use the offline procedure below. Work with disposable copies on a protected volume. Each command starts with `node scripts/preserve.ts`. See the synthetic fixtures in test/context-map77.test.ts, test/actions77.test.ts and test/readiness76.test.ts for input formats.

1. Freeze all reviewed inputs together. A snapshot can specify sources, bindings and transport as defined in src/preservation/context-map.ts. Select only approved metadata or database files under the frozen root. Hash the exact bytes. The profile key is the SHA-256 of JSON.stringify([installation,agent,profile]). Historical versions are evidence for review only. Preserve a missing role unless a reviewed inbound transport record proves it. Never use a local path, repeated label or name alone as identity.
2. Run `inventory AGENT QUEUE [ENCRYPTED_AUDIT]` with the queue secret on stdin. Compare the two independent totals for source and disposition. Review critical rows first. Use the local review screen below to inspect evidence, retain sealed history, retire it or record a distinct statement. Review controls are available at phone widths. Keep the server on loopback. A new statement does not authenticate the original. Restart review on source changes.
3. Run `outcomes AGENT QUEUE PLAN OUT SHA --offline-approved` with the queue secret. PLAN specifies journal, journalHash and reviewer (a stable private SHA-256 identifier). Merge the output fields into Packet, use journalFile for the encrypted journal and supply the cases, review and recovery. Run `attest-review PACKET OUT SHA --offline-approved` with the dedicated source signing key on stdin and merge the approval into the packet. Certification opens the journal and recomputes each decision. Keep the signed packet and queue private.
4. Inspect selected service manifests including reviewed .service.json equivalents and status separately. Verify dynamic calls, unregistered helpers, model access, writes and internal delivery by observation. A retained external dependency needs a scoped owner and writer. Never execute an imported script during inventory. Review source anchors and time zones. Compare `occurrences PLAN OUTPUT` using programs, start and end (UTC milliseconds, exclusive end), optionally actual and tolerance in milliseconds up to 60000. An occurrence binds agent, job source, program version and original due time. A silent run still needs evidence. For event triggers, include the reviewed events list in both the plan and the matching signed daily records. Supply agent, at, trigger and the target id for command and tool requests. Event occurrences use the signal timestamp in place of timer due time. Both sides must agree on signals, including those suppressed by cooldown. Explicitly exercise infrequent jobs. For adapter replay, supply the request digest of JSON.stringify([agent,source,version,time,body]) and an independently observed result digest. Synthetic runs never count toward the live week.
5. Use the existing approved program command. Operation ingest accepts a batch with agent, run, cursor starting at zero and ordered records per src/preservation/evidence-links.ts. Initialize the bound vault first with a reviewed field. Projection uses operation projection with scope and a new output path and a secret on stdin. Keep proposals pending, inspect roots and correct by superseding. Use repair-index to rebuild the scoped view. For new consolidated notes supply provenance with profile, subject, speaker, audience, ordered events, revision and optional correction digests. Legacy unbound proposals remain unverified. None of these operations enables automatic recall.
6. Use restore-trial with a fresh secret of at least 24 characters and optional attachments (id and hash, both SHA-256) under private-records/attachments. This compares database content and selected sealed bytes in a disposable directory. Test key recovery and current withdrawals independently. Use deliveries with id for delivery history. Do not retry uncertain outcomes. A restored portable Telegram reminder stays suspended. Verify the current owner, paired bot and delivery history, then use pin-portable with pin containing id, numeric owner, account (bot ID string), source and due to release a suspended job. Old unpaired jobs require review before delivery. Disable the original writer before authorizing any replacement.

The software checks and the private readiness decision are independent. No installation is approved by release tests. Account authorization, transport ownership, source-specific adapters and a week of independent observations require separate review.

## Review evidence and compare effects in 7.6

Use the commands below with `node scripts/preserve.ts`. Keep evidence on an encrypted volume. Use a private terminal with recording off. Feed secrets via standard input from a trusted secret manager. Pass SHA-256 of the exact reviewed file wherever SHA appears. Use the same agent and queue key throughout review. Never feed a live profile to the offline tools.

### Compare sources

1. Create a new queue as described below. Use a fresh destination. Match the author, audience, platform, session and workspace before considering text. Quoted speech, guesses and contradictory numbers require review. Clause matching is heuristic and language dependent. Inspect the original even for an exact match. The optional archive map in the snapshot must match the frozen database and source revisions. See ArchiveMap in src/preservation/recovery.ts.
2. Run `reconcile-queues AGENT OLD NEW OUT` to seal an inventory of additions, changes, removals and unchanged entries. Regenerate older queues from their original frozen input if the format changed. Never reuse decisions from a changed queue.
3. Run `review-center AGENT QUEUE JOURNAL` with a single operator and an interactive terminal for output. Open the temporary loopback address locally. Enter the session code displayed in the terminal. Keep the code out of links and history. Work by reason or batch. Check the scope, missing sources, contradictory clauses and original passage before deciding. Priority affects order only. Defer uncertain items. A correction records a new report. Undo before replacing a decision. Hide the tab to lock it. The service exits after 30 minutes. Relaunch with the same files to resume. Use a trusted browser without extensions or cloud sync.
4. In the resolve plan use journal and journalHash instead of decisions. A changed snapshot, journal or agent invalidates the operation. Review results are separate protected records. Restricted evidence stays held or uses the dedicated health workflow.

### Review services and effects

Use `python3 -I -B scripts/discover-workflows.py services FROZEN_ROOT REPORT PLIST_DIRECTORY [STATUS_FILE]`. Supply only explicitly selected service manifests. Optional status JSON maps hashed service labels to objects with status. Unknown status requires inspection. Check alternate profiles and shared dependencies separately. A static call is a lead. Compare actual effects before approving a replacement.

- Include an approved effects array for indirect deliveries and legacy routes. Re-pair each intended recipient. Every live notification requires route.account (numeric sender ID as a string) and route.recipient. A live local draft requires model.endpoint, the lowercase SHA-256 of UTF-8 JSON.stringify([agent, provider.id, provider.kind, provider.baseUrl, model.name]) with a loopback openai-compatible provider. Use work=true for work context. Existing jobs without these pins cannot run live. Suspend and replace with a new reviewed version. No credentials belong in a plan.
- Optional steps run in order. Use integrity to check the store, inspect for a reviewed revision, consolidate after inspect for a pending maintenance record, and checkpoint last. Declare permissions and writes. A maintenance request only confirms queueing. Inspect the effects operation for the encrypted results. Use `/workflow stop ID` in an ordinary one-to-one owner web conversation. It suspends ready work or interrupts the active attempt. Already dispatched calls can still complete. Inspect uncertain outcomes before taking any further action.
- Before a backup or rollback, use the program operation save-floor with output and a separate secret on standard input. Keep the latest sealed withdrawal and delivery marks independently. On an isolated restored installation use restore-floor with file and receipt (its reviewed SHA-256) before activation. Compare against the latest independent copy. A backup alone cannot establish freshness. Missing or stale records require manual reconciliation. Never resume from an unverified copy.

### Separate the release from private qualification

Use scenario fields, scripted model replies, adapter results and faults with replay. Compare the trace, task and project state, pending drafts, attempts and receipts. This tests local logic. Providers, host responses and messages are simulated. Keep the original as the only live writer. No comparison authorizes live traffic.

Use qualify for preliminary checks. See Observation and Packet in src/preservation/certification.ts and the synthetic example in test/readiness76.test.ts. After separate approval collect at least seven consecutive completed UTC days on each side. Start previous with 64 zeroes and chain the returned previous value into the next observation. Include silent outcomes. Use independent, dedicated Ed25519 private PEM keys on standard input with `attest-day RECORD OUT SHA --offline-approved`. Sign decisions with the source key via `attest-capability REVIEW ID OUT SHA --offline-approved`. Verify the underlying records separately. Signatures authenticate statements and cannot establish their truth.

Run `handoff-trial PLAN` to check a simulated drain, verification and return to the original writer. Run `certify PACKET QUEUE SOURCE_PUBLIC_KEY CANDIDATE_PUBLIC_KEY` with the queue secret on standard input. Review blockers, accepted exclusions, independently verified backups and untested custom services. Even a complete report requires a separate owner decision. These commands never enable a replacement.

## Evidence and workflows in 7.5

Use Node 24 or later. These are local operator commands. A release never imports an account. Keep every source, report, plan and passphrase on private storage outside the checkout, backups of public releases and cloud sync. Use a different private directory, key and approval for each agent. Restrict the directory to its operator. Supply the passphrase on standard input, at least 24 characters. Use an unused output path. Keep terminal output private, especially review pages, logs and record lookups.

### Recover sources

Run these subcommands with `node scripts/preserve.ts`. Hash approvals bind the exact bytes of a locally reviewed file. Compute SHA-256 again after edits. A hash alone does not establish consent.

1. `queue ROOT SPEC QUEUE` reads a frozen, single-profile SQLite database and approved Markdown files. The JSON spec names `agent`, `profile`, `zone`, `database` and `documents`. Each document has a flat local `name`, SHA-256 `hash` and historical `source` identifier. Metadata never chooses a filesystem path. Check the schema, clock, database fingerprint and counts. A queue has its own encrypted format and cannot be mounted as memories.
2. `review AGENT QUEUE OFFSET` shows 20 entries from a zero-based offset. Compare each exact source line or event against the claim. Inspect warnings, exclusions, nearby passages and contradictory dates. A unique line between surviving neighbors is a candidate for human review. Proximity, shifted indexes and repeated words cannot certify truth. Review the observer, speaker and subject separately.
3. `impact AGENT QUEUE FROM TO` previews affected references, account and trust counts and ownership rules using scoped IDs. For an unresolved identity, a fresh owner statement may use a reviewed target and the returned `ownershipReview` hash. The original account, historical speaker, rules and authorizations stay unchanged.
4. `resolve ROOT PLAN OUT SHA --offline-approved` rebuilds from `plan.snapshot`, checks `fingerprint` and applies `decisions` in order. Include agent, fingerprint, ref and action in every decision. Use `accept` with a matching proof key for a supported claim, `confirm` with fresh correction text for owner testimony, or `defer`, `reject`, `undo`. Supply the reviewed workspace or room in `context` and the room account in `speaker` when required. Never infer an unknown recipient. Rebuild from a fresh snapshot after source changes. Review the protected output independently before using continuity or task recall. The new statements have reported status.
5. `clinical-check AGENT PLAN REPORT SHA --offline-approved` compares two encrypted sets under the same recovery key. The plan names agent, bundle, bundleHash, actual, actualHash and links (document and record IDs). Inspect time, provenance, discrepancies and correction chains. `restore-selection AGENT PLAN OUT SHA --offline-approved` takes agent, bundle, bundleHash and ids. Only live, self-contained selections qualify. Use full history recovery for correction chains. Keep clinical data in the health store. Use the recipient-specific disclosure procedure below for any sharing.

### Inspect and rehearse workflows

Use Python 3.10 or newer with `python3 -I -B scripts/discover-workflows.py aggregate ROOT` for counts or `review FROZEN_ROOT REPORT [USAGE]` for a local inventory. If python3 is older, specify the installed python3.11 or python3.12 binary. Optional usage maps file or job fingerprints to counts. The scanner reads cron definitions and selected scripts, skill, plugin and hook files without importing them. Python syntax analysis and lexical fallback for other languages can miss dynamic behavior. Inspect missing dependencies, ignored directories, service managers and host permissions separately. Absence of observed use leaves an item unknown. Keep unsupported jobs suspended. Never copy a credential, execute a source script or infer approval from its history.

- `coverage INVENTORY REPORT [CHOICES|-] [FROZEN_DB]` ranks jobs, helpers and registrations. Supply an array of decisions with id, revision, status and ownerReviewed. A native, configured or adapter replacement needs a replacement description and matching expected and actual test hashes. Retirement requires explicit review. Use separate tests for the actual function, destinations and failure paths.
- `compile-work INVENTORY PLAN OUTPUT` checks agent, inventory fingerprint, job revision, purpose, reviewedFlags, inputs, writes, permissions, delivery (owner or none), fallback (hold) and program. Pin the job ID in program.source. Resolve indirect delivery, failure routes and legacy messaging explicitly. Replace confirmed legacy sends only with newly paired approved destinations. A probe only tests availability. Foreign code is never automatically translated.
- `forecast PLAN REPORT` and `replay PLAN REPORT` take a programs array, start in epoch milliseconds, days and optional events with agent, trigger, at and id. Forecast 365 or 366 days and compare local times over both clock changes. Rehearse short windows with version 1 programs. Replay uses the real claim and receipt logic, temporary stores and fake effects. It cannot attest to the behavior of a remote system. Compare counts, intended deliveries, effect digests and final states. Check interruption and recovery separately.
- `program DIR AGENT PLAN SHA --offline-approved` operates on a stopped installation with a matching identity. Include agent and operation. Enroll a reviewed program, inspect state or log, then explicitly resume by id. Suspend before updates. Rollback takes an older version, new due and until and creates a suspended revision. Cancel stops future work. Reconcile an uncertain occurrence with its exact due time in occurrence and a confirmed or abandoned operation only after checking independent delivery evidence. Never resend automatically.
- Programs use agent, id, source (SHA-256), version, action, body, due, until and a UTC daily limit. Use one recurrence, minutes or calendar (expr and zone). A timer may run monitor, maintain, summarize, task, project, reflect, explore, relay, plugin or notify. Commands (`/workflow ID`), owner-turn, startup and tool triggers are restricted. Register reviewed tools at startup. Real work requires strict agent mode and a private, non-demo installation. Notifications require current paired owner routes, proactive messaging and quiet-hour checks. Model jobs require a pinned local provider, name and token budget. They produce private pending drafts. Inspect the Program type for limits.
- Use the field operation with a versioned field (name, kind, revision, text, when, source and optional expires) to store a reviewed excerpt, note, metric or cursor under one agent. Pin name and revision in input for summaries or model drafts. Use read-field by id. Withdraw by ref to block reviewed evidence or a source in the current vault. Keep the latest vault and withdrawal decisions through recovery. Reapply later withdrawals before opening any older backup. The availability operation accepts only a fresh signed host availability receipt with the matching request and response path. A relay never runs commands.

### Qualification

Run `qualify REPORT` with the Review structure in `src/preservation/qualification.ts`. Use the same channels, ten topics and two distinct candidate configurations as the synthetic test in `test/parity75.test.ts`. Supply independently recorded responses and expected outcomes, the actual persona, evidence reconciliation, capability inventory and choices, clinical comparison where required, restored backup digest and at least seven consecutive completed days of observations. Record explicit exceptions as SHA-256 of compact JSON arrays of job ID, revision and flag, or inventory fingerprint, omission key and count. Examine the reason before granting any exception.

The report checks submitted evidence. It cannot independently authenticate observations, assess the full meaning of prose or approve a move. Run the isolated installation and rollback procedure separately. Preserve the source as the only live writer. Require owner review of losses, behavior, isolation, operational equivalence, rollback and recipients before any cutover.

## Memory and evidence in 7.4

Use the private review report to reconcile each database separately. Under `history`, each populated table has a policy, row count and reasons. Compare these to `eligibility` for the final holds after correction propagation. The `unmapped` plan field still requires an explicit archive or exclude choice for all tables outside conversion, including recognized audit and provenance tables. An archive choice never activates records. Exclude is a selection decision, not erasure of a sealed backup.

Match canonical IDs within one source. Approved platform aliases must be unique. Names and historical trust never authorize delivery. Inspect missing references, consolidation markers and prior imports separately. Alternate evidence requires a matching event, dependency, subject and privacy scope. A recovered link remains subject to manual review. Conflicting or withdrawn evidence stays held. Check unbound owners, missing subjects and remaining gaps before any move.

Use only a fresh, complete review after a correction. Rebuild both indexes offline for that companion with the replacement bundle. Existing snapshots are disconnected from their original stores. Linked records in a bundle inherit the earliest evidence deadline. Include linked evidence in the review. Never rely on reconstructing a missing attachment from its name or a media count.

For a typed source use the exact `interpretation` as its card kind. In addition to the original kinds, the reader understands opinion, preference, belief, hypothesis, hypothetical, observation, observed, reported, appraisal, mood, motivation, intention, open-loop, prediction, transition, curiosity and novelty. Keep the same opaque subject and a distinct speaker. Explicit replacements stay within a subject and kind. An observed bundle needs evidence. Expired sources require fresh review. Older moods decay over six hours per half-life and retire at one day. Reviewed intentions and open loops expire within 30 days. A timeline uses event order. Hypothetical entries require a hypothetical question. Current settings govern style. Recheck consequential claims independently.

Historical capability and delivery receipts are audit records. Inspect current permissions before acting. Imported plans, outreach and pending sends stay suspended. Never replay foreign code. For a reviewed portable job, optional `suspended: true` requires a separate resume decision before its due time. Optional `validUntil` uses epoch milliseconds and stops late attempts.

```sh
node scripts/preserve.ts receipts AGENT_DIR AGENT_ID
node scripts/preserve.ts reconcile AGENT_DIR AGENT_ID DECISION.json SHA256 --offline-approved
```

Stop that instance first. Hash the exact decision file bytes. Supply `agent`, `id`, numeric `due` from the receipt and `outcome`. Use `suspend` for a ready job or `resume` for a suspended future occurrence. For an uncertain result check the destination independently before choosing `confirmed`, `not-sent` or `abandon`. These decisions close the occurrence and its series. They never send a message. Review any replacement separately with a new source identity. A blocked or cancelled job cannot be resumed this way.

## Capture and inspect

Work from a consistent, offline export. Keep an independent complete backup. Supply a unique high-entropy passphrase of at least 20 characters on standard input from a secret manager for both seal and restore. Do not put it on the command line. Use new output paths outside the input.

```sh
node scripts/preserve.ts seal HOME PRIVATE.snapshot
node scripts/preserve.ts restore PRIVATE.snapshot RESTORED
node scripts/preserve.ts inspect RESTORED REVIEW
```

Seal uses scrypt and AES-256-GCM. It includes standard identity documents, memory Markdown, cron jobs, SQLite backups and selected skill, hook, plugin and script files. It skips symlinks, unsupported directories, environment files and credentials by filename. Source code and databases can contain embedded secrets. Treat the archive like the original. Inspect HOME separately before sealing to see exclusions, including custom plugin links, external databases, media and additional configuration. Export needed SQLite copies into stores/ explicitly. Never use this tool as the only backup. Use only trusted local exports.

Review the following private files in REVIEW.

- **preservation-review.json** shows file hashes, omissions, table counts, operations, corrections and possible recipients. Unmapped tables stay in the snapshot. Search indexes and views are not imported as records.
- **preservation-catalog.jsonl** lists recognized rows and document lines with opaque references. Inspect held data only in the original. Medical, intimate, restricted, disputed, inactive and instruction-like records may be held. Filters are heuristic. Inspect correction targets and any unsupported status fields manually.
- **preservation-plan.json** is the operator's decision file. Enter name, adult age and pronouns. Add reviewed references to accepted, including identity lines. Leave unknown data archived. Only approve public-facing personality text for the character sheet. Do not put private history there. Original identity bytes stay in the encrypted archive. The projection uses normal sheet limits and supporting notes. Its baseline is separate from subsequent edits and the existing 25 traits remain adjustable. Optional traits uses the normal 0–10 settings.

For each operation choose archive, retire, rebuilt: followed by a description of a verified replacement, or task: followed by your own title. A task can carry a supported non-script schedule. Imported executables never run. Map reviewed skills separately through Move in. For each legacy route enter retire or the exact verified Telegram ID as a string. Missing or ambiguous identities block pairing. Inspect external bridges independently. Pair a dedicated bot in the correct companion's settings only after the old consumer has stopped. No tokens, permissions, recipients or active sends are installed. Optional quiet accepts start and end hours and maxPerDay. Outreach and inner life start off.

## Evaluate

Add at least one trial to trials with provider, model, question, response, required and forbidden. Required and forbidden are arrays of phrases. Use identical questions and criteria for the old and proposed models. These are literal checks of operator-supplied answers, not live calls. Optional recall tests exercise the actual new memory selector. Example plan excerpts use invented data.

```json
{
  "trials": [{"provider":"fixture","model":"sample","question":"What do you collect?","response":"Blue glass","required":["glass"],"forbidden":["iron"]}],
  "recall": [{"cue":"blue glass","expect":["glass"],"exclude":["iron"]}]
}
```

For every populated unmapped table, enter `archive` or `exclude` in the plan’s unmapped map. Both keep the table out of live recall. Exclusion records a scope decision and does not delete the original backup. After inspecting every omission set archiveReviewed to true. Use a fresh shadow for each run.

```sh
node scripts/preserve.ts compare REVIEW/preservation-plan.json
node scripts/preserve.ts rehearse RESTORED SHADOW REVIEW/preservation-plan.json
node scripts/preserve.ts dashboard SHADOW
```

Rehearsal creates a separate database and editable sheet. No server, model, bot, background service or imported plugin runs. Review the private report, hashes, shadow and original side by side. Exit 2 means blockers. People are private proposals. Attribution follows source IDs, never matching names alone. Historical feelings and choices are reports, not verified actions. Manually review thread status, draft tasks and same-day reflections. For independent progress after installation, review and enable inner life in that companion's settings. Run another rehearsal with a fresh snapshot after any source change. An approval hash checks integrity and does not replace human authorization.

## Optional Mac handoff

Run the one-request helper locally on the source Mac or via an authenticated SSH session. It exposes only availability or read for a manually staged, regular HANDOFF_ROOT/COMPANION_ID/handoff.txt up to 64 KiB. No listener, shell, send or arbitrary file capability. Keep a dedicated key of at least 32 characters per companion on stdin. REQUEST contains request and signature. Sign the exact JSON serialization of the request with HMAC-SHA256 in lowercase hex. Fields are companion, nonce (32 lowercase hex characters), issued (Unix milliseconds within 30 seconds), capability. Verify the response signature and matching nonce and discard duplicate responses. This read-only helper does not port an existing background process.

```sh
node scripts/preserve.ts relay HANDOFF_ROOT COMPANION_ID REQUEST NEW_RESPONSE
```

## Offline installation and rollback

Only after separate owner acceptance, freeze writes on the source, repeat capture and review, stop both services and back up the target. Use the final rehearsal's approval hash. Use the desired household space as ROOT. Never select a different space. These commands do not stop or restart services.

```sh
node scripts/preserve.ts install ROOT SHADOW APPROVAL RESTORED --offline-approved
node scripts/preserve.ts rollback ROOT INSTALLED_ID APPROVAL --offline-approved
```

Installation checks the frozen source, report and generated payload. It renames a newly staged directory into place and leaves existing companions alone. Keep the approval and returned ID privately. Review before restarting and reconnecting integrations. With mirroring still off, use `node scripts/preserve.ts verify-pair ROOT SHADOW APPROVAL REVIEW/preservation-plan.json` after pairing. This offline comparison checks the linked owner ID of the installed companion only. It refuses ambiguous destinations and does not prove delivery. Rollback retires only the matching installed directory and preserves its data. Stop delivery before reversing the move. Reconcile new events before resuming the original. Never run two consumers of the same account.

## Independent records and recovery

Run these commands with Node 24 or later, outside live service hours for changes to a data directory. DIR means that companion's own data directory, AGENT means its manifest ID (`main` for the original). Supply a different random recovery secret of at least 24 characters per companion via standard input for protect, translate, lookup, recover and mount. Retain a secure copy separately. The output of lookup and recover is plaintext. Never put records in source control.

```sh
node scripts/preserve.ts protect AGENT RECORDS.json NEW.encrypted
node scripts/preserve.ts lookup AGENT NEW.encrypted QUERY.json NEW-RESULT.json
node scripts/preserve.ts recover AGENT NEW.encrypted NEW-RECOVERY.json
node scripts/preserve.ts translate RESTORED REVIEW/preservation-plan.json AGENT NEW.encrypted
node scripts/preserve.ts mount DIR AGENT NEW.encrypted SHA256 --offline-approved
```

RECORDS contains a records array. Each item has a unique id, text, when, scope and optional source. A correction can name an earlier id in supersedes within the same scope and context. Use owner, relationship, room, task, medication, appointment, measurement or document. Task and room require an exact context string. Only a document can have an attachment string. QUERY needs scope, cue and the matching context where applicable. Protect verifies a decrypt-and-compare round trip. Test recovery before discarding any originals. Private bundles are separate from the live Health log.

For translate, use the plan's restricted map from individually reviewed record references to context strings (empty for owner or relationship). Unknown classifications and disputed records stay held. Mount replaces the previous protected index after checking the encrypted file's SHA-256. Back up the entire stopped directory first. Only eligible owner, relationship and task records can be mounted. Matches require a local-only private web conversation without other participants. Coding lookup uses the exact workspace. Medical, document and room records remain offline. Encryption protects storage. Anyone administering the host can read live keys.

## Identity and portable work

```sh
node scripts/preserve.ts baseline DIR create
node scripts/preserve.ts baseline DIR check
node scripts/preserve.ts baseline DIR restore BASELINE_SHA256 --offline-approved
node scripts/preserve.ts convert RESTORED REQUEST.json NEW-JOB.json
node scripts/preserve.ts schedule DIR AGENT JOB.json SHA256 --offline-approved
node scripts/preserve.ts receipts DIR AGENT
node scripts/preserve.ts cancel DIR AGENT JOB_ID --offline-approved
node scripts/preserve.ts verify-relay ORIGINAL_REQUEST NEW_RESPONSE PRIVATE_RECEIPT_DIRECTORY
```

Create saves the current persona once. Check reports drift and the baseline file hash. Restore replaces the persona including slider values, so keep an independent backup of any edits. Verify-relay uses the same relay key on stdin, compares the response against the retained local request within 30 seconds and writes a nonce-named receipt once. Keep that directory private and retain receipts.

A job has agent, id, kind (task or telegram), source, text (up to 200 characters), due (epoch milliseconds), optional everyMinutes (15 minimum) and a positive paired owner chat ID in owner for Telegram. To convert a previously reviewed legacy operation, supply agent, fingerprint, source operation reference, route reference, origin identifier, owner, due, text and optional everyMinutes. Conversion only writes a proposed replacement. Check its contents and compute the SHA-256 over the exact bytes before scheduling. No imported program runs. Disable the previous sender first.

The reminder loop runs admitted jobs after startup. A missing bridge retries up to five attempts. A changed recipient blocks delivery. An ambiguous send or stale claim becomes uncertain and requires human reconciliation before creating any replacement. Missed periods are skipped. Acknowledgement does not prove the recipient read a message. Demo and household member runtimes skip portable jobs.

## 7.3 review procedure

Use synthetic data first. Use only frozen, standalone source databases for imports. A source survey is a local operator report. Run `node scripts/preserve.ts survey HOME` before sealing. Review the profile slots, matching identity hashes, excluded directories, linked profiles and SQLite sidecars. Select one source with its owner. Never combine profiles because a name matches. The sealed inventory deliberately excludes custom folders, credentials and symlinks. Keep a separate complete backup.

Inspect reports per-table decisions, eligibility counts, quarantines and hashed replacement links. The importer reads both attribution ledgers before offering records, follows supported source edges and blocks unknown correction targets and incomplete invalidations. Unverified aliases grant no access. Structured fields are selected conservatively. Omitted JSON fields, unsupported tables, ambiguous subjects, unrecognized labels and unsupported attachments require review. Keep the original encrypted backup. Rebuild older projections from the reviewed source to apply new exclusions. No existing installation is rewritten in place.

The rehearsal dashboard lists every discovered table with counts and dispositions. A manual archive decision does not establish behavioral parity. Check the restricted map against original person and context IDs. Decline unknown links. A source memory and a speaker are different from the person a fact concerns. Messages sharing a platform ID within a channel are reconciled, with competing versions blocking rehearsal. Verify multiple archives against the original before accepting any overlap.

### Identity and channel summaries

```sh
node scripts/preserve.ts baseline DIR repair BASELINE_SHA256 --offline-approved
node scripts/preserve.ts continuity DIR AGENT PLAN.json SHA256 --offline-approved
node scripts/preserve.ts compare-pairs PAIRS.json
```

Repair restores the reviewed foundation and keeps current traits. Restore also resets traits. Preserve your original identity files separately. Compare-pairs accepts a pairs array with agent, channel, baseline and candidate. Both trials need the same question, required and forbidden phrases, plus their own provider, model and response. This measures supplied answers only. It cannot establish personality equivalence.

Continuity takes the bundle key on stdin. The private plan must include agent, bundle (path), bundleHash, providerApproved set to true, links and cards. Use a fresh private file with privatePreservation set to true. SHA256 covers the exact plan bytes. Each link maps a local nickname to channel and account, optionally a Discord room. Use the authenticated account identifier, or the paired chat identifier for Telegram and plugin bridges. The built-in audience web is the owner's web chat. A link never pairs a bot.

Cards are reviewed excerpts with id, source (record ID), kind, summary (up to 480 characters) and audience (link names). Include the exact subject digest for a subject-bound record. Optional expires and replaces fields retire stale context. Kinds include foundation, self, feeling, value, lesson, interest, project, relationship, trust, repair, fact, experience and decision. Use only wording safe for the approved channels, model providers and downstream chat history. Never put secrets or clinical information in a summary. Raw offline bundles are never directly opened by the bridges.

Each install transaction replaces the full reviewed set for that agent, up to 50,000 summaries total with 2,000 lookup candidates per query. Install an empty cards list to revoke the set. Revocation does not delete earlier messages. Owner DMs require a matching authenticated endpoint. Room excerpts require a matching speaker and room, the experience category and enabled room recall. Only Discord room excerpts are supported. Work, outside apps and group handoffs have no access to this index. Explicitly exposed information may be repeated in answers. Test the intended model before enabling live conversations.

### Portable work

```sh
node scripts/preserve.ts recipe RESTORED REQUEST.json NEW-JOB.json
```

The request takes the inspection fingerprint, agent, source operation reference, scriptRef if any, the exact dependencies list, action, reviewed text and a zone for calendars without a zone. Allowed actions are task, probe (a local job store availability check), check (local SQLite consistency) and telegram (paired owner only). Legacy Telegram replacements additionally need the reviewed route, origin and owner. Only the schedule and explicitly reviewed replacement action carry over. Intervals under 15 minutes are restricted to local probes. Numeric minute schedules retain the source phase when an absolute next run is known. Supported step schedules include 15, 20 or 30 minute boundaries and day-of-month steps. Fixed-time daily, weekday, weekly and monthly expressions use the reviewed time zone. Review due and cadence before using schedule. Unknown code, prompts, OS services and delivery routes need independent rebuilding. Static scanning cannot resolve all runtime dependencies. No original script or script argument is executed.

### Clinical records

```sh
node scripts/preserve.ts clinical FROZEN_ROOT MAP.json AGENT NEW.encrypted
node scripts/preserve.ts restore-health DIR AGENT NEW.encrypted SHA256 --offline-approved
node scripts/preserve.ts disclose AGENT GRANT.json RECIPIENT SHA256 --offline-approved
```

The map has agent and maps. Each entry needs path under the frozen root, hash (SHA-256), expected row count, namespace, kind and a columns object mapping destination keys to source columns. Select a SQLite table or a JSON list (omit list for a top-level array). All rows need stable id and when with explicit timezone. Map medication name and dose, dose medication ID with due and taken or skipped status, appointment title, or measurement name, numeric value and unit. Related doses and medications share the same namespace. Optional notes, where and value2 preserve details. A document instead needs date, expected set to 1 and a file up to 32 MiB. Document bytes stay in the encrypted bundle.

Clinical and restore-health read the per-agent passphrase on stdin. Restore only into an empty log. It preserves historical measurements without unit conversion, starts medications inactive and disables reminders. Check every count and timestamp before use. Never infer a replacement medication schedule from historical records.

Disclose produces a new encrypted file and sends nothing. Its approved grant contains agent, recipient (a separate recovery ID), expires, explicit record ids in ids, bundle, bundleHash and output. Documents require allowDocuments. Supply JSON with separate source and recipient passphrases on stdin. Approval is checked at creation. Once copied, the exported file cannot be recalled. Keep private exports off shared disks and out of repositories.

## Choose a timer cadence for one agent

By default native workflows run on the first available poll after they become due. To match a service that checks once per minute, choose a second from 0 through 59. This affects only native timer jobs for the selected agent. Other triggers, normal reminders and other agents keep their usual timing.

Stop the installation before editing its private data. After enrolling the agent’s workflows, save a plan such as `{"operation":"timer-cadence","agent":"orchid","second":20}` in a private file. Review the file and compute its SHA-256 digest. Substitute the agent directory and digest below.

```sh
node scripts/preserve.ts program DIR orchid plan.json SHA --offline-approved
```

Omit `second` to read the value. Set it to `null` to return to normal polling. Restart after the change. A job due at 09:05:21 with second 20 waits until 09:06:20. The running scheduler can wake just the native dispatcher at that boundary, even between regular polls. System load, sleep or a busy dispatcher can still delay a run. The next ordinary poll remains a fallback. Expired approvals stay expired. Completion-based intervals start from actual completion, so the next eligible minute can add a delay. This option grants no permission to run or send anything. Compare actual run logs separately from schedules in a forecast.

### Completion records and local monitor review

The offline `occurrences` command accepts an optional `completions` array in its input. Each entry contains the scheduled `occurrence` digest and the observed `finished` time in epoch milliseconds. Generate the next occurrence ID from the preceding completion and the configured interval. Only completion-based intervals use this evidence. Missing completions retain the old forecast assumption of instant completion. Duplicates, out-of-window, early and unbound records fail. Keep an independent dispatch log. A reconstructed schedule by itself cannot establish real execution or delivery.

For a single completion-based timer, run `node scripts/preserve.ts interval-audit INPUT OUTPUT` on private files.
Supply `scope` with `agent`, opaque SHA-256 hex values for `account`, `profile`, `scope` and `job`, plus positive integer `version` and `minutes`.
Include `asOf` (epoch ms), `tolerance` (0–60000 ms), `settle` (at least tolerance, up to one day in ms), and chronological arrays `source` and `preview`.
Each completed row repeats those seven scope fields directly, adds the matching `side` string and `finished` epoch ms, and may include independently observed `due` and `started` epoch ms.
Use one contiguous segment per report. Do not fill gaps with predictions or mix side effects into this comparison.

The output counts close finishes, older unmatched observations on each side and recent pending observations.
A chain break means the recorded deadline differs from the previous finish plus one interval. A confirmed start requires the same recorded deadline on both sides, intact local transitions at that point and observed starts within tolerance.
Unknown fields are counted separately. Maxima are milliseconds over available measurements only.
Use trusted, separately scoped inputs. The report checks labels but cannot authenticate a file or establish delivery. It does not change schedules.


The offline `program` command above supports two separate local reports. Use a private, new `output` path and an approved plan for each report.

- `review-alerts` uses the same program, rules and snapshots as `prepare-alerts`. Only explicitly unverified, active and in-range items with usable timestamps are shown for review. A conflict invalidates that source. Rows carry source and item IDs, expiry and disabled automation and delivery flags. Recheck expiry at display time. These rows cannot advance a cursor or serve as an accepted batch.
- `event-cache` takes `rules` with agent, profile, account and scope plus a `snapshot` with matching fields, `observed` and `items`. Supply only events already cleared for the reader. Each item has stable opaque SHA-256 values for `id`, `subject`, `audience`, `revision` and a numeric `at` in epoch milliseconds. Use stable private identifiers within the same authorized boundary. Each subject and audience gets a revision for the newest 20 distinct events. Conflicting duplicates fail. Expire results 15 minutes after observation even if read later. Never serve stale entries after a failed refresh.

## Offline workflow review

Use the existing `program DIR AGENT PLAN SHA256 --offline-approved` entry point with a pinned profile and one private plan. Each plan supplies `operation`, `agent`, `rules`, and a new `output` file. The operator must validate the input and its digest independently. Every record repeats its boundary. Use the agent ID plus opaque SHA-256 hex values for `profile`, `account` and `scope`. For day and change reviews include separate `lane` and `audience` digests. Keep private inputs on the isolated host. Never grant access by relabeling evidence.

- `review-traffic` compares a snapshot of requested source IDs, per-source reports and independently captured observations. Successful reports provide fetched, duplicates, stored and queued counts. Observations carry a unique ID, source ID and queued flag. Failed or missing sources produce partial coverage. Inconsistent counts fail. A provider can set `inScope: false` on an alert to exclude it even inside the radius. A true value cannot override geographic or verification checks.
- `review-day` takes a snapshot with date (YYYY-MM-DD), time zone, observation time and up to 1,000 permission-filtered events with id, at, text, visible, control and derivative fields. Milliseconds throughout. Select up to 300 eligible events for one audience and day. Overflow is reported and blocks summary reuse. An optional approved saved summary requires the matching revision, generation time, gist, felt, moments and unresolved fields. Verify the original event IDs and contents before binding a saved summary. Never rebind changed evidence. Snapshots expire after 15 minutes.
- The local-only `draftDay` interface in `src/preservation/workflow-review.ts` accepts an isolated inference callback supplied by the operator. The CLI itself never invokes a model. Matching saved summaries bypass inference. A new draft must cite selected events. Unsupported wording falls back to chronological extracts. Malformed output fails. Drafts are untrusted review material and may emphasize different events. Keep prior revisions separately.
- `review-change` checks one proposed identity or knowledge sentence against a named event and a quote of at least five words. Supply the baseline digest, kind, sentence, quote and source in `proposal`, plus an `evidence` array. Mark verified authorship, direct evidence, corrections and sensitivity in the trusted adapter. Missing flags, expired evidence, corrections, sensitive evidence or an eight-word echo hold the proposal. These checks do not establish meaning or authorize a change. Each change requires separate human review.

Results are sealed using the pinned agent vault with context `JSON.stringify(['offline-review-v1', agent, profile, operation, inputDigest])`. The operator receives only a status and a new encrypted file. Retain the corresponding approved input for local review. No operation writes an identity, posts an alert, activates a workflow or advances delivery state.

## Scheduled workflow reviews

Use a portable monitor with the `workflow-review` adapter for encrypted, per-agent review. It starts suspended. Use a separate reviewed registry, profile, service, account, program and publisher for each agent. No network collector, model, permission, delivery route or identity writer is enabled by this adapter.

1. Use `provision-portable` with a signed plan as above. Include `workflow` with `kind`, `scope` and `publisher` (fingerprint of the publisher's Ed25519 public PEM). Keep the publisher separate from the plan reviewer and operator. Traffic requires an ordered unique list of source fingerprints in `sources`. For raw road alerts also sign the `area` with latitude, longitude and radiusMeters. Day and change require `lane` and `audience`. Change also requires the independently verified owner's public key fingerprint in `owner`. Require a fresh grant for a change of policy.
2. Call `node scripts/preserve.ts program ROOT AGENT OPERATION_JSON SHA256 --offline-approved` on the authorized host. Every operation includes agent and the exact provisioned program, including its portable receipt. For `submit-workflow` supply publicKey (file), keyHash, signature and batch. Sign the UTF-8 hex fingerprint of the exact JSON batch using Ed25519, then encode the signature as base64. Batch fields are agent, receipt, due, captured (milliseconds), kind and the scoped input below. Use the currently pending occurrence only. Duplicate submissions with identical content return the same ticket. Replacements fail. Protect the operation and input files locally.
3. For `traffic`, supply the reconciliation snapshot described above in `snapshot`. With an area, supply `alerts` instead, in the same format as prepare-alerts. Separate provisional matches from confirmed matches. Partial coverage stays visible. For `day`, supply a day snapshot with observed equal to captured. For `change`, supply one proposal and its evidence. An operator may call `draftChange` with an isolated local callback and a single eligible verified source. Treat all suggested wording as untrusted. The operator sets the scope, kind and baseline. Never forward private evidence to remote inference.
4. Resume a test program only after authorization. The native timer records a status and ticket after checking the lease and freshness again. Missing, expired or withdrawn input cannot complete a usable review. No retry sends anything. Use `read-workflow` with due and a new output path after successful execution. Supply a private recovery passphrase of at least 24 characters on stdin. Open the protected export locally with `openQueue` for the same agent. A review describes historical evidence only. Check current conditions before any independent action. Source captures have a 15-minute limit at execution. Export while the grant is valid and within 24 hours of due.
5. To annotate a pending proposal use `decide-workflow` with due, decision (`approve` or `decline`), publicKey, keyHash and the owner's signature over the fingerprint of `[ticket, decision]`. One decision per occurrence. Even an approval never applies a change. Withdraw the ticket or affected dependency if evidence changes. Suspend the program to stop future runs while preserving prior records. See `test/workflow-timer.test.ts` for complete synthetic examples.

## Review an alternative public feed

Use a separate signed `review-feed` monitor with `independent: true`, the candidate source digests in `sources`, one `eligible` rule with minimum 1 and `alternative: { original, filter }`. The original is the unavailable source digest. It must be distinct from every candidate. Keep the original inventory in place. This mode cannot retire a source, enable delivery or amend a different policy.

Use the existing `program` command with `prepare-alternatives` and the same signed program, output path and local snapshot boundaries as `prepare-headlines`. The rules include agent, profile, account, scope, locations and signals (1–64 phrases apiece), and ageHours (1–168). Use `alternativeFilter(rules)` from `src/preservation/collection.ts` to bind that exact ordered policy to this agent. Protect low-entropy filter values and their digests locally. The trusted local publisher must verify the public origin, remove markup and links, run the filter and sign the prepared batch. Never send private phrases to a remote search service. A signature authenticates the publisher, it cannot independently verify the story.

- Provide each authorized snapshot with the same boundary plus id, revision, observed and items. Each item includes a stable id digest, published (epoch ms), plain text (1–4096 characters), visibility set to public, original set to true and sensitive set to false. Withhold the snapshot if provenance is uncertain.
- Both a place and an incident phrase must match. Review identifiers expire at the age limit. Conflicting versions of one story must be reconciled before submission. Missing receipts remain incomplete and do not consume matches. Submit using the normal signed feed procedure.
- A complete candidate batch yields `alternative` even for zero matches. It reports `originalCovered: false`, `reviewOnly: true` and `delivery: false`. Review only the identifiers in the authorized local context. See the collection and review-feed tests for synthetic examples.

For a signed supplemental batch, each story must be valid at capture. At least one must remain current by the scheduled run if the batch contains stories. The scheduler checks again at execution. When a subset expires, `expiredItems` counts those exclusions and only fresh matches can reach local review or the provisional list. A fresh observation of a previously excluded story remains eligible. If every story expires, the result is `expired`. An old capture or receipt still blocks the whole batch. Missing, expired and withdrawn supplemental results keep the same review-only restrictions. This exception does not apply to road alerts.

## Trace one timer segment

Use `node scripts/preserve.ts interval-trace INPUT OUTPUT` on a protected interval-audit input. Add `firstDue`, the shared initial scheduled time in epoch ms, and supply at least one observed initial deadline. For one isolated occurrence only, set minutes to zero throughout. When a callback sees the finish after the scheduler writes it, supply optional `recorded` within 1000 ms before or at `finished`. The recorded time anchors the next interval, while observed finishes preserve the original comparison.

The output preserves matching order and pending counts. It reports cross-position pairs separately. Each mature unmatched row has a side, one-based position, reason and source-minus-preview millisecond differences where known. Only compare consecutive histories with the same agent, account, profile, scope, job, version and interval. Missing deadlines stay unknown. Stop drawing cycle conclusions after a chain break. A positional explanation cannot certify equivalent work or restore a missing run.

## Space provider requests

On a trusted host, use the existing `program ROOT AGENT OPERATION_JSON SHA256 --offline-approved` command with a valid signed review-feed program and a pending occurrence. Use the exact agent and program, with `source` set to a source digest from the approved list. Reuse one provider ID across queries that share its limit. Keep separate credentials and databases per agent.

1. Set `operation` to `reserve-feed` and supply integer `spacingMs` from 1,000 through 86,400,000. Use the provider's minimum or longer. Only a response with `ready: true` gives the local collector a ticket. A blocked result reports a reason and the earliest next check, in epoch milliseconds. Never collect on a blocked result or an error.
2. Make one bounded collection attempt outside the transaction, under the applicable source authorization. Finish within two minutes. A crashed attempt holds the window for at least two minutes and at least the requested spacing. Local tools can call `reserveFeed` and `finishFeed` from `src/preservation/feed-pacing.ts` with their own isolated host and trusted source boundary.
3. Use `finish-feed` with the same boundary, returned `ticket` and `result` containing numeric HTTP `status` and optional `retryAfter` header text. Use zero for a timeout or invalid response. A failure backs off exponentially from at least one minute up to six hours. Longer provider deadlines and configured spacing take precedence. Validated success or 304 resets the error count. Neither operation retries automatically.
4. Preserve incomplete results. Validate freshness and process authorized evidence through the normal signed review separately. A cooldown, an index date or a cached result cannot substitute for current coverage. Previously collected records and the original service remain untouched.

## Prepare scheduled observations

Use a separate signed review-feed grant for each agent, profile, account and scope. Set `independent` to true, list the allowed source digests, choose a freshness limit of at most 900000 ms and use the single rule `{"metric":"eligible","minimum":1}`. Add one `signal` object to the policy. This operation cannot be combined with other collection modes.

| Signal kind | Additional policy fields | Observed fields and conditions |
| --- | --- | --- |
| mirror | None | pending true and quiet false |
| reminder | None | replied false and due at or before observation |
| mention | None | direct and addressed true, lastNotice null or at least 15 minutes earlier |
| warning | region digest | Same region, integer severity of 3 or more and expires in the future |
| channel | None | room equal to source digest, verified true, author digest, bot and control false |
| retention | retentionMs of at least 86400000 | image true, link and pinned false, lastUse older than the retention period |
| owner-alert | owner digest | Same owner, alert true and quiet false |

Use the existing offline program command and `operation` set to `prepare-signals`. Supply the enrolled program, a new output path, rules containing agent, profile, account and scope, and snapshots. Each snapshot repeats these four fields plus id (source digest), revision (digest), observed and items. Every item has kind, id (stable opaque digest), at (observation event time), seen (boolean) and the observed fields above. All times are integer Unix milliseconds. Pass only the listed fields. Use hashes for identifying references and never submit message text, paths, tokens or coordinates. A retention observation timestamps the inspection separately from lastUse.

The trusted local collector supplies actual observations. Sign the prepared batch with the existing publisher key and use `submit-feed` for the active occurrence. Inspect `log` after the timer runs. One day is the maximum item age. Unknown fields, conflicting copies of one item, wrong owners and mismatched rooms fail closed. An event with an expired review window cannot consume its ID. Supply a fresh observation when a rule is not yet satisfied. Split scopes above 40 candidates. Use at most 10000 input items in total.

A missing source yields provisional IDs only. Full recovery can return eligible events once. The encrypted record contains the signed observations. Only opaque IDs appear in the decision. The application cannot infer whether a publisher inspected a real account. No message, file deletion, external cursor advance, or permission change follows from a result.
