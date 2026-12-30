ALTER TABLE public.stories ADD COLUMN IF NOT EXISTS hero_image_alt text;
ALTER TABLE public.stories ADD COLUMN IF NOT EXISTS hero_image_is_decorative boolean DEFAULT false;