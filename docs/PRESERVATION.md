# Rehearse a companion migration offline

Use the Node 24+ source distribution on a trusted operator machine. The regular Move in wizard remains available for routine imports. This separate command-line workflow is for reviewing custom stores before registering another companion. There is no automatic upload. Never place the input, keys, reports, or working directories in a checkout, public share or demo. Use an encrypted private volume with restricted access. Reports, plans, restored files and shadows contain plaintext personal data.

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

Each install transaction replaces the full reviewed set for that agent, up to 2,000 summaries per audience. Install an empty cards list to revoke the set. Revocation does not delete earlier messages. Owner DMs require a matching authenticated endpoint. Room excerpts require a matching speaker and room, the experience category and enabled room recall. Only Discord room excerpts are supported. Work, outside apps and group handoffs have no access to this index. Explicitly exposed information may be repeated in answers. Test the intended model before enabling live conversations.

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
