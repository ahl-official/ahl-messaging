"use client";

import { useEffect, useState } from "react";
import { Loader2, Plus, SlidersHorizontal, Trash2 } from "lucide-react";
import { SettingsPageHeader } from "@/components/settings/SettingsPageHeader";
import {
  CONTACT_PROPERTY_TYPES,
  type ContactPropertyDef,
  type ContactPropertyType,
} from "@/lib/contact-property-types";

export function ContactPropertiesView() {
  const [fields, setFields] = useState<ContactPropertyDef[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [creating, setCreating] = useState(false);
  const [key, setKey] = useState("");
  const [label, setLabel] = useState("");
  const [fieldType, setFieldType] = useState<ContactPropertyType>("text");
  const [optionsCsv, setOptionsCsv] = useState("");

  async function load() {
    setError(null);
    try {
      const res = await fetch("/api/contact-properties", { cache: "no-store" });
      const json = (await res.json()) as {
        fields?: ContactPropertyDef[];
        error?: string;
      };
      if (!res.ok) throw new Error(json.error ?? `HTTP ${res.status}`);
      setFields(
        (json.fields ?? []).map((f) => ({
          ...f,
          options: Array.isArray(f.options) ? f.options : [],
        })),
      );
    } catch (e) {
      setError(e instanceof Error ? e.message : "Failed to load");
    }
  }

  useEffect(() => {
    void load();
  }, []);

  async function create() {
    if (!key.trim() || !label.trim()) return;
    setCreating(true);
    setError(null);
    try {
      const options =
        fieldType === "select"
          ? optionsCsv
              .split(",")
              .map((s) => s.trim())
              .filter(Boolean)
          : [];
      const res = await fetch("/api/contact-properties", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          key: key.trim(),
          label: label.trim(),
          field_type: fieldType,
          options,
        }),
      });
      const json = (await res.json()) as { error?: string };
      if (!res.ok) throw new Error(json.error ?? `HTTP ${res.status}`);
      setKey("");
      setLabel("");
      setOptionsCsv("");
      setFieldType("text");
      void load();
    } catch (e) {
      setError(e instanceof Error ? e.message : "Create failed");
    } finally {
      setCreating(false);
    }
  }

  async function remove(id: string, name: string) {
    if (!confirm(`Deactivate property "${name}"?`)) return;
    setError(null);
    try {
      const res = await fetch(
        `/api/contact-properties?id=${encodeURIComponent(id)}`,
        { method: "DELETE" },
      );
      const json = (await res.json()) as { error?: string };
      if (!res.ok) throw new Error(json.error ?? `HTTP ${res.status}`);
      void load();
    } catch (e) {
      setError(e instanceof Error ? e.message : "Delete failed");
    }
  }

  return (
    <div className="mx-auto max-w-3xl space-y-6 px-4 py-6">
      <SettingsPageHeader
        icon={SlidersHorizontal}
        title="Chat properties"
        subtitle="Typed custom fields on chats and groups (text, date, dropdown, file)."
      />

      {error ? (
        <div className="rounded-lg border border-rose-200 bg-rose-50 px-3 py-2 text-sm text-rose-800">
          {error}
        </div>
      ) : null}

      <section className="rounded-2xl border bg-card p-4 shadow-sm space-y-3">
        <h3 className="text-sm font-semibold">Add property</h3>
        <div className="grid gap-2 sm:grid-cols-2">
          <input
            value={key}
            onChange={(e) => setKey(e.target.value)}
            placeholder="key (e.g. clinic_city)"
            className="h-9 rounded-md border bg-background px-3 text-sm"
          />
          <input
            value={label}
            onChange={(e) => setLabel(e.target.value)}
            placeholder="Label"
            className="h-9 rounded-md border bg-background px-3 text-sm"
          />
          <select
            value={fieldType}
            onChange={(e) =>
              setFieldType(e.target.value as ContactPropertyType)
            }
            className="h-9 rounded-md border bg-background px-3 text-sm"
          >
            {CONTACT_PROPERTY_TYPES.map((t) => (
              <option key={t} value={t}>
                {t}
              </option>
            ))}
          </select>
          {fieldType === "select" ? (
            <input
              value={optionsCsv}
              onChange={(e) => setOptionsCsv(e.target.value)}
              placeholder="Options comma-separated"
              className="h-9 rounded-md border bg-background px-3 text-sm"
            />
          ) : (
            <div />
          )}
        </div>
        <button
          type="button"
          onClick={() => void create()}
          disabled={creating}
          className="inline-flex items-center gap-1.5 rounded-md bg-primary px-3 py-1.5 text-sm font-medium text-primary-foreground disabled:opacity-50"
        >
          {creating ? (
            <Loader2 className="h-3.5 w-3.5 animate-spin" />
          ) : (
            <Plus className="h-3.5 w-3.5" />
          )}
          Create
        </button>
      </section>

      <section className="rounded-2xl border bg-card p-4 shadow-sm">
        <h3 className="mb-3 text-sm font-semibold">Active properties</h3>
        {fields === null ? (
          <div className="text-sm text-muted-foreground">Loading…</div>
        ) : fields.length === 0 ? (
          <div className="text-sm text-muted-foreground">None yet.</div>
        ) : (
          <ul className="divide-y">
            {fields.map((f) => (
              <li
                key={f.id}
                className="flex items-center justify-between gap-3 py-2.5"
              >
                <div className="min-w-0">
                  <div className="truncate text-sm font-medium">{f.label}</div>
                  <div className="text-[11px] text-muted-foreground">
                    <span className="font-mono">{f.key}</span> · {f.field_type}
                    {f.options.length
                      ? ` · ${f.options.join(", ")}`
                      : ""}
                  </div>
                </div>
                <button
                  type="button"
                  onClick={() => void remove(f.id, f.label)}
                  className="inline-flex h-8 w-8 items-center justify-center rounded-md text-muted-foreground hover:bg-rose-50 hover:text-rose-700"
                  aria-label={`Delete ${f.label}`}
                >
                  <Trash2 className="h-3.5 w-3.5" />
                </button>
              </li>
            ))}
          </ul>
        )}
      </section>
    </div>
  );
}
