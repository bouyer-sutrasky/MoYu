import { z } from 'zod';

import { isoTimestampSchema, uuidSchema } from './common';
import { modelSelectionSchema } from './tasks';

/** `publishing` means the remote outcome is still being confirmed, not "failed". */
export const publicationStateSchema = z.enum(['publishing', 'published', 'failed']);

export type PublicationState = z.infer<typeof publicationStateSchema>;

/**
 * Confirms a private requirement snapshot and publishes it to the bound
 * organisation repository. `clientRequestId` is the idempotency key: the same
 * key with the same payload returns the original publication, a different
 * payload is a 409. The repository id must be the one bound to the organisation.
 */
export const publishTaskInputSchema = z
  .object({
    repositoryId: uuidSchema,
    clientRequestId: z.string().trim().min(1).max(128),
    title: z.string().trim().min(1).max(256),
    body: z.string().min(1).max(60_000),
    baseBranch: z.string().trim().min(1).max(255),
    model: modelSelectionSchema.nullable().optional(),
    /** Private discussion task the snapshot came from, when published after 先讨论. */
    sourceConversationId: uuidSchema.nullable().optional(),
  })
  .strict();

export type PublishTaskInput = z.infer<typeof publishTaskInputSchema>;

/**
 * The private status of one publish request. It never contains the snapshot
 * body, attachments or messages; only the published Issue identity and the
 * private task the account may open.
 */
export const publicationSummarySchema = z.object({
  id: uuidSchema,
  organizationId: uuidSchema,
  repositoryId: uuidSchema,
  state: publicationStateSchema,
  issue: z
    .object({
      /** GitHub's numeric Issue database id, filled once GitHub answered. */
      id: z.number().int().positive().nullable(),
      number: z.number().int().positive(),
      url: z.string().url(),
    })
    .nullable(),
  /** Discussion task the snapshot came from, when published after 先讨论. */
  sourceConversationId: uuidSchema.nullable(),
  /** Private task created after the Issue exists; owner-only, like the conversation. */
  conversationId: uuidSchema.nullable(),
  taskId: uuidSchema.nullable(),
  /** Confirmable failure only; while publishing the outcome is unknown. */
  error: z.string().nullable(),
  retryable: z.boolean(),
  attempts: z.number().int().nonnegative(),
  createdAt: isoTimestampSchema,
  updatedAt: isoTimestampSchema,
});

export type PublicationSummary = z.infer<typeof publicationSummarySchema>;

export const publicationDataSchema = z.object({
  publication: publicationSummarySchema,
});

export type PublicationData = z.infer<typeof publicationDataSchema>;

export const publicationListQuerySchema = z.object({
  repositoryId: uuidSchema.optional(),
  /** Lets a refreshed browser reconcile a request whose response it never saw. */
  clientRequestId: z.string().trim().min(1).max(128).optional(),
  limit: z.coerce.number().int().min(1).max(50).optional(),
});

export type PublicationListQuery = z.infer<typeof publicationListQuerySchema>;

export const publicationListDataSchema = z.object({
  publications: z.array(publicationSummarySchema),
});

export type PublicationListData = z.infer<typeof publicationListDataSchema>;

/**
 * The editable starting snapshot for publishing a private discussion. It is
 * compiled from every requirement message plus the latest Superagent result, so
 * a final "按刚才的方案做" reply cannot drop earlier confirmed requirements.
 */
export const publicationDraftDataSchema = z.object({
  draft: z.object({
    title: z.string().min(1).max(256),
    body: z.string().min(1).max(60_000),
    sourceConversationId: uuidSchema,
  }),
});

export type PublicationDraftData = z.infer<typeof publicationDraftDataSchema>;
