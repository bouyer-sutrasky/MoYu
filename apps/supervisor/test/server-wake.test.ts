import { describe, expect, it, vi } from 'vitest';
import { buildSupervisorServer } from '../src/server';

describe('supervisor wake execution binding', () => {
  it('passes the full execution generation and returns 409 when refused', async () => {
    const wake = vi.fn(async () => ({
      accepted: false,
      duplicate: false,
      refused: 'bound to another generation',
      instance: {},
    }));
    const app = buildSupervisorServer({
      config: { token: 'secret' } as never,
      manager: { wake } as never,
      store: { getInstance: async () => null } as never,
      logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } as never,
    });
    const execution = { ticketId: 't1', assignmentId: 'a1', leaseId: 'l1', fencingToken: '7' };
    const response = await app.inject({
      method: 'POST',
      url: '/control/v1/instances/00000000-0000-4000-8000-000000000001/wake',
      headers: { authorization: 'Bearer secret' },
      payload: { execution },
    });
    expect(response.statusCode).toBe(409);
    expect(wake).toHaveBeenCalledWith(
      '00000000-0000-4000-8000-000000000001',
      expect.objectContaining({ execution }),
    );
    await app.close();
  });

  it('returns the shared-switch preflight code so the platform knows nothing stopped', async () => {
    const switchGithubCredentials = vi.fn(async () => {
      throw Object.assign(
        new Error(
          'Shared repositories require GITHUB_APP_BROKER_UID so the broker signing key stays outside the runtime identity.',
        ),
        { statusCode: 409, code: 'shared_binding_preflight_failed' },
      );
    });
    const app = buildSupervisorServer({
      config: { token: 'secret' } as never,
      manager: { switchGithubCredentials } as never,
      store: {} as never,
      logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } as never,
    });
    const response = await app.inject({
      method: 'POST',
      url: '/control/v1/instances/00000000-0000-4000-8000-000000000001/github/switch',
      headers: { authorization: 'Bearer secret' },
    });
    expect(response.statusCode).toBe(409);
    expect(response.json()).toEqual({
      error: {
        code: 'shared_binding_preflight_failed',
        message:
          'Shared repositories require GITHUB_APP_BROKER_UID so the broker signing key stays outside the runtime identity.',
      },
    });
    await app.close();
  });

  it('exposes a read-only preflight that refuses without touching the instance', async () => {
    const sharedSwitchPreflight = vi.fn(async () => {
      throw Object.assign(new Error('The GitHub App broker is not accepting connections'), {
        statusCode: 409,
        code: 'shared_binding_preflight_failed',
      });
    });
    const switchGithubCredentials = vi.fn();
    const app = buildSupervisorServer({
      config: { token: 'secret' } as never,
      manager: { sharedSwitchPreflight, switchGithubCredentials } as never,
      store: {} as never,
      logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } as never,
    });
    const response = await app.inject({
      method: 'POST',
      url: '/control/v1/instances/00000000-0000-4000-8000-000000000001/github/preflight',
      headers: { authorization: 'Bearer secret' },
    });
    expect(response.statusCode).toBe(409);
    expect(response.json()).toEqual({
      error: {
        code: 'shared_binding_preflight_failed',
        message: 'The GitHub App broker is not accepting connections',
      },
    });
    expect(sharedSwitchPreflight).toHaveBeenCalledTimes(1);
    expect(switchGithubCredentials).not.toHaveBeenCalled();
    await app.close();
  });
});
