import { and, eq, isNull, sql } from 'drizzle-orm';

import {
  bootstrapCodes,
  findAccountByLoginName,
  findAdminOwner,
  owners,
  passkeyCredentials,
  sessions,
  type BootstrapCode,
  type Database,
  type Owner,
} from '@moyu/db';

import { ApiProblem } from '../lib/errors';
import { lockAuthState } from './locks';
import { generateBootstrapCode, hashSecret, normalizeBootstrapCode, randomToken } from './crypto';

export interface OwnerAuthState {
  /** Administrator row, or the oldest row for a pre-migration database. */
  owner: Owner | null;
  activeCredentialCount: number;
  initialized: boolean;
  setupOpen: boolean;
  recoveryOpen: boolean;
}

async function activeCredentialCountFor(
  database: Pick<Database, 'select'>,
  ownerId: string,
): Promise<number> {
  const [row] = await database
    .select({ count: sql<number>`count(*)::int` })
    .from(passkeyCredentials)
    .where(and(eq(passkeyCredentials.ownerId, ownerId), isNull(passkeyCredentials.revokedAt)));
  return row?.count ?? 0;
}

async function everRegisteredCredentialCount(
  database: Pick<Database, 'select'>,
  ownerId: string,
): Promise<number> {
  const [row] = await database
    .select({ count: sql<number>`count(*)::int` })
    .from(passkeyCredentials)
    .where(eq(passkeyCredentials.ownerId, ownerId));
  return row?.count ?? 0;
}

/**
 * Public administrator bootstrap state. The login page never uses this to list
 * accounts; the setup page uses it only to decide whether the first admin
 * credential or a recovery code is expected.
 */
export async function readOwnerAuthState(database: Database): Promise<OwnerAuthState> {
  const owner = await findAdminOwner(database);
  const activeCredentialCount = owner ? await activeCredentialCountFor(database, owner.id) : 0;
  const initialized = Boolean(owner);
  const everRegistered = owner ? await everRegisteredCredentialCount(database, owner.id) : 0;

  return {
    owner,
    activeCredentialCount,
    initialized,
    setupOpen: !owner || activeCredentialCount === 0,
    recoveryOpen: Boolean(owner) && activeCredentialCount === 0 && everRegistered > 0,
  };
}

export interface CreatedBootstrapCode {
  code: string;
  purpose: 'initial' | 'recovery' | 'enrollment';
  expiresAt: Date;
  account: Owner;
}

/**
 * Server-side binding-code entry point. It is only callable from the operator
 * CLI with a database connection; the web process never mints codes.
 *
 * - initial: the administrator has never registered a passkey.
 * - enrollment: a member voluntarily enables their first passkey.
 * - recovery: every passkey for that account is revoked; re-register one.
 */
async function insertBootstrapCode(
  executor: Pick<Database, 'select' | 'insert' | 'update'>,
  account: Owner,
  ttlMs: number,
): Promise<CreatedBootstrapCode> {
  const activeCredentialCount = await activeCredentialCountFor(executor, account.id);
  if (activeCredentialCount > 0) {
    throw ApiProblem.conflict(
      'This account already has an active passkey. Sign in and add another passkey from Settings.',
    );
  }

  const everRegistered = await everRegisteredCredentialCount(executor, account.id);
  let purpose: CreatedBootstrapCode['purpose'];
  if (account.role === 'admin' && everRegistered === 0) {
    purpose = 'initial';
  } else if (account.role !== 'admin' && everRegistered === 0) {
    purpose = 'enrollment';
  } else {
    purpose = 'recovery';
  }

  // A newly printed code supersedes this account's older unused codes and
  // outstanding registration tokens only; other accounts keep their codes.
  await executor
    .update(bootstrapCodes)
    .set({ expiresAt: sql`clock_timestamp()` })
    .where(
      and(
        eq(bootstrapCodes.ownerId, account.id),
        isNull(bootstrapCodes.consumedAt),
        isNull(bootstrapCodes.completedAt),
      ),
    );
  await executor
    .update(bootstrapCodes)
    .set({ tokenExpiresAt: sql`clock_timestamp()` })
    .where(and(eq(bootstrapCodes.ownerId, account.id), isNull(bootstrapCodes.completedAt)));

  const code = generateBootstrapCode();
  const expiresAt = new Date(Date.now() + ttlMs);
  await executor.insert(bootstrapCodes).values({
    purpose,
    codeHash: hashSecret(normalizeBootstrapCode(code)),
    ownerId: account.id,
    expiresAt,
  });

  return { code, purpose, expiresAt, account };
}

/**
 * Server-side binding-code entry point. It is only callable from the operator
 * CLI with a database connection; the web process never mints codes.
 *
 * - initial: the administrator has never registered a passkey.
 * - enrollment: a member voluntarily enables their first passkey.
 * - recovery: every passkey for that account is revoked; re-register one.
 */
export async function createBootstrapCode(
  database: Database,
  ttlMs: number,
  options: { loginName?: string } = {},
): Promise<CreatedBootstrapCode> {
  const requestedName = options.loginName?.trim();
  const loginName = requestedName || 'sutrasky';
  const resolved = await findAccountByLoginName(database, loginName);
  // Only the default lookup may fall back to the legacy primary owner. An
  // explicit --account with a typo must not mint a code for the administrator.
  const account = resolved ?? (requestedName ? null : await findAdminOwner(database));
  if (!account) {
    throw ApiProblem.notFound('No matching account exists; seed accounts before creating a code');
  }
  if (account.status !== 'active') {
    throw ApiProblem.conflict('This account is disabled; enable it before creating a binding code');
  }

  return database.transaction(async (transaction) => {
    // The same lock that serialises credential registration, revocation and
    // login-policy changes also serialises code issuance for this account.
    await lockAuthState(transaction);
    const [current] = await transaction
      .select()
      .from(owners)
      .where(eq(owners.id, account.id))
      .limit(1);
    if (!current || current.status !== 'active') {
      throw ApiProblem.conflict('This account is no longer active');
    }
    return insertBootstrapCode(transaction, current, ttlMs);
  });
}

export interface AccountRecoveryResult {
  account: Owner;
  revokedCredentialIds: string[];
  revokedSessionIds: string[];
  code: CreatedBootstrapCode;
}

/**
 * Operator-directed recovery for an account whose device or passkey is lost.
 *
 * The database still marks the lost credential active, so `auth:bootstrap`
 * correctly refuses to mint a code. This explicit command revokes the account's
 * active credentials and every live session in one transaction, then issues a
 * recovery code for the same account. History is never deleted.
 */
export async function recoverAccountAccess(
  database: Database,
  ttlMs: number,
  options: { loginName: string },
): Promise<AccountRecoveryResult> {
  const account = await findAccountByLoginName(database, options.loginName);
  if (!account) {
    throw ApiProblem.notFound('No matching account exists; check the login name');
  }
  if (account.status !== 'active') {
    throw ApiProblem.conflict('This account is disabled; enable it before recovery');
  }

  return database.transaction(async (transaction) => {
    await lockAuthState(transaction);
    const [current] = await transaction
      .select()
      .from(owners)
      .where(eq(owners.id, account.id))
      .limit(1);
    if (!current || current.status !== 'active') {
      throw ApiProblem.conflict('This account is no longer active');
    }

    const revokedCredentials = await transaction
      .update(passkeyCredentials)
      .set({ revokedAt: sql`now()` })
      .where(and(eq(passkeyCredentials.ownerId, current.id), isNull(passkeyCredentials.revokedAt)))
      .returning({ id: passkeyCredentials.id });
    const revokedSessions = await transaction
      .update(sessions)
      .set({ revokedAt: sql`now()`, adminUnlockedAt: null })
      .where(and(eq(sessions.ownerId, current.id), isNull(sessions.revokedAt)))
      .returning({ id: sessions.id });

    const code = await insertBootstrapCode(transaction, current, ttlMs);
    return {
      account: current,
      revokedCredentialIds: revokedCredentials.map((row) => row.id),
      revokedSessionIds: revokedSessions.map((row) => row.id),
      code,
    };
  });
}

export interface ExchangedBootstrapCode {
  row: BootstrapCode;
  token: string;
  registrationExpiresAt: Date;
  account: Owner;
}

/**
 * Atomically consumes the printed code and issues a registration-only token.
 * The token cannot be used as a login session; it only authorises one
 * registration ceremony for the account the code was minted for.
 */
export async function exchangeBootstrapCode(
  database: Database,
  input: { code: string; ttlMs: number; requestIp?: string | null },
): Promise<ExchangedBootstrapCode> {
  const normalized = normalizeBootstrapCode(input.code);
  if (normalized.length !== 12) {
    throw ApiProblem.unauthorized('Invalid or expired binding code');
  }

  return database.transaction(async (transaction) => {
    // Reissue and recovery invalidate outstanding codes/tokens under this same
    // lock. Holding it across consumption and token issuance means an exchange
    // either finishes first and is then invalidated, or runs after the code was
    // invalidated and cannot mint a token.
    await lockAuthState(transaction);

    const [row] = await transaction
      .update(bootstrapCodes)
      .set({ consumedAt: sql`now()` })
      .where(
        and(
          eq(bootstrapCodes.codeHash, hashSecret(normalized)),
          isNull(bootstrapCodes.consumedAt),
          sql`${bootstrapCodes.expiresAt} > clock_timestamp()`,
        ),
      )
      .returning();

    if (!row) {
      throw ApiProblem.unauthorized('Invalid or expired binding code');
    }

    // Legacy `initial` rows created before accounts existed had no owner id.
    const account = row.ownerId
      ? (await transaction.select().from(owners).where(eq(owners.id, row.ownerId)).limit(1)).at(0)
      : await findAdminOwner(transaction);
    if (!account) {
      throw ApiProblem.unauthorized('Binding code is not bound to an account');
    }
    if (account.status !== 'active') {
      throw ApiProblem.unauthorized('This account is disabled');
    }
    if (row.purpose === 'initial' && account.role !== 'admin') {
      throw ApiProblem.conflict('Only the administrator uses the initial binding entry');
    }
    if ((await activeCredentialCountFor(transaction, account.id)) > 0) {
      throw ApiProblem.conflict('This account already has an active passkey');
    }

    const token = randomToken(32);
    const registrationExpiresAt = new Date(Date.now() + input.ttlMs);
    const [updated] = await transaction
      .update(bootstrapCodes)
      .set({
        tokenHash: hashSecret(token),
        tokenExpiresAt: registrationExpiresAt,
        requestIp: input.requestIp ?? null,
        ownerId: account.id,
      })
      .where(
        and(
          eq(bootstrapCodes.id, row.id),
          isNull(bootstrapCodes.completedAt),
          // A newer reissue/recovery in another process may already have set a
          // past token expiry; never overwrite that invalidation.
          sql`(${bootstrapCodes.tokenExpiresAt} is null or ${bootstrapCodes.tokenExpiresAt} > clock_timestamp())`,
        ),
      )
      .returning();

    if (!updated) {
      throw ApiProblem.conflict('Binding code was already completed or invalidated');
    }

    return { row: updated, token, registrationExpiresAt, account };
  });
}

export async function resolveBootstrapToken(
  database: Pick<Database, 'select'>,
  token: string,
): Promise<BootstrapCode | null> {
  if (!token) {
    return null;
  }
  const [row] = await database
    .select()
    .from(bootstrapCodes)
    .where(
      and(
        eq(bootstrapCodes.tokenHash, hashSecret(token)),
        sql`${bootstrapCodes.consumedAt} is not null`,
        isNull(bootstrapCodes.completedAt),
        sql`${bootstrapCodes.tokenExpiresAt} > clock_timestamp()`,
      ),
    )
    .limit(1);
  return row ?? null;
}

export async function completeBootstrapCode(
  database: Database,
  bootstrapCodeId: string,
): Promise<void> {
  await database
    .update(bootstrapCodes)
    .set({ completedAt: sql`now()` })
    .where(and(eq(bootstrapCodes.id, bootstrapCodeId), isNull(bootstrapCodes.completedAt)));
}
