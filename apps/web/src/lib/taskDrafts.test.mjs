import assert from 'node:assert/strict';
import test from 'node:test';

import { loadTaskDraft, saveTaskDraft } from './taskDrafts.ts';

const OWNER = 'owner-a';
const REPOSITORY = '11111111-1111-4111-8111-111111111111';

function memoryStorage() {
  const values = new Map();
  return {
    getItem(key) {
      return values.get(key) ?? null;
    },
    setItem(key, value) {
      values.set(key, value);
    },
    removeItem(key) {
      values.delete(key);
    },
    key(index) {
      return [...values.keys()][index] ?? null;
    },
    get length() {
      return values.size;
    },
  };
}

test('the two entry points share one manual task draft', () => {
  const storage = memoryStorage();
  saveTaskDraft(
    OWNER,
    REPOSITORY,
    { title: '手工标题', body: '手工正文', entry: 'publish' },
    storage,
  );
  const afterEntrySwitch = loadTaskDraft(OWNER, REPOSITORY, storage);
  assert.equal(afterEntrySwitch?.title, '手工标题');
  assert.equal(afterEntrySwitch?.body, '手工正文');

  saveTaskDraft(
    OWNER,
    REPOSITORY,
    { title: '手工标题', body: '手工正文（改）', entry: 'discuss' },
    storage,
  );
  const reopened = loadTaskDraft(OWNER, REPOSITORY, storage);
  assert.equal(reopened?.body, '手工正文（改）');
  assert.equal(reopened?.entry, 'discuss');
});
