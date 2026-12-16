# Rehearse a companion migration offline

Use the Node 24+ source distribution on a trusted operator machine. The regular Move in wizard remains available for routine imports. This separate command-line workflow is for reviewing custom stores before registering another companion. There is no automatic upload. Never place the input, keys, reports, or working directories in a checkout, public share or demo. Use an encrypted private volume with restricted access. Reports, plans, restored files and shadows contain plaintext personal data.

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

After inspecting every omission set archiveReviewed to true. Use a fresh shadow for each run.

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
