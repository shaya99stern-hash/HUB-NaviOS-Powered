import { z } from 'zod';

/**
 * Path handling for jobs dispatched from the cloud.
 *
 * The control plane never transmits an absolute filesystem path. A job names a
 * `rootId`, which the agent resolves against its own local configuration, plus a
 * relative path underneath it. That keeps the set of reachable directories a
 * property of agent-side config rather than of whatever happens to be sitting in
 * a database row.
 *
 * These validators are the first of two gates. The agent applies the second
 * (`resolveWithinRoot`) after joining and normalising against the real
 * filesystem, because string inspection alone cannot account for symlinks,
 * junctions, or 8.3 short names.
 */

/** Identifier for a directory the agent operator has explicitly opted in. */
export const rootIdSchema = z
  .string()
  .min(1)
  .max(64)
  .regex(
    /^[a-z0-9][a-z0-9_-]*$/,
    'rootId must be lowercase alphanumeric with dashes or underscores',
  );

const WINDOWS_RESERVED_NAMES = new Set([
  'con', 'prn', 'aux', 'nul',
  'com1', 'com2', 'com3', 'com4', 'com5', 'com6', 'com7', 'com8', 'com9',
  'lpt1', 'lpt2', 'lpt3', 'lpt4', 'lpt5', 'lpt6', 'lpt7', 'lpt8', 'lpt9',
]);

/** Split on both separators so a mixed-separator payload cannot hide a segment. */
export function splitPathSegments(value: string): string[] {
  return value.split(/[\\/]+/).filter((segment) => segment.length > 0);
}

/**
 * A path relative to a configured root.
 *
 * Rejects absolute paths, drive qualifiers, UNC prefixes, parent traversal,
 * NT device namespace escapes, control characters, and Windows reserved device
 * names. Percent- and URL-encoded traversal is rejected too: the agent never
 * decodes these strings, but a future consumer might.
 */
export const relativePathSchema = z
  .string()
  .min(1, 'path must not be empty')
  .max(1024, 'path is too long')
  .refine((p) => !p.startsWith('/') && !p.startsWith('\\'), {
    message: 'path must be relative to a configured root',
  })
  .refine((p) => !/^[a-zA-Z]:/.test(p), {
    message: 'drive-qualified paths are not accepted',
  })
  .refine((p) => !p.startsWith('\\\\') && !p.startsWith('//'), {
    message: 'UNC paths are not accepted',
  })
  .refine((p) => !/^\\\\[?.]\\/.test(p), {
    message: 'NT device namespace paths are not accepted',
  })
  .refine((p) => !splitPathSegments(p).includes('..'), {
    message: 'parent-directory traversal is not accepted',
  })
  // eslint-disable-next-line no-control-regex
  .refine((p) => !/[\u0000-\u001f\u007f]/.test(p), {
    message: 'path contains control characters',
  })
  .refine((p) => !/[<>:"|?*]/.test(p), {
    message: 'path contains characters that are illegal on Windows',
  })
  .refine((p) => !/%2e%2e|%2f|%5c/i.test(p), {
    message: 'path contains encoded traversal sequences',
  })
  .refine(
    (p) =>
      !splitPathSegments(p).some((segment) => {
        const stem = segment.split('.')[0] ?? '';
        return WINDOWS_RESERVED_NAMES.has(stem.toLowerCase());
      }),
    { message: 'path contains a Windows reserved device name' },
  )
  .refine(
    (p) => !splitPathSegments(p).some((segment) => /[. ]$/.test(segment)),
    { message: 'path segments must not end with a space or period' },
  );

/** A root plus an optional relative path underneath it. */
export const scopedPathSchema = z.object({
  rootId: rootIdSchema,
  path: relativePathSchema.optional(),
});

export type ScopedPath = z.infer<typeof scopedPathSchema>;

/** SHA-256 digests, used to decide whether a mirrored file actually changed. */
export const sha256Schema = z
  .string()
  .regex(/^[a-f0-9]{64}$/, 'expected a lowercase hex sha-256 digest');
