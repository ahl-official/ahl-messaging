"use client";

import { useEffect, useState } from "react";
import { Flag, Loader2, Ticket, Users } from "lucide-react";
import type { Contact } from "@/lib/types";
import { CreateTicketModal } from "@/components/CreateTicketModal";
import { cn } from "@/lib/utils";

/** Ops strip for WhatsApp groups treated as accounts — with actions. */
export function GroupOpsCard({
  contact,
  onContactPatched,
}: {
  contact: Contact;
  onContactPatched?: (patch: Partial<Contact>) => void;
}) {
  const [openTickets, setOpenTickets] = useState<number | null>(null);
  const [loading, setLoading] = useState(false);
  const [flagBusy, setFlagBusy] = useState(false);
  const [ticketOpen, setTicketOpen] = useState(false);

  useEffect(() => {
    if (!contact.is_group) return;
    let cancelled = false;
    setLoading(true);
    void (async () => {
      try {
        const res = await fetch(
          `/api/tickets?scope=all&contact_id=${encodeURIComponent(contact.id)}`,
          { cache: "no-store" },
        );
        const json = (await res.json()) as {
          tickets?: Array<{ status: string }>;
        };
        if (cancelled) return;
        const open = (json.tickets ?? []).filter(
          (t) => !["resolved", "closed"].includes(t.status),
        ).length;
        setOpenTickets(open);
      } catch {
        if (!cancelled) setOpenTickets(null);
      } finally {
        if (!cancelled) setLoading(false);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [contact.id, contact.is_group, ticketOpen]);

  if (!contact.is_group) return null;

  const waitMins = contact.last_message_at
    ? Math.max(
        0,
        Math.round(
          (Date.now() - new Date(contact.last_message_at).getTime()) / 60_000,
        ),
      )
    : null;
  const waiting =
    contact.last_message_direction === "inbound" && waitMins != null;

  async function toggleFlag() {
    setFlagBusy(true);
    try {
      const next = !contact.is_flagged;
      const res = await fetch(`/api/contacts/${contact.id}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          is_flagged: next,
          flagged_at: next ? new Date().toISOString() : null,
        }),
      });
      if (res.ok) {
        onContactPatched?.({
          is_flagged: next,
          flagged_at: next ? new Date().toISOString() : null,
        } as Partial<Contact>);
      }
    } finally {
      setFlagBusy(false);
    }
  }

  return (
    <div className="border-b px-4 py-3">
      <div className="mb-2 inline-flex items-center gap-1.5 text-[10px] font-semibold uppercase tracking-wider text-muted-foreground">
        <Users className="h-3 w-3" />
        Group account
      </div>
      <div className="grid grid-cols-3 gap-2">
        <div className="rounded-lg border bg-secondary/20 px-2 py-1.5">
          <div className="text-[10px] text-muted-foreground">Wait</div>
          <div className="text-xs font-semibold tabular-nums">
            {waiting ? `${waitMins}m` : "—"}
          </div>
        </div>
        <div className="rounded-lg border bg-secondary/20 px-2 py-1.5">
          <div className="inline-flex items-center gap-1 text-[10px] text-muted-foreground">
            <Flag className="h-2.5 w-2.5" /> Important
          </div>
          <div className="text-xs font-semibold">
            {contact.is_flagged ? "Flagged" : "—"}
          </div>
        </div>
        <div className="rounded-lg border bg-secondary/20 px-2 py-1.5">
          <div className="inline-flex items-center gap-1 text-[10px] text-muted-foreground">
            <Ticket className="h-2.5 w-2.5" /> Tickets
          </div>
          <div className="text-xs font-semibold tabular-nums">
            {loading ? (
              <Loader2 className="h-3 w-3 animate-spin" />
            ) : (
              (openTickets ?? "—")
            )}
          </div>
        </div>
      </div>
      <div className="mt-2 flex flex-wrap gap-1.5">
        <button
          type="button"
          disabled={flagBusy}
          onClick={() => void toggleFlag()}
          className={cn(
            "inline-flex items-center gap-1 rounded-md border px-2 py-1 text-[11px] font-medium hover:bg-secondary/40 disabled:opacity-50",
            contact.is_flagged && "border-amber-300 bg-amber-50 text-amber-900",
          )}
        >
          {flagBusy ? (
            <Loader2 className="h-3 w-3 animate-spin" />
          ) : (
            <Flag className="h-3 w-3" />
          )}
          {contact.is_flagged ? "Unflag important" : "Mark important"}
        </button>
        <button
          type="button"
          onClick={() => setTicketOpen(true)}
          className="inline-flex items-center gap-1 rounded-md border px-2 py-1 text-[11px] font-medium hover:bg-secondary/40"
        >
          <Ticket className="h-3 w-3" />
          Create ticket
        </button>
        <a
          href="/tickets"
          className="inline-flex items-center gap-1 rounded-md border px-2 py-1 text-[11px] font-medium hover:bg-secondary/40"
        >
          Open tickets board
        </a>
      </div>

      {ticketOpen ? (
        <CreateTicketModal
          onClose={() => setTicketOpen(false)}
          onCreated={() => {
            setTicketOpen(false);
            setOpenTickets((n) => (n == null ? 1 : n + 1));
          }}
          defaultContactId={contact.id}
          defaultBusinessPhoneNumberId={contact.business_phone_number_id}
          defaultTitle={`Group: ${contact.name || contact.profile_name || "WhatsApp group"}`}
        />
      ) : null}
    </div>
  );
}
