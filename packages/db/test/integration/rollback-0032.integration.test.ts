import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { eq, sql } from 'drizzle-orm';
import { afterEach, beforeAll, describe, expect, it } from 'vitest';

import { migrateDatabase } from '../../src/migrate';
import {
  organizationPublications,
  organizations,
  owners,
  publicationMergeOperations,
  repositories,
  rollbackRequests,
} from '../../src/schema';
import { createTestDatabase, type TestDatabase } from './helpers';

const ROOT = fileURLToPath(new URL('../../../../', import.meta.url));

const FORWARD_0032 = path.join(ROOT, 'packages/db/migrations/0032_rollback_requests.sql');
const ROLLBACK_0032 = path.join(
  ROOT,
  'packages/db/migrations/rollback/0032_rollback_requests.down.sql',
);
const FORWARD_0033 = path.join(ROOT, 'packages/db/migrations/0033_rollback_projection.sql');
const ROLLBACK_0033 = path.join(
  ROOT,
  'packages/db/migrations/rollback/0033_rollback_projection.down.sql',
);
const FORWARD_0034 = path.join(ROOT, 'packages/db/migrations/0034_rollback_merge_link.sql');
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

function runScript(database: TestDatabase, file: string, hash: string) {
  return spawnSync(
    'psql',
    [database.url, '-v', 'ON_ERROR_STOP=1', '-v', `hash=${hash}`, '-f', file],
    { encoding: 'utf8' },
  );
}

/**
 * Reverse order is 0039 → 0038 → 0037 → 0036 → 0035 → 0034 → 0033 → 0032; later migrations
 * depend on earlier ones.
 *
 * 0037 is reversed per test rather than here, because its guard depends on the
 * operation state: a live (`enqueued`) merge must keep the columns and the ledger
 * row, while a terminal one lets the reverse proceed.
 */
function reverseAll(database: TestDatabase) {
  const attempt = runScript(database, ROLLBACK_0042, hash0042);
  if (attempt.status !== 0) return attempt;
  const pending = runScript(database, ROLLBACK_0041, hash0041);
  if (pending.status !== 0) return pending;
  const current = runScript(database, ROLLBACK_0040, hash0040);
  if (current.status !== 0) return current;
  const restore = runScript(database, ROLLBACK_0039, hash0039);
  if (restore.status !== 0) return restore;
  const evidence = runScript(database, ROLLBACK_0038, hash0038);
  if (evidence.status !== 0) return evidence;
  const authorizationDown = runScript(database, ROLLBACK_0037, hash0037);
  if (authorizationDown.status !== 0) return authorizationDown;
  const conflictHead = runScript(database, ROLLBACK_0036, hash0036);
  if (conflictHead.status !== 0) return conflictHead;
  const completeness = runScript(database, ROLLBACK_0035, hash0035);
  if (completeness.status !== 0) return completeness;
  const link = runScript(database, ROLLBACK_0034, hash0034);
  if (link.status !== 0) return link;
  const projection = runScript(database, ROLLBACK_0033, hash0033);
  if (projection.status !== 0) return projection;
  return runScript(database, ROLLBACK_0032, hash0032);
}

async function stageFiveState(database: TestDatabase): Promise<{
  table: boolean;
  projectionColumns: string[];
  mergeLinkColumn: boolean;
  completenessColumns: boolean;
  conflictHeadColumn: boolean;
  authorizationColumns: boolean;
  /** 0039: the restore target column that replaced the bookkeeping. */
  restoreTargetColumn: boolean;
}> {
  const table = await database.pool.query<{ table_name: string }>(
    `select table_name from information_schema.tables
      where table_schema = 'public' and table_name = 'rollback_requests'`,
  );
  const projectionColumns = await database.pool.query<{ column_name: string }>(
    `select column_name from information_schema.columns
      where table_schema = 'public' and table_name = 'organization_publications'
        and column_name like 'rollback_%'
      order by column_name`,
  );
  const mergeLink = await database.pool.query<{ column_name: string }>(
    `select column_name from information_schema.columns
      where table_schema = 'public' and table_name = 'publication_merge_operations'
        and column_name = 'rollback_request_id'`,
  );
  const completenessColumns = await database.pool.query<{ column_name: string }>(
    `select column_name from information_schema.columns
      where table_schema = 'public' and table_name = 'rollback_requests'
        and column_name in ('completeness_head_sha', 'unverified_files')`,
  );
  const conflictHeadColumn = await database.pool.query<{ column_name: string }>(
    `select column_name from information_schema.columns
      where table_schema = 'public' and table_name = 'rollback_requests'
        and column_name = 'conflict_head_sha'`,
  );
  const authorizationColumns = await database.pool.query<{ column_name: string }>(
    `select column_name from information_schema.columns
      where table_schema = 'public' and table_name = 'publication_merge_operations'
        and column_name in ('authorized_by', 'authorized_at')`,
  );
  const restoreTarget = await database.pool.query<{ column_name: string }>(
    `select column_name from information_schema.columns
      where table_schema = 'public' and table_name = 'rollback_requests'
        and column_name = 'base_parent_sha'`,
  );
  return {
    table: (table.rowCount ?? 0) > 0,
    projectionColumns: projectionColumns.rows.map((row) => row.column_name),
    mergeLinkColumn: (mergeLink.rowCount ?? 0) > 0,
    completenessColumns: (completenessColumns.rowCount ?? 0) === 2,
    conflictHeadColumn: (conflictHeadColumn.rowCount ?? 0) === 1,
    authorizationColumns: (authorizationColumns.rowCount ?? 0) === 2,
    restoreTargetColumn: (restoreTarget.rowCount ?? 0) === 1,
  };
}

async function seedScope(database: TestDatabase) {
  const [owner] = await database.db
    .insert(owners)
    .values({ displayName: 'Stage Five Owner', loginName: 'Xero-Blip' })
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
      prState: 'merged',
      mergedSha: 'e'.repeat(40),
      mergedAt: new Date(),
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

describe('0032–0035 rollback guards the rollback history', () => {
  beforeAll(async () => {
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

  it('reversing only 0039 lands exactly on the 0038 schema', async () => {
    const database = await createTestDatabase();
    databases.push(database);

    const down = runScript(database, ROLLBACK_0039, hash0039);
    expect(down.stderr).toBe('');
    expect(down.status).toBe(0);

    // 0038 introduced `evidence`; 0039 removed it. A one-step reverse must put the
    // database back at 0038, so the ledger and the columns have to agree.
    const state = await stageFiveState(database);
    expect(state.table).toBe(true);
    expect(state.restoreTargetColumn).toBe(false);
    const evidence = await database.pool.query<{ column_name: string }>(
      `select column_name from information_schema.columns
        where table_schema = 'public' and table_name = 'rollback_requests'
          and column_name = 'evidence'`,
    );
    expect(evidence.rowCount).toBe(1);
    // The 0032-era bookkeeping that 0039 dropped is back, with its original names.
    expect(state.completenessColumns).toBe(true);
    expect(state.conflictHeadColumn).toBe(true);
    const constraints = await database.pool.query<{ conname: string }>(
      `select conname from pg_constraint
        where conrelid = 'public.rollback_requests'::regclass
          and conname in (
            'rollback_requests_completeness_check',
            'rollback_requests_resolution_task_id_task_links_id_fk'
          )
        order by conname`,
    );
    expect(constraints.rows.map((row) => row.conname)).toEqual([
      'rollback_requests_completeness_check',
      'rollback_requests_resolution_task_id_task_links_id_fk',
    ]);

    // And 0038's own reverse then removes that column.
    const evidenceDown = runScript(database, ROLLBACK_0038, hash0038);
    expect(evidenceDown.stderr).toBe('');
    expect(evidenceDown.status).toBe(0);
    const afterEvidence = await database.pool.query<{ column_name: string }>(
      `select column_name from information_schema.columns
        where table_schema = 'public' and table_name = 'rollback_requests'
          and column_name = 'evidence'`,
    );
    expect(afterEvidence.rowCount).toBe(0);
  });

  it('refuses to drop the rollback link while a merge operation uses it', async () => {
    const database = await createTestDatabase();
    databases.push(database);
    const scope = await seedScope(database);
    const [rollback] = await database.db
      .insert(rollbackRequests)
      .values({
        organizationId: scope.organization.id,
        repositoryId: scope.repository.id,
        publicationId: scope.publication.id,
        sourcePrNumber: 77,
        sourcePrUrl: 'https://github.com/acme/widgets/pull/77',
        sourceMergedSha: 'e'.repeat(40),
        sourceBaseBranch: 'main',
        requestedBy: scope.owner.id,
        clientRequestId: 'rollback-request',
        state: 'open',
        prNumber: 78,
        prUrl: 'https://github.com/acme/widgets/pull/78',
        prState: 'open',
      })
      .returning();
    await database.db.insert(publicationMergeOperations).values({
      organizationId: scope.organization.id,
      repositoryId: scope.repository.id,
      publicationId: scope.publication.id,
      kind: 'rollback',
      rollbackRequestId: rollback!.id,
      prNumber: 78,
      sourceOwnerId: scope.owner.id,
      requestedBy: scope.owner.id,
      clientRequestId: 'merge-rollback',
      expectedHeadSha: 'b'.repeat(40),
      state: 'pending',
    });

    const down = runScript(database, ROLLBACK_0034, hash0034);
    expect(down.status).not.toBe(0);
    expect(down.stderr).toContain('rollback merge operation(s) exist');
    expect((await stageFiveState(database)).mergeLinkColumn).toBe(true);
  });

  it('refuses to reverse the authorisation columns while a merge is queued', async () => {
    const database = await createTestDatabase();
    databases.push(database);
    const scope = await seedScope(database);
    const [rollback] = await database.db
      .insert(rollbackRequests)
      .values({
        organizationId: scope.organization.id,
        repositoryId: scope.repository.id,
        publicationId: scope.publication.id,
        sourcePrNumber: 88,
        sourcePrUrl: 'https://github.com/acme/widgets/pull/88',
        sourceMergedSha: 'e'.repeat(40),
        sourceBaseBranch: 'main',
        requestedBy: scope.owner.id,
        clientRequestId: 'rollback-queued',
        state: 'open',
        prNumber: 89,
        prUrl: 'https://github.com/acme/widgets/pull/89',
        prState: 'open',
      })
      .returning();
    // `enqueued` is live: GitHub's merge queue can still complete the merge
    // remotely, so the authorisation record of a merge that may still happen must
    // not be dropped.
    await database.db.insert(publicationMergeOperations).values({
      organizationId: scope.organization.id,
      repositoryId: scope.repository.id,
      publicationId: scope.publication.id,
      kind: 'rollback',
      rollbackRequestId: rollback!.id,
      prNumber: 89,
      sourceOwnerId: scope.owner.id,
      requestedBy: scope.owner.id,
      clientRequestId: 'merge-queued',
      expectedHeadSha: 'f'.repeat(40),
      state: 'enqueued',
      authorizedBy: scope.owner.id,
      authorizedAt: new Date(),
    });

    const before = await database.pool.query<{ n: number }>(
      'select count(*)::int as n from drizzle.__drizzle_migrations',
    );
    const down = runScript(database, ROLLBACK_0037, hash0037);
    expect(down.status).not.toBe(0);
    expect(down.stderr).toContain('rollback merge operation(s) are still live');
    expect((await stageFiveState(database)).authorizationColumns).toBe(true);
    const after = await database.pool.query<{ n: number }>(
      'select count(*)::int as n from drizzle.__drizzle_migrations',
    );
    expect(after.rows[0]?.n).toBe(before.rows[0]?.n);

    // Once the operation is terminal the reverse may proceed on this database.
    await database.db.execute(
      sql`update ${publicationMergeOperations} set state = 'merged' where client_request_id = 'merge-queued'`,
    );
    const allowed = runScript(database, ROLLBACK_0037, hash0037);
    expect(allowed.status).toBe(0);
    expect((await stageFiveState(database)).authorizationColumns).toBe(false);
  });

  it('refuses to drop the projection while a publication records a rollback', async () => {
    const database = await createTestDatabase();
    databases.push(database);
    const scope = await seedScope(database);
    await database.db
      .update(organizationPublications)
      .set({ rollbackState: 'open', rollbackPrNumber: 78 })
      .where(eq(organizationPublications.id, scope.publication.id));

    const link = runScript(database, ROLLBACK_0034, hash0034);
    expect(link.status).toBe(0);
    const down = runScript(database, ROLLBACK_0033, hash0033);
    expect(down.status).not.toBe(0);
    expect(down.stderr).toContain('record a rollback');
    expect((await stageFiveState(database)).projectionColumns).toContain('rollback_state');
  });

  it('refuses to drop the request history while a rollback exists', async () => {
    const database = await createTestDatabase();
    databases.push(database);
    const scope = await seedScope(database);
    await database.db.insert(rollbackRequests).values({
      organizationId: scope.organization.id,
      repositoryId: scope.repository.id,
      publicationId: scope.publication.id,
      sourcePrNumber: 77,
      sourcePrUrl: 'https://github.com/acme/widgets/pull/77',
      sourceMergedSha: 'e'.repeat(40),
      sourceBaseBranch: 'main',
      requestedBy: scope.owner.id,
      clientRequestId: 'rollback-request',
      state: 'closed',
    });

    expect(runScript(database, ROLLBACK_0034, hash0034).status).toBe(0);
    expect(runScript(database, ROLLBACK_0033, hash0033).status).toBe(0);
    const down = runScript(database, ROLLBACK_0032, hash0032);
    expect(down.status).not.toBe(0);
    expect(down.stderr).toContain('rollback request(s) exist');
    expect((await stageFiveState(database)).table).toBe(true);
  });

  it('reverses cleanly and can be re-applied', async () => {
    const database = await createTestDatabase();
    databases.push(database);

    const down = reverseAll(database);
    expect(down.stderr).toBe('');
    expect(down.status).toBe(0);
    expect(await stageFiveState(database)).toEqual({
      table: false,
      projectionColumns: [],
      mergeLinkColumn: false,
      completenessColumns: false,
      conflictHeadColumn: false,
      authorizationColumns: false,
      restoreTargetColumn: false,
    });

    await migrateDatabase(database.db);
    const reapplied = await stageFiveState(database);
    const ledger = await database.pool.query(
      'select count(*)::int as n from drizzle.__drizzle_migrations',
    );
    expect(reapplied.table, `table after re-apply, ledger=${JSON.stringify(ledger.rows)}`).toBe(
      true,
    );
    expect(reapplied.authorizationColumns, 'authorisation columns after re-apply').toBe(true);
    expect(reapplied.mergeLinkColumn).toBe(true);
    // 0039 removed the reverse-application bookkeeping: the current schema has no
    // completeness/conflict columns, and re-applying must not bring them back.
    expect(reapplied.completenessColumns).toBe(false);
    expect(reapplied.conflictHeadColumn).toBe(false);
    expect(reapplied.restoreTargetColumn).toBe(true);
    expect(reapplied.projectionColumns).toEqual([
      'rollback_completeness',
      'rollback_merged_at',
      'rollback_merged_sha',
      'rollback_pr_number',
      'rollback_pr_url',
      'rollback_requested_by',
      'rollback_state',
    ]);
  });
});
