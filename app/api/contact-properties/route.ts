// GET  /api/contact-properties — active chat property definitions
// POST /api/contact-properties — admin+ create a definition

import { NextResponse, type NextRequest } from "next/server";
import { getCurrentMember, isAtLeast } from "@/lib/team";
import { createServiceRoleClient } from "@/lib/supabase/server";
import {
  CONTACT_PROPERTY_TYPES,
  isContactPropertyType,
  type ContactPropertyType,
} from "@/lib/contact-property-types";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET() {
  const member = await getCurrentMember();
  if (!member) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });

  const admin = createServiceRoleClient();
  const { data, error } = await admin
    .from("contact_property_defs")
    .select(
      "id, key, label, field_type, options, required, sort_order, is_active",
    )
    .eq("is_active", true)
    .order("sort_order", { ascending: true });

  if (error) {
    if (/contact_property_defs|does not exist|schema cache/i.test(error.message)) {
      return NextResponse.json({
        fields: [],
        hint: "Run supabase/migrations/0136_contact_properties.sql",
      });
    }
    return NextResponse.json({ error: error.message }, { status: 500 });
  }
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
  const field_type: ContactPropertyType = isContactPropertyType(
    body.field_type ?? "",
  )
    ? (body.field_type as ContactPropertyType)
    : "text";

  void CONTACT_PROPERTY_TYPES;

  const admin = createServiceRoleClient();
  const { data, error } = await admin
    .from("contact_property_defs")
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

export async function DELETE(request: NextRequest) {
  const member = await getCurrentMember();
  if (!member) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  if (!isAtLeast(member.role, "admin")) {
    return NextResponse.json({ error: "Admin or above" }, { status: 403 });
  }
  const id = request.nextUrl.searchParams.get("id")?.trim();
  if (!id) return NextResponse.json({ error: "id required" }, { status: 400 });

  const admin = createServiceRoleClient();
  const { error } = await admin
    .from("contact_property_defs")
    .update({ is_active: false })
    .eq("id", id);
  if (error) return NextResponse.json({ error: error.message }, { status: 500 });
  return NextResponse.json({ ok: true });
}
