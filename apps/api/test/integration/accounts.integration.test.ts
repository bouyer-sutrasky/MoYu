import { randomUUID } from 'node:crypto';

import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import {
  AmbiguousAccountMigrationError,
  conversations,
  FIXED_ACCOUNTS,
  messages,
  findAccountByLoginName,
  migrateAccounts,
  owners,
  passkeyCredentials,
  repositories,
} from '@moyu/db';

import { createTestDatabase, type TestDatabase } from './helpers';

describe('fixed account seed and legacy migration on real PostgreSQL', () => {
  let testDatabase: TestDatabase;

  beforeAll(async () => {
    testDatabase = await createTestDatabase();
  }, 60_000);

  afterAll(async () => {
    if (testDatabase) {
      await testDatabase.drop();
    }
  });

  it('seeds the five fixed accounts once and keeps later state', async () => {
    const first = await migrateAccounts(testDatabase.db);
    expect(first.mappedLegacyOwnerId).toBeNull();
    expect(first.created.sort()).toEqual(FIXED_ACCOUNTS.map((account) => account.loginName).sort());

    const rows = await testDatabase.db.select().from(owners);
    expect(rows).toHaveLength(5);
    expect(rows.filter((row) => row.role === 'admin')).toHaveLength(1);
    expect(rows.find((row) => row.role === 'admin')?.loginName).toBe('sutrasky');
    expect(new Set(rows.map((row) => row.loginNameNormalized)).size).toBe(5);

    // Operators may disable an account; a re-run must not reactivate it.
    await testDatabase.db
      .update(owners)
      .set({ status: 'disabled' })
      .where(eq(owners.loginNameNormalized, 'okarinqaq'));

    const second = await migrateAccounts(testDatabase.db);
    expect(second.created).toEqual([]);
    expect(second.existing.sort()).toEqual(FIXED_ACCOUNTS.map((a) => a.loginName).sort());

    const after = await testDatabase.db.select().from(owners);
    expect(after).toHaveLength(5);
    expect(after.find((row) => row.loginNameNormalized === 'okarinqaq')?.status).toBe('disabled');
  });

  it('maps a single legacy owner onto sutrasky in place', async () => {
    const legacy = await createTestDatabase();
    try {
      const [oldOwner] = await legacy.db
        .insert(owners)
        .values({ displayName: 'MoYu Owner' })
        .returning();
      if (!oldOwner) {
        throw new Error('legacy owner seed failed');
      }
      const [credential] = await legacy.db
        .insert(passkeyCredentials)
        .values({
          ownerId: oldOwner.id,
          credentialId: `legacy-${randomUUID()}`,
          publicKey: Buffer.from('legacy-public-key').toString('base64url'),
          transports: ['internal'],
        })
        .returning();
      const [repository] = await legacy.db
        .insert(repositories)
        .values({
          ownerId: oldOwner.id,
          fullName: `bouyer-sutrasky/legacy-${randomUUID()}`,
          defaultBranch: 'main',
          status: 'active',
        })
        .returning();
      if (!credential || !repository) {
        throw new Error('legacy related seed failed');
      }
      const [conversation] = await legacy.db
        .insert(conversations)
        .values({
          ownerId: oldOwner.id,
          repositoryId: repository.id,
          baseBranch: 'main',
          title: 'Legacy conversation',
        })
        .returning();
      if (!conversation) {
        throw new Error('legacy conversation seed failed');
      }
      await legacy.db.insert(messages).values({
        conversationId: conversation.id,
        direction: 'inbound',
        body: 'Legacy history',
        source: 'web',
      });

      const result = await migrateAccounts(legacy.db);
      expect(result.mappedLegacyOwnerId).toBe(oldOwner.id);
      expect(result.created).toHaveLength(4);

      const mapped = await findAccountByLoginName(legacy.db, 'sutrasky');
      expect(mapped?.id).toBe(oldOwner.id);
      expect(mapped?.role).toBe('admin');
      expect(mapped?.displayName).toBe('sutrasky');

      const [keptCredential] = await legacy.db
        .select()
        .from(passkeyCredentials)
        .where(eq(passkeyCredentials.id, credential.id));
      const [keptRepository] = await legacy.db
        .select()
        .from(repositories)
        .where(eq(repositories.id, repository.id));
      const [keptConversation] = await legacy.db
        .select()
        .from(conversations)
        .where(eq(conversations.id, conversation.id));
      const keptMessages = await legacy.db
        .select()
        .from(messages)
        .where(eq(messages.conversationId, conversation.id));
      expect(keptCredential?.ownerId).toBe(oldOwner.id);
      expect(keptRepository?.ownerId).toBe(oldOwner.id);
      expect(keptConversation?.ownerId).toBe(oldOwner.id);
      expect(keptMessages.map((message) => message.body)).toEqual(['Legacy history']);

      const repeat = await migrateAccounts(legacy.db);
      expect(repeat.mappedLegacyOwnerId).toBeNull();
      expect(repeat.created).toEqual([]);
      expect(await legacy.db.select().from(owners)).toHaveLength(5);
    } finally {
      await legacy.drop();
    }
  }, 60_000);

  it('maps an explicitly selected administrator and preserves other owners', async () => {
    const selected = await createTestDatabase();
    try {
      const inserted = await selected.db
        .insert(owners)
        .values([{ displayName: 'Chosen Owner' }, { displayName: 'Preserved Owner' }])
        .returning();
      const chosen = inserted[0];
      const preserved = inserted[1];
      if (!chosen || !preserved) {
        throw new Error('legacy owner seed failed');
      }

      const first = await migrateAccounts(selected.db, { adminOwnerId: chosen.id });
      expect(first.mappedLegacyOwnerId).toBe(chosen.id);
      expect(first.created).toHaveLength(4);
      expect(first.unmappedLegacyOwnerIds).toEqual([preserved.id]);
      const mapped = await findAccountByLoginName(selected.db, 'sutrasky');
      expect(mapped?.id).toBe(chosen.id);
      const rows = await selected.db.select().from(owners);
      expect(rows).toHaveLength(6);
      const preservedRow = rows.find((row) => row.id === preserved.id);
      expect(preservedRow?.loginNameNormalized).toBeNull();
      expect(preservedRow?.status).toBe('disabled');

      const repeat = await migrateAccounts(selected.db, { adminOwnerId: chosen.id });
      expect(repeat.created).toEqual([]);
      expect(repeat.mappedLegacyOwnerId).toBeNull();
      expect(repeat.unmappedLegacyOwnerIds).toEqual([preserved.id]);
      const repeatedRows = await selected.db.select().from(owners);
      expect(repeatedRows).toHaveLength(6);
      expect(repeatedRows.find((row) => row.id === preserved.id)?.status).toBe('disabled');
    } finally {
      await selected.drop();
    }
  }, 60_000);

  it('refuses an explicit administrator id that is not an unmapped owner', async () => {
    const database = await createTestDatabase();
    try {
      await database.db.insert(owners).values({ displayName: 'Only Owner' });
      await expect(migrateAccounts(database.db, { adminOwnerId: randomUUID() })).rejects.toThrow(
        /is not an unmapped owner row/,
      );
      expect(await database.db.select().from(owners)).toHaveLength(1);
    } finally {
      await database.drop();
    }
  }, 60_000);

  it('stops without writing when several legacy owners are ambiguous', async () => {
    const ambiguous = await createTestDatabase();
    try {
      await ambiguous.db
        .insert(owners)
        .values([{ displayName: 'First Owner' }, { displayName: 'Second Owner' }]);

      await expect(migrateAccounts(ambiguous.db)).rejects.toBeInstanceOf(
        AmbiguousAccountMigrationError,
      );
      const rows = await ambiguous.db.select().from(owners);
      expect(rows).toHaveLength(2);
      expect(rows.every((row) => row.loginNameNormalized === null)).toBe(true);
    } finally {
      await ambiguous.drop();
    }
  }, 60_000);
});
