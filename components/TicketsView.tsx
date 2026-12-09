"use client";

import { useCallback, useEffect, useMemo, useState } from "react";
import Link from "next/link";
import {
  Loader2,
  Plus,
  RefreshCcw,
  Ticket,
} from "lucide-react";
import { cn } from "@/lib/utils";
import { isAtLeast, memberDisplayName, type Role } from "@/lib/team-types";
import {
  TICKET_BOARD_COLUMNS,
  TICKET_PRIORITY_LABEL,
  TICKET_STATUS_LABEL,
  type TicketPriority,
  type TicketStatus,
} from "@/lib/ticket-types";
import { CreateTicketModal } from "@/components/CreateTicketModal";
import { TicketAssignRulesPanel } from "@/components/TicketAssignRulesPanel";
import { TicketSettingsPanel } from "@/components/TicketSettingsPanel";

interface MemberLite {
  id: string;
  full_name: string | null;
  first_name: string | null;
  last_name: string | null;
  email: string;
}

interface TicketRow {
  id: string;
  title: string;
  description: string | null;
  status: TicketStatus;
  priority: TicketPriority;
  assigned_to: string | null;
  created_by: string | null;
  contact_id: string | null;
  due_at: string | null;
  created_at: string;
  updated_at: string;
  assignee: MemberLite | null;
  creator: MemberLite | null;
  contact: { id: string; name: string | null; wa_id: string | null } | null;
}

export function TicketsView({
  currentMemberId,
  currentRole,
}: {
  currentMemberId: string;
  currentRole: Role;
}) {
  const canSeeAll = isAtLeast(currentRole, "admin");
  const [scope, setScope] = useState<"mine" | "all">(canSeeAll ? "all" : "mine");
  const [tickets, setTickets] = useState<TicketRow[]>([]);
  const [loading, setLoading] = useState(true);
  const [err, setErr] = useState<string | null>(null);
  const [createOpen, setCreateOpen] = useState(false);
  const [busyId, setBusyId] = useState<string | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    setErr(null);
    try {
      const res = await fetch(
        `/api/tickets?scope=${scope}&board=1`,
        { cache: "no-store" },
      );
      const j = (await res.json()) as { tickets?: TicketRow[]; error?: string };
      if (!res.ok) {
        setErr(j.error || `Failed (${res.status})`);
        setTickets([]);
        return;
      }
      setTickets(j.tickets ?? []);
    } catch {
      setErr("Network error");
    } finally {
      setLoading(false);
    }
  }, [scope]);

  useEffect(() => {
    void load();
  }, [load]);

  const byStatus = useMemo(() => {
    const map = Object.fromEntries(
      TICKET_BOARD_COLUMNS.map((s) => [s, [] as TicketRow[]]),
    ) as Record<TicketStatus, TicketRow[]>;
    for (const t of tickets) {
      (map[t.status] ?? map.open).push(t);
    }
    return map;
  }, [tickets]);

  async function moveStatus(id: string, status: TicketStatus) {
    setBusyId(id);
    try {
      const res = await fetch(`/api/tickets/${id}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ status }),
      });
      if (!res.ok) {
        const j = (await res.json()) as { error?: string };
        setErr(j.error || "Update failed");
        return;
      }
      setTickets((prev) =>
        prev.map((t) => (t.id === id ? { ...t, status } : t)),
      );
    } finally {
      setBusyId(null);
    }
  }

  return (
    <div className="flex h-full min-h-0 flex-col bg-secondary/30">
      <header className="flex flex-wrap items-center justify-between gap-3 border-b bg-card px-5 py-3">
        <div>
          <h1 className="inline-flex items-center gap-2 text-lg font-semibold tracking-tight">
            <Ticket className="h-5 w-5 text-primary" />
            Tickets
          </h1>
          <p className="text-xs text-muted-foreground">
            Status board · linked to WhatsApp chats when created from a message
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          {canSeeAll ? (
            <div className="inline-flex rounded-lg bg-secondary p-0.5 text-xs">
              <button
                type="button"
                onClick={() => setScope("mine")}
                className={cn(
                  "rounded-md px-2.5 py-1 font-medium",
                  scope === "mine" ? "bg-card shadow-sm" : "text-muted-foreground",
                )}
              >
                Mine
              </button>
              <button
                type="button"
                onClick={() => setScope("all")}
                className={cn(
                  "rounded-md px-2.5 py-1 font-medium",
                  scope === "all" ? "bg-card shadow-sm" : "text-muted-foreground",
                )}
              >
                All
              </button>
            </div>
          ) : null}
          <button
            type="button"
            onClick={() => void load()}
            className="inline-flex h-8 w-8 items-center justify-center rounded-lg border bg-card text-muted-foreground hover:text-foreground"
            title="Refresh"
          >
            <RefreshCcw className={cn("h-3.5 w-3.5", loading && "animate-spin")} />
          </button>
          <button
            type="button"
            onClick={() => setCreateOpen(true)}
            className="inline-flex items-center gap-1.5 rounded-lg bg-primary px-3 py-1.5 text-xs font-semibold text-white hover:bg-primary/90"
          >
            <Plus className="h-3.5 w-3.5" />
            New ticket
          </button>
        </div>
      </header>

      {err ? (
        <div className="border-b border-rose-200 bg-rose-50 px-5 py-2 text-xs text-rose-800">
          {err}
        </div>
      ) : null}

      {canSeeAll ? <TicketAssignRulesPanel /> : null}
      {canSeeAll ? <TicketSettingsPanel /> : null}

      <div className="min-h-0 flex-1 overflow-x-auto p-4">
        {loading && tickets.length === 0 ? (
          <div className="grid h-40 place-items-center text-sm text-muted-foreground">
            <span className="inline-flex items-center gap-2">
              <Loader2 className="h-4 w-4 animate-spin" />
              Loading tickets…
            </span>
          </div>
        ) : (
          <div className="flex h-full min-w-max gap-3">
            {TICKET_BOARD_COLUMNS.map((status) => (
              <section
                key={status}
                className="flex w-72 shrink-0 flex-col rounded-xl bg-card ring-1 ring-border/70"
              >
                <div className="flex items-center justify-between border-b px-3 py-2">
                  <h2 className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">
                    {TICKET_STATUS_LABEL[status]}
                  </h2>
                  <span className="rounded-full bg-secondary px-1.5 text-[10px] font-semibold tabular-nums text-muted-foreground">
                    {byStatus[status].length}
                  </span>
                </div>
                <ul className="min-h-0 flex-1 space-y-2 overflow-y-auto p-2">
                  {byStatus[status].length === 0 ? (
                    <li className="px-2 py-6 text-center text-[11px] text-muted-foreground">
                      No tickets
                    </li>
                  ) : (
                    byStatus[status].map((t) => (
                      <li
                        key={t.id}
                        className="rounded-lg border bg-background p-2.5 shadow-sm"
                      >
                        <div className="text-sm font-medium leading-snug">
                          {t.title}
                        </div>
                        {t.contact ? (
                          <Link
                            href={`/dashboard?contact=${t.contact.id}`}
                            className="mt-1 block truncate text-[11px] text-primary hover:underline"
                          >
                            {t.contact.name || t.contact.wa_id || "Chat"}
                          </Link>
                        ) : null}
                        <div className="mt-2 flex flex-wrap items-center gap-1.5">
                          <span className="rounded bg-secondary px-1.5 py-0.5 text-[10px] font-medium uppercase tracking-wide text-muted-foreground">
                            {TICKET_PRIORITY_LABEL[t.priority]}
                          </span>
                          <span className="truncate text-[10px] text-muted-foreground">
                            {t.assignee
                              ? memberDisplayName(t.assignee) || t.assignee.email
                              : "Unassigned"}
                          </span>
                        </div>
                        <div className="mt-2">
                          <select
                            value={t.status}
                            disabled={busyId === t.id}
                            onChange={(e) =>
                              void moveStatus(
                                t.id,
                                e.target.value as TicketStatus,
                              )
                            }
                            className="h-7 w-full rounded-md border bg-card px-1.5 text-[11px]"
                          >
                            {TICKET_BOARD_COLUMNS.map((s) => (
                              <option key={s} value={s}>
                                {TICKET_STATUS_LABEL[s]}
                              </option>
                            ))}
                          </select>
                        </div>
                      </li>
                    ))
                  )}
                </ul>
              </section>
            ))}
          </div>
        )}
      </div>

      {createOpen ? (
        <CreateTicketModal
          onClose={() => setCreateOpen(false)}
          onCreated={() => {
            setCreateOpen(false);
            void load();
          }}
        />
      ) : null}
    </div>
  );
}
