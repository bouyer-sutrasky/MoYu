import { createHash } from 'node:crypto';

import { and, asc, desc, eq, inArray, isNotNull, sql } from 'drizzle-orm';
import type { FastifyBaseLogger } from 'fastify';

import type {
  PublicationData,
  PublicationDraftData,
  PublicationListData,
  PublicationSummary,
  PublishTaskInput,
} from '@moyu/contracts';
import {
  conversations,
  deliveries,
  messages,
  organizationPublications,
  owners,
  publicationOperations,
  publishedTaskLinks,
  repositories,
  taskLinks,
  type Database,
  type PublicationOperation,
  type Repository,
} from '@moyu/db';

import type { AuthContext } from '../auth/sessions';
import type { ApiConfig } from '../config';
import { createSupervisorClient } from '../runtime/supervisor';
import { appendEvent, type DatabaseTransaction } from '../events/append';
import {
  GitHubPublishError,
  type GitHubIssue,
  type GitHubPullRequest,
  type GitHubPublisher,
} from '../github/publish';
import { ApiProblem } from '../lib/errors';
import { isUniqueViolation } from '../lib/pg';
import { requestWake } from './instances';
import { getOwnerGithubTokenSecret, getOwnerGithubTokenSummary } from './github-tokens';
import { requiredChecksSummary } from './merges';
import { findOrganizationBoundRepository, requireOrganizationMember } from './organizations';

/** A publishing row is retried after this long, so one crash cannot park it forever. */
const PUBLISH_RETRY_INTERVAL_MS = 15_000;
/** Bounded work per tick; the API worker runs this repeatedly. */
const PUBLISH_BATCH = 5;
const RECONCILE_BATCH = 10;
const RECONCILE_INTERVAL_MS = 10_000;

export interface PublicationDependencies {
  config: ApiConfig;
  database: Database;
  publisher: GitHubPublisher;
}

interface PublicationScope {
  organizationId: string;
  repositoryId: string;
  sourceOwnerId: string;
}

function publicationFingerprint(
  input: PublishTaskInput,
  organizationId: string,
  repositoryId: string,
): string {
  return createHash('sha256')
    .update(
      JSON.stringify({
        organizationId,
        repositoryId,
        title: input.title,
        body: input.body,
        baseBranch: input.baseBranch,
        model: input.model ?? null,
        sourceConversationId: input.sourceConversationId ?? null,
      }),
    )
    .digest('hex');
}

export function toPublicationSummary(row: PublicationOperation): PublicationSummary {
  return {
    id: row.id,
    organizationId: row.organizationId,
    repositoryId: row.repositoryId,
    state: row.state as PublicationSummary['state'],
    issue:
      row.issueNumber !== null && row.issueUrl !== null
        ? {
            id: row.issueId,
            number: row.issueNumber,
            url: row.issueUrl,
          }
        : null,
    sourceConversationId: row.sourceConversationId,
    conversationId: row.conversationId,
    taskId: row.taskId,
    error: row.error,
    retryable: row.state === 'failed',
    attempts: row.attempts,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

async function findRequest(
  database: Database,
  ownerId: string,
  repositoryId: string,
  clientRequestId: string,
): Promise<PublicationOperation | null> {
  const [row] = await database
    .select()
    .from(publicationOperations)
    .where(
      and(
        eq(publicationOperations.sourceOwnerId, ownerId),
        eq(publicationOperations.repositoryId, repositoryId),
        eq(publicationOperations.clientRequestId, clientRequestId),
      ),
    )
    .limit(1);
  return row ?? null;
}

export async function publicationById(
  database: Database,
  ownerId: string,
  publicationId: string,
): Promise<PublicationOperation> {
  const [row] = await database
    .select()
    .from(publicationOperations)
    .where(
      and(
        eq(publicationOperations.id, publicationId),
        eq(publicationOperations.sourceOwnerId, ownerId),
      ),
    )
    .limit(1);
  if (!row) {
    throw ApiProblem.notFound('Publication not found');
  }
  return row;
}

/**
 * Builds the editable publish snapshot for a private discussion from *all*
 * requirement messages plus the latest Superagent result. A final "do what we
 * agreed" reply therefore cannot drop the requirements confirmed in earlier
 * rounds. The owner still edits the result before publishing.
 */
export async function buildPublicationDraft(
  database: Database,
  ownerId: string,
  conversationId: string,
): Promise<PublicationDraftData> {
  const [conversation] = await database
    .select()
    .from(conversations)
    .where(and(eq(conversations.id, conversationId), eq(conversations.ownerId, ownerId)))
    .limit(1);
  if (!conversation) {
    throw ApiProblem.notFound('Conversation not found');
  }
  const rows = await database
    .select({
      direction: messages.direction,
      kind: messages.kind,
      body: messages.body,
    })
    .from(messages)
    .where(eq(messages.conversationId, conversationId))
    .orderBy(asc(messages.createdAt), asc(messages.id))
    .limit(500);

  const requirements = rows
    .filter((row) => row.direction === 'inbound' && row.kind === 'user')
    .map((row) => row.body.trim())
    .filter((body) => body.length > 0);
  const results = rows
    .filter((row) => row.direction === 'outbound' && row.kind === 'result')
    .map((row) => row.body.trim())
    .filter((body) => body.length > 0);
  if (requirements.length === 0 && results.length === 0) {
    throw ApiProblem.invalid('讨论还没有可用于发布的内容');
  }

  const latestResult = results.at(-1) ?? null;
  const heading = latestResult
    ?.split('\n')
    .map((line) => line.replace(/^#+\s*/, '').trim())
    .find((line) => line.length > 0);
  const fallbackTitle = conversation.title?.trim() || requirements[0]?.split('\n')[0]?.trim();
  const title = (heading ?? fallbackTitle ?? '讨论发布').slice(0, 120);

  const sections: string[] = [];
  if (requirements.length > 0) {
    sections.push(
      '## 已确认的需求\n\n' +
        requirements.map((body, index) => `### 需求 ${index + 1}\n${body}`).join('\n\n'),
    );
  }
  if (latestResult) {
    sections.push(`## Superagent 讨论结论\n\n${latestResult}`);
  }
  const body = sections.join('\n\n').slice(0, 60_000);
  return {
    draft: {
      title: title.length > 0 ? title : '讨论发布',
      body: body.length > 0 ? body : '请补充发布正文。',
      sourceConversationId: conversationId,
    },
  };
}

export async function getPublication(
  database: Database,
  ownerId: string,
  publicationId: string,
): Promise<PublicationData> {
  return {
    publication: toPublicationSummary(await publicationById(database, ownerId, publicationId)),
  };
}

export async function listPublications(
  database: Database,
  ownerId: string,
  query: { repositoryId?: string; clientRequestId?: string; limit?: number },
): Promise<PublicationListData> {
  const conditions = [eq(publicationOperations.sourceOwnerId, ownerId)];
  if (query.repositoryId) {
    conditions.push(eq(publicationOperations.repositoryId, query.repositoryId));
  }
  if (query.clientRequestId) {
    conditions.push(eq(publicationOperations.clientRequestId, query.clientRequestId));
  }
  const rows = await database
    .select()
    .from(publicationOperations)
    .where(and(...conditions))
    .orderBy(desc(publicationOperations.updatedAt), desc(publicationOperations.id))
    .limit(query.limit ?? 10);
  return { publications: rows.map(toPublicationSummary) };
}

function assertSourceConversation(
  database: Database,
  scope: PublicationScope,
  sourceConversationId: string | null | undefined,
): Promise<void> {
  if (!sourceConversationId) return Promise.resolve();
  return database
    .select({ id: conversations.id, repositoryId: conversations.repositoryId })
    .from(conversations)
    .where(
      and(
        eq(conversations.id, sourceConversationId),
        eq(conversations.ownerId, scope.sourceOwnerId),
      ),
    )
    .limit(1)
    .then((rows) => {
      const row = rows[0];
      if (!row || row.repositoryId !== scope.repositoryId) {
        throw ApiProblem.invalid(
          'sourceConversationId does not belong to this account and repository',
        );
      }
    });
}

/**
 * Records the confirmed snapshot and returns the same request when the member
 * double-clicks. Only a published Issue creates a private task; a definite
 * GitHub failure becomes retryable, while an uncertain remote outcome stays
 * `publishing` and is reconciled by the background worker.
 */
export async function createPublication(
  dependencies: PublicationDependencies,
  auth: AuthContext,
  organizationId: string,
  input: PublishTaskInput,
): Promise<PublicationData> {
  const { database } = dependencies;
  if (dependencies.publisher.kind === 'unconfigured') {
    throw ApiProblem.conflict('GitHub App 机器人安装身份尚未配置；请等待管理员完成安装后再发布');
  }
  const access = await requireOrganizationMember(database, organizationId, auth.owner.id);
  const repository = await findOrganizationBoundRepository(database, organizationId);
  if (!repository) {
    throw ApiProblem.conflict('组织尚未绑定共享仓库；请等待管理员绑定后再发布');
  }
  if (repository.id !== input.repositoryId) {
    throw ApiProblem.invalid('repositoryId is not the repository bound to this organisation');
  }
  if (repository.deletionState !== 'none') {
    throw ApiProblem.conflict('共享仓库正在移除或已移除，不能发布');
  }
  const supervisor = createSupervisorClient(dependencies.config);
  if (!supervisor) {
    throw ApiProblem.conflict(
      '未配置 Supervisor，无法确认共享 Runtime 的 GitHub App broker 凭据；发布保持关闭',
    );
  }
  const credentials = await supervisor.githubCredentialStatus(repository.id);
  const usable = credentials.prepared && (!credentials.online || credentials.current);
  if (!usable) {
    throw ApiProblem.conflict(
      'Runtime 尚未确认 GitHub App broker 凭据；发布保持关闭，等待实例完成受控切换',
    );
  }
  if (dependencies.config.githubRequireMemberIssueToken) {
    const memberToken = await getOwnerGithubTokenSummary(database, auth.owner.id);
    if (!memberToken.githubToken.configured) {
      throw ApiProblem.conflict(
        '请先在「设置 → 账号管理」中绑定你的 GitHub Fine-grained PAT（仅需目标仓库的 Issues 读写权限），以便以你本人账号发布 Issue',
      );
    }
  }
  await assertSourceConversation(
    database,
    {
      organizationId,
      repositoryId: repository.id,
      sourceOwnerId: auth.owner.id,
    },
    input.sourceConversationId,
  );
  const fingerprint = publicationFingerprint(input, access.organization.id, repository.id);

  const existing = await findRequest(database, auth.owner.id, repository.id, input.clientRequestId);
  if (existing) {
    if (existing.requestFingerprint !== fingerprint) {
      throw ApiProblem.conflict(
        'clientRequestId was already used for a different publication payload',
      );
    }
    return { publication: toPublicationSummary(existing) };
  }

  try {
    const [created] = await database
      .insert(publicationOperations)
      .values({
        organizationId: access.organization.id,
        repositoryId: repository.id,
        sourceOwnerId: auth.owner.id,
        clientRequestId: input.clientRequestId,
        requestFingerprint: fingerprint,
        title: input.title,
        body: input.body,
        baseBranch: input.baseBranch,
        modelId: input.model ? `${input.model.provider}/${input.model.model}` : null,
        modelReasoningEffort: input.model?.reasoningEffort ?? null,
        sourceConversationId: input.sourceConversationId ?? null,
      })
      .returning();
    if (!created) {
      throw new Error('publication insert returned no row');
    }
    return { publication: toPublicationSummary(created) };
  } catch (error) {
    if (!isUniqueViolation(error, 'publication_operations_owner_request_uq')) {
      throw error;
    }
    const raced = await findRequest(database, auth.owner.id, repository.id, input.clientRequestId);
    if (!raced || raced.requestFingerprint !== fingerprint) {
      throw error;
    }
    return { publication: toPublicationSummary(raced) };
  }
}

/** Reopens a confirmed failure only; a `publishing` row is already being checked. */
export async function retryPublication(
  database: Database,
  ownerId: string,
  publicationId: string,
): Promise<PublicationData> {
  const row = await publicationById(database, ownerId, publicationId);
  if (row.state === 'published') {
    return { publication: toPublicationSummary(row) };
  }
  // Keep `attempts`: a row that already tried GitHub must be marker-checked
  // before any retry may create another Issue. A `failed` row has no worker in
  // flight. A `publishing` row may be mid-call: only make it claimable again
  // once the normal retry interval has elapsed, so a manual click cannot race
  // the active attempt into a second worker.
  if (
    row.state === 'publishing' &&
    Date.now() - row.updatedAt.getTime() < PUBLISH_RETRY_INTERVAL_MS
  ) {
    return { publication: toPublicationSummary(row) };
  }
  const claimableAt = new Date(Date.now() - PUBLISH_RETRY_INTERVAL_MS - 1_000);
  const [updated] = await database
    .update(publicationOperations)
    .set({ state: 'publishing', error: null, updatedAt: claimableAt })
    .where(
      and(
        eq(publicationOperations.id, publicationId),
        eq(publicationOperations.sourceOwnerId, ownerId),
      ),
    )
    .returning();
  if (!updated) {
    throw ApiProblem.conflict('Publication is not in a retryable state');
  }
  return { publication: toPublicationSummary(updated) };
}

function executionText(
  operation: PublicationOperation,
  issue: GitHubIssue,
  ownerLabel: string,
): string {
  return [
    operation.body.trim(),
    '',
    '---',
    `发起人：${ownerLabel}`,
    `GitHub Issue：${issue.url}`,
    `交付要求：在当前任务分支完成修改后创建 Pull Request，PR 正文必须包含「发起人：${ownerLabel}」。私人讨论与附件不随本次发布进入 Issue。`,
  ].join('\n');
}

async function ownerLabelFor(database: Database, ownerId: string): Promise<string> {
  const [owner] = await database
    .select({ loginName: owners.loginName, displayName: owners.displayName })
    .from(owners)
    .where(eq(owners.id, ownerId))
    .limit(1);
  return owner?.loginName ?? owner?.displayName ?? 'unknown';
}

async function saveIssueIdentity(
  database: Database,
  operation: PublicationOperation,
  issue: GitHubIssue,
): Promise<PublicationOperation> {
  const [updated] = await database
    .update(publicationOperations)
    .set({
      issueId: issue.id,
      issueNumber: issue.number,
      issueUrl: issue.url,
      issueAuthorLogin: issue.authorLogin,
      issueAuthorId: issue.authorId,
      updatedAt: new Date(),
    })
    .where(eq(publicationOperations.id, operation.id))
    .returning();
  return updated ?? operation;
}

interface LocalCompletion {
  conversationId: string;
  taskId: string;
}

/**
 * Creates the private task, its first message and the pending delivery in one
 * transaction, together with the published mapping and the public projection.
 * A crash before this commit is recoverable: the operation already stores the
 * Issue identity, and the next attempt finds the Issue by its marker.
 */
async function completePublicationLocally(
  transaction: DatabaseTransaction,
  operation: PublicationOperation,
  issue: GitHubIssue,
  ownerLabel: string,
  botIdentity: { login: string | null; id: number | null },
): Promise<LocalCompletion> {
  const externalKey = `github:${issue.number}`;
  let [conversation] = await transaction
    .select()
    .from(conversations)
    .where(
      and(
        eq(conversations.ownerId, operation.sourceOwnerId),
        eq(conversations.repositoryId, operation.repositoryId),
        eq(conversations.source, 'github'),
        eq(conversations.externalKey, externalKey),
      ),
    )
    .limit(1);
  if (!conversation) {
    const [inserted] = await transaction
      .insert(conversations)
      .values({
        ownerId: operation.sourceOwnerId,
        repositoryId: operation.repositoryId,
        mode: 'work',
        executionMode: 'execute',
        source: 'github',
        externalKey,
        externalUrl: issue.url,
        baseBranch: operation.baseBranch,
        modelId: operation.modelId,
        modelReasoningEffort: operation.modelReasoningEffort,
        title: operation.title,
      })
      .returning();
    if (!inserted) throw new Error('conversation insert returned no row');
    conversation = inserted;
  }

  let [task] = await transaction
    .select()
    .from(taskLinks)
    .where(eq(taskLinks.conversationId, conversation.id))
    .limit(1);
  if (!task) {
    const [inserted] = await transaction
      .insert(taskLinks)
      .values({
        conversationId: conversation.id,
        repositoryId: operation.repositoryId,
        state: 'pending_admission',
        baseBranch: operation.baseBranch,
        modelId: operation.modelId,
        modelReasoningEffort: operation.modelReasoningEffort,
        executionMode: 'execute',
      })
      .returning();
    if (!inserted) throw new Error('task insert returned no row');
    task = inserted;

    const [message] = await transaction
      .insert(messages)
      .values({
        conversationId: conversation.id,
        direction: 'inbound',
        kind: 'user',
        clientMessageId: `publish:${operation.id}`,
        body: executionText(operation, issue, ownerLabel),
        source: 'web',
      })
      .returning();
    if (!message) throw new Error('message insert returned no row');
    await transaction.insert(deliveries).values({
      messageId: message.id,
      upstreamTriggerId: `workspace:${message.id}`,
    });
    await appendEvent(transaction, {
      type: 'message.created',
      repositoryId: operation.repositoryId,
      conversationId: conversation.id,
      payload: { messageId: message.id, direction: 'inbound' },
    });
  }

  await transaction
    .insert(publishedTaskLinks)
    .values({
      organizationId: operation.organizationId,
      repositoryId: operation.repositoryId,
      conversationId: conversation.id,
      taskId: task.id,
      kind: 'issue',
      remoteId: issue.id,
      remoteNumber: issue.number,
      url: issue.url,
      authorLogin: issue.authorLogin,
      authorId: issue.authorId,
    })
    .onConflictDoNothing();

  await transaction
    .insert(organizationPublications)
    .values({
      organizationId: operation.organizationId,
      repositoryId: operation.repositoryId,
      issueNumber: issue.number,
      issueId: issue.id,
      issueUrl: issue.url,
      issueTitle: operation.title,
      sourceOwnerId: operation.sourceOwnerId,
      prState: 'published',
      checksState: 'unknown',
      botLogin: botIdentity.login,
      botId: botIdentity.id,
    })
    .onConflictDoUpdate({
      target: [
        organizationPublications.organizationId,
        organizationPublications.repositoryId,
        organizationPublications.issueNumber,
      ],
      set: {
        issueId: issue.id,
        issueUrl: issue.url,
        issueTitle: operation.title,
        sourceOwnerId: operation.sourceOwnerId,
        botLogin: botIdentity.login,
        botId: botIdentity.id,
        updatedAt: new Date(),
      },
    });

  await transaction
    .update(publicationOperations)
    .set({
      state: 'published',
      issueId: issue.id,
      issueNumber: issue.number,
      issueUrl: issue.url,
      issueAuthorLogin: issue.authorLogin,
      issueAuthorId: issue.authorId,
      conversationId: conversation.id,
      taskId: task.id,
      error: null,
      publishedAt: new Date(),
      updatedAt: new Date(),
    })
    .where(eq(publicationOperations.id, operation.id));

  return { conversationId: conversation.id, taskId: task.id };
}

/**
 * The remote Issue may exist but could not be confirmed (for example the App
 * token lost read permission). The operation must stay `publishing`; creating a
 * second Issue would be worse than waiting for a verified retry.
 */
export class PublicationUnconfirmedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'PublicationUnconfirmedError';
  }
}

async function processOperation(
  dependencies: PublicationDependencies,
  operation: PublicationOperation,
  repository: Repository,
  logger: FastifyBaseLogger,
): Promise<void> {
  const { database, publisher } = dependencies;
  const ownerLabel = await ownerLabelFor(database, operation.sourceOwnerId);

  let issue: GitHubIssue | null = null;
  let current = operation;
  if (operation.issueNumber !== null && operation.issueId !== null && operation.issueUrl !== null) {
    issue = {
      id: operation.issueId,
      number: operation.issueNumber,
      url: operation.issueUrl,
      authorLogin: operation.issueAuthorLogin,
      authorId: operation.issueAuthorId,
    };
  } else if (operation.attempts > 1) {
    try {
      issue = await publisher.findIssueByMarker(repository.fullName, operation.id, {
        notBefore: operation.createdAt.toISOString(),
      });
    } catch (error) {
      throw new PublicationUnconfirmedError(
        `无法确认 GitHub 上是否已创建 Issue：${error instanceof Error ? error.message : String(error)}`,
      );
    }
    if (issue) {
      current = await saveIssueIdentity(database, operation, issue);
    }
  }
  if (!issue) {
    const memberToken = await getOwnerGithubTokenSecret(
      dependencies.config,
      database,
      operation.sourceOwnerId,
    );
    if (dependencies.config.githubRequireMemberIssueToken && !memberToken) {
      throw new GitHubPublishError(
        '发起人尚未绑定 GitHub Fine-grained PAT，请在「设置 → 账号管理」绑定后重试发布',
        { status: 409, retryable: false },
      );
    }
    issue = await publisher.createIssue({
      fullName: repository.fullName,
      title: operation.title,
      body: operation.body,
      operationId: operation.id,
      ...(memberToken ? { userToken: memberToken.token } : {}),
    });
    current = await saveIssueIdentity(database, operation, issue);
  }

  const botIdentity =
    publisher.kind === 'app'
      ? {
          login: publisher.label,
          id: issue.authorLogin === publisher.label ? issue.authorId : null,
        }
      : { login: issue.authorLogin, id: issue.authorId };

  await database.transaction(async (transaction) => {
    await completePublicationLocally(transaction, current, issue, ownerLabel, botIdentity);
  });

  await requestWake(database, dependencies.config, repository, 'new_task', logger);
  logger.info(
    {
      event: 'publication.published',
      publicationId: operation.id,
      issueNumber: issue.number,
      issueUrl: issue.url,
      repository: repository.fullName,
    },
    'published a private requirement as a GitHub Issue and queued its task',
  );
}

async function claimOperation(database: Database): Promise<PublicationOperation | null> {
  const staleBefore = new Date(Date.now() - PUBLISH_RETRY_INTERVAL_MS);
  const rows = await database
    .select({ id: publicationOperations.id })
    .from(publicationOperations)
    .where(
      and(
        eq(publicationOperations.state, 'publishing'),
        sql`(${publicationOperations.attempts} = 0 OR ${publicationOperations.updatedAt} < ${staleBefore})`,
      ),
    )
    .orderBy(publicationOperations.updatedAt, publicationOperations.id)
    .limit(1);
  const candidate = rows[0];
  if (!candidate) return null;
  const [claimed] = await database
    .update(publicationOperations)
    .set({ attempts: sql`${publicationOperations.attempts} + 1`, updatedAt: new Date() })
    .where(
      and(
        eq(publicationOperations.id, candidate.id),
        eq(publicationOperations.state, 'publishing'),
        sql`(${publicationOperations.attempts} = 0 OR ${publicationOperations.updatedAt} < ${staleBefore})`,
      ),
    )
    .returning();
  return claimed ?? null;
}

/**
 * Advances every claimable publication once. Called from the API background
 * worker; a single instance may run it concurrently, so the claim is a
 * compare-and-set on `(state, attempts, updated_at)`.
 */
export async function processPublishingOperations(
  dependencies: PublicationDependencies,
  logger: FastifyBaseLogger,
): Promise<number> {
  let processed = 0;
  for (let index = 0; index < PUBLISH_BATCH; index += 1) {
    const claimed = await claimOperation(dependencies.database);
    if (!claimed) break;
    const [repository] = await dependencies.database
      .select()
      .from(repositories)
      .where(eq(repositories.id, claimed.repositoryId))
      .limit(1);
    if (!repository) {
      await dependencies.database
        .update(publicationOperations)
        .set({
          state: 'failed',
          error: '目标仓库记录不存在，无法发布；请管理员重新绑定仓库',
          updatedAt: new Date(),
        })
        .where(eq(publicationOperations.id, claimed.id));
      processed += 1;
      continue;
    }
    try {
      await processOperation(dependencies, claimed, repository, logger);
      processed += 1;
    } catch (error) {
      const githubError = error instanceof GitHubPublishError ? error : null;
      const retryable =
        error instanceof PublicationUnconfirmedError ||
        (githubError ? githubError.options.retryable : true);
      const message =
        error instanceof Error ? error.message.slice(0, 500) : String(error).slice(0, 500);
      await dependencies.database
        .update(publicationOperations)
        .set({
          state: retryable ? 'publishing' : 'failed',
          error: message,
          updatedAt: new Date(),
        })
        .where(eq(publicationOperations.id, claimed.id));
      logger.warn(
        {
          err: error,
          event: retryable ? 'publication.retry_scheduled' : 'publication.failed',
          publicationId: claimed.id,
        },
        retryable
          ? 'publication outcome unconfirmed; it will be reconciled'
          : 'publication failed with a definite GitHub error',
      );
      processed += 1;
    }
  }
  return processed;
}

/**
 * Refreshes open published PRs from GitHub. Only public GitHub facts are read
 * or written; the private task/conversation are not included in the projection.
 */
export async function reconcilePublishedPullRequests(
  dependencies: PublicationDependencies,
  logger: FastifyBaseLogger,
): Promise<number> {
  const { database, publisher } = dependencies;
  const pollableBefore = new Date(Date.now() - RECONCILE_INTERVAL_MS);
  const rows = await database
    .select({
      publication: organizationPublications,
      repository: repositories,
    })
    .from(organizationPublications)
    .innerJoin(repositories, eq(repositories.id, organizationPublications.repositoryId))
    .where(
      and(
        isNotNull(organizationPublications.prNumber),
        eq(organizationPublications.prState, 'open'),
        sql`(${organizationPublications.prPolledAt} is null or ${organizationPublications.prPolledAt} < ${pollableBefore})`,
      ),
    )
    // The poll cursor is separate from `updated_at`, so a stable feed still
    // advances and the eleventh open PR is not starved behind the first ten.
    .orderBy(
      sql`${organizationPublications.prPolledAt} asc nulls first`,
      organizationPublications.updatedAt,
      organizationPublications.id,
    )
    .limit(RECONCILE_BATCH);

  if (rows.length > 0) {
    await database
      .update(organizationPublications)
      .set({ prPolledAt: new Date() })
      .where(
        inArray(
          organizationPublications.id,
          rows.map((row) => row.publication.id),
        ),
      );
  }

  let updated = 0;
  for (const row of rows) {
    const number = row.publication.prNumber;
    if (number === null) continue;
    try {
      const detailed =
        typeof publisher.getPullRequestDetail === 'function'
          ? await publisher.getPullRequestDetail(row.repository.fullName, number)
          : await publisher.getPullRequest(row.repository.fullName, number);
      const pull = detailed;
      let checksState = row.publication.checksState as 'pending' | 'passed' | 'failed' | 'unknown';
      if (
        row.publication.prState === 'open' &&
        typeof publisher.getBranchProtection === 'function' &&
        typeof publisher.getCommitChecks === 'function'
      ) {
        const [protectionResult, checksResult] = await Promise.allSettled([
          publisher.getBranchProtection(
            row.repository.fullName,
            (pull as { baseBranch?: string }).baseBranch || row.repository.defaultBranch,
          ),
          publisher.getCommitChecks(row.repository.fullName, pull.headSha),
        ]);
        if (protectionResult.status === 'fulfilled' && checksResult.status === 'fulfilled') {
          const summary = requiredChecksSummary(protectionResult.value, checksResult.value);
          if (summary.configured) checksState = summary.state;
        }
      }
      // Polling must not look like a team-activity change: only a real GitHub
      // state/head/author/checks change touches `updated_at` and reorders the feed.
      if (
        row.publication.prId === pull.id &&
        row.publication.prHeadSha === pull.headSha &&
        row.publication.prState === pull.state &&
        row.publication.prAuthorId === pull.authorId &&
        row.publication.checksState === checksState
      ) {
        continue;
      }
      await database.transaction(async (transaction) => {
        const detail = pull as GitHubPullRequest & {
          baseBranch?: string;
          mergeable?: boolean | null;
          mergeStateStatus?: string | null;
          mergeCommitSha?: string | null;
          mergedAt?: string | null;
        };
        await transaction
          .update(organizationPublications)
          .set({
            prId: pull.id,
            prUrl: pull.url,
            prHeadSha: pull.headSha,
            prBaseBranch: detail.baseBranch ?? row.publication.prBaseBranch,
            prMergeable:
              detail.mergeable === undefined ? row.publication.prMergeable : detail.mergeable,
            prMergeStateStatus:
              detail.mergeStateStatus === undefined
                ? row.publication.prMergeStateStatus
                : detail.mergeStateStatus,
            prState: pull.state,
            prAuthorLogin: pull.authorLogin,
            prAuthorId: pull.authorId,
            checksState,
            checksCheckedAt: new Date(),
            ...(pull.state === 'merged'
              ? {
                  mergedSha: detail.mergeCommitSha ?? row.publication.mergedSha,
                  mergedAt: detail.mergedAt ? new Date(detail.mergedAt) : row.publication.mergedAt,
                }
              : {}),
            updatedAt: new Date(),
          })
          .where(eq(organizationPublications.id, row.publication.id));
        const [operation] = await transaction
          .select({
            taskId: publicationOperations.taskId,
            conversationId: publicationOperations.conversationId,
          })
          .from(publicationOperations)
          .where(
            and(
              eq(publicationOperations.repositoryId, row.publication.repositoryId),
              eq(publicationOperations.issueNumber, row.publication.issueNumber),
            ),
          )
          .limit(1);
        if (operation?.taskId && operation.conversationId) {
          await transaction
            .insert(publishedTaskLinks)
            .values({
              organizationId: row.publication.organizationId,
              repositoryId: row.publication.repositoryId,
              conversationId: operation.conversationId,
              taskId: operation.taskId,
              kind: 'pull_request',
              remoteId: pull.id,
              remoteNumber: pull.number,
              url: pull.url,
              headSha: pull.headSha,
              authorLogin: pull.authorLogin,
              authorId: pull.authorId,
            })
            .onConflictDoUpdate({
              target: [publishedTaskLinks.taskId, publishedTaskLinks.kind],
              set: {
                remoteId: pull.id,
                remoteNumber: pull.number,
                url: pull.url,
                headSha: pull.headSha,
                authorLogin: pull.authorLogin,
                authorId: pull.authorId,
                updatedAt: new Date(),
              },
            });
        }
      });
      updated += 1;
    } catch (error) {
      logger.warn(
        { err: error, event: 'publication.pr_reconcile_failed', publicationId: row.publication.id },
        'could not refresh published pull request facts',
      );
    }
  }
  return updated;
}
