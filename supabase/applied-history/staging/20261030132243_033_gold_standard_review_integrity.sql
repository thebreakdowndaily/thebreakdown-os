ALTER TABLE public.stories ADD COLUMN IF NOT EXISTS gold_standard_audit jsonb;
ALTER TABLE public.stories ADD COLUMN IF NOT EXISTS content_fingerprint text;
COMMENT ON COLUMN public.stories.gold_standard_audit IS '7-Phase Gold Standard Review audit record per Article XI';
COMMENT ON COLUMN public.stories.content_fingerprint IS 'SHA-256 hash of editorially meaningful fields binding audit signoff to exact story content';