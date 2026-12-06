import { describe, expect, it } from 'vitest';

import {
  completenessOf,
  mergeTrees,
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

describe('rollback completeness', () => {
  it('is complete when every source path matches its pre-PR state', () => {
    const result = completenessOf({
      expected: map(entry('login.tsx', 'before-pr')),
      actual: map(entry('login.tsx', 'before-pr')),
      sourcePaths: ['login.tsx'],
    });
    expect(result).toEqual({ completeness: 'complete', missingFiles: [] });
  });

  it('is partial when a restored file still has the PR content', () => {
    const result = completenessOf({
      expected: map(entry('login.tsx', 'before-pr')),
      actual: map(entry('login.tsx', 'pr-version')),
      sourcePaths: ['login.tsx'],
    });
    expect(result).toEqual({ completeness: 'partial', missingFiles: ['login.tsx'] });
  });

  it('requires a file added by the PR to be gone', () => {
    const stillThere = completenessOf({
      expected: map(),
      actual: map(entry('new.ts', 'added')),
      sourcePaths: ['new.ts'],
    });
    expect(stillThere.completeness).toBe('partial');
    expect(stillThere.missingFiles).toEqual(['new.ts']);

    const removed = completenessOf({
      expected: map(),
      actual: map(),
      sourcePaths: ['new.ts'],
    });
    expect(removed.completeness).toBe('complete');
  });

  it('treats a mode change as a different file', () => {
    const result = completenessOf({
      expected: map(entry('run.sh', 'blob1', '100755')),
      actual: map(entry('run.sh', 'blob1', '100644')),
      sourcePaths: ['run.sh'],
    });
    expect(result.completeness).toBe('partial');
  });
});
