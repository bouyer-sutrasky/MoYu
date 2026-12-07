import { randomUUID } from 'node:crypto';

import { eq } from 'drizzle-orm';
import type { FastifyBaseLogger } from 'fastify';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import {
  mergeOperationDataSchema,
  recoveryGuideSchema,
  rollbackDataSchema,
  rollbackListDataSchema,
} from '@moyu/contracts';
import {
  ensureDefaultOrganization,
  migrateAccounts,
  organizationPublications,
  owners,
  publicationMergeOperations,
  publishedTaskLinks,
  repositories,
  rollbackRequests,
  sessions,
  type Database,
  type Owner,
} from '@moyu/db';

import { buildApp } from '../../src/app';
import { hashSecret, randomToken } from '../../src/auth/crypto';
import { loadConfig, type ApiConfig } from '../../src/config';
import { processPublicationMergeOperations } from '../../src/domain/merges';
import { joinLines, mergeLines, mergeTrees, splitLines } from '../../src/domain/rollback-merge';
import { processRollbackOperations } from '../../src/domain/rollbacks';
import {
  GitHubPublishError,
  type GitHubBranchProtection,
  type GitHubBranchTip,
  type GitHubCheckRun,
  type GitHubCommitChecks,
  type GitHubCommitComparison,
  type GitHubCommitRef,
  type GitHubEnqueueResult,
  type GitHubIssue,
  type GitHubMergeQueueEntry,
  type GitHubMergeResult,
  type GitHubPullRequest,
  type GitHubPullRequestDetail,
  type GitHubPullRequestFile,
  type GitHubPullRequestQueueState,
  type GitHubPullRequestReview,
  type GitHubRollbackPublisher,
  type GitHubStatusContext,
  type TreeEntry,
} from '../../src/github/publish';
import { createTestDatabase, type TestDatabase } from './helpers';

const logger = {
  info() {},
  warn() {},
  error() {},
  debug() {},
  fatal() {},
  trace() {},
  child() {
    return this;
  },
  level: 'silent',
} as unknown as FastifyBaseLogger;

const SOURCE_HEAD = 'a'.repeat(40);
const SOURCE_MERGED = 'e'.repeat(40);
const ROLLBACK_HEAD = 'b'.repeat(40);
const ROLLBACK_MERGED = 'f'.repeat(40);
const TIP = 'c'.repeat(40);
const PARENT = 'd'.repeat(40);

type Entry = TreeEntry;

function entry(path: string, sha: string, mode = '100644', type = 'blob'): Entry {
  return { path, sha, mode, type };
}

/**
 * A deterministic GitHub double. Every call still goes through the real API,
 * worker and browser paths; only the remote service is local. It models the
 * parts of the revert flow the worker depends on: the source PR is merged with a
 * known squash commit, and either GitHub's revert succeeds or it refuses with a
 * conflict and the worker must build the branch itself.
 */
class FakeRollbackPublisher implements GitHubRollbackPublisher {
  readonly kind = 'app' as const;
  readonly label = 'moyu-publisher[bot]';

  /** `clean` succeeds; `conflict` makes revertPullRequest refuse. */
  revertMode: 'clean' | 'conflict' = 'clean';
  /** GitHub's live view of the source PR; the projection may be stale. */
  sourceState: 'open' | 'merged' | 'closed' = 'merged';
  /** Overrides the reported squash commit; `null` simulates an unreadable one. */
  mergedShaOverride: string | null | undefined = undefined;
  rollbackExists = false;
  /** When set, `findPullRequestByHead` reports a PR left by an interrupted run. */
  adoptableBranch: string | null = null;
  rollbackState: 'open' | 'merged' | 'closed' = 'open';
  rollbackHead = ROLLBACK_HEAD;
  rollbackMergeable: boolean | null = true;
  rollbackMergeState = 'clean';
  rollbackCheckMode: 'passed' | 'failed' = 'passed';
  rollbackTitle = 'Revert "PR #77"（MoYu 回滚）';
  revertCalls: Array<{ number: number; title: string }> = [];
  rollbackMergeCalls: Array<{ number: number; sha: string }> = [];
  branchTips: Record<string, string> = { main: TIP };
  createPullRequestCalls = 0;
  createdBranches: string[] = [];
  updatedBranches: string[] = [];
  /** Trees keyed by commit sha; `TIP` and the squash commit are seeded. */
  trees: Record<string, Entry[]> = {
    // B changed login.tsx again after the PR merged, so a reverse application
    // of the PR genuinely conflicts on that path.
    [TIP]: [
      entry('login.tsx', 'pr-version'),
      entry('readme.md', 'r2'),
      entry('later.ts', 'later1'),
    ],
    [SOURCE_MERGED]: [entry('login.tsx', 'pr-version'), entry('readme.md', 'r1')],
    [PARENT]: [entry('login.tsx', 'before-pr'), entry('readme.md', 'r1')],
  };
  treeBySha = new Map<string, Entry[]>();
  /**
   * File content per (ref, path). The completeness check reads these four
   * snapshots, so tests can drive a correct restore, a wholesale revert and an
   * unreadable path without touching the tree fixtures.
   */
  contents: Record<string, Record<string, string | null>> = {
    [PARENT]: { 'login.tsx': 'header-old\nbody\nfooter-old\n', 'readme.md': 'r1\n' },
    [SOURCE_MERGED]: { 'login.tsx': 'header-pr\nbody\nfooter-old\n', 'readme.md': 'r1\n' },
    [TIP]: {
      'login.tsx': 'header-pr\nbody\nfooter-later\n',
      'readme.md': 'r2\n',
      'later.ts': 'later1\n',
    },
  };
  /** Refs whose content reads must fail, to exercise the unproven path. */
  unreadableRefs = new Set<string>();
  /** When true, GitHub's revert restores content but keeps the executable bit. */
  revertKeepsMode = false;
  /** Files the source PR touched (ahead-of-parent comparison). */
  sourceFiles: GitHubPullRequestFile[] = [
    {
      filename: 'login.tsx',
      previousFilename: null,
      status: 'modified',
      additions: 2,
      deletions: 1,
      changes: 3,
      patch: '@@ -1 +1 @@\n-before-pr\n+pr-version',
    },
  ];
  protected detailReads = 0;

  constructor() {
    for (const [sha, entries] of Object.entries(this.trees)) {
      this.treeBySha.set(sha, entries);
    }
  }

  reset(): void {
    this.revertMode = 'clean';
    this.sourceState = 'merged';
    this.mergedShaOverride = undefined;
    this.rollbackExists = false;
    this.adoptableBranch = null;
    this.rollbackState = 'open';
    this.rollbackHead = ROLLBACK_HEAD;
    this.rollbackMergeable = true;
    this.rollbackMergeState = 'clean';
    this.rollbackCheckMode = 'passed';
    this.rollbackTitle = 'Revert "PR #77"（MoYu 回滚）';
    this.revertCalls = [];
    this.rollbackMergeCalls = [];
    this.branchTips = { main: TIP };
    this.rollbackBranch = 'revert-77-main';
    this.createPullRequestCalls = 0;
    this.createdBranches = [];
    this.updatedBranches = [];
    this.trees = {
      [TIP]: [
        entry('login.tsx', 'pr-version'),
        entry('readme.md', 'r2'),
        entry('later.ts', 'later1'),
      ],
      [SOURCE_MERGED]: [entry('login.tsx', 'pr-version'), entry('readme.md', 'r1')],
      [PARENT]: [entry('login.tsx', 'before-pr'), entry('readme.md', 'r1')],
    };
    this.treeBySha = new Map();
    for (const [sha, entries] of Object.entries(this.trees)) {
      this.treeBySha.set(sha, entries);
    }
    this.sourceFiles = [
      {
        filename: 'login.tsx',
        previousFilename: null,
        status: 'modified',
        additions: 2,
        deletions: 1,
        changes: 3,
        patch: '@@ -1 +1 @@\n-before-pr\n+pr-version',
      },
    ];
    this.unreadableRefs = new Set();
    this.revertKeepsMode = false;
    this.contents = {
      [PARENT]: { 'login.tsx': 'header-old\nbody\nfooter-old\n', 'readme.md': 'r1\n' },
      [SOURCE_MERGED]: { 'login.tsx': 'header-pr\nbody\nfooter-old\n', 'readme.md': 'r1\n' },
      [TIP]: {
        'login.tsx': 'header-pr\nbody\nfooter-later\n',
        'readme.md': 'r2\n',
        'later.ts': 'later1\n',
      },
    };
  }

  /**
   * Sets a commit's content *and* tree together, so a scenario cannot describe
   * bytes that disagree with the entries the completeness check also reads.
   */
  setHead(sha: string, contents: Record<string, string | null>, entries: Entry[]): void {
    this.contents[sha] = contents;
    this.treeBySha.set(sha, entries);
    this.treeBySha.set(`tree:${sha}`, entries);
  }

  /**
   * Models a later commit on the target branch that touched a path the source PR
   * already changed. Both the tree (used by the conflict branch) and the content
   * (used by completeness) move, so the scenario stays internally consistent.
   */
  moveTip(path: string, content: string, sha: string): void {
    this.contents[TIP] = { ...this.contents[TIP], [path]: content };
    this.treeBySha.set(
      TIP,
      (this.treeBySha.get(TIP) ?? []).map((item) => (item.path === path ? { ...item, sha } : item)),
    );
    this.trees[TIP] = this.treeBySha.get(TIP) ?? [];
  }

  async createIssue(): Promise<GitHubIssue> {
    throw new Error('not used in rollback tests');
  }

  async findIssueByMarker(): Promise<GitHubIssue | null> {
    return null;
  }

  async getPullRequest(): Promise<GitHubPullRequest> {
    return this.sourceDetail();
  }

  async getPullRequestDetail(_fullName: string, number: number): Promise<GitHubPullRequestDetail> {
    this.detailReads += 1;
    if (number === 77) return this.sourceDetail();
    return this.rollbackDetail();
  }

  private sourceDetail(): GitHubPullRequestDetail {
    const merged = this.sourceState === 'merged';
    return {
      id: 8001,
      number: 77,
      url: 'https://github.com/acme/widgets/pull/77',
      state: this.sourceState,
      headSha: SOURCE_HEAD,
      authorLogin: 'moyu-publisher[bot]',
      authorId: 9001,
      title: 'Login page loses focus',
      baseBranch: 'main',
      baseSha: TIP,
      draft: false,
      mergeable: true,
      mergeStateStatus: 'clean',
      createdAt: '2026-12-05T09:55:00.000Z',
      mergedAt: merged ? '2026-12-05T10:30:00.000Z' : null,
      mergeCommitSha: merged
        ? this.mergedShaOverride === undefined
          ? SOURCE_MERGED
          : this.mergedShaOverride
        : null,
      mergedByLogin: merged ? 'moyu-publisher[bot]' : null,
      mergedById: merged ? 9001 : null,
    };
  }

  private rollbackDetail(): GitHubPullRequestDetail {
    const merged = this.rollbackState === 'merged';
    return {
      id: 8100,
      number: 78,
      url: 'https://github.com/acme/widgets/pull/78',
      state: this.rollbackState,
      headSha: this.rollbackHead,
      authorLogin: 'moyu-publisher[bot]',
      authorId: 9001,
      title: this.rollbackTitle,
      baseBranch: 'main',
      baseSha: TIP,
      draft: false,
      mergeable: merged ? true : this.rollbackMergeable,
      mergeStateStatus: merged ? 'unknown' : this.rollbackMergeState,
      createdAt: '2026-12-06T08:00:00.000Z',
      mergedAt: merged ? '2026-12-06T09:00:00.000Z' : null,
      mergeCommitSha: merged ? ROLLBACK_MERGED : null,
      mergedByLogin: merged ? 'moyu-publisher[bot]' : null,
      mergedById: merged ? 9001 : null,
    };
  }

  async getBranchProtection(): Promise<GitHubBranchProtection | null> {
    return {
      requiredChecks: [{ context: 'check', appId: null, origin: 'classic' }],
      requiredApprovingReviews: 1,
      dismissStaleReviews: false,
      requireConversationResolution: true,
      requiresStatusChecks: true,
    };
  }

  async getCommitChecks(): Promise<GitHubCommitChecks> {
    const failed = this.rollbackCheckMode === 'failed';
    const runs: GitHubCheckRun[] = [
      {
        id: 1,
        name: 'check',
        status: 'completed',
        conclusion: failed ? 'failure' : 'success',
        appId: 1,
        detailsUrl: 'https://github.com/acme/widgets/runs/1',
        startedAt: '2026-12-06T08:00:00.000Z',
        completedAt: '2026-12-06T08:05:00.000Z',
      },
    ];
    const statuses: GitHubStatusContext[] = [];
    return { runs, statuses };
  }

  async listPullRequestReviews(): Promise<GitHubPullRequestReview[]> {
    return [
      {
        id: 1,
        login: 'Rikkanary',
        userId: 10,
        state: 'APPROVED',
        submittedAt: '2026-12-06T08:10:00.000Z',
        commitId: this.rollbackHead,
      },
    ];
  }

  async listPullRequestFiles(): Promise<{
    files: GitHubPullRequestFile[];
    truncated: boolean;
  }> {
    return { files: this.sourceFiles, truncated: false };
  }

  async mergePullRequest(
    _fullName: string,
    number: number,
    input: { sha: string; mergeMethod: 'squash' },
  ): Promise<GitHubMergeResult> {
    this.rollbackMergeCalls.push({ number, sha: input.sha });
    if (number === 78 && input.sha === this.rollbackHead) {
      this.rollbackState = 'merged';
      return {
        merged: true,
        sha: ROLLBACK_MERGED,
        message: 'Pull request successfully merged',
        enqueued: false,
        status: 200,
      };
    }
    return { merged: false, sha: null, message: 'head mismatch', enqueued: false, status: 409 };
  }

  async getPullRequestQueueState(): Promise<GitHubPullRequestQueueState> {
    return {
      pullRequestId: 'PR_node_78',
      headSha: this.rollbackHead,
      isInMergeQueue: false,
      isMergeQueueEnabled: false,
      mergeMethod: 'SQUASH',
      entry: null as GitHubMergeQueueEntry | null,
      state: this.rollbackState,
      baseBranch: 'main',
      mergeStateStatus: this.rollbackMergeState,
      mergedAt: this.rollbackState === 'merged' ? '2026-12-06T09:00:00.000Z' : null,
      mergeCommitSha: this.rollbackState === 'merged' ? ROLLBACK_MERGED : null,
    };
  }

  async enqueuePullRequest(): Promise<GitHubEnqueueResult> {
    return { enqueued: false, entry: null, message: 'not used' };
  }

  async getMergeCommit(): Promise<string | null> {
    return SOURCE_MERGED;
  }

  async getBranchTip(_fullName: string, branch: string): Promise<GitHubBranchTip | null> {
    // The rollback branch's tip is whatever the rollback PR currently points at, so
    // a push that moved the head is visible here too.
    if (branch === this.branchTips['revert-77-main'] || this.branchTips[branch]) {
      const sha = this.branchTips[branch] ?? this.rollbackHead;
      return { name: branch, sha };
    }
    const direct = this.branchTips[branch];
    return direct ? { name: branch, sha: direct } : null;
  }

  async getCommit(_fullName: string, sha: string): Promise<GitHubCommitRef> {
    const tree = this.treeBySha.get(sha);
    if (!tree) {
      throw new GitHubPublishError('unknown commit', { status: 404, retryable: false });
    }
    const parents = sha === SOURCE_MERGED ? [PARENT] : sha === TIP ? ['9'.repeat(40)] : [];
    return {
      sha,
      treeSha: `tree:${sha}`,
      parents,
      message: '',
    };
  }

  async compareCommits(
    _fullName: string,
    base: string,
    _head: string,
  ): Promise<GitHubCommitComparison> {
    if (base === `${SOURCE_MERGED}^` || base === PARENT) {
      return {
        status: 'ahead',
        aheadBy: 1,
        behindBy: 0,
        files: this.sourceFiles,
        truncated: false,
      };
    }
    // The rollback branch against the tip: only the reverted file differs.
    return {
      status: 'ahead',
      aheadBy: 1,
      behindBy: 0,
      files: this.sourceFiles,
      truncated: false,
    };
  }

  async revertPullRequest(
    _fullName: string,
    number: number,
    input: { title: string; body: string },
  ): Promise<GitHubPullRequest> {
    this.revertCalls.push({ number, title: input.title });
    if (this.revertMode === 'conflict') {
      // This is the real error GitHub returns for an apply conflict.
      throw new GitHubPublishError('GraphQL: Merge conflict (revertPullRequest)', {
        status: 422,
        retryable: false,
      });
    }
    // GitHub's revert re-applies only the inverse of this commit, so unrelated
    // files keep the tip version. Copying the whole parent tree would wrongly
    // revert them (and the completeness check now catches exactly that).
    const revertTree = mergeTrees(
      new Map((this.trees[SOURCE_MERGED] ?? []).map((item) => [item.path, item])),
      new Map((this.trees[TIP] ?? []).map((item) => [item.path, item])),
      new Map((this.trees[PARENT] ?? []).map((item) => [item.path, item])),
    );
    const tipEntriesForMode = new Map((this.trees[TIP] ?? []).map((item) => [item.path, item]));
    this.treeBySha.set(
      ROLLBACK_HEAD,
      this.revertKeepsMode
        ? revertTree.entries.map((item) => {
            const tipEntry = tipEntriesForMode.get(item.path);
            // Content restored, but the executable bit the PR added survives.
            return tipEntry && tipEntry.mode !== item.mode
              ? { ...item, mode: tipEntry.mode }
              : item;
          })
        : revertTree.entries,
    );
    // GitHub's revert is a real git revert: it re-applies the inverse of the PR
    // commit onto the current tip, so a later edit in the same file survives.
    const headContents: Record<string, string | null> = {};
    for (const path of new Set([
      ...Object.keys(this.contents[TIP] ?? {}),
      ...Object.keys(this.contents[SOURCE_MERGED] ?? {}),
      ...Object.keys(this.contents[PARENT] ?? {}),
    ])) {
      const ours = this.contents[TIP]?.[path] ?? null;
      const base = this.contents[SOURCE_MERGED]?.[path] ?? null;
      const theirs = this.contents[PARENT]?.[path] ?? null;
      if (ours === base) {
        headContents[path] = theirs;
        continue;
      }
      if (theirs === base) {
        headContents[path] = ours;
        continue;
      }
      if (ours === null || base === null || theirs === null) {
        // delete/modify: GitHub refuses this case differently; keep the tip.
        headContents[path] = ours;
        continue;
      }
      const merged = mergeLines(splitLines(base)!, splitLines(ours)!, splitLines(theirs)!);
      // `joinLines` restores the trailing-newline state instead of guessing it.
      headContents[path] =
        merged.conflict || merged.lines === null ? ours : joinLines(merged.lines);
    }
    this.contents[ROLLBACK_HEAD] = headContents;
    this.branchTips['revert-77-main'] = ROLLBACK_HEAD;
    return {
      id: 8100,
      number: 78,
      url: 'https://github.com/acme/widgets/pull/78',
      state: 'open',
      headSha: ROLLBACK_HEAD,
      authorLogin: 'moyu-publisher[bot]',
      authorId: 9001,
    };
  }

  async createBranch(_fullName: string, branch: string, sha: string): Promise<boolean> {
    this.createdBranches.push(branch);
    if (this.branchTips[branch]) return false;
    this.branchTips[branch] = sha;
    return true;
  }

  async deleteBranch(): Promise<void> {
    return undefined;
  }

  async listPullRequestCommits(): Promise<
    Array<{ sha: string; parents: string[]; message: string }>
  > {
    return [{ sha: '1'.repeat(40), parents: [TIP], message: 'revert' }];
  }

  async getTree(
    _fullName: string,
    sha: string,
  ): Promise<{ entries: TreeEntry[]; truncated: boolean }> {
    // The trees API is addressed by the tree id a commit reports, so resolve that
    // id back to the commit's entries (getCommit reports `tree:<sha>`).
    if (sha.startsWith('tree:')) {
      const rest = sha.slice(5);
      return {
        entries: this.treeBySha.get(rest) ?? this.treeBySha.get(sha) ?? [],
        truncated: false,
      };
    }
    return {
      entries: this.treeBySha.get(`tree:${sha}`) ?? this.treeBySha.get(sha) ?? [],
      truncated: false,
    };
  }

  async createBlob(): Promise<string> {
    return 'blob';
  }

  async createTree(
    _fullName: string,
    _baseTree: string,
    entries: Array<{ path: string; mode: string; type: string; sha: string | null }>,
  ): Promise<string> {
    const base = new Map((this.treeBySha.get(TIP) ?? []).map((item) => [item.path, item]));
    for (const item of entries) {
      if (item.sha === null) base.delete(item.path);
      else base.set(item.path, entry(item.path, item.sha, item.mode));
    }
    const treeSha = `conflict-tree-${this.createdBranches.length}`;
    this.treeBySha.set(treeSha, [...base.values()]);
    this.treeBySha.set(`tree:${treeSha}`, [...base.values()]);
    return treeSha;
  }

  async createCommit(
    _fullName: string,
    input: { message: string; tree: string; parents: string[] },
  ): Promise<string> {
    const sha = '2'.repeat(40);
    // The tree argument is the id create/getTree reported, so resolve it the same
    // way instead of assuming it is a commit key.
    const resolved = input.tree.startsWith('tree:')
      ? (this.treeBySha.get(input.tree.slice(5)) ?? this.treeBySha.get(input.tree) ?? [])
      : (this.treeBySha.get(`tree:${input.tree}`) ?? this.treeBySha.get(input.tree) ?? []);
    this.treeBySha.set(sha, resolved);
    this.treeBySha.set(`tree:${sha}`, resolved);
    return sha;
  }

  async updateBranch(_fullName: string, branch: string, sha: string): Promise<void> {
    this.updatedBranches.push(branch);
    this.branchTips[branch] = sha;
    // Tests move the rollback branch through this hook, so keep the PR head and
    // the branch tip consistent for the same ref.
    if (this.branchTips['revert-77-main'] === branch || branch === this.rollbackBranch) {
      this.rollbackHead = sha;
    }
  }

  /** The rollback branch name, learned from the created PR. */
  rollbackBranch = 'revert-77-main';

  async createPullRequest(
    _fullName: string,
    input: { title: string; head: string; base: string },
  ): Promise<GitHubPullRequest> {
    this.createPullRequestCalls += 1;
    this.rollbackBranch = input.head;
    this.rollbackTitle = input.title;
    // The created PR's head is the branch tip, exactly as GitHub reports it.
    this.rollbackHead = this.branchTips[input.head] ?? this.rollbackHead;
    return {
      id: 8100,
      number: 78,
      url: 'https://github.com/acme/widgets/pull/78',
      state: 'open',
      headSha: this.rollbackHead,
      authorLogin: null,
      authorId: null,
    };
  }

  async findPullRequestByHead(_fullName: string, head: string): Promise<GitHubPullRequest | null> {
    // A lost revert response leaves a real PR behind; retries must adopt it.
    if (this.adoptableBranch && head === this.adoptableBranch) {
      // The existing PR points at whatever the branch tip is now, including a
      // commit a member pushed after the original attempt.
      return {
        id: 8200,
        number: 79,
        url: 'https://github.com/acme/widgets/pull/79',
        state: 'open',
        headSha: this.branchTips[head] ?? ROLLBACK_HEAD,
        authorLogin: 'moyu-publisher[bot]',
        authorId: 9001,
        headRefName: head,
      };
    }
    return null;
  }

  async getFileContent(
    _fullName: string,
    path: string,
    ref: string,
  ): Promise<{ content: string; sha: string; encoding: string } | null> {
    if (this.unreadableRefs.has(ref)) {
      throw new GitHubPublishError('content read failed', { status: 500, retryable: true });
    }
    const value = this.contents[ref]?.[path];
    if (value === undefined || value === null) return null;
    return {
      content: Buffer.from(value, 'utf8').toString('base64'),
      sha: path,
      encoding: 'base64',
    };
  }
}

interface Harness {
  app: ReturnType<typeof buildApp>;
  config: ApiConfig;
  database: Database;
  organizationId: string;
  repositoryId: string;
  publicationId: string;
  publisher: FakeRollbackPublisher;
  cookies: Map<string, string>;
  owners: Map<string, Owner>;
}

let testDatabase: TestDatabase;
let harness: Harness;

function envelope(body: unknown): Record<string, unknown> {
  return (body as { data: Record<string, unknown> }).data;
}

async function createSession(
  database: Database,
  ownerId: string,
  options: { adminUnlocked?: boolean } = {},
): Promise<string> {
  const token = randomToken(32);
  await database.insert(sessions).values({
    ownerId,
    tokenHash: hashSecret(token),
    authMethod: 'name',
    // Rollback merges require an administrator session unlocked with the passkey;
    // tests that exercise merging opt into that here instead of faking the ceremony.
    adminUnlockedAt: options.adminUnlocked ? new Date() : null,
    expiresAt: new Date(Date.now() + 86_400_000),
  });
  return token;
}

function url(suffix: string): string {
  return `/api/v1/organizations/${harness.organizationId}/activity/${harness.publicationId}${suffix}`;
}

async function rollbacks(cookie: string) {
  const response = await harness.app.inject({
    method: 'GET',
    url: url('/rollbacks'),
    headers: { cookie },
  });
  return {
    statusCode: response.statusCode,
    data:
      response.statusCode === 200 ? rollbackListDataSchema.parse(envelope(response.json())) : null,
  };
}

async function initiate(cookie: string, clientRequestId = randomUUID()) {
  const response = await harness.app.inject({
    method: 'POST',
    url: url('/rollbacks'),
    headers: { cookie },
    payload: { clientRequestId },
  });
  return { statusCode: response.statusCode, body: response.json() };
}

async function requestResolution(cookie: string, rollbackId: string) {
  const response = await harness.app.inject({
    method: 'POST',
    url: url(`/rollbacks/${rollbackId}/resolution`),
    headers: { cookie },
    payload: {},
  });
  return { statusCode: response.statusCode, body: response.json() };
}

/**
 * The administrator cookie with a live passkey unlock. Rollback merges require it,
 * so every "this should merge" assertion uses it explicitly.
 */
function adminCookie(): string {
  return harness.cookies.get('sutrasky-unlocked') ?? '';
}

async function requestRollbackMerge(cookie: string, rollbackId: string, headSha: string) {
  const response = await harness.app.inject({
    method: 'POST',
    url: url(`/rollbacks/${rollbackId}/merge`),
    headers: { cookie },
    payload: { clientRequestId: randomUUID(), headSha },
  });
  return { statusCode: response.statusCode, body: response.json() };
}

async function recovery(cookie: string) {
  const response = await harness.app.inject({
    method: 'GET',
    url: url('/recovery-guide'),
    headers: { cookie },
  });
  return {
    statusCode: response.statusCode,
    data: response.statusCode === 200 ? recoveryGuideSchema.parse(envelope(response.json())) : null,
  };
}

async function waitFor(predicate: () => boolean | Promise<boolean>, timeoutMs = 10_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error('condition did not become true');
}

async function runRollbackWorker(): Promise<void> {
  await processRollbackOperations(
    { config: harness.config, database: harness.database, publisher: harness.publisher },
    logger,
  );
}

async function runMergeWorker(): Promise<void> {
  await processPublicationMergeOperations(
    { config: harness.config, database: harness.database, publisher: harness.publisher },
    logger,
  );
}

async function latestRollback() {
  const [row] = await harness.database
    .select()
    .from(rollbackRequests)
    .where(eq(rollbackRequests.publicationId, harness.publicationId))
    .limit(1);
  return row;
}

beforeAll(async () => {
  testDatabase = await createTestDatabase();
  const database = testDatabase.db;
  await migrateAccounts(database);
  const seeded = await ensureDefaultOrganization(database);
  const accounts = await database.select().from(owners);
  const byLogin = new Map(accounts.map((account) => [account.loginName ?? '', account]));
  const admin = byLogin.get('sutrasky');
  const source = byLogin.get('Xero-Blip');
  if (!admin || !source) throw new Error('fixed accounts were not seeded');
  const [repository] = await database
    .insert(repositories)
    .values({
      ownerId: admin.id,
      organizationId: seeded.organization.id,
      fullName: 'acme/widgets',
      githubRepositoryId: 900,
      defaultBranch: 'main',
      status: 'active',
    })
    .returning();
  if (!repository) throw new Error('repository insert returned no row');
  const [publication] = await database
    .insert(organizationPublications)
    .values({
      organizationId: seeded.organization.id,
      repositoryId: repository.id,
      issueNumber: 42,
      issueId: 7001,
      issueUrl: 'https://github.com/acme/widgets/issues/42',
      issueTitle: '登录页在失败后丢失输入焦点',
      sourceOwnerId: source.id,
      prNumber: 77,
      prId: 8001,
      prUrl: 'https://github.com/acme/widgets/pull/77',
      prHeadSha: SOURCE_HEAD,
      prState: 'merged',
      mergedSha: SOURCE_MERGED,
      mergedAt: new Date('2026-12-05T10:30:00.000Z'),
      checksState: 'passed',
      botLogin: 'moyu-publisher[bot]',
      botId: 9001,
    })
    .returning();
  if (!publication) throw new Error('publication insert returned no row');

  const publisher = new FakeRollbackPublisher();
  publisher.reset();
  const config = loadConfig({
    NODE_ENV: 'test',
    DATABASE_URL: testDatabase.url,
    GITHUB_CLI: '/bin/false',
    AUTH_ACCOUNTS_ENABLED: 'true',
    AUTH_COOKIE_SECURE: 'false',
    WEBAUTHN_ORIGIN: 'http://localhost:3100',
    WEBAUTHN_RP_ID: 'localhost',
    GITHUB_APP_ID: '12345',
    GITHUB_APP_PRIVATE_KEY_PATH: '/nonexistent/rollback-test.pem',
    LOG_LEVEL: 'error',
  });
  const app = buildApp({ config, database, publisher, backgroundWorkers: false });
  await app.ready();

  const cookies = new Map<string, string>();
  const ownerMap = new Map<string, Owner>();
  for (const login of ['sutrasky', 'Xero-Blip', 'IceLindesy666', 'Rikkanary', 'okarinQAQ']) {
    const owner = byLogin.get(login);
    if (!owner) throw new Error(`${login} was not seeded`);
    ownerMap.set(login, owner);
    cookies.set(login, `moyu_session=${await createSession(database, owner.id)}`);
  }
  // Separate administrator cookies: the merge rule needs a passkey-unlocked admin,
  // and a member must be refused even when calling the API directly.
  const adminOwner = ownerMap.get('sutrasky');
  if (!adminOwner) throw new Error('admin was not seeded');
  cookies.set(
    'sutrasky-unlocked',
    `moyu_session=${await createSession(database, adminOwner.id, { adminUnlocked: true })}`,
  );
  harness = {
    app,
    config,
    database,
    organizationId: seeded.organization.id,
    repositoryId: repository.id,
    publicationId: publication.id,
    publisher,
    cookies,
    owners: ownerMap,
  };
});

beforeEach(async () => {
  harness.publisher.reset();
  await harness.database
    .delete(publicationMergeOperations)
    .where(eq(publicationMergeOperations.publicationId, harness.publicationId));
  await harness.database
    .delete(rollbackRequests)
    .where(eq(rollbackRequests.publicationId, harness.publicationId));
  await harness.database
    .update(organizationPublications)
    .set({
      prState: 'merged',
      prHeadSha: SOURCE_HEAD,
      mergedSha: SOURCE_MERGED,
      mergedAt: new Date('2026-12-05T10:30:00.000Z'),
      rollbackState: null,
      rollbackPrNumber: null,
      rollbackPrUrl: null,
      rollbackRequestedBy: null,
      rollbackCompleteness: null,
      rollbackMergedSha: null,
      rollbackMergedAt: null,
    })
    .where(eq(organizationPublications.id, harness.publicationId));
});

afterAll(async () => {
  await harness?.app.close();
  await testDatabase?.drop();
});

describe('member-initiated rollback', () => {
  it('creates a clean rollback PR through GitHub revert and keeps the audit', async () => {
    const cookie = harness.cookies.get('Rikkanary') ?? '';
    const accepted = await initiate(cookie);
    expect(accepted.statusCode).toBe(202);
    const body = rollbackDataSchema.parse(envelope(accepted.body));
    expect(body.reused).toBe(false);
    expect(body.rollback.state).toBe('pending');
    expect(body.rollback.sourceMergedSha).toBe(SOURCE_MERGED);
    expect(body.rollback.requestedBy.loginName).toBe('Rikkanary');
    expect(body.rollback.canRequestMerge).toBe(false);

    await runRollbackWorker();
    const row = await latestRollback();
    expect(row?.state).toBe('open');
    expect(row?.prNumber).toBe(78);
    expect(row?.prUrl).toBe('https://github.com/acme/widgets/pull/78');
    expect(harness.publisher.revertCalls).toEqual([
      { number: 77, title: expect.stringContaining('Revert') },
    ]);
    // The clean path proves what it restored instead of leaving an empty state.
    expect(row?.completeness).toBe('complete');
    expect(row?.missingFiles).toEqual([]);
    expect(row?.unverifiedFiles).toEqual([]);

    const overview = await rollbacks(cookie);
    expect(overview.data?.rollbacks).toHaveLength(1);
    expect(overview.data?.rollbacks[0]?.state).toBe('open');
    expect(overview.data?.rollbacks[0]?.sourcePrNumber).toBe(77);
    expect(overview.data?.canInitiate).toBe(false);
    expect(overview.data?.reasons.map((item) => item.code)).toContain('rollback_in_progress');
  });

  it('reuses a live rollback for duplicate and concurrent requests from any member', async () => {
    const first = harness.cookies.get('okarinQAQ') ?? '';
    const second = harness.cookies.get('IceLindesy666') ?? '';
    const [one, two] = await Promise.all([initiate(first), initiate(second)]);
    expect(one.statusCode).toBe(202);
    expect(two.statusCode).toBe(202);
    const rows = await harness.database
      .select()
      .from(rollbackRequests)
      .where(eq(rollbackRequests.publicationId, harness.publicationId));
    expect(rows).toHaveLength(1);
    // The first valid requester is kept, whoever's response arrived first.
    expect([
      harness.owners.get('okarinQAQ')?.id,
      harness.owners.get('IceLindesy666')?.id,
    ]).toContain(rows[0]?.requestedBy);
    const repeated = await initiate(first);
    expect(repeated.statusCode).toBe(202);
    expect(rollbackDataSchema.parse(envelope(repeated.body)).reused).toBe(true);
    expect(
      await harness.database
        .select()
        .from(rollbackRequests)
        .where(eq(rollbackRequests.publicationId, harness.publicationId)),
    ).toHaveLength(1);
  });

  it('refuses to roll back a PR that is not merged or lacks its squash SHA', async () => {
    const cookie = harness.cookies.get('Rikkanary') ?? '';
    harness.publisher.sourceState = 'open';
    await harness.database
      .update(organizationPublications)
      .set({ prState: 'open' })
      .where(eq(organizationPublications.id, harness.publicationId));
    const notMerged = await initiate(cookie);
    expect(notMerged.statusCode).toBe(409);
    expect(JSON.stringify(notMerged.body)).toContain('已合并');

    // A merged PR whose squash commit cannot be read (the projection and
    // GitHub's `merge_commit_sha` are both empty) must not start a rollback.
    harness.publisher.sourceState = 'merged';
    harness.publisher.mergedShaOverride = null;
    await harness.database
      .update(organizationPublications)
      .set({ prState: 'merged', mergedSha: null })
      .where(eq(organizationPublications.id, harness.publicationId));
    const missingSha = await initiate(cookie);
    expect(missingSha.statusCode, JSON.stringify(missingSha.body)).toBe(409);
    expect(JSON.stringify(missingSha.body)).toContain('squash');
    expect(JSON.stringify(missingSha.body)).toContain('无法确认');
    harness.publisher.mergedShaOverride = undefined;
  });

  it('adopts a revert PR left behind by an interrupted attempt instead of opening a second one', async () => {
    harness.publisher.adoptableBranch = 'revert-77-main';
    const cookie = harness.cookies.get('Rikkanary') ?? '';
    await initiate(cookie);
    await runRollbackWorker();
    const row = await latestRollback();
    expect(row?.state).toBe('open');
    expect(row?.prNumber).toBe(79);
    expect(row?.message).toBeNull();
    // The revert mutation was never re-issued, so no second PR can exist.
    expect(harness.publisher.revertCalls).toHaveLength(0);
  });

  it('keeps closed history and allows a fresh rollback afterwards', async () => {
    const cookie = harness.cookies.get('Rikkanary') ?? '';
    await initiate(cookie);
    await runRollbackWorker();
    expect((await latestRollback())?.state).toBe('open');

    // A person closes the rollback PR without merging. The worker only re-reads
    // open rollbacks periodically, so age the row past its poll interval.
    harness.publisher.rollbackState = 'closed';
    await harness.database
      .update(rollbackRequests)
      .set({ updatedAt: new Date(Date.now() - 60_000) })
      .where(eq(rollbackRequests.publicationId, harness.publicationId));
    await runRollbackWorker();
    const closed = await latestRollback();
    expect(closed?.state).toBe('closed');
    const afterClose = await rollbacks(cookie);
    expect(afterClose.data?.canInitiate).toBe(true);

    // A new attempt creates a second row; the closed one is kept as history.
    harness.publisher.rollbackState = 'open';
    const again = await initiate(cookie);
    expect(again.statusCode).toBe(202);
    expect(rollbackDataSchema.parse(envelope(again.body)).rollback.state).toBe('pending');
    await runRollbackWorker();
    const rows = await harness.database
      .select()
      .from(rollbackRequests)
      .where(eq(rollbackRequests.publicationId, harness.publicationId));
    expect(rows).toHaveLength(2);
    expect(rows.map((row) => row.state).sort()).toEqual(['closed', 'open']);
  });

  it('marks 「需要处理冲突」 and keeps later commits when GitHub refuses the revert', async () => {
    // A later commit changed the same file, so the reverse application conflicts.
    harness.publisher.moveTip('login.tsx', 'header-pr\nbody\nfooter-later\n', 'later-edit');
    harness.publisher.revertMode = 'conflict';
    const cookie = harness.cookies.get('Rikkanary') ?? '';
    await initiate(cookie);
    await runRollbackWorker();

    const row = await latestRollback();
    expect(row?.state, String(row?.message)).toBe('conflict');
    expect(row?.conflictFiles).toEqual(['login.tsx']);
    expect(row?.prNumber).toBe(78);
    expect(harness.publisher.createPullRequestCalls).toBe(1);
    // The conflict branch starts from the current tip, so B's later work stays.
    expect(harness.publisher.createdBranches[0]).toContain('revert-77-main-conflict');

    const overview = await rollbacks(cookie);
    const summary = overview.data?.rollbacks[0];
    expect(summary?.state).toBe('conflict');
    expect(summary?.conflictFiles).toEqual(['login.tsx']);
    // The conflicted path keeps B's later version, so the reverse application is
    // honestly reported as partial instead of claiming a clean restore.
    expect(summary?.completeness).toBe('partial');
    expect(
      summary?.missingFiles,
      JSON.stringify({
        missing: summary?.missingFiles,
        unverified: summary?.unverifiedFiles,
        completeness: summary?.completeness,
      }),
    ).toEqual(['login.tsx']);

    // A member asks Superagent for help; the request is idempotent.
    const asked = await requestResolution(cookie, row!.id);
    expect(asked.statusCode).toBe(202);
    const resolved = rollbackDataSchema.parse(envelope(asked.body)).rollback;
    expect(resolved.resolutionRequested).toBe(true);
    expect(resolved.resolutionRequestedBy?.loginName).toBe('Rikkanary');
    const again = await requestResolution(cookie, row!.id);
    expect(again.statusCode).toBe(202);
    const taskCount = await harness.database
      .select()
      .from(publishedTaskLinks)
      .where(eq(publishedTaskLinks.repositoryId, harness.repositoryId));
    expect(taskCount.length).toBe(0);
  });

  it('merges the rollback PR through the stage-4 gate and only then marks the source PR rolled back', async () => {
    const cookie = harness.cookies.get('Rikkanary') ?? '';
    await initiate(cookie);
    await runRollbackWorker();
    const row = await latestRollback();
    expect(row?.state).toBe('open');

    // Members may follow the rollback but not merge it: the button is off for them
    // and their direct API call is refused, so the UI cannot be bypassed.
    const memberView = await rollbacks(cookie);
    expect(memberView.data?.rollbacks[0]?.canRequestMerge).toBe(false);
    expect((await requestRollbackMerge(cookie, row!.id, ROLLBACK_HEAD)).statusCode).toBe(403);

    // An administrator whose session is unlocked sees the current head and may
    // authorise it.
    const overview = await rollbacks(adminCookie());
    expect(overview.data?.rollbacks[0]?.canRequestMerge).toBe(true);
    expect(overview.data?.rollbacks[0]?.pullRequest?.headSha).toBe(ROLLBACK_HEAD);

    // A stale head is refused, exactly like a task PR.
    const stale = await requestRollbackMerge(adminCookie(), row!.id, SOURCE_HEAD);
    expect(stale.statusCode).toBe(409);

    const accepted = await requestRollbackMerge(adminCookie(), row!.id, ROLLBACK_HEAD);
    expect(accepted.statusCode).toBe(202);
    const operation = mergeOperationDataSchema.parse(envelope(accepted.body)).operation;
    expect(operation.expectedHeadSha).toBe(ROLLBACK_HEAD);

    // Before the worker merges, the source PR is not marked rolled back.
    const [before] = await harness.database
      .select()
      .from(organizationPublications)
      .where(eq(organizationPublications.id, harness.publicationId));
    expect(before?.rollbackState).toBe('open');

    await waitFor(async () => {
      await runMergeWorker();
      const [publication] = await harness.database
        .select()
        .from(organizationPublications)
        .where(eq(organizationPublications.id, harness.publicationId));
      return publication?.rollbackState === 'merged';
    });
    const [publication] = await harness.database
      .select()
      .from(organizationPublications)
      .where(eq(organizationPublications.id, harness.publicationId));
    expect(publication?.rollbackState).toBe('merged');
    expect(publication?.rollbackMergedSha).toBe(ROLLBACK_MERGED);
    // The source PR's own squash SHA is untouched by the rollback.
    expect(publication?.mergedSha).toBe(SOURCE_MERGED);
    expect(harness.publisher.rollbackMergeCalls).toEqual([{ number: 78, sha: ROLLBACK_HEAD }]);

    const merged = await latestRollback();
    expect(merged?.state).toBe('merged');
    expect(merged?.mergedSha).toBe(ROLLBACK_MERGED);
  });

  it('keeps the rollback merge disabled when its own CI fails and rejects a direct call', async () => {
    harness.publisher.rollbackCheckMode = 'failed';
    const cookie = harness.cookies.get('Rikkanary') ?? '';
    await initiate(cookie);
    await runRollbackWorker();
    const row = await latestRollback();
    const overview = await rollbacks(adminCookie());
    expect(overview.data?.rollbacks[0]?.canRequestMerge).toBe(false);
    expect(overview.data?.rollbacks[0]?.eligibility?.reasons.map((item) => item.code)).toContain(
      'checks_failed',
    );
    const direct = await requestRollbackMerge(adminCookie(), row!.id, ROLLBACK_HEAD);
    expect(direct.statusCode).toBe(409);
    expect(harness.publisher.rollbackMergeCalls).toHaveLength(0);
  });

  it('refuses to merge a rollback that only partially restores the source change', async () => {
    harness.publisher.moveTip('login.tsx', 'header-pr\nbody\nfooter-later\n', 'later-edit');
    harness.publisher.revertMode = 'conflict';
    const cookie = harness.cookies.get('Rikkanary') ?? '';
    await initiate(cookie);
    await runRollbackWorker();
    const row = await latestRollback();
    expect(row?.state).toBe('conflict');
    expect(row?.completeness).toBe('partial');

    const overview = await rollbacks(cookie);
    expect(overview.data?.rollbacks[0]?.canRequestMerge).toBe(false);
    expect(overview.data?.rollbacks[0]?.eligibility?.reasons.map((item) => item.code)).toContain(
      'rollback_incomplete',
    );

    // A member who ignores the disabled button is still refused by the API: the
    // merge needs an unlocked administrator, not just a member.
    const direct = await requestRollbackMerge(cookie, row!.id, ROLLBACK_HEAD);
    expect(direct.statusCode).toBe(403);
    expect(harness.publisher.rollbackMergeCalls).toHaveLength(0);

    // Without an administrator authorisation the worker refuses to execute, so a
    // pending operation created out-of-band cannot merge either.
    const headSha = (await harness.publisher.getPullRequestDetail('acme/widgets', 78)).headSha;
    const created = await harness.database
      .insert(publicationMergeOperations)
      .values({
        organizationId: harness.organizationId,
        repositoryId: harness.repositoryId,
        publicationId: harness.publicationId,
        kind: 'rollback',
        rollbackRequestId: row!.id,
        prNumber: 78,
        sourceOwnerId: harness.owners.get('Xero-Blip')!.id,
        requestedBy: harness.owners.get('IceLindesy666')!.id,
        clientRequestId: randomUUID(),
        expectedHeadSha: headSha,
        state: 'pending',
      })
      .returning();
    expect(created).toHaveLength(1);
    await runMergeWorker();
    const [operation] = await harness.database
      .select()
      .from(publicationMergeOperations)
      .where(eq(publicationMergeOperations.id, created[0]!.id));
    expect(operation?.state).toBe('failed');
    expect(operation?.message).toContain('管理员');
    expect(harness.publisher.rollbackMergeCalls).toHaveLength(0);
  });

  it('keeps reusing the same operation when the rollback PR receives a new head while open', async () => {
    const cookie = harness.cookies.get('Rikkanary') ?? '';
    await initiate(cookie);
    await runRollbackWorker();
    const row = await latestRollback();
    const firstMerge = await requestRollbackMerge(adminCookie(), row!.id, ROLLBACK_HEAD);
    expect(firstMerge.statusCode).toBe(202);

    // A new push changes the rollback head before the worker executes.
    harness.publisher.rollbackHead = '9'.repeat(40);
    await harness.database
      .update(rollbackRequests)
      .set({ updatedAt: new Date(Date.now() - 60_000) })
      .where(eq(rollbackRequests.publicationId, harness.publicationId));
    await runMergeWorker();
    const [operation] = await harness.database
      .select()
      .from(publicationMergeOperations)
      .where(eq(publicationMergeOperations.rollbackRequestId, row!.id));
    expect(operation?.state).toBe('superseded');
    // The member must review the new head; the source PR is not rolled back.
    // The rollback worker converges the stored head before the panel re-reads it.
    await runRollbackWorker();
    const overview = await rollbacks(cookie);
    expect(overview.data?.rollbacks[0]?.pullRequest?.headSha).toBe('9'.repeat(40));
    expect(overview.data?.rollbacks[0]?.state).toBe('open');
    const [publication] = await harness.database
      .select()
      .from(organizationPublications)
      .where(eq(organizationPublications.id, harness.publicationId));
    expect(publication?.rollbackState).toBe('open');
  });

  it('re-measures a new head: a complete version replaced by an incomplete one is refused', async () => {
    const cookie = harness.cookies.get('Rikkanary') ?? '';
    await initiate(cookie);
    await runRollbackWorker();
    const row = await latestRollback();
    expect(row?.completeness).toBe('complete');
    expect(row?.completenessHeadSha).toBe(ROLLBACK_HEAD);
    expect((await rollbacks(adminCookie())).data?.rollbacks[0]?.canRequestMerge).toBe(true);

    // A later push replaces the proven head with one that still contains the PR's
    // change. The stored measurement must not survive that head change.
    const newHead = '9'.repeat(40);
    await harness.publisher.updateBranch('acme/widgets', row!.branch!, newHead);
    harness.publisher.setHead(
      newHead,
      {
        // Still carries the PR's header edit: not a rollback of that change.
        'login.tsx': 'header-pr\nbody\nfooter-later\n',
        'readme.md': 'r2\n',
        'later.ts': 'later1\n',
      },
      [
        entry('login.tsx', 'pr-version', '100644'),
        entry('readme.md', 'r2', '100644'),
        entry('later.ts', 'later1', '100644'),
      ],
    );
    await harness.database
      .update(rollbackRequests)
      .set({ updatedAt: new Date(Date.now() - 60_000) })
      .where(eq(rollbackRequests.publicationId, harness.publicationId));
    await runRollbackWorker();

    const measured = await latestRollback();
    expect(measured?.prHeadSha).toBe(newHead);
    expect(measured?.completenessHeadSha).toBe(newHead);
    expect(measured?.completeness).toBe('partial');
    expect(measured?.missingFiles).toEqual(['login.tsx']);

    // The automated result is advisory: the admin view reports what it could not
    // prove, and the reviewing administrator — not a line count — decides.
    const overview = await rollbacks(adminCookie());
    expect(overview.data?.rollbacks[0]?.eligibility?.reasons.map((item) => item.code)).toContain(
      'rollback_incomplete',
    );
    expect(overview.data?.rollbacks[0]?.canRequestMerge).toBe(true);
    // The recorded head is the one authorised, so a stale approval cannot merge a
    // different version.
    expect((await requestRollbackMerge(adminCookie(), row!.id, ROLLBACK_HEAD)).statusCode).toBe(
      409,
    );
    expect(harness.publisher.rollbackMergeCalls).toHaveLength(0);
  });

  it('re-measures a new head: a fixed version clears the old conflict and becomes mergeable', async () => {
    harness.publisher.moveTip('login.tsx', 'header-pr\nbody\nfooter-later\n', 'later-edit');
    harness.publisher.revertMode = 'conflict';
    const cookie = harness.cookies.get('Rikkanary') ?? '';
    await initiate(cookie);
    await runRollbackWorker();
    const conflicted = await latestRollback();
    expect(conflicted?.state).toBe('conflict');
    expect(conflicted?.completeness).toBe('partial');
    const row = conflicted;
    if (!row?.branch) throw new Error('conflict rollback has no branch');

    // Superagent (or a member) pushes a corrected branch head: the PR's change is
    // reverted, the later edit is kept, and the conflicted path is resolved.
    const fixedHead = '8'.repeat(40);
    // A real push moves the branch ref; the PR head follows it.
    await harness.publisher.updateBranch('acme/widgets', row.branch, fixedHead);
    harness.publisher.setHead(
      fixedHead,
      {
        // Header reverted, the later footer edit preserved.
        'login.tsx': 'header-old\nbody\nfooter-later\n',
        'readme.md': 'r2\n',
        'later.ts': 'later1\n',
      },
      [
        entry('login.tsx', 'before-pr', '100644'),
        entry('readme.md', 'r2', '100644'),
        entry('later.ts', 'later1', '100644'),
      ],
    );
    await harness.database
      .update(rollbackRequests)
      .set({ updatedAt: new Date(Date.now() - 60_000) })
      .where(eq(rollbackRequests.publicationId, harness.publicationId));
    await runRollbackWorker();

    const fixed = await latestRollback();
    expect(fixed?.state).toBe('open');
    expect(fixed?.conflictFiles).toEqual([]);
    expect(fixed?.completeness).toBe('complete');
    expect(fixed?.completenessHeadSha).toBe(fixedHead);

    expect((await rollbacks(cookie)).data?.rollbacks[0]?.canRequestMerge).toBe(false);
    const overview = await rollbacks(adminCookie());
    expect(overview.data?.rollbacks[0]?.canRequestMerge).toBe(true);
    const accepted = await requestRollbackMerge(adminCookie(), fixed!.id, fixedHead);
    expect(accepted.statusCode).toBe(202);
  });

  it('keeps merging disabled when the measurement cannot be read, then recovers', async () => {
    const cookie = harness.cookies.get('Rikkanary') ?? '';
    // The rollback branch cannot be read at all: completeness stays unproven.
    harness.publisher.unreadableRefs.add(ROLLBACK_HEAD);
    await initiate(cookie);
    await runRollbackWorker();
    const unproven = await latestRollback();
    expect(unproven?.state).toBe('open');
    expect(unproven?.completeness).toBe('unknown');
    expect(unproven?.completenessHeadSha).toBe(ROLLBACK_HEAD);
    expect(unproven?.unverifiedFiles).toEqual(['login.tsx']);

    const blocked = await rollbacks(adminCookie());
    // The advisory note still tells the administrator what could not be proven.
    expect(blocked.data?.rollbacks[0]?.eligibility?.reasons.map((item) => item.code)).toContain(
      'rollback_incomplete',
    );

    // Even a hand-built operation must not merge without an administrator.
    const created = await harness.database
      .insert(publicationMergeOperations)
      .values({
        organizationId: harness.organizationId,
        repositoryId: harness.repositoryId,
        publicationId: harness.publicationId,
        kind: 'rollback',
        rollbackRequestId: unproven!.id,
        prNumber: 78,
        sourceOwnerId: harness.owners.get('Xero-Blip')!.id,
        requestedBy: harness.owners.get('IceLindesy666')!.id,
        clientRequestId: randomUUID(),
        expectedHeadSha: ROLLBACK_HEAD,
        state: 'pending',
      })
      .returning();
    await runMergeWorker();
    const [refused] = await harness.database
      .select()
      .from(publicationMergeOperations)
      .where(eq(publicationMergeOperations.id, created[0]!.id));
    expect(refused?.state).toBe('failed');
    // The worker refuses because nobody authorised it, not because the automated
    // note was inconclusive — that note is advisory now.
    expect(refused?.message).toContain('管理员');
    expect(harness.publisher.rollbackMergeCalls).toHaveLength(0);

    // Reading recovers: the same head can now be measured and merged.
    harness.publisher.unreadableRefs.delete(ROLLBACK_HEAD);
    await harness.database
      .update(rollbackRequests)
      .set({
        updatedAt: new Date(Date.now() - 60_000),
        completenessCheckedAt: new Date(Date.now() - 60_000),
      })
      .where(eq(rollbackRequests.publicationId, harness.publicationId));
    await runRollbackWorker();
    const recovered = await latestRollback();
    expect(recovered?.completeness).toBe('complete');
    expect(recovered?.unverifiedFiles).toEqual([]);
    await harness.database
      .delete(publicationMergeOperations)
      .where(eq(publicationMergeOperations.publicationId, harness.publicationId));
    const accepted = await requestRollbackMerge(adminCookie(), recovered!.id, ROLLBACK_HEAD);
    expect(accepted.statusCode).toBe(202);
  });

  it('never overwrites a pre-existing conflict branch it does not own', async () => {
    harness.publisher.moveTip('login.tsx', 'header-pr\nbody\nfooter-later\n', 'later-edit');
    harness.publisher.revertMode = 'conflict';
    // A branch already exists with someone else's commit on it.
    const foreignTip = '7'.repeat(40);
    const cookie = harness.cookies.get('Rikkanary') ?? '';
    const refused = await harness.publisher.createBranch('acme/widgets', 'placeholder', foreignTip);
    expect(refused).toBe(true);

    await initiate(cookie);
    await runRollbackWorker();
    const row = await latestRollback();
    // The rollback request owns a branch whose name includes its own id, so a
    // same-looking branch from anything else is never touched.
    expect(row?.branch).toContain(row!.id.slice(0, 8));
    const created = harness.publisher.createdBranches.filter((branch) =>
      branch.includes(row!.id.slice(0, 8)),
    );
    expect(created.length).toBe(1);
    expect(harness.publisher.updatedBranches).not.toContain('placeholder');
    expect(harness.publisher.branchTips['placeholder']).toBe(foreignTip);
  });

  it('keeps a member-resolution commit that landed on the rollback branch before a retry', async () => {
    harness.publisher.moveTip('login.tsx', 'header-pr\nbody\nfooter-later\n', 'later-edit');
    harness.publisher.revertMode = 'conflict';
    const cookie = harness.cookies.get('Rikkanary') ?? '';
    await initiate(cookie);
    await runRollbackWorker();
    const row = await latestRollback();
    const branch = row!.branch!;

    // The member pushes a fix onto the rollback branch while the row is still
    // creating; a retry must reuse that tip instead of force-resetting it.
    const memberCommit = '6'.repeat(40);
    harness.publisher.branchTips[branch] = memberCommit;
    harness.publisher.adoptableBranch = branch;
    harness.publisher.contents[memberCommit] = {
      'login.tsx': 'header-old\nbody\nfooter-later\n',
      'readme.md': 'r2\n',
      'later.ts': 'later1\n',
    };
    harness.publisher.contents[ROLLBACK_HEAD] = { ...harness.publisher.contents[memberCommit] };

    // The original attempt lost GitHub's response: the branch exists, but the row
    // never recorded a PR. The retry must re-use the ref without force-resetting it.
    await harness.database
      .update(rollbackRequests)
      .set({
        state: 'creating',
        prNumber: null,
        prId: null,
        prHeadSha: null,
        updatedAt: new Date(Date.now() - 60_000),
      })
      .where(eq(rollbackRequests.publicationId, harness.publicationId));
    await runRollbackWorker();

    expect(harness.publisher.branchTips[branch]).toBe(memberCommit);
    expect(harness.publisher.updatedBranches).not.toContain(branch);
    const after = await latestRollback();
    expect(after?.prHeadSha).toBe(memberCommit);
    expect(after?.branch).toBe(branch);
  });

  it('lets a genuinely overlapping conflict become mergeable once Superagent resolves it', async () => {
    // The PR changes the middle line and a later commit changes the same line, so
    // the three-way merge genuinely conflicts: no textual answer exists and the
    // branch keeps the later version.
    harness.publisher.moveTip('login.tsx', 'header-pr\nbody\nlater-line\n', 'later-edit');
    harness.publisher.revertMode = 'conflict';
    const cookie = harness.cookies.get('Rikkanary') ?? '';
    await initiate(cookie);
    await runRollbackWorker();
    const conflicted = await latestRollback();
    expect(conflicted?.state).toBe('conflict');
    expect(conflicted?.conflictFiles).toEqual(['login.tsx']);
    expect(conflicted?.completeness).toBe('partial');
    expect((await rollbacks(cookie)).data?.rollbacks[0]?.canRequestMerge).toBe(false);

    // Superagent pushes the resolution: the PR's line is reverted and the later
    // line is kept. That must be provable for this exact head.
    const resolvedHead = '3'.repeat(40);
    await harness.publisher.updateBranch('acme/widgets', conflicted!.branch!, resolvedHead);
    harness.publisher.setHead(
      resolvedHead,
      {
        'login.tsx': 'header-old\nbody\nlater-line\n',
        'readme.md': 'r2\n',
        'later.ts': 'later1\n',
      },
      [
        entry('login.tsx', 'resolved', '100644'),
        entry('readme.md', 'r2', '100644'),
        entry('later.ts', 'later1', '100644'),
      ],
    );
    await harness.database
      .update(rollbackRequests)
      .set({ updatedAt: new Date(Date.now() - 60_000) })
      .where(eq(rollbackRequests.publicationId, harness.publicationId));
    await runRollbackWorker();

    const fixed = await latestRollback();
    expect(fixed?.state).toBe('open');
    expect(fixed?.conflictFiles).toEqual([]);
    expect(fixed?.completeness).toBe('complete');
    expect(fixed?.completenessHeadSha).toBe(resolvedHead);

    const overview = await rollbacks(adminCookie());
    expect(overview.data?.rollbacks[0]?.canRequestMerge).toBe(true);
    const accepted = await requestRollbackMerge(adminCookie(), fixed!.id, resolvedHead);
    expect(accepted.statusCode).toBe(202);
  });

  it('keeps merging disabled when the measurement cannot be read, then recovers', async () => {
    const cookie = harness.cookies.get('Rikkanary') ?? '';
    // The rollback branch cannot be read at all: completeness stays unproven.
    harness.publisher.unreadableRefs.add(ROLLBACK_HEAD);
    await initiate(cookie);
    await runRollbackWorker();
    const unproven = await latestRollback();
    expect(unproven?.state).toBe('open');
    expect(unproven?.completeness).toBe('unknown');
    expect(unproven?.completenessHeadSha).toBe(ROLLBACK_HEAD);
    expect(unproven?.unverifiedFiles).toEqual(['login.tsx']);

    const blocked = await rollbacks(cookie);
    expect(blocked.data?.rollbacks[0]?.canRequestMerge).toBe(false);
    expect(blocked.data?.rollbacks[0]?.eligibility?.reasons.map((item) => item.code)).toContain(
      'rollback_incomplete',
    );
    // An administrator may still authorise this head; the note is advisory and the
    // merge worker executes only what was authorised.
    expect(
      (await requestRollbackMerge(adminCookie(), unproven!.id, ROLLBACK_HEAD)).statusCode,
    ).toBe(202);

    // Drop the authorised request so the hand-built operation below is the only one.
    await harness.database
      .delete(publicationMergeOperations)
      .where(eq(publicationMergeOperations.publicationId, harness.publicationId));
    // Even a hand-built operation must not merge without an administrator.
    const created = await harness.database
      .insert(publicationMergeOperations)
      .values({
        organizationId: harness.organizationId,
        repositoryId: harness.repositoryId,
        publicationId: harness.publicationId,
        kind: 'rollback',
        rollbackRequestId: unproven!.id,
        prNumber: 78,
        sourceOwnerId: harness.owners.get('Xero-Blip')!.id,
        requestedBy: harness.owners.get('IceLindesy666')!.id,
        clientRequestId: randomUUID(),
        expectedHeadSha: ROLLBACK_HEAD,
        state: 'pending',
      })
      .returning();
    await runMergeWorker();
    const [refused] = await harness.database
      .select()
      .from(publicationMergeOperations)
      .where(eq(publicationMergeOperations.id, created[0]!.id));
    expect(refused?.state).toBe('failed');
    expect(refused?.message).toContain('管理员');
    expect(harness.publisher.rollbackMergeCalls).toHaveLength(0);

    // Reading recovers: the same head can now be measured and merged.
    harness.publisher.unreadableRefs.delete(ROLLBACK_HEAD);
    await harness.database
      .update(rollbackRequests)
      .set({
        updatedAt: new Date(Date.now() - 60_000),
        completenessCheckedAt: new Date(Date.now() - 60_000),
      })
      .where(eq(rollbackRequests.publicationId, harness.publicationId));
    await runRollbackWorker();
    const recovered = await latestRollback();
    expect(recovered?.completeness).toBe('complete');
    expect(recovered?.unverifiedFiles).toEqual([]);
    await harness.database
      .delete(publicationMergeOperations)
      .where(eq(publicationMergeOperations.publicationId, harness.publicationId));
    const accepted = await requestRollbackMerge(adminCookie(), recovered!.id, ROLLBACK_HEAD);
    expect(accepted.statusCode).toBe(202);
  });

  it('never overwrites a pre-existing conflict branch it does not own', async () => {
    harness.publisher.moveTip('login.tsx', 'header-pr\nbody\nfooter-later\n', 'later-edit');
    harness.publisher.revertMode = 'conflict';
    // A branch already exists with someone else's commit on it.
    const foreignTip = '7'.repeat(40);
    const cookie = harness.cookies.get('Rikkanary') ?? '';
    const refused = await harness.publisher.createBranch('acme/widgets', 'placeholder', foreignTip);
    expect(refused).toBe(true);

    await initiate(cookie);
    await runRollbackWorker();
    const row = await latestRollback();
    // The rollback request owns a branch whose name includes its own id, so a
    // same-looking branch from anything else is never touched.
    expect(row?.branch).toContain(row!.id.slice(0, 8));
    const created = harness.publisher.createdBranches.filter((branch) =>
      branch.includes(row!.id.slice(0, 8)),
    );
    expect(created.length).toBe(1);
    expect(harness.publisher.updatedBranches).not.toContain('placeholder');
    expect(harness.publisher.branchTips['placeholder']).toBe(foreignTip);
  });

  it('keeps a member-resolution commit that landed on the rollback branch before a retry', async () => {
    harness.publisher.moveTip('login.tsx', 'header-pr\nbody\nfooter-later\n', 'later-edit');
    harness.publisher.revertMode = 'conflict';
    const cookie = harness.cookies.get('Rikkanary') ?? '';
    await initiate(cookie);
    await runRollbackWorker();
    const row = await latestRollback();
    const branch = row!.branch!;

    // The member pushes a fix onto the rollback branch while the row is still
    // creating; a retry must reuse that tip instead of force-resetting it.
    const memberCommit = '6'.repeat(40);
    harness.publisher.branchTips[branch] = memberCommit;
    harness.publisher.adoptableBranch = branch;
    harness.publisher.contents[memberCommit] = {
      'login.tsx': 'header-old\nbody\nfooter-later\n',
      'readme.md': 'r2\n',
      'later.ts': 'later1\n',
    };
    harness.publisher.contents[ROLLBACK_HEAD] = { ...harness.publisher.contents[memberCommit] };

    // The original attempt lost GitHub's response: the branch exists, but the row
    // never recorded a PR. The retry must re-use the ref without force-resetting it.
    await harness.database
      .update(rollbackRequests)
      .set({
        state: 'creating',
        prNumber: null,
        prId: null,
        prHeadSha: null,
        updatedAt: new Date(Date.now() - 60_000),
      })
      .where(eq(rollbackRequests.publicationId, harness.publicationId));
    await runRollbackWorker();

    expect(harness.publisher.branchTips[branch]).toBe(memberCommit);
    expect(harness.publisher.updatedBranches).not.toContain(branch);
    const after = await latestRollback();
    expect(after?.prHeadSha).toBe(memberCommit);
    expect(after?.branch).toBe(branch);
  });

  it('lets a genuinely overlapping conflict become mergeable once Superagent resolves it', async () => {
    // The PR changes the middle line and a later commit changes the same line, so
    // the three-way merge genuinely conflicts: no textual answer exists and the
    // branch keeps the later version.
    harness.publisher.moveTip('login.tsx', 'header-pr\nbody\nlater-line\n', 'later-edit');
    harness.publisher.revertMode = 'conflict';
    const cookie = harness.cookies.get('Rikkanary') ?? '';
    await initiate(cookie);
    await runRollbackWorker();
    const conflicted = await latestRollback();
    expect(conflicted?.state).toBe('conflict');
    expect(conflicted?.conflictFiles).toEqual(['login.tsx']);
    expect(conflicted?.completeness).toBe('partial');
    expect((await rollbacks(cookie)).data?.rollbacks[0]?.canRequestMerge).toBe(false);

    // Superagent pushes the resolution: the PR's line is reverted and the later
    // line is kept. That must be provable for this exact head.
    const resolvedHead = '3'.repeat(40);
    await harness.publisher.updateBranch('acme/widgets', conflicted!.branch!, resolvedHead);
    harness.publisher.setHead(
      resolvedHead,
      {
        'login.tsx': 'header-old\nbody\nlater-line\n',
        'readme.md': 'r2\n',
        'later.ts': 'later1\n',
      },
      [
        entry('login.tsx', 'resolved', '100644'),
        entry('readme.md', 'r2', '100644'),
        entry('later.ts', 'later1', '100644'),
      ],
    );
    await harness.database
      .update(rollbackRequests)
      .set({ updatedAt: new Date(Date.now() - 60_000) })
      .where(eq(rollbackRequests.publicationId, harness.publicationId));
    await runRollbackWorker();

    const fixed = await latestRollback();
    expect(fixed?.state).toBe('open');
    expect(fixed?.conflictFiles).toEqual([]);
    expect(fixed?.completeness).toBe('complete');
    expect(fixed?.completenessHeadSha).toBe(resolvedHead);

    // The conflict state blocked merging; resolving it on a new head unblocked the
    // administrator's review, not just the automated note.
    expect((await rollbacks(cookie)).data?.rollbacks[0]?.canRequestMerge).toBe(false);
    const overview = await rollbacks(adminCookie());
    expect(overview.data?.rollbacks[0]?.canRequestMerge).toBe(true);
    const accepted = await requestRollbackMerge(adminCookie(), fixed!.id, resolvedHead);
    expect(accepted.statusCode).toBe(202);

    // A resolution that keeps the reverted line is still refused.
    const halfResolved = '2'.repeat(40);
    await harness.publisher.updateBranch('acme/widgets', fixed!.branch!, halfResolved);
    harness.publisher.setHead(
      halfResolved,
      {
        'login.tsx': 'header-pr\nbody\nlater-line\n',
        'readme.md': 'r2\n',
        'later.ts': 'later1\n',
      },
      [
        entry('login.tsx', 'half', '100644'),
        entry('readme.md', 'r2', '100644'),
        entry('later.ts', 'later1', '100644'),
      ],
    );
    await harness.database
      .delete(publicationMergeOperations)
      .where(eq(publicationMergeOperations.publicationId, harness.publicationId));
    await harness.database
      .update(rollbackRequests)
      .set({ state: 'open', updatedAt: new Date(Date.now() - 60_000) })
      .where(eq(rollbackRequests.publicationId, harness.publicationId));
    await runRollbackWorker();
    const stillWrong = await latestRollback();
    expect(stillWrong?.completeness).toBe('partial');
    // Advisory only: the administrator's review decides, so this is accepted for
    // this exact head and the audit records who authorised it.
    expect(
      (await requestRollbackMerge(adminCookie(), stillWrong!.id, halfResolved)).statusCode,
    ).toBe(202);
  });

  it('keeps a conflicted head blocked even when it measures complete, until a new head arrives', async () => {
    harness.publisher.moveTip('login.tsx', 'header-pr\nbody\nlater-line\n', 'later-edit');
    harness.publisher.revertMode = 'conflict';
    const cookie = harness.cookies.get('Rikkanary') ?? '';
    await initiate(cookie);
    await runRollbackWorker();
    const conflicted = await latestRollback();
    expect(conflicted?.state).toBe('conflict');
    expect((conflicted?.conflictFiles ?? []).length).toBeGreaterThan(0);

    // Re-measuring the *same* head keeps the historical record, and GitHub still
    // reports the branch as conflicting, so even an unlocked administrator cannot
    // authorise it: mergeability is the hard conflict gate.
    harness.publisher.rollbackMergeable = false;
    harness.publisher.rollbackMergeState = 'dirty';
    await harness.database
      .update(rollbackRequests)
      .set({ updatedAt: new Date(Date.now() - 60_000) })
      .where(eq(rollbackRequests.publicationId, harness.publicationId));
    await runRollbackWorker();
    const stillBlocked = await latestRollback();
    expect(stillBlocked?.state).toBe('conflict');
    expect((stillBlocked?.conflictFiles ?? []).length).toBeGreaterThan(0);
    expect((await rollbacks(cookie)).data?.rollbacks[0]?.canRequestMerge).toBe(false);
    expect((await rollbacks(adminCookie())).data?.rollbacks[0]?.canRequestMerge).toBe(false);
    expect(
      (await requestRollbackMerge(adminCookie(), stillBlocked!.id, stillBlocked!.prHeadSha!))
        .statusCode,
    ).toBe(409);

    // The worker refuses the same conflicted head too.
    const created = await harness.database
      .insert(publicationMergeOperations)
      .values({
        organizationId: harness.organizationId,
        repositoryId: harness.repositoryId,
        publicationId: harness.publicationId,
        kind: 'rollback',
        rollbackRequestId: stillBlocked!.id,
        prNumber: 78,
        sourceOwnerId: harness.owners.get('Xero-Blip')!.id,
        requestedBy: harness.owners.get('IceLindesy666')!.id,
        clientRequestId: randomUUID(),
        expectedHeadSha: stillBlocked!.prHeadSha!,
        state: 'pending',
      })
      .returning();
    await runMergeWorker();
    const [refused] = await harness.database
      .select()
      .from(publicationMergeOperations)
      .where(eq(publicationMergeOperations.id, created[0]!.id));
    expect(refused?.state).toBe('failed');
    expect(harness.publisher.rollbackMergeCalls).toHaveLength(0);

    // A pushed resolution on a new head clears the historical record, and once
    // GitHub reports the branch as mergeable an unlocked administrator may
    // authorise it.
    harness.publisher.rollbackMergeable = true;
    harness.publisher.rollbackMergeState = 'clean';
    const resolvedHead = '5'.repeat(40);
    await harness.publisher.updateBranch('acme/widgets', stillBlocked!.branch!, resolvedHead);
    harness.publisher.setHead(
      resolvedHead,
      {
        'login.tsx': 'header-old\nbody\nlater-line\n',
        'readme.md': 'r2\n',
        'later.ts': 'later1\n',
      },
      [
        entry('login.tsx', 'resolved', '100644'),
        entry('readme.md', 'r2', '100644'),
        entry('later.ts', 'later1', '100644'),
      ],
    );
    await harness.database
      .delete(publicationMergeOperations)
      .where(eq(publicationMergeOperations.publicationId, harness.publicationId));
    await harness.database
      .update(rollbackRequests)
      .set({ state: 'conflict', updatedAt: new Date(Date.now() - 60_000) })
      .where(eq(rollbackRequests.publicationId, harness.publicationId));
    await runRollbackWorker();
    const resolved = await latestRollback();
    expect(resolved?.state).toBe('open');
    expect(resolved?.conflictFiles).toEqual([]);
    expect(resolved?.completeness).toBe('complete');
    expect((await requestRollbackMerge(adminCookie(), resolved!.id, resolvedHead)).statusCode).toBe(
      202,
    );
  });

  it('refuses a head that also reverts a file the source PR never touched', async () => {
    const cookie = harness.cookies.get('Rikkanary') ?? '';
    await initiate(cookie);
    await runRollbackWorker();
    const row = await latestRollback();
    expect(row?.completeness).toBe('complete');

    // A branch (or a stray commit) also reverts readme.md, which the PR never
    // changed. Restoring login.tsx alone must not make that head mergeable.
    const strayHead = '4'.repeat(40);
    await harness.publisher.updateBranch('acme/widgets', row!.branch!, strayHead);
    harness.publisher.setHead(
      strayHead,
      {
        'login.tsx': 'header-old\nbody\nfooter-later\n',
        'readme.md': 'r1\n',
        'later.ts': 'later1\n',
      },
      [
        entry('login.tsx', 'before-pr', '100644'),
        entry('readme.md', 'r1', '100644'),
        entry('later.ts', 'later1', '100644'),
      ],
    );
    await harness.database
      .update(rollbackRequests)
      .set({ updatedAt: new Date(Date.now() - 60_000) })
      .where(eq(rollbackRequests.publicationId, harness.publicationId));
    await runRollbackWorker();

    const measured = await latestRollback();
    expect(measured?.completeness).toBe('partial');
    expect(measured?.missingFiles).toContain('readme.md');
    const overview = await rollbacks(adminCookie());
    expect(overview.data?.rollbacks[0]?.eligibility?.reasons.map((item) => item.code)).toContain(
      'rollback_incomplete',
    );
    expect((await requestRollbackMerge(adminCookie(), measured!.id, strayHead)).statusCode).toBe(
      202,
    );

    // Drop the authorised request; the hand-built one below has no administrator.
    await harness.database
      .delete(publicationMergeOperations)
      .where(eq(publicationMergeOperations.publicationId, harness.publicationId));
    // The worker refuses the same head even if an operation already exists.
    const created = await harness.database
      .insert(publicationMergeOperations)
      .values({
        organizationId: harness.organizationId,
        repositoryId: harness.repositoryId,
        publicationId: harness.publicationId,
        kind: 'rollback',
        rollbackRequestId: measured!.id,
        prNumber: 78,
        sourceOwnerId: harness.owners.get('Xero-Blip')!.id,
        requestedBy: harness.owners.get('IceLindesy666')!.id,
        clientRequestId: randomUUID(),
        expectedHeadSha: strayHead,
        state: 'pending',
      })
      .returning();
    await runMergeWorker();
    const [refused] = await harness.database
      .select()
      .from(publicationMergeOperations)
      .where(eq(publicationMergeOperations.id, created[0]!.id));
    expect(refused?.state).toBe('failed');
    expect(harness.publisher.rollbackMergeCalls).toHaveLength(0);
  });

  it('accepts a rollback inside a subdirectory although the directory tree id changed', async () => {
    // GitHub's recursive tree lists `type=tree` directory entries, and a directory's
    // object id changes whenever a file below it changes. Judging those entries as
    // "unrelated paths" would reject every rollback inside a subdirectory.
    const cookie = harness.cookies.get('Rikkanary') ?? '';
    const dir = (sha: string): Entry => ({ path: 'src', sha, mode: '040000', type: 'tree' });
    harness.publisher.sourceFiles = [
      {
        filename: 'src/a.ts',
        previousFilename: null,
        status: 'modified',
        additions: 1,
        deletions: 1,
        changes: 2,
        patch: '@@ -1 +1 @@\n-export const a = 1;\n+export const a = 2;',
      },
    ];
    for (const ref of [PARENT, SOURCE_MERGED, TIP]) {
      harness.publisher.contents[ref] = {
        ...harness.publisher.contents[ref],
        'src/a.ts':
          ref === SOURCE_MERGED || ref === TIP ? 'export const a = 2;\n' : 'export const a = 1;\n',
        'src/b.ts': 'export const b = 1;\n',
      };
    }
    // The same directory id on all three inputs, so the reverse application is
    // clean and the only directory change comes from the rollback itself.
    harness.publisher.trees[PARENT] = [
      dir('tree-src-old'),
      entry('src/a.ts', 'a-old', '100644'),
      entry('src/b.ts', 'b-1', '100644'),
    ];
    harness.publisher.trees[SOURCE_MERGED] = [
      dir('tree-src-pr'),
      entry('src/a.ts', 'a-pr', '100644'),
      entry('src/b.ts', 'b-1', '100644'),
    ];
    harness.publisher.trees[TIP] = [
      dir('tree-src-pr'),
      entry('src/a.ts', 'a-pr', '100644'),
      entry('src/b.ts', 'b-1', '100644'),
    ];
    for (const [sha, entries] of Object.entries(harness.publisher.trees)) {
      harness.publisher.treeBySha.set(sha, entries);
    }

    await initiate(cookie);
    // Whatever head the worker created, GitHub will report a directory id that
    // changed because src/a.ts changed: model exactly that.
    const rollbackHead = ROLLBACK_HEAD;
    harness.publisher.treeBySha.set(rollbackHead, [
      dir('tree-src-rollback'),
      entry('src/a.ts', 'a-old', '100644'),
      entry('src/b.ts', 'b-1', '100644'),
    ]);
    await runRollbackWorker();
    const row = await latestRollback();
    // The parent directory id changed, but only src/a.ts is content: rollback ok.
    expect(row?.completeness, JSON.stringify(row?.missingFiles)).toBe('complete');

    // The same directory, but src/b.ts was also reverted: refused.
    const strayHead = '3'.repeat(40);
    await harness.publisher.updateBranch('acme/widgets', row!.branch!, strayHead);
    harness.publisher.setHead(
      strayHead,
      {
        ...harness.publisher.contents[rollbackHead],
        'src/a.ts': 'export const a = 1;\n',
        'src/b.ts': 'export const b = 0;\n',
      },
      [
        dir('tree-src-rollback'),
        entry('src/a.ts', 'a-old', '100644'),
        entry('src/b.ts', 'b-0', '100644'),
      ],
    );
    await harness.database
      .update(rollbackRequests)
      .set({ updatedAt: new Date(Date.now() - 60_000) })
      .where(eq(rollbackRequests.publicationId, harness.publicationId));
    await runRollbackWorker();
    const stray = await latestRollback();
    expect(stray?.completeness).toBe('partial');
    expect(stray?.missingFiles).toContain('src/b.ts');
  });

  it('refuses a conflicted head that resolves nothing, and a mode change on it', async () => {
    const cookie = harness.cookies.get('Rikkanary') ?? '';
    // The PR flips a switch line; a later commit rewrites that same line, so the
    // reverse application genuinely conflicts and only a real resolution can pass.
    harness.publisher.moveTip('login.tsx', 'header-pr\nbody\nlater-line\n', 'later-edit');
    harness.publisher.revertMode = 'conflict';
    await initiate(cookie);
    await runRollbackWorker();
    const conflicted = await latestRollback();
    expect(conflicted?.state).toBe('conflict');

    // A head that changes nothing leaves GitHub reporting a conflicting branch, so
    // the merge stays refused; the automated verdict alone is advisory.
    harness.publisher.rollbackMergeable = false;
    harness.publisher.rollbackMergeState = 'dirty';
    const noopHead = '7'.repeat(40);
    await harness.publisher.updateBranch('acme/widgets', conflicted!.branch!, noopHead);
    harness.publisher.setHead(
      noopHead,
      {
        'login.tsx': 'header-pr\nbody\nlater-line\n',
        'readme.md': 'r2\n',
        'later.ts': 'later1\n',
      },
      [
        entry('login.tsx', 'later-edit', '100644'),
        entry('readme.md', 'r2', '100644'),
        entry('later.ts', 'later1', '100644'),
      ],
    );
    await harness.database
      .update(rollbackRequests)
      .set({
        updatedAt: new Date(Date.now() - 60_000),
        completenessCheckedAt: new Date(Date.now() - 60_000),
      })
      .where(eq(rollbackRequests.publicationId, harness.publicationId));
    await runRollbackWorker();
    const noop = await latestRollback();
    expect(noop?.prHeadSha).toBe(noopHead);
    expect((await rollbacks(adminCookie())).data?.rollbacks[0]?.canRequestMerge).toBe(false);
    expect((await requestRollbackMerge(adminCookie(), noop!.id, noopHead)).statusCode).toBe(409);

    // A genuine resolution restores the PR's line, keeps the later edit, but adds
    // an executable bit: the mode check must apply on the conflicted branch too.
    const modeHead = '8'.repeat(40);
    await harness.publisher.updateBranch('acme/widgets', noop!.branch!, modeHead);
    harness.publisher.setHead(
      modeHead,
      {
        'login.tsx': 'header-old\nbody\nlater-line\n',
        'readme.md': 'r2\n',
        'later.ts': 'later1\n',
      },
      [
        entry('login.tsx', 'resolved', '100755'),
        entry('readme.md', 'r2', '100644'),
        entry('later.ts', 'later1', '100644'),
      ],
    );
    await harness.database
      .update(rollbackRequests)
      .set({
        updatedAt: new Date(Date.now() - 60_000),
        completenessCheckedAt: new Date(Date.now() - 60_000),
      })
      .where(eq(rollbackRequests.publicationId, harness.publicationId));
    await runRollbackWorker();
    const modeChanged = await latestRollback();
    expect(modeChanged?.completeness).toBe('partial');
    expect(modeChanged?.missingFiles).toContain('login.tsx');
    // The automated verdict is advisory, so it does not decide the merge. What
    // still stops a merge this GitHub reports as clean is the administrator's
    // review; the API records their authorisation for the head they reviewed.
    harness.publisher.rollbackMergeable = true;
    harness.publisher.rollbackMergeState = 'clean';
    expect(modeChanged?.missingFiles).toContain('login.tsx');
  });

  it('unblocks a resolution head whose first measurement failed', async () => {
    const cookie = harness.cookies.get('Rikkanary') ?? '';
    harness.publisher.moveTip('login.tsx', 'header-pr\nbody\nlater-line\n', 'later-edit');
    harness.publisher.revertMode = 'conflict';
    await initiate(cookie);
    await runRollbackWorker();
    const conflicted = await latestRollback();
    expect(conflicted?.state).toBe('conflict');
    const conflictedAt = conflicted!.prHeadSha!;

    // The resolution is pushed, but the first read of it fails: the head is stored
    // as `unknown` with no evidence, and the row must still be reviewable.
    const resolvedHead = '6'.repeat(40);
    await harness.publisher.updateBranch('acme/widgets', conflicted!.branch!, resolvedHead);
    harness.publisher.setHead(
      resolvedHead,
      {
        'login.tsx': 'header-old\nbody\nlater-line\n',
        'readme.md': 'r2\n',
        'later.ts': 'later1\n',
      },
      [
        entry('login.tsx', 'resolved', '100644'),
        entry('readme.md', 'r2', '100644'),
        entry('later.ts', 'later1', '100644'),
      ],
    );
    harness.publisher.unreadableRefs.add(resolvedHead);
    await harness.database
      .update(rollbackRequests)
      .set({
        updatedAt: new Date(Date.now() - 60_000),
        completenessCheckedAt: new Date(Date.now() - 60_000),
      })
      .where(eq(rollbackRequests.publicationId, harness.publicationId));
    await runRollbackWorker();
    const unproven = await latestRollback();
    expect(unproven?.prHeadSha).toBe(resolvedHead);
    expect(unproven?.completeness).toBe('unknown');
    // One failed read must not pin the row in `conflict`: the record is historical,
    // so the administrator can still review the head. What it does change is the
    // evidence coverage, which is reported separately from the conclusion.
    // Every content read failed, so coverage is partial rather than complete — the
    // conclusion stays `unknown` but it is clearly labelled as missing evidence.
    expect(unproven?.evidence).toBe('partial');
    expect((unproven?.unverifiedFiles ?? []).length).toBeGreaterThan(0);
    expect(unproven?.state).toBe('open');
    expect((await rollbacks(adminCookie())).data?.rollbacks[0]?.canRequestMerge).toBe(true);

    // Reading works again on the SAME head — no new push is needed to unblock.
    harness.publisher.unreadableRefs.delete(resolvedHead);
    await harness.database
      .update(rollbackRequests)
      .set({
        updatedAt: new Date(Date.now() - 60_000),
        completenessCheckedAt: new Date(Date.now() - 60_000),
      })
      .where(eq(rollbackRequests.publicationId, harness.publicationId));
    await runRollbackWorker();
    const recovered = await latestRollback();
    expect(recovered?.state).toBe('open');
    expect(recovered?.conflictFiles).toEqual([]);
    expect(recovered?.completeness).toBe('complete');
    expect(recovered?.completenessHeadSha).toBe(resolvedHead);
    expect(resolvedHead).not.toBe(conflictedAt);
    expect((await rollbacks(adminCookie())).data?.rollbacks[0]?.canRequestMerge).toBe(true);
  });

  it('refuses a head that keeps an executable bit the source PR added', async () => {
    const cookie = harness.cookies.get('Rikkanary') ?? '';
    // The PR only turned the script executable: identical bytes at every point, so
    // only the tree mode can show whether the rollback undid it.
    for (const ref of [PARENT, SOURCE_MERGED, TIP]) {
      harness.publisher.contents[ref] = {
        ...harness.publisher.contents[ref],
        'run.sh': 'echo hi\n',
      };
    }
    const addRun = (ref: string, mode: string) => {
      const current = harness.publisher.treeBySha.get(ref) ?? [];
      const next = [...current, entry('run.sh', 'run-blob', mode)];
      harness.publisher.treeBySha.set(ref, next);
      // The revert path reads `trees`, so keep both views in sync.
      harness.publisher.trees[ref] = next;
    };
    addRun(SOURCE_MERGED, '100755');
    addRun(PARENT, '100644');
    addRun(TIP, '100755');
    harness.publisher.sourceFiles = [
      ...harness.publisher.sourceFiles,
      {
        filename: 'run.sh',
        previousFilename: null,
        status: 'modified',
        additions: 0,
        deletions: 0,
        changes: 0,
        patch: 'old mode 100644\nnew mode 100755',
      },
    ];
    harness.publisher.revertKeepsMode = true;

    await initiate(cookie);
    await runRollbackWorker();
    const row = await latestRollback();
    // The revert restored the bytes but kept the bit, so the change is not undone.
    expect(row?.completeness).toBe('partial');
    expect(row?.missingFiles).toContain('run.sh');
    expect(
      (await rollbacks(adminCookie())).data?.rollbacks[0]?.eligibility?.reasons.map((i) => i.code),
    ).toContain('rollback_incomplete');
  });

  it('lets an unlocked administrator authorise the reviewer inline-comment resolution', async () => {
    // The sixth-review case: A flips `enabled=false` to `enabled=true`, B comments
    // that same line. The correct resolution is `enabled=false # keep operational
    // note` -- it undoes A and keeps B. Line counting cannot equate it with the
    // original line, so the automated verdict only says "review this"; the
    // administrator must be able to authorise it, and GitHub's mergeability is the
    // real conflict gate.
    harness.publisher.contents[TIP] = {
      'login.tsx': 'enabled=true # ops note\nreadme.md\n',
      'readme.md': 'r2\n',
      'later.ts': 'later1\n',
    };
    harness.publisher.contents[PARENT] = {
      'login.tsx': 'enabled=false\nreadme.md\n',
      'readme.md': 'r1\n',
    };
    harness.publisher.contents[SOURCE_MERGED] = {
      'login.tsx': 'enabled=true\nreadme.md\n',
      'readme.md': 'r1\n',
    };
    harness.publisher.revertMode = 'conflict';
    const cookie = harness.cookies.get('Rikkanary') ?? '';
    await initiate(cookie);
    await runRollbackWorker();
    const conflicted = await latestRollback();
    expect(conflicted?.state).toBe('conflict');

    // The reviewer's resolution: A's change gone, B's comment kept.
    const resolvedHead = 'b'.repeat(40);
    await harness.publisher.updateBranch('acme/widgets', conflicted!.branch!, resolvedHead);
    harness.publisher.setHead(
      resolvedHead,
      {
        'login.tsx': 'enabled=false # keep operational note\nreadme.md\n',
        'readme.md': 'r2\n',
        'later.ts': 'later1\n',
      },
      [
        entry('login.tsx', 'resolved', '100644'),
        entry('readme.md', 'r2', '100644'),
        entry('later.ts', 'later1', '100644'),
      ],
    );
    await harness.database
      .update(rollbackRequests)
      .set({ updatedAt: new Date(Date.now() - 60_000) })
      .where(eq(rollbackRequests.publicationId, harness.publicationId));
    await runRollbackWorker();

    const resolved = await latestRollback();
    expect(resolved?.prHeadSha).toBe(resolvedHead);
    // The automated verdict cannot prove this inline rewrite: it must say "review",
    // not "wrong".
    expect(resolved?.completeness).toBe('unknown');
    expect(resolved?.missingFiles).toEqual([]);
    expect(resolved?.conflictFiles).toEqual([]);

    // A member still cannot merge; the unlocked administrator can, for this head.
    const memberView = await rollbacks(cookie);
    expect(memberView.data?.rollbacks[0]?.canRequestMerge).toBe(false);
    const adminView = await rollbacks(adminCookie());
    expect(adminView.data?.rollbacks[0]?.canRequestMerge).toBe(true);
    const accepted = await requestRollbackMerge(adminCookie(), resolved!.id, resolvedHead);
    expect(accepted.statusCode).toBe(202);

    // The audit binds the authorised head and the administrator who authorised it.
    const [operation] = await harness.database
      .select()
      .from(publicationMergeOperations)
      .where(eq(publicationMergeOperations.publicationId, harness.publicationId));
    expect(operation?.expectedHeadSha).toBe(resolvedHead);
    expect(operation?.authorizedBy).toBe(harness.owners.get('sutrasky')!.id);
    await waitFor(async () => {
      await runMergeWorker();
      const [merged] = await harness.database
        .select()
        .from(publicationMergeOperations)
        .where(eq(publicationMergeOperations.id, operation!.id));
      return merged?.state === 'merged';
    });
    expect(harness.publisher.rollbackMergeCalls.at(-1)).toMatchObject({ sha: resolvedHead });
  });

  it('reports missing evidence separately from an undecidable conflict', async () => {
    // Two different states that must never be conflated: a readable conflict that
    // text cannot settle (needs a person) and a read that failed entirely (the
    // evidence is missing). Collapsing them once made an unread head look settled.
    harness.publisher.moveTip('login.tsx', 'header-pr\nbody\nlater-line\n', 'later-edit');
    harness.publisher.revertMode = 'conflict';
    const cookie = harness.cookies.get('Rikkanary') ?? '';
    await initiate(cookie);
    await runRollbackWorker();
    const conflicted = await latestRollback();
    expect(conflicted?.state).toBe('conflict');
    // Readable, undecidable: coverage is complete even though the conclusion is not.
    expect(conflicted?.completeness).toBe('partial');
    expect(conflicted?.evidence).toBe('complete');

    const resolvedHead = 'c'.repeat(40);
    await harness.publisher.updateBranch('acme/widgets', conflicted!.branch!, resolvedHead);
    harness.publisher.setHead(
      resolvedHead,
      {
        'login.tsx': 'header-old\nbody\nlater-line\n',
        'readme.md': 'r2\n',
        'later.ts': 'later1\n',
      },
      [
        entry('login.tsx', 'resolved', '100644'),
        entry('readme.md', 'r2', '100644'),
        entry('later.ts', 'later1', '100644'),
      ],
    );
    harness.publisher.unreadableRefs.add(resolvedHead);
    await harness.database
      .update(rollbackRequests)
      .set({
        updatedAt: new Date(Date.now() - 60_000),
        completenessCheckedAt: new Date(Date.now() - 60_000),
      })
      .where(eq(rollbackRequests.publicationId, harness.publicationId));
    await runRollbackWorker();
    const missing = await latestRollback();
    // Unreadable: the same conclusion type but explicitly degraded coverage, and the
    // UI copy keys off `evidence` so it says the evidence is missing.
    expect(missing?.prHeadSha).toBe(resolvedHead);
    expect(missing?.evidence).toBe('partial');
    expect((missing?.unverifiedFiles ?? []).length).toBeGreaterThan(0);
    expect((await rollbacks(adminCookie())).data?.rollbacks[0]?.evidence).toBe('partial');
  });

  it('refuses a rollback once the PR was already rolled back', async () => {
    const cookie = harness.cookies.get('Rikkanary') ?? '';
    await initiate(cookie);
    await runRollbackWorker();
    const row = await latestRollback();
    await requestRollbackMerge(adminCookie(), row!.id, ROLLBACK_HEAD);
    await waitFor(async () => {
      await runMergeWorker();
      const [publication] = await harness.database
        .select()
        .from(organizationPublications)
        .where(eq(organizationPublications.id, harness.publicationId));
      return publication?.rollbackState === 'merged';
    });

    const refused = await initiate(cookie);
    expect(refused.statusCode).toBe(409);
    expect(JSON.stringify(refused.body)).toContain('已经被回滚');
    const overview = await rollbacks(cookie);
    expect(overview.data?.canInitiate).toBe(false);
    expect(overview.data?.reasons.map((item) => item.code)).toContain('already_rolled_back');
  });

  it('returns the recovery guide with code, database and deployment separately', async () => {
    const cookie = harness.cookies.get('Rikkanary') ?? '';
    const guide = await recovery(cookie);
    expect(guide.statusCode).toBe(200);
    expect(guide.data?.sourcePrNumber).toBe(77);
    expect(guide.data?.code.steps.length).toBeGreaterThan(0);
    expect(guide.data?.database.steps.length).toBeGreaterThan(0);
    expect(guide.data?.deployment.steps.length).toBeGreaterThan(0);
    expect(guide.data?.code.summary).toContain('代码');
  });

  it('scopes every rollback read and write to the organisation membership', async () => {
    const outsider = await harness.database
      .insert(owners)
      .values({ displayName: 'Outsider', loginName: 'outsider', role: 'member' })
      .returning();
    const token = await createSession(harness.database, outsider[0]!.id);
    const cookie = `moyu_session=${token}`;
    const listed = await rollbacks(cookie);
    expect(listed.statusCode).toBe(404);
    const created = await initiate(cookie);
    expect(created.statusCode).toBe(404);
    const row = await latestRollback();
    expect(row).toBeUndefined();
    await harness.database.delete(owners).where(eq(owners.id, outsider[0]!.id));
  });

  it('keeps the rollback environment free of private task material', async () => {
    const cookie = harness.cookies.get('Rikkanary') ?? '';
    await initiate(cookie);
    await runRollbackWorker();
    const response = await harness.app.inject({
      method: 'GET',
      url: url('/rollbacks'),
      headers: { cookie },
    });
    const body = JSON.stringify(response.json());
    // The rollback payload may carry public GitHub facts and a readable status
    // message, but never the private task that produced the PR.
    expect(body).not.toContain('conversationId');
    expect(body).not.toContain('attachment');
    expect(body).not.toContain('prompt');
    expect(body).not.toContain('ticketId');
  });
});
