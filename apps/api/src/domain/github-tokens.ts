import { eq, isNotNull } from 'drizzle-orm';

import type { OwnerGithubTokenData, OwnerGithubTokenSummary } from '@moyu/contracts';
import {
  organizationMembers,
  ownerGithubTokens,
  repositories,
  type Database,
  type OwnerGithubToken,
} from '@moyu/db';

import { decryptSecret, encryptSecret, maskTokenPreview } from '../auth/crypto';
import type { ApiConfig } from '../config';
import { GitHubPublishError, verifyUserGithubToken } from '../github/publish';
import { ApiProblem } from '../lib/errors';

function encryptionSecretFor(config: ApiConfig): string {
  const secret =
    config.githubTokenEncryptionKey ??
    config.supervisorToken ??
    config.databaseUrl ??
    'moyu-dev-github-token-key';
  return secret;
}

export function toOwnerGithubTokenSummary(row: OwnerGithubToken | null): OwnerGithubTokenSummary {
  if (!row) {
    return {
      configured: false,
      githubLogin: null,
      githubUserId: null,
      tokenPreview: null,
      updatedAt: null,
    };
  }
  return {
    configured: true,
    githubLogin: row.githubLogin,
    githubUserId: row.githubUserId,
    tokenPreview: row.tokenPreview,
    updatedAt: row.updatedAt.toISOString(),
  };
}

export async function getOwnerGithubTokenSummary(
  database: Database,
  ownerId: string,
): Promise<OwnerGithubTokenData> {
  const [row] = await database
    .select()
    .from(ownerGithubTokens)
    .where(eq(ownerGithubTokens.ownerId, ownerId))
    .limit(1);
  return { githubToken: toOwnerGithubTokenSummary(row ?? null) };
}

export interface DecryptedOwnerGithubToken {
  token: string;
  githubLogin: string;
  githubUserId: number;
}

export async function getOwnerGithubTokenSecret(
  config: ApiConfig,
  database: Database,
  ownerId: string,
): Promise<DecryptedOwnerGithubToken | null> {
  const [row] = await database
    .select()
    .from(ownerGithubTokens)
    .where(eq(ownerGithubTokens.ownerId, ownerId))
    .limit(1);
  if (!row) return null;
  const token = decryptSecret(row.tokenCiphertext, encryptionSecretFor(config));
  return {
    token,
    githubLogin: row.githubLogin,
    githubUserId: row.githubUserId,
  };
}

async function boundSharedRepositoryForOwner(
  database: Database,
  ownerId: string,
): Promise<string | undefined> {
  const rows = await database
    .select({ fullName: repositories.fullName })
    .from(organizationMembers)
    .innerJoin(repositories, eq(repositories.organizationId, organizationMembers.organizationId))
    .where(eq(organizationMembers.ownerId, ownerId))
    .limit(1);
  if (rows[0]?.fullName) return rows[0].fullName;
  const fallback = await database
    .select({ fullName: repositories.fullName })
    .from(repositories)
    .where(isNotNull(repositories.organizationId))
    .limit(1);
  return fallback[0]?.fullName;
}

/**
 * Verifies a member's Fine-grained PAT against GitHub, encrypts it at rest, and
 * binds it exclusively to this MoYu account.
 */
export async function saveOwnerGithubToken(
  config: ApiConfig,
  database: Database,
  ownerId: string,
  rawToken: string,
): Promise<OwnerGithubTokenData> {
  const repositoryFullName = await boundSharedRepositoryForOwner(database, ownerId);
  let verified: { login: string; id: number };
  try {
    verified = await verifyUserGithubToken(config, rawToken, { repositoryFullName });
  } catch (error) {
    if (error instanceof GitHubPublishError) {
      if (
        error.options.status === 401 ||
        error.options.status === 403 ||
        error.options.status === 404 ||
        error.options.status === 422
      ) {
        throw ApiProblem.invalid(error.message);
      }
      throw new ApiProblem(502, 'dependency_unavailable', error.message);
    }
    throw error;
  }

  const tokenCiphertext = encryptSecret(rawToken.trim(), encryptionSecretFor(config));
  const tokenPreview = maskTokenPreview(rawToken);
  const now = new Date();
  const [saved] = await database
    .insert(ownerGithubTokens)
    .values({
      ownerId,
      githubLogin: verified.login,
      githubUserId: verified.id,
      tokenCiphertext,
      tokenPreview,
      createdAt: now,
      updatedAt: now,
    })
    .onConflictDoUpdate({
      target: ownerGithubTokens.ownerId,
      set: {
        githubLogin: verified.login,
        githubUserId: verified.id,
        tokenCiphertext,
        tokenPreview,
        updatedAt: now,
      },
    })
    .returning();

  return { githubToken: toOwnerGithubTokenSummary(saved ?? null) };
}

export async function deleteOwnerGithubToken(
  database: Database,
  ownerId: string,
): Promise<OwnerGithubTokenData> {
  await database.delete(ownerGithubTokens).where(eq(ownerGithubTokens.ownerId, ownerId));
  return { githubToken: toOwnerGithubTokenSummary(null) };
}
