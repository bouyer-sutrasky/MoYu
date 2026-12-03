import { useState, type FormEvent } from 'react';
import { startAuthentication } from '@simplewebauthn/browser';

import type { AuthStateData } from '@moyu/contracts';

import { api } from '../lib/api';
import { describeAuthError, isWebAuthnSupported } from '../lib/errors';
import { Icon } from '../components/Icon';
import styles from './AuthPage.module.css';

interface LoginPageProps {
  authState: AuthStateData;
  onAuthenticated: () => Promise<void>;
}

/**
 * Fixed-account login. The page intentionally shows only a name field: no
 * roster, no suggestions and no autocomplete. When the account enabled login
 * verification, the server answers with that account's WebAuthn challenge and
 * the browser asks the device for a passkey.
 */
export function LoginPage({ authState, onAuthenticated }: LoginPageProps) {
  const [loginName, setLoginName] = useState('');
  const [busy, setBusy] = useState(false);
  const [passkeyPrompt, setPasskeyPrompt] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const supported = isWebAuthnSupported();

  async function submit(event: FormEvent) {
    event.preventDefault();
    const name = loginName.trim();
    if (!name) {
      return;
    }
    setBusy(true);
    setPasskeyPrompt(false);
    setError(null);
    try {
      const result = await api.accountLogin(name);
      if (result.status === 'passkey_required') {
        if (!supported) {
          setError('该账号已开启登录验证，但当前浏览器不支持 WebAuthn。');
          return;
        }
        setPasskeyPrompt(true);
        const response = await startAuthentication({
          optionsJSON: result.optionsJSON as never,
        });
        await api.verifyAccountLogin(
          result.ceremonyId,
          response as unknown as Record<string, unknown>,
        );
      }
      await onAuthenticated();
    } catch (caught) {
      setError(describeAuthError(caught));
    } finally {
      setBusy(false);
      setPasskeyPrompt(false);
    }
  }

  return (
    <main className={styles.page}>
      <section className={styles.card} aria-labelledby="login-title">
        <div className={styles.brandRow}>
          <span className={styles.mark} aria-hidden="true" />
          <div>
            <p className={styles.eyebrow}>MoYu · 组织工作台</p>
            <p className={styles.phase}>阶段 1 · 五个固定账号</p>
          </div>
        </div>

        <h1 id="login-title" className={styles.title}>
          输入账号名登录
        </h1>
        <p className={styles.lead}>
          使用组织分配的账号名进入工作台。开启登录验证的账号会继续唤起设备 Passkey。
        </p>

        <form className={styles.form} onSubmit={(event) => void submit(event)}>
          <label className={styles.fieldLabel} htmlFor="login-name">
            账号名
          </label>
          <input
            id="login-name"
            className={styles.input}
            value={loginName}
            onChange={(event) => setLoginName(event.target.value)}
            placeholder="输入账号名"
            autoComplete="off"
            autoCapitalize="none"
            spellCheck={false}
            maxLength={64}
            autoFocus
            required
          />
          <button
            type="submit"
            className={styles.primary}
            disabled={busy || loginName.trim().length === 0}
          >
            <Icon name="key" />
            {passkeyPrompt ? '等待设备 Passkey…' : busy ? '正在登录…' : '进入工作台'}
          </button>
        </form>

        {error ? (
          <p className={styles.error} role="alert">
            {error}
          </p>
        ) : null}

        <p className={styles.hint}>
          {authState.accountsEnabled
            ? '账号名不区分大小写与首尾空白。未在名单或已停用的账号不能建立会话。'
            : '当前部署尚未开放五账号入口，只有管理员可以登录；阶段 2 就绪后由运维开启。'}
        </p>
      </section>
    </main>
  );
}
