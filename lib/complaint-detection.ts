/**
 * Phase 1 step 2 — smart detect complaints / service requests (DM + groups).
 *
 * Heuristic classifier (EN + Hinglish / salon ops). On match we:
 *   1) AI-flag the inbound message (Flagged chip)
 *   2) Auto-open a ticket with category Complaint | Service request
 *
 * Does NOT ticket every question — only complaint / service-request signals.
 * Disable with AUTO_TICKET_COMPLAINTS=0.
 */

import type { SupabaseClient } from "@supabase/supabase-js";
import type { TicketPriority } from "@/lib/ticket-types";

export type ComplaintKind = "complaint" | "service_request";

export type ComplaintDetection = {
  kind: ComplaintKind;
  priority: TicketPriority;
  categoryLabel: "Complaint" | "Service request";
  title: string;
};

const COMPLAINT_RE =
  /\b(complaint|complain|complaining|disappointed|disappointing|terrible|horrible|worst|awful|fraud|scam|cheat(ed|ing)?|ripoff|rip.?off|useless|waste(d)?|angry|furious|unhappy|not\s+happy|bad\s+experience|poor\s+service|no\s+response|ignored|still\s+waiting|waiting\s+since|refund|money\s+back|defective|damaged|broken|allergic|side\s*effect|infection|shikayat|paise\s+wapas|bahut\s+bura|galat|bekaar|bakwaas|dhoka)\b/i;

const SERVICE_REQUEST_RE =
  /\b(service\s+request|need\s+(a\s+)?service|want\s+(a\s+)?service|book(ing)?|appointment|consultation|reschedule|schedule|follow[\s-]?up\s+(visit|call|appointment)|repair|replacement|adjust(ment)?|touch[\s-]?up|installation|install|fix\s+my|please\s+(fix|help|book)|help\s+with|service\s+chahiye|appointment\s+chahiye|booking\s+chahiye|slot\s+chahiye|visit\s+chahiye)\b/i;

const URGENT_RE =
  /\b(urgent|asap|immediately|emergency|right\s+now|abhi|jaldi|critical)\b/i;

/** Pure classifier — safe for unit tests and webhooks. */
export function detectComplaintOrServiceRequest(
  content: string | null | undefined,
): ComplaintDetection | null {
  if (!content) return null;
  const text = content.trim();
  if (text.length < 6 || text.length > 4000) return null;
  if (/^[\p{Emoji}\s]+$/u.test(text) && text.length < 12) return null;

  const isComplaint = COMPLAINT_RE.test(text);
  const isService = SERVICE_REQUEST_RE.test(text);
  if (!isComplaint && !isService) return null;

  // Prefer complaint when both match (e.g. "book appointment after bad experience").
  const kind: ComplaintKind = isComplaint ? "complaint" : "service_request";
  const urgent = URGENT_RE.test(text);
  const priority: TicketPriority =
    kind === "complaint" ? (urgent ? "urgent" : "high") : urgent ? "high" : "normal";
  const categoryLabel =
    kind === "complaint" ? ("Complaint" as const) : ("Service request" as const);
  const preview = text.replace(/\s+/g, " ").slice(0, 72);
  const title =
    kind === "complaint"
      ? `Complaint: ${preview}${text.length > 72 ? "…" : ""}`
      : `Service request: ${preview}${text.length > 72 ? "…" : ""}`;

  return { kind, priority, categoryLabel, title };
}

function autoTicketEnabled(): boolean {
  const v = (process.env.AUTO_TICKET_COMPLAINTS ?? "1").trim().toLowerCase();
  return !(v === "0" || v === "false" || v === "off" || v === "no");
}

/**
 * Flag + auto-create ticket when inbound text looks like a complaint or
 * service request. Idempotent on source_message_id. Safe to fire-and-forget.
 */
export async function maybeAutoTicketComplaintOrServiceRequest(
  admin: SupabaseClient,
  opts: {
    messageId: string | null | undefined;
    contactId: string;
    content: string | null | undefined;
    businessPhoneNumberId?: string | null;
    /** When true, contact is a WhatsApp group — still ticket; title stays same. */
    isGroup?: boolean;
  },
): Promise<{ createdTicketId: string | null; detection: ComplaintDetection | null }> {
  const detection = detectComplaintOrServiceRequest(opts.content);
  if (!detection || !opts.messageId || !autoTicketEnabled()) {
    return { createdTicketId: null, detection };
  }

  const now = new Date().toISOString();

  // Always surface under Flagged (even if ticket insert fails / migration missing).
  try {
    await admin
      .from("messages")
      .update({
        is_flagged: true,
        flagged_source: "ai",
        flagged_at: now,
      })
      .eq("id", opts.messageId);
    await admin
      .from("contacts")
      .update({ is_flagged: true, flagged_at: now })
      .eq("id", opts.contactId);
  } catch {
    /* columns may be missing */
  }

  // Dedup: one auto-ticket per source message.
  try {
    const { applyTicketAutoAssign } = await import("@/lib/ticket-auto-assign");

    const { data: existing } = await admin
      .from("tickets")
      .select("id, assigned_to")
      .eq("source_message_id", opts.messageId)
      .maybeSingle();
    if (existing?.id) {
      // Ensure lead-owner assign even if ticket was created before that logic.
      if (!existing.assigned_to) {
        await applyTicketAutoAssign(admin, {
          ticketId: existing.id as string,
          contactId: opts.contactId,
          title: detection.title,
          description: opts.content,
          categoryLabel: detection.categoryLabel,
        });
      }
      return { createdTicketId: existing.id as string, detection };
    }

    // Soft dedup: don't flood if this chat already has an open AI-ish
    // ticket in the last 12h (title prefix match). Still (re)assign owner.
    const since = new Date(Date.now() - 12 * 60 * 60 * 1000).toISOString();
    const titlePrefix =
      detection.kind === "complaint" ? "Complaint:" : "Service request:";
    const { data: recent } = await admin
      .from("tickets")
      .select("id, assigned_to")
      .eq("contact_id", opts.contactId)
      .not("status", "in", '("resolved","closed")')
      .ilike("title", `${titlePrefix}%`)
      .gte("created_at", since)
      .limit(1);
    if ((recent ?? []).length > 0) {
      const openId = recent![0].id as string;
      if (!recent![0].assigned_to) {
        await applyTicketAutoAssign(admin, {
          ticketId: openId,
          contactId: opts.contactId,
          title: detection.title,
          description: opts.content,
          categoryLabel: detection.categoryLabel,
        });
      }
      return { createdTicketId: openId, detection };
    }

    const description = [
      opts.isGroup ? "[Group chat]" : "[DM]",
      `AI detected: ${detection.categoryLabel}`,
      "",
      (opts.content ?? "").trim().slice(0, 3500),
    ].join("\n");

    // Prefer webhook/caller bpid; fall back to the contact's number so
    // analytics NUMBER filters never drop auto-tickets as null-scoped.
    let ticketBpid = (opts.businessPhoneNumberId ?? "").trim() || null;
    if (!ticketBpid) {
      const { data: contactRow } = await admin
        .from("contacts")
        .select("business_phone_number_id")
        .eq("id", opts.contactId)
        .maybeSingle();
      ticketBpid =
        (contactRow?.business_phone_number_id as string | null | undefined)?.trim() ||
        null;
    }

    const { data: created, error } = await admin
      .from("tickets")
      .insert({
        title: detection.title.slice(0, 200),
        description,
        status: "open",
        priority: detection.priority,
        assigned_to: null,
        created_by: null,
        contact_id: opts.contactId,
        business_phone_number_id: ticketBpid,
        source_message_id: opts.messageId,
        created_at: now,
        updated_at: now,
      })
      .select("id")
      .single();

    if (error || !created?.id) {
      console.error(
        "[complaint-detection] ticket insert failed:",
        error?.message ?? "no row",
        "messageId=",
        opts.messageId,
      );
      return { createdTicketId: null, detection };
    }

    const ticketId = created.id as string;

    const { data: catDef } = await admin
      .from("ticket_field_defs")
      .select("id")
      .eq("key", "category")
      .eq("is_active", true)
      .maybeSingle();
    if (catDef?.id) {
      await admin.from("ticket_field_values").upsert(
        {
          ticket_id: ticketId,
          field_def_id: catDef.id,
          value_text: detection.categoryLabel,
          updated_at: now,
        },
        { onConflict: "ticket_id,field_def_id" },
      );
    }

    await admin.from("ticket_comments").insert({
      ticket_id: ticketId,
      member_id: null,
      body: `AI auto-created from inbound ${detection.categoryLabel.toLowerCase()}`,
      kind: "status_change",
    });

    // Phase 1 step 3 — assign to lead owner + set department from topic.
    try {
      await applyTicketAutoAssign(admin, {
        ticketId,
        contactId: opts.contactId,
        title: detection.title,
        description,
        categoryLabel: detection.categoryLabel,
      });
    } catch (e) {
      console.warn(
        "[complaint-detection] auto-assign failed:",
        e instanceof Error ? e.message : e,
      );
    }

    console.log(
      `[complaint-detection] auto-ticket ${ticketId} kind=${detection.kind} contact=${opts.contactId}`,
    );
    return { createdTicketId: ticketId, detection };
  } catch (e) {
    console.error(
      "[complaint-detection] unexpected error:",
      e instanceof Error ? e.message : e,
    );
    return { createdTicketId: null, detection };
  }
}
