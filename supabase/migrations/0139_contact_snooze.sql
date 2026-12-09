-- =====================================================================
-- 0139 — Chat snooze (Periskope-style)
-- ---------------------------------------------------------------------
-- Hide a chat from the default inbox until snoozed_until. Wake via
-- list filter or when the timestamp passes (client + API treat as
-- visible again).
-- =====================================================================

ALTER TABLE public.contacts
  ADD COLUMN IF NOT EXISTS snoozed_until timestamptz;

CREATE INDEX IF NOT EXISTS contacts_snoozed_until_idx
  ON public.contacts (snoozed_until)
  WHERE snoozed_until IS NOT NULL;

COMMENT ON COLUMN public.contacts.snoozed_until IS
  'When set and in the future, chat is snoozed out of the default inbox.';
