import type { TicketSyncPayload } from "@/lib/integrations/types";
import type { PushResult } from "@/lib/integrations/google-sheets";

/**
 * Create a HubSpot ticket. Token from HUBSPOT_ACCESS_TOKEN (or
 * config.token_env / config.access_token).
 */
export async function pushTicketToHubspot(
  ticket: TicketSyncPayload,
  config: Record<string, unknown>,
  _reason: "created" | "updated",
): Promise<PushResult> {
  const envKey = String(config.token_env ?? "HUBSPOT_ACCESS_TOKEN");
  const token =
    String(config.access_token ?? "").trim() ||
    String(process.env[envKey] ?? "").trim();
  if (!token) {
    return { status: "skipped", error: `Missing HubSpot token (${envKey})` };
  }

  const pipelineStage = String(config.pipeline_stage ?? "new");
  const body = {
    properties: {
      subject: ticket.title,
      content: ticket.description ?? "",
      hs_pipeline_stage: pipelineStage,
      hs_ticket_priority:
        ticket.priority === "urgent" || ticket.priority === "high"
          ? "HIGH"
          : ticket.priority === "low"
            ? "LOW"
            : "MEDIUM",
      oneinbox_ticket_id: ticket.id,
    },
  };

  const res = await fetch("https://api.hubapi.com/crm/v3/objects/tickets", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify(body),
  });

  if (!res.ok) {
    const text = await res.text().catch(() => "");
    return {
      status: "error",
      error: `HubSpot HTTP ${res.status}: ${text.slice(0, 200)}`,
    };
  }

  const json = (await res.json().catch(() => ({}))) as { id?: string };
  return { status: "ok", externalId: json.id ?? null };
}
