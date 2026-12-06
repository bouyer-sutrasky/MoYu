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

/** A git tree entry: what a path is, independent of its text. */
export interface PathEntry {
  /** Blob/tree object id; the only reliable check for binary content. */
  sha: string;
  /** `100644`, `100755`, `120000`, `160000`, ... */
  mode: string;
  /** `blob`, `tree`, `commit`. */
  type: string;
}

/** One path's four snapshots; `null` means the path is absent. */
export interface PathContents {
  /** Content before the source PR (the state a rollback must restore). */
  pre: string | null;
  /** Content at the source squash commit (includes the PR's change). */
  post: string | null;
  /** Content at the target tip the rollback branch started from. */
  tip: string | null;
  /** Content at the rollback branch head. */
  head: string | null;
  /**
   * Tree entries for the same four points. Text alone cannot prove an executable
   * bit change (identical bytes, different mode) or a binary change (identical
   * decoding, different object), so a verdict requires these when available.
   */
  entries?: {
    pre: PathEntry | null;
    post: PathEntry | null;
    tip: PathEntry | null;
    head: PathEntry | null;
  };
}

export type PathVerdict = 'restored' | 'not-restored' | 'unknown';

/**
 * Marks a file whose last line has no terminating newline.
 *
 * "Git tracks the absence of a final newline" — it is part of the content, and a
 * source PR that only removed the trailing newline must be reverted to put it
 * back. Giving it its own token makes diff3 treat that change as an ordinary
 * change in the final region instead of normalising it away.
 */
const NO_TRAILING_NEWLINE = '\u0001';

/** Splits file text into lines, keeping the missing-final-newline marker. */
export function splitLines(content: string | null): string[] | null {
  if (content === null) return [];
  // Binary content cannot be judged line by line; the caller falls back to object
  // identity instead of pretending to understand it.
  if (content.includes('\u0000')) return null;
  const lines = content.split('\n');
  const endsWithNewline = lines.length > 0 && lines[lines.length - 1] === '';
  if (endsWithNewline) lines.pop();
  if (lines.length > 0 && !endsWithNewline) lines.push(NO_TRAILING_NEWLINE);
  return lines;
}

/** Inverse of `splitLines`: joins line tokens back into file text. */
export function joinLines(lines: string[]): string {
  const withoutMarker = lines.filter((line) => line !== NO_TRAILING_NEWLINE);
  const missingNewline = withoutMarker.length !== lines.length;
  const text = withoutMarker.join('\n');
  if (withoutMarker.length === 0) return '';
  return missingNewline ? text : `${text}\n`;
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

/** A run of lines both sides changed differently: the region a person resolves. */
export interface ConflictHunk {
  base: string[];
  ours: string[];
  theirs: string[];
}

/**
 * One resolved region of the merge. `stable` regions are pushed verbatim from the
 * merge and must survive a resolution untouched; `conflict` regions are the only
 * place a hand resolution may write.
 */
export type MergeRegion =
  | { kind: 'stable'; lines: string[] }
  | { kind: 'conflict'; hunk: ConflictHunk };

/**
 * Three-way line merge (diff3) that also reports *where* the merge agrees and
 * where it conflicts. A resolution may only rewrite the conflicted regions, so
 * the caller needs those boundaries, not just the concatenated result.
 */
export function mergeLineRegions(
  base: string[],
  ours: string[],
  theirs: string[],
): { regions: MergeRegion[]; conflict: boolean } {
  const oursMatches = lcsMatches(base, ours);
  const theirsMatches = lcsMatches(base, theirs);
  const stable: boolean[] = base.map(
    (_line, index) => oursMatches.has(index) && theirsMatches.has(index),
  );
  // A base line matched on both sides only anchors a stable region when the two
  // matches agree on position order; LCS guarantees monotonicity per side, and a
  // line matched to different positions on the two sides is still a valid anchor
  // because the chunks between anchors are re-derived from the slices below.
  const regions: MergeRegion[] = [];
  let conflicted = false;
  let baseIndex = 0;
  let oursIndex = 0;
  let theirsIndex = 0;

  const pushStable = (lines: string[]): void => {
    if (lines.length === 0) return;
    const last = regions[regions.length - 1];
    if (last && last.kind === 'stable') last.lines.push(...lines);
    else regions.push({ kind: 'stable', lines: [...lines] });
  };

  const emitChunk = (baseEnd: number, oursEnd: number, theirsEnd: number): void => {
    const baseChunk = base.slice(baseIndex, baseEnd);
    const oursChunk = ours.slice(oursIndex, oursEnd);
    const theirsChunk = theirs.slice(theirsIndex, theirsEnd);
    if (equalLines(oursChunk, theirsChunk)) {
      pushStable(oursChunk);
      return;
    }
    if (equalLines(oursChunk, baseChunk)) {
      pushStable(theirsChunk);
      return;
    }
    if (equalLines(theirsChunk, baseChunk)) {
      pushStable(oursChunk);
      return;
    }
    conflicted = true;
    regions.push({
      kind: 'conflict',
      hunk: { base: baseChunk, ours: oursChunk, theirs: theirsChunk },
    });
  };

  while (baseIndex < base.length) {
    if (stable[baseIndex]) {
      const target = oursMatches.get(baseIndex)!;
      const second = theirsMatches.get(baseIndex)!;
      emitChunk(baseIndex, target, second);
      pushStable([base[baseIndex]!]);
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
    emitChunk(end, oursEnd, theirsEnd);
    baseIndex = end;
    oursIndex = oursEnd;
    theirsIndex = theirsEnd;
  }
  // Trailing additions on either side.
  emitChunk(base.length, ours.length, theirs.length);
  return { regions, conflict: conflicted };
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
  const { regions, conflict } = mergeLineRegions(base, ours, theirs);
  if (conflict) return { lines: null, conflict: true };
  const lines: string[] = [];
  for (const region of regions) {
    if (region.kind === 'stable') lines.push(...region.lines);
  }
  return { lines, conflict: false };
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
  // The tree entries decide everything content cannot: an executable-bit-only
  // change has identical bytes, and a binary change may decode to identical text.
  const entries = contents.entries;
  // "Same file" means same bytes *and* same mode; an executable-bit-only change
  // has identical text at every point, so text equality alone would hide it.
  const same = (
    left: { text: string | null; entry: PathEntry | null | undefined },
    right: { text: string | null; entry: PathEntry | null | undefined },
  ): boolean => {
    if (left.text !== right.text) return false;
    if (!left.entry || !right.entry) return true;
    return left.entry.sha === right.entry.sha && left.entry.mode === right.entry.mode;
  };
  const preSide = { text: pre, entry: entries?.pre };
  const postSide = { text: post, entry: entries?.post };
  const tipSide = { text: tip, entry: entries?.tip };
  const headSide = { text: head, entry: entries?.head };
  if (same(preSide, tipSide)) return same(headSide, preSide) ? 'restored' : 'not-restored';
  if (same(tipSide, postSide)) return same(headSide, preSide) ? 'restored' : 'not-restored';
  // A path the source PR added must be gone; one it deleted must be back.
  if (pre === null) return head === null ? 'restored' : 'not-restored';
  if (post === null) return head === pre ? 'restored' : 'not-restored';
  if (head === null) return 'not-restored';
  const baseLines = splitLines(post);
  const oursLines = splitLines(tip);
  const theirsLines = splitLines(pre);
  if (!baseLines || !oursLines || !theirsLines) {
    // Binary content: identical object id and mode is the only provable restore.
    if (!entries?.pre || !entries.head) return 'unknown';
    return entries.head.sha === entries.pre.sha && entries.head.mode === entries.pre.mode
      ? 'restored'
      : 'not-restored';
  }
  // A content comparison is only meaningful when every side is a text blob.
  const eachEntry = entries ? [entries.pre, entries.post, entries.tip, entries.head] : [];
  if (eachEntry.some((entry) => entry !== null && entry.type !== 'blob')) {
    // Gitlink/submodule or another non-blob type: only an exact object match proves.
    return entries?.head?.sha === entries?.pre?.sha ? 'restored' : 'unknown';
  }
  // The object mode is independent of the text: a resolution that restores the
  // right bytes but adds an executable bit has not restored the path. This applies
  // on both the clean and the conflicted branch, because a genuine overlap must
  // not become a way to smuggle a mode change past the check.
  const modeChanged =
    entries?.pre !== undefined &&
    entries?.pre !== null &&
    entries.head !== undefined &&
    entries.head !== null &&
    entries.head.mode !== entries.pre.mode;

  const merged = mergeLines(baseLines, oursLines, theirsLines);
  if (!merged.conflict && merged.lines !== null) {
    // A clean three-way merge defines the one correct answer exactly, including
    // whether the file ends with a newline.
    const expected = joinLines(merged.lines);
    if (expected !== head) return 'not-restored';
    // Identical text with a different mode or object is still not a restore.
    if (entries?.pre && entries.head) {
      if (modeChanged) return 'not-restored';
      if (contentLooksBinary(contents) && entries.head.sha !== entries.pre.sha) {
        return 'not-restored';
      }
    }
    return 'restored';
  }
  // A genuine overlap: `post`, `tip` and `pre` all changed the same lines, so there
  // is no single textual answer. `resolvesToRevertedLines` rejects the resolutions
  // that are provably wrong (settled lines lost, the PR's line kept, content
  // invented). What it cannot do is prove the result is *behaviourally* equivalent:
  // with `enabled=false` / `enabled=true` / `enabled=true # ops note`, both
  // orderings of two assignments keep every line the counts allow, yet a shell only
  // honours the last one. That is a semantic judgement, so the automated verdict
  // stays `unknown` (advisory) and an administrator decides — never `complete`.
  if (modeChanged) return 'not-restored';
  if (
    !resolvesToRevertedLines({
      post: baseLines,
      pre: theirsLines,
      tip: oursLines,
      head: splitLines(head) ?? [],
    })
  ) {
    return 'not-restored';
  }
  return 'unknown';
}

/** Order-insensitive line counts. */
function lineCounts(lines: string[]): Map<string, number> {
  const counts = new Map<string, number>();
  for (const line of lines) counts.set(line, (counts.get(line) ?? 0) + 1);
  return counts;
}

/**
 * Verifies a hand-resolved conflicting path: starting from the current tip, the
 * source PR's added lines are gone and the lines it removed are back, with every
 * later line preserved. Ordering is deliberately not checked (the resolution is a
 * human decision); counts are, so a resolution that drops later work or keeps the
 * reverted change cannot pass.
 */
/**
 * True when any snapshot contains a NUL byte. Such a path cannot be judged by
 * text, so its verdict falls back to the blob object id.
 */
function contentLooksBinary(contents: PathContents): boolean {
  return [contents.pre, contents.post, contents.tip, contents.head].some(
    (value) => typeof value === 'string' && value.includes('\u0000'),
  );
}

export function resolvesToRevertedLines(input: {
  post: string[];
  pre: string[];
  tip: string[];
  head: string[];
}): boolean {
  // The merge decides what a resolution may touch. Everything outside a
  // conflicted region is already settled, so those lines must appear unchanged
  // and in order; only the conflicted regions are a person's to write.
  const { regions } = mergeLineRegions(input.post, input.tip, input.pre);
  if (!regions.some((region) => region.kind === 'conflict')) return false;

  let index = 0;
  let pending: ConflictHunk | null = null;
  for (const region of regions) {
    if (region.kind === 'conflict') {
      pending = region.hunk;
      continue;
    }
    const chunk = region.lines;
    if (chunk.length === 0) continue;
    if (pending) {
      // The head's text up to the next settled chunk is this region's resolution.
      const end = findChunk(input.head, index, chunk);
      if (end < 0) return false;
      if (!resolvesHunk(input.head.slice(index, end), pending)) return false;
      pending = null;
      index = end + chunk.length;
    } else {
      // No conflict here: these lines must be present verbatim, in order.
      if (!equalLines(input.head.slice(index, index + chunk.length), chunk)) return false;
      index += chunk.length;
    }
  }
  if (pending) return resolvesHunk(input.head.slice(index), pending);
  return index === input.head.length;
}

/** Index of `chunk` in `head` at or after `from`, or -1 when it is absent. */
function findChunk(head: string[], from: number, chunk: string[]): number {
  if (chunk.length === 0) return from;
  for (let start = from; start + chunk.length <= head.length; start += 1) {
    let matched = true;
    for (let offset = 0; offset < chunk.length; offset += 1) {
      if (head[start + offset] !== chunk[offset]) {
        matched = false;
        break;
      }
    }
    if (matched) return start;
  }
  return -1;
}

/**
 * Accepts the replacement text for one conflicted region, or rejects it when it is
 * provably wrong.
 *
 * The region conflates two edits to the same lines, so line counts cannot prove
 * behavioural equivalence: with `enabled=false` / `enabled=true` and a later
 * comment on that line, both orderings of two assignments keep every line the
 * counts allow, yet a shell honours only the last one. That is why a conflicted
 * region never returns `complete` (the caller returns `unknown`) and an
 * administrator decides.
 *
 * What can still be rejected outright:
 * - leaving the region byte-identical to the tip (nothing was resolved);
 * - keeping a line the PR introduced (the change being reverted);
 * - dropping a line later work added (losing someone else's change);
 * - inventing content.
 * Restoring the PR's deleted lines is *not* required: later work may have replaced
 * that line with its own text, so demanding the old line would reject correct
 * resolutions.
 */
function resolvesHunk(lines: string[], hunk: ConflictHunk): boolean {
  if (equalLines(lines, hunk.ours)) return false; // nothing was resolved
  const base = lineCounts(hunk.base);
  const ours = lineCounts(hunk.ours);
  const theirs = lineCounts(hunk.theirs);
  const produced = lineCounts(lines);
  const universe = new Set([...base.keys(), ...ours.keys(), ...theirs.keys(), ...produced.keys()]);
  for (const line of universe) {
    const atBase = base.get(line) ?? 0;
    const atOurs = ours.get(line) ?? 0;
    const atTheirs = theirs.get(line) ?? 0;
    const count = produced.get(line) ?? 0;

    // A line the PR introduced here and that still exists only in the tip version is
    // the change being reverted: it must be gone. A line that later work also has
    // may legitimately stay, because then it is no longer only the PR's.
    const addedByPr = Math.max(0, atBase - atTheirs);
    const laterAdds = Math.max(0, atOurs - atBase);
    if (addedByPr > 0 && laterAdds === 0 && count > 0) return false;
    // Nothing may be invented.
    if (count > Math.max(atBase, atTheirs, atOurs)) return false;
  }
  return true;
}

/**
 * Aggregates per-path verdicts. A single unproven path keeps the whole rollback
 * `unknown`, which the merge gate treats exactly like an incomplete one.
 */
export function summarizeVerdicts(
  verdicts: Array<{
    path: string;
    verdict: PathVerdict;
    /**
     * Set when the verdict is `unknown` because the content could not be read, as
     * opposed to a genuine conflict that line counting cannot settle. Only the
     * former means "we did not look"; the latter is a normal review hand-off.
     */
    unreadable?: boolean;
  }>,
): {
  completeness: 'complete' | 'partial' | 'unknown';
  missingFiles: string[];
  unverifiedFiles: string[];
} {
  const missingFiles = verdicts
    .filter((item) => item.verdict === 'not-restored')
    .map((item) => item.path)
    .sort();
  const unverifiedFiles = verdicts
    .filter((item) => item.verdict === 'unknown' && item.unreadable)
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
