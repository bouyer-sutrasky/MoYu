import type { FastifyInstance } from 'fastify';

import {
  mergeOperationDataSchema,
  mergeRequestInputSchema,
  recoveryGuideSchema,
  rollbackDataSchema,
  rollbackListDataSchema,
  rollbackRequestInputSchema,
  uuidSchema,
} from '@moyu/contracts';
import type { Database } from '@moyu/db';

import type { Authenticate } from '../auth/guards';
import type { ApiConfig } from '../config';
import { requestRollbackMerge } from '../domain/merges';
import {
  buildRecoveryGuide,
  loadRollbackOverview,
  requestConflictResolution,
  requestRollback,
} from '../domain/rollbacks';
import type { GitHubPublisher } from '../github/publish';
import { parseInput, sendData } from '../lib/http';

export interface RollbackRouteDependencies {
  config: ApiConfig;
  database: Database;
  authenticate: Authenticate;
  publisher: GitHubPublisher;
  /** Wakes the background rollback worker after a request is accepted. */
  kick: () => void;
}

/**
 * Rollback routes. Every one authorises by active organisation membership only:
 * any of the five fixed members may initiate a rollback, request help with a
 * conflict, review the new head and request the rollback PR's merge. The browser
 * never supplies the source PR, its squash commit or the target branch; those come
 * from the published row and are re-confirmed with GitHub.
 */
export function registerRollbackRoutes(
  app: FastifyInstance,
  dependencies: RollbackRouteDependencies,
): void {
  const { config, database, authenticate, publisher, kick } = dependencies;

  const scope = (params: unknown) => ({
    organizationId: parseInput(uuidSchema, (params as { id?: string }).id),
    publicationId: parseInput(uuidSchema, (params as { activityId?: string }).activityId),
  });

  app.get(
    '/api/v1/organizations/:id/activity/:activityId/rollbacks',
    { preHandler: authenticate },
    async (request, reply) => {
      const auth = request.auth;
      if (!auth) return undefined;
      const { organizationId, publicationId } = scope(request.params);
      const overview = await loadRollbackOverview(
        { config, database, publisher },
        auth,
        organizationId,
        publicationId,
      );
      return sendData(reply, request, rollbackListDataSchema.parse(overview));
    },
  );

  app.post(
    '/api/v1/organizations/:id/activity/:activityId/rollbacks',
    { preHandler: authenticate },
    async (request, reply) => {
      const auth = request.auth;
      if (!auth) return undefined;
      const { organizationId, publicationId } = scope(request.params);
      const input = parseInput(rollbackRequestInputSchema, request.body);
      const result = await requestRollback(
        { config, database, publisher },
        auth,
        organizationId,
        publicationId,
        input,
      );
      kick();
      return sendData(reply, request, rollbackDataSchema.parse(result), 202);
    },
  );

  app.post(
    '/api/v1/organizations/:id/activity/:activityId/rollbacks/:rollbackId/resolution',
    { preHandler: authenticate },
    async (request, reply) => {
      const auth = request.auth;
      if (!auth) return undefined;
      const { organizationId, publicationId } = scope(request.params);
      const rollbackId = parseInput(
        uuidSchema,
        (request.params as { rollbackId?: string }).rollbackId,
      );
      const result = await requestConflictResolution(
        { config, database, publisher },
        auth,
        organizationId,
        publicationId,
        rollbackId,
      );
      kick();
      return sendData(reply, request, rollbackDataSchema.parse(result), 202);
    },
  );

  app.post(
    '/api/v1/organizations/:id/activity/:activityId/rollbacks/:rollbackId/merge',
    { preHandler: authenticate },
    async (request, reply) => {
      const auth = request.auth;
      if (!auth) return undefined;
      const { organizationId, publicationId } = scope(request.params);
      const rollbackId = parseInput(
        uuidSchema,
        (request.params as { rollbackId?: string }).rollbackId,
      );
      const input = parseInput(mergeRequestInputSchema, request.body);
      const result = await requestRollbackMerge(
        { config, database, publisher },
        auth,
        organizationId,
        publicationId,
        rollbackId,
        input,
      );
      kick();
      return sendData(reply, request, mergeOperationDataSchema.parse(result), 202);
    },
  );

  app.get(
    '/api/v1/organizations/:id/activity/:activityId/recovery-guide',
    { preHandler: authenticate },
    async (request, reply) => {
      const auth = request.auth;
      if (!auth) return undefined;
      const { organizationId, publicationId } = scope(request.params);
      const guide = await buildRecoveryGuide(
        { config, database, publisher },
        auth,
        organizationId,
        publicationId,
      );
      return sendData(reply, request, recoveryGuideSchema.parse(guide));
    },
  );
}
