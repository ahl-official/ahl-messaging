/** Ticket workspace settings (prefix + auto-ack). */

import { getAppSetting, setAppSetting } from "@/lib/app-settings";

export const TICKET_SETTINGS_KEY = "ticket_workspace_settings";

export type TicketWorkspaceSettings = {
  /** Display prefix e.g. AHL → tickets shown as AHL-1042 (id still UUID). */
  ticket_prefix: string;
  /** Optional WhatsApp ack when a ticket is created from a customer message. */
  auto_ack_enabled: boolean;
  auto_ack_message: string;
  /** When true, outbound replies while a ticket is open are noted on the ticket. */
  auto_attach_replies: boolean;
};

export const DEFAULT_TICKET_SETTINGS: TicketWorkspaceSettings = {
  ticket_prefix: "TKT",
  auto_ack_enabled: false,
  auto_ack_message:
    "We've opened a support ticket for your request. Our team will get back to you shortly.",
  auto_attach_replies: true,
};

export function parseTicketSettings(
  raw: string | null | undefined,
): TicketWorkspaceSettings {
  if (!raw?.trim()) return { ...DEFAULT_TICKET_SETTINGS };
  try {
    const parsed = JSON.parse(raw) as Partial<TicketWorkspaceSettings>;
    return {
      ticket_prefix:
        typeof parsed.ticket_prefix === "string" && parsed.ticket_prefix.trim()
          ? parsed.ticket_prefix.trim().slice(0, 12)
          : DEFAULT_TICKET_SETTINGS.ticket_prefix,
      auto_ack_enabled: parsed.auto_ack_enabled === true,
      auto_ack_message:
        typeof parsed.auto_ack_message === "string" &&
        parsed.auto_ack_message.trim()
          ? parsed.auto_ack_message.trim().slice(0, 1000)
          : DEFAULT_TICKET_SETTINGS.auto_ack_message,
      auto_attach_replies: parsed.auto_attach_replies !== false,
    };
  } catch {
    return { ...DEFAULT_TICKET_SETTINGS };
  }
}

export async function getTicketSettings(): Promise<TicketWorkspaceSettings> {
  const raw = await getAppSetting(TICKET_SETTINGS_KEY);
  return parseTicketSettings(raw);
}

export async function setTicketSettings(
  settings: TicketWorkspaceSettings,
): Promise<void> {
  await setAppSetting(TICKET_SETTINGS_KEY, JSON.stringify(settings));
}

export function formatTicketRef(
  settings: TicketWorkspaceSettings,
  ticketId: string,
  shortCode?: number | null,
): string {
  const prefix = settings.ticket_prefix || "TKT";
  if (shortCode != null && Number.isFinite(shortCode)) {
    return `${prefix}-${shortCode}`;
  }
  return `${prefix}-${ticketId.slice(0, 8).toUpperCase()}`;
}
