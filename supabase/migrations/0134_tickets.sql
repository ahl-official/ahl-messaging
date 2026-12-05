-- =====================================================================
-- 0134 — Tickets (Phase 1 step 1)
-- ---------------------------------------------------------------------
-- Real ticket object (distinct from tasks): WhatsApp-linked cases with
-- lifecycle statuses, optional custom fields, and a board surface.
-- Statuses: open → in_progress → waiting → resolved → closed.
-- =====================================================================

CREATE TABLE IF NOT EXISTS public.tickets (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  title           text NOT NULL CHECK (char_length(title) BETWEEN 1 AND 200),
  description     text,
  status          text NOT NULL DEFAULT 'open'
                    CHECK (status IN ('open','in_progress','waiting','resolved','closed')),
  priority        text NOT NULL DEFAULT 'normal'
                    CHECK (priority IN ('low','normal','high','urgent')),

  assigned_to     uuid REFERENCES public.team_members(id) ON DELETE SET NULL,
  created_by      uuid REFERENCES public.team_members(id) ON DELETE SET NULL,

  contact_id                uuid REFERENCES public.contacts(id) ON DELETE SET NULL,
  business_phone_number_id  text,
  source_message_id         uuid REFERENCES public.messages(id) ON DELETE SET NULL,

  due_at          timestamptz,
  resolved_at     timestamptz,
  closed_at       timestamptz,

  created_at      timestamptz NOT NULL DEFAULT now(),
  updated_at      timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS tickets_status_updated_idx
  ON public.tickets (status, updated_at DESC);

CREATE INDEX IF NOT EXISTS tickets_assigned_open_idx
  ON public.tickets (assigned_to)
  WHERE status NOT IN ('resolved','closed');

CREATE INDEX IF NOT EXISTS tickets_contact_id_idx
  ON public.tickets (contact_id)
  WHERE contact_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS tickets_source_message_idx
  ON public.tickets (source_message_id)
  WHERE source_message_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS tickets_bpid_idx
  ON public.tickets (business_phone_number_id)
  WHERE business_phone_number_id IS NOT NULL;

-- Workspace-level custom field definitions for tickets.
CREATE TABLE IF NOT EXISTS public.ticket_field_defs (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  key             text NOT NULL CHECK (char_length(key) BETWEEN 1 AND 64),
  label           text NOT NULL CHECK (char_length(label) BETWEEN 1 AND 120),
  field_type      text NOT NULL DEFAULT 'text'
                    CHECK (field_type IN ('text','number','select','date')),
  options         jsonb NOT NULL DEFAULT '[]'::jsonb,
  required        boolean NOT NULL DEFAULT false,
  sort_order      int NOT NULL DEFAULT 0,
  is_active       boolean NOT NULL DEFAULT true,
  created_at      timestamptz NOT NULL DEFAULT now(),
  UNIQUE (key)
);

CREATE TABLE IF NOT EXISTS public.ticket_field_values (
  ticket_id       uuid NOT NULL REFERENCES public.tickets(id) ON DELETE CASCADE,
  field_def_id    uuid NOT NULL REFERENCES public.ticket_field_defs(id) ON DELETE CASCADE,
  value_text      text,
  updated_at      timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (ticket_id, field_def_id)
);

CREATE TABLE IF NOT EXISTS public.ticket_comments (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  ticket_id       uuid NOT NULL REFERENCES public.tickets(id) ON DELETE CASCADE,
  member_id       uuid REFERENCES public.team_members(id) ON DELETE SET NULL,
  body            text NOT NULL CHECK (char_length(body) BETWEEN 1 AND 4000),
  kind            text NOT NULL DEFAULT 'comment'
                    CHECK (kind IN (
                      'comment',
                      'status_change',
                      'assignee_change',
                      'due_change',
                      'field_change'
                    )),
  created_at      timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS ticket_comments_ticket_id_idx
  ON public.ticket_comments (ticket_id, created_at DESC);

ALTER TABLE public.tickets ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.ticket_field_defs ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.ticket_field_values ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.ticket_comments ENABLE ROW LEVEL SECURITY;

-- Service-role only (app uses createServiceRoleClient for tickets API).
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_policies
    WHERE schemaname = 'public' AND tablename = 'tickets'
      AND policyname = 'tickets_service_role_all'
  ) THEN
    CREATE POLICY tickets_service_role_all ON public.tickets
      FOR ALL TO service_role USING (true) WITH CHECK (true);
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_policies
    WHERE schemaname = 'public' AND tablename = 'ticket_field_defs'
      AND policyname = 'ticket_field_defs_service_role_all'
  ) THEN
    CREATE POLICY ticket_field_defs_service_role_all ON public.ticket_field_defs
      FOR ALL TO service_role USING (true) WITH CHECK (true);
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_policies
    WHERE schemaname = 'public' AND tablename = 'ticket_field_values'
      AND policyname = 'ticket_field_values_service_role_all'
  ) THEN
    CREATE POLICY ticket_field_values_service_role_all ON public.ticket_field_values
      FOR ALL TO service_role USING (true) WITH CHECK (true);
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_policies
    WHERE schemaname = 'public' AND tablename = 'ticket_comments'
      AND policyname = 'ticket_comments_service_role_all'
  ) THEN
    CREATE POLICY ticket_comments_service_role_all ON public.ticket_comments
      FOR ALL TO service_role USING (true) WITH CHECK (true);
  END IF;
END $$;

-- Seed a few useful default custom fields (idempotent).
INSERT INTO public.ticket_field_defs (key, label, field_type, options, sort_order)
VALUES
  ('category', 'Category', 'select',
   '["Complaint","Service request","Billing","Follow-up","Other"]'::jsonb, 10),
  ('department', 'Department', 'select',
   '["Sales","Service","Ops","Accounts"]'::jsonb, 20),
  ('external_ref', 'External ref', 'text', '[]'::jsonb, 30)
ON CONFLICT (key) DO NOTHING;
