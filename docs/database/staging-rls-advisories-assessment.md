# Staging RLS-Disabled Table Advisory Assessment (`lvfovvidtowadmnggzzf`)

**Inspected:** 2026-12-19 (read-only via Supabase MCP SQL)  
**Scope:** Investigation only — **no DDL changes applied** in Phase 10.1.

---

## Live Privilege & Exposure Matrix

| Table | Schema in `pgrst.db_schemas`? | Est. Rows | `rls_enabled` | `anon` Grants | `authenticated` Grants | `PUBLIC` Grants | `service_role` Grants |
|---|---|---:|---|---|---|---|---|
| `audit.activity_log` | Yes (`audit`) | 675 | `false` | none (`null`) | none (`null`) | none (`null`) | none (`null`) |
| `audit.story_versions` | Yes (`audit`) | 551 | `false` | none (`null`) | none (`null`) | none (`null`) | none (`null`) |
| `newsroom.signing_keys` | Yes (`newsroom`) | 2 | `false` | none (`null`) | none (`null`) | none (`null`) | none (`null`) |

## Assessment

1. **No current anonymous or ordinary authenticated table exposure:** Because PostgreSQL checks table-level ACLs **before** RLS evaluation, having zero grants to `PUBLIC`, `anon`, and `authenticated` blocks direct PostgREST reads and writes on all three tables.
2. **Residual defense-in-depth risk:** Both `audit` and `newsroom` are listed in Staging's `pgrst.db_schemas` and have `USAGE` granted to `anon`/`authenticated`. If a future migration accidentally grants `SELECT` to `anon` or `authenticated` on any of those tables, disabled RLS would expose rows immediately.
3. **Separate recommendations (follow-up migration after owner review):**
   - `audit.activity_log` and `audit.story_versions`: Enable RLS (`ALTER TABLE ... ENABLE ROW LEVEL SECURITY;`) without `FORCE ROW LEVEL SECURITY`, leaving zero policies for `anon`/`authenticated` (so owners/triggers/`service_role` continue working).
   - `newsroom.signing_keys`: Verify key material columns first; enable RLS without `FORCE ROW LEVEL SECURITY`, confirm zero `anon`/`authenticated`/`PUBLIC` grants, and evaluate whether `newsroom.signing_keys` should also move out of PostgREST-exposed schemas or be retired if superseded by `public.eic_signing_keys`.
