// POST /api/whatsapp-call/[id]/summary
// Generate (or return cached) AI summary of a call transcript.
// [id] = wa_call_id (same as /transcribe).

import { NextResponse, type NextRequest } from "next/server";
import { createServiceRoleClient } from "@/lib/supabase/server";
import { getCurrentMember } from "@/lib/team";
import { chatCompletion } from "@/lib/openai";

export const runtime = "nodejs";
export const maxDuration = 60;

const CALL_SUMMARY_SYSTEM = `You are a CRM assistant for American Hairline. You are given the transcript of a WhatsApp voice call between a clinic agent and a patient/lead.

Write an ops-ready call summary an agent can absorb in about 10 seconds. Use EXACTLY these section headers:

Context
- What the call was about and the client's main concern.

Pending
- Follow-ups the agent still owes after this call.

Unresolved
- Open questions or complaints not closed on the call.

Next step
- One concrete next action (who / what / when if known).

Rules:
- 1–3 short bullets per section. Use "None" if empty.
- No preamble or closing line outside these sections.
- Never invent details not in the transcript.
- Plain, simple English.`;

export async function POST(
  _request: NextRequest,
  { params }: { params: Promise<{ id: string }> },
) {
  const member = await getCurrentMember();
  if (!member) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });

  const { id: waCallId } = await params;
  if (!waCallId) return NextResponse.json({ error: "id is required" }, { status: 400 });

  const admin = createServiceRoleClient();
  const { data: row, error } = await admin
    .from("whatsapp_calls")
    .select("id, wa_call_id, transcript, ai_summary, ai_summary_at")
    .eq("wa_call_id", waCallId)
    .maybeSingle();

  if (error) return NextResponse.json({ error: error.message }, { status: 500 });
  if (!row) return NextResponse.json({ error: "Call not found" }, { status: 404 });

  if (row.ai_summary) {
    return NextResponse.json({
      ok: true,
      summary: row.ai_summary,
      cached: true,
      ai_summary_at: row.ai_summary_at,
    });
  }

  const transcript = (row.transcript as string | null)?.trim();
  if (!transcript) {
    return NextResponse.json(
      { error: "No transcript yet — transcribe the recording first." },
      { status: 400 },
    );
  }

  try {
    const result = await chatCompletion({
      model: "gpt-4o-mini",
      temperature: 0.3,
      maxTokens: 500,
      timeoutMs: 45_000,
      messages: [
        { role: "system", content: CALL_SUMMARY_SYSTEM },
        {
          role: "user",
          content: `Call transcript:\n\n${transcript.slice(0, 12_000)}`,
        },
      ],
    });
    const summary = result.text.trim();
    const now = new Date().toISOString();
    await admin
      .from("whatsapp_calls")
      .update({ ai_summary: summary || null, ai_summary_at: now })
      .eq("wa_call_id", waCallId);

    return NextResponse.json({
      ok: true,
      summary,
      cached: false,
      ai_summary_at: now,
    });
  } catch (e) {
    return NextResponse.json(
      { error: e instanceof Error ? e.message : "Summary failed" },
      { status: 502 },
    );
  }
}
