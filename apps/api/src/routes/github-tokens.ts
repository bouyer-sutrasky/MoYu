import type { FastifyInstance } from 'fastify';

import { ownerGithubTokenDataSchema, saveOwnerGithubTokenInputSchema } from '@moyu/contracts';
import type { Database } from '@moyu/db';

import type { Authenticate } from '../auth/guards';
import type { ApiConfig } from '../config';
import {
  deleteOwnerGithubToken,
  getOwnerGithubTokenSummary,
  saveOwnerGithubToken,
} from '../domain/github-tokens';
import { ApiProblem } from '../lib/errors';
import { parseInput, sendData } from '../lib/http';

export interface GithubTokenRouteDependencies {
  config: ApiConfig;
  database: Database;
  authenticate: Authenticate;
}

/**
 * Per-account Fine-grained PAT management. Each organisation member binds their
 * own GitHub token so Issues they publish from MoYu are authored by their own
 * human GitHub account. Tokens are encrypted at rest and never read back.
 */
export function registerGithubTokenRoutes(
  app: FastifyInstance,
  dependencies: GithubTokenRouteDependencies,
): void {
  const { config, database, authenticate } = dependencies;

  app.get('/api/v1/account/github-token', { preHandler: authenticate }, async (request, reply) => {
    const auth = request.auth;
    if (!auth) throw ApiProblem.unauthorized();
    const result = await getOwnerGithubTokenSummary(database, auth.owner.id);
    return sendData(reply, request, ownerGithubTokenDataSchema.parse(result));
  });

  app.put('/api/v1/account/github-token', { preHandler: authenticate }, async (request, reply) => {
    const auth = request.auth;
    if (!auth) throw ApiProblem.unauthorized();
    const input = parseInput(saveOwnerGithubTokenInputSchema, request.body);
    const result = await saveOwnerGithubToken(config, database, auth.owner.id, input.token);
    return sendData(reply, request, ownerGithubTokenDataSchema.parse(result));
  });

  app.delete(
    '/api/v1/account/github-token',
    { preHandler: authenticate },
    async (request, reply) => {
      const auth = request.auth;
      if (!auth) throw ApiProblem.unauthorized();
      const result = await deleteOwnerGithubToken(database, auth.owner.id);
      return sendData(reply, request, ownerGithubTokenDataSchema.parse(result));
    },
  );
}
