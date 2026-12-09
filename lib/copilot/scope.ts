// Copilot access scope — every tool must honour the caller's number
// access, hidden numbers, assigned-only visibility, and role caps.
// Owners / unrestricted admins get allowedBpids = null (all numbers).

import type { SupabaseClient } from "@supabase/supabase-js";
import {
  getEffectivePermissionsFor,
  type EffectivePermissions,
} from "@/lib/permissions";
import { numberAccessMode } from "@/lib/permission-types";
import { isAtLeast, type Role, type TeamMember } from "@/lib/team-types";

export type CopilotScope = {
  member: TeamMember;
  perms: EffectivePermissions;
  role: Role;
  isOwner: boolean;
  /** admin / superadmin / owner */
  isAdmin: boolean;
  memberId: string;
  authUserId: string;
  email: string | null;
  /** null = unrestricted; [] = deny all */
  allowedBpids: string[] | null;
  hiddenBpids: string[];
  /** Numbers where caller only sees chats they own in LSQ */
  assignedOnlyBpids: string[];
  denyAll: boolean;
};

export async function buildCopilotScope(opts: {
  member: TeamMember;
  authUserId: string;
  email: string | null;
  admin: SupabaseClient;
}): Promise<CopilotScope> {
  const perms = await getEffectivePermissionsFor(opts.member);
  const isOwner = opts.member.role === "owner";
  const isAdmin = isAtLeast(opts.member.role, "admin");

  // Owner always unrestricted (matches contacts API).
  let allowedBpids: string[] | null = isOwner ? null : perms.allowed_number_ids;
  const hiddenBpids = opts.member.hidden_number_ids ?? [];
  const denyAll = allowedBpids !== null && allowedBpids.length === 0;

  // Build assigned-only bpid set for non-owners with an email.
  let assignedOnlyBpids: string[] = [];
  if (!isOwner && opts.email && !denyAll) {
    let candidate =
      allowedBpids ??
      (
        await opts.admin.from("business_numbers").select("phone_number_id")
      ).data?.map((n) => n.phone_number_id as string) ??
      [];
    // Exclude hidden from candidates.
    if (hiddenBpids.length) {
      const hide = new Set(hiddenBpids);
      candidate = candidate.filter((b) => !hide.has(b));
    }
    assignedOnlyBpids = candidate.filter(
      (bpid) => numberAccessMode(perms, bpid) === "assigned_only",
    );
  }

  return {
    member: opts.member,
    perms,
    role: opts.member.role,
    isOwner,
    isAdmin,
    memberId: opts.member.id,
    authUserId: opts.authUserId,
    email: opts.email ? opts.email.trim().toLowerCase() : null,
    allowedBpids,
    hiddenBpids,
    assignedOnlyBpids,
    denyAll,
  };
}

export function bpidAllowed(scope: CopilotScope, bpid: string | null | undefined): boolean {
  if (!bpid) return scope.allowedBpids === null;
  if (scope.denyAll) return false;
  if (scope.hiddenBpids.includes(bpid)) return false;
  if (scope.allowedBpids === null) return true;
  return scope.allowedBpids.includes(bpid);
}

/** Apply allowed + hidden filters on a bpid column. Returns null if deny-all. */
export function applyBpidScope<T extends { in: Function; not: Function }>(
  query: T,
  scope: CopilotScope,
  column = "business_phone_number_id",
  /** When set, further narrow to this single allowed bpid */
  forceBpid?: string | null,
): T | null {
  if (scope.denyAll) return null;
  let q = query;
  if (forceBpid) {
    if (!bpidAllowed(scope, forceBpid)) return null;
    q = q.in(column, [forceBpid]) as T;
  } else if (scope.allowedBpids !== null) {
    const ids = scope.allowedBpids.filter((b) => !scope.hiddenBpids.includes(b));
    if (ids.length === 0) return null;
    q = q.in(column, ids) as T;
  } else if (scope.hiddenBpids.length > 0) {
    q = q.not(column, "in", `(${scope.hiddenBpids.join(",")})`) as T;
  }
  return q;
}

/**
 * Contacts visibility: number scope + assigned-only OR for LSQ owner.
 * Prefer for contacts / stage-history style queries.
 */
export function applyContactsScope<
  T extends { in: Function; not: Function; or: Function },
>(
  query: T,
  scope: CopilotScope,
  forceBpid?: string | null,
): T | null {
  let q = applyBpidScope(query, scope, "business_phone_number_id", forceBpid);
  if (!q) return null;
  if (scope.assignedOnlyBpids.length > 0 && scope.email) {
    const restrictedList = `(${scope.assignedOnlyBpids
      .map((b) => `"${b}"`)
      .join(",")})`;
    q = q.or(
      `business_phone_number_id.not.in.${restrictedList},lsq_owner_email.eq.${scope.email}`,
    ) as T;
  }
  return q;
}

export async function ensureContactInScope(
  admin: SupabaseClient,
  contactId: string,
  scope: CopilotScope,
): Promise<{ ok: true; bpid: string | null } | { ok: false; reason: string }> {
  if (!contactId) return { ok: false, reason: "contact_id is empty" };
  const { data } = await admin
    .from("contacts")
    .select("id, business_phone_number_id, lsq_owner_email, assigned_to")
    .eq("id", contactId)
    .maybeSingle();
  if (!data) return { ok: false, reason: "Contact not found" };
  const bpid = data.business_phone_number_id as string | null;
  if (!bpidAllowed(scope, bpid)) {
    return { ok: false, reason: "Not allowed for this contact's number" };
  }
  if (
    bpid &&
    scope.assignedOnlyBpids.includes(bpid) &&
    scope.email &&
    (data.lsq_owner_email as string | null)?.toLowerCase() !== scope.email
  ) {
    return { ok: false, reason: "Assigned-only: you do not own this lead" };
  }
  return { ok: true, bpid };
}

export function scopeSummaryForPrompt(scope: CopilotScope): string {
  const role = scope.role;
  if (scope.denyAll) {
    return `Caller role=${role}. Number access: NONE (empty allow-list). Refuse data questions.`;
  }
  if (scope.allowedBpids === null) {
    return `Caller role=${role} (${scope.isOwner ? "owner" : "unrestricted"}). Can see ALL business numbers. Prefer workspace-wide answers unless they name a number.`;
  }
  return `Caller role=${role}. Number access LIMITED to ${scope.allowedBpids.length} business number id(s). Only answer using those numbers. Hidden toggled off: ${scope.hiddenBpids.length}. Assigned-only numbers: ${scope.assignedOnlyBpids.length}.`;
}
