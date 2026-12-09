import { useEffect, useRef, useState } from 'react';

import type {
  ModelSelection,
  OwnerGithubTokenSummary,
  PublicationSummary,
  RepositorySummary,
} from '@moyu/contracts';

import { api, ApiClientError } from '../lib/api';
import { describeApiError } from '../lib/errors';
import {
  clearManualPublicationDraft,
  loadManualPublicationDraft,
  loadPublicationRequest,
  removePublicationRequest,
  saveManualPublicationDraft,
  savePublicationRequest,
  type PersistedPublicationRequest,
} from '../lib/publicationRequests';
import { loadTaskDraft, removeTaskDraft, saveTaskDraft } from '../lib/taskDrafts';
import styles from './WorkspaceShell.module.css';

interface PublicationDialogProps {
  /** The bound organisation target and its publishing identity. */
  organization: {
    id: string;
    displayName: string;
    publisher: { configured: boolean; login: string | null };
  };
  repository: RepositorySummary;
  ownerId: string;
  /** Set when publishing from a private 先讨论 task. */
  sourceConversationId?: string | null;
  initialTitle: string;
  initialBody: string;
  baseBranch: string;
  model: ModelSelection | null;
  /** An earlier request from this discussion, so a reopen shows its real state. */
  existing: PublicationSummary | null;
  onClose: () => void;
  onPublished: (publication: PublicationSummary) => void;
  /** Keeps the parent's banner consistent with what this dialog learned. */
  onStatus?: (publication: PublicationSummary) => void;
  onSessionLost: () => void;
}

type Phase = 'editing' | 'busy' | 'confirming';

function newRequestId(): string {
  return typeof crypto.randomUUID === 'function' ? crypto.randomUUID() : `${Date.now()}`;
}

/**
 * The confirmed publish snapshot. The request id and snapshot are persisted
 * before the first network call; after a refresh the dialog reconciles the same
 * id instead of creating a second Issue. Only the explicit button sends it, and
 * only a confirmed failure offers a rewrite.
 */
export function PublicationDialog({
  organization,
  repository,
  ownerId,
  sourceConversationId,
  initialTitle,
  initialBody,
  baseBranch,
  model,
  existing,
  onClose,
  onPublished,
  onStatus,
  onSessionLost,
}: PublicationDialogProps) {
  const sourceId = sourceConversationId ?? null;
  const persisted = loadPublicationRequest(ownerId, repository.id, sourceId);
  const taskDraft = loadTaskDraft(ownerId, repository.id);
  const manualDraft = sourceId
    ? loadManualPublicationDraft(ownerId, repository.id, sourceId)
    : null;
  const explicitPublished = existing?.state === 'published';
  // A completed request must not hijack the next requirement's preview. Only an
  // explicit success page (parent passed the published row) or an unresolved
  // request keeps the old id; a fresh direct preview starts a new one.
  const usablePersisted =
    persisted && (persisted.state !== 'published' || explicitPublished) ? persisted : null;
  const useTaskDraft = sourceId === null && !usablePersisted;
  const [title, setTitle] = useState(
    usablePersisted?.title ??
      manualDraft?.title ??
      (useTaskDraft && taskDraft?.title?.trim() ? taskDraft.title : initialTitle),
  );
  const [body, setBody] = useState(
    usablePersisted?.body ??
      manualDraft?.body ??
      (useTaskDraft && taskDraft?.body?.trim() ? taskDraft.body : initialBody),
  );
  const [publication, setPublication] = useState<PublicationSummary | null>(existing ?? null);
  const [phase, setPhase] = useState<Phase>(
    existing?.state === 'publishing' ? 'confirming' : 'editing',
  );
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [unconfirmed, setUnconfirmed] = useState(false);
  const [loadingDraft, setLoadingDraft] = useState(
    Boolean(sourceConversationId) && !usablePersisted && !manualDraft && !explicitPublished,
  );
  const [githubToken, setGithubToken] = useState<OwnerGithubTokenSummary | null>(null);
  const [loadingGithubToken, setLoadingGithubToken] = useState(true);
  const announcedRef = useRef(false);
  const submittedRef = useRef(false);
  const createdAtRef = useRef(usablePersisted?.createdAt ?? new Date().toISOString());
  const clientRequestId = useRef(usablePersisted?.clientRequestId ?? newRequestId());
  const settleRef = useRef<(next: PublicationSummary) => void>(() => undefined);

  const settlePublication = (next: PublicationSummary) => {
    setPublication(next);
    if (next.state === 'failed') setError(next.error ?? '发布失败');
    onStatus?.(next);
    const record: PersistedPublicationRequest = {
      clientRequestId: clientRequestId.current,
      title,
      body,
      baseBranch,
      model,
      sourceConversationId: sourceId,
      publicationId: next.id,
      state:
        next.state === 'published'
          ? 'published'
          : next.state === 'failed'
            ? 'failed'
            : 'publishing',
      createdAt: createdAtRef.current,
      updatedAt: new Date().toISOString(),
    };
    const previous = loadPublicationRequest(ownerId, repository.id, sourceId);
    const unchanged =
      previous &&
      previous.state === record.state &&
      previous.title === record.title &&
      previous.body === record.body &&
      previous.baseBranch === record.baseBranch &&
      previous.model === record.model &&
      previous.publicationId === record.publicationId;
    if (!unchanged) savePublicationRequest(ownerId, repository.id, record);
    if (next.state === 'published' && sourceId === null) {
      // A direct snapshot is finished; the next requirement must get its own
      // request id and an empty draft instead of reopening the old success.
      removePublicationRequest(ownerId, repository.id, null);
      removeTaskDraft(ownerId, repository.id);
    }
  };
  settleRef.current = settlePublication;

  // The private discussion may contain several confirmed rounds. The server
  // compiles all of them plus the Superagent conclusion; manual edits already in
  // the task draft always win.
  useEffect(() => {
    if (!sourceConversationId) return;
    if (usablePersisted || manualDraft || explicitPublished) {
      setLoadingDraft(false);
      return;
    }
    setLoadingDraft(true);
    let cancelled = false;
    api
      .publicationDraft(sourceConversationId)
      .then((result) => {
        if (cancelled) return;
        if (!taskDraft?.title?.trim()) setTitle(result.draft.title);
        setBody(result.draft.body);
        saveTaskDraft(ownerId, repository.id, {
          title: taskDraft?.title?.trim() ? taskDraft.title : result.draft.title,
          body: result.draft.body,
          entry: 'discuss',
        });
      })
      .catch((caught: unknown) => {
        if (cancelled) return;
        if (caught instanceof ApiClientError && caught.status === 401) {
          onSessionLost();
          return;
        }
        setError(
          caught instanceof ApiClientError && caught.status === 422
            ? caught.message
            : `讨论内容读取失败：${describeApiError(caught)}`,
        );
      })
      .finally(() => {
        if (!cancelled) setLoadingDraft(false);
      });
    return () => {
      cancelled = true;
    };
  }, [
    sourceConversationId,
    usablePersisted,
    manualDraft,
    explicitPublished,
    ownerId,
    repository.id,
    onSessionLost,
  ]);

  // A refresh or a lost response: look for the exact request id before letting
  // the member submit anything. Not finding the row means the server never
  // accepted it, so the same id and snapshot may be sent safely.
  const reconcileRequestId = usablePersisted?.clientRequestId ?? null;
  useEffect(() => {
    if (!reconcileRequestId) return;
    let cancelled = false;
    void (async () => {
      try {
        const result = await api.publications({
          repositoryId: repository.id,
          clientRequestId: reconcileRequestId,
        });
        if (cancelled) return;
        const found = result.publications[0] ?? null;
        if (found) {
          // Same terminal handling as a live publish response: a recovered
          // direct success must also clear its request id and draft.
          settleRef.current(found);
          setPhase(found.state === 'publishing' ? 'confirming' : 'editing');
        }
      } catch (caught) {
        if (cancelled) return;
        if (caught instanceof ApiClientError && caught.status === 401) {
          onSessionLost();
        }
      }
    })();
    return () => {
      cancelled = true;
    };
    // Depend on the stable request id, not the freshly parsed cache object;
    // otherwise a pending/failed row would be queried again after every render.
  }, [reconcileRequestId, repository.id, onSessionLost]);

  const updateTitle = (value: string) => {
    if (loadingDraft) return;
    setTitle(value);
    if (sourceId) {
      saveManualPublicationDraft(ownerId, repository.id, sourceId, { title: value, body });
    }
  };

  const updateBody = (value: string) => {
    if (loadingDraft) return;
    setBody(value);
    if (sourceId) {
      saveManualPublicationDraft(ownerId, repository.id, sourceId, { title, body: value });
    }
  };

  useEffect(() => {
    saveTaskDraft(ownerId, repository.id, {
      title,
      body,
      entry: sourceConversationId ? 'discuss' : 'publish',
    });
  }, [ownerId, repository.id, title, body, sourceConversationId]);

  /** Finishes with this snapshot and lets the next direct request start fresh. */
  const startAnother = () => {
    removePublicationRequest(ownerId, repository.id, sourceId);
    if (sourceId) clearManualPublicationDraft(ownerId, repository.id, sourceId);
    removeTaskDraft(ownerId, repository.id);
    clientRequestId.current = newRequestId();
    createdAtRef.current = new Date().toISOString();
    announcedRef.current = false;
    submittedRef.current = false;
    setPublication(null);
    setTitle('');
    setBody('');
    setError(null);
    setUnconfirmed(false);
    setPhase('editing');
  };

  useEffect(() => {
    if (publication?.state !== 'publishing') return;
    setPhase('confirming');
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const poll = async () => {
      try {
        const result = await api.publication(publication.id);
        if (cancelled) return;
        settlePublication(result.publication);
        if (result.publication.state === 'published') {
          setPhase('editing');
          if (submittedRef.current && !announcedRef.current) {
            announcedRef.current = true;
            onPublished(result.publication);
          }
          return;
        }
        if (result.publication.state === 'failed') {
          setPhase('editing');
          setError(result.publication.error ?? '发布未确认成功');
          return;
        }
      } catch (caught) {
        if (cancelled) return;
        if (caught instanceof ApiClientError && caught.status === 401) {
          onSessionLost();
          return;
        }
      }
      timer = setTimeout(() => void poll(), 1500);
    };
    timer = setTimeout(() => void poll(), 1200);
    return () => {
      cancelled = true;
      if (timer) clearTimeout(timer);
    };
    // reportStatus is intentionally stable for this polling lifecycle.
  }, [publication?.id, publication?.state, onPublished, onSessionLost]);

  async function reconcileLostResponse(): Promise<void> {
    for (let attempt = 0; attempt < 8; attempt += 1) {
      try {
        const result = await api.publications({
          repositoryId: repository.id,
          clientRequestId: clientRequestId.current,
        });
        const found = result.publications[0] ?? null;
        if (found) {
          settlePublication(found);
          if (found.state !== 'publishing') return;
          setPublication(found);
          setPhase('confirming');
          return;
        }
      } catch (caught) {
        if (caught instanceof ApiClientError && caught.status === 401) {
          onSessionLost();
          return;
        }
      }
      await new Promise((resolve) => setTimeout(resolve, 1200));
    }
    setUnconfirmed(true);
  }

  useEffect(() => {
    let cancelled = false;
    setLoadingGithubToken(true);
    api
      .githubToken()
      .then((result) => {
        if (!cancelled) setGithubToken(result.githubToken);
      })
      .catch(() => {
        // Older API builds without the endpoint fall back to server-side checks.
      })
      .finally(() => {
        if (!cancelled) setLoadingGithubToken(false);
      });
    return () => {
      cancelled = true;
    };
  }, [ownerId]);

  const publish = async () => {
    if (busy || title.trim().length === 0 || body.trim().length === 0) return;
    setBusy(true);
    setError(null);
    setUnconfirmed(false);
    setPhase('busy');
    savePublicationRequest(ownerId, repository.id, {
      clientRequestId: clientRequestId.current,
      title,
      body,
      baseBranch,
      model,
      sourceConversationId: sourceId,
      publicationId: publication?.id ?? null,
      state: 'submitting',
      createdAt: createdAtRef.current,
      updatedAt: new Date().toISOString(),
    });
    try {
      const result = await api.publishTask(organization.id, {
        repositoryId: repository.id,
        clientRequestId: clientRequestId.current,
        title: title.trim(),
        body,
        baseBranch,
        model,
        sourceConversationId: sourceId,
      });
      submittedRef.current = true;
      settlePublication(result.publication);
      if (result.publication.state === 'published') {
        if (!announcedRef.current) {
          announcedRef.current = true;
          onPublished(result.publication);
        }
        setPhase('editing');
      } else if (result.publication.state === 'failed') {
        setError(result.publication.error ?? '发布失败');
        setPhase('editing');
      } else {
        setPhase('confirming');
      }
    } catch (caught) {
      if (caught instanceof ApiClientError && caught.status === 401) {
        onSessionLost();
        return;
      }
      if (caught instanceof ApiClientError && caught.status === 409) {
        // The server may already have the row with this exact id: check once,
        // otherwise surface the real conflict reason (e.g. missing PAT or broker).
        try {
          const check = await api.publications({
            repositoryId: repository.id,
            clientRequestId: clientRequestId.current,
          });
          const found = check.publications[0] ?? null;
          if (found) {
            settlePublication(found);
            if (found.state === 'publishing') setPhase('confirming');
            else setPhase('editing');
            return;
          }
        } catch {
          // Fall through to showing the original 409 conflict message.
        }
        setError(caught.message);
        setPhase('editing');
        return;
      }
      if (caught instanceof ApiClientError && caught.status >= 400 && caught.status < 500) {
        setError(caught.message);
        setPhase('editing');
        return;
      }
      // Unknown network/5xx outcome: keep the same id and check the server.
      setPhase('confirming');
      void reconcileLostResponse();
    } finally {
      setBusy(false);
    }
  };

  const retry = async () => {
    if (!publication || busy) return;
    setBusy(true);
    setError(null);
    try {
      const result = await api.retryPublication(publication.id);
      settlePublication(result.publication);
      if (result.publication.state === 'publishing') {
        setPhase('confirming');
      } else if (result.publication.state === 'failed') {
        setError(result.publication.error ?? '发布失败');
      }
    } catch (caught) {
      if (caught instanceof ApiClientError && caught.status === 401) {
        onSessionLost();
        return;
      }
      setError(describeApiError(caught));
    } finally {
      setBusy(false);
    }
  };

  const published = publication?.state === 'published' && publication.issue;
  const confirming =
    phase === 'confirming' || phase === 'busy' || publication?.state === 'publishing';
  const publisherReady = organization.publisher.configured;

  return (
    <div className={styles.dialogBackdrop} role="presentation">
      <section
        className={styles.dialogPanel}
        role="dialog"
        aria-modal="true"
        aria-labelledby="publication-dialog-title"
        data-testid="publication-dialog"
      >
        <header className={styles.dialogHeader}>
          <div>
            <h2 id="publication-dialog-title">发布到 GitHub 并开始</h2>
            <p className={styles.publicationTarget}>
              将发布到 <strong>{organization.displayName}</strong> ·{' '}
              <span>{repository.fullName}</span>
            </p>
            <p className={styles.publicationHint}>
              {publisherReady
                ? githubToken?.configured
                  ? `Issue 作者：@${githubToken.githubLogin ?? '已绑定'} · 执行/PR 机器人：${organization.publisher.login ?? '已配置'}`
                  : `执行/PR 机器人：${organization.publisher.login ?? '已配置'}（请先在「设置 → 账号管理」绑定你的 GitHub Fine-grained PAT）`
                : '等待管理员配置机器人安装身份后才能发布。'}
            </p>
          </div>
          <button type="button" className={styles.dialogClose} onClick={onClose} aria-label="关闭">
            ×
          </button>
        </header>

        {published ? (
          <div className={styles.publicationResult} role="status">
            <p>Issue #{publication.issue?.number} 已创建，任务已排队。</p>
            {publication.issue ? (
              <p>
                <a href={publication.issue.url} target="_blank" rel="noreferrer noopener">
                  {publication.issue.url}
                </a>
              </p>
            ) : null}
            <p className={styles.publicationHint}>
              私人讨论与附件仍留在原任务；GitHub 上只有本次确认的标题和正文。
            </p>
            <div className={styles.dialogActions}>
              <button type="button" className={styles.secondaryButton} onClick={startAnother}>
                发布另一条需求
              </button>
              <button type="button" className={styles.secondaryButton} onClick={onClose}>
                关闭
              </button>
              <button
                type="button"
                className={styles.primaryButton}
                onClick={() => onPublished(publication)}
              >
                打开已发布任务
              </button>
            </div>
          </div>
        ) : confirming ? (
          <div className={styles.publicationResult} role="status" aria-live="polite">
            <p className={styles.publicationConfirming}>正在确认发布结果…</p>
            <p className={styles.publicationHint}>
              已使用同一请求 ID 在 GitHub 上核对。刷新或稍后回来会继续核对；结果确认前不会创建第二条
              Issue。
            </p>
            {unconfirmed ? (
              <p className={styles.formError} role="alert">
                暂时无法在服务端确认该请求。可以关闭稍后重试，或按同一请求 ID 与同一快照再次提交。
              </p>
            ) : null}
            <div className={styles.dialogActions}>
              <button type="button" className={styles.secondaryButton} onClick={onClose}>
                关闭，稍后继续
              </button>
              {publication ? (
                <button
                  type="button"
                  className={styles.secondaryButton}
                  onClick={() => void retry()}
                  disabled={busy}
                >
                  立即重新核对
                </button>
              ) : null}
              {unconfirmed ? (
                <button
                  type="button"
                  className={styles.primaryButton}
                  onClick={() => void publish()}
                  disabled={busy}
                >
                  按同一快照重试
                </button>
              ) : null}
            </div>
          </div>
        ) : (
          <form
            className={styles.publicationForm}
            onSubmit={(event) => {
              event.preventDefault();
              void publish();
            }}
          >
            {loadingDraft ? (
              <p className={styles.publicationHint} aria-busy="true">
                正在从讨论生成标题和正文…
              </p>
            ) : null}
            <label className={styles.field}>
              <span className={styles.fieldLabel}>标题</span>
              <input
                className={styles.textInput}
                value={title}
                onChange={(event) => updateTitle(event.target.value)}
                maxLength={256}
                placeholder="Issue 标题"
                disabled={busy || loadingDraft}
                required
              />
            </label>
            <label className={styles.field}>
              <span className={styles.fieldLabel}>正文</span>
              <textarea
                className={styles.publicationBodyInput}
                value={body}
                onChange={(event) => updateBody(event.target.value)}
                rows={12}
                placeholder="确认后将作为 Issue 正文发布"
                disabled={busy || loadingDraft}
                required
              />
            </label>
            <p className={styles.publicationHint}>
              只有点击「发布到 GitHub 并开始」才会创建
              Issue。标题和正文可逐字修改；返回讨论再打开会保留这些修改。
            </p>
            {error ? (
              <p className={styles.formError} role="alert">
                {error}
              </p>
            ) : null}
            {!loadingGithubToken && githubToken && !githubToken.configured ? (
              <p className={styles.formError} role="alert">
                尚未绑定个人 GitHub Fine-grained PAT。请先在「设置 → 账号管理」粘贴仅含目标仓库
                Issues 读写权限的 PAT，以你本人账号发布 Issue。
              </p>
            ) : null}
            {!publisherReady ? (
              <p className={styles.formError} role="alert">
                管理员尚未配置机器人安装身份；当前环境只显示待配置状态。
              </p>
            ) : null}
            <div className={styles.dialogActions}>
              <button type="button" className={styles.secondaryButton} onClick={onClose}>
                返回讨论
              </button>
              {publication?.state === 'failed' ? (
                <button
                  type="button"
                  className={styles.secondaryButton}
                  onClick={() => void retry()}
                  disabled={busy}
                >
                  重试发布
                </button>
              ) : null}
              <button
                type="submit"
                className={styles.primaryButton}
                disabled={
                  busy ||
                  !publisherReady ||
                  loadingDraft ||
                  title.trim().length === 0 ||
                  body.trim().length === 0
                }
              >
                {busy ? '正在提交…' : '发布到 GitHub 并开始'}
              </button>
            </div>
          </form>
        )}
      </section>
    </div>
  );
}
