# Staging-applied Supabase SQL evidence archive

**Capture date:** 2026-12-10  
**Source project:** staging Supabase project `lvfovvidtowadmnggzzf`  
**Branch:** `archive/staging-applied-sql-20261210`  
**Archive location:** `supabase/applied-history/staging/`

## Critical safety notice

This directory is an **evidence archive of SQL statement text recovered from the staging project's `supabase_migrations.schema_migrations` ledger**. It is not a canonical migration chain, not a fresh-install baseline, and not approved for replay against staging, production, or another Supabase project.

Do not move these files into `supabase/migrations/`, renumber them, or execute them in bulk. Staging's history diverges from the repository's current canonical migration history, including conflicting 034/035 meanings and timestamped migration identifiers. Any future promotion requires a separately reviewed, object-level schema and privilege reconciliation plan.

The root `migrations/` directory serves the D1/SQLite migration path; it is not interchangeable with PostgreSQL `supabase/migrations/`.

## Provenance and checksum method

For each archived record below:
- SQL text was read from the exact `statements[1]` value stored in staging's migration ledger.
- `SQL SHA-256` is the SHA-256 hex digest of `array_to_string(statements, E'\\n')`, calculated in the staging database.
- `Archived file bytes` is the character count reported for the recovered SQL statement text. The Git blob SHA identifies the archived file in this Git repository.
- Original `version` and `name` are retained in the filenames and table.

The archived SQL does not prove that the same SQL was the original operator's source file or that it is suitable to replay.

## Exact SQL records archived on this branch

| Original version | Original ledger name | Archived file | SQL chars | SQL SHA-256 |
|---|---|---|---:|---|
| `20261030132235` | `032_hero_image_accessibility` | `20261030132235_032_hero_image_accessibility.sql` | 172 | `e217262356906f6b73065044952e0d8962aaf60e485f2c10a59517a422ea4bf5` |
| `20261030132243` | `033_gold_standard_review_integrity` | `20261030132243_033_gold_standard_review_integrity.sql` | 422 | `4f5d2a27d9e2021a67e075895b4349bf282f06e9b2bf601da9ce68b4c1a7493c` |
| `037` | `037_story_production_runs_auth_hardening` | `sequential-037_story_production_runs_auth_hardening.sql` | 3,400 | `1c771fa56b590f0e9e4b1abfdfa6a4d7ff03f098eafe16aa7d6364cdf189f32f` |
| `038` | `038_autopilot_outbox_fencing` | `sequential-038_autopilot_outbox_fencing.sql` | 9,862 | `e90bc1f254cef8c962b8ae4e6739fe9f17c1e5172fd14ea9612fda549fdca4db` |
| `20261030161706` | `037_asymmetric_editorial_signing` | `20261030161706_037_asymmetric_editorial_signing.sql` | 10,742 | `d5f8cb3596360168569595633e724b7a4a3c3736ccd96b9854ed1c89bb2ba0cf` |
| `20261030162103` | `037_add_signer_rpc` | `20261030162103_037_add_signer_rpc.sql` | 1,609 | `edbc6b7d35cf0b0c5357cbf38e9b545efec87fa5d85eee4737ebc9fbc58f3da3` |
| `20261030162511` | `037_update_publish_rpc` | `20261030162511_037_update_publish_rpc.sql` | 6,103 | `503500d5ed0e6b952812e2d7ff9ac5b54f157722ff5cf370c31d07e726652147` |
| `20261030162714` | `037_update_trigger` | `20261030162714_037_update_trigger.sql` | 5,826 | `ce72e4c7ecbe5b6abc936be5acbcebb9a00b1784f388ca02e4ade4c12c5b8e10` |
| `20261030163110` | `037_public_signer_rpc` | `20261030163110_037_public_signer_rpc.sql` | 1,528 | `691cc18570c077654be40cc8fd0bc3f5141c0774c0e5139fb7295eb4106ed6fd` |
| `034` | `034_database_publication_authorization` | `sequential-034_database_publication_authorization.marker.sql` | 59 | `cce2249944a573085e93d70d19c399baa5164c7b190fd00f5da8ad6411fe0f3d` |
| `035` | `035_publication_assurance_hardening` | `sequential-035_publication_assurance_hardening.marker.sql` | 64 | `63ad8444dc4cfa585aaffc1a9cfd5a83fc948ee4e258bc9a0a4c575a3b883772` |
| `20261201053054` | `restrict_delete_story_cascading_execute` | `20261201053054_restrict_delete_story_cascading_execute.sql` | 176 | `e56f71fbbfb453fc01fd100b008dbc9faae92543389571fa3c0271fc8cd8a8b7` |
| `20261201090628` | `restrict_published_story_snapshots_public_read` | `20261201090628_restrict_published_story_snapshots_public_read.sql` | 152 | `0e84a0405b45c637cfabaa34de34a5e297226683f721b96e9d01cd0c5d1fe937` |
| `20261201130320` | `harden_api_role_object_privileges` | `20261201130320_harden_api_role_object_privileges.sql` | 1,100 | `c05f6fa67dea8061e86d7a7f8687e6a0fa77dbcc0aba0f34930e12d45929839c` |
| `20261201133457` | `restrict_role_helper_rpcs_to_authenticated` | `20261201133457_restrict_role_helper_rpcs_to_authenticated.sql` | 1,011 | `2395a6daf8a5869e1b15567da9b2961c9007487a9c4dd4ce3823d23298200875` |
| `20261201133605` | `make_role_predicate_wrappers_security_invoker` | `20261201133605_make_role_predicate_wrappers_security_invoker.sql` | 381 | `4a2a3e6f36741dd3fa54b11d9fa8e5661e0f6cf7b2c0fc968b39598d25d6dfff` |
| `20261204164830` | `038_authoritative_claim_audit_ledger` | `20261204164830_038_authoritative_claim_audit_ledger.sql` | 39,529 | `6c50fa4566a77aef508025f38bd35bbe15eaf50615a564a2df4cb7f885da584f` |
| `20261204165442` | `038_reconcile_035_publication_prerequisites` | `20261204165442_038_reconcile_035_publication_prerequisites.sql` | 4,079 | `26d4b0c028f54b11c838c27f9a7f2a03bcba839061885a3c21ad853c80f19469` |
| `20261204172808` | `038_reconcile_039_role_ownership` | `20261204172808_038_reconcile_039_role_ownership.sql` | 1,356 | `b9165add629eaa138aa5352c96b14790eb314d56daefe2d54645451f4b61ee15` |
| `20261204191311` | `039_reconstruct_publication_trust_boundary` | `20261204191311_039_reconstruct_publication_trust_boundary.sql` | 96,918 | `b9a01f06574a4bbef46ba26582c39df96cff65b296b9ab79c827d1a50159665a` |
| `20261205122623` | `034_harden_security_definer_and_trigger_search_paths` | `20261205122623_034_harden_security_definer_and_trigger_search_paths.sql` | 2,029 | `b07b4ff23eee51bc7da285fa3a94d1e070702a8c8943d3ed3361781101f32af4` |

## Records with incomplete staging-ledger SQL

| Original staging version | Original staging ledger name | Staging-ledger content | Source/reconciliation status |
|---|---|---|---|
| `030` | `030_publisher_worker_rpc` | one empty statement (0 chars) | Checked-in `supabase/migrations/030_publisher_worker_rpc.sql` exists. Production's version-030 ledger has seven non-empty SQL statement fragments; after removing statement-boundary semicolons and whitespace, they match the checked-in file content. Staging's own applied SQL cannot be independently matched because its ledger row is empty. |
| `031` | `031_publisher_worker_authenticator_grant` | one empty statement (0 chars) | Checked-in `supabase/migrations/031_publisher_worker_authenticator_grant.sql` exists. Production's version-031 ledger contains `GRANT publisher_worker TO authenticator` (with statement terminator stored separately). Production has `authenticator` as a `publisher_worker` member. Staging does not: its current member is `staging_executor_user`, not `authenticator`. This demonstrates a staging/production lineage difference or subsequent staging override; it does not prove what staging originally executed. |
| `034` | `034_database_publication_authorization` | 59-char marker/comment only | The original staging DDL is unavailable from this row. |
| `035` | `035_publication_assurance_hardening` | 64-char marker/comment only | The original staging DDL is unavailable from this row. |

The sequential 034/035 marker files above preserve those marker statements only. They do not reconstruct or claim to be the missing original DDL. Main's `034_sec003_rpc_authorization_hardening.sql` and `035_sec004_sec006_search_path_and_identity_rls.sql` are separate production/mainline changes and must not be assumed to be staging's original 034/035 DDL.

## Existing source/archive matches and duplication controls

- Sequential `036_story_production_runs` is already checked in as `supabase/migrations/036_story_production_runs.sql`; its 22,424-character SQL text matches the staging ledger text exactly. It is not duplicated here.
- The December 1 direct-applied hotfix series `20261201101827` through `20261201122416` is separately recorded in draft PR #160 under `supabase/applied-hotfixes/`. That folder is explicitly an applied-hotfix archive and must not be replayed. This evidence folder does not duplicate those nine records.
- Main's `034_sec003_rpc_authorization_hardening.sql` (PR #171) and `035_sec004_sec006_search_path_and_identity_rls.sql` (PR #173) are different changes from staging's sequential 034/035 marker rows. Do not equate these by number or apply based only on version.
- The 20261205122623 timestamped record also has a name beginning `034_`; its original version is the timestamp `20261205122623`, not sequential version 034.

## Environment-specific and non-replayable content

- The 20261204164830 claim-audit ledger SQL contains a seeded EIC authority row with a fixed UUID and `hello@thebreakdown.in`. Treat that row as staging-specific data; it must be reviewed and parameterized before any other environment is considered.
- The 20261204191311 trust-boundary SQL creates or alters environment-specific database roles, including LOGIN roles whose credentials are handled out-of-band. Role ownership, membership, grants, and login credentials must be reviewed per environment.
- A source scan found no PEM private-key block or obvious literal `password`, `private_key`, `secret_key`, `key_secret`, service-role key, or provider API token assignment in the recovered SQL. This is a pattern scan, not a guarantee that every form of sensitive material has been excluded.

## Current recovery conclusion

- 21 SQL evidence files are preserved on this branch.
- Original migration history is still incomplete because 030/031 statements are empty and sequential 034/035 DDL is absent.
- Exact SQL recovery is not the same as replay authorization.
- The branch is a provenance archive only. Keep issue #182 open until the missing history, source PR/commit provenance, and full schema/privilege reconciliation are independently resolved.
- No production or staging schema/data was changed by this archival work.
