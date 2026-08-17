import { readFileSync, existsSync } from 'node:fs';
import { resolve, isAbsolute } from 'node:path';
import { z } from 'zod';
import { rootIdSchema } from '@hub/shared';

/**
 * Agent configuration.
 *
 * The roots list is the security boundary for every filesystem operation. The
 * cloud can name a rootId but never a path, so the set of directories this
 * agent will ever touch is fixed here, on the machine, by whoever runs it.
 */

const rootConfigSchema = z.object({
  id: rootIdSchema,
  /** Absolute local path. Never transmitted to the control plane. */
  path: z.string().min(2),
  label: z.string().min(1).max(120),
  /** Include this root in two-way file mirroring. */
  mirror: z.boolean().default(false),
  /** Reject any job that would write into this root. */
  readOnly: z.boolean().default(true),
});

export const agentConfigSchema = z.object({
  deviceName: z.string().min(1).max(120),
  roots: z.array(rootConfigSchema).max(32).default([]),
  telemetryIntervalSeconds: z.number().int().min(15).max(3600).default(60),
  /** Backstop poll in case the realtime socket dies without an error. */
  jobPollSeconds: z.number().int().min(5).max(300).default(30),
  mirrorDebounceMs: z.number().int().min(250).max(30_000).default(2000),
  /** Refuse jobs the catalog marks requiresElevation when not elevated. */
  allowElevatedJobs: z.boolean().default(true),
  /** Cap concurrent job execution; PowerShell startup is not free. */
  maxConcurrentJobs: z.number().int().min(1).max(4).default(1),
});

export type RootConfig = z.infer<typeof rootConfigSchema>;
export type AgentConfig = z.infer<typeof agentConfigSchema>;

export const envSchema = z.object({
  SUPABASE_URL: z.string().url('SUPABASE_URL must be a valid URL'),
  /**
   * The anon (publishable) key. RLS is what constrains it, so it is safe on a
   * desktop in a way a service_role key would not be.
   */
  SUPABASE_ANON_KEY: z.string().min(20, 'SUPABASE_ANON_KEY looks too short'),
  HUB_EMAIL: z.string().email('HUB_EMAIL must be a valid email address'),
  HUB_PASSWORD: z.string().min(8, 'HUB_PASSWORD must be at least 8 characters'),
  HUB_CONFIG_PATH: z.string().optional(),
  HUB_STATE_DIR: z.string().optional(),
  HUB_LOG_LEVEL: z.enum(['debug', 'info', 'warn', 'error']).optional(),
});

export type AgentEnv = z.infer<typeof envSchema>;

export class ConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ConfigError';
  }
}

export function loadEnv(source: NodeJS.ProcessEnv = process.env): AgentEnv {
  const parsed = envSchema.safeParse(source);
  if (!parsed.success) {
    const detail = parsed.error.issues
      .map((issue) => `${issue.path.join('.')}: ${issue.message}`)
      .join('\n  ');
    throw new ConfigError(`Environment is not configured correctly:\n  ${detail}\n\nCopy .env.example to .env and fill it in.`);
  }
  return parsed.data;
}

export function loadConfig(configPath: string): AgentConfig {
  if (!existsSync(configPath)) {
    throw new ConfigError(
      `No agent config at ${configPath}. Copy hub.config.example.json to hub.config.json and edit the roots list.`,
    );
  }

  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(configPath, 'utf8'));
  } catch (error) {
    throw new ConfigError(`${configPath} is not valid JSON: ${(error as Error).message}`);
  }

  const parsed = agentConfigSchema.safeParse(raw);
  if (!parsed.success) {
    const detail = parsed.error.issues
      .map((issue) => `${issue.path.join('.') || '(root)'}: ${issue.message}`)
      .join('\n  ');
    throw new ConfigError(`${configPath} is invalid:\n  ${detail}`);
  }

  const config = parsed.data;

  // A relative root would resolve against whatever directory the agent happened
  // to start in, which is a different folder depending on whether it was
  // launched from a shell, a shortcut, or a service.
  const seen = new Set<string>();
  for (const root of config.roots) {
    if (!isAbsolute(root.path)) {
      throw new ConfigError(`Root "${root.id}" must use an absolute path; got "${root.path}".`);
    }
    if (seen.has(root.id)) {
      throw new ConfigError(`Duplicate root id "${root.id}".`);
    }
    seen.add(root.id);
  }

  return config;
}

export function resolveConfigPath(env: AgentEnv, cwd: string = process.cwd()): string {
  return env.HUB_CONFIG_PATH ? resolve(cwd, env.HUB_CONFIG_PATH) : resolve(cwd, 'hub.config.json');
}

export function resolveStateDir(env: AgentEnv, cwd: string = process.cwd()): string {
  return env.HUB_STATE_DIR ? resolve(cwd, env.HUB_STATE_DIR) : resolve(cwd, '.hub-state');
}
