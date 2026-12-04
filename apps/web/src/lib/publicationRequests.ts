/**
 * The confirmed publish request, persisted before the first network call.
 *
 * A lost response must not become a second Issue: the browser keeps the same
 * `clientRequestId` and snapshot across a refresh, reopens the preview, and
 * reconciles the server row by that id before it can submit again. The record is
 * per owner/repository and per private discussion, like the task draft.
 */

import type { ModelSelection } from '@moyu/contracts';

const PREFIX = 'moyu:publication-request:v1';
const MANUAL_PREFIX = 'moyu:publication-manual:v1';

export type PersistedPublicationState = 'submitting' | 'publishing' | 'published' | 'failed';

export interface PersistedPublicationRequest {
  clientRequestId: string;
  title: string;
  body: string;
  baseBranch: string;
  model: ModelSelection | null;
  sourceConversationId: string | null;
  /** Known after the server answered; null while the response is unknown. */
  publicationId: string | null;
  state: PersistedPublicationState;
  createdAt: string;
  updatedAt: string;
}

export interface ManualPublicationDraft {
  title: string;
  body: string;
  updatedAt: string;
}

interface StorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
  key(index: number): string | null;
  readonly length: number;
}

const memory = new Map<string, PersistedPublicationRequest>();

function storage(): StorageLike | null {
  try {
    if (typeof window === 'undefined') return null;
    return window.localStorage ?? null;
  } catch {
    return null;
  }
}

function keyFor(
  ownerId: string,
  repositoryId: string,
  sourceConversationId: string | null,
): string {
  return `${PREFIX}:${ownerId}:${repositoryId}:${sourceConversationId ?? 'direct'}`;
}

function parse(raw: string | null): PersistedPublicationRequest | null {
  if (!raw) return null;
  try {
    const value = JSON.parse(raw) as Partial<PersistedPublicationRequest> | null;
    if (
      !value ||
      typeof value.clientRequestId !== 'string' ||
      typeof value.title !== 'string' ||
      typeof value.body !== 'string' ||
      typeof value.baseBranch !== 'string'
    ) {
      return null;
    }
    const state: PersistedPublicationState =
      value.state === 'published' || value.state === 'failed' || value.state === 'publishing'
        ? value.state
        : 'submitting';
    return {
      clientRequestId: value.clientRequestId,
      title: value.title,
      body: value.body,
      baseBranch: value.baseBranch,
      model: value.model ?? null,
      sourceConversationId:
        typeof value.sourceConversationId === 'string' ? value.sourceConversationId : null,
      publicationId: typeof value.publicationId === 'string' ? value.publicationId : null,
      state,
      createdAt: typeof value.createdAt === 'string' ? value.createdAt : new Date().toISOString(),
      updatedAt: typeof value.updatedAt === 'string' ? value.updatedAt : new Date().toISOString(),
    };
  } catch {
    return null;
  }
}

export function loadPublicationRequest(
  ownerId: string,
  repositoryId: string,
  sourceConversationId: string | null,
  override?: StorageLike | null,
): PersistedPublicationRequest | null {
  const key = keyFor(ownerId, repositoryId, sourceConversationId);
  const cached = memory.get(key);
  if (cached) return cached;
  const local = override ?? storage();
  if (!local) return null;
  try {
    const parsed = parse(local.getItem(key));
    if (parsed) memory.set(key, parsed);
    return parsed;
  } catch {
    return null;
  }
}

export function savePublicationRequest(
  ownerId: string,
  repositoryId: string,
  request: PersistedPublicationRequest,
  override?: StorageLike | null,
): PersistedPublicationRequest {
  const value: PersistedPublicationRequest = {
    ...request,
    updatedAt: new Date().toISOString(),
  };
  const key = keyFor(ownerId, repositoryId, request.sourceConversationId);
  memory.set(key, value);
  const local = override ?? storage();
  if (local) {
    try {
      local.setItem(key, JSON.stringify(value));
    } catch {
      // The in-memory copy still keeps this tab's request id stable.
    }
  }
  return value;
}

export function removePublicationRequest(
  ownerId: string,
  repositoryId: string,
  sourceConversationId: string | null,
): void {
  const key = keyFor(ownerId, repositoryId, sourceConversationId);
  memory.delete(key);
  const local = storage();
  if (!local) return;
  try {
    local.removeItem(key);
  } catch {
    // A blocked removal only keeps the last confirmed snapshot.
  }
}

function manualKeyFor(ownerId: string, repositoryId: string, sourceConversationId: string): string {
  return `${MANUAL_PREFIX}:${ownerId}:${repositoryId}:${sourceConversationId}`;
}

/** Manual edits made in a discussion's publish preview; they outrank the compiled draft. */
export function loadManualPublicationDraft(
  ownerId: string,
  repositoryId: string,
  sourceConversationId: string,
  override?: StorageLike | null,
): ManualPublicationDraft | null {
  const local = override ?? storage();
  if (!local) return null;
  try {
    const raw = local.getItem(manualKeyFor(ownerId, repositoryId, sourceConversationId));
    if (!raw) return null;
    const value = JSON.parse(raw) as Partial<ManualPublicationDraft> | null;
    if (!value || typeof value.title !== 'string' || typeof value.body !== 'string') return null;
    return {
      title: value.title,
      body: value.body,
      updatedAt: typeof value.updatedAt === 'string' ? value.updatedAt : new Date().toISOString(),
    };
  } catch {
    return null;
  }
}

export function saveManualPublicationDraft(
  ownerId: string,
  repositoryId: string,
  sourceConversationId: string,
  draft: { title: string; body: string },
  override?: StorageLike | null,
): void {
  const local = override ?? storage();
  if (!local) return;
  try {
    local.setItem(
      manualKeyFor(ownerId, repositoryId, sourceConversationId),
      JSON.stringify({ ...draft, updatedAt: new Date().toISOString() }),
    );
  } catch {
    // Without storage the current dialog still keeps the edit.
  }
}

export function clearManualPublicationDraft(
  ownerId: string,
  repositoryId: string,
  sourceConversationId: string,
): void {
  const local = storage();
  if (!local) return;
  try {
    local.removeItem(manualKeyFor(ownerId, repositoryId, sourceConversationId));
  } catch {
    // Nothing to clear.
  }
}

/** Sign-out clears only the leaving account's publish snapshots. */
export function clearOwnerPublicationRequests(
  ownerId: string,
  override?: StorageLike | null,
): void {
  const prefixes = [`${PREFIX}:${ownerId}:`, `${MANUAL_PREFIX}:${ownerId}:`];
  for (const key of [...memory.keys()]) {
    if (prefixes.some((prefix) => key.startsWith(prefix))) memory.delete(key);
  }
  const local = override ?? storage();
  if (!local) return;
  try {
    const keys: string[] = [];
    for (let index = 0; index < local.length; index += 1) {
      const key = local.key(index);
      if (key && prefixes.some((prefix) => key.startsWith(prefix))) keys.push(key);
    }
    for (const key of keys) local.removeItem(key);
  } catch {
    // In-memory copies are already cleared.
  }
}
