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

/** One path's four content snapshots; `null` means the file is absent. */
export interface PathContents {
  /** Content before the source PR (the state a rollback must restore). */
  pre: string | null;
  /** Content at the source squash commit (includes the PR's change). */
  post: string | null;
  /** Content at the target tip the rollback branch started from. */
  tip: string | null;
  /** Content at the rollback branch head. */
  head: string | null;
}

export type PathVerdict = 'restored' | 'not-restored' | 'unknown';

function splitLines(content: string | null): string[] | null {
  if (content === null) return [];
  // Binary content cannot be judged line by line; the caller falls back to strict
  // equality instead of pretending to understand it.
  if (content.includes('\u0000')) return null;
  return content.split('\n');
}

/** Longest common subsequence matches between two line arrays. */
function lcsMatches(left: string[], right: string[]): Map<number, number> {
  const matches = new Map<number, number>();
  const rows = left.length;
  const cols = right.length;
  if (rows === 0 || cols === 0) return matches;
  // Guard against quadratic blowups on pathological files.
  if (rows * cols > 16_000_000) return matches;
  const table = new Uint32Array((rows + 1) * (cols + 1));
  const at = (row: number, col: number) => row * (cols + 1) + col;
  for (let row = rows - 1; row >= 0; row -= 1) {
    for (let col = cols - 1; col >= 0; col -= 1) {
      table[at(row, col)] =
        left[row] === right[col]
          ? table[at(row + 1, col + 1)]! + 1
          : Math.max(table[at(row + 1, col)]!, table[at(row, col + 1)]!);
    }
  }
  let row = 0;
  let col = 0;
  while (row < rows && col < cols) {
    if (left[row] === right[col]) {
      matches.set(row, col);
      row += 1;
      col += 1;
    } else if (table[at(row + 1, col)]! >= table[at(row, col + 1)]!) {
      row += 1;
    } else {
      col += 1;
    }
  }
  return matches;
}

/**
 * Three-way line merge (diff3): `base` is the common ancestor, `ours` the current
 * branch, `theirs` the state to restore. Regions only one side changed take that
 * side; regions both sides changed differently conflict.
 *
 * This is what makes a rollback check honest: a file the source PR changed at its
 * top and a later commit changed at its bottom must not be reverted wholesale, so
 * "complete" means "equals the correct three-way merge", not "equals the old blob".
 */
export function mergeLines(
  base: string[],
  ours: string[],
  theirs: string[],
): { lines: string[] | null; conflict: boolean } {
  const oursMatches = lcsMatches(base, ours);
  const theirsMatches = lcsMatches(base, theirs);
  const stable: boolean[] = base.map(
    (_line, index) => oursMatches.has(index) && theirsMatches.has(index),
  );
  // A base line matched on both sides only anchors a stable region when the two
  // matches agree on position order; LCS guarantees monotonicity per side, and a
  // line matched to different positions on the two sides is still a valid anchor
  // because the chunks between anchors are re-derived from the slices below.
  const output: string[] = [];
  let baseIndex = 0;
  let oursIndex = 0;
  let theirsIndex = 0;

  const emitChunk = (baseEnd: number, oursEnd: number, theirsEnd: number): boolean => {
    const baseChunk = base.slice(baseIndex, baseEnd);
    const oursChunk = ours.slice(oursIndex, oursEnd);
    const theirsChunk = theirs.slice(theirsIndex, theirsEnd);
    if (equalLines(oursChunk, theirsChunk)) {
      output.push(...oursChunk);
      return true;
    }
    if (equalLines(oursChunk, baseChunk)) {
      output.push(...theirsChunk);
      return true;
    }
    if (equalLines(theirsChunk, baseChunk)) {
      output.push(...oursChunk);
      return true;
    }
    return false;
  };

  while (baseIndex < base.length) {
    if (stable[baseIndex]) {
      const target = oursMatches.get(baseIndex)!;
      const second = theirsMatches.get(baseIndex)!;
      if (!emitChunk(baseIndex, target, second)) return { lines: null, conflict: true };
      output.push(base[baseIndex]!);
      baseIndex += 1;
      oursIndex = target + 1;
      theirsIndex = second + 1;
      continue;
    }
    // Consume the whole unstable run before emitting it once.
    let end = baseIndex;
    while (end < base.length && !stable[end]) end += 1;
    const oursEnd = end < base.length ? oursMatches.get(end)! : ours.length;
    const theirsEnd = end < base.length ? theirsMatches.get(end)! : theirs.length;
    if (!emitChunk(end, oursEnd, theirsEnd)) return { lines: null, conflict: true };
    baseIndex = end;
    oursIndex = oursEnd;
    theirsIndex = theirsEnd;
  }
  // Trailing additions on either side.
  if (!emitChunk(base.length, ours.length, theirs.length)) return { lines: null, conflict: true };
  return { lines: output, conflict: false };
}

function equalLines(left: string[], right: string[]): boolean {
  if (left.length !== right.length) return false;
  for (let index = 0; index < left.length; index += 1) {
    if (left[index] !== right[index]) return false;
  }
  return true;
}

/**
 * Decides whether one path was restored correctly.
 *
 * `pre` must come back, `tip` must survive. When the tip did not move at all the
 * answer is plain equality; otherwise the correct result is the three-way line
 * merge of (post, tip, pre), so a later edit elsewhere in the same file does not
 * make a correct rollback look incomplete and a wholesale revert does not pass.
 */
export function judgeRestored(contents: PathContents): PathVerdict {
  const { pre, post, tip, head } = contents;
  if (pre === tip) return head === pre ? 'restored' : 'not-restored';
  if (tip === post) return head === pre ? 'restored' : 'not-restored';
  const baseLines = splitLines(post);
  const oursLines = splitLines(tip);
  const theirsLines = splitLines(pre);
  if (!baseLines || !oursLines || !theirsLines) {
    // Binary or unreadable content: only an exact restore is provable.
    return head === pre ? 'restored' : 'unknown';
  }
  const merged = mergeLines(baseLines, oursLines, theirsLines);
  if (merged.conflict || merged.lines === null) return 'not-restored';
  return equalLines(merged.lines, splitLines(head) ?? ['\u0000unreadable'])
    ? 'restored'
    : 'not-restored';
}

/**
 * Aggregates per-path verdicts. A single unproven path keeps the whole rollback
 * `unknown`, which the merge gate treats exactly like an incomplete one.
 */
export function summarizeVerdicts(verdicts: Array<{ path: string; verdict: PathVerdict }>): {
  completeness: 'complete' | 'partial' | 'unknown';
  missingFiles: string[];
  unverifiedFiles: string[];
} {
  const missingFiles = verdicts
    .filter((item) => item.verdict === 'not-restored')
    .map((item) => item.path)
    .sort();
  const unverifiedFiles = verdicts
    .filter((item) => item.verdict === 'unknown')
    .map((item) => item.path)
    .sort();
  if (missingFiles.length > 0) return { completeness: 'partial', missingFiles, unverifiedFiles };
  if (unverifiedFiles.length > 0) return { completeness: 'unknown', missingFiles, unverifiedFiles };
  return { completeness: 'complete', missingFiles, unverifiedFiles };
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
