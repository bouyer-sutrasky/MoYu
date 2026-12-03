import { sql } from 'drizzle-orm';
import { boolean, pgTable, text, timestamp, uniqueIndex, uuid } from 'drizzle-orm/pg-core';

import { accountRole, accountStatus } from './enums';

/**
 * One row per fixed organisation account. The UUID is the durable identity used
 * by credentials, sessions, repositories and conversations; login names are a
 * mutable display spelling plus a unique normalized lookup key.
 *
 * Legacy databases have a single owner without a login name. The account
 * migration (`auth:migrate`) maps that row onto `sutrasky` in place so its
 * passkeys, personal repositories and history keep their UUID.
 */
export const owners = pgTable(
  'owners',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    displayName: text('display_name').notNull(),
    /** Display spelling of the login name, e.g. `Xero-Blip`. Null only before migration. */
    loginName: text('login_name'),
    /** `trim().toLowerCase()` of the login name; the only value used for lookup. */
    loginNameNormalized: text('login_name_normalized'),
    role: accountRole('role').notNull().default('member'),
    status: accountStatus('status').notNull().default('active'),
    /** When true, typing this name alone no longer creates a session. */
    loginVerificationRequired: boolean('login_verification_required').notNull().default(false),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    uniqueIndex('owners_login_name_normalized_uq')
      .on(table.loginNameNormalized)
      .where(sql`${table.loginNameNormalized} is not null`),
  ],
);

export type Owner = typeof owners.$inferSelect;
export type NewOwner = typeof owners.$inferInsert;
