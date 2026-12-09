// Apply CRM lead updates (AHL Firebase or Alchemane Apps Script sheet)
// onto oneinbox contacts. Match by trailing 10 digits of mobile.

import { createServiceRoleClient } from "@/lib/supabase/server";
import {
  ALCHEMANE_MESSAGING_BPID,
  AHL_MESSAGING_BPID,
  messagingBpidForBrand,
  type CrmBrand,
} from "@/lib/ahl-messaging-contact";
import { resolveTeamMember } from "@/lib/resolve-team-member";

export { resolveTeamMember } from "@/lib/resolve-team-member";

export type AhlCrmLeadSyncPayload = {
  mobileNo?: string | null;
  leadUniqueId?: string | null;
  leadStatus?: string | null;
  assignedTo?: string | null;
  /** Optional email if CRM ever sends it */
  assignedToEmail?: string | null;
  clientName?: string | null;
  /** ahl (default) → AHL Messaging; alchemane → Alchemane HE number */
  brand?: CrmBrand | string | null;
};

function digitsOnly(v: string): string {
  return v.replace(/\D/g, "");
}

function last10(mobile: string): string | null {
  const d = digitsOnly(mobile);
  if (d.length < 10) return null;
  return d.slice(-10);
}

function normalizeBrand(raw: string | null | undefined): CrmBrand {
  const s = (raw ?? "").trim().toLowerCase();
  if (s === "alchemane" || s === "alc" || s === "he") return "alchemane";
  return "ahl";
}

/**
 * Mirror CRM stage + assignee onto matching WhatsApp contacts.
 * Ensures a contact on the brand's messaging BPID so CRM-only leads still appear.
 */
export async function applyAhlCrmLeadToContacts(
  payload: AhlCrmLeadSyncPayload,
): Promise<{
  updated: number;
  matchedIds: string[];
  ensuredAhlMessaging: boolean;
  brand: CrmBrand;
  bpid: string;
}> {
  const brand = normalizeBrand(payload.brand);
  const bpid = messagingBpidForBrand(brand);
  const mobile = String(payload.mobileNo ?? "").trim();
  const ten = last10(mobile);
  if (!ten) {
    return {
      updated: 0,
      matchedIds: [],
      ensuredAhlMessaging: false,
      brand,
      bpid,
    };
  }

  const admin = createServiceRoleClient();

  // Alchemane: only update existing WhatsApp contacts — never create empty
  // 0-message contacts from sheet syncs/backfills (they flood the inbox).
  // AHL: keep ensuring the AHL Messaging contact for Task 2 drips.
  let ensured: { id: string } | null = null;
  if (brand !== "alchemane") {
    const { ensureAhlMessagingContact } = await import("@/lib/ahl-messaging-contact");
    ensured = await ensureAhlMessagingContact({
      mobile,
      name: payload.clientName,
      stage: payload.leadStatus,
      ownerName: payload.assignedTo,
      ownerEmail: payload.assignedToEmail,
      prospectId: payload.leadUniqueId,
      leadNumber: payload.leadUniqueId,
      businessPhoneNumberId: bpid,
    });
  }

  // Alchemane: only touch that number's chats. AHL: keep legacy "any matching wa_id".
  let contactQuery = admin
    .from("contacts")
    .select("id, name, assigned_to, assigned_to_email, business_phone_number_id")
    .ilike("wa_id", `%${ten}`);
  if (brand === "alchemane") {
    contactQuery = contactQuery.eq("business_phone_number_id", ALCHEMANE_MESSAGING_BPID);
  }

  const { data: contacts } = await contactQuery;

  const list = (contacts ?? []) as Array<{
    id: string;
    name: string | null;
    assigned_to: string | null;
    assigned_to_email: string | null;
  }>;
  if (list.length === 0) {
    return {
      updated: ensured ? 1 : 0,
      matchedIds: ensured ? [ensured.id] : [],
      ensuredAhlMessaging: !!ensured,
      brand,
      bpid,
    };
  }

  const member = await resolveTeamMember(
    admin,
    payload.assignedTo,
    payload.assignedToEmail,
  );

  const patch: Record<string, unknown> = {
    lsq_last_sync_at: new Date().toISOString(),
  };

  const stage = String(payload.leadStatus ?? "").trim();
  if (stage) patch.lsq_stage = stage;

  const leadId = String(payload.leadUniqueId ?? "").trim();
  if (leadId) patch.lsq_lead_number = leadId;

  const ownerName = String(payload.assignedTo ?? "").trim();
  if (ownerName) patch.lsq_owner_name = ownerName;

  if (member?.email) {
    patch.lsq_owner_email = member.email.toLowerCase();
    patch.assigned_to_email = member.email.toLowerCase();
    if (member.user_id) {
      patch.assigned_to = member.user_id;
      patch.assigned_at = new Date().toISOString();
    }
  } else if (ownerName) {
    patch.lsq_owner_email = null;
  }

  const ids = list.map((c) => c.id);
  const { error } = await admin.from("contacts").update(patch).in("id", ids);
  if (error) {
    console.error("[ahl-crm-sync] contact update failed:", error.message);
    return {
      updated: 0,
      matchedIds: [],
      ensuredAhlMessaging: !!ensured,
      brand,
      bpid,
    };
  }

  const clientName = String(payload.clientName ?? "").trim();
  if (clientName && !/^n\/?a$/i.test(clientName)) {
    // CRM clientName is the source of truth — overwrite bogus extracted names
    // (like "Tom" from "appointment tom") as well as blank names.
    await admin.from("contacts").update({ name: clientName }).in("id", ids);
  }

  return {
    updated: ids.length,
    matchedIds: ids,
    ensuredAhlMessaging: !!ensured,
    brand,
    bpid,
  };
}

/** Convenience: known AHL / Alchemane messaging BPIDs for diagnostics. */
export const CRM_MESSAGING_BPIDS = {
  ahl: AHL_MESSAGING_BPID,
  alchemane: ALCHEMANE_MESSAGING_BPID,
} as const;
