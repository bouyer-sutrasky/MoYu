import assert from 'node:assert/strict';
import test from 'node:test';

import {
  clearOwnerPublicationRequests,
  loadPublicationRequest,
  savePublicationRequest,
} from './publicationRequests.ts';

const OWNER = 'owner-a';
const REPOSITORY = '11111111-1111-4111-8111-111111111111';
const REQUEST_ID = 'cf6c8f22-7d97-4a9f-b468-8b0d7bfe65f5';

function memoryStorage(seed = new Map()) {
  return {
    values: seed,
    getItem(key) {
      return this.values.get(key) ?? null;
    },
    setItem(key, value) {
      this.values.set(key, value);
    },
    removeItem(key) {
      this.values.delete(key);
    },
    key(index) {
      return [...this.values.keys()][index] ?? null;
    },
    get length() {
      return this.values.size;
    },
  };
}

function record(overrides = {}) {
  return {
    clientRequestId: REQUEST_ID,
    title: '已确认标题',
    body: '已确认正文',
    baseBranch: 'main',
    model: null,
    sourceConversationId: null,
    publicationId: null,
    state: 'submitting',
    createdAt: '2026-12-04T14:00:00.000Z',
    updatedAt: '2026-12-04T14:00:00.000Z',
    ...overrides,
  };
}

test('a refreshed browser recovers the same request id and confirmed snapshot', () => {
  const storage = memoryStorage();
  savePublicationRequest(OWNER, REPOSITORY, record(), storage);

  // A fresh load (the component remount after refresh) reads the persisted id
  // instead of generating a new one.
  const reloaded = loadPublicationRequest(OWNER, REPOSITORY, null, storage);
  assert.equal(reloaded?.clientRequestId, REQUEST_ID);
  assert.equal(reloaded?.title, '已确认标题');
  assert.equal(reloaded?.body, '已确认正文');
  assert.equal(reloaded?.state, 'submitting');
});

test('a discussion and a direct publish keep separate snapshots', () => {
  const storage = memoryStorage();
  savePublicationRequest(OWNER, REPOSITORY, record(), storage);
  savePublicationRequest(
    OWNER,
    REPOSITORY,
    record({ clientRequestId: 'discussion-request', sourceConversationId: 'conversation-1' }),
    storage,
  );
  assert.equal(
    loadPublicationRequest(OWNER, REPOSITORY, null, storage)?.clientRequestId,
    REQUEST_ID,
  );
  assert.equal(
    loadPublicationRequest(OWNER, REPOSITORY, 'conversation-1', storage)?.clientRequestId,
    'discussion-request',
  );
});

test('sign-out clears only the leaving owner publication snapshots', () => {
  const storage = memoryStorage();
  savePublicationRequest(OWNER, REPOSITORY, record(), storage);
  savePublicationRequest('owner-b', REPOSITORY, record({ clientRequestId: 'other' }), storage);
  clearOwnerPublicationRequests(OWNER, storage);
  assert.equal(loadPublicationRequest(OWNER, REPOSITORY, null, storage), null);
  assert.equal(
    loadPublicationRequest('owner-b', REPOSITORY, null, storage)?.clientRequestId,
    'other',
  );
});
