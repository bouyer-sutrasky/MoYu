import { describe, expect, it } from 'vitest';

import type {
  GitHubBranchProtection,
  GitHubCommitChecks,
  GitHubPullRequestDetail,
  GitHubPullRequestReview,
} from '../src/github/publish';
import { assessMergeEligibility } from '../src/domain/merges';
import { mergeBranchProtections, parseBranchRules } from '../src/github/publish';

const headSha = 'a'.repeat(40);

const pull: GitHubPullRequestDetail = {
  id: 8001,
  number: 77,
  url: 'https://github.com/acme/widgets/pull/77',
  state: 'open',
  headSha,
  authorLogin: 'moyu-publisher[bot]',
  authorId: 9001,
  title: 'Fix login focus',
  baseBranch: 'main',
  baseSha: 'b'.repeat(40),
  draft: false,
  mergeable: true,
  mergeStateStatus: 'clean',
  createdAt: '2026-12-05T10:00:00.000Z',
  mergedAt: null,
  mergeCommitSha: null,
  mergedByLogin: null,
  mergedById: null,
};

const protection: GitHubBranchProtection = {
  requiredChecks: [{ context: 'check', appId: null, origin: 'classic' }],
  requiredApprovingReviews: 1,
  dismissStaleReviews: false,
  requireConversationResolution: true,
  requiresStatusChecks: true,
};

const passingChecks: GitHubCommitChecks = {
  runs: [
    {
      id: 1,
      name: 'check',
      status: 'completed',
      conclusion: 'success',
      appId: 1,
      detailsUrl: 'https://github.com/acme/widgets/runs/1',
      startedAt: '2026-12-05T10:00:00.000Z',
      completedAt: '2026-12-05T10:05:00.000Z',
    },
  ],
  statuses: [],
};

const approval: GitHubPullRequestReview[] = [
  {
    id: 1,
    login: 'Rikkanary',
    userId: 10,
    state: 'APPROVED',
    submittedAt: '2026-12-05T10:10:00.000Z',
    commitId: headSha,
  },
];

function assess(
  overrides: Partial<Parameters<typeof assessMergeEligibility>[0]> = {},
): ReturnType<typeof assessMergeEligibility> {
  return assessMergeEligibility({
    pull,
    protection,
    checks: passingChecks,
    reviews: approval,
    branchRulesError: null,
    checksError: null,
    reviewsError: null,
    expectedHeadSha: headSha,
    ...overrides,
  });
}

function codes(result: ReturnType<typeof assessMergeEligibility>): string[] {
  return result.eligibility.reasons.map((reason) => reason.code);
}

describe('merge eligibility', () => {
  it('enables merge only when required checks and approvals are satisfied for the rendered head', () => {
    const result = assess();
    expect(result.eligibility.eligible).toBe(true);
    expect(result.eligibility.requiredChecks.state).toBe('passed');
    expect(result.eligibility.approvals).toMatchObject({
      required: 1,
      approved: 1,
      satisfied: true,
    });
    expect(result.eligibility.reasons).toEqual([]);
    expect(result.missing).toEqual([]);
  });

  it('keeps merge disabled when required CI is not configured', () => {
    const result = assess({ protection: { ...protection, requiredChecks: [] } });
    expect(result.eligibility.eligible).toBe(false);
    expect(codes(result)).toContain('required_checks_unconfigured');
  });

  it('keeps merge disabled while a required check is running', () => {
    const result = assess({
      checks: {
        runs: [{ ...passingChecks.runs[0]!, status: 'in_progress', conclusion: null }],
        statuses: [],
      },
    });
    expect(result.eligibility.eligible).toBe(false);
    expect(codes(result)).toContain('checks_pending');
  });

  it('does not let an old successful run satisfy a newer queued rerun', () => {
    const result = assess({
      checks: {
        runs: [
          { ...passingChecks.runs[0]!, id: 1 },
          {
            ...passingChecks.runs[0]!,
            id: 2,
            status: 'queued',
            conclusion: null,
            startedAt: null,
            completedAt: null,
          },
        ],
        statuses: [],
      },
    });
    expect(result.eligibility.eligible).toBe(false);
    expect(result.eligibility.requiredChecks.state).toBe('pending');
    expect(codes(result)).toContain('checks_pending');
  });

  it('does not let an old run that completed later hide a newer running rerun', () => {
    const result = assess({
      checks: {
        runs: [
          {
            ...passingChecks.runs[0]!,
            id: 1,
            completedAt: '2026-12-05T10:20:00.000Z',
          },
          {
            ...passingChecks.runs[0]!,
            id: 2,
            status: 'in_progress',
            conclusion: null,
            startedAt: '2026-12-05T10:10:00.000Z',
            completedAt: null,
          },
        ],
        statuses: [],
      },
    });
    expect(result.eligibility.eligible).toBe(false);
    expect(result.eligibility.requiredChecks.state).toBe('pending');
    expect(codes(result)).toContain('checks_pending');
  });

  it('keeps merge disabled when a required check failed', () => {
    const result = assess({
      checks: {
        runs: [{ ...passingChecks.runs[0]!, conclusion: 'failure' }],
        statuses: [],
      },
    });
    expect(result.eligibility.eligible).toBe(false);
    expect(codes(result)).toContain('checks_failed');
  });

  it('keeps merge disabled when a required context has not been reported yet', () => {
    const result = assess({ checks: { runs: [], statuses: [] } });
    expect(result.eligibility.eligible).toBe(false);
    expect(codes(result)).toContain('checks_unreported');
  });

  it('does not accept a same-named legacy status when the required check names an App', () => {
    const result = assess({
      protection: {
        ...protection,
        requiredChecks: [{ context: 'check', appId: 1, origin: 'classic' }],
      },
      checks: {
        runs: [],
        statuses: [
          { context: 'check', state: 'success', targetUrl: null, description: 'legacy status' },
        ],
      },
    });
    expect(result.eligibility.eligible).toBe(false);
    expect(result.eligibility.requiredChecks.items[0]?.state).toBe('unreported');
    expect(codes(result)).toContain('checks_unreported');
  });

  it('accepts a legacy commit status context when the required check has no App restriction', () => {
    const result = assess({
      checks: {
        runs: [],
        statuses: [{ context: 'check', state: 'success', targetUrl: null, description: 'ok' }],
      },
    });
    expect(result.eligibility.eligible).toBe(true);
    expect(result.eligibility.requiredChecks.items[0]?.source).toBe('status');
  });

  it('accepts neutral and skipped required check conclusions', () => {
    for (const conclusion of ['neutral', 'skipped']) {
      const result = assess({
        checks: {
          runs: [{ ...passingChecks.runs[0]!, conclusion }],
          statuses: [],
        },
      });
      expect(result.eligibility.eligible).toBe(true);
      expect(result.eligibility.requiredChecks.state).toBe('passed');
    }
  });

  it('requires a same-named commit status to pass even when the check run passed', () => {
    const result = assess({
      checks: {
        runs: [passingChecks.runs[0]!],
        statuses: [{ context: 'check', state: 'failure', targetUrl: null, description: 'bad' }],
      },
    });
    expect(result.eligibility.eligible).toBe(false);
    expect(result.eligibility.requiredChecks.state).toBe('failed');
    expect(codes(result)).toContain('checks_failed');
  });

  it('accepts a same-named check run and commit status when both pass', () => {
    const result = assess({
      checks: {
        runs: [passingChecks.runs[0]!],
        statuses: [{ context: 'check', state: 'success', targetUrl: null, description: 'ok' }],
      },
    });
    expect(result.eligibility.eligible).toBe(true);
    expect(result.eligibility.requiredChecks.items[0]?.state).toBe('passed');
  });

  it('layers classic protection and rulesets, taking the stricter requirements', () => {
    const merged = mergeBranchProtections(
      {
        requiredChecks: [{ context: 'check-a', appId: 1, origin: 'classic' }],
        requiredApprovingReviews: 1,
        dismissStaleReviews: false,
        requireConversationResolution: false,
        requiresStatusChecks: true,
      },
      {
        requiredChecks: [{ context: 'check-b', appId: null, origin: 'ruleset' }],
        requiredApprovingReviews: 2,
        dismissStaleReviews: true,
        requireConversationResolution: true,
        requiresStatusChecks: true,
      },
    );
    expect(merged?.requiredChecks).toEqual([
      { context: 'check-a', appId: 1, origin: 'classic' },
      { context: 'check-b', appId: null, origin: 'ruleset' },
    ]);
    expect(merged?.requiredApprovingReviews).toBe(2);
    expect(merged?.dismissStaleReviews).toBe(true);
    expect(merged?.requireConversationResolution).toBe(true);
    expect(merged?.requiresStatusChecks).toBe(true);
  });

  it('accumulates every pull_request rule regardless of ruleset order', () => {
    const strict = {
      type: 'pull_request',
      parameters: {
        required_approving_review_count: 2,
        dismiss_stale_reviews_on_push: true,
        required_review_thread_resolution: true,
      },
    };
    const lenient = {
      type: 'pull_request',
      parameters: {
        required_approving_review_count: 1,
        dismiss_stale_reviews_on_push: false,
        required_review_thread_resolution: false,
      },
    };
    for (const rules of [
      [strict, lenient],
      [lenient, strict],
    ]) {
      const parsed = parseBranchRules(rules);
      expect(parsed?.requiredApprovingReviews).toBe(2);
      expect(parsed?.dismissStaleReviews).toBe(true);
      expect(parsed?.requireConversationResolution).toBe(true);
    }
  });

  it('keeps merge disabled when a required approval is missing', () => {
    const result = assess({ reviews: [] });
    expect(result.eligibility.eligible).toBe(false);
    expect(codes(result)).toContain('approvals_missing');
  });

  it('keeps an approval when the same reviewer later leaves a plain comment', () => {
    const result = assess({
      reviews: [
        ...approval,
        {
          id: 2,
          login: 'Rikkanary',
          userId: 10,
          state: 'COMMENTED',
          submittedAt: '2026-12-05T10:20:00.000Z',
          commitId: headSha,
        },
      ],
    });
    expect(result.eligibility.approvals.approved).toBe(1);
    expect(result.eligibility.eligible).toBe(true);
    expect(result.reviewers[0]?.state).toBe('approved');
  });

  it('keeps a change request when the reviewer only comments afterwards', () => {
    const result = assess({
      reviews: [
        {
          id: 1,
          login: 'Rikkanary',
          userId: 10,
          state: 'CHANGES_REQUESTED',
          submittedAt: '2026-12-05T10:10:00.000Z',
          commitId: headSha,
        },
        {
          id: 2,
          login: 'Rikkanary',
          userId: 10,
          state: 'COMMENTED',
          submittedAt: '2026-12-05T10:20:00.000Z',
          commitId: headSha,
        },
      ],
    });
    expect(result.eligibility.approvals.approved).toBe(0);
    expect(result.eligibility.eligible).toBe(false);
    expect(result.reviewers[0]?.state).toBe('changes_requested');
  });

  it('lets a later approval or change request replace the previous decision', () => {
    const result = assess({
      reviews: [
        {
          id: 1,
          login: 'Rikkanary',
          userId: 10,
          state: 'CHANGES_REQUESTED',
          submittedAt: '2026-12-05T10:10:00.000Z',
          commitId: headSha,
        },
        {
          id: 2,
          login: 'Rikkanary',
          userId: 10,
          state: 'APPROVED',
          submittedAt: '2026-12-05T10:20:00.000Z',
          commitId: headSha,
        },
      ],
    });
    expect(result.eligibility.approvals.approved).toBe(1);
    expect(result.eligibility.eligible).toBe(true);
  });

  it('does not count a stale approval when branch rules dismiss stale reviews', () => {
    const result = assess({
      protection: { ...protection, dismissStaleReviews: true },
      reviews: [{ ...approval[0]!, commitId: 'c'.repeat(40) }],
    });
    expect(result.eligibility.eligible).toBe(false);
    expect(codes(result)).toContain('approvals_missing');
  });

  it('does not count the PR author or bot approvals', () => {
    const result = assess({
      reviews: [
        { ...approval[0]!, login: 'moyu-publisher[bot]', userId: 9001 },
        { ...approval[0]!, login: 'other[bot]', userId: 9002 },
      ],
    });
    expect(result.eligibility.eligible).toBe(false);
    expect(codes(result)).toContain('approvals_missing');
  });

  it('rejects a request for a head other than the current one', () => {
    const result = assess({ expectedHeadSha: 'd'.repeat(40) });
    expect(result.eligibility.eligible).toBe(false);
    expect(codes(result)).toContain('head_changed');
  });

  it('keeps merge disabled on a merge conflict', () => {
    const result = assess({ pull: { ...pull, mergeable: false, mergeStateStatus: 'dirty' } });
    expect(result.eligibility.eligible).toBe(false);
    expect(codes(result)).toContain('conflicts');
  });

  it('keeps merge disabled while GitHub has not computed mergeability', () => {
    const result = assess({ pull: { ...pull, mergeable: null, mergeStateStatus: 'unknown' } });
    expect(result.eligibility.eligible).toBe(false);
    expect(codes(result)).toContain('mergeability_unknown');
  });

  it('keeps merge disabled when branch rules cannot be read', () => {
    const result = assess({
      branchRulesError: {
        message: 'HTTP 403',
        missing: '读取目标分支规则（App 需要 Administration: read）',
      },
    });
    expect(result.eligibility.eligible).toBe(false);
    expect(codes(result)).toContain('branch_rules_unreadable');
    expect(result.missing).toHaveLength(1);
  });

  it('keeps merge disabled when checks cannot be read', () => {
    const result = assess({
      checks: null,
      checksError: { message: 'HTTP 403', missing: '读取提交检查' },
    });
    expect(result.eligibility.eligible).toBe(false);
    expect(codes(result)).toContain('checks_unreadable');
  });

  it('keeps merge disabled when a blocked rule has no more specific reason', () => {
    const result = assess({ pull: { ...pull, mergeStateStatus: 'blocked' } });
    expect(result.eligibility.eligible).toBe(false);
    expect(codes(result)).toContain('merge_blocked');
  });
});
