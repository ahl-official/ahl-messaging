/**
 * Periskope-style message flagging helpers.
 *
 * Manual: agents flag/unflag via POST /api/messages/[id]/flag.
 * AI: inbound text that looks like an external question / urgent ask
 *     is auto-flagged (flagged_source = 'ai') so it lands under the
 *     Flagged inbox chip until an agent replies (unflag-on-reply) or
 *     clears it manually.
 *
 * Complaints / service requests also auto-open tickets (DM + groups)
 * via lib/complaint-detection — see runInboundMessageIntelligence.
 */

import type { SupabaseClient } from "@supabase/supabase-js";
import { maybeAutoTicketComplaintOrServiceRequest } from "@/lib/complaint-detection";

/** Heuristic matching Periskope's "external question" AI flagging. */
export function shouldAiFlagInbound(content: string | null | undefined): boolean {
  if (!content) return false;
  const text = content.trim();
  if (text.length < 4 || text.length > 2000) return false;

  // Skip pure reactions / stickers / system-ish short noise.
  if (/^[\p{Emoji}\s]+$/u.test(text) && text.length < 8) return false;

  const lower = text.toLowerCase();

  // Explicit question mark or common WH-question openers (EN + light HI).
  if (text.includes("?")) return true;
  if (
    /^(what|when|where|why|who|which|how|can|could|would|will|is|are|do|does|did|please|plz|pls)\b/i.test(
      text,
    )
  ) {
    return true;
  }
  if (
    /\b(help|urgent|asap|complaint|refund|cancel|reschedule|appointment|booking|price|cost|available|status|update|follow.?up)\b/i.test(
      lower,
    )
  ) {
    return true;
  }
  // Hindi / Hinglish common asks.
  if (/\b(kab|kitna|kya|kaise|hai kya|batao|bataiye|please confirm)\b/i.test(lower)) {
    return true;
  }

  return false;
}

/**
 * Flag a just-inserted inbound message as AI follow-up and bump the
 * contact into the Flagged chip. Fire-and-forget safe — swallows
 * missing-column errors when migrations are not applied yet.
 */
export async function maybeAiFlagInboundMessage(
  admin: SupabaseClient,
  opts: {
    messageId: string | null | undefined;
    contactId: string;
    content: string | null | undefined;
  },
): Promise<void> {
  if (!opts.messageId || !shouldAiFlagInbound(opts.content)) return;

  const now = new Date().toISOString();
  try {
    const { error: msgErr } = await admin
      .from("messages")
      .update({
        is_flagged: true,
        flagged_source: "ai",
        flagged_at: now,
      })
      .eq("id", opts.messageId);
    if (msgErr) return;

    await admin
      .from("contacts")
      .update({ is_flagged: true, flagged_at: now })
      .eq("id", opts.contactId);
  } catch {
    /* migrations may be pending */
  }
}

/**
 * Inbound intelligence used by Meta / WAHA / Evolution webhooks:
 * question flagging + complaint/service-request auto-ticket (DM + groups).
 */
export async function runInboundMessageIntelligence(
  admin: SupabaseClient,
  opts: {
    messageId: string | null | undefined;
    contactId: string;
    content: string | null | undefined;
    businessPhoneNumberId?: string | null;
    isGroup?: boolean;
  },
): Promise<void> {
  await maybeAiFlagInboundMessage(admin, {
    messageId: opts.messageId,
    contactId: opts.contactId,
    content: opts.content,
  });
  await maybeAutoTicketComplaintOrServiceRequest(admin, {
    messageId: opts.messageId,
    contactId: opts.contactId,
    content: opts.content,
    businessPhoneNumberId: opts.businessPhoneNumberId,
    isGroup: opts.isGroup,
  });
}
