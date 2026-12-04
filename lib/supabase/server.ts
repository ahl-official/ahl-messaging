// Server-side Supabase clients.
//   createServerClient()      -> per-request, reads/writes auth cookies (RLS-aware)
//   createServiceRoleClient() -> bypasses RLS, server-only (webhook writes)
//
// Prefer SUPABASE_URL on the server when set — lets the VPS reach a
// self-hosted Kong over the private/LAN IP (http://x.x.x.x:8000) when the
// public https://supabase.… hostname times out (UND_ERR_CONNECT_TIMEOUT).
// Browsers still use NEXT_PUBLIC_SUPABASE_URL.

import { cookies } from "next/headers";
import {
  createServerClient as createSupabaseServerClient,
  type CookieOptions,
} from "@supabase/ssr";
import { createClient } from "@supabase/supabase-js";
import { withEmbedCookieOptions } from "@/lib/supabase/cookie-options";

function serverSupabaseUrl(): string {
  const internal = (process.env.SUPABASE_URL || "").trim();
  const pub = (process.env.NEXT_PUBLIC_SUPABASE_URL || "").trim();
  return internal || pub;
}

export async function createServerClient() {
  const cookieStore = await cookies();
  return createSupabaseServerClient(
    serverSupabaseUrl(),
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
    },
  );
}

export function createServiceRoleClient() {
  return createClient(
    serverSupabaseUrl(),
    process.env.SUPABASE_SERVICE_ROLE_KEY!,
    { auth: { persistSession: false, autoRefreshToken: false } },
  );
}
