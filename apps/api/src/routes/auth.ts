import { and, eq, isNull, sql } from 'drizzle-orm';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';

import {
  accountLoginInputSchema,
  accountVerificationInputSchema,
  authMeDataSchema,
  bootstrapExchangeInputSchema,
  credentialListDataSchema,
  loginVerifyInputSchema,
  registrationOptionsInputSchema,
  registrationVerifyInputSchema,
  sessionListDataSchema,
  uuidSchema,
  type PasskeyCredentialSummary,
} from '@moyu/contracts';
import type { AuthenticationResponseJSON, RegistrationResponseJSON } from '@simplewebauthn/server';
import {
  bootstrapCodes,
  findAccountByLoginName,
  owners,
  passkeyCredentials,
  sessions,
  type Database,
  type Owner,
  type PasskeyCredential,
  type Session,
} from '@moyu/db';

import type { ApiConfig } from '../config';
import {
  exchangeBootstrapCode,
  readOwnerAuthState,
  resolveBootstrapToken,
} from '../auth/bootstrap';
import { consumeChallenge, createChallenge } from '../auth/challenges';
import {
  bootstrapCookieName,
  clearBootstrapCookie,
  clearSessionCookie,
  sessionCookieName,
  setBootstrapCookie,
  setSessionCookie,
} from '../auth/cookies';
import { createAuthenticate, requireAdminUnlocked } from '../auth/guards';
import { lockAuthState } from '../auth/locks';
import {
  generateAuthenticationOptionsFor,
  generateRegistrationOptionsFor,
  toCredentialDescriptor,
  verifyAuthentication,
  verifyRegistration,
} from '../auth/passkey';
import type { CreatedSession, SessionService } from '../auth/sessions';
import { ApiProblem } from '../lib/errors';
import { clientIp, parseInput, sendData } from '../lib/http';
import { createRateLimiter, type RateLimiter } from '../lib/rate-limit';

export interface AuthRouteDependencies {
  config: ApiConfig;
  database: Database;
  sessions: SessionService;
}

function toCredentialSummary(credential: PasskeyCredential): PasskeyCredentialSummary {
  return {
    id: credential.id,
    label: credential.label,
    deviceType: credential.deviceType,
    backedUp: credential.backedUp,
    transports: credential.transports,
    createdAt: credential.createdAt.toISOString(),
    lastUsedAt: credential.lastUsedAt?.toISOString() ?? null,
  };
}

function toSessionSummary(session: Session, current: boolean) {
  return {
    id: session.id,
    userAgent: session.userAgent,
    authMethod: session.authMethod,
    createdAt: session.createdAt.toISOString(),
    lastUsedAt: session.lastUsedAt.toISOString(),
    expiresAt: session.expiresAt.toISOString(),
    current,
  };
}

function toAccountSummary(owner: Owner) {
  return {
    id: owner.id,
    loginName: owner.loginName,
    displayName: owner.displayName,
    role: owner.role,
    status: owner.status,
  };
}

function toAccountChoice(owner: Owner) {
  return {
    loginName: owner.loginName,
    displayName: owner.displayName,
    role: owner.role,
  };
}

async function activeCredentials(database: Pick<Database, 'select'>, ownerId: string) {
  return database
    .select()
    .from(passkeyCredentials)
    .where(and(eq(passkeyCredentials.ownerId, ownerId), isNull(passkeyCredentials.revokedAt)))
    .orderBy(passkeyCredentials.createdAt);
}

async function buildMe(
  database: Database,
  owner: Owner,
  session: Session,
  credentials: PasskeyCredential[] = [],
) {
  const list = credentials.length > 0 ? credentials : await activeCredentials(database, owner.id);
  const adminUnlocked = Boolean(session.adminUnlockedAt);
  return authMeDataSchema.parse({
    owner: {
      ...toAccountSummary(owner),
      loginVerificationRequired: owner.loginVerificationRequired,
    },
    session: toSessionSummary(session, true),
    credentials: list.map(toCredentialSummary),
    adminUnlocked,
    adminUnlockable: owner.role === 'admin' && list.length > 0 && !adminUnlocked,
  });
}

function enforceRateLimit(limiter: RateLimiter, key: string): void {
  if (!limiter.take(key)) {
    throw new ApiProblem(429, 'rate_limited', 'Too many authentication attempts; retry later', {
      retryable: true,
    });
  }
}

function asResponseObject<T>(value: unknown, message: string): T {
  if (typeof value !== 'object' || value === null) {
    throw ApiProblem.invalid(message);
  }
  return value as T;
}

function isUniqueViolation(error: unknown): boolean {
  if (typeof error !== 'object' || error === null) {
    return false;
  }
  const candidate = error as { code?: unknown; cause?: { code?: unknown } };
  return candidate.code === '23505' || candidate.cause?.code === '23505';
}

function requireAccount(account: Owner | null | undefined, message: string): Owner {
  if (!account) {
    throw ApiProblem.unauthorized(message);
  }
  if (account.status !== 'active') {
    throw ApiProblem.unauthorized('This account is disabled');
  }
  return account;
}

function assertAccountLoginAllowed(config: ApiConfig, account: Owner): void {
  // Stage 1 gate: until per-owner access control lands, only the administrator
  // may start a browser session.
  if (!config.accountsEnabled && account.role !== 'admin') {
    throw ApiProblem.unauthorized('Account login is not enabled on this deployment');
  }
}

function assertBootstrapAccountAllowed(config: ApiConfig, account: Owner): void {
  // A member binding code also establishes a passkey session. Keep that path
  // closed while the multi-account feature gate is off.
  if (!config.accountsEnabled && account.role !== 'admin') {
    throw ApiProblem.forbidden('Member enrollment is not enabled on this deployment');
  }
}

export function registerAuthRoutes(
  app: FastifyInstance,
  dependencies: AuthRouteDependencies,
): void {
  const { config, database, sessions: sessionService } = dependencies;
  const exchangeLimiter = createRateLimiter({ limit: 20, windowMs: 10 * 60 * 1000 });
  const accountLoginLimiter = createRateLimiter({ limit: 30, windowMs: 60 * 1000 });
  const loginVerifyLimiter = createRateLimiter({ limit: 60, windowMs: 60 * 1000 });
  const adminUnlockLimiter = createRateLimiter({ limit: 30, windowMs: 60 * 1000 });

  const authenticate = createAuthenticate({ config, sessions: sessionService });

  app.get('/api/v1/auth/state', async (request, reply) => {
    const state = await readOwnerAuthState(database);
    return sendData(reply, request, {
      initialized: state.initialized,
      activeCredentialCount: state.activeCredentialCount,
      setupOpen: state.setupOpen,
      recoveryOpen: state.recoveryOpen,
      accountsEnabled: config.accountsEnabled,
      rpId: config.webauthnRpId,
      origin: config.webauthnOrigin,
    });
  });

  app.post('/api/v1/auth/bootstrap/exchange', async (request, reply) => {
    enforceRateLimit(exchangeLimiter, clientIp(request));
    const input = parseInput(bootstrapExchangeInputSchema, request.body);
    const exchanged = await exchangeBootstrapCode(database, {
      code: input.code,
      ttlMs: config.bootstrapTtlMs,
      requestIp: clientIp(request),
    });

    assertBootstrapAccountAllowed(config, exchanged.account);
    setBootstrapCookie(reply, config, exchanged.token, exchanged.registrationExpiresAt);
    request.log.info(
      {
        event: 'auth.bootstrap_exchanged',
        purpose: exchanged.row.purpose,
        account: exchanged.account.loginName,
      },
      'binding code exchanged for a registration-only token',
    );

    return sendData(reply, request, {
      purpose: exchanged.row.purpose,
      account: toAccountChoice(exchanged.account),
      expiresAt: exchanged.row.expiresAt.toISOString(),
      registrationExpiresAt: exchanged.registrationExpiresAt.toISOString(),
    });
  });

  const issueLoginChallenge = async (
    request: FastifyRequest,
    reply: FastifyReply,
    account: Owner,
  ) => {
    const credentials = await activeCredentials(database, account.id);
    if (credentials.length === 0) {
      throw ApiProblem.conflict(
        'This account requires a passkey but has none; ask the operator for a recovery code',
      );
    }
    const options = await generateAuthenticationOptionsFor(
      config,
      credentials.map(toCredentialDescriptor),
    );
    const challenge = await createChallenge(database, {
      kind: 'authentication',
      purpose: 'login',
      ownerId: account.id,
      options: options as unknown as Record<string, unknown>,
      context: { loginName: account.loginName },
      ttlMs: config.challengeTtlMs,
    });
    request.log.info(
      { event: 'auth.login_passkey_challenge', account: account.loginName },
      'name login requires a passkey ceremony',
    );
    return sendData(reply, request, {
      status: 'passkey_required' as const,
      ceremonyId: challenge.id,
      optionsJSON: options as unknown as Record<string, unknown>,
      account: toAccountChoice(account),
    });
  };

  app.post('/api/v1/auth/accounts/login', async (request, reply) => {
    enforceRateLimit(accountLoginLimiter, clientIp(request));
    const input = parseInput(accountLoginInputSchema, request.body);
    const initial = requireAccount(
      await findAccountByLoginName(database, input.loginName),
      'Unknown or disabled account',
    );
    assertAccountLoginAllowed(config, initial);

    if (initial.loginVerificationRequired) {
      return issueLoginChallenge(request, reply, initial);
    }

    // Re-read the policy and create the name session under the same lock that
    // the verification toggle and its session sweep take. A concurrent toggle
    // therefore either observes this session and revokes it, or this login sees
    // the enabled policy and returns a passkey challenge instead.
    const outcome = await database.transaction(async (transaction) => {
      await lockAuthState(transaction);
      const [fresh] = await transaction
        .select()
        .from(owners)
        .where(eq(owners.id, initial.id))
        .limit(1);
      const account = requireAccount(fresh, 'Account no longer exists');
      assertAccountLoginAllowed(config, account);
      if (account.loginVerificationRequired) {
        return { kind: 'passkey' as const, account };
      }
      const created = await sessionService.create(
        {
          ownerId: account.id,
          credentialId: null,
          authMethod: 'name',
          userAgent: request.headers['user-agent'] ?? null,
        },
        transaction,
      );
      return { kind: 'signed_in' as const, account, created };
    });

    if (outcome.kind === 'passkey') {
      return issueLoginChallenge(request, reply, outcome.account);
    }

    setSessionCookie(reply, config, outcome.created.token, outcome.created.session.expiresAt);
    request.log.info(
      { event: 'auth.login', method: 'name', account: outcome.account.loginName },
      'account signed in with a login name',
    );
    return sendData(reply, request, {
      status: 'signed_in' as const,
      me: await buildMe(database, outcome.account, outcome.created.session),
      expiresAt: outcome.created.session.expiresAt.toISOString(),
    });
  });

  const verifyLoginCeremony = async (request: FastifyRequest, reply: FastifyReply) => {
    enforceRateLimit(loginVerifyLimiter, clientIp(request));
    const input = parseInput(loginVerifyInputSchema, request.body);
    const challenge = await consumeChallenge(database, input.ceremonyId, 'authentication', 'login');
    const challengeOwnerId = challenge.ownerId;
    if (!challengeOwnerId) {
      throw ApiProblem.unauthorized('Challenge is not bound to an account');
    }

    const [account] = await database
      .select()
      .from(owners)
      .where(eq(owners.id, challengeOwnerId))
      .limit(1);
    const resolved = requireAccount(account, 'Account no longer exists');
    assertAccountLoginAllowed(config, resolved);

    const response = asResponseObject<AuthenticationResponseJSON>(
      input.response,
      'response must be an authentication response object',
    );
    const [credential] = await database
      .select()
      .from(passkeyCredentials)
      .where(
        and(
          eq(passkeyCredentials.credentialId, response.id),
          eq(passkeyCredentials.ownerId, resolved.id),
          isNull(passkeyCredentials.revokedAt),
        ),
      )
      .limit(1);

    if (!credential) {
      throw ApiProblem.unauthorized('Unknown or revoked passkey');
    }

    let verification;
    try {
      verification = await verifyAuthentication(config, {
        response,
        expectedChallenge: challenge.challenge,
        credential,
      });
    } catch (error) {
      request.log.warn({ err: error, event: 'auth.login_failed' }, 'login rejected');
      throw ApiProblem.unauthorized('Passkey authentication failed');
    }
    if (!verification.verified) {
      throw ApiProblem.unauthorized('Passkey authentication failed');
    }

    const created = await database.transaction(async (transaction) => {
      await lockAuthState(transaction);
      const [updatedCredential] = await transaction
        .update(passkeyCredentials)
        .set({
          counter: verification.authenticationInfo.newCounter,
          lastUsedAt: sql`now()`,
        })
        .where(
          and(
            eq(passkeyCredentials.id, credential.id),
            eq(passkeyCredentials.ownerId, resolved.id),
            isNull(passkeyCredentials.revokedAt),
          ),
        )
        .returning();
      if (!updatedCredential) {
        throw ApiProblem.unauthorized('Passkey was revoked during authentication');
      }
      return sessionService.create(
        {
          ownerId: resolved.id,
          credentialId: credential.id,
          authMethod: 'passkey',
          userAgent: request.headers['user-agent'] ?? null,
        },
        transaction,
      );
    });
    setSessionCookie(reply, config, created.token, created.session.expiresAt);
    request.log.info(
      { event: 'auth.login', method: 'passkey', account: resolved.loginName },
      'account signed in with a passkey',
    );
    return sendData(reply, request, {
      me: await buildMe(database, resolved, created.session),
      expiresAt: created.session.expiresAt.toISOString(),
    });
  };

  app.post('/api/v1/auth/accounts/login/verify', verifyLoginCeremony);
  // Compatibility alias for clients that complete the passkey step of name login
  // at the historical path. The challenge is still bound to an account and purpose.
  app.post('/api/v1/auth/login/verify', verifyLoginCeremony);

  app.post(
    '/api/v1/auth/admin/unlock/options',
    { preHandler: authenticate },
    async (request, reply) => {
      enforceRateLimit(adminUnlockLimiter, clientIp(request));
      const auth = request.auth;
      if (!auth) {
        throw ApiProblem.unauthorized();
      }
      if (auth.owner.role !== 'admin') {
        throw ApiProblem.forbidden('Administrator access is required');
      }
      const credentials = await activeCredentials(database, auth.owner.id);
      if (credentials.length === 0) {
        throw ApiProblem.conflict(
          'No administrator passkey remains; use the server recovery command before unlocking',
        );
      }
      const options = await generateAuthenticationOptionsFor(
        config,
        credentials.map(toCredentialDescriptor),
      );
      const challenge = await createChallenge(database, {
        kind: 'authentication',
        purpose: 'admin_unlock',
        ownerId: auth.owner.id,
        options: options as unknown as Record<string, unknown>,
        context: { sessionId: auth.session.id },
        ttlMs: config.challengeTtlMs,
      });
      return sendData(reply, request, {
        ceremonyId: challenge.id,
        optionsJSON: options as unknown as Record<string, unknown>,
      });
    },
  );

  app.post(
    '/api/v1/auth/admin/unlock/verify',
    { preHandler: authenticate },
    async (request, reply) => {
      enforceRateLimit(adminUnlockLimiter, clientIp(request));
      const auth = request.auth;
      if (!auth) {
        throw ApiProblem.unauthorized();
      }
      if (auth.owner.role !== 'admin') {
        throw ApiProblem.forbidden('Administrator access is required');
      }
      const input = parseInput(loginVerifyInputSchema, request.body);
      const challenge = await consumeChallenge(
        database,
        input.ceremonyId,
        'authentication',
        'admin_unlock',
      );
      if (challenge.ownerId !== auth.owner.id) {
        throw ApiProblem.unauthorized('Unlock ceremony belongs to a different account');
      }
      const ceremonySessionId =
        typeof challenge.context.sessionId === 'string' ? challenge.context.sessionId : '';
      if (ceremonySessionId !== auth.session.id) {
        throw ApiProblem.unauthorized('Unlock ceremony belongs to a different session');
      }

      const response = asResponseObject<AuthenticationResponseJSON>(
        input.response,
        'response must be an authentication response object',
      );
      const [credential] = await database
        .select()
        .from(passkeyCredentials)
        .where(
          and(
            eq(passkeyCredentials.credentialId, response.id),
            eq(passkeyCredentials.ownerId, auth.owner.id),
            isNull(passkeyCredentials.revokedAt),
          ),
        )
        .limit(1);
      if (!credential) {
        throw ApiProblem.unauthorized('Unknown or revoked passkey');
      }

      let verification;
      try {
        verification = await verifyAuthentication(config, {
          response,
          expectedChallenge: challenge.challenge,
          credential,
        });
      } catch (error) {
        request.log.warn({ err: error, event: 'auth.admin_unlock_failed' }, 'unlock rejected');
        throw ApiProblem.unauthorized('Passkey authentication failed');
      }
      if (!verification.verified) {
        throw ApiProblem.unauthorized('Passkey authentication failed');
      }

      const unlockedAt = new Date();
      await database.transaction(async (transaction) => {
        await lockAuthState(transaction);
        const [updatedCredential] = await transaction
          .update(passkeyCredentials)
          .set({
            counter: verification.authenticationInfo.newCounter,
            lastUsedAt: sql`now()`,
          })
          .where(
            and(
              eq(passkeyCredentials.id, credential.id),
              eq(passkeyCredentials.ownerId, auth.owner.id),
              isNull(passkeyCredentials.revokedAt),
            ),
          )
          .returning();
        if (!updatedCredential) {
          throw ApiProblem.unauthorized('Passkey was revoked during authentication');
        }
        const [unlocked] = await transaction
          .update(sessions)
          .set({ adminUnlockedAt: unlockedAt })
          .where(and(eq(sessions.id, auth.session.id), isNull(sessions.revokedAt)))
          .returning({ id: sessions.id });
        if (!unlocked) {
          throw ApiProblem.unauthorized('Session is no longer active');
        }
      });

      request.log.info(
        {
          event: 'auth.admin_unlocked',
          sessionId: auth.session.id,
          account: auth.owner.loginName,
        },
        'administrator surface unlocked with a passkey',
      );
      const [currentSession] = await database
        .select()
        .from(sessions)
        .where(eq(sessions.id, auth.session.id))
        .limit(1);
      if (!currentSession) {
        throw ApiProblem.unauthorized('Session is no longer active');
      }
      return sendData(reply, request, {
        unlocked: true as const,
        unlockedAt: unlockedAt.toISOString(),
        me: await buildMe(database, auth.owner, currentSession),
      });
    },
  );

  app.post('/api/v1/auth/admin/lock', { preHandler: authenticate }, async (request, reply) => {
    const auth = request.auth;
    if (!auth) {
      throw ApiProblem.unauthorized();
    }
    if (auth.owner.role !== 'admin') {
      throw ApiProblem.forbidden('Administrator access is required');
    }
    await database.transaction(async (transaction) => {
      // Relock shares the auth-state lock with credential writes, so a write
      // that already passed its pre-check observes the cleared unlock.
      await lockAuthState(transaction);
      const [updated] = await transaction
        .update(sessions)
        .set({ adminUnlockedAt: null })
        .where(and(eq(sessions.id, auth.session.id), isNull(sessions.revokedAt)))
        .returning({ id: sessions.id });
      if (!updated) {
        throw ApiProblem.unauthorized('Session is no longer active');
      }
    });
    return sendData(reply, request, { unlocked: false as const, unlockedAt: null });
  });

  app.put(
    '/api/v1/auth/account/verification',
    { preHandler: authenticate },
    async (request, reply) => {
      const auth = request.auth;
      if (!auth) {
        throw ApiProblem.unauthorized();
      }
      const input = parseInput(accountVerificationInputSchema, request.body);

      if (input.required) {
        const outcome = await database.transaction(async (transaction) => {
          // Session and credential state are re-read under the same lock that
          // operator recovery uses, so a revoked session cannot change policy.
          await lockAuthState(transaction);
          const authorized = await sessionService.resolveActiveById(transaction, auth.session.id);
          if (!authorized) {
            throw ApiProblem.unauthorized('Signed-in session is no longer authorized');
          }
          const active = await activeCredentials(transaction, authorized.owner.id);
          if (active.length === 0) {
            throw ApiProblem.conflict(
              'Register a passkey from a server binding code before requiring login verification',
            );
          }
          await transaction
            .update(owners)
            .set({ loginVerificationRequired: true, updatedAt: sql`now()` })
            .where(eq(owners.id, authorized.owner.id));
          const revoked = await sessionService.revokeNameSessions(authorized.owner.id, transaction);
          return {
            revoked,
            signedOut: authorized.session.authMethod === 'name',
            owner: authorized.owner,
          };
        });
        sessionService.announceRevokedSessions(outcome.revoked);
        if (outcome.signedOut) {
          clearSessionCookie(reply, config);
        }
        request.log.info(
          {
            event: 'auth.login_verification_enabled',
            account: outcome.owner.loginName,
            revokedSessions: outcome.revoked.length,
          },
          'login verification enabled and name sessions revoked',
        );
        return sendData(reply, request, {
          loginVerificationRequired: true,
          sessionsRevoked: outcome.revoked.length,
          signedOut: outcome.signedOut,
        });
      }

      // Disabling verification requires a live passkey-authenticated session and
      // a valid credential, re-read inside the policy write transaction.
      const owner = await database.transaction(async (transaction) => {
        await lockAuthState(transaction);
        const authorized = await sessionService.resolveActiveById(transaction, auth.session.id);
        if (!authorized) {
          throw ApiProblem.unauthorized('Signed-in session is no longer authorized');
        }
        if (authorized.session.authMethod !== 'passkey') {
          throw ApiProblem.forbidden('Sign in with a passkey before disabling login verification');
        }
        const active = await activeCredentials(transaction, authorized.owner.id);
        if (active.length === 0) {
          throw ApiProblem.forbidden(
            'A valid passkey is required before disabling login verification',
          );
        }
        await transaction
          .update(owners)
          .set({ loginVerificationRequired: false, updatedAt: sql`now()` })
          .where(eq(owners.id, authorized.owner.id));
        return authorized.owner;
      });
      request.log.info(
        { event: 'auth.login_verification_disabled', account: owner.loginName },
        'login verification disabled',
      );
      return sendData(reply, request, {
        loginVerificationRequired: false,
        sessionsRevoked: 0,
        signedOut: false,
      });
    },
  );

  app.post('/api/v1/auth/registration/options', async (request, reply) => {
    const input = parseInput(registrationOptionsInputSchema, request.body ?? {});

    const sessionToken = request.cookies[sessionCookieName(config)] ?? '';
    const sessionContext = await sessionService.resolve(sessionToken);
    const bootstrapToken = request.cookies[bootstrapCookieName(config)] ?? '';

    let account: Owner;
    let ceremonyContext: Record<string, unknown>;
    let bootstrap: Awaited<ReturnType<typeof resolveBootstrapToken>> = null;
    let excluded: ReturnType<typeof toCredentialDescriptor>[] = [];

    if (sessionContext) {
      account = requireAccount(sessionContext.owner, 'Signed-in session is no longer valid');
      // Changing the administrator's own passkeys is a management action, not a
      // development action: a name-only admin session must unlock first.
      if (account.role === 'admin') {
        requireAdminUnlocked(sessionContext);
      }
      const existing = await activeCredentials(database, account.id);
      if (existing.length === 0) {
        throw ApiProblem.conflict(
          'The first passkey on this account needs a server-generated binding code',
        );
      }
      ceremonyContext = {
        kind: 'session',
        sessionId: sessionContext.session.id,
        ownerId: account.id,
      };
      // Adding a passkey from a signed-in session may legitimately use the same
      // authenticator again; WebAuthn's excludeCredentials would make the
      // authenticator refuse with InvalidStateError. Duplicate credential IDs are
      // still rejected by the database unique index at verify time.
    } else {
      bootstrap = await resolveBootstrapToken(database, bootstrapToken);
      if (!bootstrap) {
        throw ApiProblem.unauthorized('A binding code or signed-in session is required');
      }
      if (!bootstrap.ownerId) {
        throw ApiProblem.unauthorized('Binding code is not bound to an account');
      }
      const [row] = await database
        .select()
        .from(owners)
        .where(eq(owners.id, bootstrap.ownerId))
        .limit(1);
      account = requireAccount(row, 'Binding code is not bound to an account');
      assertBootstrapAccountAllowed(config, account);
      if (bootstrap.purpose === 'initial' && account.role !== 'admin') {
        throw ApiProblem.conflict('Only the administrator uses the initial binding entry');
      }
      if ((await activeCredentials(database, account.id)).length > 0) {
        throw ApiProblem.conflict('This account already has an active passkey');
      }
      ceremonyContext = { kind: 'bootstrap', bootstrapCodeId: bootstrap.id, ownerId: account.id };
      excluded = [];
    }

    if (ceremonyContext.kind === 'bootstrap') {
      const active = await activeCredentials(database, account.id);
      excluded = active.map(toCredentialDescriptor);
    }

    const options = await generateRegistrationOptionsFor(config, account, excluded);
    const challenge = await createChallenge(database, {
      kind: 'registration',
      purpose: 'registration',
      ownerId: account.id,
      options: options as unknown as Record<string, unknown>,
      context: { ...ceremonyContext, label: input.label ?? null },
      ttlMs: config.challengeTtlMs,
    });

    return sendData(reply, request, {
      ceremonyId: challenge.id,
      optionsJSON: options as unknown as Record<string, unknown>,
    });
  });

  app.post('/api/v1/auth/registration/verify', async (request, reply) => {
    const input = parseInput(registrationVerifyInputSchema, request.body);
    const challenge = await consumeChallenge(
      database,
      input.ceremonyId,
      'registration',
      'registration',
    );
    const context = challenge.context;
    const kind = typeof context.kind === 'string' ? context.kind : '';
    const label = typeof context.label === 'string' ? context.label : null;

    let bootstrapCompletionId: string | null = null;
    let ceremonySessionId: string | null = null;
    let account: Owner | null = null;
    let signedIn = false;
    const bootstrapTokenValue = request.cookies[bootstrapCookieName(config)] ?? '';

    if (kind === 'bootstrap') {
      const bootstrapId =
        typeof context.bootstrapCodeId === 'string' ? context.bootstrapCodeId : '';
      const bootstrap = await resolveBootstrapToken(database, bootstrapTokenValue);
      if (!bootstrap || bootstrap.id !== bootstrapId) {
        throw ApiProblem.unauthorized('Binding registration token is missing or expired');
      }
      if (!bootstrap.ownerId) {
        throw ApiProblem.unauthorized('Binding code is not bound to an account');
      }
      const [row] = await database
        .select()
        .from(owners)
        .where(eq(owners.id, bootstrap.ownerId))
        .limit(1);
      account = requireAccount(row, 'Binding code is not bound to an account');
      assertBootstrapAccountAllowed(config, account);
      if (bootstrap.purpose === 'initial' && account.role !== 'admin') {
        throw ApiProblem.conflict('Only the administrator uses the initial binding entry');
      }
      if ((await activeCredentials(database, account.id)).length > 0) {
        throw ApiProblem.conflict('This account already has an active passkey');
      }
      if (challenge.ownerId !== account.id) {
        throw ApiProblem.unauthorized('Registration ceremony does not match this account');
      }
      bootstrapCompletionId = bootstrap.id;
      signedIn = true;
    } else if (kind === 'session') {
      const sessionId = typeof context.sessionId === 'string' ? context.sessionId : '';
      ceremonySessionId = sessionId;
      const sessionContext = await sessionService.resolve(
        request.cookies[sessionCookieName(config)] ?? '',
      );
      if (!sessionContext || sessionContext.session.id !== sessionId) {
        throw ApiProblem.unauthorized('Signed-in session no longer matches this ceremony');
      }
      account = requireAccount(sessionContext.owner, 'Signed-in session is no longer valid');
      if (account.role === 'admin') {
        requireAdminUnlocked(sessionContext);
      }
      if (challenge.ownerId !== account.id) {
        throw ApiProblem.unauthorized('Registration ceremony does not match this account');
      }
    } else {
      throw ApiProblem.unauthorized('Ceremony context is invalid');
    }

    const targetAccount = account;
    let verification;
    try {
      verification = await verifyRegistration(config, {
        response: asResponseObject<RegistrationResponseJSON>(
          input.response,
          'response must be a registration response object',
        ),
        expectedChallenge: challenge.challenge,
      });
    } catch (error) {
      request.log.warn({ err: error, event: 'auth.registration_failed' }, 'registration rejected');
      throw ApiProblem.unauthorized('Passkey registration verification failed');
    }

    if (!verification.verified) {
      throw ApiProblem.unauthorized('Passkey registration verification failed');
    }

    const info = verification.registrationInfo;
    let credential: PasskeyCredential;
    let registrationSession: CreatedSession | null = null;
    try {
      const registered = await database.transaction(async (transaction) => {
        await lockAuthState(transaction);

        const [currentAccount] = await transaction
          .select()
          .from(owners)
          .where(eq(owners.id, targetAccount.id))
          .limit(1);
        if (!currentAccount || currentAccount.status !== 'active') {
          throw ApiProblem.conflict('Account is no longer active');
        }

        // Final authorization inside the write transaction. A reissued binding
        // code, recovery, logout or administrator relock that committed while
        // WebAuthn verification was running must invalidate this write.
        if (bootstrapCompletionId) {
          const stillValid = await resolveBootstrapToken(transaction, bootstrapTokenValue);
          if (
            !stillValid ||
            stillValid.id !== bootstrapCompletionId ||
            stillValid.ownerId !== currentAccount.id
          ) {
            throw ApiProblem.unauthorized('Binding registration token is no longer valid');
          }
          if (stillValid.purpose === 'initial' && currentAccount.role !== 'admin') {
            throw ApiProblem.conflict('Only the administrator uses the initial binding entry');
          }
          if ((await activeCredentials(transaction, currentAccount.id)).length > 0) {
            throw ApiProblem.conflict('This account already has an active passkey');
          }
        } else if (ceremonySessionId) {
          const authorized = await sessionService.resolveActiveById(transaction, ceremonySessionId);
          if (!authorized || authorized.owner.id !== currentAccount.id) {
            throw ApiProblem.unauthorized('Signed-in session is no longer authorized');
          }
          if (authorized.owner.role === 'admin') {
            requireAdminUnlocked(authorized);
          }
        } else {
          throw ApiProblem.unauthorized('Ceremony context is invalid');
        }

        const [inserted] = await transaction
          .insert(passkeyCredentials)
          .values({
            ownerId: currentAccount.id,
            credentialId: info.credential.id,
            publicKey: Buffer.from(info.credential.publicKey).toString('base64url'),
            counter: info.credential.counter,
            transports: info.credential.transports ?? [],
            deviceType: info.credentialDeviceType,
            backedUp: info.credentialBackedUp,
            label,
          })
          .returning();

        if (!inserted) {
          throw new Error('credential insert returned no row');
        }

        if (bootstrapCompletionId) {
          const [completed] = await transaction
            .update(bootstrapCodes)
            .set({ completedAt: sql`now()`, ownerId: currentAccount.id })
            .where(
              and(eq(bootstrapCodes.id, bootstrapCompletionId), isNull(bootstrapCodes.completedAt)),
            )
            .returning({ id: bootstrapCodes.id });
          if (!completed) {
            throw ApiProblem.conflict('Binding code was already completed');
          }
        }

        // A binding-code registration also establishes a passkey-authenticated
        // session, so the account can finish setup without retyping its name.
        const created = bootstrapCompletionId
          ? await sessionService.create(
              {
                ownerId: currentAccount.id,
                credentialId: inserted.id,
                authMethod: 'passkey',
                userAgent: request.headers['user-agent'] ?? null,
              },
              transaction,
            )
          : null;

        return { credential: inserted, session: created, account: currentAccount };
      });
      credential = registered.credential;
      registrationSession = registered.session;
      account = registered.account;
    } catch (error) {
      if (isUniqueViolation(error)) {
        throw ApiProblem.conflict('This passkey is already registered');
      }
      throw error;
    }

    clearBootstrapCookie(reply, config);

    if (registrationSession) {
      setSessionCookie(
        reply,
        config,
        registrationSession.token,
        registrationSession.session.expiresAt,
      );
    }

    request.log.info(
      {
        event: 'auth.credential_registered',
        credentialId: credential.id,
        account: account?.loginName,
        signedIn,
      },
      'passkey registered',
    );

    return sendData(reply, request, {
      credential: toCredentialSummary(credential),
      account: toAccountSummary(account as Owner),
      signedIn,
    });
  });

  app.get('/api/v1/auth/me', { preHandler: authenticate }, async (request, reply) => {
    const auth = request.auth;
    if (!auth) {
      throw ApiProblem.unauthorized();
    }
    return sendData(reply, request, await buildMe(database, auth.owner, auth.session));
  });

  app.post('/api/v1/auth/logout', { preHandler: authenticate }, async (request, reply) => {
    const auth = request.auth;
    if (!auth) {
      throw ApiProblem.unauthorized();
    }
    await sessionService.revoke(auth.owner.id, auth.session.id);
    await database
      .update(sessions)
      .set({ adminUnlockedAt: null })
      .where(eq(sessions.id, auth.session.id));
    clearSessionCookie(reply, config);
    return sendData(reply, request, { revoked: true as const });
  });

  app.get('/api/v1/auth/sessions', { preHandler: authenticate }, async (request, reply) => {
    const auth = request.auth;
    if (!auth) {
      throw ApiProblem.unauthorized();
    }
    const list = await sessionService.list(auth.owner.id, auth.session.id);
    return sendData(reply, request, sessionListDataSchema.parse({ sessions: list }));
  });

  app.delete('/api/v1/auth/sessions/:id', { preHandler: authenticate }, async (request, reply) => {
    const auth = request.auth;
    if (!auth) {
      throw ApiProblem.unauthorized();
    }
    const params = request.params as { id?: string };
    const sessionId = parseInput(uuidSchema, params.id);
    const revoked = await sessionService.revoke(auth.owner.id, sessionId);
    if (!revoked) {
      throw ApiProblem.notFound('Session not found');
    }
    if (sessionId === auth.session.id) {
      clearSessionCookie(reply, config);
    }
    return sendData(reply, request, { revoked: true as const });
  });

  app.get('/api/v1/auth/credentials', { preHandler: authenticate }, async (request, reply) => {
    const auth = request.auth;
    if (!auth) {
      throw ApiProblem.unauthorized();
    }
    const list = await activeCredentials(database, auth.owner.id);
    return sendData(
      reply,
      request,
      credentialListDataSchema.parse({ credentials: list.map(toCredentialSummary) }),
    );
  });

  app.get('/api/v1/auth/credentials/:id', { preHandler: authenticate }, async (request, reply) => {
    const auth = request.auth;
    if (!auth) {
      throw ApiProblem.unauthorized();
    }
    const params = request.params as { id?: string };
    const [credential] = await database
      .select()
      .from(passkeyCredentials)
      .where(
        and(
          eq(passkeyCredentials.id, params.id ?? ''),
          eq(passkeyCredentials.ownerId, auth.owner.id),
          isNull(passkeyCredentials.revokedAt),
        ),
      )
      .limit(1);
    if (!credential) {
      throw ApiProblem.notFound('Passkey not found');
    }
    return sendData(reply, request, toCredentialSummary(credential));
  });

  app.delete(
    '/api/v1/auth/credentials/:id',
    { preHandler: authenticate },
    async (request, reply) => {
      const auth = request.auth;
      if (!auth) {
        throw ApiProblem.unauthorized();
      }
      const params = request.params as { id?: string };
      const credentialId = parseInput(uuidSchema, params.id);
      if (auth.owner.role === 'admin') {
        requireAdminUnlocked(auth);
      }

      const revoked = await database.transaction(async (transaction) => {
        // Count and revoke in one transaction while holding the auth-state lock.
        // Without the lock, two API processes can both read two active
        // credentials and then revoke one each, leaving the owner with none.
        await lockAuthState(transaction);

        // The pre-handler read is not the final authorization: a logout or
        // administrator relock that committed while this request was in flight
        // must reject the write.
        const authorized = await sessionService.resolveActiveById(transaction, auth.session.id);
        if (!authorized) {
          throw ApiProblem.unauthorized('Signed-in session is no longer authorized');
        }
        if (authorized.owner.role === 'admin') {
          requireAdminUnlocked(authorized);
        }

        const count = await sessionService.countActiveCredentials(authorized.owner.id, transaction);
        if (count <= 1) {
          throw ApiProblem.conflict(
            'Cannot revoke the last active passkey; add another passkey before revoking this one',
          );
        }

        const [row] = await transaction
          .update(passkeyCredentials)
          .set({ revokedAt: sql`now()` })
          .where(
            and(
              eq(passkeyCredentials.id, credentialId),
              eq(passkeyCredentials.ownerId, authorized.owner.id),
              isNull(passkeyCredentials.revokedAt),
            ),
          )
          .returning();
        if (!row) {
          throw ApiProblem.notFound('Passkey not found');
        }

        const revokedSessionIds = await sessionService.markSessionsRevokedForCredential(
          transaction,
          authorized.owner.id,
          row.id,
        );

        // Revoking the credential that proved the administrator unlock must not
        // leave the remaining sessions unlocked.
        if (authorized.owner.role === 'admin') {
          await transaction
            .update(sessions)
            .set({ adminUnlockedAt: null })
            .where(and(eq(sessions.ownerId, authorized.owner.id), isNull(sessions.revokedAt)));
        }

        return { row, revokedSessionIds };
      });

      // Wake live streams only after the transaction committed, so a rollback
      // cannot leave a still-valid session's SSE stream closed.
      sessionService.announceRevokedSessions(revoked.revokedSessionIds);
      request.log.info(
        {
          event: 'auth.credential_revoked',
          credentialId: revoked.row.id,
          account: auth.owner.loginName,
        },
        'passkey revoked',
      );
      return sendData(reply, request, { revoked: true as const });
    },
  );

  app.log.debug({ event: 'auth.routes_registered' }, 'authentication routes registered');
}
