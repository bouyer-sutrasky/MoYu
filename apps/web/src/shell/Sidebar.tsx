import { useEffect, useState, type CSSProperties } from 'react';
import clsx from 'clsx';

import type { ConversationSummary, TaskSummary } from '@moyu/contracts';

import { Icon } from '../components/Icon';
import { useTheme } from '../theme/ThemeProvider';
import { SidebarConversations } from './SidebarConversations';
import styles from './WorkspaceShell.module.css';

const SIDEBAR_FADE_MS = 135;

const THEME_CYCLE = {
  system: { label: '跟随系统', icon: 'monitor', next: 'light' },
  light: { label: '浅色', icon: 'sun', next: 'dark' },
  dark: { label: '深色', icon: 'moon', next: 'system' },
} as const;

export type Mode = 'work' | 'chat';
export type SidebarPage =
  | 'work'
  | 'tasks'
  | 'organization'
  | 'repositories'
  | 'superagent'
  | 'settings';
type LoadStatus = 'idle' | 'loading' | 'ready' | 'error';

export interface SidebarAccount {
  loginName: string | null;
  displayName: string;
  role: 'admin' | 'member';
}

interface SidebarProps {
  mode: Mode;
  onModeChange: (mode: Mode) => void;
  account: SidebarAccount;
  isAdmin: boolean;
  adminUnlocked: boolean;
  selectedRepositoryId: string | null;
  page: SidebarPage;
  conversations: ConversationSummary[];
  conversationsStatus: LoadStatus;
  conversationsError: string | null;
  conversationsHasMore: boolean;
  conversationsMoreStatus: 'idle' | 'loading' | 'error';
  conversationsMoreError: string | null;
  taskCommandBusy: boolean;
  onLoadMoreConversations: () => void;
  selectedConversationId: string | null;
  onSelectConversation: (id: string) => void;
  onOpenConversationDetails: (id: string) => void;
  onConversationTaskCommand: (task: TaskSummary, action: 'complete' | 'reopen') => void;
  onTaskRefresh: () => void;
  onSessionLost: () => void;
  onReloadConversations: () => void;
  onNewTask: () => void;
  onOpenTasks: () => void;
  onOpenOrganization: () => void;
  onOpenRepositories: () => void;
  onOpenSuperagent: () => void;
  onOpenSettings: () => void;
  onSwitchAccount: () => void;
  collapsed: boolean;
  onToggle: () => void;
  mobileOpen: boolean;
  onClose: () => void;
}

export function Sidebar({
  mode,
  onModeChange,
  account,
  isAdmin,
  adminUnlocked,
  selectedRepositoryId,
  page,
  conversations,
  conversationsStatus,
  conversationsError,
  conversationsHasMore,
  conversationsMoreStatus,
  conversationsMoreError,
  taskCommandBusy,
  onLoadMoreConversations,
  selectedConversationId,
  onSelectConversation,
  onOpenConversationDetails,
  onConversationTaskCommand,
  onTaskRefresh,
  onSessionLost,
  onReloadConversations,
  onNewTask,
  onOpenTasks,
  onOpenOrganization,
  onOpenRepositories,
  onOpenSuperagent,
  onOpenSettings,
  onSwitchAccount,
  collapsed,
  onToggle,
  mobileOpen,
  onClose,
}: SidebarProps) {
  const { mode: themeMode, setMode: setThemeMode } = useTheme();
  const theme = THEME_CYCLE[themeMode];

  const [rail, setRail] = useState(collapsed);
  const [entering, setEntering] = useState(false);

  useEffect(() => {
    if (!collapsed || rail) return;
    if (window.matchMedia('(prefers-reduced-motion: reduce)').matches) {
      setRail(true);
      return;
    }
    // Keep the full-width layout clipped while it fades. Only switch layouts
    // when the content is no longer visible, so titles and controls never wrap.
    const timeout = window.setTimeout(() => setRail(true), SIDEBAR_FADE_MS);
    return () => window.clearTimeout(timeout);
  }, [collapsed, rail]);

  function toggle() {
    setEntering(collapsed && rail);
    if (collapsed) setRail(false);
    onToggle();
  }

  const accountName = account.loginName ?? account.displayName;
  const accountInitial = Array.from(accountName)[0]?.toUpperCase() ?? '?';
  const roleLabel = account.role === 'admin' ? '管理员' : '开发成员';

  return (
    <aside
      className={clsx(
        styles.sidebar,
        mobileOpen && styles.sidebarOpen,
        collapsed && (rail ? styles.sidebarRail : styles.sidebarFading),
        !collapsed && entering && styles.sidebarEntering,
      )}
      style={{ '--sidebar-content-fade': `${SIDEBAR_FADE_MS}ms` } as CSSProperties}
      aria-label="工作台导航"
    >
      <button
        type="button"
        className={styles.sidebarToggle}
        aria-label={collapsed ? '展开侧边栏' : '收起侧边栏'}
        aria-expanded={!collapsed}
        title={collapsed ? '展开侧边栏' : '收起侧边栏'}
        onClick={toggle}
      >
        <Icon name="panel" size={16} className={styles.sidebarPanelIcon} />
      </button>
      <button
        type="button"
        className={clsx(styles.sidebarToggle, styles.mobileClose)}
        aria-label="关闭导航"
        title="收起侧边栏"
        onClick={onClose}
      >
        <Icon name="panel" size={16} className={styles.sidebarPanelIcon} />
      </button>
      <div className={styles.sidebarContent}>
        {/* Reserve the top row for the absolutely positioned collapse button. */}
        <div className={styles.sidebarHeader} aria-hidden="true" />

        <div
          className={clsx(styles.modeSwitch, !isAdmin && styles.modeSwitchSingle)}
          role="tablist"
          aria-label="模式"
        >
          {isAdmin ? (
            <button
              type="button"
              role="tab"
              aria-selected={page === 'work' && mode === 'chat'}
              className={clsx(
                styles.modeButton,
                page === 'work' && mode === 'chat' && styles.modeButtonActive,
              )}
              title={adminUnlocked ? '打开 Chat' : 'Chat 需要管理员 Passkey 解锁'}
              aria-label={adminUnlocked ? 'Chat' : 'Chat（需要管理员 Passkey 解锁）'}
              onClick={() => onModeChange('chat')}
            >
              <Icon name="chat" />
              <span className={styles.sidebarLabel}>Chat</span>
            </button>
          ) : null}
          <button
            type="button"
            role="tab"
            aria-selected={page === 'work' && mode === 'work'}
            className={clsx(
              styles.modeButton,
              page === 'work' && mode === 'work' && styles.modeButtonActive,
            )}
            onClick={() => onModeChange('work')}
          >
            <Icon name="work" />
            <span className={styles.sidebarLabel}>Work</span>
          </button>
        </div>

        {mode === 'work' && (
          <nav className={styles.managementNav} aria-label="管理">
            <button
              type="button"
              className={styles.sidebarNewConversation}
              title={selectedRepositoryId ? '新建会话' : '请先选择仓库'}
              onClick={onNewTask}
              disabled={!selectedRepositoryId}
            >
              <Icon name="new-chat" className={styles.sidebarNewIcon} />
              <span className={styles.sidebarLabel}>新建会话</span>
            </button>
            <button
              type="button"
              className={styles.navButton}
              aria-current={page === 'tasks' ? 'page' : undefined}
              onClick={onOpenTasks}
            >
              <Icon name="inbox" />
              <span className={styles.sidebarLabel}>我的任务</span>
            </button>
            <button
              type="button"
              className={styles.navButton}
              aria-current={page === 'organization' ? 'page' : undefined}
              onClick={onOpenOrganization}
            >
              <Icon name="users" />
              <span className={styles.sidebarLabel}>团队动态</span>
            </button>
            <button
              type="button"
              className={styles.navButton}
              aria-current={page === 'repositories' ? 'page' : undefined}
              onClick={onOpenRepositories}
            >
              <Icon name="repository" />
              <span className={styles.sidebarLabel}>仓库</span>
            </button>
            {isAdmin ? (
              <button
                type="button"
                className={styles.navButton}
                aria-current={page === 'superagent' ? 'page' : undefined}
                title={adminUnlocked ? 'SuperAgent 管理' : 'SuperAgent 管理需要管理员 Passkey 解锁'}
                onClick={onOpenSuperagent}
              >
                <Icon name="sparkles" />
                <span className={styles.sidebarLabel}>SuperAgent</span>
              </button>
            ) : null}
          </nav>
        )}

        <div className={styles.sidebarConversationSlot}>
          {mode === 'work' && (
            <SidebarConversations
              repositoryId={selectedRepositoryId}
              conversations={conversations}
              selectedId={page === 'work' && mode === 'work' ? selectedConversationId : null}
              status={conversationsStatus}
              error={conversationsError}
              hasMore={conversationsHasMore}
              moreStatus={conversationsMoreStatus}
              moreError={conversationsMoreError}
              taskCommandBusy={taskCommandBusy}
              onSelect={onSelectConversation}
              onRetry={onReloadConversations}
              onLoadMore={onLoadMoreConversations}
              onOpenDetails={onOpenConversationDetails}
              onTaskCommand={onConversationTaskCommand}
              onTaskRefresh={onTaskRefresh}
              onSessionLost={onSessionLost}
            />
          )}
        </div>

        <div className={styles.sidebarAccount} aria-label="当前账号">
          <span className={styles.accountAvatar} aria-hidden="true">
            {accountInitial}
          </span>
          <span className={styles.accountText}>
            <strong className={styles.accountName} title={accountName}>
              {accountName}
            </strong>
            <span className={styles.accountRole}>{roleLabel}</span>
          </span>
          <button
            type="button"
            className={styles.accountSwitch}
            title="退出当前账号，返回登录页换号"
            onClick={onSwitchAccount}
          >
            换号
          </button>
        </div>

        <nav className={styles.sidebarNav} aria-label="设置入口">
          <button
            type="button"
            className={styles.navButton}
            aria-label={`切换外观，当前${theme.label}`}
            onClick={() => setThemeMode(theme.next)}
          >
            <Icon name={theme.icon} />
            <span className={styles.sidebarLabel}>外观</span>
            <span className={styles.navButtonValue}>{theme.label}</span>
          </button>
          <button
            type="button"
            className={styles.navButton}
            aria-current={page === 'settings' ? 'page' : undefined}
            onClick={onOpenSettings}
          >
            <Icon name="settings" />
            <span className={styles.sidebarLabel}>设置</span>
          </button>
        </nav>
      </div>
    </aside>
  );
}
