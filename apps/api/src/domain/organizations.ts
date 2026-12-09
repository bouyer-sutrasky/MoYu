import { randomUUID } from 'node:crypto';

import { and, eq, inArray, ne, or, sql } from 'drizzle-orm';

import type {
  OrganizationData,
  OrganizationSummary,
  RepositoryStatus,
  TeamActivityData,
} from '@moyu/contracts';
import {
  ensureDefaultOrganization,
  findOrganizationForMember,
  listOrganizationMembers,
  organizationPublications,
  organizations,
  owners,
  repositories,
  type Database,
  type Organization,
  type Repository,
  type OrganizationMember,
} from '@moyu/db';

import type { AuthContext } from '../auth/sessions';
import type { ApiConfig } from '../config';
import { readOrganizationRepositoryBinding } from '../github/repositories';
import { decodeCursorValue, encodeCursorValue } from '../lib/cursor';
import { ApiProblem } from '../lib/errors';
import { resolveBridgeCredentials } from '../runtime/bridge';
import { createSupervisorClient } from '../runtime/supervisor';
import { ensureConfiguredRepository } from './repositories';

const ACTIVITY_PAGE_DEFAULT = 30;
const ACTIVITY_PAGE_MAX = 100;

/** Loads the organisation and refuses non-members with a 404. */
export async function requireOrganizationMember(
  database: Database,
  organizationId: string,
  ownerId: string,
): Promise<{ organization: Organization; membership: OrganizationMember }> {
  const access = await findOrganizationForMember(database, organizationId, ownerId);
  if (!access) {
    throw ApiProblem.notFound('Organisation not found');
  }
  return access;
}

export async function findOrganizationBoundRepository(database: Database, organizationId: string) {
  const [repository] = await database
    .select()
    .from(repositories)
    .where(
      and(
        eq(repositories.organizationId, organizationId),
        sql`${repositories.deletionState} <> 'removed'`,
      ),
    )
    .orderBy(repositories.createdAt, repositories.id)
    .limit(1);
  return repository ?? null;
}

/**
 * The organisation projection shared by every member. It exposes only the fixed
 * roster, membership role and the one bound repository; no personal repository,
 * conversation or credential is included.
 */
export function organizationPublisherCapability(config: ApiConfig): {
  configured: boolean;
  login: string | null;
} {
  if (config.githubAppId && config.githubAppPrivateKeyPath) {
    return { configured: true, login: `${config.githubAppSlug ?? 'moyu-publisher'}[bot]` };
  }
  return { configured: false, login: null };
}

export async function toOrganizationSummary(
  config: ApiConfig,
  database: Database,
  organization: Organization,
  membership: OrganizationMember,
): Promise<OrganizationSummary> {
  const publisher = organizationPublisherCapability(config);
  const [repository, members] = await Promise.all([
    findOrganizationBoundRepository(database, organization.id),
    listOrganizationMembers(database, organization.id),
  ]);
  return {
    id: organization.id,
    displayName: organization.displayName,
    githubOrgLogin: organization.githubOrgLogin,
    githubOrgId: organization.githubOrgId,
    membershipRole: membership.role,
    members: members.map((member) => ({
      ownerId: member.ownerId,
      loginName: member.loginName,
      displayName: member.displayName,
      role: member.role === 'admin' ? 'admin' : 'member',
    })),
    repository: repository
      ? {
          id: repository.id,
          fullName: repository.fullName,
          githubRepositoryId: repository.githubRepositoryId,
          defaultBranch: repository.defaultBranch,
          status: repository.status as RepositoryStatus,
          publisher,
        }
      : null,
  };
}

/** Confirms the live Runtime latched shared-account mode before the database opens member access. */
async function confirmRuntimeSharedMode(config: ApiConfig, repository: Repository): Promise<void> {
  let credentials: { bridgeUrl: string; bridgeToken: string };
  try {
    credentials = resolveBridgeCredentials(config, repository);
  } catch (error) {
    throw ApiProblem.conflict(
      `无法解析该仓库的 Runtime 凭据，共享模式未确认：${error instanceof Error ? error.message : String(error)}`,
    );
  }
  let response: Response;
  try {
    response = await fetch(`${credentials.bridgeUrl.replace(/\/$/, '')}/bridge/v1/mode`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${credentials.bridgeToken}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({ sharedRepository: true }),
      signal: AbortSignal.timeout(5_000),
    });
  } catch {
    throw ApiProblem.conflict('无法连接 Runtime 确认共享模式；共享访问保持关闭');
  }
  const body = (await response.json().catch(() => null)) as { sharedRepository?: boolean } | null;
  if (!response.ok || body?.sharedRepository !== true) {
    throw ApiProblem.conflict('Runtime 未确认共享模式；共享访问保持关闭');
  }
}

/**
 * A pending marker only occupies the organisation while its attempt can still
 * run. `SHARED_BINDING_CLAIM_TTL_MS` is validated to exceed the maximum attempt
 * duration, so an expired marker belongs to a dead or superseded attempt and may
 * be cleared under the organisation lock.
 */
function pendingBindingIsLive(
  row: { pendingBindingToken: string | null; pendingBindingStartedAt: Date | null },
  ttlMs: number,
  now = new Date(),
): boolean {
  return (
    row.pendingBindingToken !== null &&
    row.pendingBindingStartedAt !== null &&
    now.getTime() - row.pendingBindingStartedAt.getTime() < ttlMs
  );
}

const PENDING_BINDING_CLEARED = {
  pendingOrganizationId: null,
  pendingBindingToken: null,
  pendingBindingStartedAt: null,
} as const;

/**
 * Proves this request still owns the binding and restarts the takeover window.
 * Returns false when another attempt reclaimed the marker, which must then be
 * treated as a lost attempt: no instance switch, no shared-mode write, no
 * modification of the taker's state.
 */
async function renewBindingClaim(
  database: Database,
  repositoryId: string,
  token: string,
): Promise<boolean> {
  const [renewed] = await database
    .update(repositories)
    .set({ pendingBindingStartedAt: new Date() })
    .where(and(eq(repositories.id, repositoryId), eq(repositories.pendingBindingToken, token)))
    .returning({ id: repositories.id });
  return Boolean(renewed);
}

export interface BindOrganizationRepositoryInput {
  config: ApiConfig;
  database: Database;
  auth: AuthContext;
  organizationId: string;
  fullName: string;
}

/**
 * Binds the shared target repository. Only an administrator whose current
 * session is passkey-unlocked reaches this function (the route uses the admin
 * guard), and the organisation role is re-read from the database so a demoted
 * account cannot bind through a stale session.
 *
 * GitHub is the identity authority: the repository owner must be an
 * organisation, and its numeric id is stored and compared on subsequent
 * bindings so a renamed login cannot redirect the shared repository.
 */
export async function bindOrganizationRepository(
  input: BindOrganizationRepositoryInput,
): Promise<OrganizationData> {
  const { config, database, auth, organizationId, fullName } = input;
  const access = await requireOrganizationMember(database, organizationId, auth.owner.id);
  if (auth.owner.role !== 'admin' || access.membership.role !== 'admin') {
    throw ApiProblem.forbidden('Administrator access is required');
  }

  const binding = await readOrganizationRepositoryBinding(config, fullName);
  const supervisor = createSupervisorClient(config);
  let boundRepositoryId: string | null = null;
  let switchPending = false;
  /**
   * Identifies the single switch this request owns. Confirmation and rollback
   * only ever touch the pending marker while it still carries this token, so a
   * duplicate or losing request cannot clear a binding someone else confirmed.
   */
  let attemptToken: string | null = null;

  // Preflight the shared configuration before writing anything: the supervisor
  // verifies the pinned identity and a live broker for this target while the
  // repository is still personal. A refusal therefore leaves the row, member
  // access and the running personal instance untouched.
  const preflightTarget = await database
    .select()
    .from(repositories)
    .where(eq(repositories.fullName, binding.fullName))
    .limit(1);
  const preflightRow = preflightTarget[0];
  if (
    supervisor &&
    preflightRow &&
    preflightRow.organizationId === null &&
    preflightRow.ownerId === auth.owner.id &&
    preflightRow.deletionState === 'none'
  ) {
    try {
      await supervisor.sharedSwitchPreflight(preflightRow.id);
    } catch (error) {
      const detail = error instanceof Error ? error.message.slice(0, 300) : String(error);
      throw ApiProblem.conflict(
        `共享仓库绑定未开始：Supervisor 未通过 GitHub App broker 预检，原实例未被停止，成员访问保持关闭。请管理员补齐部署配置后重试：${detail}`,
      );
    }
  }

  await database.transaction(async (transaction) => {
    const [locked] = await transaction
      .select()
      .from(organizations)
      .where(eq(organizations.id, organizationId))
      .for('update');
    if (!locked) {
      throw ApiProblem.notFound('Organisation not found');
    }
    if (locked.githubOrgId !== null && locked.githubOrgId !== binding.organization.id) {
      throw ApiProblem.conflict(
        '该组织已绑定到另一个 GitHub 组织；已解锁管理员不能把共享仓库改到其他组织',
      );
    }

    // One organisation has exactly one shared target. A confirmed target always
    // blocks; a pending marker blocks only while its attempt can still run, so a
    // dead attempt can be released by retrying another repository instead of
    // locking the organisation forever.
    const bindingCandidates = await transaction
      .select({
        id: repositories.id,
        fullName: repositories.fullName,
        organizationId: repositories.organizationId,
        pendingOrganizationId: repositories.pendingOrganizationId,
        pendingBindingToken: repositories.pendingBindingToken,
        pendingBindingStartedAt: repositories.pendingBindingStartedAt,
      })
      .from(repositories)
      .where(
        and(
          or(
            eq(repositories.organizationId, organizationId),
            eq(repositories.pendingOrganizationId, organizationId),
          ),
          sql`${repositories.fullName} <> ${binding.fullName}`,
          sql`${repositories.deletionState} <> 'removed'`,
        ),
      );
    const now = new Date();
    const otherBinding = bindingCandidates.find(
      (candidate) =>
        candidate.organizationId === organizationId ||
        pendingBindingIsLive(candidate, config.sharedBindingClaimTtlMs, now),
    );
    if (otherBinding) {
      throw ApiProblem.conflict(
        `该组织已绑定共享仓库 ${otherBinding.fullName}（或正在绑定）；一个组织只能有一个共享目标`,
      );
    }
    for (const stale of bindingCandidates) {
      if (stale.organizationId !== organizationId) {
        await transaction
          .update(repositories)
          .set({ ...PENDING_BINDING_CLEARED, updatedAt: now })
          .where(eq(repositories.id, stale.id));
      }
    }

    const [existing] = await transaction
      .select()
      .from(repositories)
      .where(eq(repositories.fullName, binding.fullName))
      .for('update');

    if (existing) {
      if (existing.deletionState !== 'none') {
        throw ApiProblem.conflict('该仓库正在移除或已移除；完成前不能绑定为组织仓库');
      }
      if (existing.organizationId && existing.organizationId !== organizationId) {
        throw ApiProblem.conflict('该仓库已绑定到另一个组织');
      }
      if (existing.pendingOrganizationId && existing.pendingOrganizationId !== organizationId) {
        throw ApiProblem.conflict('该仓库正在绑定到另一个组织');
      }
      if (existing.organizationId === null && existing.ownerId !== auth.owner.id) {
        throw ApiProblem.conflict('该仓库已属于另一个个人账号，不能直接改为组织仓库');
      }
      if (
        existing.githubRepositoryId !== null &&
        existing.githubRepositoryId !== binding.githubRepositoryId
      ) {
        throw ApiProblem.conflict('仓库名对应的 GitHub 数字 ID 与本地记录不一致');
      }
      boundRepositoryId = existing.id;
      if (existing.organizationId === null) {
        if (supervisor) {
          // Keep `organizationId` null until the broker handshake is confirmed.
          // Members derive access from that column, so the switch cannot open
          // member access early even while the runtime is being replaced.
          //
          // The organisation row is locked for this whole read-and-claim, so a
          // duplicate request for the same repository serialises behind it and
          // then sees either a live attempt (refused) or the confirmed binding.
          const now = new Date();
          const claimStartedAt = existing.pendingBindingStartedAt;
          const liveAttempt =
            existing.pendingBindingToken !== null &&
            claimStartedAt !== null &&
            now.getTime() - claimStartedAt.getTime() < config.sharedBindingClaimTtlMs;
          if (liveAttempt) {
            throw ApiProblem.conflict(
              '该仓库正在切换为共享仓库；请等待当前绑定结束后再重试，成员访问仍保持关闭',
            );
          }
          switchPending = true;
          attemptToken = randomUUID();
          await transaction
            .update(repositories)
            .set({
              pendingOrganizationId: organizationId,
              pendingBindingToken: attemptToken,
              pendingBindingStartedAt: now,
              githubRepositoryId: binding.githubRepositoryId,
              defaultBranch: binding.defaultBranch,
              updatedAt: now,
            })
            .where(eq(repositories.id, existing.id));
        } else {
          // The bounded single-runtime path has no supervisor to switch; latch
          // the runtime's shared mode, and only then open member access.
          await confirmRuntimeSharedMode(config, existing);
          await transaction
            .update(repositories)
            .set({
              organizationId,
              pendingOrganizationId: null,
              pendingBindingToken: null,
              pendingBindingStartedAt: null,
              githubRepositoryId: binding.githubRepositoryId,
              defaultBranch: binding.defaultBranch,
              updatedAt: new Date(),
            })
            .where(eq(repositories.id, existing.id));
        }
      } else {
        // Already shared: keep member access, refresh the GitHub identity.
        await confirmRuntimeSharedMode(config, existing);
        await transaction
          .update(repositories)
          .set({
            pendingOrganizationId: null,
            pendingBindingToken: null,
            pendingBindingStartedAt: null,
            githubRepositoryId: binding.githubRepositoryId,
            defaultBranch: binding.defaultBranch,
            updatedAt: new Date(),
          })
          .where(eq(repositories.id, existing.id));
      }
    } else {
      // No Runtime row exists yet, so shared mode cannot be confirmed. Create a
      // provisioning row without the organisation binding; a later bind after
      // the instance confirms shared mode opens member access.
      await transaction.insert(repositories).values({
        ownerId: auth.owner.id,
        organizationId: null,
        pendingOrganizationId: null,
        pendingBindingToken: null,
        pendingBindingStartedAt: null,
        fullName: binding.fullName,
        githubRepositoryId: binding.githubRepositoryId,
        defaultBranch: binding.defaultBranch,
        status: 'provisioning',
      });
    }

    await transaction
      .update(organizations)
      .set({
        githubOrgLogin: binding.organization.login,
        githubOrgId: binding.organization.id,
        updatedAt: new Date(),
      })
      .where(eq(organizations.id, organizationId));
  });

  // Reuse the deployment's existing repository row and runtime instance when the
  // bound repository is the one configured for this host; otherwise the row is
  // ready for the later publishing stage without inventing a second instance.
  if (config.bridgeRepository?.toLowerCase() === binding.fullName.toLowerCase()) {
    await ensureConfiguredRepository(database, config);
  }

  // A live personal instance must stop and re-provision before the first shared
  // task is allowed to run. Member access stays closed (`organizationId` null)
  // until the broker handshake and the Runtime's own shared-mode acknowledgement
  // both succeed; only then is the binding confirmed.
  if (switchPending && boundRepositoryId && supervisor) {
    const repositoryId = boundRepositoryId;
    const token = attemptToken;
    if (!token) throw new Error('Binding attempt lost its token');
    try {
      // Renew immediately before the switch: combined with the claim TTL being
      // longer than a full attempt, a takeover cannot happen while this request
      // is allowed to run. The token also travels with the call so the
      // supervisor refuses a request that queued behind a newer attempt.
      if (!(await renewBindingClaim(database, repositoryId, token))) {
        throw ApiProblem.conflict('该仓库的绑定已被另一次尝试接管；本次请求未切换实例');
      }
      await supervisor.switchGithubCredentials(repositoryId, { bindingToken: token });
      const deadline = Date.now() + config.sharedBindingConfirmTimeoutMs;
      let ready = false;
      while (Date.now() < deadline) {
        const status = await supervisor.githubCredentialStatus(repositoryId);
        if (status.current) {
          ready = true;
          break;
        }
        await new Promise((resolve) => setTimeout(resolve, config.sharedBindingPollIntervalMs));
      }
      if (!ready) {
        throw new Error('Runtime 在等待时间内未确认机器人凭据');
      }
      // The handshake may have outlived this attempt's window; a newer attempt
      // could have taken over and switched the instance again. Never write the
      // shared mode for a superseded request.
      if (!(await renewBindingClaim(database, repositoryId, token))) {
        throw ApiProblem.conflict(
          '该仓库的绑定已被另一次尝试接管；本次请求未写入共享模式，成员访问保持关闭',
        );
      }
      const [current] = await database
        .select()
        .from(repositories)
        .where(eq(repositories.id, repositoryId))
        .limit(1);
      if (!current) throw new Error('Repository row disappeared during binding');
      await confirmRuntimeSharedMode(config, current);

      // Confirm under the same organisation lock the restore path takes. A
      // restore that committed while this switch was in flight is visible here,
      // so the second target is refused instead of both rows staying shared.
      await database.transaction(async (transaction) => {
        const [lockedOrganization] = await transaction
          .select({ id: organizations.id })
          .from(organizations)
          .where(eq(organizations.id, organizationId))
          .for('update');
        if (!lockedOrganization) throw ApiProblem.notFound('Organisation not found');
        const [otherTarget] = await transaction
          .select({ fullName: repositories.fullName })
          .from(repositories)
          .where(
            and(
              or(
                eq(repositories.organizationId, organizationId),
                eq(repositories.pendingOrganizationId, organizationId),
              ),
              ne(repositories.id, repositoryId),
              sql`${repositories.deletionState} <> 'removed'`,
            ),
          )
          .limit(1);
        if (otherTarget) {
          throw ApiProblem.conflict(
            `该组织已有共享仓库 ${otherTarget.fullName}，本次绑定取消；成员访问保持关闭`,
          );
        }
        const [confirmed] = await transaction
          .update(repositories)
          .set({
            organizationId,
            pendingOrganizationId: null,
            pendingBindingToken: null,
            pendingBindingStartedAt: null,
            updatedAt: new Date(),
          })
          .where(
            and(eq(repositories.id, repositoryId), eq(repositories.pendingBindingToken, token)),
          )
          .returning({ id: repositories.id });
        if (!confirmed) {
          // Another attempt reclaimed and completed this binding; treat the
          // same organisation as success, never as a reason to roll it back.
          const [latest] = await transaction
            .select({ organizationId: repositories.organizationId })
            .from(repositories)
            .where(eq(repositories.id, repositoryId));
          if (latest?.organizationId !== organizationId) {
            throw ApiProblem.conflict('该仓库的绑定已被其他请求接管或取消；成员访问保持关闭');
          }
        }
      });
    } catch (error) {
      // Release only this attempt's marker: a binding another request confirmed
      // in the meantime must not be undone by this failure.
      await database
        .update(repositories)
        .set({
          pendingOrganizationId: null,
          pendingBindingToken: null,
          pendingBindingStartedAt: null,
          updatedAt: new Date(),
        })
        .where(and(eq(repositories.id, repositoryId), eq(repositories.pendingBindingToken, token)));
      if (error instanceof ApiProblem) throw error;
      const detail = error instanceof Error ? error.message.slice(0, 300) : String(error);
      // The preflight already passed, so the old instance may have been stopped
      // and re-prepared with the broker boundary. Say that plainly instead of
      // implying it is still running, and keep member access closed.
      throw ApiProblem.conflict(
        `共享仓库切换未完成：实例已按共享凭据重新准备，但机器人凭据未确认，成员访问保持关闭。修复后可重试绑定：${detail}`,
      );
    }
  }

  const refreshed = await findOrganizationForMember(database, organizationId, auth.owner.id);
  if (!refreshed) {
    throw ApiProblem.notFound('Organisation not found');
  }
  return {
    organization: await toOrganizationSummary(
      config,
      database,
      refreshed.organization,
      refreshed.membership,
    ),
  };
}

/** SQL ordering: an open (awaiting-review) PR is shown before merged/closed rows. */
const activityRank = sql<number>`case ${organizationPublications.prState} when 'open' then 0 else 1 end`;

function toActivityStatus(state: string): TeamActivityData['items'][number]['status'] {
  switch (state) {
    case 'open':
      return 'awaiting_review';
    case 'merged':
      return 'merged';
    case 'closed':
      return 'closed';
    case 'published':
    default:
      return 'published';
  }
}

/**
 * Team activity reads only the published index. Private conversations, task
 * ids, attachments and messages are not joined, so a member cannot use this
 * read to reach another member's private task material.
 */
export async function listTeamActivity(
  database: Database,
  organizationId: string,
  repositoryId: string | null,
  query: { cursor?: string; limit?: number; activityId?: string },
): Promise<TeamActivityData> {
  if (!repositoryId) {
    return { items: [], nextCursor: null, hasMore: false, empty: true };
  }
  const limit = Math.min(query.limit ?? ACTIVITY_PAGE_DEFAULT, ACTIVITY_PAGE_MAX);
  const scope = `activity:${organizationId}:${repositoryId}`;

  const conditions = [
    eq(organizationPublications.organizationId, organizationId),
    eq(organizationPublications.repositoryId, repositoryId),
  ];
  if (query.activityId) {
    conditions.push(eq(organizationPublications.id, query.activityId));
  } else if (query.cursor) {
    const position = decodeCursorValue(query.cursor, { kind: 'activity', scope });
    const rank = position.rank ?? 0;
    conditions.push(
      sql`(${activityRank} > ${rank} OR (${activityRank} = ${rank} AND (${organizationPublications.updatedAt} < ${position.timestamp}::timestamptz OR (${organizationPublications.updatedAt} = ${position.timestamp}::timestamptz AND ${organizationPublications.id} < ${position.id}::uuid))))`,
    );
  }

  const sourceOwner = owners;
  const rows = await database
    .select({
      publication: organizationPublications,
      source: {
        loginName: sourceOwner.loginName,
        displayName: sourceOwner.displayName,
      },
      updatedAtText: sql<string>`to_char(${organizationPublications.updatedAt} AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`,
    })
    .from(organizationPublications)
    .innerJoin(sourceOwner, eq(sourceOwner.id, organizationPublications.sourceOwnerId))
    .where(and(...conditions))
    .orderBy(
      activityRank,
      sql`${organizationPublications.updatedAt} desc`,
      sql`${organizationPublications.id} desc`,
    )
    .limit(limit + 1);

  // The requesting account is resolved in a second query to avoid joining the
  // same owners table twice in the selected row; `requestedBy` is public and
  // optional, so a missing row simply renders as null.
  const requestedByIds = rows
    .map((row) => row.publication.requestedMergeBy)
    .filter((id): id is string => typeof id === 'string');
  const requesters =
    requestedByIds.length > 0
      ? await database
          .select({ id: owners.id, loginName: owners.loginName, displayName: owners.displayName })
          .from(owners)
          .where(inArray(owners.id, requestedByIds))
      : [];
  const requesterById = new Map(requesters.map((row) => [row.id, row]));

  if (query.activityId && rows.length === 0) {
    throw ApiProblem.notFound('Team activity row not found');
  }
  const hasMore = query.activityId ? false : rows.length > limit;
  const page = query.activityId ? rows : rows.slice(0, limit);
  const oldest = page[page.length - 1];
  const items: TeamActivityData['items'] = page.map((row) => {
    const publication = row.publication;
    const requester = publication.requestedMergeBy
      ? requesterById.get(publication.requestedMergeBy)
      : undefined;
    return {
      id: publication.id,
      issue: {
        id: publication.issueId,
        number: publication.issueNumber,
        url: publication.issueUrl,
        title: publication.issueTitle,
      },
      source: row.source,
      pullRequest:
        publication.prNumber !== null && publication.prUrl !== null
          ? {
              id: publication.prId,
              number: publication.prNumber,
              url: publication.prUrl,
              state: publication.prState as 'open' | 'merged' | 'closed',
              checks: publication.checksState as 'pending' | 'passed' | 'failed' | 'unknown',
              headSha: publication.prHeadSha,
            }
          : null,
      requestedBy: requester
        ? { loginName: requester.loginName, displayName: requester.displayName }
        : null,
      status: toActivityStatus(publication.prState),
      // The rollback badge comes from the same single-table projection; an open
      // rollback PR is never reported as a completed rollback.
      rollback: publication.rollbackState
        ? {
            state: publication.rollbackState as NonNullable<
              TeamActivityData['items'][number]['rollback']
            >['state'],
            prNumber: publication.rollbackPrNumber,
            canInitiate: false,
          }
        : null,
      createdAt: publication.createdAt.toISOString(),
      updatedAt: publication.updatedAt.toISOString(),
    };
  });

  return {
    items,
    nextCursor:
      hasMore && oldest
        ? encodeCursorValue({
            kind: 'activity',
            scope,
            timestamp: oldest.updatedAtText,
            id: oldest.publication.id,
            rank: toActivityStatus(oldest.publication.prState) === 'awaiting_review' ? 0 : 1,
          })
        : null,
    hasMore,
    empty: items.length === 0 && !query.cursor && !query.activityId,
  };
}

/** Ensures the shared organisation exists before the first page reads it. */
export async function preparedOrganization(database: Database) {
  return ensureDefaultOrganization(database);
}
