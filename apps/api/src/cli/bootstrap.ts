import { createDatabase, createPool } from '@moyu/db';

import { createBootstrapCode } from '../auth/bootstrap';
import { loadConfig } from '../config';

/**
 * Operator-only command that creates a short-lived, one-time binding code for
 * one fixed account.
 *
 * - initial: the administrator has never registered a passkey.
 * - enrollment: a member voluntarily enables their first passkey.
 * - recovery: the account has no active passkey; register a replacement.
 *
 * Usage: pnpm --filter @moyu/api auth:bootstrap -- --account Xero-Blip
 * The plaintext code is printed to this terminal once and never logged or stored.
 */
function readAccountArgument(argv: readonly string[]): string | undefined {
  const index = argv.findIndex((argument) => argument === '--account' || argument === '-a');
  if (index === -1) {
    return undefined;
  }
  return argv[index + 1];
}

async function main(): Promise<void> {
  const config = loadConfig();
  if (!config.databaseUrl) {
    throw new Error('DATABASE_URL is required to create a binding code');
  }

  const pool = createPool(config.databaseUrl, { max: 2 });
  const database = createDatabase(pool);
  try {
    const result = await createBootstrapCode(database, config.bootstrapTtlMs, {
      loginName: readAccountArgument(process.argv.slice(2)),
    });
    const minutes = Math.round(config.bootstrapTtlMs / 60_000);
    const label =
      result.purpose === 'initial'
        ? 'first-registration'
        : result.purpose === 'enrollment'
          ? 'member-enrollment'
          : 'recovery';
    process.stdout.write(
      [
        '',
        `MoYu ${label} binding code for ${result.account.loginName}:`,
        '',
        `    ${result.code}`,
        '',
        `One use only. Expires at ${result.expiresAt.toISOString()} (${minutes} minutes).`,
        result.purpose === 'initial'
          ? 'Enter it in the web setup page to register the first administrator passkey.'
          : 'Enter it in the web setup page to register or replace this account passkey.',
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
    `MoYu binding code was not created: ${error instanceof Error ? error.message : String(error)}\n`,
  );
  process.exitCode = 1;
});
