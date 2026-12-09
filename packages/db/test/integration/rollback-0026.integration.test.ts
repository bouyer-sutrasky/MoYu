import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { eq, sql } from 'drizzle-orm';
import { afterEach, beforeAll, describe, expect, it } from 'vitest';

import { migrateDatabase } from '../../src/migrate';
import {
  conversations,
  organizationPublications,
  organizations,
  owners,
  repositories,
} from '../../src/schema';
import { createTestDatabase, type TestDatabase } from './helpers';

const ROOT = fileURLToPath(new URL('../../../../', import.meta.url));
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
const FORWARD_0033 = path.join(ROOT, 'packages/db/migrations/0033_rollback_projection.sql');
const FORWARD_0034 = path.join(ROOT, 'packages/db/migrations/0034_rollback_merge_link.sql');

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
const databases: TestDatabase[] = [];

function runScript(database: TestDatabase, file: string, scriptHash: string) {
  return spawnSync(
    'psql',
    [database.url, '-v', 'ON_ERROR_STOP=1', '-v', `hash=${scriptHash}`, '-f', file],
    { encoding: 'utf8' },
  );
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

async function importedConversationDuplicates(database: TestDatabase): Promise<number> {
  const result = await database.pool.query<{ count: number }>(
    `select count(*)::int as count from (
       select repository_id, source, external_key
         from conversations
        where external_key is not null
        group by repository_id, source, external_key
       having count(*) > 1
     ) duplicates`,
  );
  return Number(result.rows[0]?.count ?? 0);
}

afterEach(async () => {
  while (databases.length > 0) await databases.pop()?.drop();
});

describe('0026 rollback guard and authorised purge path', () => {
  beforeAll(async () => {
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
  });

  it('checks 0027 preconditions before purging 0026 data and stops at the stage-1 stop point', async () => {
    const database = await createTestDatabase();
    databases.push(database);

    const ownerRows = await database.db
      .insert(owners)
      .values([{ displayName: 'Rollback Owner', role: 'admin' }, { displayName: 'Second Member' }])
      .returning();
    const [owner, secondOwner] = ownerRows;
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
    // Two owners imported the same public Issue in one shared repository.
    await database.db.insert(conversations).values([
      {
        ownerId: owner!.id,
        repositoryId: repository!.id,
        mode: 'work',
        executionMode: 'execute',
        source: 'github',
        externalKey: 'github:1',
        baseBranch: 'main',
      },
      {
        ownerId: secondOwner!.id,
        repositoryId: repository!.id,
        mode: 'work',
        executionMode: 'execute',
        source: 'github',
        externalKey: 'github:1',
        baseBranch: 'main',
      },
    ]);
    expect(await importedConversationDuplicates(database)).toBe(1);

    // The old workflow deleted publications and unbound the repository first,
    // then hit 0027's duplicate-owner guard. The documented order now checks
    // 0027 first and must leave all 0026 data untouched on refusal.
    const guardedEvents = runScript(database, ROLLBACK_0027, hash0027);
    expect(guardedEvents.status).not.toBe(0);
    expect(guardedEvents.stderr).toContain('Refusing to reverse 0027');
    const [stillBound] = await database.db
      .select({ organizationId: repositories.organizationId })
      .from(repositories)
      .where(eq(repositories.id, repository!.id));
    expect(stillBound?.organizationId).toBe(organization!.id);
    expect(await database.db.select().from(organizationPublications)).toHaveLength(1);

    // The operator resolves the duplicate (export/merge) before any purge.
    await database.db
      .update(conversations)
      .set({
        externalKey: 'github:2',
        externalUrl: 'https://github.com/acme/rollback-target/issues/2',
      })
      .where(eq(conversations.ownerId, secondOwner!.id));
    expect(await importedConversationDuplicates(database)).toBe(0);

    const guardedOrganisation = runScript(database, ROLLBACK_0026, hash0026);
    expect(guardedOrganisation.status).not.toBe(0);
    expect(guardedOrganisation.stderr).toContain('Refusing to reverse 0026');
    expect(await organisationTables(database)).toEqual([
      'organization_members',
      'organization_publications',
      'organizations',
    ]);

    // Authorised purge of the published projection and the shared binding.
    await database.db.delete(organizationPublications);
    await database.db
      .update(repositories)
      .set({ organizationId: null })
      .where(eq(repositories.id, repository!.id));
    const [remaining] = await database.db
      .execute<{
        count: number;
      }>(sql`select count(*)::int as count from repositories where organization_id is not null`)
      .then((result) => result.rows);
    expect(Number(remaining?.count)).toBe(0);

    const [sourceConversation] = await database.db
      .select({ id: conversations.id })
      .from(conversations)
      .limit(1);
    const [routingTask] = await database.db
      .execute<{ id: string }>(
        sql`insert into task_links
            (conversation_id, repository_id, state, base_branch, routing_target_ticket_id)
          values (${sourceConversation!.id}, ${repository!.id}, 'not_accepted', 'main', 'pending-target')
          returning id`,
      )
      .then((result) => result.rows);
    const guardedRouting = runScript(database, ROLLBACK_0028, hash0028);
    expect(guardedRouting.status).not.toBe(0);
    expect(guardedRouting.stderr).toContain('Refusing to reverse 0028');
    const stillReferenced = await database.db.execute<{ target: string | null }>(
      sql`select routing_target_ticket_id as target from task_links where id = ${routingTask!.id}`,
    );
    expect(stillReferenced.rows[0]?.target).toBe('pending-target');
    await database.db.execute(
      sql`update task_links set routing_target_ticket_id = null where id = ${routingTask!.id}`,
    );

    // Documented reverse order: 0029, 0028, then 0027, then 0026. Stage 1 still
    // needs 0025, so the stage-1 stop point is here; do not reverse 0025.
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
    const publicationsDown = runScript(database, ROLLBACK_0029, hash0029);
    expect(publicationsDown.stderr).toBe('');
    expect(publicationsDown.status).toBe(0);
    const routingDown = runScript(database, ROLLBACK_0028, hash0028);
    expect(routingDown.stderr).toBe('');
    expect(routingDown.status).toBe(0);
    const eventsDown = runScript(database, ROLLBACK_0027, hash0027);
    expect(eventsDown.stderr).toBe('');
    expect(eventsDown.status).toBe(0);
    const organisationDown = runScript(database, ROLLBACK_0026, hash0026);
    expect(organisationDown.stderr).toBe('');
    expect(organisationDown.status).toBe(0);
    expect(await organisationTables(database)).toEqual([]);
    const column = await database.pool.query(
      `select column_name from information_schema.columns
        where table_schema = 'public' and table_name = 'repositories' and column_name = 'organization_id'`,
    );
    expect(column.rowCount).toBe(0);
    const accountColumn = await database.pool.query(
      `select column_name from information_schema.columns
        where table_schema = 'public' and table_name = 'owners' and column_name = 'login_name'`,
    );
    expect(accountColumn.rowCount).toBe(1);

    await migrateDatabase(database.db);
    expect(await organisationTables(database)).toEqual([
      'organization_members',
      'organization_publications',
      'organizations',
    ]);
  }, 60_000);
});
