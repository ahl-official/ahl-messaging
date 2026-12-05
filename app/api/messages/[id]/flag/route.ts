// POST /api/messages/[id]/flag  body: { flagged: boolean }
// Toggle a Periskope-style follow-up flag on one message. Also keeps
// contacts.is_flagged in sync (true if any message on the contact is
// flagged, or the chat-level flag was set independently).

import { NextResponse, type NextRequest } from "next/server";
import { getCurrentMember } from "@/lib/team";
import { createServiceRoleClient } from "@/lib/supabase/server";

export const runtime = "nodejs";

export async function POST(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> },
) {
  const member = await getCurrentMember();
  if (!member) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });

  const { id } = await params;
  if (!id) return NextResponse.json({ error: "id is required" }, { status: 400 });

  let body: { flagged?: boolean };
  try {
    body = (await request.json()) as { flagged?: boolean };
  } catch {
    return NextResponse.json({ error: "Bad JSON" }, { status: 400 });
  }
  if (typeof body.flagged !== "boolean") {
    return NextResponse.json({ error: "flagged must be a boolean" }, { status: 400 });
  }

  const admin = createServiceRoleClient();
  const { data: msg, error: findErr } = await admin
    .from("messages")
    .select("id, contact_id, is_flagged")
    .eq("id", id)
    .maybeSingle();
  if (findErr) return NextResponse.json({ error: findErr.message }, { status: 500 });
  if (!msg) return NextResponse.json({ error: "Message not found" }, { status: 404 });

  const flagged = body.flagged;
  const { data: updated, error: updErr } = await admin
    .from("messages")
    .update({
      is_flagged: flagged,
      flagged_source: flagged ? "manual" : null,
      flagged_at: flagged ? new Date().toISOString() : null,
    })
    .eq("id", id)
    .select("id, contact_id, is_flagged, flagged_source, flagged_at")
    .maybeSingle();
  if (updErr) return NextResponse.json({ error: updErr.message }, { status: 500 });

  // Refresh chat-level flag: any remaining flagged message → contact flagged.
  const { count } = await admin
    .from("messages")
    .select("id", { count: "exact", head: true })
    .eq("contact_id", msg.contact_id)
    .eq("is_flagged", true);

  const stillFlagged = (count ?? 0) > 0;
  await admin
    .from("contacts")
    .update({
      is_flagged: stillFlagged,
      flagged_at: stillFlagged ? new Date().toISOString() : null,
    })
    .eq("id", msg.contact_id);

  return NextResponse.json({
    ok: true,
    message: updated,
    contact_is_flagged: stillFlagged,
  });
}
