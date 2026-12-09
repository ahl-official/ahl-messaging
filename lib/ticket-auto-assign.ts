/**
 * Phase 1 step 3 — auto-assign tickets for CRM agents.
 *
 * Person (primary): same agent who already owns the WhatsApp lead —
 *   1) contacts.assigned_to (auth user id) → team_members.user_id
 *   2) else contacts.lsq_owner_email → team_members.email
 * Department (secondary): keyword rules → Sales/Service/Ops/Accounts.
 * Fallback person: only if the lead has no owner — least-loaded member
 *   on the rule's team (e.g. CRM).
 *
 * Rules live in app_settings (`ticket_auto_assign_rules`).
 * Disable with AUTO_TICKET_ASSIGN=0 or rules.enabled=false.
 */

import type { SupabaseClient } from "@supabase/supabase-js";
import { getAppSetting, setAppSetting } from "@/lib/app-settings";

export const TICKET_AUTO_ASSIGN_RULES_KEY = "ticket_auto_assign_rules";

export type TicketDepartment = "Sales" | "Service" | "Ops" | "Accounts";

export type TicketAssignRule = {
  id: string;
  /** Keywords / phrases matched against title + description (case-insensitive). */
  match: string[];
  department: TicketDepartment;
  /** Workspace `teams.name` used to pick an assignee (optional). */
  team_name?: string | null;
  /** Optional fixed assignee email (wins over team round-robin). */
  assignee_email?: string | null;
};

export type TicketAssignRulesConfig = {
  enabled: boolean;
  /** Free-text operator notes (NL instructions) — also scanned for emails / dept hints. */
  instructions: string;
  /**
   * When true, a matching rule's assignee_email / team pick wins over the
   * WhatsApp lead owner (Periskope-style department routing).
   */
  prefer_rule_over_owner: boolean;
  rules: TicketAssignRule[];
};

export const DEFAULT_TICKET_ASSIGN_RULES: TicketAssignRulesConfig = {
  enabled: true,
  prefer_rule_over_owner: false,
  instructions:
    "Always assign the ticket to the CRM agent who owns that lead (inbox assignee or LSQ owner). Keywords only set Department. Fallback team pick is used only when the lead has no owner. Refunds→Accounts, complaints/service→Service, price→Sales, branch/slot→Ops.",
  rules: [
    {
      id: "billing",
      match: [
        "refund",
        "billing",
        "invoice",
        "payment",
        "money back",
        "paise wapas",
        "charge",
        "overcharge",
      ],
      department: "Accounts",
      team_name: "CRM",
    },
    {
      id: "complaint",
      match: [
        "complaint",
        "complain",
        "shikayat",
        "bad experience",
        "poor service",
        "disappointed",
        "fraud",
        "scam",
        "angry",
      ],
      department: "Service",
      team_name: "CRM",
    },
    {
      id: "service",
      match: [
        "service request",
        "repair",
        "replacement",
        "touch up",
        "touch-up",
        "adjustment",
        "appointment",
        "reschedule",
        "consultation",
        "booking",
        "service chahiye",
      ],
      department: "Service",
      team_name: "Date Align",
    },
    {
      id: "sales",
      match: [
        "price",
        "pricing",
        "cost",
        "package",
        "how much",
        "kitna",
        "buy",
        "interested",
        "quote",
      ],
      department: "Sales",
      team_name: "Sales",
    },
    {
      id: "ops",
      match: [
        "delivery",
        "delay",
        "address",
        "branch",
        "slot",
        "navi mumbai",
        "location",
        "far away",
      ],
      department: "Ops",
      team_name: "HT Done",
    },
  ],
};

function assignEnabledEnv(): boolean {
  const v = (process.env.AUTO_TICKET_ASSIGN ?? "1").trim().toLowerCase();
  return !(v === "0" || v === "false" || v === "off" || v === "no");
}

export function parseTicketAssignRules(raw: string | null | undefined): TicketAssignRulesConfig {
  if (!raw?.trim()) return structuredClone(DEFAULT_TICKET_ASSIGN_RULES);
  try {
    const parsed = JSON.parse(raw) as Partial<TicketAssignRulesConfig>;
    const rules = Array.isArray(parsed.rules)
      ? parsed.rules
          .filter((r) => r && typeof r === "object")
          .map((r, i) => ({
            id: String((r as TicketAssignRule).id || `rule_${i}`),
            match: Array.isArray((r as TicketAssignRule).match)
              ? (r as TicketAssignRule).match.map((m) => String(m ?? "").trim()).filter(Boolean)
              : [],
            department: (["Sales", "Service", "Ops", "Accounts"].includes(
              String((r as TicketAssignRule).department),
            )
              ? String((r as TicketAssignRule).department)
              : "Service") as TicketDepartment,
            team_name: (r as TicketAssignRule).team_name
              ? String((r as TicketAssignRule).team_name)
              : null,
            assignee_email: (r as TicketAssignRule).assignee_email
              ? String((r as TicketAssignRule).assignee_email).trim().toLowerCase()
              : null,
          }))
          .filter((r) => r.match.length > 0)
      : DEFAULT_TICKET_ASSIGN_RULES.rules;
    return {
      enabled: parsed.enabled !== false,
      prefer_rule_over_owner: parsed.prefer_rule_over_owner === true,
      instructions:
        typeof parsed.instructions === "string"
          ? parsed.instructions
          : DEFAULT_TICKET_ASSIGN_RULES.instructions,
      rules: rules.length > 0 ? rules : DEFAULT_TICKET_ASSIGN_RULES.rules,
    };
  } catch {
    return structuredClone(DEFAULT_TICKET_ASSIGN_RULES);
  }
}

export async function getTicketAssignRules(): Promise<TicketAssignRulesConfig> {
  const raw = await getAppSetting(TICKET_AUTO_ASSIGN_RULES_KEY);
  return parseTicketAssignRules(raw);
}

export async function setTicketAssignRules(
  config: TicketAssignRulesConfig,
): Promise<void> {
  await setAppSetting(TICKET_AUTO_ASSIGN_RULES_KEY, JSON.stringify(config));
}

/** Pick the first matching rule for free text (title/description/category). */
export function matchTicketAssignRule(
  text: string,
  rules: TicketAssignRule[],
): TicketAssignRule | null {
  const hay = text.toLowerCase();
  if (!hay.trim()) return null;
  for (const rule of rules) {
    if (rule.match.some((m) => m && hay.includes(m.toLowerCase()))) {
      return rule;
    }
  }
  return null;
}

export type TicketAssignResult = {
  department: TicketDepartment | null;
  assigned_to: string | null;
  assignee_email: string | null;
  team_name: string | null;
  rule_id: string | null;
  reason: string;
};

/** Resolve the CRM agent who already owns this WhatsApp lead. */
async function resolveLeadOwnerMember(
  admin: SupabaseClient,
  contactId: string | null | undefined,
): Promise<{ id: string; email: string; via: "assigned_to" | "lsq_owner_email" } | null> {
  if (!contactId) return null;

  const { data: contact } = await admin
    .from("contacts")
    .select("assigned_to, lsq_owner_email")
    .eq("id", contactId)
    .maybeSingle();
  if (!contact) return null;

  const authUserId = (contact.assigned_to as string | null) ?? null;
  if (authUserId) {
    const { data: byUser } = await admin
      .from("team_members")
      .select("id, email")
      .eq("user_id", authUserId)
      .eq("is_active", true)
      .maybeSingle();
    if (byUser?.id) {
      return {
        id: byUser.id as string,
        email: byUser.email as string,
        via: "assigned_to",
      };
    }
  }

  const ownerEmail = String(contact.lsq_owner_email ?? "")
    .trim()
    .toLowerCase();
  if (ownerEmail) {
    const { data: byEmail } = await admin
      .from("team_members")
      .select("id, email")
      .eq("is_active", true)
      .ilike("email", ownerEmail)
      .maybeSingle();
    if (byEmail?.id) {
      return {
        id: byEmail.id as string,
        email: byEmail.email as string,
        via: "lsq_owner_email",
      };
    }
  }

  return null;
}

async function pickLeastLoadedOnTeam(
  admin: SupabaseClient,
  teamName: string,
): Promise<{ id: string; email: string } | null> {
  const { data: team } = await admin
    .from("teams")
    .select("id, name")
    .ilike("name", teamName)
    .maybeSingle();
  if (!team?.id) return null;

  const { data: members } = await admin
    .from("team_members")
    .select("id, email")
    .eq("is_active", true)
    .eq("team_id", team.id)
    .eq("pending_approval", false);
  const list = members ?? [];
  if (list.length === 0) return null;

  const ids = list.map((m) => m.id as string);
  const { data: openRows } = await admin
    .from("tickets")
    .select("assigned_to")
    .in("assigned_to", ids)
    .not("status", "in", '("resolved","closed")');
  const counts = new Map<string, number>();
  for (const id of ids) counts.set(id, 0);
  for (const row of openRows ?? []) {
    const a = row.assigned_to as string | null;
    if (a && counts.has(a)) counts.set(a, (counts.get(a) ?? 0) + 1);
  }
  list.sort((a, b) => {
    const ca = counts.get(a.id as string) ?? 0;
    const cb = counts.get(b.id as string) ?? 0;
    if (ca !== cb) return ca - cb;
    return String(a.email).localeCompare(String(b.email));
  });
  return { id: list[0].id as string, email: list[0].email as string };
}

/**
 * Resolve department + assignee for a new/open ticket.
 * Person follows the lead owner; department follows keyword rules.
 */
export async function resolveTicketAssignment(
  admin: SupabaseClient,
  opts: {
    contactId?: string | null;
    title?: string | null;
    description?: string | null;
    categoryLabel?: string | null;
    rules?: TicketAssignRulesConfig;
  },
): Promise<TicketAssignResult> {
  const empty: TicketAssignResult = {
    department: null,
    assigned_to: null,
    assignee_email: null,
    team_name: null,
    rule_id: null,
    reason: "disabled_or_no_match",
  };

  if (!assignEnabledEnv()) {
    return { ...empty, reason: "env_disabled" };
  }

  const config = opts.rules ?? (await getTicketAssignRules());
  if (!config.enabled) {
    return { ...empty, reason: "rules_disabled" };
  }

  // 1) CRM lead owner (default person).
  const leadOwner = await resolveLeadOwnerMember(admin, opts.contactId);

  // 2) Keywords → department (+ optional fixed email / fallback team).
  const blob = [opts.categoryLabel, opts.title, opts.description]
    .filter(Boolean)
    .join("\n");
  let rule = matchTicketAssignRule(blob, config.rules);
  if (!rule) {
    const cat = String(opts.categoryLabel ?? "").toLowerCase();
    if (cat.includes("complaint")) {
      rule = matchTicketAssignRule("complaint", config.rules);
    } else if (cat.includes("service")) {
      rule = matchTicketAssignRule("service request", config.rules);
    }
  }

  // 3) NL instructions — scan for an email, or a department word.
  const instr = (config.instructions ?? "").trim();
  let instrEmail: string | null = null;
  let instrDept: TicketDepartment | null = null;
  if (instr) {
    const emailMatch = instr.match(
      /[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}/i,
    );
    if (emailMatch) instrEmail = emailMatch[0].toLowerCase();
    const lower = instr.toLowerCase();
    if (/\baccounts?\b|\bbilling\b|\brefund/.test(lower)) instrDept = "Accounts";
    else if (/\bservice\b|\bcomplaint/.test(lower)) instrDept = "Service";
    else if (/\bsales\b|\bpricing\b|\bprice\b/.test(lower)) instrDept = "Sales";
    else if (/\bops\b|\boperations?\b|\bbranch\b/.test(lower)) instrDept = "Ops";
  }

  let assignedTo: string | null = null;
  let assigneeEmail: string | null = null;
  let reason = "no_lead_owner";

  const preferRule = config.prefer_rule_over_owner === true;

  async function assignByEmail(
    email: string,
    why: string,
  ): Promise<boolean> {
    const { data: byEmail } = await admin
      .from("team_members")
      .select("id, email")
      .eq("is_active", true)
      .ilike("email", email)
      .maybeSingle();
    if (!byEmail?.id) return false;
    assignedTo = byEmail.id as string;
    assigneeEmail = byEmail.email as string;
    reason = why;
    return true;
  }

  // Prefer rule / NL assignee when configured.
  if (preferRule) {
    if (rule?.assignee_email) {
      await assignByEmail(rule.assignee_email, "rule_email_preferred");
    }
    if (!assignedTo && instrEmail) {
      await assignByEmail(instrEmail, "instructions_email");
    }
    if (!assignedTo && rule?.team_name) {
      const picked = await pickLeastLoadedOnTeam(admin, rule.team_name);
      if (picked) {
        assignedTo = picked.id;
        assigneeEmail = picked.email;
        reason = "rule_team_preferred";
      }
    }
  }

  // Default: lead owner wins.
  if (!assignedTo && leadOwner) {
    assignedTo = leadOwner.id;
    assigneeEmail = leadOwner.email;
    reason = `lead_owner_${leadOwner.via}`;
  }

  // Explicit rule email only if still unassigned.
  if (!assignedTo && rule?.assignee_email) {
    await assignByEmail(rule.assignee_email, "rule_email");
  }
  if (!assignedTo && instrEmail) {
    await assignByEmail(instrEmail, "instructions_email");
  }

  // Unowned lead → fall back to least-loaded on mapped team (usually CRM).
  if (!assignedTo && rule?.team_name) {
    const picked = await pickLeastLoadedOnTeam(admin, rule.team_name);
    if (picked) {
      assignedTo = picked.id;
      assigneeEmail = picked.email;
      reason = "fallback_team";
    }
  }

  const department = rule?.department ?? instrDept ?? null;

  if (!rule && !instrDept && !assignedTo) {
    return { ...empty, reason: "no_rule_match_and_no_owner" };
  }

  return {
    department,
    assigned_to: assignedTo,
    assignee_email: assigneeEmail,
    team_name: rule?.team_name ?? null,
    rule_id: rule?.id ?? null,
    reason: assignedTo
      ? reason
      : department
        ? "department_only"
        : reason,
  };
}

/** Apply assignment onto an existing ticket (department field + assigned_to). */
export async function applyTicketAutoAssign(
  admin: SupabaseClient,
  opts: {
    ticketId: string;
    contactId?: string | null;
    title?: string | null;
    description?: string | null;
    categoryLabel?: string | null;
  },
): Promise<TicketAssignResult> {
  const result = await resolveTicketAssignment(admin, opts);
  if (!result.department && !result.assigned_to) return result;

  const now = new Date().toISOString();
  if (result.assigned_to) {
    await admin
      .from("tickets")
      .update({
        assigned_to: result.assigned_to,
        updated_at: now,
      })
      .eq("id", opts.ticketId)
      .is("assigned_to", null);
  }

  if (result.department) {
    const { data: deptDef } = await admin
      .from("ticket_field_defs")
      .select("id")
      .eq("key", "department")
      .eq("is_active", true)
      .maybeSingle();
    if (deptDef?.id) {
      await admin.from("ticket_field_values").upsert(
        {
          ticket_id: opts.ticketId,
          field_def_id: deptDef.id,
          value_text: result.department,
          updated_at: now,
        },
        { onConflict: "ticket_id,field_def_id" },
      );
    }
  }

  const note = result.assigned_to
    ? `Auto-assigned to lead owner ${result.assignee_email ?? "teammate"} (${result.department ?? "dept n/a"}; ${result.reason})`
    : `Auto-set department ${result.department} (${result.reason}; no lead owner / team member)`;

  await admin.from("ticket_comments").insert({
    ticket_id: opts.ticketId,
    member_id: null,
    body: note.slice(0, 4000),
    kind: "assignee_change",
  });

  console.log(
    `[ticket-auto-assign] ticket=${opts.ticketId} dept=${result.department} to=${result.assignee_email} reason=${result.reason}`,
  );
  return result;
}
