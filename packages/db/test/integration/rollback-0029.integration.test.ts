import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { afterEach, beforeAll, describe, expect, it } from 'vitest';

import { migrateDatabase } from '../../src/migrate';
import {
  conversations,
  organizationPublications,
  organizations,
  owners,
  publicationOperations,
  repositories,
  taskLinks,
} from '../../src/schema';
import { createTestDatabase, type TestDatabase } from './helpers';

const ROOT = fileURLToPath(new URL('../../../../', import.meta.url));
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
const databases: TestDatabase[] = [];

function runScript(database: TestDatabase, file = ROLLBACK_0029, hash = hash0029) {
  return spawnSync(
    'psql',
    [database.url, '-v', 'ON_ERROR_STOP=1', '-v', `hash=${hash}`, '-f', file],
    { encoding: 'utf8' },
  );
}

async function stageThreeTables(database: TestDatabase): Promise<string[]> {
  const result = await database.pool.query<{ table_name: string }>(
    `select table_name from information_schema.tables
      where table_schema = 'public'
        and table_name in ('publication_operations', 'published_task_links')
      order by table_name`,
  );
  return result.rows.map((row) => row.table_name);
}

async function seedScope(database: TestDatabase) {
  const [owner] = await database.db
    .insert(owners)
    .values({ displayName: 'Stage Three Owner', loginName: 'Xero-Blip' })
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
  const [conversation] = await database.db
    .insert(conversations)
    .values({
      ownerId: owner!.id,
      repositoryId: repository!.id,
      mode: 'work',
      executionMode: 'execute',
      baseBranch: 'main',
    })
    .returning();
  const [task] = await database.db
    .insert(taskLinks)
    .values({
      conversationId: conversation!.id,
      repositoryId: repository!.id,
      state: 'queued',
      baseBranch: 'main',
      executionMode: 'execute',
    })
    .returning();
  return {
    owner: owner!,
    organization: organization!,
    repository: repository!,
    conversation: conversation!,
    task: task!,
  };
}

afterEach(async () => {
  while (databases.length > 0) await databases.pop()?.drop();
});

describe('0029 rollback guards the publication log', () => {
  beforeAll(async () => {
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
  });

  it('refuses while a publication still has an unresolved remote outcome', async () => {
    const database = await createTestDatabase();
    databases.push(database);
    const scope = await seedScope(database);
    await database.db.insert(publicationOperations).values({
      organizationId: scope.organization.id,
      repositoryId: scope.repository.id,
      sourceOwnerId: scope.owner.id,
      clientRequestId: 'pending-request',
      requestFingerprint: 'f'.repeat(64),
      title: 'Pending',
      body: 'Pending body',
      baseBranch: 'main',
      state: 'publishing',
    });

    const down = runScript(database);
    expect(down.status).not.toBe(0);
    expect(down.stderr).toContain('unresolved remote outcome');
    expect(await stageThreeTables(database)).toEqual([
      'publication_operations',
      'published_task_links',
    ]);
  });

  it('refuses while any publication operation row exists', async () => {
    const database = await createTestDatabase();
    databases.push(database);
    const scope = await seedScope(database);
    await database.db.insert(publicationOperations).values({
      organizationId: scope.organization.id,
      repositoryId: scope.repository.id,
      sourceOwnerId: scope.owner.id,
      clientRequestId: 'settled-request',
      requestFingerprint: 'f'.repeat(64),
      title: 'Settled',
      body: 'Settled body',
      baseBranch: 'main',
      state: 'published',
      issueNumber: 42,
      issueUrl: 'https://github.com/acme/widgets/issues/42',
    });

    const down = runScript(database);
    expect(down.status).not.toBe(0);
    expect(down.stderr).toContain('publication operation(s) exist');
    expect(await stageThreeTables(database)).not.toEqual([]);
  });

  it('refuses a team-activity row that has no PR yet', async () => {
    const database = await createTestDatabase();
    databases.push(database);
    const scope = await seedScope(database);
    await database.db.insert(organizationPublications).values({
      organizationId: scope.organization.id,
      repositoryId: scope.repository.id,
      issueNumber: 7,
      issueUrl: 'https://github.com/acme/widgets/issues/7',
      issueTitle: 'Published without a PR',
      sourceOwnerId: scope.owner.id,
      prState: 'published',
    });

    const down = runScript(database);
    expect(down.status).not.toBe(0);
    expect(down.stderr).toContain('have no PR yet');
  });

  it('reverses cleanly, restores the stage-2 constraint and can be re-applied', async () => {
    const database = await createTestDatabase();
    databases.push(database);

    // 0035 adds the head-bound completeness columns and must be reversed first.

    // 0042 (binding attempt token) is newest and goes first.
    const attemptDown = runScript(database, ROLLBACK_0042, hash0042);
    if (attemptDown.status !== 0) {
      return attemptDown;
    }
    // 0041 (pending organisation binding) then goes first, because 0026 later
    // drops the organisations table it references.
    const pendingDown = runScript(database, ROLLBACK_0041, hash0041);
    if (pendingDown.status !== 0) {
      return pendingDown;
    }
    // 0039 (restore target) is newest and goes first.
    const restoreCurrent = runScript(database, ROLLBACK_0040, hash0040);
    if (restoreCurrent.status !== 0) {
      return restoreCurrent;
    }
    const restoreDown = runScript(database, ROLLBACK_0039, hash0039);
    if (restoreDown.status !== 0) {
      return restoreDown;
    }
    // 0038 (measurement coverage) comes next.
    const evidenceDown = runScript(database, ROLLBACK_0038, hash0038);
    if (evidenceDown.status !== 0) {
      return evidenceDown;
    }
    // 0037 (merge authorisation) comes next.
    const authorizationDown = runScript(database, ROLLBACK_0037, hash0037);
    if (authorizationDown.status !== 0) {
      return authorizationDown;
    }
    // 0036 (conflict head) is newer than 0035 and must be reversed before it.
    const conflictHead = runScript(database, ROLLBACK_0036, hash0036);
    if (conflictHead.status !== 0) {
      return conflictHead;
    }

    const completenessHead = runScript(database, ROLLBACK_0035, hash0035);

    if (completenessHead.status !== 0) {
      return completenessHead;
    }

    const rollbackLinkDown = runScript(database, ROLLBACK_0034, hash0034);
    expect(rollbackLinkDown.stderr).toBe('');
    expect(rollbackLinkDown.status).toBe(0);
    const rollbackProjectionDown = runScript(database, ROLLBACK_0033, hash0033);
    expect(rollbackProjectionDown.stderr).toBe('');
    expect(rollbackProjectionDown.status).toBe(0);
    const rollbackRequestsDown = runScript(database, ROLLBACK_0032, hash0032);
    expect(rollbackRequestsDown.stderr).toBe('');
    expect(rollbackRequestsDown.status).toBe(0);
    const mergeAuditDown = runScript(database, ROLLBACK_0031, hash0031);
    expect(mergeAuditDown.stderr).toBe('');
    expect(mergeAuditDown.status).toBe(0);
    const pollCursorDown = runScript(database, ROLLBACK_0030, hash0030);
    expect(pollCursorDown.stderr).toBe('');
    expect(pollCursorDown.status).toBe(0);
    const down = runScript(database);
    expect(down.stderr).toBe('');
    expect(down.status).toBe(0);
    expect(await stageThreeTables(database)).toEqual([]);
    const columns = await database.pool.query<{ column_name: string }>(
      `select column_name from information_schema.columns
        where table_schema = 'public' and table_name = 'organization_publications'
          and column_name in ('issue_id', 'pr_id', 'bot_login')`,
    );
    expect(columns.rowCount).toBe(0);
    const constraint = await database.pool.query<{ definition: string }>(
      `select pg_get_constraintdef(oid) as definition
         from pg_constraint
        where conname = 'organization_publications_pr_state_check'`,
    );
    expect(constraint.rows[0]?.definition).not.toContain('published');

    await migrateDatabase(database.db);
    expect(await stageThreeTables(database)).toEqual([
      'publication_operations',
      'published_task_links',
    ]);
  });
});
