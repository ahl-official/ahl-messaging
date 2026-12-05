/**
 * Make a Supabase Storage object URL safe for the browser.
 *
 * Service-role uploads historically persisted `http://LAN-IP:8000/...`
 * public URLs. HTTPS OneInbox then blocks the player as mixed content.
 * Rewrite any `*/storage/v1/object/...` URL onto NEXT_PUBLIC_SUPABASE_URL.
 */
export function toBrowserMediaUrl(
  url: string | null | undefined,
): string | null {
  if (!url) return null;
  const pub = (process.env.NEXT_PUBLIC_SUPABASE_URL || "")
    .trim()
    .replace(/\/$/, "");
  if (!pub) return url;
  try {
    const u = new URL(url);
    if (!u.pathname.includes("/storage/v1/object/")) return url;
    const pubU = new URL(pub);
    if (u.host === pubU.host && u.protocol === pubU.protocol) return url;
    u.protocol = pubU.protocol;
    u.host = pubU.host;
    return u.toString();
  } catch {
    return url;
  }
}
