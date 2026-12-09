import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import clsx from 'clsx';
import { startAuthentication } from '@simplewebauthn/browser';

import {
  workspaceEventSchema,
  type AuthMeData,
  type AuthStateData,
  type ConversationSummary,
  type Message,
  type OrganizationSummary,
  type PublicationSummary,
  type RepositorySummary,
  type RepositoryRuntimeData,
  type TaskReview,
  type TaskSummary,
  type WorkspaceEvent,
} from '@moyu/contracts';

import { api, ApiClientError } from '../lib/api';
import {
  categoryForEvent,
  loadActivityReadIds,
  loadNotificationSettings,
  saveNotificationSettings,
  type NotificationSettings,
} from '../lib/activity';
import {
  activateOwnerNotifications,
  deliverWebNotification,
  stopOwnerNotifications,
} from '../lib/notifications';
import { clearOwnerDrafts, moveDraftToAlias } from '../lib/drafts';
import { clearOwnerTaskDrafts } from '../lib/taskDrafts';
import { clearOwnerPublicationRequests } from '../lib/publicationRequests';
import { clearOwnerDraftFiles } from '../lib/attachmentDrafts';
import { describeApiError } from '../lib/errors';
import { Icon } from '../components/Icon';
import { ActivitySection } from './ActivityDialog';
import { HistorySection } from './HistoryDialog';
import { Composer } from './Composer';
import { ConversationPane } from './ConversationPane';
import { DetailsPanel } from './DetailsPanel';
import { ChatPane } from './ChatPane';
import { ResizableConversation } from './ResizableConversation';
import { SettingsPage } from './SettingsDialog';
import { AddRepositoryDialog } from './AddRepositoryDialog';
import { Modal } from '../components/Modal';
import { RepositoriesPage, type RepositoryAction } from './RepositoriesPage';
import { SuperagentPage } from './SuperagentPage';
import { Sidebar, type Mode, type SidebarPage } from './Sidebar';
import { MyTasksPage } from './MyTasksPage';
import { TeamActivityPage } from './TeamActivityPage';
import {
  loadLastOpenedRepositoryId,
  loadLastTaskRepositoryId,
  saveLastOpenedRepositoryId,
  saveLastTaskRepositoryId,
} from './repositoryPreference';
import type { SettingsGroup } from '../superagent/contract';
import {
  isBareWorkspaceRoute,
  isPermanentTargetFailure,
  parseWorkspaceRoute,
  sameWorkspaceRoute,
  workspaceRouteUrl,
  type WorkspaceRoute,
  type WorkspaceSettingsSection,
} from './workspaceRoute';
import styles from './WorkspaceShell.module.css';

type Page = SidebarPage;
type LoadStatus = 'idle' | 'loading' | 'ready' | 'error';
type PageStatus = 'idle' | 'loading' | 'error';
type ConnectionStatus = 'initial' | 'retrying' | 'connected' | 'disconnected';

const MESSAGE_PAGE_SIZE = 100;
const CONVERSATION_PAGE_SIZE = 50;
/** How many additional `after` pages one SSE merge may fetch before leaving the rest. */
const SSE_MERGE_PAGE_LIMIT = 5;

function isPreparing(repository: RepositorySummary): boolean {
  const runtime = repository.runtime;
  const phase = runtime?.activation.phase;
  return (
    runtime?.preparation.state === 'preparing' ||
    phase === 'queued' ||
    phase === 'preparing' ||
    phase === 'starting'
  );
}

const SIDEBAR_COLLAPSED_KEY = 'moyu.sidebarCollapsed';

function readSidebarCollapsed(): boolean {
  try {
    return window.localStorage.getItem(SIDEBAR_COLLAPSED_KEY) === 'true';
  } catch {
    return false;
  }
}

interface ProgressEntry {
  id: string;
  text: string;
  at: string;
}

/**
 * Merges one server page into the loaded history without re-sorting it. The
 * server orders by `(created_at, id)` with full PostgreSQL precision; sorting
 * the serialized ISO milliseconds again could reorder messages whose
 * microseconds differ inside one millisecond. A page that overlaps the current
 * list replaces that block (delivery updates), an older page is prepended and a
 * newer page appended.
 */
function mergeMessages(
  current: Message[],
  incoming: Message[],
  direction: 'older' | 'newer',
): Message[] {
  if (incoming.length === 0) {
    return current;
  }
  const incomingIds = new Set(incoming.map((message) => message.id));
  if (current.length === 0) {
    return incoming;
  }
  const firstOverlap = current.findIndex((message) => incomingIds.has(message.id));
  if (firstOverlap === -1) {
    // Disjoint pages keep the server order; the caller knows whether the page
    // is older or newer than the loaded range, so no timestamp re-comparison is
    // needed at a boundary that may share a millisecond.
    return direction === 'older' ? [...incoming, ...current] : [...current, ...incoming];
  }
  let lastOverlap = current.length - 1;
  while (lastOverlap > firstOverlap && !incomingIds.has(current[lastOverlap]!.id)) {
    lastOverlap -= 1;
  }
  return [...current.slice(0, firstOverlap), ...incoming, ...current.slice(lastOverlap + 1)];
}

function mergeConversations(
  current: ConversationSummary[],
  incoming: ConversationSummary[],
): ConversationSummary[] {
  if (incoming.length === 0) {
    return current;
  }
  const byId = new Map(current.map((conversation) => [conversation.id, conversation]));
  for (const conversation of incoming) {
    byId.set(conversation.id, conversation);
  }
  return [...byId.values()].sort((left, right) => {
    if (left.updatedAt !== right.updatedAt) {
      return left.updatedAt < right.updatedAt ? 1 : -1;
    }
    return left.id === right.id ? 0 : left.id < right.id ? 1 : -1;
  });
}

interface WorkspaceShellProps {
  me: AuthMeData;
  authState: AuthStateData;
  onSessionLost: () => void;
  onRefreshMe: () => Promise<void>;
  onLoggedOut: () => void;
}

export function WorkspaceShell({
  me,
  authState,
  onSessionLost,
  onRefreshMe,
  onLoggedOut,
}: WorkspaceShellProps) {
  const [mode, setMode] = useState<Mode>('work');
  const [repositories, setRepositories] = useState<RepositorySummary[]>([]);
  const [organizationBindingEventId, setOrganizationBindingEventId] = useState<string | null>(null);
  const [repositoriesStatus, setRepositoriesStatus] = useState<LoadStatus>('loading');
  const [repositoriesError, setRepositoriesError] = useState<string | null>(null);
  const [lastTaskRepositoryId, setLastTaskRepositoryId] = useState<string | null>(() =>
    loadLastTaskRepositoryId(me.owner.id),
  );
  const [lastOpenedRepositoryId, setLastOpenedRepositoryId] = useState<string | null>(() =>
    loadLastOpenedRepositoryId(me.owner.id),
  );
  const [recentRepositoryId, setRecentRepositoryId] = useState<string | null>(null);
  const [recentRepositoryStatus, setRecentRepositoryStatus] = useState<LoadStatus>('idle');
  const [selectedRepositoryId, setSelectedRepositoryId] = useState<string | null>(null);

  const [conversations, setConversations] = useState<ConversationSummary[]>([]);
  const [conversationsStatus, setConversationsStatus] = useState<LoadStatus>('idle');
  const [conversationsError, setConversationsError] = useState<string | null>(null);
  const [conversationsNextCursor, setConversationsNextCursor] = useState<string | null>(null);
  const [conversationsHasMore, setConversationsHasMore] = useState(false);
  const [conversationsMoreStatus, setConversationsMoreStatus] = useState<PageStatus>('idle');
  const [conversationsMoreError, setConversationsMoreError] = useState<string | null>(null);
  const [pendingConversations, setPendingConversations] = useState<ConversationSummary[]>([]);
  const [pendingCount, setPendingCount] = useState(0);
  const [pendingHasMore, setPendingHasMore] = useState(false);
  const [pendingStatus, setPendingStatus] = useState<LoadStatus>('idle');
  const [selectedConversationId, setSelectedConversationId] = useState<string | null>(null);

  const [conversation, setConversation] = useState<ConversationSummary | null>(null);
  const [conversationStatus, setConversationStatus] = useState<LoadStatus>('idle');
  const [conversationError, setConversationError] = useState<string | null>(null);
  const [messages, setMessages] = useState<Message[]>([]);
  const [messagesStatus, setMessagesStatus] = useState<LoadStatus>('idle');
  const [messagesError, setMessagesError] = useState<string | null>(null);
  const [messagesNextCursor, setMessagesNextCursor] = useState<string | null>(null);
  const [messagesNewerCursor, setMessagesNewerCursor] = useState<string | null>(null);
  const [messagesHasMoreOlder, setMessagesHasMoreOlder] = useState(false);
  const [messagesOlderStatus, setMessagesOlderStatus] = useState<PageStatus>('idle');
  const [messagesOlderError, setMessagesOlderError] = useState<string | null>(null);
  const [progress, setProgress] = useState<ProgressEntry[]>([]);
  const [creatingTask, setCreatingTask] = useState(false);
  const [newTaskEntry, setNewTaskEntry] = useState<'publish' | 'discuss' | 'execute'>('publish');
  const [organizations, setOrganizations] = useState<OrganizationSummary[]>([]);
  const [publications, setPublications] = useState<PublicationSummary[]>([]);
  const [taskCommandBusy, setTaskCommandBusy] = useState(false);
  const [taskCommandError, setTaskCommandError] = useState<string | null>(null);
  const [connection, setConnection] = useState<ConnectionStatus>('initial');

  const [detailsOpen, setDetailsOpen] = useState(false);
  const [review, setReview] = useState<TaskReview | null>(null);
  const [reviewStatus, setReviewStatus] = useState<LoadStatus>('idle');
  const [reviewError, setReviewError] = useState<string | null>(null);
  const [reviewBusy, setReviewBusy] = useState<'changes' | 'checks' | null>(null);
  const reviewTaskRef = useRef<string | null>(null);
  const [sidebarOpen, setSidebarOpen] = useState(false);
  const [sidebarCollapsed, setSidebarCollapsed] = useState(readSidebarCollapsed);
  const mobileMenuRef = useRef<HTMLButtonElement>(null);
  const [notificationSettings, setNotificationSettings] = useState(() =>
    loadNotificationSettings(me.owner.id),
  );
  const [unreadCount, setUnreadCount] = useState(0);
  // Mirror the server's session-bound unlock so opening Chat/SuperAgent does
  // not depend on the parent's refresh having rendered before the click ends.
  const [adminUnlocked, setAdminUnlocked] = useState(me.adminUnlocked);
  const [adminNotice, setAdminNotice] = useState<string | null>(null);
  /** The admin-only surface the owner selected while its Passkey lock was closed. */
  const [adminGate, setAdminGate] = useState<{ target: 'chat' | 'superagent' } | null>(null);
  const [adminGateUnlocking, setAdminGateUnlocking] = useState(false);
  const [route, setRoute] = useState<WorkspaceRoute>(() =>
    parseWorkspaceRoute(window.location.search),
  );
  const [routeNotice, setRouteNotice] = useState<{ text: string; retry?: boolean } | null>(null);
  const [routeRetryKey, setRouteRetryKey] = useState(0);
  const [addRepositoryOpen, setAddRepositoryOpen] = useState(false);
  const [repositoryActions, setRepositoryActions] = useState<
    Record<string, { busy: boolean; error: string | null }>
  >({});
  const [runtimeErrors, setRuntimeErrors] = useState<Record<string, string | null>>({});
  const runtimeRequestsRef = useRef(new Map<string, number>());
  const repositoriesRequestRef = useRef(0);
  const organizationsRequestRef = useRef(0);
  const recentRepositoryRequestRef = useRef(0);
  const busyRepositoriesRef = useRef(new Set<string>());

  const conversationRequestRef = useRef(0);
  const messagesRequestRef = useRef(0);
  const conversationsRequestRef = useRef(0);
  const pendingRequestRef = useRef(0);
  const conversationsMoreRef = useRef(0);
  const conversationsMoreInFlightRef = useRef(false);
  const messagesOlderRef = useRef(0);
  const messagesOlderInFlightRef = useRef(false);
  const messagesMergeRef = useRef(0);
  const messagesInitialLoadingRef = useRef(false);
  const messagesDirtyRef = useRef(false);
  const pendingDeliveryIdsRef = useRef<Set<string>>(new Set());
  const deliveryRefreshSeqRef = useRef(0);
  const deliveryRefreshTokensRef = useRef<Map<string, number>>(new Map());
  const reviewRequestRef = useRef(0);
  const mainRef = useRef<HTMLElement | null>(null);
  const scrollAdjustRef = useRef<{
    conversationId: string;
    height: number;
    top: number;
    toBottom: boolean;
    anchorId?: string;
    anchorTop?: number;
  } | null>(null);
  const messagesNextCursorRef = useRef<string | null>(null);
  const messagesNewerCursorRef = useRef<string | null>(null);
  const conversationsNextCursorRef = useRef<string | null>(null);
  const selectedConversationIdRef = useRef<string | null>(selectedConversationId);
  const selectedRepositoryIdRef = useRef<string | null>(selectedRepositoryId);
  const repositoriesRef = useRef<RepositorySummary[]>(repositories);
  const pendingOpenRef = useRef<{ conversationId: string; repositoryId: string } | null>(null);
  const routeRef = useRef(route);
  const routeApplySeqRef = useRef(0);
  /**
   * Fallbacks are tracked per surface: an unavailable Work repository and an
   * unavailable management target are independent. A repaired Work context
   * must not stop a valid `manageRepo` in the same address from being recorded,
   * and vice versa. Each marker stays while its surface keeps resolving to the
   * substituted repository (a background repository refresh re-applies the same
   * route) and is dropped only when the owner navigates that surface elsewhere.
   */
  const fallbackWorkRepositoryIdRef = useRef<string | null>(null);
  const fallbackManagementRepositoryIdRef = useRef<string | null>(null);
  const seenEventIdsRef = useRef<Set<string>>(new Set());
  const pageOpenedAtRef = useRef(Date.now());
  routeRef.current = route;
  selectedConversationIdRef.current = selectedConversationId;
  selectedRepositoryIdRef.current = selectedRepositoryId;
  repositoriesRef.current = repositories;
  messagesNextCursorRef.current = messagesNextCursor;
  messagesNewerCursorRef.current = messagesNewerCursor;
  conversationsNextCursorRef.current = conversationsNextCursor;

  // A new sign-in reactivates this owner's deliveries; logout had marked the
  // previous owner stopped so late async work could not notify for them.
  useEffect(() => {
    activateOwnerNotifications(me.owner.id);
  }, [me.owner.id]);

  const selectedOrganization = useMemo(
    () =>
      selectedRepositoryId
        ? (organizations.find(
            (organization) => organization.repository?.id === selectedRepositoryId,
          ) ?? null)
        : null,
    [organizations, selectedRepositoryId],
  );
  const organizationTarget = selectedOrganization
    ? {
        id: selectedOrganization.id,
        displayName: selectedOrganization.displayName,
        publisher: selectedOrganization.repository?.publisher ?? {
          configured: false,
          login: null,
        },
      }
    : null;

  const isAdmin = me.owner.role === 'admin';
  // Chat and the chat avatar settings are both administrator + Passkey surfaces.
  const chatAvailable = isAdmin && adminUnlocked;

  const loadOrganizations = useCallback(async () => {
    const request = ++organizationsRequestRef.current;
    try {
      const result = await api.organizations();
      if (request !== organizationsRequestRef.current) return;
      setOrganizations(result.organizations);
    } catch (caught) {
      if (request !== organizationsRequestRef.current) return;
      if (caught instanceof ApiClientError && caught.status === 401) {
        onSessionLost();
        return;
      }
      // The organisation surface is additive; a failed read only hides the
      // publish entry (personal Work keeps working).
      setOrganizations([]);
    }
  }, [onSessionLost]);

  const publicationRequestRef = useRef(0);
  const loadPublications = useCallback(
    async (repositoryId: string) => {
      const request = ++publicationRequestRef.current;
      try {
        const result = await api.publications({ repositoryId, limit: 10 });
        if (request !== publicationRequestRef.current) return;
        setPublications(result.publications);
      } catch (caught) {
        if (request !== publicationRequestRef.current) return;
        if (caught instanceof ApiClientError && caught.status === 401) {
          onSessionLost();
          return;
        }
        setPublications([]);
      }
    },
    [onSessionLost],
  );

  const loadRepositories = useCallback(
    async (silent = false) => {
      const request = ++repositoriesRequestRef.current;
      if (!silent) setRepositoriesStatus('loading');
      setRepositoriesError(null);
      try {
        const result = await api.repositories();
        if (request !== repositoriesRequestRef.current) return;
        setRepositories(result.repositories);
        setRepositoriesStatus('ready');
      } catch (caught) {
        if (request !== repositoriesRequestRef.current) return;
        if (caught instanceof ApiClientError && caught.status === 401) {
          onSessionLost();
          return;
        }
        if (!silent) setRepositoriesStatus('error');
        setRepositoriesError(describeApiError(caught));
      }
    },
    [onSessionLost],
  );

  const refreshRepositoryAccess = useCallback(() => {
    void loadRepositories(true);
    void loadOrganizations();
  }, [loadRepositories, loadOrganizations]);

  const updateRepositoryRuntime = useCallback(
    ({ repositoryId, runtime }: RepositoryRuntimeData) => {
      setRepositories((current) =>
        current.map((item) => (item.id === repositoryId ? { ...item, runtime } : item)),
      );
    },
    [],
  );

  const rememberOpenedRepository = useCallback(
    (repositoryId: string) => {
      setLastOpenedRepositoryId(repositoryId);
      saveLastOpenedRepositoryId(me.owner.id, repositoryId);
    },
    [me.owner.id],
  );

  const rememberTaskRepository = useCallback(
    (repositoryId: string) => {
      setLastTaskRepositoryId(repositoryId);
      saveLastTaskRepositoryId(me.owner.id, repositoryId);
      rememberOpenedRepository(repositoryId);
    },
    [me.owner.id, rememberOpenedRepository],
  );

  const refreshRepositoryRuntime = useCallback(
    async (repositoryId: string) => {
      const requests = runtimeRequestsRef.current;
      const request = (requests.get(repositoryId) ?? 0) + 1;
      requests.set(repositoryId, request);
      try {
        const result = await api.repositoryRuntime(repositoryId);
        if (requests.get(repositoryId) !== request) return;
        updateRepositoryRuntime(result);
        setRuntimeErrors((current) =>
          current[repositoryId] ? { ...current, [repositoryId]: null } : current,
        );
      } catch (caught) {
        if (requests.get(repositoryId) !== request) return;
        if (caught instanceof ApiClientError && caught.status === 401) onSessionLost();
        else
          setRuntimeErrors((current) => ({ ...current, [repositoryId]: describeApiError(caught) }));
      }
    },
    [onSessionLost, updateRepositoryRuntime],
  );

  const handleRepositoryAction = useCallback(
    async (repositoryId: string, action: RepositoryAction) => {
      const busy = busyRepositoriesRef.current;
      if (busy.has(repositoryId)) return;
      busy.add(repositoryId);
      setRepositoryActions((current) => ({
        ...current,
        [repositoryId]: { busy: true, error: null },
      }));
      let error: string | null = null;
      try {
        const result =
          action === 'sleep' || action === 'retry_stop'
            ? await api.sleepRepository(repositoryId)
            : action === 'prepare'
              ? await api.prepareRepository(repositoryId)
              : await api.wakeRepository(repositoryId);
        updateRepositoryRuntime(result);
        await refreshRepositoryRuntime(repositoryId);
      } catch (caught) {
        if (caught instanceof ApiClientError && caught.status === 401) onSessionLost();
        else error = describeApiError(caught);
      } finally {
        busy.delete(repositoryId);
        setRepositoryActions((current) => ({ ...current, [repositoryId]: { busy: false, error } }));
      }
    },
    [onSessionLost, refreshRepositoryRuntime, updateRepositoryRuntime],
  );

  /**
   * Writes the addressable state and keeps the browser history in step. Calling
   * it with the current address is a no-op, so effects may commit a resolved
   * fallback without growing history. `replace` is for repair (an invalid id or
   * a resolved alias), `push` for a deliberate navigation.
   */
  const commitRoute = useCallback((next: WorkspaceRoute, options: { replace?: boolean } = {}) => {
    const nextUrl = workspaceRouteUrl(window.location.pathname, next, window.location.hash);
    const currentUrl = `${window.location.pathname}${window.location.search}${window.location.hash}`;
    if (sameWorkspaceRoute(routeRef.current, next) && nextUrl === currentUrl) {
      return;
    }
    routeRef.current = next;
    setRoute(next);
    if (nextUrl === currentUrl) {
      return;
    }
    if (options.replace) {
      window.history.replaceState(window.history.state, '', nextUrl);
    } else {
      window.history.pushState(window.history.state, '', nextUrl);
    }
  }, []);

  // Browser Back/Forward belongs to the address, not to a private React state.
  useEffect(() => {
    const onPopState = () => {
      const next = parseWorkspaceRoute(window.location.search);
      routeRef.current = next;
      setRoute(next);
      setSidebarOpen(false);
    };
    window.addEventListener('popstate', onPopState);
    return () => window.removeEventListener('popstate', onPopState);
  }, []);

  /**
   * Runs the administrator Passkey ceremony for a gated surface. Cancelling the
   * authenticator, an unsupported browser or a failed verification all return
   * false with a short inline message; nothing is thrown and the caller stays
   * exactly where it was (Work).
   */
  const ensureAdminUnlocked = useCallback(
    async (action: string): Promise<boolean> => {
      if (adminUnlocked) return true;
      if (!me.adminUnlockable) {
        setAdminNotice(`${action}需要管理员 Passkey，但当前会话没有可用的解锁方式。`);
        return false;
      }
      setAdminNotice(null);
      try {
        const options = await api.adminUnlockOptions();
        const response = await startAuthentication({
          optionsJSON: options.optionsJSON as never,
        });
        const result = await api.verifyAdminUnlock(
          options.ceremonyId,
          response as unknown as Record<string, unknown>,
        );
        if (!result.unlocked) {
          setAdminNotice(`${action}需要管理员 Passkey 解锁，本次未解锁，已取消。`);
          return false;
        }
        setAdminUnlocked(true);
        await onRefreshMe();
        return true;
      } catch (caught) {
        if (caught instanceof ApiClientError && caught.status === 401) {
          onSessionLost();
          return false;
        }
        // NotAllowedError (user cancelled), unavailable authenticator or a
        // server rejection are all expected outcomes for this button.
        setAdminNotice(`${action}需要管理员 Passkey 解锁，本次未解锁，已取消。`);
        return false;
      }
    },
    [adminUnlocked, me.adminUnlockable, onRefreshMe, onSessionLost],
  );

  const handleLogout = useCallback(async () => {
    // Close this account's visible notifications and invalidate in-flight
    // deliveries before the next account can render on the same device.
    stopOwnerNotifications(me.owner.id);
    try {
      await api.logout();
    } catch {
      // The session may already be revoked; still clear this browser's data.
    }
    clearOwnerDrafts(me.owner.id);
    clearOwnerTaskDrafts(me.owner.id);
    clearOwnerPublicationRequests(me.owner.id);
    try {
      await clearOwnerDraftFiles(me.owner.id);
    } catch {
      // Local storage can be unavailable in a restricted browser.
    }
    onLoggedOut();
  }, [me.owner.id, onLoggedOut]);

  const retryRouteRestore = useCallback(() => {
    setRouteNotice(null);
    setRouteRetryKey((current) => current + 1);
  }, []);

  const preferredManagementRepositoryId = useCallback((): string | null => {
    if (
      lastOpenedRepositoryId &&
      repositoriesRef.current.some((repository) => repository.id === lastOpenedRepositoryId)
    ) {
      return lastOpenedRepositoryId;
    }
    return selectedRepositoryIdRef.current;
  }, [lastOpenedRepositoryId]);

  const openSettings = useCallback(
    (section: WorkspaceSettingsSection = 'appearance') => {
      const current = routeRef.current;
      const settings = current.settings;
      commitRoute({
        ...current,
        repositories: undefined,
        organization: undefined,
        settings:
          section === 'superagent' && settings?.section === 'superagent'
            ? settings
            : {
                section,
                repositoryId: section === 'superagent' ? preferredManagementRepositoryId() : null,
                group: section === 'superagent' ? 'source' : null,
              },
      });
      setSidebarOpen(false);
    },
    [commitRoute, preferredManagementRepositoryId],
  );

  const openRepositories = useCallback(() => {
    const current = routeRef.current;
    commitRoute({
      ...current,
      settings: null,
      organization: undefined,
      activityId: null,
      repositories: current.repositories ?? {
        repositoryId: preferredManagementRepositoryId(),
      },
    });
    setSidebarOpen(false);
  }, [commitRoute, preferredManagementRepositoryId]);

  const selectManagementRepository = useCallback(
    (repositoryId: string) => {
      rememberOpenedRepository(repositoryId);
      commitRoute({
        ...routeRef.current,
        settings: null,
        organization: undefined,
        repositories: { repositoryId },
      });
    },
    [commitRoute, rememberOpenedRepository],
  );

  const changeSuperagentRepository = useCallback(
    (repositoryId: string) => {
      const settings = routeRef.current.settings;
      if (settings?.section !== 'superagent' || settings.repositoryId === repositoryId) return;
      rememberOpenedRepository(repositoryId);
      commitRoute({
        ...routeRef.current,
        organization: undefined,
        settings: { section: 'superagent', repositoryId, group: 'source' },
      });
    },
    [commitRoute, rememberOpenedRepository],
  );

  const changeSuperagentLocation = useCallback(
    (query: { group: SettingsGroup; source?: string; version?: string }) => {
      const settings = routeRef.current.settings;
      if (settings?.section !== 'superagent') return;
      commitRoute({
        ...routeRef.current,
        organization: undefined,
        settings: { section: 'superagent', repositoryId: settings.repositoryId, ...query },
      });
    },
    [commitRoute],
  );

  function closeManagement(nextMode: Mode) {
    setMode(nextMode);
    setSidebarOpen(false);
    const current = routeRef.current;
    commitRoute({
      ...current,
      // Work needs a concrete repository. Resolve it internally when leaving
      // an owner-wide or settings page without a Work target.
      repositoryId: current.repositoryId ?? selectedRepositoryIdRef.current,
      settings: null,
      repositories: undefined,
      organization: undefined,
    });
  }

  function openTasks() {
    routeApplySeqRef.current += 1;
    setMode('work');
    setCreatingTask(false);
    setRouteNotice(null);
    setSidebarOpen(false);
    // A truly bare address is the 我的任务 home; it must survive a refresh.
    commitRoute({
      repositoryId: null,
      conversationId: null,
      settings: null,
      repositories: undefined,
      organization: undefined,
      activityId: null,
    });
  }

  function openOrganization() {
    setMode('work');
    setCreatingTask(false);
    setRouteNotice(null);
    setSidebarOpen(false);
    commitRoute({
      ...routeRef.current,
      settings: null,
      repositories: undefined,
      organization: true,
      activityId: null,
    });
  }

  function openOrganizationActivity(activityId: string) {
    setMode('work');
    setCreatingTask(false);
    setRouteNotice(null);
    setSidebarOpen(false);
    commitRoute({
      ...routeRef.current,
      settings: null,
      repositories: undefined,
      organization: true,
      activityId,
    });
  }

  async function changeMode(nextMode: Mode) {
    if (nextMode === 'work') {
      closeManagement('work');
      return;
    }
    // The Chat tab is rendered only for administrators; this is the second
    // (and still UX-only) guard in case the state changes mid-render.
    if (!isAdmin) {
      setMode('work');
      return;
    }
    if (!adminUnlocked) {
      // The orange key icon used to sit on the tab; the requirement is to
      // explain the administrator permission when the owner actually clicks
      // the entry, not to decorate the navigation.
      setAdminGate({ target: 'chat' });
      return;
    }
    closeManagement('chat');
  }

  async function openSuperagent() {
    if (!isAdmin) return;
    if (!adminUnlocked) {
      setAdminGate({ target: 'superagent' });
      return;
    }
    openSettings('superagent');
  }

  /**
   * Runs the administrator Passkey ceremony from the permission prompt and
   * continues to the surface the owner picked. Closing the prompt leaves the
   * current Work location untouched.
   */
  async function unlockAdminGate() {
    const gate = adminGate;
    if (!gate || adminGateUnlocking) return;
    setAdminGateUnlocking(true);
    try {
      const unlocked = await ensureAdminUnlocked(
        gate.target === 'chat' ? 'Chat' : 'SuperAgent 管理',
      );
      if (!unlocked) return;
      setAdminGate(null);
      if (gate.target === 'chat') closeManagement('chat');
      else openSettings('superagent');
    } finally {
      setAdminGateUnlocking(false);
    }
  }

  function switchAccount() {
    void handleLogout();
  }

  function updateNotificationSettings(next: NotificationSettings) {
    setNotificationSettings(next);
    saveNotificationSettings(me.owner.id, next);
  }

  const loadPending = useCallback(
    async (repositoryId: string, silent = false) => {
      const token = ++pendingRequestRef.current;
      if (!silent) setPendingStatus('loading');
      try {
        const result = await api.conversations(repositoryId, { limit: 4, pending: true });
        if (
          token !== pendingRequestRef.current ||
          selectedRepositoryIdRef.current !== repositoryId
        ) {
          return;
        }
        setPendingConversations(result.conversations.slice(0, 3));
        setPendingCount(
          result.pendingCount ??
            (result.hasMore ? result.conversations.length + 1 : result.conversations.length),
        );
        setPendingHasMore(result.hasMore || result.conversations.length > 3);
        setPendingStatus('ready');
      } catch (caught) {
        if (
          token !== pendingRequestRef.current ||
          selectedRepositoryIdRef.current !== repositoryId
        ) {
          return;
        }
        if (caught instanceof ApiClientError && caught.status === 401) {
          onSessionLost();
          return;
        }
        setPendingStatus('error');
      }
    },
    [onSessionLost],
  );

  const loadConversations = useCallback(
    async (repositoryId: string, options: { silent?: boolean; cursor?: string | null } = {}) => {
      const cursor = options.cursor ?? null;
      if (cursor) {
        if (conversationsMoreInFlightRef.current) {
          return;
        }
        conversationsMoreInFlightRef.current = true;
        const token = ++conversationsMoreRef.current;
        setConversationsMoreStatus('loading');
        setConversationsMoreError(null);
        try {
          const result = await api.conversations(repositoryId, {
            limit: CONVERSATION_PAGE_SIZE,
            cursor,
          });
          if (
            token !== conversationsMoreRef.current ||
            selectedRepositoryIdRef.current !== repositoryId
          ) {
            return;
          }
          setConversations((current) => mergeConversations(current, result.conversations));
          setConversationsNextCursor(result.nextCursor);
          setConversationsHasMore(result.hasMore && result.nextCursor !== null);
          setConversationsMoreStatus('idle');
        } catch (caught) {
          if (
            token !== conversationsMoreRef.current ||
            selectedRepositoryIdRef.current !== repositoryId
          ) {
            return;
          }
          if (caught instanceof ApiClientError && caught.status === 401) {
            onSessionLost();
            return;
          }
          setConversationsMoreStatus('error');
          setConversationsMoreError(describeApiError(caught));
        } finally {
          conversationsMoreInFlightRef.current = false;
        }
        return;
      }

      const token = ++conversationsRequestRef.current;
      const silent = options.silent === true;
      if (!silent) {
        setConversationsStatus('loading');
        setConversationsError(null);
      }
      try {
        const result = await api.conversations(repositoryId, { limit: CONVERSATION_PAGE_SIZE });
        if (
          token !== conversationsRequestRef.current ||
          selectedRepositoryIdRef.current !== repositoryId
        ) {
          return;
        }
        setConversations((current) =>
          silent ? mergeConversations(current, result.conversations) : result.conversations,
        );
        setConversationsNextCursor((current) => {
          // A silent refresh only fetches the newest page. Keep the cursor of
          // already loaded older pages; otherwise adopt the response cursor.
          if (silent && current && result.conversations.length > 0) {
            return current;
          }
          return result.nextCursor;
        });
        setConversationsHasMore((current) => (silent && current ? current : result.hasMore));
        setConversationsStatus('ready');
        setConversationsError(null);
        setConversationsMoreStatus('idle');
        void loadPending(repositoryId, silent);
      } catch (caught) {
        if (token !== conversationsRequestRef.current) {
          return;
        }
        if (caught instanceof ApiClientError && caught.status === 401) {
          onSessionLost();
          return;
        }
        if (silent) {
          return;
        }
        setConversationsStatus('error');
        setConversationsError(describeApiError(caught));
      }
    },
    [loadPending, onSessionLost],
  );

  const loadMoreConversations = useCallback(async () => {
    const repositoryId = selectedRepositoryIdRef.current;
    const cursor = conversationsNextCursorRef.current;
    if (!repositoryId || !cursor || conversationsMoreStatus === 'loading') {
      return;
    }
    await loadConversations(repositoryId, { cursor });
  }, [conversationsMoreStatus, loadConversations]);

  const loadConversation = useCallback(
    async (conversationId: string, silent = false) => {
      const token = ++conversationRequestRef.current;
      if (!silent) {
        setConversationStatus('loading');
        setConversationError(null);
      }
      try {
        const result = await api.conversation(conversationId);
        if (
          token !== conversationRequestRef.current ||
          selectedConversationIdRef.current !== conversationId
        ) {
          return;
        }
        // A GET can resolve a hidden merged alias to its target. Move any
        // draft state before the selected id changes, otherwise a source send
        // whose response was lost would leave its unresolved key invisible.
        if (result.conversation.id !== conversationId) {
          moveDraftToAlias(
            me.owner.id,
            result.conversation.repositoryId,
            conversationId,
            result.conversation.id,
          );
          setSelectedConversationId(result.conversation.id);
          commitRoute(
            {
              ...routeRef.current,
              repositoryId: result.conversation.repositoryId,
              conversationId: result.conversation.id,
            },
            { replace: true },
          );
        }
        setConversation(result.conversation);
        setConversationStatus('ready');
        setConversationError(null);
      } catch (caught) {
        if (token !== conversationRequestRef.current) {
          return;
        }
        if (caught instanceof ApiClientError && caught.status === 401) {
          onSessionLost();
          return;
        }
        if (silent) {
          return;
        }
        setConversationStatus('error');
        setConversationError(describeApiError(caught));
      }
    },
    [commitRoute, onSessionLost],
  );

  /**
   * Refreshes one already loaded message. Delivery transitions (`delivered`,
   * `read`) target existing rows, which a strict `after` page cannot return; the
   * event carries the message id so only that row is refetched.
   */
  const refreshMessage = useCallback(async (conversationId: string, messageId: string) => {
    if (selectedConversationIdRef.current !== conversationId) {
      return;
    }
    if (messagesInitialLoadingRef.current) {
      pendingDeliveryIdsRef.current.add(messageId);
      messagesDirtyRef.current = true;
      return;
    }
    // Delivery events can overlap (delivered, then read). Responses may arrive
    // out of order, so only the newest request for this message may write; a
    // stale delivered response must not overwrite a newer read projection.
    const key = `${conversationId}:${messageId}`;
    const token = ++deliveryRefreshSeqRef.current;
    deliveryRefreshTokensRef.current.set(key, token);
    try {
      const result = await api.message(conversationId, messageId);
      if (
        selectedConversationIdRef.current !== conversationId ||
        deliveryRefreshTokensRef.current.get(key) !== token
      ) {
        return;
      }
      deliveryRefreshTokensRef.current.delete(key);
      setMessages((current) =>
        current.map((message) => (message.id === result.message.id ? result.message : message)),
      );
    } catch {
      // A later delivery event or a manual refresh retries the same row.
    }
  }, []);

  /**
   * Fetches messages newer than a cursor and merges them by id. Used for SSE
   * arrivals and for catch-up after an initial page; it appends without
   * replacing already loaded older pages.
   */
  const mergeNewerMessages = useCallback(
    async (conversationId: string, startingCursor?: string | null) => {
      if (selectedConversationIdRef.current !== conversationId) {
        return;
      }
      if (messagesInitialLoadingRef.current) {
        // The initial response may predate this event; catch up after it lands.
        messagesDirtyRef.current = true;
        return;
      }
      const token = ++messagesMergeRef.current;
      let cursor = startingCursor === undefined ? messagesNewerCursorRef.current : startingCursor;
      try {
        for (let pageIndex = 0; pageIndex < SSE_MERGE_PAGE_LIMIT; pageIndex += 1) {
          const result = await api.messages(conversationId, {
            ...(cursor ? { after: cursor } : {}),
            limit: MESSAGE_PAGE_SIZE,
          });
          if (
            token !== messagesMergeRef.current ||
            selectedConversationIdRef.current !== conversationId
          ) {
            return;
          }
          const container = mainRef.current;
          const nearBottom =
            !container ||
            container.scrollHeight - container.scrollTop - container.clientHeight < 120;
          if (nearBottom && result.messages.length > 0) {
            scrollAdjustRef.current = {
              conversationId,
              height: container?.scrollHeight ?? 0,
              top: container?.scrollTop ?? 0,
              toBottom: true,
            };
          }
          setMessages((current) => mergeMessages(current, result.messages, 'newer'));
          if (!cursor) {
            setMessagesNextCursor((current) => current ?? result.nextCursor);
            setMessagesHasMoreOlder((current) => current || result.nextCursor !== null);
          }
          const nextCursor = result.newerCursor ?? cursor;
          if (nextCursor) {
            cursor = nextCursor;
            setMessagesNewerCursor(nextCursor);
          }
          if (!result.hasNewer) {
            return;
          }
        }
      } catch {
        // A later SSE event or a manual refresh retries the same keyset window.
      }
    },
    [],
  );

  const loadMessages = useCallback(
    async (conversationId: string, silent = false) => {
      // A silent refresh during the first page would supersede the initial
      // request and could lose either response. Record the need to catch up and
      // let the initial page finish first.
      if (silent && messagesInitialLoadingRef.current) {
        messagesDirtyRef.current = true;
        return;
      }
      const token = ++messagesRequestRef.current;
      if (!silent) {
        messagesInitialLoadingRef.current = true;
        setMessagesStatus('loading');
        setMessagesError(null);
      }
      try {
        const result = await api.messages(conversationId, { limit: MESSAGE_PAGE_SIZE });
        if (
          token !== messagesRequestRef.current ||
          selectedConversationIdRef.current !== conversationId
        ) {
          return;
        }
        // Update the cursor ref before the catch-up uses it: React state is not
        // applied until after this callback finishes.
        messagesNewerCursorRef.current = result.newerCursor;
        setMessages((current) =>
          silent ? mergeMessages(current, result.messages, 'newer') : result.messages,
        );
        setMessagesNextCursor((current) => (silent && current ? current : result.nextCursor));
        setMessagesNewerCursor(result.newerCursor);
        setMessagesHasMoreOlder((current) =>
          silent && current ? current : result.nextCursor !== null,
        );
        setMessagesStatus('ready');
        setMessagesError(null);
        setMessagesOlderStatus('idle');
        setMessagesOlderError(null);
        if (!silent) {
          messagesInitialLoadingRef.current = false;
          const dirty = messagesDirtyRef.current;
          const pendingDeliveryIds = [...pendingDeliveryIdsRef.current];
          messagesDirtyRef.current = false;
          pendingDeliveryIdsRef.current.clear();
          if (dirty) {
            // The first query may have run before an SSE event that was then
            // ignored as "loading"; fetch everything after the returned cursor
            // and refresh any delivery transitions observed in the gap.
            void mergeNewerMessages(conversationId, result.newerCursor);
            for (const messageId of pendingDeliveryIds) {
              void refreshMessage(conversationId, messageId);
            }
          }
        }
      } catch (caught) {
        if (token !== messagesRequestRef.current) {
          return;
        }
        if (!silent) {
          messagesInitialLoadingRef.current = false;
        }
        if (caught instanceof ApiClientError && caught.status === 401) {
          onSessionLost();
          return;
        }
        if (silent) {
          return;
        }
        setMessagesStatus('error');
        setMessagesError(describeApiError(caught));
      }
    },
    [mergeNewerMessages, onSessionLost, refreshMessage],
  );

  /**
   * Loads the page immediately older than the loaded history and keeps the
   * reader's viewport anchored to the same message.
   */
  const loadOlderMessages = useCallback(async () => {
    const conversationId = selectedConversationIdRef.current;
    const cursor = messagesNextCursorRef.current;
    if (!conversationId || !cursor || messagesOlderInFlightRef.current) {
      return;
    }
    messagesOlderInFlightRef.current = true;
    const token = ++messagesOlderRef.current;
    setMessagesOlderStatus('loading');
    setMessagesOlderError(null);
    const container = mainRef.current;
    const height = container?.scrollHeight ?? 0;
    const top = container?.scrollTop ?? 0;
    // Remember the message currently at the top of the viewport, so the same
    // row can be held at the same screen position after older rows are added.
    const anchor = mainRef.current?.querySelector<HTMLElement>('[data-message-id]');
    const visible = (() => {
      const mainTop = container?.getBoundingClientRect().top ?? 0;
      const rows = container?.querySelectorAll<HTMLElement>('[data-message-id]') ?? [];
      for (const row of rows) {
        if (row.getBoundingClientRect().bottom > mainTop + 1) {
          return { id: row.dataset.messageId ?? '', top: row.getBoundingClientRect().top };
        }
      }
      return null;
    })();
    try {
      const result = await api.messages(conversationId, {
        before: cursor,
        limit: MESSAGE_PAGE_SIZE,
      });
      if (
        token !== messagesOlderRef.current ||
        selectedConversationIdRef.current !== conversationId ||
        messagesNextCursorRef.current !== cursor
      ) {
        return;
      }
      scrollAdjustRef.current = {
        conversationId,
        height,
        top,
        toBottom: false,
        anchorId: visible?.id ?? anchor?.dataset.messageId,
        anchorTop: visible?.top,
      };
      setMessages((current) => mergeMessages(current, result.messages, 'older'));
      setMessagesNextCursor(result.nextCursor);
      setMessagesHasMoreOlder(result.nextCursor !== null);
      setMessagesOlderStatus('idle');
    } catch (caught) {
      if (
        token !== messagesOlderRef.current ||
        selectedConversationIdRef.current !== conversationId
      ) {
        return;
      }
      if (caught instanceof ApiClientError && caught.status === 401) {
        onSessionLost();
        return;
      }
      setMessagesOlderStatus('error');
      setMessagesOlderError(describeApiError(caught));
    } finally {
      messagesOlderInFlightRef.current = false;
    }
  }, [onSessionLost]);

  // After a page is prepended, restore the viewport by the added height; after
  // new messages arrive at the bottom, follow them only when already near it.
  useLayoutEffect(() => {
    const pending = scrollAdjustRef.current;
    const container = mainRef.current;
    if (!pending || !container || pending.conversationId !== selectedConversationIdRef.current) {
      scrollAdjustRef.current = null;
      return;
    }
    if (pending.toBottom) {
      container.scrollTop = container.scrollHeight;
    } else if (pending.anchorId && typeof pending.anchorTop === 'number') {
      const anchor = container.querySelector<HTMLElement>(
        `[data-message-id="${pending.anchorId}"]`,
      );
      if (anchor) {
        container.scrollTop += anchor.getBoundingClientRect().top - pending.anchorTop;
      } else {
        const added = container.scrollHeight - pending.height;
        if (added > 0) {
          container.scrollTop = pending.top + added;
        }
      }
    } else {
      const added = container.scrollHeight - pending.height;
      if (added > 0) {
        container.scrollTop = pending.top + added;
      }
    }
    scrollAdjustRef.current = null;
  }, [messages]);

  useEffect(() => {
    // On a conversation switch the first page is the newest one; start at the
    // bottom like a chat client, not at the oldest loaded message.
    if (!selectedConversationId || messagesStatus !== 'ready') {
      return;
    }
    const container = mainRef.current;
    if (container) {
      container.scrollTop = container.scrollHeight;
    }
  }, [selectedConversationId, messagesStatus]);

  useEffect(() => {
    setAdminUnlocked(me.adminUnlocked);
  }, [me.adminUnlocked, me.owner.id]);

  // A role or lock change can invalidate a Chat surface that was already open.
  // Render already refuses ChatPane, and this effect restores the Work mode so
  // the address and controls do not stay in a mode the session cannot use.
  useEffect(() => {
    if (mode === 'chat' && !chatAvailable) setMode('work');
  }, [chatAvailable, mode]);

  useEffect(() => {
    void loadRepositories();
    void loadOrganizations();
  }, [loadRepositories, loadOrganizations]);

  useEffect(() => {
    if (!selectedRepositoryId) {
      setPublications([]);
      return;
    }
    void loadPublications(selectedRepositoryId);
    const timer = window.setInterval(() => {
      void loadPublications(selectedRepositoryId);
    }, 5000);
    return () => window.clearInterval(timer);
  }, [selectedRepositoryId, loadPublications]);

  // A fresh visit has no repository in the URL. Start from the repository of
  // the last task instead of whichever repository happens to sort first. Local
  // storage covers this browser; the API fallback covers a new browser/device.
  useEffect(() => {
    if (repositoriesStatus !== 'ready' || recentRepositoryStatus !== 'idle') return;
    const requested = routeRef.current.repositoryId;
    if (
      (requested && repositories.some((repository) => repository.id === requested)) ||
      (lastTaskRepositoryId &&
        repositories.some((repository) => repository.id === lastTaskRepositoryId)) ||
      repositories.length === 0
    ) {
      setRecentRepositoryStatus('ready');
      return;
    }
    const request = ++recentRepositoryRequestRef.current;
    setRecentRepositoryStatus('loading');
    void (async () => {
      try {
        const result = await api.recentConversations(20);
        if (request !== recentRepositoryRequestRef.current) return;
        const latestTask = result.conversations.find(
          (conversation) => conversation.mode === 'work' && conversation.task !== null,
        );
        setRecentRepositoryId(latestTask?.repositoryId ?? null);
      } catch (caught) {
        if (request !== recentRepositoryRequestRef.current) return;
        if (caught instanceof ApiClientError && caught.status === 401) {
          onSessionLost();
          return;
        }
        setRecentRepositoryId(null);
      } finally {
        if (request === recentRepositoryRequestRef.current) {
          setRecentRepositoryStatus('ready');
        }
      }
    })();
  }, [
    lastTaskRepositoryId,
    onSessionLost,
    recentRepositoryStatus,
    repositories,
    repositoriesStatus,
  ]);

  // The unread badge is derived from the durable activity feed and this
  // browser's read markers, so reopening a page restores what is still unread.
  useEffect(() => {
    let cancelled = false;
    void (async () => {
      try {
        const result = await api.activity({ limit: 100 });
        if (cancelled) return;
        const readIds = loadActivityReadIds(me.owner.id);
        setUnreadCount(result.notifications.filter((item) => !readIds.has(item.id)).length);
      } catch {
        if (!cancelled) setUnreadCount(0);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [me.owner.id]);

  useEffect(() => {
    if (repositories.length === 0) {
      setSelectedRepositoryId(null);
      return;
    }
    const requested = routeRef.current.repositoryId;
    if (requested && repositories.some((repository) => repository.id === requested)) {
      if (selectedRepositoryId !== requested) {
        setSelectedRepositoryId(requested);
      }
      return;
    }
    const preferredRepositoryId =
      lastTaskRepositoryId &&
      repositories.some((repository) => repository.id === lastTaskRepositoryId)
        ? lastTaskRepositoryId
        : recentRepositoryId &&
            repositories.some((repository) => repository.id === recentRepositoryId)
          ? recentRepositoryId
          : null;
    if (preferredRepositoryId) {
      if (selectedRepositoryId !== preferredRepositoryId) {
        setSelectedRepositoryId(preferredRepositoryId);
      }
      return;
    }
    if (recentRepositoryStatus !== 'ready') return;
    if (
      !selectedRepositoryId ||
      !repositories.some((repository) => repository.id === selectedRepositoryId)
    ) {
      setSelectedRepositoryId(repositories[0]?.id ?? null);
    }
  }, [
    lastTaskRepositoryId,
    recentRepositoryId,
    recentRepositoryStatus,
    repositories,
    selectedRepositoryId,
  ]);

  useEffect(() => {
    conversationsRequestRef.current += 1;
    pendingRequestRef.current += 1;
    conversationsMoreRef.current += 1;
    conversationsMoreInFlightRef.current = false;
    setSelectedConversationId(null);
    setCreatingTask(false);
    setConversationsNextCursor(null);
    setConversationsHasMore(false);
    setConversationsMoreStatus('idle');
    setConversationsMoreError(null);
    setPendingConversations([]);
    setPendingCount(0);
    setPendingHasMore(false);
    setPendingStatus('idle');
    if (!selectedRepositoryId) {
      setConversations([]);
      setConversationsStatus('idle');
      setConversationsError(null);
      return;
    }
    setConversations([]);
    setConversationsStatus('loading');
    setConversationsError(null);
    const pending = pendingOpenRef.current;
    if (pending && pending.repositoryId === selectedRepositoryId) {
      pendingOpenRef.current = null;
      setSelectedConversationId(pending.conversationId);
    }
    void loadConversations(selectedRepositoryId);
    void loadPending(selectedRepositoryId);
  }, [selectedRepositoryId, loadConversations, loadPending]);

  useEffect(() => {
    conversationRequestRef.current += 1;
    messagesRequestRef.current += 1;
    messagesOlderRef.current += 1;
    messagesOlderInFlightRef.current = false;
    messagesMergeRef.current += 1;
    messagesInitialLoadingRef.current = false;
    messagesDirtyRef.current = false;
    pendingDeliveryIdsRef.current.clear();
    deliveryRefreshTokensRef.current.clear();
    scrollAdjustRef.current = null;
    setConversation(null);
    setConversationError(null);
    setMessages([]);
    setMessagesError(null);
    setMessagesNextCursor(null);
    setMessagesNewerCursor(null);
    setMessagesHasMoreOlder(false);
    setMessagesOlderStatus('idle');
    setMessagesOlderError(null);
    setProgress([]);
    if (!selectedConversationId) {
      setConversationStatus('idle');
      setMessagesStatus('idle');
      return;
    }
    setConversationStatus('loading');
    setMessagesStatus('loading');
    void loadConversation(selectedConversationId);
    void loadMessages(selectedConversationId);
  }, [selectedConversationId, loadConversation, loadMessages]);

  /**
   * Applies the addressable target after the owner's repositories are known.
   * A target is only adopted after the platform read proves it exists and
   * belongs to this owner; an unknown repository, a conversation moved to
   * another repository, or a 403/404 falls back with a visible notice and a
   * canonical URL. The sequence guard makes a late response for an abandoned
   * target unable to overwrite the one the owner is now looking at.
   */
  useEffect(() => {
    if (repositoriesStatus !== 'ready') {
      return;
    }
    const seq = ++routeApplySeqRef.current;
    const desired = route;
    if (repositories.length === 0) {
      setSelectedRepositoryId(null);
      setSelectedConversationId(null);
      if (desired.repositoryId || desired.conversationId) {
        setRouteNotice({ text: '要恢复的仓库或会话已不可用。' });
        commitRoute({ ...desired, repositoryId: null, conversationId: null }, { replace: true });
      }
      return;
    }

    const rememberedIsUsable =
      lastTaskRepositoryId &&
      repositories.some((repository) => repository.id === lastTaskRepositoryId);
    const requestedIsUsable =
      desired.repositoryId &&
      repositories.some((repository) => repository.id === desired.repositoryId);
    if (!requestedIsUsable && !rememberedIsUsable && recentRepositoryStatus !== 'ready') {
      return;
    }

    const fallbackRepositoryId = (() => {
      if (rememberedIsUsable) return lastTaskRepositoryId;
      if (
        recentRepositoryId &&
        repositories.some((repository) => repository.id === recentRepositoryId)
      ) {
        return recentRepositoryId;
      }
      const current = selectedRepositoryIdRef.current;
      if (current && repositories.some((repository) => repository.id === current)) {
        return current;
      }
      return repositories[0]!.id;
    })();

    if (desired.repositoryId && !repositories.some((item) => item.id === desired.repositoryId)) {
      setRouteNotice({ text: '要恢复的仓库不存在或没有访问权限，已回到可访问的仓库。' });
      const repaired = {
        ...desired,
        repositoryId: fallbackRepositoryId,
        conversationId: null,
      };
      // Only the Work context was substituted; a management target in the same
      // address is resolved separately by its own effect.
      fallbackWorkRepositoryIdRef.current = fallbackRepositoryId;
      commitRoute(repaired, { replace: true });
      return;
    }

    // A valid Work link (including a browser-history entry) adopts the
    // repository named in the address; that adoption is what "last opened"
    // means, so the 仓库 and Superagent entries must remember it too. A
    // management address keeps the Work repository only as context: its own
    // target (manageRepo/settingsRepo) is what those entries opened.
    const managementAddress = Boolean(
      desired.repositories || desired.settings || desired.organization,
    );
    if (!managementAddress && desired.repositoryId) {
      const fallback = fallbackWorkRepositoryIdRef.current;
      if (fallback === desired.repositoryId) {
        // The Work context was invalid and the shell substituted this target;
        // the owner did not choose it, so the previous last-opened value
        // stands. Keep the marker: a repository refresh re-applies it.
      } else {
        if (fallback) fallbackWorkRepositoryIdRef.current = null;
        if (lastOpenedRepositoryId !== desired.repositoryId) {
          rememberOpenedRepository(desired.repositoryId);
        }
      }
    }

    // 我的任务 and the organisation page are owner-wide surfaces. Resolve a
    // repository internally for 新建任务, but do not write it into a bare
    // address: a refresh must stay on the owner-wide page instead of silently
    // turning it into a Work conversation.
    const homeRoute = isBareWorkspaceRoute(desired) || desired.organization === true;
    if (homeRoute && !desired.repositoryId && !desired.conversationId) {
      if (selectedRepositoryIdRef.current !== fallbackRepositoryId) {
        setSelectedRepositoryId(fallbackRepositoryId);
      }
      if (selectedConversationIdRef.current) {
        setSelectedConversationId(null);
      }
      return;
    }

    const repositoryId = desired.repositoryId ?? fallbackRepositoryId;
    if (!desired.repositoryId) {
      commitRoute(
        {
          ...desired,
          repositoryId,
        },
        { replace: true },
      );
      return;
    }

    if (selectedRepositoryIdRef.current !== repositoryId) {
      setSelectedRepositoryId(repositoryId);
    }
    if (!desired.conversationId) {
      if (selectedConversationIdRef.current) {
        setSelectedConversationId(null);
      }
      return;
    }
    if (selectedConversationIdRef.current === desired.conversationId) {
      return;
    }

    const conversationId = desired.conversationId;
    void (async () => {
      try {
        const result = await api.conversation(conversationId);
        if (seq !== routeApplySeqRef.current) {
          return;
        }
        const target = result.conversation;
        if (!repositories.some((repository) => repository.id === target.repositoryId)) {
          throw new ApiClientError(404, 'not_found', 'Conversation repository is not accessible');
        }
        rememberTaskRepository(target.repositoryId);
        if (selectedRepositoryIdRef.current !== target.repositoryId) {
          pendingOpenRef.current = {
            conversationId: target.id,
            repositoryId: target.repositoryId,
          };
          setSelectedRepositoryId(target.repositoryId);
        } else {
          setSelectedConversationId(target.id);
        }
        setRouteNotice(null);
        if (desired.repositoryId !== target.repositoryId) {
          commitRoute(
            { ...routeRef.current, repositoryId: target.repositoryId, conversationId: target.id },
            { replace: true },
          );
        }
      } catch (caught) {
        if (seq !== routeApplySeqRef.current) {
          return;
        }
        if (caught instanceof ApiClientError && caught.status === 401) {
          onSessionLost();
          return;
        }
        // Only a confirmed missing/forbidden target is a permanent fallback.
        // A network failure or 5xx keeps the address so a refresh or retry can
        // still reach the same conversation when the API recovers.
        const status = caught instanceof ApiClientError ? caught.status : null;
        if (!isPermanentTargetFailure(status)) {
          setRouteNotice({
            text: '暂时无法读取目标会话（网络或服务暂不可用），地址已保留，可重试。',
            retry: true,
          });
          return;
        }
        setRouteNotice({ text: '要恢复的会话不存在或没有访问权限，已回到当前仓库。' });
        commitRoute({ ...routeRef.current, conversationId: null }, { replace: true });
      }
    })();
  }, [
    route,
    repositories,
    repositoriesStatus,
    routeRetryKey,
    commitRoute,
    lastTaskRepositoryId,
    lastOpenedRepositoryId,
    rememberOpenedRepository,
    recentRepositoryId,
    recentRepositoryStatus,
    rememberTaskRepository,
    onSessionLost,
  ]);

  // Management targets are resolved independently from the Work location.
  useEffect(() => {
    if (repositoriesStatus !== 'ready' || routeRef.current !== route) return;
    const superagent = route.settings?.section === 'superagent' ? route.settings : null;
    const target = route.repositories ?? superagent;
    if (!target) return;
    if (target.repositoryId && repositories.some((item) => item.id === target.repositoryId)) {
      const fallback = fallbackManagementRepositoryIdRef.current;
      if (fallback === target.repositoryId) {
        // The management target was substituted, so it is not an owner choice.
      } else {
        if (fallback) fallbackManagementRepositoryIdRef.current = null;
        if (lastOpenedRepositoryId !== target.repositoryId) {
          rememberOpenedRepository(target.repositoryId);
        }
      }
      return;
    }
    const repositoryId =
      (lastOpenedRepositoryId &&
        repositories.some((item) => item.id === lastOpenedRepositoryId) &&
        lastOpenedRepositoryId) ||
      repositories.find((item) => item.id === route.repositoryId)?.id ||
      repositories[0]?.id ||
      null;
    if (target.repositoryId === repositoryId) return;
    const next = route.repositories
      ? { ...route, repositories: { repositoryId } }
      : superagent && {
          ...route,
          settings: superagent.repositoryId
            ? { section: 'superagent' as const, repositoryId, group: superagent.group }
            : { ...superagent, repositoryId },
        };
    if (next) {
      fallbackManagementRepositoryIdRef.current = repositoryId;
      commitRoute(next, { replace: true });
    }
  }, [
    route,
    repositories,
    repositoriesStatus,
    commitRoute,
    lastOpenedRepositoryId,
    rememberOpenedRepository,
  ]);

  const openConversationTarget = useCallback(
    (target: { conversationId: string; repositoryId: string }) => {
      routeApplySeqRef.current += 1;
      setMode('work');
      setCreatingTask(false);
      setSidebarOpen(false);
      setRouteNotice(null);
      commitRoute({
        ...routeRef.current,
        repositoryId: target.repositoryId,
        conversationId: target.conversationId,
        settings: null,
        repositories: undefined,
        organization: undefined,
      });
      // The address effect validates the target (`GET conversations/:id`)
      // before it opens it, so a deleted or forbidden conversation falls back
      // with the same visible notice as a refresh. Setting the selection here
      // would let an invalid notification target bypass that check.
    },
    [commitRoute],
  );

  // A notification click handled by the Service Worker focuses this window and
  // posts the target instead of reloading. Route in place so drafts, the
  // activity panel and the current task state survive the click.
  useEffect(() => {
    if (typeof navigator === 'undefined' || !('serviceWorker' in navigator)) return;
    const onMessage = (event: MessageEvent) => {
      const payload: unknown = event.data;
      if (typeof payload !== 'object' || payload === null) return;
      const message = payload as Record<string, unknown>;
      if (message.type !== 'moyu:notification-open') return;
      if (
        message.ownerId !== me.owner.id ||
        typeof message.repositoryId !== 'string' ||
        typeof message.conversationId !== 'string'
      ) {
        // A notification produced by the previous account must not routable
        // after a switch. Acknowledge so the worker does not re-navigate to it.
        const ignoredPort = event.ports[0];
        ignoredPort?.postMessage({ type: 'moyu:notification-consumed' });
        ignoredPort?.close();
        return;
      }
      window.focus();
      openConversationTarget({
        repositoryId: message.repositoryId,
        conversationId: message.conversationId,
      });
      // The worker waits for this acknowledgement before it decides the
      // in-page route succeeded. Without it, a login page (or a window whose
      // listener has not mounted) would silently swallow the click and the
      // address would keep no target for the next sign-in.
      const port = event.ports[0];
      port?.postMessage({ type: 'moyu:notification-consumed' });
      port?.close();
    };
    navigator.serviceWorker.addEventListener('message', onMessage);
    return () => navigator.serviceWorker.removeEventListener('message', onMessage);
  }, [openConversationTarget]);

  const handleWorkspaceEvent = useCallback(
    (event: WorkspaceEvent) => {
      if (event.type === 'repository.shared_bound') {
        setOrganizationBindingEventId(event.id);
        refreshRepositoryAccess();
        return;
      }
      const openConversationId = selectedConversationIdRef.current;
      const repositoryId = selectedRepositoryIdRef.current;

      if (event.type === 'task.progress' && event.conversationId === openConversationId) {
        const entry: ProgressEntry = {
          id: event.id,
          text: event.data.text,
          at: event.data.at,
        };
        setProgress((current) => {
          if (current.some((item) => item.id === entry.id)) {
            return current;
          }
          const next = [...current, entry];
          return next.length > 50 ? next.slice(next.length - 50) : next;
        });
      }

      const conversationMatches =
        openConversationId !== null && event.conversationId === openConversationId;
      const repositoryMatches = repositoryId !== null && event.repositoryId === repositoryId;
      if (openConversationId && conversationMatches) {
        void loadConversation(openConversationId, true);
        if (event.type === 'message.created') {
          // New messages are caught up from the newest cursor.
          void mergeNewerMessages(openConversationId);
        } else if (event.type === 'message.delivery_changed') {
          // Delivery/read changes belong to an already loaded row; `after`
          // cannot return it, so refresh the specific message by id.
          void refreshMessage(openConversationId, event.data.messageId);
        }
      } else if (openConversationId && repositoryMatches) {
        // A task/artifact event in another conversation of this repository
        // still affects the open header and task projection.
        void loadConversation(openConversationId, true);
      }
      if (repositoryId && repositoryMatches) {
        void loadConversations(repositoryId, { silent: true });
      }

      // Browser notifications consume the same durable SSE event. Replayed
      // history older than the grace window is ignored; a recently replayed
      // event still reaches the cross-tab/cross-refresh dedupe claim.
      const category = categoryForEvent(event);
      if (category && !seenEventIdsRef.current.has(event.id)) {
        seenEventIdsRef.current.add(event.id);
        if (seenEventIdsRef.current.size > 1000) {
          const first = seenEventIdsRef.current.values().next().value;
          if (first) seenEventIdsRef.current.delete(first);
        }
        const occurredAt = Date.parse(event.occurredAt);
        const recent =
          !Number.isFinite(occurredAt) || occurredAt >= pageOpenedAtRef.current - 60_000;
        if (recent) {
          const readIds = loadActivityReadIds(me.owner.id);
          if (!readIds.has(event.id)) {
            setUnreadCount((current) => current + 1);
          }
          void deliverWebNotification({
            ownerId: me.owner.id,
            event,
            settings: loadNotificationSettings(me.owner.id),
            repositories: repositoriesRef.current,
            onOpen: (target) => openConversationTarget(target),
          });
        }
      }
    },
    [
      loadConversation,
      loadConversations,
      me.owner.id,
      mergeNewerMessages,
      openConversationTarget,
      refreshMessage,
      refreshRepositoryAccess,
    ],
  );

  const eventHandlerRef = useRef<(event: WorkspaceEvent) => void>(handleWorkspaceEvent);
  useEffect(() => {
    eventHandlerRef.current = handleWorkspaceEvent;
  }, [handleWorkspaceEvent]);

  useEffect(() => {
    if (typeof EventSource === 'undefined') {
      setConnection('disconnected');
      return;
    }
    const source = new EventSource('/api/v1/events');
    let disposed = false;

    const onOpen = () => {
      if (!disposed) {
        setConnection('connected');
        refreshRepositoryAccess();
        const repositoryId = selectedRepositoryIdRef.current;
        if (repositoryId) {
          // A reconnect may have missed events: re-read both the history page
          // and the separate pending list instead of only changing the badge.
          void loadConversations(repositoryId, { silent: true });
          void loadPending(repositoryId, true);
        }
      }
    };
    const onError = () => {
      if (disposed) {
        return;
      }
      setConnection(source.readyState === EventSource.CLOSED ? 'disconnected' : 'retrying');
    };
    const onWorkspaceEvent = (raw: Event) => {
      if (!(raw instanceof MessageEvent) || typeof raw.data !== 'string') {
        return;
      }
      let payload: unknown;
      try {
        payload = JSON.parse(raw.data);
      } catch {
        return;
      }
      const parsed = workspaceEventSchema.safeParse(payload);
      if (parsed.success) {
        eventHandlerRef.current(parsed.data);
      }
    };
    const onSessionRevoked = () => {
      source.close();
      setConnection('disconnected');
      onSessionLost();
    };

    source.addEventListener('open', onOpen);
    source.addEventListener('error', onError);
    source.addEventListener('workspaceEvent', onWorkspaceEvent);
    source.addEventListener('session.revoked', onSessionRevoked);
    return () => {
      disposed = true;
      source.removeEventListener('open', onOpen);
      source.removeEventListener('error', onError);
      source.removeEventListener('workspaceEvent', onWorkspaceEvent);
      source.removeEventListener('session.revoked', onSessionRevoked);
      source.close();
    };
  }, [loadConversations, loadPending, onSessionLost, refreshRepositoryAccess]);

  const selectedRepository = useMemo(
    () => repositories.find((repository) => repository.id === selectedRepositoryId) ?? null,
    [repositories, selectedRepositoryId],
  );

  const page: Page = route.repositories
    ? 'repositories'
    : route.organization
      ? 'organization'
      : route.settings?.section === 'superagent'
        ? chatAvailable
          ? 'superagent'
          : 'work'
        : route.settings
          ? route.settings.section === 'chat' && !chatAvailable
            ? 'work'
            : 'settings'
          : route.repositoryId || route.conversationId
            ? 'work'
            : mode === 'chat'
              ? 'work'
              : 'tasks';
  const pageRef = useRef<HTMLElement | null>(null);
  const detailsVisible = page === 'work' && mode === 'work' && detailsOpen;
  const managementRepositoryId = route.repositories?.repositoryId ?? null;
  const managementRepository =
    repositories.find((item) => item.id === managementRepositoryId) ??
    (managementRepositoryId ? null : selectedRepository);
  const superagentRepositoryId =
    route.settings?.section === 'superagent' ? route.settings.repositoryId : null;
  const hasRemoval = repositories.some((item) => item.deletion?.state === 'deleting');

  useEffect(() => {
    if (page !== 'work') pageRef.current?.focus();
  }, [page]);

  // Chat profile settings and SuperAgent management are administrator surfaces
  // that additionally require the session-bound Passkey unlock. Repair an old
  // address (for example a bookmarked ?settings=chat) to Work instead of
  // rendering a page whose first request would be a 403. Deep-linked Work
  // repository/conversation parameters are kept.
  useEffect(() => {
    const settings = route.settings;
    if (!settings) return;
    const blocked =
      (settings.section === 'chat' || settings.section === 'superagent') && !chatAvailable;
    if (!blocked) return;
    if (!route.repositoryId) {
      if (repositoriesStatus !== 'ready') return;
      // Wait for the internal repository resolution so the repaired URL points
      // at Work; only a deployment with zero repositories falls back to home.
      if (repositories.length > 0 && !selectedRepositoryId) return;
    }
    setAdminNotice(
      settings.section === 'superagent'
        ? 'SuperAgent 管理需要管理员 Passkey 解锁。'
        : '聊天设置仅对已解锁的管理员开放。',
    );
    commitRoute(
      {
        ...route,
        repositoryId: route.repositoryId ?? selectedRepositoryId,
        settings: null,
        repositories: undefined,
        organization: undefined,
      },
      { replace: true },
    );
  }, [
    chatAvailable,
    commitRoute,
    repositories.length,
    repositoriesStatus,
    route,
    selectedRepositoryId,
  ]);

  useEffect(() => {
    if (!hasRemoval) return;
    const timer = window.setInterval(() => void loadRepositories(true), 2000);
    return () => window.clearInterval(timer);
  }, [hasRemoval, loadRepositories]);

  const managedRuntimeId = managementRepository?.id;
  useEffect(() => {
    if (page === 'repositories' && managedRuntimeId)
      void refreshRepositoryRuntime(managedRuntimeId);
  }, [page, managedRuntimeId, refreshRepositoryRuntime]);

  const managementPollingId =
    page === 'repositories' && managementRepository && isPreparing(managementRepository)
      ? managementRepository.id
      : null;
  const workPollingId =
    selectedRepository && isPreparing(selectedRepository) ? selectedRepository.id : null;
  useEffect(() => {
    const ids = [...new Set([workPollingId, managementPollingId])].filter((id) => id !== null);
    if (!ids.length) return;
    const timer = window.setInterval(() => {
      for (const id of ids) {
        if (!busyRepositoriesRef.current.has(id)) void refreshRepositoryRuntime(id);
      }
    }, 2000);
    return () => window.clearInterval(timer);
  }, [managementPollingId, workPollingId, refreshRepositoryRuntime]);

  const sendMessage = useCallback(
    async (
      conversationId: string,
      text: string,
      clientMessageId: string,
      attachmentIds: string[] = [],
    ) => {
      const repositoryId = selectedRepositoryIdRef.current;
      try {
        const result = await api.sendMessage(conversationId, {
          clientMessageId,
          text,
          ...(attachmentIds.length > 0 ? { attachmentIds } : {}),
        });
        // The API merged a Web message naming an existing GitHub requirement into
        // that imported conversation and removed the empty Web one. Only follow
        // it if the user is still looking at the conversation they sent from.
        if (result.message.conversationId !== conversationId) {
          if (selectedConversationIdRef.current === conversationId) {
            openConversation(result.message.conversationId);
          }
          if (repositoryId) void loadConversations(repositoryId, { silent: true });
          return result;
        }
        if (selectedConversationIdRef.current === conversationId) {
          await Promise.all([
            loadMessages(conversationId, true),
            loadConversation(conversationId, true),
          ]);
        }
        if (repositoryId) {
          void loadConversations(repositoryId, { silent: true });
        }
        return result;
      } catch (caught) {
        if (caught instanceof ApiClientError && caught.status === 401) {
          onSessionLost();
        }
        throw caught;
      }
    },
    [loadConversations, loadConversation, loadMessages, onSessionLost],
  );

  /**
   * Loads the stored review projection. `collect` asks the runtime (through the
   * API and the host supervisor) for a fresh worktree diff; plain loads only
   * read persisted artifacts, so opening the panel never runs anything.
   */
  const loadReview = useCallback(
    async (taskId: string, options: { collect?: boolean } = {}) => {
      const token = ++reviewRequestRef.current;
      setReviewStatus('loading');
      setReviewError(null);
      if (options.collect) setReviewBusy('changes');
      try {
        const result = options.collect
          ? await api.refreshTaskReview(taskId)
          : await api.taskReview(taskId);
        if (token !== reviewRequestRef.current) return;
        setReview(result.review);
        setReviewStatus('ready');
        reviewTaskRef.current = taskId;
      } catch (caught) {
        if (token !== reviewRequestRef.current) return;
        if (caught instanceof ApiClientError && caught.status === 401) {
          onSessionLost();
          return;
        }
        setReviewStatus('error');
        setReviewError(describeApiError(caught));
      } finally {
        if (token === reviewRequestRef.current) {
          setReviewBusy((current) => (current === 'changes' ? null : current));
        }
      }
    },
    [onSessionLost],
  );

  const collectReviewChanges = useCallback(async () => {
    const taskId = conversation?.task?.id;
    if (!taskId || reviewBusy) return;
    await loadReview(taskId, { collect: true });
  }, [conversation?.task?.id, loadReview, reviewBusy]);

  const runReviewChecks = useCallback(async () => {
    const taskId = conversation?.task?.id;
    if (!taskId || reviewBusy) return;
    const token = ++reviewRequestRef.current;
    setReviewBusy('checks');
    setReviewError(null);
    try {
      const result = await api.runTaskChecks(taskId);
      if (token !== reviewRequestRef.current) return;
      setReview(result.review);
      setReviewStatus('ready');
    } catch (caught) {
      if (token !== reviewRequestRef.current) return;
      if (caught instanceof ApiClientError && caught.status === 401) {
        onSessionLost();
        return;
      }
      setReviewError(describeApiError(caught));
    } finally {
      if (token === reviewRequestRef.current) setReviewBusy(null);
    }
  }, [conversation?.task?.id, onSessionLost, reviewBusy]);

  // Load the stored review whenever the details panel opens for a task, and
  // collect once automatically when nothing has been stored yet. A task with no
  // runtime ticket simply shows the stated reason; no placeholder diff is made.
  useEffect(() => {
    const taskId = conversation?.task?.id ?? null;
    if (!detailsOpen || !taskId) {
      setReview(null);
      setReviewStatus('idle');
      setReviewError(null);
      reviewTaskRef.current = null;
      return;
    }
    let cancelled = false;
    void (async () => {
      const token = ++reviewRequestRef.current;
      setReviewStatus('loading');
      setReviewError(null);
      try {
        const result = await api.taskReview(taskId);
        if (cancelled || token !== reviewRequestRef.current) return;
        setReview(result.review);
        setReviewStatus('ready');
        reviewTaskRef.current = taskId;
        if (
          result.review.changes.state === 'unavailable' &&
          result.review.changes.collectedAt === null &&
          conversation?.task?.upstreamTicketId
        ) {
          void loadReview(taskId, { collect: true });
        }
      } catch (caught) {
        if (cancelled || token !== reviewRequestRef.current) return;
        if (caught instanceof ApiClientError && caught.status === 401) {
          onSessionLost();
          return;
        }
        setReviewStatus('error');
        setReviewError(describeApiError(caught));
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [
    detailsOpen,
    conversation?.task?.id,
    conversation?.task?.upstreamTicketId,
    loadReview,
    onSessionLost,
  ]);

  const runTaskCommand = useCallback(
    async (
      action: 'start' | 'stop' | 'resume' | 'retry' | 'complete' | 'reopen',
      taskOverride?: TaskSummary,
    ) => {
      const task = taskOverride ?? conversation?.task ?? null;
      if (!task || taskCommandBusy) {
        return;
      }
      setTaskCommandBusy(true);
      setTaskCommandError(null);
      try {
        const result = await api.taskCommand(task.id, action, {
          expectedVersion: task.version,
          clientCommandId: crypto.randomUUID(),
          ...(action === 'start' ? { planRevision: (task.planRevision ?? 0) + 1 } : {}),
        });
        setConversation((current) =>
          current && current.id === result.task.conversationId
            ? { ...current, task: result.task }
            : current,
        );
        // A command can come from a sidebar row that is not the open one; only
        // reload the conversation view when the target is actually selected.
        if (selectedConversationIdRef.current === result.task.conversationId) {
          void loadConversation(result.task.conversationId, true);
          void loadMessages(result.task.conversationId, true);
        }
        if (selectedRepositoryIdRef.current) {
          void loadConversations(selectedRepositoryIdRef.current, { silent: true });
        }
      } catch (caught) {
        if (caught instanceof ApiClientError && caught.status === 401) {
          onSessionLost();
          return;
        }
        setTaskCommandError(describeApiError(caught));
      } finally {
        setTaskCommandBusy(false);
      }
    },
    [
      conversation?.task,
      taskCommandBusy,
      loadConversation,
      loadMessages,
      loadConversations,
      onSessionLost,
    ],
  );

  const refreshTaskView = useCallback(() => {
    if (selectedConversationIdRef.current) {
      void loadConversation(selectedConversationIdRef.current, true);
      void loadMessages(selectedConversationIdRef.current, true);
    }
    if (selectedRepositoryIdRef.current) {
      void loadConversations(selectedRepositoryIdRef.current, { silent: true });
    }
  }, [loadConversation, loadMessages, loadConversations]);

  function toggleSidebar() {
    const next = !sidebarCollapsed;
    setSidebarCollapsed(next);
    try {
      window.localStorage.setItem(SIDEBAR_COLLAPSED_KEY, String(next));
    } catch {
      // Keep the in-memory selection if browser storage is unavailable.
    }
  }

  function closeDrawers() {
    setSidebarOpen(false);
    if (page === 'work') setDetailsOpen(false);
  }

  function selectRepository(id: string) {
    routeApplySeqRef.current += 1;
    setRouteNotice(null);
    setMode('work');
    setCreatingTask(false);
    rememberOpenedRepository(id);
    setSelectedRepositoryId(id);
    setSelectedConversationId(null);
    commitRoute({ repositoryId: id, conversationId: null, settings: null, activityId: null });
    setSidebarOpen(false);
  }

  function startNewTask(entry: 'publish' | 'discuss' | 'execute' = 'publish') {
    routeApplySeqRef.current += 1;
    setMode('work');
    // A personal repository has no Issue target: its direct entry is the
    // existing execute task, while 先讨论 stays private for both scopes.
    const resolved = selectedOrganization || entry === 'discuss' ? entry : 'execute';
    setNewTaskEntry(resolved === 'publish' && !selectedOrganization ? 'execute' : resolved);
    setSelectedConversationId(null);
    setCreatingTask(true);
    setSidebarOpen(false);
    commitRoute({
      ...routeRef.current,
      repositoryId: selectedRepositoryIdRef.current ?? routeRef.current.repositoryId,
      conversationId: null,
      settings: null,
      repositories: undefined,
      organization: undefined,
    });
  }

  function openConversation(id: string) {
    routeApplySeqRef.current += 1;
    setMode('work');
    setCreatingTask(false);
    setRouteNotice(null);
    setSelectedConversationId(id);
    setSidebarOpen(false);
    const repositoryId = selectedRepositoryIdRef.current ?? routeRef.current.repositoryId;
    if (repositoryId) rememberTaskRepository(repositoryId);
    commitRoute({
      ...routeRef.current,
      repositoryId,
      conversationId: id,
      settings: null,
      repositories: undefined,
      organization: undefined,
    });
  }

  /** The sidebar menu's "查看任务详情" acts on its own row, not the open pane. */
  function openConversationDetails(id: string) {
    openConversation(id);
    setDetailsOpen(true);
  }

  function rememberPublication(publication: PublicationSummary) {
    setPublications((current) => [
      publication,
      ...current.filter((item) => item.id !== publication.id),
    ]);
  }

  function handlePublicationStatus(publication: PublicationSummary) {
    rememberPublication(publication);
  }

  function handlePublished(publication: PublicationSummary) {
    rememberPublication(publication);
    if (publication.conversationId) {
      openConversation(publication.conversationId);
    }
    if (selectedRepositoryIdRef.current) {
      void loadConversations(selectedRepositoryIdRef.current, { silent: true });
      void loadPublications(selectedRepositoryIdRef.current);
    }
  }

  function openPublication(publication: PublicationSummary) {
    if (publication.conversationId) {
      openConversation(publication.conversationId);
      return;
    }
    startNewTask('publish');
  }

  function handleCreatedTask(created: ConversationSummary) {
    routeApplySeqRef.current += 1;
    setCreatingTask(false);
    setSelectedConversationId(created.id);
    setSidebarOpen(false);
    rememberTaskRepository(created.repositoryId);
    commitRoute({
      ...routeRef.current,
      repositoryId: created.repositoryId ?? routeRef.current.repositoryId,
      conversationId: created.id,
      organization: undefined,
    });
    const repositoryId = selectedRepositoryIdRef.current;
    if (repositoryId) {
      void loadConversations(repositoryId, { silent: true });
    }
  }

  return (
    <div className={styles.app}>
      <a className={styles.skipLink} href="#main-content">
        跳到主内容
      </a>

      <div
        className={clsx(
          styles.shell,
          detailsVisible && styles.shellWithDetails,
          sidebarCollapsed && styles.sidebarCollapsed,
        )}
      >
        <Sidebar
          mode={mode}
          onModeChange={(next) => void changeMode(next)}
          account={{
            loginName: me.owner.loginName,
            displayName: me.owner.displayName,
            role: me.owner.role,
          }}
          isAdmin={isAdmin}
          adminUnlocked={adminUnlocked}
          page={page}
          selectedRepositoryId={selectedRepositoryId}
          conversations={conversations}
          conversationsStatus={conversationsStatus}
          conversationsError={conversationsError}
          conversationsHasMore={conversationsHasMore}
          conversationsMoreStatus={conversationsMoreStatus}
          conversationsMoreError={conversationsMoreError}
          onLoadMoreConversations={() => void loadMoreConversations()}
          selectedConversationId={selectedConversationId}
          onSelectConversation={openConversation}
          onOpenConversationDetails={openConversationDetails}
          onConversationTaskCommand={(task, action) => void runTaskCommand(action, task)}
          onTaskRefresh={refreshTaskView}
          onSessionLost={onSessionLost}
          taskCommandBusy={taskCommandBusy}
          onReloadConversations={() => {
            if (selectedRepositoryIdRef.current) {
              void loadConversations(selectedRepositoryIdRef.current);
            }
          }}
          onNewTask={() => startNewTask()}
          onOpenTasks={openTasks}
          onOpenOrganization={openOrganization}
          onOpenRepositories={openRepositories}
          onOpenSuperagent={() => void openSuperagent()}
          onOpenSettings={() => openSettings(mode === 'chat' ? 'chat' : 'appearance')}
          onSwitchAccount={switchAccount}
          collapsed={sidebarCollapsed}
          onToggle={toggleSidebar}
          mobileOpen={sidebarOpen}
          onClose={() => {
            setSidebarOpen(false);
            mobileMenuRef.current?.focus();
          }}
        />

        <div
          className={clsx(
            styles.mobileScrim,
            (sidebarOpen || detailsVisible) && styles.mobileScrimVisible,
          )}
          onClick={closeDrawers}
          role="presentation"
        />

        <div className={styles.center}>
          <header className={styles.topbar}>
            <div className={styles.topbarLeft}>
              <button
                type="button"
                ref={mobileMenuRef}
                className={styles.mobileMenu}
                aria-expanded={sidebarOpen}
                onClick={() => setSidebarOpen(true)}
                aria-label="打开导航"
              >
                <Icon name="menu" />
              </button>
              <nav className={styles.breadcrumb} aria-label="当前位置">
                <span>MoYu</span>
                <span className={styles.breadcrumbSeparator}>/</span>
                <strong>
                  {page === 'repositories'
                    ? '仓库'
                    : page === 'superagent'
                      ? 'SuperAgent'
                      : page === 'settings'
                        ? '设置'
                        : page === 'tasks'
                          ? '我的任务'
                          : page === 'organization'
                            ? '团队动态'
                            : mode === 'work'
                              ? 'Work'
                              : 'Chat'}
                </strong>
                {page === 'work' && mode === 'work' && conversation && selectedRepository ? (
                  <>
                    <span className={styles.breadcrumbSeparator}>/</span>
                    <strong>{selectedRepository.fullName}</strong>
                  </>
                ) : null}
                {page === 'work' && mode === 'work' && selectedRepository && conversation ? (
                  <>
                    <span className={styles.breadcrumbSeparator}>/</span>
                    <span className={styles.breadcrumbTitle}>
                      {conversation.title ?? '未命名任务'}
                    </span>
                  </>
                ) : null}
              </nav>
            </div>

            <div className={styles.topbarRight}>
              {connection === 'retrying' || connection === 'disconnected' ? (
                <span
                  className={styles.connectionPill}
                  role="status"
                  data-state={connection === 'retrying' ? 'connecting' : connection}
                >
                  <span className={styles.connectionDot} aria-hidden="true" />
                  {connection === 'retrying' ? '实时连接重连中' : '实时连接已断开'}
                </span>
              ) : null}
              {page === 'work' && mode === 'work' && conversation ? (
                <button
                  type="button"
                  className={clsx(styles.topbarButton, detailsOpen && styles.topbarButtonActive)}
                  onClick={() => setDetailsOpen((current) => !current)}
                  aria-label={detailsOpen ? '收起右侧详情' : '展开右侧详情'}
                  aria-expanded={detailsOpen}
                  title={detailsOpen ? '收起详情' : '展开详情'}
                >
                  <Icon name="panel" />
                </button>
              ) : null}
            </div>
          </header>

          {adminNotice ? (
            <div className={styles.routeNotice} role="status">
              <span>{adminNotice}</span>
              <button
                type="button"
                className={styles.routeNoticeClose}
                onClick={() => setAdminNotice(null)}
                aria-label="关闭管理员解锁提示"
              >
                <Icon name="x" size={14} />
              </button>
            </div>
          ) : null}

          {routeNotice ? (
            <div className={styles.routeNotice} role="status">
              <span>{routeNotice.text}</span>
              <span className={styles.routeNoticeActions}>
                {routeNotice.retry ? (
                  <button
                    type="button"
                    className={styles.routeNoticeRetry}
                    onClick={retryRouteRestore}
                  >
                    重试
                  </button>
                ) : null}
                <button
                  type="button"
                  className={styles.routeNoticeClose}
                  onClick={() => setRouteNotice(null)}
                  aria-label="关闭位置恢复提示"
                >
                  <Icon name="x" size={14} />
                </button>
              </span>
            </div>
          ) : null}

          <ResizableConversation
            hidden={page !== 'work'}
            enabled={mode === 'chat' || Boolean(selectedConversationId && !creatingTask)}
          >
            <main
              ref={mainRef}
              id={page === 'work' ? 'main-content' : undefined}
              className={styles.main}
              tabIndex={-1}
              hidden={page !== 'work'}
            >
              {mode === 'chat' ? (
                // Role and Passkey unlock are the server's decision; this guard
                // only prevents mounting a pane whose every request would 403.
                chatAvailable ? (
                  <ChatPane onSessionLost={onSessionLost} />
                ) : null
              ) : (
                <ConversationPane
                  repository={selectedRepository}
                  repositories={repositories}
                  conversation={conversation}
                  conversationStatus={conversationStatus}
                  conversationError={conversationError}
                  messages={messages}
                  messagesStatus={messagesStatus}
                  messagesError={messagesError}
                  messagesHasMoreOlder={messagesHasMoreOlder}
                  messagesOlderStatus={messagesOlderStatus}
                  messagesOlderError={messagesOlderError}
                  onLoadOlderMessages={() => void loadOlderMessages()}
                  onRetryOlderMessages={() => void loadOlderMessages()}
                  progress={progress}
                  creatingTask={creatingTask}
                  taskCommandBusy={taskCommandBusy}
                  taskCommandError={taskCommandError}
                  onTaskCommand={runTaskCommand}
                  onRetryConversation={() => {
                    if (selectedConversationIdRef.current) {
                      void loadConversation(selectedConversationIdRef.current);
                    }
                  }}
                  onRetryMessages={() => {
                    if (selectedConversationIdRef.current) {
                      void loadMessages(selectedConversationIdRef.current);
                    }
                  }}
                  onOpenDetails={() => setDetailsOpen(true)}
                  newTaskEntry={newTaskEntry}
                  organization={organizationTarget}
                  ownerId={me.owner.id}
                  publications={publications}
                  onPublished={handlePublished}
                  onPublicationStatus={handlePublicationStatus}
                  onOpenPublication={openPublication}
                  onNewTask={startNewTask}
                  onCancelNewTask={() => setCreatingTask(false)}
                  onCreatedTask={handleCreatedTask}
                  onSessionLost={onSessionLost}
                  conversations={conversations}
                  conversationsLoading={conversationsStatus === 'loading'}
                  pendingConversations={pendingConversations}
                  pendingCount={pendingCount}
                  pendingHasMore={pendingHasMore}
                  pendingLoading={pendingStatus === 'loading'}
                  onOpenConversation={openConversation}
                  onSwitchRepository={selectRepository}
                  onViewAllPending={() => openSettings('activity')}
                  onOpenRepositories={openRepositories}
                  onRepositoryAction={(action) => {
                    if (selectedRepositoryId)
                      void handleRepositoryAction(selectedRepositoryId, action);
                  }}
                  repositoryActionBusy={
                    selectedRepositoryId
                      ? (repositoryActions[selectedRepositoryId]?.busy ?? false)
                      : false
                  }
                  repositoryActionError={
                    selectedRepositoryId
                      ? (repositoryActions[selectedRepositoryId]?.error ?? null)
                      : null
                  }
                />
              )}
            </main>

            <div
              className={styles.composerSlot}
              hidden={page !== 'work' || mode === 'chat' || !selectedConversationId || creatingTask}
            >
              <Composer
                mode={mode}
                repository={selectedRepository}
                conversation={conversation}
                conversationLoading={conversationStatus === 'loading'}
                ownerId={me.owner.id}
                onSend={sendMessage}
              />
            </div>
          </ResizableConversation>
          {page !== 'work' ? (
            <main ref={pageRef} id="main-content" className={styles.main} tabIndex={-1}>
              <div className={styles.workspacePage}>
                {page === 'tasks' ? (
                  <MyTasksPage
                    repositories={repositories}
                    selectedRepositoryId={selectedRepositoryId}
                    onOpenConversation={openConversationTarget}
                    onNewTask={() => startNewTask()}
                    onSessionLost={onSessionLost}
                  />
                ) : page === 'organization' ? (
                  <TeamActivityPage
                    isAdmin={isAdmin}
                    adminUnlocked={adminUnlocked}
                    onAdminUnlock={() => ensureAdminUnlocked('绑定共享仓库')}
                    onRepositoryBound={refreshRepositoryAccess}
                    bindingEventId={organizationBindingEventId}
                    onOpenActivity={openOrganizationActivity}
                    targetActivityId={route.activityId ?? null}
                    onSessionLost={onSessionLost}
                  />
                ) : page === 'repositories' ? (
                  <RepositoriesPage
                    repositories={repositories}
                    repository={managementRepository}
                    workRepositoryId={selectedRepositoryId}
                    loading={repositoriesStatus === 'loading'}
                    error={repositoriesError}
                    runtimeError={
                      managedRuntimeId ? (runtimeErrors[managedRuntimeId] ?? null) : null
                    }
                    repositoryActionBusy={
                      managedRuntimeId
                        ? (repositoryActions[managedRuntimeId]?.busy ?? false)
                        : false
                    }
                    repositoryActionError={
                      managedRuntimeId ? (repositoryActions[managedRuntimeId]?.error ?? null) : null
                    }
                    onSelect={selectManagementRepository}
                    onUseInWork={selectRepository}
                    onBack={() => closeManagement('work')}
                    onAdd={() => setAddRepositoryOpen(true)}
                    onBindShared={
                      isAdmin &&
                      organizations.some(
                        (item) => item.membershipRole === 'admin' && !item.repository,
                      )
                        ? openOrganization
                        : undefined
                    }
                    canManage={chatAvailable}
                    onReload={() => loadRepositories(true)}
                    onRepositoryAction={(action) => {
                      if (managedRuntimeId) void handleRepositoryAction(managedRuntimeId, action);
                    }}
                    onSaved={(updated) =>
                      setRepositories((items) =>
                        items.map((item) =>
                          item.id === updated.id
                            ? { ...item, checkCommands: updated.checkCommands }
                            : item,
                        ),
                      )
                    }
                    onSessionLost={onSessionLost}
                  />
                ) : route.settings?.section === 'superagent' ? (
                  // The effect above repairs a locked/member deep link, but the
                  // render must also never mount an admin-only settings page.
                  chatAvailable ? (
                    <SuperagentPage
                      repositories={repositories}
                      repositoryId={
                        repositories.some((item) => item.id === superagentRepositoryId)
                          ? superagentRepositoryId
                          : null
                      }
                      route={route.settings}
                      loading={repositoriesStatus === 'loading'}
                      error={repositoriesError}
                      onReload={() => void loadRepositories()}
                      onRepositoryChange={changeSuperagentRepository}
                      onNavigate={changeSuperagentLocation}
                      onSessionLost={onSessionLost}
                      onAdd={() => setAddRepositoryOpen(true)}
                    />
                  ) : null
                ) : route.settings ? (
                  <SettingsPage
                    me={me}
                    authState={authState}
                    section={route.settings.section}
                    onSectionChange={openSettings}
                    notificationSettings={notificationSettings}
                    onNotificationSettingsChange={updateNotificationSettings}
                    unreadCount={unreadCount}
                    onRefreshMe={onRefreshMe}
                    onLoggedOut={handleLogout}
                    onSessionLost={onSessionLost}
                  >
                    {route.settings.section === 'activity' ? (
                      <ActivitySection
                        ownerId={me.owner.id}
                        onOpenConversation={openConversationTarget}
                        onUnreadChange={setUnreadCount}
                        onSessionLost={onSessionLost}
                      />
                    ) : null}
                    {route.settings.section === 'history' ? (
                      <HistorySection
                        repositories={repositories}
                        initialRepositoryId={selectedRepositoryId}
                        onOpenConversation={openConversationTarget}
                        onSessionLost={onSessionLost}
                      />
                    ) : null}
                  </SettingsPage>
                ) : null}
              </div>
            </main>
          ) : null}
        </div>

        <DetailsPanel
          open={detailsVisible}
          repository={selectedRepository}
          conversation={conversation}
          review={review}
          reviewStatus={reviewStatus}
          reviewError={reviewError}
          reviewBusy={reviewBusy}
          onRefreshChanges={collectReviewChanges}
          onRunChecks={runReviewChecks}
          onClose={() => setDetailsOpen(false)}
        />
      </div>

      {adminGate ? (
        <Modal
          title="需要管理员权限"
          description={
            adminGate.target === 'chat'
              ? 'Chat 仅对管理员开放。打开前需要先用管理员 Passkey 解锁当前浏览器会话。'
              : 'SuperAgent 管理仅对管理员开放。打开前需要先用管理员 Passkey 解锁当前浏览器会话。'
          }
          onClose={() => {
            if (!adminGateUnlocking) setAdminGate(null);
          }}
        >
          {me.adminUnlockable ? (
            <p className={styles.detailMuted}>
              解锁只对当前浏览器会话有效；取消不会更改 Work 的当前位置。
            </p>
          ) : (
            <p className={styles.detailMuted} role="status">
              当前会话没有可用的管理员 Passkey 解锁方式。请先在“设置 → 安全”登记管理员
              Passkey，或在服务器生成一次性恢复码后重新登记。
            </p>
          )}
          <div className={styles.formActions}>
            <button
              type="button"
              className={styles.secondaryButton}
              disabled={adminGateUnlocking}
              onClick={() => setAdminGate(null)}
            >
              取消
            </button>
            {me.adminUnlockable ? (
              <button
                type="button"
                className={styles.primaryButton}
                disabled={adminGateUnlocking}
                onClick={() => void unlockAdminGate()}
              >
                {adminGateUnlocking ? '等待认证器…' : '用管理员 Passkey 解锁'}
              </button>
            ) : null}
          </div>
        </Modal>
      ) : null}

      {addRepositoryOpen ? (
        <AddRepositoryDialog
          onClose={() => setAddRepositoryOpen(false)}
          onAdded={async (repositoryId) => {
            await loadRepositories(true);
            const current = routeRef.current;
            if (current.repositories) selectManagementRepository(repositoryId);
            else if (current.settings?.section === 'superagent')
              changeSuperagentRepository(repositoryId);
          }}
        />
      ) : null}
    </div>
  );
}
