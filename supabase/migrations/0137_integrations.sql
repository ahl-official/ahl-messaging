-- =====================================================================
-- 0137 — Native CRM/desk connectors foundation (Phase 1)
-- ---------------------------------------------------------------------
-- Connection config + sync log for Sheets / Freshdesk / HubSpot ticket
-- push. Credentials stay in app_settings or env; this stores provider
-- enablement + mapping + delivery history.
-- =====================================================================

CREATE TABLE IF NOT EXISTS public.integration_connections (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  provider        text NOT NULL
                    CHECK (provider IN ('google_sheets','freshdesk','hubspot')),
  label           text NOT NULL DEFAULT '',
  enabled         boolean NOT NULL DEFAULT false,
  config          jsonb NOT NULL DEFAULT '{}'::jsonb,
  -- Non-secret connection metadata (sheet id, domain, portal id…).
  -- Secrets live in env / app_settings keys referenced from config.
  created_at      timestamptz NOT NULL DEFAULT now(),
  updated_at      timestamptz NOT NULL DEFAULT now(),
  UNIQUE (provider)
);

CREATE TABLE IF NOT EXISTS public.integration_sync_log (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  provider        text NOT NULL,
  entity_type     text NOT NULL DEFAULT 'ticket'
                    CHECK (entity_type IN ('ticket','contact','call')),
  entity_id       text NOT NULL,
  external_id     text,
  direction       text NOT NULL DEFAULT 'outbound'
                    CHECK (direction IN ('outbound','inbound')),
  status          text NOT NULL DEFAULT 'ok'
                    CHECK (status IN ('ok','error','skipped')),
  error           text,
  payload_preview text,
  created_at      timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS integration_sync_log_entity_idx
  ON public.integration_sync_log (entity_type, entity_id, created_at DESC);

CREATE INDEX IF NOT EXISTS integration_sync_log_provider_idx
  ON public.integration_sync_log (provider, created_at DESC);

ALTER TABLE public.integration_connections ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.integration_sync_log ENABLE ROW LEVEL SECURITY;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_policies
    WHERE schemaname = 'public' AND tablename = 'integration_connections'
      AND policyname = 'integration_connections_service_role_all'
  ) THEN
    CREATE POLICY integration_connections_service_role_all
      ON public.integration_connections
      FOR ALL TO service_role USING (true) WITH CHECK (true);
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_policies
    WHERE schemaname = 'public' AND tablename = 'integration_sync_log'
      AND policyname = 'integration_sync_log_service_role_all'
  ) THEN
    CREATE POLICY integration_sync_log_service_role_all
      ON public.integration_sync_log
      FOR ALL TO service_role USING (true) WITH CHECK (true);
  END IF;
END $$;

INSERT INTO public.integration_connections (provider, label, enabled, config)
VALUES
  ('google_sheets', 'Google Sheets', false, '{"sheet_id":"","tab":"Tickets"}'::jsonb),
  ('freshdesk', 'Freshdesk', false, '{"domain":"","default_priority":2}'::jsonb),
  ('hubspot', 'HubSpot', false, '{"portal_id":""}'::jsonb)
ON CONFLICT (provider) DO NOTHING;
