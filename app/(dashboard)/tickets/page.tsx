import { redirect } from "next/navigation";
import { createServerClient } from "@/lib/supabase/server";
import { canViewPanel } from "@/lib/permissions";
import { DEMO_MODE } from "@/lib/demo";
import { getCurrentMember } from "@/lib/team";
import { TicketsView } from "@/components/TicketsView";

export const dynamic = "force-dynamic";

export default async function TicketsPage() {
  if (!DEMO_MODE) {
    const supabase = await createServerClient();
    const {
      data: { user },
    } = await supabase.auth.getUser();
    if (!user) redirect("/login");
    if (!(await canViewPanel("tickets"))) redirect("/dashboard");
  }

  const member = await getCurrentMember();
  return (
    <TicketsView
      currentMemberId={member?.id ?? ""}
      currentRole={member?.role ?? "teammate"}
    />
  );
}
