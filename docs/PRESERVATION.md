# Rehearse a companion migration offline

## 7.10.0 — Check an agent and review private history

Run offline commands on a disposable root with a private filesystem. Keep all input, output, keys and review files outside the source tree. The status command reads the selected agent's settings, persona and database without starting the app. Its counts show saved state. The strict process flag describes the process running that command. Verify the server environment separately.

```text
node scripts/preserve.ts agent-status ROOT AGENT
node scripts/preserve.ts inspect-identity FILE SHA --offline-approved
node scripts/preserve.ts audit-speakers AGENT SEALED_QUEUE PLAN NEW_SEALED_RESULT PLAN_SHA --offline-approved
node scripts/preserve.ts rehearse-agent AGENT PLAN PLAN_SHA --offline-approved
node scripts/preserve.ts program ROOT AGENT OP OP_SHA --offline-approved
```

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
