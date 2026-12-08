import assert from 'node:assert/strict';
import test from 'node:test';

import {
  loadLastOpenedRepositoryId,
  loadLastTaskRepositoryId,
  saveLastOpenedRepositoryId,
  saveLastTaskRepositoryId,
} from './repositoryPreference.ts';

function memoryStorage() {
  const values = new Map();
  return {
    getItem(key) {
      return values.get(key) ?? null;
    },
    setItem(key, value) {
      values.set(key, value);
    },
  };
}

const OWNER = 'owner-a';
const REPOSITORY = '11111111-1111-4111-8111-111111111111';

test('last task repository is namespaced by owner', () => {
  const storage = memoryStorage();
  saveLastTaskRepositoryId(OWNER, REPOSITORY, storage);
  assert.equal(loadLastTaskRepositoryId(OWNER, storage), REPOSITORY);
  assert.equal(loadLastTaskRepositoryId('owner-b', storage), null);
});

test('an empty or unavailable preference falls back without throwing', () => {
  const storage = memoryStorage();
  assert.equal(loadLastTaskRepositoryId(OWNER, storage), null);
  assert.doesNotThrow(() => saveLastTaskRepositoryId(OWNER, REPOSITORY, null));
  assert.equal(loadLastTaskRepositoryId(OWNER, null), null);
  assert.equal(loadLastTaskRepositoryId('', storage), null);
});

test('storage failures do not break task navigation', () => {
  const storage = {
    getItem() {
      throw new Error('blocked');
    },
    setItem() {
      throw new Error('blocked');
    },
  };
  assert.doesNotThrow(() => saveLastTaskRepositoryId(OWNER, REPOSITORY, storage));
  assert.equal(loadLastTaskRepositoryId(OWNER, storage), null);
});

test('last opened repository is independent from the last task repository', () => {
  const storage = memoryStorage();
  saveLastTaskRepositoryId(OWNER, REPOSITORY, storage);
  saveLastOpenedRepositoryId(OWNER, '22222222-2222-4222-8222-222222222222', storage);
  assert.equal(loadLastOpenedRepositoryId(OWNER, storage), '22222222-2222-4222-8222-222222222222');
  assert.equal(loadLastTaskRepositoryId(OWNER, storage), REPOSITORY);
  assert.equal(loadLastOpenedRepositoryId('owner-b', storage), null);
});

test('an unavailable last opened repository preference falls back without throwing', () => {
  assert.equal(loadLastOpenedRepositoryId(OWNER, null), null);
  assert.doesNotThrow(() => saveLastOpenedRepositoryId(OWNER, REPOSITORY, null));
  assert.doesNotThrow(() => saveLastOpenedRepositoryId('', REPOSITORY, memoryStorage()));
});
