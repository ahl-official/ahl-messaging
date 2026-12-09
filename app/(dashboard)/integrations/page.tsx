import { redirect } from "next/navigation";
import { getCurrentMember } from "@/lib/team";
import { isAtLeast } from "@/lib/team-types";
import { DEMO_MODE } from "@/lib/demo";
import { IntegrationsView } from "@/components/IntegrationsView";

export const dynamic = "force-dynamic";

export default async function IntegrationsPage() {
  if (!DEMO_MODE) {
    const member = await getCurrentMember();
    if (!member) redirect("/login");
    if (!isAtLeast(member.role, "admin")) redirect("/dashboard");
  }
  return <IntegrationsView />;
}
