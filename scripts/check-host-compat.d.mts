/**
 * Types for the audit script's exported helpers.
 *
 * The script is plain ESM so it can run under `node` with no build step, which
 * leaves TypeScript with nothing to infer. Only the pure helpers are declared:
 * the rest is an executable, not a library, and typing it would imply a
 * stability it does not have.
 */

/** Raise a plugin version by one step; a prerelease suffix is dropped. */
export declare function bumpVersion(version: string, kind?: 'patch' | 'minor' | 'major'): string

/** Move the exact pins (and the spec literals) to one core, optionally bumping the version. */
export declare function writeVersion(
  version: string,
  pins: readonly { name: string }[],
  bumpKind?: 'patch' | 'minor' | 'major',
): { from: string, to: string, bumped: boolean }
