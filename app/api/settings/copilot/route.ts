// GET/PUT /api/settings/copilot — agent tools + system prompt

import { NextResponse, type NextRequest } from "next/server";
import { getCurrentMember, isAtLeast } from "@/lib/team";
import {
  COPILOT_TOOL_META,
  DEFAULT_COPILOT_SYSTEM_PROMPT,
  DEFAULT_COPILOT_TOOLS,
  getCopilotSystemPrompt,
  getCopilotToolsConfig,
  setCopilotSystemPrompt,
  setCopilotToolsConfig,
  type CopilotToolsConfig,
} from "@/lib/copilot/settings";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET() {
  const member = await getCurrentMember();
  if (!member) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  if (!isAtLeast(member.role, "admin")) {
    return NextResponse.json({ error: "Admin or above" }, { status: 403 });
  }

  const [tools, prompt] = await Promise.all([
    getCopilotToolsConfig(),
    getCopilotSystemPrompt(),
  ]);

  return NextResponse.json({
    tools,
    tool_meta: COPILOT_TOOL_META,
    defaults: DEFAULT_COPILOT_TOOLS,
    prompt,
    default_prompt: DEFAULT_COPILOT_SYSTEM_PROMPT,
  });
}

export async function PUT(request: NextRequest) {
  const member = await getCurrentMember();
  if (!member) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  if (!isAtLeast(member.role, "owner")) {
    return NextResponse.json({ error: "Owner or above" }, { status: 403 });
  }

  let body: { tools?: Partial<CopilotToolsConfig>; prompt?: string };
  try {
    body = await request.json();
  } catch {
    return NextResponse.json({ error: "Invalid JSON" }, { status: 400 });
  }

  if (body.tools) {
    await setCopilotToolsConfig(body.tools);
  }
  if (typeof body.prompt === "string") {
    await setCopilotSystemPrompt(
      body.prompt.trim() || DEFAULT_COPILOT_SYSTEM_PROMPT,
    );
  }

  const [tools, prompt] = await Promise.all([
    getCopilotToolsConfig(),
    getCopilotSystemPrompt(),
  ]);

  return NextResponse.json({
    ok: true,
    tools,
    tool_meta: COPILOT_TOOL_META,
    prompt,
    default_prompt: DEFAULT_COPILOT_SYSTEM_PROMPT,
  });
}
