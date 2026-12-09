"use client";

import { useCallback, useEffect, useState } from "react";
import {
  Flag,
  Loader2,
  MessageSquareText,
  Phone,
  StickyNote,
  Ticket,
} from "lucide-react";
import { cn } from "@/lib/utils";

type CaseEvent = {
  id: string;
  type: string;
  at: string;
  title: string;
  summary: string | null;
  meta?: Record<string, unknown>;
};

type Counts = {
  tickets: number;
  open_tickets: number;
  calls: number;
  notes: number;
  flagged_messages: number;
};

function iconFor(type: string) {
  if (type.startsWith("ticket")) return Ticket;
  if (type === "call") return Phone;
  if (type === "note") return StickyNote;
  if (type === "flagged_message") return Flag;
  return MessageSquareText;
}

export function CaseHistoryTimeline({ contactId }: { contactId: string }) {
  const [events, setEvents] = useState<CaseEvent[]>([]);
  const [counts, setCounts] = useState<Counts | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const res = await fetch(`/api/contacts/${contactId}/case-history`, {
        cache: "no-store",
      });
      const json = (await res.json()) as {
        events?: CaseEvent[];
        counts?: Counts;
        error?: string;
      };
      if (!res.ok) throw new Error(json.error ?? `HTTP ${res.status}`);
      setEvents(json.events ?? []);
      setCounts(json.counts ?? null);
    } catch (e) {
      setError(e instanceof Error ? e.message : "Failed to load");
      setEvents([]);
    } finally {
      setLoading(false);
    }
  }, [contactId]);

  useEffect(() => {
    void load();
  }, [load]);

  return (
    <div className="space-y-3">
      <div className="flex items-center justify-between gap-2">
        <div className="text-[10px] font-semibold uppercase tracking-wider text-muted-foreground">
          Case history
        </div>
        {counts ? (
          <div className="text-[10px] tabular-nums text-muted-foreground">
            {counts.open_tickets} open · {counts.tickets} tickets ·{" "}
            {counts.calls} calls
          </div>
        ) : null}
      </div>

      {loading ? (
        <div className="flex items-center gap-2 text-[11px] text-muted-foreground">
          <Loader2 className="h-3 w-3 animate-spin" /> Loading…
        </div>
      ) : null}
      {error ? (
        <div className="text-[11px] text-destructive">{error}</div>
      ) : null}

      {!loading && events.length === 0 ? (
        <div className="text-[11px] text-muted-foreground">
          No tickets, calls, notes, or flagged messages yet.
        </div>
      ) : null}

      <ul className="space-y-2">
        {events.map((ev) => {
          const Icon = iconFor(ev.type);
          return (
            <li
              key={ev.id}
              className="relative rounded-lg border bg-secondary/20 px-2.5 py-2"
            >
              <div className="flex items-start gap-2">
                <span
                  className={cn(
                    "mt-0.5 inline-flex h-5 w-5 shrink-0 items-center justify-center rounded-full bg-background ring-1 ring-border",
                    ev.type === "ticket_resolved" && "text-emerald-600",
                    ev.type === "flagged_message" && "text-amber-600",
                  )}
                >
                  <Icon className="h-3 w-3" />
                </span>
                <div className="min-w-0 flex-1">
                  <div className="flex items-baseline justify-between gap-2">
                    <div className="truncate text-xs font-medium">
                      {ev.title}
                    </div>
                    <time className="shrink-0 text-[10px] tabular-nums text-muted-foreground">
                      {new Date(ev.at).toLocaleString()}
                    </time>
                  </div>
                  {ev.summary ? (
                    <p className="mt-0.5 line-clamp-3 text-[11px] text-muted-foreground">
                      {ev.summary}
                    </p>
                  ) : null}
                </div>
              </div>
            </li>
          );
        })}
      </ul>
    </div>
  );
}
