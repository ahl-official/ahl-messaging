-- Phase 2: AI summary of a call transcript (Periskope call-card parity).
-- Populated after Whisper transcript is available.

ALTER TABLE public.whatsapp_calls
  ADD COLUMN IF NOT EXISTS ai_summary text NULL;

ALTER TABLE public.whatsapp_calls
  ADD COLUMN IF NOT EXISTS ai_summary_at timestamptz NULL;

COMMENT ON COLUMN public.whatsapp_calls.ai_summary IS
  'LLM summary of the call transcript (pending / unresolved / next step).';

NOTIFY pgrst, 'reload schema';
