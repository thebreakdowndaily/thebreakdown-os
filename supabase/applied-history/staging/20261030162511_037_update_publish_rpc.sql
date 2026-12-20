CREATE OR REPLACE FUNCTION public.fn_publish_story_with_audit(
    p_story_id UUID
)
RETURNS VOID
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
    v_existing_status public.story_status;
    v_legacy_id TEXT;
    v_fingerprint TEXT;
    v_approval RECORD;
    v_key RECORD;
    v_publication_id TEXT;
BEGIN
    -- 1. Check existing story status for Idempotency
    SELECT status, legacy_id, content_fingerprint 
    INTO v_existing_status, v_legacy_id, v_fingerprint
    FROM public.stories
    WHERE id = p_story_id;

    IF NOT FOUND THEN
        RAISE EXCEPTION 'Story % does not exist.', p_story_id
            USING ERRCODE = 'P0002';
    END IF;

    -- If already published, return safely (Idempotent execution)
    IF v_existing_status = 'published'::public.story_status THEN
        RETURN;
    END IF;

    -- 2. For non-legacy stories, locate and verify valid unspent human approval record
    IF v_legacy_id IS NULL THEN
        SELECT * INTO v_approval
        FROM newsroom.editorial_approvals
        WHERE story_id = p_story_id
          AND is_valid = true
          AND is_revoked = false
          AND used_at IS NULL
        ORDER BY signed_at DESC
        LIMIT 1
        FOR UPDATE;

        IF v_approval.id IS NULL THEN
            RAISE EXCEPTION 'Database Invariant Violation: Story % cannot be published without a valid, unspent human editorial approval record.', p_story_id
                USING ERRCODE = '23514';
        END IF;

        -- Expiration check
        IF v_approval.expires_at <= pg_catalog.now() THEN
            RAISE EXCEPTION 'Database Invariant Violation: Editorial approval record % for story % expired at %. Publication rejected.',
                v_approval.id, p_story_id, v_approval.expires_at
                USING ERRCODE = '23514';
        END IF;

        -- Fingerprint must NOT be null or empty
        IF v_fingerprint IS NULL OR pg_catalog.length(pg_catalog.btrim(v_fingerprint)) = 0 THEN
            RAISE EXCEPTION 'Database Invariant Violation: Story % cannot be published without a valid content fingerprint.', p_story_id
                USING ERRCODE = '23514';
        END IF;

        -- Content hash check
        IF v_approval.content_hash <> v_fingerprint THEN
            RAISE EXCEPTION 'Database Invariant Violation: Story content fingerprint % does not match approved hash %.',
                v_fingerprint, v_approval.content_hash
                USING ERRCODE = '23514';
        END IF;

        -- Manifest SHA check
        IF v_approval.manifest_sha256 IS NULL OR pg_catalog.length(pg_catalog.btrim(v_approval.manifest_sha256)) = 0 THEN
            RAISE EXCEPTION 'Database Invariant Violation: Approval record lacks valid manifest_sha256.'
                USING ERRCODE = '23514';
        END IF;

        -- Signing Key Verification (Asymmetric Trust Boundary)
        IF v_approval.key_id IS NOT NULL THEN
            SELECT * INTO v_key FROM newsroom.signing_keys WHERE key_id = v_approval.key_id;
            IF NOT FOUND THEN
                RAISE EXCEPTION 'Database Invariant Violation: Signing key % not found in newsroom.signing_keys.', v_approval.key_id
                    USING ERRCODE = '23514';
            END IF;

            IF v_key.is_active = false OR v_key.revoked_at IS NOT NULL THEN
                RAISE EXCEPTION 'Database Invariant Violation: Signing key % has been revoked or deactivated.', v_approval.key_id
                    USING ERRCODE = '23514';
            END IF;

            IF v_key.expires_at IS NOT NULL AND v_key.expires_at <= pg_catalog.now() THEN
                RAISE EXCEPTION 'Database Invariant Violation: Signing key % has expired.', v_approval.key_id
                    USING ERRCODE = '23514';
            END IF;
        ELSE
            -- Fail-closed on legacy HMAC approvals lacking key_id after cutover
            RAISE EXCEPTION 'Database Invariant Violation: Approval record lacks valid key_id. Legacy HMAC approvals retired.'
                USING ERRCODE = '23514';
        END IF;

        -- Algorithm check: Fail-closed if signature_algorithm is retired HMAC
        IF v_approval.signature_algorithm IS DISTINCT FROM 'ed25519' THEN
            RAISE EXCEPTION 'Database Invariant Violation: Signature algorithm % is not supported for new publications. Ed25519 re-approval required.', v_approval.signature_algorithm
                USING ERRCODE = '23514';
        END IF;

        -- Signature format check
        IF v_approval.cryptographic_signature IS NULL OR pg_catalog.length(v_approval.cryptographic_signature) <> 128 THEN
            RAISE EXCEPTION 'Database Invariant Violation: Approval record cryptographic signature is invalid or forged.'
                USING ERRCODE = '23514';
        END IF;

        -- 3. Atomically consume the single-use approval token
        v_publication_id := pg_catalog.gen_random_uuid()::text;
        UPDATE newsroom.editorial_approvals
        SET used_at = pg_catalog.now(),
            consumed_by_publication_id = v_publication_id,
            updated_at = pg_catalog.now()
        WHERE id = v_approval.id;
    END IF;

    -- 4. Mark story published
    UPDATE public.stories
    SET status = 'published'::public.story_status,
        published_at = pg_catalog.now(),
        updated_at = pg_catalog.now()
    WHERE id = p_story_id;

    -- 5. Insert into publication gate log with approval audit details
    INSERT INTO public.publication_gate_log (
        story_id,
        gate_result,
        checks,
        checked_at,
        published_at,
        triggered_by
    ) VALUES (
        p_story_id,
        'pass',
        pg_catalog.jsonb_build_array(
            pg_catalog.jsonb_build_object(
                'approval_id', v_approval.id,
                'authorized_by', v_approval.authorized_by_id,
                'nonce', v_approval.nonce,
                'content_hash', v_approval.content_hash,
                'published_via', 'fn_publish_story_with_audit'
            )
        ),
        pg_catalog.now(),
        pg_catalog.now(),
        'cron'
    );
END;
$$;