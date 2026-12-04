// Public vs internal Supabase URL.
//
// Browsers always use NEXT_PUBLIC_SUPABASE_URL (custom domain). On the
// OneInbox VPS that hostname can hairpin-timeout, so SUPABASE_URL may point
// at Kong over LAN (e.g. http://103.x.x.x:8000).
//
// IMPORTANT: @supabase/ssr names the auth cookie from the *first label of
// the URL hostname* (sb-<label>-auth-token). Passing the IP into
// createServerClient makes cookies `sb-103-…` while the browser still uses
// `sb-supabase-…` → server sees no session, middleware redirects, inbox
// looks empty. Always construct clients with the PUBLIC url; rewrite
// fetches to the internal base when set.

export function publicSupabaseUrl(): string {
  return (process.env.NEXT_PUBLIC_SUPABASE_URL || "").trim().replace(/\/$/, "");
}

/** Reachable from this process — internal override or public. */
export function fetchSupabaseUrl(): string {
  const internal = (process.env.SUPABASE_URL || "").trim().replace(/\/$/, "");
  return internal || publicSupabaseUrl();
}

/** fetch() that rewrites public Supabase URLs onto SUPABASE_URL when set. */
export function supabaseFetch(
  input: RequestInfo | URL,
  init?: RequestInit,
): Promise<Response> {
  const pub = publicSupabaseUrl();
  const dest = fetchSupabaseUrl();
  if (!pub || !dest || pub === dest) {
    return fetch(input, init);
  }

  const raw =
    typeof input === "string"
      ? input
      : input instanceof URL
        ? input.toString()
        : input.url;

  if (!raw.startsWith(pub)) {
    return fetch(input, init);
  }

  const rewritten = dest + raw.slice(pub.length);
  if (typeof input === "string" || input instanceof URL) {
    return fetch(rewritten, init);
  }
  return fetch(new Request(rewritten, input), init);
}
