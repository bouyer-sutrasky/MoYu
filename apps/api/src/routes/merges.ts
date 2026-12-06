import type { FastifyInstance } from 'fastify';

import {
  activityReviewDataSchema,
  mergeOperationDataSchema,
  mergeRequestInputSchema,
  uuidSchema,
} from '@moyu/contracts';
import type { Database } from '@moyu/db';

import type { Authenticate } from '../auth/guards';
import type { ApiConfig } from '../config';
import { loadActivityReview, requestPublicationMerge } from '../domain/merges';
import type { GitHubPublisher } from '../github/publish';
import { parseInput, sendData } from '../lib/http';

export interface MergeRouteDependencies {
  config: ApiConfig;
  database: Database;
  authenticate: Authenticate;
  publisher: GitHubPublisher;
  /** Wakes the background merge worker after a request is accepted. */
  kick: () => void;
}

/**
 * Shared review and merge routes. Both authorise by active organisation
 * membership only; they never accept an owner id, a repository id from the
 * browser or a PR head SHA other than the one returned by the review. The
 * private task review route is untouched and keeps its owner check.
 */
export function registerMergeRoutes(
  app: FastifyInstance,
  dependencies: MergeRouteDependencies,
): void {
  const { config, database, authenticate, publisher, kick } = dependencies;

  app.get(
    '/api/v1/organizations/:id/activity/:activityId/review',
    { preHandler: authenticate },
    async (request, reply) => {
      const auth = request.auth;
      if (!auth) return undefined;
      const organizationId = parseInput(uuidSchema, (request.params as { id?: string }).id);
      const activityId = parseInput(
        uuidSchema,
        (request.params as { activityId?: string }).activityId,
      );
      const review = await loadActivityReview(
        { config, database, publisher },
        auth,
        organizationId,
        activityId,
      );
      return sendData(reply, request, activityReviewDataSchema.parse(review));
    },
  );

  app.post(
    '/api/v1/organizations/:id/activity/:activityId/merge',
    { preHandler: authenticate },
    async (request, reply) => {
      const auth = request.auth;
      if (!auth) return undefined;
      const organizationId = parseInput(uuidSchema, (request.params as { id?: string }).id);
      const activityId = parseInput(
        uuidSchema,
        (request.params as { activityId?: string }).activityId,
      );
      const input = parseInput(mergeRequestInputSchema, request.body);
      const result = await requestPublicationMerge(
        { config, database, publisher },
        auth,
        organizationId,
        activityId,
        input,
      );
      kick();
      return sendData(reply, request, mergeOperationDataSchema.parse(result), 202);
    },
  );
}
