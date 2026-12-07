import { z } from 'zod';

import { isoTimestampSchema, uuidSchema } from './common';
import {
  mergeAccountSchema,
  mergeEligibilitySchema,
  mergeOperationSchema,
  pullRequestFileSchema,
} from './merges';

/**
 * Lifecycle of one member-initiated rollback.
 *
 * - `pending`    queued; the worker has not created anything on GitHub yet
 * - `creating`   the worker is calling GitHub (revert) right now
 * - `conflict`   GitHub refused a clean revert; a conflict branch exists and a
 *                Superagent task may be resolving it
 * - `open`       a rollback PR exists and is open on the target branch
 * - `closed`     the rollback PR was closed without merging; history is kept and
 *                a new rollback may be initiated
 * - `merged`     the rollback PR actually merged; only now is the source PR
 *                marked as rolled back
 * - `failed`     creation failed (permission, network after retries, …)
 */
export const rollbackStateSchema = z.enum([
  'pending',
  'creating',
  'conflict',
  'open',
  'closed',
  'merged',
  'failed',
]);

export type RollbackState = z.infer<typeof rollbackStateSchema>;

/**
 * How completely the reverse application restores the pre-PR content.
 * `complete` is only asserted when every file the source PR created or modified
 * exists again at the target tip with the expected content; a missing file means
 * a later commit or a conflict marker kept the change alive.
 */
export const rollbackCompletenessSchema = z.enum(['unknown', 'partial', 'complete']);

export type RollbackCompleteness = z.infer<typeof rollbackCompletenessSchema>;

export const ROLLBACK_STATE_LABELS: Record<RollbackState, string> = {
  pending: '正在准备回滚',
  creating: '正在创建回滚 PR',
  conflict: '需要处理冲突',
  open: '回滚 PR 待审查',
  closed: '回滚 PR 已关闭未合入',
  merged: '已回滚',
  failed: '回滚创建失败',
};

/** Human-readable completeness label; the UI never shows the raw code. */
export const ROLLBACK_COMPLETENESS_LABELS: Record<RollbackCompleteness, string> = {
  unknown: '尚未核对',
  partial: '仅部分撤销',
  complete: '已完整撤销',
};

export const rollbackPullRequestSchema = z.object({
  id: z.number().int().positive().nullable(),
  number: z.number().int().positive(),
  url: z.string().url(),
  title: z.string().nullable(),
  headSha: z.string().nullable(),
  state: z.enum(['open', 'merged', 'closed']),
});

export type RollbackPullRequest = z.infer<typeof rollbackPullRequestSchema>;

/**
 * The rollback audit for one published row. It carries only public GitHub facts
 * and account display names: no private message, prompt or attachment.
 */
export const rollbackSummarySchema = z.object({
  id: uuidSchema,
  state: rollbackStateSchema,
  requestedBy: mergeAccountSchema,
  sourcePrNumber: z.number().int().positive(),
  sourcePrUrl: z.string().url(),
  sourceMergedSha: z.string().min(7),
  sourceBaseBranch: z.string().min(1),
  pullRequest: rollbackPullRequestSchema.nullable(),
  completeness: rollbackCompletenessSchema,
  completenessCheckedAt: isoTimestampSchema.nullable(),
  /** Public file paths the reverse application has not restored yet. */
  missingFiles: z.array(z.string()),
  /**
   * Public file paths whose restoration could not be proven (unreadable content).
   * The UI lists them so a member knows the result is about missing evidence.
   */
  unverifiedFiles: z.array(z.string()),
  /**
   * How much of the last measurement could be read: `complete`, `partial`, or
   * `missing` when the whole read failed. Independent of `completeness` (the
   * conclusion), so a missing read never looks like settled content.
   */
  evidence: z.enum(['complete', 'partial', 'missing']).nullable(),
  /** Public file paths touched both by the PR and by later commits. */
  conflictFiles: z.array(z.string()),
  /** True when this rollback's merge operation is live or the PR is open. */
  inProgress: z.boolean(),
  /** The rollback PR's own merge operation, using the stage-4 contract. */
  mergeOperation: mergeOperationSchema.nullable(),
  /** The stage-4 merge gate computed for this rollback PR's current head. */
  eligibility: mergeEligibilitySchema.nullable(),
  /** Diff of the rollback branch, so a member reviews it before merging. */
  files: z.array(pullRequestFileSchema),
  filesTruncated: z.boolean(),
  permissionsMissing: z.array(z.string()),
  /** True only when this exact rendered rollback head may be merged. */
  canRequestMerge: z.boolean(),
  /** True when a Superagent conflict-resolution task is attached. */
  resolutionRequested: z.boolean(),
  resolutionRequestedBy: mergeAccountSchema.nullable(),
  resolutionRequestedAt: isoTimestampSchema.nullable(),
  /** Automatic resolution has stopped; a member must decide or merge by hand. */
  manualResolutionRequired: z.boolean(),
  message: z.string().nullable(),
  createdAt: isoTimestampSchema,
  updatedAt: isoTimestampSchema,
  mergedAt: isoTimestampSchema.nullable(),
});

export type RollbackSummary = z.infer<typeof rollbackSummarySchema>;

export const rollbackListDataSchema = z.object({
  /** Newest first; history including closed/unmerged attempts is retained. */
  rollbacks: z.array(rollbackSummarySchema),
  /** True when this source PR can be rolled back right now. */
  canInitiate: z.boolean(),
  /** Every reason initiating is refused, so the UI can explain the disabled state. */
  reasons: z.array(z.object({ code: z.string().min(1), message: z.string().min(1) })),
});

export type RollbackListData = z.infer<typeof rollbackListDataSchema>;

/**
 * A rollback request never accepts a repository, PR number or SHA from the
 * browser: the server reads the published row, its real merged SHA and the
 * target branch itself. Only the idempotency key comes from the client.
 */
export const rollbackRequestInputSchema = z
  .object({
    clientRequestId: z.string().trim().min(1).max(128),
  })
  .strict();

export type RollbackRequestInput = z.infer<typeof rollbackRequestInputSchema>;

export const rollbackDataSchema = z.object({
  rollback: rollbackSummarySchema,
  /** True when the request reused an already running rollback. */
  reused: z.boolean(),
});

export type RollbackData = z.infer<typeof rollbackDataSchema>;

/**
 * The member's recovery note for one published PR. Code, database migrations and
 * deployment are described separately because the source PR cannot restore the
 * latter two by itself.
 */
export const recoveryGuideSchema = z.object({
  sourcePrNumber: z.number().int().positive(),
  code: z.object({
    summary: z.string().min(1),
    rollbackPrUrl: z.string().url().nullable(),
    branch: z.string().nullable(),
    completeness: rollbackCompletenessSchema,
    steps: z.array(z.string().min(1)),
  }),
  database: z.object({
    /** Migrations the source PR added, if any are known from the repository. */
    known: z.boolean(),
    migrations: z.array(z.string()),
    summary: z.string().min(1),
    steps: z.array(z.string().min(1)),
  }),
  deployment: z.object({
    summary: z.string().min(1),
    steps: z.array(z.string().min(1)),
  }),
});

export type RecoveryGuide = z.infer<typeof recoveryGuideSchema>;
