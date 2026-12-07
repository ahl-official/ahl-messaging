/**
 * Periskope-style message flagging helpers.
 *
 * Manual: agents flag/unflag via POST /api/messages/[id]/flag.
 * Auto (inbound):
 *   1) Skip internal contacts
 *   2) Flag-on-keywords recipe (instant)
 *   3) Custom AI prompt (LLM FLAG/SKIP) when saved; else heuristics
 * Complaints / service requests also auto-open tickets (DM + groups)
 * via lib/complaint-detection — see runInboundMessageIntelligence.
 */

import type { SupabaseClient } from "@supabase/supabase-js";
import { maybeAutoTicketComplaintOrServiceRequest } from "@/lib/complaint-detection";
import {
  getAiFlaggingPromptForLlm,
  getFlagOnKeywordsConfig,
  getInternalFlaggingContacts,
  isInternalFlaggingContact,
  messageMatchesFlagKeywords,
} from "@/lib/flagging-settings";
import { chatCompletion } from "@/lib/openai";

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

async function shouldFlagViaLlm(
  content: string,
  prompt: string,
): Promise<boolean | null> {
  try {
    const resp = await chatCompletion({
      messages: [
        {
          role: "system",
          content: `${prompt.trim()}

You classify ONE inbound WhatsApp message.
Reply with exactly FLAG or SKIP — no other words.`,
        },
        { role: "user", content: content.slice(0, 1500) },
      ],
      model: "gpt-4o-mini",
      temperature: 0,
      maxTokens: 8,
      timeoutMs: 8000,
    });
    const answer = (resp.text ?? "").trim().toUpperCase();
    if (answer.startsWith("FLAG")) return true;
    if (answer.startsWith("SKIP")) return false;
    return null;
  } catch {
    return null;
  }
}

async function flagMessage(
  admin: SupabaseClient,
  opts: {
    messageId: string;
    contactId: string;
    source: "ai" | "keyword";
  },
): Promise<void> {
  const now = new Date().toISOString();
  try {
    const { error: msgErr } = await admin
      .from("messages")
      .update({
        is_flagged: true,
        flagged_source: opts.source,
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
 * Flag a just-inserted inbound message for follow-up and bump the
 * contact into the Flagged chip. Fire-and-forget safe.
 */
export async function maybeAiFlagInboundMessage(
  admin: SupabaseClient,
  opts: {
    messageId: string | null | undefined;
    contactId: string;
    content: string | null | undefined;
    /** Contact WhatsApp id — used for internal-contacts skip. */
    contactWaId?: string | null;
  },
): Promise<void> {
  if (!opts.messageId) return;

  const [internal, keywordCfg, llmPrompt] = await Promise.all([
    getInternalFlaggingContacts(),
    getFlagOnKeywordsConfig(),
    getAiFlaggingPromptForLlm(),
  ]);

  if (isInternalFlaggingContact(opts.contactWaId, internal)) return;

  // Keyword recipe — instant, no LLM.
  if (keywordCfg.enabled) {
    const hit = messageMatchesFlagKeywords(opts.content, keywordCfg.keywords);
    if (hit) {
      await flagMessage(admin, {
        messageId: opts.messageId,
        contactId: opts.contactId,
        source: "keyword",
      });
      return;
    }
  }

  let shouldFlag = false;
  if (llmPrompt) {
    const llm = await shouldFlagViaLlm(String(opts.content ?? ""), llmPrompt);
    shouldFlag = llm === null ? shouldAiFlagInbound(opts.content) : llm;
  } else {
    shouldFlag = shouldAiFlagInbound(opts.content);
  }
  if (!shouldFlag) return;

  await flagMessage(admin, {
    messageId: opts.messageId,
    contactId: opts.contactId,
    source: "ai",
  });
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
    contactWaId?: string | null;
  },
): Promise<void> {
  await maybeAiFlagInboundMessage(admin, {
    messageId: opts.messageId,
    contactId: opts.contactId,
    content: opts.content,
    contactWaId: opts.contactWaId,
  });
  await maybeAutoTicketComplaintOrServiceRequest(admin, {
    messageId: opts.messageId,
    contactId: opts.contactId,
    content: opts.content,
    businessPhoneNumberId: opts.businessPhoneNumberId,
    isGroup: opts.isGroup,
  });
}
