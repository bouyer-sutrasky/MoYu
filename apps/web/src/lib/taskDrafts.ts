/**
 * The private task draft shared by the two Work entry points.
 *
 * One draft belongs to exactly one owner and repository. "提 Issue 并开始" and
 * "先讨论" read and write the same record, so switching entry points never
 * loses the title/body a person typed. Returning to a discussion task and
 * reopening the publish preview therefore restores the manual edits.
 *
 * The draft is local browser state (partitioned by owner id, exactly like the
 * composer draft); the confirmed snapshot is stored server-side only after the
 * explicit publish request. Nothing here is public team data.
 */

const PREFIX = 'moyu:task-draft:v1';

export type TaskDraftEntry = 'publish' | 'discuss' | 'execute';

export interface TaskDraft {
  title: string;
  body: string;
  /** Last entry point the owner used; the panel reopens there. */
  entry: TaskDraftEntry;
  updatedAt: string;
}

interface StorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
  key(index: number): string | null;
  readonly length: number;
}

const memory = new Map<string, TaskDraft>();

function storage(): StorageLike | null {
  try {
    if (typeof window === 'undefined') return null;
    return window.localStorage ?? null;
  } catch {
    return null;
  }
}

function keyFor(ownerId: string, repositoryId: string): string {
  return `${PREFIX}:${ownerId}:${repositoryId}`;
}

function ownerPrefix(ownerId: string): string {
  return `${PREFIX}:${ownerId}:`;
}

function parse(raw: string | null): TaskDraft | null {
  if (!raw) return null;
  try {
    const value = JSON.parse(raw) as Partial<TaskDraft> | null;
    if (!value || typeof value.title !== 'string' || typeof value.body !== 'string') {
      return null;
    }
    return {
      title: value.title,
      body: value.body,
      entry:
        value.entry === 'discuss' || value.entry === 'execute' || value.entry === 'publish'
          ? value.entry
          : 'publish',
      updatedAt: typeof value.updatedAt === 'string' ? value.updatedAt : new Date().toISOString(),
    };
  } catch {
    return null;
  }
}

export function loadTaskDraft(
  ownerId: string,
  repositoryId: string,
  override?: StorageLike | null,
): TaskDraft | null {
  const key = keyFor(ownerId, repositoryId);
  const cached = memory.get(key);
  if (cached) return cached;
  const local = override ?? storage();
  if (!local) return null;
  const parsed = parse(local.getItem(key));
  if (parsed) memory.set(key, parsed);
  return parsed;
}

export function saveTaskDraft(
  ownerId: string,
  repositoryId: string,
  draft: Omit<TaskDraft, 'updatedAt'> & { updatedAt?: string },
  override?: StorageLike | null,
): TaskDraft {
  const value: TaskDraft = {
    title: draft.title,
    body: draft.body,
    entry: draft.entry,
    updatedAt: draft.updatedAt ?? new Date().toISOString(),
  };
  const key = keyFor(ownerId, repositoryId);
  memory.set(key, value);
  const local = override ?? storage();
  if (local) {
    try {
      local.setItem(key, JSON.stringify(value));
    } catch {
      // The in-memory copy keeps the input alive for this tab.
    }
  }
  return value;
}

export function removeTaskDraft(ownerId: string, repositoryId: string): void {
  const key = keyFor(ownerId, repositoryId);
  memory.delete(key);
  const local = storage();
  if (!local) return;
  try {
    local.removeItem(key);
  } catch {
    // A blocked removal only loses the convenience, not the input.
  }
}

/** Sign-out clears only the leaving account's task drafts. */
export function clearOwnerTaskDrafts(ownerId: string): void {
  const prefix = ownerPrefix(ownerId);
  for (const key of [...memory.keys()]) {
    if (key.startsWith(prefix)) memory.delete(key);
  }
  const local = storage();
  if (!local) return;
  try {
    const keys: string[] = [];
    for (let index = 0; index < local.length; index += 1) {
      const key = local.key(index);
      if (key?.startsWith(prefix)) keys.push(key);
    }
    for (const key of keys) local.removeItem(key);
  } catch {
    // The in-memory copies are already cleared.
  }
}
