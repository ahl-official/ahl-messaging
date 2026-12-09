import { NextResponse, type NextRequest } from "next/server";
import { getCurrentMember, isAtLeast } from "@/lib/team";
import {
  DEFAULT_TICKET_SETTINGS,
  getTicketSettings,
  setTicketSettings,
  type TicketWorkspaceSettings,
} from "@/lib/ticket-settings";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET() {
  const member = await getCurrentMember();
  if (!member) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }
  const settings = await getTicketSettings();
  return NextResponse.json({ settings, defaults: DEFAULT_TICKET_SETTINGS });
}

export async function PUT(request: NextRequest) {
  const member = await getCurrentMember();
  if (!member) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }
  if (!isAtLeast(member.role, "admin")) {
    return NextResponse.json({ error: "Admin only" }, { status: 403 });
  }
  let body: Partial<TicketWorkspaceSettings>;
  try {
    body = (await request.json()) as Partial<TicketWorkspaceSettings>;
  } catch {
    return NextResponse.json({ error: "Bad JSON" }, { status: 400 });
  }
  const current = await getTicketSettings();
  const next: TicketWorkspaceSettings = {
    ticket_prefix:
      typeof body.ticket_prefix === "string" && body.ticket_prefix.trim()
        ? body.ticket_prefix.trim().slice(0, 12)
        : current.ticket_prefix,
    auto_ack_enabled:
      body.auto_ack_enabled === undefined
        ? current.auto_ack_enabled
        : Boolean(body.auto_ack_enabled),
    auto_ack_message:
      typeof body.auto_ack_message === "string" && body.auto_ack_message.trim()
        ? body.auto_ack_message.trim().slice(0, 1000)
        : current.auto_ack_message,
    auto_attach_replies:
      body.auto_attach_replies === undefined
        ? current.auto_attach_replies
        : Boolean(body.auto_attach_replies),
  };
  await setTicketSettings(next);
  return NextResponse.json({ settings: next });
}
