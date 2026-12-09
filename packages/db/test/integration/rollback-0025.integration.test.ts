import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { sql } from 'drizzle-orm';
import { afterEach, beforeAll, describe, expect, it } from 'vitest';

import { migrateAccounts } from '../../src/accounts';
import { owners } from '../../src/schema';
import { migrateDatabase } from '../../src/migrate';
import { createTestDatabase, expectedMigrationCount, type TestDatabase } from './helpers';

const ROOT = fileURLToPath(new URL('../../../../', import.meta.url));
const FORWARD = path.join(ROOT, 'packages/db/migrations/0025_colossal_star_brand.sql');
const ROLLBACK = path.join(
  ROOT,
  'packages/db/migrations/rollback/0025_colossal_star_brand.down.sql',
);
const ROLLBACK_0026 = path.join(ROOT, 'packages/db/migrations/rollback/0026_brief_ink.down.sql');
const FORWARD_0026 = path.join(ROOT, 'packages/db/migrations/0026_brief_ink.sql');
const ROLLBACK_0027 = path.join(ROOT, 'packages/db/migrations/rollback/0027_broken_naoko.down.sql');
const FORWARD_0027 = path.join(ROOT, 'packages/db/migrations/0027_broken_naoko.sql');
const ROLLBACK_0028 = path.join(
  ROOT,
  'packages/db/migrations/rollback/0028_routing_target.down.sql',
);
const FORWARD_0028 = path.join(ROOT, 'packages/db/migrations/0028_routing_target.sql');
const ROLLBACK_0029 = path.join(
  ROOT,
  'packages/db/migrations/rollback/0029_panoramic_dakota_north.down.sql',
);
const FORWARD_0029 = path.join(ROOT, 'packages/db/migrations/0029_panoramic_dakota_north.sql');
const ROLLBACK_0030 = path.join(
  ROOT,
  'packages/db/migrations/rollback/0030_far_edwin_jarvis.down.sql',
);
const FORWARD_0030 = path.join(ROOT, 'packages/db/migrations/0030_far_edwin_jarvis.sql');
const ROLLBACK_0031 = path.join(
  ROOT,
  'packages/db/migrations/rollback/0031_worried_morph.down.sql',
);
const FORWARD_0031 = path.join(ROOT, 'packages/db/migrations/0031_worried_morph.sql');
const ROLLBACK_0032 = path.join(
  ROOT,
  'packages/db/migrations/rollback/0032_rollback_requests.down.sql',
);
const FORWARD_0032 = path.join(ROOT, 'packages/db/migrations/0032_rollback_requests.sql');
const ROLLBACK_0033 = path.join(
  ROOT,
  'packages/db/migrations/rollback/0033_rollback_projection.down.sql',
);
const FORWARD_0033 = path.join(ROOT, 'packages/db/migrations/0033_rollback_projection.sql');
const ROLLBACK_0035 = path.join(
  ROOT,
  'packages/db/migrations/rollback/0035_rollback_completeness_head.down.sql',
);
const ROLLBACK_0036 = path.join(
  ROOT,
  'packages/db/migrations/rollback/0036_rollback_conflict_head.down.sql',
);
const ROLLBACK_0037 = path.join(
  ROOT,
  'packages/db/migrations/rollback/0037_rollback_merge_authorization.down.sql',
);
const ROLLBACK_0038 = path.join(
  ROOT,
  'packages/db/migrations/rollback/0038_rollback_evidence.down.sql',
);
const ROLLBACK_0039 = path.join(
  ROOT,
  'packages/db/migrations/rollback/0039_rollback_restore_target.down.sql',
);
const ROLLBACK_0040 = path.join(
  ROOT,
  'packages/db/migrations/rollback/0040_giant_omega_sentinel.down.sql',
);
const FORWARD_0040 = path.join(ROOT, 'packages/db/migrations/0040_giant_omega_sentinel.sql');
const ROLLBACK_0041 = path.join(
  ROOT,
  'packages/db/migrations/rollback/0041_pending_organization.down.sql',
);
const FORWARD_0041 = path.join(ROOT, 'packages/db/migrations/0041_lazy_kingpin.sql');
const ROLLBACK_0042 = path.join(
  ROOT,
  'packages/db/migrations/rollback/0042_pending_binding_token.down.sql',
);
const FORWARD_0042 = path.join(ROOT, 'packages/db/migrations/0042_unique_master_chief.sql');
const FORWARD_0035 = path.join(ROOT, 'packages/db/migrations/0035_rollback_completeness_head.sql');
const FORWARD_0036 = path.join(ROOT, 'packages/db/migrations/0036_rollback_conflict_head.sql');
const FORWARD_0037 = path.join(
  ROOT,
  'packages/db/migrations/0037_rollback_merge_authorization.sql',
);
const FORWARD_0038 = path.join(ROOT, 'packages/db/migrations/0038_rollback_evidence.sql');
const FORWARD_0039 = path.join(ROOT, 'packages/db/migrations/0039_rollback_restore_target.sql');
const ROLLBACK_0034 = path.join(
  ROOT,
  'packages/db/migrations/rollback/0034_rollback_merge_link.down.sql',
);
const FORWARD_0034 = path.join(ROOT, 'packages/db/migrations/0034_rollback_merge_link.sql');

let hash = '';
let hash0026 = '';
let hash0027 = '';
let hash0028 = '';
let hash0029 = '';
let hash0030 = '';
let hash0031 = '';
let hash0032 = '';
let hash0033 = '';
let hash0034 = '';
let hash0035 = '';
let hash0036 = '';
let hash0037 = '';
let hash0038 = '';
let hash0039 = '';
let hash0040 = '';
let hash0041 = '';
let hash0042 = '';
let latestLedgerTotal = 0;
const databases: TestDatabase[] = [];

async function readState(database: TestDatabase) {
  const columns = await database.pool.query<{ table_name: string; column_name: string }>(
    `select table_name, column_name
       from information_schema.columns
      where table_schema = 'public'
        and (
          (table_name = 'auth_challenges' and column_name = 'purpose')
          or (table_name = 'owners' and column_name = 'login_name')
          or (table_name = 'sessions' and column_name in ('admin_unlocked_at', 'auth_method'))
        )
      order by table_name, column_name`,
  );
  const enums = await database.pool.query<{ typname: string }>(
    `select typname from pg_type
      where typtype = 'e' and typname in (
        'account_role', 'account_status', 'session_auth_method', 'auth_challenge_purpose'
      )
      order by typname`,
  );
  const enrollment = await database.pool.query<{ count: number }>(
    `select count(*)::int as count
       from pg_enum enum
       join pg_type type on type.oid = enum.enumtypid
      where type.typname = 'bootstrap_code_purpose' and enum.enumlabel = 'enrollment'`,
  );
  const ledger = await database.pool.query<{ total: number }>(
    'select count(*)::int as total from drizzle.__drizzle_migrations',
  );
  return {
    columns: columns.rows.map((row) => `${row.table_name}.${row.column_name}`),
    enums: enums.rows.map((row) => row.typname),
    enrollmentCount: enrollment.rows[0]?.count ?? -1,
    ledgerTotal: ledger.rows[0]?.total ?? -1,
  };
}

function runRollbackFile(database: TestDatabase, file: string, fileHash: string) {
  return spawnSync(
    'psql',
    [database.url, '-v', 'ON_ERROR_STOP=1', '-v', `hash=${fileHash}`, '-f', file],
    { encoding: 'utf8' },
  );
}

/**
 * Roll back the later organisation migration first. 0026 uses the account_role
 * enum created by 0025, so reversing 0025 while 0026 is applied is not a valid
 * history; the test follows the documented reverse order.
 */
function runRollback(database: TestDatabase) {
  // Later stages reference organisations; the documented reverse order
  // reverses 0034, 0033, 0032, 0031, 0030 and 0029 before 0026 can drop them.
  // 0035 adds the head-bound completeness columns and must be reversed first.

  // 0042 (binding attempt token) is newer than 0041 and goes first.
  const attemptDown = runRollbackFile(database, ROLLBACK_0042, hash0042);
  if (attemptDown.status !== 0) {
    return attemptDown;
  }
  // 0041 (pending organisation binding) references organisations and must be
  // reversed before 0026 drops that table.
  const pendingDown = runRollbackFile(database, ROLLBACK_0041, hash0041);
  if (pendingDown.status !== 0) {
    return pendingDown;
  }
  // 0040 (owner review and approvals) is newest and goes first.
  const currentDown = runRollbackFile(database, ROLLBACK_0040, hash0040);
  if (currentDown.status !== 0) {
    return currentDown;
  }
  // 0039 (restore target) comes next.
  const restoreDown = runRollbackFile(database, ROLLBACK_0039, hash0039);
  if (restoreDown.status !== 0) {
    return restoreDown;
  }
  // 0038 (measurement coverage) comes next.
  const evidenceDown = runRollbackFile(database, ROLLBACK_0038, hash0038);
  if (evidenceDown.status !== 0) {
    return evidenceDown;
  }
  // 0037 (merge authorisation) comes next.
  const authorizationDown = runRollbackFile(database, ROLLBACK_0037, hash0037);
  if (authorizationDown.status !== 0) {
    return authorizationDown;
  }
  // 0036 (conflict head) is newer than 0035 and must be reversed before it.
  const conflictHead = runRollbackFile(database, ROLLBACK_0036, hash0036);
  if (conflictHead.status !== 0) {
    return conflictHead;
  }

  const completenessHead = runRollbackFile(database, ROLLBACK_0035, hash0035);

  if (completenessHead.status !== 0) {
    return completenessHead;
  }

  const rollbackLink = runRollbackFile(database, ROLLBACK_0034, hash0034);
  if (rollbackLink.status !== 0) {
    return rollbackLink;
  }
  const rollbackProjection = runRollbackFile(database, ROLLBACK_0033, hash0033);
  if (rollbackProjection.status !== 0) {
    return rollbackProjection;
  }
  const rollbackRequestsDown = runRollbackFile(database, ROLLBACK_0032, hash0032);
  if (rollbackRequestsDown.status !== 0) {
    return rollbackRequestsDown;
  }
  const mergeAudit = runRollbackFile(database, ROLLBACK_0031, hash0031);
  if (mergeAudit.status !== 0) {
    return mergeAudit;
  }
  const pollCursor = runRollbackFile(database, ROLLBACK_0030, hash0030);
  if (pollCursor.status !== 0) {
    return pollCursor;
  }
  const publications = runRollbackFile(database, ROLLBACK_0029, hash0029);
  if (publications.status !== 0) {
    return publications;
  }
  const routing = runRollbackFile(database, ROLLBACK_0028, hash0028);
  if (routing.status !== 0) {
    return routing;
  }
  const events = runRollbackFile(database, ROLLBACK_0027, hash0027);
  if (events.status !== 0) {
    return events;
  }
  const organisation = runRollbackFile(database, ROLLBACK_0026, hash0026);
  if (organisation.status !== 0) {
    return organisation;
  }
  return runRollbackFile(database, ROLLBACK, hash);
}

afterEach(async () => {
  while (databases.length > 0) {
    await databases.pop()?.drop();
  }
});

describe('0025 rollback and re-apply on real PostgreSQL', () => {
  beforeAll(async () => {
    hash = createHash('sha256')
      .update(await readFile(FORWARD))
      .digest('hex');
    hash0026 = createHash('sha256')
      .update(await readFile(FORWARD_0026))
      .digest('hex');
    hash0027 = createHash('sha256')
      .update(await readFile(FORWARD_0027))
      .digest('hex');
    hash0028 = createHash('sha256')
      .update(await readFile(FORWARD_0028))
      .digest('hex');
    hash0029 = createHash('sha256')
      .update(await readFile(FORWARD_0029))
      .digest('hex');
    hash0030 = createHash('sha256')
      .update(await readFile(FORWARD_0030))
      .digest('hex');
    hash0031 = createHash('sha256')
      .update(await readFile(FORWARD_0031))
      .digest('hex');
    hash0032 = createHash('sha256')
      .update(await readFile(FORWARD_0032))
      .digest('hex');
    hash0033 = createHash('sha256')
      .update(await readFile(FORWARD_0033))
      .digest('hex');
    hash0034 = createHash('sha256')
      .update(await readFile(FORWARD_0034))
      .digest('hex');
    hash0035 = createHash('sha256')
      .update(await readFile(FORWARD_0035))
      .digest('hex');
    hash0036 = createHash('sha256')
      .update(await readFile(FORWARD_0036))
      .digest('hex');
    hash0037 = createHash('sha256')
      .update(await readFile(FORWARD_0037))
      .digest('hex');
    hash0038 = createHash('sha256')
      .update(await readFile(FORWARD_0038))
      .digest('hex');
    hash0039 = createHash('sha256')
      .update(await readFile(FORWARD_0039))
      .digest('hex');
    hash0042 = createHash('sha256')
      .update(await readFile(FORWARD_0042))
      .digest('hex');
    hash0041 = createHash('sha256')
      .update(await readFile(FORWARD_0041))
      .digest('hex');
    hash0040 = createHash('sha256')
      .update(await readFile(FORWARD_0040))
      .digest('hex');
    latestLedgerTotal = await expectedMigrationCount();
  });

  it('re-applies after a rollback even though the enrollment enum value remains', async () => {
    const database = await createTestDatabase();
    databases.push(database);

    const before = await readState(database);
    expect(before.columns).toEqual([
      'auth_challenges.purpose',
      'owners.login_name',
      'sessions.admin_unlocked_at',
      'sessions.auth_method',
    ]);
    expect(before.enrollmentCount).toBe(1);
    expect(before.ledgerTotal).toBe(latestLedgerTotal);

    const down = runRollback(database);
    expect(down.stderr).toBe('');
    expect(down.status).toBe(0);
    const rolledBack = await readState(database);
    expect(rolledBack.columns).toEqual([]);
    expect(rolledBack.enums).toEqual([]);
    expect(rolledBack.enrollmentCount).toBe(1);
    // 0042, 0041, 0040..0026 reversed first, then 0025 itself.
    expect(rolledBack.ledgerTotal).toBe(latestLedgerTotal - 18);

    await migrateDatabase(database.db);
    const reapplied = await readState(database);
    expect(reapplied.columns).toEqual(before.columns);
    expect(reapplied.enums).toEqual(before.enums);
    expect(reapplied.enrollmentCount).toBe(1);
    expect(reapplied.ledgerTotal).toBe(latestLedgerTotal);
  }, 60_000);

  it('refuses while several accounts exist and preserves their data', async () => {
    const database = await createTestDatabase();
    databases.push(database);
    await migrateAccounts(database.db);

    const down = runRollback(database);
    expect(down.status).not.toBe(0);
    expect(down.stderr).toContain('Refusing to reverse 0025');
    expect(await database.db.select().from(owners)).toHaveLength(5);
    expect((await readState(database)).columns).not.toEqual([]);
  }, 60_000);

  it('round-trips a single mapped legacy owner through rollback and re-upgrade', async () => {
    const database = await createTestDatabase();
    databases.push(database);
    const [legacy] = await database.db
      .insert(owners)
      .values({ displayName: 'Legacy Owner' })
      .returning();
    if (!legacy) {
      throw new Error('legacy owner seed failed');
    }
    // The rollback guard accepts one owner row. Map that row in place the same
    // way the account migration would, without seeding the four member rows.
    await database.pool.query(
      `update owners
          set display_name = 'sutrasky',
              login_name = 'sutrasky',
              login_name_normalized = 'sutrasky',
              role = 'admin'
        where id = $1`,
      [legacy.id],
    );

    const down = runRollback(database);
    expect(down.stderr).toBe('');
    expect(down.status).toBe(0);
    expect((await readState(database)).columns).toEqual([]);

    await migrateDatabase(database.db);
    const reapplied = await readState(database);
    expect(reapplied.columns).toContain('owners.login_name');
    expect(reapplied.enrollmentCount).toBe(1);
    const rows = await database.db.select().from(owners);
    expect(rows).toHaveLength(1);
    expect(rows[0]?.loginName).toBeNull();

    // Rollback dropped the login names. Re-seeding with an explicit choice maps
    // the saved UUID and creates the four member rows without losing the owner.
    const reseeded = await migrateAccounts(database.db, { adminOwnerId: legacy.id });
    expect(reseeded.mappedLegacyOwnerId).toBe(legacy.id);
    expect(reseeded.unmappedLegacyOwnerIds).toEqual([]);
    const reseededRows = await database.db.select().from(owners);
    expect(reseededRows).toHaveLength(5);
    expect(reseededRows.find((row) => row.id === legacy.id)?.loginName).toBe('sutrasky');

    // Keep the sql import used for a direct sanity read of the ledger.
    const ledger = await database.db.execute(
      sql`select count(*)::int as total from drizzle.__drizzle_migrations`,
    );
    expect(Number(ledger.rows[0]?.total)).toBe(latestLedgerTotal);
  }, 60_000);
});
