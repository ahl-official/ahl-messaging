// POST /api/copilot/chat
// { messages: [{ role: "user"|"assistant", content: string }] }

import { NextResponse, type NextRequest } from "next/server";
import { getCurrentMember, isAtLeast } from "@/lib/team";
import { createServerClient } from "@/lib/supabase/server";
import { canViewPanel } from "@/lib/permissions";
import { runCopilot } from "@/lib/copilot/run";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 60;

export async function POST(request: NextRequest) {
  const member = await getCurrentMember();
  if (!member) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }
  if (!(await canViewPanel("copilot")) && !isAtLeast(member.role, "admin")) {
    return NextResponse.json({ error: "No access to Copilot" }, { status: 403 });
  }

  let body: {
    messages?: Array<{ role?: string; content?: string }>;
  };
  try {
    body = await request.json();
  } catch {
    return NextResponse.json({ error: "Invalid JSON" }, { status: 400 });
  }

  const messages = (body.messages ?? [])
    .filter(
      (m) =>
        (m.role === "user" || m.role === "assistant") &&
        typeof m.content === "string" &&
        m.content.trim().length > 0,
    )
    .map((m) => ({
      role: m.role as "user" | "assistant",
      content: m.content!.trim().slice(0, 4000),
    }))
    .slice(-20);

  if (messages.length === 0 || messages[messages.length - 1]?.role !== "user") {
    return NextResponse.json(
      { error: "Send at least one user message" },
      { status: 400 },
    );
  }

  const supabase = await createServerClient();
  const {
    data: { user },
  } = await supabase.auth.getUser();
  if (!user) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  try {
    const result = await runCopilot({
      messages,
      actor: {
        member,
        memberId: member.id,
        authUserId: user.id,
        email: user.email ?? member.email ?? null,
      },
    });
    return NextResponse.json(result);
  } catch (e) {
    console.error("[copilot]", e);
    return NextResponse.json(
      { error: e instanceof Error ? e.message : "Copilot failed" },
      { status: 500 },
    );
  }
}
