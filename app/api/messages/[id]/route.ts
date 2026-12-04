// DELETE /api/messages/[id]?scope=me|everyone
//
// scope=me       — Delete for me: soft-delete locally only (inbox tombstone).
// scope=everyone — Delete for everyone: revoke on Evolution/WAHA when
//                  possible, then soft-delete locally. Meta Cloud API has
//                  no revoke; we still soft-delete and return a warning.
//
// Soft-delete sets deleted_at; the row stays so thread order is preserved
// and the UI renders a tombstone.

import { NextResponse, type NextRequest } from "next/server";
import { createServerClient, createServiceRoleClient } from "@/lib/supabase/server";
import { deleteSentMessage } from "@/lib/whatsapp";
import { deleteMessage as evolutionDeleteMessage, waIdToJid } from "@/lib/evolution";
import { wahaDeleteMessage } from "@/lib/waha";
import { getCurrentEffectivePermissions } from "@/lib/permissions";
import { numberAllowed } from "@/lib/permission-types";

export const runtime = "nodejs";

export async function DELETE(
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

  const scopeParam = (request.nextUrl.searchParams.get("scope") || "everyone").toLowerCase();
  const scope = scopeParam === "me" ? "me" : "everyone";

  const admin = createServiceRoleClient();
  const { data: msg } = await admin
    .from("messages")
    .select(
      "id, contact_id, direction, wa_message_id, business_phone_number_id, deleted_at",
    )
    .eq("id", id)
    .maybeSingle();
  if (!msg) return NextResponse.json({ error: "Message not found" }, { status: 404 });
  if (msg.deleted_at) {
    return NextResponse.json({ ok: true, already_deleted: true, scope });
  }

  // Delete for everyone is outbound-only (matches WhatsApp).
  // Delete for me works on inbound or outbound.
  if (scope === "everyone" && msg.direction !== "outbound") {
    return NextResponse.json(
      { error: "Delete for everyone only works on your own messages." },
      { status: 400 },
    );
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

  let providerWarning: string | null = null;

  if (scope === "everyone" && msg.wa_message_id) {
    const { data: contact } = await admin
      .from("contacts")
      .select("wa_id")
      .eq("id", msg.contact_id)
      .maybeSingle();
    if (contact?.wa_id) {
      const { data: providerRow } = await admin
        .from("business_numbers")
        .select("provider, evolution_instance_name, evolution_api_key")
        .eq("phone_number_id", msg.business_phone_number_id ?? "")
        .maybeSingle();

      const bpid = msg.business_phone_number_id ?? "";
      const isWaha =
        providerRow?.provider === "waha" || bpid.startsWith("waha:");
      const isEvolution =
        providerRow?.provider === "evolution" &&
        !!providerRow?.evolution_instance_name &&
        !!providerRow?.evolution_api_key &&
        !isWaha;

      try {
        if (isWaha) {
          const session =
            providerRow?.evolution_instance_name ||
            (bpid.startsWith("waha:") ? bpid.slice("waha:".length) : "");
          if (!session) throw new Error("WAHA session not configured");
          await wahaDeleteMessage(session, contact.wa_id, msg.wa_message_id);
        } else if (isEvolution) {
          await evolutionDeleteMessage({
            instanceName: providerRow!.evolution_instance_name!,
            apiKey: providerRow!.evolution_api_key!,
            remoteJid: waIdToJid(contact.wa_id),
            messageId: msg.wa_message_id,
            fromMe: true,
          });
        } else {
          await deleteSentMessage(
            contact.wa_id,
            msg.wa_message_id,
            msg.business_phone_number_id ?? undefined,
          );
        }
      } catch (e) {
        providerWarning = e instanceof Error ? e.message : "Provider delete failed";
      }
    }
  }

  const { data: updated, error: uErr } = await admin
    .from("messages")
    .update({
      deleted_at: new Date().toISOString(),
    })
    .eq("id", id)
    .select("*")
    .single();
  if (uErr) return NextResponse.json({ error: uErr.message }, { status: 500 });

  return NextResponse.json({
    ok: true,
    scope,
    message: updated,
    meta_warning: providerWarning,
  });
}
