-- 7. Dedicated Isolated Signer RPC Function
CREATE OR REPLACE FUNCTION newsroom.fn_record_editorial_approval(
    p_id UUID,
    p_story_id UUID,
    p_authorized_by_id TEXT,
    p_authorized_by_name TEXT,
    p_authorized_by_role TEXT,
    p_content_hash TEXT,
    p_manifest_sha256 TEXT,
    p_nonce TEXT,
    p_cryptographic_signature TEXT,
    p_key_id TEXT,
    p_signature_algorithm TEXT,
    p_canonical_payload TEXT,
    p_signed_at TIMESTAMPTZ,
    p_expires_at TIMESTAMPTZ
)
RETURNS UUID
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_inserted_id UUID;
BEGIN
  INSERT INTO newsroom.editorial_approvals (
    id,
    story_id,
    authorized_by_id,
    authorized_by_name,
    authorized_by_role,
    content_hash,
    manifest_sha256,
    nonce,
    cryptographic_signature,
    key_id,
    signature_algorithm,
    canonical_payload,
    signed_at,
    expires_at,
    is_valid,
    is_revoked
  ) VALUES (
    p_id,
    p_story_id,
    p_authorized_by_id,
    p_authorized_by_name,
    p_authorized_by_role,
    p_content_hash,
    p_manifest_sha256,
    p_nonce,
    p_cryptographic_signature,
    p_key_id,
    p_signature_algorithm,
    p_canonical_payload,
    p_signed_at,
    p_expires_at,
    true,
    false
  )
  RETURNING id INTO v_inserted_id;

  RETURN v_inserted_id;
END;
$$;

-- STRICT PRIVILEGE BOUNDARY: Only editorial_signer and postgres can execute
REVOKE ALL ON FUNCTION newsroom.fn_record_editorial_approval FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION newsroom.fn_record_editorial_approval TO editorial_signer, postgres;