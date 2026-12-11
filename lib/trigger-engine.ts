// Trigger-flow execution engine (Phase 2 — visual graph flows).
//
// On an inbound message we look up the number's enabled keyword flows,
// match the text, and run the first matching flow node-by-node by
// following EDGES (trigger_edges) out of each node. Nodes send messages
// (text / image / video / buttons), assign the chat, update tags/fields,
// branch on a condition, ask-a-question and wait for the client's reply
// (interactive buttons), fire a webhook, or delay. Sends reuse
// /api/send-message so provider routing (Meta / Evolution / Interakt) is
// automatic.
//
// Edges carry an optional branch_label:
//   condition node      → 'true' | 'false'
//   buttons/ask node    → the button label the client picked
//   everything else     → no label (the single default out-edge)

import { createServiceRoleClient } from "@/lib/supabase/server";
import { getCredential } from "@/lib/credentials";
import { parseInboundAttribution, parseUtm } from "@/lib/utm";

/** Task 1 — same-campaign re-click window. Within this, "Hi! Tell me more"
 *  with the same campaign must NOT restart intake (AI / handoff instead). */
const TASK1_SAME_CAMPAIGN_WINDOW_MS = 12 * 60 * 60_000;

type Admin = ReturnType<typeof createServiceRoleClient>;

interface FlowRow {
  id: string;
  business_phone_number_id: string;
  trigger_type: string;
  trigger_config: { phrases?: string[]; match?: "exact" | "contains" | "starts"; template_name?: string };
  start_node_id: string | null;
  priority: number;
}

interface NodeRow {
  id: string;
  node_type: string;
  config: Record<string, unknown>;
  next_node_id: string | null;
}

interface EdgeRow {
  from_node_id: string;
  to_node_id: string;
  branch_label: string | null;
}

interface RunContext {
  contactId: string;
  waId: string;
  bpid: string;
  /** Present during full flow execution; may be absent for one-off remind sends. */
  runId?: string;
  contact: Record<string, unknown>;
  vars: Record<string, string>;
}

const MAX_NODES_PER_RUN = 50;
const AWAIT_REPLY = "__AWAIT_REPLY__";
const WAIT_DELAY = "__WAIT__";

// ---------------------------------------------------------------------
/** Meta / LP click bodies — often a full URL, not the WA prefill phrase. */
function isLpOrCtwaClickPayload(text: string): boolean {
  const t = (text || "").trim();
  if (!t) return false;
  if (/\b(fbclid|gclid|ctwa_clid|wa_tracking)\b/i.test(t)) return true;
  if (/lp\.(alchemane|americanhairline|hairscalptradingco)\./i.test(t)) return true;
  if (/Path=%2Flp%2F|Path=\/lp\//i.test(t)) return true;
  if (
    /https?:\/\//i.test(t) &&
    /(CampaignName|AdSetName|AdName|CampaignSource|utm_campaign|utm_source)=/i.test(t)
  ) {
    return true;
  }
  return false;
}

function isTellMeMoreIntakeConfig(cfg: FlowRow["trigger_config"]): boolean {
  const phrases = (cfg.phrases ?? []).map((p) => p.trim().toLowerCase());
  return phrases.some(
    (p) =>
      p.includes("tell me more") ||
      p.includes("know more about hair") ||
      p.includes("hi! tell me more"),
  );
}

// Matching — does the inbound text satisfy a keyword flow's trigger?
// ---------------------------------------------------------------------
function textMatches(text: string, cfg: FlowRow["trigger_config"]): boolean {
  const phrases = (cfg.phrases ?? []).map((p) => p.trim().toLowerCase()).filter(Boolean);
  if (phrases.length === 0) return false;
  const t = text.trim().toLowerCase();
  const mode = cfg.match ?? "contains";
  if (
    phrases.some((p) =>
      mode === "exact" ? t === p : mode === "starts" ? t.startsWith(p) : t.includes(p),
    )
  ) {
    return true;
  }
  // Ad / landing-page clicks arrive as https://lp…?CampaignName=… — start the
  // UTM intake flow even when the phrase "Hi! Tell me more" is not in the body.
  if (isLpOrCtwaClickPayload(text) && isTellMeMoreIntakeConfig(cfg)) {
    console.log(
      `[trigger-engine] keyword match via LP/CTWA click payload (tell-me-more intake)`,
    );
    return true;
  }
  return false;
}

/** True when free-text looks like a real answer (name/city/concern), not a UTM dump. */
function isAcceptableAskTextReply(
  text: string,
  opts?: { maxLen?: number },
): boolean {
  const t = (text ?? "").trim();
  if (!t) return false;
  const maxLen = opts?.maxLen ?? 80;
  if (t.length > maxLen) return false;
  if (/^https?:\/\//i.test(t)) return false;
  if (/\b(utm_|fbclid|gclid|ctwa_clid|placement\s*=)/i.test(t)) return false;
  if (t.includes("&") && t.includes("=")) return false;
  // Need at least 2 letters (Latin or Devanagari) — rejects "?", "1", "..."
  const letters = (t.match(/[A-Za-z\u0900-\u097F]/g) ?? []).join("");
  return letters.length >= 2;
}

function isLongFormAskVar(varName: string): boolean {
  const n = varName.trim().toLowerCase();
  return (
    n === "concern" ||
    n === "hair_concern" ||
    n === "extra_query" ||
    n === "query" ||
    n === "message" ||
    n === "feedback" ||
    n === "notes"
  );
}

/** LP wa.me links use PascalCase (AdSetName); sheet/n8n expect snake_case. */
const UTM_KEY_ALIASES: Array<[canonical: string, ...aliases: string[]]> = [
  ["campaign_name", "CampaignName", "utm_campaign"],
  ["adset_name", "AdSetName", "adsetname", "utm_adset"],
  ["ad_name", "AdName", "adname"],
  ["campaign_source", "CampaignSource", "utm_source"],
  ["placement", "Placement"],
  ["utm_source", "CampaignSource"],
  ["utm_campaign", "CampaignName"],
  ["utm_content", "utm_content"],
  ["utm_term", "utm_term"],
  ["utm_medium", "utm_medium"],
  ["fbclid", "fbclid"],
  ["gclid", "gclid"],
  ["wa_tracking", "wa_tracking"],
];

function putAliased(
  bag: Record<string, string>,
  key: string,
  value: string,
): void {
  if (!value || key in bag) return;
  bag[key] = value;
}

/** Ask nodes that collect identity — skip re-asking when already known
 *  (returning leads). Product / urgency / platform asks are NOT skipped. */
const IDENTITY_ASK_VARS = new Set([
  "name",
  "user_name",
  "fullname",
  "full_name",
  "city",
]);

function firstNonEmpty(...vals: Array<string | null | undefined>): string {
  for (const v of vals) {
    const s = String(v ?? "").trim();
    if (s) return s;
  }
  return "";
}

function isNameAskVar(varName: string): boolean {
  const n = varName.trim().toLowerCase();
  return n === "name" || n === "user_name" || n === "fullname" || n === "full_name";
}

function isCityAskVar(varName: string): boolean {
  return varName.trim().toLowerCase() === "city";
}

/** Known *confirmed* name for this run — used to skip ask-name nodes.
 *  Do NOT use WhatsApp profile_name: Meta/WA almost always sends a profile
 *  handle on new CTWA chats, which wrongly skipped "May I know your name?"
 *  and jumped straight to city. Only contact.name (captured earlier) or
 *  run vars count as known. */
function knownLeadName(ctx: RunContext): string {
  return firstNonEmpty(
    ctx.vars.user_name,
    ctx.vars.name,
    ctx.vars.Name,
    ctx.vars.full_name,
    String(ctx.contact.name ?? ""),
  );
}

/** Known city for this run (vars only — contacts table has no city column). */
function knownLeadCity(ctx: RunContext): string {
  return firstNonEmpty(ctx.vars.city, ctx.vars.City);
}

/**
 * Task 1 — CRM-backed lead (LSQ id / stage / lead number).
 * WA profile `name` alone does NOT count — new CTWA chats often arrive
 * with a profile handle and still need first-touch capture.
 */
function isCrmKnownLead(c: {
  lsq_lead_number?: string | null;
  lsq_prospect_id?: string | null;
  lsq_stage?: string | null;
} | null | undefined): boolean {
  if (!c) return false;
  if (String(c.lsq_lead_number ?? "").trim()) return true;
  if (String(c.lsq_prospect_id ?? "").trim()) return true;
  if (String(c.lsq_stage ?? "").trim()) return true;
  return false;
}

/**
 * Task 1 — returning chat: CRM-known OR we already sent them something
 * (AI/human/trigger). Those skip name/city re-intake; AI welcomes back
 * and asks their query instead.
 */
async function isReturningLead(
  admin: Admin,
  contactId: string,
  c: {
    name?: string | null;
    lsq_lead_number?: string | null;
    lsq_prospect_id?: string | null;
    lsq_stage?: string | null;
  } | null | undefined,
): Promise<boolean> {
  if (isCrmKnownLead(c)) return true;
  const { count } = await admin
    .from("messages")
    .select("id", { count: "exact", head: true })
    .eq("contact_id", contactId)
    .eq("direction", "outbound");
  return (count ?? 0) > 0;
}

/** Ad opener lines that should restart intake the same way "Hi! Tell me more" does. */
function isHairProductRestart(text: string): boolean {
  const t = text.trim().toLowerCase().replace(/\s+/g, " ");
  return (
    /i want to know more about (?:your )?hair patch\b/.test(t) ||
    /i want to know more about (?:your )?hair extensions\b/.test(t)
  );
}

/** Hi / Hey / Hello openers — including elongated "Heyy", "Hiii", "Hello+". */
function isGreetingOpener(text: string): boolean {
  const t = text.trim();
  if (!t) return false;
  // Whole-message opener (most common: "Heyy", "Hi!", "Hello there")
  if (/^(hey+|hi+|hii+|hello+|helo+|restart|start)\b/i.test(t)) return true;
  // Embedded greeting word (e.g. "Hi team") — require a real word boundary
  // so "his" / "high" do not count.
  return /\b(hello+|hi+|hey+|hii+|restart|start)\b/i.test(t);
}

/**
 * Prefill name/city on a new flow run from contact + the latest prior run
 * vars so returning leads are not asked again. Does not overwrite vars
 * already set on this run.
 */
async function hydrateIdentityVars(
  admin: Admin,
  contactId: string,
  ctx: RunContext,
): Promise<void> {
  // Only hydrate from contacts.name (user-/CRM-confirmed). profile_name is
  // not a substitute — see knownLeadName().
  const contactName = firstNonEmpty(String(ctx.contact.name ?? ""));
  if (contactName) {
    if (!ctx.vars.name?.trim()) ctx.vars.name = contactName;
    if (!ctx.vars.user_name?.trim()) ctx.vars.user_name = contactName;
  }

  if (knownLeadCity(ctx)) return;

  // Latest finished (or any) prior run for this contact that stored a city/name.
  const { data: priorRuns } = await admin
    .from("trigger_runs")
    .select("id")
    .eq("contact_id", contactId)
    .in("status", ["completed", "waiting", "failed", "running"])
    .order("created_at", { ascending: false })
    .limit(8);

  const runIds = (priorRuns ?? []).map((r) => r.id as string).filter(Boolean);
  if (runIds.length === 0) return;

  const { data: priorVars } = await admin
    .from("trigger_run_vars")
    .select("run_id, key, value")
    .in("run_id", runIds)
    .in("key", ["city", "City", "name", "user_name", "Name", "full_name"]);

  if (!priorVars?.length) return;

  // Prefer vars from the newest run that has them (runIds is newest-first).
  const byRun = new Map<string, Record<string, string>>();
  for (const row of priorVars) {
    const rid = row.run_id as string;
    const bag = byRun.get(rid) ?? {};
    bag[String(row.key)] = String(row.value ?? "");
    byRun.set(rid, bag);
  }
  for (const rid of runIds) {
    const bag = byRun.get(rid);
    if (!bag) continue;
    const priorName = firstNonEmpty(bag.user_name, bag.name, bag.Name, bag.full_name);
    const priorCity = firstNonEmpty(bag.city, bag.City);
    if (priorName) {
      if (!ctx.vars.name?.trim()) ctx.vars.name = priorName;
      if (!ctx.vars.user_name?.trim()) ctx.vars.user_name = priorName;
    }
    if (priorCity && !knownLeadCity(ctx)) {
      ctx.vars.city = priorCity;
    }
    if (knownLeadName(ctx) && knownLeadCity(ctx)) break;
  }
}

/**
 * If this ask node collects name/city and we already know the value,
 * skip the question. Returns:
 *   - { skip: false } → ask normally
 *   - { skip: true, branch: null } → follow default out-edge (ask_text)
 *   - { skip: true, branch: label } → follow labelled button edge
 */
function skipIdentityAskIfKnown(
  node: NodeRow,
  ctx: RunContext,
): { skip: false } | { skip: true; branch: string | null } {
  const cfg = node.config ?? {};
  const varName = String(cfg.var_name ?? "").trim();
  if (!varName || !IDENTITY_ASK_VARS.has(varName.toLowerCase())) {
    return { skip: false };
  }

  if (isNameAskVar(varName)) {
    const name = knownLeadName(ctx);
    if (!name) return { skip: false };
    ctx.vars[varName] = name;
    if (!ctx.vars.user_name?.trim()) ctx.vars.user_name = name;
    if (!ctx.vars.name?.trim()) ctx.vars.name = name;
    console.log(
      `[trigger-engine] skip identity ask node=${node.id} var=${varName} known name="${name}"`,
    );
    return { skip: true, branch: null };
  }

  if (isCityAskVar(varName)) {
    const city = knownLeadCity(ctx);
    if (!city) return { skip: false };
    ctx.vars[varName] = city;
    if (!ctx.vars.city?.trim()) ctx.vars.city = city;
    console.log(
      `[trigger-engine] skip identity ask node=${node.id} var=${varName} known city="${city}"`,
    );

    // ask_button / ask_list: match a city button so we follow the right edge.
    if (node.node_type === "ask_button" || node.node_type === "ask_list" || node.node_type === "message_buttons") {
      const buttons = Array.isArray(cfg.buttons)
        ? (cfg.buttons as Array<{ label?: string }>)
        : [];
      const labels = buttons
        .map((b) => String(b.label ?? "").trim())
        .filter(Boolean);
      const ci = city.toLowerCase();
      const hit = labels.find((l) => l.toLowerCase() === ci);
      if (hit) return { skip: true, branch: hit };
      // Custom city from a prior run — take the "other" branch if present,
      // then the next ask_text(city) will also skip because var is set.
      const other = labels.find((l) => /none of the above|other/i.test(l));
      if (other) return { skip: true, branch: other };
    }
    return { skip: true, branch: null };
  }

  return { skip: false };
}

/** Normalize campaign fingerprint for same-campaign compares. */
function campaignFingerprintFromBag(bag: Record<string, unknown> | null | undefined): string {
  if (!bag) return "";
  const lower = new Map<string, string>();
  for (const [k, v] of Object.entries(bag)) {
    const s = v == null ? "" : String(v).trim();
    if (s) lower.set(k.toLowerCase(), s);
  }
  const campaign =
    lower.get("campaign_name") ||
    lower.get("campaignname") ||
    lower.get("utm_campaign") ||
    "";
  const adset =
    lower.get("adset_name") ||
    lower.get("adsetname") ||
    lower.get("utm_adset") ||
    "";
  return `${campaign}|${adset}`.toLowerCase();
}

function campaignFingerprintFromInbound(inboundText: string): string {
  const attr = parseInboundAttribution(inboundText);
  if (attr) return campaignFingerprintFromBag(attr);
  return campaignFingerprintFromBag(seedVarsFromInbound(inboundText));
}

/**
 * Last completed intake's campaign fingerprint within the Task 1 window.
 * Used so a re-click of the same ad within 12h skips the trigger, while a
 * different campaign (or after 12h) starts intake again.
 */
async function recentCompletedIntakeCampaign(
  admin: Admin,
  contactId: string,
): Promise<{ runId: string; fingerprint: string } | null> {
  const cutoff = new Date(Date.now() - TASK1_SAME_CAMPAIGN_WINDOW_MS).toISOString();
  const { data: run } = await admin
    .from("trigger_runs")
    .select("id")
    .eq("contact_id", contactId)
    .eq("status", "completed")
    .gte("started_at", cutoff)
    .order("started_at", { ascending: false })
    .limit(1)
    .maybeSingle();
  if (!run?.id) return null;

  const { data: vars } = await admin
    .from("trigger_run_vars")
    .select("key, value")
    .eq("run_id", run.id)
    .in("key", [
      "campaign_name",
      "CampaignName",
      "utm_campaign",
      "adset_name",
      "AdSetName",
      "first_message",
      "inbound_text",
    ]);

  const bag: Record<string, unknown> = {};
  for (const row of vars ?? []) {
    const k = String(row.key ?? "");
    const v = String(row.value ?? "").trim();
    if (k && v) bag[k] = v;
  }
  let fp = campaignFingerprintFromBag(bag);
  if (!fp || fp === "|") {
    const seedText = String(bag.first_message ?? bag.inbound_text ?? "");
    if (seedText) fp = campaignFingerprintFromInbound(seedText);
  }
  return { runId: run.id as string, fingerprint: fp || "|" };
}

/** Placeholder / empty fingerprints must not block a fresh LP click. */
function isUsableCampaignFingerprint(fp: string | null | undefined): boolean {
  const s = (fp || "").trim().toLowerCase();
  if (!s || s === "|") return false;
  // Unresolved Meta templates: {{campaign.name}} / %7B%7Bcampaign.name%7D%7D
  if (s.includes("{{") || s.includes("%7b%7b") || s.includes("campaign.name")) {
    return false;
  }
  return true;
}

/** True when this "Hi! Tell me more" should NOT restart intake. */
function isSameCampaignReclick(
  inboundFp: string,
  lastFp: string | null | undefined,
): boolean {
  if (!isUsableCampaignFingerprint(inboundFp) || !isUsableCampaignFingerprint(lastFp)) {
    return false;
  }
  const a = (inboundFp || "|").toLowerCase();
  const b = (lastFp || "|").toLowerCase();
  return a === b;
}

/** Seed run vars from the opening inbound (UTM dump / wa.me text / URL). */
function seedVarsFromInbound(inboundText: string): Record<string, string> {
  const seedVars: Record<string, string> = {};
  const text = (inboundText ?? "").trim();
  if (!text) return seedVars;
  seedVars.inbound_text = text;
  seedVars.first_message = text;

  const fromText = parseUtm(text);
  if (fromText) {
    for (const [key, value] of Object.entries(fromText)) {
      if (value) seedVars[key] = value;
    }
  }

  const urlMatch = text.match(/(https?:\/\/[^\s]+)/);
  if (urlMatch) {
    try {
      const parsedUrl = new URL(urlMatch[0]);
      seedVars.Path = parsedUrl.pathname;
      for (const [key, value] of parsedUrl.searchParams.entries()) {
        if (value && !(key in seedVars)) seedVars[key] = value;
      }
    } catch {
      // ignore invalid URLs
    }
  }

  // Mirror LP PascalCase query keys onto the snake_case names n8n maps.
  const lower = new Map<string, string>();
  for (const [k, v] of Object.entries(seedVars)) {
    if (v) lower.set(k.toLowerCase(), v);
  }
  for (const [canonical, ...aliases] of UTM_KEY_ALIASES) {
    if (seedVars[canonical]) continue;
    for (const alias of [canonical, ...aliases]) {
      const hit = lower.get(alias.toLowerCase());
      if (hit) {
        putAliased(seedVars, canonical, hit);
        break;
      }
    }
  }
  return seedVars;
}

/** Read first non-empty value from utm bag + run vars (any case). */
function pickAttr(
  utmParams: Record<string, unknown>,
  vars: Record<string, string>,
  ...keys: string[]
): string {
  const lowerUtm = new Map<string, unknown>();
  for (const [k, v] of Object.entries(utmParams)) lowerUtm.set(k.toLowerCase(), v);
  const lowerVars = new Map<string, string>();
  for (const [k, v] of Object.entries(vars)) lowerVars.set(k.toLowerCase(), v);

  for (const key of keys) {
    const lk = key.toLowerCase();
    const fromUtm = lowerUtm.get(lk);
    if (fromUtm != null && String(fromUtm).trim()) return String(fromUtm).trim();
    const fromVar = lowerVars.get(lk);
    if (fromVar?.trim()) return fromVar.trim();
  }
  return "";
}

/** Match the inbound against the number's keyword flows and run the first
 *  hit — OR resume a flow that's waiting for this client's reply. Returns
 *  true if a flow handled the message (so the caller can skip the AI reply). */
export async function matchAndRunTriggers(params: {
  contactId: string;
  waId: string;
  bpid: string;
  inboundText: string;
  /** WhatsApp message type of the inbound ("text" | "image" | "video" |
   *  "audio" | "document" | "sticker" …). Lets a parked flow branch on
   *  whether the patient actually sent the media we asked for. */
  inboundType?: string;
  inboundMediaUrl?: string | null;
}): Promise<{ matched: boolean }> {
  const { contactId, waId, bpid, inboundText, inboundType, inboundMediaUrl } = params;
  const reply = buildReplyVars(inboundText, inboundType, inboundMediaUrl);
  // Bail only when there's truly nothing to act on — an image-only reply
  // (empty text) must still resume a flow that's waiting for media.
  if (!inboundText.trim() && reply.media_received !== "yes") return { matched: false };

  const admin = createServiceRoleClient();

  // Task 1 classification:
  //   • "Hi! Tell me more" / CTWA / ad link  → intake trigger (keyword flow)
  //   • Plain Hi / Hello                     → greeting (no new intake if recent)
  //   • Anything else after intake           → AI reply or human handoff
  const isAdOrLinkPayload =
    /\b(utm_|fbclid|gclid|ctwa_clid|placement\s*=)/i.test(inboundText) ||
    inboundText.toLowerCase().includes("tell me more") ||
    isHairProductRestart(inboundText) ||
    /\bhttps?:\/\//i.test(inboundText) ||
    /\b(facebook\.com|fb\.watch|instagram\.com|youtu\.be|youtube\.com)\b/i.test(
      inboundText,
    );
  const isGreetingRestart =
    !isAdOrLinkPayload && isGreetingOpener(inboundText);
  const inboundCampaignFp = isAdOrLinkPayload
    ? campaignFingerprintFromInbound(inboundText)
    : "";

  // -------------------------------------------------------------------------
  // Task 1 gate for "Hi! Tell me more" / CTWA:
  //   1) Start trigger on first click (or new campaign / after 12h).
  //   2) Same campaign again within 12h → do NOT restart → AI / handoff.
  //   3) Different campaign within 12h → restart intake.
  // -------------------------------------------------------------------------
  if (isAdOrLinkPayload) {
    const recentIntake = await recentCompletedIntakeCampaign(admin, contactId);
    const sameCampaignRecent =
      !!recentIntake &&
      isSameCampaignReclick(inboundCampaignFp, recentIntake.fingerprint);

    const { data: activeMid } = await admin
      .from("trigger_runs")
      .select("id, status")
      .eq("contact_id", contactId)
      .in("status", ["running", "waiting"])
      .order("started_at", { ascending: false })
      .limit(1);

    if (sameCampaignRecent) {
      // Same ad within 12h — never restart name/city intake.
      if (activeMid && activeMid.length > 0) {
        const resumed = await resumeWaitingRun(admin, {
          contactId,
          waId,
          bpid,
          inboundText,
          reply,
        });
        if (resumed) return { matched: true };
        // Keep existing run; don't stack a duplicate.
        return { matched: true };
      }
      console.log(
        `[trigger-engine] Task1 skip same-campaign re-click (<12h): ${contactId} fp="${inboundCampaignFp}" → AI`,
      );
      return { matched: false };
    }

    // New / different campaign (or outside 12h) — stop any parked run so the
    // keyword intake below can start fresh.
    if (activeMid && activeMid.length > 0) {
      await admin
        .from("trigger_runs")
        .update({ status: "stopped", finished_at: new Date().toISOString() })
        .eq("contact_id", contactId)
        .in("status", ["running", "waiting"]);
    }
    // Fall through to keyword matching (do NOT block returning leads here —
    // a fresh "Hi! Tell me more" must start the trigger).
  } else if (isGreetingRestart) {
    // Plain Hi/Hey — resume mid-flow if waiting; otherwise AI (no intake restart
    // within the 12h window after a completed intake).
    const { data: activeMid } = await admin
      .from("trigger_runs")
      .select("id, status")
      .eq("contact_id", contactId)
      .in("status", ["running", "waiting"])
      .order("started_at", { ascending: false })
      .limit(1);
    if (activeMid && activeMid.length > 0) {
      const resumed = await resumeWaitingRun(admin, {
        contactId,
        waId,
        bpid,
        inboundText,
        reply,
      });
      if (resumed) return { matched: true };
      return { matched: true };
    }
    const recentIntake = await recentCompletedIntakeCampaign(admin, contactId);
    if (recentIntake) {
      console.log(
        `[trigger-engine] Task1 skip greeting re-intake (<12h): ${contactId} → AI`,
      );
      return { matched: false };
    }
  } else {
    // Other messages (reconsult, questions, photos, …):
    // resume waiting flow if mid-intake; else AI / human (no new trigger).
    const resumed = await resumeWaitingRun(admin, {
      contactId,
      waId,
      bpid,
      inboundText,
      reply,
    });
    if (resumed) return { matched: true };
    if (await hasActiveRun(admin, contactId)) return { matched: false };
  }

  // 2) Template-reply flows — fire when this inbound is the first reply right
  //    after a template was sent to the client (optionally a named template).
  if (await runTemplateReplyFlow(admin, { contactId, waId, bpid, inboundText })) return { matched: true };

  // 2.5) New-contact flows — fire once when a brand-new number messages us for
  //      the first time. "New" = we've never sent this contact anything (no
  //      outbound) AND the contact row was created recently. The flow's own
  //      first reply / parked wait then keeps it from re-firing.
  {
    const { data: ncFlows } = await admin
      .from("trigger_flows")
      .select("id, business_phone_number_id, trigger_type, trigger_config, start_node_id, priority")
      .eq("business_phone_number_id", bpid)
      .eq("enabled", true)
      .eq("trigger_type", "new_contact")
      .order("priority", { ascending: true });
    const ncFlow = (ncFlows ?? []).find((f) => (f as FlowRow).start_node_id) as FlowRow | undefined;
    if (ncFlow) {
      const [{ count: outboundCount }, { data: c }] = await Promise.all([
        admin.from("messages").select("id", { count: "exact", head: true }).eq("contact_id", contactId).eq("direction", "outbound"),
        admin.from("contacts").select("created_at").eq("id", contactId).maybeSingle(),
      ]);
      const createdMs = c?.created_at ? Date.parse(c.created_at as string) : 0;
      const recentlyCreated = createdMs > 0 && Date.now() - createdMs < 60 * 60_000; // 1h
      if (!outboundCount && recentlyCreated && ncFlow.start_node_id) {
        await runFlow(admin, ncFlow, { contactId, waId, bpid }, ncFlow.start_node_id);
        return { matched: true };
      }
    }
  }

  // 2.7) First-message flows — only when this is NOT a "Hi! Tell me more"
  //      click (those use the keyword UTM intake). Session gap = 12h to match
  //      Task 1 retarget window.
  if (!isAdOrLinkPayload) {
    const { data: ncFlows } = await admin
      .from("trigger_flows")
      .select("id, business_phone_number_id, trigger_type, trigger_config, start_node_id, priority")
      .eq("business_phone_number_id", bpid)
      .eq("enabled", true)
      .eq("trigger_type", "first_message")
      .order("priority", { ascending: true });
    const fmFlow = (ncFlows ?? []).find((f) => (f as FlowRow).start_node_id) as FlowRow | undefined;
    if (fmFlow?.start_node_id) {
      const { data: recent } = await admin
        .from("messages")
        .select("timestamp")
        .eq("contact_id", contactId)
        .order("timestamp", { ascending: false })
        .limit(2);
      const prev = (recent ?? [])[1];
      const prevMs = prev?.timestamp ? Date.parse(prev.timestamp as string) : 0;
      const newSession =
        !prevMs || Date.now() - prevMs > TASK1_SAME_CAMPAIGN_WINDOW_MS;
      if (newSession) {
        await runFlow(
          admin,
          fmFlow,
          { contactId, waId, bpid },
          fmFlow.start_node_id,
          undefined,
          seedVarsFromInbound(inboundText),
        );
        return { matched: true };
      }
    }
  }

  // 3) Keyword intake ("Hi! Tell me more", …).
  //    Same-campaign <12h already returned above. Other non-ad messages that
  //    somehow reach here without matching a keyword just fall to AI.
  if (!isAdOrLinkPayload) {
    // Non-ad traffic: do not start keyword intake after a recent completed run.
    const recentIntake = await recentCompletedIntakeCampaign(admin, contactId);
    if (recentIntake) {
      return { matched: false };
    }
  }

  const { data: flows } = await admin
    .from("trigger_flows")
    .select("id, business_phone_number_id, trigger_type, trigger_config, start_node_id, priority")
    .eq("business_phone_number_id", bpid)
    .eq("enabled", true)
    .eq("trigger_type", "keyword")
    .order("priority", { ascending: true });

  for (const flow of (flows ?? []) as FlowRow[]) {
    if (!flow.start_node_id) continue;
    if (!textMatches(inboundText, flow.trigger_config)) continue;

    await runFlow(
      admin,
      flow,
      { contactId, waId, bpid },
      flow.start_node_id,
      undefined,
      seedVarsFromInbound(inboundText),
    );
    return { matched: true };
  }
  return { matched: false };
}

/** Run a 'template_reply' flow if the message just before this inbound was an
 *  outbound template (i.e. the patient is replying to a template we sent). */
async function runTemplateReplyFlow(
  admin: Admin,
  base: { contactId: string; waId: string; bpid: string; inboundText: string },
): Promise<boolean> {
  const { data: flows } = await admin
    .from("trigger_flows")
    .select("id, business_phone_number_id, trigger_type, trigger_config, start_node_id, priority")
    .eq("business_phone_number_id", base.bpid)
    .eq("enabled", true)
    .eq("trigger_type", "template_reply")
    .order("priority", { ascending: true });
  if (!flows || flows.length === 0) return false;

  // [0] = the inbound we just stored, [1] = the message before it.
  const { data: recent } = await admin
    .from("messages")
    .select("direction, type, template_name")
    .eq("contact_id", base.contactId)
    .order("timestamp", { ascending: false })
    .limit(2);
  const prev = (recent ?? [])[1];
  if (!prev || prev.direction !== "outbound" || prev.type !== "template") return false;
  const prevName = String(prev.template_name ?? "").trim().toLowerCase();

  for (const flow of flows as FlowRow[]) {
    if (!flow.start_node_id) continue;
    const want = String(flow.trigger_config?.template_name ?? "").trim().toLowerCase();
    if (want && want !== prevName) continue;

    // If the entry node mirrors the template's buttons, route directly on the
    // button the client tapped (Hindi → Hindi branch) instead of re-asking.
    const { nodes, edges } = await loadGraph(admin, flow.id);
    const start = nodes.get(flow.start_node_id);
    if (start && start.node_type === "message_buttons") {
      const label = pickButton(start, base.inboundText);
      if (label) {
        const nextId = resolveNext(start.id, label, edges, start);
        if (nextId) {
          await runFlow(admin, flow, base, nextId);
          return true;
        }
        // Button matched but no route out — fall through and run the
        // flow from the start node rather than silently doing nothing.
      }
    }
    // No button match (or plain entry) — run the flow from the start node.
    await runFlow(admin, flow, base, flow.start_node_id);
    return true;
  }
  return false;
}

// ---------------------------------------------------------------------
// Graph helpers
// ---------------------------------------------------------------------
async function loadGraph(
  admin: Admin,
  flowId: string,
): Promise<{ nodes: Map<string, NodeRow>; edges: EdgeRow[] }> {
  const { data: nodeRows } = await admin
    .from("trigger_nodes")
    .select("id, node_type, config, next_node_id")
    .eq("flow_id", flowId);
  const { data: edgeRows } = await admin
    .from("trigger_edges")
    .select("from_node_id, to_node_id, branch_label")
    .eq("flow_id", flowId);
  const nodes = new Map<string, NodeRow>(((nodeRows ?? []) as NodeRow[]).map((n) => [n.id, n]));
  return { nodes, edges: (edgeRows ?? []) as EdgeRow[] };
}

/** Match an inbound reply to one of a buttons-node's labels. Accepts the
 *  exact label (case-insensitive) or a 1-based number ("1" → first button).
 *  Returns the chosen label, or null if nothing matched. */
function pickButton(node: NodeRow, text: string): string | null {
  const cfg = node.config ?? {};
  // Handle both standard button arrays { label: string } and simple string arrays from Ask List / Ask Button
  let options: string[] = [];
  if (Array.isArray(cfg.list_options) && cfg.list_options.length > 0) {
    options = cfg.list_options.map(String).filter(Boolean);
  } else if (Array.isArray(cfg.buttons)) {
    options = cfg.buttons
      .map((b: any) => (typeof b === "string" ? b : String(b?.label ?? "")))
      .filter(Boolean);
  }

  console.log(`[trigger-engine] pickButton node=${node.id} options=[${options.join(", ")}] reply="${text}"`);
  if (options.length === 0) return null;

  // Normalize: "1. Hair Patch" / "1) Hair Patch" / "1 Hair Patch" → try number + bare text.
  const raw = text.trim();
  const reply = raw.toLowerCase();
  const numbered = reply.match(/^(\d{1,2})(?:[\.\)\:\-\]]|\s)+(.+)$/);
  const asNum = Number(numbered ? numbered[1] : reply);
  if (Number.isInteger(asNum) && asNum >= 1 && asNum <= options.length) {
    // Prefer the number when they replied "1" or "1. Hair Patch".
    // Do NOT use the trailing text alone when a number is present — that
    // used to allow a mistyped "1. something" to fuzzy-match the wrong row.
    console.log(`[trigger-engine] pickButton matched by number ${asNum} → "${options[asNum - 1]}"`);
    return options[asNum - 1];
  }

  const bare = (numbered ? numbered[2] : reply).trim().toLowerCase();

  const hit = options.find((o) => o.trim().toLowerCase() === bare);
  if (hit) {
    console.log(`[trigger-engine] pickButton matched by text → "${hit}"`);
    return hit;
  }
  // WhatsApp truncates list titles to 24 chars (buttons to 20). Match the
  // full option when the inbound text is exactly that truncated prefix.
  const prefix = options.find((o) => {
    const opt = o.trim();
    if (opt.length <= 20) return false;
    const lower = opt.toLowerCase();
    return lower.slice(0, 24) === bare || lower.slice(0, 20) === bare;
  });
  if (prefix) {
    console.log(`[trigger-engine] pickButton matched by truncated title → "${prefix}"`);
    return prefix;
  }
  // Unique substring only (e.g. "hair patch" inside "Hair Patch") — never
  // pick when 2+ options contain the reply (avoids Hair Patch vs SMP mixups).
  if (bare.length >= 3) {
    const contains = options.filter((o) => o.trim().toLowerCase().includes(bare));
    if (contains.length === 1) {
      console.log(`[trigger-engine] pickButton matched by unique contains → "${contains[0]}"`);
      return contains[0];
    }
  }
  // Voice / freeform: option name appears inside a longer reply
  // ("I'm in Mumbai right now" → Mumbai). Prefer longest unique hit.
  const embedded = options
    .map((o) => o.trim())
    .filter((o) => {
      const opt = o.toLowerCase();
      if (opt.length < 3) return false;
      if (/^none of the above$/i.test(o) || /^other$/i.test(o)) return false;
      return bare.includes(opt);
    })
    .sort((a, b) => b.length - a.length);
  if (embedded.length === 1) {
    console.log(`[trigger-engine] pickButton matched by embedded option → "${embedded[0]}"`);
    return embedded[0];
  }
  if (
    embedded.length > 1 &&
    embedded[0]!.length > embedded[1]!.length
  ) {
    console.log(`[trigger-engine] pickButton matched by longest embedded → "${embedded[0]}"`);
    return embedded[0]!;
  }
  console.log(`[trigger-engine] pickButton matched by text → null (no match)`);
  return null;
}

/** True when freeform/voice is a real question — not a short button tap. */
function looksLikeFreeformInquiry(text: string): boolean {
  const t = (text || "").trim();
  if (t.length < 12) return false;
  if (t.split(/\s+/).length < 3) return false;
  return /\b(want|wanted|inquire|enquiry|inquiry|looking|need|thinning|hairfall|hair fall|bald|extension|extensions|clip.?in|topper|wig|price|cost|kitna|charges?|consult|help|interested)\b/i.test(
    t,
  );
}

/**
 * Map messy voice/typed replies onto a list option via keywords, or onto a
 * "Need Help / Not Sure" fallback when present.
 */
function matchListOptionFromFreeform(
  options: string[],
  text: string,
): string | null {
  if (!options.length || !text.trim()) return null;
  const bare = text.trim().toLowerCase();

  const synonyms: Array<{ re: RegExp; hints: string[] }> = [
    {
      re: /\b(thinning|hair\s*fall|hairfall|bald|hair\s*loss|patch|system)\b/i,
      hints: ["hair patch", "front hairline", "scalp micro", "transplant"],
    },
    {
      re: /\b(permanent|keratin|bond|micro\s*ring|tape.?in)\b/i,
      hints: ["permanent"],
    },
    {
      re: /\b(clip.?in|clip on)\b/i,
      hints: ["clip-in", "clip-on", "clip on"],
    },
    {
      re: /\b(fringe|topper|toppers|volume|coverage)\b/i,
      hints: ["fringe", "topper"],
    },
    {
      re: /\b(servic(e|ing)|repair|maintain)\b/i,
      hints: ["servicing", "service"],
    },
    {
      re: /\b(smp|pigmentation|tattoo)\b/i,
      hints: ["scalp micro", "smp", "pigmentation"],
    },
    {
      re: /\b(transplant)\b/i,
      hints: ["transplant"],
    },
  ];

  for (const syn of synonyms) {
    if (!syn.re.test(bare)) continue;
    const hits = options.filter((o) => {
      const opt = o.toLowerCase();
      return syn.hints.some((h) => opt.includes(h));
    });
    if (hits.length === 1) return hits[0]!;
    if (hits.length > 1) {
      // Prefer the most specific (longest label) among hits
      return [...hits].sort((a, b) => b.length - a.length)[0]!;
    }
  }

  const help = options.find((o) =>
    /need help|not sure|^other$|none of the above/i.test(o),
  );
  if (help && looksLikeFreeformInquiry(text)) return help;
  return null;
}

function listOptionsFromNode(node: NodeRow): string[] {
  const cfg = node.config ?? {};
  if (Array.isArray(cfg.list_options) && cfg.list_options.length > 0) {
    return cfg.list_options.map(String).filter(Boolean);
  }
  if (Array.isArray(cfg.buttons)) {
    return cfg.buttons
      .map((b: { label?: string } | string) =>
        typeof b === "string" ? b : String(b?.label ?? ""),
      )
      .filter(Boolean);
  }
  return [];
}

/** Resolve the next node from `fromId`. `label` selects a branch edge; when
 *  null we take the unlabelled default out-edge, falling back to next_node_id. */
function resolveNext(
  fromId: string,
  label: string | null,
  edges: EdgeRow[],
  node: NodeRow | undefined,
): string | null {
  const outgoing = edges.filter((e) => e.from_node_id === fromId);
  console.log(`[trigger-engine] resolveNext from=${fromId} label=${JSON.stringify(label)} outgoing=${outgoing.length} edges=[${outgoing.map(e => `${e.branch_label ?? '(default)'}→${e.to_node_id}`).join(', ')}]`);
  if (label != null) {
    const want = label.trim().toLowerCase();
    const hit = outgoing.find(
      (e) => (e.branch_label ?? "").trim().toLowerCase() === want,
    );
    if (hit) {
      console.log(`[trigger-engine] resolveNext MATCHED branch "${label}" → ${hit.to_node_id}`);
      return hit.to_node_id;
    }
    // The tapped button's label didn't match any edge's branch label.
    // When there ARE labelled branches (e.g. product choices), do NOT
    // silently fall through to an arbitrary edge — that causes the
    // "wrong template" bug. Only fall through when there are NO
    // labelled branches at all.
    const hasLabelledBranches = outgoing.some((e) => e.branch_label);
    if (hasLabelledBranches) {
      console.warn(`[trigger-engine] resolveNext MISMATCH: reply "${label}" did not match any branch [${outgoing.map(e => e.branch_label).join(', ')}]. Stopping flow to prevent wrong routing.`);
      return null; // Dead-end instead of routing to wrong template
    }
  }
  // Prefer an explicit unlabeled (default) edge; else, if the node has
  // exactly one way out, just take it; else the node's linear next.
  const def = outgoing.find((e) => !e.branch_label);
  if (def) {
    console.log(`[trigger-engine] resolveNext following default edge → ${def.to_node_id}`);
    return def.to_node_id;
  }
  if (outgoing.length === 1) {
    console.log(`[trigger-engine] resolveNext following single edge → ${outgoing[0].to_node_id}`);
    return outgoing[0].to_node_id;
  }
  console.log(`[trigger-engine] resolveNext fallback to next_node_id=${node?.next_node_id ?? 'null'}`);
  return node?.next_node_id ?? null;
}

// ---------------------------------------------------------------------
// Execution
// ---------------------------------------------------------------------
async function runFlow(
  admin: Admin,
  flow: { id: string },
  base: { contactId: string; waId: string; bpid: string },
  startNodeId: string,
  existingRunId?: string,
  /** Vars to seed before execution — used on resume to inject the reply
   *  descriptors (images_received, last_reply_type, …) a condition reads. */
  seedVars?: Record<string, string>,
): Promise<void> {
  const { data: contact } = await admin
    .from("contacts")
    .select("*")
    .eq("id", base.contactId)
    .maybeSingle();

  let runId: string;
  if (existingRunId) {
    runId = existingRunId;
    await admin.from("trigger_runs").update({ status: "running" }).eq("id", runId);
  } else {
    const { data: run } = await admin
      .from("trigger_runs")
      .insert({ flow_id: flow.id, contact_id: base.contactId, status: "running", current_node_id: startNodeId })
      .select("id")
      .single();
    if (!run) return;
    runId = run.id as string;
  }

  const { nodes, edges } = await loadGraph(admin, flow.id);

  const ctx: RunContext = {
    contactId: base.contactId,
    waId: base.waId,
    bpid: base.bpid,
    runId,
    contact: (contact ?? {}) as Record<string, unknown>,
    vars: {},
  };
  // Hydrate any saved run vars, then layer on the just-received reply vars.
  const { data: savedVars } = await admin.from("trigger_run_vars").select("key, value").eq("run_id", runId);
  for (const v of savedVars ?? []) ctx.vars[v.key as string] = (v.value as string) ?? "";
  if (seedVars) for (const [k, val] of Object.entries(seedVars)) ctx.vars[k] = val;

  // Returning leads: pull name/city from contact + prior runs so ask-name /
  // ask-city nodes can be skipped; product questions still run.
  if (!existingRunId) {
    await hydrateIdentityVars(admin, base.contactId, ctx);
  } else if (!knownLeadName(ctx) || !knownLeadCity(ctx)) {
    // Resume path — fill gaps only (don't clobber reply just captured).
    await hydrateIdentityVars(admin, base.contactId, ctx);
  }

  let currentId: string | null = startNodeId;
  let steps = 0;
  console.log(`[trigger-engine] ▶ runFlow flowId=${flow.id} startNode=${startNodeId} contact=${base.contactId}`);
  try {
    while (currentId && steps < MAX_NODES_PER_RUN) {
      steps++;
      const node = nodes.get(currentId);
      if (!node) { console.warn(`[trigger-engine] node ${currentId} not found, stopping`); break; }
      console.log(`[trigger-engine] step ${steps}: executing node=${node.id} type=${node.node_type} config=${JSON.stringify(node.config)}`);
      const result = await executeNode(admin, node, ctx);
      console.log(`[trigger-engine] step ${steps}: result=${JSON.stringify(result)}`);

      if (result === AWAIT_REPLY) {
        // Park the run; the client's next message resumes it. If the node
        // has a timeout configured, also stamp resume_at so the tick worker
        // can fire the "timeout" branch when no reply arrives in time.
        const ms = durationMs((node.config ?? {}).timeout_value, (node.config ?? {}).timeout_unit);
        const resumeAt = ms > 0 ? new Date(Date.now() + ms).toISOString() : null;
        await admin
          .from("trigger_runs")
          .update({ status: "waiting", current_node_id: currentId, resume_at: resumeAt })
          .eq("id", runId);
        await persistVars(admin, runId, ctx.vars);
        return;
      }
      if (result === WAIT_DELAY) {
        const ms = durationMs((node.config ?? {}).minutes, "minutes");
        const resumeAt = ms > 0 ? new Date(Date.now() + ms).toISOString() : null;
        await admin
          .from("trigger_runs")
          .update({ status: "waiting", current_node_id: currentId, resume_at: resumeAt })
          .eq("id", runId);
        await persistVars(admin, runId, ctx.vars);
        return;
      }
      currentId = resolveNext(currentId, result, edges, node);
    }
    await admin
      .from("trigger_runs")
      .update({ status: "completed", finished_at: new Date().toISOString(), current_node_id: null })
      .eq("id", runId);
  } catch (e) {
    await admin
      .from("trigger_runs")
      .update({ status: "failed", error_message: e instanceof Error ? e.message : "run failed", finished_at: new Date().toISOString() })
      .eq("id", runId);
  }
}

/** Convert a {value, unit} duration (minutes/hours/days) to milliseconds.
 *  0 / invalid → 0 (no timeout). */
function durationMs(value: unknown, unit: unknown): number {
  const v = Number(value ?? 0);
  if (!Number.isFinite(v) || v <= 0) return 0;
  const u = String(unit ?? "minutes").toLowerCase();
  const mult =
    u === "days" ? 86_400_000
      : u === "hours" ? 3_600_000
        : u === "seconds" ? 1_000
          : 60_000;
  return v * mult;
}

/** Tick worker — resume any waiting run whose timeout (resume_at) has passed.
 *  Wait-for-reply nodes follow their "timeout" branch (or end the run if none);
 *  delay nodes follow their default out-edge. Called periodically by
 *  /api/triggers/tick. Returns how many runs were advanced. */
export async function resumeDueWaits(admin: Admin): Promise<{ resumed: number }> {
  const nowIso = new Date().toISOString();
  const { data: due } = await admin
    .from("trigger_runs")
    .select("id, flow_id, current_node_id, contact_id")
    .eq("status", "waiting")
    .not("resume_at", "is", null)
    .lte("resume_at", nowIso)
    .order("resume_at", { ascending: true })
    .limit(50);
  if (!due || due.length === 0) return { resumed: 0 };

  let resumed = 0;
  for (const run of due) {
    if (!run.current_node_id) continue;
    const { data: contact } = await admin
      .from("contacts")
      .select("wa_id, business_phone_number_id")
      .eq("id", run.contact_id as string)
      .maybeSingle();
    const { nodes, edges } = await loadGraph(admin, run.flow_id as string);
    const node = nodes.get(run.current_node_id as string);
    if (!node) {
      await admin.from("trigger_runs").update({ status: "completed", resume_at: null, finished_at: nowIso, current_node_id: null }).eq("id", run.id);
      continue;
    }
    // wait_reply → "timeout" branch (end if not wired); delay → default edge.
    const label = node.node_type === "wait_reply" ? "timeout" : null;
    const nextId = resolveNext(run.current_node_id as string, label, edges, node);
    if (!nextId) {
      await admin.from("trigger_runs").update({ status: "completed", resume_at: null, finished_at: nowIso, current_node_id: null }).eq("id", run.id);
      resumed++;
      continue;
    }
    await runFlow(
      admin,
      { id: run.flow_id as string },
      {
        contactId: run.contact_id as string,
        waId: (contact?.wa_id as string) ?? "",
        bpid: (contact?.business_phone_number_id as string) ?? "",
      },
      nextId,
      run.id as string,
    );
    resumed++;
  }
  return { resumed };
}

/** Derive the branch/condition variables describing a client's reply, so a
 *  "Wait for reply" → "Set a Condition" pair can check whether they actually
 *  sent what we asked for (e.g. images). Exposed as run vars:
 *    images_received  "yes" | "no"
 *    media_received   "yes" | "no"   (any image/video/audio/document)
 *    last_reply_type  "image" | "video" | "audio" | "document" | "text"
 *    last_reply_text  the raw text (empty for media-only replies) */
// Variables that describe the client's reply (set by buildReplyVars). A
// condition reading any of these auto-waits for a reply if none captured yet.
const REPLY_VAR_NAMES = [
  "images_received",
  "video_received",
  "audio_received",
  "document_received",
  "text_received",
  "media_received",
  "last_reply_type",
  "last_reply_text",
];

/** Drop the reply descriptors so a downstream condition waits for a new reply. */
function clearReplyVars(ctx: RunContext): void {
  for (const k of REPLY_VAR_NAMES) delete ctx.vars[k];
}

const IMAGE_EXTS = ["jpg", "jpeg", "png", "webp", "gif", "bmp", "heic", "heif", "avif", "svg", "tif", "tiff"];
const VIDEO_EXTS = ["mp4", "mov", "webm", "m4v", "3gp", "3gpp", "mkv", "avi"];
const AUDIO_EXTS = ["mp3", "ogg", "oga", "m4a", "wav", "aac", "opus", "amr"];
const DOC_EXTS = ["pdf", "doc", "docx", "xls", "xlsx", "ppt", "pptx", "txt", "csv", "zip", "rar"];

/** Best-effort file extension from a media URL (strips query string). */
function extOf(url?: string | null): string {
  if (!url) return "";
  try {
    const path = new URL(url, "http://x").pathname.toLowerCase();
    const m = path.match(/\.([a-z0-9]+)$/);
    return m ? m[1] : "";
  } catch {
    return "";
  }
}

function buildReplyVars(
  text: string,
  type?: string,
  mediaUrl?: string | null,
): Record<string, string> {
  const t = (type ?? "").toLowerCase();
  // Verify by the WhatsApp message type AND the file extension — so a photo
  // sent as a "document" (jpg/png) still counts as images_received, etc.
  const ext = extOf(mediaUrl);
  const isImage = t === "image" || t === "sticker" || IMAGE_EXTS.includes(ext);
  const isVideo = t === "video" || VIDEO_EXTS.includes(ext);
  const isAudio = t === "audio" || t === "voice" || t === "ptt" || AUDIO_EXTS.includes(ext);
  // Document only when it isn't actually an image/video/audio by extension.
  const isDoc = (t === "document" || DOC_EXTS.includes(ext)) && !isImage && !isVideo && !isAudio;
  const hasMedia = isImage || isVideo || isAudio || isDoc || Boolean(mediaUrl);
  const kind = isImage
    ? "image"
    : isVideo
      ? "video"
      : isAudio
        ? "audio"
        : isDoc
          ? "document"
          : "text";
  return {
    last_reply_text: text ?? "",
    last_reply_type: kind,
    images_received: isImage ? "yes" : "no",
    video_received: isVideo ? "yes" : "no",
    audio_received: isAudio ? "yes" : "no",
    document_received: isDoc ? "yes" : "no",
    text_received: !hasMedia && (text ?? "").trim() ? "yes" : "no",
    media_received: hasMedia ? "yes" : "no",
  };
}

/** True if this contact already has a flow in progress (running or waiting),
 *  updated within the last 24h. Used to stop a second trigger from stacking a
 *  duplicate flow. The 24h window means a forgotten/stuck waiting run won't
 *  block this contact's triggers forever. */
async function hasActiveRun(admin: Admin, contactId: string): Promise<boolean> {
  const cutoff = new Date(Date.now() - 24 * 60 * 60_000).toISOString();
  const { count } = await admin
    .from("trigger_runs")
    .select("id", { count: "exact", head: true })
    .eq("contact_id", contactId)
    .in("status", ["running", "waiting"])
    .gte("updated_at", cutoff);
  return (count ?? 0) > 0;
}

/** If a run is parked waiting for THIS client's reply, match the reply to a
 *  branch and resume from there. Returns true if a run was resumed. */
async function resumeWaitingRun(
  admin: Admin,
  base: {
    contactId: string;
    waId: string;
    bpid: string;
    inboundText: string;
    reply: Record<string, string>;
  },
): Promise<boolean> {
  // Most recent waiting run (incl. ones with a timeout stamped) — a reply
  // beats the timeout. Pure delay nodes are skipped below (they only resume
  // on the tick, not on a message).
  const { data: run } = await admin
    .from("trigger_runs")
    .select("id, flow_id, current_node_id")
    .eq("contact_id", base.contactId)
    .eq("status", "waiting")
    .order("updated_at", { ascending: false })
    .limit(1)
    .maybeSingle();
  if (!run?.current_node_id) return false;

  const { nodes, edges } = await loadGraph(admin, run.flow_id as string);
  const node = nodes.get(run.current_node_id as string);
  if (!node) return false;

  // A condition node that was parked waiting for a reply (because it reads a
  // reply-variable like images_received) re-runs ITSELF with the reply vars
  // now seeded — so it evaluates against what the client just sent, then
  // follows its True/False branch.
  if (node.node_type === "condition") {
    await runFlow(
      admin,
      { id: run.flow_id as string },
      { contactId: base.contactId, waId: base.waId, bpid: base.bpid },
      run.current_node_id as string,
      run.id as string,
      base.reply,
    );
    return true;
  }

  // Only reply-waiting nodes resume on a message; a delay node waits for time.
  if (
    node.node_type !== "wait_reply" &&
    node.node_type !== "message_buttons" &&
    node.node_type !== "message_image_buttons" &&
    node.node_type !== "ask_text" &&
    node.node_type !== "ask_file" &&
    node.node_type !== "ask_list" &&
    node.node_type !== "ask_button"
  )
    return false;

  // A "Wait for reply" node resumes on ANY message — text or media — and
  // hands the reply vars to the downstream condition. A buttons node still
  // requires the client to pick one of its options.
  let label: string | null;
  const cfg = node.config ?? {};

  if (node.node_type === "wait_reply" || node.node_type === "ask_text" || node.node_type === "ask_file") {
    // Ask Text can require a real answer (not UTM dump / empty) before advancing.
    const vnEarly = String(cfg.var_name ?? "").trim();
    const {
      isAlchemaneBpid,
      extractIntakeFields,
      isPlausiblePersonName,
      normalizePersonName,
      looksLikeQuestionOrBotPrompt,
    } = await import("@/lib/intake-ai-extract");
    const alchemaneIntake = isAlchemaneBpid(base.bpid);

    const nameAskInvalidReply = (inbound: string, fallback: string) => {
      const t = inbound.trim();
      if (/\b(where|located|location|address|kahan)\b/i.test(t)) {
        return alchemaneIntake
          ? "We are Alchemane Hair Extensions (Mumbai). May I please have your name so we can continue?"
          : "We are based in Mumbai, Khar West. May I please have your name so we can continue?";
      }
      if (looksLikeQuestionOrBotPrompt(t)) {
        return (
          fallback ||
          "Please share just your name (for example: Priya) so we can continue."
        );
      }
      return (
        fallback || "Please tell us your name to proceed further."
      );
    };

    if (node.node_type === "ask_text" && cfg.remind_on_invalid) {
      const isAudioReply =
        base.reply.audio_received === "yes" ||
        base.reply.last_reply_type === "audio";
      // Voice arrived but Whisper transcript not ready yet — stay parked
      // quietly; transcribe-inbound-audio will kick again with the text.
      if (isAudioReply && !String(base.inboundText ?? "").trim()) {
        console.log(
          `[trigger-engine] ask_text waiting for Whisper transcript node=${node.id}`,
        );
        return true;
      }

      // Alchemane: AI extracts name/city from messy replies instead of
      // accepting raw text ("soniya from Andhra" → name Soniya + city Andhra).
      if (
        alchemaneIntake &&
        (isNameAskVar(vnEarly) || isCityAskVar(vnEarly)) &&
        String(base.inboundText ?? "").trim()
      ) {
        const focus = isNameAskVar(vnEarly) ? "name" : "city";
        const extracted = await extractIntakeFields({
          text: base.inboundText,
          focus,
        });
        if (!extracted.okForFocus) {
          const fallback =
            String(cfg.invalid_reply_message ?? "").trim() ||
            (focus === "name"
              ? "Please tell us your name to proceed further."
              : "Which city or area are you in?");
          const msg =
            focus === "name"
              ? nameAskInvalidReply(base.inboundText, fallback)
              : extracted.clarifyingQuestion || fallback;
          await sendText(
            {
              contactId: base.contactId,
              waId: base.waId,
              bpid: base.bpid,
              contact: {},
              vars: {},
            },
            msg,
          );
          return true;
        }
        if (extracted.name) {
          base.reply.user_name = extracted.name;
          base.reply.name = extracted.name;
          base.inboundText = extracted.name;
        }
        if (extracted.city) {
          base.reply.city = extracted.city;
        }
        if (extracted.productHint) {
          base.reply.product_hint = extracted.productHint;
        }
        console.log(
          `[trigger-engine] Alchemane AI extract focus=${focus} name=${extracted.name} city=${extracted.city}`,
        );
      } else {
        const nameAsk = isNameAskVar(vnEarly);
        const okText = isAcceptableAskTextReply(base.inboundText, {
          maxLen: isLongFormAskVar(vnEarly) ? 800 : 80,
        });
        const cleanedName = nameAsk
          ? normalizePersonName(base.inboundText)
          : null;
        const ok = nameAsk ? okText && Boolean(cleanedName) : okText;
        if (!ok) {
          const remindMsg = nameAsk
            ? nameAskInvalidReply(
                base.inboundText,
                String(cfg.invalid_reply_message ?? "").trim() ||
                  "Please tell us your name to proceed further.",
              )
            : String(cfg.invalid_reply_message ?? "").trim() ||
              (isLongFormAskVar(vnEarly)
                ? "Please share a short description to continue."
                : "Please tell us your name to proceed further.");
          await sendText(
            {
              contactId: base.contactId,
              waId: base.waId,
              bpid: base.bpid,
              contact: {},
              vars: {},
            },
            remindMsg,
          );
          return true; // stay parked on this ask_text node
        }
        if (cleanedName) {
          base.reply.user_name = cleanedName;
          base.reply.name = cleanedName;
          base.inboundText = cleanedName;
        }
      }
    } else if (node.node_type === "ask_text" && isNameAskVar(vnEarly)) {
      const cleanedName = normalizePersonName(base.inboundText);
      if (!cleanedName) {
        // Name ask without remind_on_invalid still must not save Hi/Hii/etc.
        await sendText(
          {
            contactId: base.contactId,
            waId: base.waId,
            bpid: base.bpid,
            contact: {},
            vars: {},
          },
          nameAskInvalidReply(
            base.inboundText,
            String(cfg.invalid_reply_message ?? "").trim() ||
              "Please tell us your name to proceed further.",
          ),
        );
        return true;
      }
      base.reply.user_name = cleanedName;
      base.reply.name = cleanedName;
      base.inboundText = cleanedName;
    }
    label = null; // freeform response, follows the single default out-edge
    const vn = vnEarly;
    if (vn && base.inboundText) {
      // Prefer AI-cleaned / normalized values already placed on base.reply.
      const valueForVar =
        (isNameAskVar(vn) && base.reply.user_name) ||
        (isCityAskVar(vn) && base.reply.city) ||
        base.inboundText;
      const nameToSave = isNameAskVar(vn)
        ? normalizePersonName(String(valueForVar))
        : null;
      base.reply[vn] = nameToSave || valueForVar;
      // Typed/extracted name wins over CTWA profile — persist for sheets + skip.
      if (isNameAskVar(vn) && nameToSave) {
        base.reply.name = nameToSave;
        base.reply.user_name = nameToSave;
        void admin
          .from("contacts")
          .update({ name: nameToSave })
          .eq("id", base.contactId)
          .then(({ error }) => {
            if (error) {
              console.warn("[trigger-engine] save typed name failed:", error.message);
            }
          });
      } else if (isNameAskVar(vn) && valueForVar && !nameToSave) {
        console.log(
          `[trigger-engine] skipped saving non-name "${String(valueForVar).slice(0, 40)}"`,
        );
      }
      // Post-thanks freeform query / voice → end intake and let AI guide
      // (prices / confidential / off-topic → human handoff inside AI).
      if (vn.toLowerCase() === "extra_query" && base.inboundText.trim()) {
        await completeRunAndReleaseToAi(admin, run, base);
        return true;
      }
    }
  } else {
    const isAudioReplyBtn =
      base.reply.audio_received === "yes" ||
      base.reply.last_reply_type === "audio";
    // Voice on ask_list / ask_button: wait for Whisper before matching options.
    if (isAudioReplyBtn && !String(base.inboundText ?? "").trim()) {
      console.log(
        `[trigger-engine] ${node.node_type} waiting for Whisper transcript node=${node.id}`,
      );
      return true;
    }

    let chosen = pickButton(node, base.inboundText);
    console.log(`[trigger-engine] resumeWaitingRun: pickButton result="${chosen}" for reply="${base.inboundText}" on node=${node.id} type=${node.node_type}`);

    // City list + spoken/typed freeform that didn't match a button.
    // Alchemane: AI extracts city (and name if present); otherwise raw capture.
    const vnList = String(cfg.var_name ?? "").trim().toLowerCase();
    if (
      chosen == null &&
      (node.node_type === "ask_list" || node.node_type === "ask_button") &&
      vnList === "city" &&
      String(base.inboundText ?? "").trim()
    ) {
      const opts = Array.isArray(cfg.buttons)
        ? cfg.buttons.map((b: { label?: string } | string) =>
            typeof b === "string" ? b : String(b?.label ?? ""),
          )
        : [];
      const { isAlchemaneBpid, extractIntakeFields } = await import(
        "@/lib/intake-ai-extract"
      );

      let cityText = String(base.inboundText).trim().slice(0, 80);
      if (isAlchemaneBpid(base.bpid)) {
        const extracted = await extractIntakeFields({
          text: base.inboundText,
          focus: "city",
          cityOptions: opts,
        });
        if (extracted.cityOption) {
          chosen = extracted.cityOption;
          base.reply.city = extracted.cityOption;
          if (extracted.name) {
            base.reply.user_name = extracted.name;
            base.reply.name = extracted.name;
          }
          if (extracted.productHint) {
            base.reply.product_hint = extracted.productHint;
          }
          console.log(
            `[trigger-engine] Alchemane city AI → option "${chosen}"`,
          );
        } else if (extracted.okForFocus && extracted.city) {
          cityText = extracted.city;
          base.reply.city = extracted.city;
          if (extracted.name) {
            base.reply.user_name = extracted.name;
            base.reply.name = extracted.name;
          }
        } else if (extracted.clarifyingQuestion) {
          await sendText(
            {
              contactId: base.contactId,
              waId: base.waId,
              bpid: base.bpid,
              contact: {},
              vars: {},
            },
            extracted.clarifyingQuestion,
          );
          return true;
        }
      } else {
        base.reply.city = cityText;
      }

      if (chosen == null) {
        base.reply.city = base.reply.city || cityText;
        const noneLabel =
          opts.find((o: string) => /none of the above/i.test(o)) ||
          opts.find((o: string) => /^other$/i.test(o)) ||
          null;
        if (noneLabel) {
          console.log(
            `[trigger-engine] city freeform/voice → "${noneLabel}" city="${base.reply.city}"`,
          );
          const midId = resolveNext(
            run.current_node_id as string,
            noneLabel,
            edges,
            node,
          );
          if (midId) {
            const { data: midNode } = await admin
              .from("trigger_nodes")
              .select("*")
              .eq("id", midId)
              .maybeSingle();
            const midCfg = (midNode?.config ?? {}) as Record<string, unknown>;
            const midVar = String(midCfg.var_name ?? "").trim().toLowerCase();
            // Skip redundant "type your city" when we already extracted it.
            if (
              midNode &&
              midNode.node_type === "ask_text" &&
              midVar === "city"
            ) {
              const afterCustom = resolveNext(
                midId,
                null,
                edges,
                midNode as NodeRow,
              );
              if (afterCustom) {
                await runFlow(
                  admin,
                  { id: run.flow_id as string },
                  {
                    contactId: base.contactId,
                    waId: base.waId,
                    bpid: base.bpid,
                  },
                  afterCustom,
                  run.id as string,
                  base.reply,
                );
                return true;
              }
            }
            chosen = noneLabel;
          }
        }
      }
    }

    // Post-photos query step: Type | Send a voice note | I'm all set.
    // Accept typed text / voice without requiring the button tap first.
    const vnBtn = String(cfg.var_name ?? "").trim().toLowerCase();
    const isExtraHelpMode =
      vnBtn === "extra_help_mode" ||
      (Array.isArray(cfg.buttons) &&
        cfg.buttons.some((b: { label?: string } | string) =>
          /^type$/i.test(typeof b === "string" ? b : String(b?.label ?? "")),
        ) &&
        cfg.buttons.some((b: { label?: string } | string) =>
          /voice note/i.test(
            typeof b === "string" ? b : String(b?.label ?? ""),
          ),
        ) &&
        cfg.buttons.some((b: { label?: string } | string) =>
          /i'?m all set/i.test(
            typeof b === "string" ? b : String(b?.label ?? ""),
          ),
        ));
    if (chosen == null && isExtraHelpMode) {
      const isAudio =
        base.reply.audio_received === "yes" ||
        base.reply.last_reply_type === "audio";
      const typedOk = isAcceptableAskTextReply(base.inboundText, { maxLen: 800 });
      let modeLabel: string | null = null;
      if (isAudio) {
        modeLabel = "Send a voice note";
        const t = (base.inboundText || "").trim();
        if (t) base.reply.extra_query = t;
      } else if (typedOk) {
        modeLabel = "Type";
        base.reply.extra_query = (base.inboundText || "").trim();
      }
      if (modeLabel) {
        base.reply.extra_help_mode = modeLabel;
        const hasPayload = Boolean(String(base.reply.extra_query || "").trim());
        // Already typed / voiced the question on this message → AI answers it.
        if (hasPayload) {
          console.log(
            `[trigger-engine] extra_help_mode shortcut → AI (${modeLabel})`,
          );
          await completeRunAndReleaseToAi(admin, run, base);
          return true;
        }
        const midId = resolveNext(run.current_node_id as string, modeLabel, edges, node);
        if (midId) {
          await runFlow(
            admin,
            { id: run.flow_id as string },
            { contactId: base.contactId, waId: base.waId, bpid: base.bpid },
            midId,
            run.id as string,
            base.reply,
          );
          return true;
        }
        chosen = modeLabel;
      }
    }

    if (chosen == null) {
      // Client typed / voiced something instead of tapping a button.
      if (isExtraHelpMode) {
        await sendText(
          { contactId: base.contactId, waId: base.waId, bpid: base.bpid, contact: {}, vars: {} },
          "Please tap Type, Send a voice note, or I'm all set — or just type / send a voice note now.",
        );
        return true;
      }

      const free = String(base.inboundText ?? "").trim();
      const opts = listOptionsFromNode(node);

      // Voice / freeform: map to a product option or "Need Help", else AI.
      // Avoid the dead-end "Please tap one of the options" when they already
      // said what they want (e.g. "inquire about hair thinning").
      if (free && opts.length > 0) {
        const soft = matchListOptionFromFreeform(opts, free);
        if (soft) {
          chosen = soft;
          base.reply.product_hint = free.slice(0, 200);
          if (/need help|not sure|other/i.test(soft)) {
            base.reply.extra_query = free.slice(0, 400);
          }
          console.log(
            `[trigger-engine] ask_list freeform/voice → "${soft}" from "${free.slice(0, 80)}"`,
          );
        } else if (looksLikeFreeformInquiry(free)) {
          base.reply.extra_query = free.slice(0, 400);
          base.reply.product_hint = free.slice(0, 200);
          console.log(
            `[trigger-engine] ask_list inquiry (no option) → release AI "${free.slice(0, 80)}"`,
          );
          await completeRunAndReleaseToAi(admin, run, base);
          return true;
        }
      }

      if (chosen == null) {
        // Soft-capture a name-like freeform so it isn't lost while they re-pick.
        const nameLike = free.match(
          /^(?:my name is|i am|i'm|this is|name is)\s+(.+)$/i,
        );
        if (nameLike?.[1]) {
          const typed = nameLike[1].trim().slice(0, 80);
          const { isPlausiblePersonName: okName } = await import(
            "@/lib/intake-ai-extract"
          );
          if (okName(typed)) {
            base.reply.user_name = typed;
            base.reply.name = typed;
            void admin
              .from("contacts")
              .update({ name: typed })
              .eq("id", base.contactId);
          }
        }
        const remindMsg =
          String(cfg.invalid_reply_message ?? "").trim() ||
          "Please tap one of the options above to continue 🙂";
        await sendText(
          {
            contactId: base.contactId,
            waId: base.waId,
            bpid: base.bpid,
            contact: {},
            vars: {},
          },
          remindMsg,
        );
        console.log(
          `[trigger-engine] ask_list/button no match → remind (stay waiting) reply="${free.slice(0, 80)}"`,
        );
        return true;
      }
    }
    label = chosen;
    const vn = String(cfg.var_name ?? "").trim();
    if (vn) base.reply[vn] = chosen;
  }

  console.log(`[trigger-engine] resumeWaitingRun: resolving next from node=${run.current_node_id} with label="${label}"`);
  const nextId = resolveNext(run.current_node_id as string, label, edges, node);
  if (!nextId) {
    await admin
      .from("trigger_runs")
      .update({ status: "completed", finished_at: new Date().toISOString(), current_node_id: null })
      .eq("id", run.id);
    return true;
  }
  await runFlow(
    admin,
    { id: run.flow_id as string },
    { contactId: base.contactId, waId: base.waId, bpid: base.bpid },
    nextId,
    run.id as string,
    base.reply,
  );
  return true;
}

/** Returns: null → follow default edge; a string → follow that branch label;
 *  AWAIT_REPLY → park for the patient's reply; WAIT_DELAY → park for the tick. */
/** Starting price used in the customer remark. Patch is ₹30,000; extensions and toppers are ₹20,000. */
function budgetAmountFor(product: string): string {
  const p = product.toLowerCase();
  if (p.includes("patch")) return "₹30,000";
  if (p.includes("extension") || p.includes("topper") || p.includes("fringe")) return "₹20,000";
  return "";
}

function budgetThing(product: string): string {
  const p = product.toLowerCase();
  if (p.includes("patch")) return "the hair patch";
  if (p.includes("topper") || p.includes("fringe")) return "the topper";
  if (p.includes("extension")) return "permanent extensions";
  return product || "this service";
}

/** Options the customer already tapped, in conversation order, without repeats. */
function selectedOptions(vars: Record<string, string>): string[] {
  const keys = ["product", "interested_in", "patch_type", "product_choice", "urgency", "platform"];
  const out: string[] = [];
  for (const key of keys) {
    const value = String(vars[key] || "").trim();
    if (!value) continue;
    if (out.some((item) => item.toLowerCase() === value.toLowerCase())) continue;
    out.push(value);
  }
  return out;
}

/** Price-gate answer → one CRM remark plus the temperature fields.
 *  Yes is a hot lead with budget. The other two taps say they may not have it. */
function priceIntentFields(vars: Record<string, string>): {
  price_reply?: string;
  lead_temperature?: "HOT" | "WARM" | "COLD";
  budget_fit?: "yes" | "maybe" | "no";
  budget_product?: string;
  budget_note?: string;
  remark?: string;
  query?: string;
} {
  const reply = String(vars.price_intent || "").trim();
  if (!reply) return {};
  const lower = reply.toLowerCase();
  const product =
    String(vars.budget_product || vars.interested_in || vars.product || "").trim() ||
    "this service";
  let lead_temperature: "HOT" | "WARM" | "COLD" = "WARM";
  let budget_fit: "yes" | "maybe" | "no" = "maybe";
  if (lower.startsWith("yes")) {
    lead_temperature = "HOT";
    budget_fit = "yes";
  } else if (lower.includes("just checking")) {
    lead_temperature = "COLD";
    budget_fit = "no";
  }
  const amount = budgetAmountFor(product);
  const thing = budgetThing(product);
  const hotMoney = amount ? `a budget of ${amount} for ${thing}` : `a budget for ${thing}`;
  const otherMoney = amount ? `the budget of ${amount} for ${thing}` : `the budget for ${thing}`;
  const picks = selectedOptions(vars);
  const interest = picks.length ? `, interested in ${picks.join(", ")}` : "";
  const city = String(vars.city || vars.City || "").trim();
  const cityBit = city ? ` City: ${city}.` : "";
  const remark =
    budget_fit === "yes"
      ? `Hot lead! Has ${hotMoney}${interest}. Selected: ${reply}.${cityBit}`
      : `${lead_temperature === "COLD" ? "Cold" : "Warm"} lead. May not have ${otherMoney}${interest}. Selected: ${reply}.${cityBit}`;
  return {
    price_reply: reply,
    lead_temperature,
    budget_fit,
    budget_product: product,
    budget_note: remark,
    remark,
    query: remark,
  };
}

async function executeNode(admin: Admin, node: NodeRow, ctx: RunContext): Promise<string | null> {
  const cfg = node.config ?? {};
  switch (node.node_type) {
    case "message_text": {
      await sendText(ctx, interpolate(String(cfg.text ?? ""), ctx));
      // We just asked the client something — discard any earlier reply
      // descriptors so a following condition waits for a FRESH reply, not the
      // one captured before this message.
      clearReplyVars(ctx);
      return null;
    }
    case "ask_text":
    case "ask_file": {
      if (node.node_type === "ask_text") {
        const skip = skipIdentityAskIfKnown(node, ctx);
        if (skip.skip) return skip.branch;
      }
      await sendText(ctx, interpolate(String(cfg.text ?? ""), ctx));
      clearReplyVars(ctx);
      return AWAIT_REPLY;
    }
    case "message_image":
    case "message_video": {
      const caption = interpolate(String(cfg.caption ?? cfg.text ?? ""), ctx);
      const mediaKind = node.node_type === "message_image" ? "image" : "video";
      // Multiple images send as a sequence of image messages (album-style in
      // the chat); caption rides the FIRST one only. Old single-media nodes
      // fall back to media_url.
      const list = Array.isArray(cfg.media_urls)
        ? (cfg.media_urls as unknown[]).map((u) => String(u ?? "").trim()).filter(Boolean)
        : [];
      const single = String(cfg.media_url ?? cfg.url ?? "").trim();
      const urls = list.length > 0 ? list : single ? [single] : [];
      for (let i = 0; i < urls.length; i++) {
        await sendMedia(ctx, mediaKind, urls[i], i === 0 ? caption : "");
      }
      if (urls.length === 0 && caption) await sendText(ctx, caption);
      clearReplyVars(ctx);
      return null;
    }
    case "message_image_buttons": {
      // Image(s) + caption + buttons. Extra images go first as plain image
      // messages; the LAST image becomes the header of the interactive buttons
      // message (image + caption + reply/link buttons), sent via /api/send-
      // message kind:"rich".
      const caption = interpolate(String(cfg.caption ?? cfg.text ?? ""), ctx);
      const buttons = Array.isArray(cfg.buttons)
        ? (cfg.buttons as Array<{ label?: string; url?: string }>)
        : [];
      const list = Array.isArray(cfg.media_urls)
        ? (cfg.media_urls as unknown[]).map((u) => String(u ?? "").trim()).filter(Boolean)
        : [];
      const single = String(cfg.media_url ?? "").trim();
      const urls = list.length > 0 ? list : single ? [single] : [];
      for (let i = 0; i < urls.length - 1; i++) await sendMedia(ctx, "image", urls[i], "");
      const header = urls.length > 0 ? urls[urls.length - 1] : "";

      const richButtons = buttons
        .map((b) => {
          const text = String(b.label ?? "").trim();
          const url = (b.url ?? "").trim();
          if (!text) return null;
          return url ? { type: "url", text, url } : { type: "quick_reply", text };
        })
        .filter(Boolean);
      const hasBranch = buttons.some((b) => !(b.url ?? "").trim() && (b.label ?? "").trim());
      const bodyText = caption || (richButtons.length > 0 ? "Please choose" : "");

      await callSend(ctx, {
        kind: "rich",
        text: bodyText,
        ...(header ? { media_url: header, media_kind: "image" } : {}),
        rich_buttons: richButtons,
      });
      return hasBranch ? AWAIT_REPLY : null;
    }
    case "wait_reply": {
      // Park until the client's next message (any type). On resume,
      // resumeWaitingRun follows the default out-edge with the reply vars
      // (images_received, last_reply_type, …) seeded for a condition.
      return AWAIT_REPLY;
    }
    case "message_buttons":
    case "ask_list":
    case "ask_button": {
      // Returning lead with known city (etc.) — skip the identity ask and
      // follow the matching branch (or default) without re-prompting.
      if (node.node_type === "ask_list" || node.node_type === "ask_button") {
        const skip = skipIdentityAskIfKnown(node, ctx);
        if (skip.skip) return skip.branch;
      }
      // Buttons can be branch buttons (no URL → client taps, flow branches) or
      // LINK buttons (URL set → tap opens the link, no branch). WhatsApp can't
      // mix a real link button with reply buttons, so we degrade gracefully.
      const buttons = Array.isArray(cfg.buttons)
        ? (cfg.buttons as Array<{ label?: string; url?: string }>)
        : [];
      const body = interpolate(String(cfg.text ?? ""), ctx);
      const replyLabels = buttons
        .filter((b) => !(b.url ?? "").trim())
        .map((b) => String(b.label ?? "").trim())
        .filter(Boolean);
      const linkBtns = buttons
        .filter((b) => (b.url ?? "").trim())
        .map((b) => ({ text: String(b.label ?? "").trim() || "Open link", url: (b.url ?? "").trim() }));

      // Pure single link → one tappable CTA URL button (no branch reply).
      if (replyLabels.length === 0 && linkBtns.length === 1) {
        await sendCtaUrl(ctx, body || linkBtns[0].text, linkBtns[0]);
        return null;
      }
      // Reply (branch) buttons present → send them; fold any links into the
      // body as text links (Meta forbids link + reply buttons together).
      if (replyLabels.length > 0) {
        const linkLines = linkBtns.map((l) => `${l.text}: ${l.url}`);
        await sendButtons(ctx, [body || "Please choose", ...linkLines].filter(Boolean).join("\n"), replyLabels);
        return AWAIT_REPLY;
      }
      // Only multiple links (no branch) → can't send >1 URL button free-form;
      // fold them all into the body text.
      if (linkBtns.length > 0) {
        const linkLines = linkBtns.map((l) => `${l.text}: ${l.url}`);
        await sendText(ctx, [body, ...linkLines].filter(Boolean).join("\n"));
        return null;
      }
      await sendText(ctx, body);
      return null;
    }
    case "send_template": {
      const templateName = String(cfg.template_name ?? "").trim();
      const mediaUrl = String(cfg.template_media_url ?? "").trim();
      if (templateName) {
        let components: any[] = [];

        // If the admin manually specified a media URL for the template header, inject it directly
        // This is structurally sound because the dashboard directly configures this now.
        if (mediaUrl) {
          // Attempt to guess the media type based on the URL extension (fallback to image)
          const isVideo = mediaUrl.toLowerCase().match(/\.(mp4|mov|avi|wmv|flv|mkv)$/i) || mediaUrl.includes('video');
          const isDoc = mediaUrl.toLowerCase().match(/\.(pdf|doc|docx|ppt|pptx|xls|xlsx|txt)$/i);
          const kind = isVideo ? "video" : isDoc ? "document" : "image";

          components.push({
            type: "header",
            parameters: [{ type: kind, [kind]: { link: mediaUrl } }]
          });
        }

        await callSend(ctx, {
          kind: "template",
          template_name: templateName,
          ...(components.length > 0 ? { template_components: components } : {})
        });
      }
      clearReplyVars(ctx);
      return null;
    }
    case "assign_agent": {
      const email = String(cfg.agent_email ?? "").trim();
      const userId = cfg.user_id ? String(cfg.user_id) : null;
      if (email || userId) {
        await admin
          .from("contacts")
          .update({
            assigned_to: userId,
            assigned_to_email: email || null,
            assigned_at: new Date().toISOString(),
          })
          .eq("id", ctx.contactId);
      }
      return null;
    }
    case "update_field_tag": {
      const patch: Record<string, unknown> = {};
      if (typeof cfg.lsq_stage === "string" && cfg.lsq_stage) patch.lsq_stage = cfg.lsq_stage;
      if (typeof cfg.status === "string" && cfg.status) patch.status = cfg.status;
      if (Array.isArray(cfg.add_label_ids) && cfg.add_label_ids.length > 0) {
        const existing = Array.isArray(ctx.contact.label_ids) ? (ctx.contact.label_ids as string[]) : [];
        patch.label_ids = Array.from(new Set([...existing, ...(cfg.add_label_ids as string[])]));
      }
      if (Object.keys(patch).length > 0) {
        await admin.from("contacts").update(patch).eq("id", ctx.contactId);
        Object.assign(ctx.contact, patch);
      }
      return null;
    }
    case "condition": {
      // config: { var?, op, value } → branch 'true' | 'false' via edges.
      const varName = String(cfg.var ?? "");
      // If the condition reads a reply-descriptor (images_received, …) but no
      // reply has been captured in this run yet, wait for the client's next
      // message first — so the operator doesn't need a separate "Wait for
      // reply" node before the condition. resumeWaitingRun re-runs this node
      // once a reply arrives.
      if (REPLY_VAR_NAMES.includes(varName) && !(varName in ctx.vars)) {
        return AWAIT_REPLY;
      }
      const subject = cfg.var ? (ctx.vars[String(cfg.var)] ?? "") : String(ctx.contact.lsq_stage ?? "");
      const value = String(cfg.value ?? "").toLowerCase();
      const op = String(cfg.op ?? "contains");
      const s = subject.toLowerCase();
      const pass = op === "equals" ? s === value : op === "starts" ? s.startsWith(value) : s.includes(value);
      return pass ? "true" : "false";
    }
    case "webhook": {
      const url = String(cfg.url ?? "").trim();
      if (url) {
        // Fire-and-forget — never block the WhatsApp conversation on n8n /
        // Google Sheets. A slow or hung webhook was causing 30–60s gaps
        // between the customer's tap and the next bot question.
        const contactUtm =
          ctx.contact.utm_params && typeof ctx.contact.utm_params === "object"
            ? (ctx.contact.utm_params as Record<string, unknown>)
            : {};
        // Prefer contact attribution; fall back to UTM keys seeded from the
        // opening inbound (covers race / silent first-message sheet rows).
        // LP prefill uses PascalCase (AdSetName) — merge those too.
        const utmParams: Record<string, unknown> = { ...contactUtm };
        const attrKeys = new Set([
          "fbclid",
          "ctwa_clid",
          "gclid",
          "msclkid",
          "ttclid",
          "placement",
          "source_id",
          "campaign_id",
          "ad_id",
          "adset_id",
          "campaign_name",
          "adset_name",
          "ad_name",
          "campaign_source",
          "wa_tracking",
          "campaignname",
          "adsetname",
          "adname",
          "campaignsource",
        ]);
        for (const [k, v] of Object.entries(ctx.vars)) {
          if (
            v &&
            (k.startsWith("utm_") || attrKeys.has(k.toLowerCase())) &&
            utmParams[k] == null
          ) {
            utmParams[k] = v;
          }
        }
        const campaignName = pickAttr(
          utmParams,
          ctx.vars,
          "campaign_name",
          "CampaignName",
          "utm_campaign",
        );
        const adsetName = pickAttr(
          utmParams,
          ctx.vars,
          "adset_name",
          "AdSetName",
          "adsetname",
          "utm_adset",
        );
        const adName = pickAttr(utmParams, ctx.vars, "ad_name", "AdName", "adname");
        const campaignSource = pickAttr(
          utmParams,
          ctx.vars,
          "campaign_source",
          "CampaignSource",
          "utm_source",
          "source",
        );
        const placement = pickAttr(utmParams, ctx.vars, "placement", "Placement");
        // Explicit start vs mid-flow update for n8n / Sheets.
        // First webhook in this run → start; later webhooks → update.
        // ALSO: if this contact already fired a sheet webhook in the last 24h
        // (even in a prior run — e.g. client re-clicks "Hi! Tell me more"),
        // force update so Flexi Funnel / Leads Data does not get duplicate rows.
        // Node config can override: { "flow_event": "start" | "update" }.
        const cfgEvent = String(cfg.flow_event ?? "").trim().toLowerCase();
        let flowEvent: "start" | "update";
        if (cfgEvent === "start" || cfgEvent === "update") {
          flowEvent = cfgEvent;
        } else {
          const prior = Number(ctx.vars.__flow_webhook_count || "0");
          flowEvent = prior > 0 ? "update" : "start";
          if (flowEvent === "start") {
            const cutoff = new Date(Date.now() - 24 * 60 * 60_000).toISOString();
            let recentQuery = admin
              .from("trigger_runs")
              .select("id")
              .eq("contact_id", ctx.contactId)
              .gte("started_at", cutoff)
              .limit(20);
            if (ctx.runId) recentQuery = recentQuery.neq("id", ctx.runId);
            const { data: recentRuns } = await recentQuery;
            const runIds = (recentRuns ?? []).map((r) => r.id as string);
            if (runIds.length > 0) {
              const { count } = await admin
                .from("trigger_run_vars")
                .select("run_id", { count: "exact", head: true })
                .in("run_id", runIds)
                .eq("key", "__flow_webhook_count");
              if ((count ?? 0) > 0) flowEvent = "update";
            }
          }
        }
        const nextCount = String(Number(ctx.vars.__flow_webhook_count || "0") + 1);
        ctx.vars.__flow_webhook_count = nextCount;
        ctx.vars.flow_event = flowEvent;

        const outboundVars: Record<string, string> = {};
        for (const [k, v] of Object.entries(ctx.vars)) {
          if (k.startsWith("__")) continue;
          outboundVars[k] = v;
        }

        const { isPlausiblePersonName } = await import("@/lib/intake-ai-extract");
        const payload = {
          contact_id: ctx.contactId,
          wa_id: ctx.waId,
          phone: ctx.waId,
          business_phone_number_id: ctx.bpid,
          // Flat fields n8n / Sheets map easily.
          // Name priority: typed / saved lead name → clean profile_name → "N/A".
          // Only fall back to WhatsApp profile_name when it passes
          // isPlausiblePersonName (rejects emojis like 💪/🎀🤍, ".", long
          // phrases, numbers, etc. → those become "N/A").
          name:
            firstNonEmpty(
              ctx.vars.user_name,
              ctx.vars.Name,
              ctx.vars.name,
              ctx.vars.full_name,
              String(ctx.contact.name ?? ""),
              isPlausiblePersonName(String(ctx.contact.profile_name ?? ""))
                ? String(ctx.contact.profile_name ?? "")
                : "",
            ) || "N/A",
          ctwa_name: String(ctx.contact.profile_name ?? ""),
          city: ctx.vars.city || ctx.vars.City || "",
          product:
            ctx.vars.product_choice ||
            ctx.vars.interested_in ||
            ctx.vars.product ||
            "",
          interested_in: ctx.vars.interested_in || "",
          product_choice: ctx.vars.product_choice || "",
          patch_type: ctx.vars.patch_type || "",
          urgency: ctx.vars.urgency || "",
          platform: ctx.vars.platform || "",
          inbound_text: ctx.vars.inbound_text || ctx.vars.first_message || "",
          utm_source: String(
            (ctx.contact.utm_source ??
              pickAttr(utmParams, ctx.vars, "utm_source", "CampaignSource")) ||
              "",
          ),
          utm_medium: pickAttr(utmParams, ctx.vars, "utm_medium"),
          utm_campaign: pickAttr(utmParams, ctx.vars, "utm_campaign", "CampaignName"),
          utm_content: pickAttr(utmParams, ctx.vars, "utm_content"),
          utm_term: pickAttr(utmParams, ctx.vars, "utm_term"),
          utm_id: pickAttr(utmParams, ctx.vars, "utm_id"),
          campaign_name: campaignName,
          adset_name: adsetName,
          ad_name: adName,
          campaign_source: campaignSource,
          placement,
          fbclid: pickAttr(utmParams, ctx.vars, "fbclid"),
          wa_tracking: pickAttr(utmParams, ctx.vars, "wa_tracking"),
          lead_source: "WhatsApp",
          ...priceIntentFields(ctx.vars),
          // n8n Decide: start = new row / retarget; update = edit same row
          flow_event: flowEvent,
          utm_params: utmParams,
          vars: outboundVars,
        };
        void fetch(url, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(payload),
          signal: AbortSignal.timeout(8_000),
        }).catch((err) => {
          console.warn(
            "[trigger-engine] webhook POST failed:",
            err instanceof Error ? err.message : err,
          );
        });
        const priceNote = priceIntentFields(ctx.vars).budget_note;
        if (priceNote) {
          await admin
            .from("contact_notes")
            .insert({
              contact_id: ctx.contactId,
              author_user_id: null,
              body: priceNote,
            })
            .then(({ error }) => {
              if (error) {
                console.warn("[trigger-engine] price note failed:", error.message);
              }
            });
        }
      }
      return null;
    }
    case "clear_variable": {
      if (typeof cfg.key === "string") delete ctx.vars[cfg.key];
      return null;
    }
    case "delay": {
      const minutes = Number(cfg.minutes ?? 0);
      return minutes > 0 ? WAIT_DELAY : null;
    }
    default:
      // Unknown / not-yet-implemented node types are skipped (default edge).
      return null;
  }
}

// ---------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------
async function persistVars(admin: Admin, runId: string, vars: Record<string, string>): Promise<void> {
  const keys = Object.keys(vars);
  if (keys.length === 0) return;
  await admin
    .from("trigger_run_vars")
    .upsert(keys.map((k) => ({ run_id: runId, key: k, value: vars[k] })), { onConflict: "run_id,key" });
}

/** Finish the intake run and hand the latest query to the AI advisor. */
async function completeRunAndReleaseToAi(
  admin: Admin,
  run: { id: string; flow_id: string },
  base: { contactId: string; waId: string; bpid: string; inboundText: string; reply: Record<string, string> },
): Promise<void> {
  await persistVars(admin, run.id as string, base.reply);
  await admin
    .from("trigger_runs")
    .update({
      status: "completed",
      finished_at: new Date().toISOString(),
      current_node_id: null,
    })
    .eq("id", run.id);

  const { enqueueAiAutoReply } = await import("@/lib/kick-inbound-automation");
  const ok = await enqueueAiAutoReply({
    contactId: base.contactId,
    waId: base.waId,
    bpid: base.bpid,
    debounceSeconds: 1,
  });
  console.log(
    `[trigger-engine] post-intake release → AI enqueued=${ok} contact=${base.contactId}`,
  );
}

function interpolate(text: string, ctx: RunContext): string {
  const name = String(ctx.contact.name ?? ctx.contact.profile_name ?? "").trim();
  const display = name || "there";
  const map: Record<string, string> = {
    name: display,
    first_name: name.split(" ")[0] || "there",
    phone: ctx.waId,
    // Numbered placeholders (copied from the magic_message template body where
    // {{1}} = customer name) — map {{1}} to the name so "Hi {{1}}," renders
    // "Hi Birjul," instead of the literal placeholder.
    "1": display,
    ...ctx.vars,
  };
  return text.replace(/\{\{\s*([\w-]+)\s*\}\}/g, (_, k) => map[k] ?? `{{${k}}}`);
}

async function sendText(ctx: RunContext, text: string): Promise<void> {
  if (!text.trim()) return;
  await callSend(ctx, { kind: "text", text });
}

async function sendMedia(
  ctx: RunContext,
  mediaKind: "image" | "video",
  url: string,
  caption: string,
): Promise<void> {
  await callSend(ctx, { kind: "media", media_kind: mediaKind, media_url: url, caption });
}

async function sendButtons(ctx: RunContext, bodyText: string, labels: string[]): Promise<void> {
  // Meta reply buttons: max 3, title ≤ 20 chars. More than that (or a
  // longer label) is sent as an interactive LIST — the customer taps
  // "See options" and WhatsApp opens its native list sheet.
  const buttons = labels.map((title) => ({ id: title, title }));
  const fits = labels.length <= 3 && labels.every((l) => l.length <= 20);
  await callSend(ctx, {
    kind: fits ? "interactive" : "list",
    body_text: bodyText,
    buttons,
  });
}

// A single tappable CTA URL button — opens the link, no branch reply. Evolution/
// Interakt fall back to the URL inline inside /api/send-message.
async function sendCtaUrl(ctx: RunContext, bodyText: string, btn: { text: string; url: string }): Promise<void> {
  await callSend(ctx, {
    kind: "rich",
    text: bodyText || btn.text,
    rich_buttons: [{ type: "url", text: btn.text.slice(0, 20), url: btn.url }],
  });
}

async function callSend(ctx: RunContext, extra: Record<string, unknown>): Promise<void> {
  const token = await getCredential("webhook_internal_token");
  if (!token) return;
  // Always 127.0.0.1 (not localhost) — Node can hang 30–60s resolving
  // localhost → ::1 when the server only listens on IPv4.
  const origin =
    process.env.INTERNAL_TICK_BASE || `http://127.0.0.1:${process.env.PORT || "3001"}`;
  try {
    const res = await fetch(`${origin}/api/send-message`, {
      method: "POST",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: JSON.stringify({ contact_id: ctx.contactId, wa_id: ctx.waId, ...extra }),
      signal: AbortSignal.timeout(20_000),
    });
    if (!res.ok) {
      console.error(`[trigger-engine] callSend HTTP ${res.status}:`, await res.text());
    }
  } catch (err) {
    console.error(
      "[trigger-engine] callSend Exception:",
      err instanceof Error ? err.message : err,
    );
  }
}
