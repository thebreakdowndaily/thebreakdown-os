# Applied database hotfix records

This directory contains SQL statements that were applied directly to the non-production Supabase project `the-breakdown-fact-check` during the December 1, 2026 security-hardening work.

## Important: these are not canonical migrations

- These files record changes already applied to the live non-production project.
- They are intentionally outside `supabase/migrations/` because the canonical sequential history is incomplete and diverges from the database ledger.
- Do not replay these files against the current non-production project; that project already contains these changes.
- Do not automatically replay these files against a fresh database or production.
- Production rollout requires a reconciled baseline and a separately reviewed migration plan.
- The order is informational and based on the actual apply sequence. These SQL files do not repair the missing historical 034–037 lineage.

## Verification performed

- Function definitions and effective grants checked after application.
- RLS-on-new-public-table probe passed and rolled back.
- Checkpoint TRUNCATE probes were rejected and row counts remained unchanged.
- Trigger bindings remained enabled after search-path hardening.
- Supabase advisor no longer reported the nine mutable-search-path findings.

Real PostgREST signed-JWT integration tests and an end-to-end publication test remain outstanding.
