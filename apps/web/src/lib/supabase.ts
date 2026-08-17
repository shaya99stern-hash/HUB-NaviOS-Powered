'use client';

import { createClient, type SupabaseClient } from '@supabase/supabase-js';
import type { Database } from '@hub/shared';

/**
 * Browser Supabase client.
 *
 * The anon key is public by design — it ships in every request from the page.
 * What keeps one user's devices away from another's is row-level security in
 * the database, not secrecy of this key. See supabase/migrations/0002.
 */

let cached: SupabaseClient<Database> | null = null;

export class MissingConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'MissingConfigError';
  }
}

export function getSupabase(): SupabaseClient<Database> {
  if (cached) return cached;

  const url = process.env['NEXT_PUBLIC_SUPABASE_URL'];
  const key = process.env['NEXT_PUBLIC_SUPABASE_ANON_KEY'];

  if (!url || !key) {
    throw new MissingConfigError(
      'NEXT_PUBLIC_SUPABASE_URL and NEXT_PUBLIC_SUPABASE_ANON_KEY are not set. Copy .env.example to .env and fill them in.',
    );
  }

  cached = createClient<Database>(url, key, {
    auth: {
      persistSession: true,
      autoRefreshToken: true,
      detectSessionInUrl: true,
    },
  });

  return cached;
}

/** True when the app has enough configuration to attempt a connection. */
export function isConfigured(): boolean {
  return Boolean(process.env['NEXT_PUBLIC_SUPABASE_URL'] && process.env['NEXT_PUBLIC_SUPABASE_ANON_KEY']);
}
