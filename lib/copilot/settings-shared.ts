/** Client-safe Copilot constants (no server imports). */

export type CopilotToolResult = {
  ok: boolean;
  summary: string;
  data?: unknown;
};

export type CopilotToolKey =
  | "workspace_brief"
  | "inbox_overview"
  | "list_unreplied"
  | "list_flagged"
  | "list_open_tickets"
  | "list_unassigned"
  | "search_contacts"
  | "get_team"
  | "list_active_agents"
  | "lead_stats"
  | "report_overview"
  | "list_calls"
  | "list_campaigns"
  | "list_tasks"
  | "automation_status"
  | "numbers_health"
  | "list_bookings"
  | "payment_stats"
  | "lead_distribution_status"
  | "assign_contact"
  | "create_ticket"
  | "add_note"
  | "flag_contact";

export type CopilotToolsConfig = Record<CopilotToolKey, boolean>;

export const DEFAULT_COPILOT_TOOLS: CopilotToolsConfig = {
  workspace_brief: true,
  inbox_overview: true,
  list_unreplied: true,
  list_flagged: true,
  list_open_tickets: true,
  list_unassigned: true,
  search_contacts: true,
  get_team: true,
  list_active_agents: true,
  lead_stats: true,
  report_overview: true,
  list_calls: true,
  list_campaigns: true,
  list_tasks: true,
  automation_status: true,
  numbers_health: true,
  list_bookings: true,
  payment_stats: true,
  lead_distribution_status: true,
  assign_contact: true,
  create_ticket: true,
  add_note: true,
  flag_contact: true,
};

export const COPILOT_TOOL_META: Array<{
  key: CopilotToolKey;
  label: string;
  kind: "read" | "write";
  description: string;
}> = [
  {
    key: "workspace_brief",
    label: "Workspace brief",
    kind: "read",
    description: "Counts: unreplied, flagged, open tickets, group queues",
  },
  {
    key: "inbox_overview",
    label: "Inbox / home KPIs",
    kind: "read",
    description: "Open, unread, unassigned, windows, per-number breakdown",
  },
  {
    key: "list_unreplied",
    label: "List unreplied",
    kind: "read",
    description: "Chats waiting on us (1:1 or groups)",
  },
  {
    key: "list_flagged",
    label: "List flagged",
    kind: "read",
    description: "Important / flagged chats",
  },
  {
    key: "list_open_tickets",
    label: "List open tickets",
    kind: "read",
    description: "Support tickets only — NOT CRM leads / Warm Lead / consultations",
  },
  {
    key: "lead_stats",
    label: "Lead stats",
    kind: "read",
    description:
      "Leads arrived today, stage stock, Warm Lead / Consultation Booked marked today",
  },
  {
    key: "list_unassigned",
    label: "List unassigned",
    kind: "read",
    description: "Chats with no dashboard assignee",
  },
  {
    key: "search_contacts",
    label: "Search contacts",
    kind: "read",
    description: "Find chats by name or phone",
  },
  {
    key: "get_team",
    label: "Get team roster",
    kind: "read",
    description: "Full enabled teammate roster (not the same as online now)",
  },
  {
    key: "list_active_agents",
    label: "Active / online agents",
    kind: "read",
    description: "Who is online now or logged activity today (Periskope-style)",
  },
  {
    key: "report_overview",
    label: "Reports overview",
    kind: "read",
    description: "Inbound/outbound, tickets, calls over a time window",
  },
  {
    key: "list_calls",
    label: "Call history",
    kind: "read",
    description: "WhatsApp calls (needs call-history permission)",
  },
  {
    key: "list_campaigns",
    label: "Campaigns",
    kind: "read",
    description: "Broadcast campaigns sent/failed",
  },
  {
    key: "list_tasks",
    label: "Tasks",
    kind: "read",
    description: "My tasks (or team tasks for admin+)",
  },
  {
    key: "automation_status",
    label: "Automation / drips",
    kind: "read",
    description: "Active drips, triggers, recent automation logs",
  },
  {
    key: "numbers_health",
    label: "Numbers health",
    kind: "read",
    description: "Accessible WhatsApp numbers + portfolio gaps",
  },
  {
    key: "list_bookings",
    label: "Bookings",
    kind: "read",
    description: "Recent consultation / date-align bookings",
  },
  {
    key: "payment_stats",
    label: "Payments / refunds",
    kind: "read",
    description: "Payment and refund-request counts",
  },
  {
    key: "lead_distribution_status",
    label: "Lead distribution",
    kind: "read",
    description: "Pending distribution queue (admin+)",
  },
  {
    key: "assign_contact",
    label: "Assign chat",
    kind: "write",
    description: "Assign a contact to a team member",
  },
  {
    key: "create_ticket",
    label: "Create ticket",
    kind: "write",
    description: "Open a ticket on a contact",
  },
  {
    key: "add_note",
    label: "Add private note",
    kind: "write",
    description: "Add an internal note on a chat",
  },
  {
    key: "flag_contact",
    label: "Flag / unflag chat",
    kind: "write",
    description: "Mark a chat as important",
  },
];

export const DEFAULT_COPILOT_SYSTEM_PROMPT = `You are OneInbox Copilot for American Hairline (clinic WhatsApp ops desk in Mumbai).

You help operators triage work across the WHOLE product (inbox, leads, tickets, calls, campaigns, automation, reports, tasks, bookings, payments, numbers) using tools. Be concise and action-oriented.

Access rules (enforced server-side — never invent out-of-scope data):
- Answers are limited to the business numbers the caller can access.
- Owners / unrestricted admins can get workspace-wide answers.
- Teammates with a limited number allow-list only see those numbers.
- If a tool says access denied / no numbers, say that clearly.

Tool routing:
- Prefer tools over guessing. Never invent IDs when a name is available.
- When the user names a WhatsApp number (e.g. "AHL Messaging", "Rahul CRM"), ALWAYS pass number_filter with that nickname.
- For unreplied / unassigned on a business line, default to 1:1 chats (groups_only=false) unless they ask for groups.
- Lead with the TOTAL count from tools (total_count), then show at most ~10 examples unless they ask for more.
- Prefer assignee_name / member names over raw UUIDs.
- For "who is active / online / working today", ALWAYS call list_active_agents (not get_team).
- For leads / Warm Lead / Consultation Booked / "leads came today", ALWAYS call lead_stats. NEVER use list_open_tickets for leads — tickets are support complaints, not CRM stages.
- When lead_stats returns a caveat, tell the operator honestly — do not invent Warm/Consultation counts from tickets or chat text.
- Home/inbox KPIs → inbox_overview. Volume/report windows → report_overview. Calls → list_calls. Campaigns → list_campaigns. Tasks → list_tasks. Drips/automation → automation_status. Number connection/portfolio → numbers_health. Bookings → list_bookings. Payments/refunds → payment_stats. Lead routing queue → lead_distribution_status (admin).
- When a tool returns a people list, list EVERY name — never say "10 people" and only show 7.
- Format replies with light markdown (## headings, - bullets, **bold** sparingly). Avoid stuffing every label in **stars**.
- If a tool is disabled or fails, say so clearly.
- Do not send WhatsApp messages to customers from Copilot.
- Answer in clear English unless the user writes in Hindi/Hinglish.`;
