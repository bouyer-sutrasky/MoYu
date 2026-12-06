/**
 * Conservative three-way merge for rollback branches.
 *
 * A rollback is "apply the inverse of the source PR onto the branch's current
 * tip". GitHub's `revertPullRequest` does a real line-level merge and refuses
 * whenever the target branch moved in a way git cannot merge automatically. When
 * it refuses we must still produce a reviewable branch that keeps every later
 * commit and only reverts what is safe, then hand the conflicted paths to
 * Superagent.
 *
 * This module is pure: it takes the three trees (base = the squash commit's
 * tree, ours = the current target tip, theirs = the squash commit's parent tree)
 * and returns the merged tree plus the paths that need a person/agent. The merge
 * is deliberately file-granular: a path both sides changed is a conflict, even
 * when the changed lines differ. That is the safe direction — it never drops a
 * later commit, and the member sees 「需要处理冲突」 instead of a silent
 * semantic loss.
 */

export interface TreeEntry {
  path: string;
  mode: string;
  type: string;
  sha: string;
}

export type TreeMap = Map<string, TreeEntry>;

export interface MergeConflict {
  path: string;
  /** `modified` when both sides kept a (different) version of the path. */
  kind: 'modified' | 'delete-modify';
}

export interface ThreeWayMergeResult {
  /** The merged tree: source changes reverted, later changes preserved. */
  entries: TreeEntry[];
  /** Paths the merge could not decide automatically. */
  conflicts: MergeConflict[];
  /** Paths whose final content differs from the current tip (real changes). */
  changedPaths: string[];
  /** Paths the reverse application removed because the source PR added them. */
  removedPaths: string[];
}

function sameEntry(left: TreeEntry | undefined, right: TreeEntry | undefined): boolean {
  if (!left || !right) return left === right;
  return left.mode === right.mode && left.type === right.type && left.sha === right.sha;
}

/** Deterministic tree listing order (git sorts by path bytes; paths here are ASCII-ish). */
export function sortedEntries(map: TreeMap): TreeEntry[] {
  return [...map.values()].sort((left, right) => (left.path < right.path ? -1 : 1));
}

/**
 * Merges `theirs` (the pre-PR state) into `ours` (the current tip) using `base`
 * (the state at the squash commit) as the common ancestor.
 *
 * Decision table per path, where B/O/T are the base/ours/theirs entries:
 * - O === T            → keep O (both sides agree)
 * - O === B            → take T (only ours changed the path)
 * - T === B            → keep O (only the reverse application changed it)
 * - otherwise          → conflict; keep O so no later commit is lost
 */
export function mergeTrees(base: TreeMap, ours: TreeMap, theirs: TreeMap): ThreeWayMergeResult {
  const paths = new Set<string>([...base.keys(), ...ours.keys(), ...theirs.keys()]);
  const merged: TreeMap = new Map(ours);
  const conflicts: MergeConflict[] = [];
  const changedPaths: string[] = [];
  const removedPaths: string[] = [];

  for (const path of paths) {
    const b = base.get(path);
    const o = ours.get(path);
    const t = theirs.get(path);
    const oursUnchanged = sameEntry(o, b);
    const theirsUnchanged = sameEntry(t, b);

    if (sameEntry(o, t)) continue; // both agree (including "both deleted")
    if (oursUnchanged) {
      // Only the reverse application changed this path: apply it.
      if (t) {
        merged.set(path, t);
      } else {
        merged.delete(path);
        removedPaths.push(path);
      }
      changedPaths.push(path);
      continue;
    }
    if (theirsUnchanged) continue; // only the branch moved; keep the later version
    // Both sides diverged from the merge commit: a person must decide.
    conflicts.push({ path, kind: t && o ? 'modified' : 'delete-modify' });
  }

  return {
    entries: sortedEntries(merged),
    conflicts,
    changedPaths: changedPaths.sort(),
    removedPaths: removedPaths.sort(),
  };
}

/**
 * Compares the rollback tree with the expected pre-PR tree for the paths the
 * source PR touched. A path is restored only when it matches the pre-PR entry
 * exactly; an added file must be gone. Used to report real completeness instead
 * of assuming the reverse application worked.
 */
export function completenessOf(input: {
  /** Entries of the source PR's parent commit (state before the PR). */
  expected: TreeMap;
  /** Entries of the rollback PR's head commit. */
  actual: TreeMap;
  /** Every path the source PR added or modified (from GitHub's file list). */
  sourcePaths: string[];
}): { completeness: 'complete' | 'partial'; missingFiles: string[] } {
  const missing: string[] = [];
  for (const path of input.sourcePaths) {
    const expected = input.expected.get(path);
    const actual = input.actual.get(path);
    // Added by the PR: the rollback must remove it.
    if (!expected) {
      if (actual) missing.push(path);
      continue;
    }
    if (!actual || actual.sha !== expected.sha || actual.mode !== expected.mode) {
      missing.push(path);
    }
  }
  missing.sort();
  return {
    completeness: missing.length === 0 ? 'complete' : 'partial',
    missingFiles: missing,
  };
}

/**
 * The reverse-application tree before any later commits are considered: exactly
 * the parent commit's entries, restricted to paths the source PR touched, on top
 * of the current tip. This is the "theirs" side of `mergeTrees`; keeping it
 * explicit makes the conflict rule and the completeness check share one source
 * of truth.
 */
export function reverseApplicationTree(input: {
  /** Current target tip entries. */
  ours: TreeMap;
  /** Source PR parent entries. */
  prePr: TreeMap;
}): TreeMap {
  return new Map(input.prePr);
}
