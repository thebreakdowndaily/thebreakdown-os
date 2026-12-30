-- ═══════════════════════════════════════════════════════════════════════════════
-- Migration 039: GEO Assessments & Radar Telemetry Least-Privilege RLS Closure
--
-- Remediates overly broad authenticated `USING (true)` / `WITH CHECK (true)`
-- policies introduced in Migrations 020 and 023 so signed-in non-staff (`guest`)
-- accounts cannot read, insert, update, or delete internal GEO assessments or
-- Radar operational telemetry/locks.
-- ═══════════════════════════════════════════════════════════════════════════════

DO $mig039_rls$
DECLARE
    v_tbl TEXT;
BEGIN
    IF to_regclass('public.geo_evidence_assessments') IS NOT NULL THEN
        DROP POLICY IF EXISTS staff_read_geo_evidence_assessments ON public.geo_evidence_assessments;
        CREATE POLICY staff_read_geo_evidence_assessments ON public.geo_evidence_assessments
            FOR SELECT TO authenticated
            USING (public.is_staff());

        DROP POLICY IF EXISTS staff_insert_geo_evidence_assessments ON public.geo_evidence_assessments;
        CREATE POLICY staff_insert_geo_evidence_assessments ON public.geo_evidence_assessments
            FOR INSERT TO authenticated
            WITH CHECK (public.is_staff());

        DROP POLICY IF EXISTS editor_update_geo_evidence_assessments ON public.geo_evidence_assessments;
        CREATE POLICY editor_update_geo_evidence_assessments ON public.geo_evidence_assessments
            FOR UPDATE TO authenticated
            USING (public.is_editor())
            WITH CHECK (public.is_editor());
    END IF;

    FOREACH v_tbl IN ARRAY ARRAY[
        'radar_source_health',
        'radar_content_fingerprints',
        'radar_latency_records',
        'radar_pipeline_runs',
        'radar_poll_locks'
    ]
    LOOP
        CONTINUE WHEN to_regclass(format('public.%I', v_tbl)) IS NULL;

        EXECUTE format('DROP POLICY IF EXISTS %I ON public.%I', 'Allow authenticated read ' || v_tbl, v_tbl);
        EXECUTE format('DROP POLICY IF EXISTS %I ON public.%I', 'Allow authenticated all ' || v_tbl, v_tbl);
        EXECUTE format('DROP POLICY IF EXISTS %I ON public.%I', 'staff_manage_' || v_tbl, v_tbl);
        EXECUTE format(
            'CREATE POLICY %I ON public.%I FOR ALL TO authenticated USING (public.is_staff()) WITH CHECK (public.is_staff())',
            'staff_manage_' || v_tbl,
            v_tbl
        );
    END LOOP;
END
$mig039_rls$;

NOTIFY pgrst, 'reload schema';
