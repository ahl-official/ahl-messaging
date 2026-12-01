/**
 * Inbound STOP / unsubscribe handling.
 * Used by Meta webhook before AI/triggers so "STOP" never gets an offtopic reply.
 */

import { createServiceRoleClient } from "@/lib/supabase/server";
import { sendTextMessage } from "@/lib/whatsapp";

export const STOP_OPT_OUT_REASON = "stop_reply";

const STOP_RE =
  /^(stop|unsubscribe|stop all|opt out|optout|unsub|band karo|rok do|stop kar)$/i;

export function isStopOptOutText(text: string | null | undefined): boolean {
  return STOP_RE.test(String(text ?? "").trim());
}

/**
 * Permanent opt-out for this wa_id on this business number:
 * - campaign_unsubscribes row
 * - stop all active drip_runs
 * - block bot (so AI/triggers stay off)
 * - short confirmation text (best-effort)
 */
export async function applyInboundStopOptOut(opts: {
  contactId: string;
  waId: string;
  businessPhoneNumberId: string;
  sendAck?: boolean;
}): Promise<{ dripsStopped: number }> {
  const admin = createServiceRoleClient();
  const now = new Date().toISOString();

  await admin.from("campaign_unsubscribes").upsert(
    {
      wa_id: opts.waId,
      business_phone_number_id: opts.businessPhoneNumberId,
      source: STOP_OPT_OUT_REASON,
    },
    { onConflict: "wa_id,business_phone_number_id" },
  );

  const { data: stopped } = await admin
    .from("drip_runs")
    .update({
      status: "stopped",
      stop_reason: STOP_OPT_OUT_REASON,
      updated_at: now,
    })
    .eq("wa_id", opts.waId)
    .eq("status", "active")
    .select("id");

  // Block on every contact row with this wa_id (duplicate contacts possible).
  await admin
    .from("contacts")
    .update({
      bot_blocked_at: now,
      bot_blocked_reason: STOP_OPT_OUT_REASON,
    })
    .eq("wa_id", opts.waId);

  if (opts.sendAck !== false) {
    try {
      const resp = await sendTextMessage(
        opts.waId,
        "Got it — you’ve been unsubscribed. We won’t send more follow-up messages. Reply anytime if you need help.",
        opts.businessPhoneNumberId,
      );
      const wamid = resp.messages?.[0]?.id ?? null;
      await admin.from("messages").insert({
        contact_id: opts.contactId,
        wa_message_id: wamid,
        direction: "outbound",
        type: "text",
        content:
          "Got it — you’ve been unsubscribed. We won’t send more follow-up messages. Reply anytime if you need help.",
        status: "sent",
        timestamp: now,
        business_phone_number_id: opts.businessPhoneNumberId,
        sent_by_email: "api:stop-opt-out",
      });
    } catch (e) {
      console.warn(
        "[opt-out] ack send failed:",
        e instanceof Error ? e.message : e,
      );
    }
  }

  return { dripsStopped: stopped?.length ?? 0 };
}
