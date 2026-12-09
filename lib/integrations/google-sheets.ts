import type { TicketSyncPayload } from "@/lib/integrations/types";

export type PushResult = {
  status: "ok" | "error" | "skipped";
  externalId?: string | null;
  error?: string | null;
};

/**
 * Append a ticket row to a Google Sheet via Apps Script webhook URL
 * stored in config.webhook_url (or GOOGLE_SHEETS_WEBHOOK_URL env).
 * Keeps credentials out of the DB — only sheet_id/tab are in config.
 */
export async function pushTicketToGoogleSheets(
  ticket: TicketSyncPayload,
  config: Record<string, unknown>,
  reason: "created" | "updated",
): Promise<PushResult> {
  const webhookUrl =
    String(config.webhook_url ?? process.env.GOOGLE_SHEETS_WEBHOOK_URL ?? "").trim();
  if (!webhookUrl) {
    return {
      status: "skipped",
      error: "No Google Sheets webhook_url configured",
    };
  }

  const body = {
    action: reason === "created" ? "append_ticket" : "upsert_ticket",
    sheet_id: String(config.sheet_id ?? ""),
    tab: String(config.tab ?? "Tickets"),
    ticket: {
      id: ticket.id,
      title: ticket.title,
      description: ticket.description,
      status: ticket.status,
      priority: ticket.priority,
      contact_id: ticket.contact_id,
      contact_name: ticket.contact_name ?? null,
      contact_wa_id: ticket.contact_wa_id ?? null,
      business_phone_number_id: ticket.business_phone_number_id,
      created_at: ticket.created_at,
      updated_at: ticket.updated_at,
      resolved_at: ticket.resolved_at,
    },
  };

  const res = await fetch(webhookUrl, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  if (!res.ok) {
    const text = await res.text().catch(() => "");
    return {
      status: "error",
      error: `Sheets webhook HTTP ${res.status}: ${text.slice(0, 200)}`,
    };
  }
  return { status: "ok", externalId: ticket.id };
}
