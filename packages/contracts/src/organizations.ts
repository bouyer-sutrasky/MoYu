import { z } from 'zod';

import { isoTimestampSchema, pageCursorSchema, uuidSchema } from './common';
import { accountRoleSchema } from './auth';
import { repositoryStatusSchema } from './repositories';

/**
 * One fixed account as shown inside the organisation. The list is public to
 * members; it contains no credential, session or contact information.
 */
export const organizationMemberSummarySchema = z.object({
  ownerId: uuidSchema,
  loginName: z.string().nullable(),
  displayName: z.string().min(1),
  role: accountRoleSchema,
});

export type OrganizationMemberSummary = z.infer<typeof organizationMemberSummarySchema>;

/** The shared repository binding as seen by every member, without secrets. */
export const organizationRepositorySummarySchema = z.object({
  id: uuidSchema,
  fullName: z.string().min(1),
  githubRepositoryId: z.number().int().nullable(),
  defaultBranch: z.string().min(1),
  status: repositoryStatusSchema,
  /**
   * The repository-bound publishing identity. Without a configured GitHub App
   * installation the workbench shows "waiting for administrator" and never
   * falls back to a personal/dedicated account for Issue creation.
   */
  publisher: z.object({
    configured: z.boolean(),
    login: z.string().nullable(),
  }),
});

export type OrganizationRepositorySummary = z.infer<typeof organizationRepositorySummarySchema>;

/**
 * The organisation surface. `repository` is null until an unlocked
 * administrator binds the target repository, which is what the UI renders as
 * 「等待管理员绑定仓库」. Every member sees the same organisation and the same
 * repository id.
 */
export const organizationSummarySchema = z.object({
  id: uuidSchema,
  displayName: z.string().min(1),
  githubOrgLogin: z.string().nullable(),
  githubOrgId: z.number().int().nullable(),
  /** The current account's role in this organisation. */
  membershipRole: accountRoleSchema,
  members: z.array(organizationMemberSummarySchema),
  repository: organizationRepositorySummarySchema.nullable(),
});

export type OrganizationSummary = z.infer<typeof organizationSummarySchema>;

export const organizationListDataSchema = z.object({
  organizations: z.array(organizationSummarySchema),
});

export type OrganizationListData = z.infer<typeof organizationListDataSchema>;

export const organizationDataSchema = z.object({
  organization: organizationSummarySchema,
});

export type OrganizationData = z.infer<typeof organizationDataSchema>;

/**
 * Administrator binding input. The browser supplies a repository name only; the
 * server resolves the GitHub owner and numeric ids itself. It never accepts an
 * owner id or organisation id from the client.
 */
export const bindOrganizationRepositoryInputSchema = z
  .object({
    fullName: z
      .string()
      .trim()
      .min(1)
      .max(200)
      .regex(/^[A-Za-z0-9_.-]+(?:\/[A-Za-z0-9_.-]+)?$/, 'must be name or owner/name'),
  })
  .strict();

export type BindOrganizationRepositoryInput = z.infer<typeof bindOrganizationRepositoryInputSchema>;

export const teamActivityQuerySchema = z.object({
  cursor: pageCursorSchema.optional(),
  limit: z.coerce.number().int().min(1).max(100).optional(),
  /** Restores one published row from an in-app deep link. */
  activityId: uuidSchema.optional(),
});

export type TeamActivityQuery = z.infer<typeof teamActivityQuerySchema>;

/**
 * One published Issue and its PR, aggregated into a single team-activity row.
 * Only fields that are already public on GitHub are represented: no private
 * conversation, message, attachment, task id or model is part of this contract.
 */
export const teamActivityItemSchema = z.object({
  id: uuidSchema,
  issue: z.object({
    /** GitHub's numeric Issue id, persisted when the Issue was published. */
    id: z.number().int().positive().nullable().optional(),
    number: z.number().int().positive(),
    url: z.string().url(),
    title: z.string().min(1),
  }),
  source: z.object({
    loginName: z.string().nullable(),
    displayName: z.string().min(1),
  }),
  pullRequest: z
    .object({
      /** GitHub's numeric Pull Request id, persisted when the runtime reports it. */
      id: z.number().int().positive().nullable().optional(),
      number: z.number().int().positive(),
      url: z.string().url(),
      state: z.enum(['open', 'merged', 'closed']),
      checks: z.enum(['pending', 'passed', 'failed', 'unknown']),
      headSha: z.string().nullable(),
    })
    .nullable(),
  requestedBy: z
    .object({
      loginName: z.string().nullable(),
      displayName: z.string().min(1),
    })
    .nullable(),
  /** `awaiting_review` is an open PR; the UI sorts it before other rows. */
  status: z.enum(['awaiting_review', 'merged', 'closed', 'published']),
  /**
   * The newest rollback attempt for this PR, if any. `state = 'merged'` is the
   * only signal that the PR was actually rolled back; an open rollback PR or a
   * conflict marker is not.
   */
  rollback: z
    .object({
      state: z.enum(['pending', 'creating', 'conflict', 'open', 'closed', 'merged', 'failed']),
      prNumber: z.number().int().positive().nullable(),
      canInitiate: z.boolean(),
    })
    .nullable(),
  createdAt: isoTimestampSchema,
  updatedAt: isoTimestampSchema,
});

export type TeamActivityItem = z.infer<typeof teamActivityItemSchema>;

export const teamActivityDataSchema = z.object({
  items: z.array(teamActivityItemSchema),
  nextCursor: pageCursorSchema.nullable().default(null),
  hasMore: z.boolean().default(false),
  /** True when the bound repository has no published Issue yet. */
  empty: z.boolean(),
});

export type TeamActivityData = z.infer<typeof teamActivityDataSchema>;
