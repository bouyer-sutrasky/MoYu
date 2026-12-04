import { and, asc, eq, isNotNull } from 'drizzle-orm';

import type { Database } from './client';
import { owners } from './schema/owners';
import {
  organizationMembers,
  organizations,
  type Organization,
  type OrganizationMember,
} from './schema/organizations';

/** The fixed organisation display name from the confirmed product plan. */
export const DEFAULT_ORGANIZATION_DISPLAY_NAME = 'back in panheadGG';

export interface EnsuredOrganization {
  organization: Organization;
  /** Number of members present after the seed ran. */
  memberCount: number;
}

/**
 * Repeatable organisation seed. Creates the single shared organisation and adds
 * every account that has a login name as a member, keeping the account's role
 * (only `sutrasky` is an administrator). Re-running never duplicates a member
 * and never downgrades a role that was changed by an operator.
 *
 * The organisation exists before any repository is bound, which is what lets the
 * UI show the "等待管理员绑定仓库" state instead of inventing a repository.
 */
export async function ensureDefaultOrganization(
  database: Pick<Database, 'insert' | 'select'>,
): Promise<EnsuredOrganization> {
  await database
    .insert(organizations)
    .values({ displayName: DEFAULT_ORGANIZATION_DISPLAY_NAME })
    .onConflictDoNothing({ target: organizations.displayName });

  const [organization] = await database
    .select()
    .from(organizations)
    .where(eq(organizations.displayName, DEFAULT_ORGANIZATION_DISPLAY_NAME))
    .limit(1);
  if (!organization) {
    throw new Error('default organisation seed returned no row');
  }

  // Only the fixed accounts with a login name are members. Legacy owners left
  // unmapped by `auth:migrate` keep their own data but must not enter the shared
  // organisation as disabled extra members.
  const accounts = await database
    .select({ id: owners.id, role: owners.role })
    .from(owners)
    .where(isNotNull(owners.loginName))
    .orderBy(asc(owners.createdAt), asc(owners.id));
  if (accounts.length > 0) {
    await database
      .insert(organizationMembers)
      .values(
        accounts.map((account) => ({
          organizationId: organization.id,
          ownerId: account.id,
          role: account.role,
        })),
      )
      .onConflictDoNothing({
        target: [organizationMembers.organizationId, organizationMembers.ownerId],
      });
  }

  const members = await database
    .select({ id: organizationMembers.id })
    .from(organizationMembers)
    .where(eq(organizationMembers.organizationId, organization.id));
  return { organization, memberCount: members.length };
}

export interface OrganizationAccess {
  organization: Organization;
  membership: OrganizationMember;
}

/** Returns the organisation only when the account is an active member. */
export async function findOrganizationForMember(
  database: Pick<Database, 'select'>,
  organizationId: string,
  ownerId: string,
): Promise<OrganizationAccess | null> {
  const [row] = await database
    .select({ organization: organizations, membership: organizationMembers })
    .from(organizationMembers)
    .innerJoin(organizations, eq(organizations.id, organizationMembers.organizationId))
    .where(
      and(
        eq(organizationMembers.organizationId, organizationId),
        eq(organizationMembers.ownerId, ownerId),
      ),
    )
    .limit(1);
  return row ?? null;
}

export async function listOrganizationsForMember(
  database: Pick<Database, 'select'>,
  ownerId: string,
): Promise<Array<{ organization: Organization; membership: OrganizationMember }>> {
  return database
    .select({ organization: organizations, membership: organizationMembers })
    .from(organizationMembers)
    .innerJoin(organizations, eq(organizations.id, organizationMembers.organizationId))
    .where(eq(organizationMembers.ownerId, ownerId))
    .orderBy(asc(organizations.createdAt), asc(organizations.id));
}

export async function listOrganizationMembers(
  database: Pick<Database, 'select'>,
  organizationId: string,
): Promise<
  Array<{ ownerId: string; loginName: string | null; displayName: string; role: string }>
> {
  return database
    .select({
      ownerId: organizationMembers.ownerId,
      loginName: owners.loginName,
      displayName: owners.displayName,
      role: organizationMembers.role,
    })
    .from(organizationMembers)
    .innerJoin(owners, eq(owners.id, organizationMembers.ownerId))
    .where(eq(organizationMembers.organizationId, organizationId))
    .orderBy(asc(organizationMembers.createdAt), asc(organizationMembers.ownerId));
}
