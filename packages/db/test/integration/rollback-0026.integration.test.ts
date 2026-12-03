import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { eq, sql } from 'drizzle-orm';
import { afterEach, beforeAll, describe, expect, it } from 'vitest';

import { migrateDatabase } from '../../src/migrate';
import { organizationPublications, organizations, owners, repositories } from '../../src/schema';
import { createTestDatabase, type TestDatabase } from './helpers';

const ROOT = fileURLToPath(new URL('../../../../', import.meta.url));
const ROLLBACK = path.join(ROOT, 'packages/db/migrations/rollback/0026_brief_ink.down.sql');
const FORWARD = path.join(ROOT, 'packages/db/migrations/0026_brief_ink.sql');
const ROLLBACK_0027 = path.join(ROOT, 'packages/db/migrations/rollback/0027_broken_naoko.down.sql');
const FORWARD_0027 = path.join(ROOT, 'packages/db/migrations/0027_broken_naoko.sql');

let hash = '';
let hash0027 = '';
const databases: TestDatabase[] = [];

function runScript(database: TestDatabase, file: string, scriptHash: string) {
  return spawnSync(
    'psql',
    [database.url, '-v', 'ON_ERROR_STOP=1', '-v', `hash=${scriptHash}`, '-f', file],
    { encoding: 'utf8' },
  );
}

function runRollback(database: TestDatabase) {
  return runScript(database, ROLLBACK, hash);
}

async function organisationTables(database: TestDatabase): Promise<string[]> {
  const result = await database.pool.query<{ table_name: string }>(
    `select table_name from information_schema.tables
      where table_schema = 'public'
        and table_name in ('organizations', 'organization_members', 'organization_publications')
      order by table_name`,
  );
  return result.rows.map((row) => row.table_name);
}

afterEach(async () => {
  while (databases.length > 0) await databases.pop()?.drop();
});

describe('0026 rollback guard and authorised purge path', () => {
  beforeAll(async () => {
    hash = createHash('sha256')
      .update(await readFile(FORWARD))
      .digest('hex');
    hash0027 = createHash('sha256')
      .update(await readFile(FORWARD_0027))
      .digest('hex');
  });

  it('refuses while a shared binding remains and succeeds after the documented purge', async () => {
    const database = await createTestDatabase();
    databases.push(database);

    const [owner] = await database.db
      .insert(owners)
      .values({ displayName: 'Rollback Owner', role: 'admin' })
      .returning();
    const [organization] = await database.db
      .insert(organizations)
      .values({ displayName: 'back in panheadGG' })
      .returning();
    const [repository] = await database.db
      .insert(repositories)
      .values({
        ownerId: owner!.id,
        organizationId: organization!.id,
        fullName: 'acme/rollback-target',
        defaultBranch: 'main',
        status: 'active',
      })
      .returning();
    await database.db.insert(organizationPublications).values({
      organizationId: organization!.id,
      repositoryId: repository!.id,
      issueNumber: 1,
      issueUrl: 'https://github.com/acme/rollback-target/issues/1',
      issueTitle: 'Published row',
      sourceOwnerId: owner!.id,
      prNumber: 2,
      prUrl: 'https://github.com/acme/rollback-target/pull/2',
      prState: 'open',
    });

    const guarded = runRollback(database);
    expect(guarded.status).not.toBe(0);
    expect(guarded.stderr).toContain('Refusing to reverse 0026');
    expect(await organisationTables(database)).toEqual([
      'organization_members',
      'organization_publications',
      'organizations',
    ]);

    // The documented handoff order: stop writers, export the publication rows,
    // get owner authorisation, clear the binding and the published index, then
    // run the guarded script. This test performs the same state changes.
    await database.db.delete(organizationPublications);
    await database.db
      .update(repositories)
      .set({ organizationId: null })
      .where(eq(repositories.id, repository!.id));
    const [stillBound] = await database.db
      .execute<{
        count: number;
      }>(sql`select count(*)::int as count from repositories where organization_id is not null`)
      .then((result) => result.rows);
    expect(Number(stillBound?.count)).toBe(0);

    const down = runRollback(database);
    expect(down.stderr).toBe('');
    expect(down.status).toBe(0);
    expect(await organisationTables(database)).toEqual([]);
    const column = await database.pool.query(
      `select column_name from information_schema.columns
        where table_schema = 'public' and table_name = 'repositories' and column_name = 'organization_id'`,
    );
    expect(column.rowCount).toBe(0);

    // 0027 was applied after 0026; a real downgrade reverses it too before the
    // migration ledger can apply 0026 again.
    const eventsDown = runScript(database, ROLLBACK_0027, hash0027);
    expect(eventsDown.status).toBe(0);
    await migrateDatabase(database.db);
    expect(await organisationTables(database)).toEqual([
      'organization_members',
      'organization_publications',
      'organizations',
    ]);
  }, 60_000);
});
