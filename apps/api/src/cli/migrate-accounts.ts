import {
  AmbiguousAccountMigrationError,
  createDatabase,
  createPool,
  ensureDefaultOrganization,
  migrateAccounts,
} from '@moyu/db';

import { loadConfig } from '../config';

/**
 * Repeatable account seed and legacy-owner migration.
 *
 * Run after `db:migrate`. It creates the five fixed accounts, maps a single
 * legacy owner onto `sutrasky` in place (preserving its UUID, passkeys,
 * repositories and history) and refuses to guess when several owner rows are
 * unmapped. Re-running never duplicates or reactivates an account.
 *
 * Usage:
 *   pnpm --filter @moyu/api auth:migrate
 *   pnpm --filter @moyu/api auth:migrate -- --admin-owner <owner-uuid>
 */
function readAdminOwnerArgument(argv: readonly string[]): string | undefined {
  const index = argv.findIndex((argument) => argument === '--admin-owner');
  if (index === -1) {
    return undefined;
  }
  const value = argv[index + 1]?.trim();
  if (!value) {
    throw new Error('--admin-owner requires an owner UUID');
  }
  return value;
}

async function main(): Promise<void> {
  const config = loadConfig();
  if (!config.databaseUrl) {
    throw new Error('DATABASE_URL is required to migrate accounts');
  }

  const pool = createPool(config.databaseUrl, { max: 2 });
  const database = createDatabase(pool);
  try {
    const result = await migrateAccounts(database, {
      adminOwnerId: readAdminOwnerArgument(process.argv.slice(2)),
    });
    const organization = await ensureDefaultOrganization(database);
    process.stdout.write(
      [
        '',
        'MoYu account migration completed.',
        `  mapped legacy owner: ${result.mappedLegacyOwnerId ?? 'none'}`,
        `  created: ${result.created.length > 0 ? result.created.join(', ') : 'none'}`,
        `  already present: ${result.existing.length > 0 ? result.existing.join(', ') : 'none'}`,
        result.unmappedLegacyOwnerIds.length > 0
          ? `  preserved unmapped legacy owners: ${result.unmappedLegacyOwnerIds.join(', ')}`
          : '  preserved unmapped legacy owners: none',
        `  organisation: ${organization.organization.displayName} (${organization.memberCount} members)`,
        '',
        result.mappedLegacyOwnerId
          ? 'The chosen legacy owner row now belongs to sutrasky; its passkeys and history were preserved.'
          : 'Run `pnpm --filter @moyu/api auth:bootstrap` to register a passkey.',
        '',
      ].join('\n'),
    );
  } catch (error) {
    if (error instanceof AmbiguousAccountMigrationError) {
      process.stderr.write(
        [
          '',
          'MoYu account migration stopped: multiple owner rows have no login name.',
          'Choose which row becomes sutrasky and map it explicitly; nothing was written.',
          '',
          ...error.candidates.map(
            (candidate) =>
              `  - ${candidate.id}  displayName=${candidate.displayName}  createdAt=${candidate.createdAt.toISOString()}`,
          ),
          '',
          'Re-run with the chosen UUID as the administrator, for example:',
          '  pnpm --filter @moyu/api auth:migrate -- --admin-owner <owner-uuid>',
          'Other rows keep their UUID, credentials, repositories and history untouched.',
          '',
        ].join('\n'),
      );
    } else {
      process.stderr.write(
        `MoYu account migration failed: ${error instanceof Error ? error.message : String(error)}\n`,
      );
    }
    process.exitCode = 1;
  } finally {
    await pool.end();
  }
}

main().catch((error: unknown) => {
  process.stderr.write(
    `MoYu account migration failed: ${error instanceof Error ? error.message : String(error)}\n`,
  );
  process.exitCode = 1;
});
