import { useCallback, useEffect, useState, type ReactNode } from 'react';
import { startAuthentication, startRegistration } from '@simplewebauthn/browser';

import type {
  AuthMeData,
  AuthStateData,
  OwnerGithubTokenSummary,
  PasskeyCredentialSummary,
  SessionSummary,
} from '@moyu/contracts';

import { api, ApiClientError } from '../lib/api';
import { describeAuthError, isWebAuthnSupported } from '../lib/errors';
import { Icon, type IconName } from '../components/Icon';
import { useTheme, type ThemeMode } from '../theme/ThemeProvider';
import type { NotificationSettings } from '../lib/activity';
import workspaceStyles from './WorkspaceShell.module.css';
import { ChatAvatars } from './ChatPane';
import { CleanupPanel } from './CleanupPanel';
import { NotificationSettingsSection } from './NotificationSettingsSection';
import type { WorkspaceSettingsSection } from './workspaceRoute';
import styles from './SettingsDialog.module.css';

interface SettingsPageProps {
  me: AuthMeData;
  authState: AuthStateData;
  section: Exclude<WorkspaceSettingsSection, 'superagent'>;
  onSectionChange: (section: WorkspaceSettingsSection) => void;
  notificationSettings: NotificationSettings;
  onNotificationSettingsChange: (settings: NotificationSettings) => void;
  unreadCount: number;
  children?: ReactNode;
  onRefreshMe: () => Promise<void>;
  onLoggedOut: () => Promise<void>;
  onSessionLost: () => void;
}

type SettingsSectionId = Exclude<WorkspaceSettingsSection, 'superagent'>;

const SETTINGS_SECTIONS: Array<{ id: SettingsSectionId; label: string; icon: IconName }> = [
  { id: 'chat', label: '聊天头像', icon: 'chat' },
  { id: 'activity', label: '活动中心', icon: 'bell' },
  { id: 'history', label: '历史搜索', icon: 'search' },
  { id: 'account', label: '账号管理', icon: 'session' },
  { id: 'appearance', label: '外观', icon: 'sun' },
  { id: 'notifications', label: '通知', icon: 'bell' },
  { id: 'cleanup', label: '资源清理', icon: 'trash' },
  { id: 'passkeys', label: 'Passkey 凭据', icon: 'key' },
  { id: 'sessions', label: '浏览器会话', icon: 'session' },
  { id: 'security', label: '安全边界', icon: 'panel' },
];

const ACCOUNT_SECTIONS: readonly SettingsSectionId[] = [
  'account',
  'passkeys',
  'sessions',
  'security',
];

const THEME_OPTIONS: Array<{ mode: ThemeMode; label: string; icon: 'monitor' | 'sun' | 'moon' }> = [
  { mode: 'system', label: '跟随系统', icon: 'monitor' },
  { mode: 'light', label: '浅色', icon: 'sun' },
  { mode: 'dark', label: '深色', icon: 'moon' },
];

function formatDate(value: string | null): string {
  if (!value) {
    return '从未使用';
  }
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? value : date.toLocaleString('zh-CN');
}

function deviceLabel(credential: PasskeyCredentialSummary): string {
  if (credential.deviceType === 'multiDevice') {
    return credential.backedUp ? '多设备 · 已同步' : '多设备';
  }
  if (credential.deviceType === 'singleDevice') {
    return '单设备';
  }
  return '设备类型未知';
}

export function SettingsPage({
  me,
  authState,
  section,
  onSectionChange,
  notificationSettings,
  onNotificationSettingsChange,
  unreadCount,
  children,
  onRefreshMe,
  onLoggedOut,
  onSessionLost,
}: SettingsPageProps) {
  const { mode, setMode } = useTheme();
  const [credentials, setCredentials] = useState<PasskeyCredentialSummary[]>(me.credentials);
  const [sessions, setSessions] = useState<SessionSummary[]>([]);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [label, setLabel] = useState('');
  const [confirmKey, setConfirmKey] = useState<string | null>(null);
  const [adminUnlocked, setAdminUnlocked] = useState(me.adminUnlocked);
  const [verificationRequired, setVerificationRequired] = useState(
    me.owner.loginVerificationRequired,
  );
  const [githubToken, setGithubToken] = useState<OwnerGithubTokenSummary | null>(null);
  const [patInput, setPatInput] = useState('');
  const supported = isWebAuthnSupported();
  const isAccount = ACCOUNT_SECTIONS.includes(section);
  const handleError = useCallback(
    (caught: unknown) => {
      if (caught instanceof ApiClientError && caught.status === 401) {
        onSessionLost();
        return;
      }
      setError(describeAuthError(caught));
    },
    [onSessionLost],
  );

  const reload = useCallback(async () => {
    try {
      const [credentialResult, sessionResult, githubTokenResult] = await Promise.all([
        api.credentials(),
        api.sessions(),
        api.githubToken().catch(() => null),
      ]);
      setCredentials(credentialResult.credentials);
      setSessions(sessionResult.sessions);
      if (githubTokenResult) setGithubToken(githubTokenResult.githubToken);
    } catch (caught) {
      handleError(caught);
    }
  }, [handleError]);

  useEffect(() => {
    setAdminUnlocked(me.adminUnlocked);
  }, [me.adminUnlocked]);

  useEffect(() => {
    if (!isAccount) return;
    void (async () => {
      setLoading(true);
      await reload();
      setLoading(false);
    })();
  }, [isAccount, reload]);

  async function addPasskey() {
    setBusy('add');
    setError(null);
    setNotice(null);
    try {
      const options = await api.registrationOptions(label.trim() || undefined);
      const response = await startRegistration({ optionsJSON: options.optionsJSON as never });
      await api.verifyRegistration(
        options.ceremonyId,
        response as unknown as Record<string, unknown>,
      );
      setLabel('');
      setNotice('新的 Passkey 已登记。');
      await onRefreshMe();
      await reload();
    } catch (caught) {
      handleError(caught);
    } finally {
      setBusy(null);
    }
  }

  async function revokeCredential(credential: PasskeyCredentialSummary) {
    if (confirmKey !== `credential:${credential.id}`) {
      setConfirmKey(`credential:${credential.id}`);
      return;
    }
    setBusy(`credential:${credential.id}`);
    setError(null);
    try {
      await api.revokeCredential(credential.id);
      setNotice('Passkey 已撤销，相关浏览器会话已同时撤销。');
      setConfirmKey(null);
      await onRefreshMe();
      await reload();
    } catch (caught) {
      handleError(caught);
    } finally {
      setBusy(null);
    }
  }

  async function revokeSession(session: SessionSummary) {
    if (confirmKey !== `session:${session.id}`) {
      setConfirmKey(`session:${session.id}`);
      return;
    }
    setBusy(`session:${session.id}`);
    setError(null);
    try {
      await api.revokeSession(session.id);
      setNotice('浏览器会话已撤销；对应的 SSE 连接会立即关闭。');
      setConfirmKey(null);
      await reload();
    } catch (caught) {
      handleError(caught);
    } finally {
      setBusy(null);
    }
  }

  async function logout() {
    setBusy('logout');
    setError(null);
    try {
      // The shell owns logout: it revokes the session, clears this account's
      // drafts and attachment drafts, then returns to the login page.
      await onLoggedOut();
    } catch (caught) {
      handleError(caught);
    } finally {
      setBusy(null);
    }
  }

  async function unlockAdmin() {
    setBusy('admin-unlock');
    setError(null);
    setNotice(null);
    try {
      const options = await api.adminUnlockOptions();
      const response = await startAuthentication({ optionsJSON: options.optionsJSON as never });
      const result = await api.verifyAdminUnlock(
        options.ceremonyId,
        response as unknown as Record<string, unknown>,
      );
      setAdminUnlocked(result.unlocked);
      setNotice('管理员设置已解锁，仅对当前浏览器会话有效。');
      await onRefreshMe();
    } catch (caught) {
      handleError(caught);
    } finally {
      setBusy(null);
    }
  }

  async function lockAdmin() {
    setBusy('admin-lock');
    setError(null);
    try {
      await api.lockAdmin();
      setAdminUnlocked(false);
      setNotice('管理员设置已重新锁定。');
      await onRefreshMe();
    } catch (caught) {
      handleError(caught);
    } finally {
      setBusy(null);
    }
  }

  async function toggleVerification(next: boolean) {
    setBusy('verification');
    setError(null);
    setNotice(null);
    try {
      const result = await api.setLoginVerification(next);
      setVerificationRequired(result.loginVerificationRequired);
      if (result.signedOut) {
        onSessionLost();
        return;
      }
      setNotice(
        next
          ? '已开启登录验证；此前仅凭名字建立的会话已撤销。'
          : '已关闭登录验证；现在输入账号名即可登录。',
      );
      await onRefreshMe();
    } catch (caught) {
      handleError(caught);
    } finally {
      setBusy(null);
    }
  }

  async function saveGithubPat() {
    const trimmed = patInput.trim();
    if (!trimmed) return;
    setBusy('github-token-save');
    setError(null);
    setNotice(null);
    try {
      const result = await api.saveGithubToken(trimmed);
      setGithubToken(result.githubToken);
      setPatInput('');
      setNotice(
        `已绑定 GitHub 账号 @${result.githubToken.githubLogin ?? ''}，之后你发布的 Issue 将由你本人账号创建。`,
      );
    } catch (caught) {
      handleError(caught);
    } finally {
      setBusy(null);
    }
  }

  async function removeGithubPat() {
    setBusy('github-token-delete');
    setError(null);
    setNotice(null);
    try {
      const result = await api.deleteGithubToken();
      setGithubToken(result.githubToken);
      setNotice('已解绑 GitHub 个人令牌。');
    } catch (caught) {
      handleError(caught);
    } finally {
      setBusy(null);
    }
  }

  const isAdmin = me.owner.role === 'admin';
  // Chat profile endpoints require an administrator session that is also
  // Passkey-unlocked. Members never see this section, not even as a dead tab.
  const chatAvailable = isAdmin && adminUnlocked;
  const visibleSections = SETTINGS_SECTIONS.filter((row) => row.id !== 'chat' || chatAvailable);
  const activeSection = visibleSections.find((row) => row.id === section) ?? visibleSections[0]!;

  return (
    <>
      <header className={workspaceStyles.pageHeader}>
        <h1>设置</h1>
      </header>
      <nav className={workspaceStyles.pageTabs} aria-label="设置分区">
        {visibleSections
          .filter((row) => !ACCOUNT_SECTIONS.slice(1).includes(row.id))
          .map((row) => (
            <button
              key={row.id}
              type="button"
              aria-current={row.id === (isAccount ? 'account' : section) ? 'page' : undefined}
              onClick={() => onSectionChange(row.id)}
            >
              <Icon name={row.icon} size={16} />
              {row.label}
              {row.id === 'activity' &&
              notificationSettings.showActivityBadge &&
              unreadCount > 0 ? (
                <span
                  className={workspaceStyles.activityDot}
                  role="img"
                  aria-label={`${unreadCount} 条未读活动`}
                />
              ) : null}
            </button>
          ))}
      </nav>
      {isAccount ? (
        <nav className={styles.accountNav} aria-label="账号管理">
          {SETTINGS_SECTIONS.filter((row) => ACCOUNT_SECTIONS.includes(row.id)).map((row) => (
            <button
              key={row.id}
              type="button"
              className={styles.secondaryButton}
              aria-current={row.id === section ? 'page' : undefined}
              onClick={() => onSectionChange(row.id)}
            >
              {row.id === 'account' ? '账号信息' : row.label}
            </button>
          ))}
        </nav>
      ) : null}
      <div className={styles.options}>
        <h2 className={workspaceStyles.pageSectionTitle}>{activeSection.label}</h2>
        {children}
        {section === 'chat' && chatAvailable ? <ChatAvatars onSessionLost={onSessionLost} /> : null}
        {section === 'chat' && !chatAvailable ? (
          <p className={styles.muted}>聊天头像仅对已解锁的管理员开放。</p>
        ) : null}
        {section === 'account' ? (
          <>
            <section className={styles.section} aria-labelledby="account-heading">
              <div className={styles.sectionHeading}>
                <h3 id="account-heading">账号信息</h3>
                <p>团队动作以服务端会话解析出的 MoYu 账号为准。</p>
              </div>
              <dl className={styles.facts}>
                <div>
                  <dt>账号名</dt>
                  <dd>{me.owner.loginName ?? me.owner.displayName}</dd>
                </div>
                <div>
                  <dt>角色</dt>
                  <dd>{me.owner.role === 'admin' ? '管理员（sutrasky）' : '开发成员'}</dd>
                </div>
                <div>
                  <dt>当前登录方式</dt>
                  <dd>{me.session.authMethod === 'passkey' ? 'Passkey' : '账号名'}</dd>
                </div>
              </dl>
              <div>
                <button
                  type="button"
                  className={styles.dangerButton}
                  disabled={busy === 'logout'}
                  onClick={() => void logout()}
                >
                  <Icon name="logout" size={15} />
                  退出登录
                </button>
              </div>
            </section>

            <section className={styles.section} aria-labelledby="github-pat-heading">
              <div className={styles.sectionHeading}>
                <h3 id="github-pat-heading">GitHub 发 Issue 令牌（Fine-grained PAT）</h3>
                <p>
                  用于以你本人的 GitHub 账号发布组织共享仓库的 Issue（PR
                  创建、审查检查与合并仍由组织机器人执行）。在 GitHub 创建 Fine-grained PAT
                  时，只需选择目标组织仓库并授予 <code>Issues: Read and write</code> 权限。
                </p>
              </div>
              <dl className={styles.facts}>
                <div>
                  <dt>绑定状态</dt>
                  <dd>
                    {githubToken?.configured
                      ? `已绑定 @${githubToken.githubLogin ?? 'unknown'}（${githubToken.tokenPreview ?? ''}）`
                      : '未绑定'}
                  </dd>
                </div>
                {githubToken?.updatedAt ? (
                  <div>
                    <dt>最近更新</dt>
                    <dd>{formatDate(githubToken.updatedAt)}</dd>
                  </div>
                ) : null}
              </dl>
              <div className={styles.addRow}>
                <input
                  type="password"
                  className={styles.input}
                  value={patInput}
                  onChange={(event) => setPatInput(event.target.value)}
                  placeholder="粘贴 github_pat_...（保存后仅加密存储，不再明文显示）"
                  autoComplete="off"
                  aria-label="GitHub Fine-grained PAT"
                />
                <button
                  type="button"
                  className={styles.primaryButton}
                  disabled={busy === 'github-token-save' || patInput.trim().length < 10}
                  onClick={() => void saveGithubPat()}
                >
                  <Icon name="key" size={15} />
                  {busy === 'github-token-save'
                    ? '正在验证…'
                    : githubToken?.configured
                      ? '更新令牌'
                      : '验证并绑定'}
                </button>
                {githubToken?.configured ? (
                  <button
                    type="button"
                    className={styles.dangerButton}
                    disabled={busy === 'github-token-delete'}
                    onClick={() => void removeGithubPat()}
                  >
                    {busy === 'github-token-delete' ? '正在解绑…' : '解绑'}
                  </button>
                ) : null}
              </div>
            </section>

            <section className={styles.section} aria-labelledby="verification-heading">
              <div className={styles.sectionHeading}>
                <h3 id="verification-heading">登录验证</h3>
                <p>
                  未开启时，输入账号名即可进入工作台。开启后必须使用设备 Passkey
                  登录，现有仅凭名字建立的会话会被撤销。
                </p>
              </div>
              <dl className={styles.facts}>
                <div>
                  <dt>当前状态</dt>
                  <dd>
                    {verificationRequired ? '已开启：必须使用 Passkey' : '未开启：账号名直接登录'}
                  </dd>
                </div>
              </dl>
              <button
                type="button"
                className={styles.secondaryButton}
                disabled={
                  busy === 'verification' ||
                  (verificationRequired
                    ? me.session.authMethod !== 'passkey'
                    : credentials.length === 0)
                }
                title={
                  verificationRequired && me.session.authMethod !== 'passkey'
                    ? '请先用 Passkey 登录再关闭验证'
                    : credentials.length === 0
                      ? '先用服务器一次性绑定码登记一个 Passkey'
                      : undefined
                }
                onClick={() => void toggleVerification(!verificationRequired)}
              >
                <Icon name="key" size={15} />
                {busy === 'verification'
                  ? '正在更新…'
                  : verificationRequired
                    ? '关闭登录验证'
                    : '开启登录验证'}
              </button>
              {credentials.length === 0 ? (
                <p className={styles.muted}>
                  首次启用需要由服务器生成指向本账号的一次性绑定码，再打开绑定页面完成登记。
                </p>
              ) : null}
            </section>

            {me.owner.role === 'admin' ? (
              <section className={styles.section} aria-labelledby="admin-unlock-heading">
                <div className={styles.sectionHeading}>
                  <h3 id="admin-unlock-heading">管理员解锁</h3>
                  <p>
                    Superagent 管理设置需要先用原管理员 Passkey
                    解锁。解锁状态只属于当前浏览器会话，退出或换号后重新锁定。
                  </p>
                </div>
                <dl className={styles.facts}>
                  <div>
                    <dt>当前状态</dt>
                    <dd>{adminUnlocked ? '已解锁' : '已锁定'}</dd>
                  </div>
                </dl>
                {adminUnlocked ? (
                  <button
                    type="button"
                    className={styles.secondaryButton}
                    disabled={busy === 'admin-lock'}
                    onClick={() => void lockAdmin()}
                  >
                    <Icon name="key" size={15} />
                    {busy === 'admin-lock' ? '正在锁定…' : '重新锁定管理员设置'}
                  </button>
                ) : (
                  <button
                    type="button"
                    className={styles.secondaryButton}
                    disabled={!supported || busy === 'admin-unlock' || credentials.length === 0}
                    title={
                      credentials.length === 0
                        ? '先用服务器绑定码登记管理员 Passkey'
                        : '使用管理员 Passkey 解锁管理设置'
                    }
                    onClick={() => void unlockAdmin()}
                  >
                    <Icon name="key" size={15} />
                    {busy === 'admin-unlock' ? '等待认证器…' : '用 Passkey 解锁管理员设置'}
                  </button>
                )}
              </section>
            ) : null}
          </>
        ) : null}
        {section === 'appearance' ? (
          <section className={styles.section} aria-labelledby="theme-heading">
            <div className={styles.sectionHeading}>
              <h3 id="theme-heading">外观</h3>
              <p>沿用固定版本的 Harness design tokens；支持跟随系统、浅色与深色。</p>
            </div>
            <div className={styles.themeRow} role="group" aria-label="主题">
              {THEME_OPTIONS.map((option) => (
                <button
                  key={option.mode}
                  type="button"
                  className={option.mode === mode ? styles.themeActive : styles.themeButton}
                  aria-pressed={option.mode === mode}
                  onClick={() => setMode(option.mode)}
                >
                  <Icon name={option.icon} />
                  {option.label}
                </button>
              ))}
            </div>
          </section>
        ) : null}
        {section === 'notifications' ? (
          <NotificationSettingsSection
            settings={notificationSettings}
            onChange={onNotificationSettingsChange}
          />
        ) : null}
        {section === 'cleanup' ? <CleanupPanel onSessionLost={onSessionLost} /> : null}
        {section === 'passkeys' ? (
          <section className={styles.section} aria-labelledby="passkeys-heading">
            <div className={styles.sectionHeading}>
              <h3 id="passkeys-heading">Passkey 凭据</h3>
              <p>
                当前 RP ID <code>{authState.rpId}</code>，共 {credentials.length}{' '}
                个可用凭据。至少保留一个。
              </p>
            </div>

            <ul className={styles.list}>
              {credentials.map((credential) => {
                const isConfirming = confirmKey === `credential:${credential.id}`;
                const isLast = credentials.length <= 1;
                return (
                  <li key={credential.id} className={styles.listItem}>
                    <span className={styles.listIcon}>
                      <Icon name="key" />
                    </span>
                    <div className={styles.listText}>
                      <strong>{credential.label || '未命名 Passkey'}</strong>
                      <span>
                        {deviceLabel(credential)} · 创建于 {formatDate(credential.createdAt)}
                      </span>
                      <span>最近使用：{formatDate(credential.lastUsedAt)}</span>
                    </div>
                    <button
                      type="button"
                      className={isConfirming ? styles.dangerConfirm : styles.dangerButton}
                      disabled={isLast || busy === `credential:${credential.id}`}
                      title={isLast ? '不能撤销最后一个可用凭据' : '撤销此 Passkey'}
                      onClick={() => void revokeCredential(credential)}
                    >
                      {isConfirming ? '确认撤销' : '撤销'}
                    </button>
                  </li>
                );
              })}
            </ul>

            <div className={styles.addRow}>
              <input
                className={styles.input}
                value={label}
                onChange={(event) => setLabel(event.target.value)}
                placeholder="新 Passkey 标签（可选）"
                maxLength={80}
                aria-label="新 Passkey 标签"
              />
              <button
                type="button"
                className={styles.primaryButton}
                disabled={!supported || busy === 'add'}
                title={supported ? '登记新的 Passkey' : '当前浏览器不支持 WebAuthn'}
                onClick={() => void addPasskey()}
              >
                <Icon name="plus" />
                {busy === 'add' ? '等待认证器…' : '添加 Passkey'}
              </button>
            </div>
          </section>
        ) : null}
        {section === 'sessions' ? (
          <section className={styles.section} aria-labelledby="sessions-heading">
            <div className={styles.sectionHeading}>
              <h3 id="sessions-heading">浏览器会话</h3>
              <p>登录长期保持；撤销会立即断开该会话的 SSE 并阻止受保护资源访问。</p>
            </div>
            {loading ? (
              <p className={styles.muted}>正在读取会话…</p>
            ) : (
              <ul className={styles.list}>
                {sessions.map((session) => {
                  const isConfirming = confirmKey === `session:${session.id}`;
                  return (
                    <li key={session.id} className={styles.listItem}>
                      <span className={styles.listIcon}>
                        <Icon name="session" />
                      </span>
                      <div className={styles.listText}>
                        <strong>
                          {session.current ? '当前浏览器' : '其他浏览器'}
                          {session.current ? <span className={styles.badge}>当前</span> : null}
                        </strong>
                        <span className={styles.ellipsis}>
                          {session.userAgent || '未知 User-Agent'}
                        </span>
                        <span>
                          最近活动 {formatDate(session.lastUsedAt)} · 有效至{' '}
                          {formatDate(session.expiresAt)}
                        </span>
                      </div>
                      {session.current ? (
                        <button
                          type="button"
                          className={styles.dangerButton}
                          disabled={busy === 'logout'}
                          onClick={() => void logout()}
                        >
                          退出
                        </button>
                      ) : (
                        <button
                          type="button"
                          className={isConfirming ? styles.dangerConfirm : styles.dangerButton}
                          disabled={busy === `session:${session.id}`}
                          onClick={() => void revokeSession(session)}
                        >
                          {isConfirming ? '确认撤销' : '撤销'}
                        </button>
                      )}
                    </li>
                  );
                })}
              </ul>
            )}
          </section>
        ) : null}
        {section === 'security' ? (
          <section className={styles.section} aria-labelledby="security-heading">
            <div className={styles.sectionHeading}>
              <h3 id="security-heading">安全边界</h3>
              <p>
                所有 Passkey 仅登记在 <code>{authState.origin}</code>。会话 Cookie 为
                HttpOnly、SameSite=Lax， 服务端只保存令牌摘要。
              </p>
            </div>
            <dl className={styles.facts}>
              <div>
                <dt>当前账号</dt>
                <dd>{me.owner.loginName ?? me.owner.displayName}</dd>
              </div>
              <div>
                <dt>当前会话</dt>
                <dd title={me.session.id}>{me.session.id}</dd>
              </div>
              <div>
                <dt>会话有效期</dt>
                <dd>{formatDate(me.session.expiresAt)}</dd>
              </div>
            </dl>
          </section>
        ) : null}

        {isAccount && error ? (
          <p className={styles.error} role="alert">
            {error}
          </p>
        ) : null}
        {isAccount && notice ? (
          <p className={styles.notice} role="status">
            {notice}
          </p>
        ) : null}
      </div>
    </>
  );
}
