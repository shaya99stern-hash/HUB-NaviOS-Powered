import type { JobKind } from '@hub/shared';
import type { RootResolver } from './roots.js';

/**
 * Turn validated job parameters into a PowerShell argument array.
 *
 * This is the only place where a value that originated in the database becomes
 * something PowerShell sees. Two invariants are enforced for every value:
 *
 *   - rootIds become absolute paths only through RootResolver, which
 *     canonicalises and verifies containment
 *   - no emitted value may begin with '-', or PowerShell would bind it as a
 *     parameter name rather than a parameter value
 */

export class JobArgumentError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'JobArgumentError';
  }
}

/**
 * Guard against a value being re-read as a flag.
 *
 * The catalog schemas already exclude leading dashes, so reaching this is a
 * programming error rather than an attack that got through — which is exactly
 * why it throws instead of quietly sanitising.
 */
function value(raw: string | number | boolean): string {
  const text = String(raw);
  if (text.startsWith('-')) {
    throw new JobArgumentError(`refusing to pass "${text}" as an argument: it would parse as a parameter name`);
  }
  return text;
}

export interface BuildArgsInput {
  kind: JobKind;
  params: Record<string, unknown>;
  resolver: RootResolver;
}

export async function buildJobArgs({ kind, params, resolver }: BuildArgsInput): Promise<string[]> {
  switch (kind) {
    case 'telemetry.snapshot':
    case 'diagnostics.battery':
    case 'diagnostics.thermal':
    case 'diagnostics.storage':
    case 'diagnostics.network':
    case 'security.audit':
    case 'security.autoruns':
    case 'security.defender':
    case 'hardware.inventory':
    case 'hardware.device.rescan':
      return [];

    case 'diagnostics.cpu':
      return ['-TopN', value(params['topN'] as number)];

    case 'security.listeners':
      // A PowerShell [switch] is set by presence; passing "-Switch false" would
      // bind "false" as a positional argument instead of disabling it.
      return params['includeLoopback'] === true ? ['-IncludeLoopback'] : [];

    case 'backup.run': {
      const source = await resolver.resolve(
        params['sourceRootId'] as string,
        params['subPath'] as string | undefined,
      );
      const dest = await resolver.resolve(params['destRootId'] as string, undefined, { forWrite: true });

      const args = ['-SourcePath', value(source.absolutePath), '-DestPath', value(dest.absolutePath)];
      if (params['mirrorDeletes'] === true) args.push('-MirrorDeletes');

      const excludes = (params['excludeDirs'] as string[] | undefined) ?? [];
      if (excludes.length > 0) {
        // Comma-joined so PowerShell's argument-mode parser builds a [string[]].
        // Safe because the schema forbids commas inside each entry.
        args.push('-ExcludeDirs', value(excludes.map((entry) => value(entry)).join(',')));
      }
      return args;
    }

    case 'backup.verify': {
      const source = await resolver.resolve(
        params['sourceRootId'] as string,
        params['subPath'] as string | undefined,
      );
      const dest = await resolver.resolve(params['destRootId'] as string);
      return [
        '-SourcePath',
        value(source.absolutePath),
        '-DestPath',
        value(dest.absolutePath),
        '-SampleSize',
        value(params['sampleSize'] as number),
      ];
    }

    case 'hardware.usb.reenumerate': {
      const args = ['-Scope', value(params['scope'] as string), '-SettleMs', value(params['settleMs'] as number)];
      const instanceId = params['instanceId'] as string | undefined;
      if (instanceId) args.push('-InstanceId', value(instanceId));
      return args;
    }

    case 'mirror.scan': {
      const root = await resolver.resolve(params['rootId'] as string);
      const args = ['-RootPath', value(root.absolutePath), '-MaxDepth', value(params['maxDepth'] as number)];

      const subPath = params['subPath'] as string | undefined;
      if (subPath) {
        // Validate the subtree resolves inside the root before passing it on,
        // even though the script joins it again itself.
        await resolver.resolve(params['rootId'] as string, subPath);
        args.push('-SubPath', value(subPath));
      }
      if (params['includeHidden'] === true) args.push('-IncludeHidden');
      return args;
    }

    case 'mirror.push':
    case 'mirror.pull':
      throw new JobArgumentError(`${kind} is handled natively and has no PowerShell arguments`);

    default: {
      // Adding a catalog entry without handling it here becomes a compile
      // error rather than a job that silently runs with no arguments.
      const exhaustive: never = kind;
      throw new JobArgumentError(`no argument mapping for job kind ${String(exhaustive)}`);
    }
  }
}
