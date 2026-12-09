// GET   /api/tickets/[id]
// PATCH /api/tickets/[id]  { title?, description?, status?, priority?,
//   assigned_to?, due_at?, fields? }

import { NextResponse, type NextRequest } from "next/server";
import { getCurrentMember, isAtLeast } from "@/lib/team";
import { createServiceRoleClient } from "@/lib/supabase/server";
import { isTicketPriority, isTicketStatus } from "@/lib/ticket-types";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

async function loadTicket(
  admin: ReturnType<typeof createServiceRoleClient>,
  id: string,
) {
  const { data: t } = await admin.from("tickets").select("*").eq("id", id).maybeSingle();
  return t;
}

export async function GET(
  _req: NextRequest,
  { params }: { params: Promise<{ id: string }> },
) {
  const member = await getCurrentMember();
  if (!member) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });

  const { id } = await params;
  const admin = createServiceRoleClient();
  const t = await loadTicket(admin, id);
  if (!t) return NextResponse.json({ error: "Not found" }, { status: 404 });

  const canSee =
    isAtLeast(member.role, "admin") ||
    t.assigned_to === member.id ||
    t.created_by === member.id;
  if (!canSee) return NextResponse.json({ error: "Not found" }, { status: 404 });

  const { data: comments } = await admin
    .from("ticket_comments")
    .select("id, ticket_id, member_id, body, kind, created_at")
    .eq("ticket_id", id)
    .order("created_at", { ascending: true });

  const { data: fieldVals } = await admin
    .from("ticket_field_values")
    .select("field_def_id, value_text, ticket_field_defs ( id, key, label, field_type, options )")
    .eq("ticket_id", id);

  return NextResponse.json({
    ticket: t,
    comments: comments ?? [],
    fields: fieldVals ?? [],
  });
}

export async function PATCH(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> },
) {
  const member = await getCurrentMember();
  if (!member) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });

  const { id } = await params;
  const admin = createServiceRoleClient();
  const existing = await loadTicket(admin, id);
  if (!existing) return NextResponse.json({ error: "Not found" }, { status: 404 });

  const isAdmin = isAtLeast(member.role, "admin");
  const isAssignee = existing.assigned_to === member.id;
  const isCreator = existing.created_by === member.id;
  if (!isAdmin && !isAssignee && !isCreator) {
    return NextResponse.json({ error: "Not found" }, { status: 404 });
  }

  let body: Record<string, unknown>;
  try {
    body = await request.json();
  } catch {
    return NextResponse.json({ error: "Invalid JSON" }, { status: 400 });
  }

  const update: Record<string, unknown> = {
    updated_at: new Date().toISOString(),
  };
  const audits: Array<{ body: string; kind: string }> = [];

  if (typeof body.title === "string") {
    const title = body.title.trim();
    if (!title || title.length > 200) {
      return NextResponse.json({ error: "Invalid title" }, { status: 400 });
    }
    update.title = title;
  }
  if (body.description !== undefined) {
    update.description =
      typeof body.description === "string"
        ? body.description.trim() || null
        : null;
  }
  if (typeof body.status === "string" && isTicketStatus(body.status)) {
    if (body.status !== existing.status) {
      update.status = body.status;
      audits.push({
        body: `Status ${existing.status} → ${body.status}`,
        kind: "status_change",
      });
      if (body.status === "resolved") {
        update.resolved_at = new Date().toISOString();
      }
      if (body.status === "closed") {
        update.closed_at = new Date().toISOString();
        if (!existing.resolved_at) update.resolved_at = new Date().toISOString();
      }
    }
  }
  if (typeof body.priority === "string" && isTicketPriority(body.priority)) {
    update.priority = body.priority;
  }
  if (body.assigned_to !== undefined) {
    const next =
      typeof body.assigned_to === "string" && body.assigned_to
        ? body.assigned_to
        : null;
    if (next !== existing.assigned_to) {
      if (!isAdmin && !isCreator) {
        return NextResponse.json(
          { error: "Only admin/creator can reassign" },
          { status: 403 },
        );
      }
      update.assigned_to = next;
      audits.push({
        body: next ? `Assignee changed` : `Unassigned`,
        kind: "assignee_change",
      });
    }
  }
  if (body.due_at !== undefined) {
    update.due_at =
      typeof body.due_at === "string" && body.due_at ? body.due_at : null;
    audits.push({ body: "Due date updated", kind: "due_change" });
  }

  // Assignee may only change status/priority (like tasks).
  if (!isAdmin && !isCreator && isAssignee) {
    const allowed = new Set(["status", "priority", "updated_at"]);
    for (const k of Object.keys(update)) {
      if (!allowed.has(k) && k !== "resolved_at" && k !== "closed_at") {
        delete update[k];
      }
    }
  }

  const { data: updated, error } = await admin
    .from("tickets")
    .update(update)
    .eq("id", id)
    .select("*")
    .single();
  if (error || !updated) {
    return NextResponse.json(
      { error: error?.message ?? "Update failed" },
      { status: 500 },
    );
  }

  if (audits.length > 0) {
    await admin.from("ticket_comments").insert(
      audits.map((a) => ({
        ticket_id: id,
        member_id: member.id,
        body: a.body,
        kind: a.kind,
      })),
    );
  }

  // Custom fields patch: { fields: { key: value } }
  const fields = body.fields as Record<string, string> | undefined;
  if (fields && typeof fields === "object") {
    const keys = Object.keys(fields);
    if (keys.length > 0) {
      const { data: defs } = await admin
        .from("ticket_field_defs")
        .select("id, key")
        .eq("is_active", true)
        .in("key", keys);
      const rows = (defs ?? []).map((d) => ({
        ticket_id: id,
        field_def_id: d.id as string,
        value_text: String(fields[d.key as string] ?? "").trim() || null,
        updated_at: new Date().toISOString(),
      }));
      if (rows.length > 0) {
        await admin.from("ticket_field_values").upsert(rows, {
          onConflict: "ticket_id,field_def_id",
        });
        await admin.from("ticket_comments").insert({
          ticket_id: id,
          member_id: member.id,
          body: "Custom fields updated",
          kind: "field_change",
        });
      }
    }
  }

  void (async () => {
    try {
      let contactName: string | null = null;
      let contactWaId: string | null = null;
      if (updated.contact_id) {
        const { data: c } = await admin
          .from("contacts")
          .select("name, profile_name, wa_id")
          .eq("id", updated.contact_id)
          .maybeSingle();
        contactName =
          (c?.name as string | null) ||
          (c?.profile_name as string | null) ||
          null;
        contactWaId = (c?.wa_id as string | null) ?? null;
      }
      const { dispatchTicketToIntegrations } = await import(
        "@/lib/integrations/dispatch"
      );
      await dispatchTicketToIntegrations(
        {
          id: updated.id as string,
          title: updated.title as string,
          description: (updated.description as string | null) ?? null,
          status: updated.status as string,
          priority: updated.priority as string,
          contact_id: (updated.contact_id as string | null) ?? null,
          business_phone_number_id:
            (updated.business_phone_number_id as string | null) ?? null,
          created_at: updated.created_at as string,
          updated_at: updated.updated_at as string,
          resolved_at: (updated.resolved_at as string | null) ?? null,
          contact_name: contactName,
          contact_wa_id: contactWaId,
        },
        "updated",
      );
    } catch (e) {
      console.warn(
        "[tickets] integration dispatch failed:",
        e instanceof Error ? e.message : e,
      );
    }
  })();

  return NextResponse.json({ ticket: updated });
}
