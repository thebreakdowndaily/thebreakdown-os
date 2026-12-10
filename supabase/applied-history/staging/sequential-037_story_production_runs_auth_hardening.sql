-- Issue #156 Security Remediation (F-03):
-- Revoke direct authenticated INSERT/UPDATE/DELETE privileges on newsroom autopilot ledger tables
-- and drop permissive authenticated write RLS policies so all mutations must flow through
-- service_role SECURITY DEFINER RPCs.

-- 1. Enforce read-only SELECT for authenticated (subject to existing staff/editor RLS policies);
--    revoke all write/DDL privileges from PUBLIC, anon, and authenticated.
REVOKE ALL ON newsroom.story_production_runs, newsroom.story_production_audit_events FROM PUBLIC, anon, authenticated;
GRANT SELECT ON newsroom.story_production_runs, newsroom.story_production_audit_events TO authenticated;
GRANT ALL ON newsroom.story_production_runs, newsroom.story_production_audit_events TO service_role;

-- 2. Drop permissive authenticated write policies from migration 036.
DROP POLICY IF EXISTS staff_insert_own_runs ON newsroom.story_production_runs;
DROP POLICY IF EXISTS staff_update_own_or_editor_runs ON newsroom.story_production_runs;
DROP POLICY IF EXISTS staff_insert_audit_events ON newsroom.story_production_audit_events;

-- 3. Defense-in-depth: re-assert service_role-only execution on all autopilot RPCs.
REVOKE ALL ON FUNCTION newsroom.fn_autopilot_claim_or_create_run(uuid, text, text, text, text, text, text, integer, integer, integer, integer, timestamptz, timestamptz, text, text, jsonb) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION newsroom.fn_autopilot_claim_or_create_run(uuid, text, text, text, text, text, text, integer, integer, integer, integer, timestamptz, timestamptz, text, text, jsonb) TO service_role;

REVOKE ALL ON FUNCTION newsroom.fn_autopilot_transition_run(uuid, integer, jsonb, text, text, text, text, jsonb, timestamptz, jsonb) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION newsroom.fn_autopilot_transition_run(uuid, integer, jsonb, text, text, text, text, jsonb, timestamptz, jsonb) TO service_role;

REVOKE ALL ON FUNCTION newsroom.fn_autopilot_claim_outbox_effects(uuid, integer, timestamptz) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION newsroom.fn_autopilot_claim_outbox_effects(uuid, integer, timestamptz) TO service_role;

REVOKE ALL ON FUNCTION newsroom.fn_autopilot_complete_outbox_effect(uuid, timestamptz) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION newsroom.fn_autopilot_complete_outbox_effect(uuid, timestamptz) TO service_role;

REVOKE ALL ON FUNCTION newsroom.fn_autopilot_fail_outbox_effect(uuid, text, timestamptz) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION newsroom.fn_autopilot_fail_outbox_effect(uuid, text, timestamptz) TO service_role;

REVOKE ALL ON FUNCTION newsroom.fn_autopilot_claim_pending_outbox_batch(integer, integer, timestamptz) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION newsroom.fn_autopilot_claim_pending_outbox_batch(integer, integer, timestamptz) TO service_role;

REVOKE ALL ON FUNCTION newsroom.fn_autopilot_requeue_outbox_effect(uuid, text, timestamptz) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION newsroom.fn_autopilot_requeue_outbox_effect(uuid, text, timestamptz) TO service_role;

REVOKE ALL ON FUNCTION newsroom.fn_autopilot_record_consumer_receipt(text, text, uuid, timestamptz) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION newsroom.fn_autopilot_record_consumer_receipt(text, text, uuid, timestamptz) TO service_role;
