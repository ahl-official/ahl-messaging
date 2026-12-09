-- =====================================================================
-- 0136 — Custom properties on chats/contacts (Phase 1)
-- ---------------------------------------------------------------------
-- Typed chat properties (text / date / select / file), workspace-wide
-- defs + per-contact values. Mirrors ticket_field_* shape.
-- =====================================================================

CREATE TABLE IF NOT EXISTS public.contact_property_defs (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  key             text NOT NULL CHECK (char_length(key) BETWEEN 1 AND 64),
  label           text NOT NULL CHECK (char_length(label) BETWEEN 1 AND 120),
  field_type      text NOT NULL DEFAULT 'text'
                    CHECK (field_type IN ('text','number','select','date','file')),
  options         jsonb NOT NULL DEFAULT '[]'::jsonb,
  required        boolean NOT NULL DEFAULT false,
  sort_order      int NOT NULL DEFAULT 0,
  is_active       boolean NOT NULL DEFAULT true,
  created_at      timestamptz NOT NULL DEFAULT now(),
  UNIQUE (key)
);

CREATE TABLE IF NOT EXISTS public.contact_property_values (
  contact_id      uuid NOT NULL REFERENCES public.contacts(id) ON DELETE CASCADE,
  field_def_id    uuid NOT NULL REFERENCES public.contact_property_defs(id) ON DELETE CASCADE,
  value_text      text,
  value_date      date,
  value_file_url  text,
  updated_at      timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (contact_id, field_def_id)
);

CREATE INDEX IF NOT EXISTS contact_property_values_def_idx
  ON public.contact_property_values (field_def_id);

ALTER TABLE public.contact_property_defs ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.contact_property_values ENABLE ROW LEVEL SECURITY;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_policies
    WHERE schemaname = 'public' AND tablename = 'contact_property_defs'
      AND policyname = 'contact_property_defs_service_role_all'
  ) THEN
    CREATE POLICY contact_property_defs_service_role_all
      ON public.contact_property_defs
      FOR ALL TO service_role USING (true) WITH CHECK (true);
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_policies
    WHERE schemaname = 'public' AND tablename = 'contact_property_values'
      AND policyname = 'contact_property_values_service_role_all'
  ) THEN
    CREATE POLICY contact_property_values_service_role_all
      ON public.contact_property_values
      FOR ALL TO service_role USING (true) WITH CHECK (true);
  END IF;
END $$;

-- Seed a few useful clinic-ops properties (idempotent).
INSERT INTO public.contact_property_defs (key, label, field_type, options, required, sort_order)
VALUES
  ('clinic_city', 'Clinic city', 'select', '["Mumbai","Delhi","Bangalore","Other"]'::jsonb, false, 10),
  ('next_follow_up', 'Next follow-up', 'date', '[]'::jsonb, false, 20),
  ('case_notes', 'Case notes', 'text', '[]'::jsonb, false, 30)
ON CONFLICT (key) DO NOTHING;
