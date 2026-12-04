// Server-side Supabase clients.
//   createServerClient()      -> per-request, reads/writes auth cookies (RLS-aware)
//   createServiceRoleClient() -> bypasses RLS, server-only (webhook writes)
//
// Clients are always constructed with NEXT_PUBLIC_SUPABASE_URL so the auth
// cookie name matches the browser. When SUPABASE_URL is set (LAN Kong),
// supabaseFetch rewrites request hosts — see lib/supabase/url.ts.

import { cookies } from "next/headers";
import {
  createServerClient as createSupabaseServerClient,
  type CookieOptions,
} from "@supabase/ssr";
import { createClient } from "@supabase/supabase-js";
import { withEmbedCookieOptions } from "@/lib/supabase/cookie-options";
import {
  fetchSupabaseUrl,
  publicSupabaseUrl,
  supabaseFetch,
} from "@/lib/supabase/url";

export async function createServerClient() {
  const cookieStore = await cookies();
  return createSupabaseServerClient(
    publicSupabaseUrl(),
    process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY!,
    {
      cookies: {
        getAll() {
          return cookieStore.getAll();
        },
        setAll(cookiesToSet) {
          try {
            cookiesToSet.forEach(({ name, value, options }: { name: string; value: string; options: CookieOptions }) =>
              // SameSite=None + COOKIE_DOMAIN so the session also works inside
              // the CRM iframe (/embed/inbox) — see lib/supabase/cookie-options.
              cookieStore.set(name, value, withEmbedCookieOptions(options)),
            );
          } catch {
            // Server Components cannot mutate cookies; middleware handles refresh.
          }
        },
      },
      global: { fetch: supabaseFetch },
    },
  );
}

export function createServiceRoleClient() {
  // Service role has no auth cookies — talk to Kong directly when overridden.
  return createClient(
    fetchSupabaseUrl(),
    process.env.SUPABASE_SERVICE_ROLE_KEY!,
    { auth: { persistSession: false, autoRefreshToken: false } },
  );
}
