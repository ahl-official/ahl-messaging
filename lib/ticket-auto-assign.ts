/**
 * Phase 1 step 3 — auto-assign tickets to person / department by topic.
 *
 * Rules live in app_settings (`ticket_auto_assign_rules`). Defaults map
 * AHL salon language → ticket department field + workspace team for
 * assignee pick (least open tickets). Disable with AUTO_TICKET_ASSIGN=0
 * or rules.enabled=false.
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
  /** Free-text operator notes (NL instructions) — stored for UI; matching uses `rules`. */
  instructions: string;
  rules: TicketAssignRule[];
};

export const DEFAULT_TICKET_ASSIGN_RULES: TicketAssignRulesConfig = {
  enabled: true,
  instructions:
    "Refunds / billing / money → Accounts (CRM team). Complaints / bad experience → Service (CRM). Appointments / repair / touch-up / service request → Service (Date Align). Price / package / new buy → Sales. Branch / delivery / slot ops → Ops (HT Done).",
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

/**
 * Resolve department + assignee for a new/open ticket from text + rules.
 * Does not write — caller applies the result.
 */
export async function resolveTicketAssignment(
  admin: SupabaseClient,
  opts: {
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

  const blob = [opts.categoryLabel, opts.title, opts.description]
    .filter(Boolean)
    .join("\n");
  let rule = matchTicketAssignRule(blob, config.rules);
  if (!rule) {
    // Category-only fallback when keywords miss.
    const cat = String(opts.categoryLabel ?? "").toLowerCase();
    if (cat.includes("complaint")) {
      rule = matchTicketAssignRule("complaint", config.rules);
    } else if (cat.includes("service")) {
      rule = matchTicketAssignRule("service request", config.rules);
    }
  }
  if (!rule) {
    return { ...empty, reason: "no_rule_match" };
  }

  let assignedTo: string | null = null;
  let assigneeEmail: string | null = null;

  if (rule.assignee_email) {
    const { data: byEmail } = await admin
      .from("team_members")
      .select("id, email")
      .eq("is_active", true)
      .ilike("email", rule.assignee_email)
      .maybeSingle();
    if (byEmail?.id) {
      assignedTo = byEmail.id as string;
      assigneeEmail = byEmail.email as string;
    }
  }

  if (!assignedTo && rule.team_name) {
    const { data: team } = await admin
      .from("teams")
      .select("id, name")
      .ilike("name", rule.team_name)
      .maybeSingle();
    if (team?.id) {
      const { data: members } = await admin
        .from("team_members")
        .select("id, email")
        .eq("is_active", true)
        .eq("team_id", team.id)
        .eq("pending_approval", false);
      const list = members ?? [];
      if (list.length > 0) {
        // Least open tickets wins; ties → stable by email.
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
        assignedTo = list[0].id as string;
        assigneeEmail = list[0].email as string;
      }
    }
  }

  return {
    department: rule.department,
    assigned_to: assignedTo,
    assignee_email: assigneeEmail,
    team_name: rule.team_name ?? null,
    rule_id: rule.id,
    reason: assignedTo ? "assigned" : "department_only",
  };
}

/** Apply assignment onto an existing ticket (department field + assigned_to). */
export async function applyTicketAutoAssign(
  admin: SupabaseClient,
  opts: {
    ticketId: string;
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
    ? `Auto-assigned to ${result.assignee_email ?? "teammate"} (${result.department ?? "n/a"}) via rule ${result.rule_id}`
    : `Auto-set department ${result.department} via rule ${result.rule_id} (no teammate on team ${result.team_name ?? "—"})`;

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
