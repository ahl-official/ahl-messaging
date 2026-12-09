// POST /api/contacts/bulk
// { contact_ids: string[], action: "label"|"assign"|"status"|"flag", ... }

import { NextResponse, type NextRequest } from "next/server";
import { getCurrentMember } from "@/lib/team";
import { createServiceRoleClient } from "@/lib/supabase/server";
import { getCurrentEffectivePermissions } from "@/lib/permissions";
import { numberAllowed } from "@/lib/permission-types";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function POST(request: NextRequest) {
  const member = await getCurrentMember();
  if (!member) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  let body: {
    contact_ids?: string[];
    action?: string;
    label_id?: string;
    assigned_to?: string | null;
    assigned_to_email?: string | null;
    status?: "open" | "closed";
    is_flagged?: boolean;
  };
  try {
    body = (await request.json()) as typeof body;
  } catch {
    return NextResponse.json({ error: "Bad JSON" }, { status: 400 });
  }

  const ids = [...new Set((body.contact_ids ?? []).filter(Boolean))].slice(
    0,
    100,
  );
  const action = String(body.action ?? "").trim();
  if (ids.length === 0 || !action) {
    return NextResponse.json(
      { error: "contact_ids and action required" },
      { status: 400 },
    );
  }

  const admin = createServiceRoleClient();
  const ctx = await getCurrentEffectivePermissions();
  const { data: contacts } = await admin
    .from("contacts")
    .select("id, business_phone_number_id, label_ids")
    .in("id", ids);

  const allowed = (contacts ?? []).filter((c) => {
    const bpid = c.business_phone_number_id as string | null;
    if (!ctx) return false;
    if (ctx.member.role === "owner") return true;
    if (!bpid) return ctx.perms.allowed_number_ids === null;
    return numberAllowed(ctx.perms, bpid);
  });
  const allowedIds = allowed.map((c) => c.id as string);
  if (allowedIds.length === 0) {
    return NextResponse.json({ error: "No accessible contacts" }, { status: 403 });
  }

  const now = new Date().toISOString();

  if (action === "status") {
    const status = body.status === "closed" ? "closed" : "open";
    const { error } = await admin
      .from("contacts")
      .update({ status })
      .in("id", allowedIds);
    if (error) return NextResponse.json({ error: error.message }, { status: 500 });
    return NextResponse.json({ ok: true, updated: allowedIds.length, status });
  }

  if (action === "flag") {
    const flagged = body.is_flagged !== false;
    const { error } = await admin
      .from("contacts")
      .update({
        is_flagged: flagged,
        flagged_at: flagged ? now : null,
      })
      .in("id", allowedIds);
    if (error) return NextResponse.json({ error: error.message }, { status: 500 });
    return NextResponse.json({ ok: true, updated: allowedIds.length, flagged });
  }

  if (action === "assign") {
    const { error } = await admin
      .from("contacts")
      .update({
        assigned_to: body.assigned_to ?? null,
        assigned_to_email: body.assigned_to_email ?? null,
        assigned_at: body.assigned_to ? now : null,
      })
      .in("id", allowedIds);
    if (error) return NextResponse.json({ error: error.message }, { status: 500 });
    return NextResponse.json({ ok: true, updated: allowedIds.length });
  }

  if (action === "label") {
    const labelId = String(body.label_id ?? "").trim();
    if (!labelId) {
      return NextResponse.json({ error: "label_id required" }, { status: 400 });
    }
    let updated = 0;
    for (const c of allowed) {
      const existing = Array.isArray(c.label_ids)
        ? (c.label_ids as string[])
        : [];
      if (existing.includes(labelId)) {
        updated += 1;
        continue;
      }
      const next = [...existing, labelId].slice(0, 3);
      const { error } = await admin
        .from("contacts")
        .update({ label_ids: next })
        .eq("id", c.id);
      if (!error) updated += 1;
    }
    return NextResponse.json({ ok: true, updated });
  }

  return NextResponse.json({ error: `Unknown action: ${action}` }, { status: 400 });
}
