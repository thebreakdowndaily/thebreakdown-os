DO $migration$
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM pg_trigger
    WHERE tgrelid = 'newsroom.evidence_checkpoints'::regclass
      AND tgname = 'trg_prevent_evidence_checkpoints_truncate'
      AND NOT tgisinternal
  ) THEN
    CREATE TRIGGER trg_prevent_evidence_checkpoints_truncate
      BEFORE TRUNCATE ON newsroom.evidence_checkpoints
      FOR EACH STATEMENT
      EXECUTE FUNCTION newsroom.prevent_checkpoint_truncate();
  END IF;

  IF NOT EXISTS (
    SELECT 1
    FROM pg_trigger
    WHERE tgrelid = 'newsroom.evidence_checkpoint_artifacts'::regclass
      AND tgname = 'trg_prevent_evidence_checkpoint_artifacts_truncate'
      AND NOT tgisinternal
  ) THEN
    CREATE TRIGGER trg_prevent_evidence_checkpoint_artifacts_truncate
      BEFORE TRUNCATE ON newsroom.evidence_checkpoint_artifacts
      FOR EACH STATEMENT
      EXECUTE FUNCTION newsroom.prevent_checkpoint_truncate();
  END IF;
END;
$migration$;
