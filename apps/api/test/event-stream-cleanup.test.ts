import Fastify, { type FastifyInstance } from 'fastify';
import { afterEach, describe, expect, it, vi } from 'vitest';

import type { Database } from '@moyu/db';

import type { Authenticate } from '../src/auth/guards';
import type { SessionService } from '../src/auth/sessions';
import { createAppEventBus } from '../src/events/bus';
import { registerEventRoutes } from '../src/routes/events';

const apps: FastifyInstance[] = [];

afterEach(async () => {
  while (apps.length > 0) {
    await apps.pop()?.close();
  }
  vi.restoreAllMocks();
});

describe('SSE initial authorization cleanup', () => {
  it('installs no timers or subscriptions when the first check closes the stream', async () => {
    const app = Fastify({ logger: false });
    apps.push(app);
    const bus = createAppEventBus();
    const authenticate: Authenticate = async (request) => {
      request.auth = {
        owner: { id: '00000000-0000-4000-8000-000000000001' },
        session: { id: '00000000-0000-4000-8000-000000000002' },
        token: '',
      } as never;
    };
    const sessions = {
      isActive: vi.fn().mockResolvedValue(false),
    } as unknown as SessionService;

    registerEventRoutes(app, {
      database: {
        select: () => ({
          from: () => ({
            where: () => ({
              orderBy: () => ({ limit: async () => [] }),
            }),
          }),
        }),
      } as unknown as Database,
      sessions,
      events: bus,
      authenticate,
    });
    await app.listen({ port: 0, host: '127.0.0.1' });
    const address = app.server.address();
    if (!address || typeof address === 'string') {
      throw new Error('test API did not bind a TCP port');
    }

    const interval = vi.spyOn(global, 'setInterval');
    const response = await fetch(`http://127.0.0.1:${address.port}/api/v1/events`, {
      headers: { accept: 'text/event-stream' },
    });
    expect(response.status).toBe(200);
    expect(await response.text()).toBe('');
    expect(interval).not.toHaveBeenCalled();
    bus.close();
  });
});
