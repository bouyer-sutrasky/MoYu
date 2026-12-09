import type pg from 'pg';
import { githubRequirementUrl } from '@moyu/contracts';

import { taskStateSchema, type ArtifactSummary } from '@moyu/contracts';
import type { RuntimeBridgeClient, BridgeEvent } from '@moyu/runtime-client';

import type { DispatcherLogger } from './logger';
import { bridgeErrorMessage, type RepositoryBinding } from './runtime';
import { claimExecution, reconcileExecutionClaimOn } from './reservations';
import { appendEventSql } from './events-sql';
import { sendRoutedNotice } from './routed-notices';
import { endedState, stateFromSnapshot, TASK_COLUMNS, taskSummary, type TaskRow } from './tasks';
import {
  PAUSE_RECHECK_NEXT_STEP,
  pauseEvidenceProblem,
  pauseEvidenceProven,
  pauseRecheckBindingFromEvidence,
  pauseRecheckBindingProblem,
  pauseRecheckRequested,
} from './pause-evidence';
import {
  acquireExecutionLeaseOn,
  recordIgnoredEvidenceFailureOn,
  releaseTaskLeaseOn,
  settleIgnoredAdmissionOn,
  verifyIgnoredGenerationOn,
  type IgnoredAdmissionSettlement,
} from './leases';

/** Last projection branch per Bridge event, for lifecycle diagnostics/tests. */
export const projectionBranches = new Map<string, string>();
const PROJECTION_BRANCH_LIMIT = 500;

interface ProjectedTask {
  task: TaskRow;
}

function asRecord(value: unknown): Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function asString(value: unknown): string | null {
  return typeof value === 'string' && value.length > 0 ? value : null;
}

function asNumber(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function stateOf(value: unknown): string {
  const parsed = taskStateSchema.safeParse(value);
  return parsed.success ? parsed.data : 'queued';
}

async function taskByConversation(
  client: pg.PoolClient,
  conversationId: string,
  repositoryId: string,
): Promise<TaskRow | null> {
  const result = await client.query<TaskRow>(
    `select ${TASK_COLUMNS} from task_links t
      where t.conversation_id = $1 and t.repository_id = $2 limit 1`,
    [conversationId, repositoryId],
  );
  return result.rows[0] ?? null;
}

async function taskByTicket(
  client: pg.PoolClient,
  ticketId: string,
  repositoryId: string,
): Promise<TaskRow | null> {
  const result = await client.query<TaskRow>(
    `select ${TASK_COLUMNS} from task_links t
      where t.upstream_ticket_id = $1 and t.repository_id = $2 limit 1`,
    [ticketId, repositoryId],
  );
  return result.rows[0] ?? null;
}

async function emit(
  client: pg.PoolClient,
  repository: RepositoryBinding,
  event: BridgeEvent,
  type: string,
  conversationId: string | null,
  taskId: string | null,
  payload: Record<string, unknown>,
): Promise<void> {
  await appendEventSql(client, {
    type,
    source: 'bridge',
    sourceEventId: event.id,
    repositoryId: repository.id,
    conversationId,
    taskId,
    payload,
    occurredAt: new Date(event.at),
  });
}

function traceBranch(eventId: string, branch: string): void {
  projectionBranches.set(eventId, branch);
  while (projectionBranches.size > PROJECTION_BRANCH_LIMIT) {
    const oldest = projectionBranches.keys().next().value;
    if (oldest === undefined) break;
    projectionBranches.delete(oldest);
  }
}

async function applyTaskEvent(
  client: pg.PoolClient,
  repository: RepositoryBinding,
  event: BridgeEvent,
  logger: DispatcherLogger,
): Promise<void> {
  const data = asRecord(event.data);
  const ticketId = asString(data.ticketId);
  if (!ticketId) {
    traceBranch(event.id, 'return-no-ticket-id');
    logger.warn(
      { event: 'bridge.event_invalid', bridgeEvent: event.id },
      'ticket event had no ticketId',
    );
    return;
  }
  const conversationId = asString(data.conversationId);
  const existing = conversationId
    ? await taskByConversation(client, conversationId, repository.id)
    : await taskByTicket(client, ticketId, repository.id);
  if (!existing) {
    traceBranch(event.id, 'return-task-missing');
    // The run may not have linked the ticket yet; a later ticket.linked event
    // carries the conversation. Dropping the projection is safer than
    // inventing a task row.
    logger.warn(
      { event: 'bridge.task_unmapped', bridgeEvent: event.id, ticketId },
      'ticket event arrived before the platform task was linked',
    );
    return;
  }

  let next: TaskRow | null = existing;
  if (event.type === 'ticket.linked') {
    const base = asRecord(data.base);
    const baseBranch = asString(base.branch);
    const baseCommit = asString(base.commit);
    const model = asRecord(base.model);
    const provider = asString(model.provider);
    const modelName = asString(model.model);
    const effort = asString(model.reasoningEffort);
    const updated = await client.query(
      `update task_links
          set upstream_ticket_id = $3,
              upstream_thread_id = coalesce(upstream_thread_id, $4),
              state = $5,
              base_branch = coalesce($6, base_branch),
              base_commit = coalesce($7, base_commit),
              model_id = coalesce($8, model_id),
              model_reasoning_effort = coalesce($9, model_reasoning_effort),
              last_event_seq = greatest(coalesce(last_event_seq, 0), $10),
              version = version + 1,
              updated_at = now()
        where id = $1 and repository_id = $2
          and (last_event_seq is null or last_event_seq < $10)`,
      [
        existing.id,
        repository.id,
        ticketId,
        `workspace:${existing.conversationId}`,
        stateOf(data.state),
        baseBranch,
        baseCommit,
        provider && modelName ? `${provider}/${modelName}` : null,
        effort,
        event.seq,
      ],
    );
    if (baseCommit) {
      await client.query(
        `update conversations set base_commit = coalesce(base_commit, $2), updated_at = now() where id = $1`,
        [existing.conversationId, baseCommit],
      );
    }
    next = await taskByConversation(client, existing.conversationId, repository.id);
    if (next && (updated.rowCount ?? 0) > 0) {
      await emit(client, repository, event, 'task.linked', next.conversationId, next.id, {
        task: taskSummary(next),
      });
    }
    // A progress event may have arrived before this link; project it now, in
    // the same transaction that advances the page cursor.
    await flushDeferredEvents(client, repository, ticketId);
    return;
  }

  if (event.type === 'ticket.state_changed') {
    const question = asString(data.question);
    const assignmentId = asString(data.assignmentId);
    const leaseId = asString(data.leaseId);
    const fencingToken = asString(data.fencingToken);
    if (assignmentId && leaseId && fencingToken) {
      const active = await client.query<{ id: string; fencing_token: string }>(
        `select id, fencing_token from runtime_leases
          where repository_id = $1 and state = 'active'
            and (expires_at is null or expires_at > now())
          order by fencing_token desc limit 1`,
        [repository.id],
      );
      const activeLease = active.rows[0];
      const currentGeneration =
        activeLease !== undefined &&
        activeLease.id === leaseId &&
        String(activeLease.fencing_token) === fencingToken;
      // Admission reservations are keyed either by task (older generations) or
      // by task + fencing token (a later rework after the first lease ended).
      // Prefer the generation key so a stale legacy row cannot mask the current
      // admission.
      const reservation = await client.query<{
        assignment_id: string;
        lease_id: string;
        fencing_token: string;
        state: string;
      }>(
        `select assignment_id, lease_id, fencing_token, state
           from execution_reservations
          where repository_id = $1 and request_key in ($2, $3)
          order by case when request_key = $3 then 0 else 1 end
          limit 1`,
        [repository.id, `admit:${existing.id}`, `admit:${existing.id}:${fencingToken}`],
      );
      const reserved = reservation.rows[0];
      // Only queued/running advance a task. A generation that is not the current
      // live one may never promote it, whatever the reservation says: a matching
      // reservation records what was once admitted, not what is live now. This
      // covers an expired, superseded or released lease alike, and it leaves
      // de-escalating events (stopped/completed) free to project.
      const eventTarget = stateOf(data.state);
      const promotes = eventTarget === 'queued' || eventTarget === 'running';
      const reservationMismatch =
        reserved !== undefined &&
        (reserved.assignment_id !== assignmentId ||
          reserved.lease_id !== leaseId ||
          String(reserved.fencing_token) !== fencingToken);
      // A turn the runtime already replaced must not project either: the lease
      // ledger records that this Assignment was superseded, so its late state
      // event is history even though the generation still matches. Nothing moves
      // the reservation back; only the authoritative snapshot may adopt forward.
      const supersededEvent =
        reserved !== undefined &&
        reserved.lease_id === leaseId &&
        String(reserved.fencing_token) === fencingToken &&
        reserved.assignment_id !== assignmentId
          ? await client.query(
              `select 1 from runtime_lease_events
                where lease_id = $1 and type = 'assignment_superseded'
                  and detail->>'fromAssignmentId' = $2
                limit 1`,
              [leaseId, assignmentId],
            )
          : undefined;
      if ((supersededEvent?.rowCount ?? 0) > 0) {
        await client.query(
          `update task_links
              set stop_evidence = coalesce(stop_evidence, '{}'::jsonb) || $2::jsonb,
                  last_event_seq = greatest(coalesce(last_event_seq, 0), $3),
                  version = version + 1,
                  updated_at = now()
            where id = $1`,
          [existing.id, JSON.stringify({ admissionProjection: 'stale_assignment' }), event.seq],
        );
        traceBranch(event.id, 'return-stale-assignment');
        return;
      }
      if (!currentGeneration && (promotes || reservationMismatch)) {
        // A late event from another generation must not project queued/running
        // over a stopped task or advance its state; keep the projection and
        // record the mismatch, while still consuming the event cursor.
        await client.query(
          `update task_links
              set stop_evidence = coalesce(stop_evidence, '{}'::jsonb) || $2::jsonb,
                  last_event_seq = greatest(coalesce(last_event_seq, 0), $3),
                  version = version + 1,
                  updated_at = now()
            where id = $1`,
          [existing.id, JSON.stringify({ admissionProjection: 'stale_generation' }), event.seq],
        );
        traceBranch(event.id, 'return-stale-generation');
        return;
      }
    }
    const target = stateOf(data.state);
    if (
      (existing.state === 'stopped' || existing.state === 'paused') &&
      (target === 'queued' || target === 'running')
    ) {
      // A projected state event cannot reactivate a stopped/paused task, even
      // when its generation matches or it carries no identity at all.
      await client.query(
        `update task_links
            set stop_evidence = coalesce(stop_evidence, '{}'::jsonb) || $2::jsonb,
                last_event_seq = greatest(coalesce(last_event_seq, 0), $3),
                version = version + 1,
                updated_at = now()
          where id = $1`,
        [existing.id, JSON.stringify({ admissionProjection: 'stale_state' }), event.seq],
      );
      return;
    }
    const updated = await client.query(
      `update task_links
          set state = case when state in ('stopped', 'stopping') then state else $2 end,
              question = $3::text,
              question_message_id = case when $3::text is null then null else question_message_id end,
              runtime_ended = case when $2::text in ('queued','running','discussing','waiting_input',
                                                     'awaiting_review','stopping','pending_admission')
                                   then '{}'::jsonb else runtime_ended end,
              last_event_seq = greatest(coalesce(last_event_seq, 0), $4),
              version = version + 1,
              updated_at = now()
        where id = $1 and (last_event_seq is null or last_event_seq < $4)`,
      [existing.id, target, question, event.seq],
    );
    if ((updated.rowCount ?? 0) === 0) {
      traceBranch(event.id, 'return-stale-cursor');
      return;
    }
    traceBranch(event.id, 'projected');
    next = await taskByTicket(client, ticketId, repository.id);
    if (next) {
      await notifyRoutedSources(client, repository, next, existing.state);
      if (next.state === 'queued' || next.state === 'running') {
        // Claim the identity this generation reserved. The generation-scoped key
        // is tried first; the task-only key keeps older reservations working.
        const claimKey = asString(data.fencingToken);
        for (const requestKey of [
          ...(claimKey ? [`admit:${next.id}:${claimKey}`] : []),
          `admit:${next.id}`,
        ]) {
          if (
            await reconcileExecutionClaimOn(
              client,
              repository.id,
              requestKey,
              ticketId,
              asString(data.assignmentId),
              asString(data.leaseId),
              asString(data.fencingToken),
            )
          ) {
            break;
          }
        }
      }
      await emit(client, repository, event, 'task.state_changed', next.conversationId, next.id, {
        task: taskSummary(next),
      });
    }
    return;
  }

  if (event.type === 'ticket.question') {
    const question = asString(data.question);
    if (!question) {
      return;
    }
    const updated = await client.query(
      `update task_links
          set question = $2,
              last_event_seq = greatest(coalesce(last_event_seq, 0), $3),
              version = version + 1,
              updated_at = now()
        where id = $1 and (last_event_seq is null or last_event_seq < $3)`,
      [existing.id, question, event.seq],
    );
    if ((updated.rowCount ?? 0) === 0) {
      return;
    }
    next = await taskByTicket(client, ticketId, repository.id);
    if (next) {
      await emit(client, repository, event, 'task.question', next.conversationId, next.id, {
        task: taskSummary(next),
      });
    }
    return;
  }

  if (event.type === 'ticket.ended') {
    const runtimeEnded = {
      at: asString(data.at) ?? new Date(event.at).toISOString(),
      by: asString(data.by) ?? 'executor',
      outcome: asString(data.outcome) ?? 'completed',
      ...(asString(data.reason) ? { reason: asString(data.reason) } : {}),
    };
    // A pending approval cannot survive the ticket that raised it: mark it cancelled
    // and clear the mirror, so the menu never offers a decision the runtime no longer
    // has a worker waiting for.
    await client.query(
      `update task_approvals
          set state = 'cancelled', decided_at = now(), updated_at = now()
        where task_id = $1 and state = 'pending'`,
      [existing.id],
    );
    const updated = await client.query(
      `update task_links
          set state = $2,
              question = null,
              question_message_id = null,
              runtime_ended = $4::jsonb,
              pending_approvals = 0,
              last_event_seq = greatest(coalesce(last_event_seq, 0), $3),
              version = version + 1,
              updated_at = now()
        where id = $1 and (last_event_seq is null or last_event_seq < $3)`,
      [
        existing.id,
        endedState(data.outcome, data.by, data.reviewRequired),
        event.seq,
        JSON.stringify(runtimeEnded),
      ],
    );
    if ((updated.rowCount ?? 0) === 0) {
      return;
    }
    next = await taskByTicket(client, ticketId, repository.id);
    if (next) {
      await emit(client, repository, event, 'task.state_changed', next.conversationId, next.id, {
        task: taskSummary(next),
      });
    }
  }
}

/** The owner-facing delivery projection of a source message, for a routed task. */
function deliveryDecisionState(row: {
  state: string;
  handedToWorkerAt: Date | null;
  readAt: Date | null;
}): 'stored' | 'delivering' | 'delivered' | 'read' | 'failed' {
  if (row.readAt) return 'read';
  if (row.handedToWorkerAt) return 'delivered';
  if (row.state === 'delivered') return 'delivered';
  if (row.state === 'delivering') return 'delivering';
  if (row.state === 'failed') return 'failed';
  return 'stored';
}

/**
 * Records delivery/read evidence on a routed source task without reviving it:
 * the task stays not_accepted, and the decision says how far its message got in
 * the target Ticket's worker.
 */
async function recordRoutedDelivery(
  client: pg.PoolClient,
  repository: RepositoryBinding,
  event: BridgeEvent,
  conversationId: string,
  state: 'delivered' | 'read',
): Promise<void> {
  const data = asRecord(event.data);
  const assignmentId = asString(data.assignmentId);
  const updated = await client.query<TaskRow>(
    `update task_links
        set decision = decision
              || jsonb_build_object('deliveryState', $2::text)
              || case when decision ? 'deliveryAt' then '{}'::jsonb
                      else jsonb_build_object('deliveryAt', $3::text) end
              || case when $4::text is null then '{}'::jsonb
                      else jsonb_build_object(
                        'targetAssignmentId', $4::text,
                        'targetAssignmentSource', 'delivery') end,
            version = version + 1, updated_at = now()
      where conversation_id = $1 and decision->>'outcome' = 'routed'
      returning ${TASK_COLUMNS.replaceAll('t.', 'task_links.')}`,
    [conversationId, state, new Date(event.at).toISOString(), assignmentId ?? null],
  );
  const task = updated.rows[0];
  if (task) {
    await emit(client, repository, event, 'task.state_changed', task.conversationId, task.id, {
      task: taskSummary(task),
    });
  }
}

/**
 * Sends the routed source conversation a Chinese outcome notice when its target
 * fails or is blocked. Positive completion comes from `captureReportsOnce`,
 * because a fast rework can finish without a state transition (the target was
 * already awaiting_review) and its report is the authoritative result.
 */
async function notifyRoutedSources(
  client: pg.PoolClient,
  repository: RepositoryBinding,
  target: TaskRow,
  previousState: string,
): Promise<void> {
  if (previousState === target.state) return;
  if (!['blocked', 'failed'].includes(target.state)) return;
  await sendRoutedNotice(client, repository, target, {
    body:
      target.state === 'blocked'
        ? '已转交的返修在目标工单受阻，请打开目标工单查看原因。'
        : '已转交的返修在目标工单失败，请打开目标工单查看原因。',
    eventKey: `state:${target.state}:${target.version}`,
  });
}

async function applyReadEvent(
  client: pg.PoolClient,
  repository: RepositoryBinding,
  event: BridgeEvent,
  logger: DispatcherLogger,
): Promise<void> {
  const data = asRecord(event.data);
  const messageId = asString(data.messageId);
  if (!messageId) {
    return;
  }
  const at = asString(data.at);
  const updated = await client.query<{ conversation_id: string }>(
    `update deliveries d
        set read_at = coalesce(d.read_at, $2::timestamptz),
            handed_to_worker_at = coalesce(d.handed_to_worker_at, $2::timestamptz),
            updated_at = now()
       from messages m
      where d.message_id = m.id and m.id = $1 and d.read_at is null
      returning m.conversation_id`,
    [messageId, at ?? new Date().toISOString()],
  );
  const conversationId = updated.rows[0]?.conversation_id;
  if (!conversationId) {
    logger.warn(
      { event: 'bridge.read_unmapped', bridgeEvent: event.id, messageId },
      'read evidence for a message without a delivery',
    );
    return;
  }
  await emit(client, repository, event, 'message.delivery_changed', conversationId, null, {
    messageId,
    deliveryState: 'read',
  });
  await recordRoutedDelivery(client, repository, event, conversationId, 'read');
}

async function applyDeliveredEvent(
  client: pg.PoolClient,
  repository: RepositoryBinding,
  event: BridgeEvent,
): Promise<void> {
  const data = asRecord(event.data);
  const messageId = asString(data.messageId);
  if (!messageId) {
    return;
  }
  const at = asString(data.at);
  const updated = await client.query<{ conversation_id: string }>(
    `update deliveries d
        set handed_to_worker_at = $2::timestamptz, updated_at = now()
       from messages m join conversations c on c.id = m.conversation_id
      where d.message_id = m.id and m.id = $1 and c.repository_id = $3
        and d.handed_to_worker_at is null
      returning m.conversation_id`,
    [messageId, at ?? new Date().toISOString(), repository.id],
  );
  const conversationId = updated.rows[0]?.conversation_id;
  if (conversationId) {
    await emit(client, repository, event, 'message.delivery_changed', conversationId, null, {
      messageId,
      deliveryState: 'delivered',
    });
    await recordRoutedDelivery(client, repository, event, conversationId, 'delivered');
  }
}

/** Stores a Bridge event whose Ticket is not linked yet, so the cursor can advance safely. */
async function deferEvent(
  client: pg.PoolClient,
  repository: RepositoryBinding,
  event: BridgeEvent,
): Promise<void> {
  await client.query(
    `insert into deferred_bridge_events (repository_id, source_event_id, type, payload, occurred_at)
     values ($1, $2, $3, $4::jsonb, $5)
     on conflict (repository_id, source_event_id) do nothing`,
    [repository.id, event.id, event.type, JSON.stringify(event.data), event.at],
  );
}

/** Projects and removes deferred events once their Ticket has a platform task. */
async function flushDeferredEvents(
  client: pg.PoolClient,
  repository: RepositoryBinding,
  ticketId: string,
): Promise<void> {
  const deferred = await client.query<{
    id: string;
    source_event_id: string;
    type: string;
    payload: Record<string, unknown>;
    occurred_at: Date;
  }>(
    `select id, source_event_id, type, payload, occurred_at
       from deferred_bridge_events
      where repository_id = $1 and payload->>'ticketId' = $2
      order by occurred_at, id`,
    [repository.id, ticketId],
  );
  for (const row of deferred.rows) {
    const task = await taskByTicket(client, ticketId, repository.id);
    if (!task) {
      return;
    }
    const event: BridgeEvent = {
      seq: 0,
      id: row.source_event_id,
      type: row.type,
      at: row.occurred_at.toISOString(),
      data: row.payload,
    };
    if (row.type === 'task.progress') {
      const text = asString(row.payload.text);
      if (text) {
        await emit(client, repository, event, 'task.progress', task.conversationId, task.id, {
          ticketId,
          text: text.slice(0, 4000),
          at: asString(row.payload.at) ?? event.at,
        });
      }
    }
    await client.query(`delete from deferred_bridge_events where id = $1`, [row.id]);
  }
}

async function applyProgressEvent(
  client: pg.PoolClient,
  repository: RepositoryBinding,
  event: BridgeEvent,
): Promise<void> {
  const data = asRecord(event.data);
  const ticketId = asString(data.ticketId);
  const text = asString(data.text);
  if (!ticketId || !text) {
    return;
  }
  const task = await taskByTicket(client, ticketId, repository.id);
  if (!task) {
    await deferEvent(client, repository, event);
    return;
  }
  await emit(client, repository, event, 'task.progress', task.conversationId, task.id, {
    ticketId,
    text: text.slice(0, 4000),
    at: asString(data.at) ?? event.at,
  });
}

async function applyArtifactEvent(
  client: pg.PoolClient,
  repository: RepositoryBinding,
  event: BridgeEvent,
): Promise<void> {
  const data = asRecord(event.data);
  const ticketId = asString(data.ticketId);
  const url = asString(data.url);
  const number = asNumber(data.number);
  if (!ticketId || !url || number === null) {
    return;
  }
  const task = await taskByTicket(client, ticketId, repository.id);
  if (!task) {
    // The runtime can report the PR before the platform commits the task link
    // it just accepted. Keep the event durable and replay it after the task
    // exists instead of dropping the only PR receipt.
    await deferEvent(client, repository, event);
    return undefined;
  }
  const inserted = await client.query<{
    id: string;
    task_id: string | null;
    conversation_id: string | null;
    type: string;
    mime_type: string | null;
    size_bytes: number | null;
    sha256: string | null;
    metadata: Record<string, unknown>;
    created_at: Date;
  }>(
    `insert into artifacts (repository_id, conversation_id, task_id, type, metadata)
     values ($1, $2, $3, 'pull_request', $4::jsonb)
     returning id, task_id, conversation_id, type, mime_type, size_bytes, sha256, metadata, created_at`,
    [
      repository.id,
      task.conversationId,
      task.id,
      JSON.stringify({ url, number, title: asString(data.title) }),
    ],
  );
  const artifactRow = inserted.rows[0];
  if (!artifactRow) {
    return;
  }
  // The runtime projects every followed pull request as history. Only the
  // newest one is the task's current delivery: an older event replayed after a
  // restart must not silently replace the PR the owner is reviewing. The
  // artifact row itself is always kept, so historical links stay locatable.
  const occurredAt = new Date(event.at);
  const at = Number.isNaN(occurredAt.getTime()) ? new Date() : occurredAt;
  await client.query(
    `update task_links
        set pr_url = $2, pr_number = $3, pr_updated_at = $4, updated_at = now()
      where id = $1
        and (pr_updated_at is null or pr_updated_at <= $4::timestamptz)`,
    [task.id, url, number, at.toISOString()],
  );
  // Stage 3: persist the PR → task mapping and project the published PR into
  // team activity. Only public GitHub facts are written; the private task id
  // stays in published_task_links and is never read by the activity query.
  const issueLink = await client.query<{ remote_number: number }>(
    `select remote_number from published_task_links
      where repository_id = $1 and task_id = $2 and kind = 'issue'
      limit 1`,
    [repository.id, task.id],
  );
  const issueNumber = issueLink.rows[0]?.remote_number;
  if (issueNumber !== undefined) {
    await client.query(
      `delete from published_task_links
        where task_id = $1 and kind = 'pull_request' and remote_number <> $2`,
      [task.id, number],
    );
    await client.query(
      `insert into published_task_links
         (organization_id, repository_id, conversation_id, task_id, kind,
          remote_number, url, created_at, updated_at)
       select organization_id, repository_id, $2, $3, 'pull_request', $4, $5, now(), now()
         from published_task_links
        where repository_id = $1 and task_id = $3 and kind = 'issue'
       on conflict (repository_id, kind, remote_number) do update
         set url = excluded.url, updated_at = now()`,
      [repository.id, task.conversationId, task.id, number, url],
    );
    await client.query(
      `update organization_publications
          set pr_number = $2,
              pr_url = $3,
              pr_state = case when pr_state in ('merged', 'closed') then pr_state else 'open' end,
              updated_at = now()
        where repository_id = $1 and issue_number = $4`,
      [repository.id, number, url, issueNumber],
    );
  }
  const artifact: ArtifactSummary = {
    id: artifactRow.id,
    taskId: artifactRow.task_id,
    conversationId: artifactRow.conversation_id,
    type: 'pull_request',
    mimeType: artifactRow.mime_type,
    sizeBytes: artifactRow.size_bytes,
    sha256: artifactRow.sha256,
    metadata: artifactRow.metadata,
    createdAt: artifactRow.created_at.toISOString(),
  };
  await emit(client, repository, event, 'artifact.created', task.conversationId, task.id, {
    artifact,
  });
}

/**
 * A recoverable human pause. The runtime emits this when the intent is recorded
 * and again (with `stoppedAt` and evidence) when the worker and its background
 * work actually ended. The platform only shows `stopped` for the second form.
 */
async function applyPausedEvent(
  client: pg.PoolClient,
  repository: RepositoryBinding,
  event: BridgeEvent,
  logger: DispatcherLogger,
): Promise<void> {
  const data = asRecord(event.data);
  const ticketId = asString(data.ticketId);
  if (!ticketId) {
    return;
  }
  const task = await taskByTicket(client, ticketId, repository.id);
  if (!task) {
    logger.warn(
      { event: 'bridge.pause_unmapped', bridgeEvent: event.id, ticketId },
      'pause evidence arrived before the platform task was linked',
    );
    return;
  }
  const evidence = asRecord(data.evidence);
  const pauseError = asString(data.error);
  const recheck = pauseRecheckRequested(task.stopEvidence);
  const observation = { ...evidence, stoppedAt: data.stoppedAt };
  let proven = pauseEvidenceProven(observation);
  // A stop check only settles this task when its evidence names the ticket, the
  // original pause operation and the lease generation the check was sent under.
  let bindingProblem: string | undefined;
  if (proven && recheck) {
    const expected = pauseRecheckBindingFromEvidence(task.stopEvidence);
    bindingProblem = expected
      ? pauseRecheckBindingProblem(observation, expected)
      : 'The platform did not record which stop check and lease generation this answer belongs to';
    if (bindingProblem) proven = false;
  }
  const problem = proven ? undefined : (bindingProblem ?? pauseEvidenceProblem(observation));
  const stoppedAt = proven ? asString(data.stoppedAt) : undefined;
  const state = proven
    ? 'stopped'
    : pauseError || data.stoppedAt !== undefined
      ? 'blocked'
      : 'stopping';
  const terminal = Boolean(pauseError) || data.stoppedAt !== undefined;
  // A non-terminal intent event may arrive after the failed pause operation already
  // parked the task as blocked. It must not downgrade the placeholder to stopping or
  // replace the evidence that names the next step.
  if (!terminal && (task.state === 'blocked' || task.state === 'stopped')) {
    return;
  }
  const operationId = asString(data.operationId);
  const storedEvidence = proven
    ? evidence
    : {
        ...evidence,
        ...(problem ? { problem } : {}),
        ...(bindingProblem ? { bindingProblem } : {}),
        ...(pauseError ? { error: pauseError } : {}),
        ...(terminal
          ? { nextStep: bindingProblem ? 'owner-review' : PAUSE_RECHECK_NEXT_STEP }
          : {}),
        ...(operationId ? { pauseOperationId: operationId } : {}),
        ...(recheck && task.stopEvidence.recheckOperationId
          ? { recheckOperationId: task.stopEvidence.recheckOperationId }
          : {}),
        ...(recheck && task.upstreamTicketId ? { recheckTicketId: task.upstreamTicketId } : {}),
        ...(recheck && task.stopEvidence.leaseId ? { leaseId: task.stopEvidence.leaseId } : {}),
        ...(recheck && task.stopEvidence.fencingToken
          ? { fencingToken: task.stopEvidence.fencingToken }
          : {}),
      };
  // A non-terminal intent event may race the failed pause operation's blocked
  // update: the row was still `stopping` when this event read it, then the
  // operation parked it as `blocked`. The conditional update never downgrades a
  // settled placeholder, whatever order the two transactions commit in.
  const updated = await client.query(
    `update task_links
        set state = (case when $2 = 'stopping' and state in ('blocked', 'stopped') then state::text else $2::text end)::task_state,
            stopped_at = case when $2 = 'stopping' and state in ('blocked', 'stopped') then stopped_at else $3::timestamptz end,
            stop_evidence = case when $2 = 'stopping' and state in ('blocked', 'stopped') then stop_evidence else $4::jsonb end,
            last_event_seq = greatest(coalesce(last_event_seq, 0), $5),
            version = version + 1,
            updated_at = now()
      where id = $1 and (last_event_seq is null or last_event_seq < $5)`,
    [task.id, state, stoppedAt, JSON.stringify(storedEvidence), event.seq],
  );
  if ((updated.rowCount ?? 0) === 0) {
    return;
  }
  // The paused event and the Bridge operation settle independently. Settle the
  // platform operation from this evidence too, so a stop followed immediately by
  // resume is not refused as "another command is still being processed".
  // Only the terminal pause event settles the Bridge operation. The first
  // event records the intent and has no `stoppedAt`; treating its expected
  // "did not record when the worker stopped" as a failure would fail the
  // operation before the settled event with evidence arrives.
  if (terminal) {
    // Only the operation this event names settles here. A stop check is a
    // different operation and settles from its own polled result, where its
    // binding is checked against the same recorded pause operation.
    await client.query(
      `update task_operations
          set state = $2,
              bridge_operation_id = coalesce($3, bridge_operation_id),
              evidence = $4::jsonb,
              error = $5,
              updated_at = now()
        where task_id = $1 and kind = 'pause' and state in ('queued', 'running')
          and (id::text = $6 or bridge_operation_id = $6)`,
      [
        task.id,
        proven ? 'succeeded' : 'failed',
        operationId,
        JSON.stringify(storedEvidence),
        proven ? null : (pauseError ?? problem),
        operationId,
      ],
    );
  }
  // A proven stop event is a terminal settlement too: release the generation in
  // this same transaction, so a resume issued right after "stopped" never queues
  // behind a lease that only the later operation poll would free.
  if (proven) {
    await releaseTaskLeaseOn(client, repository.id, task.id, 'proven pause event', {
      expectedLeaseId: task.runtimeLeaseId ?? undefined,
      proof: evidence,
    });
  }
  const next = await taskByTicket(client, ticketId, repository.id);
  if (next) {
    await emit(client, repository, event, 'task.state_changed', next.conversationId, next.id, {
      task: taskSummary(next),
    });
  }
}

/**
 * Imports one GitHub-origin runtime ticket into Work. `(repository, source,
 * external_key)` keeps one conversation and `(repository, upstream_ticket_id)`
 * keeps one task, so a repeated Bridge event or a second entry point reuses the
 * same work instead of executing it twice.
 */
async function lockConversationForWrite(
  client: pg.PoolClient,
  conversationId: string,
): Promise<string | null> {
  const [source] = (
    await client.query<{ id: string; mergedInto: string | null }>(
      `select id, merged_into_conversation_id as "mergedInto"
         from conversations where id = $1 for update`,
      [conversationId],
    )
  ).rows;
  if (!source) return null;
  if (!source.mergedInto) return source.id;
  // Same alias -> target order as the API message transaction.
  const [target] = (
    await client.query<{ id: string }>(`select id from conversations where id = $1 for update`, [
      source.mergedInto,
    ])
  ).rows;
  return target?.id ?? null;
}

/** The structured reasons the Bridge projected with a decision, in order. */
function decisionReasons(
  value: unknown,
): Array<{ code: string; values?: Record<string, unknown> }> {
  if (!Array.isArray(value)) return [];
  const reasons: Array<{ code: string; values?: Record<string, unknown> }> = [];
  for (const item of value) {
    const reason = asRecord(item);
    const code = asString(reason.code);
    if (!code) continue;
    const values = asRecord(reason.values);
    reasons.push({ code, ...(Object.keys(values).length > 0 ? { values } : {}) });
  }
  return reasons;
}

/** The Ticket a `routed` reason names, or null for any other reason. */
function routedTicket(
  reasons: Array<{ code: string; values?: Record<string, unknown> }>,
): string | null {
  for (const reason of reasons) {
    if (reason.code !== 'routed') continue;
    const ticket = asString(reason.values?.ticket);
    if (ticket) return ticket;
  }
  return null;
}

/** One delivered message's execution generation evidence. */
interface IgnoredDeliveryRow {
  messageId: string;
  leaseId: string | null;
  fencingToken: string | null;
}

type IgnoredDeliveryEvidence =
  | {
      complete: true;
      leaseId: string;
      fencingToken: string;
      rows: IgnoredDeliveryRow[];
    }
  | {
      complete: false;
      detail: string;
      rows: IgnoredDeliveryRow[];
      missingMessageIds: string[];
    };

/**
 * Reads the delivery evidence for every message the ignored receipt names.
 *
 * The rows are keyed by `message_id`, so their database order cannot change the
 * result. Every named message must have the row; every row must carry both a
 * lease id and a fencing token; and all rows must name one generation. Anything
 * less is incomplete evidence, not a generation that can be settled.
 */
async function ignoredDeliveryEvidence(
  client: pg.PoolClient,
  conversationId: string,
  messageIds: string[],
): Promise<IgnoredDeliveryEvidence> {
  const expected = [...new Set(messageIds)];
  const result = await client.query<IgnoredDeliveryRow>(
    `select d.message_id as "messageId", d.runtime_lease_id as "leaseId",
            d.fencing_token::text as "fencingToken"
       from deliveries d
       join messages m on m.id = d.message_id
      where m.conversation_id = $1 and m.id = any($2::uuid[])`,
    [conversationId, expected],
  );
  const byMessage = new Map(result.rows.map((row) => [row.messageId, row]));
  const missingMessageIds = expected.filter((messageId) => !byMessage.has(messageId));
  const rows = expected.flatMap((messageId) => byMessage.get(messageId) ?? []);
  if (missingMessageIds.length > 0) {
    return {
      complete: false,
      detail: `the ignored receipt names ${missingMessageIds.length} message(s) without a delivery`,
      rows,
      missingMessageIds,
    };
  }
  const incomplete = rows.filter((row) => !row.leaseId || !row.fencingToken);
  if (incomplete.length > 0) {
    return {
      complete: false,
      detail: `the delivery evidence for ${incomplete.length} message(s) lacks a lease id or fencing token`,
      rows,
      missingMessageIds: [],
    };
  }
  const leaseIds = new Set(rows.map((row) => row.leaseId));
  const fencingTokens = new Set(rows.map((row) => row.fencingToken));
  if (leaseIds.size !== 1) {
    return {
      complete: false,
      detail: 'the named deliveries belong to more than one execution lease',
      rows,
      missingMessageIds: [],
    };
  }
  if (fencingTokens.size !== 1) {
    return {
      complete: false,
      detail: 'the named deliveries on one lease disagree about the fencing token',
      rows,
      missingMessageIds: [],
    };
  }
  return {
    complete: true,
    leaseId: [...leaseIds][0]!,
    fencingToken: [...fencingTokens][0]!,
    rows,
  };
}

/**
 * Persists the decision that closed a pending admission. A `routed` decision
 * means the runtime attached the message to another Ticket; the platform
 * records that target so a later handoff can admit the target under its own
 * execution lease and the owner gets a real "已转交" outcome instead of the
 * generic "未接单".
 */
async function applyIgnoredDecision(
  client: pg.PoolClient,
  repository: RepositoryBinding,
  event: BridgeEvent,
  logger: DispatcherLogger,
): Promise<void> {
  const data = asRecord(event.data);
  const conversationId = asString(data.conversationId);
  const decisionId = asString(data.decisionId);
  const messageId = asString(data.messageId);
  const messageIds = Array.isArray(data.messageIds)
    ? data.messageIds.filter(
        (value): value is string => typeof value === 'string' && value.length > 0,
      )
    : messageId
      ? [messageId]
      : [];
  if (!conversationId || !decisionId || messageIds.length === 0) return;
  // Serialize with API message acceptance on the same conversation row. The
  // conditional UPDATE alone is not enough: an API transaction can read the
  // pending task before committing its new message.
  const targetId = await lockConversationForWrite(client, conversationId);
  if (!targetId) return;
  const task = await taskByConversation(client, targetId, repository.id);
  if (!task || task.state !== 'pending_admission') return;
  const members = await client.query<{ count: number }>(
    `select count(*)::int as count from messages
      where conversation_id = $1 and id = any($2::uuid[])`,
    [targetId, messageIds],
  );
  if (members.rows[0]?.count !== messageIds.length) return;

  const reasons = decisionReasons(data.reason);
  const primary = reasons.find((reason) => reason.code === 'routed') ?? reasons[0];
  const targetTicketId = routedTicket(reasons);
  // The receipt names the messages it ignored, so their deliveries carry the
  // execution generation it can settle. Confirm every named delivery first,
  // then lock the task and lease and compare the complete evidence with the
  // current generation. Incomplete or conflicting evidence keeps the task,
  // reservation and lease untouched and records why.
  let ignoredGeneration: { leaseId: string; fencingToken: string } | null = null;
  if (task.runtimeLeaseId) {
    const evidence = await ignoredDeliveryEvidence(client, targetId, messageIds);
    if (!evidence.complete) {
      await recordIgnoredEvidenceFailureOn(client, repository.id, {
        taskId: task.id,
        decisionId,
        leaseId: task.runtimeLeaseId,
        fencingToken: null,
        reason: evidence.detail,
        messageIds,
        missingMessageIds: evidence.missingMessageIds,
        evidence: evidence.rows,
      });
      traceBranch(event.id, 'return-incomplete-delivery-evidence');
      logger.warn(
        {
          event: 'bridge.decision_ignored_evidence_rejected',
          decisionId,
          taskId: task.id,
          conversationId: targetId,
          taskLeaseId: task.runtimeLeaseId,
          detail: evidence.detail,
          missingMessageIds: evidence.missingMessageIds,
        },
        'left the admission open: the ignored receipt lacks complete delivery evidence',
      );
      return;
    }
    const verified = await verifyIgnoredGenerationOn(client, repository.id, {
      taskId: task.id,
      leaseId: evidence.leaseId,
      fencingToken: evidence.fencingToken,
    });
    if (!verified.verified) {
      await recordIgnoredEvidenceFailureOn(client, repository.id, {
        taskId: task.id,
        decisionId,
        leaseId: task.runtimeLeaseId,
        fencingToken: evidence.fencingToken,
        reason: verified.detail,
        messageIds,
        missingMessageIds: [],
        evidence: evidence.rows,
      });
      traceBranch(event.id, 'return-unverified-generation');
      logger.warn(
        {
          event: 'bridge.decision_ignored_evidence_rejected',
          decisionId,
          taskId: task.id,
          conversationId: targetId,
          taskLeaseId: task.runtimeLeaseId,
          deliveryLeaseId: evidence.leaseId,
          deliveryFencingToken: evidence.fencingToken,
          detail: verified.detail,
        },
        'left the admission open: the delivery evidence does not match the current generation',
      );
      return;
    }
    ignoredGeneration = {
      leaseId: evidence.leaseId,
      fencingToken: evidence.fencingToken,
    };
  }
  // Resolve the target before persisting any client-visible routing reference.
  // A target owned by another account must not appear in the result, and a
  // target project that has not arrived yet is kept in an internal column until
  // the routing loop can prove its owner.
  let resolvedTarget: Awaited<ReturnType<typeof taskByTicket>> | undefined;
  let targetOwnerMatches = false;
  let targetConversationTitle: string | null = null;
  let routingRejected = false;
  if (targetTicketId) {
    resolvedTarget = await taskByTicket(client, targetTicketId, repository.id);
    if (resolvedTarget && resolvedTarget.id !== task.id) {
      const owners = await client.query<{ source_owner: string; target_owner: string }>(
        `select source.owner_id as source_owner, target.owner_id as target_owner
           from task_links source_task
           join conversations source on source.id = source_task.conversation_id
           join task_links target_task on target_task.id = $2
           join conversations target on target.id = target_task.conversation_id
          where source_task.id = $1`,
        [task.id, resolvedTarget.id],
      );
      const ownerRow = owners.rows[0];
      targetOwnerMatches = Boolean(ownerRow && ownerRow.source_owner === ownerRow.target_owner);
      if (!targetOwnerMatches) {
        routingRejected = true;
      } else {
        const targetConversation = await client.query<{ title: string | null }>(
          `select title from conversations where id = $1`,
          [resolvedTarget.conversationId],
        );
        targetConversationTitle = targetConversation.rows[0]?.title ?? null;
      }
    } else if (resolvedTarget?.id === task.id) {
      // Routing a message to the admission that is still pending cannot hand
      // off work; do not expose the target reference either.
      routingRejected = true;
    }
  }
  // Reasons are public until the target's owner is confirmed. A pending late
  // target and a rejected target must not leak the nested ticket reference.
  const targetConfirmed = Boolean(
    resolvedTarget && resolvedTarget.id !== task.id && targetOwnerMatches,
  );
  const visibleReasons = targetConfirmed
    ? reasons
    : reasons.map((reason) => {
        if (!reason.values || !('ticket' in reason.values)) return reason;
        const { ticket: _ticket, ...values } = reason.values;
        return { ...reason, values };
      });
  const routed = Boolean(targetTicketId) && !routingRejected;
  const decision: Record<string, unknown> = {
    kind: 'ignore',
    decisionId,
    at: asString(data.at) ?? event.at,
    reason: visibleReasons,
    code: primary?.code ?? 'unknown',
    outcome: routed ? 'routed' : 'not_accepted',
    ...(routed
      ? {
          routingState: 'pending',
          routingAttempts: 0,
          ...(resolvedTarget && resolvedTarget.id !== task.id
            ? {
                targetTicketId,
                targetTaskId: resolvedTarget.id,
                targetConversationId: resolvedTarget.conversationId,
                targetRepositoryId: resolvedTarget.repositoryId,
                targetTitle: targetConversationTitle,
              }
            : {}),
        }
      : {}),
    ...(routingRejected
      ? {
          routingState: 'failed',
          routingError: '目标工单不属于当前账号，无法转交',
        }
      : {}),
  };
  if (messageId) {
    const delivery = await client.query<{
      state: string;
      handed_to_worker_at: Date | null;
      read_at: Date | null;
    }>(`select state, handed_to_worker_at, read_at from deliveries where message_id = $1 limit 1`, [
      messageId,
    ]);
    const row = delivery.rows[0];
    if (row) {
      decision.deliveryState = deliveryDecisionState({
        state: row.state,
        handedToWorkerAt: row.handed_to_worker_at,
        readAt: row.read_at,
      });
      // Completion notices key off real delivery to the target worker, not the
      // platform merely accepting the Trigger.
      const deliveredAt = row.read_at ?? row.handed_to_worker_at;
      if (deliveredAt) decision.deliveryAt = deliveredAt.toISOString();
    }
  }
  const routingTarget =
    routed && !(resolvedTarget && resolvedTarget.id !== task.id) ? targetTicketId : null;

  // Close only the admission generation the decision names. A later message or
  // an accepted-but-not-yet-delivered message must keep the task open, or the
  // ignore would strand that delivery forever.
  const updated = await client.query(
    `update task_links t
        set state = 'not_accepted', version = version + 1,
            decision = $4::jsonb,
            routing_target_ticket_id = $6,
            updated_at = now()
      where t.id = $1 and t.repository_id = $2 and t.state = 'pending_admission'
        and t.runtime_lease_id is not distinct from $5::uuid
        and not exists (
          select 1 from messages m
           where m.conversation_id = t.conversation_id
             and m.kind = 'user'
             and not (m.id = any($3::uuid[]))
             and m.created_at > (
               select max(decided.created_at) from messages decided
                where decided.id = any($3::uuid[])
             )
        )
        and not exists (
          select 1 from deliveries d
            join messages m on m.id = d.message_id
           where m.conversation_id = t.conversation_id
             and m.kind = 'user'
             and not (m.id = any($3::uuid[]))
             and d.state in ('pending', 'delivering')
        )`,
    [
      task.id,
      repository.id,
      messageIds,
      JSON.stringify(decision),
      ignoredGeneration?.leaseId ?? null,
      routingTarget,
    ],
  );
  if ((updated.rowCount ?? 0) === 0) return;
  // The ignored admission never became a runtime Ticket. Its execution
  // generation must not keep the repository's single execution slot forever.
  // Settle only the generation the ignored messages were delivered under and
  // only when no runtime evidence says it may still run; otherwise keep the
  // slot occupied with the concrete reason. A routed handoff then takes its own
  // lease for the target Ticket.
  let settlement: IgnoredAdmissionSettlement | null = null;
  if (ignoredGeneration) {
    settlement = await settleIgnoredAdmissionOn(client, repository.id, {
      taskId: task.id,
      decisionId,
      messageIds,
      leaseId: ignoredGeneration.leaseId,
      fencingToken: ignoredGeneration.fencingToken,
      reason: 'the runtime ignored this admission; no Ticket or Assignment was created',
    });
    if (!settlement.settled) {
      logger.warn(
        {
          event: 'bridge.decision_ignored_lease_held',
          decisionId,
          taskId: task.id,
          leaseId: ignoredGeneration.leaseId,
          detail: settlement.detail,
        },
        'kept the ignored admission execution generation until its evidence is resolved',
      );
    }
  }
  const next = await taskByConversation(client, targetId, repository.id);
  if (next) {
    await emit(client, repository, event, 'task.state_changed', targetId, next.id, {
      task: taskSummary(next),
    });
  }
  logger.info(
    {
      event: 'bridge.decision_ignored',
      decisionId,
      taskId: task.id,
      conversationId: targetId,
      messageId,
      routedTo: targetTicketId,
      leaseId: ignoredGeneration?.leaseId ?? null,
      leaseSettled: settlement?.settled ?? null,
      leaseDetail: settlement?.detail ?? null,
    },
    settlement?.settled
      ? 'closed the ignored admission and settled its unstarted execution generation'
      : 'closed the ignored admission; its execution generation stays occupied unless released',
  );
}

async function applyImportedEvent(
  client: pg.PoolClient,
  repository: RepositoryBinding,
  event: BridgeEvent,
  logger: DispatcherLogger,
): Promise<string | undefined> {
  const data = asRecord(event.data);
  const ticketId = asString(data.ticketId);
  const externalId = asString(data.externalId);
  if (!ticketId || !externalId) {
    logger.warn(
      { event: 'bridge.import_invalid', bridgeEvent: event.id },
      'ticket.imported had no ticketId or externalId',
    );
    return;
  }
  const state = stateFromSnapshot(data.state) ?? 'queued';
  const base = asRecord(data.base);
  const baseBranch = asString(base.branch) ?? repository.defaultBranch;
  const baseCommit = asString(base.commit);
  const modelValue = base.model;
  const modelId =
    typeof modelValue === 'string' && modelValue.length > 0
      ? modelValue
      : (() => {
          const model = asRecord(modelValue);
          const provider = asString(model.provider);
          const name = asString(model.model);
          return provider && name ? `${provider}/${name}` : null;
        })();
  const title = asString(data.title) ?? `GitHub ${externalId}`;
  const url = asString(data.url);
  const number = asNumber(data.number);
  const isPr = data.isPr === true;

  // A shared repository can contain private conversations for several accounts.
  // Membership alone is not ownership proof, and the Bridge event is not a
  // trusted external-object mapping. Only an existing task already linked to
  // this runtime ticket may be updated; otherwise skip until stage 3 supplies
  // a published-object mapping. Personal repositories keep their existing
  // single-owner import semantics.
  const repositoryScope = await client.query<{
    owner_id: string;
    organization_id: string | null;
  }>(`select owner_id, organization_id from repositories where id = $1`, [repository.id]);
  const repositoryOwnerId = repositoryScope.rows[0]?.owner_id;
  const sharedRepository = repositoryScope.rows[0]?.organization_id != null;
  if (!repositoryOwnerId) {
    return undefined;
  }
  const existingTask = await taskByTicket(client, ticketId, repository.id);
  if (!existingTask && sharedRepository) {
    // Stage 3: a shared repository may only import into a task that is already
    // bound to this exact remote GitHub object. The mapping is written by the
    // publication flow, so a member's private task is never inferred from the
    // repository owner or from a PR body signature.
    if (number != null) {
      const mapped = await client.query<{ task_id: string; conversation_id: string }>(
        `select task_id, conversation_id
           from published_task_links
          where repository_id = $1 and kind = $2 and remote_number = $3
          limit 1`,
        [repository.id, isPr ? 'pull_request' : 'issue', number],
      );
      if (mapped.rows[0]) {
        logger.info(
          {
            event: 'bridge.import_mapped_shared',
            bridgeEvent: event.id,
            ticketId,
            repositoryId: repository.id,
            remoteNumber: number,
            taskId: mapped.rows[0].task_id,
          },
          'associated a shared-repository import with the published task by remote object',
        );
        return undefined;
      }
    }
    logger.info(
      {
        event: 'bridge.import_unmapped_shared',
        bridgeEvent: event.id,
        ticketId,
        repositoryId: repository.id,
      },
      'skipped a shared-repository import without a trusted owner mapping',
    );
    return undefined;
  }
  const importOwnerId = repositoryOwnerId;
  if (existingTask) {
    // A Web-first requirement already has a task before the GitHub thread is
    // linked. Claim that exact conversation only when one of its messages names
    // this repository and number; never guess from recent activity.
    if (number != null) {
      const bodies = await client.query<{ body: string }>(
        `select body from messages where conversation_id = $1`,
        [existingTask.conversationId],
      );
      if (
        bodies.rows.some((row) => githubRequirementUrl(row.body, repository.fullName, isPr, number))
      ) {
        await client.query(
          `update conversations
              set source = 'github', external_key = $2, external_url = $3, updated_at = now()
            where id = $1 and source = 'web' and external_key is null`,
          [existingTask.conversationId, externalId, url ?? null],
        );
      }
    }
    const updated = await client.query(
      `update task_links
          set state = $2,
              base_branch = coalesce($3, base_branch),
              base_commit = coalesce($4, base_commit),
              model_id = coalesce($5, model_id),
              last_event_seq = greatest(coalesce(last_event_seq, 0), $6),
              version = case when state is distinct from $2 then version + 1 else version end,
              updated_at = now()
        where id = $1 and (last_event_seq is null or last_event_seq < $6)`,
      [existingTask.id, state, baseBranch, baseCommit, modelId, event.seq],
    );
    if ((updated.rowCount ?? 0) > 0) {
      const next = await taskByTicket(client, ticketId, repository.id);
      if (next) {
        await emit(client, repository, event, 'task.state_changed', next.conversationId, next.id, {
          task: taskSummary(next),
        });
      }
    }
    return undefined;
  }

  let conversation = (
    await client.query<{ id: string; title: string | null }>(
      `select id, title from conversations
        where repository_id = $1 and owner_id = $3 and source = 'github' and external_key = $2
        limit 1`,
      [repository.id, externalId, importOwnerId],
    )
  ).rows[0];
  // A requirement first started in Work can be linked from a GitHub mention: claim
  // the Web conversation that already contains this Issue/PR URL instead of opening
  // a second one and executing the same requirement twice.
  if (!conversation && number != null) {
    const candidates = await client.query<{ id: string; title: string | null; body: string }>(
      `select c.id, c.title, m.body from conversations c
         join messages m on m.conversation_id = c.id
        where c.repository_id = $1 and c.owner_id = $2 and c.source = 'web'
          and c.external_key is null and m.body like '%github.com/%'
        order by c.updated_at desc, m.created_at desc
        limit 50`,
      [repository.id, importOwnerId],
    );
    const web = candidates.rows.find((row) =>
      githubRequirementUrl(row.body, repository.fullName, isPr, number),
    );
    if (web) {
      await client.query(
        `update conversations
            set source = 'github', external_key = $2, external_url = $3, updated_at = now()
          where id = $1`,
        [web.id, externalId, url ?? null],
      );
      conversation = { id: web.id, title: web.title };
    }
  }
  if (!conversation) {
    conversation = (
      await client.query<{ id: string; title: string | null }>(
        `insert into conversations
           (owner_id, repository_id, mode, execution_mode, source, external_key, external_url,
            base_branch, base_commit, model_id, title)
         values ($1, $2, 'work', 'execute', 'github', $3, $4, $5, $6, $7, $8)
         returning id, title`,
        [importOwnerId, repository.id, externalId, url, baseBranch, baseCommit, modelId, title],
      )
    ).rows[0];
  }
  if (!conversation) {
    return undefined;
  }

  // The conversation can already hold a task for a different runtime Ticket for the
  // same requirement (a replay or a second GitHub entry). Reuse that task instead of
  // inserting a second one, which would violate the conversation unique key and
  // abort the whole event page, leaving the cursor stuck.
  const existingConversationTask = (
    await client.query<TaskRow>(
      `select ${TASK_COLUMNS.replaceAll('t.', 'task_links.')}
         from task_links where conversation_id = $1 limit 1`,
      [conversation.id],
    )
  ).rows[0];
  if (existingConversationTask && existingConversationTask.upstreamTicketId !== ticketId) {
    const terminal = new Set(['completed', 'closed_unmerged', 'not_accepted', 'failed', 'dropped']);
    if (!terminal.has(existingConversationTask.state)) {
      await client.query(
        `insert into messages
           (conversation_id, direction, kind, body, source, source_event_id, created_at)
         values ($1, 'inbound', 'notice', $2, 'bridge', $3, now())
         on conflict (conversation_id, source_event_id) where source_event_id is not null
         do nothing`,
        [
          conversation.id,
          `A second GitHub ticket (${externalId}) for this requirement was linked to the task that is already running; it is not executed separately.`,
          `import-duplicate:${ticketId}`,
        ],
      );
      logger.warn(
        {
          event: 'bridge.import_duplicate',
          bridgeEvent: event.id,
          ticketId,
          existingTicketId: existingConversationTask.upstreamTicketId,
          taskId: existingConversationTask.id,
        },
        'ignored a duplicate GitHub ticket for an active Work task',
      );
      // The runtime already has this second Ticket. Queue a durable pause so a
      // failed call or a restart retries it; the platform task remains the only
      // execution.
      await client.query(
        `insert into duplicate_tickets (repository_id, task_id, ticket_id)
         values ($1, $2, $3)
         on conflict (repository_id, ticket_id) do nothing`,
        [repository.id, existingConversationTask.id, ticketId],
      );
      return ticketId;
    }
    // The previous ticket ended: the same conversation starts a new attempt on the
    // newer ticket, clearing the old PR/stop fields but preserving message history.
    const updated = await client.query<TaskRow>(
      `update task_links
          set upstream_ticket_id = $2,
              upstream_thread_id = $3,
              state = $4,
              base_branch = coalesce($5, base_branch),
              base_commit = coalesce($6, base_commit),
              model_id = coalesce($7, model_id),
              runtime_lease_id = null,
              stopped_at = null,
              stop_evidence = '{}'::jsonb,
              pr_url = null,
              pr_number = null,
              plan_revision = null,
              last_event_seq = greatest(coalesce(last_event_seq, 0), $8),
              version = version + 1,
              updated_at = now()
        where id = $1
        returning ${TASK_COLUMNS.replaceAll('t.', 'task_links.')}`,
      [
        existingConversationTask.id,
        ticketId,
        externalId,
        state,
        baseBranch,
        baseCommit,
        modelId,
        event.seq,
      ],
    );
    const next = updated.rows[0];
    if (next) {
      await emit(client, repository, event, 'task.state_changed', conversation.id, next.id, {
        task: taskSummary(next),
      });
    }
    return undefined;
  }

  const insertedTask = (
    await client.query<{ id: string }>(
      `insert into task_links
         (conversation_id, repository_id, upstream_ticket_id, upstream_thread_id, state,
          base_branch, base_commit, model_id, execution_mode, last_event_seq)
       values ($1, $2, $3, $4, $5, $6, $7, $8, 'execute', $9)
       on conflict (repository_id, upstream_ticket_id) where upstream_ticket_id is not null
       do nothing
       returning id`,
      [
        conversation.id,
        repository.id,
        ticketId,
        externalId,
        state,
        baseBranch,
        baseCommit,
        modelId,
        event.seq,
      ],
    )
  ).rows[0];
  const task = await taskByTicket(client, ticketId, repository.id);
  if (!task) {
    return undefined;
  }

  // A GitHub @ in an M5-B runtime is held as pending_admission until the
  // platform admits it; an older runtime has already started a worker, so a
  // refused lease there still needs the durable pause path. Bind the task to
  // the repository execution lease and never create execution beside another
  // admitted generation.
  const admissionRequired = data.admissionRequired === true;
  const admission = await acquireExecutionLeaseOn(
    client,
    repository.id,
    { taskId: task.id, reason: 'github import' },
    3_600_000,
  );
  let admittedTask = task;
  if (!admission.lease) {
    if (admissionRequired) {
      const pending = await client.query<TaskRow>(
        `update task_links
            set state = case when state = 'pending_admission' then state else 'pending_admission' end,
                stop_evidence = $2::jsonb, version = version + 1, updated_at = now()
          where id = $1
          returning ${TASK_COLUMNS.replaceAll('t.', 'task_links.')}`,
        [
          task.id,
          JSON.stringify({
            admissionRefused: admission.refused,
            waitingFor: admission.waitingFor,
            reason: admission.detail,
          }),
        ],
      );
      admittedTask = pending.rows[0] ?? task;
    } else if (!['blocked', 'stopped', 'completed', 'closed_unmerged'].includes(task.state)) {
      const blocked = await client.query<TaskRow>(
        `update task_links
            set state = 'blocked', stop_evidence = $2::jsonb,
                version = version + 1, updated_at = now()
          where id = $1
          returning ${TASK_COLUMNS.replaceAll('t.', 'task_links.')}`,
        [
          task.id,
          JSON.stringify({
            admissionRefused: admission.refused,
            waitingFor: admission.waitingFor,
            reason: admission.detail,
          }),
        ],
      );
      admittedTask = blocked.rows[0] ?? task;
      await client.query(
        `insert into task_operations
           (task_id, repository_id, kind, client_command_id, request_fingerprint, evidence)
         values ($1, $2, 'pause', $3, 'import-admission', $4::jsonb)
         on conflict do nothing`,
        [
          task.id,
          repository.id,
          `import-admission:${task.id}`,
          JSON.stringify({
            reason: 'github import was refused an execution lease',
            leaseRefused: admission.refused,
          }),
        ],
      );
    }
  }

  if (insertedTask) {
    await emit(client, repository, event, 'task.linked', conversation.id, task.id, {
      task: taskSummary(admittedTask),
    });
  }

  const text = asString(data.text);
  const triggerId = asString(data.triggerId);
  if (text && triggerId) {
    const inserted = await client.query<{ id: string }>(
      `insert into messages
         (conversation_id, direction, kind, body, source, source_event_id, created_at)
       values ($1, 'inbound', 'user', $2, 'github', $3, $4)
       on conflict (conversation_id, source_event_id) where source_event_id is not null
       do nothing
       returning id`,
      [conversation.id, text, `import:${triggerId}`, event.at],
    );
    const messageId = inserted.rows[0]?.id;
    if (messageId) {
      await emit(
        client,
        repository,
        { ...event, id: `${event.id}:message` },
        'message.created',
        conversation.id,
        task.id,
        { messageId, direction: 'inbound' },
      );
    }
  }

  logger.info(
    {
      event: 'bridge.ticket_imported',
      bridgeEvent: event.id,
      ticketId,
      externalId,
      isPr,
      number,
    },
    'imported a GitHub-origin ticket into Work',
  );
  return undefined;
}

/**
 * Settles active leases still held by a task an older dispatcher marked
 * `not_accepted`. The old path cleared the task binding and released the lease
 * without checking whether the ignored generation could have executed; this
 * recovery applies the same evidence rules as a live ignored decision. A
 * generation whose ignored admission has a runtime Ticket, a claimed
 * reservation, an in-flight delivery, a queued command or another bound task
 * stays active and records why.
 */
export async function recoverIgnoredLeases(
  pool: pg.Pool,
  repositoryId: string,
  logger: DispatcherLogger,
): Promise<number> {
  const candidates = await pool.query<{
    taskId: string;
    leaseId: string;
    fencingToken: string;
  }>(
    `select t.id as "taskId", l.id as "leaseId", l.fencing_token::text as "fencingToken"
       from task_links t
       join runtime_leases l on l.id = t.runtime_lease_id
      where t.repository_id = $1 and l.repository_id = $1
        and l.state = 'active' and t.state = 'not_accepted'
      order by l.expires_at
      limit 50`,
    [repositoryId],
  );
  let settled = 0;
  for (const row of candidates.rows) {
    const client = await pool.connect();
    try {
      await client.query('begin');
      const result = await settleIgnoredAdmissionOn(client, repositoryId, {
        taskId: row.taskId,
        decisionId: 'dispatcher_startup_recovery',
        messageIds: [],
        leaseId: row.leaseId,
        fencingToken: row.fencingToken,
        reason:
          'an older dispatcher left this unaccepted admission holding its execution generation',
      });
      await client.query('commit');
      if (result.settled) {
        settled += 1;
        logger.info(
          {
            event: 'dispatcher.ignored_lease_recovered',
            repositoryId,
            taskId: row.taskId,
            leaseId: row.leaseId,
          },
          'settled an execution generation left behind by an older ignored admission',
        );
      } else {
        logger.warn(
          {
            event: 'dispatcher.ignored_lease_held',
            repositoryId,
            taskId: row.taskId,
            leaseId: row.leaseId,
            detail: result.detail,
          },
          'kept an older ignored admission generation until its evidence is resolved',
        );
      }
    } catch (error) {
      await client.query('rollback').catch(() => undefined);
      logger.warn(
        {
          event: 'dispatcher.ignored_lease_recovery_failed',
          repositoryId,
          taskId: row.taskId,
          leaseId: row.leaseId,
          error: error instanceof Error ? error.message : String(error),
        },
        'kept an older ignored admission generation after a recovery error',
      );
    } finally {
      client.release();
    }
  }
  return settled;
}

/**
 * Projects one real runtime approval request or decision. The runtime is the
 * source: the action and details are copied from its event, never from a
 * browser, and a decision's audit fields come from the runtime record.
 */
async function applyApprovalEvent(
  client: pg.PoolClient,
  repository: RepositoryBinding,
  event: BridgeEvent,
  logger: DispatcherLogger,
): Promise<void> {
  const data = asRecord(event.data);
  const ticketId = asString(data.ticketId);
  const approval = asRecord(data.approval);
  const approvalId = asString(approval.id);
  const action = asString(approval.action);
  if (!ticketId || !approvalId || !action) {
    logger.warn(
      { event: 'bridge.event_invalid', bridgeEvent: event.id },
      'approval event had no ticket, approval id, or action',
    );
    return;
  }
  const task = await taskByTicket(client, ticketId, repository.id);
  if (!task) {
    logger.warn(
      { event: 'bridge.task_unmapped', bridgeEvent: event.id, ticketId },
      'approval event arrived before the platform task was linked',
    );
    return;
  }
  const state =
    asString(approval.state) === 'pending'
      ? 'pending'
      : asString(approval.state) === 'approved'
        ? 'approved'
        : asString(approval.state) === 'rejected'
          ? 'rejected'
          : 'cancelled';
  const requestedAt = asString(approval.requestedAt) ?? new Date(event.at).toISOString();
  const decidedAt =
    asString(approval.decidedAt) ?? (state === 'pending' ? null : new Date(event.at).toISOString());
  await client.query(
    `insert into task_approvals
       (task_id, repository_id, approval_id, action, details, state, requested_at, decided_at,
        decision_note, runtime_evidence, created_at, updated_at)
     values ($1, $2, $3, $4, $5, $6, $7::timestamptz, $8::timestamptz, $9, $10::jsonb, now(), now())
     on conflict (task_id, approval_id) do update
       set action = excluded.action,
           details = excluded.details,
           state = excluded.state,
           requested_at = excluded.requested_at,
           decided_at = excluded.decided_at,
           decision_note = excluded.decision_note,
           runtime_evidence = excluded.runtime_evidence,
           updated_at = now()`,
    [
      task.id,
      repository.id,
      approvalId,
      action,
      asString(approval.details) ?? null,
      state,
      requestedAt,
      decidedAt,
      asString(approval.note) ?? null,
      JSON.stringify(approval),
    ],
  );
  const updated = await client.query<TaskRow>(
    `update task_links
        set pending_approvals = (
              select count(*)::int from task_approvals
               where task_id = $1 and state = 'pending'
            ),
            version = version + 1,
            updated_at = now()
      where id = $1
      returning ${TASK_COLUMNS.replaceAll('t.', 'task_links.')}`,
    [task.id],
  );
  const next = updated.rows[0];
  if (next) {
    await emit(client, repository, event, 'task.state_changed', next.conversationId, next.id, {
      task: taskSummary(next),
    });
  }
}

export async function applyEvent(
  client: pg.PoolClient,
  repository: RepositoryBinding,
  event: BridgeEvent,
  logger: DispatcherLogger,
): Promise<string | undefined> {
  // Provider event ids are only unique inside one repository. A global probe
  // here made repository B silently skip an event that repository A had
  // already projected under the same id; the durable index is scoped to
  // (repository_id, source, source_event_id) for the same reason.
  const seen = await client.query(
    `select 1 from events
      where repository_id = $1 and source = 'bridge' and source_event_id = $2
      limit 1`,
    [repository.id, event.id],
  );
  if ((seen.rowCount ?? 0) > 0) {
    return undefined;
  }
  switch (event.type) {
    case 'ticket.linked':
    case 'ticket.state_changed':
    case 'ticket.question':
    case 'ticket.ended':
      await applyTaskEvent(client, repository, event, logger);
      return;
    case 'ticket.paused':
      await applyPausedEvent(client, repository, event, logger);
      return;
    case 'ticket.imported':
      return applyImportedEvent(client, repository, event, logger);
    case 'decision.ignored':
      await applyIgnoredDecision(client, repository, event, logger);
      return;
    case 'message.read':
      await applyReadEvent(client, repository, event, logger);
      return;
    case 'message.delivered':
      await applyDeliveredEvent(client, repository, event);
      return;
    case 'task.progress':
      await applyProgressEvent(client, repository, event);
      return;
    case 'artifact.created':
      await applyArtifactEvent(client, repository, event);
      return;
    case 'ticket.approval_requested':
    case 'ticket.approval_decided':
      await applyApprovalEvent(client, repository, event, logger);
      return;
    default:
      logger.warn(
        { event: 'bridge.event_unknown', bridgeEvent: event.id, type: event.type },
        'skipped an unknown Bridge event type',
      );
  }
}

/** Rotates the recovery pass per repository; in-process and wrapped on restart. */
const recoveryCursors = new Map<string, string>();

/**
 * Reservation recovery from the runtime's authoritative ticket record.
 *
 * A queued/running task may name an Assignment the runtime has already replaced:
 * a host restart ends the running turn and re-issues another under the *same*
 * Ticket, lease and fencing token, sometimes without any state change for the
 * event log to report. The Bridge ticket snapshot is the authoritative record of
 * the live Assignment, so each pass reads it and hands it to `claimExecution`:
 * the reservation follows that record in the same transaction that claims it,
 * keeping its existing keys and appending the replaced value to the lease ledger.
 * A record from another Ticket, lease generation or runtime state never adopts.
 */
export async function recoverReservedTasks(
  pool: pg.Pool,
  repository: RepositoryBinding,
  bridge: RuntimeBridgeClient,
  logger: DispatcherLogger,
): Promise<void> {
  const load = async (cursor: string | undefined) =>
    pool.query<{
      id: string;
      upstream_ticket_id: string | null;
      assignment_id: string;
      lease_id: string;
      fencing_token: string;
      requestKey: string;
      reservationState: string;
    }>(
      `select t.id, t.upstream_ticket_id, r.assignment_id, r.lease_id, r.fencing_token,
              r.request_key as "requestKey", r.state as "reservationState"
       from task_links t
       join execution_reservations r
         on r.repository_id = t.repository_id
        and (r.request_key = 'admit:' || t.id
             or r.request_key = 'admit:' || t.id || ':' || r.fencing_token)
       where t.repository_id = $1 and t.state in ('queued', 'running')
         and (
           r.state = 'reserved'
           -- A claimed turn predates the last restart, so only a live lease can
           -- still be the generation it ran under; an inactive one is a stale
           -- receipt case, not a re-issued Assignment.
           or (r.state = 'claimed' and exists (
             select 1 from runtime_leases l
              where l.id = r.lease_id and l.state = 'active'
           ))
         )
         and ($2::uuid is null or t.id > $2::uuid)
       order by t.id
       limit 32`,
      [repository.id, cursor ?? null],
    );
  const cursor = recoveryCursors.get(repository.id);
  let rows = await load(cursor);
  if (rows.rows.length === 0 && cursor) {
    recoveryCursors.delete(repository.id);
    rows = await load(undefined);
  }
  const last = rows.rows.at(-1);
  if (last) recoveryCursors.set(repository.id, last.id);
  if (rows.rows.length === 0) return;
  const cursorRow = await pool.query<{ cursor: string }>(
    `select cursor from runtime_cursors where repository_id = $1`,
    [repository.id],
  );
  const sourceCursor = cursorRow.rows[0]?.cursor ?? '0';
  for (const row of rows.rows) {
    if (!row.upstream_ticket_id) continue;
    // The snapshot below is read before the reservation lock. Remember the
    // Assignment observed with that read, so a pass whose snapshot turns stale
    // cannot overwrite a newer adoption that committed in between.
    let expectedAssignmentId = row.assignment_id;
    let expectedState = row.reservationState;
    let settled = false;
    let reReadAfterConflict = false;
    for (let attempt = 0; attempt < 2 && !settled; attempt += 1) {
      let snapshot: Awaited<ReturnType<RuntimeBridgeClient['ticket']>>;
      try {
        snapshot = await bridge.ticket(row.upstream_ticket_id);
      } catch (error) {
        logger.warn(
          {
            event: 'admission.recovery_unavailable',
            taskId: row.id,
            error: bridgeErrorMessage(error),
          },
          'could not read the authoritative Bridge snapshot; keeping the reservation',
        );
        settled = true;
        break;
      }
      const repositoryName = snapshot.base?.repository;
      const liveAssignment = snapshot.assignmentId;
      if (
        snapshot.ticketId !== row.upstream_ticket_id ||
        !liveAssignment ||
        snapshot.admission?.leaseId !== row.lease_id ||
        String(snapshot.admission?.fencingToken) !== String(row.fencing_token) ||
        // GitHub-imported tickets have no frozen workspace spec, so the snapshot
        // base (and repository) is null; the connection already binds the repo.
        (repositoryName !== undefined &&
          repositoryName !== null &&
          repositoryName !== repository.fullName) ||
        (snapshot.state !== 'queued' && snapshot.state !== 'running')
      ) {
        await pool.query(
          `update task_links
              set stop_evidence = coalesce(stop_evidence, '{}'::jsonb) || $2::jsonb,
                  version = version + 1, updated_at = now()
            where id = $1 and state in ('queued', 'running')
              and coalesce(stop_evidence->>'admissionRecovery', '') is distinct from 'snapshot_mismatch'`,
          [row.id, JSON.stringify({ admissionRecovery: 'snapshot_mismatch' })],
        );
        settled = true;
        break;
      }
      // A claimed reservation on the live Assignment needs no second claim; the
      // snapshot only has to be consulted again for a re-issued turn. Evidence of
      // an earlier mismatch is cleared here, but only when it was recorded.
      if (expectedState === 'claimed' && expectedAssignmentId === liveAssignment) {
        await pool.query(
          `update task_links
              set stop_evidence = stop_evidence - 'admissionRecovery' - 'admissionRecoveryError',
                  version = version + 1, updated_at = now()
            where id = $1
              and (stop_evidence ? 'admissionRecovery' or stop_evidence ? 'admissionRecoveryError')`,
          [row.id],
        );
        settled = true;
        break;
      }
      // After a conflict the reservation was reloaded under its lock. A re-read
      // that still names a different Assignment than that reload cannot be
      // ordered by the platform (an Assignment has no runtime timestamp), so it
      // is left for the next pass instead of being adopted backwards.
      if (reReadAfterConflict && liveAssignment !== expectedAssignmentId) {
        logger.warn(
          {
            event: 'admission.recovery_conflict_stale',
            taskId: row.id,
            expectedAssignmentId,
            liveAssignment,
          },
          'the re-read authoritative record still disagrees with the reservation; leaving it for the next pass',
        );
        settled = true;
        break;
      }
      let sourceEventId: string | null = null;
      if (expectedAssignmentId !== liveAssignment) {
        const latest = await pool.query<{ source_event_id: string | null }>(
          `select source_event_id from events
            where task_id = $1 and source = 'bridge'
            order by seq desc limit 1`,
          [row.id],
        );
        sourceEventId = latest.rows[0]?.source_event_id ?? null;
      }
      try {
        const claimed = await claimExecution(pool, {
          repositoryId: repository.id,
          requestKey: row.requestKey,
          taskId: row.id,
          ticketId: row.upstream_ticket_id,
          assignmentId: liveAssignment,
          leaseId: row.lease_id,
          fencingToken: String(row.fencing_token),
          expectedAssignmentId,
          authoritative: {
            ticketId: snapshot.ticketId,
            assignmentId: liveAssignment,
            leaseId: row.lease_id,
            fencingToken: String(row.fencing_token),
            state: snapshot.state,
            sourceEventId,
            sourceCursor,
            observedAt: new Date().toISOString(),
          },
        });
        if (claimed.conflict) {
          // Another pass adopted a newer turn while this snapshot was in flight.
          // Re-read both the reservation and the authoritative record; a second
          // conflict leaves the row for the next tick instead of guessing.
          const fresh = await pool.query<{ assignment_id: string; state: string }>(
            `select assignment_id, state from execution_reservations
              where repository_id = $1 and request_key = $2`,
            [repository.id, row.requestKey],
          );
          if (!fresh.rows[0]) {
            settled = true;
            break;
          }
          expectedAssignmentId = fresh.rows[0].assignment_id;
          expectedState = fresh.rows[0].state;
          reReadAfterConflict = true;
          logger.warn(
            {
              event: 'admission.recovery_conflict',
              taskId: row.id,
              conflict: claimed.conflict,
              attempt: attempt + 1,
            },
            'the reservation moved while the authoritative record was in flight; re-reading it',
          );
          continue;
        }
        if (claimed.supersededFrom) {
          logger.info(
            {
              event: 'admission.assignment_adopted',
              taskId: row.id,
              leaseId: row.lease_id,
              fromAssignmentId: claimed.supersededFrom,
              toAssignmentId: liveAssignment,
            },
            'adopted the Assignment the runtime re-issued under the current lease',
          );
        }
        if (!claimed.claimed && expectedState === 'reserved') {
          logger.warn(
            { event: 'admission.recovery_not_claimable', taskId: row.id },
            'snapshot matched but the reservation was already claimed',
          );
        } else {
          await pool.query(
            `update task_links
                set stop_evidence = stop_evidence - 'admissionRecovery' - 'admissionRecoveryError',
                    version = version + 1, updated_at = now()
              where id = $1 and state in ('queued', 'running')`,
            [row.id],
          );
        }
        settled = true;
      } catch (error) {
        await pool.query(
          `update task_links
              set stop_evidence = coalesce(stop_evidence, '{}'::jsonb) || $2::jsonb,
                  version = version + 1, updated_at = now()
            where id = $1 and state in ('queued', 'running')
              and (
                coalesce(stop_evidence->>'admissionRecovery', '') is distinct from 'generation_mismatch'
                or coalesce(stop_evidence->>'admissionRecoveryError', '') is distinct from $3
              )`,
          [
            row.id,
            JSON.stringify({
              admissionRecovery: 'generation_mismatch',
              admissionRecoveryError: bridgeErrorMessage(error),
            }),
            bridgeErrorMessage(error),
          ],
        );
        logger.warn(
          {
            event: 'admission.recovery_refused',
            taskId: row.id,
            error: bridgeErrorMessage(error),
          },
          'kept the reservation because the current generation did not match',
        );
        settled = true;
      }
    }
    if (!settled) {
      logger.warn(
        { event: 'admission.recovery_conflict_unresolved', taskId: row.id },
        'the reservation kept moving during recovery; leaving it for the next pass',
      );
    }
  }
}

/** Pulls one page of Bridge events and applies them with the cursor in one transaction. */
export async function syncOnce(
  pool: pg.Pool,
  repository: RepositoryBinding,
  bridge: RuntimeBridgeClient,
  logger: DispatcherLogger,
): Promise<boolean> {
  await pool.query(
    `insert into runtime_cursors (repository_id) values ($1) on conflict do nothing`,
    [repository.id],
  );
  const cursorResult = await pool.query<{ cursor: string }>(
    `select cursor from runtime_cursors where repository_id = $1`,
    [repository.id],
  );
  const cursor = BigInt(cursorResult.rows[0]?.cursor ?? '0');
  const page = await bridge.events(cursor, 100);
  await recoverReservedTasks(pool, repository, bridge, logger);
  if (page.events.length === 0) {
    // When a repository runtime switches to a fresh stateDir (for example personal
    // to shared), its Bridge events.jsonl restarts at seq 1 while runtime_cursors
    // still holds the previous instance's higher sequence number. Reset to 0 so
    // the next tick replays from seq 1 instead of stranding every new decision.
    if (typeof page.lastSeq === 'number' && BigInt(page.lastSeq) < cursor) {
      await pool.query(
        `update runtime_cursors set cursor = 0, updated_at = now() where repository_id = $1`,
        [repository.id],
      );
      logger.warn(
        {
          event: 'bridge.cursor_reset',
          repository: repository.fullName,
          previousCursor: String(cursor),
          runtimeLastSeq: page.lastSeq,
        },
        'runtime Bridge event sequence is behind the stored cursor; reset cursor to 0',
      );
      return true;
    }
    return false;
  }

  const client = await pool.connect();
  try {
    await client.query('begin');
    for (const event of page.events) {
      // A failed projection rolls back the whole page and keeps the cursor
      // before it, so the next sync retries the event instead of silently
      // losing a task-state or message-read update.
      await client.query('savepoint bridge_event');
      try {
        const duplicate = await applyEvent(client, repository, event, logger);
        if (duplicate) {
          logger.info(
            { event: 'bridge.import_duplicate_queued', bridgeEvent: event.id, ticketId: duplicate },
            'queued a duplicate runtime ticket for a durable pause',
          );
        }
        await client.query('release savepoint bridge_event');
      } catch (error) {
        if (!isExpectedProjectionDuplicate(error)) {
          // A unique violation on an unrelated constraint is a projection bug,
          // not a replay. Rethrow it so the page transaction (and its cursor)
          // rolls back and the event is not lost behind a warning.
          throw error;
        }
        // A known idempotency constraint means this event was already projected
        // (for example a message or imported ticket). Skip only this event and
        // let the rest of the page advance.
        await client.query('rollback to savepoint bridge_event');
        logger.warn(
          {
            event: 'bridge.event_duplicate',
            bridgeEvent: event.id,
            type: event.type,
            constraint: projectionDuplicateConstraint(error),
          },
          'skipped an event that conflicted with an existing row',
        );
      }
    }
    const last = page.events[page.events.length - 1]?.seq ?? cursor;
    await client.query(
      `update runtime_cursors set cursor = $2, updated_at = now() where repository_id = $1`,
      [repository.id, String(last)],
    );
    await client.query('commit');
  } catch (error) {
    await client.query('rollback').catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
  return true;
}

export { githubRequirementUrl } from '@moyu/contracts';

/**
 * Unique constraints that genuinely mean "this Bridge event was already
 * projected". Any other 23505 is a bug and must abort the page transaction
 * instead of being logged as a harmless duplicate.
 */
const PROJECTION_DUPLICATE_CONSTRAINTS = new Set([
  'events_source_event_uq',
  'messages_conversation_source_event_uq',
  'conversations_repository_external_uq',
  'task_links_conversation_uq',
  'task_links_repository_upstream_ticket_uq',
  'duplicate_tickets_repository_ticket_uq',
  'task_operations_task_client_command_uq',
]);

function projectionDuplicateConstraint(error: unknown): string | null {
  if (typeof error !== 'object' || error === null) return null;
  const constraint = (error as { constraint?: unknown }).constraint;
  return typeof constraint === 'string' ? constraint : null;
}

function isExpectedProjectionDuplicate(error: unknown): boolean {
  if (
    typeof error !== 'object' ||
    error === null ||
    (error as { code?: unknown }).code !== '23505'
  ) {
    return false;
  }
  const constraint = projectionDuplicateConstraint(error);
  return constraint !== null && PROJECTION_DUPLICATE_CONSTRAINTS.has(constraint);
}

export type { ProjectedTask };
