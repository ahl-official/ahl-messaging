// GET  /api/contacts/:id/properties — defs + values for one chat
// PUT  /api/contacts/:id/properties — upsert values { values: { [defId]: { value_text?, value_date?, value_file_url? } } }

import { NextResponse, type NextRequest } from "next/server";
import { getCurrentMember } from "@/lib/team";
import { createServiceRoleClient } from "@/lib/supabase/server";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(
  _request: NextRequest,
  ctx: { params: Promise<{ id: string }> },
) {
  const member = await getCurrentMember();
  if (!member) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });

  const { id: contactId } = await ctx.params;
  const admin = createServiceRoleClient();

  const [defsRes, valsRes] = await Promise.all([
    admin
      .from("contact_property_defs")
      .select(
        "id, key, label, field_type, options, required, sort_order, is_active",
      )
      .eq("is_active", true)
      .order("sort_order", { ascending: true }),
    admin
      .from("contact_property_values")
      .select("field_def_id, value_text, value_date, value_file_url, updated_at")
      .eq("contact_id", contactId),
  ]);

  if (defsRes.error) {
    if (/contact_property|does not exist|schema cache/i.test(defsRes.error.message)) {
      return NextResponse.json({
        fields: [],
        values: [],
        hint: "Run supabase/migrations/0136_contact_properties.sql",
      });
    }
    return NextResponse.json({ error: defsRes.error.message }, { status: 500 });
  }
  if (valsRes.error) {
    if (/contact_property|does not exist|schema cache/i.test(valsRes.error.message)) {
      return NextResponse.json({ fields: defsRes.data ?? [], values: [] });
    }
    return NextResponse.json({ error: valsRes.error.message }, { status: 500 });
  }

  return NextResponse.json({
    fields: defsRes.data ?? [],
    values: valsRes.data ?? [],
  });
}

export async function PUT(
  request: NextRequest,
  ctx: { params: Promise<{ id: string }> },
) {
  const member = await getCurrentMember();
  if (!member) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });

  const { id: contactId } = await ctx.params;
  let body: {
    values?: Record<
      string,
      {
        value_text?: string | null;
        value_date?: string | null;
        value_file_url?: string | null;
      }
    >;
  };
  try {
    body = await request.json();
  } catch {
    return NextResponse.json({ error: "Invalid JSON" }, { status: 400 });
  }

  const entries = Object.entries(body.values ?? {});
  if (entries.length === 0) {
    return NextResponse.json({ error: "values required" }, { status: 400 });
  }

  const admin = createServiceRoleClient();
  const now = new Date().toISOString();
  const rows = entries.map(([field_def_id, v]) => ({
    contact_id: contactId,
    field_def_id,
    value_text: v.value_text ?? null,
    value_date: v.value_date ?? null,
    value_file_url: v.value_file_url ?? null,
    updated_at: now,
  }));

  const { error } = await admin
    .from("contact_property_values")
    .upsert(rows, { onConflict: "contact_id,field_def_id" });

  if (error) return NextResponse.json({ error: error.message }, { status: 500 });
  return NextResponse.json({ ok: true });
}
