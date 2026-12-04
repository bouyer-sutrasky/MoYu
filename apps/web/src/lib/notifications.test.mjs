import assert from 'node:assert/strict';
import test from 'node:test';

import {
  activateOwnerNotifications,
  deliverWebNotification,
  ensureNotificationServiceWorker,
  notificationPermission,
  stopOwnerNotifications,
} from './notifications.ts';

const REPOSITORY = '11111111-1111-4111-8111-111111111111';
const CONVERSATION = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const OWNER = 'owner-alpha';
const dedupeKey = (ownerId) => `moyu.notify.dedupe.v2:${ownerId}`;

const repositories = [{ id: REPOSITORY, fullName: 'Bouyer12/alpha-fixture' }];
import { loadNotificationSettings, saveNotificationSettings } from './activity.ts';

test('activity dot is opt-in for each owner and keeps system preferences', () => {
  const storage = new Map();
  globalThis.window = {
    localStorage: {
      getItem: (key) => storage.get(key) ?? null,
      setItem: (key, value) => storage.set(key, value),
    },
  };
  try {
    const oldKey = 'moyu.notify.settings.v1:old-owner';
    const readKey = 'moyu.activity.read.v1:old-owner';
    storage.set(oldKey, JSON.stringify({ mode: 'off', categories: { review: false } }));
    storage.set(readKey, JSON.stringify(['read-event']));
    const before = loadNotificationSettings('old-owner');
    assert.equal(before.showActivityBadge, false);
    assert.equal(loadNotificationSettings('new-owner').showActivityBadge, false);
    saveNotificationSettings('old-owner', { ...before, showActivityBadge: true });
    assert.deepEqual(loadNotificationSettings('old-owner'), { ...before, showActivityBadge: true });
    assert.equal(loadNotificationSettings('new-owner').showActivityBadge, false);
    assert.deepEqual(JSON.parse(storage.get(readKey)), ['read-event']);
  } finally {
    delete globalThis.window;
  }
});

const settings = {
  mode: 'always',
  showActivityBadge: false,
  categories: { needs_reply: true, review: true, completed: true, failed: true },
};

function memoryStorage() {
  const values = new Map();
  return {
    get length() {
      return values.size;
    },
    clear() {
      values.clear();
    },
    getItem(key) {
      return values.has(key) ? values.get(key) : null;
    },
    key(index) {
      return [...values.keys()][index] ?? null;
    },
    removeItem(key) {
      values.delete(key);
    },
    setItem(key, value) {
      values.set(key, String(value));
    },
  };
}

let localStorage = memoryStorage();

function installWindow() {
  globalThis.window = {
    localStorage,
    focus() {},
  };
  globalThis.document = { visibilityState: 'hidden' };
}

function installNavigator(value) {
  Object.defineProperty(globalThis, 'navigator', { configurable: true, value });
}

function installNotification(value) {
  Object.defineProperty(globalThis, 'Notification', { configurable: true, value });
}

function event(id, overrides = {}) {
  return {
    id,
    seq: '1',
    repositoryId: REPOSITORY,
    conversationId: CONVERSATION,
    occurredAt: new Date().toISOString(),
    type: 'task.state_changed',
    data: { task: { id: 'task-1', state: 'completed' } },
    ...overrides,
  };
}

function debug() {
  return globalThis.__moyuNotifyDebug;
}

function reset() {
  localStorage = memoryStorage();
  globalThis.__moyuNotifyDebug = { attempts: [], delivered: [] };
  installWindow();
  installNavigator({ locks: undefined });
  activateOwnerNotifications(OWNER);
}

function deferred() {
  let resolve;
  const promise = new Promise((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

test('an unsupported browser reports unsupported before any delivery attempt', async () => {
  reset();
  installNotification(undefined);
  assert.equal(notificationPermission(), 'unsupported');
  const result = await deliverWebNotification({
    ownerId: OWNER,
    event: event('e-unsupported'),
    settings,
    repositories,
    onOpen() {},
  });
  assert.deepEqual(result, { delivered: false, reason: 'unsupported' });
});

test('non-alerting events, disabled settings, background-only and denied permission stop early', async () => {
  reset();
  class Granted {
    static permission = 'granted';
    constructor() {
      throw new Error('must not construct');
    }
  }
  installNotification(Granted);

  const noCategory = await deliverWebNotification({
    ownerId: OWNER,
    event: event('e-progress', { type: 'task.progress', data: { text: 'working', at: '' } }),
    settings,
    repositories,
    onOpen() {},
  });
  assert.equal(noCategory.reason, 'no-category');

  const disabled = await deliverWebNotification({
    ownerId: OWNER,
    event: event('e-disabled'),
    settings: { ...settings, mode: 'off' },
    repositories,
    onOpen() {},
  });
  assert.equal(disabled.reason, 'disabled');

  globalThis.document.visibilityState = 'visible';
  const backgroundOnly = await deliverWebNotification({
    ownerId: OWNER,
    event: event('e-visible'),
    settings: { ...settings, mode: 'background' },
    repositories,
    onOpen() {},
  });
  assert.equal(backgroundOnly.reason, 'background-only');

  class Denied {
    static permission = 'denied';
    constructor() {
      throw new Error('must not construct');
    }
  }
  installNotification(Denied);
  const denied = await deliverWebNotification({
    ownerId: OWNER,
    event: event('e-denied'),
    settings,
    repositories,
    onOpen() {},
  });
  assert.equal(denied.reason, 'no-permission');
  assert.equal(debug().delivered.length, 0);
});

test('a page-level notification routes its click and claims the event once', async () => {
  reset();
  const created = [];
  const opened = [];
  class FakeNotification {
    static permission = 'granted';
    constructor(title, options) {
      this.title = title;
      this.options = options;
      created.push(this);
    }
    close() {
      this.closed = true;
    }
  }
  installNotification(FakeNotification);

  const first = await deliverWebNotification({
    ownerId: OWNER,
    event: event('e-window'),
    settings,
    repositories,
    onOpen: (target) => opened.push(target),
  });
  assert.deepEqual(first, { delivered: true, reason: 'delivered' });
  assert.equal(created.length, 1);
  assert.equal(created[0].title, 'Bouyer12/alpha-fixture · 已完成');
  assert.equal(created[0].options.body, '任务已完成');
  assert.deepEqual(created[0].options.data, {
    ownerId: OWNER,
    conversationId: CONVERSATION,
    repositoryId: REPOSITORY,
    eventId: 'e-window',
  });
  assert.equal(debug().delivered[0].via, 'window');
  assert.equal('body' in debug().delivered[0], false);
  assert.equal('title' in debug().delivered[0], false);

  created[0].onclick();
  assert.deepEqual(opened, [
    { ownerId: OWNER, conversationId: CONVERSATION, repositoryId: REPOSITORY },
  ]);
  assert.equal(created[0].closed, true);

  const duplicate = await deliverWebNotification({
    ownerId: OWNER,
    event: event('e-window'),
    settings,
    repositories,
    onOpen() {},
  });
  assert.deepEqual(duplicate, { delivered: false, reason: 'duplicate' });
  assert.equal(created.length, 1);
});

test('dedupe claims are scoped per account in the same browser', async () => {
  reset();
  class Granted {
    static permission = 'granted';
    constructor() {}
    close() {}
  }
  installNotification(Granted);

  const first = await deliverWebNotification({
    ownerId: 'owner-alpha',
    event: event('shared-event-id'),
    settings,
    repositories,
    onOpen() {},
  });
  assert.deepEqual(first, { delivered: true, reason: 'delivered' });

  // The same durable id belongs to a different account's feed. The previous
  // account's claim must not suppress it after 换号 in one browser.
  const other = await deliverWebNotification({
    ownerId: 'owner-beta',
    event: event('shared-event-id'),
    settings,
    repositories,
    onOpen() {},
  });
  assert.deepEqual(other, { delivered: true, reason: 'delivered' });
  assert.equal(
    typeof JSON.parse(localStorage.getItem(dedupeKey('owner-alpha')))['shared-event-id'],
    'number',
  );
  assert.equal(
    typeof JSON.parse(localStorage.getItem(dedupeKey('owner-beta')))['shared-event-id'],
    'number',
  );

  const duplicate = await deliverWebNotification({
    ownerId: 'owner-alpha',
    event: event('shared-event-id'),
    settings,
    repositories,
    onOpen() {},
  });
  assert.deepEqual(duplicate, { delivered: false, reason: 'duplicate' });
});

test('a mobile constructor failure falls back to the Service Worker and retries a rejected display', async () => {
  reset();
  const shown = [];
  let registrations = 0;
  let failNext = true;
  const registration = {
    scope: 'https://moyu.example/',
    active: {},
    async showNotification(title, options) {
      if (failNext) {
        failNext = false;
        throw new Error('worker unavailable');
      }
      shown.push({ title, options });
    },
  };
  installNavigator({
    locks: undefined,
    serviceWorker: {
      async register(url, options) {
        registrations += 1;
        assert.equal(url, '/sw.js');
        assert.deepEqual(options, { scope: '/' });
        return registration;
      },
      ready: Promise.resolve(registration),
    },
  });
  class RejectedConstructor {
    static permission = 'granted';
    constructor() {
      throw new TypeError('Illegal constructor');
    }
  }
  installNotification(RejectedConstructor);

  const failed = await deliverWebNotification({
    ownerId: OWNER,
    event: event('e-worker'),
    settings,
    repositories,
    onOpen() {},
  });
  assert.deepEqual(failed, { delivered: false, reason: 'error' });
  assert.equal(debug().attempts.at(-1).result, 'error');
  // The rejected display must not suppress the durable event for seven days.
  assert.equal(JSON.parse(localStorage.getItem(dedupeKey(OWNER)))['e-worker'], undefined);

  const retried = await deliverWebNotification({
    ownerId: OWNER,
    event: event('e-worker'),
    settings,
    repositories,
    onOpen() {},
  });
  assert.deepEqual(retried, { delivered: true, reason: 'delivered' });
  assert.equal(shown.length, 1);
  assert.equal(shown[0].title, 'Bouyer12/alpha-fixture · 已完成');
  assert.deepEqual(shown[0].options.data, {
    ownerId: OWNER,
    conversationId: CONVERSATION,
    repositoryId: REPOSITORY,
    eventId: 'e-worker',
  });
  assert.equal(debug().delivered[0].via, 'service-worker');
  assert.equal(debug().attempts.at(-1).via, 'service-worker');

  assert.equal(await ensureNotificationServiceWorker(), registration);
  assert.equal(await ensureNotificationServiceWorker(), registration);
  assert.equal(registrations, 1);
});

test('stopping an owner closes its visible notifications before the next account', async () => {
  reset();
  const created = [];
  class Visible {
    static permission = 'granted';
    constructor(title, options) {
      this.title = title;
      this.options = options;
      this.closed = false;
      created.push(this);
    }
    close() {
      this.closed = true;
    }
  }
  installNotification(Visible);

  const delivered = await deliverWebNotification({
    ownerId: OWNER,
    event: event('e-owner-stop'),
    settings,
    repositories,
    onOpen() {},
  });
  assert.deepEqual(delivered, { delivered: true, reason: 'delivered' });
  assert.equal(created.length, 1);
  assert.equal(created[0].options.tag.startsWith(`moyu:${OWNER}:`), true);

  stopOwnerNotifications(OWNER);
  assert.equal(created[0].closed, true);
  activateOwnerNotifications(OWNER);

  // A later event for the same account is a new generation and is delivered
  // normally; only the previous account's notifications were abandoned.
  const after = await deliverWebNotification({
    ownerId: OWNER,
    event: event('e-owner-after-switch'),
    settings,
    repositories,
    onOpen() {},
  });
  assert.deepEqual(after, { delivered: true, reason: 'delivered' });
  assert.equal(created.length, 2);
});

test('stopping an owner also removes pre-owner-tag MoYu notifications', async () => {
  reset();
  const legacy = {
    tag: 'moyu:old-event-id',
    close() {
      this.closed = true;
    },
    closed: false,
  };
  const other = {
    tag: 'moyu:other-owner:event-id',
    data: { ownerId: 'other-owner' },
    close() {
      this.closed = true;
    },
    closed: false,
  };
  const own = {
    tag: `moyu:${OWNER}:event-id`,
    data: { ownerId: OWNER },
    close() {
      this.closed = true;
    },
    closed: false,
  };
  const registration = {
    scope: 'https://moyu.example/',
    async getNotifications() {
      return [legacy, other, own];
    },
  };
  installNavigator({
    locks: undefined,
    serviceWorker: {
      async getRegistrations() {
        return [registration];
      },
    },
  });
  stopOwnerNotifications(OWNER);
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(legacy.closed, true);
  assert.equal(own.closed, true);
  assert.equal(other.closed, false);
});

test('a logout while waiting for the dedupe lock makes the delivery fail closed', async () => {
  reset();
  const lockGate = deferred();
  const created = [];
  class Visible {
    static permission = 'granted';
    constructor(title, options) {
      this.title = title;
      this.options = options;
      created.push(this);
    }
    close() {}
  }
  installNotification(Visible);
  installNavigator({
    locks: {
      async request(_name, callback) {
        await lockGate.promise;
        return callback();
      },
    },
  });

  const delivery = deliverWebNotification({
    ownerId: OWNER,
    event: event('e-lock-wait'),
    settings,
    repositories,
    onOpen() {},
  });
  // The lock is still held; logout completes before the claim can run.
  stopOwnerNotifications(OWNER);
  lockGate.resolve();
  const result = await delivery;
  assert.deepEqual(result, { delivered: false, reason: 'stale-owner' });
  assert.equal(created.length, 0);
});

test('a logout while the Service Worker is displaying closes the late notification', async () => {
  reset();
  const isolated = await import(`./notifications.ts?sw-display=${Date.now()}`);
  const displayGate = deferred();
  const shown = [];
  const lateNotification = {
    close() {
      this.closed = true;
    },
    closed: false,
  };
  const registration = {
    scope: 'https://moyu.example/',
    active: {},
    async showNotification(title, options) {
      await displayGate.promise;
      shown.push({ title, options });
    },
    async getNotifications() {
      return [lateNotification];
    },
  };
  installNavigator({
    locks: undefined,
    serviceWorker: {
      async register() {
        return registration;
      },
      ready: Promise.resolve(registration),
      async getRegistrations() {
        return [registration];
      },
    },
  });
  class RejectedConstructor {
    static permission = 'granted';
    constructor() {
      throw new TypeError('Illegal constructor');
    }
  }
  installNotification(RejectedConstructor);

  const delivery = isolated.deliverWebNotification({
    ownerId: OWNER,
    event: event('e-display-wait'),
    settings,
    repositories,
    onOpen() {},
  });
  await new Promise((resolve) => setTimeout(resolve, 10));
  isolated.stopOwnerNotifications(OWNER);
  displayGate.resolve();
  const result = await delivery;
  assert.deepEqual(result, { delivered: false, reason: 'stale-owner' });
  assert.equal(shown.length, 1);
  assert.equal(lateNotification.closed, true);
  assert.equal(debug().attempts.at(-1).result, 'stale-owner');
});
