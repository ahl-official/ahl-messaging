import { NextRequest, NextResponse } from "next/server";
import { createServiceRoleClient } from "@/lib/supabase/server";
import {
  extractWahaMessageId,
  isWahaStatusUpgrade,
  mapWahaAck,
} from "@/lib/waha";

// WAHA sends one message per webhook call, not arrays like Evolution
// This handler normalises WAHA payloads and processes them

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function POST(
  req: NextRequest,
  { params }: { params: Promise<{ session: string }> },
) {
  const { session } = await params;

  let body: Record<string, unknown>;
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ ok: true });
  }

  const event = body.event as string;
  const payload = body.payload as Record<string, unknown> | undefined;

  if (!event || !payload) {
    return NextResponse.json({ ok: true });
  }

  const supabase = createServiceRoleClient();

  // Look up the business number by WAHA session name
  const { data: bizNumber } = await supabase
    .from("business_numbers")
    .select(
      "phone_number_id, display_phone_number, evolution_instance_name, verified_name, nickname",
    )
    .eq("evolution_instance_name", session)
    .in("provider", ["evolution", "waha"])
    .single();

  if (!bizNumber) {
    console.error(`[WAHA webhook] No business number found for session: ${session}`);
    return NextResponse.json({ ok: true });
  }

  const bpid = bizNumber.phone_number_id;
  // Labels that belong to OUR WhatsApp session/pipe — never store these
  // as the customer contact name (outbound echoes send them as pushName).
  const pipeNameSet = new Set(
    [
      session,
      bizNumber.evolution_instance_name,
      bizNumber.verified_name,
      bizNumber.nickname,
    ]
      .map((v) => (typeof v === "string" ? v.trim() : ""))
      .filter(Boolean)
      .map((v) => v.toLowerCase()),
  );

  // Handle each WAHA event type
  switch (event) {
    case "session.status": {
      // WAHA: { status: "WORKING"|"STOPPED"|"FAILED", me: { id, pushName } }
      const status = payload.status as string;
      const me = payload.me as { id?: string; pushName?: string } | undefined;

      const connectionState =
        status === "WORKING"
          ? "open"
          : status === "STOPPED" || status === "FAILED"
            ? "close"
            : "connecting";

      await supabase
        .from("business_numbers")
        .update({
          evolution_connection_state: connectionState,
          evolution_last_state_at: new Date().toISOString(),
          ...(me?.id ? { evolution_jid: me.id } : {}),
          ...(me?.pushName ? { verified_name: me.pushName } : {}),
        })
        .eq("phone_number_id", bpid);

      if (connectionState === "close") {
        await supabase.from("evolution_disconnects").insert({
          business_phone_number_id: bpid,
          reason_code: 0,
          occurred_at: new Date().toISOString(),
        });
      }
      break;
    }

    case "message":
    case "message.any": {
      // WAHA inbound message
      // payload: { id, timestamp, from, fromMe, to, body, hasMedia, ack, ackName }
      const fromMe = payload.fromMe as boolean;
      const from = payload.from as string;
      const to = payload.to as string;
      const body_text = payload.body as string | undefined;
      const msgId = payload.id as string;
      const timestamp = payload.timestamp as number;
      const hasMedia = payload.hasMedia as boolean;

      // Skip messages sent by us (fromMe) unless it's message.any and we want outbound tracking
      if (event === "message" && fromMe) break;

      // Skip broadcasts / newsletters. Groups (@g.us) are ingested below.
      if (from?.includes("@broadcast") || from?.includes("@newsletter")) {
        break;
      }
      if (to?.includes("@broadcast") || to?.includes("@newsletter")) {
        break;
      }

      // WAHA sometimes sends @lid (Linked Device ID) instead of real phone number
      // Real phone number is in _data.Info.SenderAlt for inbound
      // or _data.Info.RecipientAlt for outbound
      const rawData = payload._data as Record<string, unknown> | undefined;
      const info = rawData?.Info as Record<string, unknown> | undefined;

      // Edit protocol frames must not become new bubbles — that looked like
      // an "edit loop" in the inbox. Handle via message.edited instead.
      const editedMessageId =
        (payload.editedMessageId as string | undefined) ||
        (typeof (rawData as { editedMessageId?: string } | undefined)
          ?.editedMessageId === "string"
          ? (rawData as { editedMessageId: string }).editedMessageId
          : undefined);
      const protocolType = (() => {
        const msg = rawData?.message as Record<string, unknown> | undefined;
        const proto = msg?.protocolMessage as Record<string, unknown> | undefined;
        const t = proto?.type ?? (rawData as { secretEncType?: unknown } | undefined)?.secretEncType;
        return typeof t === "string" ? t.toUpperCase() : typeof t === "number" ? String(t) : "";
      })();
      if (
        editedMessageId ||
        /MESSAGE_EDIT|EDIT/i.test(protocolType)
      ) {
        if (editedMessageId && body_text) {
          await applyEditedBody(supabase, editedMessageId, body_text);
        }
        break;
      }

      function extractPhone(jid: string | undefined): string {
        if (!jid) return "";
        return jid.replace(/@.*$/, "").replace(/\D/g, "");
      }

      const chatJid = fromMe ? to || from : from;
      const isGroup = Boolean(
        chatJid?.includes("@g.us") ||
          to?.includes("@g.us") ||
          from?.includes("@g.us"),
      );

      let contactWaId: string;
      if (isGroup) {
        // Group chat id is on `from` (inbound) or `to` (outbound).
        const groupJid = fromMe
          ? to?.includes("@g.us")
            ? to
            : from
          : from?.includes("@g.us")
            ? from
            : to;
        contactWaId = extractPhone(groupJid);
      } else if (fromMe) {
        // Outbound — the contact is the recipient
        const recipientAlt = info?.RecipientAlt as string | undefined;
        contactWaId = extractPhone(recipientAlt || to);
      } else {
        // Inbound — the contact is the sender
        // Prefer SenderAlt (real phone) over from (which may be @lid)
        const senderAlt = info?.SenderAlt as string | undefined;
        const fromPhone = from?.includes("@lid") ? senderAlt : from;
        contactWaId = extractPhone(fromPhone || from);
      }

      if (!contactWaId) break;

      // pushName rules (same as Evolution ingest):
      //  - INBOUND 1:1 → customer's WhatsApp display name → profile_name
      //  - OUTBOUND → OUR pipe/session name — never write onto the contact
      //  - GROUP → pushName is the participant, not the group subject
      const rawPushName = (
        (payload.pushName || info?.PushName) as string | undefined
      )?.trim();
      const customerPushName =
        !isGroup &&
        !fromMe &&
        rawPushName &&
        !pipeNameSet.has(rawPushName.toLowerCase())
          ? rawPushName
          : undefined;

      const now = new Date().toISOString();
      const msgTimestamp = timestamp
        ? new Date(timestamp * 1000).toISOString()
        : now;

      // Upsert contact, then SELECT — PostgREST upsert+select can omit the
      // row on conflict, leaving contact.id undefined for later updates.
      await supabase.from("contacts").upsert(
        {
          wa_id: contactWaId,
          business_phone_number_id: bpid,
          last_message_at: msgTimestamp,
          last_message_preview: body_text?.slice(0, 200) || "",
          last_message_direction: fromMe ? "outbound" : "inbound",
          ...(isGroup ? { is_group: true } : {}),
          ...(customerPushName ? { profile_name: customerPushName } : {}),
        },
        {
          onConflict: "wa_id,business_phone_number_id",
          ignoreDuplicates: false,
        },
      );
      const { data: contact } = await supabase
        .from("contacts")
        .select("id, unread_count, name, profile_name")
        .eq("wa_id", contactWaId)
        .eq("business_phone_number_id", bpid)
        .single();

      if (!contact) break;

      // Repair rows already poisoned by outbound pipe names sitting in
      // name / profile_name. `name` is operator-owned otherwise — only
      // clear it when it clearly matches our pipe label.
      if (customerPushName) {
        const pollutedName = isPipeLabel(
          contact.name as string | null,
          pipeNameSet,
        );
        const pollutedProfile = isPipeLabel(
          contact.profile_name as string | null,
          pipeNameSet,
        );
        if (pollutedName || pollutedProfile) {
          await supabase
            .from("contacts")
            .update({
              ...(pollutedName ? { name: null } : {}),
              profile_name: customerPushName,
            })
            .eq("id", contact.id);
        }
      }

      // Update unread count for inbound messages
      if (!fromMe) {
        await supabase
          .from("contacts")
          .update({ unread_count: (contact.unread_count || 0) + 1 })
          .eq("id", contact.id);

        // Optimistic New Lead so the list isn't blank before CRM sync.
        // Groups are not CRM leads.
        if (!isGroup) {
          void supabase
            .from("contacts")
            .update({ lsq_stage: "New Lead" })
            .eq("id", contact.id)
            .is("lsq_stage", null);
        }
      }

      // Auto-create lead in AHL Firebase CRM for new inbound 1:1 contacts
      if (!fromMe && !isGroup && contact) {
        try {
          const { ahlEnsureLeadForContact } = await import("@/lib/ahl-crm");
          await ahlEnsureLeadForContact(supabase, {
            contactId: contact.id,
            mobileNo: contactWaId,
            clientName: customerPushName || undefined,
          });
        } catch (e) {
          console.error(
            "[waha-webhook] ahl-crm import/ensure failed:",
            e instanceof Error ? e.message : e,
          );
        }

        // Mirror LSQ stage + assignee (same as Meta webhook ensure-lead).
        const token = (process.env.WEBHOOK_INTERNAL_TOKEN || "").trim();
        if (token) {
          const origin =
            process.env.INTERNAL_TICK_BASE ||
            `http://127.0.0.1:${process.env.PORT || "3001"}`;
          void fetch(`${origin}/api/lsq/ensure-lead`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ contact_id: contact.id, token }),
          }).catch((e) => {
            console.error(
              "[waha-webhook] LSQ ensure-lead failed:",
              e instanceof Error ? e.message : e,
            );
          });
        }
      }

      // Determine message type
      let msgType = "text";
      if (hasMedia) {
        const mimeType = (payload.mimetype as string) || "";
        if (mimeType.startsWith("image/")) msgType = "image";
        else if (mimeType.startsWith("video/")) msgType = "video";
        else if (mimeType.startsWith("audio/")) msgType = "audio";
        else msgType = "document";
      }

      const resolvedMsgId = extractWahaMessageId(payload) || msgId;
      const inboundAck = mapWahaAck(payload.ack, payload.ackName);
      const initialStatus = fromMe
        ? inboundAck && inboundAck !== "failed"
          ? inboundAck
          : "sent"
        : null;

      // Outbound echo from WAHA: if /api/send-message already inserted a
      // row with wa_message_id=null (older bug / race), stitch the real
      // id onto that row so later message.ack events can upgrade ticks.
      if (fromMe && resolvedMsgId && body_text) {
        const since = new Date(Date.now() - 5 * 60_000).toISOString();
        const { data: orphan } = await supabase
          .from("messages")
          .select("id, status")
          .eq("contact_id", contact.id)
          .eq("direction", "outbound")
          .is("wa_message_id", null)
          .eq("content", body_text)
          .gte("timestamp", since)
          .order("timestamp", { ascending: false })
          .limit(1)
          .maybeSingle();
        if (orphan?.id) {
          const next =
            initialStatus && isWahaStatusUpgrade(orphan.status, initialStatus)
              ? initialStatus
              : orphan.status || initialStatus || "sent";
          await supabase
            .from("messages")
            .update({
              wa_message_id: resolvedMsgId,
              status: next,
              raw_payload: payload,
            })
            .eq("id", orphan.id);
          break;
        }
      }

      // Insert message
      await supabase.from("messages").upsert(
        {
          wa_message_id: resolvedMsgId,
          contact_id: contact.id,
          business_phone_number_id: bpid,
          direction: fromMe ? "outbound" : "inbound",
          type: msgType,
          content: body_text || null,
          status: initialStatus,
          timestamp: msgTimestamp,
          wa_id: contactWaId,
          // Inbound: customer pushName. Outbound: our pipe name is fine
          // as the sender label on the message row.
          sender_name: (!fromMe ? customerPushName : rawPushName) || null,
          raw_payload: payload,
        },
        { onConflict: "wa_message_id", ignoreDuplicates: true },
      );

      // ignoreDuplicates skips updates — still bump ticks when WAHA
      // re-echoes an outbound with a higher ack (helps blue ✓✓).
      if (fromMe && resolvedMsgId && inboundAck && inboundAck !== "failed") {
        const { data: existingOut } = await supabase
          .from("messages")
          .select("id, status, contact_id, timestamp")
          .eq("wa_message_id", resolvedMsgId)
          .maybeSingle();
        if (
          existingOut &&
          isWahaStatusUpgrade(existingOut.status, inboundAck)
        ) {
          await supabase
            .from("messages")
            .update({ status: inboundAck })
            .eq("id", existingOut.id);
          await maybeMirrorContactStatus(
            supabase,
            existingOut.contact_id,
            existingOut.timestamp,
            inboundAck,
          );
        }
      }

      // Trigger flows + AI — 1:1 inbound only (not groups).
      // Previously we only stamped automation_pending_at and waited for
      // the ~30s sweep, which made every WAHA flow reply feel delayed.
      if (!fromMe && !isGroup) {
        // AI-flag inbound questions (Periskope parity) — look up the
        // row we just upserted and mark it when the heuristic matches.
        void (async () => {
          try {
            const { data: row } = await supabase
              .from("messages")
              .select("id")
              .eq("wa_message_id", resolvedMsgId)
              .maybeSingle();
            const { maybeAiFlagInboundMessage } = await import(
              "@/lib/message-flagging"
            );
            await maybeAiFlagInboundMessage(supabase, {
              messageId: row?.id,
              contactId: contact.id,
              content: body_text || null,
              contactWaId: contactWaId ?? null,
            });
          } catch {
            /* ignore */
          }
        })();

        const isAudio =
          msgType === "audio" ||
          ((payload.mimetype as string) || "").startsWith("audio/");
        if (!isAudio) {
          const { kickInboundAutomation } = await import("@/lib/kick-inbound-automation");
          void kickInboundAutomation({
            contactId: contact.id,
            waId: contactWaId,
            bpid,
            inboundText: (body_text || "").trim(),
            inboundType: msgType,
            inboundMediaUrl: null,
          }).catch((e) => {
            console.error(
              "[waha-webhook] kickInboundAutomation failed:",
              e instanceof Error ? e.message : e,
            );
          });
        } else {
          await supabase
            .from("contacts")
            .update({ automation_pending_at: now })
            .eq("id", contact.id);
        }
      }

      break;
    }

    case "message.ack": {
      // WAHA docs: ERROR=-1, PENDING=0, SERVER=1, DEVICE=2, READ=3, PLAYED=4
      // Prefer ackName; ints alone have drifted across engines.
      const msgId = extractWahaMessageId(payload);
      const newStatus = mapWahaAck(payload.ack, payload.ackName);
      if (!msgId || !newStatus) break;
      await applyAckStatus(supabase, msgId, newStatus);
      break;
    }

    case "message.edited": {
      // payload.editedMessageId is usually the bare hex id; body/newBody is text.
      const bare =
        (payload.editedMessageId as string | undefined) ||
        (payload.messageId as string | undefined) ||
        null;
      const newBody =
        (payload.body as string | undefined) ||
        (payload.newBody as string | undefined) ||
        null;
      if (bare && newBody) {
        await applyEditedBody(supabase, bare, newBody);
      }
      break;
    }

    case "message.revoked": {
      // WAHA: message deleted by sender
      const key = payload.key as { id?: string } | undefined;
      const msgId = (payload.id as string) || key?.id;
      if (msgId) {
        await supabase
          .from("messages")
          .update({ deleted_at: new Date().toISOString() })
          .eq("wa_message_id", msgId);
      }
      break;
    }

    default:
      // Log unhandled events for debugging
      console.log(
        `[WAHA webhook] Unhandled event: ${event} for session: ${session}`,
      );
  }

  return NextResponse.json({ ok: true });
}

/** Keep contact-list ticks in sync when the latest outbound upgrades. */
async function maybeMirrorContactStatus(
  supabase: ReturnType<typeof createServiceRoleClient>,
  contactId: string | null | undefined,
  messageTimestamp: string | null | undefined,
  status: string,
): Promise<void> {
  if (!contactId || !messageTimestamp) return;
  const { data: contactRow } = await supabase
    .from("contacts")
    .select("id, last_message_at")
    .eq("id", contactId)
    .maybeSingle();
  if (!contactRow?.last_message_at) return;
  if (
    new Date(contactRow.last_message_at).getTime() !==
    new Date(messageTimestamp).getTime()
  ) {
    return;
  }
  await supabase
    .from("contacts")
    .update({ last_message_status: status })
    .eq("id", contactId);
}

function isPipeLabel(
  value: string | null | undefined,
  pipeNameSet: Set<string>,
): boolean {
  const v = value?.trim();
  if (!v) return false;
  return pipeNameSet.has(v.toLowerCase());
}

async function findMessageByWaId(
  supabase: ReturnType<typeof createServiceRoleClient>,
  msgId: string,
): Promise<{
  id: string;
  status: string | null;
  contact_id: string;
  timestamp: string;
  content: string | null;
  original_content: string | null;
} | null> {
  const { data: exact } = await supabase
    .from("messages")
    .select("id, status, contact_id, timestamp, content, original_content")
    .eq("wa_message_id", msgId)
    .maybeSingle();
  if (exact) return exact;

  const bare = msgId.includes("_") ? msgId.split("_").pop() : msgId;
  if (!bare) return null;
  const { data: fuzzy } = await supabase
    .from("messages")
    .select("id, status, contact_id, timestamp, content, original_content, wa_message_id")
    .like("wa_message_id", `%_${bare}`)
    .order("timestamp", { ascending: false })
    .limit(1)
    .maybeSingle();
  return fuzzy ?? null;
}

async function applyAckStatus(
  supabase: ReturnType<typeof createServiceRoleClient>,
  msgId: string,
  newStatus: string,
): Promise<void> {
  const existing = await findMessageByWaId(supabase, msgId);
  if (!existing) return;
  if (!isWahaStatusUpgrade(existing.status, newStatus)) return;
  await supabase
    .from("messages")
    .update({ status: newStatus })
    .eq("id", existing.id);
  await maybeMirrorContactStatus(
    supabase,
    existing.contact_id,
    existing.timestamp,
    newStatus,
  );
}

async function applyEditedBody(
  supabase: ReturnType<typeof createServiceRoleClient>,
  editedMessageId: string,
  newBody: string,
): Promise<void> {
  const existing = await findMessageByWaId(supabase, editedMessageId);
  if (!existing) return;
  if ((existing.content || "") === newBody) return;
  await supabase
    .from("messages")
    .update({
      content: newBody,
      edited_at: new Date().toISOString(),
      original_content: existing.original_content ?? existing.content,
    })
    .eq("id", existing.id);
}
