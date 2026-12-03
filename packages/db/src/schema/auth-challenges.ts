import { index, jsonb, pgTable, text, timestamp, uuid } from 'drizzle-orm/pg-core';

import { authChallengeKind, authChallengePurpose } from './enums';
import { owners } from './owners';

/**
 * Short-lived, single-use WebAuthn challenges. Consumption is an atomic update
 * of consumedAt; the ceremony row is kept only long enough for audit. The
 * purpose plus context bind the ceremony to an account, a use and (for admin
 * unlock) the exact session it may unlock; none of that is returned to the
 * browser.
 */
export const authChallenges = pgTable(
  'auth_challenges',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    ownerId: uuid('owner_id').references(() => owners.id, { onDelete: 'cascade' }),
    kind: authChallengeKind('kind').notNull(),
    purpose: authChallengePurpose('purpose'),
    challenge: text('challenge').notNull(),
    options: jsonb('options').$type<Record<string, unknown>>().notNull().default({}),
    /** Server-only ceremony binding (bootstrap id or session id); never sent to the browser. */
    context: jsonb('context').$type<Record<string, unknown>>().notNull().default({}),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
    consumedAt: timestamp('consumed_at', { withTimezone: true }),
  },
  (table) => [index('auth_challenges_expires_at_idx').on(table.expiresAt)],
);

export type AuthChallenge = typeof authChallenges.$inferSelect;
export type NewAuthChallenge = typeof authChallenges.$inferInsert;
