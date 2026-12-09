export const INTEGRATION_PROVIDERS = [
  "google_sheets",
  "freshdesk",
  "hubspot",
] as const;

export type IntegrationProvider = (typeof INTEGRATION_PROVIDERS)[number];

export type IntegrationConnection = {
  id: string;
  provider: IntegrationProvider;
  label: string;
  enabled: boolean;
  config: Record<string, unknown>;
  created_at: string;
  updated_at: string;
};

export type TicketSyncPayload = {
  id: string;
  title: string;
  description: string | null;
  status: string;
  priority: string;
  contact_id: string | null;
  business_phone_number_id: string | null;
  created_at: string;
  updated_at: string;
  resolved_at: string | null;
  contact_name?: string | null;
  contact_wa_id?: string | null;
};
