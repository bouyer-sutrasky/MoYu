import { sql } from 'drizzle-orm';
import { bigint, index, pgTable, text, timestamp, uniqueIndex, uuid } from 'drizzle-orm/pg-core';

import { accountRole } from './enums';
import { owners } from './owners';

/**
 * One shared organisation. The five fixed accounts are members and share the
 * repositories bound to this row; a repository row is reused rather than copied
 * per account, so the existing runtime instance keeps serving everyone.
 *
 * `githubOrgLogin`/`githubOrgId` are filled by an administrator binding the
 * target repository. They are the server-verified GitHub identity, never a name
 * supplied by the browser.
 */
export const organizations = pgTable(
  'organizations',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    /** Display name shown in the workbench, e.g. `back in panheadGG`. */
    displayName: text('display_name').notNull(),
    githubOrgLogin: text('github_org_login'),
    githubOrgId: bigint('github_org_id', { mode: 'number' }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    uniqueIndex('organizations_display_name_uq').on(table.displayName),
    uniqueIndex('organizations_github_org_id_uq')
      .on(table.githubOrgId)
      .where(sql`${table.githubOrgId} is not null`),
  ],
);

export type Organization = typeof organizations.$inferSelect;
export type NewOrganization = typeof organizations.$inferInsert;

/**
 * Active organisation membership. Repository access is derived from
 * `repositories.organization_id` plus this row, so granting or removing a
 * member takes effect on the next request without rewriting repository rows.
 */
export const organizationMembers = pgTable(
  'organization_members',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    organizationId: uuid('organization_id')
      .notNull()
      .references(() => organizations.id, { onDelete: 'cascade' }),
    ownerId: uuid('owner_id')
      .notNull()
      .references(() => owners.id, { onDelete: 'cascade' }),
    role: accountRole('role').notNull().default('member'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    uniqueIndex('organization_members_org_owner_uq').on(table.organizationId, table.ownerId),
    index('organization_members_owner_idx').on(table.ownerId),
  ],
);

export type OrganizationMember = typeof organizationMembers.$inferSelect;
export type NewOrganizationMember = typeof organizationMembers.$inferInsert;
