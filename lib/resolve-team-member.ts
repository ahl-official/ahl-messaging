// Shared CRM assignee → team_members resolver.
// Kept separate from ahl-crm-sync / ahl-messaging-contact to avoid a circular import
// that broke Next.js "Collecting page data" (TDZ: Cannot access before initialization).

import { createServiceRoleClient } from "@/lib/supabase/server";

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
