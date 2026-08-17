import { realpath } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { dirname, join, resolve, sep } from 'node:path';
import { relativePathSchema, splitPathSegments } from '@hub/shared';
import type { RootConfig } from './config.js';

/**
 * The second of two path gates.
 *
 * The first gate (relativePathSchema in @hub/shared) inspects the string a job
 * carried and rejects traversal, drive qualifiers, UNC prefixes, and encoded
 * escapes. That is necessary but not sufficient: a perfectly innocent-looking
 * relative path can still land outside its root if some directory along the way
 * is a symlink or an NTFS junction. `C:\Users\me\Documents\archive` pointing at
 * `D:\` is a normal thing for a person to set up.
 *
 * So every resolution here canonicalises through the real filesystem and then
 * re-checks containment. Nothing that fails this check is handed to PowerShell.
 */

export class PathSafetyError extends Error {
  readonly rootId: string;

  constructor(message: string, rootId: string) {
    super(message);
    this.name = 'PathSafetyError';
    this.rootId = rootId;
  }
}

export interface ResolveOptions {
  /** Reject roots marked readOnly, and require a writable destination. */
  forWrite?: boolean;
  /**
   * Permit a target that does not exist yet, provided its nearest existing
   * ancestor is inside the root. Needed for downloads creating new files.
   */
  allowMissing?: boolean;
}

/**
 * Windows path comparison is case-insensitive; Linux (used in CI and tests) is
 * not. Comparing with the wrong rule either lets an escape through or rejects
 * a legitimate path.
 */
const CASE_INSENSITIVE = process.platform === 'win32';

function normaliseForCompare(value: string): string {
  return CASE_INSENSITIVE ? value.toLowerCase() : value;
}

/** True when `candidate` is the root itself or sits underneath it. */
export function isContained(root: string, candidate: string): boolean {
  const r = normaliseForCompare(root.replace(/[\\/]+$/, ''));
  const c = normaliseForCompare(candidate.replace(/[\\/]+$/, ''));
  if (r === c) return true;
  // The separator matters: without it, "/data/roots" would contain
  // "/data/roots-evil".
  return c.startsWith(r + sep) || c.startsWith(r + '/');
}

/** Walk up until an existing directory is found, so a new file can be validated. */
async function realpathNearestExisting(target: string): Promise<string> {
  let current = target;
  const seen = new Set<string>();

  while (!existsSync(current)) {
    const parent = dirname(current);
    // dirname() of a filesystem root returns itself, which would spin forever.
    if (parent === current || seen.has(parent)) {
      throw new Error(`no existing ancestor for ${target}`);
    }
    seen.add(parent);
    current = parent;
  }

  return realpath(current);
}

export interface ResolvedPath {
  rootId: string;
  /** Canonical absolute path, safe to hand to a script. */
  absolutePath: string;
  /** Canonical absolute path of the root itself. */
  rootPath: string;
  readOnly: boolean;
}

export class RootResolver {
  private readonly byId: Map<string, RootConfig>;

  constructor(roots: readonly RootConfig[]) {
    this.byId = new Map(roots.map((root) => [root.id, root]));
  }

  list(): RootConfig[] {
    return [...this.byId.values()];
  }

  get(rootId: string): RootConfig | undefined {
    return this.byId.get(rootId);
  }

  mirrored(): RootConfig[] {
    return this.list().filter((root) => root.mirror);
  }

  /**
   * Resolve a rootId plus optional relative path to a canonical absolute path,
   * or throw. Callers must not fall back to an unchecked path on failure.
   */
  async resolve(
    rootId: string,
    relativePath?: string | undefined,
    options: ResolveOptions = {},
  ): Promise<ResolvedPath> {
    const root = this.byId.get(rootId);
    if (!root) {
      throw new PathSafetyError(`unknown root "${rootId}"; it is not configured on this agent`, rootId);
    }

    if (options.forWrite && root.readOnly) {
      throw new PathSafetyError(`root "${rootId}" is configured read-only`, rootId);
    }

    if (!existsSync(root.path)) {
      throw new PathSafetyError(`root "${rootId}" points at ${root.path}, which does not exist`, rootId);
    }

    // Canonicalise the root first: if the root itself is reached through a
    // symlink, every comparison below has to be against its real location.
    const rootReal = await realpath(root.path);

    if (relativePath === undefined || relativePath === '') {
      return { rootId, absolutePath: rootReal, rootPath: rootReal, readOnly: root.readOnly };
    }

    // Re-run the schema even though the job validator already did. This
    // function is also reachable from the mirror watcher and enrolment paths,
    // and a check that only happens on one route is a check that will be
    // missed on the next one.
    const validated = relativePathSchema.safeParse(relativePath);
    if (!validated.success) {
      const reason = validated.error.issues.map((i) => i.message).join('; ');
      throw new PathSafetyError(`rejected path under "${rootId}": ${reason}`, rootId);
    }

    // The schema accepts either separator, but path.join only treats backslash
    // as one on Windows — on Linux it is an ordinary filename character. Left
    // as-is, the same job would resolve to different files depending on the
    // host OS. Splitting on both and rejoining with the platform separator
    // makes resolution identical everywhere.
    const normalised = splitPathSegments(validated.data).join(sep);
    if (normalised.length === 0) {
      return { rootId, absolutePath: rootReal, rootPath: rootReal, readOnly: root.readOnly };
    }

    const candidate = resolve(join(rootReal, normalised));

    // Lexical containment check. Catches ordinary traversal cheaply, before
    // touching the disk.
    if (!isContained(rootReal, candidate)) {
      throw new PathSafetyError(
        `path escapes root "${rootId}" after normalisation`,
        rootId,
      );
    }

    // Filesystem containment check. This is the one that catches a symlink or
    // junction pointing somewhere else entirely.
    let canonical: string;
    if (existsSync(candidate)) {
      canonical = await realpath(candidate);
    } else if (options.allowMissing) {
      const ancestor = await realpathNearestExisting(candidate);
      if (!isContained(rootReal, ancestor)) {
        throw new PathSafetyError(
          `path escapes root "${rootId}" through a link in one of its parent directories`,
          rootId,
        );
      }
      // The ancestor is inside the root and the remainder was validated, so the
      // full path is safe to create.
      return { rootId, absolutePath: candidate, rootPath: rootReal, readOnly: root.readOnly };
    } else {
      throw new PathSafetyError(`path does not exist under root "${rootId}"`, rootId);
    }

    if (!isContained(rootReal, canonical)) {
      throw new PathSafetyError(
        `path resolves outside root "${rootId}" via a symbolic link or junction`,
        rootId,
      );
    }

    return { rootId, absolutePath: canonical, rootPath: rootReal, readOnly: root.readOnly };
  }
}
