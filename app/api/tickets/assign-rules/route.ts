// GET/PUT /api/tickets/assign-rules — topic → department/person rules.
// Admin+ only. Local Phase 1 — not for main/live until merge is requested.

import { NextResponse, type NextRequest } from "next/server";
import { getCurrentMember, isAtLeast } from "@/lib/team";
import {
  DEFAULT_TICKET_ASSIGN_RULES,
  getTicketAssignRules,
  setTicketAssignRules,
  type TicketAssignRulesConfig,
  type TicketDepartment,
} from "@/lib/ticket-auto-assign";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const DEPTS: TicketDepartment[] = ["Sales", "Service", "Ops", "Accounts"];

export async function GET() {
  const member = await getCurrentMember();
  if (!member) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  if (!isAtLeast(member.role, "admin")) {
    return NextResponse.json({ error: "Forbidden" }, { status: 403 });
  }
  const rules = await getTicketAssignRules();
  return NextResponse.json({ rules, defaults: DEFAULT_TICKET_ASSIGN_RULES });
}

export async function PUT(request: NextRequest) {
  const member = await getCurrentMember();
  if (!member) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  if (!isAtLeast(member.role, "admin")) {
    return NextResponse.json({ error: "Forbidden" }, { status: 403 });
  }

  let body: Partial<TicketAssignRulesConfig>;
  try {
    body = await request.json();
  } catch {
    return NextResponse.json({ error: "Invalid JSON" }, { status: 400 });
  }

  const rulesIn = Array.isArray(body.rules) ? body.rules : [];
  const cleaned: TicketAssignRulesConfig = {
    enabled: body.enabled !== false,
    prefer_rule_over_owner: body.prefer_rule_over_owner === true,
    instructions:
      typeof body.instructions === "string"
        ? body.instructions.slice(0, 4000)
        : DEFAULT_TICKET_ASSIGN_RULES.instructions,
    rules: rulesIn
      .filter((r) => r && typeof r === "object")
      .map((r, i) => ({
        id: String(r.id || `rule_${i}`).slice(0, 64),
        match: (Array.isArray(r.match) ? r.match : [])
          .map((m) => String(m ?? "").trim().toLowerCase())
          .filter(Boolean)
          .slice(0, 40),
        department: (DEPTS.includes(r.department as TicketDepartment)
          ? r.department
          : "Service") as TicketDepartment,
        team_name: r.team_name ? String(r.team_name).slice(0, 80) : null,
        assignee_email: r.assignee_email
          ? String(r.assignee_email).trim().toLowerCase().slice(0, 200)
          : null,
      }))
      .filter((r) => r.match.length > 0)
      .slice(0, 40),
  };

  if (cleaned.rules.length === 0) {
    return NextResponse.json(
      { error: "At least one rule with match keywords is required" },
      { status: 400 },
    );
  }

  await setTicketAssignRules(cleaned);
  return NextResponse.json({ rules: cleaned });
}
