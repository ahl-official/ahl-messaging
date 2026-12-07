// GET /api/settings/flagging → Flagging settings (prompt, unflag mode, …)
// PUT /api/settings/flagging → save any subset
// Owner/admin — Settings → AI → Flagging

import { NextResponse, type NextRequest } from "next/server";
import { getCurrentMember } from "@/lib/team";
import { isAtLeast } from "@/lib/team-types";
import {
  getFlaggingSettings,
  saveFlaggingSettings,
  type UnflagMode,
  type FlagOnKeywordsConfig,
} from "@/lib/flagging-settings";

export const runtime = "nodejs";

export async function GET() {
  const me = await getCurrentMember();
  if (!me) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  if (!isAtLeast(me.role, "admin")) {
    return NextResponse.json({ error: "Admin or above" }, { status: 403 });
  }
  const settings = await getFlaggingSettings();
  return NextResponse.json(settings);
}

export async function PUT(request: NextRequest) {
  const me = await getCurrentMember();
  if (!me) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  if (!isAtLeast(me.role, "admin")) {
    return NextResponse.json({ error: "Admin or above" }, { status: 403 });
  }

  let body: {
    prompt?: string;
    unflag_mode?: UnflagMode;
    keep_flagged_after_ai_reply?: boolean;
    internal_contacts?: string[];
    flag_on_keywords?: FlagOnKeywordsConfig;
  };
  try {
    body = (await request.json()) as typeof body;
  } catch {
    return NextResponse.json({ error: "Bad JSON" }, { status: 400 });
  }

  if (typeof body.prompt === "string" && body.prompt.length > 8000) {
    return NextResponse.json(
      { error: "Prompt too long (8000 chars max)" },
      { status: 400 },
    );
  }
  if (
    body.unflag_mode !== undefined &&
    body.unflag_mode !== "all_on_reply" &&
    body.unflag_mode !== "replied_only"
  ) {
    return NextResponse.json({ error: "Invalid unflag_mode" }, { status: 400 });
  }

  await saveFlaggingSettings(body);
  const settings = await getFlaggingSettings();
  return NextResponse.json({ ok: true, ...settings });
}
