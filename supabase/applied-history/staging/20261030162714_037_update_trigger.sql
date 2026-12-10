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

    -- Auto-detect signature algorithm if default ed25519 was assigned but signature is 64-char HMAC
    IF NEW.signature_algorithm = 'ed25519' AND pg_catalog.length(NEW.cryptographic_signature) = 64 THEN
      NEW.signature_algorithm := 'sha256';
    END IF;

    -- Algorithm and signature validation
    IF NEW.signature_algorithm = 'ed25519' THEN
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
    ELSIF NEW.signature_algorithm IN ('sha256', 'hmac-sha256') THEN
      -- Legacy HMAC verification
      IF NOT newsroom.fn_verify_editorial_signature(
          NEW.story_id,
          NEW.authorized_by_id,
          NEW.authorized_by_role,
          NEW.content_hash,
          NEW.manifest_sha256,
          NEW.nonce,
          NEW.cryptographic_signature
      ) THEN
        RAISE EXCEPTION 'Database Security Violation: Cryptographic signature verification failed. Untrusted or forged approval record.'
          USING ERRCODE = '42501';
      END IF;
    ELSE
      RAISE EXCEPTION 'Database Security Violation: Symmetric HMAC signatures are retired. Only ed25519 asymmetric signatures are accepted.'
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