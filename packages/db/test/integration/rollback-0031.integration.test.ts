import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { eq } from 'drizzle-orm';
import { afterEach, beforeAll, describe, expect, it } from 'vitest';

import { migrateDatabase } from '../../src/migrate';
import {
  organizationPublications,
  organizations,
  owners,
  publicationMergeOperations,
  repositories,
} from '../../src/schema';
import { createTestDatabase, type TestDatabase } from './helpers';

const ROOT = fileURLToPath(new URL('../../../../', import.meta.url));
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
const databases: TestDatabase[] = [];

function runScript(database: TestDatabase) {
  return spawnSync(
    'psql',
    [database.url, '-v', 'ON_ERROR_STOP=1', '-v', `hash=${hash0031}`, '-f', ROLLBACK_0031],
    { encoding: 'utf8' },
  );
}

async function stageFourState(database: TestDatabase): Promise<{
  table: boolean;
  columns: string[];
}> {
  const table = await database.pool.query<{ table_name: string }>(
    `select table_name from information_schema.tables
      where table_schema = 'public' and table_name = 'publication_merge_operations'`,
  );
  const columns = await database.pool.query<{ column_name: string }>(
    `select column_name from information_schema.columns
      where table_schema = 'public' and table_name = 'organization_publications'
        and column_name in ('pr_base_branch', 'merged_sha', 'merged_at')
      order by column_name`,
  );
  return { table: (table.rowCount ?? 0) > 0, columns: columns.rows.map((row) => row.column_name) };
}

async function seedScope(database: TestDatabase) {
  const [owner] = await database.db
    .insert(owners)
    .values({ displayName: 'Stage Four Owner', loginName: 'Xero-Blip' })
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
      fullName: 'acme/widgets',
      githubRepositoryId: 900,
      status: 'active',
    })
    .returning();
  const [publication] = await database.db
    .insert(organizationPublications)
    .values({
      organizationId: organization!.id,
      repositoryId: repository!.id,
      issueNumber: 42,
      issueUrl: 'https://github.com/acme/widgets/issues/42',
      issueTitle: 'Login focus',
      sourceOwnerId: owner!.id,
      prNumber: 77,
      prId: 8001,
      prUrl: 'https://github.com/acme/widgets/pull/77',
      prHeadSha: 'a'.repeat(40),
      prState: 'open',
    })
    .returning();
  return {
    owner: owner!,
    organization: organization!,
    repository: repository!,
    publication: publication!,
  };
}

afterEach(async () => {
  while (databases.length > 0) await databases.pop()?.drop();
});

describe('0031 rollback guards the merge audit', () => {
  beforeAll(async () => {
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
  });

  it('refuses while any merge operation exists', async () => {
    const database = await createTestDatabase();
    databases.push(database);
    const scope = await seedScope(database);
    await database.db.insert(publicationMergeOperations).values({
      organizationId: scope.organization.id,
      repositoryId: scope.repository.id,
      publicationId: scope.publication.id,
      prNumber: 77,
      prId: 8001,
      sourceOwnerId: scope.owner.id,
      requestedBy: scope.owner.id,
      clientRequestId: 'merge-request',
      expectedHeadSha: 'a'.repeat(40),
      state: 'merged',
      mergedSha: 'e'.repeat(40),
      mergedAt: new Date(),
    });

    const down = runScript(database);
    expect(down.status).not.toBe(0);
    expect(down.stderr).toContain('merge operation(s) exist');
    const state = await stageFourState(database);
    expect(state.table).toBe(true);
    expect(state.columns).toEqual(['merged_at', 'merged_sha', 'pr_base_branch']);
  });

  it('refuses while a publication row records a landed merge SHA', async () => {
    const database = await createTestDatabase();
    databases.push(database);
    const scope = await seedScope(database);
    await database.db
      .update(organizationPublications)
      .set({ prState: 'merged', mergedSha: 'e'.repeat(40), mergedAt: new Date() })
      .where(eq(organizationPublications.id, scope.publication.id));

    const down = runScript(database);
    expect(down.status).not.toBe(0);
    expect(down.stderr).toContain('landed merge SHA');
    expect((await stageFourState(database)).table).toBe(true);
  });

  it('reverses cleanly and can be re-applied', async () => {
    const database = await createTestDatabase();
    databases.push(database);

    // 0042 (binding attempt token) is newest and goes first.
    const attemptDown = spawnSync(
      'psql',
      [database.url, '-v', 'ON_ERROR_STOP=1', '-v', `hash=${hash0042}`, '-f', ROLLBACK_0042],
      { encoding: 'utf8' },
    );
    expect(attemptDown.stderr).toBe('');
    expect(attemptDown.status).toBe(0);
    // 0041 (pending organisation binding) then goes first.
    const pendingDown = spawnSync(
      'psql',
      [database.url, '-v', 'ON_ERROR_STOP=1', '-v', `hash=${hash0041}`, '-f', ROLLBACK_0041],
      { encoding: 'utf8' },
    );
    expect(pendingDown.stderr).toBe('');
    expect(pendingDown.status).toBe(0);
    // 0039 (restore target) is newest and goes first.
    const currentDown = spawnSync(
      'psql',
      [database.url, '-v', 'ON_ERROR_STOP=1', '-v', `hash=${hash0040}`, '-f', ROLLBACK_0040],
      { encoding: 'utf8' },
    );
    expect(currentDown.stderr).toBe('');
    expect(currentDown.status).toBe(0);
    const restoreDown = spawnSync(
      'psql',
      [database.url, '-v', 'ON_ERROR_STOP=1', '-v', `hash=${hash0039}`, '-f', ROLLBACK_0039],
      { encoding: 'utf8' },
    );
    expect(restoreDown.stderr).toBe('');
    // 0038 (measurement coverage) comes next.
    const evidenceDown = spawnSync(
      'psql',
      [database.url, '-v', 'ON_ERROR_STOP=1', '-v', `hash=${hash0038}`, '-f', ROLLBACK_0038],
      { encoding: 'utf8' },
    );
    expect(evidenceDown.stderr).toBe('');
    // 0037 (merge authorisation) comes next.
    const authorizationDown = spawnSync(
      'psql',
      [database.url, '-v', 'ON_ERROR_STOP=1', '-v', `hash=${hash0037}`, '-f', ROLLBACK_0037],
      { encoding: 'utf8' },
    );
    expect(authorizationDown.stderr).toBe('');
    // 0036 (conflict head) is newer than 0035 and is reversed before it.
    const conflictHeadDown = spawnSync(
      'psql',
      [database.url, '-v', 'ON_ERROR_STOP=1', '-v', `hash=${hash0036}`, '-f', ROLLBACK_0036],
      { encoding: 'utf8' },
    );
    expect(conflictHeadDown.stderr).toBe('');
    // 0035 (head-bound completeness) is later than 0034 and reversed first.
    const completenessDown = spawnSync(
      'psql',
      [database.url, '-v', 'ON_ERROR_STOP=1', '-v', `hash=${hash0035}`, '-f', ROLLBACK_0035],
      { encoding: 'utf8' },
    );
    expect(completenessDown.stderr).toBe('');
    const laterDown = spawnSync(
      'psql',
      [database.url, '-v', 'ON_ERROR_STOP=1', '-v', `hash=${hash0034}`, '-f', ROLLBACK_0034],
      { encoding: 'utf8' },
    );
    expect(laterDown.stderr).toBe('');
    const projectionDown = spawnSync(
      'psql',
      [database.url, '-v', 'ON_ERROR_STOP=1', '-v', `hash=${hash0033}`, '-f', ROLLBACK_0033],
      { encoding: 'utf8' },
    );
    expect(projectionDown.stderr).toBe('');
    const requestsDown = spawnSync(
      'psql',
      [database.url, '-v', 'ON_ERROR_STOP=1', '-v', `hash=${hash0032}`, '-f', ROLLBACK_0032],
      { encoding: 'utf8' },
    );
    expect(requestsDown.stderr).toBe('');
    const down = runScript(database);
    expect(down.stderr).toBe('');
    expect(down.status).toBe(0);
    expect(await stageFourState(database)).toEqual({ table: false, columns: [] });

    await migrateDatabase(database.db);
    const reapplied = await stageFourState(database);
    expect(reapplied.table).toBe(true);
    expect(reapplied.columns).toEqual(['merged_at', 'merged_sha', 'pr_base_branch']);
  });
});
