-- =====================================================================
-- 0138 — Contact lead-stage change history
-- ---------------------------------------------------------------------
-- Copilot / reports need "marked Warm Lead today" and "Consultation
-- Booked today". contacts.lsq_stage is overwritten in place, so we log
-- every change via trigger (CRM sync, dashboard PATCH, LSQ webhooks).
-- =====================================================================

CREATE TABLE IF NOT EXISTS public.contact_stage_history (
  id                         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  contact_id                 uuid NOT NULL REFERENCES public.contacts(id) ON DELETE CASCADE,
  business_phone_number_id   text,
  from_stage                 text,
  to_stage                   text NOT NULL,
  assigned_to                uuid,
  assigned_to_email          text,
  lsq_owner_name             text,
  lsq_owner_email            text,
  changed_at                 timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS contact_stage_history_changed_idx
  ON public.contact_stage_history (changed_at DESC);

CREATE INDEX IF NOT EXISTS contact_stage_history_to_stage_day_idx
  ON public.contact_stage_history (to_stage, changed_at DESC);

CREATE INDEX IF NOT EXISTS contact_stage_history_contact_idx
  ON public.contact_stage_history (contact_id, changed_at DESC);

CREATE INDEX IF NOT EXISTS contact_stage_history_bpid_changed_idx
  ON public.contact_stage_history (business_phone_number_id, changed_at DESC);

CREATE OR REPLACE FUNCTION public.trg_contacts_log_stage_change()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  IF TG_OP = 'UPDATE'
     AND NEW.lsq_stage IS DISTINCT FROM OLD.lsq_stage
     AND NEW.lsq_stage IS NOT NULL
     AND btrim(NEW.lsq_stage) <> '' THEN
    INSERT INTO public.contact_stage_history (
      contact_id,
      business_phone_number_id,
      from_stage,
      to_stage,
      assigned_to,
      assigned_to_email,
      lsq_owner_name,
      lsq_owner_email,
      changed_at
    ) VALUES (
      NEW.id,
      NEW.business_phone_number_id,
      NULLIF(btrim(COALESCE(OLD.lsq_stage, '')), ''),
      btrim(NEW.lsq_stage),
      NEW.assigned_to,
      NEW.assigned_to_email,
      NEW.lsq_owner_name,
      NEW.lsq_owner_email,
      now()
    );
  ELSIF TG_OP = 'INSERT'
     AND NEW.lsq_stage IS NOT NULL
     AND btrim(NEW.lsq_stage) <> '' THEN
    INSERT INTO public.contact_stage_history (
      contact_id,
      business_phone_number_id,
      from_stage,
      to_stage,
      assigned_to,
      assigned_to_email,
      lsq_owner_name,
      lsq_owner_email,
      changed_at
    ) VALUES (
      NEW.id,
      NEW.business_phone_number_id,
      NULL,
      btrim(NEW.lsq_stage),
      NEW.assigned_to,
      NEW.assigned_to_email,
      NEW.lsq_owner_name,
      NEW.lsq_owner_email,
      now()
    );
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS contacts_log_stage_change ON public.contacts;
CREATE TRIGGER contacts_log_stage_change
  AFTER INSERT OR UPDATE OF lsq_stage ON public.contacts
  FOR EACH ROW
  EXECUTE FUNCTION public.trg_contacts_log_stage_change();

ALTER TABLE public.contact_stage_history ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS contact_stage_history_service ON public.contact_stage_history;
CREATE POLICY contact_stage_history_service
  ON public.contact_stage_history
  FOR ALL
  TO service_role
  USING (true)
  WITH CHECK (true);

DROP POLICY IF EXISTS contact_stage_history_authenticated_read ON public.contact_stage_history;
CREATE POLICY contact_stage_history_authenticated_read
  ON public.contact_stage_history
  FOR SELECT
  TO authenticated
  USING (true);
