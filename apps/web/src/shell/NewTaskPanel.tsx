import { useEffect, useRef, useState } from 'react';

import type {
  ConversationSummary,
  ModelOption,
  ModelSelection,
  PublicationSummary,
  RepositoryPreferencesData,
  RepositorySummary,
} from '@moyu/contracts';

import { api, ApiClientError } from '../lib/api';
import { describeApiError } from '../lib/errors';
import { loadTaskDraft, saveTaskDraft } from '../lib/taskDrafts';
import { Icon } from '../components/Icon';
import { ResponsiveSelect } from '../components/ResponsiveSelect';
import { PublicationDialog } from './PublicationDialog';
import styles from './WorkspaceShell.module.css';

interface NewTaskPanelProps {
  repository: RepositorySummary;
  ownerId: string;
  /** The bound organisation target, or null for a personal repository. */
  organization: {
    id: string;
    displayName: string;
    publisher: { configured: boolean; login: string | null };
  } | null;
  initialEntry: 'publish' | 'discuss' | 'execute';
  /** A still-unconfirmed publication of this account/repository, if any. */
  pendingPublication: PublicationSummary | null;
  onCancel: () => void;
  onCreated: (conversation: ConversationSummary) => void;
  onPublished: (publication: PublicationSummary) => void;
  onSessionLost: () => void;
}

type ModelsStatus = 'loading' | 'ready' | 'error';
type BranchesStatus = 'loading' | 'ready' | 'unsupported' | 'error';
type PreferencesStatus = 'loading' | 'ready' | 'error';

interface PendingRequest {
  fingerprint: string;
  id: string;
}

function modelKey(model: ModelOption): string {
  return JSON.stringify([model.provider, model.model]);
}

function keyOfSelection(model: ModelSelection | null): string {
  return model ? JSON.stringify([model.provider, model.model]) : '';
}

/**
 * Creates a real Work conversation. The effective configuration is shown
 * before creation; a saved repository preference supplies the defaults, a
 * deleted branch or unavailable model is reported instead of silently
 * substituted, and the runtime catalog remains the authority.
 */
export function NewTaskPanel({
  repository,
  ownerId,
  organization,
  initialEntry,
  pendingPublication,
  onCancel,
  onCreated,
  onPublished,
  onSessionLost,
}: NewTaskPanelProps) {
  const shared = organization !== null;
  const savedDraft = loadTaskDraft(ownerId, repository.id);
  const [entry, setEntry] = useState<'publish' | 'discuss'>(
    initialEntry === 'discuss' ? 'discuss' : 'publish',
  );
  const [title, setTitle] = useState(savedDraft?.title ?? '');
  const [body, setBody] = useState(savedDraft?.body ?? '');
  const [publishOpen, setPublishOpen] = useState(false);
  const [resumePublication, setResumePublication] = useState<PublicationSummary | null>(
    pendingPublication,
  );
  const [baseBranch, setBaseBranch] = useState(repository.defaultBranch);
  const [missingSavedBranch, setMissingSavedBranch] = useState<string | null>(null);
  const [branches, setBranches] = useState<string[]>([]);
  const [branchesStatus, setBranchesStatus] = useState<BranchesStatus>('loading');
  const [branchesError, setBranchesError] = useState<string | null>(null);
  const [branchesAttempt, setBranchesAttempt] = useState(0);
  const [models, setModels] = useState<ModelOption[]>([]);
  const [modelsStatus, setModelsStatus] = useState<ModelsStatus>('loading');
  const [modelsError, setModelsError] = useState<string | null>(null);
  const [modelsAttempt, setModelsAttempt] = useState(0);
  const [modelKeyValue, setModelKeyValue] = useState('');
  const [reasoningEffort, setReasoningEffort] = useState('');
  const [executionMode, setExecutionMode] = useState<'execute' | 'discuss'>('execute');
  const effectiveMode: 'execute' | 'discuss' = shared
    ? entry === 'discuss'
      ? 'discuss'
      : 'execute'
    : executionMode;
  const [preferences, setPreferences] = useState<RepositoryPreferencesData | null>(null);
  const [preferencesStatus, setPreferencesStatus] = useState<PreferencesStatus>('loading');
  const [preferencesError, setPreferencesError] = useState<string | null>(null);
  const [rememberDefaults, setRememberDefaults] = useState(true);
  const [savingDefaults, setSavingDefaults] = useState(false);
  const [defaultsNotice, setDefaultsNotice] = useState<string | null>(null);
  const [defaultsError, setDefaultsError] = useState<string | null>(null);
  const [creating, setCreating] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [sendingFirstMessage, setSendingFirstMessage] = useState(false);
  const requestRef = useRef<PendingRequest | null>(null);
  const initialisedRef = useRef(false);
  const touchedRef = useRef(false);

  useEffect(() => {
    setBaseBranch(repository.defaultBranch);
    setMissingSavedBranch(null);
    setModelKeyValue('');
    setReasoningEffort('');
    setExecutionMode('execute');
    setBranches([]);
    setBranchesStatus('loading');
    setBranchesError(null);
    setModels([]);
    setModelsStatus('loading');
    setModelsError(null);
    setPreferences(null);
    setPreferencesStatus('loading');
    setPreferencesError(null);
    setError(null);
    setDefaultsNotice(null);
    setDefaultsError(null);
    setRememberDefaults(true);
    const fresh = loadTaskDraft(ownerId, repository.id);
    setTitle(fresh?.title ?? '');
    setBody(fresh?.body ?? '');
    setEntry(initialEntry === 'discuss' ? 'discuss' : 'publish');
    setPublishOpen(false);
    requestRef.current = null;
    initialisedRef.current = false;
    touchedRef.current = false;
  }, [repository.id, repository.defaultBranch, ownerId, initialEntry]);

  useEffect(() => {
    setResumePublication(pendingPublication);
  }, [pendingPublication]);

  useEffect(() => {
    let cancelled = false;
    setPreferencesStatus('loading');
    setPreferencesError(null);
    api
      .preferences(repository.id)
      .then((data) => {
        if (cancelled) {
          return;
        }
        setPreferences(data);
        setPreferencesStatus('ready');
      })
      .catch((caught: unknown) => {
        if (cancelled) {
          return;
        }
        if (caught instanceof ApiClientError && caught.status === 401) {
          onSessionLost();
          return;
        }
        // The repository defaults remain usable when the preference read fails.
        setPreferences(null);
        setPreferencesStatus('error');
        setPreferencesError(describeApiError(caught));
      });
    return () => {
      cancelled = true;
    };
  }, [repository.id, onSessionLost]);

  useEffect(() => {
    let cancelled = false;
    setModelsStatus('loading');
    setModelsError(null);
    api
      .models(repository.id)
      .then((data) => {
        if (cancelled) {
          return;
        }
        setModels(data.models);
        setModelsStatus('ready');
      })
      .catch((caught: unknown) => {
        if (cancelled) {
          return;
        }
        if (caught instanceof ApiClientError && caught.status === 401) {
          onSessionLost();
          return;
        }
        setModels([]);
        setModelsStatus('error');
        setModelsError(describeApiError(caught));
      });
    return () => {
      cancelled = true;
    };
  }, [repository.id, modelsAttempt, onSessionLost]);

  useEffect(() => {
    let cancelled = false;
    setBranchesStatus('loading');
    setBranchesError(null);
    api
      .branches(repository.id)
      .then((data) => {
        if (cancelled) {
          return;
        }
        if (data.status === 'unsupported') {
          setBranches([]);
          setBranchesStatus('unsupported');
          return;
        }
        setBranches(data.branches.map((branch) => branch.name));
        setBranchesStatus('ready');
      })
      .catch((caught: unknown) => {
        if (cancelled) {
          return;
        }
        if (caught instanceof ApiClientError && caught.status === 401) {
          onSessionLost();
          return;
        }
        setBranches([]);
        setBranchesStatus('error');
        setBranchesError(describeApiError(caught));
      });
    return () => {
      cancelled = true;
    };
  }, [repository.id, branchesAttempt, onSessionLost]);

  useEffect(() => {
    if (!shared) return;
    saveTaskDraft(ownerId, repository.id, {
      title,
      body,
      entry,
    });
  }, [shared, ownerId, repository.id, title, body, entry]);

  const selectedModel = models.find((model) => modelKey(model) === modelKeyValue) ?? null;
  const reasoningEfforts = selectedModel?.reasoningEfforts ?? [];
  const branchValue = baseBranch.trim();
  const branchVerified = branchesStatus === 'ready';
  const branchMissing = branchVerified && branchValue.length > 0 && !branches.includes(branchValue);
  const modelMissing = modelsStatus === 'ready' && modelKeyValue.length > 0 && !selectedModel;
  const preferredModel = preferences?.effective.model ?? null;

  // Apply the saved preference once the catalogs needed to validate it are
  // available. A deleted branch or unavailable model is surfaced and forces a
  // fresh choice instead of silently becoming the new default.
  useEffect(() => {
    if (initialisedRef.current || preferencesStatus !== 'ready' || !preferences) {
      return;
    }
    if (modelsStatus === 'loading' || branchesStatus === 'loading') {
      return;
    }
    initialisedRef.current = true;
    if (touchedRef.current) {
      return;
    }
    setExecutionMode(preferences.effective.executionMode);
    const preferredBranch = preferences.effective.baseBranch;
    if (branchesStatus === 'ready' && !branches.includes(preferredBranch)) {
      setBaseBranch('');
      setMissingSavedBranch(preferredBranch);
    } else {
      setBaseBranch(preferredBranch);
      setMissingSavedBranch(null);
    }
    if (preferredModel) {
      const key = keyOfSelection(preferredModel);
      const available = models.some((model) => modelKey(model) === key);
      // Keep the saved identity even when the catalog is unavailable, so a
      // failed catalog read does not silently replace the preference.
      setModelKeyValue(key);
      if (available) {
        const model = models.find((candidate) => modelKey(candidate) === key) ?? null;
        const effort = preferredModel.reasoningEffort ?? '';
        setReasoningEffort(
          model && effort && (model.reasoningEfforts ?? []).includes(effort) ? effort : '',
        );
      } else {
        setReasoningEffort('');
      }
    }
  }, [branches, branchesStatus, models, modelsStatus, preferences, preferencesStatus]);

  const entryBlockedReason = shared
    ? entry === 'publish'
      ? organization && !organization.publisher.configured
        ? '等待管理员配置机器人安装身份后才能发布。'
        : title.trim().length === 0
          ? '请填写要发布的 Issue 标题。'
          : body.trim().length === 0
            ? '请填写要发布的 Issue 正文。'
            : null
      : body.trim().length === 0
        ? '请填写要讨论的需求。'
        : null
    : null;
  const configBlockedReason =
    modelsStatus === 'loading'
      ? '正在读取运行时模型目录…'
      : modelsStatus === 'error'
        ? '运行时不可达，无法确认可用模型；创建已禁用。'
        : modelMissing
          ? `已保存的模型 ${modelKeyValue ? JSON.parse(modelKeyValue).join('/') : ''} 当前不可用，请重新选择有效模型。`
          : branchesStatus === 'ready' && branchValue.length === 0
            ? '请选择起点分支。'
            : branchMissing
              ? `起点分支 ${branchValue} 已不在当前仓库，请选择有效分支。`
              : missingSavedBranch && branchValue.length === 0
                ? `已保存的分支 ${missingSavedBranch} 已不存在，请选择有效分支。`
                : branchValue.length === 0
                  ? '请填写起点分支。'
                  : creating || sendingFirstMessage
                    ? '正在创建任务…'
                    : null;
  const blockedReason =
    entryBlockedReason ??
    (shared && entry === 'publish'
      ? branchValue.length === 0
        ? '请填写起点分支。'
        : null
      : configBlockedReason);
  const canCreate = blockedReason === null;

  const preferenceSource = preferences?.preferences ? '已保存偏好' : '仓库默认';
  const selectedKeyParts = modelKeyValue
    ? (() => {
        try {
          return JSON.parse(modelKeyValue) as [string, string];
        } catch {
          return null;
        }
      })()
    : null;
  const actualModelLabel = selectedModel
    ? selectedModel.displayName
      ? `${selectedModel.displayName} · ${selectedModel.provider}/${selectedModel.model}`
      : `${selectedModel.provider}/${selectedModel.model}`
    : selectedKeyParts
      ? `已保存：${selectedKeyParts.join('/')}（${modelsStatus === 'ready' ? '当前不可用' : '当前目录未确认'}）`
      : '实例默认模型';
  const actualReasoning = reasoningEffort || (selectedModel ? '模型默认' : '实例默认');
  const actualMode = shared
    ? entry === 'publish'
      ? '发布 Issue 后执行'
      : '先讨论'
    : effectiveMode === 'discuss'
      ? '先讨论'
      : '直接执行';

  function buildModelSelection(): ModelSelection | null {
    if (!selectedModel) {
      return null;
    }
    return {
      provider: selectedModel.provider,
      model: selectedModel.model,
      reasoningEffort: reasoningEffort || null,
    };
  }

  function branchNotice(): string {
    if (branchesStatus === 'loading') {
      return '正在读取分支列表…';
    }
    if (branchesStatus === 'unsupported') {
      return '该运行时未提供分支列表，无法确认分支是否仍在；创建后由运行时解析，失败会显示原因。';
    }
    if (branchesStatus === 'error') {
      return `分支列表读取失败：${branchesError ?? '未知错误'}。可重试；当前按输入的起点分支创建。`;
    }
    if (
      preferences?.preferences &&
      baseBranch === preferences.effective.baseBranch &&
      !touchedRef.current
    ) {
      return `已保存偏好中的分支为 ${preferences.effective.baseBranch}；分支列表由运行时提供。`;
    }
    return `默认 ${repository.defaultBranch}；起点 commit 在首次投递时记录。`;
  }

  async function saveDefaults(silent = false): Promise<boolean> {
    if (!canCreate && !silent) {
      return false;
    }
    const model = buildModelSelection();
    if (modelsStatus !== 'ready' || modelMissing) {
      if (!silent) {
        setDefaultsError('运行时模型目录不可用或所选模型无效，无法保存偏好。');
      }
      return false;
    }
    setSavingDefaults(true);
    if (!silent) {
      setDefaultsError(null);
      setDefaultsNotice(null);
    }
    try {
      const saved = await api.savePreferences(repository.id, {
        executionMode: effectiveMode,
        baseBranch: branchValue,
        model,
      });
      setPreferences(saved);
      setPreferencesStatus('ready');
      if (!silent) {
        setDefaultsNotice('已保存为该仓库的新任务默认配置。');
      }
      return true;
    } catch (caught) {
      if (caught instanceof ApiClientError && caught.status === 401) {
        onSessionLost();
        return false;
      }
      if (!silent) {
        setDefaultsError(
          caught instanceof ApiClientError && caught.status === 422
            ? `无法保存偏好：${caught.message}`
            : describeApiError(caught),
        );
      }
      return false;
    } finally {
      setSavingDefaults(false);
    }
  }

  async function submit() {
    if (!canCreate) {
      return;
    }
    if (shared && entry === 'publish') {
      // Nothing is sent to GitHub here: the preview is the confirmation step.
      saveTaskDraft(ownerId, repository.id, { title, body, entry });
      setPublishOpen(true);
      return;
    }
    const model = buildModelSelection();
    const mode: 'execute' | 'discuss' = shared
      ? entry === 'discuss'
        ? 'discuss'
        : 'execute'
      : executionMode;
    const payload = {
      repositoryId: repository.id,
      mode: 'work' as const,
      executionMode: mode,
      baseBranch: branchValue,
      model,
    };
    const fingerprint = JSON.stringify(payload);
    let pending = requestRef.current;
    if (!pending || pending.fingerprint !== fingerprint) {
      pending = { fingerprint, id: crypto.randomUUID() };
      requestRef.current = pending;
    }

    setCreating(true);
    setError(null);
    try {
      const result = await api.createConversation({ ...payload, clientRequestId: pending.id });
      requestRef.current = null;
      if (rememberDefaults) {
        void saveDefaults(true);
      }
      if (shared && mode === 'discuss' && body.trim().length > 0) {
        // The discussion task receives the person's requirement as its first
        // private message. A send failure does not discard the task: the draft
        // remains and the composer can retry it.
        setSendingFirstMessage(true);
        await api
          .sendMessage(result.conversation.id, {
            clientMessageId: `discuss-start:${result.conversation.id}`,
            text: body.trim().slice(0, 20_000),
          })
          .catch(() => undefined);
      }
      onCreated(result.conversation);
    } catch (caught) {
      if (caught instanceof ApiClientError && caught.status === 401) {
        onSessionLost();
        return;
      }
      setError(
        caught instanceof ApiClientError && caught.status === 422
          ? `无法创建任务：${caught.message}`
          : describeApiError(caught),
      );
    } finally {
      setCreating(false);
      setSendingFirstMessage(false);
    }
  }

  return (
    <section className={styles.newTaskPanel} aria-labelledby="new-task-heading">
      <header className={styles.newTaskHeader}>
        <div>
          <p className={styles.heroEyebrow}>Work · {shared ? '发布 Issue 或先讨论' : '新建任务'}</p>
          <h1 id="new-task-heading" className={styles.newTaskTitle}>
            在 {repository.fullName} 开始任务
          </h1>
          <p className={styles.newTaskLead}>
            {shared
              ? '「提 Issue 并开始」和「先讨论」共用本账号在该仓库的私人草稿，不会自动发布任何 GitHub 对象。'
              : '会话创建后会先进入待接单；发送第一条消息后才会投递给执行器。仓库、起点分支、模型与执行方式会随会话冻结。'}
          </p>
        </div>
        <button type="button" className={styles.ghostButton} onClick={onCancel}>
          取消
        </button>
      </header>

      {shared ? (
        <section className={styles.entrySwitch} aria-label="新建入口">
          <div className={styles.entryTabs} role="tablist">
            <button
              type="button"
              role="tab"
              aria-selected={entry === 'publish'}
              className={entry === 'publish' ? styles.entryTabActive : styles.entryTab}
              onClick={() => setEntry('publish')}
            >
              提 Issue 并开始
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={entry === 'discuss'}
              className={entry === 'discuss' ? styles.entryTabActive : styles.entryTab}
              onClick={() => setEntry('discuss')}
            >
              先讨论
            </button>
          </div>
          <p className={styles.entryHint}>
            {entry === 'publish'
              ? organization?.publisher.configured
                ? `将发布到 ${organization.displayName} · ${repository.fullName}，确认标题和正文后才创建 Issue。`
                : '等待管理员配置机器人安装身份后才能发布；不会改用个人账号。'
              : '先建立私人讨论任务，讨论期间 GitHub 不会新增 Issue 或 PR；确认后再发布。'}
          </p>
          <div className={styles.draftFields}>
            <label className={styles.field}>
              <span className={styles.fieldLabel}>
                需求标题{entry === 'discuss' ? '（可选）' : ''}
              </span>
              <input
                className={styles.textInput}
                value={title}
                onChange={(event) => setTitle(event.target.value)}
                maxLength={256}
                placeholder={entry === 'publish' ? '将作为 Issue 标题' : '给这次讨论一个标题'}
              />
            </label>
            <label className={styles.field}>
              <span className={styles.fieldLabel}>需求正文</span>
              <textarea
                className={styles.draftTextarea}
                value={body}
                onChange={(event) => setBody(event.target.value)}
                rows={7}
                placeholder={
                  entry === 'publish'
                    ? '将作为 Issue 正文；确认预览时可逐字修改'
                    : '先写清需求，讨论后可在发布预览中修改'
                }
              />
            </label>
          </div>
          {resumePublication &&
          (resumePublication.state === 'publishing' || resumePublication.state === 'failed') ? (
            <div className={styles.publicationBanner} data-state={resumePublication.state}>
              <div>
                <strong>
                  {resumePublication.state === 'publishing'
                    ? '正在确认发布结果'
                    : '发布尚未确认成功'}
                </strong>
                <p>
                  {resumePublication.state === 'publishing'
                    ? '已提交发布请求，正在核对 GitHub 上的 Issue；刷新后仍会继续核对。'
                    : (resumePublication.error ?? '确认失败后才能重试发布。')}
                </p>
              </div>
              <button
                type="button"
                className={styles.secondaryButton}
                onClick={() => setPublishOpen(true)}
              >
                {resumePublication.state === 'publishing' ? '查看进度' : '查看并重试'}
              </button>
            </div>
          ) : null}
        </section>
      ) : null}

      <form
        className={styles.newTaskForm}
        onSubmit={(event) => {
          event.preventDefault();
          void submit();
        }}
      >
        <div className={styles.formGrid}>
          <label className={styles.field}>
            <span className={styles.fieldLabel}>仓库</span>
            <input className={styles.textInput} value={repository.fullName} readOnly />
            <span className={styles.fieldHint}>新建任务固定使用当前选择的仓库。</span>
          </label>

          <div className={styles.field}>
            <span className={styles.fieldLabel}>起点分支</span>
            {branchesStatus === 'ready' ? (
              <ResponsiveSelect
                label="起点分支"
                className={styles.selectInput}
                value={branchValue}
                field="base-branch"
                options={[
                  { value: '', label: '请选择分支' },
                  ...branches.map((branch) => ({
                    value: branch,
                    label: branch === repository.defaultBranch ? `${branch}（默认分支）` : branch,
                  })),
                ]}
                onChange={(value) => {
                  touchedRef.current = true;
                  setMissingSavedBranch(null);
                  setBaseBranch(value);
                }}
                invalid={branchMissing || missingSavedBranch !== null || branchValue.length === 0}
              />
            ) : (
              <input
                aria-label="起点分支"
                className={styles.textInput}
                value={baseBranch}
                data-field="base-branch"
                onChange={(event) => {
                  touchedRef.current = true;
                  setMissingSavedBranch(null);
                  setBaseBranch(event.target.value);
                }}
                placeholder={repository.defaultBranch}
                autoComplete="off"
                spellCheck={false}
                aria-invalid={branchValue.length === 0}
              />
            )}
            <span
              className={styles.fieldHint}
              data-kind={
                branchMissing || missingSavedBranch
                  ? 'error'
                  : branchesStatus === 'error'
                    ? 'warning'
                    : undefined
              }
            >
              {missingSavedBranch
                ? `已保存的分支 ${missingSavedBranch} 已不存在，请选择有效分支。`
                : branchMissing
                  ? `起点分支 ${branchValue} 已不存在，请选择有效分支。`
                  : branchNotice()}
            </span>
            {branchesStatus === 'error' ? (
              <button
                type="button"
                className={styles.textButton}
                onClick={() => setBranchesAttempt((current) => current + 1)}
              >
                重新读取分支
              </button>
            ) : null}
          </div>

          <div className={styles.field}>
            <span className={styles.fieldLabel}>模型</span>
            <ResponsiveSelect
              label="模型"
              className={styles.selectInput}
              value={modelKeyValue}
              field="model"
              options={[
                {
                  value: '',
                  label:
                    modelsStatus === 'loading'
                      ? '正在读取模型目录…'
                      : modelsStatus === 'error'
                        ? '模型目录不可用'
                        : '实例默认模型',
                },
                ...models.map((model) => ({
                  value: modelKey(model),
                  label: model.displayName
                    ? `${model.displayName} · ${model.provider}/${model.model}`
                    : `${model.provider}/${model.model}`,
                })),
              ]}
              onChange={(value) => {
                touchedRef.current = true;
                setModelKeyValue(value);
                setReasoningEffort('');
              }}
              disabled={modelsStatus !== 'ready'}
            />
            <span className={styles.fieldHint} data-kind={modelMissing ? 'error' : undefined}>
              {modelMissing
                ? '已保存的模型当前不可用，请重新选择有效模型。'
                : preferredModel
                  ? '已从仓库偏好载入；只列出运行时当前可用的模型。'
                  : '模型来自仓库运行时的已配置目录，不会回退到未知模型。'}
            </span>
          </div>

          {reasoningEfforts.length > 0 ? (
            <div className={styles.field}>
              <span className={styles.fieldLabel}>推理强度</span>
              <ResponsiveSelect
                label="推理强度"
                className={styles.selectInput}
                value={reasoningEffort}
                field="reasoning"
                options={[
                  { value: '', label: '模型默认' },
                  ...reasoningEfforts.map((effort) => ({ value: effort, label: effort })),
                ]}
                onChange={(value) => {
                  touchedRef.current = true;
                  setReasoningEffort(value);
                }}
              />
              <span className={styles.fieldHint}>只列出该模型支持的推理强度。</span>
            </div>
          ) : null}

          {!shared ? (
            <fieldset className={styles.modeGroup}>
              <legend className={styles.fieldLabel}>执行方式</legend>
              <div className={styles.modeOptions}>
                <label
                  className={
                    executionMode === 'execute'
                      ? styles.modeOptionActive
                      : styles.modeOptionDisabled
                  }
                >
                  <input
                    type="radio"
                    name="execution-mode"
                    checked={executionMode === 'execute'}
                    onChange={() => {
                      touchedRef.current = true;
                      setExecutionMode('execute');
                    }}
                  />
                  <span>
                    <strong>直接执行</strong>
                    <em>创建后可发送任务并投递，执行器可修改工作目录并创建 PR。</em>
                  </span>
                </label>
                <label
                  className={
                    executionMode === 'discuss'
                      ? styles.modeOptionActive
                      : styles.modeOptionDisabled
                  }
                >
                  <input
                    type="radio"
                    name="execution-mode"
                    checked={executionMode === 'discuss'}
                    onChange={() => {
                      touchedRef.current = true;
                      setExecutionMode('discuss');
                    }}
                  />
                  <span>
                    <strong>先讨论</strong>
                    <em>只读讨论：没有写工具、shell 或写凭据；确认方案后才转执行。</em>
                  </span>
                </label>
              </div>
            </fieldset>
          ) : null}
        </div>

        <div className={styles.configSummary} aria-live="polite" data-field="config-summary">
          <div className={styles.configSummaryHead}>
            <strong>本次创建实际配置</strong>
            <span className={styles.configSource}>
              来源：{preferenceSource}
              {preferencesStatus === 'error' ? '（偏好读取失败，使用仓库默认）' : ''}
            </span>
          </div>
          <ul className={styles.configList}>
            <li>
              <span>仓库</span>
              <strong>{repository.fullName}</strong>
            </li>
            <li>
              <span>分支</span>
              <strong>{branchValue || '未选择'}</strong>
            </li>
            <li>
              <span>模型</span>
              <strong>{actualModelLabel}</strong>
            </li>
            <li>
              <span>推理</span>
              <strong>{actualReasoning}</strong>
            </li>
            <li>
              <span>执行方式</span>
              <strong>{actualMode}</strong>
            </li>
          </ul>
          {preferencesError ? <p className={styles.configWarning}>{preferencesError}</p> : null}
        </div>

        <label className={styles.checkboxField}>
          <input
            type="checkbox"
            checked={rememberDefaults}
            onChange={(event) => setRememberDefaults(event.target.checked)}
          />
          <span>创建成功后把以上分支、模型与执行方式保存为 {repository.fullName} 的默认配置</span>
        </label>

        {modelsStatus === 'error' ? (
          <div className={styles.formError} role="alert">
            <p>模型目录读取失败：{modelsError}</p>
            <button
              type="button"
              className={styles.textButton}
              onClick={() => setModelsAttempt((current) => current + 1)}
            >
              重新读取
            </button>
          </div>
        ) : null}

        {defaultsNotice ? (
          <p className={styles.formNotice} role="status">
            {defaultsNotice}
          </p>
        ) : null}
        {defaultsError ? (
          <p className={styles.formError} role="alert">
            {defaultsError}
          </p>
        ) : null}
        {error ? (
          <p className={styles.formError} role="alert">
            {error}
          </p>
        ) : null}

        <div className={styles.formActions}>
          <div className={styles.formActionsText}>
            <Icon name="work" size={14} />
            <span>
              {blockedReason ??
                (shared
                  ? entry === 'publish'
                    ? '下一步是发布预览：目标仓库、可编辑的标题和正文。只有点击「发布到 GitHub 并开始」才会创建 Issue。'
                    : '先创建私人讨论任务；讨论期间不会创建 GitHub 对象，确认方案后再发布 Issue 并执行。'
                  : effectiveMode === 'discuss'
                    ? '讨论态由运行时权限约束为只读；发送方案后点“按此方案开始执行”才转执行态。'
                    : '创建后进入待接单，发送第一条消息后由执行器接收。创建请求使用稳定幂等键重试。')}
            </span>
          </div>
          <div className={styles.formActionsButtons}>
            <button
              type="button"
              className={styles.secondaryButton}
              onClick={() => void saveDefaults()}
              disabled={!canCreate || savingDefaults || modelsStatus !== 'ready' || modelMissing}
              title="保存为当前仓库的新任务默认配置"
            >
              {savingDefaults ? '正在保存…' : '保存为默认'}
            </button>
            <button
              type="submit"
              className={styles.primaryButton}
              disabled={!canCreate}
              title={blockedReason ?? undefined}
            >
              {creating || sendingFirstMessage
                ? '正在创建…'
                : shared
                  ? entry === 'publish'
                    ? '预览并发布'
                    : '创建讨论任务'
                  : '创建任务'}
            </button>
          </div>
        </div>
      </form>

      {publishOpen && shared && organization ? (
        <PublicationDialog
          organization={organization}
          repository={repository}
          ownerId={ownerId}
          sourceConversationId={null}
          initialTitle={title}
          initialBody={body}
          baseBranch={branchValue}
          model={buildModelSelection()}
          existing={resumePublication}
          onClose={() => setPublishOpen(false)}
          onStatus={(next) => setResumePublication(next)}
          onPublished={(publication) => {
            setPublishOpen(false);
            onPublished(publication);
          }}
          onSessionLost={onSessionLost}
        />
      ) : null}
    </section>
  );
}
