const LAST_TASK_REPOSITORY_KEY = 'moyu.lastTaskRepository';

export interface PreferenceStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

function browserStorage(): PreferenceStorage | null {
  try {
    return window.localStorage;
  } catch {
    return null;
  }
}

/**
 * The repository of the last task this browser opened or created. It is only a
 * hint: the caller must still check it against the owner's current repository
 * list before using it, because a repository can be removed between visits.
 */
export function loadLastTaskRepositoryId(
  ownerId: string,
  storage: PreferenceStorage | null = browserStorage(),
): string | null {
  if (!ownerId || !storage) return null;
  try {
    const value = storage.getItem(`${LAST_TASK_REPOSITORY_KEY}:${ownerId}`)?.trim();
    return value || null;
  } catch {
    return null;
  }
}

export function saveLastTaskRepositoryId(
  ownerId: string,
  repositoryId: string,
  storage: PreferenceStorage | null = browserStorage(),
): void {
  if (!ownerId || !repositoryId || !storage) return;
  try {
    storage.setItem(`${LAST_TASK_REPOSITORY_KEY}:${ownerId}`, repositoryId);
  } catch {
    // Keep the in-memory selection if storage is unavailable or full.
  }
}
