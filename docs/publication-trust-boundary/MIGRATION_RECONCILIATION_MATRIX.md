# Migration Reconciliation Matrix

| Migration / Path | Production (`mskyhaunnlwtwvsqcmav`) | Staging (`lvfovvidtowadmnggzzf`) | Repository Action |
|---|---|---|---|
| `001`–`035` | Applied (`034`/`035` SHA-256 verified) | Partially stubbed + hotfixes | Preserved untouched |
| `036_story_production_runs.sql` | Missing | Applied | Reconciled by `20261216161710` (unchanged) |
| `037_gsr_authenticated_reviewer_ledger.sql` | Missing | Collides with `037_story_production_runs_auth_hardening` | Reconciled by `20261216161804` (unchanged) |
| Staging `038` / `039` | Absent (NOT replayed verbatim) | Applied (`039` = `20261204191311`) | Preserved on Staging; canonicalized forward-only in `20261220160000` |
| `20261216161710`–`20261218210000` | Pending (PR #194) | Pending (PR #194) | Preserved untouched |
| **`20261220160000_canonical_publication_trust_boundary.sql`** | **New forward migration** — adds roles, tables, Ed25519 verifier, executor, triggers, neutralizes bypass RPCs | **New forward migration** — idempotent coexistence with `039`, adds GSR COI check, neutralizes PR #194 & legacy bypass RPCs | Added, static-audited (44/44), tested on both paths (50/50) |

**Promotion sequence (NOT yet executed — requires explicit authorization):**
1. Apply `20261216161710`–`20261220160000` to **Staging** first, verify E2E with provisioned `publisher_worker` login.
2. Only after Staging sign-off, apply the same sequence to **Production**.
3. Keep `DRY_RUN=true` until dedicated worker credentials and EIC public keys are provisioned out-of-band.
