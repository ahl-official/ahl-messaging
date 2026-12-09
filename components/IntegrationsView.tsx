"use client";

import { useEffect, useState } from "react";
import { Loader2, Puzzle } from "lucide-react";
import type { IntegrationConnection } from "@/lib/integrations/types";

type SyncRow = {
  id: string;
  provider: string;
  entity_type: string;
  entity_id: string;
  external_id: string | null;
  status: string;
  error: string | null;
  created_at: string;
};

export function IntegrationsView() {
  const [connections, setConnections] = useState<IntegrationConnection[] | null>(
    null,
  );
  const [recent, setRecent] = useState<SyncRow[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState<string | null>(null);

  async function load() {
    setError(null);
    try {
      const res = await fetch("/api/integrations", { cache: "no-store" });
      const json = (await res.json()) as {
        connections?: IntegrationConnection[];
        recent_sync?: SyncRow[];
        error?: string;
      };
      if (!res.ok) throw new Error(json.error ?? `HTTP ${res.status}`);
      setConnections(json.connections ?? []);
      setRecent(json.recent_sync ?? []);
    } catch (e) {
      setError(e instanceof Error ? e.message : "Failed to load");
    }
  }

  useEffect(() => {
    void load();
  }, []);

  async function patch(
    provider: string,
    body: { enabled?: boolean; config?: Record<string, unknown>; label?: string },
  ) {
    setSaving(provider);
    setError(null);
    try {
      const res = await fetch("/api/integrations", {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ provider, ...body }),
      });
      const json = (await res.json()) as { error?: string };
      if (!res.ok) throw new Error(json.error ?? `HTTP ${res.status}`);
      void load();
    } catch (e) {
      setError(e instanceof Error ? e.message : "Save failed");
    } finally {
      setSaving(null);
    }
  }

  return (
    <div className="mx-auto max-w-4xl space-y-6 px-4 py-8">
      <header className="space-y-1">
        <div className="inline-flex items-center gap-2 text-sm font-semibold">
          <Puzzle className="h-4 w-4" />
          Integrations
        </div>
        <p className="text-sm text-muted-foreground">
          Native ticket push to Google Sheets, Freshdesk, and HubSpot. Enable a
          connector, set config, then create/update a ticket to sync.
        </p>
      </header>

      {error ? (
        <div className="rounded-lg border border-rose-200 bg-rose-50 px-3 py-2 text-sm text-rose-800">
          {error}
        </div>
      ) : null}

      {connections === null ? (
        <div className="flex items-center gap-2 text-sm text-muted-foreground">
          <Loader2 className="h-4 w-4 animate-spin" /> Loading…
        </div>
      ) : (
        <div className="space-y-4">
          {connections.map((c) => {
            const cfg = (c.config ?? {}) as Record<string, string>;
            return (
              <section
                key={c.provider}
                className="rounded-2xl border bg-card p-4 shadow-sm space-y-3"
              >
                <div className="flex items-center justify-between gap-3">
                  <div>
                    <h3 className="text-sm font-semibold">
                      {c.label || c.provider}
                    </h3>
                    <p className="text-[11px] font-mono text-muted-foreground">
                      {c.provider}
                    </p>
                  </div>
                  <label className="inline-flex items-center gap-2 text-xs">
                    <input
                      type="checkbox"
                      checked={c.enabled}
                      disabled={saving === c.provider}
                      onChange={(e) =>
                        void patch(c.provider, { enabled: e.target.checked })
                      }
                    />
                    Enabled
                  </label>
                </div>

                {c.provider === "google_sheets" ? (
                  <div className="grid gap-2 sm:grid-cols-2">
                    <input
                      className="h-9 rounded-md border px-3 text-sm"
                      placeholder="Sheet ID"
                      defaultValue={cfg.sheet_id ?? ""}
                      onBlur={(e) =>
                        void patch(c.provider, {
                          config: { ...cfg, sheet_id: e.target.value.trim() },
                        })
                      }
                    />
                    <input
                      className="h-9 rounded-md border px-3 text-sm"
                      placeholder="Tab name (Tickets)"
                      defaultValue={cfg.tab ?? "Tickets"}
                      onBlur={(e) =>
                        void patch(c.provider, {
                          config: { ...cfg, tab: e.target.value.trim() },
                        })
                      }
                    />
                    <input
                      className="h-9 rounded-md border px-3 text-sm sm:col-span-2"
                      placeholder="Apps Script webhook URL"
                      defaultValue={cfg.webhook_url ?? ""}
                      onBlur={(e) =>
                        void patch(c.provider, {
                          config: {
                            ...cfg,
                            webhook_url: e.target.value.trim(),
                          },
                        })
                      }
                    />
                  </div>
                ) : null}

                {c.provider === "freshdesk" ? (
                  <div className="grid gap-2 sm:grid-cols-2">
                    <input
                      className="h-9 rounded-md border px-3 text-sm"
                      placeholder="Domain (yourcompany.freshdesk.com)"
                      defaultValue={cfg.domain ?? ""}
                      onBlur={(e) =>
                        void patch(c.provider, {
                          config: { ...cfg, domain: e.target.value.trim() },
                        })
                      }
                    />
                    <input
                      className="h-9 rounded-md border px-3 text-sm"
                      placeholder="API key env name (FRESHDESK_API_KEY)"
                      defaultValue={cfg.api_key_env ?? "FRESHDESK_API_KEY"}
                      onBlur={(e) =>
                        void patch(c.provider, {
                          config: {
                            ...cfg,
                            api_key_env: e.target.value.trim(),
                          },
                        })
                      }
                    />
                  </div>
                ) : null}

                {c.provider === "hubspot" ? (
                  <div className="grid gap-2 sm:grid-cols-2">
                    <input
                      className="h-9 rounded-md border px-3 text-sm"
                      placeholder="Portal ID (optional)"
                      defaultValue={cfg.portal_id ?? ""}
                      onBlur={(e) =>
                        void patch(c.provider, {
                          config: { ...cfg, portal_id: e.target.value.trim() },
                        })
                      }
                    />
                    <input
                      className="h-9 rounded-md border px-3 text-sm"
                      placeholder="Token env (HUBSPOT_ACCESS_TOKEN)"
                      defaultValue={cfg.token_env ?? "HUBSPOT_ACCESS_TOKEN"}
                      onBlur={(e) =>
                        void patch(c.provider, {
                          config: {
                            ...cfg,
                            token_env: e.target.value.trim(),
                          },
                        })
                      }
                    />
                  </div>
                ) : null}

                {saving === c.provider ? (
                  <div className="text-[11px] text-muted-foreground">
                    Saving…
                  </div>
                ) : null}
              </section>
            );
          })}
        </div>
      )}

      <section className="rounded-2xl border bg-card p-4 shadow-sm">
        <h3 className="mb-3 text-sm font-semibold">Recent sync log</h3>
        {recent.length === 0 ? (
          <div className="text-sm text-muted-foreground">No syncs yet.</div>
        ) : (
          <ul className="divide-y text-xs">
            {recent.map((r) => (
              <li
                key={r.id}
                className="flex flex-wrap items-center justify-between gap-2 py-2"
              >
                <span className="font-mono">
                  {r.provider} · {r.entity_type}/{r.entity_id.slice(0, 8)}
                </span>
                <span
                  className={
                    r.status === "ok"
                      ? "text-emerald-700"
                      : r.status === "skipped"
                        ? "text-amber-700"
                        : "text-rose-700"
                  }
                >
                  {r.status}
                  {r.error ? ` — ${r.error.slice(0, 80)}` : ""}
                </span>
                <span className="text-muted-foreground">
                  {new Date(r.created_at).toLocaleString()}
                </span>
              </li>
            ))}
          </ul>
        )}
      </section>
    </div>
  );
}
