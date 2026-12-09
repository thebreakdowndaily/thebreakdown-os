# Wave 10 — Migration 036 Read-Only Staging Diagnostic Package (Issue #156)

> **Purpose:** Safely inspect live staging database state before applying migrations `036`, `037`, and `038`. **Never mark `036` as applied merely to bypass errors.** Never run against production without change control.

---

## 1. Read-Only Diagnostic SQL (Run via `psql "$STAGING_DATABASE_URL"`)

```sql
-- Step 1: Inspect actual supabase_migrations.schema_migrations columns (do not assume column names)
SELECT column_name, data_type
FROM information_schema.columns
WHERE table_schema = 'supabase_migrations'
  AND table_name = 'schema_migrations'
ORDER BY ordinal_position;

-- Step 2: Check recorded migration versions >= 034
-- (Adjust column list based on Step 1 output; `version` is standard across Supabase CLI releases)
SELECT *
FROM supabase_migrations.schema_migrations
WHERE version::text >= '034'
ORDER BY version::text;

-- Step 3: Check whether newsroom schema and 036/038 tables already exist
SELECT table_schema, table_name
FROM information_schema.tables
WHERE table_schema = 'newsroom'
  AND table_name LIKE 'story_production_%'
ORDER BY table_name;

-- Step 4: Check 038 fencing columns on story_production_outbox
SELECT column_name, data_type, is_nullable, column_default
FROM information_schema.columns
WHERE table_schema = 'newsroom'
  AND table_name = 'story_production_outbox'
  AND column_name IN ('lease_token', 'claim_generation')
ORDER BY column_name;

-- Step 5: Check RLS policies on story_production_runs & story_production_audit_events (036 vs 037)
SELECT schemaname, tablename, policyname, roles, cmd
FROM pg_policies
WHERE schemaname = 'newsroom'
  AND tablename IN ('story_production_runs', 'story_production_audit_events', 'story_production_outbox', 'story_production_outbox_consumptions')
ORDER BY tablename, policyname;

-- Step 6: Check table privileges for anon/authenticated/service_role (F-03)
SELECT grantee, table_name, privilege_type
FROM information_schema.role_table_grants
WHERE table_schema = 'newsroom'
  AND table_name LIKE 'story_production_%'
  AND grantee IN ('PUBLIC', 'anon', 'authenticated', 'service_role')
ORDER BY table_name, grantee, privilege_type;

-- Step 7: Check SECURITY DEFINER functions, pinned search_path, and EXECUTE grants (036/037/038)
SELECT p.proname,
       pg_get_function_identity_arguments(p.oid) AS args,
       p.prosecdef,
       p.proconfig
FROM pg_proc p
JOIN pg_namespace n ON n.oid = p.pronamespace
WHERE n.nspname = 'newsroom'
  AND p.proname LIKE 'fn_autopilot_%'
ORDER BY p.proname, args;
```

---

## 2. Interpretation Matrix & Safe Remediation Options

| Observed State | Diagnosis | Safe Remediation |
| :--- | :--- | :--- |
| `036` absent in `schema_migrations`, all `story_production_*` tables absent | Clean unapplied state | Apply `036`, `037`, `038` sequentially (`supabase db push` or ordered `psql` in transaction). |
| `036` present in `schema_migrations` AND all 4 tables + `036` RPCs exist, `037`/`038` absent | `036` already applied from `origin/main` | Apply `037` then `038` cleanly. Verify `staff_insert_own_runs` / `staff_update_own_or_editor_runs` / `staff_insert_audit_events` are dropped by `037`. |
| `036` collides on version key (different migration name/checksum in `schema_migrations`) OR partial `newsroom.story_production_*` tables exist with `036` absent | Partial execution or out-of-band `036` collision | **Snapshot staging first.** Inspect existing row counts (`SELECT count(*) FROM newsroom.story_production_runs`). If empty, drop partial `036` objects or reconcile in a disposable staging clone, then run `036 -> 037 -> 038`. If non-empty, export rows before DDL reconciliation. |
| `lease_token` / `claim_generation` missing on `story_production_outbox` | `038` not yet applied | Apply `038_autopilot_outbox_fencing.sql`. |

---

## 3. Rollback & Recovery Requirements

1. **Before running any migration on staging:** Take a point-in-time backup / `pg_dump --schema=newsroom --schema=supabase_migrations` snapshot.
2. **Transaction Safety:** Execute `037` and `038` inside explicit transactions (`BEGIN; ... COMMIT;`) when running via `psql` so partial failures roll back atomically.
3. **Post-Apply Verification:** Run `npx tsx scripts/staging-issue-156-preflight.ts` to confirm `036`–`038` grants, policies, and fencing columns pass.
