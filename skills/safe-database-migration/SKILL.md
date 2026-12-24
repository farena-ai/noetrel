---
name: safe-database-migration
description: "Plans and verifies backward-compatible database schema migrations using expand-contract phases, backups, idempotency checks, and rollback paths. Use when altering tables, columns, indexes, or SQLite/Postgres data models."
license: MIT
metadata:
  "sara-version": "1"
  "sara-pack": "engineering-superpowers"
---

# Safe database migration

## 1. Audit current schema and callers
- Inspect the live schema definition, existing migrations, indexes, triggers, and every query reading or writing the affected tables.
- Check whether older application versions or concurrent workers could hit the database during rollout.

## 2. Prefer expand → backfill → contract
- **Expand:** Add nullable columns, new tables, or new indexes without dropping or renaming live columns in the same step.
- **Backfill:** Populate data in bounded, idempotent batches that can safely re-run after an interruption.
- **Contract:** Remove deprecated columns/tables only after all readers and writers have moved to the new schema.

## 3. Guard data integrity
- Ensure migrations are idempotent (`IF NOT EXISTS` / schema version table) and run inside transactions where supported.
- Never silently drop user rows or truncate tables without explicit backup and owner confirmation.

## 4. Test upgrade AND rollback on realistic fixtures
- Run the migration against a copy containing pre-migration rows (including nulls, duplicates, and edge-case encodings).
- Verify existing rows survive intact, new constraints enforce cleanly, and indexes improve the target query plan.

## 5. Document the recovery step
- Record the backup checkpoint taken before applying the migration and the exact rollback command if anything regresses.
