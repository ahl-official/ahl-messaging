"use client";

import { useCallback, useEffect, useState } from "react";
import { Loader2, Save, Ticket } from "lucide-react";

type Settings = {
  ticket_prefix: string;
  auto_ack_enabled: boolean;
  auto_ack_message: string;
  auto_attach_replies: boolean;
};

export function TicketSettingsPanel() {
  const [open, setOpen] = useState(false);
  const [cfg, setCfg] = useState<Settings | null>(null);
  const [loading, setLoading] = useState(false);
  const [saving, setSaving] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [ok, setOk] = useState<string | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    setErr(null);
    try {
      const res = await fetch("/api/tickets/settings", { cache: "no-store" });
      const j = (await res.json()) as { settings?: Settings; error?: string };
      if (!res.ok) {
        setErr(j.error || `Failed (${res.status})`);
        return;
      }
      setCfg(j.settings ?? null);
    } catch {
      setErr("Network error");
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    if (open && !cfg) void load();
  }, [open, cfg, load]);

  async function save() {
    if (!cfg) return;
    setSaving(true);
    setErr(null);
    setOk(null);
    try {
      const res = await fetch("/api/tickets/settings", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(cfg),
      });
      const j = (await res.json()) as { settings?: Settings; error?: string };
      if (!res.ok) {
        setErr(j.error || "Save failed");
        return;
      }
      setCfg(j.settings ?? cfg);
      setOk("Saved ticket settings");
    } catch {
      setErr("Network error");
    } finally {
      setSaving(false);
    }
  }

  return (
    <div className="border-b bg-card/60">
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        className="flex w-full items-center gap-2 px-5 py-2 text-left text-xs font-medium text-muted-foreground hover:bg-secondary/40 hover:text-foreground"
      >
        <Ticket className="h-3.5 w-3.5" />
        Ticket settings (prefix / auto-ack)
        <span className="ml-auto text-[10px] uppercase tracking-wide">
          {open ? "Hide" : "Show"}
        </span>
      </button>
      {open ? (
        <div className="space-y-3 border-t px-5 py-3">
          {loading && !cfg ? (
            <p className="inline-flex items-center gap-2 text-xs text-muted-foreground">
              <Loader2 className="h-3.5 w-3.5 animate-spin" /> Loading…
            </p>
          ) : null}
          {err ? <p className="text-xs text-rose-700">{err}</p> : null}
          {ok ? <p className="text-xs text-emerald-700">{ok}</p> : null}
          {cfg ? (
            <>
              <label className="block text-xs">
                <span className="font-medium text-muted-foreground">
                  Ticket prefix
                </span>
                <input
                  value={cfg.ticket_prefix}
                  onChange={(e) =>
                    setCfg({ ...cfg, ticket_prefix: e.target.value })
                  }
                  className="mt-1 w-40 rounded-md border bg-background px-2 py-1.5 text-xs"
                  maxLength={12}
                />
              </label>
              <label className="flex items-center gap-2 text-xs font-medium">
                <input
                  type="checkbox"
                  checked={cfg.auto_ack_enabled}
                  onChange={(e) =>
                    setCfg({ ...cfg, auto_ack_enabled: e.target.checked })
                  }
                />
                Send auto-ack WhatsApp when a ticket is created from a message
              </label>
              <label className="block text-xs">
                <span className="font-medium text-muted-foreground">
                  Auto-ack message
                </span>
                <textarea
                  value={cfg.auto_ack_message}
                  onChange={(e) =>
                    setCfg({ ...cfg, auto_ack_message: e.target.value })
                  }
                  rows={2}
                  disabled={!cfg.auto_ack_enabled}
                  className="mt-1 w-full rounded-md border bg-background px-2 py-1.5 text-xs disabled:opacity-50"
                />
              </label>
              <label className="flex items-center gap-2 text-xs font-medium">
                <input
                  type="checkbox"
                  checked={cfg.auto_attach_replies}
                  onChange={(e) =>
                    setCfg({ ...cfg, auto_attach_replies: e.target.checked })
                  }
                />
                Note outbound replies on open tickets (auto-attach)
              </label>
              <button
                type="button"
                onClick={() => void save()}
                disabled={saving}
                className="inline-flex items-center gap-1.5 rounded-md bg-primary px-3 py-1.5 text-xs font-semibold text-primary-foreground disabled:opacity-50"
              >
                {saving ? (
                  <Loader2 className="h-3.5 w-3.5 animate-spin" />
                ) : (
                  <Save className="h-3.5 w-3.5" />
                )}
                Save
              </button>
            </>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}
