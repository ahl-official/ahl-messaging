-- Phase 2: Periskope-style message flagging (manual now; AI source later).
-- A chat appears under Flagged when it has any is_flagged message, or
-- when contacts.is_flagged is set (chat-level follow-up).

ALTER TABLE public.messages
  ADD COLUMN IF NOT EXISTS is_flagged boolean NOT NULL DEFAULT false;

ALTER TABLE public.messages
  ADD COLUMN IF NOT EXISTS flagged_source text NULL;
-- 'manual' | 'ai'

ALTER TABLE public.messages
  ADD COLUMN IF NOT EXISTS flagged_at timestamptz NULL;

COMMENT ON COLUMN public.messages.is_flagged IS
  'Follow-up flag on a single message (Periskope-style).';
COMMENT ON COLUMN public.messages.flagged_source IS
  'Who set the flag: manual | ai.';

CREATE INDEX IF NOT EXISTS messages_is_flagged_idx
  ON public.messages (contact_id, is_flagged, timestamp DESC)
  WHERE is_flagged = true;
