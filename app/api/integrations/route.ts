// GET   /api/integrations — list connector connections + recent sync log
// PATCH /api/integrations — update one provider { provider, enabled?, config?, label? }

import { NextResponse, type NextRequest } from "next/server";
import { getCurrentMember, isAtLeast } from "@/lib/team";
import { createServiceRoleClient } from "@/lib/supabase/server";
import {
  INTEGRATION_PROVIDERS,
  type IntegrationProvider,
} from "@/lib/integrations/types";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET() {
  const member = await getCurrentMember();
  if (!member) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  if (!isAtLeast(member.role, "admin")) {
    return NextResponse.json({ error: "Admin or above" }, { status: 403 });
  }

  const admin = createServiceRoleClient();
  const [connRes, logRes] = await Promise.all([
    admin
      .from("integration_connections")
      .select("id, provider, label, enabled, config, created_at, updated_at")
      .order("provider"),
    admin
      .from("integration_sync_log")
      .select(
        "id, provider, entity_type, entity_id, external_id, status, error, created_at",
      )
      .order("created_at", { ascending: false })
      .limit(40),
  ]);

  if (connRes.error) {
    if (/integration_connections|does not exist|schema cache/i.test(connRes.error.message)) {
      return NextResponse.json({
        connections: [],
        recent_sync: [],
        hint: "Run supabase/migrations/0137_integrations.sql",
      });
    }
    return NextResponse.json({ error: connRes.error.message }, { status: 500 });
  }

  return NextResponse.json({
    connections: connRes.data ?? [],
    recent_sync: logRes.data ?? [],
  });
}

export async function PATCH(request: NextRequest) {
  const member = await getCurrentMember();
  if (!member) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  if (!isAtLeast(member.role, "owner")) {
    return NextResponse.json({ error: "Owner or above" }, { status: 403 });
  }

  let body: {
    provider?: string;
    enabled?: boolean;
    label?: string;
    config?: Record<string, unknown>;
  };
  try {
    body = await request.json();
  } catch {
    return NextResponse.json({ error: "Invalid JSON" }, { status: 400 });
  }

  const provider = body.provider as IntegrationProvider | undefined;
  if (!provider || !INTEGRATION_PROVIDERS.includes(provider)) {
    return NextResponse.json({ error: "Invalid provider" }, { status: 400 });
  }

  const patch: Record<string, unknown> = {
    updated_at: new Date().toISOString(),
  };
  if (typeof body.enabled === "boolean") patch.enabled = body.enabled;
  if (typeof body.label === "string") patch.label = body.label.trim();
  if (body.config && typeof body.config === "object") {
    patch.config = body.config;
  }

  const admin = createServiceRoleClient();
  const { data, error } = await admin
    .from("integration_connections")
    .update(patch)
    .eq("provider", provider)
    .select("*")
    .single();

  if (error) return NextResponse.json({ error: error.message }, { status: 500 });
  return NextResponse.json({ connection: data });
}
