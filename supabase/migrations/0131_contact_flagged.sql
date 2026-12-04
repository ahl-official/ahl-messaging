-- Phase 2: Flagged chats (inbox chip).
-- Operators can flag a conversation for follow-up; the Flagged chip
-- lists every flagged contact across the workspace (permission-scoped).

ALTER TABLE public.contacts
  ADD COLUMN IF NOT EXISTS is_flagged boolean NOT NULL DEFAULT false;

ALTER TABLE public.contacts
  ADD COLUMN IF NOT EXISTS flagged_at timestamptz NULL;

COMMENT ON COLUMN public.contacts.is_flagged IS
  'Operator flag for follow-up; drives the inbox Flagged chip.';
COMMENT ON COLUMN public.contacts.flagged_at IS
  'When is_flagged was last set true; cleared when unflagged.';

CREATE INDEX IF NOT EXISTS contacts_is_flagged_idx
  ON public.contacts (is_flagged, last_message_at DESC NULLS LAST)
  WHERE is_flagged = true;
