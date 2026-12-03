import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { afterEach, beforeAll, describe, expect, it } from 'vitest';

import { migrateDatabase } from '../../src/migrate';
import { createTestDatabaseUpTo, type TestDatabase } from './helpers';

const ROOT = fileURLToPath(new URL('../../../../', import.meta.url));
let hash = '';
let downSql = '';
let downSql0016 = '';
let downSql0017 = '';
let downSql0018 = '';
let downSql0019 = '';
let downSql0020 = '';
let downSql0021 = '';
let downSql0022 = '';
let downSql0023 = '';
let downSql0024 = '';
const databases: TestDatabase[] = [];

const read = async (database: TestDatabase) => {
  const state = await database.pool.query<{ column_present: boolean; ledger_present: boolean }>(
    `select exists (
              select 1 from information_schema.columns
               where table_schema = 'public' and table_name = 'artifacts' and column_name = 'message_id'
            ) as column_present,
            exists (select 1 from drizzle.__drizzle_migrations where hash = $1) as ledger_present`,
    [hash],
  );
  return state.rows[0];
};

afterEach(async () => {
  while (databases.length > 0) await databases.pop()?.drop();
});

describe('0015 rollback script on real PostgreSQL', () => {
  beforeAll(async () => {
    hash = createHash('sha256')
      .update(await readFile(path.join(ROOT, 'packages/db/migrations/0015_late_gateway.sql')))
      .digest('hex');
    downSql = await readFile(
      path.join(ROOT, 'packages/db/migrations/rollback/0015_late_gateway.down.sql'),
      'utf8',
    );
    downSql0016 = await readFile(
      path.join(ROOT, 'packages/db/migrations/rollback/0016_attachment_revoke.down.sql'),
      'utf8',
    );
    downSql0017 = await readFile(
      path.join(ROOT, 'packages/db/migrations/rollback/0017_workable_cardiac.down.sql'),
      'utf8',
    );
    downSql0018 = await readFile(
      path.join(ROOT, 'packages/db/migrations/rollback/0018_zippy_warhawk.down.sql'),
      'utf8',
    );
    downSql0019 = await readFile(
      path.join(ROOT, 'packages/db/migrations/rollback/0019_event_dedupe_per_repository.down.sql'),
      'utf8',
    );
    downSql0020 = await readFile(
      path.join(ROOT, 'packages/db/migrations/rollback/0020_worthless_carmella_unuscione.down.sql'),
      'utf8',
    );
    downSql0021 = await readFile(
      path.join(ROOT, 'packages/db/migrations/rollback/0021_task_decision_routing.down.sql'),
      'utf8',
    );
    downSql0022 = await readFile(
      path.join(ROOT, 'packages/db/migrations/rollback/0022_youthful_loki.down.sql'),
      'utf8',
    );
    downSql0023 = await readFile(
      path.join(ROOT, 'packages/db/migrations/rollback/0023_fuzzy_pet_avengers.down.sql'),
      'utf8',
    );
    downSql0024 = await readFile(
      path.join(ROOT, 'packages/db/migrations/rollback/0024_deletion_operation_id.down.sql'),
      'utf8',
    );
  });

  it('refuses a second rollback instead of silently deleting nothing', async () => {
    const database = await createTestDatabaseUpTo(24);
    databases.push(database);

    // Later migrations are newer: the supported order is to roll them back first.
    await database.pool.query(downSql0024);
    await database.pool.query(downSql0023);
    await database.pool.query(downSql0022);
    await database.pool.query(downSql0021);
    await database.pool.query(downSql0020);
    await database.pool.query(downSql0019);
    await database.pool.query(downSql0018);
    await database.pool.query(downSql0017);
    await database.pool.query(downSql0016);
    await database.pool.query(downSql);
    expect(await read(database)).toEqual({ column_present: false, ledger_present: false });

    await expect(database.pool.query(downSql)).rejects.toThrow(/0015 rollback refused/);
    // The refusal is transactional: nothing is half-applied.
    expect(await read(database)).toEqual({ column_present: false, ledger_present: false });

    await migrateDatabase(database.db);
    expect(await read(database)).toEqual({ column_present: true, ledger_present: true });
  }, 30_000);

  it('re-applies the attachment link and rejects an unknown message id', async () => {
    const database = await createTestDatabaseUpTo(24);
    databases.push(database);
    expect(await read(database)).toEqual({ column_present: true, ledger_present: true });

    await database.pool.query(downSql0024);
    await database.pool.query(downSql0023);
    await database.pool.query(downSql0022);
    await database.pool.query(downSql0021);
    await database.pool.query(downSql0020);
    await database.pool.query(downSql0019);
    await database.pool.query(downSql0018);
    await database.pool.query(downSql0017);
    await database.pool.query(downSql0016);
    await database.pool.query(downSql);
    expect(await read(database)).toEqual({ column_present: false, ledger_present: false });

    await migrateDatabase(database.db);
    expect(await read(database)).toEqual({ column_present: true, ledger_present: true });

    // The recreated foreign key still protects the column.
    const owner = await database.pool.query<{ id: string }>(
      "insert into owners (display_name) values ('0015 rollback') returning id",
    );
    const repository = await database.pool.query<{ id: string }>(
      `insert into repositories (owner_id, full_name, default_branch, status)
       values ($1, 'Bouyer12/0015-rollback', 'main', 'active') returning id`,
      [owner.rows[0]?.id],
    );
    await expect(
      database.pool.query(
        `insert into artifacts (repository_id, type, message_id)
         values ($1, 'attachment', '00000000-0000-0000-0000-000000000000'::uuid)`,
        [repository.rows[0]?.id],
      ),
    ).rejects.toThrow();
  }, 30_000);
});
