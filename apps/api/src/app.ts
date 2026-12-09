import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import path from 'node:path';

import fastifyCookie from '@fastify/cookie';
import fastifyMultipart from '@fastify/multipart';
import fastifyStatic from '@fastify/static';
import { attachmentLimits, errorResponse, successResponse } from '@moyu/contracts';
import { ensureDefaultOrganization, type Database } from '@moyu/db';
import { sql } from 'drizzle-orm';
import Fastify, { type FastifyError, type FastifyInstance } from 'fastify';
import { z } from 'zod';

import { createAdminAuthenticate, createAuthenticate } from './auth/guards';
import { createMachineAuthenticate } from './auth/machine';
import { SessionService } from './auth/sessions';
import type { ApiConfig } from './config';
import { createAppEventBus, type AppEventBus } from './events/bus';
import { ApiProblem } from './lib/errors';
import { createLoggerOptions } from './logger';
import { registerActivityRoutes } from './routes/activity';
import { registerAttachmentRoutes } from './routes/attachments';
import { registerChatRoutes } from './routes/chat';
import { registerCleanupRoutes } from './routes/cleanup';
import { ensureConfiguredRepository } from './domain/repositories';
import {
  purgeExpiredRepositoryHistory,
  recoverInterruptedDeletions,
} from './domain/repository-removal';
import { registerAuthRoutes } from './routes/auth';
import { registerGithubTokenRoutes } from './routes/github-tokens';
import { registerConversationRoutes } from './routes/conversations';
import { registerEventRoutes } from './routes/events';
import { registerHistoryRoutes } from './routes/history';
import { registerMergeRoutes } from './routes/merges';
import { registerRollbackRoutes } from './routes/rollbacks';
import { registerOrganizationRoutes } from './routes/organizations';
import { registerPublicationRoutes } from './routes/publications';
import { registerPreferenceRoutes } from './routes/preferences';
import { registerRuntimeRoutes } from './routes/runtime';
import { processPublishingOperations, reconcilePublishedPullRequests } from './domain/publications';
import { processPublicationMergeOperations } from './domain/merges';
import { processRollbackOperations } from './domain/rollbacks';
import { createGitHubPublisher, type GitHubPublisher } from './github/publish';
import { registerRepositoryRoutes } from './routes/repositories';
import { registerSuperagentSettingsRoutes } from './routes/superagent-settings';
import { registerReviewRoutes } from './routes/review';
import { registerTaskRoutes } from './routes/tasks';
import { SERVICE_NAME, SERVICE_VERSION } from './version';

export interface BuildAppOptions {
  config: ApiConfig;
  database?: Database;
  /** Test seam: inject the in-process wakeup bus while durable events still come from PostgreSQL. */
  eventBus?: AppEventBus;
  /** Test seam: replace GitHub Issue/PR access without changing production config. */
  publisher?: GitHubPublisher;
  /**
   * Test seam for deterministic lifecycle tests: leave the periodic publication
   * and merge workers stopped so the test drives each tick explicitly.
   */
  backgroundWorkers?: boolean;
}

const SECURITY_HEADERS: Record<string, string> = {
  'x-content-type-options': 'nosniff',
  'referrer-policy': 'no-referrer',
  'x-frame-options': 'DENY',
  'permissions-policy': 'camera=(), microphone=(), geolocation=()',
  'content-security-policy':
    "default-src 'self'; base-uri 'self'; form-action 'self'; frame-ancestors 'none'; img-src 'self' data:; font-src 'self' data:; style-src 'self' 'unsafe-inline'; script-src 'self'; connect-src 'self'",
};

export function buildApp({
  config,
  database,
  eventBus: injectedEventBus,
  publisher: injectedPublisher,
  backgroundWorkers = true,
}: BuildAppOptions): FastifyInstance {
  const app = Fastify({
    logger: createLoggerOptions(config),
    // nginx is the only public listener and proxies from loopback. Trust its
    // X-Forwarded-For so rate limits and logs see the real client address.
    trustProxy: '127.0.0.1',
    genReqId: (request) => {
      const header = request.headers['x-request-id'];
      if (typeof header === 'string' && header.length > 0 && header.length <= 200) {
        return header;
      }
      return randomUUID();
    },
  });

  let historyPurgeTimer: NodeJS.Timeout | undefined;
  let publicationTimer: NodeJS.Timeout | undefined;
  let publicationReconcileTimer: NodeJS.Timeout | undefined;
  let mergeTimer: NodeJS.Timeout | undefined;
  let rollbackTimer: NodeJS.Timeout | undefined;
  if (database) {
    // A removal is a supervisor call plus two durable writes. A service restart
    // between them must not leave the repository permanently "deleting": mark it
    // retryable, and the same DELETE request resumes the idempotent cleanup.
    app.addHook('onReady', async () => {
      await recoverInterruptedDeletions(database);
      await purgeExpiredRepositoryHistory(database);
      // The confirmation promises automatic cleanup after 30 days, not only on
      // the next restart. Re-running takes the same row locks as a re-add.
      historyPurgeTimer = setInterval(
        () => {
          void purgeExpiredRepositoryHistory(database).catch((error: unknown) => {
            app.log.warn(
              {
                event: 'repository.history_purge_failed',
                error: error instanceof Error ? error.message.slice(0, 300) : String(error),
              },
              'expired repository history purge failed',
            );
          });
        },
        60 * 60 * 1000,
      );
      historyPurgeTimer.unref();
    });
  }

  const eventBus = injectedEventBus ?? createAppEventBus();
  const ownsEventBus = injectedEventBus === undefined;
  app.addHook('onClose', async () => {
    if (historyPurgeTimer) clearInterval(historyPurgeTimer);
    if (publicationTimer) clearInterval(publicationTimer);
    if (publicationReconcileTimer) clearInterval(publicationReconcileTimer);
    if (mergeTimer) clearInterval(mergeTimer);
    if (rollbackTimer) clearInterval(rollbackTimer);
    if (ownsEventBus) {
      eventBus.close();
    }
  });

  app.addHook('onSend', async (request, reply) => {
    reply.header('x-request-id', request.id);
    for (const [name, value] of Object.entries(SECURITY_HEADERS)) {
      // A route may narrow a policy for one response (the attachment download
      // adds `sandbox`); the process-wide default must not overwrite it.
      if (name === 'content-security-policy' && reply.getHeader(name)) continue;
      reply.header(name, value);
    }
  });

  app.addHook('onRequest', async (request) => {
    const method = request.method.toUpperCase();
    if (!request.url.startsWith('/api/') || method === 'GET' || method === 'HEAD') {
      return;
    }
    const origin = request.headers.origin;
    if (origin && origin !== config.webauthnOrigin) {
      throw ApiProblem.forbidden('Request origin does not match the configured WebAuthn origin');
    }
  });

  app.register(fastifyCookie, {});
  // Attachment upload is the only multipart route. The per-file limit is a
  // hard ceiling: the plugin aborts the stream, so nothing reaches storage or
  // the database when a file is too large.
  app.register(fastifyMultipart, {
    limits: { fileSize: attachmentLimits.maxFileBytes, files: 1, fields: 4 },
  });

  const webDistDir = config.webDistDir ? path.resolve(config.webDistDir) : null;
  const hasWebBuild = Boolean(webDistDir && existsSync(path.join(webDistDir, 'index.html')));
  if (webDistDir && hasWebBuild) {
    app.register(fastifyStatic, {
      root: webDistDir,
      prefix: '/',
      index: ['index.html'],
      cacheControl: false,
      setHeaders(response, filePath) {
        const immutable = filePath.includes(`${path.sep}assets${path.sep}`);
        response.header(
          'cache-control',
          immutable ? 'public, max-age=31536000, immutable' : 'no-cache',
        );
      },
    });
  }

  const sessionService = database
    ? new SessionService(database, config.sessionTtlMs, eventBus)
    : undefined;

  if (database && sessionService) {
    const authenticate = createAuthenticate({ config, sessions: sessionService });
    const authenticateAdmin = createAdminAuthenticate({ config, sessions: sessionService });
    const machineAuthenticate = createMachineAuthenticate(config);
    registerAuthRoutes(app, { config, database, sessions: sessionService });
    registerRepositoryRoutes(app, {
      config,
      database,
      authenticate,
      authenticateAdmin,
    });
    registerSuperagentSettingsRoutes(app, {
      config,
      database,
      authenticate: authenticateAdmin,
      events: eventBus,
    });
    registerChatRoutes(app, authenticateAdmin);
    registerOrganizationRoutes(app, {
      config,
      database,
      authenticate,
      authenticateAdmin,
    });
    registerGithubTokenRoutes(app, { config, database, authenticate });
    const publisher = injectedPublisher ?? createGitHubPublisher(config);
    const publicationDependencies = { config, database, publisher };
    let publishing = false;
    const runPublicationCycle = async () => {
      if (publishing) return;
      publishing = true;
      try {
        await processPublishingOperations(publicationDependencies, app.log);
      } catch (error) {
        app.log.warn(
          { err: error, event: 'publication.worker_failed' },
          'publication worker iteration failed',
        );
      } finally {
        publishing = false;
      }
    };
    registerPublicationRoutes(app, {
      config,
      database,
      authenticate,
      publisher,
      kick: () => {
        if (backgroundWorkers) void runPublicationCycle();
      },
    });
    let merging = false;
    const runMergeCycle = async () => {
      if (merging) return;
      merging = true;
      try {
        await processPublicationMergeOperations(publicationDependencies, app.log);
      } catch (error) {
        app.log.warn(
          { err: error, event: 'publication.merge_worker_failed' },
          'merge worker iteration failed',
        );
      } finally {
        merging = false;
      }
    };
    registerMergeRoutes(app, {
      config,
      database,
      authenticate,
      publisher,
      kick: () => {
        if (backgroundWorkers) void runMergeCycle();
      },
    });
    let rollingBack = false;
    const runRollbackCycle = async () => {
      if (rollingBack) return;
      rollingBack = true;
      try {
        await processRollbackOperations(publicationDependencies, app.log);
      } catch (error) {
        app.log.warn(
          { err: error, event: 'publication.rollback_worker_failed' },
          'rollback worker iteration failed',
        );
      } finally {
        rollingBack = false;
      }
    };
    registerRollbackRoutes(app, {
      config,
      database,
      authenticate,
      publisher,
      kick: () => {
        if (backgroundWorkers) void runRollbackCycle();
      },
    });
    // Resume interrupted publication attempts after a restart and keep
    // refreshing open published PRs from GitHub. Both are bounded ticks; the
    // request path only queues work and never waits for GitHub.
    app.addHook('onReady', async () => {
      if (!backgroundWorkers) return;
      publicationTimer = setInterval(() => {
        void runPublicationCycle();
      }, 2_000);
      publicationTimer.unref();
      publicationReconcileTimer = setInterval(() => {
        void reconcilePublishedPullRequests(publicationDependencies, app.log);
      }, 10_000);
      publicationReconcileTimer.unref();
      mergeTimer = setInterval(() => {
        void runMergeCycle();
      }, 2_000);
      mergeTimer.unref();
      rollbackTimer = setInterval(() => {
        void runRollbackCycle();
      }, 2_000);
      rollbackTimer.unref();
      await runPublicationCycle();
    });
    registerPreferenceRoutes(app, { config, database, authenticate });
    registerEventRoutes(app, {
      database,
      sessions: sessionService,
      events: eventBus,
      authenticate,
    });
    registerConversationRoutes(app, { config, database, authenticate, events: eventBus });
    registerActivityRoutes(app, { database, authenticate });
    registerHistoryRoutes(app, { database, authenticate });
    registerCleanupRoutes(app, { config, database, authenticate });
    registerTaskRoutes(app, { config, database, authenticate, events: eventBus });
    registerRuntimeRoutes(app, {
      config,
      database,
      authenticate,
      machineAuthenticate,
      events: eventBus,
    });
    registerAttachmentRoutes(app, { config, database, authenticate });
    registerReviewRoutes(app, { config, database, authenticate });

    // Bind the configured repository once the owner exists; a first boot before
    // Passkey registration simply waits for a later call (list, conversation,
    // model catalog) to bind it again.
    app.addHook('onReady', async () => {
      try {
        // Create the fixed organisation and add the five accounts as members.
        // This is repeatable and also runs in `auth:migrate`; the extra call
        // covers an upgraded stage-1 database without requiring the CLI again.
        await ensureDefaultOrganization(database);
      } catch (error) {
        app.log.warn({ err: error, event: 'organization.seed_failed' }, 'organisation seed failed');
      }
      try {
        const repository = await ensureConfiguredRepository(database, config);
        if (repository) {
          app.log.info(
            {
              event: 'repository.bound',
              repository: repository.fullName,
              bridge: Boolean(repository.bridgeUrl),
            },
            'repository runtime binding is active',
          );
        }
      } catch (error) {
        app.log.warn({ err: error, event: 'repository.bind_failed' }, 'repository binding failed');
      }
    });
  }

  app.get('/healthz', async (request) =>
    successResponse(
      {
        status: 'ok' as const,
        service: SERVICE_NAME,
        version: SERVICE_VERSION,
        uptimeSeconds: Math.floor(process.uptime()),
        timestamp: new Date().toISOString(),
      },
      request.id,
    ),
  );

  app.get('/readyz', async (request, reply) => {
    if (!database) {
      return reply
        .code(503)
        .send(
          errorResponse('dependency_unavailable', 'Database is not configured', true, request.id),
        );
    }

    try {
      await database.execute(sql`select 1`);
      return successResponse({ status: 'ok' as const, database: 'ok' as const }, request.id);
    } catch (error) {
      request.log.error(
        { err: error, event: 'readiness.database_failed' },
        'readiness check failed',
      );
      return reply
        .code(503)
        .send(errorResponse('dependency_unavailable', 'Database is unavailable', true, request.id));
    }
  });

  app.setNotFoundHandler((request, reply) => {
    const method = request.method.toUpperCase();
    if (
      hasWebBuild &&
      webDistDir &&
      (method === 'GET' || method === 'HEAD') &&
      !request.url.startsWith('/api/') &&
      !request.url.startsWith('/healthz') &&
      !request.url.startsWith('/readyz')
    ) {
      return reply.sendFile('index.html');
    }
    return reply.code(404).send(errorResponse('not_found', 'Route not found', false, request.id));
  });

  app.setErrorHandler((error, request, reply) => {
    if (error instanceof ApiProblem) {
      if (error.statusCode >= 500) {
        request.log.error({ err: error, event: 'request.failed' }, 'request failed');
      } else {
        request.log.warn(
          { err: error, event: 'request.rejected', code: error.code },
          'request rejected',
        );
      }
      return reply
        .code(error.statusCode)
        .send(errorResponse(error.code, error.message, error.retryable, request.id));
    }

    if (error instanceof z.ZodError) {
      request.log.warn({ err: error, event: 'request.invalid' }, 'request validation failed');
      return reply
        .code(422)
        .send(
          errorResponse(
            'invalid_request',
            error.issues[0]?.message ?? 'Invalid request',
            false,
            request.id,
          ),
        );
    }

    const fastifyError = error as FastifyError;
    const status = fastifyError.validation ? 422 : (fastifyError.statusCode ?? 500);

    if (status >= 500) {
      request.log.error({ err: error, event: 'request.failed' }, 'request failed');
    } else {
      request.log.warn({ err: error, event: 'request.rejected' }, 'request rejected');
    }

    const code =
      status === 413
        ? 'payload_too_large'
        : status === 404
          ? 'not_found'
          : status === 401
            ? 'unauthorized'
            : status === 403
              ? 'forbidden'
              : status === 409
                ? 'conflict'
                : status === 429
                  ? 'rate_limited'
                  : status >= 500
                    ? 'internal_error'
                    : 'invalid_request';

    return reply
      .code(status)
      .send(
        errorResponse(
          code,
          status >= 500 ? 'Internal server error' : fastifyError.message,
          status >= 500,
          request.id,
        ),
      );
  });

  return app;
}
