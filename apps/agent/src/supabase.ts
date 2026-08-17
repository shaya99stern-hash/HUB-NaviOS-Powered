import { mkdirSync, readFileSync, writeFileSync, existsSync, unlinkSync, chmodSync } from 'node:fs';
import { join } from 'node:path';
import { createClient, type SupabaseClient } from '@supabase/supabase-js';
import type { Database } from '@hub/shared';
import type { AgentEnv } from './config.js';
import { log, describeError } from './logger.js';

/**
 * Supabase client for the agent.
 *
 * The agent signs in as the owning user and operates entirely under RLS. It is
 * never given a service_role key: that key bypasses row-level security for the
 * whole project, and a desktop that runs unattended is not somewhere to keep
 * one. The worst case for a stolen agent session is therefore scoped to that
 * one user's rows — which is bad, but recoverable by revoking the session.
 */

export type HubClient = SupabaseClient<Database>;

const SESSION_FILE = 'session.json';

/**
 * File-backed session storage.
 *
 * supabase-js expects a browser localStorage-like interface. Persisting the
 * refresh token means a restart does not need the password again, so the agent
 * can run as a service.
 */
function createFileStorage(stateDir: string) {
  const file = join(stateDir, SESSION_FILE);

  function readAll(): Record<string, string> {
    if (!existsSync(file)) return {};
    try {
      return JSON.parse(readFileSync(file, 'utf8')) as Record<string, string>;
    } catch (error) {
      log.warn('session store unreadable; starting fresh', { error: describeError(error) });
      return {};
    }
  }

  function writeAll(data: Record<string, string>): void {
    mkdirSync(stateDir, { recursive: true });
    writeFileSync(file, JSON.stringify(data), { encoding: 'utf8', mode: 0o600 });
    try {
      // Re-applied on every write: the mode argument above only applies when
      // the file is created, so an existing file keeps its old permissions.
      chmodSync(file, 0o600);
    } catch {
      // Windows ACLs do not map onto POSIX modes; NTFS inheritance governs
      // access there instead.
    }
  }

  return {
    getItem: (key: string): string | null => readAll()[key] ?? null,
    setItem: (key: string, value: string): void => {
      const data = readAll();
      data[key] = value;
      writeAll(data);
    },
    removeItem: (key: string): void => {
      const data = readAll();
      delete data[key];
      writeAll(data);
    },
  };
}

export function clearSession(stateDir: string): void {
  const file = join(stateDir, SESSION_FILE);
  if (existsSync(file)) unlinkSync(file);
}

export interface ConnectResult {
  client: HubClient;
  userId: string;
}

export async function connect(env: AgentEnv, stateDir: string): Promise<ConnectResult> {
  mkdirSync(stateDir, { recursive: true });

  const client = createClient<Database>(env.SUPABASE_URL, env.SUPABASE_ANON_KEY, {
    auth: {
      storage: createFileStorage(stateDir),
      persistSession: true,
      autoRefreshToken: true,
      // There is no redirect flow in a daemon.
      detectSessionInUrl: false,
    },
  });

  const existing = await client.auth.getSession();
  if (existing.data.session?.user) {
    log.info('resumed stored session', { userId: existing.data.session.user.id });
    return { client, userId: existing.data.session.user.id };
  }

  const { data, error } = await client.auth.signInWithPassword({
    email: env.HUB_EMAIL,
    password: env.HUB_PASSWORD,
  });

  if (error || !data.user) {
    throw new Error(
      `Supabase sign-in failed: ${error?.message ?? 'no user returned'}. ` +
        'Check HUB_EMAIL and HUB_PASSWORD, and confirm the account exists and its email is verified.',
    );
  }

  log.info('signed in', { userId: data.user.id });
  return { client, userId: data.user.id };
}

/**
 * Retry a Supabase call across transient network failures.
 *
 * A laptop that sleeps, changes networks, or loses wifi produces exactly this
 * class of error, and an agent that gave up on the first one would need manual
 * restarting after every suspend.
 */
export async function withRetry<T>(
  label: string,
  operation: () => Promise<T>,
  attempts = 4,
): Promise<T> {
  let lastError: unknown;

  for (let attempt = 1; attempt <= attempts; attempt++) {
    try {
      return await operation();
    } catch (error) {
      lastError = error;
      if (attempt === attempts) break;
      const backoffMs = Math.min(30_000, 2 ** attempt * 1000);
      log.warn(`${label} failed; retrying`, { attempt, backoffMs, error: describeError(error) });
      await new Promise((resolveDelay) => setTimeout(resolveDelay, backoffMs));
    }
  }

  throw new Error(`${label} failed after ${attempts} attempts: ${describeError(lastError)}`);
}
