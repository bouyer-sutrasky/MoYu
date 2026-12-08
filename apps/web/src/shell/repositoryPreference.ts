const LAST_TASK_REPOSITORY_KEY = 'moyu.lastTaskRepository';
const LAST_OPENED_REPOSITORY_KEY = 'moyu.lastOpenedRepository';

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

function loadPreference(
  key: string,
  ownerId: string,
  storage: PreferenceStorage | null,
): string | null {
  if (!ownerId || !storage) return null;
  try {
    const value = storage.getItem(`${key}:${ownerId}`)?.trim();
    return value || null;
  } catch {
    return null;
  }
}

function savePreference(
  key: string,
  ownerId: string,
  repositoryId: string,
  storage: PreferenceStorage | null,
): void {
  if (!ownerId || !repositoryId || !storage) return;
  try {
    storage.setItem(`${key}:${ownerId}`, repositoryId);
  } catch {
    // Keep the in-memory selection if storage is unavailable or full.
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
  return loadPreference(LAST_TASK_REPOSITORY_KEY, ownerId, storage);
}

export function saveLastTaskRepositoryId(
  ownerId: string,
  repositoryId: string,
  storage: PreferenceStorage | null = browserStorage(),
): void {
  savePreference(LAST_TASK_REPOSITORY_KEY, ownerId, repositoryId, storage);
}

/**
 * The repository the owner last opened in Work, the repository page or
 * Superagent. The 仓库 and Superagent entries use it as their first choice so
 * leaving one of them does not fall back to an unrelated repository. Like the
 * task preference it is only a hint; the caller validates it against the
 * owner's current repository list.
 */
export function loadLastOpenedRepositoryId(
  ownerId: string,
  storage: PreferenceStorage | null = browserStorage(),
): string | null {
  return loadPreference(LAST_OPENED_REPOSITORY_KEY, ownerId, storage);
}

export function saveLastOpenedRepositoryId(
  ownerId: string,
  repositoryId: string,
  storage: PreferenceStorage | null = browserStorage(),
): void {
  savePreference(LAST_OPENED_REPOSITORY_KEY, ownerId, repositoryId, storage);
}
