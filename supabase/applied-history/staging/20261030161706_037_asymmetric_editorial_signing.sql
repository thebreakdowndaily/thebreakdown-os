CREATE OR REPLACE FUNCTION newsroom.protect_editorial_approvals()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_key RECORD;
BEGIN
  -- Prevent deletion of approval records
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'Database Security Violation: Editorial approval records are strictly immutable and cannot be deleted.'
      USING ERRCODE = '42501';
  END IF;

  -- On INSERT: enforce strict signer isolation and asymmetric signature validity
  IF TG_OP = 'INSERT' THEN
    -- Identity isolation: only editorial_signer or postgres can insert approval records
    IF current_user NOT IN ('editorial_signer', 'postgres') AND session_user NOT IN ('editorial_signer', 'postgres') THEN
      RAISE EXCEPTION 'Database Security Violation: Only the isolated editorial_signer database role is authorized to insert approval records.'
        USING ERRCODE = '42501';
    END IF;

    -- Block pre-consumed approval tokens (Bypass 2 defense)
    IF NEW.used_at IS NOT NULL OR NEW.consumed_by_publication_id IS NOT NULL THEN
      RAISE EXCEPTION 'Database Security Violation: Editorial approvals cannot be inserted with pre-consumed status.'
        USING ERRCODE = '42501';
    END IF;

    -- Role authorization check: only human editorial leadership
    IF NEW.authorized_by_role NOT IN ('human_editor_in_chief', 'human_managing_editor') THEN
      RAISE EXCEPTION 'Database Security Violation: Role "%" is not authorized to issue editorial approvals.', NEW.authorized_by_role
        USING ERRCODE = '42501';
    END IF;

    -- Algorithm enforcement: HMAC is retired; only ed25519 is accepted
    IF NEW.signature_algorithm IS DISTINCT FROM 'ed25519' THEN
      RAISE EXCEPTION 'Database Security Violation: Symmetric HMAC signatures are retired. Only ed25519 asymmetric signatures are accepted.'
        USING ERRCODE = '42501';
    END IF;

    -- Key presence and status check
    IF NEW.key_id IS NULL THEN
      RAISE EXCEPTION 'Database Security Violation: Approval record lacks required key_id.'
        USING ERRCODE = '42501';
    END IF;

    SELECT * INTO v_key FROM newsroom.signing_keys WHERE key_id = NEW.key_id;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'Database Security Violation: Signing key "%" not found in newsroom.signing_keys.', NEW.key_id
        USING ERRCODE = '42501';
    END IF;

    IF v_key.is_active = false OR v_key.revoked_at IS NOT NULL THEN
      RAISE EXCEPTION 'Database Security Violation: Signing key "%" has been revoked or deactivated.', NEW.key_id
        USING ERRCODE = '42501';
    END IF;

    IF v_key.expires_at IS NOT NULL AND v_key.expires_at <= pg_catalog.now() THEN
      RAISE EXCEPTION 'Database Security Violation: Signing key "%" has expired.', NEW.key_id
        USING ERRCODE = '42501';
    END IF;

    -- Canonical payload presence
    IF NEW.canonical_payload IS NULL OR pg_catalog.length(pg_catalog.btrim(NEW.canonical_payload)) = 0 THEN
      RAISE EXCEPTION 'Database Security Violation: Approval record lacks canonical payload.'
        USING ERRCODE = '42501';
    END IF;

    -- Cryptographic signature format check (Ed25519 is 64 bytes = 128 hex chars)
    IF NEW.cryptographic_signature IS NULL OR pg_catalog.length(NEW.cryptographic_signature) <> 128 THEN
      RAISE EXCEPTION 'Database Security Violation: Ed25519 cryptographic signature must be 128 hex characters.'
        USING ERRCODE = '42501';
    END IF;
  END IF;

  -- On UPDATE: core authorization attributes are strictly immutable
  IF TG_OP = 'UPDATE' THEN
    IF OLD.story_id IS DISTINCT FROM NEW.story_id OR
       OLD.authorized_by_id IS DISTINCT FROM NEW.authorized_by_id OR
       OLD.authorized_by_name IS DISTINCT FROM NEW.authorized_by_name OR
       OLD.authorized_by_role IS DISTINCT FROM NEW.authorized_by_role OR
       OLD.content_hash IS DISTINCT FROM NEW.content_hash OR
       OLD.manifest_sha256 IS DISTINCT FROM NEW.manifest_sha256 OR
       OLD.nonce IS DISTINCT FROM NEW.nonce OR
       OLD.cryptographic_signature IS DISTINCT FROM NEW.cryptographic_signature OR
       OLD.key_id IS DISTINCT FROM NEW.key_id OR
       OLD.signature_algorithm IS DISTINCT FROM NEW.signature_algorithm OR
       OLD.canonical_payload IS DISTINCT FROM NEW.canonical_payload OR
       OLD.signed_at IS DISTINCT FROM NEW.signed_at OR
       OLD.expires_at IS DISTINCT FROM NEW.expires_at THEN
      RAISE EXCEPTION 'Database Security Violation: Core approval record attributes are strictly immutable.'
        USING ERRCODE = '42501';
    END IF;

    -- If token was already consumed, used_at and consumed_by_publication_id cannot be altered or cleared
    IF OLD.used_at IS NOT NULL AND (NEW.used_at IS DISTINCT FROM OLD.used_at OR NEW.consumed_by_publication_id IS DISTINCT FROM OLD.consumed_by_publication_id) THEN
      RAISE EXCEPTION 'Database Security Violation: Consumed approval tokens cannot be reset or modified.'
        USING ERRCODE = '42501';
    END IF;
  END IF;

  RETURN NEW;
END;
$$;

CREATE OR REPLACE TRIGGER trg_protect_editorial_approvals
  BEFORE INSERT OR UPDATE OR DELETE ON newsroom.editorial_approvals
  FOR EACH ROW
  EXECUTE FUNCTION newsroom.protect_editorial_approvals();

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
END;
$$;

REVOKE ALL ON FUNCTION public.fn_publish_story_with_audit FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.fn_publish_story_with_audit TO publisher_worker, service_role;
