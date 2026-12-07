// GET  /api/tickets?scope=mine|all&status=&assigned_to=&q=&board=1
// POST /api/tickets  { title, description?, assigned_to?, priority?,
//   contact_id?, business_phone_number_id?, source_message_id?,
//   due_at?, fields?: { [fieldKey]: string } }

import { NextResponse, type NextRequest } from "next/server";
import { getCurrentMember, isAtLeast } from "@/lib/team";
import { createServiceRoleClient } from "@/lib/supabase/server";
import {
  isTicketPriority,
  isTicketStatus,
  type TicketPriority,
  type TicketStatus,
} from "@/lib/ticket-types";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

interface DbTicket {
  id: string;
  title: string;
  description: string | null;
  status: TicketStatus;
  priority: TicketPriority;
  assigned_to: string | null;
  created_by: string | null;
  contact_id: string | null;
  business_phone_number_id: string | null;
  source_message_id: string | null;
  due_at: string | null;
  resolved_at: string | null;
  closed_at: string | null;
  created_at: string;
  updated_at: string;
}

export async function GET(request: NextRequest) {
  const member = await getCurrentMember();
  if (!member) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });

  const sp = request.nextUrl.searchParams;
  const scope = sp.get("scope") === "all" ? "all" : "mine";
  const statusFilter = sp.get("status");
  const assignedTo = sp.get("assigned_to");
  const q = sp.get("q")?.trim();
  const board = sp.get("board") === "1";
  const page = Math.max(1, Number(sp.get("page") ?? "1"));
  const pageSize = board ? 200 : 50;

  const effectiveScope =
    scope === "all" && isAtLeast(member.role, "admin") ? "all" : "mine";

  const admin = createServiceRoleClient();
  let query = admin
    .from("tickets")
    .select(
      "id, title, description, status, priority, assigned_to, created_by, contact_id, business_phone_number_id, source_message_id, due_at, resolved_at, closed_at, created_at, updated_at",
      { count: "exact" },
    )
    .order("updated_at", { ascending: false })
    .range((page - 1) * pageSize, page * pageSize - 1);

  if (effectiveScope === "mine") {
    query = query.or(`assigned_to.eq.${member.id},created_by.eq.${member.id}`);
  }
  if (statusFilter && isTicketStatus(statusFilter)) {
    query = query.eq("status", statusFilter);
  }
  if (assignedTo && effectiveScope === "all") {
    query = query.eq("assigned_to", assignedTo);
  }
  if (q) {
    query = query.or(`title.ilike.%${q}%,description.ilike.%${q}%`);
  }

  const { data, error, count } = await query;
  if (error) return NextResponse.json({ error: error.message }, { status: 500 });

  const rows = (data ?? []) as DbTicket[];
  const memberIds = Array.from(
    new Set(
      rows
        .flatMap((r) => [r.assigned_to, r.created_by])
        .filter((v): v is string => Boolean(v)),
    ),
  );
  const memberMap = new Map<
    string,
    {
      id: string;
      full_name: string | null;
      first_name: string | null;
      last_name: string | null;
      email: string;
    }
  >();
  if (memberIds.length > 0) {
    const { data: mems } = await admin
      .from("team_members")
      .select("id, full_name, first_name, last_name, email")
      .in("id", memberIds);
    for (const m of mems ?? []) {
      memberMap.set(m.id as string, {
        id: m.id as string,
        full_name: (m.full_name as string | null) ?? null,
        first_name: (m.first_name as string | null) ?? null,
        last_name: (m.last_name as string | null) ?? null,
        email: m.email as string,
      });
    }
  }

  const contactIds = Array.from(
    new Set(rows.map((r) => r.contact_id).filter((v): v is string => Boolean(v))),
  );
  const contactMap = new Map<
    string,
    { id: string; name: string | null; wa_id: string | null }
  >();
  if (contactIds.length > 0) {
    const { data: contacts } = await admin
      .from("contacts")
      .select("id, name, profile_name, wa_id")
      .in("id", contactIds);
    for (const c of contacts ?? []) {
      contactMap.set(c.id as string, {
        id: c.id as string,
        name:
          ((c.name as string | null) ?? (c.profile_name as string | null)) ||
          null,
        wa_id: (c.wa_id as string | null) ?? null,
      });
    }
  }

  const tickets = rows.map((r) => ({
    ...r,
    assignee: r.assigned_to ? memberMap.get(r.assigned_to) ?? null : null,
    creator: r.created_by ? memberMap.get(r.created_by) ?? null : null,
    contact: r.contact_id ? contactMap.get(r.contact_id) ?? null : null,
  }));

  return NextResponse.json({
    tickets,
    total: count ?? tickets.length,
    page,
    pageSize,
  });
}

export async function POST(request: NextRequest) {
  const member = await getCurrentMember();
  if (!member) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });

  let body: {
    title?: string;
    description?: string | null;
    assigned_to?: string | null;
    priority?: string;
    contact_id?: string | null;
    business_phone_number_id?: string | null;
    source_message_id?: string | null;
    due_at?: string | null;
    fields?: Record<string, string>;
  };
  try {
    body = await request.json();
  } catch {
    return NextResponse.json({ error: "Invalid JSON" }, { status: 400 });
  }

  const title = (body.title ?? "").trim();
  if (!title || title.length > 200) {
    return NextResponse.json(
      { error: "title required (1–200 chars)" },
      { status: 400 },
    );
  }

  const priority: TicketPriority =
    body.priority && isTicketPriority(body.priority) ? body.priority : "normal";

  const admin = createServiceRoleClient();

  if (body.assigned_to) {
    const { data: assignee } = await admin
      .from("team_members")
      .select("id")
      .eq("id", body.assigned_to)
      .maybeSingle();
    if (!assignee) {
      return NextResponse.json({ error: "Assignee not found" }, { status: 400 });
    }
  }

  const now = new Date().toISOString();
  const { data: created, error } = await admin
    .from("tickets")
    .insert({
      title,
      description: (body.description ?? "").trim() || null,
      status: "open" satisfies TicketStatus,
      priority,
      assigned_to: body.assigned_to || null,
      created_by: member.id,
      contact_id: body.contact_id || null,
      business_phone_number_id: body.business_phone_number_id || null,
      source_message_id: body.source_message_id || null,
      due_at: body.due_at || null,
      created_at: now,
      updated_at: now,
    })
    .select("*")
    .single();

  if (error || !created) {
    return NextResponse.json(
      { error: error?.message ?? "Create failed" },
      { status: 500 },
    );
  }

  // Optional custom field values by definition key.
  const fields = body.fields ?? {};
  const keys = Object.keys(fields).filter((k) => fields[k]?.trim());
  if (keys.length > 0) {
    const { data: defs } = await admin
      .from("ticket_field_defs")
      .select("id, key")
      .eq("is_active", true)
      .in("key", keys);
    const rows = (defs ?? [])
      .map((d) => ({
        ticket_id: created.id as string,
        field_def_id: d.id as string,
        value_text: String(fields[d.key as string] ?? "").trim() || null,
      }))
      .filter((r) => r.value_text);
    if (rows.length > 0) {
      await admin.from("ticket_field_values").upsert(rows, {
        onConflict: "ticket_id,field_def_id",
      });
    }
  }

  await admin.from("ticket_comments").insert({
    ticket_id: created.id,
    member_id: member.id,
    body: "Ticket created",
    kind: "status_change",
  });

  // Auto-assign person/department when creator left assignee blank.
  if (!body.assigned_to) {
    try {
      const { applyTicketAutoAssign } = await import("@/lib/ticket-auto-assign");
      const category =
        typeof body.fields?.category === "string"
          ? body.fields.category.trim()
          : null;
      await applyTicketAutoAssign(admin, {
        ticketId: created.id as string,
        contactId: body.contact_id || null,
        title,
        description: (body.description ?? "").trim() || null,
        categoryLabel: category,
      });
      const { data: refreshed } = await admin
        .from("tickets")
        .select("*")
        .eq("id", created.id)
        .maybeSingle();
      if (refreshed) {
        return NextResponse.json({ ticket: refreshed }, { status: 201 });
      }
    } catch (e) {
      console.warn(
        "[tickets] auto-assign failed:",
        e instanceof Error ? e.message : e,
      );
    }
  }

  return NextResponse.json({ ticket: created }, { status: 201 });
}
