// GET  /api/tickets/fields — active custom field definitions
// POST /api/tickets/fields — admin+ create a field def
// PATCH via query? not needed for step 1 — keep create simple

import { NextResponse, type NextRequest } from "next/server";
import { getCurrentMember, isAtLeast } from "@/lib/team";
import { createServiceRoleClient } from "@/lib/supabase/server";
import { TICKET_FIELD_TYPES, type TicketFieldType } from "@/lib/ticket-types";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET() {
  const member = await getCurrentMember();
  if (!member) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });

  const admin = createServiceRoleClient();
  const { data, error } = await admin
    .from("ticket_field_defs")
    .select("id, key, label, field_type, options, required, sort_order, is_active")
    .eq("is_active", true)
    .order("sort_order", { ascending: true });

  if (error) return NextResponse.json({ error: error.message }, { status: 500 });
  return NextResponse.json({ fields: data ?? [] });
}

export async function POST(request: NextRequest) {
  const member = await getCurrentMember();
  if (!member) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  if (!isAtLeast(member.role, "admin")) {
    return NextResponse.json({ error: "Admin or above" }, { status: 403 });
  }

  let body: {
    key?: string;
    label?: string;
    field_type?: string;
    options?: string[];
    required?: boolean;
    sort_order?: number;
  };
  try {
    body = await request.json();
  } catch {
    return NextResponse.json({ error: "Invalid JSON" }, { status: 400 });
  }

  const key = (body.key ?? "")
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_]/g, "_");
  const label = (body.label ?? "").trim();
  if (!key || !label) {
    return NextResponse.json({ error: "key and label required" }, { status: 400 });
  }
  const field_type = (
    TICKET_FIELD_TYPES.includes(body.field_type as TicketFieldType)
      ? body.field_type
      : "text"
  ) as TicketFieldType;

  const admin = createServiceRoleClient();
  const { data, error } = await admin
    .from("ticket_field_defs")
    .insert({
      key,
      label,
      field_type,
      options: Array.isArray(body.options) ? body.options : [],
      required: Boolean(body.required),
      sort_order: Number(body.sort_order ?? 100),
      is_active: true,
    })
    .select("*")
    .single();

  if (error) return NextResponse.json({ error: error.message }, { status: 500 });
  return NextResponse.json({ field: data }, { status: 201 });
}
