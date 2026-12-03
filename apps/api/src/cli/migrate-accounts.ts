import {
  AmbiguousAccountMigrationError,
  createDatabase,
  createPool,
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
 * Usage: pnpm --filter @moyu/api auth:migrate
 */
async function main(): Promise<void> {
  const config = loadConfig();
  if (!config.databaseUrl) {
    throw new Error('DATABASE_URL is required to migrate accounts');
  }

  const pool = createPool(config.databaseUrl, { max: 2 });
  const database = createDatabase(pool);
  try {
    const result = await migrateAccounts(database);
    process.stdout.write(
      [
        '',
        'MoYu account migration completed.',
        `  mapped legacy owner: ${result.mappedLegacyOwnerId ?? 'none'}`,
        `  created: ${result.created.length > 0 ? result.created.join(', ') : 'none'}`,
        `  already present: ${result.existing.length > 0 ? result.existing.join(', ') : 'none'}`,
        '',
        result.mappedLegacyOwnerId
          ? 'The legacy owner row now belongs to sutrasky; its passkeys and history were preserved.'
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
          'To map a chosen row, set its login_name/login_name_normalized to sutrasky and',
          'role to admin, then re-run auth:migrate. Export the other rows before changing',
          'them; do not delete owner history.',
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
