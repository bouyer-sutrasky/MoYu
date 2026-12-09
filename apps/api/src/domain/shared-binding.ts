import { and, eq, isNull, sql } from 'drizzle-orm';

import { repositories, type Database, type DatabaseTransaction } from '@moyu/db';

import { ApiProblem } from '../lib/errors';

export interface PendingBindingRow {
  id: string;
  fullName: string;
  organizationId: string | null;
  pendingOrganizationId: string | null;
  pendingBindingToken: string | null;
  pendingBindingStartedAt: Date | null;
}

/**
 * A pending marker only occupies the organisation while its attempt can still
 * run. `SHARED_BINDING_CLAIM_TTL_MS` is validated to exceed the maximum attempt
 * duration, so an expired marker belongs to a dead or superseded attempt.
 */
export function pendingBindingIsLive(
  row: Pick<PendingBindingRow, 'pendingBindingToken' | 'pendingBindingStartedAt'>,
  ttlMs: number,
  now = new Date(),
): boolean {
  return (
    row.pendingBindingToken !== null &&
    row.pendingBindingStartedAt !== null &&
    now.getTime() - row.pendingBindingStartedAt.getTime() < ttlMs
  );
}

/**
 * Proves this request still owns the binding and restarts the takeover window.
 *
 * The row lock is taken first, so a renewal that queued behind a cleanup is
 * decided after that cleanup committed. The deadline is then evaluated by the
 * database with `statement_timestamp()` of the update statement — which runs
 * after the lock was acquired — so a renewal that waited past the TTL cannot
 * succeed using the time from before the wait. Returns false when this request
 * no longer owns a live claim.
 */
export async function renewBindingClaim(
  database: Database,
  repositoryId: string,
  token: string,
  ttlMs: number,
): Promise<boolean> {
  return database.transaction(async (transaction) => {
    const [observed] = await transaction
      .select({ token: repositories.pendingBindingToken })
      .from(repositories)
      .where(eq(repositories.id, repositoryId))
      .for('update');
    if (observed?.token !== token) return false;
    const [renewed] = await transaction
      .update(repositories)
      .set({ pendingBindingStartedAt: sql`statement_timestamp()` })
      .where(
        and(
          eq(repositories.id, repositoryId),
          eq(repositories.pendingBindingToken, token),
          sql`${repositories.pendingBindingStartedAt} > statement_timestamp() - (${ttlMs} * interval '1 millisecond')`,
        ),
      )
      .returning({ id: repositories.id });
    return Boolean(renewed);
  });
}

/**
 * Releases one inactive pending marker under the caller's organisation lock.
 *
 * The row is re-read with `FOR UPDATE` so a concurrent renewal either finishes
 * first (then this call sees a live claim and refuses) or waits until the clear
 * commits (then it finds no token and fails). The clear itself is conditional on
 * the observed token and timestamp, so a row that changed is re-evaluated
 * instead of being cleared blindly.
 */
/** `released` clears an expired marker; `occupied` reports a live claim. */
export type ReleaseExpiredClaimResult =
  | { released: true }
  | { released: false; occupiedBy: string };

export async function releaseExpiredBindingClaim(
  transaction: DatabaseTransaction,
  repositoryId: string,
  organizationId: string,
  ttlMs: number,
): Promise<ReleaseExpiredClaimResult> {
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const [observed] = await transaction
      .select({
        id: repositories.id,
        fullName: repositories.fullName,
        pendingOrganizationId: repositories.pendingOrganizationId,
        pendingBindingToken: repositories.pendingBindingToken,
        pendingBindingStartedAt: repositories.pendingBindingStartedAt,
      })
      .from(repositories)
      .where(eq(repositories.id, repositoryId))
      .for('update');
    if (!observed || observed.pendingOrganizationId !== organizationId) {
      return { released: true };
    }
    // A row upgraded from 0041 may carry an organisation marker without a token
    // or start time. It cannot be a live attempt, so it is cleared rather than
    // reported as released while still blocking later binds and confirmations.
    const complete =
      observed.pendingBindingToken !== null && observed.pendingBindingStartedAt !== null;
    if (complete && pendingBindingIsLive(observed, ttlMs)) {
      return { released: false, occupiedBy: observed.fullName };
    }
    // The `FOR UPDATE` above already excludes a concurrent renewal, but keep the
    // observed values in the predicate: if anything still changed the row, the
    // update affects nothing and the condition is re-evaluated from fresh data.
    const [cleared] = await transaction
      .update(repositories)
      .set({
        pendingOrganizationId: null,
        pendingBindingToken: null,
        pendingBindingStartedAt: null,
        updatedAt: new Date(),
      })
      .where(
        and(
          eq(repositories.id, repositoryId),
          eq(repositories.pendingOrganizationId, organizationId),
          observed.pendingBindingToken === null
            ? isNull(repositories.pendingBindingToken)
            : eq(repositories.pendingBindingToken, observed.pendingBindingToken),
          observed.pendingBindingStartedAt === null
            ? isNull(repositories.pendingBindingStartedAt)
            : eq(repositories.pendingBindingStartedAt, observed.pendingBindingStartedAt),
        ),
      )
      .returning({ id: repositories.id });
    if (cleared) return { released: true };
  }
  throw ApiProblem.conflict('该组织的共享仓库绑定状态持续变化，请稍后重试');
}
