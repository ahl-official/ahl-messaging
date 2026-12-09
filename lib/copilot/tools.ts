import type { SupabaseClient } from "@supabase/supabase-js";
import type {
  CopilotToolKey,
  CopilotToolResult,
  CopilotToolsConfig,
} from "@/lib/copilot/settings-shared";
import {
  applyBpidScope,
  applyContactsScope,
  bpidAllowed,
  ensureContactInScope,
  type CopilotScope,
} from "@/lib/copilot/scope";
import {
  FEATURE_TOOL_SCHEMAS,
  executeFeatureTool,
} from "@/lib/copilot/feature-tools";

export type { CopilotToolResult };

function contactLabel(c: {
  name?: string | null;
  profile_name?: string | null;
  wa_id?: string | null;
}): string {
  return (
    c.name?.trim() ||
    c.profile_name?.trim() ||
    c.wa_id ||
    "Unknown"
  );
}

const NUMBER_FILTER_PROP = {
  type: "string",
  description:
    'Business number nickname or phone_number_id, e.g. "AHL Messaging", "Rahul CRM", or a Meta/WAHA id',
} as const;

async function resolveNumberFilter(
  admin: SupabaseClient,
  raw: unknown,
  scope?: CopilotScope,
): Promise<{ bpid: string; label: string } | null> {
  const filter = String(raw ?? "").trim();
  if (!filter) return null;

  const toLabel = (data: {
    phone_number_id: string;
    nickname?: string | null;
    verified_name?: string | null;
    display_phone_number?: string | null;
  }) =>
    (data.nickname as string | null)?.trim() ||
    (data.verified_name as string | null)?.trim() ||
    (data.display_phone_number as string | null)?.trim() ||
    (data.phone_number_id as string);

  // Exact phone_number_id match first.
  {
    const { data } = await admin
      .from("business_numbers")
      .select("phone_number_id, nickname, verified_name, display_phone_number")
      .eq("phone_number_id", filter)
      .maybeSingle();
    if (data?.phone_number_id) {
      const bpid = data.phone_number_id as string;
      if (scope && !bpidAllowed(scope, bpid)) return null;
      return { bpid, label: toLabel(data as typeof data & { phone_number_id: string }) };
    }
  }

  // Nickname / verified name / display phone fuzzy match.
  const { data: rows } = await admin
    .from("business_numbers")
    .select("phone_number_id, nickname, verified_name, display_phone_number")
    .or(
      `nickname.ilike.%${filter}%,verified_name.ilike.%${filter}%,display_phone_number.ilike.%${filter}%`,
    )
    .limit(20);

  const list = (rows ?? []).filter((r) =>
    scope ? bpidAllowed(scope, r.phone_number_id as string) : true,
  );
  if (list.length === 0) return null;

  const lower = filter.toLowerCase();
  const exact =
    list.find(
      (r) => (r.nickname as string | null)?.trim().toLowerCase() === lower,
    ) ??
    list.find(
      (r) =>
        (r.verified_name as string | null)?.trim().toLowerCase() === lower,
    ) ??
    list[0];

  return {
    bpid: exact.phone_number_id as string,
    label: toLabel(exact as typeof exact & { phone_number_id: string }),
  };
}

async function resolveMemberNames(
  admin: SupabaseClient,
  memberIds: string[],
): Promise<Map<string, string>> {
  const ids = [...new Set(memberIds.filter(Boolean))];
  const map = new Map<string, string>();
  if (ids.length === 0) return map;
  const { data } = await admin
    .from("team_members")
    .select("id, full_name, email")
    .in("id", ids);
  for (const m of data ?? []) {
    map.set(
      m.id as string,
      ((m.full_name as string | null)?.trim() ||
        (m.email as string | null) ||
        (m.id as string)) as string,
    );
  }
  return map;
}

/** contacts.assigned_to / tickets.assigned_to are auth user ids. */
async function resolveAssigneeNamesByUserId(
  admin: SupabaseClient,
  userIds: string[],
): Promise<Map<string, string>> {
  const ids = [...new Set(userIds.filter(Boolean))];
  const map = new Map<string, string>();
  if (ids.length === 0) return map;
  const { data } = await admin
    .from("team_members")
    .select("user_id, full_name, email")
    .in("user_id", ids);
  for (const m of data ?? []) {
    const uid = m.user_id as string;
    map.set(
      uid,
      ((m.full_name as string | null)?.trim() ||
        (m.email as string | null) ||
        uid) as string,
    );
  }
  return map;
}

function istDayBounds(dayRaw?: string): {
  day: string;
  startIso: string;
  endIso: string;
} {
  const day =
    String(dayRaw ?? "").trim() ||
    new Date().toLocaleDateString("en-CA", { timeZone: "Asia/Kolkata" });
  const start = new Date(`${day}T00:00:00+05:30`);
  const end = new Date(`${day}T24:00:00+05:30`);
  return { day, startIso: start.toISOString(), endIso: end.toISOString() };
}

export function toolSchemasForEnabled(enabled: CopilotToolsConfig): Array<{
  type: "function";
  function: {
    name: CopilotToolKey;
    description: string;
    parameters: Record<string, unknown>;
  };
}> {
  const all: Array<{
    name: CopilotToolKey;
    description: string;
    parameters: Record<string, unknown>;
  }> = [
    {
      name: "workspace_brief",
      description:
        "Get ops counts (unreplied, flagged, tickets, groups). Pass number_filter to scope to one WhatsApp number.",
      parameters: {
        type: "object",
        properties: { number_filter: NUMBER_FILTER_PROP },
        additionalProperties: false,
      },
    },
    {
      name: "list_unreplied",
      description:
        "List/count chats waiting on us (last message inbound). Pass number_filter for a specific line like AHL Messaging. Defaults to 1:1 only.",
      parameters: {
        type: "object",
        properties: {
          number_filter: NUMBER_FILTER_PROP,
          groups_only: {
            type: "boolean",
            description: "If true, only WhatsApp groups",
          },
          limit: { type: "number", description: "Max example rows (default 10, max 40)" },
        },
        additionalProperties: false,
      },
    },
    {
      name: "list_flagged",
      description: "List flagged/important chats. Optional number_filter.",
      parameters: {
        type: "object",
        properties: {
          number_filter: NUMBER_FILTER_PROP,
          groups_only: { type: "boolean" },
          limit: { type: "number" },
        },
        additionalProperties: false,
      },
    },
    {
      name: "list_open_tickets",
      description:
        "Support tickets only (refunds/complaints). Do NOT use for CRM leads, Warm Lead, or Consultation Booked — use lead_stats.",
      parameters: {
        type: "object",
        properties: {
          number_filter: NUMBER_FILTER_PROP,
          limit: { type: "number" },
          unassigned_only: { type: "boolean" },
        },
        additionalProperties: false,
      },
    },
    {
      name: "lead_stats",
      description:
        "CRM lead analytics from contacts.lsq_stage. Use for: leads arrived today + assignees; Warm Lead / Consultation Booked marked today; current stage stock counts.",
      parameters: {
        type: "object",
        properties: {
          number_filter: NUMBER_FILTER_PROP,
          mode: {
            type: "string",
            enum: ["arrived", "marked", "stock", "auto"],
            description:
              "arrived = new lead contacts created that day; marked = stage changes into given stages that day (needs contact_stage_history); stock = currently in stage; auto = pick from question (default)",
          },
          stages: {
            type: "array",
            items: { type: "string" },
            description:
              'Exact CRM stages e.g. ["Warm Lead","Consultation Booked"]. Default for marked/stock depends on question.',
          },
          day: {
            type: "string",
            description: "IST calendar day YYYY-MM-DD (default today IST)",
          },
          limit: { type: "number", description: "Example rows (default 10)" },
        },
        additionalProperties: false,
      },
    },
    {
      name: "list_unassigned",
      description:
        "List open 1:1 chats with no dashboard assignee. Pass number_filter for a line. Set groups_only=true only if user asks for groups.",
      parameters: {
        type: "object",
        properties: {
          number_filter: NUMBER_FILTER_PROP,
          groups_only: { type: "boolean" },
          limit: { type: "number" },
        },
        additionalProperties: false,
      },
    },
    {
      name: "search_contacts",
      description: "Search contacts by name or phone digits. Optional number_filter.",
      parameters: {
        type: "object",
        properties: {
          query: { type: "string" },
          number_filter: NUMBER_FILTER_PROP,
          limit: { type: "number" },
        },
        required: ["query"],
        additionalProperties: false,
      },
    },
    {
      name: "get_team",
      description:
        "Full enabled teammate roster (is_active accounts). NOT who is online right now — use list_active_agents for that.",
      parameters: { type: "object", properties: {}, additionalProperties: false },
    },
    {
      name: "list_active_agents",
      description:
        "Who is online now (heartbeat ≤5m) and/or has dashboard activity today. Use for 'who is active today', 'who's online', availability — NOT get_team.",
      parameters: {
        type: "object",
        properties: {
          scope: {
            type: "string",
            enum: ["online", "today", "both"],
            description:
              "online = last seen ≤5 minutes; today = logged activity today; both = default",
          },
        },
        additionalProperties: false,
      },
    },
    {
      name: "assign_contact",
      description: "Assign a contact/chat to a team member (by member id or email).",
      parameters: {
        type: "object",
        properties: {
          contact_id: { type: "string" },
          member_id: { type: "string" },
          member_email: { type: "string" },
        },
        required: ["contact_id"],
        additionalProperties: false,
      },
    },
    {
      name: "create_ticket",
      description: "Create an open ticket linked to a contact.",
      parameters: {
        type: "object",
        properties: {
          contact_id: { type: "string" },
          title: { type: "string" },
          description: { type: "string" },
          priority: {
            type: "string",
            enum: ["low", "normal", "high", "urgent"],
          },
          assign_to_member_id: { type: "string" },
        },
        required: ["contact_id", "title"],
        additionalProperties: false,
      },
    },
    {
      name: "add_note",
      description: "Add a private internal note on a contact.",
      parameters: {
        type: "object",
        properties: {
          contact_id: { type: "string" },
          body: { type: "string" },
        },
        required: ["contact_id", "body"],
        additionalProperties: false,
      },
    },
    {
      name: "flag_contact",
      description: "Flag or unflag a contact as important.",
      parameters: {
        type: "object",
        properties: {
          contact_id: { type: "string" },
          flagged: { type: "boolean" },
        },
        required: ["contact_id", "flagged"],
        additionalProperties: false,
      },
    },
    ...FEATURE_TOOL_SCHEMAS,
  ];

  return all
    .filter((t) => enabled[t.name])
    .map((t) => ({
      type: "function" as const,
      function: {
        name: t.name,
        description: t.description,
        parameters: t.parameters,
      },
    }));
}

export async function executeCopilotTool(opts: {
  admin: SupabaseClient;
  name: string;
  args: Record<string, unknown>;
  enabled: CopilotToolsConfig;
  actor: { memberId: string; authUserId: string; email: string | null };
  scope: CopilotScope;
}): Promise<CopilotToolResult> {
  const name = opts.name as CopilotToolKey;
  if (!(name in opts.enabled) || !opts.enabled[name]) {
    return { ok: false, summary: `Tool "${opts.name}" is disabled in Copilot settings.` };
  }

  if (opts.scope.denyAll) {
    return {
      ok: false,
      summary: "No business numbers in your access list — cannot query data.",
    };
  }

  // Feature-domain tools (reports, calls, campaigns, …).
  {
    const feature = await executeFeatureTool({
      admin: opts.admin,
      name: opts.name,
      args: opts.args,
      enabled: opts.enabled,
      scope: opts.scope,
      resolveNumberFilter: (raw) =>
        resolveNumberFilter(opts.admin, raw, opts.scope),
    });
    if (feature) return feature;
  }

  const limit = Math.min(
    40,
    Math.max(1, Number(opts.args.limit ?? 10) || 10),
  );

  try {
    const numberScope = await resolveNumberFilter(
      opts.admin,
      opts.args.number_filter,
      opts.scope,
    );
    if (
      String(opts.args.number_filter ?? "").trim() &&
      !numberScope &&
      [
        "workspace_brief",
        "list_unreplied",
        "list_flagged",
        "list_open_tickets",
        "list_unassigned",
        "search_contacts",
        "lead_stats",
      ].includes(name)
    ) {
      return {
        ok: false,
        summary: `No accessible business number matched "${String(opts.args.number_filter)}". Try nickname like "AHL Messaging".`,
      };
    }

    const forceBpid = numberScope?.bpid ?? null;

    switch (name) {
      case "workspace_brief": {
        const openStatuses = ["open", "in_progress", "waiting"];
        let unrepliedQ = opts.admin
          .from("contacts")
          .select("id", { count: "exact", head: true })
          .eq("last_message_direction", "inbound")
          .or("is_group.is.null,is_group.eq.false");
        let flaggedQ = opts.admin
          .from("contacts")
          .select("id", { count: "exact", head: true })
          .eq("is_flagged", true);
        let ticketsOpenQ = opts.admin
          .from("tickets")
          .select("id", { count: "exact", head: true })
          .in("status", openStatuses);
        let ticketsUnassignedQ = opts.admin
          .from("tickets")
          .select("id", { count: "exact", head: true })
          .in("status", openStatuses)
          .is("assigned_to", null);
        let groupsUnrepliedQ = opts.admin
          .from("contacts")
          .select("id", { count: "exact", head: true })
          .eq("is_group", true)
          .eq("last_message_direction", "inbound");
        let groupsFlaggedQ = opts.admin
          .from("contacts")
          .select("id", { count: "exact", head: true })
          .eq("is_group", true)
          .eq("is_flagged", true);

        unrepliedQ = applyContactsScope(unrepliedQ, opts.scope, forceBpid) as typeof unrepliedQ;
        flaggedQ = applyContactsScope(flaggedQ, opts.scope, forceBpid) as typeof flaggedQ;
        ticketsOpenQ = applyBpidScope(ticketsOpenQ, opts.scope, "business_phone_number_id", forceBpid) as typeof ticketsOpenQ;
        ticketsUnassignedQ = applyBpidScope(ticketsUnassignedQ, opts.scope, "business_phone_number_id", forceBpid) as typeof ticketsUnassignedQ;
        groupsUnrepliedQ = applyContactsScope(groupsUnrepliedQ, opts.scope, forceBpid) as typeof groupsUnrepliedQ;
        groupsFlaggedQ = applyContactsScope(groupsFlaggedQ, opts.scope, forceBpid) as typeof groupsFlaggedQ;
        if (!unrepliedQ || !flaggedQ) {
          return { ok: false, summary: "No accessible numbers for workspace brief." };
        }

        const [
          unreplied,
          flagged,
          ticketsOpen,
          ticketsUnassigned,
          groupsUnreplied,
          groupsFlagged,
        ] = await Promise.all([
          unrepliedQ,
          flaggedQ,
          ticketsOpenQ ?? Promise.resolve({ count: 0 }),
          ticketsUnassignedQ ?? Promise.resolve({ count: 0 }),
          groupsUnrepliedQ ?? Promise.resolve({ count: 0 }),
          groupsFlaggedQ ?? Promise.resolve({ count: 0 }),
        ]);
        const data = {
          number: numberScope?.label ?? "your accessible numbers",
          unreplied_1to1: unreplied.count ?? 0,
          flagged: flagged.count ?? 0,
          open_tickets: ticketsOpen.count ?? 0,
          unassigned_open_tickets: ticketsUnassigned.count ?? 0,
          group_unreplied: groupsUnreplied.count ?? 0,
          group_flagged: groupsFlagged.count ?? 0,
        };
        return {
          ok: true,
          summary: `${data.number}: unreplied ${data.unreplied_1to1}, flagged ${data.flagged}, open tickets ${data.open_tickets} (${data.unassigned_open_tickets} unassigned), group unreplied ${data.group_unreplied}, group important ${data.group_flagged}.`,
          data,
        };
      }

      case "list_unreplied": {
        let countQ = opts.admin
          .from("contacts")
          .select("id", { count: "exact", head: true })
          .eq("last_message_direction", "inbound");
        let q = opts.admin
          .from("contacts")
          .select(
            "id, name, profile_name, wa_id, is_group, last_message_at, last_message_preview, assigned_to, business_phone_number_id",
          )
          .eq("last_message_direction", "inbound")
          .order("last_message_at", { ascending: true })
          .limit(limit);
        if (opts.args.groups_only) {
          countQ = countQ.eq("is_group", true);
          q = q.eq("is_group", true);
        } else {
          countQ = countQ.or("is_group.is.null,is_group.eq.false");
          q = q.or("is_group.is.null,is_group.eq.false");
        }
        countQ = applyContactsScope(countQ, opts.scope, forceBpid) as typeof countQ;
        q = applyContactsScope(q, opts.scope, forceBpid) as typeof q;
        if (!countQ || !q) {
          return { ok: false, summary: "No accessible numbers." };
        }
        const [{ count, error: countErr }, { data, error }] = await Promise.all([
          countQ,
          q,
        ]);
        if (countErr) return { ok: false, summary: countErr.message };
        if (error) return { ok: false, summary: error.message };
        const total = count ?? 0;
        const rows = (data ?? []).map((c) => ({
          id: c.id,
          label: contactLabel(c),
          wa_id: c.wa_id,
          is_group: Boolean(c.is_group),
          waiting_since: c.last_message_at,
          preview: (c.last_message_preview as string | null)?.slice(0, 120),
          number_id: c.business_phone_number_id,
        }));
        return {
          ok: true,
          summary: `${numberScope?.label ?? "Your numbers"}: ${total} unreplied ${opts.args.groups_only ? "group" : "1:1"} chat(s); showing ${rows.length}.`,
          data: {
            number: numberScope?.label ?? "your accessible numbers",
            total_count: total,
            examples: rows,
          },
        };
      }

      case "list_flagged": {
        let countQ = opts.admin
          .from("contacts")
          .select("id", { count: "exact", head: true })
          .eq("is_flagged", true);
        let q = opts.admin
          .from("contacts")
          .select(
            "id, name, profile_name, wa_id, is_group, flagged_at, last_message_preview, business_phone_number_id",
          )
          .eq("is_flagged", true)
          .order("flagged_at", { ascending: false })
          .limit(limit);
        if (opts.args.groups_only) {
          countQ = countQ.eq("is_group", true);
          q = q.eq("is_group", true);
        }
        countQ = applyContactsScope(countQ, opts.scope, forceBpid) as typeof countQ;
        q = applyContactsScope(q, opts.scope, forceBpid) as typeof q;
        if (!countQ || !q) {
          return { ok: false, summary: "No accessible numbers." };
        }
        const [{ count }, { data, error }] = await Promise.all([countQ, q]);
        if (error) return { ok: false, summary: error.message };
        const rows = (data ?? []).map((c) => ({
          id: c.id,
          label: contactLabel(c),
          is_group: Boolean(c.is_group),
          flagged_at: c.flagged_at,
          preview: (c.last_message_preview as string | null)?.slice(0, 120),
        }));
        return {
          ok: true,
          summary: `${numberScope?.label ?? "Your numbers"}: ${count ?? 0} flagged; showing ${rows.length}.`,
          data: {
            number: numberScope?.label ?? "your accessible numbers",
            total_count: count ?? 0,
            examples: rows,
          },
        };
      }

      case "list_open_tickets": {
        let countQ = opts.admin
          .from("tickets")
          .select("id", { count: "exact", head: true })
          .in("status", ["open", "in_progress", "waiting"]);
        let q = opts.admin
          .from("tickets")
          .select(
            "id, title, status, priority, assigned_to, contact_id, business_phone_number_id, created_at, updated_at",
          )
          .in("status", ["open", "in_progress", "waiting"])
          .order("updated_at", { ascending: false })
          .limit(limit);
        if (opts.args.unassigned_only) {
          countQ = countQ.is("assigned_to", null);
          q = q.is("assigned_to", null);
        }
        // Non-admins: tickets they own/created, still number-scoped.
        if (!opts.scope.isAdmin) {
          countQ = countQ.or(
            `assigned_to.eq.${opts.scope.memberId},created_by.eq.${opts.scope.memberId}`,
          );
          q = q.or(
            `assigned_to.eq.${opts.scope.memberId},created_by.eq.${opts.scope.memberId}`,
          );
        }
        countQ = applyBpidScope(countQ, opts.scope, "business_phone_number_id", forceBpid) as typeof countQ;
        q = applyBpidScope(q, opts.scope, "business_phone_number_id", forceBpid) as typeof q;
        if (!countQ || !q) {
          return { ok: false, summary: "No accessible numbers." };
        }
        const [{ count }, { data, error }] = await Promise.all([countQ, q]);
        if (error) return { ok: false, summary: error.message };
        const names = await resolveMemberNames(
          opts.admin,
          (data ?? []).map((t) => t.assigned_to as string).filter(Boolean),
        );
        const rows = (data ?? []).map((t) => ({
          id: t.id,
          title: t.title,
          status: t.status,
          priority: t.priority,
          assigned_to: t.assigned_to,
          assignee_name: t.assigned_to
            ? names.get(t.assigned_to as string) ?? t.assigned_to
            : null,
          contact_id: t.contact_id,
        }));
        return {
          ok: true,
          summary: `${numberScope?.label ?? "Your numbers"}: ${count ?? 0} open ticket(s); showing ${rows.length}.`,
          data: {
            number: numberScope?.label ?? "your accessible numbers",
            total_count: count ?? 0,
            examples: rows,
          },
        };
      }

      case "list_unassigned": {
        let countQ = opts.admin
          .from("contacts")
          .select("id", { count: "exact", head: true })
          .is("assigned_to", null)
          .eq("status", "open");
        let q = opts.admin
          .from("contacts")
          .select(
            "id, name, profile_name, wa_id, is_group, last_message_at, last_message_preview, status, business_phone_number_id",
          )
          .is("assigned_to", null)
          .eq("status", "open")
          .order("last_message_at", { ascending: false })
          .limit(limit);
        if (opts.args.groups_only) {
          countQ = countQ.eq("is_group", true);
          q = q.eq("is_group", true);
        } else {
          countQ = countQ.or("is_group.is.null,is_group.eq.false");
          q = q.or("is_group.is.null,is_group.eq.false");
        }
        countQ = applyContactsScope(countQ, opts.scope, forceBpid) as typeof countQ;
        q = applyContactsScope(q, opts.scope, forceBpid) as typeof q;
        if (!countQ || !q) {
          return { ok: false, summary: "No accessible numbers." };
        }
        const [{ count }, { data, error }] = await Promise.all([countQ, q]);
        if (error) return { ok: false, summary: error.message };
        const rows = (data ?? []).map((c) => ({
          id: c.id,
          label: contactLabel(c),
          is_group: Boolean(c.is_group),
          preview: (c.last_message_preview as string | null)?.slice(0, 120),
          last_message_at: c.last_message_at,
        }));
        return {
          ok: true,
          summary: `${numberScope?.label ?? "Your numbers"}: ${count ?? 0} unassigned open ${opts.args.groups_only ? "group" : "1:1"} chat(s); showing ${rows.length}.`,
          data: {
            number: numberScope?.label ?? "your accessible numbers",
            total_count: count ?? 0,
            examples: rows,
          },
        };
      }

      case "search_contacts": {
        const query = String(opts.args.query ?? "").trim();
        if (!query) return { ok: false, summary: "query required" };
        const digits = query.replace(/\D/g, "");
        let q = opts.admin
          .from("contacts")
          .select(
            "id, name, profile_name, wa_id, is_group, assigned_to, lsq_stage, is_flagged, last_message_preview, business_phone_number_id",
          )
          .order("last_message_at", { ascending: false })
          .limit(limit);
        q = applyContactsScope(q, opts.scope, forceBpid) as typeof q;
        if (!q) return { ok: false, summary: "No accessible numbers." };
        if (digits.length >= 6) {
          q = q.ilike("wa_id", `%${digits.slice(-10)}%`);
        } else {
          q = q.or(
            `name.ilike.%${query}%,profile_name.ilike.%${query}%`,
          );
        }
        const { data, error } = await q;
        if (error) return { ok: false, summary: error.message };
        const rows = (data ?? []).map((c) => ({
          id: c.id,
          label: contactLabel(c),
          wa_id: c.wa_id,
          stage: c.lsq_stage,
          flagged: c.is_flagged,
          assigned_to: c.assigned_to,
        }));
        return {
          ok: true,
          summary: `Found ${rows.length} contact(s) for "${query}"${numberScope ? ` on ${numberScope.label}` : " in your numbers"}.`,
          data: rows,
        };
      }

      case "lead_stats": {
        const { day, startIso, endIso } = istDayBounds(
          opts.args.day as string | undefined,
        );
        const modeRaw = String(opts.args.mode ?? "auto").toLowerCase();
        const mode =
          modeRaw === "arrived" ||
          modeRaw === "marked" ||
          modeRaw === "stock"
            ? modeRaw
            : "auto";

        const stagesArg = Array.isArray(opts.args.stages)
          ? (opts.args.stages as unknown[])
              .map((s) => String(s ?? "").trim())
              .filter(Boolean)
          : [];
        const defaultMarked = ["Warm Lead", "Consultation Booked"];
        const stages =
          stagesArg.length > 0
            ? stagesArg
            : mode === "arrived"
              ? []
              : defaultMarked;

        const scopeLabel = numberScope?.label ?? "All numbers";

        type ArrivedBlock = {
          total_count: number;
          by_assignee: Array<{ assignee: string; count: number }>;
          examples: Array<Record<string, unknown>>;
        };
        let arrivedBlock: ArrivedBlock = {
          total_count: 0,
          by_assignee: [],
          examples: [],
        };

        // --- arrived: new CRM-linked contacts created that IST day ---
        if (mode === "arrived" || mode === "auto") {
          let countQ = opts.admin
            .from("contacts")
            .select("id", { count: "exact", head: true })
            .or("is_group.is.null,is_group.eq.false")
            .not("lsq_stage", "is", null)
            .gte("created_at", startIso)
            .lt("created_at", endIso);
          let q = opts.admin
            .from("contacts")
            .select(
              "id, name, profile_name, wa_id, lsq_stage, assigned_to, assigned_to_email, lsq_owner_name, lsq_owner_email, created_at, business_phone_number_id",
            )
            .or("is_group.is.null,is_group.eq.false")
            .not("lsq_stage", "is", null)
            .gte("created_at", startIso)
            .lt("created_at", endIso)
            .order("created_at", { ascending: false })
            .limit(limit);
          countQ = applyContactsScope(countQ, opts.scope, forceBpid) as typeof countQ;
          q = applyContactsScope(q, opts.scope, forceBpid) as typeof q;
          if (!countQ || !q) {
            return { ok: false, summary: "No accessible numbers for lead stats." };
          }
          const [{ count }, { data, error }] = await Promise.all([
            countQ,
            q,
          ]);
          if (error) return { ok: false, summary: error.message };

          const assigneeIds = (data ?? [])
            .map((c) => c.assigned_to as string | null)
            .filter(Boolean) as string[];
          const names = await resolveAssigneeNamesByUserId(
            opts.admin,
            assigneeIds,
          );

          const byAssignee = new Map<string, number>();
          for (const c of data ?? []) {
            const key =
              (c.assigned_to
                ? names.get(c.assigned_to as string)
                : null) ||
              (c.assigned_to_email as string | null)?.trim() ||
              (c.lsq_owner_name as string | null)?.trim() ||
              (c.lsq_owner_email as string | null)?.trim() ||
              "Unassigned";
            byAssignee.set(key, (byAssignee.get(key) ?? 0) + 1);
          }

          // Full-day assignee breakdown via a wider select when count > examples.
          let assigneeBreakdown = [...byAssignee.entries()].map(
            ([assignee, n]) => ({ assignee, count: n }),
          );
          if ((count ?? 0) > (data ?? []).length) {
            let allQ = opts.admin
              .from("contacts")
              .select(
                "assigned_to, assigned_to_email, lsq_owner_name, lsq_owner_email",
              )
              .or("is_group.is.null,is_group.eq.false")
              .not("lsq_stage", "is", null)
              .gte("created_at", startIso)
              .lt("created_at", endIso)
              .limit(2000);
            allQ = applyContactsScope(allQ, opts.scope, forceBpid) as typeof allQ;
            if (!allQ) {
              return { ok: false, summary: "No accessible numbers for lead stats." };
            }
            const { data: allRows } = await allQ;
            const moreIds = (allRows ?? [])
              .map((c) => c.assigned_to as string | null)
              .filter(Boolean) as string[];
            const moreNames = await resolveAssigneeNamesByUserId(
              opts.admin,
              moreIds,
            );
            const full = new Map<string, number>();
            for (const c of allRows ?? []) {
              const key =
                (c.assigned_to
                  ? moreNames.get(c.assigned_to as string)
                  : null) ||
                (c.assigned_to_email as string | null)?.trim() ||
                (c.lsq_owner_name as string | null)?.trim() ||
                (c.lsq_owner_email as string | null)?.trim() ||
                "Unassigned";
              full.set(key, (full.get(key) ?? 0) + 1);
            }
            assigneeBreakdown = [...full.entries()].map(
              ([assignee, n]) => ({ assignee, count: n }),
            );
          }
          assigneeBreakdown.sort((a, b) => b.count - a.count);

          const examples = (data ?? []).map((c) => ({
            id: c.id,
            label: contactLabel(c),
            stage: c.lsq_stage,
            assignee:
              (c.assigned_to
                ? names.get(c.assigned_to as string)
                : null) ||
              (c.assigned_to_email as string | null) ||
              (c.lsq_owner_name as string | null) ||
              "Unassigned",
            created_at: c.created_at,
          }));

          arrivedBlock = {
            total_count: count ?? 0,
            by_assignee: assigneeBreakdown,
            examples,
          };

          if (mode === "arrived") {
            return {
              ok: true,
              summary: `${scopeLabel}: ${count ?? 0} CRM lead(s) arrived on ${day} IST.`,
              data: {
                mode: "arrived",
                day_ist: day,
                number: scopeLabel,
                total_count: count ?? 0,
                by_assignee: assigneeBreakdown,
                examples,
              },
            };
          }
        }

        // --- marked: stage history into Warm / Consultation etc. ---
        const stageCounts: Record<string, number> = {};
        const markedExamples: Array<Record<string, unknown>> = [];
        let historyAvailable = true;
        let historyNote: string | null = null;

        if (mode === "marked" || mode === "auto" || mode === "stock") {
          if (mode === "marked" || mode === "auto") {
            let histQ = opts.admin
              .from("contact_stage_history")
              .select(
                "id, contact_id, to_stage, from_stage, assigned_to, assigned_to_email, lsq_owner_name, changed_at, business_phone_number_id",
              )
              .gte("changed_at", startIso)
              .lt("changed_at", endIso)
              .in("to_stage", stages.length ? stages : defaultMarked)
              .order("changed_at", { ascending: false })
              .limit(500);
            histQ = applyBpidScope(
              histQ,
              opts.scope,
              "business_phone_number_id",
              forceBpid,
            ) as typeof histQ;
            if (!histQ) {
              return { ok: false, summary: "No accessible numbers for lead stats." };
            }
            const { data: hist, error: histErr } = await histQ;
            if (histErr) {
              historyAvailable = false;
              historyNote =
                `Stage history unavailable (${histErr.message}). Apply migration 0138_contact_stage_history. Falling back to current stage stock (not "marked today").`;
            } else if (!(hist ?? []).length) {
              // Distinguish empty table vs no matches: probe any row.
              const { count: anyHist } = await opts.admin
                .from("contact_stage_history")
                .select("id", { count: "exact", head: true })
                .limit(1);
              if (!anyHist) {
                historyAvailable = false;
                historyNote =
                  "No stage-change history yet (table empty). Counts below are CURRENT stage stock, not moves marked today. History starts after migration 0138 + new CRM stage updates.";
              } else {
                for (const s of stages.length ? stages : defaultMarked) {
                  stageCounts[s] = 0;
                }
              }
            } else {
              for (const s of stages.length ? stages : defaultMarked) {
                stageCounts[s] = 0;
              }
              const contactIds = [
                ...new Set(
                  (hist ?? []).map((h) => h.contact_id as string),
                ),
              ];
              const { data: contacts } = contactIds.length
                ? await opts.admin
                    .from("contacts")
                    .select("id, name, profile_name, wa_id")
                    .in("id", contactIds.slice(0, 200))
                : { data: [] as Array<Record<string, unknown>> };
              const labelById = new Map(
                (contacts ?? []).map((c) => [
                  c.id as string,
                  contactLabel(c as {
                    name?: string | null;
                    profile_name?: string | null;
                    wa_id?: string | null;
                  }),
                ]),
              );
              const userIds = (hist ?? [])
                .map((h) => h.assigned_to as string | null)
                .filter(Boolean) as string[];
              const names = await resolveAssigneeNamesByUserId(
                opts.admin,
                userIds,
              );
              for (const h of hist ?? []) {
                const st = h.to_stage as string;
                stageCounts[st] = (stageCounts[st] ?? 0) + 1;
              }
              for (const h of (hist ?? []).slice(0, limit)) {
                markedExamples.push({
                  contact_id: h.contact_id,
                  label:
                    labelById.get(h.contact_id as string) ??
                    h.contact_id,
                  from_stage: h.from_stage,
                  to_stage: h.to_stage,
                  assignee:
                    (h.assigned_to
                      ? names.get(h.assigned_to as string)
                      : null) ||
                    (h.assigned_to_email as string | null) ||
                    (h.lsq_owner_name as string | null) ||
                    "Unassigned",
                  changed_at: h.changed_at,
                });
              }
            }
          }

          // stock fallback / explicit stock mode
          if (
            mode === "stock" ||
            !historyAvailable ||
            (mode === "auto" && !historyAvailable)
          ) {
            for (const stage of stages.length ? stages : defaultMarked) {
              let cq = opts.admin
                .from("contacts")
                .select("id", { count: "exact", head: true })
                .eq("lsq_stage", stage)
                .or("is_group.is.null,is_group.eq.false");
              cq = applyContactsScope(cq, opts.scope, forceBpid) as typeof cq;
              if (!cq) {
                stageCounts[stage] = 0;
                continue;
              }
              const { count } = await cq;
              stageCounts[stage] = count ?? 0;
            }
            if (!historyNote && mode === "stock") {
              historyNote =
                "Stock = contacts currently sitting in these stages (not filtered to today).";
            }
          }
        }

        const stageSummary = Object.entries(stageCounts)
          .map(([s, n]) => `${s}=${n}`)
          .join(", ");

        if (mode === "marked" || mode === "stock") {
          return {
            ok: true,
            summary: `${scopeLabel} ${mode} (${day} IST): ${stageSummary || "no stages"}.${historyNote ? " " + historyNote : ""}`,
            data: {
              mode,
              day_ist: day,
              number: scopeLabel,
              history_available: historyAvailable,
              caveat: historyNote,
              stage_counts: stageCounts,
              examples: markedExamples,
            },
          };
        }

        // auto: combine arrived + marked/stock
        return {
          ok: true,
          summary: `${scopeLabel} ${day} IST: arrived=${arrivedBlock.total_count}; stages: ${stageSummary || "n/a"}.${historyNote ? " " + historyNote : ""}`,
          data: {
            mode: "auto",
            day_ist: day,
            number: scopeLabel,
            arrived_today: arrivedBlock,
            history_available: historyAvailable,
            caveat: historyNote,
            stage_counts: stageCounts,
            stage_examples: markedExamples,
            note: "Tickets/refunds are NOT leads. Use these CRM stage numbers only.",
          },
        };
      }

      case "get_team": {
        const { data, error } = await opts.admin
          .from("team_members")
          .select("id, full_name, email, role, user_id, is_active, last_active_at")
          .eq("is_active", true)
          .order("full_name", { ascending: true })
          .limit(100);
        if (error) return { ok: false, summary: error.message };
        const members = (data ?? []).map((m) => ({
          id: m.id,
          name:
            (m.full_name as string | null)?.trim() ||
            (m.email as string | null) ||
            "Unknown",
          email: m.email,
          role: m.role,
          user_id: m.user_id,
          last_active_at: m.last_active_at,
        }));
        const namesLine =
          members.length === 0
            ? "none"
            : members.map((m) => m.name).join(", ");
        return {
          ok: true,
          summary: `Roster: ${members.length} enabled teammate account(s). Names: ${namesLine}. For who is online/today use list_active_agents.`,
          data: {
            total_count: members.length,
            members,
            note: "List EVERY name in members. This is the enabled roster, not live presence.",
          },
        };
      }

      case "list_active_agents": {
        const scopeRaw = String(opts.args.scope ?? "both").toLowerCase();
        const presence =
          scopeRaw === "online" || scopeRaw === "today" ? scopeRaw : "both";

        const { data: members, error: memErr } = await opts.admin
          .from("team_members")
          .select(
            "id, full_name, email, role, user_id, is_active, last_active_at",
          )
          .eq("is_active", true)
          .limit(200);
        if (memErr) return { ok: false, summary: memErr.message };

        const memberByUser = new Map(
          (members ?? [])
            .filter((m) => m.user_id)
            .map((m) => [m.user_id as string, m]),
        );
        const userIds = [...memberByUser.keys()];

        const fiveMinAgo = new Date(Date.now() - 5 * 60_000).toISOString();
        // Heartbeat writes user_activity_days.day in UTC (YYYY-MM-DD).
        const todayUtc = new Date().toISOString().slice(0, 10);
        const dayStartUtc = `${todayUtc}T00:00:00.000Z`;

        const onlineByUser = new Map<string, { last_seen_at: string }>();
        const todayByUser = new Map<
          string,
          { last_seen_at: string; active_seconds: number }
        >();

        if (userIds.length > 0 && (presence === "online" || presence === "both")) {
          const { data: sessions } = await opts.admin
            .from("user_sessions")
            .select("user_id, last_seen_at")
            .is("revoked_at", null)
            .gte("last_seen_at", fiveMinAgo)
            .in("user_id", userIds)
            .order("last_seen_at", { ascending: false })
            .limit(500);
          for (const s of sessions ?? []) {
            const uid = s.user_id as string;
            if (!onlineByUser.has(uid)) {
              onlineByUser.set(uid, {
                last_seen_at: s.last_seen_at as string,
              });
            }
          }
          // Also treat team_members.last_active_at ≤5m as online
          // (covers heartbeats that bump the member row).
          for (const m of members ?? []) {
            const uid = m.user_id as string | null;
            if (!uid || onlineByUser.has(uid) || !m.last_active_at) continue;
            if (
              new Date(m.last_active_at as string).getTime() >=
              Date.now() - 5 * 60_000
            ) {
              onlineByUser.set(uid, {
                last_seen_at: m.last_active_at as string,
              });
            }
          }
        }

        if (userIds.length > 0 && (presence === "today" || presence === "both")) {
          const { data: days } = await opts.admin
            .from("user_activity_days")
            .select("user_id, last_seen_at, active_seconds")
            .eq("day", todayUtc)
            .in("user_id", userIds)
            .limit(500);
          for (const d of days ?? []) {
            todayByUser.set(d.user_id as string, {
              last_seen_at: d.last_seen_at as string,
              active_seconds: Number(d.active_seconds ?? 0),
            });
          }
          // Fallback: last_active_at today when activity_days row missing.
          for (const m of members ?? []) {
            const uid = m.user_id as string | null;
            if (!uid || todayByUser.has(uid) || !m.last_active_at) continue;
            if ((m.last_active_at as string) >= dayStartUtc) {
              todayByUser.set(uid, {
                last_seen_at: m.last_active_at as string,
                active_seconds: 0,
              });
            }
          }
        }

        const label = (m: {
          full_name: string | null;
          email: string | null;
        }) =>
          (m.full_name as string | null)?.trim() ||
          (m.email as string | null) ||
          "Unknown";

        const online = [...onlineByUser.entries()]
          .map(([uid, s]) => {
            const m = memberByUser.get(uid)!;
            return {
              id: m.id,
              name: label(m),
              email: m.email,
              role: m.role,
              last_seen_at: s.last_seen_at,
              status: "online" as const,
            };
          })
          .sort((a, b) => a.name.localeCompare(b.name));

        const activeToday = [...todayByUser.entries()]
          .map(([uid, d]) => {
            const m = memberByUser.get(uid)!;
            return {
              id: m.id,
              name: label(m),
              email: m.email,
              role: m.role,
              last_seen_at: d.last_seen_at,
              active_minutes: Math.round(d.active_seconds / 60),
              status: onlineByUser.has(uid)
                ? ("online" as const)
                : ("active_today" as const),
            };
          })
          .sort((a, b) => a.name.localeCompare(b.name));

        const primary =
          presence === "online"
            ? online
            : presence === "today"
              ? activeToday
              : activeToday.length > 0
                ? activeToday
                : online;

        const namesLine =
          primary.length === 0
            ? "none"
            : primary.map((p) => p.name).join(", ");

        return {
          ok: true,
          summary: `Online now (≤5m): ${online.length}. Active today (${todayUtc}): ${activeToday.length}. Names: ${namesLine}`,
          data: {
            day: todayUtc,
            online_now_count: online.length,
            active_today_count: activeToday.length,
            online_now: online,
            active_today: activeToday,
            list_everyone: primary,
            note:
              primary.length === 0
                ? "Nobody has a live heartbeat or activity today. This is presence — not the full enabled roster (use get_team for that)."
                : "List EVERY name in list_everyone in your reply. Do not omit anyone.",
          },
        };
      }

      case "assign_contact": {
        if (!opts.scope.perms.can_assign_contacts && !opts.scope.isAdmin) {
          return { ok: false, summary: "You do not have can_assign_contacts." };
        }
        const contactId = String(opts.args.contact_id ?? "").trim();
        if (!contactId) return { ok: false, summary: "contact_id required" };
        const inScope = await ensureContactInScope(
          opts.admin,
          contactId,
          opts.scope,
        );
        if (!inScope.ok) return { ok: false, summary: inScope.reason };
        const memberId = String(opts.args.member_id ?? "").trim();
        const memberEmail = String(opts.args.member_email ?? "")
          .trim()
          .toLowerCase();

        let memberQuery = opts.admin
          .from("team_members")
          .select("id, user_id, full_name, email")
          .eq("is_active", true);
        if (memberId) memberQuery = memberQuery.eq("id", memberId);
        else if (memberEmail) memberQuery = memberQuery.ilike("email", memberEmail);
        else return { ok: false, summary: "member_id or member_email required" };

        const { data: m } = await memberQuery.maybeSingle();
        if (!m?.user_id) {
          return {
            ok: false,
            summary: "Member not found or missing auth user link",
          };
        }
        const { error } = await opts.admin
          .from("contacts")
          .update({
            assigned_to: m.user_id,
            assigned_to_email: m.email,
          })
          .eq("id", contactId);
        if (error) return { ok: false, summary: error.message };
        return {
          ok: true,
          summary: `Assigned contact ${contactId} to ${m.full_name ?? m.email}.`,
          data: { contact_id: contactId, assignee: m },
        };
      }

      case "create_ticket": {
        const contactId = String(opts.args.contact_id ?? "").trim();
        const title = String(opts.args.title ?? "").trim().slice(0, 200);
        if (!contactId || !title) {
          return { ok: false, summary: "contact_id and title required" };
        }
        const inScope = await ensureContactInScope(
          opts.admin,
          contactId,
          opts.scope,
        );
        if (!inScope.ok) return { ok: false, summary: inScope.reason };
        const { data: contact } = await opts.admin
          .from("contacts")
          .select("id, business_phone_number_id, name, profile_name")
          .eq("id", contactId)
          .maybeSingle();
        if (!contact) return { ok: false, summary: "Contact not found" };
        const now = new Date().toISOString();
        const priority = ["low", "normal", "high", "urgent"].includes(
          String(opts.args.priority),
        )
          ? String(opts.args.priority)
          : "normal";
        const assignTo = String(opts.args.assign_to_member_id ?? "").trim() || null;
        const { data: created, error } = await opts.admin
          .from("tickets")
          .insert({
            title,
            description: String(opts.args.description ?? "").trim() || null,
            status: "open",
            priority,
            assigned_to: assignTo,
            created_by: opts.actor.memberId,
            contact_id: contactId,
            business_phone_number_id: contact.business_phone_number_id ?? null,
            created_at: now,
            updated_at: now,
          })
          .select("id, title, status, priority")
          .single();
        if (error || !created) {
          return { ok: false, summary: error?.message ?? "Ticket create failed" };
        }
        await opts.admin.from("ticket_comments").insert({
          ticket_id: created.id,
          member_id: opts.actor.memberId,
          body: "Ticket created via Copilot",
          kind: "status_change",
        });
        return {
          ok: true,
          summary: `Created ticket ${created.id}: ${created.title}`,
          data: created,
        };
      }

      case "add_note": {
        const contactId = String(opts.args.contact_id ?? "").trim();
        const body = String(opts.args.body ?? "").trim();
        if (!contactId || !body) {
          return { ok: false, summary: "contact_id and body required" };
        }
        const inScope = await ensureContactInScope(
          opts.admin,
          contactId,
          opts.scope,
        );
        if (!inScope.ok) return { ok: false, summary: inScope.reason };
        const { data, error } = await opts.admin
          .from("contact_notes")
          .insert({
            contact_id: contactId,
            body: body.slice(0, 4000),
            created_by: opts.actor.authUserId,
            created_by_email: opts.actor.email,
          })
          .select("id, created_at")
          .single();
        if (error || !data) {
          return { ok: false, summary: error?.message ?? "Note failed" };
        }
        return {
          ok: true,
          summary: `Added note on contact ${contactId}.`,
          data,
        };
      }

      case "flag_contact": {
        const contactId = String(opts.args.contact_id ?? "").trim();
        const flagged = Boolean(opts.args.flagged);
        if (!contactId) return { ok: false, summary: "contact_id required" };
        const inScope = await ensureContactInScope(
          opts.admin,
          contactId,
          opts.scope,
        );
        if (!inScope.ok) return { ok: false, summary: inScope.reason };
        const now = new Date().toISOString();
        const { error } = await opts.admin
          .from("contacts")
          .update({
            is_flagged: flagged,
            flagged_at: flagged ? now : null,
          })
          .eq("id", contactId);
        if (error) return { ok: false, summary: error.message };
        return {
          ok: true,
          summary: flagged
            ? `Flagged contact ${contactId}.`
            : `Unflagged contact ${contactId}.`,
          data: { contact_id: contactId, flagged },
        };
      }

      default:
        return { ok: false, summary: `Unknown tool: ${opts.name}` };
    }
  } catch (e) {
    return {
      ok: false,
      summary: e instanceof Error ? e.message : String(e),
    };
  }
}
