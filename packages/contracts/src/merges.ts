import { z } from 'zod';

import { isoTimestampSchema, uuidSchema } from './common';

/**
 * Why a member cannot merge the currently rendered version. Each reason is
 * rendered verbatim next to the disabled button; the server also returns it
 * when the merge API is called directly, so hiding the button is never the
 * only enforcement.
 */
export const mergeReasonCodeSchema = z.enum([
  'pr_missing',
  'pr_not_open',
  'draft',
  'head_changed',
  'conflicts',
  'mergeability_unknown',
  'required_checks_unconfigured',
  'checks_unreported',
  'checks_pending',
  'checks_failed',
  'checks_unreadable',
  'approvals_missing',
  'reviews_unreadable',
  'branch_rules_unreadable',
  'branch_rules_unavailable',
  'merge_blocked',
  'merge_queue_unreadable',
  'merge_queue_method_unknown',
  'merge_queue_method_unsupported',
  'permission_missing',
  /**
   * A rollback whose reverse application has not restored every file the source
   * PR touched. It is a real safety gate: merging it would silently keep part of
   * the change while the team activity claims the PR was rolled back.
   */
  'rollback_incomplete',
  /** The rollback head no longer has the restore target's Git tree. */
  'rollback_tree_changed',
  /** The target branch moved after this rollback was built. */
  'rollback_base_moved',
]);

export type MergeReasonCode = z.infer<typeof mergeReasonCodeSchema>;

export const mergeReasonSchema = z.object({
  code: mergeReasonCodeSchema,
  message: z.string().min(1),
});

export type MergeReason = z.infer<typeof mergeReasonSchema>;

export const mergeChecksStateSchema = z.enum(['passed', 'pending', 'failed', 'unknown']);

export type MergeChecksState = z.infer<typeof mergeChecksStateSchema>;

/**
 * One required status context resolved against the current head. `unreported`
 * means the required check simply has not appeared on this commit yet.
 */
export const mergeRequiredCheckSchema = z.object({
  name: z.string().min(1),
  appId: z.number().int().nullable(),
  state: z.enum(['passed', 'pending', 'failed', 'unreported']),
  source: z.enum(['check_run', 'status']),
  /** The branch rule source that required this check. */
  ruleSource: z.enum(['classic', 'ruleset']).nullable(),
  url: z.string().url().nullable(),
  description: z.string().nullable(),
});

export type MergeRequiredCheck = z.infer<typeof mergeRequiredCheckSchema>;

export const mergeCheckSummarySchema = z.object({
  configured: z.boolean(),
  state: mergeChecksStateSchema,
  items: z.array(mergeRequiredCheckSchema),
});

export type MergeCheckSummary = z.infer<typeof mergeCheckSummarySchema>;

export const mergeApprovalSummarySchema = z.object({
  required: z.number().int().nonnegative(),
  approved: z.number().int().nonnegative(),
  satisfied: z.boolean(),
  /** True when GitHub refused the reviews read; merge stays disabled. */
  unreadable: z.boolean(),
});

export type MergeApprovalSummary = z.infer<typeof mergeApprovalSummarySchema>;

/**
 * The merge gate computed for one exact head SHA. `eligible` is the single
 * switch the button and the API both read; `reasons` explains every failure
 * (not only the first) so the member can fix them all at once.
 */
export const mergeEligibilitySchema = z.object({
  eligible: z.boolean(),
  headSha: z.string().nullable(),
  baseBranch: z.string(),
  requiredChecks: mergeCheckSummarySchema,
  approvals: mergeApprovalSummarySchema,
  mergeable: z.boolean().nullable(),
  mergeStateStatus: z.string().nullable(),
  reasons: z.array(mergeReasonSchema),
});

export type MergeEligibility = z.infer<typeof mergeEligibilitySchema>;

export const mergeOperationStateSchema = z.enum([
  'pending',
  'merging',
  'enqueued',
  'dequeued',
  'merged',
  'failed',
  'superseded',
]);

export type MergeOperationState = z.infer<typeof mergeOperationStateSchema>;

export const mergeAccountSchema = z.object({
  loginName: z.string().nullable(),
  displayName: z.string().min(1),
});

export type MergeAccount = z.infer<typeof mergeAccountSchema>;

/**
 * Audit record for one member-confirmed merge. It preserves the task initiator,
 * the first valid requester, the GitHub execution identity, the approved head,
 * the actual squash commit and the timestamps. Stage 5's rollback PR reuses the
 * same judgement and execution path.
 */
export const mergeOperationSchema = z.object({
  id: uuidSchema,
  state: mergeOperationStateSchema,
  requestedBy: mergeAccountSchema,
  source: mergeAccountSchema,
  execution: z
    .object({
      loginName: z.string().nullable(),
      id: z.number().int().nullable(),
    })
    .nullable(),
  /** The complete head SHA the member saw when they pressed merge. */
  expectedHeadSha: z.string().min(7),
  mergedSha: z.string().nullable(),
  message: z.string().nullable(),
  enqueued: z.boolean(),
  /** GitHub confirmed the merge; only the final audit fields are pending. */
  confirmingMerge: z.boolean(),
  createdAt: isoTimestampSchema,
  updatedAt: isoTimestampSchema,
  mergedAt: isoTimestampSchema.nullable(),
});

export type MergeOperation = z.infer<typeof mergeOperationSchema>;

export const mergeOperationDataSchema = z.object({
  operation: mergeOperationSchema,
});

export type MergeOperationData = z.infer<typeof mergeOperationDataSchema>;

export const pullRequestFileSchema = z.object({
  filename: z.string().min(1),
  previousFilename: z.string().nullable(),
  status: z.string().min(1),
  additions: z.number().int().nonnegative(),
  deletions: z.number().int().nonnegative(),
  changes: z.number().int().nonnegative(),
  /** Unified diff for this file; null for binary or oversized patches. */
  patch: z.string().nullable(),
});

export type PullRequestFile = z.infer<typeof pullRequestFileSchema>;

export const mergeReviewerSchema = z.object({
  loginName: z.string().nullable(),
  state: z.enum(['approved', 'changes_requested', 'commented', 'dismissed', 'pending']),
  submittedAt: isoTimestampSchema.nullable(),
  /** True when a newer commit invalidated this review under branch rules. */
  stale: z.boolean(),
});

export type MergeReviewer = z.infer<typeof mergeReviewerSchema>;

export const mergeTimelineEntrySchema = z.object({
  id: z.string().min(1),
  kind: z.enum([
    'published',
    'pull_request',
    'review',
    'merge_requested',
    'enqueued',
    'merged',
    'closed',
  ]),
  label: z.string().min(1),
  actor: z.string().nullable(),
  detail: z.string().nullable(),
  at: isoTimestampSchema,
});

export type MergeTimelineEntry = z.infer<typeof mergeTimelineEntrySchema>;

/**
 * The shared, organisation-authorized review of one published PR. It contains
 * only public GitHub facts (title, branch, SHA, checks, reviews, diff) plus the
 * merge audit for this repository. Private conversations, messages, prompts and
 * attachments are never joined here. The complete `pullRequest.headSha` is the
 * value the browser must send back with a merge request.
 */
export const activityReviewDataSchema = z.object({
  activityId: uuidSchema,
  issue: z.object({
    number: z.number().int().positive(),
    url: z.string().url(),
    title: z.string().min(1),
  }),
  source: mergeAccountSchema,
  pullRequest: z
    .object({
      id: z.number().int().positive().nullable(),
      number: z.number().int().positive(),
      url: z.string().url(),
      title: z.string(),
      state: z.enum(['open', 'merged', 'closed']),
      authorLogin: z.string().nullable(),
      baseBranch: z.string(),
      headSha: z.string().nullable(),
      shortHeadSha: z.string().nullable(),
      mergeable: z.boolean().nullable(),
      mergeStateStatus: z.string().nullable(),
      draft: z.boolean(),
      createdAt: isoTimestampSchema.nullable(),
      mergedAt: isoTimestampSchema.nullable(),
      mergeCommitSha: z.string().nullable(),
    })
    .nullable(),
  files: z.array(pullRequestFileSchema),
  filesTruncated: z.boolean(),
  mergeQueue: z
    .object({
      enabled: z.boolean(),
      mergeMethod: z.enum(['SQUASH', 'MERGE', 'REBASE']).nullable(),
      entryState: z.string().nullable(),
      position: z.number().int().nullable(),
    })
    .nullable(),
  eligibility: mergeEligibilitySchema,
  reviewers: z.array(mergeReviewerSchema),
  timeline: z.array(mergeTimelineEntrySchema),
  operation: mergeOperationSchema.nullable(),
  permissions: z.object({
    /** Human-readable missing GitHub permissions, e.g. branch rules or checks. */
    missing: z.array(z.string()),
  }),
  /** True only when this exact rendered head may be submitted for merging. */
  canRequestMerge: z.boolean(),
  fetchedAt: isoTimestampSchema,
});

export type ActivityReviewData = z.infer<typeof activityReviewDataSchema>;

export const mergeReviewQuerySchema = z.object({
  /** Refreshes eligibility without treating the read as a merge attempt. */
  refresh: z.coerce.boolean().optional(),
});

export type MergeReviewQuery = z.infer<typeof mergeReviewQuerySchema>;

/**
 * A merge request carries the idempotency key and the complete head SHA that
 * was rendered. The server rejects a stale SHA instead of merging a version the
 * member did not review.
 */
export const mergeRequestInputSchema = z
  .object({
    clientRequestId: z.string().trim().min(1).max(128),
    headSha: z
      .string()
      .trim()
      .regex(/^[0-9a-f]{40,64}$/i, 'must be a complete commit SHA'),
  })
  .strict();

export type MergeRequestInput = z.infer<typeof mergeRequestInputSchema>;
