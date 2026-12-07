// In-process STT for inbound WhatsApp voice notes.
// Called from the Meta webhook (no HTTP hop to localhost — that was
// silently failing so media_url saved but transcript/kick never ran).
// Pipeline: WhatsApp OGG/Opus → ffmpeg (16 kHz mono MP3) → Groq Whisper
// (whisper-large-v3-turbo). OpenAI Whisper was dropped (no credits);
// Groq free tier covers short WA notes.

import { createServiceRoleClient } from "@/lib/supabase/server";
import { getCredential, requireCredential } from "@/lib/credentials";
import { convertAudioForWhisper } from "@/lib/ffmpeg-convert";

const GROQ_WHISPER_MODEL =
  (process.env.GROQ_WHISPER_MODEL || "").trim() || "whisper-large-v3-turbo";

export type TranscribeResult =
  | { ok: true; transcript: string; cached: boolean }
  | { ok: false; error: string; status?: number };

/** Keep fire-and-forget STT work reachable after the webhook returns. */
const g = globalThis as typeof globalThis & {
  __oneinboxPendingTranscribe?: Set<Promise<unknown>>;
};
export function trackPendingTranscribe(p: Promise<unknown>) {
  const set = (g.__oneinboxPendingTranscribe ??= new Set());
  set.add(p);
  void p.finally(() => set.delete(p));
}

/**
 * Download (or recover) audio for a message, ffmpeg→mp3, run Groq Whisper,
 * write transcript+content, then kick trigger/AI with the spoken text.
 */
export async function transcribeInboundAudioMessage(
  messageId: string,
  opts?: {
    kickIfCached?: boolean;
    /** Skip re-fetch when webhook already downloaded the voice bytes. */
    audioBytes?: Buffer | ArrayBuffer | Uint8Array;
    audioMime?: string;
  },
): Promise<TranscribeResult> {
  const admin = createServiceRoleClient();
  const { data: msg } = await admin
    .from("messages")
    .select(
      "id, type, media_url, media_mime_type, content, transcript, contact_id",
    )
    .eq("id", messageId)
    .maybeSingle();
  if (!msg) return { ok: false, error: "Message not found", status: 404 };

  if (msg.transcript) {
    if (opts?.kickIfCached) {
      const cached = String(msg.transcript);
      let names: string[] = [];
      if (msg.contact_id) {
        const { data: c } = await admin
          .from("contacts")
          .select("name, profile_name")
          .eq("id", msg.contact_id)
          .maybeSingle();
        names = [c?.name, c?.profile_name]
          .map((s) => String(s ?? "").trim())
          .filter(Boolean);
      }
      await kickWithTranscript(
        admin,
        messageId,
        cached,
        msg.media_url as string | null,
        { unclearVoice: isLikelyNameHallucination(cached, names) },
      );
    }
    return { ok: true, transcript: String(msg.transcript), cached: true };
  }

  let mediaUrl = (msg.media_url as string | null) ?? null;
  let mime =
    String(opts?.audioMime || msg.media_mime_type || "audio/ogg")
      .split(";")[0]
      .trim() || "audio/ogg";

  let buffer: Buffer | null = null;
  if (opts?.audioBytes) {
    buffer = Buffer.isBuffer(opts.audioBytes)
      ? opts.audioBytes
      : Buffer.from(new Uint8Array(opts.audioBytes as ArrayBufferLike));
  }

  if (!buffer) {
    if (!mediaUrl) {
      const recovered = await recoverMediaUrl(admin, messageId, mime);
      if (recovered) {
        mediaUrl = recovered.url;
        mime = recovered.mime;
      }
    }
    if (!mediaUrl) {
      return { ok: false, error: "Message has no media_url to transcribe", status: 400 };
    }

    try {
      const dl = await fetch(mediaUrl, {
        cache: "no-store",
        signal: AbortSignal.timeout(20_000),
      });
      if (!dl.ok) {
        return {
          ok: false,
          error: `Audio fetch failed (HTTP ${dl.status})`,
          status: 502,
        };
      }
      const ct = dl.headers.get("content-type");
      if (ct) mime = ct.split(";")[0].trim() || mime;
      buffer = Buffer.from(await dl.arrayBuffer());
    } catch (e) {
      return {
        ok: false,
        error: e instanceof Error ? e.message : "Audio fetch error",
        status: 502,
      };
    }
  }

  let apiKey: string;
  try {
    apiKey = await requireCredential("groq_api_key", "Groq API key");
  } catch (e) {
    return {
      ok: false,
      error: e instanceof Error ? e.message : "Groq API key missing",
      status: 500,
    };
  }

  // ffmpeg: WhatsApp voice (ogg/opus) → compact mp3 Whisper accepts reliably.
  const converted = await convertAudioForWhisper(buffer, mime);
  console.log(
    `[transcribe] ffmpeg converted=${converted.converted} bytes=${converted.buffer.length} mime=${converted.mime} model=${GROQ_WHISPER_MODEL}`,
  );

  const form = new FormData();
  form.append(
    "file",
    new Blob([new Uint8Array(converted.buffer)], { type: converted.mime }),
    converted.filename,
  );
  form.append("model", GROQ_WHISPER_MODEL);
  form.append("response_format", "json");
  // Domain vocabulary bias — short WA notes otherwise hallucinate names /
  // silence as random tokens. Keep Hinglish + clinic terms in the prompt.
  form.append(
    "prompt",
    [
      "WhatsApp voice note for American Hairline / Alchemane hair clinic CRM.",
      "Transcribe exactly what was said. English or Hinglish.",
      "Common phrases: hair patch, hair system, hair transplant, wig, topper,",
      "extensions, price, pricing, cost, kitna, kitne, consultation, booking,",
      "appointment, call, Mumbai, Bangalore, Delhi, Hyderabad, Pune, Navi Mumbai,",
      "refund, photos, before after, density, base, lace.",
      "Do not invent a person name if the audio is about hair or price.",
    ].join(" "),
  );
  form.append("temperature", "0");

  let transcript = "";
  try {
    const res = await fetch(
      "https://api.groq.com/openai/v1/audio/transcriptions",
      {
        method: "POST",
        headers: { Authorization: `Bearer ${apiKey}` },
        body: form,
        signal: AbortSignal.timeout(45_000),
      },
    );
    const raw = await res.text();
    if (!res.ok) {
      return {
        ok: false,
        error: `Groq Whisper HTTP ${res.status}: ${raw.slice(0, 300)}`,
        status: 502,
      };
    }
    try {
      transcript = String(
        (JSON.parse(raw) as { text?: string }).text ?? "",
      ).trim();
    } catch {
      transcript = raw.trim();
    }
  } catch (e) {
    return {
      ok: false,
      error: e instanceof Error ? e.message : "Groq Whisper call failed",
      status: 502,
    };
  }

  // Short / noisy notes often Whisper-hallucinate the contact's display
  // name (e.g. "Herbuespice" instead of "hair patch price"). Detect that
  // before we kick the bot with garbage text.
  let contactNames: string[] = [];
  if (msg.contact_id) {
    const { data: c } = await admin
      .from("contacts")
      .select("name, profile_name")
      .eq("id", msg.contact_id)
      .maybeSingle();
    contactNames = [c?.name, c?.profile_name]
      .map((s) => String(s ?? "").trim())
      .filter(Boolean);
  }
  const hallucinatedName = isLikelyNameHallucination(transcript, contactNames);
  if (hallucinatedName) {
    console.warn(
      `[transcribe] likely name hallucination for msg=${messageId}: "${transcript}" ≈ contact name`,
    );
  }

  const prevContent = String(msg.content ?? "").trim();
  const displayTranscript = hallucinatedName
    ? `${transcript} [unclear — may be misheard]`
    : transcript;
  const merged = prevContent
    ? `${prevContent}\n\n[voice note] ${displayTranscript}`
    : `[voice note] ${displayTranscript}`;

  await admin
    .from("messages")
    .update({ transcript: transcript || null, content: merged || null })
    .eq("id", messageId);

  if (transcript) {
    await kickWithTranscript(admin, messageId, transcript, mediaUrl, {
      unclearVoice: hallucinatedName,
    });
  }

  return { ok: true, transcript, cached: false };
}

/** Normalize for fuzzy name compare. */
function normName(s: string): string {
  return s.toLowerCase().replace(/[^a-z0-9]+/g, "");
}

/**
 * True when Whisper likely invented the contact's WhatsApp name from a
 * short/noisy clip instead of the real spoken words.
 */
export function isLikelyNameHallucination(
  transcript: string,
  contactNames: string[],
): boolean {
  const raw = transcript.trim().replace(/[.…]+$/g, "").trim();
  if (!raw) return true;
  const t = normName(raw);
  if (t.length < 3) return true;
  // Single short token with no spaces → often a name hallucination.
  const singleToken = !/\s/.test(raw) && raw.length <= 28;
  for (const n of contactNames) {
    const nn = normName(n);
    if (!nn || nn.length < 3) continue;
    if (t === nn) return true;
    if (singleToken && (nn.includes(t) || t.includes(nn))) return true;
    // High overlap (e.g. Herbuespice vs HerbsSpice)
    const shorter = t.length <= nn.length ? t : nn;
    const longer = t.length <= nn.length ? nn : t;
    if (shorter.length >= 5 && longer.includes(shorter)) return true;
  }
  return false;
}

async function recoverMediaUrl(
  admin: ReturnType<typeof createServiceRoleClient>,
  messageId: string,
  fallbackMime: string,
): Promise<{ url: string; mime: string } | null> {
  const { data: full } = await admin
    .from("messages")
    .select("raw_payload, business_phone_number_id")
    .eq("id", messageId)
    .maybeSingle();
  const raw = (full?.raw_payload ?? {}) as {
    audio?: { id?: string; url?: string; mime_type?: string };
  };
  const mediaId = String(raw.audio?.id ?? "").trim();
  const payloadUrl = String(raw.audio?.url ?? "").trim();
  const bpid = String(full?.business_phone_number_id ?? "").trim();
  if (!mediaId || !bpid) return null;

  try {
    const { resolveCredsForPhoneNumberId } = await import("@/lib/portfolios");
    const { getApiVersion } = await import("@/lib/whatsapp");
    const { normalizeMime, uploadMediaBytes } = await import("@/lib/storage");
    const creds = await resolveCredsForPhoneNumberId(bpid);
    const token = creds?.access_token;
    if (!token) return null;
    const apiVersion = await getApiVersion();

    let downloadUrl = payloadUrl;
    let mime = normalizeMime(raw.audio?.mime_type ?? fallbackMime) || "audio/ogg";
    if (!downloadUrl) {
      const metaRes = await fetch(
        `https://graph.facebook.com/${apiVersion}/${mediaId}?fields=url,mime_type`,
        { headers: { Authorization: `Bearer ${token}` }, cache: "no-store" },
      );
      if (metaRes.ok) {
        const meta = (await metaRes.json()) as { url?: string; mime_type?: string };
        downloadUrl = String(meta.url ?? "").trim();
        if (meta.mime_type) mime = normalizeMime(meta.mime_type) || mime;
      }
    }
    if (!downloadUrl) return null;

    const dlRes = await fetch(downloadUrl, {
      headers: { Authorization: `Bearer ${token}` },
      cache: "no-store",
      signal: AbortSignal.timeout(20_000),
    });
    if (!dlRes.ok) return null;
    const bytes = await dlRes.arrayBuffer();
    const { publicUrl } = await uploadMediaBytes(bytes, {
      mime,
      folder: "inbound",
      suggestedName: mediaId,
    });
    await admin
      .from("messages")
      .update({ media_url: publicUrl, media_mime_type: mime })
      .eq("id", messageId);
    return { url: publicUrl, mime };
  } catch (e) {
    console.warn(
      "[transcribe] media recover failed:",
      e instanceof Error ? e.message : e,
    );
    return null;
  }
}

async function kickWithTranscript(
  admin: ReturnType<typeof createServiceRoleClient>,
  messageId: string,
  transcript: string,
  mediaUrl: string | null,
  opts?: { unclearVoice?: boolean },
): Promise<void> {
  const { data: refreshed } = await admin
    .from("messages")
    .select("contact_id, media_url")
    .eq("id", messageId)
    .maybeSingle();
  const contactId = refreshed?.contact_id as string | undefined;
  if (!contactId) return;

  const { data: contact } = await admin
    .from("contacts")
    .select("wa_id, business_phone_number_id")
    .eq("id", contactId)
    .maybeSingle();
  const waId = String(contact?.wa_id ?? "").trim();
  const bpid = String(contact?.business_phone_number_id ?? "").trim();

  // Unclear / name-hallucinated voice → ask them to type; do NOT feed the
  // bogus name into the off-topic classifier (that produced "I can only
  // talk about hair loss…" for a pricing question).
  if (opts?.unclearVoice && waId && bpid) {
    try {
      const { sendTextMessage } = await import("@/lib/whatsapp");
      const clarify =
        "Sorry — I couldn't catch that voice note clearly. Please type your question (e.g. hair patch price, booking, consultation).";
      await sendTextMessage(waId.replace(/\D/g, ""), clarify, bpid || undefined);
      await admin.from("messages").insert({
        contact_id: contactId,
        wa_id: waId,
        direction: "outbound",
        type: "text",
        content: clarify,
        status: "sent",
        timestamp: new Date().toISOString(),
        business_phone_number_id: bpid || null,
      });
    } catch (e) {
      console.warn(
        "[transcribe] unclear-voice clarify failed:",
        e instanceof Error ? e.message : e,
      );
    }
    return;
  }

  if (waId && bpid) {
    const { kickInboundAutomation } = await import("@/lib/kick-inbound-automation");
    await kickInboundAutomation({
      contactId,
      waId,
      bpid,
      inboundText: transcript,
      inboundType: "audio",
      inboundMediaUrl: (refreshed?.media_url as string | null) ?? mediaUrl,
    });
    return;
  }

  const internalToken = await getCredential("webhook_internal_token");
  if (!internalToken) return;
  const origin = process.env.NEXT_PUBLIC_APP_URL || "http://127.0.0.1:3001";
  await fetch(`${origin}/api/automation/process`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      contact_id: contactId,
      trigger_message_id: messageId,
      token: internalToken,
    }),
  }).catch((e) => {
    console.error(
      "[transcribe] automation trigger failed:",
      e instanceof Error ? e.message : e,
    );
  });
}
