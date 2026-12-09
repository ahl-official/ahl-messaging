// GET /api/contacts/:id/case-history
// Consolidated spine: tickets (+ status changes), flagged msgs, calls, notes.

import { NextResponse, type NextRequest } from "next/server";
import { getCurrentMember } from "@/lib/team";
import { createServiceRoleClient } from "@/lib/supabase/server";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

type CaseEvent = {
  id: string;
  type:
    | "ticket_created"
    | "ticket_resolved"
    | "ticket_status"
    | "ticket_comment"
    | "flagged_message"
    | "call"
    | "note";
  at: string;
  title: string;
  summary: string | null;
  meta?: Record<string, unknown>;
};

export async function GET(
  _request: NextRequest,
  ctx: { params: Promise<{ id: string }> },
) {
  const member = await getCurrentMember();
  if (!member) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });

  const { id: contactId } = await ctx.params;
  const admin = createServiceRoleClient();

  const [ticketsRes, notesRes, callsRes, flaggedRes] = await Promise.all([
    admin
      .from("tickets")
      .select(
        "id, title, description, status, priority, created_at, updated_at, resolved_at, closed_at",
      )
      .eq("contact_id", contactId)
      .order("created_at", { ascending: false })
      .limit(100),
    admin
      .from("contact_notes")
      .select("id, body, created_at, created_by")
      .eq("contact_id", contactId)
      .order("created_at", { ascending: false })
      .limit(50),
    admin
      .from("whatsapp_calls")
      .select(
        "id, start_at, end_at, direction, status, duration_seconds, ai_summary, transcript",
      )
      .eq("contact_id", contactId)
      .order("start_at", { ascending: false })
      .limit(50),
    admin
      .from("messages")
      .select("id, content, timestamp, is_flagged, flagged_source, flagged_at")
      .eq("contact_id", contactId)
      .eq("is_flagged", true)
      .order("timestamp", { ascending: false })
      .limit(40),
  ]);

  const events: CaseEvent[] = [];
  const tickets = ticketsRes.data ?? [];
  const ticketIds = tickets.map((t) => t.id as string);

  for (const t of tickets) {
    events.push({
      id: `ticket-created-${t.id}`,
      type: "ticket_created",
      at: t.created_at as string,
      title: t.title as string,
      summary: (t.description as string | null)?.slice(0, 240) ?? null,
      meta: {
        ticket_id: t.id,
        status: t.status,
        priority: t.priority,
      },
    });
    if (t.resolved_at || t.status === "resolved" || t.status === "closed") {
      const at =
        (t.resolved_at as string | null) ||
        (t.closed_at as string | null) ||
        (t.updated_at as string);
      const createdMs = new Date(t.created_at as string).getTime();
      const resolvedMs = new Date(at).getTime();
      const minutes =
        Number.isFinite(createdMs) && Number.isFinite(resolvedMs)
          ? Math.max(0, Math.round((resolvedMs - createdMs) / 60_000))
          : null;
      events.push({
        id: `ticket-resolved-${t.id}`,
        type: "ticket_resolved",
        at,
        title: `Resolved: ${t.title}`,
        summary:
          minutes != null ? `Time to resolve: ${minutes} min` : null,
        meta: { ticket_id: t.id, status: t.status, resolution_minutes: minutes },
      });
    }
  }

  if (ticketIds.length > 0) {
    const { data: comments } = await admin
      .from("ticket_comments")
      .select("id, ticket_id, body, kind, created_at")
      .in("ticket_id", ticketIds)
      .order("created_at", { ascending: false })
      .limit(120);
    for (const c of comments ?? []) {
      if (c.kind === "comment") {
        events.push({
          id: `ticket-comment-${c.id}`,
          type: "ticket_comment",
          at: c.created_at as string,
          title: "Ticket comment",
          summary: (c.body as string).slice(0, 240),
          meta: { ticket_id: c.ticket_id },
        });
      } else {
        events.push({
          id: `ticket-status-${c.id}`,
          type: "ticket_status",
          at: c.created_at as string,
          title: String(c.body).slice(0, 120),
          summary: null,
          meta: { ticket_id: c.ticket_id, kind: c.kind },
        });
      }
    }
  }

  for (const n of notesRes.data ?? []) {
    events.push({
      id: `note-${n.id}`,
      type: "note",
      at: n.created_at as string,
      title: "Note",
      summary: String(n.body ?? "").slice(0, 240),
      meta: { note_id: n.id },
    });
  }

  for (const call of callsRes.data ?? []) {
    const summary =
      (call.ai_summary as string | null)?.slice(0, 240) ||
      (call.transcript as string | null)?.slice(0, 160) ||
      null;
    events.push({
      id: `call-${call.id}`,
      type: "call",
      at: (call.start_at as string) || new Date().toISOString(),
      title: `Call · ${call.direction ?? "unknown"} · ${call.status ?? ""}`.trim(),
      summary,
      meta: {
        call_id: call.id,
        duration_seconds: call.duration_seconds,
      },
    });
  }

  for (const m of flaggedRes.data ?? []) {
    events.push({
      id: `flag-${m.id}`,
      type: "flagged_message",
      at:
        (m.flagged_at as string | null) ||
        (m.timestamp as string) ||
        new Date().toISOString(),
      title: `Flagged message${m.flagged_source === "ai" ? " (AI)" : ""}`,
      summary: (m.content as string | null)?.slice(0, 240) ?? null,
      meta: { message_id: m.id, source: m.flagged_source },
    });
  }

  events.sort(
    (a, b) => new Date(b.at).getTime() - new Date(a.at).getTime(),
  );

  return NextResponse.json({
    contact_id: contactId,
    events: events.slice(0, 200),
    counts: {
      tickets: tickets.length,
      open_tickets: tickets.filter(
        (t) => !["resolved", "closed"].includes(String(t.status)),
      ).length,
      calls: (callsRes.data ?? []).length,
      notes: (notesRes.data ?? []).length,
      flagged_messages: (flaggedRes.data ?? []).length,
    },
  });
}
