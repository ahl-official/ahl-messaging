/**
 * One-shot: clear contact name / profile_name when they equal the WAHA /
 * Evolution pipe label (verified_name, nickname, or session name).
 *
 * Run on the VPS after deploy:
 *   cd /opt/ahl-messaging && node scripts/_fix_waha_pipe_contact_names.mjs
 */
import { createClient } from "@supabase/supabase-js";
import { readFileSync, existsSync } from "fs";
import { resolve } from "path";

function loadEnv() {
  for (const f of [".env.local", ".env"]) {
    const p = resolve(process.cwd(), f);
    if (!existsSync(p)) continue;
    for (const line of readFileSync(p, "utf8").split("\n")) {
      const m = line.match(/^([A-Z0-9_]+)=(.*)$/);
      if (!m || process.env[m[1]]) continue;
      let v = m[2].trim();
      if (
        (v.startsWith('"') && v.endsWith('"')) ||
        (v.startsWith("'") && v.endsWith("'"))
      ) {
        v = v.slice(1, -1);
      }
      process.env[m[1]] = v;
    }
  }
}

loadEnv();

const url = process.env.SUPABASE_URL || process.env.NEXT_PUBLIC_SUPABASE_URL;
const key = process.env.SUPABASE_SERVICE_ROLE_KEY;
if (!url || !key) {
  console.error("Missing SUPABASE_URL / SUPABASE_SERVICE_ROLE_KEY");
  process.exit(1);
}

const sb = createClient(url, key, { auth: { persistSession: false } });

const { data: numbers, error: nErr } = await sb
  .from("business_numbers")
  .select(
    "phone_number_id, verified_name, nickname, evolution_instance_name, provider",
  )
  .in("provider", ["waha", "evolution"]);

if (nErr) {
  console.error("business_numbers:", nErr.message);
  process.exit(1);
}

let cleared = 0;
let scanned = 0;

for (const bn of numbers ?? []) {
  const labels = [
    bn.verified_name,
    bn.nickname,
    bn.evolution_instance_name,
  ]
    .map((v) => (typeof v === "string" ? v.trim() : ""))
    .filter(Boolean);

  if (labels.length === 0) continue;

  const labelSet = new Set(labels.map((l) => l.toLowerCase()));
  const byId = new Map();

  const { data: byName, error: e1 } = await sb
    .from("contacts")
    .select("id, name, profile_name")
    .eq("business_phone_number_id", bn.phone_number_id)
    .in("name", labels);
  if (e1) {
    console.error("contacts by name", bn.phone_number_id, e1.message);
  } else {
    for (const c of byName ?? []) byId.set(c.id, c);
  }

  const { data: byProfile, error: e2 } = await sb
    .from("contacts")
    .select("id, name, profile_name")
    .eq("business_phone_number_id", bn.phone_number_id)
    .in("profile_name", labels);
  if (e2) {
    console.error("contacts by profile", bn.phone_number_id, e2.message);
  } else {
    for (const c of byProfile ?? []) byId.set(c.id, c);
  }

  for (const c of byId.values()) {
    scanned += 1;
    const patch = {};
    if (c.name && labelSet.has(String(c.name).trim().toLowerCase())) {
      patch.name = null;
    }
    if (
      c.profile_name &&
      labelSet.has(String(c.profile_name).trim().toLowerCase())
    ) {
      patch.profile_name = null;
    }
    if (Object.keys(patch).length === 0) continue;
    const { error: uErr } = await sb
      .from("contacts")
      .update(patch)
      .eq("id", c.id);
    if (uErr) {
      console.error("update", c.id, uErr.message);
      continue;
    }
    cleared += 1;
    console.log(
      "cleared",
      c.id,
      JSON.stringify({ was_name: c.name, was_profile: c.profile_name }),
    );
  }
}

console.log(
  JSON.stringify({
    ok: true,
    pipes: (numbers ?? []).length,
    scanned,
    cleared,
  }),
);
