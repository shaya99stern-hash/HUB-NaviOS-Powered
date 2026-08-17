/**
 * Minimal structured logger.
 *
 * Writes to stderr rather than stdout so that piping the agent's output does
 * not interleave log lines with anything a caller might parse.
 */

export type LogLevel = 'debug' | 'info' | 'warn' | 'error';

const LEVEL_ORDER: Record<LogLevel, number> = { debug: 10, info: 20, warn: 30, error: 40 };

let threshold: LogLevel = (process.env['HUB_LOG_LEVEL'] as LogLevel) ?? 'info';

export function setLogLevel(level: LogLevel): void {
  threshold = level;
}

/**
 * Redact anything that looks like a credential before it reaches a log file.
 *
 * Agent logs get pasted into issue reports, and the session file and anon key
 * both flow through code paths that log context objects on failure.
 */
const SECRET_KEYS = /^(password|token|access_token|refresh_token|apikey|api_key|key|secret|authorization)$/i;

function redact(value: unknown, depth = 0): unknown {
  if (depth > 4) return '[deep]';
  if (value === null || typeof value !== 'object') return value;
  if (Array.isArray(value)) return value.slice(0, 20).map((item) => redact(item, depth + 1));

  const out: Record<string, unknown> = {};
  for (const [key, val] of Object.entries(value as Record<string, unknown>)) {
    out[key] = SECRET_KEYS.test(key) ? '[redacted]' : redact(val, depth + 1);
  }
  return out;
}

function emit(level: LogLevel, message: string, context?: Record<string, unknown>): void {
  if (LEVEL_ORDER[level] < LEVEL_ORDER[threshold]) return;

  const line: Record<string, unknown> = {
    ts: new Date().toISOString(),
    level,
    msg: message,
  };
  if (context && Object.keys(context).length > 0) {
    line['ctx'] = redact(context);
  }

  process.stderr.write(`${JSON.stringify(line)}\n`);
}

export const log = {
  debug: (message: string, context?: Record<string, unknown>) => emit('debug', message, context),
  info: (message: string, context?: Record<string, unknown>) => emit('info', message, context),
  warn: (message: string, context?: Record<string, unknown>) => emit('warn', message, context),
  error: (message: string, context?: Record<string, unknown>) => emit('error', message, context),
};

/** Turn an unknown thrown value into something loggable. */
export function describeError(error: unknown): string {
  if (error instanceof Error) return error.message;
  if (typeof error === 'string') return error;
  try {
    return JSON.stringify(error);
  } catch {
    return String(error);
  }
}
