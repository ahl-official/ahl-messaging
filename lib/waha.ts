// WAHA outbound API adapter
// Maps Evolution-style calls to WAHA REST API

const getWahaBase = () =>
  (process.env.WAHA_SERVER_URL || "").replace(/\/$/, "");

const getWahaKey = () => process.env.WAHA_API_KEY || "";

function wahaHeaders(): Record<string, string> {
  // Do NOT set Connection / Keep-Alive — Node's undici fetch rejects them
  // with UND_ERR_INVALID_ARG in processHeader, and the send never reaches WAHA.
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
  };
  const key = getWahaKey().trim();
  if (key) headers["X-Api-Key"] = key;
  return headers;
}

function isConnReset(err: unknown): boolean {
  if (!err || typeof err !== "object") return false;
  const e = err as { code?: string; cause?: { code?: string }; message?: string };
  return (
    e.code === "ECONNRESET" ||
    e.cause?.code === "ECONNRESET" ||
    /ECONNRESET|UND_ERR_SOCKET/i.test(e.message ?? "")
  );
}

function errMessage(err: unknown): string {
  if (err instanceof Error) {
    const cause = (err as Error & { cause?: unknown }).cause;
    if (cause instanceof Error && cause.message) {
      return `${err.message}: ${cause.message}`;
    }
    return err.message;
  }
  return String(err);
}

/** fetch to WAHA with one ECONNRESET retry after 2s. */
async function wahaFetch(
  url: string,
  init?: RequestInit,
): Promise<Response> {
  let lastErr: unknown;
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      return await fetch(url, {
        ...init,
        headers: {
          ...wahaHeaders(),
          ...(init?.headers as Record<string, string> | undefined),
        },
      });
    } catch (err) {
      lastErr = err;
      if (attempt === 0 && isConnReset(err)) {
        await new Promise((r) => setTimeout(r, 2_000));
        continue;
      }
      throw new Error(`WAHA request failed: ${errMessage(err)}`);
    }
  }
  throw lastErr instanceof Error
    ? lastErr
    : new Error(`WAHA fetch failed: ${errMessage(lastErr)}`);
}

// Normalise phone number to WAHA chatId format
// Input: "919876543210" or "919876543210@s.whatsapp.net" or "919876543210@c.us"
// Output: "919876543210@c.us"
export function toWahaChatId(number: string): string {
  const clean = number.replace(/@.*$/, "").replace(/\D/g, "");
  return `${clean}@c.us`;
}

/**
 * Pull a stable WhatsApp message id out of a WAHA send/webhook payload.
 * Engines disagree on shape: top-level `id`, `key.id`, or `_data.key.id`.
 * Without this, outbound rows land with wa_message_id=null and stay on
 * one tick forever because message.ack can't match them.
 */
export function extractWahaMessageId(payload: unknown): string | null {
  if (!payload || typeof payload !== "object") return null;
  const p = payload as Record<string, unknown>;
  const top = p.id;
  if (typeof top === "string" && top.trim()) return top.trim();
  if (top && typeof top === "object") {
    const serialized = (top as { _serialized?: unknown })._serialized;
    if (typeof serialized === "string" && serialized.trim()) return serialized.trim();
  }
  const key = p.key as { id?: unknown } | undefined;
  if (typeof key?.id === "string" && key.id.trim()) return key.id.trim();
  const data = p._data as { key?: { id?: unknown }; Info?: { Id?: unknown } } | undefined;
  if (typeof data?.key?.id === "string" && data.key.id.trim()) return data.key.id.trim();
  if (typeof data?.Info?.Id === "string" && data.Info.Id.trim()) return data.Info.Id.trim();
  return null;
}

/**
 * WAHA ack values (docs): ERROR=-1, PENDING=0, SERVER=1, DEVICE=2, READ=3, PLAYED=4.
 * Prefer ackName when present — engines have shipped mismatched ints before.
 */
export function mapWahaAck(
  ack: unknown,
  ackName?: unknown,
): "sent" | "delivered" | "read" | "failed" | null {
  const name = typeof ackName === "string" ? ackName.toUpperCase() : "";
  if (name === "ERROR") return "failed";
  if (name === "PENDING" || name === "SERVER") return "sent";
  if (name === "DEVICE" || name === "DELIVERY_ACK") return "delivered";
  if (name === "READ" || name === "PLAYED") return "read";

  const n = typeof ack === "number" ? ack : Number(ack);
  if (!Number.isFinite(n)) return null;
  if (n < 0) return "failed";
  if (n <= 1) return "sent"; // 0=PENDING, 1=SERVER
  if (n === 2) return "delivered"; // DEVICE
  if (n >= 3) return "read"; // READ / PLAYED
  return null;
}

const STATUS_RANK: Record<string, number> = {
  failed: 0,
  sent: 1,
  delivered: 2,
  read: 3,
  played: 3,
};

/** Never downgrade ticks (e.g. late SERVER after DEVICE). */
export function isWahaStatusUpgrade(
  current: string | null | undefined,
  next: string,
): boolean {
  const a = STATUS_RANK[current || ""] ?? -1;
  const b = STATUS_RANK[next] ?? -1;
  return b > a;
}

async function parseWahaSendResult(
  res: Response,
  label: string,
): Promise<{ id: string }> {
  if (!res.ok) {
    const body = await res.text().catch(() => "");
    console.error(`[WAHA] ${label} failed:`, res.status, body.slice(0, 500));
    throw new Error(
      `WAHA ${label} HTTP ${res.status}${body ? `: ${body.slice(0, 200)}` : ""}`,
    );
  }
  const json = await res.json().catch(() => null);
  const id = extractWahaMessageId(json);
  if (!id) {
    console.error(
      `[WAHA] ${label} ok but no message id:`,
      JSON.stringify(json)?.slice(0, 500),
    );
    throw new Error(
      `WAHA ${label} returned no message id. Check the WAHA session / engine and retry.`,
    );
  }
  return { id };
}

// Send text message
export async function wahaSendText(
  session: string,
  number: string,
  text: string,
  replyToId?: string
): Promise<{ id: string }> {
  const res = await wahaFetch(`${getWahaBase()}/api/sendText`, {
    method: "POST",
    body: JSON.stringify({
      session,
      chatId: toWahaChatId(number),
      text,
      reply_to: replyToId || null,
      linkPreview: true,
    }),
  });
  return parseWahaSendResult(res, "sendText");
}

// Send image
export async function wahaSendImage(
  session: string,
  number: string,
  imageUrl: string,
  caption?: string
): Promise<{ id: string }> {
  const res = await wahaFetch(`${getWahaBase()}/api/sendImage`, {
    method: "POST",
    body: JSON.stringify({
      session,
      chatId: toWahaChatId(number),
      file: { url: imageUrl },
      caption: caption || "",
    }),
  });
  return parseWahaSendResult(res, "sendImage");
}

// Send file/document
export async function wahaSendFile(
  session: string,
  number: string,
  fileUrl: string,
  caption?: string
): Promise<{ id: string }> {
  const res = await wahaFetch(`${getWahaBase()}/api/sendFile`, {
    method: "POST",
    body: JSON.stringify({
      session,
      chatId: toWahaChatId(number),
      file: { url: fileUrl },
      caption: caption || "",
    }),
  });
  return parseWahaSendResult(res, "sendFile");
}

// Send voice note
export async function wahaSendVoice(
  session: string,
  number: string,
  audioUrl: string
): Promise<{ id: string }> {
  const res = await wahaFetch(`${getWahaBase()}/api/sendVoice`, {
    method: "POST",
    body: JSON.stringify({
      session,
      chatId: toWahaChatId(number),
      file: { url: audioUrl },
    }),
  });
  return parseWahaSendResult(res, "sendVoice");
}

// Get session status
export async function wahaGetSession(session: string): Promise<{
  status: string;
  me?: { id: string; pushName?: string };
} | null> {
  try {
    const res = await wahaFetch(`${getWahaBase()}/api/sessions/${session}`);
    if (!res.ok) return null;
    return await res.json();
  } catch (err) {
    console.error("[WAHA] getSession error:", err);
    return null;
  }
}

// Get QR code for session
export async function wahaGetQR(session: string): Promise<string | null> {
  try {
    const res = await wahaFetch(
      `${getWahaBase()}/api/${session}/auth/qr?format=raw`,
    );
    if (!res.ok) return null;
    const data = await res.json();
    return data.value || null;
  } catch (err) {
    console.error("[WAHA] getQR error:", err);
    return null;
  }
}

// Set webhook on a session
export async function wahaSetWebhook(
  session: string,
  webhookUrl: string
): Promise<boolean> {
  try {
    const res = await wahaFetch(`${getWahaBase()}/api/sessions/${session}`, {
      method: "PUT",
      body: JSON.stringify({
        config: {
          webhooks: [
            {
              url: webhookUrl,
              events: [
                "message",
                "message.any",
                "message.ack",
                "message.edited",
                "message.revoked",
                "session.status",
              ],
              hmac: null,
              retries: null,
              customHeaders: null,
            },
          ],
        },
      }),
    });
    return res.ok;
  } catch (err) {
    console.error("[WAHA] setWebhook error:", err);
    return false;
  }
}

// Mark messages as read
export async function wahaMarkRead(
  session: string,
  chatId: string
): Promise<boolean> {
  try {
    const res = await wahaFetch(
      `${getWahaBase()}/api/${session}/chats/${chatId}/messages/read`,
      {
        method: "POST",
        body: JSON.stringify({}),
      },
    );
    return res.ok;
  } catch (err) {
    console.error("[WAHA] markRead error:", err);
    return false;
  }
}

function resolveWahaChatId(numberOrChatId: string, messageId: string): string {
  const fromId = messageId.match(/^(?:true|false)_(.+@[^_]+)_(.+)$/);
  if (fromId?.[1]) return fromId[1];
  if (numberOrChatId.includes("@")) return numberOrChatId;
  return toWahaChatId(numberOrChatId);
}

/**
 * Delete / revoke a message (WAHA "delete for everyone" when within the
 * WhatsApp window). Path must URL-encode `@` in chatId and messageId.
 * Prefer chatId from the WAHA message id when it embeds one (`true_<jid>_…`).
 */
export async function wahaDeleteMessage(
  session: string,
  numberOrChatId: string,
  messageId: string,
): Promise<void> {
  const chatId = resolveWahaChatId(numberOrChatId, messageId);
  const encChat = encodeURIComponent(chatId);
  const encMsg = encodeURIComponent(messageId);
  const res = await wahaFetch(
    `${getWahaBase()}/api/${encodeURIComponent(session)}/chats/${encChat}/messages/${encMsg}`,
    { method: "DELETE" },
  );
  if (!res.ok) {
    const body = await res.text().catch(() => "");
    throw new Error(
      `WAHA delete HTTP ${res.status}${body ? `: ${body.slice(0, 200)}` : ""}`,
    );
  }
}

/** Edit outbound text / caption within WhatsApp's edit window. */
export async function wahaEditMessage(
  session: string,
  numberOrChatId: string,
  messageId: string,
  text: string,
): Promise<void> {
  const chatId = resolveWahaChatId(numberOrChatId, messageId);
  const encChat = encodeURIComponent(chatId);
  const encMsg = encodeURIComponent(messageId);
  const res = await wahaFetch(
    `${getWahaBase()}/api/${encodeURIComponent(session)}/chats/${encChat}/messages/${encMsg}`,
    {
      method: "PUT",
      body: JSON.stringify({ text, linkPreview: true }),
    },
  );
  if (!res.ok) {
    const body = await res.text().catch(() => "");
    throw new Error(
      `WAHA edit HTTP ${res.status}${body ? `: ${body.slice(0, 200)}` : ""}`,
    );
  }
}

export type WahaGroup = {
  /** Full JID, e.g. `120363...@g.us`. */
  id: string;
  /** Group subject / display name. */
  subject: string;
};

/**
 * List WhatsApp groups for a WAHA session.
 * GET /api/{session}/groups — paginated; we page until exhausted.
 */
export async function fetchWahaGroups(session: string): Promise<WahaGroup[]> {
  const out: WahaGroup[] = [];
  const pageSize = 50;
  let offset = 0;

  for (;;) {
    const url =
      `${getWahaBase()}/api/${encodeURIComponent(session)}/groups` +
      `?limit=${pageSize}&offset=${offset}&exclude=participants&sortBy=id&sortOrder=asc`;
    const res = await wahaFetch(url);
    if (!res.ok) {
      const body = await res.text().catch(() => "");
      throw new Error(
        `WAHA groups HTTP ${res.status}${body ? `: ${body.slice(0, 200)}` : ""}`,
      );
    }
    const data = (await res.json()) as unknown;
    const arr = Array.isArray(data)
      ? data
      : Array.isArray((data as { groups?: unknown })?.groups)
        ? ((data as { groups: unknown[] }).groups as unknown[])
        : [];

    for (const raw of arr) {
      const o = (raw ?? {}) as Record<string, unknown>;
      // Engines disagree: WEBJS uses id/subject; GOWS uses JID/Name.
      const id =
        (typeof o.id === "string" && o.id) ||
        (typeof o.Id === "string" && o.Id) ||
        (typeof o.JID === "string" && o.JID) ||
        (typeof o.jid === "string" && o.jid) ||
        "";
      const subject =
        (typeof o.subject === "string" && o.subject) ||
        (typeof o.Subject === "string" && o.Subject) ||
        (typeof o.name === "string" && o.name) ||
        (typeof o.Name === "string" && o.Name) ||
        "";
      if (!id.includes("@g.us")) continue;
      out.push({ id, subject });
    }

    if (arr.length < pageSize) break;
    offset += pageSize;
    // Safety cap — don't spin forever on a bad server.
    if (offset > 5_000) break;
  }

  return out;
}

/** Digits-only group / chat id from a WAHA JID (`1203…@g.us` → `1203…`). */
export function wahaJidToWaId(jid: string): string {
  return jid.replace(/@.*/, "").replace(/\D/g, "");
}

// Health check
export async function wahaHealth(): Promise<boolean> {
  try {
    const res = await wahaFetch(`${getWahaBase()}/health`);
    return res.ok;
  } catch {
    return false;
  }
}
