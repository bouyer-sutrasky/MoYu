import type { ActivityCategory, WorkspaceEvent } from '@moyu/contracts';

import {
  ACTIVITY_CATEGORY_LABELS,
  categoryForEvent,
  summaryForEvent,
  type NotificationSettings,
} from './activity.ts';

export type NotificationPermissionState = 'unsupported' | 'default' | 'granted' | 'denied';

/** Which browser API actually displayed the notification. */
export type NotificationDeliveryPath = 'window' | 'service-worker';

export interface NotificationTarget {
  ownerId: string;
  conversationId: string;
  repositoryId: string;
}

export interface DeliveryResult {
  delivered: boolean;
  reason:
    | 'delivered'
    | 'no-category'
    | 'disabled'
    | 'background-only'
    | 'no-permission'
    | 'duplicate'
    | 'unsupported'
    | 'stale-owner'
    | 'error';
}

const DEDUPE_KEY_PREFIX = 'moyu.notify.dedupe.v2';
const DEDUPE_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const DEDUPE_CAP = 1000;
const LOCK_NAME_PREFIX = 'moyu.notify.dedupe.lock.v2';

/**
 * Dedupe state is scoped to the MoYu account, not to the browser. Switching
 * accounts in the same browser must not reuse the previous account's claims:
 * event ids are only unique within one owner's feed, and a stale claim could
 * otherwise suppress a real notification for the next account.
 */
const dedupeKey = (ownerId: string) => `${DEDUPE_KEY_PREFIX}:${ownerId}`;
const lockName = (ownerId: string) => `${LOCK_NAME_PREFIX}:${ownerId}`;
const NOTIFICATION_SW_URL = '/sw.js';
const NOTIFICATION_SW_TIMEOUT_MS = 10_000;
const DEBUG_CAP = 100;

/**
 * Per-account delivery generation and live window notifications. Signing out
 * or switching accounts increments the account's generation, closes its visible
 * notifications and makes every in-flight delivery capture fail closed. The
 * browser is shared, so a notification from the previous account must never
 * remain clickable after the next account signs in.
 */
const ownerGeneration = new Map<string, number>();
const stoppedOwners = new Set<string>();
const liveNotifications = new Map<string, Set<Notification>>();

function currentGeneration(ownerId: string): number {
  return ownerGeneration.get(ownerId) ?? 0;
}

function isCurrentGeneration(ownerId: string, generation: number): boolean {
  return currentGeneration(ownerId) === generation;
}

function rememberNotification(ownerId: string, notification: Notification): void {
  const set = liveNotifications.get(ownerId) ?? new Set<Notification>();
  set.add(notification);
  liveNotifications.set(ownerId, set);
}

function forgetNotification(ownerId: string, notification: Notification): void {
  const set = liveNotifications.get(ownerId);
  if (!set) return;
  set.delete(notification);
  if (set.size === 0) liveNotifications.delete(ownerId);
}

function notificationTag(ownerId: string, eventId: string): string {
  return `moyu:${ownerId}:${eventId}`;
}

/**
 * Closes every notification this account caused in this browser and stops any
 * delivery that is already awaiting the notification API. Called on logout and
 * on an account/session change before the next account can render.
 */
/** Marks the current owner active again after a new sign-in. */
export function activateOwnerNotifications(ownerId: string): void {
  stoppedOwners.delete(ownerId);
}

export function stopOwnerNotifications(ownerId: string): void {
  stoppedOwners.add(ownerId);
  const next = currentGeneration(ownerId) + 1;
  ownerGeneration.set(ownerId, next);

  const visible = liveNotifications.get(ownerId);
  liveNotifications.delete(ownerId);
  for (const notification of visible ?? []) {
    try {
      notification.close();
    } catch {
      // Closing an already-dismissed notification is not an error.
    }
  }

  if (typeof navigator === 'undefined' || !('serviceWorker' in navigator)) return;
  const closePersistent = async () => {
    try {
      const registrations = await navigator.serviceWorker.getRegistrations();
      for (const registration of registrations) {
        const shown = await registration.getNotifications();
        for (const notification of shown) {
          const data = notification.data as { ownerId?: unknown } | undefined;
          const tag = notification.tag;
          // Before owner-scoped tags the worker used `moyu:<eventId>`. Those
          // notifications cannot be attributed, so any logout removes them.
          const legacyMoyuTag = tag.startsWith('moyu:') && tag.split(':').length === 2;
          if (data?.ownerId === ownerId || tag.startsWith(`moyu:${ownerId}:`) || legacyMoyuTag) {
            notification.close();
          }
        }
      }
    } catch {
      // A browser without getNotifications still had the live set closed above.
    }
  };
  void closePersistent();
}

interface NotificationDebug {
  attempts?: Array<{
    id: string;
    category: ActivityCategory;
    result: DeliveryResult['reason'];
    via?: NotificationDeliveryPath;
  }>;
  delivered?: Array<{
    id: string;
    tag: string;
    via: NotificationDeliveryPath;
  }>;
}

/**
 * Delivery diagnostics live in memory only. They are bounded so a long-lived
 * page cannot accumulate one entry per event, and they never include tokens or
 * anything other than the notification text the owner could already see.
 */
function debug(): NotificationDebug {
  const scope = globalThis as { __moyuNotifyDebug?: NotificationDebug };
  scope.__moyuNotifyDebug ??= { attempts: [], delivered: [] };
  return scope.__moyuNotifyDebug;
}

function pushBounded<T>(list: T[] | undefined, value: T): void {
  if (!Array.isArray(list)) return;
  list.push(value);
  if (list.length > DEBUG_CAP) list.splice(0, list.length - DEBUG_CAP);
}

let notificationWorker: Promise<ServiceWorkerRegistration | null> | null = null;

/**
 * Registers the notification worker and waits for it to activate. Mobile
 * Chrome rejects the page-level constructor, so the worker must already be
 * active before the first event reaches `showNotification`. A failed
 * registration is not cached: a later event retries after a transient failure.
 */
export function ensureNotificationServiceWorker(): Promise<ServiceWorkerRegistration | null> {
  if (notificationWorker) return notificationWorker;
  if (typeof navigator === 'undefined' || !('serviceWorker' in navigator)) {
    return Promise.resolve(null);
  }
  notificationWorker = (async () => {
    try {
      await navigator.serviceWorker.register(NOTIFICATION_SW_URL, { scope: '/' });
      let timer: ReturnType<typeof setTimeout> | undefined;
      const timeout = new Promise<null>((resolve) => {
        timer = setTimeout(() => resolve(null), NOTIFICATION_SW_TIMEOUT_MS);
      });
      let registration: ServiceWorkerRegistration | null = null;
      try {
        registration = await Promise.race([navigator.serviceWorker.ready, timeout]);
      } finally {
        if (timer) clearTimeout(timer);
      }
      // An activation timeout is retried by a later event rather than pinning
      // this page to the failure for its whole lifetime.
      if (!registration) notificationWorker = null;
      return registration;
    } catch {
      notificationWorker = null;
      return null;
    }
  })();
  return notificationWorker;
}

export function notificationPermission(): NotificationPermissionState {
  if (typeof Notification === 'undefined') return 'unsupported';
  return Notification.permission;
}

/**
 * Requests permission only from an explicit owner action. Once the browser has
 * answered, asking again has no effect, so denied/default states are handled by
 * the settings text instead of repeated prompts.
 */
export async function requestNotificationPermission(): Promise<NotificationPermissionState> {
  if (typeof Notification === 'undefined') return 'unsupported';
  if (Notification.permission !== 'default') return Notification.permission;
  try {
    return await Notification.requestPermission();
  } catch {
    return notificationPermission();
  }
}

function readDedupe(ownerId: string): Record<string, number> {
  try {
    const raw = window.localStorage.getItem(dedupeKey(ownerId));
    if (!raw) return {};
    const parsed = JSON.parse(raw) as unknown;
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return {};
    return parsed as Record<string, number>;
  } catch {
    return {};
  }
}

function writeDedupe(ownerId: string, values: Record<string, number>): void {
  try {
    window.localStorage.setItem(dedupeKey(ownerId), JSON.stringify(values));
  } catch {
    // In-memory delivery still works for this page; only cross-refresh dedupe
    // is lost when the browser refuses storage.
  }
}

function pruneDedupe(values: Record<string, number>): Record<string, number> {
  const cutoff = Date.now() - DEDUPE_TTL_MS;
  const kept = Object.entries(values)
    .filter(([, at]) => Number.isFinite(at) && at >= cutoff)
    .sort((left, right) => left[1] - right[1])
    .slice(-DEDUPE_CAP);
  return Object.fromEntries(kept);
}

/**
 * Claims one event id exactly once across tabs and refreshes. A Web Lock
 * serialises the read-check-write across tabs; the stored timestamp keeps the
 * claim across reloads. The event id (the persisted SSE id) is the dedupe key.
 */
async function claimEvent(ownerId: string, eventId: string): Promise<boolean> {
  const claim = (): boolean => {
    const values = pruneDedupe(readDedupe(ownerId));
    if (typeof values[eventId] === 'number') {
      return false;
    }
    values[eventId] = Date.now();
    writeDedupe(ownerId, pruneDedupe(values));
    return true;
  };
  const locks = typeof navigator !== 'undefined' ? navigator.locks : undefined;
  if (locks && typeof locks.request === 'function') {
    try {
      return await locks.request(lockName(ownerId), claim);
    } catch {
      return claim();
    }
  }
  return claim();
}

/**
 * Releases a claim whose display failed in both paths. Without this, a single
 * transient failure would suppress the same durable event for seven days, even
 * after a reconnect or reload.
 */
async function releaseEvent(ownerId: string, eventId: string): Promise<void> {
  const release = (): void => {
    const values = readDedupe(ownerId);
    if (typeof values[eventId] !== 'number') return;
    delete values[eventId];
    writeDedupe(ownerId, values);
  };
  const locks = typeof navigator !== 'undefined' ? navigator.locks : undefined;
  if (locks && typeof locks.request === 'function') {
    try {
      await locks.request(lockName(ownerId), release);
      return;
    } catch {
      release();
      return;
    }
  }
  release();
}

function permitted(settings: NotificationSettings): boolean {
  return (
    settings.mode !== 'off' &&
    typeof Notification !== 'undefined' &&
    Notification.permission === 'granted'
  );
}

function titleFor(
  event: WorkspaceEvent,
  category: ActivityCategory,
  repositories: Array<{ id: string; fullName: string }>,
): string {
  const repository = repositories.find((item) => item.id === event.repositoryId);
  return `${repository?.fullName ?? 'MoYu'} · ${ACTIVITY_CATEGORY_LABELS[category]}`;
}

/**
 * Delivers one real-time event as a browser notification. The event must come
 * from the SSE handler; this function performs no polling and never fetches the
 * event list. The in-app unread badge is updated by the caller regardless of the
 * permission or dedupe outcome.
 */
export async function deliverWebNotification(input: {
  /** Owner whose feed produced the event; dedupe state is namespaced by it. */
  ownerId: string;
  event: WorkspaceEvent;
  settings: NotificationSettings;
  repositories: Array<{ id: string; fullName: string }>;
  onOpen: (target: NotificationTarget) => void;
}): Promise<DeliveryResult> {
  // Fix the account generation before the first await. Waiting for the dedupe
  // lock must not let a logout in between turn this delivery into a new-account
  // notification.
  const generation = currentGeneration(input.ownerId);
  if (stoppedOwners.has(input.ownerId)) {
    return { delivered: false, reason: 'stale-owner' };
  }

  const category = categoryForEvent(input.event);
  const record = (
    result: DeliveryResult['reason'],
    via?: NotificationDeliveryPath,
  ): DeliveryResult => {
    pushBounded(debug().attempts, {
      id: input.event.id,
      category: category ?? 'needs_reply',
      result,
      ...(via ? { via } : {}),
    });
    return { delivered: result === 'delivered', reason: result };
  };

  if (!category) return record('no-category');
  if (input.settings.mode === 'off' || !input.settings.categories[category]) {
    return record('disabled');
  }
  if (typeof Notification === 'undefined') return record('unsupported');
  if (input.settings.mode === 'background' && document.visibilityState === 'visible') {
    return record('background-only');
  }
  if (!permitted(input.settings)) return record('no-permission');
  if (!(await claimEvent(input.ownerId, input.event.id))) return record('duplicate');
  if (!isCurrentGeneration(input.ownerId, generation) || stoppedOwners.has(input.ownerId)) {
    return record('stale-owner');
  }

  const title = titleFor(input.event, category, input.repositories);
  if (!isCurrentGeneration(input.ownerId, generation) || stoppedOwners.has(input.ownerId)) {
    return record('stale-owner');
  }
  const body = summaryForEvent(input.event) || '任务状态已更新';
  const tag = notificationTag(input.ownerId, input.event.id);
  const data = {
    ownerId: input.ownerId,
    conversationId: input.event.conversationId,
    repositoryId: input.event.repositoryId,
    eventId: input.event.id,
  };

  // Desktop browsers construct a page-level notification and route the click
  // without leaving the document.
  try {
    if (!isCurrentGeneration(input.ownerId, generation)) return record('stale-owner');
    const notification = new Notification(title, { body, tag, data });
    rememberNotification(input.ownerId, notification);
    notification.onclick = () => {
      if (!isCurrentGeneration(input.ownerId, generation)) {
        notification.close();
        return;
      }
      window.focus();
      if (input.event.conversationId && input.event.repositoryId) {
        input.onOpen({
          ownerId: input.ownerId,
          conversationId: input.event.conversationId,
          repositoryId: input.event.repositoryId,
        });
      }
      notification.close();
    };
    notification.onclose = () => forgetNotification(input.ownerId, notification);
    pushBounded(debug().delivered, { id: input.event.id, tag, via: 'window' });
    return record('delivered', 'window');
  } catch {
    // Nearly every mobile browser throws from this constructor; fall through to
    // the persistent notification path instead of reporting a silent failure.
  }

  const registration = await ensureNotificationServiceWorker();
  if (registration) {
    try {
      if (!isCurrentGeneration(input.ownerId, generation)) return record('stale-owner');
      await registration.showNotification(title, { body, tag, data });
      // The worker may show the notification after a logout completed. Close
      // the late notification instead of leaving it clickable for the next
      // account on this device.
      if (!isCurrentGeneration(input.ownerId, generation) || stoppedOwners.has(input.ownerId)) {
        try {
          const shown = await registration.getNotifications({ tag });
          for (const notification of shown) notification.close();
        } catch {
          // getNotifications is optional; the generation guard still stops the
          // click from routing to the old account.
        }
        return record('stale-owner');
      }
      pushBounded(debug().delivered, {
        id: input.event.id,
        tag,
        via: 'service-worker',
      });
      return record('delivered', 'service-worker');
    } catch {
      // The worker can be evicted or reject a malformed payload; release the
      // claim so a replayed durable event can try again.
    }
  }

  await releaseEvent(input.ownerId, input.event.id);
  return record('error');
}
