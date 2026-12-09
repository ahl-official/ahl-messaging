/**
 * Fire-and-forget ticket sync to enabled native connectors.
 * Failures are logged to integration_sync_log; never throw to callers.
 */

import { createServiceRoleClient } from "@/lib/supabase/server";
import type { TicketSyncPayload } from "@/lib/integrations/types";
import { pushTicketToGoogleSheets } from "@/lib/integrations/google-sheets";
import { pushTicketToFreshdesk } from "@/lib/integrations/freshdesk";
import { pushTicketToHubspot } from "@/lib/integrations/hubspot";

async function logSync(opts: {
  provider: string;
  entityId: string;
  externalId?: string | null;
  status: "ok" | "error" | "skipped";
  error?: string | null;
  payloadPreview?: string | null;
}) {
  try {
    const admin = createServiceRoleClient();
    await admin.from("integration_sync_log").insert({
      provider: opts.provider,
      entity_type: "ticket",
      entity_id: opts.entityId,
      external_id: opts.externalId ?? null,
      direction: "outbound",
      status: opts.status,
      error: opts.error ?? null,
      payload_preview: opts.payloadPreview?.slice(0, 500) ?? null,
    });
  } catch (e) {
    console.error("[integrations] sync log failed:", e);
  }
}

export async function dispatchTicketToIntegrations(
  ticket: TicketSyncPayload,
  reason: "created" | "updated",
): Promise<void> {
  try {
    const admin = createServiceRoleClient();
    const { data: connections } = await admin
      .from("integration_connections")
      .select("provider, enabled, config, label")
      .eq("enabled", true);

    for (const row of connections ?? []) {
      const provider = String(row.provider);
      const config = (row.config ?? {}) as Record<string, unknown>;
      try {
        if (provider === "google_sheets") {
          const result = await pushTicketToGoogleSheets(ticket, config, reason);
          await logSync({
            provider,
            entityId: ticket.id,
            externalId: result.externalId,
            status: result.status,
            error: result.error,
            payloadPreview: ticket.title,
          });
        } else if (provider === "freshdesk") {
          const result = await pushTicketToFreshdesk(ticket, config, reason);
          await logSync({
            provider,
            entityId: ticket.id,
            externalId: result.externalId,
            status: result.status,
            error: result.error,
            payloadPreview: ticket.title,
          });
        } else if (provider === "hubspot") {
          const result = await pushTicketToHubspot(ticket, config, reason);
          await logSync({
            provider,
            entityId: ticket.id,
            externalId: result.externalId,
            status: result.status,
            error: result.error,
            payloadPreview: ticket.title,
          });
        }
      } catch (e) {
        await logSync({
          provider,
          entityId: ticket.id,
          status: "error",
          error: e instanceof Error ? e.message : String(e),
        });
      }
    }
  } catch (e) {
    console.error("[integrations] dispatch failed:", e);
  }
}
