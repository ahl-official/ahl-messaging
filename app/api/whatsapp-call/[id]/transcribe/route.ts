// POST /api/whatsapp-call/[id]/transcribe
//
// Pulls the call's recording_url, ffmpeg→mp3, runs Groq Whisper, writes
// the transcript back onto whatsapp_calls.transcript. Matches the
// inbound voice-note pipeline (OpenAI Whisper was dropped — no credits).
//
// `id` is the wa_call_id (Meta identifier).

import { NextResponse, type NextRequest } from "next/server";
import { createServiceRoleClient } from "@/lib/supabase/server";
import { getCurrentMember } from "@/lib/team";
import { requireCredential } from "@/lib/credentials";
import { convertAudioForWhisper } from "@/lib/ffmpeg-convert";
import {
  fetchSupabaseUrl,
  publicSupabaseUrl,
  toPublicStorageUrl,
} from "@/lib/supabase/url";

export const runtime = "nodejs";
export const maxDuration = 90;

const GROQ_WHISPER_MODEL =
  (process.env.GROQ_WHISPER_MODEL || "").trim() || "whisper-large-v3-turbo";

/** Prefer LAN Kong for server-side download when the row still has the
 *  public HTTPS URL (or vice versa) — avoids hairpin timeouts. */
function recordingFetchUrl(url: string): string {
  const pub = publicSupabaseUrl();
  const internal = fetchSupabaseUrl();
  if (pub && internal && pub !== internal) {
    if (url.startsWith(pub)) return internal + url.slice(pub.length);
    if (url.startsWith(internal)) return url;
  }
  return toPublicStorageUrl(url) || url;
}

export async function POST(
  _request: NextRequest,
  { params }: { params: Promise<{ id: string }> },
) {
  const member = await getCurrentMember();
  if (!member)
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });

  const { id: waCallId } = await params;
  const admin = createServiceRoleClient();

  const { data: row } = await admin
    .from("whatsapp_calls")
    .select("recording_url, recording_mime, transcript, business_phone_number_id")
    .eq("wa_call_id", waCallId)
    .maybeSingle();
  if (!row) {
    return NextResponse.json({ error: "Call not found" }, { status: 404 });
  }
  if (row.transcript) {
    return NextResponse.json({ ok: true, transcript: row.transcript, cached: true });
  }
  if (!row.recording_url) {
    return NextResponse.json(
      { error: "No recording available for this call yet" },
      { status: 400 },
    );
  }

  let promptHint = "";
  if (row.business_phone_number_id) {
    const { data: cfg } = await admin
      .from("automation_configs")
      .select("transcription_prompt, call_transcribe_enabled")
      .eq("business_phone_number_id", row.business_phone_number_id)
      .maybeSingle();
    if (cfg && cfg.call_transcribe_enabled === false) {
      await admin
        .from("whatsapp_calls")
        .update({ transcript_status: "failed" })
        .eq("wa_call_id", waCallId);
      return NextResponse.json(
        { error: "Transcription is disabled for this number." },
        { status: 403 },
      );
    }
    promptHint = (cfg?.transcription_prompt as string | null)?.trim() || "";
  }

  await admin
    .from("whatsapp_calls")
    .update({ transcript_status: "pending" })
    .eq("wa_call_id", waCallId);

  let buffer: Buffer;
  let mime = (row.recording_mime as string) || "audio/webm";
  try {
    const dl = await fetch(recordingFetchUrl(row.recording_url), {
      cache: "no-store",
      signal: AbortSignal.timeout(30_000),
    });
    if (!dl.ok) throw new Error(`Audio fetch HTTP ${dl.status}`);
    if (dl.headers.get("content-type")) mime = dl.headers.get("content-type")!;
    buffer = Buffer.from(await dl.arrayBuffer());
  } catch (e) {
    await admin
      .from("whatsapp_calls")
      .update({ transcript_status: "failed" })
      .eq("wa_call_id", waCallId);
    return NextResponse.json(
      { error: e instanceof Error ? e.message : "Audio fetch failed" },
      { status: 502 },
    );
  }

  let apiKey: string;
  try {
    apiKey = await requireCredential("groq_api_key", "Groq API key");
  } catch (e) {
    return NextResponse.json(
      { error: e instanceof Error ? e.message : "Groq API key missing" },
      { status: 500 },
    );
  }

  const converted = await convertAudioForWhisper(buffer, mime);
  console.log(
    `[call-transcribe] ffmpeg converted=${converted.converted} bytes=${converted.buffer.length} mime=${converted.mime} model=${GROQ_WHISPER_MODEL}`,
  );

  const form = new FormData();
  form.append(
    "file",
    new Blob([new Uint8Array(converted.buffer)], { type: converted.mime }),
    converted.filename,
  );
  form.append("model", GROQ_WHISPER_MODEL);
  form.append("response_format", "json");
  form.append(
    "prompt",
    (
      promptHint ||
      "WhatsApp clinic call. Transcribe clearly. May be English or Hinglish."
    ).slice(0, 1000),
  );

  let transcript = "";
  try {
    const res = await fetch(
      "https://api.groq.com/openai/v1/audio/transcriptions",
      {
        method: "POST",
        headers: { Authorization: `Bearer ${apiKey}` },
        body: form,
        signal: AbortSignal.timeout(90_000),
      },
    );
    const raw = await res.text();
    if (!res.ok) {
      await admin
        .from("whatsapp_calls")
        .update({ transcript_status: "failed" })
        .eq("wa_call_id", waCallId);
      return NextResponse.json(
        { error: `Groq Whisper HTTP ${res.status}: ${raw.slice(0, 300)}` },
        { status: 502 },
      );
    }
    try {
      const parsed = JSON.parse(raw) as { text?: string };
      transcript = (parsed.text ?? "").trim();
    } catch {
      transcript = raw.trim();
    }
  } catch (e) {
    await admin
      .from("whatsapp_calls")
      .update({ transcript_status: "failed" })
      .eq("wa_call_id", waCallId);
    return NextResponse.json(
      { error: e instanceof Error ? e.message : "Whisper call failed" },
      { status: 502 },
    );
  }

  await admin
    .from("whatsapp_calls")
    .update({
      transcript: transcript || null,
      transcript_status: transcript ? "done" : "failed",
      // Heal mixed-content URLs written by older uploads.
      recording_url: toPublicStorageUrl(row.recording_url) || row.recording_url,
    })
    .eq("wa_call_id", waCallId);

  if (transcript) {
    void (async () => {
      try {
        const { chatCompletion } = await import("@/lib/openai");
        const result = await chatCompletion({
          model: "gpt-4o-mini",
          temperature: 0.3,
          maxTokens: 500,
          timeoutMs: 45_000,
          messages: [
            {
              role: "system",
              content:
                "Summarize this WhatsApp clinic call transcript. Use sections: Context, Pending, Unresolved, Next step. Short bullets only. No preamble.",
            },
            { role: "user", content: transcript.slice(0, 12_000) },
          ],
        });
        const summary = result.text.trim();
        if (!summary) return;
        await admin
          .from("whatsapp_calls")
          .update({
            ai_summary: summary,
            ai_summary_at: new Date().toISOString(),
          })
          .eq("wa_call_id", waCallId);
      } catch (e) {
        console.warn(
          "[call-transcribe] AI summary failed:",
          e instanceof Error ? e.message : e,
        );
      }
    })();
  }

  return NextResponse.json({ ok: true, transcript, cached: false });
}
