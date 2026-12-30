ALTER TABLE audit.published_story_snapshots
ENABLE ROW LEVEL SECURITY;

REVOKE SELECT
ON TABLE audit.published_story_snapshots
FROM anon, authenticated;