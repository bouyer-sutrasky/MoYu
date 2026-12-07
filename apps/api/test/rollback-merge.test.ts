import { describe, expect, it } from 'vitest';

import {
  judgeRestored,
  mergeLines,
  mergeTrees,
  summarizeVerdicts,
  sortedEntries,
  type TreeEntry,
  type TreeMap,
} from '../src/domain/rollback-merge';

function entry(path: string, sha: string, mode = '100644'): TreeEntry {
  return { path, sha, mode, type: 'blob' };
}

function map(...entries: TreeEntry[]): TreeMap {
  return new Map(entries.map((item) => [item.path, item]));
}

/**
 * The decision table is the whole safety argument of a rollback branch: revert
 * the PR, keep every later commit, never silently drop either side.
 */
describe('three-way reverse application', () => {
  it('reverts only the PR when the branch did not move', () => {
    // `base` is the squash commit's tree, so a file the PR added is present
    // there and absent from the pre-PR tree.
    const base = map(entry('kept.ts', 'kept1'), entry('added.ts', 'added1'));
    const ours = map(entry('kept.ts', 'kept1'), entry('added.ts', 'added1'));
    const theirs = map(entry('kept.ts', 'kept1'));
    const merged = mergeTrees(base, ours, theirs);
    expect(merged.conflicts).toEqual([]);
    expect(merged.entries.map((item) => item.path)).toEqual(['kept.ts']);
    expect(merged.removedPaths).toEqual(['added.ts']);
    expect(merged.changedPaths).toEqual(['added.ts']);
  });

  it('restores a modified file to its pre-PR content', () => {
    const base = map(entry('login.tsx', 'pr-version'));
    const ours = map(entry('login.tsx', 'pr-version'));
    const theirs = map(entry('login.tsx', 'before-pr'));
    const merged = mergeTrees(base, ours, theirs);
    expect(merged.conflicts).toEqual([]);
    expect(merged.entries).toEqual([entry('login.tsx', 'before-pr')]);
    expect(merged.changedPaths).toEqual(['login.tsx']);
  });

  it('keeps a later commit that touched an unrelated file', () => {
    const base = map(entry('login.tsx', 'pr-version'), entry('readme.md', 'r1'));
    const ours = map(
      entry('login.tsx', 'pr-version'),
      entry('readme.md', 'r2'),
      entry('later.ts', 'later1'),
    );
    const theirs = map(entry('login.tsx', 'before-pr'), entry('readme.md', 'r1'));
    const merged = mergeTrees(base, ours, theirs);
    expect(merged.conflicts).toEqual([]);
    const byPath = new Map(merged.entries.map((item) => [item.path, item.sha]));
    expect(byPath.get('login.tsx')).toBe('before-pr');
    // B's later change is preserved, and the file B added is untouched.
    expect(byPath.get('readme.md')).toBe('r2');
    expect(byPath.get('later.ts')).toBe('later1');
  });

  it('reports a conflict when both sides changed the same file', () => {
    const base = map(entry('login.tsx', 'pr-version'));
    const ours = map(entry('login.tsx', 'later-edit'));
    const theirs = map(entry('login.tsx', 'before-pr'));
    const merged = mergeTrees(base, ours, theirs);
    expect(merged.conflicts).toEqual([{ path: 'login.tsx', kind: 'modified' }]);
    // The current branch version is kept: a conflict must never silently drop a
    // later commit.
    expect(merged.entries).toEqual([entry('login.tsx', 'later-edit')]);
    expect(merged.changedPaths).toEqual([]);
  });

  it('reports delete/modify conflicts in both directions', () => {
    // The PR deleted a file, but the branch modified it afterwards.
    const deletedByPr = mergeTrees(
      map(entry('gone.ts', 'v1')),
      map(entry('gone.ts', 'later-v2')),
      map(),
    );
    expect(deletedByPr.conflicts).toEqual([{ path: 'gone.ts', kind: 'delete-modify' }]);
    expect(deletedByPr.entries).toEqual([entry('gone.ts', 'later-v2')]);

    // The PR modified a file, but the branch deleted it afterwards.
    const deletedLater = mergeTrees(
      map(entry('file.ts', 'v2')),
      map(),
      map(entry('file.ts', 'v1')),
    );
    expect(deletedLater.conflicts).toEqual([{ path: 'file.ts', kind: 'delete-modify' }]);
    expect(deletedLater.entries).toEqual([]);
  });

  it('keeps identical content when both sides made the same change', () => {
    const base = map(entry('same.ts', 'v1'));
    const ours = map(entry('same.ts', 'v2'));
    const theirs = map(entry('same.ts', 'v2'));
    const merged = mergeTrees(base, ours, theirs);
    expect(merged.conflicts).toEqual([]);
    expect(merged.changedPaths).toEqual([]);
    expect(merged.entries).toEqual([entry('same.ts', 'v2')]);
  });

  it('orders the resulting tree by path for a stable commit', () => {
    const merged = mergeTrees(new Map(), map(entry('b.ts', 'b1'), entry('a.ts', 'a1')), new Map());
    expect(merged.entries.map((item) => item.path)).toEqual(['a.ts', 'b.ts']);
    expect(sortedEntries(new Map())).toEqual([]);
  });
});

/**
 * Completeness is judged against the *correct* reverse application, not against
 * the file's old bytes. These cases are the ones a review caught: a correct
 * rollback that keeps a later edit must pass, and a wholesale revert that throws
 * that edit away must fail.
 */
function blob(sha: string, mode = '100644') {
  return { sha, mode, type: 'blob' };
}

describe('rollback completeness per path', () => {
  // The source PR edits the header; a later commit edits the footer of the same
  // file. The regions are disjoint, so the correct rollback restores the old
  // header and keeps the later footer — a byte-for-byte "restore" would drop it.
  const pre = ['header-old', 'body-a', 'body-b', 'footer-old'].join('\n');
  const post = ['header-pr', 'body-a', 'body-b', 'footer-old'].join('\n');
  const tip = ['header-pr', 'body-a', 'body-b', 'footer-later'].join('\n');

  it('accepts a correct rollback that keeps a non-adjacent later edit', () => {
    const correct = ['header-old', 'body-a', 'body-b', 'footer-later'].join('\n');
    expect(judgeRestored({ pre, post, tip, head: correct })).toBe('restored');
  });

  it('accepts a hand-resolved genuine overlap that reverts the PR and keeps later work', () => {
    // Adjacent edits leave no anchor, so the three-way merge genuinely conflicts
    // and a person or Superagent chooses the resolution. That resolution must be
    // provable, otherwise a conflicted rollback could never become mergeable.
    const nearPre = ['a-old', 'b-old', 'c'].join('\n');
    const nearPost = ['a-pr', 'b-old', 'c'].join('\n');
    const nearTip = ['a-pr', 'b-later', 'c'].join('\n');
    const nearCorrect = ['a-old', 'b-later', 'c'].join('\n');
    // A conflicted region can never be proven complete automatically: the same lines
    // can mean different behaviour depending on order (e.g. shell assignments), so a
    // person decides. Everything provably wrong is still rejected below.
    expect(judgeRestored({ pre: nearPre, post: nearPost, tip: nearTip, head: nearCorrect })).toBe(
      'unknown',
    );
    // Dropping the later edit is not a resolution of this rollback, and a conflicted
    // region never reads as complete; a person decides.
    expect(judgeRestored({ pre: nearPre, post: nearPost, tip: nearTip, head: nearPre })).not.toBe(
      'restored',
    );
  });

  it('leaves a keeps-both resolution to the reviewer instead of guessing', () => {
    // Keeping `a-old` and `a-pr` in either order is exactly the case text cannot
    // settle: only one ordering is a real revert, and a shell honours the last
    // assignment. It is reported as needing review, never as `complete`.
    const nearPre = ['a-old', 'b-old', 'c'].join('\n');
    const nearPost = ['a-pr', 'b-old', 'c'].join('\n');
    const nearTip = ['a-pr', 'b-later', 'c'].join('\n');
    for (const head of [
      ['a-old', 'a-pr', 'b-later', 'c'],
      ['a-pr', 'a-old', 'b-later', 'c'],
    ]) {
      expect(
        judgeRestored({ pre: nearPre, post: nearPost, tip: nearTip, head: head.join('\n') }),
      ).toBe('unknown');
    }
  });

  it('accepts the reviewer inline comment resolution as needing review, not as wrong', () => {
    // A flips a switch, B comments that same line. The correct resolution keeps B's
    // comment on the reverted value: `enabled=false # keep operational note`. Line
    // counting cannot equate it with the original line, and it must not be called
    // wrong -- the administrator authorises it.
    const pre = ['enabled=false', 'other=1'].join('\n');
    const post = ['enabled=true', 'other=1'].join('\n');
    const tip = ['enabled=true # ops note', 'other=1'].join('\n');
    expect(
      judgeRestored({
        pre,
        post,
        tip,
        head: ['enabled=false # keep operational note', 'other=1'].join('\n'),
      }),
    ).toBe('unknown');
  });

  it('refuses a resolution that loses pre-PR content or unrelated lines', () => {
    // The reviewer's minimal example: header/old/footer, the PR swaps `old` for
    // `new`, a later commit swaps it for `later`. The merge conflicts in the middle
    // line only — so `header` and `footer` are settled and must survive verbatim.
    const pre = ['header', 'old', 'footer'].join('\n');
    const post = ['header', 'new', 'footer'].join('\n');
    const tip = ['header', 'later', 'footer'].join('\n');

    // Correct: the deleted line is back, the later edit survives, header/footer too.
    expect(
      judgeRestored({ pre, post, tip, head: ['header', 'old', 'later', 'footer'].join('\n') }),
    ).toBe('unknown');
    // Keeping the later edit but never restoring the deleted line is not a
    // rollback of this region — this is the "empty commit" case.
    expect(judgeRestored({ pre, post, tip, head: ['header', 'later', 'footer'].join('\n') })).toBe(
      'not-restored',
    );
    // Drops the content the settled region already fixed.
    expect(judgeRestored({ pre, post, tip, head: 'later' })).toBe('not-restored');
    // Drops only the unrelated trailing line.
    expect(judgeRestored({ pre, post, tip, head: ['header', 'later'].join('\n') })).toBe(
      'not-restored',
    );
    // Deletes only the unrelated leading line.
    expect(judgeRestored({ pre, post, tip, head: ['later', 'footer'].join('\n') })).toBe(
      'not-restored',
    );
    // Reorders lines outside the conflicted region.
    expect(judgeRestored({ pre, post, tip, head: ['footer', 'later', 'header'].join('\n') })).toBe(
      'not-restored',
    );
    // Keeps the line the PR introduced next to the later one: suspicious, but the
    // text cannot prove which assignment wins, so it goes to review.
    expect(
      judgeRestored({ pre, post, tip, head: ['header', 'new', 'later', 'footer'].join('\n') }),
    ).toBe('unknown');
  });

  it('only lets a resolution rewrite the conflicted region, not the whole file', () => {
    // Two separated conflicts with a settled block between them: the block must
    // come back unchanged and in order even when both conflicts are resolved.
    const pre = ['a-old', 'keep-1', 'keep-2', 'b-old'].join('\n');
    const post = ['a-pr', 'keep-1', 'keep-2', 'b-pr'].join('\n');
    const tip = ['a-later', 'keep-1', 'keep-2', 'b-later'].join('\n');
    // Both conflicts properly reverted (the PR's lines gone, its deletions back
    // where later work did not take the slot), the settled block untouched.
    expect(
      judgeRestored({
        pre,
        post,
        tip,
        head: ['a-old', 'a-later', 'keep-1', 'keep-2', 'b-old', 'b-later'].join('\n'),
      }),
    ).toBe('unknown');
    // Left exactly at the tip: nothing was resolved at all.
    expect(
      judgeRestored({
        pre,
        post,
        tip,
        head: ['a-later', 'keep-1', 'keep-2', 'b-later'].join('\n'),
      }),
    ).toBe('not-restored');
    // The settled block moved: not a resolution of the conflicts.
    expect(
      judgeRestored({
        pre,
        post,
        tip,
        head: ['a-old', 'a-later', 'keep-2', 'keep-1', 'b-old', 'b-later'].join('\n'),
      }),
    ).toBe('not-restored');
  });

  it('refuses a conflicted head left exactly at the tip (no real resolution)', () => {
    // Both sides rewrote the middle line, so the region conflicts. A head that is
    // byte-identical to the tip resolved nothing: the PR's `enable` is still in
    // effect and `disable` was never restored.
    const pre = ['header', 'disable', 'footer'].join('\n');
    const post = ['header', 'enable', 'footer'].join('\n');
    const tip = ['header', 'enable --later', 'footer'].join('\n');
    expect(judgeRestored({ pre, post, tip, head: tip })).toBe('not-restored');

    // A real resolution puts the deleted line back and keeps the later edit.
    expect(
      judgeRestored({
        pre,
        post,
        tip,
        head: ['header', 'disable', 'enable --later', 'footer'].join('\n'),
      }),
    ).toBe('unknown');
    // Abandoning the later edit is still not `complete`; it needs a person.
    expect(
      judgeRestored({ pre, post, tip, head: ['header', 'disable', 'footer'].join('\n') }),
    ).not.toBe('restored');
  });

  it('does not declare a rewritten conflict region wrong on line counts alone', () => {
    // The PR's own line surviving next to the restored one is suspicious, but the
    // counts cannot see which assignment wins; a person decides.
    const pre = ['header', 'disable', 'footer'].join('\n');
    const post = ['header', 'enable', 'footer'].join('\n');
    const tip = ['header', 'enable --later', 'footer'].join('\n');
    expect(
      judgeRestored({
        pre,
        post,
        tip,
        head: ['header', 'enable', 'disable', 'footer'].join('\n'),
      }),
    ).toBe('unknown');
    // What *is* provable: losing a settled line, or leaving the tip untouched.
    expect(judgeRestored({ pre, post, tip, head: ['header', 'disable'].join('\n') })).toBe(
      'not-restored',
    );
    expect(judgeRestored({ pre, post, tip, head: tip })).toBe('not-restored');
  });

  it('checks the tree mode on the conflicted branch too', () => {
    const pre = ['header', 'disable', 'footer'].join('\n');
    const post = ['header', 'enable', 'footer'].join('\n');
    const tip = ['header', 'enable --later', 'footer'].join('\n');
    const head = ['header', 'disable', 'enable --later', 'footer'].join('\n');
    const base = { pre: blob('p'), post: blob('q'), tip: blob('r') };
    // Same text, correct mode: still only advisory (the region is a genuine conflict).
    expect(judgeRestored({ pre, post, tip, head, entries: { ...base, head: blob('h') } })).toBe(
      'unknown',
    );
    // Same text but an extra executable bit: the conflict branch must not let a
    // mode change through where the clean branch would refuse it.
    expect(
      judgeRestored({ pre, post, tip, head, entries: { ...base, head: blob('h', '100755') } }),
    ).toBe('not-restored');
  });

  it('treats a removed trailing newline as a real change', () => {
    // The PR only deleted the file's final newline; a later commit changed line 1.
    const pre = 'aaa\nbbb\nccc\n';
    const post = 'aaa\nbbb\nccc';
    const tip = 'ddd\nbbb\nccc';
    // Correct: the newline is back *and* the later first-line edit is kept.
    expect(judgeRestored({ pre, post, tip, head: 'ddd\nbbb\nccc\n' })).toBe('restored');
    // Anything that loses the newline again is not a rollback of that change.
    expect(judgeRestored({ pre, post, tip, head: 'ddd\nbbb\nccc' })).toBe('not-restored');
    expect(judgeRestored({ pre, post, tip, head: tip })).toBe('not-restored');
    expect(judgeRestored({ pre, post, tip, head: pre })).toBe('not-restored');
  });

  it('never claims complete for an order-dependent conflict resolution', () => {
    // The fifth-review counterexample: A flips a switch, B comments that same line.
    // Keeping `enabled=false` and `enabled=true` in either order satisfied the
    // earlier line counts, yet a shell only honours the last assignment, so only one
    // ordering actually reverts A. Line counting cannot decide this.
    const pre = ['enabled=false', 'other=1'].join('\n');
    const post = ['enabled=true', 'other=1'].join('\n');
    const tip = ['enabled=true # ops note', 'other=1'].join('\n');
    for (const head of [
      ['enabled=false', 'enabled=true', 'other=1'],
      ['enabled=true', 'enabled=false', 'other=1'],
    ]) {
      expect(judgeRestored({ pre, post, tip, head: head.join('\n') })).not.toBe('restored');
    }
    // Keeping the later comment while dropping the PR's line is a coherent
    // resolution, but it is still only advisory: a person confirms the behaviour.
    expect(judgeRestored({ pre, post, tip, head: ['enabled=false', 'other=1'].join('\n') })).toBe(
      'unknown',
    );
    // An untouched tip is still rejected outright: nothing was resolved.
    expect(judgeRestored({ pre, post, tip, head: tip })).toBe('not-restored');
    // Reverting to the pre-PR text also drops B's comment, so it is not complete
    // either; the administrator sees the advisory result and decides.
    expect(judgeRestored({ pre, post, tip, head: pre })).not.toBe('restored');
  });

  it('rejects a wholesale revert that drops the later edit', () => {
    expect(judgeRestored({ pre, post, tip, head: pre })).toBe('not-restored');
  });

  it('rejects a head that still contains the reverted change', () => {
    expect(judgeRestored({ pre, post, tip, head: tip })).toBe('not-restored');
  });

  it('falls back to exact equality when the branch never moved', () => {
    expect(judgeRestored({ pre, post, tip: post, head: pre })).toBe('restored');
    expect(judgeRestored({ pre, post, tip: post, head: post })).toBe('not-restored');
  });

  it('requires a file added by the source PR to be gone', () => {
    expect(judgeRestored({ pre: null, post: 'new\n', tip: 'new\n', head: null })).toBe('restored');
    expect(judgeRestored({ pre: null, post: 'new\n', tip: 'new\n', head: 'new\n' })).toBe(
      'not-restored',
    );
  });

  it('proves binary content by object identity, never by decoded text', () => {
    const entry = (sha: string, mode = '100644') => ({ sha, mode, type: 'blob' });
    expect(
      judgeRestored({
        pre: 'a\u0000b',
        post: 'a\u0000c',
        tip: 'a\u0000d',
        head: 'a\u0000b',
        entries: {
          pre: entry('blob-pre'),
          post: entry('blob-post'),
          tip: entry('blob-tip'),
          head: entry('blob-pre'),
        },
      }),
    ).toBe('restored');
    // Identical decoded text but a different object is a different file.
    expect(
      judgeRestored({
        pre: 'a\u0000b',
        post: 'a\u0000c',
        tip: 'a\u0000d',
        head: 'a\u0000b',
        entries: {
          pre: entry('blob-pre'),
          post: entry('blob-post'),
          tip: entry('blob-tip'),
          head: entry('blob-other'),
        },
      }),
    ).toBe('not-restored');
  });

  it('refuses a head that keeps an executable bit the PR added', () => {
    // The bytes are identical, so only the tree mode shows the difference.
    const same = 'run\n';
    const entry = (sha: string, mode: string) => ({ sha, mode, type: 'blob' });
    expect(
      judgeRestored({
        pre: same,
        post: same,
        tip: same,
        head: same,
        entries: {
          pre: entry('blob-a', '100644'),
          post: entry('blob-a', '100755'),
          tip: entry('blob-a', '100755'),
          head: entry('blob-a', '100755'),
        },
      }),
    ).toBe('not-restored');
    expect(
      judgeRestored({
        pre: same,
        post: same,
        tip: same,
        head: same,
        entries: {
          pre: entry('blob-a', '100644'),
          post: entry('blob-a', '100755'),
          tip: entry('blob-a', '100755'),
          head: entry('blob-a', '100644'),
        },
      }),
    ).toBe('restored');
  });

  it('marks a conflicting same-region merge as not restored', () => {
    const overlappingPre = ['x', 'y'].join('\n');
    const overlappingPost = ['x', 'pr'].join('\n');
    const overlappingTip = ['x', 'later'].join('\n');
    expect(
      judgeRestored({
        pre: overlappingPre,
        post: overlappingPost,
        tip: overlappingTip,
        head: overlappingPre,
      }),
    ).not.toBe('restored');
  });
});

describe('line-level three-way merge', () => {
  it('keeps one side per disjoint region', () => {
    const merged = mergeLines(['a', 'b', 'c'], ['a', 'b', 'c2'], ['a2', 'b', 'c']);
    expect(merged.conflict).toBe(false);
    expect(merged.lines).toEqual(['a2', 'b', 'c2']);
  });

  it('reports a conflict when both sides change the same region', () => {
    expect(mergeLines(['a', 'b'], ['a', 'ours'], ['a', 'theirs'])).toEqual({
      lines: null,
      conflict: true,
    });
  });

  it('takes the only changed side', () => {
    expect(mergeLines(['a', 'b'], ['a', 'b'], ['a2', 'b']).lines).toEqual(['a2', 'b']);
    expect(mergeLines(['a', 'b'], ['a', 'b2'], ['a', 'b']).lines).toEqual(['a', 'b2']);
  });

  it('handles pure additions on either side', () => {
    expect(mergeLines(['a'], ['a', 'ours'], ['a']).lines).toEqual(['a', 'ours']);
    expect(mergeLines(['a'], ['a'], ['a', 'theirs']).lines).toEqual(['a', 'theirs']);
  });
});

describe('aggregating per-path verdicts', () => {
  it('treats any unproven path as unknown, never complete', () => {
    expect(
      summarizeVerdicts([
        { path: 'a.ts', verdict: 'restored' },
        // Unreadable: we could not look, which is different from a conflict that a
        // person must settle (that one is `unknown` but not `unverified`).
        { path: 'b.ts', verdict: 'unknown', unreadable: true },
      ]),
    ).toEqual({
      completeness: 'unknown',
      missingFiles: [],
      unverifiedFiles: ['b.ts'],
      evidence: 'partial',
    });
  });

  it('reports partial with the concrete missing files', () => {
    expect(
      summarizeVerdicts([
        { path: 'a.ts', verdict: 'restored' },
        { path: 'b.ts', verdict: 'not-restored' },
        { path: 'c.ts', verdict: 'unknown', unreadable: true },
      ]),
    ).toEqual({
      completeness: 'partial',
      missingFiles: ['b.ts'],
      unverifiedFiles: ['c.ts'],
      evidence: 'partial',
    });
  });

  it('never calls a readable-but-undecidable conflict complete', () => {
    // This used to aggregate to `complete`, because only unreadable paths were
    // counted as unproven. Text that cannot settle a resolution is not a proof.
    expect(
      summarizeVerdicts([
        { path: 'a.ts', verdict: 'restored' },
        { path: 'b.ts', verdict: 'unknown' },
      ]),
    ).toEqual({
      completeness: 'unknown',
      missingFiles: [],
      unverifiedFiles: [],
      evidence: 'complete',
    });
  });

  it('is complete only when every path is proven', () => {
    expect(summarizeVerdicts([{ path: 'a.ts', verdict: 'restored' }])).toEqual({
      completeness: 'complete',
      missingFiles: [],
      unverifiedFiles: [],
      evidence: 'complete',
    });
  });
});
