import { and, eq, gt } from 'drizzle-orm';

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
 * The update is conditional on the claim still being inside its TTL, so an
 * expired claim can never be renewed back to life. The `UPDATE` takes the same
 * row lock as the expired-claim cleanup, which makes the two mutually exclusive
 * for one row: whichever runs first decides, and the other observes its result.
 * Returns false when this request no longer owns a live claim.
 */
export async function renewBindingClaim(
  database: Database,
  repositoryId: string,
  token: string,
  ttlMs: number,
): Promise<boolean> {
  const now = new Date();
  const [renewed] = await database
    .update(repositories)
    .set({ pendingBindingStartedAt: now })
    .where(
      and(
        eq(repositories.id, repositoryId),
        eq(repositories.pendingBindingToken, token),
        gt(repositories.pendingBindingStartedAt, new Date(now.getTime() - ttlMs)),
      ),
    )
    .returning({ id: repositories.id });
  return Boolean(renewed);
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
      .where(
        and(
          eq(repositories.id, repositoryId),
          eq(repositories.pendingOrganizationId, organizationId),
        ),
      )
      .for('update');
    if (!observed) return { released: true };
    if (pendingBindingIsLive(observed, ttlMs)) {
      return { released: false, occupiedBy: observed.fullName };
    }
    if (observed.pendingBindingToken === null || observed.pendingBindingStartedAt === null) {
      return { released: true };
    }
    // `FOR UPDATE` above already excludes a concurrent renewal, but keep the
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
          eq(repositories.pendingBindingToken, observed.pendingBindingToken),
          eq(repositories.pendingBindingStartedAt, observed.pendingBindingStartedAt),
        ),
      )
      .returning({ id: repositories.id });
    if (cleared) return { released: true };
  }
  throw ApiProblem.conflict('该组织的共享仓库绑定状态持续变化，请稍后重试');
}
