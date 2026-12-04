import { useEffect, useRef, useState } from 'react';

import type { ModelSelection, PublicationSummary, RepositorySummary } from '@moyu/contracts';

import { api, ApiClientError } from '../lib/api';
import { describeApiError } from '../lib/errors';
import { loadTaskDraft, saveTaskDraft } from '../lib/taskDrafts';
import styles from './WorkspaceShell.module.css';

interface PublicationDialogProps {
  /** The bound organisation target; shown so the member confirms where it goes. */
  organization: { id: string; displayName: string };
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

/**
 * The confirmed publish snapshot. Only the explicit "发布到 GitHub 并开始"
 * button sends it; every edit is first kept in the account's private task draft,
 * so returning to the discussion and reopening restores the manual title/body.
 *
 * While the remote outcome is unknown the dialog shows "正在确认发布结果" and
 * polls the same request. Only a confirmed failure offers retry; a network
 * interruption never turns into a second Issue.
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
  const draft = loadTaskDraft(ownerId, repository.id);
  const [title, setTitle] = useState(
    existing?.issue?.number ? initialTitle : draft?.title?.trim() ? draft.title : initialTitle,
  );
  const [body, setBody] = useState(
    existing?.issue?.number ? initialBody : draft?.body?.trim() ? draft.body : initialBody,
  );
  const [publication, setPublication] = useState<PublicationSummary | null>(existing ?? null);
  const [phase, setPhase] = useState<Phase>(
    existing?.state === 'publishing' ? 'confirming' : 'editing',
  );
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const announcedRef = useRef(false);
  const reportStatus = (next: PublicationSummary) => {
    setPublication(next);
    onStatus?.(next);
  };

  // One id per opened preview: a double click reuses it and the server keeps
  // one operation. A different snapshot while editing still fails closed on the
  // server's fingerprint check rather than creating a second Issue.
  const clientRequestId = useRef(
    typeof crypto.randomUUID === 'function' ? crypto.randomUUID() : `${Date.now()}`,
  );

  useEffect(() => {
    saveTaskDraft(ownerId, repository.id, {
      title,
      body,
      entry: sourceConversationId ? 'discuss' : 'publish',
    });
  }, [ownerId, repository.id, title, body, sourceConversationId]);

  useEffect(() => {
    if (publication?.state !== 'publishing') return;
    setPhase('confirming');
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const poll = async () => {
      try {
        const result = await api.publication(publication.id);
        if (cancelled) return;
        reportStatus(result.publication);
        if (result.publication.state === 'published') {
          setPhase('editing');
          if (!announcedRef.current) {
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
        // Keep polling: a transient read failure is not a confirmed failure.
      }
      timer = setTimeout(() => void poll(), 1500);
    };
    timer = setTimeout(() => void poll(), 1200);
    return () => {
      cancelled = true;
      if (timer) clearTimeout(timer);
    };
  }, [publication, onPublished, onSessionLost]);

  const publish = async () => {
    if (busy || title.trim().length === 0 || body.trim().length === 0) return;
    setBusy(true);
    setError(null);
    setPhase('busy');
    try {
      const result = await api.publishTask(organization.id, {
        repositoryId: repository.id,
        clientRequestId: clientRequestId.current,
        title: title.trim(),
        body,
        baseBranch,
        model,
        sourceConversationId: sourceConversationId ?? null,
      });
      reportStatus(result.publication);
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
      setError(
        caught instanceof ApiClientError && (caught.status === 409 || caught.status === 422)
          ? caught.message
          : describeApiError(caught),
      );
      setPhase('editing');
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
      reportStatus(result.publication);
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
              已收到请求，正在核对 GitHub 上的 Issue。刷新页面或稍后回来会按同一请求继续核对；
              在结果确认前不会重复发布。
            </p>
            <div className={styles.dialogActions}>
              <button type="button" className={styles.secondaryButton} onClick={onClose}>
                关闭，稍后继续
              </button>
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
            <label className={styles.field}>
              <span className={styles.fieldLabel}>标题</span>
              <input
                className={styles.textInput}
                value={title}
                onChange={(event) => setTitle(event.target.value)}
                maxLength={256}
                placeholder="Issue 标题"
                disabled={busy}
                required
              />
            </label>
            <label className={styles.field}>
              <span className={styles.fieldLabel}>正文</span>
              <textarea
                className={styles.publicationBodyInput}
                value={body}
                onChange={(event) => setBody(event.target.value)}
                rows={12}
                placeholder="确认后将作为 Issue 正文发布"
                disabled={busy}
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
                disabled={busy || title.trim().length === 0 || body.trim().length === 0}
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
