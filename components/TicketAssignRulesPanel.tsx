"use client";

import { useCallback, useEffect, useState } from "react";
import { Loader2, Save, Settings2 } from "lucide-react";
import { cn } from "@/lib/utils";

type Rule = {
  id: string;
  match: string[];
  department: "Sales" | "Service" | "Ops" | "Accounts";
  team_name?: string | null;
  assignee_email?: string | null;
};

type Config = {
  enabled: boolean;
  instructions: string;
  prefer_rule_over_owner?: boolean;
  rules: Rule[];
};

export function TicketAssignRulesPanel() {
  const [open, setOpen] = useState(false);
  const [cfg, setCfg] = useState<Config | null>(null);
  const [loading, setLoading] = useState(false);
  const [saving, setSaving] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [ok, setOk] = useState<string | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    setErr(null);
    try {
      const res = await fetch("/api/tickets/assign-rules", { cache: "no-store" });
      const j = (await res.json()) as { rules?: Config; error?: string };
      if (!res.ok) {
        setErr(j.error || `Failed (${res.status})`);
        return;
      }
      setCfg(j.rules ?? null);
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
      const res = await fetch("/api/tickets/assign-rules", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(cfg),
      });
      const j = (await res.json()) as { rules?: Config; error?: string };
      if (!res.ok) {
        setErr(j.error || "Save failed");
        return;
      }
      setCfg(j.rules ?? cfg);
      setOk("Saved — applies to new auto-tickets on this local app");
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
        <Settings2 className="h-3.5 w-3.5" />
        Auto-assign (lead owner + topic → department)
        <span className="ml-auto text-[10px] uppercase tracking-wide">
          {open ? "Hide" : "Show"}
        </span>
      </button>
      {open ? (
        <div className="space-y-3 border-t px-5 py-3">
          {loading && !cfg ? (
            <p className="inline-flex items-center gap-2 text-xs text-muted-foreground">
              <Loader2 className="h-3.5 w-3.5 animate-spin" /> Loading rules…
            </p>
          ) : null}
          {err ? (
            <p className="text-xs text-rose-700">{err}</p>
          ) : null}
          {ok ? (
            <p className="text-xs text-emerald-700">{ok}</p>
          ) : null}
          {cfg ? (
            <>
              <label className="flex items-center gap-2 text-xs font-medium">
                <input
                  type="checkbox"
                  checked={cfg.enabled}
                  onChange={(e) =>
                    setCfg({ ...cfg, enabled: e.target.checked })
                  }
                />
                Enabled
              </label>
              <label className="flex items-center gap-2 text-xs font-medium">
                <input
                  type="checkbox"
                  checked={cfg.prefer_rule_over_owner === true}
                  onChange={(e) =>
                    setCfg({
                      ...cfg,
                      prefer_rule_over_owner: e.target.checked,
                    })
                  }
                />
                Prefer rule / instructions assignee over lead owner
              </label>
              <label className="block text-xs">
                <span className="font-medium text-muted-foreground">
                  Instructions (NL — emails &amp; dept words are used)
                </span>
                <textarea
                  value={cfg.instructions}
                  onChange={(e) =>
                    setCfg({ ...cfg, instructions: e.target.value })
                  }
                  rows={3}
                  className="mt-1 w-full rounded-md border bg-background px-2 py-1.5 text-xs"
                  placeholder="e.g. Refunds to accounts@… Complaints → Service. Prefer CRM team."
                />
              </label>
              <div className="space-y-2">
                {cfg.rules.map((rule, idx) => (
                  <div
                    key={rule.id}
                    className="rounded-lg border bg-background p-2.5 text-xs"
                  >
                    <div className="mb-1.5 flex flex-wrap gap-2">
                      <input
                        value={rule.id}
                        onChange={(e) => {
                          const rules = [...cfg.rules];
                          rules[idx] = { ...rule, id: e.target.value };
                          setCfg({ ...cfg, rules });
                        }}
                        className="w-28 rounded border px-1.5 py-1 font-mono text-[11px]"
                        placeholder="rule id"
                      />
                      <select
                        value={rule.department}
                        onChange={(e) => {
                          const rules = [...cfg.rules];
                          rules[idx] = {
                            ...rule,
                            department: e.target.value as Rule["department"],
                          };
                          setCfg({ ...cfg, rules });
                        }}
                        className="rounded border px-1.5 py-1"
                      >
                        {["Sales", "Service", "Ops", "Accounts"].map((d) => (
                          <option key={d} value={d}>
                            {d}
                          </option>
                        ))}
                      </select>
                      <input
                        value={rule.team_name ?? ""}
                        onChange={(e) => {
                          const rules = [...cfg.rules];
                          rules[idx] = {
                            ...rule,
                            team_name: e.target.value || null,
                          };
                          setCfg({ ...cfg, rules });
                        }}
                        className="w-32 rounded border px-1.5 py-1"
                        placeholder="Team name"
                      />
                      <input
                        value={rule.assignee_email ?? ""}
                        onChange={(e) => {
                          const rules = [...cfg.rules];
                          rules[idx] = {
                            ...rule,
                            assignee_email: e.target.value || null,
                          };
                          setCfg({ ...cfg, rules });
                        }}
                        className="min-w-[10rem] flex-1 rounded border px-1.5 py-1"
                        placeholder="Optional assignee email"
                      />
                    </div>
                    <input
                      value={rule.match.join(", ")}
                      onChange={(e) => {
                        const rules = [...cfg.rules];
                        rules[idx] = {
                          ...rule,
                          match: e.target.value
                            .split(",")
                            .map((s) => s.trim())
                            .filter(Boolean),
                        };
                        setCfg({ ...cfg, rules });
                      }}
                      className="w-full rounded border px-1.5 py-1"
                      placeholder="Keywords, comma-separated"
                    />
                  </div>
                ))}
              </div>
              <div className="flex flex-wrap gap-2">
                <button
                  type="button"
                  onClick={() =>
                    setCfg({
                      ...cfg,
                      rules: [
                        ...cfg.rules,
                        {
                          id: `rule_${cfg.rules.length + 1}`,
                          match: ["keyword"],
                          department: "Service",
                          team_name: "CRM",
                          assignee_email: null,
                        },
                      ],
                    })
                  }
                  className="rounded-md border px-2.5 py-1 text-xs font-medium hover:bg-secondary"
                >
                  Add rule
                </button>
                <button
                  type="button"
                  disabled={saving}
                  onClick={() => void save()}
                  className={cn(
                    "inline-flex items-center gap-1.5 rounded-md bg-primary px-2.5 py-1 text-xs font-semibold text-white hover:bg-primary/90 disabled:opacity-50",
                  )}
                >
                  {saving ? (
                    <Loader2 className="h-3.5 w-3.5 animate-spin" />
                  ) : (
                    <Save className="h-3.5 w-3.5" />
                  )}
                  Save rules
                </button>
              </div>
            </>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}
