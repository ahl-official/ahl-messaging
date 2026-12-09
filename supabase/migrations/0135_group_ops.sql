-- =====================================================================
-- 0135 — Group-as-account ops indexes (Phase 1)
-- ---------------------------------------------------------------------
-- Speeds unanswered / important group queues at scale. Groups are
-- already contacts (is_group); this only adds partial indexes.
-- =====================================================================

CREATE INDEX IF NOT EXISTS contacts_group_unreplied_idx
  ON public.contacts (last_message_at ASC NULLS LAST)
  WHERE COALESCE(is_group, false) = true
    AND last_message_direction = 'inbound';

CREATE INDEX IF NOT EXISTS contacts_group_flagged_idx
  ON public.contacts (flagged_at DESC NULLS LAST, last_message_at DESC NULLS LAST)
  WHERE COALESCE(is_group, false) = true
    AND COALESCE(is_flagged, false) = true;

CREATE INDEX IF NOT EXISTS contacts_group_list_idx
  ON public.contacts (last_message_at DESC NULLS LAST)
  WHERE COALESCE(is_group, false) = true;
