import { headers } from "next/headers";

/** Visible strip on Phase-2 staging so testers know they are NOT on live. */
export async function StagingBanner() {
  if (process.env.NEXT_PUBLIC_STAGING !== "1" && process.env.STAGING !== "1") {
    // Also detect by host when env wasn’t set (direct :3002 / oneinbox-v2).
    try {
      const h = await headers();
      const host = h.get("host") ?? "";
      const stagingHost =
        host.includes(":3002") ||
        host.startsWith("oneinbox-v2.") ||
        process.env.PORT === "3002";
      if (!stagingHost) return null;
    } catch {
      return null;
    }
  }

  return (
    <div className="sticky top-0 z-[100] bg-amber-500 px-3 py-1.5 text-center text-[12px] font-semibold text-amber-950">
      STAGING (v2 / Phase 2) — not live oneinbox. Test Flagged here. Live is{" "}
      oneinbox.hairscalptradingco.com
    </div>
  );
}
