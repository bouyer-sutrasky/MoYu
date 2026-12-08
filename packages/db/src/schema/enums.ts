import { pgEnum } from 'drizzle-orm/pg-core';

export const authChallengeKind = pgEnum('auth_challenge_kind', ['registration', 'authentication']);

/**
 * What a WebAuthn challenge is allowed to authorise. A challenge is bound to an
 * account and a purpose, so a login ceremony can never unlock the administrator
 * surface and an admin-unlock ceremony can never mint a login session.
 */
export const authChallengePurpose = pgEnum('auth_challenge_purpose', [
  'login',
  'admin_unlock',
  'registration',
]);

export const bootstrapCodePurpose = pgEnum('bootstrap_code_purpose', [
  'initial',
  'recovery',
  'enrollment',
]);

/** Fixed organisation roles. Only `sutrasky` is the administrator. */
export const accountRole = pgEnum('account_role', ['admin', 'member']);

/** A disabled account keeps its UUID, credentials and history but cannot sign in. */
export const accountStatus = pgEnum('account_status', ['active', 'disabled']);

/** How the current session proved the account: typed login name or a passkey. */
export const sessionAuthMethod = pgEnum('session_auth_method', ['name', 'passkey']);

export const repositoryStatus = pgEnum('repository_status', [
  'provisioning',
  'active',
  'sleeping',
  'error',
]);

/**
 * Host supervisor lifecycle for one repository runtime. `fault` means the
 * supervisor could not start or lost the instance; it is never counted as an
 * online slot and never retried in a loop without an explicit owner action.
 */
export const runtimeInstanceState = pgEnum('runtime_instance_state', [
  'sleeping',
  'starting',
  'online',
  'stopping',
  'fault',
]);

/** What the supervisor should converge to after a restart. */
export const runtimeDesiredState = pgEnum('runtime_desired_state', ['sleeping', 'online']);

export const conversationMode = pgEnum('conversation_mode', ['work', 'chat']);

export const executionMode = pgEnum('execution_mode', ['execute', 'discuss']);

/** Where a Work conversation was started: the web composer, or an imported GitHub ticket. */
export const conversationSource = pgEnum('conversation_source', ['web', 'github']);

export const taskOperationKind = pgEnum('task_operation_kind', [
  'start',
  'pause',
  'resume',
  'retry',
  'complete',
  'reopen',
  'approval',
]);

export const taskOperationState = pgEnum('task_operation_state', [
  'queued',
  'running',
  'succeeded',
  'failed',
]);

/** One real worker approval request and the owner's decision on it. */
export const taskApprovalState = pgEnum('task_approval_state', [
  'pending',
  'approved',
  'rejected',
  'cancelled',
]);

export const messageDirection = pgEnum('message_direction', ['inbound', 'outbound']);

export const deliveryState = pgEnum('delivery_state', [
  'pending',
  'delivering',
  'delivered',
  'failed',
]);

/**
 * Mirrors the task states in docs/API-CONTRACTS.md. Upstream ticket state stays
 * authoritative in superagent; this is the projection shown by the platform.
 */
export const taskState = pgEnum('task_state', [
  'pending_admission',
  'discussing',
  'queued',
  'running',
  'waiting_input',
  'awaiting_review',
  'stopping',
  'stopped',
  'blocked',
  'failed',
  'completed',
  'closed_unmerged',
  'not_accepted',
]);

export const runtimeLeaseState = pgEnum('runtime_lease_state', ['active', 'released', 'expired']);

export const artifactType = pgEnum('artifact_type', [
  'diff',
  'check_report',
  'pull_request',
  'attachment',
  'log',
  'other',
]);

/** Worktree cleanup audit: a preview run or the execution confirmed from one. */
export const cleanupRunMode = pgEnum('cleanup_run_mode', ['preview', 'execute']);

export const cleanupRunStatus = pgEnum('cleanup_run_status', [
  'preview',
  'running',
  'completed',
  'partial',
  'failed',
]);

export const cleanupItemState = pgEnum('cleanup_item_state', [
  'planned',
  'removed',
  'skipped',
  'failed',
  'already_cleaned',
]);
