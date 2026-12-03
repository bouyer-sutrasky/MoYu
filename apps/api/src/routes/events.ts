import { and, sql } from 'drizzle-orm';
import type { FastifyInstance } from 'fastify';

import { type WorkspaceEvent } from '@moyu/contracts';
import { events, owners as ownerTable, sessions as sessionTable, type Database } from '@moyu/db';

import type { Authenticate } from '../auth/guards';
import type { SessionService } from '../auth/sessions';
import type { AppEventBus } from '../events/bus';
import { eventToWorkspaceEvent } from '../events/format';
import { ApiProblem } from '../lib/errors';

export interface EventRouteDependencies {
  database: Database;
  sessions: SessionService;
  events: AppEventBus;
  authenticate: Authenticate;
}

const HEARTBEAT_INTERVAL_MS = 15_000;
const POLL_INTERVAL_MS = 1_000;
const REPLAY_LIMIT = 500;

function parseCursor(value: string | undefined): bigint {
  if (!value) {
    return 0n;
  }
  if (!/^(0|[1-9][0-9]*)$/.test(value)) {
    throw ApiProblem.invalid('after must be a decimal event sequence');
  }
  return BigInt(value);
}

/**
 * Single shared owner event stream. Durable rows are replayed first, then new
 * rows are polled from PostgreSQL. Polling (rather than only the in-process bus)
 * is what makes dispatcher-written events reach open connections and what lets a
 * reconnecting client fill the gap with `Last-Event-ID`.
 */
export function registerEventRoutes(
  app: FastifyInstance,
  dependencies: EventRouteDependencies,
): void {
  const { database, sessions, events: bus, authenticate } = dependencies;
  const streams = new Set<() => void>();

  app.addHook('onClose', async () => {
    for (const close of [...streams]) {
      close();
    }
  });

  app.get('/api/v1/events', { preHandler: authenticate }, async (request, reply) => {
    const auth = request.auth;
    if (!auth) {
      throw ApiProblem.unauthorized();
    }

    const query = request.query as { after?: string };
    const headerCursor = request.headers['last-event-id'];
    const cursor = parseCursor(
      typeof headerCursor === 'string' ? headerCursor : (query.after ?? undefined),
    );

    reply.hijack();
    reply.raw.writeHead(200, {
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-cache, no-transform',
      connection: 'keep-alive',
      'x-accel-buffering': 'no',
    });
    reply.raw.flushHeaders?.();

    let lastWritten = cursor;
    let closed = false;
    let flushing = false;
    let flushAgain = false;
    let unsubscribeWorkspace = () => {};
    let unsubscribeRevocation = () => {};
    // Assigned after `close` is defined; the closures read the assigned timers.
    // eslint-disable-next-line prefer-const
    let pollTimer: NodeJS.Timeout | undefined;
    // eslint-disable-next-line prefer-const
    let heartbeat: NodeJS.Timeout | undefined;

    const writeEvent = (event: WorkspaceEvent) => {
      const seq = BigInt(event.seq);
      if (seq <= lastWritten) {
        return;
      }
      lastWritten = seq;
      reply.raw.write(
        `id: ${event.seq}\nevent: workspaceEvent\ndata: ${JSON.stringify(event)}\n\n`,
      );
    };

    const close = () => {
      if (closed) {
        return;
      }
      closed = true;
      if (heartbeat) {
        clearInterval(heartbeat);
      }
      if (pollTimer) {
        clearInterval(pollTimer);
      }
      unsubscribeRevocation();
      unsubscribeWorkspace();
      streams.delete(close);
      if (!reply.raw.writableEnded) {
        reply.raw.end();
      }
    };

    const flush = async (): Promise<void> => {
      if (closed) {
        return;
      }
      if (flushing) {
        flushAgain = true;
        return;
      }
      flushing = true;
      try {
        for (;;) {
          flushAgain = false;
          // The session gate and event rows are read by one SQL statement, so
          // they share a snapshot: a recovery committed before the statement
          // suppresses the batch, and a recovery after it cannot add newer
          // events to this batch. Every push path goes through this check.
          const rows = await database
            .select()
            .from(events)
            .where(
              and(
                sql`${events.seq} > ${lastWritten.toString()}`,
                // Personal events are visible only to the account that owns the
                // conversation (or task's conversation). Repository-level events
                // without a conversation are visible to every account with access
                // to that repository, including organisation members.
                sql`(
                  exists (
                    select 1 from conversations c
                     where c.id = ${events.conversationId}
                       and c.owner_id = ${auth.owner.id}
                  )
                  or (
                    ${events.conversationId} is null
                    and exists (
                      select 1 from task_links t
                        join conversations tc on tc.id = t.conversation_id
                       where t.id = ${events.taskId}
                         and tc.owner_id = ${auth.owner.id}
                    )
                  )
                  or (
                    ${events.conversationId} is null
                    and ${events.taskId} is null
                    and ${events.repositoryId} is null
                  )
                  or (
                    ${events.conversationId} is null
                    and ${events.taskId} is null
                    and exists (
                      select 1 from repositories r
                       where r.id = ${events.repositoryId}
                         and (
                           r.owner_id = ${auth.owner.id}
                           or exists (
                             select 1 from organization_members om
                              where om.organization_id = r.organization_id
                                and om.owner_id = ${auth.owner.id}
                           )
                         )
                    )
                  )
                )`,
                sql`exists (
                  select 1
                    from ${sessionTable} as session_gate
                    join ${ownerTable} as owner_gate
                      on owner_gate.id = session_gate.owner_id
                   where session_gate.id = ${auth.session.id}
                     and session_gate.revoked_at is null
                     and session_gate.expires_at > clock_timestamp()
                     and owner_gate.status = 'active'
                )`,
              ),
            )
            .orderBy(events.seq)
            .limit(REPLAY_LIMIT);
          if (closed) {
            return;
          }
          if (rows.length === 0 && !(await sessions.isActive(auth.session.id))) {
            close();
            return;
          }
          for (const row of rows) {
            const event = eventToWorkspaceEvent(row);
            if (event) {
              writeEvent(event);
            }
          }
          if (closed || (rows.length < REPLAY_LIMIT && !flushAgain)) {
            return;
          }
        }
      } catch {
        // A transient database error must not kill an otherwise healthy stream;
        // the interval retries and the client's Last-Event-ID still covers a gap.
      } finally {
        flushing = false;
        if (flushAgain && !closed) {
          void flush();
        }
      }
    };

    await flush();
    // A failed first authorization check closes the response before any timers
    // or subscriptions are installed.
    if (closed) {
      return;
    }

    // The bus only wakes the stream; the durable table is read in sequence
    // order. Writing the notified event directly could skip a row whose larger
    // sequence committed first in the producer, leaving a permanent gap.
    unsubscribeWorkspace = bus.onWorkspaceEvent(() => {
      void flush();
    });

    pollTimer = setInterval(() => {
      // Cross-process revocations (for example the operator recovery CLI) do
      // not emit on this process's bus, so polling calls the same authorized
      // flush path. Open streams stop within one poll interval.
      void flush();
    }, POLL_INTERVAL_MS);
    pollTimer.unref?.();

    unsubscribeRevocation = bus.onSessionRevoked(auth.session.id, () => {
      if (closed) {
        return;
      }
      reply.raw.write('event: session.revoked\ndata: {}\n\n');
      close();
    });

    heartbeat = setInterval(() => {
      void (async () => {
        try {
          const active = await sessions.isActive(auth.session.id);
          if (!active) {
            close();
            return;
          }
          if (!closed) {
            reply.raw.write(`: heartbeat ${new Date().toISOString()}\n\n`);
          }
        } catch {
          close();
        }
      })();
    }, HEARTBEAT_INTERVAL_MS);
    heartbeat.unref?.();

    streams.add(close);
    request.raw.on('close', close);
    request.raw.on('error', close);
  });
}
