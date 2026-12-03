import { asc, eq, inArray, sql } from 'drizzle-orm';

import type { Database } from './client';
import { passkeyCredentials } from './schema/credentials';
import { owners, type Owner } from './schema/owners';

/**
 * The fixed organisation roster. The server owns this list; the login page never
 * renders it. `loginName` is the exact display spelling the interface keeps.
 */
export interface FixedAccountSeed {
  loginName: string;
  role: 'admin' | 'member';
}

export const ADMIN_LOGIN_NAME = 'sutrasky';

export const FIXED_ACCOUNTS: readonly FixedAccountSeed[] = [
  { loginName: 'sutrasky', role: 'admin' },
  { loginName: 'Xero-Blip', role: 'member' },
  { loginName: 'IceLindesy666', role: 'member' },
  { loginName: 'Rikkanary', role: 'member' },
  { loginName: 'okarinQAQ', role: 'member' },
];

/** Case and leading/trailing whitespace are the only normalisation. */
export function normalizeLoginName(value: string): string {
  return value.trim().toLowerCase();
}

export function findFixedAccount(loginName: string): FixedAccountSeed | undefined {
  const normalized = normalizeLoginName(loginName);
  return FIXED_ACCOUNTS.find((account) => normalizeLoginName(account.loginName) === normalized);
}

export interface AccountMigrationCandidate {
  id: string;
  displayName: string;
  createdAt: Date;
}

/**
 * Raised when a legacy database has more than one plausible owner to map onto
 * the administrator account. The transaction rolls back and the operator must
 * choose, so no history is silently attributed to the wrong person.
 */
export class AmbiguousAccountMigrationError extends Error {
  constructor(readonly candidates: readonly AccountMigrationCandidate[]) {
    super(
      'Multiple unmapped owner rows exist; choose which one becomes sutrasky before seeding accounts',
    );
    this.name = 'AmbiguousAccountMigrationError';
  }
}

export interface AccountMigrationOptions {
  /**
   * Explicit legacy owner UUID to become `sutrasky`. Required when more than one
   * unmapped owner exists; the remaining rows are preserved untouched with their
   * UUIDs, credentials, repositories and history.
   */
  adminOwnerId?: string;
}

export interface AccountMigrationResult {
  created: string[];
  existing: string[];
  mappedLegacyOwnerId: string | null;
  /** Legacy owner rows left without a login name because another row was chosen. */
  unmappedLegacyOwnerIds: string[];
}

export const ACCOUNT_MIGRATION_LOCK_KEY = 918_273_649;

function toCandidate(row: Owner): AccountMigrationCandidate {
  return { id: row.id, displayName: row.displayName, createdAt: row.createdAt };
}

/**
 * Repeatable account seed and legacy migration.
 *
 * - An empty database receives the five fixed accounts.
 * - A legacy database with exactly one owner that has no login name maps that
 *   row onto `sutrasky` in place, preserving its UUID, credentials, repositories
 *   and history.
 * - Two or more unmapped owners are ambiguous: the call throws before writing,
 *   unless `adminOwnerId` explicitly selects the administrator. The other rows
 *   stay untouched and keep their history.
 * - Re-running never reactivates a disabled account and never duplicates one.
 */
export async function migrateAccounts(
  database: Database,
  options: AccountMigrationOptions = {},
): Promise<AccountMigrationResult> {
  return database.transaction(async (transaction) => {
    await transaction.execute(
      sql`select pg_advisory_xact_lock(${ACCOUNT_MIGRATION_LOCK_KEY}::bigint)`,
    );

    const rows = await transaction.select().from(owners);
    const byLoginName = new Map(
      rows
        .filter((row) => row.loginNameNormalized !== null)
        .map((row) => [row.loginNameNormalized as string, row]),
    );

    const unmapped = rows.filter((row) => row.loginNameNormalized === null);
    let mappedLegacyOwnerId: string | null = null;

    if (!byLoginName.has(ADMIN_LOGIN_NAME)) {
      let chosen: Owner | undefined;
      if (options.adminOwnerId) {
        chosen = unmapped.find((row) => row.id === options.adminOwnerId);
        if (!chosen) {
          throw new Error(
            `adminOwnerId ${options.adminOwnerId} is not an unmapped owner row; nothing was written`,
          );
        }
      } else if (unmapped.length === 1) {
        chosen = unmapped[0];
      } else if (unmapped.length > 1) {
        throw new AmbiguousAccountMigrationError(unmapped.map(toCandidate));
      }

      if (chosen) {
        const [mapped] = await transaction
          .update(owners)
          .set({
            displayName: ADMIN_LOGIN_NAME,
            loginName: ADMIN_LOGIN_NAME,
            loginNameNormalized: ADMIN_LOGIN_NAME,
            role: 'admin',
            updatedAt: sql`now()`,
          })
          .where(eq(owners.id, chosen.id))
          .returning();
        if (!mapped) {
          throw new Error('legacy owner mapping returned no row');
        }
        mappedLegacyOwnerId = mapped.id;
        byLoginName.set(ADMIN_LOGIN_NAME, mapped);
      }
    }

    const created: string[] = [];
    const existing: string[] = [];
    for (const account of FIXED_ACCOUNTS) {
      const normalized = normalizeLoginName(account.loginName);
      const current = byLoginName.get(normalized);
      if (current) {
        existing.push(account.loginName);
        continue;
      }
      const [inserted] = await transaction
        .insert(owners)
        .values({
          displayName: account.loginName,
          loginName: account.loginName,
          loginNameNormalized: normalized,
          role: account.role,
        })
        .returning();
      if (!inserted) {
        throw new Error(`account insert returned no row for ${account.loginName}`);
      }
      byLoginName.set(normalized, inserted);
      created.push(account.loginName);
    }

    const unmappedLegacyOwnerIds = unmapped
      .filter((row) => row.id !== mappedLegacyOwnerId)
      .map((row) => row.id);
    if (unmappedLegacyOwnerIds.length > 0) {
      // Preserve UUIDs, credentials, repositories and history, but close the
      // rows that no fixed login name represents. Session resolution and SSE
      // liveness require an active, mapped account.
      await transaction
        .update(owners)
        .set({ status: 'disabled', updatedAt: sql`now()` })
        .where(inArray(owners.id, unmappedLegacyOwnerIds));
    }

    return {
      created,
      existing,
      mappedLegacyOwnerId,
      unmappedLegacyOwnerIds,
    };
  });
}

export async function findAccountByLoginName(
  database: Database,
  loginName: string,
): Promise<Owner | null> {
  const normalized = normalizeLoginName(loginName);
  if (!normalized) {
    return null;
  }
  const [row] = await database
    .select()
    .from(owners)
    .where(eq(owners.loginNameNormalized, normalized))
    .limit(1);
  return row ?? null;
}

/**
 * The administrator row referenced by deployment-level configuration (the
 * configured repository and the legacy owner CLI). Falls back to the oldest row
 * for pre-migration databases and tests that only create a bare owner.
 */
export async function findAdminOwner(database: Pick<Database, 'select'>): Promise<Owner | null> {
  const [admin] = await database
    .select()
    .from(owners)
    .where(eq(owners.role, 'admin'))
    .orderBy(asc(owners.createdAt))
    .limit(1);
  if (admin) {
    return admin;
  }
  const [first] = await database.select().from(owners).orderBy(asc(owners.createdAt)).limit(1);
  return first ?? null;
}

/** Counts every credential ever registered, including revoked ones. */
export async function countAllCredentials(database: Database, ownerId: string): Promise<number> {
  const [row] = await database
    .select({ count: sql<number>`count(*)::int` })
    .from(passkeyCredentials)
    .where(eq(passkeyCredentials.ownerId, ownerId));
  return row?.count ?? 0;
}
