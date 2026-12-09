import {
  accountLoginDataSchema,
  accountVerificationDataSchema,
  activityDataSchema,
  activityReviewDataSchema,
  adminUnlockDataSchema,
  adminUnlockVerifyDataSchema,
  apiSuccessResponseSchema,
  attachmentUploadDataSchema,
  cleanupExecuteDataSchema,
  cleanupPreviewDataSchema,
  cleanupRunsDataSchema,
  authMeDataSchema,
  authStateDataSchema,
  bootstrapExchangeDataSchema,
  ceremonyOptionsSchema,
  conversationDetailDataSchema,
  newTaskFromTaskDataSchema,
  newTaskFromTaskPreviewDataSchema,
  conversationListDataSchema,
  createMessageDataSchema,
  organizationDataSchema,
  organizationListDataSchema,
  ownerGithubTokenDataSchema,
  publicationDataSchema,
  publicationDraftDataSchema,
  publicationListDataSchema,
  credentialListDataSchema,
  loginVerifyDataSchema,
  messageDetailDataSchema,
  messageListDataSchema,
  mergeOperationDataSchema,
  modelListDataSchema,
  registrationVerifyDataSchema,
  repositoryActionDataSchema,
  repositoryBranchListDataSchema,
  repositoryDataSchema,
  repositoryListDataSchema,
  repositoryRuntimeDataSchema,
  githubRepositoryListDataSchema,
  historySearchDataSchema,
  recoveryGuideSchema,
  repositoryPreferencesDataSchema,
  rollbackDataSchema,
  rollbackListDataSchema,
  revokeSessionDataSchema,
  sessionListDataSchema,
  taskApprovalDecisionDataSchema,
  taskApprovalListDataSchema,
  taskCommandDataSchema,
  taskReviewDataSchema,
  teamActivityDataSchema,
  type AccountLoginData,
  type AccountVerificationData,
  type ActivityData,
  type ActivityReviewData,
  type AdminUnlockData,
  type AdminUnlockVerifyData,
  type AttachmentUploadData,
  type AuthMeData,
  type CleanupExecuteData,
  type CleanupPreviewData,
  type CleanupRunsData,
  type AuthStateData,
  type BootstrapExchangeData,
  type CeremonyOptions,
  type ConversationDetailData,
  type ConversationListData,
  type CreateConversationInput,
  type CreateMessageData,
  type CreateMessageInput,
  type MessageDetailData,
  type MessageListData,
  type MergeOperationData,
  type RecoveryGuide,
  type RollbackData,
  type RollbackListData,
  type MergeRequestInput,
  type ModelListData,
  type NewTaskFromTaskData,
  type NewTaskFromTaskInput,
  type NewTaskFromTaskPreviewData,
  type OrganizationData,
  type OrganizationListData,
  type OwnerGithubTokenData,
  type PublicationData,
  type PublicationDraftData,
  type PublicationListData,
  type PublishTaskInput,
  type PasskeyCredentialSummary,
  type GithubRepositoryListData,
  type HistorySearchData,
  type RepositoryActionData,
  type RepositoryBranchListData,
  type RepositoryData,
  type RepositoryPreferencesData,
  type RepositoryRuntimeData,
  type RepositoryPreferencesInput,
  type RepositorySummary,
  type SessionSummary,
  type StartTaskInput,
  type TaskApprovalDecisionData,
  type TaskApprovalDecisionInput,
  type TaskApprovalListData,
  type TaskCommandData,
  type TaskCommandInput,
  type TaskReviewData,
  type TeamActivityData,
} from '@moyu/contracts';
import { z } from 'zod';

import {
  chatFile,
  chatStickers,
  chatPage,
  chatMessage,
  chatProfile,
  chatImage,
  type chatInput,
} from '@moyu/contracts';
const API_BASE_URL = import.meta.env.VITE_API_BASE_URL ?? '';

export class ApiClientError extends Error {
  readonly status: number;
  readonly code: string;
  readonly retryable: boolean;

  constructor(status: number, code: string, message: string, retryable = false) {
    super(message);
    this.name = 'ApiClientError';
    this.status = status;
    this.code = code;
    this.retryable = retryable;
  }
}

interface RequestOptions {
  method?: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
  body?: unknown;
}

async function request<T>(
  path: string,
  schema: z.ZodType<T>,
  options: RequestOptions = {},
): Promise<T> {
  const response = await fetch(`${API_BASE_URL}${path}`, {
    method: options.method ?? 'GET',
    credentials: 'same-origin',
    headers: {
      accept: 'application/json',
      ...(options.body === undefined ? {} : { 'content-type': 'application/json' }),
    },
    body: options.body === undefined ? undefined : JSON.stringify(options.body),
  });

  let payload: unknown;
  try {
    payload = await response.json();
  } catch {
    payload = null;
  }

  if (!response.ok) {
    const envelope = payload as {
      error?: { code?: string; message?: string; retryable?: boolean };
    } | null;
    throw new ApiClientError(
      response.status,
      envelope?.error?.code ?? 'internal_error',
      envelope?.error?.message ?? `Request failed with HTTP ${response.status}`,
      envelope?.error?.retryable ?? false,
    );
  }

  const parsed = apiSuccessResponseSchema(schema).safeParse(payload);
  if (!parsed.success) {
    throw new ApiClientError(502, 'invalid_response', '服务端响应不符合共享契约');
  }
  return parsed.data.data as T;
}

export interface VerifyRegistrationResult {
  credential: PasskeyCredentialSummary;
  account: {
    id: string;
    loginName: string | null;
    displayName: string;
    role: 'admin' | 'member';
    status: 'active' | 'disabled';
  };
  signedIn: boolean;
}

export interface VerifyLoginResult {
  me: AuthMeData;
  expiresAt: string;
}

/**
 * Multipart upload. The shared JSON request helper cannot carry a file, so this
 * path repeats the envelope handling and keeps credentials same-origin.
 */
async function uploadRequest<T>(path: string, file: File, schema: z.ZodType<T>): Promise<T> {
  const form = new FormData();
  form.append('file', file, file.name);
  const response = await fetch(`${API_BASE_URL}${path}`, {
    method: 'POST',
    credentials: 'same-origin',
    headers: { accept: 'application/json' },
    body: form,
  });
  let payload: unknown;
  try {
    payload = await response.json();
  } catch {
    payload = null;
  }
  if (!response.ok) {
    const envelope = payload as {
      error?: { code?: string; message?: string; retryable?: boolean };
    } | null;
    throw new ApiClientError(
      response.status,
      envelope?.error?.code ?? 'internal_error',
      envelope?.error?.message ?? `Upload failed with HTTP ${response.status}`,
      envelope?.error?.retryable ?? false,
    );
  }
  const parsed = apiSuccessResponseSchema(schema).safeParse(payload);
  if (!parsed.success) {
    throw new ApiClientError(502, 'invalid_response', '服务端响应不符合共享契约');
  }
  return parsed.data.data as T;
}

export const api = {
  chatMessages(before?: number) {
    return request('/api/v1/chat/messages' + (before ? '?before=' + before : ''), chatPage);
  },
  sendChat(body: z.infer<typeof chatInput>) {
    return request('/api/v1/chat/messages', chatMessage, { method: 'POST', body });
  },
  chatProfile() {
    return request('/api/v1/chat/profile', chatProfile);
  },
  setChatAvatar(field: 'userAvatar' | 'botAvatar', image: string | null) {
    return request('/api/v1/chat/profile', chatProfile, { method: 'PUT', body: { field, image } });
  },
  chatStickers() {
    return request('/api/v1/chat/stickers', chatStickers);
  },
  chatUploadFile(file: File) {
    return uploadRequest('/api/v1/chat/files', file, chatFile);
  },
  chatUpload(file: File) {
    return uploadRequest('/api/v1/chat/media', file, z.object({ image: chatImage }));
  },

  authState(): Promise<AuthStateData> {
    return request('/api/v1/auth/state', authStateDataSchema);
  },
  me(): Promise<AuthMeData> {
    return request('/api/v1/auth/me', authMeDataSchema);
  },
  exchangeBootstrapCode(code: string): Promise<BootstrapExchangeData> {
    return request('/api/v1/auth/bootstrap/exchange', bootstrapExchangeDataSchema, {
      method: 'POST',
      body: { code },
    });
  },
  registrationOptions(label?: string): Promise<CeremonyOptions> {
    return request('/api/v1/auth/registration/options', ceremonyOptionsSchema, {
      method: 'POST',
      body: label ? { label } : {},
    });
  },
  verifyRegistration(
    ceremonyId: string,
    response: Record<string, unknown>,
  ): Promise<VerifyRegistrationResult> {
    return request('/api/v1/auth/registration/verify', registrationVerifyDataSchema, {
      method: 'POST',
      body: { ceremonyId, response },
    });
  },
  accountLogin(loginName: string): Promise<AccountLoginData> {
    return request('/api/v1/auth/accounts/login', accountLoginDataSchema, {
      method: 'POST',
      body: { loginName },
    });
  },
  verifyAccountLogin(
    ceremonyId: string,
    response: Record<string, unknown>,
  ): Promise<VerifyLoginResult> {
    return request('/api/v1/auth/accounts/login/verify', loginVerifyDataSchema, {
      method: 'POST',
      body: { ceremonyId, response },
    });
  },
  adminUnlockOptions(): Promise<CeremonyOptions> {
    return request('/api/v1/auth/admin/unlock/options', ceremonyOptionsSchema, {
      method: 'POST',
      body: {},
    });
  },
  verifyAdminUnlock(
    ceremonyId: string,
    response: Record<string, unknown>,
  ): Promise<AdminUnlockVerifyData> {
    return request('/api/v1/auth/admin/unlock/verify', adminUnlockVerifyDataSchema, {
      method: 'POST',
      body: { ceremonyId, response },
    });
  },
  lockAdmin(): Promise<AdminUnlockData> {
    return request('/api/v1/auth/admin/lock', adminUnlockDataSchema, { method: 'POST' });
  },
  setLoginVerification(required: boolean): Promise<AccountVerificationData> {
    return request('/api/v1/auth/account/verification', accountVerificationDataSchema, {
      method: 'PUT',
      body: { required },
    });
  },
  logout(): Promise<{ revoked: true }> {
    return request('/api/v1/auth/logout', revokeSessionDataSchema, { method: 'POST' });
  },
  sessions(): Promise<{ sessions: SessionSummary[] }> {
    return request('/api/v1/auth/sessions', sessionListDataSchema);
  },
  revokeSession(id: string): Promise<{ revoked: true }> {
    return request(`/api/v1/auth/sessions/${id}`, revokeSessionDataSchema, {
      method: 'DELETE',
    });
  },
  credentials(): Promise<{ credentials: PasskeyCredentialSummary[] }> {
    return request('/api/v1/auth/credentials', credentialListDataSchema);
  },
  revokeCredential(id: string): Promise<{ revoked: true }> {
    return request(`/api/v1/auth/credentials/${id}`, revokeSessionDataSchema, {
      method: 'DELETE',
    });
  },
  githubToken(): Promise<OwnerGithubTokenData> {
    return request('/api/v1/account/github-token', ownerGithubTokenDataSchema);
  },
  saveGithubToken(token: string): Promise<OwnerGithubTokenData> {
    return request('/api/v1/account/github-token', ownerGithubTokenDataSchema, {
      method: 'PUT',
      body: { token },
    });
  },
  deleteGithubToken(): Promise<OwnerGithubTokenData> {
    return request('/api/v1/account/github-token', ownerGithubTokenDataSchema, {
      method: 'DELETE',
    });
  },
  organizations(): Promise<OrganizationListData> {
    return request('/api/v1/organizations', organizationListDataSchema);
  },
  organizationActivity(
    organizationId: string,
    options: { cursor?: string; limit?: number; activityId?: string } = {},
  ): Promise<TeamActivityData> {
    const query = new URLSearchParams();
    if (options.cursor) query.set('cursor', options.cursor);
    if (options.limit) query.set('limit', String(options.limit));
    if (options.activityId) query.set('activityId', options.activityId);
    const suffix = query.toString() ? `?${query.toString()}` : '';
    return request(
      `/api/v1/organizations/${encodeURIComponent(organizationId)}/activity${suffix}`,
      teamActivityDataSchema,
    );
  },
  organizationActivityReview(
    organizationId: string,
    activityId: string,
  ): Promise<ActivityReviewData> {
    return request(
      `/api/v1/organizations/${encodeURIComponent(organizationId)}/activity/${encodeURIComponent(
        activityId,
      )}/review`,
      activityReviewDataSchema,
    );
  },
  organizationRollbacks(organizationId: string, activityId: string): Promise<RollbackListData> {
    return request(
      `/api/v1/organizations/${encodeURIComponent(organizationId)}/activity/${encodeURIComponent(
        activityId,
      )}/rollbacks`,
      rollbackListDataSchema,
    );
  },
  requestOrganizationRollback(
    organizationId: string,
    activityId: string,
    input: { clientRequestId: string },
  ): Promise<RollbackData> {
    return request(
      `/api/v1/organizations/${encodeURIComponent(organizationId)}/activity/${encodeURIComponent(
        activityId,
      )}/rollbacks`,
      rollbackDataSchema,
      { method: 'POST', body: input },
    );
  },
  requestRollbackMerge(
    organizationId: string,
    activityId: string,
    rollbackId: string,
    input: MergeRequestInput,
  ): Promise<MergeOperationData> {
    return request(
      `/api/v1/organizations/${encodeURIComponent(organizationId)}/activity/${encodeURIComponent(
        activityId,
      )}/rollbacks/${encodeURIComponent(rollbackId)}/merge`,
      mergeOperationDataSchema,
      { method: 'POST', body: input },
    );
  },
  recoveryGuide(organizationId: string, activityId: string): Promise<RecoveryGuide> {
    return request(
      `/api/v1/organizations/${encodeURIComponent(organizationId)}/activity/${encodeURIComponent(
        activityId,
      )}/recovery-guide`,
      recoveryGuideSchema,
    );
  },
  requestOrganizationMerge(
    organizationId: string,
    activityId: string,
    input: MergeRequestInput,
  ): Promise<MergeOperationData> {
    return request(
      `/api/v1/organizations/${encodeURIComponent(organizationId)}/activity/${encodeURIComponent(
        activityId,
      )}/merge`,
      mergeOperationDataSchema,
      { method: 'POST', body: input },
    );
  },
  publishTask(organizationId: string, input: PublishTaskInput): Promise<PublicationData> {
    return request(
      `/api/v1/organizations/${encodeURIComponent(organizationId)}/publications`,
      publicationDataSchema,
      { method: 'POST', body: input },
    );
  },
  publicationDraft(conversationId: string): Promise<PublicationDraftData> {
    return request(
      `/api/v1/conversations/${encodeURIComponent(conversationId)}/publish-draft`,
      publicationDraftDataSchema,
    );
  },
  publication(id: string): Promise<PublicationData> {
    return request(`/api/v1/publications/${encodeURIComponent(id)}`, publicationDataSchema);
  },
  publications(
    options: { repositoryId?: string; clientRequestId?: string; limit?: number } = {},
  ): Promise<PublicationListData> {
    const query = new URLSearchParams();
    if (options.repositoryId) query.set('repositoryId', options.repositoryId);
    if (options.clientRequestId) query.set('clientRequestId', options.clientRequestId);
    if (options.limit) query.set('limit', String(options.limit));
    const suffix = query.toString() ? `?${query.toString()}` : '';
    return request(`/api/v1/publications${suffix}`, publicationListDataSchema);
  },
  retryPublication(id: string): Promise<PublicationData> {
    return request(`/api/v1/publications/${encodeURIComponent(id)}/retry`, publicationDataSchema, {
      method: 'POST',
    });
  },
  bindOrganizationRepository(organizationId: string, fullName: string): Promise<OrganizationData> {
    return request(
      `/api/v1/organizations/${encodeURIComponent(organizationId)}/repository`,
      organizationDataSchema,
      { method: 'POST', body: { fullName } },
    );
  },
  repositories(): Promise<{ repositories: RepositorySummary[] }> {
    return request('/api/v1/repositories', repositoryListDataSchema);
  },
  updateRepositoryCheckCommands(
    repositoryId: string,
    checkCommands: string[] | null,
  ): Promise<RepositoryData> {
    return request(
      `/api/v1/repositories/${encodeURIComponent(repositoryId)}`,
      repositoryDataSchema,
      {
        method: 'PATCH',
        body: { checkCommands },
      },
    );
  },
  githubRepositories(q?: string): Promise<GithubRepositoryListData> {
    const query = q ? `?q=${encodeURIComponent(q)}` : '';
    return request(`/api/v1/github/repositories${query}`, githubRepositoryListDataSchema);
  },
  addRepository(
    fullName: string,
  ): Promise<{ repositoryId: string; runtime: RepositoryRuntimeData['runtime'] }> {
    return request('/api/v1/repositories', repositoryRuntimeDataSchema, {
      method: 'POST',
      body: { fullName },
    });
  },
  repositoryRuntime(repositoryId: string): Promise<RepositoryRuntimeData> {
    return request(
      `/api/v1/repositories/${encodeURIComponent(repositoryId)}/runtime`,
      repositoryRuntimeDataSchema,
    );
  },
  prepareRepository(repositoryId: string): Promise<RepositoryRuntimeData> {
    return request(
      `/api/v1/repositories/${encodeURIComponent(repositoryId)}/prepare`,
      repositoryRuntimeDataSchema,
      { method: 'POST' },
    );
  },
  wakeRepository(repositoryId: string): Promise<RepositoryActionData> {
    return request(
      `/api/v1/repositories/${encodeURIComponent(repositoryId)}/wake`,
      repositoryActionDataSchema,
      { method: 'POST' },
    );
  },
  sleepRepository(repositoryId: string): Promise<RepositoryActionData> {
    return request(
      `/api/v1/repositories/${encodeURIComponent(repositoryId)}/sleep`,
      repositoryActionDataSchema,
      { method: 'POST' },
    );
  },
  removeRepository(repositoryId: string): Promise<RepositoryData> {
    return request(
      `/api/v1/repositories/${encodeURIComponent(repositoryId)}`,
      repositoryDataSchema,
      { method: 'DELETE' },
    );
  },
  conversations(
    repositoryId: string,
    options: { limit?: number; cursor?: string; pending?: boolean } = {},
  ): Promise<ConversationListData> {
    const query = new URLSearchParams({ repositoryId });
    if (options.limit) {
      query.set('limit', String(options.limit));
    }
    if (options.cursor) {
      query.set('cursor', options.cursor);
    }
    if (options.pending) {
      query.set('pending', 'true');
    }
    return request(`/api/v1/conversations?${query.toString()}`, conversationListDataSchema);
  },
  /**
   * Lists conversations across every repository owned by the signed-in owner.
   * The API already scopes the query to the owner; this is used to recover the
   * repository of the most recently used task when this browser has no local
   * preference yet.
   */
  recentConversations(limit = 20): Promise<ConversationListData> {
    const query = new URLSearchParams({ limit: String(limit) });
    return request(`/api/v1/conversations?${query.toString()}`, conversationListDataSchema);
  },
  /**
   * Lists conversations across every repository of the signed-in owner. The
   * server scopes the query by the session owner, so omitting `repositoryId`
   * returns the owner-wide view used by 我的任务.
   */
  conversationsAll(
    options: { limit?: number; cursor?: string; pending?: boolean } = {},
  ): Promise<ConversationListData> {
    const query = new URLSearchParams();
    if (options.limit) query.set('limit', String(options.limit));
    if (options.cursor) query.set('cursor', options.cursor);
    if (options.pending) query.set('pending', 'true');
    const suffix = query.toString() ? `?${query.toString()}` : '';
    return request(`/api/v1/conversations${suffix}`, conversationListDataSchema);
  },
  createConversation(input: CreateConversationInput): Promise<ConversationDetailData> {
    return request('/api/v1/conversations', conversationDetailDataSchema, {
      method: 'POST',
      body: input,
    });
  },
  newTaskFromTaskPreview(taskId: string): Promise<NewTaskFromTaskPreviewData> {
    return request(
      `/api/v1/tasks/${encodeURIComponent(taskId)}/new-task-preview`,
      newTaskFromTaskPreviewDataSchema,
    );
  },
  createTaskFromTask(taskId: string, input: NewTaskFromTaskInput): Promise<NewTaskFromTaskData> {
    return request(
      `/api/v1/tasks/${encodeURIComponent(taskId)}/new-task`,
      newTaskFromTaskDataSchema,
      {
        method: 'POST',
        body: input,
      },
    );
  },
  conversation(id: string): Promise<ConversationDetailData> {
    return request(`/api/v1/conversations/${encodeURIComponent(id)}`, conversationDetailDataSchema);
  },
  messages(
    id: string,
    options: { before?: string; after?: string; limit?: number } = {},
  ): Promise<MessageListData> {
    const query = new URLSearchParams();
    if (options.before) {
      query.set('before', options.before);
    }
    if (options.after) {
      query.set('after', options.after);
    }
    if (options.limit) {
      query.set('limit', String(options.limit));
    }
    const queryString = query.toString();
    const suffix = queryString.length > 0 ? `?${queryString}` : '';
    return request(
      `/api/v1/conversations/${encodeURIComponent(id)}/messages${suffix}`,
      messageListDataSchema,
    );
  },
  message(id: string, messageId: string): Promise<MessageDetailData> {
    return request(
      `/api/v1/conversations/${encodeURIComponent(id)}/messages/${encodeURIComponent(messageId)}`,
      messageDetailDataSchema,
    );
  },
  sendMessage(id: string, input: CreateMessageInput): Promise<CreateMessageData> {
    return request(
      `/api/v1/conversations/${encodeURIComponent(id)}/messages`,
      createMessageDataSchema,
      { method: 'POST', body: input },
    );
  },
  activity(options: { beforeSeq?: string; limit?: number } = {}): Promise<ActivityData> {
    const query = new URLSearchParams();
    if (options.beforeSeq) query.set('beforeSeq', options.beforeSeq);
    if (options.limit) query.set('limit', String(options.limit));
    const suffix = query.toString() ? `?${query.toString()}` : '';
    return request(`/api/v1/activity${suffix}`, activityDataSchema);
  },
  searchHistory(
    input: {
      q?: string;
      repositoryId?: string;
      state?: string;
      cursor?: string;
      limit?: number;
    } = {},
  ): Promise<HistorySearchData> {
    const query = new URLSearchParams();
    if (input.q) query.set('q', input.q);
    if (input.repositoryId) query.set('repositoryId', input.repositoryId);
    if (input.state) query.set('state', input.state);
    if (input.cursor) query.set('cursor', input.cursor);
    if (input.limit) query.set('limit', String(input.limit));
    const suffix = query.toString() ? `?${query.toString()}` : '';
    return request(`/api/v1/history/search${suffix}`, historySearchDataSchema);
  },
  cleanupPreview(repositoryId?: string): Promise<CleanupPreviewData> {
    return request('/api/v1/cleanup/preview', cleanupPreviewDataSchema, {
      method: 'POST',
      body: repositoryId ? { repositoryId } : {},
    });
  },
  cleanupExecute(runId: string): Promise<CleanupExecuteData> {
    return request('/api/v1/cleanup/execute', cleanupExecuteDataSchema, {
      method: 'POST',
      body: { runId },
    });
  },
  cleanupRuns(): Promise<CleanupRunsData> {
    return request('/api/v1/cleanup/runs', cleanupRunsDataSchema);
  },
  uploadAttachment(conversationId: string, file: File): Promise<AttachmentUploadData> {
    return uploadRequest(
      `/api/v1/conversations/${encodeURIComponent(conversationId)}/attachments`,
      file,
      attachmentUploadDataSchema,
    );
  },
  taskReview(taskId: string): Promise<TaskReviewData> {
    return request(`/api/v1/tasks/${encodeURIComponent(taskId)}/review`, taskReviewDataSchema);
  },
  refreshTaskReview(taskId: string): Promise<TaskReviewData> {
    return request(
      `/api/v1/tasks/${encodeURIComponent(taskId)}/review/changes`,
      taskReviewDataSchema,
      { method: 'POST', body: {} },
    );
  },
  runTaskChecks(taskId: string): Promise<TaskReviewData> {
    return request(
      `/api/v1/tasks/${encodeURIComponent(taskId)}/review/checks`,
      taskReviewDataSchema,
      { method: 'POST', body: {} },
    );
  },
  taskCommand(
    taskId: string,
    action: 'start' | 'stop' | 'resume' | 'retry' | 'complete' | 'reopen',
    input: TaskCommandInput & { planRevision?: StartTaskInput['planRevision'] },
  ): Promise<TaskCommandData> {
    return request(`/api/v1/tasks/${encodeURIComponent(taskId)}/${action}`, taskCommandDataSchema, {
      method: 'POST',
      body: input,
    });
  },
  taskApprovals(taskId: string): Promise<TaskApprovalListData> {
    return request(
      `/api/v1/tasks/${encodeURIComponent(taskId)}/approvals`,
      taskApprovalListDataSchema,
    );
  },
  decideTaskApproval(
    taskId: string,
    approvalId: string,
    input: TaskApprovalDecisionInput,
  ): Promise<TaskApprovalDecisionData> {
    return request(
      `/api/v1/tasks/${encodeURIComponent(taskId)}/approvals/${encodeURIComponent(approvalId)}`,
      taskApprovalDecisionDataSchema,
      { method: 'POST', body: input },
    );
  },
  models(repositoryId: string): Promise<ModelListData> {
    return request(
      `/api/v1/repositories/${encodeURIComponent(repositoryId)}/models`,
      modelListDataSchema,
    );
  },
  branches(repositoryId: string): Promise<RepositoryBranchListData> {
    return request(
      `/api/v1/repositories/${encodeURIComponent(repositoryId)}/branches`,
      repositoryBranchListDataSchema,
    );
  },
  preferences(repositoryId: string): Promise<RepositoryPreferencesData> {
    return request(
      `/api/v1/repositories/${encodeURIComponent(repositoryId)}/preferences`,
      repositoryPreferencesDataSchema,
    );
  },
  savePreferences(
    repositoryId: string,
    input: RepositoryPreferencesInput,
  ): Promise<RepositoryPreferencesData> {
    return request(
      `/api/v1/repositories/${encodeURIComponent(repositoryId)}/preferences`,
      repositoryPreferencesDataSchema,
      { method: 'PUT', body: input },
    );
  },
};
