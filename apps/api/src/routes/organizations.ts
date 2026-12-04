import type { FastifyInstance } from 'fastify';

import {
  bindOrganizationRepositoryInputSchema,
  organizationDataSchema,
  organizationListDataSchema,
  teamActivityDataSchema,
  teamActivityQuerySchema,
  uuidSchema,
} from '@moyu/contracts';
import { listOrganizationsForMember, type Database } from '@moyu/db';

import type { Authenticate } from '../auth/guards';
import type { ApiConfig } from '../config';
import {
  bindOrganizationRepository,
  findOrganizationBoundRepository,
  listTeamActivity,
  preparedOrganization,
  requireOrganizationMember,
  toOrganizationSummary,
} from '../domain/organizations';
import { ApiProblem } from '../lib/errors';
import { parseInput, sendData } from '../lib/http';

export interface OrganizationRouteDependencies {
  config: ApiConfig;
  database: Database;
  authenticate: Authenticate;
  /** Administrator role plus a passkey unlock bound to this exact session. */
  authenticateAdmin: Authenticate;
}

/**
 * Organisation surface shared by the five fixed accounts. Reading is scoped to
 * active membership; binding the shared repository additionally requires an
 * unlocked administrator session and is verified against GitHub's numeric
 * organisation id by the domain layer.
 */
export function registerOrganizationRoutes(
  app: FastifyInstance,
  dependencies: OrganizationRouteDependencies,
): void {
  const { config, database, authenticate, authenticateAdmin } = dependencies;

  app.get('/api/v1/organizations', { preHandler: authenticate }, async (request, reply) => {
    const auth = request.auth;
    if (!auth) throw ApiProblem.unauthorized();

    // The seed is repeatable and also runs at API start. Calling it here covers
    // a deployment that upgraded from the stage-1 schema without a restart.
    await preparedOrganization(database);
    const memberships = await listOrganizationsForMember(database, auth.owner.id);
    const summaries = await Promise.all(
      memberships.map(({ organization, membership }) =>
        toOrganizationSummary(config, database, organization, membership),
      ),
    );
    return sendData(reply, request, organizationListDataSchema.parse({ organizations: summaries }));
  });

  app.get(
    '/api/v1/organizations/:id/activity',
    { preHandler: authenticate },
    async (request, reply) => {
      const auth = request.auth;
      if (!auth) throw ApiProblem.unauthorized();
      const organizationId = parseInput(uuidSchema, (request.params as { id?: string }).id);
      const query = parseInput(teamActivityQuerySchema, request.query);
      const access = await requireOrganizationMember(database, organizationId, auth.owner.id);
      const repository = await findOrganizationBoundRepository(database, access.organization.id);
      const activity = await listTeamActivity(
        database,
        access.organization.id,
        repository?.id ?? null,
        query,
      );
      return sendData(reply, request, teamActivityDataSchema.parse(activity));
    },
  );

  app.post(
    '/api/v1/organizations/:id/repository',
    { preHandler: authenticateAdmin },
    async (request, reply) => {
      const auth = request.auth;
      if (!auth) throw ApiProblem.unauthorized();
      const organizationId = parseInput(uuidSchema, (request.params as { id?: string }).id);
      const input = parseInput(bindOrganizationRepositoryInputSchema, request.body);
      const result = await bindOrganizationRepository({
        config,
        database,
        auth,
        organizationId,
        fullName: input.fullName,
      });
      return sendData(reply, request, organizationDataSchema.parse(result));
    },
  );
}
