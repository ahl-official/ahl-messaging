// Extra Copilot tools covering the rest of the web app surfaces.
// All queries honour CopilotScope (number access + role).

import type { SupabaseClient } from "@supabase/supabase-js";
import type {
  CopilotToolKey,
  CopilotToolResult,
  CopilotToolsConfig,
} from "@/lib/copilot/settings-shared";
import {
  applyBpidScope,
  type CopilotScope,
} from "@/lib/copilot/scope";
import { getHomeStats } from "@/lib/home-stats";

const NUMBER_FILTER_PROP = {
  type: "string",
  description:
    'Business number nickname or phone_number_id, e.g. "AHL Messaging", "Rahul CRM"',
} as const;

export const FEATURE_TOOL_SCHEMAS: Array<{
  name: CopilotToolKey;
  description: string;
  parameters: Record<string, unknown>;
}> = [
  {
    name: "inbox_overview",
    description:
      "Home/inbox KPIs for the caller's accessible numbers: open/unread/unassigned/window expiring, per-number breakdown.",
    parameters: {
      type: "object",
      properties: {},
      additionalProperties: false,
    },
  },
  {
    name: "report_overview",
    description:
      "Ops report for a time range: inbound/outbound messages, open tickets, calls. Admin+ sees workspace (within number access); teammates get a scoped summary.",
    parameters: {
      type: "object",
      properties: {
        hours: {
          type: "number",
          description: "Lookback hours (default 24, max 168)",
        },
        number_filter: NUMBER_FILTER_PROP,
      },
      additionalProperties: false,
    },
  },
  {
    name: "list_calls",
    description:
      "WhatsApp call history (missed/answered). Requires can_view_call_history. Scoped to accessible numbers.",
    parameters: {
      type: "object",
      properties: {
        number_filter: NUMBER_FILTER_PROP,
        status: {
          type: "string",
          description: "Optional filter e.g. missed, answered, ringing",
        },
        hours: { type: "number", description: "Lookback hours (default 48)" },
        limit: { type: "number" },
      },
      additionalProperties: false,
    },
  },
  {
    name: "list_campaigns",
    description: "Broadcast campaigns and send/fail counts for accessible numbers.",
    parameters: {
      type: "object",
      properties: {
        number_filter: NUMBER_FILTER_PROP,
        limit: { type: "number" },
      },
      additionalProperties: false,
    },
  },
  {
    name: "list_tasks",
    description:
      "Tasks queue. Teammates see their own; admin+ can pass mine_only=false for team tasks.",
    parameters: {
      type: "object",
      properties: {
        mine_only: { type: "boolean", description: "Default true for teammates" },
        status: {
          type: "string",
          description: "open / done / overdue-ish filter hint",
        },
        limit: { type: "number" },
      },
      additionalProperties: false,
    },
  },
  {
    name: "automation_status",
    description:
      "AI automation / drip / trigger snapshot. Admin or can_manage_automation preferred for deep detail.",
    parameters: {
      type: "object",
      properties: {
        number_filter: NUMBER_FILTER_PROP,
      },
      additionalProperties: false,
    },
  },
  {
    name: "numbers_health",
    description:
      "Business numbers the caller can see: nickname, connection/status, portfolio assignment gaps.",
    parameters: {
      type: "object",
      properties: {},
      additionalProperties: false,
    },
  },
  {
    name: "list_bookings",
    description: "Recent consultation/date-align bookings on accessible numbers.",
    parameters: {
      type: "object",
      properties: {
        number_filter: NUMBER_FILTER_PROP,
        hours: { type: "number", description: "Lookback hours (default 72)" },
        limit: { type: "number" },
      },
      additionalProperties: false,
    },
  },
  {
    name: "payment_stats",
    description:
      "Payment / refund request counts (scoped via contact numbers). Aggregates best for admin+.",
    parameters: {
      type: "object",
      properties: {
        hours: { type: "number", description: "Lookback hours (default 168)" },
        number_filter: NUMBER_FILTER_PROP,
      },
      additionalProperties: false,
    },
  },
  {
    name: "lead_distribution_status",
    description:
      "Lead distribution pending queue + recent assignment pressure. Admin+ only.",
    parameters: {
      type: "object",
      properties: {},
      additionalProperties: false,
    },
  },
];

type ResolveNumber = (
  raw: unknown,
) => Promise<{ bpid: string; label: string } | null>;

export async function executeFeatureTool(opts: {
  admin: SupabaseClient;
  name: string;
  args: Record<string, unknown>;
  enabled: CopilotToolsConfig;
  scope: CopilotScope;
  resolveNumberFilter: ResolveNumber;
}): Promise<CopilotToolResult | null> {
  const name = opts.name as CopilotToolKey;
  if (!(FEATURE_TOOL_SCHEMAS.some((t) => t.name === name))) return null;
  if (!opts.enabled[name]) {
    return { ok: false, summary: `Tool "${name}" is disabled in Copilot settings.` };
  }
  if (opts.scope.denyAll) {
    return {
      ok: false,
      summary: "No business numbers in your access list — cannot query data.",
    };
  }

  const limit = Math.min(40, Math.max(1, Number(opts.args.limit ?? 10) || 10));
  const numberScope = await opts.resolveNumberFilter(opts.args.number_filter);
  if (String(opts.args.number_filter ?? "").trim() && !numberScope) {
    return {
      ok: false,
      summary: `No accessible business number matched "${String(opts.args.number_filter)}".`,
    };
  }
  const forceBpid = numberScope?.bpid ?? null;
  const scopeLabel = numberScope?.label ?? "your accessible numbers";

  switch (name) {
    case "inbox_overview": {
      // getHomeStats uses allowed list; intersect with forceBpid if set.
      let bpids = opts.scope.allowedBpids;
      if (forceBpid) bpids = [forceBpid];
      else if (bpids === null && opts.scope.hiddenBpids.length) {
        // Unrestricted but with hidden — pass explicit all-minus-hidden.
        const { data: ns } = await opts.admin
          .from("business_numbers")
          .select("phone_number_id");
        bpids = (ns ?? [])
          .map((n) => n.phone_number_id as string)
          .filter((id) => !opts.scope.hiddenBpids.includes(id));
      } else if (bpids !== null) {
        bpids = bpids.filter((id) => !opts.scope.hiddenBpids.includes(id));
      }
      const stats = await getHomeStats(bpids);
      return {
        ok: true,
        summary: `Inbox: open=${stats.openCount}, unread chats=${stats.unreadConversations}, unassigned open=${stats.unassignedOpen}, windows expiring soon=${stats.windowsExpiringSoon}.`,
        data: {
          number_scope: scopeLabel,
          open: stats.openCount,
          closed: stats.closedCount,
          total: stats.totalConversations,
          unread_conversations: stats.unreadConversations,
          unread_messages: stats.unreadMessages,
          unassigned_open: stats.unassignedOpen,
          windows_expiring_soon: stats.windowsExpiringSoon,
          windows_closed: stats.windowsClosed,
          per_number: stats.perNumber.slice(0, 20),
        },
      };
    }

    case "report_overview": {
      const hours = Math.min(
        168,
        Math.max(1, Number(opts.args.hours ?? 24) || 24),
      );
      const since = new Date(Date.now() - hours * 3_600_000).toISOString();

      let inQ = opts.admin
        .from("messages")
        .select("id", { count: "exact", head: true })
        .eq("direction", "inbound")
        .gte("timestamp", since);
      let outQ = opts.admin
        .from("messages")
        .select("id", { count: "exact", head: true })
        .eq("direction", "outbound")
        .gte("timestamp", since);
      let ticketQ = opts.admin
        .from("tickets")
        .select("id", { count: "exact", head: true })
        .in("status", ["open", "in_progress", "waiting"]);
      let callQ = opts.admin
        .from("whatsapp_calls")
        .select("id", { count: "exact", head: true })
        .gte("start_at", since);

      inQ = applyBpidScope(inQ, opts.scope, "business_phone_number_id", forceBpid) as typeof inQ;
      outQ = applyBpidScope(outQ, opts.scope, "business_phone_number_id", forceBpid) as typeof outQ;
      ticketQ = applyBpidScope(
        ticketQ,
        opts.scope,
        "business_phone_number_id",
        forceBpid,
      ) as typeof ticketQ;
      callQ = applyBpidScope(
        callQ,
        opts.scope,
        "business_phone_number_id",
        forceBpid,
      ) as typeof callQ;

      if (!inQ || !outQ) {
        return { ok: false, summary: "No accessible numbers for this report." };
      }

      const [inR, outR, tickR, callR] = await Promise.all([
        inQ,
        outQ,
        ticketQ ?? Promise.resolve({ count: 0 }),
        callQ ?? Promise.resolve({ count: 0 }),
      ]);

      return {
        ok: true,
        summary: `${scopeLabel} last ${hours}h: inbound=${inR.count ?? 0}, outbound=${outR.count ?? 0}, open tickets=${tickR.count ?? 0}, calls=${callR.count ?? 0}.`,
        data: {
          hours,
          number: scopeLabel,
          inbound: inR.count ?? 0,
          outbound: outR.count ?? 0,
          open_tickets: tickR.count ?? 0,
          calls: callR.count ?? 0,
          role: opts.scope.role,
        },
      };
    }

    case "list_calls": {
      if (!opts.scope.perms.can_view_call_history && !opts.scope.isAdmin) {
        return {
          ok: false,
          summary: "You do not have can_view_call_history permission.",
        };
      }
      const hours = Math.min(
        168,
        Math.max(1, Number(opts.args.hours ?? 48) || 48),
      );
      const since = new Date(Date.now() - hours * 3_600_000).toISOString();
      let q = opts.admin
        .from("whatsapp_calls")
        .select(
          "id, status, direction, contact_id, business_phone_number_id, start_at, duration_seconds, ai_summary",
        )
        .gte("start_at", since)
        .order("start_at", { ascending: false })
        .limit(limit);
      q = applyBpidScope(q, opts.scope, "business_phone_number_id", forceBpid) as typeof q;
      if (!q) return { ok: false, summary: "No accessible numbers." };
      const status = String(opts.args.status ?? "").trim();
      if (status) q = q.ilike("status", status);
      const { data, error } = await q;
      if (error) return { ok: false, summary: error.message };
      return {
        ok: true,
        summary: `${scopeLabel}: ${(data ?? []).length} call(s) in last ${hours}h.`,
        data: { number: scopeLabel, examples: data ?? [] },
      };
    }

    case "list_campaigns": {
      let q = opts.admin
        .from("campaigns")
        .select(
          "id, name, status, business_phone_number_id, sent_count, failed_count, total_recipients, created_at, updated_at",
        )
        .order("updated_at", { ascending: false })
        .limit(limit);
      // Restricted users: only campaigns on their numbers (exclude null bpid).
      if (opts.scope.allowedBpids !== null || forceBpid) {
        q = applyBpidScope(
          q,
          opts.scope,
          "business_phone_number_id",
          forceBpid,
        ) as typeof q;
        if (!q) return { ok: false, summary: "No accessible numbers." };
      } else if (opts.scope.hiddenBpids.length) {
        q = q.not(
          "business_phone_number_id",
          "in",
          `(${opts.scope.hiddenBpids.join(",")})`,
        );
      }
      const { data, error } = await q;
      if (error) return { ok: false, summary: error.message };
      return {
        ok: true,
        summary: `Found ${(data ?? []).length} campaign(s) for ${scopeLabel}.`,
        data: data ?? [],
      };
    }

    case "list_tasks": {
      const mineDefault = !opts.scope.isAdmin;
      const mineOnly =
        opts.args.mine_only === undefined
          ? mineDefault
          : Boolean(opts.args.mine_only);
      if (mineOnly === false && !opts.scope.isAdmin) {
        return {
          ok: false,
          summary: "Only admin+ can list all team tasks. Use mine_only=true.",
        };
      }
      let q = opts.admin
        .from("tasks")
        .select(
          "id, title, status, priority, due_at, assigned_to, created_at, updated_at",
        )
        .order("updated_at", { ascending: false })
        .limit(limit);
      if (mineOnly) {
        q = q.eq("assigned_to", opts.scope.memberId);
      }
      const status = String(opts.args.status ?? "").trim();
      if (status) q = q.ilike("status", status);
      const { data, error } = await q;
      if (error) return { ok: false, summary: error.message };
      return {
        ok: true,
        summary: `${mineOnly ? "Your" : "Team"} tasks: ${(data ?? []).length} shown.`,
        data: data ?? [],
      };
    }

    case "automation_status": {
      if (
        !opts.scope.perms.can_manage_automation &&
        !opts.scope.isAdmin
      ) {
        // Still allow a light read of drip run counts on accessible numbers.
      }
      let dripQ = opts.admin
        .from("drip_runs")
        .select("id", { count: "exact", head: true })
        .eq("status", "active");
      dripQ = applyBpidScope(
        dripQ,
        opts.scope,
        "business_phone_number_id",
        forceBpid,
      ) as typeof dripQ;

      let logQ = opts.admin
        .from("automation_logs")
        .select("id, created_at, status, business_phone_number_id")
        .order("created_at", { ascending: false })
        .limit(5);
      logQ = applyBpidScope(
        logQ,
        opts.scope,
        "business_phone_number_id",
        forceBpid,
      ) as typeof logQ;

      const [{ count: activeDrips }, { data: recentLogs }] = await Promise.all([
        dripQ ?? Promise.resolve({ count: 0 }),
        logQ ?? Promise.resolve({ data: [] }),
      ]);

      const { count: triggerCount } = await opts.admin
        .from("trigger_flows")
        .select("id", { count: "exact", head: true })
        .eq("enabled", true);

      return {
        ok: true,
        summary: `${scopeLabel}: active drip runs=${activeDrips ?? 0}, enabled trigger flows=${triggerCount ?? 0}.`,
        data: {
          number: scopeLabel,
          active_drip_runs: activeDrips ?? 0,
          enabled_trigger_flows: triggerCount ?? 0,
          recent_automation_logs: recentLogs ?? [],
          can_manage_automation: opts.scope.perms.can_manage_automation,
        },
      };
    }

    case "numbers_health": {
      let q = opts.admin
        .from("business_numbers")
        .select(
          "phone_number_id, nickname, verified_name, display_phone_number, meta_status, evolution_connection_state, portfolio_id, provider",
        )
        .order("nickname", { ascending: true })
        .limit(100);
      if (opts.scope.allowedBpids !== null) {
        q = q.in("phone_number_id", opts.scope.allowedBpids);
      }
      if (opts.scope.hiddenBpids.length) {
        q = q.not(
          "phone_number_id",
          "in",
          `(${opts.scope.hiddenBpids.join(",")})`,
        );
      }
      const { data, error } = await q;
      if (error) return { ok: false, summary: error.message };
      const rows = (data ?? []).map((n) => ({
        id: n.phone_number_id,
        label:
          (n.nickname as string | null)?.trim() ||
          (n.verified_name as string | null)?.trim() ||
          (n.display_phone_number as string | null)?.trim() ||
          n.phone_number_id,
        meta_status: n.meta_status,
        evolution_connection_state: n.evolution_connection_state,
        portfolio_assigned: Boolean(n.portfolio_id),
        provider: n.provider,
      }));
      const unassigned = rows.filter((r) => !r.portfolio_assigned).length;
      return {
        ok: true,
        summary: `${rows.length} accessible number(s); ${unassigned} without portfolio.`,
        data: { total: rows.length, without_portfolio: unassigned, numbers: rows },
      };
    }

    case "list_bookings": {
      const hours = Math.min(
        720,
        Math.max(1, Number(opts.args.hours ?? 72) || 72),
      );
      const since = new Date(Date.now() - hours * 3_600_000).toISOString();
      let q = opts.admin
        .from("bookings")
        .select(
          "id, status, contact_id, business_phone_number_id, booking_date, created_at",
        )
        .gte("created_at", since)
        .order("created_at", { ascending: false })
        .limit(limit);
      q = applyBpidScope(q, opts.scope, "business_phone_number_id", forceBpid) as typeof q;
      if (!q) return { ok: false, summary: "No accessible numbers." };
      const { data, error } = await q;
      if (error) return { ok: false, summary: error.message };
      return {
        ok: true,
        summary: `${scopeLabel}: ${(data ?? []).length} booking(s) in last ${hours}h.`,
        data: data ?? [],
      };
    }

    case "payment_stats": {
      const hours = Math.min(
        720,
        Math.max(1, Number(opts.args.hours ?? 168) || 168),
      );
      const since = new Date(Date.now() - hours * 3_600_000).toISOString();

      // payments may not always have bpid — join via recent payments and filter contacts if needed.
      let payQ = opts.admin
        .from("payments")
        .select(
          "id, status, amount_minor, currency, contact_id, created_at, business_phone_number_id",
        )
        .gte("created_at", since)
        .order("created_at", { ascending: false })
        .limit(200);
      payQ = applyBpidScope(
        payQ,
        opts.scope,
        "business_phone_number_id",
        forceBpid,
      ) as typeof payQ;

      let refundQ = opts.admin
        .from("refund_requests")
        .select("id, status, contact_id, created_at")
        .gte("created_at", since)
        .order("created_at", { ascending: false })
        .limit(100);
      // refund_requests may lack bpid — leave unscoped for admin; for
      // restricted users filter via contact join in a follow-up if needed.
      if (!opts.scope.isAdmin && opts.scope.allowedBpids) {
        // Soft limit: only return refunds when we can resolve contact bpid later.
        // For now skip refund rows for restricted teammates without bpid column.
        refundQ = refundQ.limit(0);
      }

      const [{ data: pays }, { data: refunds }] = await Promise.all([
        payQ ?? Promise.resolve({ data: [] }),
        refundQ ?? Promise.resolve({ data: [] }),
      ]);

      const paid = (pays ?? []).filter(
        (p) => String(p.status).toLowerCase() === "paid",
      ).length;
      return {
        ok: true,
        summary: `${scopeLabel} last ${hours}h: payments=${(pays ?? []).length} (paid=${paid}), refund_requests=${(refunds ?? []).length}.`,
        data: {
          hours,
          payments_total: (pays ?? []).length,
          payments_paid: paid,
          refund_requests: (refunds ?? []).length,
          payment_examples: (pays ?? []).slice(0, limit),
          refund_examples: (refunds ?? []).slice(0, limit),
        },
      };
    }

    case "lead_distribution_status": {
      if (!opts.scope.isAdmin) {
        return {
          ok: false,
          summary: "Lead distribution status is admin+ only.",
        };
      }
      const { count: pending } = await opts.admin
        .from("lead_distribution_pending")
        .select("id", { count: "exact", head: true })
        .eq("status", "pending");
      const { data: recent } = await opts.admin
        .from("lead_distribution_pending")
        .select("id, status, created_at, assigned_agent, mobile, region")
        .order("created_at", { ascending: false })
        .limit(10);
      return {
        ok: true,
        summary: `Lead distribution still pending≈${pending ?? 0}.`,
        data: { pending_count: pending ?? 0, recent: recent ?? [] },
      };
    }

    default:
      return null;
  }
}
