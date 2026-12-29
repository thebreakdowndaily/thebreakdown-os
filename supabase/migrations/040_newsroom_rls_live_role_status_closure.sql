-- ═══════════════════════════════════════════════════════════════════════════════
-- Migration 040: Newsroom & Research RLS Live Role/Status Closure
--
-- Remediates stale-JWT privilege persistence across `newsroom.*` and internal
-- `public.*` research/editorial tables whose RLS policies previously read
-- `auth.jwt() -> 'app_metadata' ->> 'research_role'` directly on `{public}`:
--   1. Adds `private.has_active_research_role(TEXT[])` (`SECURITY DEFINER`,
--      owned by `postgres`, immutable `search_path = pg_catalog, public, auth, pg_temp`)
--      and `public.has_active_research_role(TEXT[])` (`SECURITY INVOKER`).
--   2. Fails closed immediately when `auth.uid()` is NULL, or when the caller's
--      `public.user_roles` row has a non-active `status` (`revoked`/`suspended`)
--      or has been demoted to `guest`, even if an unexpired JWT still carries
--      legacy `app_metadata.research_role` claims.
--   3. Preserves active canonical `user_roles` mappings and legacy agent tokens
--      only when no `user_roles` row contradicts them and `app_metadata.status`
--      is active.
--   4. Scopes all migrated internal policies explicitly `TO authenticated`.
-- ═══════════════════════════════════════════════════════════════════════════════

CREATE OR REPLACE FUNCTION private.has_active_research_role(p_allowed_roles TEXT[])
RETURNS BOOLEAN
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public, auth, pg_temp
AS $$
DECLARE
    v_role TEXT;
    v_status TEXT;
    v_meta_status TEXT;
    v_jwt_role TEXT;
    v_effective TEXT[] := ARRAY[]::TEXT[];
BEGIN
    IF auth.uid() IS NULL OR p_allowed_roles IS NULL OR cardinality(p_allowed_roles) = 0 THEN
        RETURN FALSE;
    END IF;

    SELECT role, status INTO v_role, v_status
    FROM public.user_roles
    WHERE user_id = auth.uid()
    LIMIT 1;

    IF FOUND THEN
        -- Fail closed immediately when the database row is revoked or suspended,
        -- regardless of unexpired JWT claims.
        IF v_status IS NULL OR v_status <> 'active' THEN
            RETURN FALSE;
        END IF;

        IF v_role IN ('owner', 'managing_editor') THEN
            v_effective := ARRAY[v_role, 'administrator', 'admin', 'editor', 'reviewer', 'researcher'];
        ELSIF v_role = 'editor' THEN
            v_effective := ARRAY['editor', 'reviewer', 'researcher'];
        ELSIF v_role IN ('researcher', 'analyst', 'reporter') THEN
            v_effective := ARRAY[v_role, 'researcher'];
        ELSIF v_role = 'fact_checker' THEN
            v_effective := ARRAY['fact_checker', 'reviewer'];
        ELSE
            -- Active `guest` / unknown role never falls back to stale JWT research_role.
            RETURN FALSE;
        END IF;

        IF v_effective && p_allowed_roles THEN
            RETURN TRUE;
        END IF;

        RETURN FALSE;
    END IF;

    v_meta_status := NULLIF(auth.jwt() -> 'app_metadata' ->> 'status', '');
    IF v_meta_status IS NOT NULL AND v_meta_status <> 'active' THEN
        RETURN FALSE;
    END IF;

    v_jwt_role := NULLIF(auth.jwt() -> 'app_metadata' ->> 'research_role', '');
    RETURN (v_jwt_role IS NOT NULL AND v_jwt_role = ANY(p_allowed_roles));
END;
$$;

CREATE OR REPLACE FUNCTION public.has_active_research_role(p_allowed_roles TEXT[])
RETURNS BOOLEAN
LANGUAGE sql
STABLE
SECURITY INVOKER
SET search_path = pg_catalog, public, auth, pg_temp
AS $$
    SELECT private.has_active_research_role(p_allowed_roles);
$$;

DO $mig040_rls$
DECLARE
    v_tbl TEXT;
    v_suffix TEXT;
    v_pol_prefix RECORD;
    v_all_internal TEXT := 'ARRAY[''researcher'', ''reviewer'', ''editor'', ''administrator'', ''automated_ingestion_agent'']::text[]';
    v_human_internal TEXT := 'ARRAY[''researcher'', ''reviewer'', ''editor'', ''administrator'']::text[]';
BEGIN
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'postgres') THEN
        EXECUTE 'ALTER FUNCTION private.has_active_research_role(TEXT[]) OWNER TO postgres';
        EXECUTE 'ALTER FUNCTION public.has_active_research_role(TEXT[]) OWNER TO postgres';
    END IF;

    REVOKE ALL ON FUNCTION private.has_active_research_role(TEXT[]) FROM PUBLIC, anon;
    GRANT EXECUTE ON FUNCTION private.has_active_research_role(TEXT[]) TO authenticated, service_role;

    REVOKE ALL ON FUNCTION public.has_active_research_role(TEXT[]) FROM PUBLIC, anon;
    GRANT EXECUTE ON FUNCTION public.has_active_research_role(TEXT[]) TO authenticated, service_role;

    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'publication_broker') THEN
        GRANT EXECUTE ON FUNCTION private.has_active_research_role(TEXT[]) TO publication_broker;
        GRANT EXECUTE ON FUNCTION public.has_active_research_role(TEXT[]) TO publication_broker;
    END IF;

    -- 1. newsroom.archived_artifacts
    IF to_regclass('newsroom.archived_artifacts') IS NOT NULL THEN
        DROP POLICY IF EXISTS deny_public_archived_artifacts ON newsroom.archived_artifacts;
        CREATE POLICY deny_public_archived_artifacts ON newsroom.archived_artifacts
            FOR ALL TO authenticated
            USING (public.has_active_research_role(ARRAY['researcher', 'editor', 'admin']::text[]))
            WITH CHECK (public.has_active_research_role(ARRAY['researcher', 'editor', 'admin']::text[]));
    END IF;

    -- 2. newsroom.* internal intake, signal, and audit tables
    FOREACH v_tbl IN ARRAY ARRAY[
        'alerts',
        'claim_evidence',
        'claims',
        'coverage_gaps',
        'editorial_feedback',
        'observations',
        'pipeline_metrics',
        'signals',
        'source_endpoints',
        'source_health_log',
        'source_reputation',
        'sources',
        'story_claims',
        'story_clusters',
        'story_observations',
        'story_velocity',
        'verification_events'
    ]
    LOOP
        CONTINUE WHEN to_regclass(format('newsroom.%I', v_tbl)) IS NULL;

        EXECUTE format('DROP POLICY IF EXISTS %I ON newsroom.%I', 'internal_read_' || v_tbl, v_tbl);
        EXECUTE format(
            'CREATE POLICY %I ON newsroom.%I FOR SELECT TO authenticated USING (public.has_active_research_role(%s))',
            'internal_read_' || v_tbl, v_tbl, v_all_internal
        );

        EXECUTE format('DROP POLICY IF EXISTS %I ON newsroom.%I', 'internal_insert_' || v_tbl, v_tbl);
        EXECUTE format(
            'CREATE POLICY %I ON newsroom.%I FOR INSERT TO authenticated WITH CHECK (public.has_active_research_role(%s))',
            'internal_insert_' || v_tbl, v_tbl, v_all_internal
        );

        EXECUTE format('DROP POLICY IF EXISTS %I ON newsroom.%I', 'internal_update_' || v_tbl, v_tbl);
        EXECUTE format(
            'CREATE POLICY %I ON newsroom.%I FOR UPDATE TO authenticated USING (public.has_active_research_role(%s)) WITH CHECK (public.has_active_research_role(%s))',
            'internal_update_' || v_tbl, v_tbl, v_all_internal, v_all_internal
        );
    END LOOP;

    -- 3. public.* standard internal_read/insert/update tables
    FOR v_pol_prefix IN
        SELECT * FROM (VALUES
            ('gov_audits', 'gov_audits', v_all_internal),
            ('gov_budgets', 'gov_budgets', v_all_internal),
            ('gov_contractors', 'gov_contractors', v_all_internal),
            ('gov_ministries', 'gov_ministries', v_all_internal),
            ('gov_projects', 'gov_projects', v_all_internal),
            ('gov_schemes', 'gov_schemes', v_all_internal),
            ('research_collectors', 'collectors', v_all_internal),
            ('research_constituencies', 'constituencies', v_all_internal),
            ('research_diff_alerts', 'diff_alerts', v_all_internal),
            ('research_evidence_items', 'evidence_items', v_all_internal),
            ('research_ingestion_queue', 'ingestion_queue', v_all_internal),
            ('research_persons', 'persons', v_all_internal),
            ('research_political_parties', 'political_parties', v_all_internal),
            ('research_projects', 'projects', v_all_internal),
            ('research_sources', 'sources', v_all_internal),
            ('research_claim_subject_relationships', 'claim_subject_relationships', v_all_internal),
            ('editorial_schedule', 'editorial_schedule', v_human_internal)
        ) AS t(tbl, sfx, role_arr)
    LOOP
        CONTINUE WHEN to_regclass(format('public.%I', v_pol_prefix.tbl)) IS NULL;

        EXECUTE format('DROP POLICY IF EXISTS %I ON public.%I', 'internal_read_' || v_pol_prefix.sfx, v_pol_prefix.tbl);
        EXECUTE format(
            'CREATE POLICY %I ON public.%I FOR SELECT TO authenticated USING (public.has_active_research_role(%s))',
            'internal_read_' || v_pol_prefix.sfx, v_pol_prefix.tbl, v_pol_prefix.role_arr
        );

        EXECUTE format('DROP POLICY IF EXISTS %I ON public.%I', 'internal_insert_' || v_pol_prefix.sfx, v_pol_prefix.tbl);
        EXECUTE format(
            'CREATE POLICY %I ON public.%I FOR INSERT TO authenticated WITH CHECK (public.has_active_research_role(%s))',
            'internal_insert_' || v_pol_prefix.sfx, v_pol_prefix.tbl, v_pol_prefix.role_arr
        );

        EXECUTE format('DROP POLICY IF EXISTS %I ON public.%I', 'internal_update_' || v_pol_prefix.sfx, v_pol_prefix.tbl);
        EXECUTE format(
            'CREATE POLICY %I ON public.%I FOR UPDATE TO authenticated USING (public.has_active_research_role(%s)) WITH CHECK (public.has_active_research_role(%s))',
            'internal_update_' || v_pol_prefix.sfx, v_pol_prefix.tbl, v_pol_prefix.role_arr, v_pol_prefix.role_arr
        );
    END LOOP;

    -- 4. public.corrections & public.reader_corrections
    IF to_regclass('public.corrections') IS NOT NULL THEN
        DROP POLICY IF EXISTS internal_insert_corrections ON public.corrections;
        CREATE POLICY internal_insert_corrections ON public.corrections
            FOR INSERT TO authenticated
            WITH CHECK (public.has_active_research_role(ARRAY['researcher', 'reviewer', 'editor', 'administrator', 'automated_ingestion_agent']::text[]));

        DROP POLICY IF EXISTS internal_update_corrections ON public.corrections;
        CREATE POLICY internal_update_corrections ON public.corrections
            FOR UPDATE TO authenticated
            USING (public.has_active_research_role(ARRAY['researcher', 'reviewer', 'editor', 'administrator', 'automated_ingestion_agent']::text[]))
            WITH CHECK (public.has_active_research_role(ARRAY['researcher', 'reviewer', 'editor', 'administrator', 'automated_ingestion_agent']::text[]));
    END IF;

    IF to_regclass('public.reader_corrections') IS NOT NULL THEN
        DROP POLICY IF EXISTS internal_read_reader_corrections ON public.reader_corrections;
        CREATE POLICY internal_read_reader_corrections ON public.reader_corrections
            FOR SELECT TO authenticated
            USING (public.has_active_research_role(ARRAY['researcher', 'reviewer', 'editor', 'administrator', 'automated_ingestion_agent']::text[]));

        DROP POLICY IF EXISTS internal_update_reader_corrections ON public.reader_corrections;
        CREATE POLICY internal_update_reader_corrections ON public.reader_corrections
            FOR UPDATE TO authenticated
            USING (public.has_active_research_role(ARRAY['researcher', 'reviewer', 'editor', 'administrator', 'automated_ingestion_agent']::text[]))
            WITH CHECK (public.has_active_research_role(ARRAY['researcher', 'reviewer', 'editor', 'administrator', 'automated_ingestion_agent']::text[]));
    END IF;

    -- 5. public.publication_gate_log
    IF to_regclass('public.publication_gate_log') IS NOT NULL THEN
        DROP POLICY IF EXISTS internal_read_gate_log ON public.publication_gate_log;
        CREATE POLICY internal_read_gate_log ON public.publication_gate_log
            FOR SELECT TO authenticated
            USING (public.has_active_research_role(ARRAY['researcher', 'reviewer', 'editor', 'administrator']::text[]));

        DROP POLICY IF EXISTS internal_insert_gate_log ON public.publication_gate_log;
        CREATE POLICY internal_insert_gate_log ON public.publication_gate_log
            FOR INSERT TO authenticated
            WITH CHECK (public.has_active_research_role(ARRAY['researcher', 'reviewer', 'editor', 'administrator', 'automated_ingestion_agent']::text[]));
    END IF;

    -- 6. Custom role-specific public.research_* tables
    IF to_regclass('public.research_claim_evidence_relationships') IS NOT NULL THEN
        DROP POLICY IF EXISTS internal_read_cer ON public.research_claim_evidence_relationships;
        CREATE POLICY internal_read_cer ON public.research_claim_evidence_relationships
            FOR SELECT TO authenticated
            USING (public.has_active_research_role(ARRAY['researcher', 'reviewer', 'editor', 'administrator', 'automated_ingestion_agent']::text[]));

        DROP POLICY IF EXISTS agent_insert_cer ON public.research_claim_evidence_relationships;
        CREATE POLICY agent_insert_cer ON public.research_claim_evidence_relationships
            FOR INSERT TO authenticated
            WITH CHECK (public.has_active_research_role(ARRAY['automated_ingestion_agent']::text[]));
    END IF;

    IF to_regclass('public.research_claims') IS NOT NULL THEN
        DROP POLICY IF EXISTS internal_read_claims ON public.research_claims;
        CREATE POLICY internal_read_claims ON public.research_claims
            FOR SELECT TO authenticated
            USING (public.has_active_research_role(ARRAY['researcher', 'reviewer', 'editor', 'administrator', 'automated_ingestion_agent']::text[]));

        DROP POLICY IF EXISTS agent_insert_claims ON public.research_claims;
        CREATE POLICY agent_insert_claims ON public.research_claims
            FOR INSERT TO authenticated
            WITH CHECK (public.has_active_research_role(ARRAY['automated_ingestion_agent']::text[]) AND publication_status = 'DRAFT'::publication_status_type AND human_review_status = 'UNREVIEWED'::human_review_status_type);

        DROP POLICY IF EXISTS researcher_insert_claims ON public.research_claims;
        CREATE POLICY researcher_insert_claims ON public.research_claims
            FOR INSERT TO authenticated
            WITH CHECK (public.has_active_research_role(ARRAY['researcher']::text[]) AND publication_status = 'DRAFT'::publication_status_type);

        DROP POLICY IF EXISTS researcher_update_claims ON public.research_claims;
        CREATE POLICY researcher_update_claims ON public.research_claims
            FOR UPDATE TO authenticated
            USING (public.has_active_research_role(ARRAY['researcher']::text[]) AND publication_status = 'DRAFT'::publication_status_type)
            WITH CHECK (public.has_active_research_role(ARRAY['researcher']::text[]) AND publication_status = 'DRAFT'::publication_status_type AND human_review_status = 'UNREVIEWED'::human_review_status_type);

        DROP POLICY IF EXISTS reviewer_update_claims ON public.research_claims;
        CREATE POLICY reviewer_update_claims ON public.research_claims
            FOR UPDATE TO authenticated
            USING (public.has_active_research_role(ARRAY['reviewer']::text[]))
            WITH CHECK (public.has_active_research_role(ARRAY['reviewer']::text[]) AND publication_status <> 'PUBLISHED'::publication_status_type);

        DROP POLICY IF EXISTS editor_publish_claims ON public.research_claims;
        CREATE POLICY editor_publish_claims ON public.research_claims
            FOR UPDATE TO authenticated
            USING (public.has_active_research_role(ARRAY['editor']::text[]));

        DROP POLICY IF EXISTS admin_update_claims ON public.research_claims;
        CREATE POLICY admin_update_claims ON public.research_claims
            FOR UPDATE TO authenticated
            USING (public.has_active_research_role(ARRAY['administrator']::text[]));
    END IF;

    IF to_regclass('public.research_gaps') IS NOT NULL THEN
        DROP POLICY IF EXISTS internal_read_gaps ON public.research_gaps;
        CREATE POLICY internal_read_gaps ON public.research_gaps
            FOR SELECT TO authenticated
            USING (public.has_active_research_role(ARRAY['researcher', 'reviewer', 'editor', 'administrator', 'automated_ingestion_agent']::text[]));

        DROP POLICY IF EXISTS agent_insert_gaps ON public.research_gaps;
        CREATE POLICY agent_insert_gaps ON public.research_gaps
            FOR INSERT TO authenticated
            WITH CHECK (public.has_active_research_role(ARRAY['automated_ingestion_agent']::text[]) AND publication_status = 'DRAFT'::publication_status_type AND human_review_status = 'UNREVIEWED'::human_review_status_type);

        DROP POLICY IF EXISTS researcher_insert_gaps ON public.research_gaps;
        CREATE POLICY researcher_insert_gaps ON public.research_gaps
            FOR INSERT TO authenticated
            WITH CHECK (public.has_active_research_role(ARRAY['researcher']::text[]) AND publication_status = 'DRAFT'::publication_status_type);

        DROP POLICY IF EXISTS researcher_update_gaps ON public.research_gaps;
        CREATE POLICY researcher_update_gaps ON public.research_gaps
            FOR UPDATE TO authenticated
            USING (public.has_active_research_role(ARRAY['researcher']::text[]) AND publication_status = 'DRAFT'::publication_status_type)
            WITH CHECK (public.has_active_research_role(ARRAY['researcher']::text[]) AND publication_status = 'DRAFT'::publication_status_type AND human_review_status = 'UNREVIEWED'::human_review_status_type);

        DROP POLICY IF EXISTS reviewer_update_gaps ON public.research_gaps;
        CREATE POLICY reviewer_update_gaps ON public.research_gaps
            FOR UPDATE TO authenticated
            USING (public.has_active_research_role(ARRAY['reviewer']::text[]))
            WITH CHECK (public.has_active_research_role(ARRAY['reviewer']::text[]) AND publication_status <> 'PUBLISHED'::publication_status_type);

        DROP POLICY IF EXISTS editor_publish_gaps ON public.research_gaps;
        CREATE POLICY editor_publish_gaps ON public.research_gaps
            FOR UPDATE TO authenticated
            USING (public.has_active_research_role(ARRAY['editor']::text[]));

        DROP POLICY IF EXISTS admin_update_gaps ON public.research_gaps;
        CREATE POLICY admin_update_gaps ON public.research_gaps
            FOR UPDATE TO authenticated
            USING (public.has_active_research_role(ARRAY['administrator']::text[]));
    END IF;

    IF to_regclass('public.research_corrections') IS NOT NULL THEN
        DROP POLICY IF EXISTS internal_read_research_corrections ON public.research_corrections;
        CREATE POLICY internal_read_research_corrections ON public.research_corrections
            FOR SELECT TO authenticated
            USING (public.has_active_research_role(ARRAY['researcher', 'reviewer', 'editor', 'administrator', 'automated_ingestion_agent']::text[]));

        DROP POLICY IF EXISTS editorial_insert_research_corrections ON public.research_corrections;
        CREATE POLICY editorial_insert_research_corrections ON public.research_corrections
            FOR INSERT TO authenticated
            WITH CHECK (public.has_active_research_role(ARRAY['editor', 'administrator']::text[]));

        DROP POLICY IF EXISTS editorial_update_research_corrections ON public.research_corrections;
        CREATE POLICY editorial_update_research_corrections ON public.research_corrections
            FOR UPDATE TO authenticated
            USING (public.has_active_research_role(ARRAY['editor', 'administrator']::text[]))
            WITH CHECK (public.has_active_research_role(ARRAY['editor', 'administrator']::text[]));
    END IF;

    IF to_regclass('public.research_financial_records') IS NOT NULL THEN
        DROP POLICY IF EXISTS internal_read_finance ON public.research_financial_records;
        CREATE POLICY internal_read_finance ON public.research_financial_records
            FOR SELECT TO authenticated
            USING (public.has_active_research_role(ARRAY['researcher', 'reviewer', 'editor', 'administrator', 'automated_ingestion_agent']::text[]));

        DROP POLICY IF EXISTS agent_insert_finance ON public.research_financial_records;
        CREATE POLICY agent_insert_finance ON public.research_financial_records
            FOR INSERT TO authenticated
            WITH CHECK (public.has_active_research_role(ARRAY['automated_ingestion_agent']::text[]));

        DROP POLICY IF EXISTS researcher_insert_finance ON public.research_financial_records;
        CREATE POLICY researcher_insert_finance ON public.research_financial_records
            FOR INSERT TO authenticated
            WITH CHECK (public.has_active_research_role(ARRAY['researcher']::text[]));
    END IF;

    IF to_regclass('public.research_search_protocols') IS NOT NULL THEN
        DROP POLICY IF EXISTS internal_read_protocols ON public.research_search_protocols;
        CREATE POLICY internal_read_protocols ON public.research_search_protocols
            FOR SELECT TO authenticated
            USING (public.has_active_research_role(ARRAY['researcher', 'reviewer', 'editor', 'administrator', 'automated_ingestion_agent']::text[]));

        DROP POLICY IF EXISTS agent_insert_protocols ON public.research_search_protocols;
        CREATE POLICY agent_insert_protocols ON public.research_search_protocols
            FOR INSERT TO authenticated
            WITH CHECK (public.has_active_research_role(ARRAY['automated_ingestion_agent']::text[]));

        DROP POLICY IF EXISTS researcher_insert_protocols ON public.research_search_protocols;
        CREATE POLICY researcher_insert_protocols ON public.research_search_protocols
            FOR INSERT TO authenticated
            WITH CHECK (public.has_active_research_role(ARRAY['researcher']::text[]));
    END IF;

    IF to_regclass('public.research_party_affiliation_history') IS NOT NULL THEN
        DROP POLICY IF EXISTS internal_read_history ON public.research_party_affiliation_history;
        CREATE POLICY internal_read_history ON public.research_party_affiliation_history
            FOR SELECT TO authenticated
            USING (public.has_active_research_role(ARRAY['researcher', 'reviewer', 'editor', 'administrator', 'automated_ingestion_agent']::text[]));

        DROP POLICY IF EXISTS editor_close_history ON public.research_party_affiliation_history;
        CREATE POLICY editor_close_history ON public.research_party_affiliation_history
            FOR UPDATE TO authenticated
            USING (public.has_active_research_role(ARRAY['editor']::text[]));
    END IF;

    -- 7. public.workspace_* tables
    IF to_regclass('public.workspace_cases') IS NOT NULL THEN
        DROP POLICY IF EXISTS internal_all_cases ON public.workspace_cases;
        CREATE POLICY internal_all_cases ON public.workspace_cases
            FOR ALL TO authenticated
            USING (public.has_active_research_role(ARRAY['researcher', 'reviewer', 'editor', 'administrator', 'automated_ingestion_agent']::text[]))
            WITH CHECK (public.has_active_research_role(ARRAY['researcher', 'reviewer', 'editor', 'administrator', 'automated_ingestion_agent']::text[]));
    END IF;

    FOR v_pol_prefix IN
        SELECT * FROM (VALUES
            ('workspace_evidence', 'internal_cases_evidence'),
            ('workspace_exports', 'internal_cases_exports'),
            ('workspace_notes', 'internal_cases_notes'),
            ('workspace_tasks', 'internal_cases_tasks'),
            ('workspace_timeline_events', 'internal_cases_timeline_events')
        ) AS w(tbl, pol)
    LOOP
        CONTINUE WHEN to_regclass(format('public.%I', v_pol_prefix.tbl)) IS NULL;

        EXECUTE format('DROP POLICY IF EXISTS %I ON public.%I', v_pol_prefix.pol, v_pol_prefix.tbl);
        EXECUTE format(
            'CREATE POLICY %I ON public.%I FOR ALL TO authenticated USING (EXISTS (SELECT 1 FROM public.workspace_cases c WHERE c.id = %I.case_id AND public.has_active_research_role(%s))) WITH CHECK (EXISTS (SELECT 1 FROM public.workspace_cases c WHERE c.id = %I.case_id AND public.has_active_research_role(%s)))',
            v_pol_prefix.pol, v_pol_prefix.tbl, v_pol_prefix.tbl, v_all_internal, v_pol_prefix.tbl, v_all_internal
        );
    END LOOP;
END
$mig040_rls$;

NOTIFY pgrst, 'reload schema';
