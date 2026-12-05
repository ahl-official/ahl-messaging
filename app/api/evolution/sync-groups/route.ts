// POST /api/evolution/sync-groups
//
// Pulls the full WhatsApp group list from every connected Evolution +
// WAHA number and upserts each group as an `is_group` contact, so the
// inbox "Groups" filter is populated up-front — without waiting for a
// message to arrive in each group. Safe to re-run (idempotent upsert).
//
// Admin+ only.

import { NextResponse } from "next/server";
import { createServiceRoleClient } from "@/lib/supabase/server";
import { getCurrentMember } from "@/lib/team";
import { isAtLeast } from "@/lib/team-types";
import { fetchEvolutionGroups, jidToWaId } from "@/lib/evolution";
import { fetchWahaGroups, wahaJidToWaId } from "@/lib/waha";

export const runtime = "nodejs";

export async function POST() {
  const me = await getCurrentMember();
  if (!me) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  if (!isAtLeast(me.role, "admin")) {
    return NextResponse.json({ error: "Admin or above" }, { status: 403 });
  }

  const admin = createServiceRoleClient();
  const { data: numbers } = await admin
    .from("business_numbers")
    .select(
      "phone_number_id, provider, evolution_instance_name, evolution_api_key, nickname, verified_name",
    )
    .in("provider", ["evolution", "waha"])
    .not("evolution_instance_name", "is", null);

  let synced = 0;
  const errors: string[] = [];
  const perNumber: Array<{
    label: string;
    provider: string;
    session: string;
    synced: number;
    error?: string;
  }> = [];

  const wahaEnvReady = Boolean(
    (process.env.WAHA_SERVER_URL || "").trim() &&
      (process.env.WAHA_API_KEY || "").trim(),
  );

  for (const n of (numbers ?? []) as Array<{
    phone_number_id: string;
    provider: string | null;
    evolution_instance_name: string | null;
    evolution_api_key: string | null;
    nickname: string | null;
    verified_name: string | null;
  }>) {
    const instance = n.evolution_instance_name?.trim();
    if (!instance) continue;
    const label =
      n.nickname?.trim() ||
      n.verified_name?.trim() ||
      instance;
    const provider = (n.provider || "").toLowerCase();
    const isWaha =
      provider === "waha" || n.phone_number_id.startsWith("waha:");

    try {
      let groups: Array<{ id: string; subject: string }> = [];

      if (isWaha) {
        if (!wahaEnvReady) {
          throw new Error("WAHA_SERVER_URL / WAHA_API_KEY missing on server");
        }
        groups = await fetchWahaGroups(instance);
      } else {
        const key = n.evolution_api_key;
        if (!key) {
          throw new Error("Evolution API key missing");
        }
        groups = await fetchEvolutionGroups(instance, key);
      }

      let nSynced = 0;
      for (const g of groups) {
        const waId = isWaha ? wahaJidToWaId(g.id) : jidToWaId(g.id);
        if (!waId) continue;
        const { error } = await admin.from("contacts").upsert(
          {
            wa_id: waId,
            business_phone_number_id: n.phone_number_id,
            is_group: true,
            name: g.subject || null,
            profile_name: g.subject || null,
            status: "open",
          },
          {
            onConflict: "wa_id,business_phone_number_id",
            ignoreDuplicates: false,
          },
        );
        if (!error) {
          synced += 1;
          nSynced += 1;
        } else {
          errors.push(`${label}: upsert ${waId}: ${error.message}`);
        }
      }
      perNumber.push({
        label,
        provider: isWaha ? "waha" : "evolution",
        session: instance,
        synced: nSynced,
      });
    } catch (e) {
      const msg = e instanceof Error ? e.message : "fetch failed";
      errors.push(`${label}: ${msg}`);
      perNumber.push({
        label,
        provider: isWaha ? "waha" : "evolution",
        session: instance,
        synced: 0,
        error: msg,
      });
    }
  }

  return NextResponse.json({
    ok: errors.length === 0,
    synced,
    errors,
    perNumber,
    numbers_scanned: (numbers ?? []).length,
  });
}
