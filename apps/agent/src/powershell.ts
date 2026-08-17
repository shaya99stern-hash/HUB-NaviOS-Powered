import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { basename, join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { log, describeError } from './logger.js';

/**
 * PowerShell execution.
 *
 * Two rules hold everywhere in this module:
 *
 *   1. Arguments are passed as an array to execFile. There is no command string
 *      to build, so there is no quoting to get wrong and no place for an
 *      injected argument to appear. `-Command` is never used.
 *   2. The script is chosen by filename from the catalog and resolved inside
 *      the agent's own scripts directory, with containment verified. A catalog
 *      entry cannot name a path that reaches somewhere else.
 *
 * Parameter values still reach PowerShell's own parser, which is why the
 * catalog constrains them to enums, bounded numbers, and regex-checked strings
 * rather than free text. Both layers have to hold for a value to be unsafe.
 */

const MODULE_DIR = fileURLToPath(new URL('.', import.meta.url));

/** dist/ sits beside scripts/, and so does src/ when running under tsx. */
export const SCRIPTS_DIR = resolve(MODULE_DIR, '..', 'scripts');

export interface PowerShellResult {
  ok: boolean;
  parsed: unknown;
  parseError: string | null;
  stdout: string;
  stderr: string;
  exitCode: number | null;
  timedOut: boolean;
  durationMs: number;
}

export class PowerShellError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'PowerShellError';
  }
}

function powershellExecutable(): string {
  const override = process.env['HUB_POWERSHELL'];
  if (override && override.trim().length > 0) return override;
  // Windows PowerShell 5.1 ships with Windows, so the agent needs nothing
  // installed. pwsh works too and can be selected with HUB_POWERSHELL.
  return 'powershell.exe';
}

/**
 * Resolve a catalog script name to an absolute path inside SCRIPTS_DIR.
 *
 * Rejects anything containing a path separator outright: catalog entries are
 * bare filenames, so a separator means either a bug or tampering.
 */
export function resolveScriptPath(scriptName: string, scriptsDir: string = SCRIPTS_DIR): string {
  if (!scriptName || scriptName !== basename(scriptName)) {
    throw new PowerShellError(`invalid script name "${scriptName}"`);
  }
  if (!/^[A-Za-z][A-Za-z0-9-]*\.ps1$/.test(scriptName)) {
    throw new PowerShellError(`script name "${scriptName}" is not a plain .ps1 filename`);
  }

  const dir = resolve(scriptsDir);
  const full = resolve(join(dir, scriptName));

  if (full !== dir && !full.startsWith(dir + sep)) {
    throw new PowerShellError(`script "${scriptName}" resolves outside the scripts directory`);
  }
  if (!existsSync(full)) {
    throw new PowerShellError(`script "${scriptName}" not found at ${full}`);
  }

  return full;
}

/**
 * Windows does not kill a process tree when the parent is killed, so a timed
 * out robocopy would keep running after the job was reported as failed.
 */
function killTree(pid: number): void {
  if (process.platform !== 'win32') {
    try {
      process.kill(pid, 'SIGKILL');
    } catch {
      /* already gone */
    }
    return;
  }

  execFile('taskkill.exe', ['/PID', String(pid), '/T', '/F'], (error) => {
    if (error) log.debug('taskkill failed', { pid, error: describeError(error) });
  });
}

export interface RunScriptOptions {
  scriptName: string;
  /** Already validated by the job catalog and, for paths, by RootResolver. */
  args: readonly string[];
  timeoutMs: number;
  scriptsDir?: string;
}

export async function runScript(options: RunScriptOptions): Promise<PowerShellResult> {
  if (process.platform !== 'win32' && !process.env['HUB_POWERSHELL']) {
    throw new PowerShellError(
      'PowerShell jobs require Windows. Set HUB_POWERSHELL to a pwsh binary to run them elsewhere.',
    );
  }

  const scriptPath = resolveScriptPath(options.scriptName, options.scriptsDir ?? SCRIPTS_DIR);

  // -NoProfile     a user profile could print banners that corrupt our JSON
  // -NonInteractive a prompt would hang the job until the timeout fires
  // -File          runs a script file; unlike -Command there is no expression
  //                for a parameter value to break out of
  const argv = [
    '-NoProfile',
    '-NonInteractive',
    '-ExecutionPolicy',
    'Bypass',
    '-File',
    scriptPath,
    ...options.args,
  ];

  const startedAt = Date.now();

  return new Promise<PowerShellResult>((resolvePromise) => {
    let timedOut = false;

    const child = execFile(
      powershellExecutable(),
      argv,
      {
        timeout: options.timeoutMs,
        // Scripts emit a single compact JSON object, but a mirror index over a
        // large tree is legitimately several megabytes.
        maxBuffer: 32 * 1024 * 1024,
        windowsHide: true,
        encoding: 'utf8',
      },
      (error, stdout, stderr) => {
        const durationMs = Date.now() - startedAt;

        // execFile reports the child's exit status on `code`, but the same
        // field carries a string like 'ENOENT' when the spawn itself failed,
        // so it is only trusted when it is actually numeric.
        const execError = error as (Error & { code?: number | string }) | null;
        const exitCode =
          typeof execError?.code === 'number' ? execError.code : error ? 1 : 0;

        let parsed: unknown = null;
        let parseError: string | null = null;

        const trimmed = stdout.trim();
        if (trimmed.length > 0) {
          try {
            parsed = JSON.parse(trimmed);
          } catch (jsonError) {
            parseError = `script did not emit valid JSON: ${describeError(jsonError)}`;
          }
        } else if (!error) {
          parseError = 'script produced no output';
        }

        resolvePromise({
          ok: !error && parseError === null,
          parsed,
          parseError,
          stdout,
          stderr,
          exitCode,
          timedOut,
          durationMs,
        });
      },
    );

    // execFile's own timeout sends a signal to the direct child only.
    if (options.timeoutMs > 0) {
      const timer = setTimeout(() => {
        timedOut = true;
        if (child.pid) killTree(child.pid);
      }, options.timeoutMs);
      timer.unref?.();
      child.on('exit', () => clearTimeout(timer));
    }
  });
}
