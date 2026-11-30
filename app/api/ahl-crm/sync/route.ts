// CRM → oneinbox stage/assignee sync.
//
// AHL: Firebase createLead/updateLead → brand "ahl" (default) + Task 2 drip enroll.
// Alchemane: Apps Script sheet onEdit → brand "alchemane" (no AHL drips).
//
//   POST /api/ahl-crm/sync
//   Authorization: Bearer <WEBHOOK_INTERNAL_TOKEN>
//   Body JSON:
//   {
//     "brand": "alchemane",          // optional; default "ahl"
//     "mobileNo": "9198…",
//     "leadUniqueId": "optional",
//     "leadStatus": "Warm Lead",
//     "assignedTo": "Aditi",
//     "assignedToEmail": "optional@…",
//     "clientName": "optional"
//   }

import { NextResponse, type NextRequest } from "next/server";
import { applyAhlCrmLeadToContacts } from "@/lib/ahl-crm-sync";
import { enrollDripsForLead } from "@/lib/drip";
import type { ParsedLsqLead } from "@/lib/lsq-webhook";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

function expectedToken(): string {
  return (process.env.WEBHOOK_INTERNAL_TOKEN || "").trim();
}

function tokenFromRequest(req: NextRequest, bodyToken: string): boolean {
  const expected = expectedToken();
  if (!expected) return false;
  const header = req.headers.get("authorization") || "";
  const bearer = header.replace(/^Bearer\s+/i, "").trim();
  if (bearer && bearer === expected) return true;
  if (bodyToken && bodyToken === expected) return true;
  return false;
}

export async function GET() {
  return NextResponse.json({
    ok: true,
    message:
      "CRM → oneinbox sync. Pass brand=ahl (default, + Task2 drips) or brand=alchemane.",
  });
}

export async function POST(req: NextRequest) {
  let body: Record<string, unknown> = {};
  try {
    body = (await req.json()) as Record<string, unknown>;
  } catch {
    return NextResponse.json({ error: "Invalid JSON" }, { status: 400 });
  }

  if (!tokenFromRequest(req, String(body.token ?? "").trim())) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  const mobileNo = (body.mobileNo as string) ?? null;
  const leadUniqueId = (body.leadUniqueId as string) ?? null;
  const leadStatus = (body.leadStatus as string) ?? null;
  const assignedTo = (body.assignedTo as string) ?? null;
  const assignedToEmail = (body.assignedToEmail as string) ?? null;
  const clientName = (body.clientName as string) ?? null;
  const brand = (body.brand as string) ?? "ahl";

  const result = await applyAhlCrmLeadToContacts({
    mobileNo,
    leadUniqueId,
    leadStatus,
    assignedTo,
    assignedToEmail,
    clientName,
    brand,
  });

  // Task 2 drips are AHL Messaging only — skip for Alchemane sheet sync.
  let dripsEnrolled = 0;
  const isAlchemane = result.brand === "alchemane";
  const mobileDigits = String(mobileNo ?? "").replace(/\D/g, "");
  if (!isAlchemane && mobileDigits.length >= 10 && leadStatus) {
    const lead: ParsedLsqLead = {
      mobile: mobileDigits,
      prospect_id: leadUniqueId ? String(leadUniqueId).trim() : null,
      stage: String(leadStatus).trim() || null,
      lead_number: leadUniqueId ? String(leadUniqueId).trim() : null,
      owner_name: assignedTo ? String(assignedTo).trim() : null,
      owner_email: assignedToEmail ? String(assignedToEmail).trim() : null,
      first_name: clientName ? String(clientName).trim() : null,
      source: "CRM",
      sub_source: null,
      platform: "WhatsApp",
      fields: {},
    };
    try {
      dripsEnrolled = await enrollDripsForLead(lead);
    } catch (e) {
      console.warn(
        "[ahl-crm-sync] drip enroll failed:",
        e instanceof Error ? e.message : e,
      );
    }
  }

  return NextResponse.json({
    ok: true,
    brand: result.brand,
    bpid: result.bpid,
    updated: result.updated,
    matchedIds: result.matchedIds,
    ensuredAhlMessaging: result.ensuredAhlMessaging,
    drips_enrolled: dripsEnrolled,
  });
}
