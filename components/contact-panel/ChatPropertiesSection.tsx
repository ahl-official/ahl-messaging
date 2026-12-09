"use client";

import { useCallback, useEffect, useState } from "react";
import { Loader2, Save, SlidersHorizontal } from "lucide-react";
import type {
  ContactPropertyDef,
  ContactPropertyValue,
} from "@/lib/contact-property-types";

export function ChatPropertiesSection({ contactId }: { contactId: string }) {
  const [fields, setFields] = useState<ContactPropertyDef[]>([]);
  const [draft, setDraft] = useState<
    Record<
      string,
      { value_text: string; value_date: string; value_file_url: string }
    >
  >({});
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [savedAt, setSavedAt] = useState<string | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const res = await fetch(`/api/contacts/${contactId}/properties`, {
        cache: "no-store",
      });
      const json = (await res.json()) as {
        fields?: ContactPropertyDef[];
        values?: ContactPropertyValue[];
        error?: string;
      };
      if (!res.ok) throw new Error(json.error ?? `HTTP ${res.status}`);
      const defs = (json.fields ?? []).map((f) => ({
        ...f,
        options: Array.isArray(f.options) ? f.options : [],
      }));
      setFields(defs);
      const byDef = new Map(
        (json.values ?? []).map((v) => [v.field_def_id, v]),
      );
      const next: typeof draft = {};
      for (const f of defs) {
        const v = byDef.get(f.id);
        next[f.id] = {
          value_text: v?.value_text ?? "",
          value_date: v?.value_date ?? "",
          value_file_url: v?.value_file_url ?? "",
        };
      }
      setDraft(next);
    } catch (e) {
      setError(e instanceof Error ? e.message : "Failed to load");
      setFields([]);
    } finally {
      setLoading(false);
    }
  }, [contactId]);

  useEffect(() => {
    void load();
  }, [load]);

  async function save() {
    setSaving(true);
    setError(null);
    setSavedAt(null);
    try {
      const values: Record<
        string,
        {
          value_text: string | null;
          value_date: string | null;
          value_file_url: string | null;
        }
      > = {};
      for (const [id, v] of Object.entries(draft)) {
        values[id] = {
          value_text: v.value_text.trim() || null,
          value_date: v.value_date.trim() || null,
          value_file_url: v.value_file_url.trim() || null,
        };
      }
      const res = await fetch(`/api/contacts/${contactId}/properties`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ values }),
      });
      const json = (await res.json()) as { error?: string };
      if (!res.ok) throw new Error(json.error ?? `HTTP ${res.status}`);
      setSavedAt(new Date().toLocaleTimeString());
    } catch (e) {
      setError(e instanceof Error ? e.message : "Save failed");
    } finally {
      setSaving(false);
    }
  }

  if (loading) {
    return (
      <div className="flex items-center gap-2 text-[11px] text-muted-foreground">
        <Loader2 className="h-3 w-3 animate-spin" /> Loading properties…
      </div>
    );
  }

  if (fields.length === 0) {
    return (
      <div className="text-[11px] text-muted-foreground">
        No custom properties yet. Add them in Settings → Properties.
      </div>
    );
  }

  return (
    <div className="space-y-2.5">
      <div className="flex items-center justify-between gap-2">
        <div className="inline-flex items-center gap-1.5 text-[10px] font-semibold uppercase tracking-wider text-muted-foreground">
          <SlidersHorizontal className="h-3 w-3" />
          Custom properties
        </div>
        <button
          type="button"
          onClick={() => void save()}
          disabled={saving}
          className="inline-flex items-center gap-1 rounded-md bg-primary px-2 py-1 text-[11px] font-medium text-primary-foreground disabled:opacity-50"
        >
          {saving ? (
            <Loader2 className="h-3 w-3 animate-spin" />
          ) : (
            <Save className="h-3 w-3" />
          )}
          Save
        </button>
      </div>

      {fields.map((f) => {
        const v = draft[f.id] ?? {
          value_text: "",
          value_date: "",
          value_file_url: "",
        };
        return (
          <label key={f.id} className="block space-y-1">
            <span className="text-[11px] font-medium text-foreground/80">
              {f.label}
              {f.required ? " *" : ""}
            </span>
            {f.field_type === "select" ? (
              <select
                value={v.value_text}
                onChange={(e) =>
                  setDraft((d) => ({
                    ...d,
                    [f.id]: { ...v, value_text: e.target.value },
                  }))
                }
                className="h-8 w-full rounded-md border bg-background px-2 text-xs"
              >
                <option value="">—</option>
                {f.options.map((o) => (
                  <option key={o} value={o}>
                    {o}
                  </option>
                ))}
              </select>
            ) : f.field_type === "date" ? (
              <input
                type="date"
                value={v.value_date}
                onChange={(e) =>
                  setDraft((d) => ({
                    ...d,
                    [f.id]: { ...v, value_date: e.target.value },
                  }))
                }
                className="h-8 w-full rounded-md border bg-background px-2 text-xs"
              />
            ) : f.field_type === "file" ? (
              <input
                type="url"
                placeholder="https://… file URL"
                value={v.value_file_url}
                onChange={(e) =>
                  setDraft((d) => ({
                    ...d,
                    [f.id]: { ...v, value_file_url: e.target.value },
                  }))
                }
                className="h-8 w-full rounded-md border bg-background px-2 text-xs"
              />
            ) : (
              <input
                type={f.field_type === "number" ? "number" : "text"}
                value={v.value_text}
                onChange={(e) =>
                  setDraft((d) => ({
                    ...d,
                    [f.id]: { ...v, value_text: e.target.value },
                  }))
                }
                className="h-8 w-full rounded-md border bg-background px-2 text-xs"
              />
            )}
          </label>
        );
      })}

      {error ? (
        <div className="text-[11px] text-destructive">{error}</div>
      ) : null}
      {savedAt ? (
        <div className="text-[10px] text-muted-foreground">Saved {savedAt}</div>
      ) : null}
    </div>
  );
}
