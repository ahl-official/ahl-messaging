import type { TicketSyncPayload } from "@/lib/integrations/types";
import type { PushResult } from "@/lib/integrations/google-sheets";

/**
 * Create/update a Freshdesk ticket. API key from
 * config.api_key_env (default FRESHDESK_API_KEY) or config.api_key.
 */
export async function pushTicketToFreshdesk(
  ticket: TicketSyncPayload,
  config: Record<string, unknown>,
  reason: "created" | "updated",
): Promise<PushResult> {
  const domain = String(config.domain ?? "").trim().replace(/^https?:\/\//, "").replace(/\/$/, "");
  if (!domain) {
    return { status: "skipped", error: "Freshdesk domain not set" };
  }

  const envKey = String(config.api_key_env ?? "FRESHDESK_API_KEY");
  const apiKey =
    String(config.api_key ?? "").trim() ||
    String(process.env[envKey] ?? "").trim();
  if (!apiKey) {
    return { status: "skipped", error: `Missing Freshdesk API key (${envKey})` };
  }

  const auth = Buffer.from(`${apiKey}:X`).toString("base64");
  const priority = Number(config.default_priority ?? 2) || 2;
  const statusMap: Record<string, number> = {
    open: 2,
    in_progress: 3,
    waiting: 3,
    resolved: 4,
    closed: 5,
  };

  const payload = {
    subject: ticket.title,
    description:
      ticket.description ||
      `<p>OneInbox ticket <code>${ticket.id}</code></p>`,
    priority,
    status: statusMap[ticket.status] ?? 2,
    email: ticket.contact_wa_id
      ? `${ticket.contact_wa_id.replace(/\D/g, "")}@whatsapp.invalid`
      : undefined,
    tags: ["oneinbox", reason],
    custom_fields: {
      cf_oneinbox_ticket_id: ticket.id,
    },
  };

  // Look up prior external id from sync log for updates.
  let externalId: string | null = null;
  if (reason === "updated") {
    try {
      const { createServiceRoleClient } = await import("@/lib/supabase/server");
      const admin = createServiceRoleClient();
      const { data } = await admin
        .from("integration_sync_log")
        .select("external_id")
        .eq("provider", "freshdesk")
        .eq("entity_type", "ticket")
        .eq("entity_id", ticket.id)
        .eq("status", "ok")
        .not("external_id", "is", null)
        .order("created_at", { ascending: false })
        .limit(1)
        .maybeSingle();
      externalId = (data?.external_id as string | null) ?? null;
    } catch {
      /* first push */
    }
  }

  const url = externalId
    ? `https://${domain}/api/v2/tickets/${externalId}`
    : `https://${domain}/api/v2/tickets`;

  const res = await fetch(url, {
    method: externalId ? "PUT" : "POST",
    headers: {
      Authorization: `Basic ${auth}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify(payload),
  });

  if (!res.ok) {
    const text = await res.text().catch(() => "");
    return {
      status: "error",
      error: `Freshdesk HTTP ${res.status}: ${text.slice(0, 200)}`,
    };
  }

  const json = (await res.json().catch(() => ({}))) as { id?: number };
  return {
    status: "ok",
    externalId: json.id != null ? String(json.id) : externalId,
  };
}
