/**
 * Clear Flagged state after a team (or AI) reply — respects Settings →
 * AI → Flagging unflag mode + keep-flagged-after-AI.
 */

import type { SupabaseClient } from "@supabase/supabase-js";
import {
  getKeepFlaggedAfterAiReply,
  getUnflagMode,
  type UnflagMode,
} from "@/lib/flagging-settings";

export interface UnflagResult {
  mode: UnflagMode | "none";
  cleared_message_ids: string[];
  contact_is_flagged: boolean;
}

async function syncContactFlagged(
  admin: SupabaseClient,
  contactId: string,
): Promise<boolean> {
  const { count } = await admin
    .from("messages")
    .select("id", { count: "exact", head: true })
    .eq("contact_id", contactId)
    .eq("is_flagged", true);
  const still = (count ?? 0) > 0;
  await admin
    .from("contacts")
    .update(
      still
        ? { is_flagged: true }
        : { is_flagged: false, flagged_at: null },
    )
    .eq("id", contactId);
  return still;
}

async function clearMessages(
  admin: SupabaseClient,
  messageIds: string[],
): Promise<void> {
  if (messageIds.length === 0) return;
  await admin
    .from("messages")
    .update({
      is_flagged: false,
      flagged_source: null,
      flagged_at: null,
    })
    .in("id", messageIds);
}

/**
 * Human agent outbound (dashboard send).
 * - all_on_reply: clear every flagged message on the chat
 * - replied_only: clear only the quoted inbound message (if flagged)
 */
export async function unflagOnHumanReply(
  admin: SupabaseClient,
  opts: {
    contactId: string;
    /** WhatsApp wamid of the message being replied to (quote). */
    replyToWaMessageId?: string | null;
  },
): Promise<UnflagResult> {
  try {
    const mode = await getUnflagMode();

    if (mode === "all_on_reply") {
      const { data: rows } = await admin
        .from("messages")
        .select("id")
        .eq("contact_id", opts.contactId)
        .eq("is_flagged", true);
      const ids = (rows ?? []).map((r) => r.id as string);
      await clearMessages(admin, ids);
      await admin
        .from("contacts")
        .update({ is_flagged: false, flagged_at: null })
        .eq("id", opts.contactId)
        .eq("is_flagged", true);
      return {
        mode,
        cleared_message_ids: ids,
        contact_is_flagged: false,
      };
    }

    // replied_only — need a quote target
    const wamid = opts.replyToWaMessageId?.trim();
    if (!wamid) {
      const still = await syncContactFlagged(admin, opts.contactId);
      return { mode, cleared_message_ids: [], contact_is_flagged: still };
    }

    const { data: target } = await admin
      .from("messages")
      .select("id, is_flagged")
      .eq("contact_id", opts.contactId)
      .eq("wa_message_id", wamid)
      .maybeSingle();

    const cleared: string[] = [];
    if (target?.is_flagged && target.id) {
      await clearMessages(admin, [target.id as string]);
      cleared.push(target.id as string);
    }
    const still = await syncContactFlagged(admin, opts.contactId);
    return { mode, cleared_message_ids: cleared, contact_is_flagged: still };
  } catch {
    return {
      mode: "none",
      cleared_message_ids: [],
      contact_is_flagged: true,
    };
  }
}

/**
 * AI auto-reply outbound. Periskope default: clear flags after the bot
 * answers. Operator can opt out via keep_flagged_after_ai_reply.
 */
export async function unflagOnAiReply(
  admin: SupabaseClient,
  opts: { contactId: string },
): Promise<UnflagResult> {
  try {
    if (await getKeepFlaggedAfterAiReply()) {
      return {
        mode: "none",
        cleared_message_ids: [],
        contact_is_flagged: true,
      };
    }
    const { data: rows } = await admin
      .from("messages")
      .select("id")
      .eq("contact_id", opts.contactId)
      .eq("is_flagged", true);
    const ids = (rows ?? []).map((r) => r.id as string);
    await clearMessages(admin, ids);
    await admin
      .from("contacts")
      .update({ is_flagged: false, flagged_at: null })
      .eq("id", opts.contactId)
      .eq("is_flagged", true);
    return {
      mode: "all_on_reply",
      cleared_message_ids: ids,
      contact_is_flagged: false,
    };
  } catch {
    return {
      mode: "none",
      cleared_message_ids: [],
      contact_is_flagged: true,
    };
  }
}
