import type pg from 'pg';

export interface RepositoryRow {
  id: string;
  ownerId: string;
  /**
   * Set only for a confirmed organization-shared repository. Member access in
   * the platform derives from this column, so it is written after the broker
   * handshake, never while a binding is still being prepared.
   */
  organizationId: string | null;
  /**
   * Organisation whose binding is being prepared. A row with this set and
   * `organizationId` null is mid-switch: the supervisor must prepare the shared
   * credential boundary, but no member may use the repository yet.
   */
  pendingOrganizationId: string | null;
  /** Attempt token for a pending binding; a superseded switch must not run. */
  pendingBindingToken: string | null;
  pendingBindingStartedAt: Date | null;
  fullName: string;
  defaultBranch: string;
  bridgeUrl: string | null;
  bridgeCredentialRef: string | null;
  /**
   * Raw JSONB value from `repositories.check_commands`: null means the global
   * default, anything else is validated by the review service before execution.
   */
  checkCommands: unknown;
  status: 'provisioning' | 'active' | 'sleeping' | 'error';
  /** Repository removal state; a preparation must not start while not `none`. */
  deletionState: string;
}

/**
 * True when this repository must be prepared with the shared-account boundary
 * (broker credentials, no personal gh/SSH material). A confirmed binding and an
 * in-progress binding both need it; only a confirmed one also opens member
 * access on the platform side.
 */
export function needsSharedRuntime(repository: RepositoryRow): boolean {
  // A partially built row (or a legacy fixture) may omit the pending column;
  // only an actual id makes the repository shared.
  return Boolean(repository.organizationId ?? repository.pendingOrganizationId);
}

export interface InstanceRow {
  repositoryId: string;
  fullName: string;
  defaultBranch: string;
  state: 'sleeping' | 'starting' | 'online' | 'stopping' | 'fault';
  desiredState: 'sleeping' | 'online';
  reasonCode: string;
  reasonDetail: string | null;
  waitingFor: string | null;
  queuePriority: number;
  wakeRequestedAt: Date | null;
  activationRequestedAt: Date | null;
  lastActivityAt: Date | null;
  lastProgressAt: Date | null;
  lastStartedAt: Date | null;
  lastOnlineAt: Date | null;
  lastStoppedAt: Date | null;
  lastHealthAt: Date | null;
  pid: number | null;
  port: number | null;
  bridgePort: number | null;
  profile: string | null;
  ownership: Record<string, unknown>;
  attemptCount: number;
  errorCode: string | null;
  errorDetail: string | null;
  memoryCurrentBytes: number | null;
  memoryPeakBytes: number | null;
  memoryLimitBytes: number | null;
  memoryEvents: Record<string, number>;
  resourceState: string;
  resourceDetail: string | null;
  resourceCheckedAt: Date | null;
  gitState: 'none' | 'preparing' | 'ready' | 'failed';
  gitPhase: string | null;
  gitProgress: number | null;
  gitDetail: string | null;
  gitStartedAt: Date | null;
  gitFinishedAt: Date | null;
  gitAttempts: number;
  gitHead: string | null;
  createdAt: Date;
  updatedAt: Date;
}

/**
 * Stable identity for one prepared instance row. It changes when the row is
 * recreated or its profile changes, but not when the process merely restarts,
 * so a stale draft can be rejected after a real instance rebuild without
 * treating every sleep/wake as a new instance.
 */
export function instanceIdentity(
  row: Pick<InstanceRow, 'repositoryId' | 'profile' | 'createdAt'>,
): string {
  return `${row.repositoryId}:${row.profile ?? 'none'}:${new Date(row.createdAt).toISOString()}`;
}

export interface TaskGate {
  active: number;
  waiting: number;
  pendingOperations: number;
}

const INSTANCE_COLUMNS = `
  i.repository_id as "repositoryId", r.full_name as "fullName", r.default_branch as "defaultBranch",
  i.state, i.desired_state as "desiredState", i.reason_code as "reasonCode",
  i.reason_detail as "reasonDetail", i.waiting_for as "waitingFor", i.queue_priority as "queuePriority",
  i.wake_requested_at as "wakeRequestedAt", i.activation_requested_at as "activationRequestedAt",
  i.last_activity_at as "lastActivityAt",
  i.last_progress_at as "lastProgressAt", i.last_started_at as "lastStartedAt",
  i.last_online_at as "lastOnlineAt",
  i.last_stopped_at as "lastStoppedAt", i.last_health_at as "lastHealthAt",
  i.pid, i.port, i.bridge_port as "bridgePort", i.profile, i.ownership, i.attempt_count as "attemptCount", i.error_code as "errorCode",
  i.error_detail as "errorDetail",
  i.memory_current_bytes as "memoryCurrentBytes", i.memory_peak_bytes as "memoryPeakBytes",
  i.memory_limit_bytes as "memoryLimitBytes", i.memory_events as "memoryEvents",
  i.resource_state as "resourceState", i.resource_detail as "resourceDetail",
  i.resource_checked_at as "resourceCheckedAt",
  i.git_state as "gitState", i.git_phase as "gitPhase", i.git_progress as "gitProgress",
  i.git_detail as "gitDetail", i.git_started_at as "gitStartedAt", i.git_finished_at as "gitFinishedAt",
  i.git_attempts as "gitAttempts", i.git_head as "gitHead",
  i.created_at as "createdAt",
  i.updated_at as "updatedAt"
`;

/** Durable supervisor state. The platform API reads the same rows. */
export class SupervisorStore {
  constructor(private readonly pool: pg.Pool) {}

  async getRepository(repositoryId: string): Promise<RepositoryRow | null> {
    const result = await this.pool.query<{
      id: string;
      owner_id: string;
      organization_id: string | null;
      pending_organization_id: string | null;
      pending_binding_token: string | null;
      pending_binding_started_at: Date | null;
      full_name: string;
      default_branch: string;
      bridge_url: string | null;
      bridge_credential_ref: string | null;
      check_commands: unknown;
      status: RepositoryRow['status'];
      deletion_state: string;
    }>(
      `select id, owner_id, organization_id, pending_organization_id, pending_binding_token,
              pending_binding_started_at, full_name, default_branch, bridge_url,
              bridge_credential_ref, check_commands, status, deletion_state
         from repositories where id = $1 limit 1`,
      [repositoryId],
    );
    const row = result.rows[0];
    return row
      ? {
          id: row.id,
          ownerId: row.owner_id,
          organizationId: row.organization_id,
          pendingOrganizationId: row.pending_organization_id,
          pendingBindingToken: row.pending_binding_token,
          pendingBindingStartedAt: row.pending_binding_started_at,
          fullName: row.full_name,
          defaultBranch: row.default_branch,
          bridgeUrl: row.bridge_url,
          bridgeCredentialRef: row.bridge_credential_ref,
          checkCommands: row.check_commands,
          status: row.status,
          deletionState: row.deletion_state,
        }
      : null;
  }

  async getRepositoryByFullName(fullName: string): Promise<RepositoryRow | null> {
    const result = await this.pool.query<{ id: string }>(
      `select id from repositories where full_name = $1 limit 1`,
      [fullName],
    );
    const id = result.rows[0]?.id;
    return id ? this.getRepository(id) : null;
  }

  async firstOwnerId(): Promise<string | null> {
    const result = await this.pool.query<{ id: string }>(
      `select id from owners order by created_at limit 1`,
    );
    return result.rows[0]?.id ?? null;
  }

  /**
   * Returns every MoYu owner UUID that may originate workspace tasks for this
   * repository. Personal repositories allow their owner; shared organisation
   * repositories (including while a binding switch is pending) allow every
   * active member of that organisation plus the repository owner.
   */
  async workspaceAllowedOwnerIds(
    repository: Pick<RepositoryRow, 'ownerId' | 'organizationId' | 'pendingOrganizationId'>,
  ): Promise<string[]> {
    const ids = new Set<string>();
    if (repository.ownerId) ids.add(repository.ownerId);
    const organizationId = repository.organizationId ?? repository.pendingOrganizationId;
    if (organizationId) {
      const result = await this.pool.query<{ owner_id: string }>(
        `select om.owner_id
           from organization_members om
           join owners o on o.id = om.owner_id
          where om.organization_id = $1
            and o.status = 'active'
          order by om.created_at, om.owner_id`,
        [organizationId],
      );
      for (const row of result.rows) {
        ids.add(row.owner_id);
      }
    }
    if (ids.size === 0) {
      const first = await this.firstOwnerId();
      if (first) ids.add(first);
    }
    return [...ids];
  }

  /**
   * Resets a repository's Bridge pull cursor when the runtime's event log has
   * a lower highest sequence than PostgreSQL (for example after switching to a
   * fresh runtime home/stateDir).
   */
  async resetCursorIfAheadOf(repositoryId: string, maxEventSeq: number): Promise<boolean> {
    const result = await this.pool.query(
      `update runtime_cursors
          set cursor = 0, updated_at = now()
        where repository_id = $1
          and cursor > $2`,
      [repositoryId, String(Math.max(0, Math.floor(maxEventSeq)))],
    );
    return (result.rowCount ?? 0) > 0;
  }

  async getInstance(repositoryId: string): Promise<InstanceRow | null> {
    const result = await this.pool.query<InstanceRow>(
      `select ${INSTANCE_COLUMNS}
         from repository_instances i join repositories r on r.id = i.repository_id
        where i.repository_id = $1 limit 1`,
      [repositoryId],
    );
    return result.rows[0] ?? null;
  }

  async listInstances(): Promise<InstanceRow[]> {
    const result = await this.pool.query<InstanceRow>(
      `select ${INSTANCE_COLUMNS}
         from repository_instances i join repositories r on r.id = i.repository_id
        order by i.updated_at`,
    );
    return result.rows;
  }

  async createInstance(
    repositoryId: string,
    state: InstanceRow['state'],
    desiredState: InstanceRow['desiredState'],
    reasonCode: string,
    fields: { profile?: string | null; port?: number | null; bridgePort?: number | null } = {},
  ): Promise<void> {
    await this.pool.query(
      `insert into repository_instances
         (repository_id, state, desired_state, reason_code, profile, port, bridge_port)
       values ($1, $2, $3, $4, $5, $6, $7)
       on conflict (repository_id) do nothing`,
      [
        repositoryId,
        state,
        desiredState,
        reasonCode,
        fields.profile ?? null,
        fields.port ?? null,
        fields.bridgePort ?? null,
      ],
    );
  }

  async updateInstance(
    repositoryId: string,
    fields: Partial<{
      state: InstanceRow['state'];
      desiredState: InstanceRow['desiredState'];
      reasonCode: string;
      reasonDetail: string | null;
      waitingFor: string | null;
      queuePriority: number;
      wakeRequestedAt: Date | null;
      activationRequestedAt: Date | null;
      lastActivityAt: Date | null;
      lastProgressAt: Date | null;
      lastStartedAt: Date | null;
      lastOnlineAt: Date | null;
      lastStoppedAt: Date | null;
      lastHealthAt: Date | null;
      pid: number | null;
      port: number | null;
      bridgePort: number | null;
      profile: string | null;
      ownership: Record<string, unknown>;
      attemptCount: number;
      errorCode: string | null;
      errorDetail: string | null;
      memoryCurrentBytes: number | null;
      memoryPeakBytes: number | null;
      memoryLimitBytes: number | null;
      memoryEvents: Record<string, number>;
      resourceState: string;
      resourceDetail: string | null;
      resourceCheckedAt: Date | null;
      gitState: InstanceRow['gitState'];
      gitPhase: string | null;
      gitProgress: number | null;
      gitDetail: string | null;
      gitStartedAt: Date | null;
      gitFinishedAt: Date | null;
      gitAttempts: number;
      gitHead: string | null;
    }>,
  ): Promise<void> {
    const column: Record<string, string> = {
      state: 'state',
      desiredState: 'desired_state',
      reasonCode: 'reason_code',
      reasonDetail: 'reason_detail',
      waitingFor: 'waiting_for',
      queuePriority: 'queue_priority',
      wakeRequestedAt: 'wake_requested_at',
      activationRequestedAt: 'activation_requested_at',
      lastActivityAt: 'last_activity_at',
      lastProgressAt: 'last_progress_at',
      lastStartedAt: 'last_started_at',
      lastOnlineAt: 'last_online_at',
      lastStoppedAt: 'last_stopped_at',
      lastHealthAt: 'last_health_at',
      pid: 'pid',
      port: 'port',
      bridgePort: 'bridge_port',
      profile: 'profile',
      ownership: 'ownership',
      attemptCount: 'attempt_count',
      errorCode: 'error_code',
      errorDetail: 'error_detail',
      memoryCurrentBytes: 'memory_current_bytes',
      memoryPeakBytes: 'memory_peak_bytes',
      memoryLimitBytes: 'memory_limit_bytes',
      memoryEvents: 'memory_events',
      resourceState: 'resource_state',
      resourceDetail: 'resource_detail',
      resourceCheckedAt: 'resource_checked_at',
      gitState: 'git_state',
      gitPhase: 'git_phase',
      gitProgress: 'git_progress',
      gitDetail: 'git_detail',
      gitStartedAt: 'git_started_at',
      gitFinishedAt: 'git_finished_at',
      gitAttempts: 'git_attempts',
      gitHead: 'git_head',
    };
    const entries = Object.entries(fields).filter(([, value]) => value !== undefined);
    if (entries.length === 0) return;
    const assignments = entries.map(([key], index) => `${column[key]} = $${index + 2}`);
    await this.pool.query(
      `update repository_instances set ${assignments.join(', ')}, updated_at = now()
        where repository_id = $1`,
      [repositoryId, ...entries.map(([, value]) => value)],
    );
  }

  async recordResourceSample(input: {
    scope: 'host' | 'aggregate' | 'platform' | 'instance';
    repositoryId?: string | null;
    memoryCurrentBytes?: number | null;
    memoryPeakBytes?: number | null;
    memoryLimitBytes?: number | null;
    memoryEvents?: Record<string, number>;
    oomKillCount?: number;
    hostMemAvailableBytes?: number | null;
    pressure?: Record<string, unknown>;
    detail?: Record<string, unknown>;
  }): Promise<void> {
    await this.pool.query(
      `insert into runtime_resource_samples
         (scope, repository_id, memory_current_bytes, memory_peak_bytes, memory_limit_bytes,
          memory_events, oom_kill_count, host_mem_available_bytes, pressure, detail)
       values ($1,$2,$3,$4,$5,$6::jsonb,$7,$8,$9::jsonb,$10::jsonb)`,
      [
        input.scope,
        input.repositoryId ?? null,
        input.memoryCurrentBytes ?? null,
        input.memoryPeakBytes ?? null,
        input.memoryLimitBytes ?? null,
        JSON.stringify(input.memoryEvents ?? {}),
        input.oomKillCount ?? 0,
        input.hostMemAvailableBytes ?? null,
        JSON.stringify(input.pressure ?? {}),
        JSON.stringify(input.detail ?? {}),
      ],
    );
  }

  /** Keeps the legacy repository status column consistent with the supervisor projection. */
  async syncRepositoryStatus(repositoryId: string, state: InstanceRow['state']): Promise<void> {
    const status =
      state === 'online' || state === 'starting' || state === 'stopping'
        ? 'active'
        : state === 'fault'
          ? 'error'
          : 'sleeping';
    await this.pool.query(
      `update repositories set status = $2, updated_at = now()
        where id = $1 and status is distinct from $2`,
      [repositoryId, status],
    );
  }

  async recordProgress(repositoryId: string): Promise<Date | null> {
    const result = await this.pool.query<{ at: Date | null; activity: Date | null }>(
      `select (select max(updated_at) from task_links where repository_id = $1) as at,
              (select max(updated_at) from conversations where repository_id = $1) as activity`,
      [repositoryId],
    );
    const at = result.rows[0]?.at ?? null;
    const activity = result.rows[0]?.activity ?? null;
    if (at) {
      await this.pool.query(
        `update repository_instances
            set last_progress_at = greatest(coalesce(last_progress_at, $2), $2),
                last_activity_at = greatest(coalesce(last_activity_at, $3), $3),
                updated_at = now()
          where repository_id = $1`,
        [repositoryId, at, activity ?? at],
      );
    }
    return at;
  }

  async taskGate(repositoryId: string): Promise<TaskGate> {
    const result = await this.pool.query<{
      active: string;
      waiting: string;
      ops: string;
    }>(
      `select
         (select count(*) from task_links
           where repository_id = $1 and state::text in
             ('pending_admission','queued','discussing','running','stopping')) as active,
         (select count(*) from task_links
           where repository_id = $1 and state::text in
             ('waiting_input','awaiting_review','stopped','blocked','failed')) as waiting,
         (select count(*) from task_operations
           where repository_id = $1 and state in ('queued','running')) as ops`,
      [repositoryId],
    );
    const row = result.rows[0];
    return {
      active: Number(row?.active ?? 0),
      waiting: Number(row?.waiting ?? 0),
      pendingOperations: Number(row?.ops ?? 0),
    };
  }

  /**
   * The active execution lease, including a delivery that has not yet written a
   * task row. Restart/sleep gates must inspect this row as well as task_links;
   * otherwise a delivery admitted between the gate check and stop can be killed.
   */
  async activeExecutionLease(
    repositoryId: string,
  ): Promise<{ id: string; holderId: string; fencingToken: string } | null> {
    const result = await this.pool.query<{
      id: string;
      holder_id: string;
      fencing_token: string;
    }>(
      `select id, holder_id, fencing_token
         from runtime_leases
        where repository_id = $1 and state = 'active'
          and (expires_at is null or expires_at > now())
        limit 1`,
      [repositoryId],
    );
    const row = result.rows[0];
    return row
      ? { id: row.id, holderId: row.holder_id, fencingToken: String(row.fencing_token) }
      : null;
  }

  async pendingWakeInstances(): Promise<InstanceRow[]> {
    const result = await this.pool.query<InstanceRow>(
      `select ${INSTANCE_COLUMNS}
         from repository_instances i join repositories r on r.id = i.repository_id
        where i.desired_state = 'online'
          and i.state in ('sleeping','fault')
        order by i.queue_priority, i.wake_requested_at nulls last, i.last_activity_at nulls last`,
    );
    return result.rows;
  }

  async onlineInstances(): Promise<InstanceRow[]> {
    const result = await this.pool.query<InstanceRow>(
      `select ${INSTANCE_COLUMNS}
         from repository_instances i join repositories r on r.id = i.repository_id
        where i.state in ('starting','online','stopping')
        order by i.last_activity_at nulls last, i.updated_at`,
    );
    return result.rows;
  }

  async setBridgeBinding(
    repositoryId: string,
    input: { bridgeUrl: string; credentialRef: string; callbackTokenHash: string },
  ): Promise<void> {
    await this.pool.query(
      `update repositories
          set bridge_url = $2, bridge_credential_ref = $3,
              bridge_callback_token_hash = $4, updated_at = now()
        where id = $1`,
      [repositoryId, input.bridgeUrl, input.credentialRef, input.callbackTokenHash],
    );
  }

  /**
   * Forgets a removed repository's runtime binding: its instance row, pull
   * cursor and Bridge credentials. The repository row, tasks, conversations,
   * leases and PR links stay for history and a later re-add.
   */
  async forgetRepositoryRuntime(repositoryId: string): Promise<void> {
    const client = await this.pool.connect();
    try {
      await client.query('begin');
      await client.query('delete from runtime_cursors where repository_id = $1', [repositoryId]);
      await client.query('delete from repository_instances where repository_id = $1', [
        repositoryId,
      ]);
      await client.query(
        `update repositories
            set bridge_url = null, bridge_credential_ref = null,
                bridge_callback_token_hash = null, updated_at = now()
          where id = $1`,
        [repositoryId],
      );
      await client.query('commit');
    } catch (error) {
      await client.query('rollback');
      throw error;
    } finally {
      client.release();
    }
  }

  async setLastActivity(repositoryId: string, at: Date): Promise<void> {
    await this.pool.query(
      `update repository_instances
          set last_activity_at = greatest(coalesce(last_activity_at, $2), $2), updated_at = now()
        where repository_id = $1`,
      [repositoryId, at],
    );
  }
}
