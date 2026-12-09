import { redirect } from "next/navigation";
import { createServerClient } from "@/lib/supabase/server";
import { canViewPanel } from "@/lib/permissions";
import { DEMO_MODE } from "@/lib/demo";
import { getCurrentMember, isAtLeast } from "@/lib/team";
import { CopilotView } from "@/components/CopilotView";

export const dynamic = "force-dynamic";

export default async function CopilotPage() {
  if (!DEMO_MODE) {
    const supabase = await createServerClient();
    const {
      data: { user },
    } = await supabase.auth.getUser();
    if (!user) redirect("/login");
    const member = await getCurrentMember();
    const allowed =
      (await canViewPanel("copilot")) ||
      (member ? isAtLeast(member.role, "admin") : false);
    if (!allowed) redirect("/dashboard");
  }

  return <CopilotView />;
}
