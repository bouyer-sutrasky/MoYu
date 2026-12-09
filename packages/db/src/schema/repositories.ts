import { sql } from 'drizzle-orm';
import {
  bigint,
  check,
  integer,
  jsonb,
  pgTable,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from 'drizzle-orm/pg-core';

import { repositoryStatus } from './enums';
import { organizations } from './organizations';
import { owners } from './owners';

export const repositories = pgTable(
  'repositories',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    /**
     * The account that added the repository. Kept for personal repositories and
     * historical attribution; organisation access is granted by
     * `organizationId` plus `organization_members`, not by this column.
     */
    ownerId: uuid('owner_id')
      .notNull()
      .references(() => owners.id, { onDelete: 'cascade' }),
    /**
     * When set, every active member of that organisation may use this same
     * repository row and its one runtime instance. Null keeps the original
     * personal-repository scope. It is only written once the supervisor has
     * confirmed the App broker handshake, so member access never opens early.
     */
    organizationId: uuid('organization_id').references(() => organizations.id, {
      onDelete: 'set null',
    }),
    /**
     * An organisation binding in progress: the runtime is being re-provisioned
     * as shared and the broker handshake is not confirmed yet. Member access is
     * derived from `organizationId`, which stays null while this is set, so a
     * pending or failed binding never exposes the repository. The supervisor
     * reads this column only to prepare the shared credential boundary.
     */
    pendingOrganizationId: uuid('pending_organization_id').references(() => organizations.id, {
      onDelete: 'set null',
    }),
    /**
     * Identifies the single binding attempt that claimed the pending marker.
     * Confirmation and rollback are scoped to it, so a duplicate or losing
     * request can never clear the state of the attempt that owns the switch.
     */
    pendingBindingToken: uuid('pending_binding_token'),
    /** When the owning attempt claimed the marker; older markers are reclaimable. */
    pendingBindingStartedAt: timestamp('pending_binding_started_at', { withTimezone: true }),
    fullName: text('full_name').notNull(),
    githubRepositoryId: bigint('github_repository_id', { mode: 'number' }),
    defaultBranch: text('default_branch').notNull().default('main'),
    /** Loopback Bridge endpoint for this repository's runtime instance. */
    bridgeUrl: text('bridge_url'),
    /** Name of the environment reference that holds the Bridge machine token, never the token itself. */
    bridgeCredentialRef: text('bridge_credential_ref'),
    /**
     * SHA-256 of this repository's machine callback token. The Bridge proves its
     * repository by presenting that token; a token from another repository is
     * rejected even though the platform route itself is shared.
     */
    bridgeCallbackTokenHash: text('bridge_callback_token_hash'),
    /**
     * Repository-specific review check commands, or null to use the host
     * supervisor's REVIEW_CHECK_COMMANDS default. The supervisor reads this
     * column directly; the platform never forwards commands through the control
     * API. Keeping the shape check in PostgreSQL means a manually edited row
     * cannot silently become an empty (skip checks) configuration.
     */
    checkCommands: jsonb('check_commands').$type<string[]>(),
    status: repositoryStatus('status').notNull().default('provisioning'),
    /**
     * Repository removal lifecycle. The row is retained so historical tasks and
     * conversations keep their foreign keys; `removedAt` hides it from the
     * workbench and `deletionState` makes progress/retry observable.
     */
    deletionState: text('deletion_state').notNull().default('none'),
    /** Current removal operation; late results for an older operation are ignored. */
    deletionOperationId: uuid('deletion_operation_id'),
    deletionDetail: text('deletion_detail'),
    deletionAttempts: integer('deletion_attempts').notNull().default(0),
    deletionStartedAt: timestamp('deletion_started_at', { withTimezone: true }),
    deletionFinishedAt: timestamp('deletion_finished_at', { withTimezone: true }),
    removedAt: timestamp('removed_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    uniqueIndex('repositories_full_name_uq').on(table.fullName),
    uniqueIndex('repositories_github_id_uq')
      .on(table.githubRepositoryId)
      .where(sql`${table.githubRepositoryId} is not null`),
    check(
      'repositories_check_commands_shape',
      sql`${table.checkCommands} is null or (jsonb_typeof(${table.checkCommands}) = 'array' and jsonb_array_length(${table.checkCommands}) between 1 and 8)`,
    ),
    check(
      'repositories_deletion_state_check',
      sql`${table.deletionState} in ('none', 'deleting', 'failed', 'removed')`,
    ),
  ],
);

export type Repository = typeof repositories.$inferSelect;
export type NewRepository = typeof repositories.$inferInsert;
