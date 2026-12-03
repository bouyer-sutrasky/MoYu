import { createDatabase, createPool } from '@moyu/db';

import { recoverAccountAccess } from '../auth/bootstrap';
import { loadConfig } from '../config';

/**
 * Operator-directed recovery for a lost device or passkey.
 *
 * Unlike `auth:bootstrap`, this command may run while the lost credential still
 * appears active: it revokes that account's active credentials and every live
 * session in one transaction, then prints a one-time recovery code. Account
 * history, repositories and conversations are never deleted.
 *
 * Usage: pnpm --filter @moyu/api auth:recover -- --account sutrasky
 */
function readAccountArgument(argv: readonly string[]): string | undefined {
  const index = argv.findIndex((argument) => argument === '--account' || argument === '-a');
  if (index === -1) {
    return undefined;
  }
  return argv[index + 1]?.trim();
}

async function main(): Promise<void> {
  const config = loadConfig();
  if (!config.databaseUrl) {
    throw new Error('DATABASE_URL is required to recover an account');
  }
  const loginName = readAccountArgument(process.argv.slice(2));
  if (!loginName) {
    throw new Error('--account <loginName> is required so recovery targets one account');
  }

  const pool = createPool(config.databaseUrl, { max: 2 });
  const database = createDatabase(pool);
  try {
    const result = await recoverAccountAccess(database, config.bootstrapTtlMs, { loginName });
    const minutes = Math.round(config.bootstrapTtlMs / 60_000);
    process.stdout.write(
      [
        '',
        `MoYu recovery binding code for ${result.account.loginName}:`,
        '',
        `    ${result.code.code}`,
        '',
        `Revoked active credentials: ${result.revokedCredentialIds.length}`,
        `Revoked live sessions: ${result.revokedSessionIds.length}`,
        `One use only. Expires at ${result.code.expiresAt.toISOString()} (${minutes} minutes).`,
        'Open the web setup page and enter the code to register a replacement passkey.',
        'Treat this code like a password: do not paste it into issues, chat or logs.',
        '',
      ].join('\n'),
    );
  } finally {
    await pool.end();
  }
}

main().catch((error: unknown) => {
  process.stderr.write(
    `MoYu recovery code was not created: ${error instanceof Error ? error.message : String(error)}\n`,
  );
  process.exitCode = 1;
});
