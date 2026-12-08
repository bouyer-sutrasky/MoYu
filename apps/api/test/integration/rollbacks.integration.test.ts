import { randomUUID } from 'node:crypto';

import { eq } from 'drizzle-orm';
import type { FastifyBaseLogger } from 'fastify';
import { Client } from 'pg';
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
  /** How often an enqueue was attempted; a refused precondition must leave it 0. */
  enqueueCalls = 0;
  /** Makes the read of the merged commit fail, to exercise the unknown verdict. */
  failMergedTreeRead = false;
  /** How many times the merged commit itself was read to judge its tree. */
  mergedTreeReads = 0;
  /** When set, the queue reports a merge of this head (not the authorised one). */
  queueMergedHead: string | null = null;
  queueMergedSha: string | null = ROLLBACK_MERGED;
  /** Makes the rollback PR detail unreadable, as GitHub intermittently is. */
  failRollbackDetail = false;
  /** Enables the merge queue so the enqueue path is exercised. */
  queueEnabled = false;
  /** Forces the queue snapshot state while REST keeps its own view (lagging open). */
  queueStateOverride: 'open' | 'merged' | null = null;
  /** Simulates a lost enqueue response: the request may still have enqueued. */
  loseEnqueueResponse = false;
  /**
   * The queue only reports `queueMergedHead` after an enqueue was attempted, so
   * the first read still sees the open PR and the lost-response re-read is what
   * observes the other head's merge.
   */
  queueMergedAfterEnqueue = false;
  /** REST lags behind the queue: the detail still reports the PR as open. */
  detailStaleOpen = false;
  /** REST disagrees with the queue on which commit landed (same head). */
  detailMergeSha: string | null = null;
  /** REST reports a different head than the one the queue merged. */
  detailHeadOverride: string | null = null;
  /** Fails detail reads only once an enqueue attempt happened (lost response). */
  failRollbackDetailAfterEnqueue = false;
  enqueueAttempted = false;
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
  /** When true, listing the rollback PR's files fails (the diff cannot be shown). */
  failFileList = false;
  /** When true, the second head read of one review reports a different commit. */
  headMovesOnSecondRead = false;
  /** The tree a real merge lands; the restore target's tree by default. */
  mergedTreeSha = `tree:${PARENT}`;
  /** Simulates a squash keeping newer base commits: the merge lands another tree. */
  mergedTreeOverride: string | null = null;
  /** Commit -> tree id, so the tree checks see what a real merge would produce. */
  commitTrees = new Map<string, string>();
  /** Ref the adoption lookup was called with, to assert it is this request's ref. */
  adoptionLookups: string[] = [];
  /** Commit -> parents, so retries can recognise the commit they built. */
  commitParents = new Map<string, string[]>();
  /** Simulates a ref created by a previous attempt whose response was lost. */
  branchExistsOnCreate = false;
  /** Simulates the lost response of createPullRequest. */
  losePullRequestResponse = false;
  /** The head of the PR whose creation response was lost. */
  createdPullRequestHead: string | null = null;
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
  /** Restart the even/odd counter that simulates a head moving mid-review. */
  resetDetailReads(): void {
    this.detailReads = 0;
  }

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
    this.enqueueCalls = 0;
    this.failMergedTreeRead = false;
    this.mergedTreeReads = 0;
    this.queueMergedHead = null;
    this.queueMergedSha = ROLLBACK_MERGED;
    this.failRollbackDetail = false;
    this.queueEnabled = false;
    this.queueStateOverride = null;
    this.loseEnqueueResponse = false;
    this.queueMergedAfterEnqueue = false;
    this.detailStaleOpen = false;
    this.detailMergeSha = null;
    this.detailHeadOverride = null;
    this.failRollbackDetailAfterEnqueue = false;
    this.enqueueAttempted = false;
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
    this.failFileList = false;
    this.headMovesOnSecondRead = false;
    this.mergedTreeSha = `tree:${PARENT}`;
    this.mergedTreeOverride = null;
    this.commitTrees = new Map([
      [SOURCE_MERGED, `tree:${SOURCE_MERGED}`],
      [TIP, `tree:${TIP}`],
      [PARENT, `tree:${PARENT}`],
    ]);
    this.adoptionLookups = [];
    this.branchExistsOnCreate = false;
    this.losePullRequestResponse = false;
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
    if (this.detailStaleOpen && number === 78) {
      // The queue is ahead of REST: the PR still looks open with no merge commit.
      return { ...this.rollbackDetail(), state: 'open', mergeCommitSha: null, mergedAt: null };
    }
    if (number === 78 && (this.detailMergeSha || this.detailHeadOverride)) {
      return {
        ...this.rollbackDetail(),
        headSha: this.detailHeadOverride ?? this.rollbackHead,
        mergeCommitSha: this.detailMergeSha ?? this.rollbackDetail().mergeCommitSha,
      };
    }
    if (
      this.failRollbackDetail ||
      (this.failRollbackDetailAfterEnqueue && number === 78 && this.enqueueAttempted)
    ) {
      throw new GitHubPublishError('detail unavailable', { status: 502, retryable: true });
    }
    const detail = this.rollbackDetail();
    if (this.headMovesOnSecondRead && this.detailReads >= 2) {
      // A commit landed between the reads of one review: every later read reports
      // the new head, so the diff cannot be pinned to the one being authorised.
      return { ...detail, headSha: '7'.repeat(40) };
    }
    return detail;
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
    if (this.failFileList) {
      throw new GitHubPublishError('file list failed', { status: 500, retryable: true });
    }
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
    const queueMergedHead =
      this.queueMergedAfterEnqueue && !this.enqueueAttempted ? null : this.queueMergedHead;
    if (queueMergedHead) {
      // The queue reports a merge of a different head; the PR detail may be
      // unreadable at the same time, which is the path under test.
      return {
        pullRequestId: 'PR_node_78',
        headSha: queueMergedHead,
        isInMergeQueue: false,
        isMergeQueueEnabled: this.queueEnabled,
        mergeMethod: 'SQUASH',
        entry: null,
        state: 'merged',
        baseBranch: 'main',
        mergeStateStatus: 'clean',
        mergedAt: '2026-12-06T09:00:00.000Z',
        mergeCommitSha: this.queueMergedSha,
      };
    }
    return {
      pullRequestId: 'PR_node_78',
      headSha: this.rollbackHead,
      isInMergeQueue: false,
      isMergeQueueEnabled: this.queueEnabled,
      mergeMethod: 'SQUASH',
      entry: null as GitHubMergeQueueEntry | null,
      state: this.queueStateOverride ?? this.rollbackState,
      baseBranch: 'main',
      mergeStateStatus: this.rollbackMergeState,
      mergedAt: this.rollbackState === 'merged' ? '2026-12-06T09:00:00.000Z' : null,
      mergeCommitSha: this.rollbackState === 'merged' ? ROLLBACK_MERGED : null,
    };
  }

  async enqueuePullRequest(): Promise<GitHubEnqueueResult> {
    this.enqueueCalls = (this.enqueueCalls ?? 0) + 1;
    this.enqueueAttempted = true;
    if (this.loseEnqueueResponse) {
      // The PR may well have been enqueued; only the response was lost.
      throw new GitHubPublishError('enqueue response lost', { status: 502, retryable: true });
    }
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
    if (sha === ROLLBACK_MERGED) this.mergedTreeReads += 1;
    if (sha === ROLLBACK_MERGED && this.failMergedTreeRead) {
      throw new GitHubPublishError('merged commit read failed', { status: 502, retryable: true });
    }
    if (sha !== ROLLBACK_MERGED) {
      const tree = this.treeBySha.get(sha);
      if (!tree) {
        throw new GitHubPublishError('unknown commit', { status: 404, retryable: false });
      }
    }
    const parents =
      sha === SOURCE_MERGED
        ? [PARENT]
        : sha === TIP
          ? ['9'.repeat(40)]
          : (this.commitParents.get(sha) ?? []);
    const treeSha =
      sha === ROLLBACK_MERGED
        ? (this.mergedTreeOverride ?? this.mergedTreeSha)
        : (this.commitTrees.get(sha) ?? this.commitTrees.get(`tree:${sha}`) ?? `tree:${sha}`);
    return {
      sha,
      treeSha,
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

  async revertPullRequest(): Promise<GitHubPullRequest> {
    // The worker no longer asks GitHub for a textual revert: it commits the restore
    // target's tree and opens a PR. Anything still calling this is a bug.
    this.revertCalls.push({ number: 0, title: 'unexpected revert replacement' });
    throw new GitHubPublishError('revertPullRequest is not part of the contract', {
      status: 400,
      retryable: false,
    });
  }

  async createBranch(
    _fullName: string,
    branch: string,
    sha: string,
    options: { loseResponse?: boolean } = {},
  ): Promise<boolean> {
    this.createdBranches.push(branch);
    if (this.branchExistsOnCreate && !this.branchTips[branch]) {
      // The ref exists from the interrupted attempt, with the same content.
      this.branchTips[branch] = sha;
      return false;
    }
    if (this.branchTips[branch]) return false;
    this.branchTips[branch] = sha;
    // The ref exists on GitHub even when the response is lost, which is exactly
    // what a retry has to adopt.
    if (options.loseResponse) {
      throw new GitHubPublishError('branch response lost', { status: 502, retryable: true });
    }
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
    this.commitTrees.set(sha, input.tree);
    this.commitParents.set(sha, input.parents);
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
    if (this.losePullRequestResponse) {
      // The PR exists (findPullRequestByHead will report it); only the response was
      // lost, which is what a retry has to recover from.
      this.createdPullRequestHead = input.head;
      throw new GitHubPublishError('pull request response lost', {
        status: 502,
        retryable: true,
      });
    }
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
    this.adoptionLookups.push(head);
    // A lost PR-creation response leaves a real PR whose head is our own ref.
    if (this.createdPullRequestHead === head) {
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

/**
 * Stages the merge operation as the queue path leaves it: enqueued, waiting for the
 * next poll. The residency interval is bypassed so one worker tick can observe it.
 */
async function stageEnqueuedOperation(): Promise<void> {
  await harness.database
    .update(publicationMergeOperations)
    .set({
      state: 'enqueued',
      enqueuedAt: new Date(),
      lastCheckedAt: new Date(Date.now() - 120_000),
      leaseToken: null,
      leaseExpiresAt: null,
      updatedAt: new Date(),
    })
    .where(eq(publicationMergeOperations.publicationId, harness.publicationId));
}

/** Makes the next worker tick pick the operation up immediately. */
async function runAuditRetry(): Promise<void> {
  await harness.database
    .update(publicationMergeOperations)
    .set({ lastCheckedAt: new Date(Date.now() - 120_000), updatedAt: new Date() })
    .where(eq(publicationMergeOperations.publicationId, harness.publicationId));
  await runMergeWorker();
}

async function runMergeWorker(database = harness.database): Promise<void> {
  await processPublicationMergeOperations(
    { config: harness.config, database, publisher: harness.publisher },
    logger,
  );
}

/**
 * Wraps the database so the *second* write of the rollback-merge transaction (the
 * team-feed projection) fails once. Used to prove both writes commit together.
 */
function databaseFailingProjectionWrite(fail: { value: boolean }) {
  const database = harness.database;
  const wrapTransaction = (tx: unknown) =>
    new Proxy(tx as object, {
      get(target, property, receiver) {
        if (property === 'update') {
          return (table: unknown) => {
            if (fail.value && table === organizationPublications) {
              // Stays on for this tick: the next worker attempt would otherwise
              // succeed and hide whether the first one was atomic.
              throw new Error('projection write failed');
            }
            return (target as { update: (value: unknown) => unknown }).update(table);
          };
        }
        const value = Reflect.get(target, property, receiver);
        return typeof value === 'function'
          ? (value as (...args: unknown[]) => unknown).bind(target)
          : value;
      },
    });
  return new Proxy(database as object, {
    get(target, property, receiver) {
      if (property === 'transaction') {
        return (callback: (tx: unknown) => Promise<unknown>) =>
          (
            target as { transaction: (fn: (tx: unknown) => Promise<unknown>) => Promise<unknown> }
          ).transaction((tx) => callback(wrapTransaction(tx)));
      }
      const value = Reflect.get(target, property, receiver);
      return typeof value === 'function'
        ? (value as (...args: unknown[]) => unknown).bind(target)
        : value;
    },
  });
}

/**
 * Wraps the database so that, just before the confirmed-merge fact is written, a
 * newer worker takes the operation over: a different lease and a terminal state
 * with different evidence. A late write from the old claim must not win.
 */
function databaseRacedByNewerWorker() {
  const database = harness.database;
  let raced = false;
  const raceOnce = async () => {
    if (raced) return;
    raced = true;
    await database
      .update(publicationMergeOperations)
      .set({
        state: 'superseded',
        leaseToken: randomUUID(),
        response: { remoteMerged: true, headSha: '8'.repeat(40), mergeCommitSha: '9'.repeat(40) },
        updatedAt: new Date(),
      })
      .where(eq(publicationMergeOperations.publicationId, harness.publicationId));
  };
  // Drizzle's query builder is a thenable: defer the terminal call until the newer
  // worker's write has landed, so the old claim really runs after the takeover.
  const defer = (builder: object, race: Promise<void>): object =>
    new Proxy(builder, {
      get(target, property, receiver) {
        if (property === 'returning' || property === 'then') {
          return (...args: unknown[]) =>
            race.then(() => {
              const value = Reflect.get(target, property, receiver) as (
                ...rest: unknown[]
              ) => unknown;
              return value.apply(target, args);
            });
        }
        const value = Reflect.get(target, property, receiver);
        if (typeof value !== 'function') return value;
        return (...args: unknown[]) => {
          const next = (value as (...rest: unknown[]) => object).apply(target, args);
          return typeof next === 'object' && next !== null ? defer(next, race) : next;
        };
      },
    });
  return new Proxy(database as object, {
    get(target, property, receiver) {
      if (property === 'update') {
        return (table: unknown) => {
          const chain = (target as { update: (value: unknown) => unknown }).update(table);
          if (table !== publicationMergeOperations) return chain;
          return new Proxy(chain as object, {
            get(chainTarget, chainProperty, chainReceiver) {
              if (chainProperty === 'set') {
                return (values: { response?: unknown; state?: string }) => {
                  const isConfirmedWrite =
                    typeof values.response === 'object' &&
                    values.response !== null &&
                    (values.response as { remoteMerged?: unknown }).remoteMerged === true &&
                    values.state === 'enqueued';
                  const builder = (chainTarget as { set: (value: unknown) => object }).set(values);
                  return isConfirmedWrite ? defer(builder, raceOnce()) : builder;
                };
              }
              const value = Reflect.get(chainTarget, chainProperty, chainReceiver);
              return typeof value === 'function'
                ? (value as (...args: unknown[]) => unknown).bind(chainTarget)
                : value;
            },
          });
        };
      }
      const value = Reflect.get(target, property, receiver);
      return typeof value === 'function'
        ? (value as (...args: unknown[]) => unknown).bind(target)
        : value;
    },
  });
}

/**
 * Wraps the database so the SHA-fill write loses its claim before the update runs:
 * a newer worker takes the row over, so anything the old round would write after
 * the rejected fill must not appear.
 */
function databaseLosingClaimOnShaFill() {
  const database = harness.database;
  let raced = false;
  const raceOnce = async () => {
    if (raced) return;
    raced = true;
    await database
      .update(publicationMergeOperations)
      .set({
        leaseToken: randomUUID(),
        state: 'enqueued',
        updatedAt: new Date(),
      })
      .where(eq(publicationMergeOperations.publicationId, harness.publicationId));
  };
  const defer = (builder: object, race: Promise<void>): object =>
    new Proxy(builder, {
      get(target, property, receiver) {
        if (property === 'returning' || property === 'then') {
          return (...args: unknown[]) =>
            race.then(() => {
              const value = Reflect.get(target, property, receiver) as (
                ...rest: unknown[]
              ) => unknown;
              return value.apply(target, args);
            });
        }
        const value = Reflect.get(target, property, receiver);
        if (typeof value !== 'function') return value;
        return (...args: unknown[]) => {
          const next = (value as (...rest: unknown[]) => object).apply(target, args);
          return typeof next === 'object' && next !== null ? defer(next, race) : next;
        };
      },
    });
  return new Proxy(database as object, {
    get(target, property, receiver) {
      if (property === 'update') {
        return (table: unknown) => {
          const chain = (target as { update: (value: unknown) => unknown }).update(table);
          if (table !== publicationMergeOperations) return chain;
          return new Proxy(chain as object, {
            get(chainTarget, chainProperty, chainReceiver) {
              if (chainProperty === 'set') {
                return (values: { response?: unknown }) => {
                  const response = values.response as
                    | { remoteMerged?: unknown; mergeCommitSha?: unknown }
                    | undefined;
                  const isShaFill =
                    typeof response === 'object' &&
                    response !== null &&
                    response.remoteMerged === true &&
                    typeof response.mergeCommitSha === 'string';
                  const builder = (chainTarget as { set: (value: unknown) => object }).set(values);
                  return isShaFill ? defer(builder, raceOnce()) : builder;
                };
              }
              const value = Reflect.get(chainTarget, chainProperty, chainReceiver);
              return typeof value === 'function'
                ? (value as (...args: unknown[]) => unknown).bind(chainTarget)
                : value;
            },
          });
        };
      }
      const value = Reflect.get(target, property, receiver);
      return typeof value === 'function'
        ? (value as (...args: unknown[]) => unknown).bind(target)
        : value;
    },
  });
}

/**
 * Wraps the database so the second statement awaited inside a worker transaction
 * waits for `gate`. Used to park one result write after it took its first row lock,
 * while a second worker runs its own result transaction against the same rows.
 */
function gateSecondTransactionQuery(
  database: Database,
  options: { onSecondQuery: () => void; gate: Promise<void> },
) {
  const wrapTransaction = (tx: unknown) => {
    let awaited = 0;
    const wrapBuilder = (builder: object): object =>
      new Proxy(builder, {
        get(target, property, receiver) {
          if (property === 'then') {
            return (...args: unknown[]) => {
              awaited += 1;
              const isSecond = awaited === 2;
              if (isSecond) options.onSecondQuery();
              const proceed = isSecond ? options.gate : Promise.resolve();
              return proceed.then(() => {
                const value = Reflect.get(target, property, receiver) as (
                  ...rest: unknown[]
                ) => unknown;
                return value.apply(target, args);
              });
            };
          }
          const value = Reflect.get(target, property, receiver);
          if (typeof value !== 'function') return value;
          return (...args: unknown[]) => {
            const next = (value as (...rest: unknown[]) => object).apply(target, args);
            return typeof next === 'object' && next !== null ? wrapBuilder(next) : next;
          };
        },
      });
    return new Proxy(tx as object, {
      get(target, property, receiver) {
        const value = Reflect.get(target, property, receiver);
        if (typeof value !== 'function') return value;
        return (...args: unknown[]) => {
          const next = (value as (...rest: unknown[]) => object).apply(target, args);
          return typeof next === 'object' && next !== null ? wrapBuilder(next) : next;
        };
      },
    });
  };
  return new Proxy(database as object, {
    get(target, property, receiver) {
      if (property === 'transaction') {
        return (callback: (tx: unknown) => Promise<unknown>) =>
          (
            target as { transaction: (fn: (tx: unknown) => Promise<unknown>) => Promise<unknown> }
          ).transaction((tx) => callback(wrapTransaction(tx)));
      }
      const value = Reflect.get(target, property, receiver);
      return typeof value === 'function'
        ? (value as (...args: unknown[]) => unknown).bind(target)
        : value;
    },
  });
}

/**
 * Wraps the database so writing the "old authorisation is superseded" result fails.
 * Used to prove the retry reuses the already recorded rollback verdict instead of
 * re-reading the same merge commit.
 */
function databaseFailingSupersedeWrite(fail: { value: boolean }) {
  const database = harness.database;
  const wrapUpdate = (chain: unknown) =>
    new Proxy(chain as object, {
      get(chainTarget, chainProperty, chainReceiver) {
        if (chainProperty === 'set') {
          return (values: { state?: string }) => {
            if (fail.value && values.state === 'superseded') {
              throw new Error('authorisation write failed');
            }
            return (chainTarget as { set: (value: unknown) => unknown }).set(values);
          };
        }
        const value = Reflect.get(chainTarget, chainProperty, chainReceiver);
        return typeof value === 'function'
          ? (value as (...args: unknown[]) => unknown).bind(chainTarget)
          : value;
      },
    });
  return new Proxy(database as object, {
    get(target, property, receiver) {
      if (property === 'update') {
        return (table: unknown) => {
          const chain = (target as { update: (value: unknown) => unknown }).update(table);
          return table === publicationMergeOperations ? wrapUpdate(chain) : chain;
        };
      }
      const value = Reflect.get(target, property, receiver);
      return typeof value === 'function'
        ? (value as (...args: unknown[]) => unknown).bind(target)
        : value;
    },
  });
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
    // The branch is built from the restore target's tree, not by asking GitHub for
    // a textual revert, so the PR body and the commit both name that SHA.
    expect(harness.publisher.revertCalls).toEqual([]);
    expect(harness.publisher.createdBranches).toHaveLength(1);
    expect(harness.publisher.createdBranches[0]).toContain('revert-77-main');
    // The restore target is the source squash commit's first parent: the tree a
    // merge must reproduce.
    expect(row?.baseParentSha).toBe(PARENT);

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

  it('adopts the ref left by an interrupted attempt instead of rebuilding it', async () => {
    // The ref exists from the previous attempt; the response was lost. A retry must
    // recognise it by this request's own ref and reuse it.
    harness.publisher.branchExistsOnCreate = true;
    const cookie = harness.cookies.get('Rikkanary') ?? '';
    await initiate(cookie);
    await runRollbackWorker();
    const row = await latestRollback();
    // The ref is owned by this request, so the branch name carries its id, and the
    // surviving ref is reused rather than rebuilt.
    expect(harness.publisher.createdBranches[0]).toContain('revert-77-main-conflict-');
    expect(harness.publisher.createPullRequestCalls).toBe(1);
    expect(row?.state).toBe('open');
    expect(harness.publisher.revertCalls).toHaveLength(0);
  });

  it('keeps the first creation baseline when the target branch advances before a retry', async () => {
    // The first attempt creates the branch, then the target branch moves and the
    // response is lost. The retry must recognise the object by the *first* baseline
    // and must not rewrite it with the new tip.
    harness.publisher.branchExistsOnCreate = true;
    const cookie = harness.cookies.get('Rikkanary') ?? '';
    await initiate(cookie);
    await runRollbackWorker();
    const first = await latestRollback();
    expect(first?.baseCommit).toBe(TIP);

    harness.publisher.branchTips.main = 'a'.repeat(40);
    await harness.database
      .update(rollbackRequests)
      .set({ updatedAt: new Date(Date.now() - 60_000), state: 'pending', attempts: 0 })
      .where(eq(rollbackRequests.publicationId, harness.publicationId));
    await runRollbackWorker();
    const retried = await latestRollback();
    // The baseline is still the one the branch was cut from, so the moved tip is
    // visible instead of being papered over by the retry.
    expect(retried?.baseCommit).toBe(TIP);
    expect(retried?.state).toBe('open');
    const admin = await rollbacks(adminCookie());
    expect(admin.data?.rollbacks[0]?.eligibility?.reasons.map((item) => item.code)).toContain(
      'rollback_base_moved',
    );
  });

  it('recovers a lost PR-create response by adopting that PR on the next attempt', async () => {
    harness.publisher.losePullRequestResponse = true;
    const cookie = harness.cookies.get('Rikkanary') ?? '';
    await initiate(cookie);
    await runRollbackWorker();
    // The attempt failed over a lost response; the retry finds the same ref and PR.
    const first = await latestRollback();
    expect(first?.state).not.toBe('merged');
    await harness.database
      .update(rollbackRequests)
      .set({ updatedAt: new Date(Date.now() - 60_000), state: 'pending', attempts: 0 })
      .where(eq(rollbackRequests.publicationId, harness.publicationId));
    await runRollbackWorker();
    const row = await latestRollback();
    expect(row?.state).toBe('open');
    expect(row?.prNumber).toBe(79);
    expect(harness.publisher.createdBranches).toHaveLength(1);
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
    const liveHead = overview.data?.rollbacks[0]?.pullRequest?.headSha;
    expect(liveHead).toBe(row?.prHeadSha);

    // A stale head is refused, exactly like a task PR.
    const stale = await requestRollbackMerge(adminCookie(), row!.id, SOURCE_HEAD);
    expect(stale.statusCode).toBe(409);

    const accepted = await requestRollbackMerge(adminCookie(), row!.id, liveHead!);
    expect(accepted.statusCode).toBe(202);
    const operation = mergeOperationDataSchema.parse(envelope(accepted.body)).operation;
    expect(operation.expectedHeadSha).toBe(liveHead);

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
    expect(harness.publisher.rollbackMergeCalls).toEqual([{ number: 78, sha: liveHead }]);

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
    const direct = await requestRollbackMerge(adminCookie(), row!.id, row!.prHeadSha!);
    expect(direct.statusCode).toBe(409);
    expect(harness.publisher.rollbackMergeCalls).toHaveLength(0);
  });

  it('keeps reusing the same operation when the rollback PR receives a new head while open', async () => {
    const cookie = harness.cookies.get('Rikkanary') ?? '';
    await initiate(cookie);
    await runRollbackWorker();
    const row = await latestRollback();
    const firstMerge = await requestRollbackMerge(adminCookie(), row!.id, row!.prHeadSha!);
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

  it('withholds the diff when it cannot be pinned, and still lets the head be authorised', async () => {
    const cookie = harness.cookies.get('Rikkanary') ?? '';
    harness.publisher.failFileList = true;
    await initiate(cookie);
    await runRollbackWorker();

    const member = await rollbacks(cookie);
    expect(member.data?.rollbacks[0]?.files).toEqual([]);
    // A diff that could not be read is not shown next to a SHA the administrator
    // might authorise, and the button stays off for a member anyway.
    expect(member.data?.rollbacks[0]?.canRequestMerge).toBe(false);
    expect(member.data?.rollbacks[0]?.permissionsMissing).toContain('读取回滚 PR 文件差异');

    // The administrator can still authorise this exact head: the automated
    // convenience must never become an authorisation gate.
    const admin = await rollbacks(adminCookie());
    // The failure is surfaced as missing evidence, and the diff is withheld so no
    // one authorises against a version they could not see.
    expect(admin.data?.rollbacks[0]?.files).toEqual([]);
    expect(admin.data?.rollbacks[0]?.permissionsMissing).toContain('读取回滚 PR 文件差异');
    expect(admin.data?.rollbacks[0]?.canRequestMerge).toBe(true);

    // Recovery: the same head becomes authorisable once the read works again.
    harness.publisher.failFileList = false;
    const recovered = await rollbacks(adminCookie());
    expect(recovered.data?.rollbacks[0]?.canRequestMerge).toBe(true);
    expect(
      (
        await requestRollbackMerge(
          adminCookie(),
          recovered.data!.rollbacks[0]!.id,
          recovered.data!.rollbacks[0]!.pullRequest!.headSha!,
        )
      ).statusCode,
    ).toBe(202);
  });

  it('withholds a diff that moved while it was being read', async () => {
    const cookie = harness.cookies.get('Rikkanary') ?? '';
    await initiate(cookie);
    await runRollbackWorker();
    // GitHub reports a different head on the second read: the diff may belong to
    // the previous commit, so it must not be rendered against this SHA.
    harness.publisher.headMovesOnSecondRead = true;
    harness.publisher.resetDetailReads();
    const view = await rollbacks(adminCookie());
    expect(view.data?.rollbacks[0]?.files).toEqual([]);
    expect(view.data?.rollbacks[0]?.diffHeadSha).toBeNull();
    expect(view.data?.rollbacks[0]?.canRequestMerge).toBe(false);
    expect(view.data?.rollbacks[0]?.permissionsMissing.join(' ')).toContain('更新');
  });

  it('refuses to merge when the target branch moved after the rollback was built', async () => {
    const cookie = harness.cookies.get('Rikkanary') ?? '';
    await initiate(cookie);
    await runRollbackWorker();
    const row = await latestRollback();
    expect(row?.state).toBe('open');

    // Another change lands on main after the rollback PR was cut. Squashing onto
    // the new tip can keep that change, so the merge must not claim the restore.
    harness.publisher.branchTips.main = 'a'.repeat(40);
    const admin = await rollbacks(adminCookie());
    expect(admin.data?.rollbacks[0]?.canRequestMerge).toBe(false);
    expect(admin.data?.rollbacks[0]?.eligibility?.reasons.map((item) => item.code)).toContain(
      'rollback_base_moved',
    );
    expect((await requestRollbackMerge(adminCookie(), row!.id, row!.prHeadSha!)).statusCode).toBe(
      409,
    );
    expect(harness.publisher.rollbackMergeCalls).toHaveLength(0);
  });

  it('refuses a rollback head whose Git tree is no longer the restore target', async () => {
    const cookie = harness.cookies.get('Rikkanary') ?? '';
    await initiate(cookie);
    await runRollbackWorker();
    const row = await latestRollback();
    // The branch was rewritten: the head commit no longer has the restore tree.
    harness.publisher.commitTrees.set(row!.prHeadSha!, 'tree:somewhere-else');
    const admin = await rollbacks(adminCookie());
    expect(admin.data?.rollbacks[0]?.canRequestMerge).toBe(false);
    expect(admin.data?.rollbacks[0]?.eligibility?.reasons.map((item) => item.code)).toContain(
      'rollback_tree_changed',
    );
    expect((await requestRollbackMerge(adminCookie(), row!.id, row!.prHeadSha!)).statusCode).toBe(
      409,
    );
  });

  it('refuses at execution time when the target branch advanced after authorisation', async () => {
    const cookie = harness.cookies.get('Rikkanary') ?? '';
    await initiate(cookie);
    await runRollbackWorker();
    const row = await latestRollback();

    // The administrator authorises this head while the baseline still holds.
    expect((await requestRollbackMerge(adminCookie(), row!.id, row!.prHeadSha!)).statusCode).toBe(
      202,
    );
    // A new file lands on main before the worker runs. Squashing now could keep it,
    // so the worker must not even send the request.
    harness.publisher.branchTips.main = 'a'.repeat(40);
    await runMergeWorker();
    const [failed] = await harness.database
      .select()
      .from(publicationMergeOperations)
      .where(eq(publicationMergeOperations.publicationId, harness.publicationId));
    expect(failed?.state).toBe('failed');
    expect(failed?.message).toContain('目标分支');
    expect(harness.publisher.rollbackMergeCalls).toHaveLength(0);
    expect(harness.publisher.enqueueCalls).toBe(0);
  });

  it('verifies an external merge against the real commit tree', async () => {
    const cookie = harness.cookies.get('Rikkanary') ?? '';
    await initiate(cookie);
    await runRollbackWorker();
    const row = await latestRollback();
    // Nobody used a MoYu merge operation: the PR was merged directly on GitHub and
    // the independent rollback sync has to make the tree judgement itself.
    harness.publisher.rollbackState = 'merged';
    harness.publisher.mergedTreeOverride = 'tree:with-newer-commit';
    await harness.database
      .update(rollbackRequests)
      .set({ updatedAt: new Date(Date.now() - 60_000) })
      .where(eq(rollbackRequests.publicationId, harness.publicationId));
    await runRollbackWorker();
    const [after] = await harness.database
      .select()
      .from(rollbackRequests)
      .where(eq(rollbackRequests.id, row!.id));
    expect(after?.state).toBe('failed');
    expect(after?.mergedSha).toBe(ROLLBACK_MERGED);
    expect(after?.message).toContain('Git tree 不是恢复目标');
    const [publication] = await harness.database
      .select()
      .from(organizationPublications)
      .where(eq(organizationPublications.id, harness.publicationId));
    expect(publication?.rollbackState).not.toBe('merged');
  });

  it('keeps the source PR intact when the first queue read finds another head merged', async () => {
    const cookie = harness.cookies.get('Rikkanary') ?? '';
    await initiate(cookie);
    await runRollbackWorker();
    const row = await latestRollback();
    await requestRollbackMerge(adminCookie(), row!.id, row!.prHeadSha!);

    // The very first queue read already shows another head merged. The rollback
    // PR's SHA must never be written onto the original published PR, and the
    // result still comes from the real tree of what the queue confirmed.
    harness.publisher.queueEnabled = true;
    harness.publisher.queueMergedHead = '7'.repeat(40);
    harness.publisher.mergedTreeOverride = 'tree:with-newer-commit';
    await runMergeWorker();
    expect(harness.publisher.enqueueCalls).toBe(0);
    expect(harness.publisher.rollbackMergeCalls).toHaveLength(0);

    const [publication] = await harness.database
      .select()
      .from(organizationPublications)
      .where(eq(organizationPublications.id, harness.publicationId));
    expect(publication?.prHeadSha).toBe(SOURCE_HEAD);
    expect(publication?.mergedSha).toBe(SOURCE_MERGED);
    expect(publication?.rollbackState).not.toBe('merged');

    const [operation] = await harness.database
      .select()
      .from(publicationMergeOperations)
      .where(eq(publicationMergeOperations.publicationId, harness.publicationId));
    expect(operation?.state).toBe('superseded');

    const [rollback] = await harness.database
      .select()
      .from(rollbackRequests)
      .where(eq(rollbackRequests.id, row!.id));
    expect(rollback?.state).toBe('failed');
    expect(rollback?.mergedSha).toBe(ROLLBACK_MERGED);
    expect(rollback?.message).toContain('Git tree 不是恢复目标');
  });

  it('keeps the source PR intact when a lost enqueue response merged another head', async () => {
    const cookie = harness.cookies.get('Rikkanary') ?? '';
    await initiate(cookie);
    await runRollbackWorker();
    const row = await latestRollback();
    await requestRollbackMerge(adminCookie(), row!.id, row!.prHeadSha!);

    // The first queue read is the open PR, so the worker tries to enqueue; the
    // response is lost. The recovery read then finds another head merged while REST
    // detail is unreadable. The original PR record must survive, and the rollback is
    // judged from the queue's real merge SHA, not from the rollback PR's facts.
    harness.publisher.queueEnabled = true;
    harness.publisher.loseEnqueueResponse = true;
    harness.publisher.queueMergedAfterEnqueue = true;
    harness.publisher.queueMergedHead = '7'.repeat(40);
    harness.publisher.mergedTreeOverride = 'tree:with-newer-commit';
    harness.publisher.failRollbackDetailAfterEnqueue = true;
    await runMergeWorker();
    expect(harness.publisher.enqueueCalls).toBe(1);

    const [publication] = await harness.database
      .select()
      .from(organizationPublications)
      .where(eq(organizationPublications.id, harness.publicationId));
    expect(publication?.prHeadSha).toBe(SOURCE_HEAD);
    expect(publication?.mergedSha).toBe(SOURCE_MERGED);
    expect(publication?.rollbackState).not.toBe('merged');

    const [operation] = await harness.database
      .select()
      .from(publicationMergeOperations)
      .where(eq(publicationMergeOperations.publicationId, harness.publicationId));
    expect(operation?.state).toBe('superseded');

    const [rollback] = await harness.database
      .select()
      .from(rollbackRequests)
      .where(eq(rollbackRequests.id, row!.id));
    expect(rollback?.state).toBe('failed');
    expect(rollback?.mergedSha).toBe(ROLLBACK_MERGED);
    expect(rollback?.message).toContain('Git tree 不是恢复目标');

    // The old authorisation is terminal: a later tick must not enqueue or merge
    // again from the stale request.
    await runMergeWorker();
    expect(harness.publisher.enqueueCalls).toBe(1);
    expect(harness.publisher.rollbackMergeCalls).toHaveLength(0);
  });

  it('does not trust a stale open REST detail after the queue confirmed the merge', async () => {
    const cookie = harness.cookies.get('Rikkanary') ?? '';
    await initiate(cookie);
    await runRollbackWorker();
    const row = await latestRollback();
    await requestRollbackMerge(adminCookie(), row!.id, row!.prHeadSha!);
    await stageEnqueuedOperation();

    // The queue says this head merged with a real commit; REST still returns open
    // with no commit. The queue's SHA is the confirmed fact, so the restore is
    // verified with it rather than being blocked by the stale snapshot.
    harness.publisher.rollbackState = 'merged';
    harness.publisher.detailStaleOpen = true;
    await runMergeWorker();
    // The tree is verified from the queue's SHA, so the rollback itself is done...
    const [restored] = await harness.database
      .select()
      .from(rollbackRequests)
      .where(eq(rollbackRequests.id, row!.id));
    expect(restored?.state).toBe('merged');
    expect(restored?.mergedSha).toBe(ROLLBACK_MERGED);
    // ...but the audit is not: a stale open snapshot carries no actor, so the
    // operation stays retryable instead of ending without an execution identity.
    let [operation] = await harness.database
      .select()
      .from(publicationMergeOperations)
      .where(eq(publicationMergeOperations.publicationId, harness.publicationId));
    expect(operation?.state).toBe('enqueued');
    expect(operation?.executionLogin).toBeNull();

    // REST catches up and the same confirmed SHA fills in the audit identity.
    harness.publisher.detailStaleOpen = false;
    await runAuditRetry();
    [operation] = await harness.database
      .select()
      .from(publicationMergeOperations)
      .where(eq(publicationMergeOperations.publicationId, harness.publicationId));
    expect(operation?.state).toBe('merged');
    expect(operation?.mergedSha).toBe(ROLLBACK_MERGED);
    expect(operation?.executionLogin).toBe('moyu-publisher[bot]');
  });

  it('drives the audit from the tree verdict when REST is unreadable (match)', async () => {
    const cookie = harness.cookies.get('Rikkanary') ?? '';
    await initiate(cookie);
    await runRollbackWorker();
    const row = await latestRollback();
    await requestRollbackMerge(adminCookie(), row!.id, row!.prHeadSha!);
    await stageEnqueuedOperation();

    // The queue confirms the authorised head merged with the restore target's tree;
    // REST cannot be read at all.
    harness.publisher.rollbackState = 'merged';
    harness.publisher.failRollbackDetail = true;
    await runMergeWorker();

    // The tree match completes the rollback, but the audit still lacks the actor:
    // the operation stays retryable rather than becoming terminal and empty.
    const [rollback] = await harness.database
      .select()
      .from(rollbackRequests)
      .where(eq(rollbackRequests.id, row!.id));
    expect(rollback?.state).toBe('merged');
    let [operation] = await harness.database
      .select()
      .from(publicationMergeOperations)
      .where(eq(publicationMergeOperations.publicationId, harness.publicationId));
    expect(operation?.state).toBe('enqueued');
    const [publication] = await harness.database
      .select()
      .from(organizationPublications)
      .where(eq(organizationPublications.id, harness.publicationId));
    expect(publication?.rollbackState).toBe('merged');

    // REST recovers: the audit is completed with the same queue-confirmed SHA.
    harness.publisher.failRollbackDetail = false;
    await runAuditRetry();
    [operation] = await harness.database
      .select()
      .from(publicationMergeOperations)
      .where(eq(publicationMergeOperations.publicationId, harness.publicationId));
    expect(operation?.state).toBe('merged');
    expect(operation?.mergedSha).toBe(ROLLBACK_MERGED);
    expect(operation?.executionLogin).toBe('moyu-publisher[bot]');
  });

  it('drives the audit from the tree verdict when REST is unreadable (mismatch)', async () => {
    const cookie = harness.cookies.get('Rikkanary') ?? '';
    await initiate(cookie);
    await runRollbackWorker();
    const row = await latestRollback();
    await requestRollbackMerge(adminCookie(), row!.id, row!.prHeadSha!);
    await stageEnqueuedOperation();

    harness.publisher.rollbackState = 'merged';
    harness.publisher.failRollbackDetail = true;
    harness.publisher.mergedTreeOverride = 'tree:with-newer-commit';
    await runMergeWorker();

    // A failed restore and a successful audit must never coexist.
    const [rollback] = await harness.database
      .select()
      .from(rollbackRequests)
      .where(eq(rollbackRequests.id, row!.id));
    expect(rollback?.state).toBe('failed');
    const [operation] = await harness.database
      .select()
      .from(publicationMergeOperations)
      .where(eq(publicationMergeOperations.publicationId, harness.publicationId));
    expect(operation?.state).toBe('failed');
    const [publication] = await harness.database
      .select()
      .from(organizationPublications)
      .where(eq(organizationPublications.id, harness.publicationId));
    expect(publication?.rollbackState).not.toBe('merged');
  });

  it('keeps the audit retryable when the tree cannot be read, then converges once', async () => {
    const cookie = harness.cookies.get('Rikkanary') ?? '';
    await initiate(cookie);
    await runRollbackWorker();
    const row = await latestRollback();
    await requestRollbackMerge(adminCookie(), row!.id, row!.prHeadSha!);
    await stageEnqueuedOperation();

    harness.publisher.rollbackState = 'merged';
    harness.publisher.failRollbackDetail = true;
    harness.publisher.failMergedTreeRead = true;
    await runMergeWorker();

    const [retrying] = await harness.database
      .select()
      .from(rollbackRequests)
      .where(eq(rollbackRequests.id, row!.id));
    expect(retrying?.state).toBe('open');
    const [pending] = await harness.database
      .select()
      .from(publicationMergeOperations)
      .where(eq(publicationMergeOperations.publicationId, harness.publicationId));
    expect(pending?.state).toBe('enqueued');
    expect(pending?.mergedSha).toBeNull();
    // The confirmed queue facts were persisted for the retry to reuse.
    expect((pending?.response as { mergeCommitSha?: string })?.mergeCommitSha).toBe(
      ROLLBACK_MERGED,
    );

    harness.publisher.failRollbackDetail = false;
    harness.publisher.failMergedTreeRead = false;
    await stageEnqueuedOperation();
    await runMergeWorker();
    const [merged] = await harness.database
      .select()
      .from(rollbackRequests)
      .where(eq(rollbackRequests.id, row!.id));
    expect(merged?.state).toBe('merged');
    expect(merged?.mergedSha).toBe(ROLLBACK_MERGED);
    expect(harness.publisher.rollbackMergeCalls).toHaveLength(0);
  });

  it('keeps the queue-confirmed SHA across inconsistent REST audit reads', async () => {
    const cookie = harness.cookies.get('Rikkanary') ?? '';
    await initiate(cookie);
    await runRollbackWorker();
    const row = await latestRollback();
    await requestRollbackMerge(adminCookie(), row!.id, row!.prHeadSha!);
    await stageEnqueuedOperation();

    // First pass: the merged commit cannot be read, so the audit stays pending on
    // the queue's confirmed SHA.
    harness.publisher.rollbackState = 'merged';
    harness.publisher.failMergedTreeRead = true;
    await runMergeWorker();
    let [operation] = await harness.database
      .select()
      .from(publicationMergeOperations)
      .where(eq(publicationMergeOperations.publicationId, harness.publicationId));
    expect(operation?.state).toBe('enqueued');

    // REST then reports a different head: a lagging snapshot, not a supersession.
    harness.publisher.detailHeadOverride = 'b'.repeat(40);
    await stageEnqueuedOperation();
    await runMergeWorker();
    [operation] = await harness.database
      .select()
      .from(publicationMergeOperations)
      .where(eq(publicationMergeOperations.publicationId, harness.publicationId));
    expect(operation?.state).toBe('enqueued');

    // Then the same head but another commit: still not the confirmed SHA.
    harness.publisher.detailHeadOverride = null;
    harness.publisher.detailMergeSha = 'c'.repeat(40);
    harness.publisher.commitTrees.set('c'.repeat(40), 'tree:somewhere-else');
    harness.publisher.failMergedTreeRead = false;
    await stageEnqueuedOperation();
    await runMergeWorker();
    [operation] = await harness.database
      .select()
      .from(publicationMergeOperations)
      .where(eq(publicationMergeOperations.publicationId, harness.publicationId));
    expect(operation?.state).toBe('enqueued');
    const [notYet] = await harness.database
      .select()
      .from(rollbackRequests)
      .where(eq(rollbackRequests.id, row!.id));
    expect(notYet?.state).toBe('open');

    // REST finally agrees; the original queue SHA is what gets verified.
    harness.publisher.detailMergeSha = null;
    await stageEnqueuedOperation();
    await runMergeWorker();
    const [merged] = await harness.database
      .select()
      .from(rollbackRequests)
      .where(eq(rollbackRequests.id, row!.id));
    expect(merged?.state).toBe('merged');
    expect(merged?.mergedSha).toBe(ROLLBACK_MERGED);
  });

  it('retries the confirmed merge from a stale open queue instead of dequeuing it', async () => {
    const cookie = harness.cookies.get('Rikkanary') ?? '';
    await initiate(cookie);
    await runRollbackWorker();
    const row = await latestRollback();
    await requestRollbackMerge(adminCookie(), row!.id, row!.prHeadSha!);
    await stageEnqueuedOperation();

    // First pass: the queue confirms the merge, but the projection write inside the
    // transaction fails. The confirmed facts must survive so the retry stays on this
    // merge result.
    harness.publisher.rollbackState = 'merged';
    const fail = { value: true };
    await runMergeWorker(databaseFailingProjectionWrite(fail) as typeof harness.database);
    const [retrying] = await harness.database
      .select()
      .from(publicationMergeOperations)
      .where(eq(publicationMergeOperations.publicationId, harness.publicationId));
    expect(retrying?.state).toBe('enqueued');
    expect((retrying?.response as { remoteMerged?: boolean })?.remoteMerged).toBe(true);
    expect((retrying?.response as { mergeCommitSha?: string })?.mergeCommitSha).toBe(
      ROLLBACK_MERGED,
    );

    // The queue now lags: it reports open with no entry, and REST is still open too.
    // Without the persisted fact this pass would be marked `dequeued`.
    fail.value = false;
    harness.publisher.queueStateOverride = 'open';
    harness.publisher.detailStaleOpen = true;
    await stageEnqueuedOperation();
    await runMergeWorker();
    let [after] = await harness.database
      .select()
      .from(publicationMergeOperations)
      .where(eq(publicationMergeOperations.publicationId, harness.publicationId));
    expect(after?.state).not.toBe('dequeued');
    expect(after?.state).toBe('enqueued');
    expect(harness.publisher.enqueueCalls).toBe(0);
    expect(harness.publisher.rollbackMergeCalls).toHaveLength(0);

    // REST and the queue catch up; the original confirmed SHA finishes the merge.
    harness.publisher.queueStateOverride = null;
    harness.publisher.detailStaleOpen = false;
    await runAuditRetry();
    [after] = await harness.database
      .select()
      .from(publicationMergeOperations)
      .where(eq(publicationMergeOperations.publicationId, harness.publicationId));
    expect(after?.state).toBe('merged');
    expect(after?.mergedSha).toBe(ROLLBACK_MERGED);
    expect(harness.publisher.enqueueCalls).toBe(0);
    expect(harness.publisher.rollbackMergeCalls).toHaveLength(0);
    const [rollback] = await harness.database
      .select()
      .from(rollbackRequests)
      .where(eq(rollbackRequests.id, row!.id));
    expect(rollback?.state).toBe('merged');
    expect(rollback?.mergedSha).toBe(ROLLBACK_MERGED);
  });

  it('does not undo a confirmed rollback when the audit cannot read the tree again', async () => {
    const cookie = harness.cookies.get('Rikkanary') ?? '';
    await initiate(cookie);
    await runRollbackWorker();
    const row = await latestRollback();
    await requestRollbackMerge(adminCookie(), row!.id, row!.prHeadSha!);
    await stageEnqueuedOperation();

    // First pass confirms the tree from the queue, but the actor is missing, so the
    // audit continues. A later tree read must not walk the confirmed rollback back.
    harness.publisher.rollbackState = 'merged';
    harness.publisher.detailStaleOpen = true;
    await runMergeWorker();
    const [confirmed] = await harness.database
      .select()
      .from(rollbackRequests)
      .where(eq(rollbackRequests.id, row!.id));
    expect(confirmed?.state).toBe('merged');
    expect(confirmed?.mergedSha).toBe(ROLLBACK_MERGED);

    // The audit now gets a complete snapshot, but the tree read fails. Re-judging
    // would revert the rollback; the already-confirmed SHA must be reused instead.
    harness.publisher.detailStaleOpen = false;
    harness.publisher.failMergedTreeRead = true;
    await runAuditRetry();
    const [stillMerged] = await harness.database
      .select()
      .from(rollbackRequests)
      .where(eq(rollbackRequests.id, row!.id));
    expect(stillMerged?.state).toBe('merged');
    expect(stillMerged?.mergedSha).toBe(ROLLBACK_MERGED);
    const [publication] = await harness.database
      .select()
      .from(organizationPublications)
      .where(eq(organizationPublications.id, harness.publicationId));
    expect(publication?.rollbackState).toBe('merged');

    // Once readable the operation finishes the audit on the same confirmed SHA.
    harness.publisher.failMergedTreeRead = false;
    await runAuditRetry();
    const [operation] = await harness.database
      .select()
      .from(publicationMergeOperations)
      .where(eq(publicationMergeOperations.publicationId, harness.publicationId));
    expect(operation?.state).toBe('merged');
    expect(operation?.executionLogin).toBe('moyu-publisher[bot]');
  });

  it('keeps the source PR intact when another head merged and the audit retries', async () => {
    const cookie = harness.cookies.get('Rikkanary') ?? '';
    await initiate(cookie);
    await runRollbackWorker();
    const row = await latestRollback();
    await requestRollbackMerge(adminCookie(), row!.id, row!.prHeadSha!);
    await stageEnqueuedOperation();

    // The queue confirms that another head merged while the projection write fails,
    // so only the persisted facts remain for the audit to retry with.
    harness.publisher.queueEnabled = true;
    harness.publisher.loseEnqueueResponse = true;
    harness.publisher.queueMergedHead = '7'.repeat(40);
    harness.publisher.mergedTreeOverride = 'tree:with-newer-commit';
    harness.publisher.failRollbackDetailAfterEnqueue = true;
    const fail = { value: true };
    await runMergeWorker(databaseFailingProjectionWrite(fail) as typeof harness.database);

    // The next ticks retry the saved result: the original PR keeps its own merge
    // facts, and the rollback is judged from the confirmed SHA.
    harness.publisher.queueStateOverride = 'merged';
    await stageEnqueuedOperation();
    await runMergeWorker();
    await runAuditRetry();

    const [publication] = await harness.database
      .select()
      .from(organizationPublications)
      .where(eq(organizationPublications.id, harness.publicationId));
    expect(publication?.prHeadSha).toBe(SOURCE_HEAD);
    expect(publication?.mergedSha).toBe(SOURCE_MERGED);
    expect(publication?.rollbackState).not.toBe('merged');

    const [rollback] = await harness.database
      .select()
      .from(rollbackRequests)
      .where(eq(rollbackRequests.id, row!.id));
    expect(rollback?.mergedSha).toBe(ROLLBACK_MERGED);
    expect(rollback?.state).toBe('failed');
    expect(rollback?.prHeadSha).toBe('7'.repeat(40));
    const [operation] = await harness.database
      .select()
      .from(publicationMergeOperations)
      .where(eq(publicationMergeOperations.publicationId, harness.publicationId));
    expect(operation?.state).toBe('superseded');
  });

  it('verifies the merged tree once when the queue and REST agree with complete audit fields', async () => {
    const cookie = harness.cookies.get('Rikkanary') ?? '';
    await initiate(cookie);
    await runRollbackWorker();
    const row = await latestRollback();
    await requestRollbackMerge(adminCookie(), row!.id, row!.prHeadSha!);
    await stageEnqueuedOperation();

    // The queue and a complete REST detail both prove the same merge. The rollback
    // record is written from one tree read; finishing the audit reuses that verdict
    // instead of reading the exact same commit again.
    harness.publisher.rollbackState = 'merged';
    await runMergeWorker();

    const [rollback] = await harness.database
      .select()
      .from(rollbackRequests)
      .where(eq(rollbackRequests.id, row!.id));
    const [operation] = await harness.database
      .select()
      .from(publicationMergeOperations)
      .where(eq(publicationMergeOperations.publicationId, harness.publicationId));
    expect(rollback?.state).toBe('merged');
    expect(rollback?.mergedSha).toBe(ROLLBACK_MERGED);
    expect(operation?.state).toBe('merged');
    expect(operation?.executionLogin).toBe('moyu-publisher[bot]');
    expect(harness.publisher.mergedTreeReads).toBe(1);
  });

  it('keeps the original PR when another head merged and the rollback projection failed', async () => {
    const cookie = harness.cookies.get('Rikkanary') ?? '';
    await initiate(cookie);
    await runRollbackWorker();
    const row = await latestRollback();
    await requestRollbackMerge(adminCookie(), row!.id, row!.prHeadSha!);
    await stageEnqueuedOperation();

    // The queue confirms a different head merged with the restore target's tree;
    // REST is unreadable on this tick, so the rollback-projection transaction fails.
    harness.publisher.queueEnabled = true;
    harness.publisher.queueMergedHead = '7'.repeat(40);
    harness.publisher.failRollbackDetail = true;
    const fail = { value: true };
    await runMergeWorker(databaseFailingProjectionWrite(fail) as typeof harness.database);
    expect(harness.publisher.enqueueCalls).toBe(0);
    expect(harness.publisher.rollbackMergeCalls).toHaveLength(0);

    // Natural retry: REST now reports the same other head merged. The saved real
    // SHA decides the restore, the old authorisation is superseded, and the original
    // PR keeps its own head and merge SHA.
    fail.value = false;
    harness.publisher.failRollbackDetail = false;
    harness.publisher.rollbackState = 'merged';
    harness.publisher.detailHeadOverride = harness.publisher.queueMergedHead;
    await runAuditRetry();

    const [publication] = await harness.database
      .select()
      .from(organizationPublications)
      .where(eq(organizationPublications.id, harness.publicationId));
    expect(publication?.prHeadSha).toBe(SOURCE_HEAD);
    expect(publication?.mergedSha).toBe(SOURCE_MERGED);
    expect(publication?.rollbackState).toBe('merged');

    const [operation] = await harness.database
      .select()
      .from(publicationMergeOperations)
      .where(eq(publicationMergeOperations.publicationId, harness.publicationId));
    expect(operation?.state).toBe('superseded');

    const [rollback] = await harness.database
      .select()
      .from(rollbackRequests)
      .where(eq(rollbackRequests.id, row!.id));
    expect(rollback?.state).toBe('merged');
    expect(rollback?.mergedSha).toBe(ROLLBACK_MERGED);
    expect(harness.publisher.enqueueCalls).toBe(0);
    expect(harness.publisher.rollbackMergeCalls).toHaveLength(0);

    // A later tick cannot resurrect the superseded authorisation.
    await runMergeWorker();
    expect(harness.publisher.enqueueCalls).toBe(0);
    expect(harness.publisher.rollbackMergeCalls).toHaveLength(0);
  });

  it('recovers another head from persisted facts while the PR detail stays unreadable', async () => {
    const cookie = harness.cookies.get('Rikkanary') ?? '';
    await initiate(cookie);
    await runRollbackWorker();
    const row = await latestRollback();
    await requestRollbackMerge(adminCookie(), row!.id, row!.prHeadSha!);
    await stageEnqueuedOperation();

    // The queue confirms another head merged; REST is unreadable, so the rollback
    // projection transaction fails and only the persisted head/SHA survive.
    harness.publisher.queueEnabled = true;
    harness.publisher.queueMergedHead = '7'.repeat(40);
    harness.publisher.failRollbackDetail = true;
    const fail = { value: true };
    await runMergeWorker(databaseFailingProjectionWrite(fail) as typeof harness.database);
    let [operation] = await harness.database
      .select()
      .from(publicationMergeOperations)
      .where(eq(publicationMergeOperations.publicationId, harness.publicationId));
    expect(operation?.state).toBe('enqueued');
    expect((operation?.response as { remoteMerged?: boolean })?.remoteMerged).toBe(true);

    // REST stays down; only the commit/tree API is readable. The audit must still
    // finish from the saved facts instead of waiting for a PR detail that never comes.
    fail.value = false;
    await runAuditRetry();

    const [publication] = await harness.database
      .select()
      .from(organizationPublications)
      .where(eq(organizationPublications.id, harness.publicationId));
    expect(publication?.prHeadSha).toBe(SOURCE_HEAD);
    expect(publication?.mergedSha).toBe(SOURCE_MERGED);
    expect(publication?.rollbackState).toBe('merged');

    [operation] = await harness.database
      .select()
      .from(publicationMergeOperations)
      .where(eq(publicationMergeOperations.publicationId, harness.publicationId));
    expect(operation?.state).toBe('superseded');

    const [rollback] = await harness.database
      .select()
      .from(rollbackRequests)
      .where(eq(rollbackRequests.id, row!.id));
    expect(rollback?.state).toBe('merged');
    expect(rollback?.mergedSha).toBe(ROLLBACK_MERGED);
    expect(harness.publisher.enqueueCalls).toBe(0);
    expect(harness.publisher.rollbackMergeCalls).toHaveLength(0);
  });

  it('retries a lost enqueue that merged another head when REST and tree both fail', async () => {
    const cookie = harness.cookies.get('Rikkanary') ?? '';
    await initiate(cookie);
    await runRollbackWorker();
    const row = await latestRollback();
    await requestRollbackMerge(adminCookie(), row!.id, row!.prHeadSha!);

    // The first queue read is still the open PR, so the worker tries to enqueue and
    // loses the response. The recovery read then finds another head merged while
    // REST and the commit API both fail.
    harness.publisher.queueEnabled = true;
    harness.publisher.loseEnqueueResponse = true;
    harness.publisher.queueMergedAfterEnqueue = true;
    harness.publisher.queueMergedHead = '7'.repeat(40);
    harness.publisher.failRollbackDetailAfterEnqueue = true;
    harness.publisher.failMergedTreeRead = true;
    await runMergeWorker();
    expect(harness.publisher.enqueueCalls).toBe(1);

    // A failed tree read must not end the request: the confirmed queue facts are
    // persisted and the operation stays retryable on that saved SHA.
    let [operation] = await harness.database
      .select()
      .from(publicationMergeOperations)
      .where(eq(publicationMergeOperations.publicationId, harness.publicationId));
    expect(operation?.state).toBe('enqueued');
    expect((operation?.response as { remoteMerged?: boolean })?.remoteMerged).toBe(true);
    expect((operation?.response as { mergeCommitSha?: string })?.mergeCommitSha).toBe(
      ROLLBACK_MERGED,
    );
    let [rollback] = await harness.database
      .select()
      .from(rollbackRequests)
      .where(eq(rollbackRequests.id, row!.id));
    expect(rollback?.state).toBe('open');
    expect(rollback?.mergedSha).toBe(ROLLBACK_MERGED);

    // Only the tree recovers; REST stays unreadable. The saved SHA decides the
    // restore and the old authorisation is superseded, with no second enqueue and
    // no squash call.
    harness.publisher.failMergedTreeRead = false;
    await runAuditRetry();

    [operation] = await harness.database
      .select()
      .from(publicationMergeOperations)
      .where(eq(publicationMergeOperations.publicationId, harness.publicationId));
    expect(operation?.state).toBe('superseded');
    [rollback] = await harness.database
      .select()
      .from(rollbackRequests)
      .where(eq(rollbackRequests.id, row!.id));
    expect(rollback?.state).toBe('merged');
    expect(rollback?.mergedSha).toBe(ROLLBACK_MERGED);
    const [publication] = await harness.database
      .select()
      .from(organizationPublications)
      .where(eq(organizationPublications.id, harness.publicationId));
    expect(publication?.prHeadSha).toBe(SOURCE_HEAD);
    expect(publication?.mergedSha).toBe(SOURCE_MERGED);
    expect(publication?.rollbackState).toBe('merged');
    expect(harness.publisher.enqueueCalls).toBe(1);
    expect(harness.publisher.rollbackMergeCalls).toHaveLength(0);
  });

  it('keeps retrying the saved another-head SHA while the tree is unreadable', async () => {
    const cookie = harness.cookies.get('Rikkanary') ?? '';
    await initiate(cookie);
    await runRollbackWorker();
    const row = await latestRollback();
    await requestRollbackMerge(adminCookie(), row!.id, row!.prHeadSha!);
    await stageEnqueuedOperation();

    harness.publisher.queueEnabled = true;
    harness.publisher.queueMergedHead = '7'.repeat(40);
    harness.publisher.failRollbackDetail = true;
    const fail = { value: true };
    await runMergeWorker(databaseFailingProjectionWrite(fail) as typeof harness.database);
    fail.value = false;

    // REST and the tree are both unreadable: a failed read is not an outcome, so
    // the operation stays retryable on the persisted SHA instead of ending as
    // superseded while the rollback result is still unknown.
    harness.publisher.failMergedTreeRead = true;
    await runAuditRetry();
    let [operation] = await harness.database
      .select()
      .from(publicationMergeOperations)
      .where(eq(publicationMergeOperations.publicationId, harness.publicationId));
    expect(operation?.state).toBe('enqueued');
    let [rollback] = await harness.database
      .select()
      .from(rollbackRequests)
      .where(eq(rollbackRequests.id, row!.id));
    expect(rollback?.state).toBe('open');
    expect(rollback?.mergedSha).toBe(ROLLBACK_MERGED);
    const [soFar] = await harness.database
      .select()
      .from(organizationPublications)
      .where(eq(organizationPublications.id, harness.publicationId));
    expect(soFar?.rollbackState).not.toBe('merged');

    // The tree API recovers while REST is still down; the same saved SHA is judged
    // and the invalid authorisation is then superseded.
    harness.publisher.failMergedTreeRead = false;
    await runAuditRetry();
    const [publication] = await harness.database
      .select()
      .from(organizationPublications)
      .where(eq(organizationPublications.id, harness.publicationId));
    expect(publication?.prHeadSha).toBe(SOURCE_HEAD);
    expect(publication?.mergedSha).toBe(SOURCE_MERGED);
    expect(publication?.rollbackState).toBe('merged');
    [operation] = await harness.database
      .select()
      .from(publicationMergeOperations)
      .where(eq(publicationMergeOperations.publicationId, harness.publicationId));
    expect(operation?.state).toBe('superseded');
    [rollback] = await harness.database
      .select()
      .from(rollbackRequests)
      .where(eq(rollbackRequests.id, row!.id));
    expect(rollback?.state).toBe('merged');
    expect(rollback?.mergedSha).toBe(ROLLBACK_MERGED);
    expect(harness.publisher.enqueueCalls).toBe(0);
    expect(harness.publisher.rollbackMergeCalls).toHaveLength(0);

    // No later tick may enqueue or squash from the superseded authorisation.
    await runAuditRetry();
    expect(harness.publisher.enqueueCalls).toBe(0);
    expect(harness.publisher.rollbackMergeCalls).toHaveLength(0);
  });

  it('keeps the confirmed queue merge when the projection write aborts the tick', async () => {
    const cookie = harness.cookies.get('Rikkanary') ?? '';
    await initiate(cookie);
    await runRollbackWorker();
    const row = await latestRollback();
    await requestRollbackMerge(adminCookie(), row!.id, row!.prHeadSha!);

    // The enqueue response is lost; the recovery read confirms another head merged
    // while REST stays unreadable. The tree is readable, so the rollback record and
    // the team-feed projection are written together -- but that projection throws.
    harness.publisher.queueEnabled = true;
    harness.publisher.loseEnqueueResponse = true;
    harness.publisher.queueMergedAfterEnqueue = true;
    harness.publisher.queueMergedHead = '7'.repeat(40);
    harness.publisher.failRollbackDetailAfterEnqueue = true;
    const fail = { value: true };
    await runMergeWorker(databaseFailingProjectionWrite(fail) as typeof harness.database);
    expect(harness.publisher.enqueueCalls).toBe(1);

    // The in-memory operation never saw the saved fact, but the stored row did. The
    // failure must leave a retryable audit state, not `pending`, or the next pass
    // would run the merge entry point again and issue a new remote request.
    let [operation] = await harness.database
      .select()
      .from(publicationMergeOperations)
      .where(eq(publicationMergeOperations.publicationId, harness.publicationId));
    expect(operation?.state).toBe('enqueued');
    expect((operation?.response as { remoteMerged?: boolean })?.remoteMerged).toBe(true);
    expect((operation?.response as { mergeCommitSha?: string })?.mergeCommitSha).toBe(
      ROLLBACK_MERGED,
    );

    // The remote queue now lags and reports the PR open with no entry. The natural
    // retry must follow the persisted merge, never enqueue or squash again.
    fail.value = false;
    harness.publisher.queueStateOverride = 'open';
    harness.publisher.failRollbackDetailAfterEnqueue = false;
    await stageEnqueuedOperation();
    await runAuditRetry();
    [operation] = await harness.database
      .select()
      .from(publicationMergeOperations)
      .where(eq(publicationMergeOperations.publicationId, harness.publicationId));
    expect(operation?.state).toBe('superseded');
    const [rollback] = await harness.database
      .select()
      .from(rollbackRequests)
      .where(eq(rollbackRequests.id, row!.id));
    expect(rollback?.state).toBe('merged');
    expect(rollback?.mergedSha).toBe(ROLLBACK_MERGED);
    const [publication] = await harness.database
      .select()
      .from(organizationPublications)
      .where(eq(organizationPublications.id, harness.publicationId));
    expect(publication?.prHeadSha).toBe(SOURCE_HEAD);
    expect(publication?.mergedSha).toBe(SOURCE_MERGED);
    expect(publication?.rollbackState).toBe('merged');
    expect(harness.publisher.enqueueCalls).toBe(1);
    expect(harness.publisher.rollbackMergeCalls).toHaveLength(0);
  });

  it('fills a missing queue merge SHA from a consistent REST detail only', async () => {
    const cookie = harness.cookies.get('Rikkanary') ?? '';
    await initiate(cookie);
    await runRollbackWorker();
    const row = await latestRollback();
    await requestRollbackMerge(adminCookie(), row!.id, row!.prHeadSha!);
    await stageEnqueuedOperation();

    // The queue confirms another head merged but omits the commit SHA; REST reports
    // a different head, which must never be adopted.
    harness.publisher.queueEnabled = true;
    harness.publisher.queueMergedHead = '7'.repeat(40);
    harness.publisher.queueMergedSha = null;
    harness.publisher.rollbackState = 'merged';
    harness.publisher.detailHeadOverride = '8'.repeat(40);
    await runMergeWorker();
    let [operation] = await harness.database
      .select()
      .from(publicationMergeOperations)
      .where(eq(publicationMergeOperations.publicationId, harness.publicationId));
    expect(
      (operation?.response as { mergeCommitSha?: string | null })?.mergeCommitSha ?? null,
    ).toBeNull();
    let [rollback] = await harness.database
      .select()
      .from(rollbackRequests)
      .where(eq(rollbackRequests.id, row!.id));
    expect(rollback?.state).toBe('open');

    // REST catches up with the same merged head and a real SHA; that SHA is stored
    // and the restore is verified from it.
    harness.publisher.detailHeadOverride = harness.publisher.queueMergedHead;
    await runAuditRetry();
    [operation] = await harness.database
      .select()
      .from(publicationMergeOperations)
      .where(eq(publicationMergeOperations.publicationId, harness.publicationId));
    expect((operation?.response as { mergeCommitSha?: string })?.mergeCommitSha).toBe(
      ROLLBACK_MERGED,
    );
    expect(operation?.state).toBe('superseded');
    [rollback] = await harness.database
      .select()
      .from(rollbackRequests)
      .where(eq(rollbackRequests.id, row!.id));
    expect(rollback?.state).toBe('merged');
    expect(rollback?.mergedSha).toBe(ROLLBACK_MERGED);
    expect(harness.publisher.enqueueCalls).toBe(0);
    expect(harness.publisher.rollbackMergeCalls).toHaveLength(0);
  });

  it('confirms a queued merge even after the target branch advanced past the tip gate', async () => {
    const cookie = harness.cookies.get('Rikkanary') ?? '';
    await initiate(cookie);
    await runRollbackWorker();
    const row = await latestRollback();
    await requestRollbackMerge(adminCookie(), row!.id, row!.prHeadSha!);

    // The queue already reports another head merged while REST still shows this PR
    // open, and the target branch has moved on to the merge commit. The tip gate for
    // an unsent squash must not hide the merge that really happened.
    harness.publisher.queueEnabled = true;
    harness.publisher.queueMergedHead = '7'.repeat(40);
    harness.publisher.branchTips.main = ROLLBACK_MERGED;
    await runMergeWorker();

    const [publication] = await harness.database
      .select()
      .from(organizationPublications)
      .where(eq(organizationPublications.id, harness.publicationId));
    expect(publication?.prHeadSha).toBe(SOURCE_HEAD);
    expect(publication?.mergedSha).toBe(SOURCE_MERGED);
    let [operation] = await harness.database
      .select()
      .from(publicationMergeOperations)
      .where(eq(publicationMergeOperations.publicationId, harness.publicationId));
    expect((operation?.response as { mergeCommitSha?: string })?.mergeCommitSha).toBe(
      ROLLBACK_MERGED,
    );
    const [rollback] = await harness.database
      .select()
      .from(rollbackRequests)
      .where(eq(rollbackRequests.id, row!.id));
    expect(rollback?.state).toBe('merged');
    expect(rollback?.mergedSha).toBe(ROLLBACK_MERGED);

    // The authorisation is invalid, so a later tick must not enqueue or squash.
    await runAuditRetry();
    [operation] = await harness.database
      .select()
      .from(publicationMergeOperations)
      .where(eq(publicationMergeOperations.publicationId, harness.publicationId));
    expect(operation?.state).toBe('superseded');
    expect(harness.publisher.enqueueCalls).toBe(0);
    expect(harness.publisher.rollbackMergeCalls).toHaveLength(0);
  });

  it('verifies the queued another-head SHA even when REST still shows that head open', async () => {
    const cookie = harness.cookies.get('Rikkanary') ?? '';
    await initiate(cookie);
    await runRollbackWorker();
    const row = await latestRollback();
    await requestRollbackMerge(adminCookie(), row!.id, row!.prHeadSha!);

    // The queue says another head merged; REST lags and still shows that head open.
    // The REST head/state early exit used to supersede without saving or verifying
    // the queue's real merge SHA.
    harness.publisher.queueEnabled = true;
    harness.publisher.queueMergedHead = '7'.repeat(40);
    harness.publisher.detailHeadOverride = '7'.repeat(40);
    await runMergeWorker();

    const [operation] = await harness.database
      .select()
      .from(publicationMergeOperations)
      .where(eq(publicationMergeOperations.publicationId, harness.publicationId));
    expect(operation?.state).toBe('superseded');
    expect((operation?.response as { mergeCommitSha?: string })?.mergeCommitSha).toBe(
      ROLLBACK_MERGED,
    );
    const [rollback] = await harness.database
      .select()
      .from(rollbackRequests)
      .where(eq(rollbackRequests.id, row!.id));
    expect(rollback?.state).toBe('merged');
    expect(rollback?.mergedSha).toBe(ROLLBACK_MERGED);
    // The restore was judged from the real merged commit, not the stale snapshot.
    expect(harness.publisher.mergedTreeReads).toBeGreaterThan(0);
    const [publication] = await harness.database
      .select()
      .from(organizationPublications)
      .where(eq(organizationPublications.id, harness.publicationId));
    expect(publication?.prHeadSha).toBe(SOURCE_HEAD);
    expect(publication?.mergedSha).toBe(SOURCE_MERGED);
    expect(harness.publisher.enqueueCalls).toBe(0);
    expect(harness.publisher.rollbackMergeCalls).toHaveLength(0);
  });

  it('audits an authorised head the queue merged even when REST still shows it open', async () => {
    const cookie = harness.cookies.get('Rikkanary') ?? '';
    await initiate(cookie);
    await runRollbackWorker();
    const row = await latestRollback();
    await requestRollbackMerge(adminCookie(), row!.id, row!.prHeadSha!);

    // The queue merged the exact authorised head, REST still reports it open, and
    // the target branch already advanced to the merge commit. The pre-execution tip
    // gate must not turn this real merge into a failure.
    harness.publisher.queueEnabled = true;
    harness.publisher.queueMergedHead = row!.prHeadSha!;
    harness.publisher.detailStaleOpen = true;
    harness.publisher.branchTips.main = ROLLBACK_MERGED;
    await runMergeWorker();

    let [operation] = await harness.database
      .select()
      .from(publicationMergeOperations)
      .where(eq(publicationMergeOperations.publicationId, harness.publicationId));
    expect(operation?.state).toBe('enqueued');
    expect((operation?.response as { mergeCommitSha?: string })?.mergeCommitSha).toBe(
      ROLLBACK_MERGED,
    );
    const [notFailed] = await harness.database
      .select()
      .from(rollbackRequests)
      .where(eq(rollbackRequests.id, row!.id));
    expect(notFailed?.state).not.toBe('failed');
    expect(harness.publisher.enqueueCalls).toBe(0);
    expect(harness.publisher.rollbackMergeCalls).toHaveLength(0);

    // REST catches up; the audit completes on the same SHA and the restore is judged
    // by the real merged commit's tree.
    harness.publisher.detailStaleOpen = false;
    harness.publisher.rollbackState = 'merged';
    await runAuditRetry();
    [operation] = await harness.database
      .select()
      .from(publicationMergeOperations)
      .where(eq(publicationMergeOperations.publicationId, harness.publicationId));
    expect(operation?.state).toBe('merged');
    expect(operation?.mergedSha).toBe(ROLLBACK_MERGED);
    const [merged] = await harness.database
      .select()
      .from(rollbackRequests)
      .where(eq(rollbackRequests.id, row!.id));
    expect(merged?.state).toBe('merged');
    expect(merged?.mergedSha).toBe(ROLLBACK_MERGED);
    expect(harness.publisher.enqueueCalls).toBe(0);
    expect(harness.publisher.rollbackMergeCalls).toHaveLength(0);
  });

  it('never lets a merged REST snapshot override the queue-confirmed head', async () => {
    const cookie = harness.cookies.get('Rikkanary') ?? '';
    await initiate(cookie);
    await runRollbackWorker();
    const row = await latestRollback();
    await requestRollbackMerge(adminCookie(), row!.id, row!.prHeadSha!);

    // The queue confirms B merged; REST claims the authorised head A merged. The
    // REST snapshot is a different merge and must never decide the restore.
    harness.publisher.queueEnabled = true;
    harness.publisher.queueMergedHead = '7'.repeat(40);
    harness.publisher.rollbackState = 'merged';
    await runMergeWorker();

    const [operation] = await harness.database
      .select()
      .from(publicationMergeOperations)
      .where(eq(publicationMergeOperations.publicationId, harness.publicationId));
    expect(operation?.state).toBe('superseded');
    expect((operation?.response as { headSha?: string })?.headSha).toBe('7'.repeat(40));
    expect((operation?.response as { mergeCommitSha?: string })?.mergeCommitSha).toBe(
      ROLLBACK_MERGED,
    );
    const [rollback] = await harness.database
      .select()
      .from(rollbackRequests)
      .where(eq(rollbackRequests.id, row!.id));
    expect(rollback?.mergedSha).toBe(ROLLBACK_MERGED);
    expect(rollback?.prHeadSha).toBe('7'.repeat(40));
    const [publication] = await harness.database
      .select()
      .from(organizationPublications)
      .where(eq(organizationPublications.id, harness.publicationId));
    expect(publication?.prHeadSha).toBe(SOURCE_HEAD);
    expect(publication?.mergedSha).toBe(SOURCE_MERGED);
    expect(harness.publisher.enqueueCalls).toBe(0);
    expect(harness.publisher.rollbackMergeCalls).toHaveLength(0);
  });

  it('verifies the queue-confirmed SHA when REST reports the same head with another commit', async () => {
    const cookie = harness.cookies.get('Rikkanary') ?? '';
    await initiate(cookie);
    await runRollbackWorker();
    const row = await latestRollback();
    await requestRollbackMerge(adminCookie(), row!.id, row!.prHeadSha!);

    // Both agree the authorised head merged, but REST names another commit whose
    // tree is not the restore target. The queue's SHA is the one to verify.
    harness.publisher.queueEnabled = true;
    harness.publisher.queueMergedHead = row!.prHeadSha!;
    harness.publisher.rollbackState = 'merged';
    harness.publisher.detailMergeSha = 'c'.repeat(40);
    harness.publisher.commitTrees.set('c'.repeat(40), 'tree:somewhere-else');
    await runMergeWorker();

    const [pending] = await harness.database
      .select()
      .from(rollbackRequests)
      .where(eq(rollbackRequests.id, row!.id));
    expect(pending?.state).not.toBe('failed');
    const [operation] = await harness.database
      .select()
      .from(publicationMergeOperations)
      .where(eq(publicationMergeOperations.publicationId, harness.publicationId));
    // The queue SHA is what the audit will verify, not REST's other commit.
    expect((operation?.response as { mergeCommitSha?: string })?.mergeCommitSha).toBe(
      ROLLBACK_MERGED,
    );

    // REST agrees on the queue's commit; the restore is then verified from it.
    harness.publisher.detailMergeSha = null;
    await runAuditRetry();
    const [rollback] = await harness.database
      .select()
      .from(rollbackRequests)
      .where(eq(rollbackRequests.id, row!.id));
    expect(rollback?.state).toBe('merged');
    expect(rollback?.mergedSha).toBe(ROLLBACK_MERGED);
    expect(harness.publisher.enqueueCalls).toBe(0);
    expect(harness.publisher.rollbackMergeCalls).toHaveLength(0);
  });

  it('will not let a stale worker overwrite newer evidence or reopen a terminal state', async () => {
    const cookie = harness.cookies.get('Rikkanary') ?? '';
    await initiate(cookie);
    await runRollbackWorker();
    const row = await latestRollback();
    await requestRollbackMerge(adminCookie(), row!.id, row!.prHeadSha!);
    await stageEnqueuedOperation();

    // While this worker runs, a newer claim records a different merge and a terminal
    // state. The late confirmed-fact write from the old claim must be rejected.
    harness.publisher.rollbackState = 'merged';
    harness.publisher.detailStaleOpen = true;
    await runMergeWorker(databaseRacedByNewerWorker() as typeof harness.database);

    const [operation] = await harness.database
      .select()
      .from(publicationMergeOperations)
      .where(eq(publicationMergeOperations.publicationId, harness.publicationId));
    expect(operation?.state).toBe('superseded');
    expect((operation?.response as { headSha?: string })?.headSha).toBe('8'.repeat(40));
    expect((operation?.response as { mergeCommitSha?: string })?.mergeCommitSha).toBe(
      '9'.repeat(40),
    );
    // The losing worker never got to record its own merge as the outcome.
    const [rollback] = await harness.database
      .select()
      .from(rollbackRequests)
      .where(eq(rollbackRequests.id, row!.id));
    expect(rollback?.state).not.toBe('merged');
    expect(harness.publisher.enqueueCalls).toBe(0);
    expect(harness.publisher.rollbackMergeCalls).toHaveLength(0);
  });

  it('settles an agreed another-head merge through the retryable queue path', async () => {
    const cookie = harness.cookies.get('Rikkanary') ?? '';
    await initiate(cookie);
    await runRollbackWorker();
    const row = await latestRollback();
    await requestRollbackMerge(adminCookie(), row!.id, row!.prHeadSha!);

    // Queue and REST both confirm B merged while the authorisation is for A, and
    // the first tree read fails. The agreed snapshot must still go through the
    // persisted queue path, not the plain REST supersession branch.
    harness.publisher.queueEnabled = true;
    harness.publisher.queueMergedHead = '7'.repeat(40);
    harness.publisher.rollbackState = 'merged';
    harness.publisher.detailHeadOverride = '7'.repeat(40);
    harness.publisher.failMergedTreeRead = true;
    await runMergeWorker();

    let [operation] = await harness.database
      .select()
      .from(publicationMergeOperations)
      .where(eq(publicationMergeOperations.publicationId, harness.publicationId));
    expect(operation?.state).toBe('enqueued');
    expect((operation?.response as { headSha?: string })?.headSha).toBe('7'.repeat(40));
    expect((operation?.response as { mergeCommitSha?: string })?.mergeCommitSha).toBe(
      ROLLBACK_MERGED,
    );
    let [rollback] = await harness.database
      .select()
      .from(rollbackRequests)
      .where(eq(rollbackRequests.id, row!.id));
    expect(rollback?.state).toBe('open');
    expect(rollback?.mergedSha).toBe(ROLLBACK_MERGED);
    const [stillPending] = await harness.database
      .select()
      .from(organizationPublications)
      .where(eq(organizationPublications.id, harness.publicationId));
    expect(stillPending?.rollbackState).not.toBe('merged');

    // REST then becomes unreadable; only the commit/tree API recovers. The saved
    // queue SHA must still converge.
    harness.publisher.failRollbackDetail = true;
    harness.publisher.failMergedTreeRead = false;
    await runAuditRetry();

    [operation] = await harness.database
      .select()
      .from(publicationMergeOperations)
      .where(eq(publicationMergeOperations.publicationId, harness.publicationId));
    expect(operation?.state).toBe('superseded');
    [rollback] = await harness.database
      .select()
      .from(rollbackRequests)
      .where(eq(rollbackRequests.id, row!.id));
    expect(rollback?.state).toBe('merged');
    expect(rollback?.mergedSha).toBe(ROLLBACK_MERGED);
    const [publication] = await harness.database
      .select()
      .from(organizationPublications)
      .where(eq(organizationPublications.id, harness.publicationId));
    expect(publication?.prHeadSha).toBe(SOURCE_HEAD);
    expect(publication?.mergedSha).toBe(SOURCE_MERGED);
    expect(publication?.rollbackState).toBe('merged');
    expect(harness.publisher.enqueueCalls).toBe(0);
    expect(harness.publisher.rollbackMergeCalls).toHaveLength(0);
  });

  it('stops the audit backfill when the SHA fill loses its claim', async () => {
    const cookie = harness.cookies.get('Rikkanary') ?? '';
    await initiate(cookie);
    await runRollbackWorker();
    const row = await latestRollback();
    await requestRollbackMerge(adminCookie(), row!.id, row!.prHeadSha!);

    // The queue already confirmed another head but omitted the merge SHA, and that
    // fact is persisted. The next tick runs the audit backfill, where REST supplies
    // the same head with a real SHA.
    await harness.database
      .update(publicationMergeOperations)
      .set({
        state: 'enqueued',
        enqueuedAt: new Date(),
        response: {
          remoteMerged: true,
          headSha: '7'.repeat(40),
          mergeCommitSha: null,
          mergedAt: '2026-12-06T09:00:00.000Z',
        },
        lastCheckedAt: new Date(Date.now() - 120_000),
        leaseToken: null,
        leaseExpiresAt: null,
      })
      .where(eq(publicationMergeOperations.publicationId, harness.publicationId));
    harness.publisher.queueEnabled = true;
    harness.publisher.queueMergedHead = '7'.repeat(40);
    harness.publisher.rollbackState = 'merged';
    harness.publisher.detailHeadOverride = '7'.repeat(40);

    // While the SHA is being filled, a newer worker takes the operation over. The
    // rejected fill must end this round before it writes any rollback or projection.
    await runMergeWorker(databaseLosingClaimOnShaFill() as typeof harness.database);

    const [rollback] = await harness.database
      .select()
      .from(rollbackRequests)
      .where(eq(rollbackRequests.id, row!.id));
    expect(rollback?.state).toBe('open');
    expect(rollback?.mergedSha).toBeNull();
    const [publication] = await harness.database
      .select()
      .from(organizationPublications)
      .where(eq(organizationPublications.id, harness.publicationId));
    expect(publication?.rollbackState).not.toBe('merged');
    const [operation] = await harness.database
      .select()
      .from(publicationMergeOperations)
      .where(eq(publicationMergeOperations.publicationId, harness.publicationId));
    expect(operation?.state).toBe('enqueued');
    expect(
      (operation?.response as { mergeCommitSha?: string | null })?.mergeCommitSha ?? null,
    ).toBeNull();
    expect(harness.publisher.enqueueCalls).toBe(0);
    expect(harness.publisher.rollbackMergeCalls).toHaveLength(0);
  });

  it('confirms a first-seen another head using the REST SHA when the queue omits it', async () => {
    const cookie = harness.cookies.get('Rikkanary') ?? '';
    await initiate(cookie);
    await runRollbackWorker();
    const row = await latestRollback();
    await requestRollbackMerge(adminCookie(), row!.id, row!.prHeadSha!);

    // The very first observation confirms B merged but omits the SHA; REST already
    // reports the same B with a real SHA. The first confirmation must write both in
    // one go instead of being dropped by the fill-only path.
    harness.publisher.queueEnabled = true;
    harness.publisher.queueMergedHead = '7'.repeat(40);
    harness.publisher.queueMergedSha = null;
    harness.publisher.rollbackState = 'merged';
    harness.publisher.detailHeadOverride = '7'.repeat(40);
    await runMergeWorker();

    const [operation] = await harness.database
      .select()
      .from(publicationMergeOperations)
      .where(eq(publicationMergeOperations.publicationId, harness.publicationId));
    expect(operation?.state).toBe('superseded');
    expect((operation?.response as { headSha?: string })?.headSha).toBe('7'.repeat(40));
    expect((operation?.response as { mergeCommitSha?: string })?.mergeCommitSha).toBe(
      ROLLBACK_MERGED,
    );
    const [rollback] = await harness.database
      .select()
      .from(rollbackRequests)
      .where(eq(rollbackRequests.id, row!.id));
    expect(rollback?.state).toBe('merged');
    expect(rollback?.mergedSha).toBe(ROLLBACK_MERGED);
    const [publication] = await harness.database
      .select()
      .from(organizationPublications)
      .where(eq(organizationPublications.id, harness.publicationId));
    expect(publication?.prHeadSha).toBe(SOURCE_HEAD);
    expect(publication?.mergedSha).toBe(SOURCE_MERGED);
    expect(publication?.rollbackState).toBe('merged');
    expect(harness.publisher.enqueueCalls).toBe(0);
    expect(harness.publisher.rollbackMergeCalls).toHaveLength(0);
  });

  it('does not regress a rollback another worker confirmed while the tree was read', async () => {
    const cookie = harness.cookies.get('Rikkanary') ?? '';
    await initiate(cookie);
    await runRollbackWorker();
    const row = await latestRollback();
    await requestRollbackMerge(adminCookie(), row!.id, row!.prHeadSha!);
    await stageEnqueuedOperation();

    // This worker starts with an unreadable tree. While it waits, a newer worker
    // takes the operation over and records the same merge as confirmed. The late
    // `unknown` from the old claim must not undo it.
    harness.publisher.rollbackState = 'merged';
    harness.publisher.failMergedTreeRead = true;
    const stolenLease = randomUUID();
    let raced = false;
    const publisher = new Proxy(harness.publisher as object, {
      get(target, property, receiver) {
        if (property === 'getCommit') {
          return async (fullName: string, sha: string) => {
            if (!raced && sha === ROLLBACK_MERGED) {
              raced = true;
              await harness.database
                .update(publicationMergeOperations)
                .set({ leaseToken: stolenLease, updatedAt: new Date() })
                .where(eq(publicationMergeOperations.publicationId, harness.publicationId));
              await harness.database
                .update(rollbackRequests)
                .set({
                  state: 'merged',
                  mergedSha: ROLLBACK_MERGED,
                  prState: 'merged',
                  message: null,
                  leaseToken: null,
                  leaseExpiresAt: null,
                  updatedAt: new Date(),
                })
                .where(eq(rollbackRequests.id, row!.id));
              await harness.database
                .update(organizationPublications)
                .set({
                  rollbackState: 'merged',
                  rollbackMergedSha: ROLLBACK_MERGED,
                  updatedAt: new Date(),
                })
                .where(eq(organizationPublications.id, harness.publicationId));
            }
            return (
              target as { getCommit: (name: string, commit: string) => Promise<unknown> }
            ).getCommit(fullName, sha);
          };
        }
        const value = Reflect.get(target, property, receiver);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    });
    await processPublicationMergeOperations(
      {
        config: harness.config,
        database: harness.database,
        publisher: publisher as typeof harness.publisher,
      },
      logger,
    );
    expect(raced).toBe(true);

    const [rollback] = await harness.database
      .select()
      .from(rollbackRequests)
      .where(eq(rollbackRequests.id, row!.id));
    expect(rollback?.state).toBe('merged');
    expect(rollback?.mergedSha).toBe(ROLLBACK_MERGED);
    const [publication] = await harness.database
      .select()
      .from(organizationPublications)
      .where(eq(organizationPublications.id, harness.publicationId));
    expect(publication?.rollbackState).toBe('merged');
    expect(publication?.rollbackMergedSha).toBe(ROLLBACK_MERGED);
    expect(harness.publisher.enqueueCalls).toBe(0);
    expect(harness.publisher.rollbackMergeCalls).toHaveLength(0);
  });

  it('keeps retrying the first queued another-head observation when REST and tree both fail', async () => {
    const cookie = harness.cookies.get('Rikkanary') ?? '';
    await initiate(cookie);
    await runRollbackWorker();
    const row = await latestRollback();
    await requestRollbackMerge(adminCookie(), row!.id, row!.prHeadSha!);
    await stageEnqueuedOperation();

    // The very first queue read already shows another head merged, while REST and
    // the commit API both fail. This must not end as a terminal supersession: the
    // saved SHA has to stay retryable for the audit path.
    harness.publisher.queueEnabled = true;
    harness.publisher.queueMergedHead = '7'.repeat(40);
    harness.publisher.failRollbackDetail = true;
    harness.publisher.failMergedTreeRead = true;
    await runMergeWorker();

    let [operation] = await harness.database
      .select()
      .from(publicationMergeOperations)
      .where(eq(publicationMergeOperations.publicationId, harness.publicationId));
    expect(operation?.state).toBe('enqueued');
    let [rollback] = await harness.database
      .select()
      .from(rollbackRequests)
      .where(eq(rollbackRequests.id, row!.id));
    expect(rollback?.state).toBe('open');
    expect(rollback?.mergedSha).toBe(ROLLBACK_MERGED);
    const [pendingFeed] = await harness.database
      .select()
      .from(organizationPublications)
      .where(eq(organizationPublications.id, harness.publicationId));
    expect(pendingFeed?.rollbackState).not.toBe('merged');

    // Only the tree recovers; REST stays unreadable. The saved queue SHA is judged
    // and the stale authorisation is then superseded, without a new enqueue/squash.
    harness.publisher.failMergedTreeRead = false;
    await runAuditRetry();
    [operation] = await harness.database
      .select()
      .from(publicationMergeOperations)
      .where(eq(publicationMergeOperations.publicationId, harness.publicationId));
    expect(operation?.state).toBe('superseded');
    [rollback] = await harness.database
      .select()
      .from(rollbackRequests)
      .where(eq(rollbackRequests.id, row!.id));
    expect(rollback?.state).toBe('merged');
    expect(rollback?.mergedSha).toBe(ROLLBACK_MERGED);
    const [publication] = await harness.database
      .select()
      .from(organizationPublications)
      .where(eq(organizationPublications.id, harness.publicationId));
    expect(publication?.prHeadSha).toBe(SOURCE_HEAD);
    expect(publication?.mergedSha).toBe(SOURCE_MERGED);
    expect(publication?.rollbackState).toBe('merged');
    expect(harness.publisher.enqueueCalls).toBe(0);
    expect(harness.publisher.rollbackMergeCalls).toHaveLength(0);
  });

  it('retries the first queued another-head merge even when the REST detail is readable', async () => {
    const cookie = harness.cookies.get('Rikkanary') ?? '';
    await initiate(cookie);
    await runRollbackWorker();
    const row = await latestRollback();
    await requestRollbackMerge(adminCookie(), row!.id, row!.prHeadSha!);
    await stageEnqueuedOperation();

    // The REST detail confirms the same other-head merge, but the tree read fails.
    // The detail-present branch must follow the same retry rule as the no-detail one.
    harness.publisher.queueEnabled = true;
    harness.publisher.queueMergedHead = '7'.repeat(40);
    harness.publisher.rollbackState = 'merged';
    harness.publisher.detailHeadOverride = '7'.repeat(40);
    harness.publisher.failMergedTreeRead = true;
    await runMergeWorker();

    let [operation] = await harness.database
      .select()
      .from(publicationMergeOperations)
      .where(eq(publicationMergeOperations.publicationId, harness.publicationId));
    expect(operation?.state).toBe('enqueued');
    let [rollback] = await harness.database
      .select()
      .from(rollbackRequests)
      .where(eq(rollbackRequests.id, row!.id));
    expect(rollback?.state).toBe('open');
    expect(rollback?.mergedSha).toBe(ROLLBACK_MERGED);

    harness.publisher.failMergedTreeRead = false;
    await runAuditRetry();
    [operation] = await harness.database
      .select()
      .from(publicationMergeOperations)
      .where(eq(publicationMergeOperations.publicationId, harness.publicationId));
    expect(operation?.state).toBe('superseded');
    [rollback] = await harness.database
      .select()
      .from(rollbackRequests)
      .where(eq(rollbackRequests.id, row!.id));
    expect(rollback?.state).toBe('merged');
    expect(rollback?.mergedSha).toBe(ROLLBACK_MERGED);
    expect(harness.publisher.enqueueCalls).toBe(0);
    expect(harness.publisher.rollbackMergeCalls).toHaveLength(0);
  });

  it('reuses the confirmed rollback when the supersede write has to be retried', async () => {
    const cookie = harness.cookies.get('Rikkanary') ?? '';
    await initiate(cookie);
    await runRollbackWorker();
    const row = await latestRollback();
    await requestRollbackMerge(adminCookie(), row!.id, row!.prHeadSha!);
    await stageEnqueuedOperation();

    // The rollback and team-feed transaction commits, but writing the superseded
    // authorisation fails, so the operation stays retryable with the saved facts.
    harness.publisher.queueEnabled = true;
    harness.publisher.queueMergedHead = '7'.repeat(40);
    harness.publisher.failRollbackDetail = true;
    const fail = { value: true };
    await runMergeWorker(databaseFailingSupersedeWrite(fail) as typeof harness.database);

    let [rollback] = await harness.database
      .select()
      .from(rollbackRequests)
      .where(eq(rollbackRequests.id, row!.id));
    expect(rollback?.state).toBe('merged');
    expect(rollback?.mergedSha).toBe(ROLLBACK_MERGED);
    const [feed] = await harness.database
      .select()
      .from(organizationPublications)
      .where(eq(organizationPublications.id, harness.publicationId));
    expect(feed?.rollbackState).toBe('merged');
    let [operation] = await harness.database
      .select()
      .from(publicationMergeOperations)
      .where(eq(publicationMergeOperations.publicationId, harness.publicationId));
    expect(operation?.state).toBe('enqueued');
    expect(harness.publisher.mergedTreeReads).toBe(1);

    // The retry now hits a failing commit API. Re-reading would walk the confirmed
    // rollback back to open while the team feed still says it was restored, so the
    // recorded verdict must be reused.
    fail.value = false;
    harness.publisher.failMergedTreeRead = true;
    await runAuditRetry();

    [operation] = await harness.database
      .select()
      .from(publicationMergeOperations)
      .where(eq(publicationMergeOperations.publicationId, harness.publicationId));
    expect(operation?.state).toBe('superseded');
    [rollback] = await harness.database
      .select()
      .from(rollbackRequests)
      .where(eq(rollbackRequests.id, row!.id));
    expect(rollback?.state).toBe('merged');
    expect(rollback?.mergedSha).toBe(ROLLBACK_MERGED);
    const [stillMergedFeed] = await harness.database
      .select()
      .from(organizationPublications)
      .where(eq(organizationPublications.id, harness.publicationId));
    expect(stillMergedFeed?.prHeadSha).toBe(SOURCE_HEAD);
    expect(stillMergedFeed?.mergedSha).toBe(SOURCE_MERGED);
    expect(stillMergedFeed?.rollbackState).toBe('merged');
    expect(harness.publisher.mergedTreeReads).toBe(1);
    expect(harness.publisher.enqueueCalls).toBe(0);
    expect(harness.publisher.rollbackMergeCalls).toHaveLength(0);
  });

  it('keeps the rollback and the audit consistent when the tree read is transient', async () => {
    const cookie = harness.cookies.get('Rikkanary') ?? '';
    await initiate(cookie);
    await runRollbackWorker();
    const row = await latestRollback();
    await requestRollbackMerge(adminCookie(), row!.id, row!.prHeadSha!);
    await stageEnqueuedOperation();

    // The merge is confirmed but the tree cannot be read: both records must agree
    // that the result is still unknown, never one pending and the other failed.
    harness.publisher.rollbackState = 'merged';
    harness.publisher.failMergedTreeRead = true;
    await runMergeWorker();
    const [pendingRollback] = await harness.database
      .select()
      .from(rollbackRequests)
      .where(eq(rollbackRequests.id, row!.id));
    const [pendingOperation] = await harness.database
      .select()
      .from(publicationMergeOperations)
      .where(eq(publicationMergeOperations.publicationId, harness.publicationId));
    expect(pendingRollback?.state).toBe('open');
    expect(pendingOperation?.state).toBe('enqueued');
    expect(pendingRollback?.state).not.toBe('failed');
    expect(pendingOperation?.state).not.toBe('failed');

    // The read recovers; one verdict drives both records to the same outcome.
    harness.publisher.failMergedTreeRead = false;
    await runAuditRetry();
    const [mergedRollback] = await harness.database
      .select()
      .from(rollbackRequests)
      .where(eq(rollbackRequests.id, row!.id));
    const [mergedOperation] = await harness.database
      .select()
      .from(publicationMergeOperations)
      .where(eq(publicationMergeOperations.publicationId, harness.publicationId));
    expect(mergedRollback?.state).toBe('merged');
    expect(mergedOperation?.state).toBe('merged');
    expect(mergedRollback?.mergedSha).toBe(ROLLBACK_MERGED);
    expect(mergedOperation?.mergedSha).toBe(ROLLBACK_MERGED);
  });

  it('verifies the queue-confirmed merge SHA when REST disagrees on the same head', async () => {
    const cookie = harness.cookies.get('Rikkanary') ?? '';
    await initiate(cookie);
    await runRollbackWorker();
    const row = await latestRollback();
    await requestRollbackMerge(adminCookie(), row!.id, row!.prHeadSha!);
    await stageEnqueuedOperation();

    // The queue says this head merged as ROLLBACK_MERGED (the restore target's
    // tree). REST agrees on the head but reports another commit, whose tree is not
    // the restore target. The queue's confirmed SHA is the one to verify.
    harness.publisher.rollbackState = 'merged';
    harness.publisher.detailMergeSha = 'c'.repeat(40);
    harness.publisher.commitTrees.set('c'.repeat(40), 'tree:somewhere-else');
    await runMergeWorker();
    // The disagreeing snapshot is not used to judge the restore: the queue's SHA is
    // verified instead, so the rollback is marked by the real merge commit.
    const [merged] = await harness.database
      .select()
      .from(rollbackRequests)
      .where(eq(rollbackRequests.id, row!.id));
    expect(merged?.state).toBe('merged');
    expect(merged?.mergedSha).toBe(ROLLBACK_MERGED);
  });

  it('records the authorised head as merged even when REST still shows another head', async () => {
    const cookie = harness.cookies.get('Rikkanary') ?? '';
    await initiate(cookie);
    await runRollbackWorker();
    const row = await latestRollback();
    await requestRollbackMerge(adminCookie(), row!.id, row!.prHeadSha!);
    await stageEnqueuedOperation();

    // The queue confirms the authorised head merged; REST lags showing a different
    // head and an open PR. The authorisation did succeed and must be recorded so.
    harness.publisher.rollbackState = 'merged';
    harness.publisher.detailHeadOverride = 'b'.repeat(40);
    harness.publisher.detailStaleOpen = true;
    await runMergeWorker();
    // The queue proves the authorised head merged, so the request is not superseded;
    // it waits for a consistent snapshot instead of ending without an actor.
    let [operation] = await harness.database
      .select()
      .from(publicationMergeOperations)
      .where(eq(publicationMergeOperations.publicationId, harness.publicationId));
    expect(operation?.state).toBe('enqueued');
    const [restored] = await harness.database
      .select()
      .from(rollbackRequests)
      .where(eq(rollbackRequests.id, row!.id));
    expect(restored?.state).toBe('merged');
    expect(restored?.mergedSha).toBe(ROLLBACK_MERGED);

    // REST agrees with the queue's facts and the audit completes.
    harness.publisher.detailStaleOpen = false;
    harness.publisher.detailHeadOverride = null;
    await runAuditRetry();
    [operation] = await harness.database
      .select()
      .from(publicationMergeOperations)
      .where(eq(publicationMergeOperations.publicationId, harness.publicationId));
    expect(operation?.state).toBe('merged');
    expect(operation?.executionLogin).toBe('moyu-publisher[bot]');
    expect(harness.publisher.rollbackMergeCalls).toHaveLength(0);
  });

  it('commits the rollback state and the team-feed projection together', async () => {
    const cookie = harness.cookies.get('Rikkanary') ?? '';
    await initiate(cookie);
    await runRollbackWorker();
    const row = await latestRollback();
    await requestRollbackMerge(adminCookie(), row!.id, row!.prHeadSha!);
    await stageEnqueuedOperation();

    // The queue confirms the authorised head merged, but the projection write fails
    // inside the transaction. Nothing may be committed: a terminal rollback with a
    // stale feed would never be picked up again.
    harness.publisher.rollbackState = 'merged';
    const fail = { value: true };
    await runMergeWorker(databaseFailingProjectionWrite(fail) as typeof harness.database);
    expect(fail.value).toBe(true);
    const [rollback] = await harness.database
      .select()
      .from(rollbackRequests)
      .where(eq(rollbackRequests.id, row!.id));
    expect(rollback?.state).not.toBe('merged');
    const [stalePublication] = await harness.database
      .select()
      .from(organizationPublications)
      .where(eq(organizationPublications.id, harness.publicationId));
    expect(stalePublication?.rollbackState).not.toBe('merged');

    // A failure here must not send the already-merged operation back to the merge
    // path: that would re-run the pre-merge checks and could issue a new request.
    const [retrying] = await harness.database
      .select()
      .from(publicationMergeOperations)
      .where(eq(publicationMergeOperations.publicationId, harness.publicationId));
    expect(retrying?.state).toBe('enqueued');
    expect(harness.publisher.rollbackMergeCalls).toHaveLength(0);
    expect(harness.publisher.enqueueCalls).toBe(0);

    // The next tick re-reads the same confirmed merge and converges both writes.
    fail.value = false;
    await stageEnqueuedOperation();
    await runMergeWorker();
    const [converged] = await harness.database
      .select()
      .from(rollbackRequests)
      .where(eq(rollbackRequests.id, row!.id));
    expect(converged?.state).toBe('merged');
    const [publication] = await harness.database
      .select()
      .from(organizationPublications)
      .where(eq(organizationPublications.id, harness.publicationId));
    expect(publication?.rollbackState).toBe('merged');
    expect(publication?.rollbackMergedSha).toBe(ROLLBACK_MERGED);
  });

  it('does not claim a queued merge with another tree when the PR detail is unreadable', async () => {
    const cookie = harness.cookies.get('Rikkanary') ?? '';
    await initiate(cookie);
    await runRollbackWorker();
    const row = await latestRollback();
    await requestRollbackMerge(adminCookie(), row!.id, row!.prHeadSha!);
    await stageEnqueuedOperation();

    // The queue says another head merged; the PR detail cannot be read, and the
    // real merge landed a tree that is not the restore target.
    harness.publisher.queueMergedHead = '7'.repeat(40);
    harness.publisher.mergedTreeOverride = 'tree:with-newer-commit';
    harness.publisher.failRollbackDetail = true;
    await runMergeWorker();
    const [failed] = await harness.database
      .select()
      .from(rollbackRequests)
      .where(eq(rollbackRequests.id, row!.id));
    expect(failed?.state).toBe('failed');
    expect(failed?.mergedSha).toBe(ROLLBACK_MERGED);
    expect(failed?.message).toContain('Git tree 不是恢复目标');
    const [publication] = await harness.database
      .select()
      .from(organizationPublications)
      .where(eq(organizationPublications.id, harness.publicationId));
    expect(publication?.rollbackState).not.toBe('merged');
    // The old authorisation is still invalidated, and no merge was requested.
    const [operation] = await harness.database
      .select()
      .from(publicationMergeOperations)
      .where(eq(publicationMergeOperations.publicationId, harness.publicationId));
    expect(operation?.state).toBe('superseded');
    expect(harness.publisher.rollbackMergeCalls).toHaveLength(0);
  });

  it('converges once the queued merge detail and its tree become readable', async () => {
    const cookie = harness.cookies.get('Rikkanary') ?? '';
    await initiate(cookie);
    await runRollbackWorker();
    const row = await latestRollback();
    await requestRollbackMerge(adminCookie(), row!.id, row!.prHeadSha!);
    await stageEnqueuedOperation();

    // The queue reports the merge and the commit read fails: no outcome is claimed.
    harness.publisher.rollbackState = 'merged';
    harness.publisher.failRollbackDetail = true;
    harness.publisher.failMergedTreeRead = true;
    await runMergeWorker();
    const [pending] = await harness.database
      .select()
      .from(rollbackRequests)
      .where(eq(rollbackRequests.id, row!.id));
    expect(pending?.state).toBe('open');
    const [pendingPublication] = await harness.database
      .select()
      .from(organizationPublications)
      .where(eq(organizationPublications.id, harness.publicationId));
    expect(pendingPublication?.rollbackState).not.toBe('merged');

    // Both reads recover; the same merge SHA confirms the restore target's tree.
    harness.publisher.failRollbackDetail = false;
    harness.publisher.failMergedTreeRead = false;
    await stageEnqueuedOperation();
    await runMergeWorker();
    const [merged] = await harness.database
      .select()
      .from(rollbackRequests)
      .where(eq(rollbackRequests.id, row!.id));
    expect(merged?.state).toBe('merged');
    expect(merged?.mergedSha).toBe(ROLLBACK_MERGED);
    expect(harness.publisher.rollbackMergeCalls).toHaveLength(0);
  });

  it('retries the tree check after a squash merge instead of failing on a read error', async () => {
    const cookie = harness.cookies.get('Rikkanary') ?? '';
    await initiate(cookie);
    await runRollbackWorker();
    const row = await latestRollback();
    await requestRollbackMerge(adminCookie(), row!.id, row!.prHeadSha!);

    // The squash succeeds, but the merged commit cannot be read on the first pass.
    harness.publisher.failMergedTreeRead = true;
    await runMergeWorker();
    const [pending] = await harness.database
      .select()
      .from(rollbackRequests)
      .where(eq(rollbackRequests.id, row!.id));
    expect(pending?.state).toBe('open');
    expect(pending?.mergedSha).toBe(ROLLBACK_MERGED);
    expect(harness.publisher.rollbackMergeCalls).toHaveLength(1);

    // The read recovers; the same SHA confirms the restore and no second merge is
    // requested.
    harness.publisher.failMergedTreeRead = false;
    await stageEnqueuedOperation();
    await runMergeWorker();
    const [merged] = await harness.database
      .select()
      .from(rollbackRequests)
      .where(eq(rollbackRequests.id, row!.id));
    expect(merged?.state).toBe('merged');
    expect(merged?.mergedSha).toBe(ROLLBACK_MERGED);
    expect(harness.publisher.rollbackMergeCalls).toHaveLength(1);
  });

  it('keeps an external merge pending while the tree read fails, then confirms it', async () => {
    const cookie = harness.cookies.get('Rikkanary') ?? '';
    await initiate(cookie);
    await runRollbackWorker();
    const row = await latestRollback();
    harness.publisher.rollbackState = 'merged';
    // The first read of the merged commit fails: nothing may be concluded.
    harness.publisher.failMergedTreeRead = true;
    await harness.database
      .update(rollbackRequests)
      .set({ updatedAt: new Date(Date.now() - 60_000) })
      .where(eq(rollbackRequests.publicationId, harness.publicationId));
    await runRollbackWorker();
    const [pending] = await harness.database
      .select()
      .from(rollbackRequests)
      .where(eq(rollbackRequests.id, row!.id));
    expect(pending?.state).toBe('open');
    expect(pending?.mergedSha).toBe(ROLLBACK_MERGED);
    expect(pending?.message).toContain('稍后重试');

    // The read recovers on the same head: now the tree matches and it is marked.
    harness.publisher.failMergedTreeRead = false;
    await harness.database
      .update(rollbackRequests)
      .set({ updatedAt: new Date(Date.now() - 60_000) })
      .where(eq(rollbackRequests.publicationId, harness.publicationId));
    await runRollbackWorker();
    const [merged] = await harness.database
      .select()
      .from(rollbackRequests)
      .where(eq(rollbackRequests.id, row!.id));
    expect(merged?.state).toBe('merged');
    expect(merged?.mergedSha).toBe(ROLLBACK_MERGED);
    expect(merged?.mergedSha).toBe(ROLLBACK_MERGED);
  });

  it('does not let a late external rollback merge rewrite a confirmed restore', async () => {
    const cookie = harness.cookies.get('Rikkanary') ?? '';
    await initiate(cookie);
    await runRollbackWorker();
    const row = await latestRollback();
    await requestRollbackMerge(adminCookie(), row!.id, row!.prHeadSha!);

    // The worker hits an external merge whose tree read fails. While it waits, a
    // newer worker confirms the same commit in the rollback row and the team feed,
    // and takes the operation over. The late `unknown` must not walk it back.
    harness.publisher.rollbackState = 'merged';
    harness.publisher.failMergedTreeRead = true;
    const stolenLease = randomUUID();
    let raced = false;
    const publisher = new Proxy(harness.publisher as object, {
      get(target, property, receiver) {
        if (property === 'getCommit') {
          return async (fullName: string, sha: string) => {
            if (!raced && sha === ROLLBACK_MERGED) {
              raced = true;
              await harness.database
                .update(publicationMergeOperations)
                .set({ leaseToken: stolenLease, updatedAt: new Date() })
                .where(eq(publicationMergeOperations.publicationId, harness.publicationId));
              await harness.database
                .update(rollbackRequests)
                .set({
                  state: 'merged',
                  mergedSha: ROLLBACK_MERGED,
                  prState: 'merged',
                  message: null,
                  updatedAt: new Date(),
                })
                .where(eq(rollbackRequests.id, row!.id));
              await harness.database
                .update(organizationPublications)
                .set({
                  rollbackState: 'merged',
                  rollbackMergedSha: ROLLBACK_MERGED,
                  updatedAt: new Date(),
                })
                .where(eq(organizationPublications.id, harness.publicationId));
            }
            return (
              target as { getCommit: (name: string, commit: string) => Promise<unknown> }
            ).getCommit(fullName, sha);
          };
        }
        const value = Reflect.get(target, property, receiver);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    });
    // The queue reports the PR open for this head, so verifyAndMerge reaches the
    // branch that records an external merge of a different head.
    harness.publisher.queueEnabled = false;
    harness.publisher.queueStateOverride = 'open';
    harness.publisher.detailHeadOverride = '8'.repeat(40);
    await processPublicationMergeOperations(
      {
        config: harness.config,
        database: harness.database,
        publisher: publisher as typeof harness.publisher,
      },
      logger,
    );
    expect(raced).toBe(true);

    const [rollback] = await harness.database
      .select()
      .from(rollbackRequests)
      .where(eq(rollbackRequests.id, row!.id));
    expect(rollback?.state).toBe('merged');
    expect(rollback?.mergedSha).toBe(ROLLBACK_MERGED);
    const [publication] = await harness.database
      .select()
      .from(organizationPublications)
      .where(eq(organizationPublications.id, harness.publicationId));
    expect(publication?.rollbackState).toBe('merged');
    expect(publication?.rollbackMergedSha).toBe(ROLLBACK_MERGED);
    expect(harness.publisher.enqueueCalls).toBe(0);
    expect(harness.publisher.rollbackMergeCalls).toHaveLength(0);
  });

  it('serializes a lease transfer with the rollback result write', async () => {
    const cookie = harness.cookies.get('Rikkanary') ?? '';
    await initiate(cookie);
    await runRollbackWorker();
    const row = await latestRollback();
    await requestRollbackMerge(adminCookie(), row!.id, row!.prHeadSha!);
    await stageEnqueuedOperation();
    harness.publisher.rollbackState = 'merged';

    // Let the worker claim the operation and enter the tree read first; only then
    // does the second connection take the operation row, so this test really
    // exercises the result-write transaction instead of a blocked claim.
    const [operationBefore] = await harness.database
      .select()
      .from(publicationMergeOperations)
      .where(eq(publicationMergeOperations.publicationId, harness.publicationId));
    let inTreeRead: () => void = () => undefined;
    const treeReadStarted = new Promise<void>((resolve) => {
      inTreeRead = resolve;
    });
    let releaseTreeRead: () => void = () => undefined;
    const treeReadGate = new Promise<void>((resolve) => {
      releaseTreeRead = resolve;
    });
    const publisher = new Proxy(harness.publisher as object, {
      get(target, property, receiver) {
        if (property === 'getCommit') {
          return async (fullName: string, sha: string) => {
            if (sha === ROLLBACK_MERGED) {
              inTreeRead();
              await treeReadGate;
            }
            return (
              target as { getCommit: (name: string, commit: string) => Promise<unknown> }
            ).getCommit(fullName, sha);
          };
        }
        const value = Reflect.get(target, property, receiver);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    });
    const workerRun = processPublicationMergeOperations(
      {
        config: harness.config,
        database: harness.database,
        publisher: publisher as typeof harness.publisher,
      },
      logger,
    );
    await treeReadStarted;

    // The worker holds a live claim and is inside the tree read. A transfer that
    // commits while the result write waits must win.
    const [claimed] = await harness.database
      .select()
      .from(publicationMergeOperations)
      .where(eq(publicationMergeOperations.publicationId, harness.publicationId));
    expect(claimed?.leaseToken).not.toBe(operationBefore?.leaseToken);
    expect(claimed?.leaseToken).not.toBeNull();

    const blocker = new Client({ connectionString: testDatabase.url });
    await blocker.connect();
    try {
      await blocker.query('BEGIN');
      await blocker.query('SELECT id FROM publication_merge_operations WHERE id = $1 FOR UPDATE', [
        claimed!.id,
      ]);
      // The worker now fails the tree read and proceeds to the result write, which
      // must wait for this connection.
      harness.publisher.failMergedTreeRead = true;
      releaseTreeRead();
      await new Promise((resolve) => setTimeout(resolve, 250));
      await blocker.query(
        'UPDATE publication_merge_operations SET lease_token = gen_random_uuid(), last_checked_at = now(), updated_at = now() WHERE id = $1',
        [claimed!.id],
      );
      await blocker.query('COMMIT');
      await workerRun;
    } finally {
      await blocker.end();
    }

    const [rollback] = await harness.database
      .select()
      .from(rollbackRequests)
      .where(eq(rollbackRequests.id, row!.id));
    expect(rollback?.state).not.toBe('merged');
    expect(rollback?.mergedSha).toBeNull();
    const [publication] = await harness.database
      .select()
      .from(organizationPublications)
      .where(eq(organizationPublications.id, harness.publicationId));
    expect(publication?.rollbackState).not.toBe('merged');
    expect(harness.publisher.enqueueCalls).toBe(0);
    expect(harness.publisher.rollbackMergeCalls).toHaveLength(0);
  });

  it('takes the operation row before the rollback row in a late verdict', async () => {
    const cookie = harness.cookies.get('Rikkanary') ?? '';
    await initiate(cookie);
    await runRollbackWorker();
    const row = await latestRollback();
    await requestRollbackMerge(adminCookie(), row!.id, row!.prHeadSha!);
    await stageEnqueuedOperation();

    // Force the late worker onto the verdict transaction (unreadable tree), and park
    // it on the SECOND awaited statement of that transaction: by then it already
    // holds whichever row it locks first. Probing the two rows from independent
    // connections then shows the real lock order.
    harness.publisher.rollbackState = 'merged';
    harness.publisher.failMergedTreeRead = true;

    let secondQueryReached: () => void = () => undefined;
    const atSecondQuery = new Promise<void>((resolve) => {
      secondQueryReached = resolve;
    });
    let releaseSecondQuery: () => void = () => undefined;
    const secondQueryGate = new Promise<void>((resolve) => {
      releaseSecondQuery = resolve;
    });
    const gatedDatabase = gateSecondTransactionQuery(harness.database, {
      onSecondQuery: () => secondQueryReached(),
      gate: secondQueryGate,
    });
    const staleRun = processPublicationMergeOperations(
      {
        config: harness.config,
        database: gatedDatabase as typeof harness.database,
        publisher: harness.publisher,
      },
      logger,
    );
    await atSecondQuery;

    // The rollback row must still be free: a writer that followed the old order
    // (rollback first) would already hold it and this NOWAIT probe would fail.
    const probe = new Client({ connectionString: testDatabase.url });
    await probe.connect();
    let rollbackRowFree = true;
    let operationRowHeld = false;
    try {
      await probe.query('SELECT id FROM rollback_requests WHERE id = $1 FOR UPDATE NOWAIT', [
        row!.id,
      ]);
      await probe.query('ROLLBACK');
      try {
        await probe.query('BEGIN');
        await probe.query(
          'SELECT id FROM publication_merge_operations WHERE publication_id = $1 FOR UPDATE NOWAIT',
          [harness.publicationId],
        );
        await probe.query('ROLLBACK');
      } catch {
        // The parked writer holds the operation row, which is the order we require.
        operationRowHeld = true;
        await probe.query('ROLLBACK');
      }
    } catch {
      rollbackRowFree = false;
    } finally {
      await probe.end();
    }
    expect(rollbackRowFree).toBe(true);
    expect(operationRowHeld).toBe(true);

    // Release the parked writer; it must lose the claim and write nothing, and the
    // audit must then complete under the current claim.
    releaseSecondQuery();
    await staleRun;

    harness.publisher.failMergedTreeRead = false;
    await runAuditRetry();

    const [operation] = await harness.database
      .select()
      .from(publicationMergeOperations)
      .where(eq(publicationMergeOperations.publicationId, harness.publicationId));
    expect(operation?.state).toBe('merged');
    expect(operation?.mergedSha).toBe(ROLLBACK_MERGED);
    const [rollback] = await harness.database
      .select()
      .from(rollbackRequests)
      .where(eq(rollbackRequests.id, row!.id));
    expect(rollback?.state).toBe('merged');
    expect(rollback?.mergedSha).toBe(ROLLBACK_MERGED);
    const [publication] = await harness.database
      .select()
      .from(organizationPublications)
      .where(eq(organizationPublications.id, harness.publicationId));
    expect(publication?.rollbackState).toBe('merged');
    expect(harness.publisher.enqueueCalls).toBe(0);
    expect(harness.publisher.rollbackMergeCalls).toHaveLength(0);
  });

  it('keeps a late pending verdict from markMerged out of the rollback record', async () => {
    const cookie = harness.cookies.get('Rikkanary') ?? '';
    await initiate(cookie);
    await runRollbackWorker();
    const row = await latestRollback();
    await requestRollbackMerge(adminCookie(), row!.id, row!.prHeadSha!);
    await stageEnqueuedOperation();

    // The tree read for the authorised head fails. While it runs, another worker
    // takes the operation over without recording any rollback state.
    harness.publisher.rollbackState = 'merged';
    harness.publisher.failMergedTreeRead = true;
    const stolenLease = randomUUID();
    let raced = false;
    const publisher = new Proxy(harness.publisher as object, {
      get(target, property, receiver) {
        if (property === 'getCommit') {
          return async (fullName: string, sha: string) => {
            if (!raced && sha === ROLLBACK_MERGED) {
              raced = true;
              await harness.database
                .update(publicationMergeOperations)
                .set({ leaseToken: stolenLease, updatedAt: new Date() })
                .where(eq(publicationMergeOperations.publicationId, harness.publicationId));
            }
            return (
              target as { getCommit: (name: string, commit: string) => Promise<unknown> }
            ).getCommit(fullName, sha);
          };
        }
        const value = Reflect.get(target, property, receiver);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    });
    await processPublicationMergeOperations(
      {
        config: harness.config,
        database: harness.database,
        publisher: publisher as typeof harness.publisher,
      },
      logger,
    );
    expect(raced).toBe(true);

    // The pending verdict was rejected with the claim, and the audit was not moved.
    const [rollback] = await harness.database
      .select()
      .from(rollbackRequests)
      .where(eq(rollbackRequests.id, row!.id));
    expect(rollback?.state).toBe('open');
    expect(rollback?.mergedSha).toBeNull();
    const [operation] = await harness.database
      .select()
      .from(publicationMergeOperations)
      .where(eq(publicationMergeOperations.publicationId, harness.publicationId));
    expect(operation?.leaseToken).toBe(stolenLease);
    expect(harness.publisher.enqueueCalls).toBe(0);
    expect(harness.publisher.rollbackMergeCalls).toHaveLength(0);
  });

  it('does not mark a rollback merged when the real merge landed another tree', async () => {
    const cookie = harness.cookies.get('Rikkanary') ?? '';
    await initiate(cookie);
    await runRollbackWorker();
    const row = await latestRollback();
    // The merge succeeds at GitHub, but keeps a newer base commit: the merged tree
    // is not the restore target, so the rollback must not be reported as done.
    harness.publisher.mergedTreeOverride = 'tree:with-newer-commit';
    await requestRollbackMerge(adminCookie(), row!.id, row!.prHeadSha!);
    await waitFor(async () => {
      await runMergeWorker();
      const [current] = await harness.database
        .select()
        .from(rollbackRequests)
        .where(eq(rollbackRequests.id, row!.id));
      return current?.state === 'failed';
    });
    const [failed] = await harness.database
      .select()
      .from(rollbackRequests)
      .where(eq(rollbackRequests.id, row!.id));
    expect(failed?.state).toBe('failed');
    expect(failed?.mergedSha).toBe(ROLLBACK_MERGED);
    expect(failed?.message).toContain('Git tree 不是恢复目标');
    const [publication] = await harness.database
      .select()
      .from(organizationPublications)
      .where(eq(organizationPublications.id, harness.publicationId));
    expect(publication?.rollbackState).not.toBe('merged');
  });

  it('refuses a rollback once the PR was already rolled back', async () => {
    const cookie = harness.cookies.get('Rikkanary') ?? '';
    await initiate(cookie);
    await runRollbackWorker();
    const row = await latestRollback();
    await requestRollbackMerge(adminCookie(), row!.id, row!.prHeadSha!);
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
    expect(guide.data?.code.summary).toContain('Git tree');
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
