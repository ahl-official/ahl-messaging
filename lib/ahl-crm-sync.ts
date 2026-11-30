// Apply CRM lead updates (AHL Firebase or Alchemane Apps Script sheet)
// onto oneinbox contacts. Match by trailing 10 digits of mobile.

import { createServiceRoleClient } from "@/lib/supabase/server";
import {
  ALCHEMANE_MESSAGING_BPID,
  AHL_MESSAGING_BPID,
  messagingBpidForBrand,
  type CrmBrand,
} from "@/lib/ahl-messaging-contact";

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

/** Resolve CRM assignee display name / email → team_members row.
 *  Firebase / sheet round-robin stores display names ("Rahul", "Aditi");
 *  inbox filters on team_members.email — so we must map name → login email. */
export async function resolveTeamMember(
  admin: ReturnType<typeof createServiceRoleClient>,
  assignedTo: string | null | undefined,
  assignedToEmail: string | null | undefined,
): Promise<{ user_id: string | null; email: string | null; name: string | null } | null> {
  const email = (assignedToEmail ?? "").trim().toLowerCase();
  if (email) {
    const { data } = await admin
      .from("team_members")
      .select("user_id, email, full_name, first_name")
      .ilike("email", email)
      .eq("is_active", true)
      .maybeSingle();
    if (data) {
      return {
        user_id: (data as { user_id: string | null }).user_id,
        email: (data as { email: string }).email,
        name: (data as { full_name?: string | null }).full_name ?? null,
      };
    }
  }

  const name = (assignedTo ?? "").trim();
  if (!name) return null;

  const { data: rows } = await admin
    .from("team_members")
    .select("user_id, email, full_name, first_name")
    .eq("is_active", true)
    .limit(200);

  const needle = name.toLowerCase();
  const match = (
    (rows ?? []) as Array<{
      user_id: string | null;
      email: string;
      full_name: string | null;
      first_name: string | null;
    }>
  ).find((r) => {
    const full = (r.full_name ?? "").trim().toLowerCase();
    const first = (r.first_name ?? "").trim().toLowerCase();
    if (full && (full === needle || full.startsWith(needle) || needle.startsWith(full))) {
      return true;
    }
    if (first && first === needle) return true;
    if (full && full.split(/\s+/)[0] === needle) return true;
    return false;
  });

  if (!match) return null;
  return {
    user_id: match.user_id,
    email: match.email,
    name: match.full_name || match.first_name,
  };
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

  const { ensureAhlMessagingContact } = await import("@/lib/ahl-messaging-contact");
  const ensured = await ensureAhlMessagingContact({
    mobile,
    name: payload.clientName,
    stage: payload.leadStatus,
    ownerName: payload.assignedTo,
    ownerEmail: payload.assignedToEmail,
    prospectId: payload.leadUniqueId,
    leadNumber: payload.leadUniqueId,
    businessPhoneNumberId: bpid,
  });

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
  if (clientName) {
    const nameless = list.filter((c) => !(c.name ?? "").trim()).map((c) => c.id);
    if (nameless.length > 0) {
      await admin.from("contacts").update({ name: clientName }).in("id", nameless);
    }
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
