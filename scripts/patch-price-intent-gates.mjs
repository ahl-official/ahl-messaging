/**
 * Insert the price + intent question into the live flows:
 *   AHL YT: after Hair Patch, before Clip-On / Stick-On
 *   Alchemane: after Permanent Extensions and after Fringes & Toppers
 *
 * Yes → hot lead with budget. The other taps say they may not have
 * the budget and name the option. Then the existing next step continues.
 *
 * Usage: node scripts/patch-price-intent-gates.mjs
 */
import { createClient } from "@supabase/supabase-js";
import { readFileSync, existsSync } from "fs";
import { randomUUID } from "crypto";
import { resolve, dirname } from "path";
import { fileURLToPath } from "url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const envPath = resolve(root, ".env.local");
if (existsSync(envPath)) {
  for (const line of readFileSync(envPath, "utf8").split(/\r?\n/)) {
    const m = line.match(/^([^#=]+)=(.*)$/);
    if (!m) continue;
    const k = m[1].trim();
    let v = m[2].trim();
    if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) {
      v = v.slice(1, -1);
    }
    if (!process.env[k]) process.env[k] = v;
  }
}

const sb = createClient(process.env.NEXT_PUBLIC_SUPABASE_URL, process.env.SUPABASE_SERVICE_ROLE_KEY, {
  auth: { persistSession: false },
});

const YES = "Yes, I'd like to book";
const WARM = "Share more details first";
const COLD = "Just checking for now";

function replyText(kind, product) {
  if (kind === "hot") {
    return "Perfect! 🎉 Our team will call you shortly to fix a time.";
  }
  if (kind === "warm") {
    return `Sure! Our team will share the details with you shortly. You selected ${WARM}, so this may mean you do not have the budget for ${product} yet.`;
  }
  return `No problem at all — we're here whenever you're ready. 😊 You selected ${COLD}, so we have noted you may not have the budget for ${product} yet.`;
}

async function load(flowId) {
  const nodes = (await sb.from("trigger_nodes").select("*").eq("flow_id", flowId)).data || [];
  const edges = (await sb.from("trigger_edges").select("*").eq("flow_id", flowId)).data || [];
  return { nodes, edges };
}

async function insertGate(flowId, spec) {
  const { nodes, edges } = await load(flowId);
  const from = nodes.find(spec.from);
  if (!from) throw new Error(`from node missing: ${spec.gateKey}`);
  const edge = edges.find(
    (e) => e.from_node_id === from.id && String(e.branch_label || "") === spec.branch,
  );
  if (!edge) throw new Error(`edge missing ${spec.branch} on ${spec.gateKey}`);
  const next = nodes.find((n) => n.id === edge.to_node_id);
  if (next?.config?.price_gate === spec.gateKey) {
    console.log("already patched", spec.gateKey);
    return;
  }
  const webhook = nodes.find((n) => n.node_type === "webhook" && n.config?.url);
  if (!webhook) throw new Error(`webhook missing on ${spec.gateKey}`);

  const askId = randomUUID();
  const hotId = randomUUID();
  const warmId = randomUUID();
  const coldId = randomUUID();
  const whHot = randomUUID();
  const whWarm = randomUUID();
  const whCold = randomUUID();
  const pos = from.position || { x: 0, y: 0 };

  const ask = {
    id: askId,
    flow_id: flowId,
    node_type: "ask_button",
    position: pos,
    config: {
      text: spec.askText,
      var_name: "price_intent",
      price_gate: spec.gateKey,
      budget_product: spec.product,
      buttons: [{ label: YES }, { label: WARM }, { label: COLD }],
    },
  };
  const msg = (id, kind) => ({
    id,
    flow_id: flowId,
    node_type: "message_text",
    position: pos,
    config: { text: replyText(kind, spec.product), price_gate: spec.gateKey },
  });
  const wh = (id) => ({
    id,
    flow_id: flowId,
    node_type: "webhook",
    position: pos,
    config: { url: webhook.config.url, flow_event: "update", price_gate: spec.gateKey },
  });

  const { error: nErr } = await sb.from("trigger_nodes").insert([
    ask,
    msg(hotId, "hot"),
    msg(warmId, "warm"),
    msg(coldId, "cold"),
    wh(whHot),
    wh(whWarm),
    wh(whCold),
  ]);
  if (nErr) throw new Error(nErr.message);

  const link = (fromId, toId, branch) => ({
    id: randomUUID(),
    flow_id: flowId,
    from_node_id: fromId,
    to_node_id: toId,
    branch_label: branch,
  });
  const { error: dErr } = await sb.from("trigger_edges").delete().eq("id", edge.id);
  if (dErr) throw new Error(dErr.message);
  const { error: eErr } = await sb.from("trigger_edges").insert([
    link(from.id, askId, spec.branch),
    link(askId, hotId, YES),
    link(askId, warmId, WARM),
    link(askId, coldId, COLD),
    link(hotId, whHot, null),
    link(warmId, whWarm, null),
    link(coldId, whCold, null),
    link(whHot, next.id, null),
    link(whWarm, next.id, null),
    link(whCold, next.id, null),
  ]);
  if (eErr) throw new Error(eErr.message);
  console.log("patched", spec.gateKey, "then continues to", next.node_type);
}

const { data: flows, error } = await sb
  .from("trigger_flows")
  .select("id,name")
  .in("name", ["AHL UTM Flow - V3 (YouTube to Thank You)", "Alchemane UTM Flow"]);
if (error) throw new Error(error.message);
const ahl = flows.find((f) => f.name.startsWith("AHL"));
const alc = flows.find((f) => f.name.startsWith("Alchemane"));
if (!ahl || !alc) throw new Error("flow missing");

await insertGate(ahl.id, {
  gateKey: "ahl_hair_patch",
  branch: "Hair Patch",
  product: "a hair patch",
  from: (n) => n.config?.var_name === "product" && n.node_type === "ask_button",
  askText:
    "Great! Just so you know, our hair patches start from ₹30,000, fully customised with premium human hair. Would you like to book a consultation at our Khar ( west ) , Mumbai branch?",
});

await insertGate(alc.id, {
  gateKey: "alc_permanent",
  branch: "Permanent Extensions",
  product: "permanent extensions",
  from: (n) => n.config?.var_name === "interested_in",
  askText:
    "Great! Just so you know, our permanent extensions start from ₹20,000, premium human hair. Would you like to book a consultation?",
});

await insertGate(alc.id, {
  gateKey: "alc_topper",
  branch: "Fringes & Toppers",
  product: "a topper",
  from: (n) => n.config?.var_name === "interested_in",
  askText:
    "Great! Just so you know, our toppers start from ₹20,000, premium human hair. Would you like to book a consultation?",
});

console.log("done");
