import clsx from 'clsx';

import type { ConversationSummary } from '@moyu/contracts';

import { Icon } from '../components/Icon';
import { useTheme } from '../theme/ThemeProvider';
import styles from './WorkspaceShell.module.css';

const THEME_CYCLE = {
  system: { label: '跟随系统', icon: 'monitor', next: 'light' },
  light: { label: '浅色', icon: 'sun', next: 'dark' },
  dark: { label: '深色', icon: 'moon', next: 'system' },
} as const;

type Mode = 'work' | 'chat';
type LoadStatus = 'idle' | 'loading' | 'ready' | 'error';

interface SidebarProps {
  mode: Mode;
  onModeChange: (mode: Mode) => void;
  selectedRepositoryId: string | null;
  page: 'work' | 'repositories' | 'superagent' | 'settings';
  conversations: ConversationSummary[];
  conversationsStatus: LoadStatus;
  conversationsError: string | null;
  conversationsHasMore: boolean;
  conversationsMoreStatus: 'idle' | 'loading' | 'error';
  conversationsMoreError: string | null;
  onLoadMoreConversations: () => void;
  selectedConversationId: string | null;
  onSelectConversation: (id: string) => void;
  onReloadConversations: () => void;
  onNewTask: () => void;
  onOpenRepositories: () => void;
  onOpenSuperagent: () => void;
  onOpenSettings: () => void;
  collapsed: boolean;
  onToggle: () => void;
  mobileOpen: boolean;
  onClose: () => void;
}

export function Sidebar({
  mode,
  onModeChange,
  selectedRepositoryId,
  page,
  conversations,
  conversationsStatus,
  conversationsError,
  conversationsHasMore,
  conversationsMoreStatus,
  conversationsMoreError,
  onLoadMoreConversations,
  selectedConversationId,
  onSelectConversation,
  onReloadConversations,
  onNewTask,
  onOpenRepositories,
  onOpenSuperagent,
  onOpenSettings,
  collapsed,
  onToggle,
  mobileOpen,
  onClose,
}: SidebarProps) {
  const { mode: themeMode, setMode: setThemeMode } = useTheme();
  const theme = THEME_CYCLE[themeMode];

  return (
    <aside
      className={clsx(styles.sidebar, mobileOpen && styles.sidebarOpen)}
      aria-label="工作台导航"
    >
      <div className={styles.sidebarHeader}>
        <div className={styles.sidebarBrand}>
          <span className={styles.sidebarBrandMark} aria-hidden="true">
            Mo
          </span>
          <strong>MoYu</strong>
        </div>
        <button
          type="button"
          className={styles.sidebarToggle}
          aria-label={collapsed ? '展开侧边栏' : '收起侧边栏'}
          aria-expanded={!collapsed}
          title={collapsed ? '展开侧边栏' : '收起侧边栏'}
          onClick={onToggle}
        >
          <span className={styles.sidebarRailMark} aria-hidden="true">
            Mo
          </span>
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
      </div>

      <div className={styles.modeSwitch} role="tablist" aria-label="模式">
        <button
          type="button"
          role="tab"
          aria-selected={page === 'work' && mode === 'chat'}
          className={clsx(
            styles.modeButton,
            page === 'work' && mode === 'chat' && styles.modeButtonActive,
          )}
          onClick={() => onModeChange('chat')}
        >
          <Icon name="chat" />
          <span className={styles.sidebarLabel}>Chat</span>
        </button>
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
          aria-current={page === 'repositories' ? 'page' : undefined}
          onClick={onOpenRepositories}
        >
          <Icon name="repository" />
          <span className={styles.sidebarLabel}>仓库</span>
        </button>
        <button
          type="button"
          className={styles.navButton}
          aria-current={page === 'superagent' ? 'page' : undefined}
          onClick={onOpenSuperagent}
        >
          <Icon name="sparkles" />
          <span className={styles.sidebarLabel}>SuperAgent</span>
        </button>
      </nav>

      <section className={styles.sidebarSection} aria-labelledby="conversation-heading">
        <div className={styles.sectionHeading}>
          <h2 id="conversation-heading">会话</h2>
        </div>

        <div className={styles.conversationScroll}>
          {!selectedRepositoryId ? (
            <p className={styles.sectionHint}>先选择仓库，再查看该仓库的会话。</p>
          ) : conversationsStatus === 'loading' && conversations.length === 0 ? (
            <p className={styles.sectionHint}>正在读取会话…</p>
          ) : conversationsStatus === 'error' ? (
            <div className={styles.sectionError}>
              <p>{conversationsError ?? '会话列表不可用'}</p>
              <button type="button" className={styles.textButton} onClick={onReloadConversations}>
                重试
              </button>
            </div>
          ) : conversations.length === 0 ? (
            <div className={styles.emptyList}>
              <Icon name="task" />
              <p>还没有任务会话</p>
              <span>新建任务后，会话会按仓库汇总在这里。</span>
            </div>
          ) : (
            <ul className={styles.conversationList}>
              {conversations.map((conversation) => {
                return (
                  <li key={conversation.id}>
                    <button
                      type="button"
                      className={clsx(
                        styles.conversationItem,
                        page === 'work' &&
                          mode === 'work' &&
                          conversation.id === selectedConversationId &&
                          styles.conversationItemActive,
                      )}
                      onClick={() => onSelectConversation(conversation.id)}
                      aria-current={
                        page === 'work' &&
                        mode === 'work' &&
                        conversation.id === selectedConversationId
                          ? 'true'
                          : undefined
                      }
                      data-conversation-id={conversation.id}
                    >
                      <Icon name="chat" size={14} />
                      <span className={styles.conversationTitle}>
                        {conversation.title ?? '未命名任务'}
                      </span>
                    </button>
                  </li>
                );
              })}
            </ul>
          )}

          {conversationsHasMore || conversationsMoreStatus === 'error' ? (
            <div className={styles.sectionMore}>
              {conversationsMoreStatus === 'error' ? (
                <>
                  <p>{conversationsMoreError ?? '加载更多任务失败'}</p>
                  <button
                    type="button"
                    className={styles.textButton}
                    onClick={onLoadMoreConversations}
                  >
                    重试
                  </button>
                </>
              ) : (
                <button
                  type="button"
                  className={styles.textButton}
                  onClick={onLoadMoreConversations}
                  disabled={conversationsMoreStatus === 'loading'}
                >
                  {conversationsMoreStatus === 'loading' ? '正在加载更多任务…' : '加载更多任务'}
                </button>
              )}
            </div>
          ) : null}
        </div>
      </section>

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
    </aside>
  );
}
