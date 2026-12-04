// POST /api/messages/[id]/retry
//
// Resend a failed outbound message (WhatsApp "Retry"). Supports text and
// media that still has a reachable media_url. On success we soft-delete
// the failed row (tombstone) and return the new message so the inbox
// shows a fresh bubble with ticks.

import { NextResponse, type NextRequest } from "next/server";
import { createServerClient, createServiceRoleClient } from "@/lib/supabase/server";
import { getCurrentEffectivePermissions } from "@/lib/permissions";
import { numberAllowed } from "@/lib/permission-types";

export const runtime = "nodejs";

export async function POST(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> },
) {
  const supabase = await createServerClient();
  const {
    data: { user },
  } = await supabase.auth.getUser();
  if (!user) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });

  const { id } = await params;
  if (!id) return NextResponse.json({ error: "message id required" }, { status: 400 });

  const admin = createServiceRoleClient();
  const { data: msg } = await admin
    .from("messages")
    .select(
      "id, contact_id, direction, type, content, media_url, media_mime_type, status, business_phone_number_id, deleted_at, reply_to_wa_message_id, reply_to_content, reply_to_direction",
    )
    .eq("id", id)
    .maybeSingle();
  if (!msg) return NextResponse.json({ error: "Message not found" }, { status: 404 });
  if (msg.direction !== "outbound") {
    return NextResponse.json({ error: "Only outbound messages can be retried." }, { status: 400 });
  }
  if (msg.status !== "failed") {
    return NextResponse.json({ error: "Only failed messages can be retried." }, { status: 400 });
  }
  if (msg.deleted_at) {
    return NextResponse.json({ error: "This message was deleted." }, { status: 400 });
  }

  if (msg.business_phone_number_id) {
    const ctx = await getCurrentEffectivePermissions();
    if (
      ctx &&
      ctx.member.role !== "owner" &&
      !numberAllowed(ctx.perms, msg.business_phone_number_id)
    ) {
      return NextResponse.json(
        { error: "Forbidden — number not in your allowed list" },
        { status: 403 },
      );
    }
  }

  const { data: contact } = await admin
    .from("contacts")
    .select("id, wa_id, business_phone_number_id")
    .eq("id", msg.contact_id)
    .maybeSingle();
  if (!contact?.wa_id) {
    return NextResponse.json({ error: "Contact not found" }, { status: 404 });
  }

  type SendBody = Record<string, unknown>;
  let sendBody: SendBody;

  const mediaTypes = new Set(["image", "video", "audio", "document", "sticker"]);
  if (msg.type === "text" || msg.type === "button" || msg.type === "interactive") {
    const text = (msg.content || "").trim();
    if (!text) {
      return NextResponse.json({ error: "Nothing to retry — empty text." }, { status: 400 });
    }
    sendBody = {
      contact_id: contact.id,
      wa_id: contact.wa_id,
      kind: "text",
      text,
      reply_to_wa_message_id: msg.reply_to_wa_message_id,
      reply_to_content: msg.reply_to_content,
      reply_to_direction: msg.reply_to_direction,
    };
  } else if (mediaTypes.has(msg.type)) {
    const mediaUrl = (msg.media_url || "").trim();
    if (!mediaUrl.startsWith("http")) {
      return NextResponse.json(
        { error: "Can't retry this media — no public media URL on the failed message." },
        { status: 400 },
      );
    }
    const mediaKind =
      msg.type === "image" || msg.type === "sticker"
        ? "image"
        : msg.type === "video"
          ? "video"
          : msg.type === "audio"
            ? "audio"
            : "document";
    sendBody = {
      contact_id: contact.id,
      wa_id: contact.wa_id,
      kind: "media",
      media_url: mediaUrl,
      media_kind: mediaKind,
      media_mime: msg.media_mime_type || undefined,
      caption: msg.content || undefined,
      reply_to_wa_message_id: msg.reply_to_wa_message_id,
      reply_to_content: msg.reply_to_content,
      reply_to_direction: msg.reply_to_direction,
    };
  } else {
    return NextResponse.json(
      { error: `Retry not supported for type "${msg.type}".` },
      { status: 400 },
    );
  }

  // Always hit the local Node process over HTTP — never the public
  // https origin. Using request.nextUrl.origin caused
  // ERR_SSL_WRONG_VERSION_NUMBER behind nginx (HTTPS→HTTP mismatch).
  const origin =
    (process.env.INTERNAL_TICK_BASE || "").trim() ||
    `http://127.0.0.1:${process.env.PORT || "3001"}`;
  const cookie = request.headers.get("cookie") || "";
  const res = await fetch(`${origin.replace(/\/$/, "")}/api/send-message`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      cookie,
    },
    body: JSON.stringify(sendBody),
  });
  const json = (await res.json().catch(() => ({}))) as {
    error?: string;
    message?: Record<string, unknown>;
  };
  if (!res.ok) {
    return NextResponse.json(
      { error: json.error || `Retry send failed (HTTP ${res.status})` },
      { status: res.status >= 400 ? res.status : 502 },
    );
  }

  // Hide the failed bubble so the thread shows the new send.
  await admin
    .from("messages")
    .update({ deleted_at: new Date().toISOString() })
    .eq("id", id);

  return NextResponse.json({
    ok: true,
    message: json.message ?? null,
    replaced_failed_id: id,
  });
}
