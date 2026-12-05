"use client";

import { useEffect, useState } from "react";
import { createPortal } from "react-dom";
import { Loader2, Ticket, X } from "lucide-react";
import { cn } from "@/lib/utils";
import { memberDisplayName } from "@/lib/team-types";
import {
  TICKET_PRIORITIES,
  TICKET_PRIORITY_LABEL,
  type TicketPriority,
} from "@/lib/ticket-types";

interface MemberLite {
  id: string;
  full_name: string | null;
  first_name: string | null;
  last_name: string | null;
  email: string;
}

interface FieldDef {
  id: string;
  key: string;
  label: string;
  field_type: string;
  options: string[] | null;
  required: boolean;
}

export function CreateTicketModal({
  onClose,
  onCreated,
  defaultContactId,
  defaultBusinessPhoneNumberId,
  defaultSourceMessageId,
  defaultDescription = "",
  defaultTitle = "",
}: {
  onClose: () => void;
  onCreated: () => void;
  defaultContactId?: string | null;
  defaultBusinessPhoneNumberId?: string | null;
  defaultSourceMessageId?: string | null;
  defaultDescription?: string;
  defaultTitle?: string;
}) {
  const [title, setTitle] = useState(defaultTitle);
  const [description, setDescription] = useState(defaultDescription);
  const [assignedTo, setAssignedTo] = useState("");
  const [priority, setPriority] = useState<TicketPriority>("normal");
  const [members, setMembers] = useState<MemberLite[]>([]);
  const [fieldDefs, setFieldDefs] = useState<FieldDef[]>([]);
  const [fieldValues, setFieldValues] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);

  useEffect(() => {
    void (async () => {
      try {
        const [mRes, fRes] = await Promise.all([
          fetch("/api/team", { cache: "no-store" }),
          fetch("/api/tickets/fields", { cache: "no-store" }),
        ]);
        const mJson = (await mRes.json()) as {
          members?: Array<MemberLite & { is_active?: boolean | null }>;
        };
        const fJson = (await fRes.json()) as { fields?: FieldDef[] };
        setMembers(
          (mJson.members ?? [])
            .filter((m) => m.is_active !== false)
            .map((m) => ({
              id: m.id,
              full_name: m.full_name,
              first_name: m.first_name ?? null,
              last_name: m.last_name ?? null,
              email: m.email,
            })),
        );
        setFieldDefs(fJson.fields ?? []);
      } catch {
        /* allow submit without hydrated extras */
      }
    })();
  }, []);

  async function submit() {
    const t = title.trim() || description.trim().split("\n")[0]?.slice(0, 80);
    if (!t) {
      setErr("Title or description required");
      return;
    }
    setBusy(true);
    setErr(null);
    try {
      const res = await fetch("/api/tickets", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          title: t,
          description: description.trim() || null,
          assigned_to: assignedTo || null,
          priority,
          contact_id: defaultContactId || null,
          business_phone_number_id: defaultBusinessPhoneNumberId || null,
          source_message_id: defaultSourceMessageId || null,
          fields: fieldValues,
        }),
      });
      const j = (await res.json()) as { error?: string };
      if (!res.ok) {
        setErr(j.error || `Failed (${res.status})`);
        return;
      }
      onCreated();
    } catch {
      setErr("Network error");
    } finally {
      setBusy(false);
    }
  }

  if (typeof document === "undefined") return null;

  return createPortal(
    <div className="fixed inset-0 z-[80] flex items-center justify-center bg-black/40 p-4">
      <div className="flex max-h-[90vh] w-full max-w-lg flex-col overflow-hidden rounded-xl bg-card shadow-2xl ring-1 ring-border">
        <div className="flex items-center justify-between border-b px-4 py-3">
          <div className="inline-flex items-center gap-2 text-sm font-semibold">
            <Ticket className="h-4 w-4 text-primary" />
            Create ticket
          </div>
          <button
            type="button"
            onClick={onClose}
            className="rounded-md p-1 text-muted-foreground hover:bg-secondary"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        <div className="min-h-0 flex-1 space-y-3 overflow-auto px-4 py-3">
          <label className="block text-xs font-medium text-muted-foreground">
            Title
            <input
              value={title}
              onChange={(e) => setTitle(e.target.value)}
              placeholder="Short summary"
              className="mt-1 h-9 w-full rounded-lg border border-input bg-background px-3 text-sm outline-none focus:border-primary focus:ring-2 focus:ring-primary/20"
            />
          </label>

          <label className="block text-xs font-medium text-muted-foreground">
            Description
            <textarea
              value={description}
              onChange={(e) => setDescription(e.target.value)}
              rows={4}
              className="mt-1 w-full rounded-lg border border-input bg-background px-3 py-2 text-sm outline-none focus:border-primary focus:ring-2 focus:ring-primary/20"
            />
          </label>

          <div className="grid grid-cols-2 gap-3">
            <label className="block text-xs font-medium text-muted-foreground">
              Priority
              <select
                value={priority}
                onChange={(e) => setPriority(e.target.value as TicketPriority)}
                className="mt-1 h-9 w-full rounded-lg border border-input bg-background px-2 text-sm"
              >
                {TICKET_PRIORITIES.map((p) => (
                  <option key={p} value={p}>
                    {TICKET_PRIORITY_LABEL[p]}
                  </option>
                ))}
              </select>
            </label>
            <label className="block text-xs font-medium text-muted-foreground">
              Assignee
              <select
                value={assignedTo}
                onChange={(e) => setAssignedTo(e.target.value)}
                className="mt-1 h-9 w-full rounded-lg border border-input bg-background px-2 text-sm"
              >
                <option value="">Unassigned</option>
                {members.map((m) => (
                  <option key={m.id} value={m.id}>
                    {memberDisplayName(m) || m.email}
                  </option>
                ))}
              </select>
            </label>
          </div>

          {fieldDefs.length > 0 ? (
            <div className="space-y-2 rounded-lg border border-dashed border-border/80 p-3">
              <div className="text-[10px] font-semibold uppercase tracking-wide text-muted-foreground">
                Custom fields
              </div>
              {fieldDefs.map((f) => (
                <label
                  key={f.id}
                  className="block text-xs font-medium text-muted-foreground"
                >
                  {f.label}
                  {f.field_type === "select" ? (
                    <select
                      value={fieldValues[f.key] ?? ""}
                      onChange={(e) =>
                        setFieldValues((prev) => ({
                          ...prev,
                          [f.key]: e.target.value,
                        }))
                      }
                      className="mt-1 h-9 w-full rounded-lg border border-input bg-background px-2 text-sm"
                    >
                      <option value="">—</option>
                      {(f.options ?? []).map((o) => (
                        <option key={o} value={o}>
                          {o}
                        </option>
                      ))}
                    </select>
                  ) : (
                    <input
                      type={f.field_type === "number" ? "number" : f.field_type === "date" ? "date" : "text"}
                      value={fieldValues[f.key] ?? ""}
                      onChange={(e) =>
                        setFieldValues((prev) => ({
                          ...prev,
                          [f.key]: e.target.value,
                        }))
                      }
                      className="mt-1 h-9 w-full rounded-lg border border-input bg-background px-3 text-sm"
                    />
                  )}
                </label>
              ))}
            </div>
          ) : null}

          {err ? (
            <p className="text-xs text-rose-600">{err}</p>
          ) : null}
        </div>

        <div className="flex items-center justify-end gap-2 border-t px-4 py-3">
          <button
            type="button"
            onClick={onClose}
            className="rounded-lg px-3 py-1.5 text-xs font-medium text-muted-foreground hover:bg-secondary"
          >
            Cancel
          </button>
          <button
            type="button"
            disabled={busy}
            onClick={() => void submit()}
            className={cn(
              "inline-flex items-center gap-1.5 rounded-lg bg-primary px-3 py-1.5 text-xs font-semibold text-white hover:bg-primary/90 disabled:opacity-50",
            )}
          >
            {busy ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : null}
            Create ticket
          </button>
        </div>
      </div>
    </div>,
    document.body,
  );
}
