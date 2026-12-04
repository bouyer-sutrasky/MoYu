import type { FastifyInstance } from 'fastify';

import {
  publicationDataSchema,
  publicationListDataSchema,
  publicationListQuerySchema,
  publishTaskInputSchema,
  uuidSchema,
} from '@moyu/contracts';
import type { Database } from '@moyu/db';

import type { Authenticate } from '../auth/guards';
import type { ApiConfig } from '../config';
import {
  createPublication,
  getPublication,
  listPublications,
  retryPublication,
  type PublicationDependencies,
} from '../domain/publications';
import type { GitHubPublisher } from '../github/publish';
import { ApiProblem } from '../lib/errors';
import { parseInput, sendData } from '../lib/http';

export interface PublicationRouteDependencies extends PublicationDependencies {
  authenticate: Authenticate;
  /** Kicks the background publisher without making the HTTP request wait for GitHub. */
  kick: () => void;
}

/**
 * Private publish surface. Any active organisation member may publish their own
 * snapshot, but only the initiating account can read, list or retry that
 * operation. The organisation and repository are resolved server-side; a
 * browser-supplied repository that is not the bound target is rejected.
 */
export function registerPublicationRoutes(
  app: FastifyInstance,
  dependencies: PublicationRouteDependencies,
): void {
  const { database, authenticate, publisher, kick } = dependencies;

  app.post(
    '/api/v1/organizations/:id/publications',
    { preHandler: authenticate },
    async (request, reply) => {
      const auth = request.auth;
      if (!auth) throw ApiProblem.unauthorized();
      const organizationId = parseInput(uuidSchema, (request.params as { id?: string }).id);
      const input = parseInput(publishTaskInputSchema, request.body);
      const result = await createPublication(
        { config: dependencies.config, database, publisher },
        auth,
        organizationId,
        input,
      );
      kick();
      const status = result.publication.state === 'published' ? 200 : 202;
      return sendData(reply, request, publicationDataSchema.parse(result), status);
    },
  );

  app.get('/api/v1/publications', { preHandler: authenticate }, async (request, reply) => {
    const auth = request.auth;
    if (!auth) throw ApiProblem.unauthorized();
    const query = parseInput(publicationListQuerySchema, request.query);
    const result = await listPublications(database, auth.owner.id, query);
    return sendData(reply, request, publicationListDataSchema.parse(result));
  });

  app.get('/api/v1/publications/:id', { preHandler: authenticate }, async (request, reply) => {
    const auth = request.auth;
    if (!auth) throw ApiProblem.unauthorized();
    const publicationId = parseInput(uuidSchema, (request.params as { id?: string }).id);
    const result = await getPublication(database, auth.owner.id, publicationId);
    return sendData(reply, request, publicationDataSchema.parse(result));
  });

  app.post(
    '/api/v1/publications/:id/retry',
    { preHandler: authenticate },
    async (request, reply) => {
      const auth = request.auth;
      if (!auth) throw ApiProblem.unauthorized();
      const publicationId = parseInput(uuidSchema, (request.params as { id?: string }).id);
      const result = await retryPublication(database, auth.owner.id, publicationId);
      kick();
      const status = result.publication.state === 'published' ? 200 : 202;
      return sendData(reply, request, publicationDataSchema.parse(result), status);
    },
  );
}

export type { ApiConfig, Database, GitHubPublisher };
