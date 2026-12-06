# TB-SEC-003 — Final Verification & Migration Reconciliation

**Primary PR:** #171 (`security/sec-003-independent-review`)  
**Issue:** #164 (SEC-003), related #90  
**Date:** 2026-12-06  
**Base SHA (`origin/main`):** `885c9ad49e32dcb83a25139ff6224aa9d4bf9b1c`  
**Production Project:** `mskyhaunnlwtwvsqcmav` (read-only)  
**Staging Project:** `lvfovvidtowadmnggzzf` (read-only)

---

## 1. Executive Summary

- **SEC-003 Remediation Status:** Local verification passes across all 5 suites (`sec-003-rpc-authorization.test.ts`: **54/54**, `database-enforcement.test.ts`: **34/34**, `verify-migrations.ts`: **34/34**, `check:type`: **0 errors**, `check:lint`: **0 errors**). **Not yet merge-ready:** awaiting completion of all remote CI checks on the pushed head and human migration-order approval.
- **Remote CI Status (as of commit `8b798cc96647d2b7d12ba3e6eccd5dfb606189fa`):** `POP-1.0 Production Infrastructure Pipeline` (`47609567311`: `1. Validate & Test (CI)` **`PASS`**, staging/prod deploy gates **`SKIPPED`**), `CI Pipeline` (`47609564290` **`PASS`**; `47609567341` **`IN PROGRESS`**), `Audit Framework Verification` (`47609567312` **`PASS`**), `Security Scans` (`47609567616`: `Gitleaks` & `osv-scan` **`PASS`**, scheduled inventory **`SKIPPED`**), and `Vercel` / `Vercel Preview Comments` **`PASS`**. Subsequent documentation-only commits trigger fresh CI runs on the new head SHA.
- **Publisher-Worker Compatibility:** Verified via catalog inspection and disposable `EmbeddedPostgres` execution: `034_sec003_rpc_authorization_hardening.sql` does **not** break `publisher_worker`, `fn_claim_due_schedule_entry()`, or `fn_publish_story_with_audit(uuid)`.
- **Migration-Order Decision:** Recommend **Approach 1** (land SEC-003 as `034` on `main` and production first, then rebase/reconcile the uncommitted `034`–`051` local chain on `feature/ce-live-001-acceptance` when it is prepared for PR).

---

## 2. Production / Staging / `main` / Local Migration Comparison

| Environment / Branch | Applied / Present Migrations | SEC-003 RPC State |
| :--- | :--- | :--- |
| **Production (`mskyhaunnlwtwvsqcmav`)** | `001`–`033` | **Unpatched:** `increment_rate_limit` (`PUBLIC` `EXECUTE` = `true`, `CONFIRMED EXPOSURE`); `archive_story_version`/`rls_auto_enable` (`PUBLIC` `EXECUTE` = `true`); `current_app_role`/`is_admin`/`is_editor`/`is_staff` (`SECURITY DEFINER`, `anon` `EXECUTE` = `true`, 57 `{public}` RLS policies). |
| **Staging (`lvfovvidtowadmnggzzf`)** | `001`, `030`–`036`, `037_*`, `20261201*` (14 hotfixes), `038_*`, `039_*`, `20261205122623` (`034_harden_security_definer_and_trigger_search_paths`) | **Hardened:** `0` `anon` `EXECUTE` on all 7 functions; `is_admin`/`is_editor`/`is_staff` are `SECURITY INVOKER`; `increment_rate_limit` is `service_role`-only; 59/59 role-helper policies target `{authenticated}`. |
| **GitHub `origin/main`** | `001`–`033` committed | Matches production baseline (`033` is latest). |
| **PR #171 (`security/sec-003-independent-review`)** | `001`–`033` + `034_sec003_rpc_authorization_hardening.sql` | Hardens all 7 functions + explicit 57-policy `{public}`->`{authenticated}` fail-closed allowlist + `pg_temp` explicitly last in `search_path`. |
| **Local Dirty Checkout (`feature/ce-live-001-acceptance`)** | `001`–`033` + uncommitted `034`, `035`, `037`–`051` (17 files; `036` absent) | Overlaps SEC-003 in `043`, `046`, `048`, `050` (not committed or pushed). |

---

## 3. Exact Migration Numbering & Checksum Matrix

| Version & Filename | SHA-256 | Functional Purpose | Dependencies | Prod | Staging | `main` | Local Branch | Equivalent Timestamped | Conflict / Duplication |
| :--- | :--- | :--- | :--- | :--- | :--- | :--- | :--- | :--- | :--- |
| `034_sec003_rpc_authorization_hardening.sql` (PR #171) | `e55b5a03bc52a26a4deefd81e12bc120f6c34620ad2e5b3535d41e38328976f0` | SEC-003: 57-policy allowlist, `REVOKE`/`GRANT`, `SECURITY INVOKER`, `search_path` | `002`, `015`, `016`, `017`, `029` | No | Covered by `20261201*` + `20261205122623` | PR #171 | N/A | `20261201*` + `20261205122623` | **Number collision** with uncommitted `034_evidence_checkpoints_ledger.sql` |
| `034_evidence_checkpoints_ledger.sql` | `68444fbab3fc0d0a8f761bfd21fe677c4e296b2cc246c4b6681fb584071dd24b` | Evidence checkpoints ledger & provenance | `004`, `025` | No | No | No | Uncommitted | None | **Number collision** with PR #171 `034` |
| `035_atomic_publication_and_durable_gates.sql` | `28b2b2cda553b6197e0d08d9f2aab1e78821e1d19ce023de2c18013bfa5c033f` | Atomic publication gate & release ledger | `030`, `033` | No | `035_publication_assurance_hardening` | No | Uncommitted | `20261204165442` | Distinct from SEC-003 |
| `037_p0_staging_security_containment.sql` | `1bee6c58188f08bea1cbc051802d61e0dcdad3390c00bbf80775582c2da2e572` | P0 staging security containment (Issue #90) | `033` | No | `20261201*` | No | Uncommitted | `20261201*` | Separate from SEC-003 7 functions |
| `038_authoritative_claim_audit_ledger.sql` | `506d5ee5ba33a18726019399b52b50564e7b10c24ac11d0587c72875a45706bf` | Authoritative claim audit ledger | `034`–`035` | No | `20261204164830` | No | Uncommitted | `20261204164830` | None |
| `039_reconstruct_publication_trust_boundary.sql` | `f358080a1118b1672ce9fb7e512b6a3dc29b8c7d191b6871225f8630703d43fb` | Canonical publication trust boundary | `035`, `038` | No | `20261204191311` | No | Uncommitted | `20261204191311` | None |
| `040_atomic_retraction_procedure.sql` | `6ccfb29f5e4f14d8c51453c55218cb3f1501b857f819780176286ac5ca3aff77` | Atomic retraction RPC | `039` | No | No | No | Uncommitted | None | None |
| `041_database_enforced_embargo_and_publication_timing.sql` | `0bb0a139e167c997f1b61ffa5ca487f4cee97dec21d623113865b0e2283632d6` | Embargo & publication timing | `039` | No | No | No | Uncommitted | None | None |
| `042_harden_authorization_v3_and_embargo_fail_closed.sql` | `1966d2b6559d1b25c27be1456c96f26fbbea2fe43f85fa8d5a53fcb1ad9336e2` | Authorization v3 & embargo hardening | `041` | No | No | No | Uncommitted | None | None |
| `043_security_hardening_rate_limit_and_retraction.sql` | `9bf438cb7a0e97276baadbc034488e50a518b8b136b69cb4d386b217a1a346bd` | Hardens `increment_rate_limit` & retraction | `040`, `042` | No | `20261201102802` | No | Uncommitted | `20261201102802` | **Overlaps** `increment_rate_limit` revoke/grant |
| `044_trusted_media_processing_boundary.sql` | `61fa38eb2c3715199b5728073276a49be6786bf55fae2b54ca4c805240d46687` | Trusted media processing boundary | `039` | No | No | No | Uncommitted | None | None |
| `045_verify_audit_and_editorial_rls.sql` | `7f6fb7045c1e87b5e03357e9cc3469813ada71f5c03b13042aaffab43e29e5b4` | Editorial/audit/newsroom RLS guard | `038` | No | No | No | Uncommitted | None | None |
| `046_staging_security_containment_reconciliation.sql` | `f44587898891ad3ac132168dca5ba2d701eaeae4015e9af48785cd8e79fb5a5a` | Staging containment reconciliation | `037`–`045` | No | `20261201*` | No | Uncommitted | `20261201*` | **Overlaps** `increment_rate_limit`, `archive_story_version`, `rls_auto_enable`; keeps `anon` on role helpers |
| `047_publication_broker_rls_closure.sql` | `ab0b067801f26820abb96513091add20eddd680f2da9b210d80beb2f96360f7b` | `publication_broker` RLS closure | `039`, `046` | No | No | No | Uncommitted | None | None |
| `048_publication_integrity_and_corrections_closure.sql` | `c09003894c466e9f1fd32bcf18cafd000b7ab9ee7b76c042746ed685a817f9dd` | Scopes `{public}` policies `TO authenticated`, `SECURITY INVOKER` role helpers | `046`, `047` | No | `20261201133457`, `20261201133605` | No | Uncommitted | `20261201133457`, `20261201133605` | **Overlaps** SEC-003 policy scoping & role-helper hardening |
| `049_unified_newsroom_workflow_and_evidence_schema.sql` | `407de7c42ba960bc974d2cbe9f9404c232d5fa4e9b465fdb73d86f6c0b021d1c` | Unified newsroom workflow schema | `034`–`048` | No | No | No | Uncommitted | None | None |
| `050_security_and_publication_boundary_hardening.sql` | `19601dfc3542dd1aa2d0572204ece28ce4afe1a2cf02a2bbe31d266e8d1093a1` | Adds `editor_in_chief` to `is_staff`/`is_editor` | `048`, `049` | No | No | No | Uncommitted | None | **Overlaps** `is_staff`/`is_editor` definitions |
| `051_authorization_v4_context_closure.sql` | `53bab4e395b6a775f559569592b30b39b26c4d02da5c6253036e0180f4a30c41` | Authorization v4 context closure | `050` | No | No | No | Uncommitted | None | None |

---

## 4. Duplicate & Overlapping Migration Analysis

- **Already applied in Staging (`lvfovvidtowadmnggzzf`):** `20261201102802` (`increment_rate_limit`), `20261201102941` / `20261201105336` / `20261205122623` (`archive_story_version`, `rls_auto_enable`), `20261201133457` & `20261201133605` (`current_app_role`, `is_admin`, `is_editor`, `is_staff`), plus `{authenticated}` policy scoping.
- **Unique to PR #171 (`034_sec003_rpc_authorization_hardening.sql`):**
  1. Explicit 57-policy fail-closed allowlist (instead of dynamic loop).
  2. Places `pg_catalog` first and `pg_temp` explicitly last in `search_path` on all 7 functions (`pg_catalog, pg_temp` for `archive_story_version`/`rls_auto_enable`; `pg_catalog, public, pg_temp` for `increment_rate_limit`; `pg_catalog, public, auth, pg_temp` for `current_app_role`/`is_admin`/`is_editor`/`is_staff`). Note that staging already has `pg_temp` last on `increment_rate_limit`, `current_app_role`, `is_admin`, `is_editor`, and `is_staff`, while `archive_story_version` uses `""` and `rls_auto_enable` uses `pg_catalog`.
  3. Targets production's exact `033` baseline without pulling in the 17 uncommitted feature/publication migrations.

---

## 5. Publisher-Worker Compatibility Assessment

- **Production (`mskyhaunnlwtwvsqcmav`):** `authenticator` is a member of `publisher_worker` (`031`). `fn_claim_due_schedule_entry()` and `fn_publish_story_with_audit(uuid)` (`030`) are `SECURITY DEFINER` owned by `postgres` (`acl = {postgres=X/postgres,publisher_worker=X/postgres}`).
- **Why SEC-003 (`034`) is compatible:**
  - `fn_claim_due_schedule_entry()` and `fn_publish_story_with_audit(uuid)` execute as `postgres` (`SECURITY DEFINER`) and are unaffected by scoping the 57 `{public}` RLS policies `TO authenticated`.
  - Revoking `publisher_worker` `EXECUTE` on `archive_story_version()` does not affect `trg_stories_archive` (triggers execute under the function owner `postgres`).
  - `034` conditionally grants `current_app_role()` and `is_staff()` to `publication_broker` if that role exists (staging compatibility).
- **Disposable `EmbeddedPostgres` proof:** `tests/security/sec-003-rpc-authorization.test.ts` verified that `publisher_worker` claims a due `editorial_schedule` entry, publishes the story via `fn_publish_story_with_audit(uuid)`, writes `publication_gate_log`, and fires `trg_stories_archive` -> `archive_story_version()` into `audit.story_versions`, while `anon` and `authenticated` remain denied on both publisher RPCs.

---

## 6. Integration Options & Recommended Canonical Migration Order

| Approach | Advantages | Risks | Required Changes | Prod / Staging Implications |
| :--- | :--- | :--- | :--- | :--- |
| **1. Merge SEC-003 as `034` first for Production, then shift uncommitted `034`–`051` (Recommended)** | Closes `CONFIRMED EXPOSURE` (`increment_rate_limit`) on prod immediately; zero dependency on `034`–`051`; clean rollback/forward-fix. | Uncommitted `034`–`051` on `feature/ce-live-001-acceptance` must be renumbered (`035`+) when PR'd. | Update `database-enforcement.test.ts` (done in PR #171); when `034`–`051` is later PR'd, shift filenames + drop redundant SEC-003 blocks in `043`/`046`/`048`. | **Prod:** Apply `034` cleanly after `033`. **Staging:** **Do NOT apply PR #171's numeric `034` to staging** — staging already has SEC-003-equivalent ACL/RLS hardening (`20261201*` + `20261205122623`) and already records numeric `034_database_publication_authorization`. Any `pg_temp`-last `search_path` alignment on staging requires a separate timestamped staging migration decision. |
| **2. Land `034`–`051` first, assign SEC-003 later** | Avoids renumbering uncommitted `034`–`051`. | Blocks P1 production fix behind 17 large uncommitted migrations (`evidence_checkpoints`, `publication_broker`, `newsroom`). | Hold PR #171; renumber PR #171 to `052` after `051` merges. | Leaves prod `increment_rate_limit` exposed for `anon`/`authenticated` until full release lands. |
| **3. Fold SEC-003 into `043`/`046`/`048` now** | Single consolidated history. | Forces rewriting/merging uncommitted `034`–`051` before review; mixes P1 security fix with feature/publication changes. | Refactor `043`, `046`, `048`, `050`. | Same delay as Approach 2. |

**Recommended Canonical Order:** **Approach 1** — Approve and apply `034_sec003_rpc_authorization_hardening.sql` on `main` and production first; then integrate the `feature/ce-live-001-acceptance` chain starting at `035+`.

---

## 7. Verification Evidence

- **Local Isolated Worktree (`C:/newsjack-content/tbos-sec-003-review`):**
  - `npx tsx tests/security/sec-003-rpc-authorization.test.ts`: **`PASS`** (**54 passed, 0 failed**, exit 0)
  - `npm run check:type`: **`PASS`** (exit 0)
  - `npm run check:lint`: **`PASS`** (exit 0; 0 errors, 511 warnings)
  - `npm run test:security`: **`PASS`** (`verify-migrations.ts` **34/34** + 5 suites, exit 0)
  - `npm run test:migration`: **`PASS`** (`verify-migrations.ts` **34/34** + `database-enforcement.test.ts` **34 passed, 0 failed**, exit 0)
- **Remote CI on `8b798cc96647d2b7d12ba3e6eccd5dfb606189fa` (PR #171, prior to this doc-reconciliation commit):**
  - `POP-1.0 Production Infrastructure Pipeline` (`47609567311`): `1. Validate & Test (CI)` (**`PASS`**), `2. Verify Staging Deployment Health` (**`SKIPPED`**), `3. Verify Production Edge Health & Canary Gate` (**`SKIPPED`**)
  - `CI Pipeline` (`47609564290`): **`PASS`**; (`47609567341`): **`IN PROGRESS`**
  - `Audit Framework Verification` (`47609567312`, `verify`): **`PASS`**
  - `Security Scans` (`47609567616`): `Gitleaks` (**`PASS`**), `osv-scan` (**`PASS`**), `OSV — scheduled/current dependency inventory` (**`SKIPPED`**)
  - `Vercel` (`C1SdcdXefYGWy8MMhXtJR9qMQ8Bh`) & `Vercel Preview Comments`: **`PASS`**
- **Unrun:** Live staging/production RPC mutation tests (prohibited).
- **Exploratory script note:** An initial exploratory run of out-of-repo scratch script `repro-pgtemp.ts` failed with `MODULE_NOT_FOUND` for `embedded-postgres` (`NODE_PATH` unset) and succeeded (`exit 0`) on rerun with `NODE_PATH` set.

---

## 8. Remaining Production Risks & Human Approval Requirements

1. **Active Production Exposure:** `public.increment_rate_limit(text, integer, integer)` remains callable by `anon` and `authenticated` on `mskyhaunnlwtwvsqcmav` until `034` is authorized and applied.
2. **Human Decisions Required:**
   - Confirm **Approach 1** (merge PR #171 `034_sec003_rpc_authorization_hardening.sql` first, and renumber `feature/ce-live-001-acceptance` `034`–`051` when PR'd).
   - Authorize undrafting/merging PR #171 and applying `034` to `mskyhaunnlwtwvsqcmav` (plus post-apply `supabase/get_advisors` and `npm run test:smoke-prod`).
