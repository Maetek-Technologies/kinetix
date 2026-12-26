import type { StorageAdapter } from '@maetek/kinetik-core';
import { describe, expect, it, vi } from 'vitest';
import { setup } from './harness';

describe('/v1/health and server.checkHealth()', () => {
  it('returns 200 ok when storage.checkHealth() succeeds', async () => {
    const t = await setup();

    expect(await t.server.checkHealth()).toEqual({ ok: true });

    const res = await t.server.fetch(new Request('http://localhost:4000/v1/health'));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      ok: true,
      data: {
        status: 'ok',
        timestamp: '2026-12-22T08:00:00.000Z',
      },
    });
  });

  it('returns 200 ok when storage adapter does not implement checkHealth()', async () => {
    const t = await setup();
    (t.storage as Partial<StorageAdapter>).checkHealth = undefined;

    expect(await t.server.checkHealth()).toEqual({ ok: true });

    const res = await t.server.fetch(new Request('http://localhost:4000/v1/health'));
    expect(res.status).toBe(200);
    const body = (await res.json()) as { ok: boolean; data: { status: string } };
    expect(body.ok).toBe(true);
    expect(body.data.status).toBe('ok');
  });

  it('returns 503 STORAGE_UNHEALTHY with missingTables and notifies onError, then recovers to 200 ok', async () => {
    const onError = vi.fn();
    let migrated = false;
    const t = await setup({ config: { onError } });

    t.storage.checkHealth = async () =>
      migrated
        ? { ok: true }
        : {
            ok: false,
            missingTables: ['kinetik_session_telemetry'],
            message:
              'Missing required Kinetik database tables: kinetik_session_telemetry. Run Kinetik migrations before starting this release.',
          };

    expect(await t.server.checkHealth()).toEqual({
      ok: false,
      missingTables: ['kinetik_session_telemetry'],
      message:
        'Missing required Kinetik database tables: kinetik_session_telemetry. Run Kinetik migrations before starting this release.',
    });

    const unhealthyRes = await t.server.fetch(new Request('http://localhost:4000/v1/health'));
    expect(unhealthyRes.status).toBe(503);
    expect(await unhealthyRes.json()).toEqual({
      ok: false,
      error: {
        code: 'STORAGE_UNHEALTHY',
        message:
          'Missing required Kinetik database tables: kinetik_session_telemetry. Run Kinetik migrations before starting this release.',
        details: {
          missingTables: ['kinetik_session_telemetry'],
        },
      },
    });
    expect(onError).toHaveBeenCalledTimes(1);
    const [reportedError, reportedContext] = onError.mock.calls[0] as [
      Error,
      { method: string; path: string },
    ];
    expect(reportedError).toBeInstanceOf(Error);
    expect(reportedError.message).toContain('kinetik_session_telemetry');
    expect(reportedContext).toEqual({ method: 'GET', path: '/v1/health' });

    migrated = true;
    const healthyRes = await t.server.fetch(new Request('http://localhost:4000/v1/health'));
    expect(healthyRes.status).toBe(200);
    expect(await healthyRes.json()).toEqual({
      ok: true,
      data: {
        status: 'ok',
        timestamp: '2026-12-22T08:00:00.000Z',
      },
    });
  });

  it('returns sanitized 503 STORAGE_UNHEALTHY on non-migration failures while forwarding raw cause to onError', async () => {
    const onError = vi.fn();
    const t = await setup({ config: { onError } });

    t.storage.checkHealth = async () => ({
      ok: false,
      message: 'DB unreachable',
    });

    const res = await t.server.fetch(new Request('http://localhost:4000/v1/health'));
    expect(res.status).toBe(503);
    expect(await res.json()).toEqual({
      ok: false,
      error: {
        code: 'STORAGE_UNHEALTHY',
        message: 'Storage health check failed',
      },
    });
    expect(onError).toHaveBeenCalledTimes(1);
    const [reportedConnErr] = onError.mock.calls[0] as [Error];
    expect(reportedConnErr).toBeInstanceOf(Error);
    expect(reportedConnErr.message).toBe('DB unreachable');

    // Adapter-returned result with non-enumerable cause forwards the original error object.
    const adapterCause = Object.assign(new Error('pg connect ECONNREFUSED'), {
      code: 'ECONNREFUSED',
    });
    t.storage.checkHealth = async () => {
      const result = { ok: false as const, message: adapterCause.message };
      Object.defineProperty(result, 'cause', {
        value: adapterCause,
        enumerable: false,
        configurable: true,
      });
      return result;
    };
    const adapterHealth = await t.server.checkHealth();
    expect(adapterHealth).toEqual({ ok: false, message: 'pg connect ECONNREFUSED' });
    expect((adapterHealth as { cause?: unknown }).cause).toBe(adapterCause);
    const adapterRes = await t.server.fetch(new Request('http://localhost:4000/v1/health'));
    expect(adapterRes.status).toBe(503);
    expect(await adapterRes.json()).toEqual({
      ok: false,
      error: {
        code: 'STORAGE_UNHEALTHY',
        message: 'Storage health check failed',
      },
    });
    expect(onError).toHaveBeenCalledTimes(2);
    expect(onError.mock.calls[1]?.[0]).toBe(adapterCause);

    const dbErr = new Error('socket hang up');
    t.storage.checkHealth = async () => {
      throw dbErr;
    };
    const thrownHealth = await t.server.checkHealth();
    expect(thrownHealth).toEqual({ ok: false, message: 'socket hang up' });
    expect(Object.keys(thrownHealth)).not.toContain('cause');
    expect((thrownHealth as { cause?: unknown }).cause).toBe(dbErr);
    const thrownRes = await t.server.fetch(new Request('http://localhost:4000/v1/health'));
    expect(thrownRes.status).toBe(503);
    expect(await thrownRes.json()).toEqual({
      ok: false,
      error: {
        code: 'STORAGE_UNHEALTHY',
        message: 'Storage health check failed',
      },
    });
    expect(onError).toHaveBeenCalledTimes(3);
    expect(onError.mock.calls[2]?.[0]).toBe(dbErr);
    expect((onError.mock.calls[2]?.[0] as Error).stack).toBe(dbErr.stack);
  });

  it('returns 503 STORAGE_UNHEALTHY with missingColumns when a required column is absent', async () => {
    const onError = vi.fn();
    const t = await setup({ config: { onError } });
    const message =
      'Missing required Kinetik database columns: kinetik_sessions.created_at. Run Kinetik migrations before starting this release.';
    t.storage.checkHealth = async () => ({
      ok: false,
      missingColumns: ['kinetik_sessions.created_at'],
      message,
    });

    const res = await t.server.fetch(new Request('http://localhost:4000/v1/health'));
    expect(res.status).toBe(503);
    expect(await res.json()).toEqual({
      ok: false,
      error: {
        code: 'STORAGE_UNHEALTHY',
        message,
        details: { missingColumns: ['kinetik_sessions.created_at'] },
      },
    });

    t.storage.checkHealth = async () => ({
      ok: false,
      missingTables: ['kinetik_geofences'],
      missingColumns: ['kinetik_sessions.created_at'],
      message: 'both',
    });
    const both = await t.server.fetch(new Request('http://localhost:4000/v1/health'));
    expect(await both.json()).toEqual({
      ok: false,
      error: {
        code: 'STORAGE_UNHEALTHY',
        message: 'both',
        details: {
          missingTables: ['kinetik_geofences'],
          missingColumns: ['kinetik_sessions.created_at'],
        },
      },
    });
    expect(onError).toHaveBeenCalledTimes(2);
  });

  it('answers 503 STORAGE_UNHEALTHY after healthCheckTimeoutMs when storage.checkHealth() never resolves', async () => {
    const onError = vi.fn();
    const t = await setup({ config: { onError, healthCheckTimeoutMs: 40 } });
    t.storage.checkHealth = () => new Promise(() => {});

    const started = Date.now();
    const res = await t.server.fetch(new Request('http://localhost:4000/v1/health'));
    const elapsed = Date.now() - started;
    expect(res.status).toBe(503);
    expect(await res.json()).toEqual({
      ok: false,
      error: {
        code: 'STORAGE_UNHEALTHY',
        message: 'Storage health check timed out after 40 ms',
      },
    });
    expect(elapsed).toBeGreaterThanOrEqual(35);
    expect(elapsed).toBeLessThan(1000);
    expect(onError).toHaveBeenCalledTimes(1);
    expect((onError.mock.calls[0]?.[0] as Error).message).toBe(
      'Storage health check timed out after 40 ms',
    );

    expect(await t.server.checkHealth()).toEqual({
      ok: false,
      message: 'Storage health check timed out after 40 ms',
    });
  });

  it('defaults healthCheckTimeoutMs to 2000 and swallows a late rejection after the timeout', async () => {
    vi.useFakeTimers();
    try {
      const t = await setup();
      let rejectLate: (error: Error) => void = () => {};
      t.storage.checkHealth = () =>
        new Promise((_, reject) => {
          rejectLate = reject;
        });

      let settled = false;
      const pending = t.server.checkHealth().then((health) => {
        settled = true;
        return health;
      });
      await vi.advanceTimersByTimeAsync(1999);
      expect(settled).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      expect(await pending).toEqual({
        ok: false,
        message: 'Storage health check timed out after 2000 ms',
      });
      rejectLate(new Error('late failure'));
      await vi.advanceTimersByTimeAsync(10);
    } finally {
      vi.useRealTimers();
    }
  });

  it('does not leave a timer behind when the check answers in time, and 0 disables the limit', async () => {
    const clearTimeoutSpy = vi.spyOn(globalThis, 'clearTimeout');
    try {
      const t = await setup();
      const before = clearTimeoutSpy.mock.calls.length;
      expect(await t.server.checkHealth()).toEqual({ ok: true });
      expect(clearTimeoutSpy.mock.calls.length).toBeGreaterThan(before);
    } finally {
      clearTimeoutSpy.mockRestore();
    }

    const unlimited = await setup({ config: { healthCheckTimeoutMs: 0 } });
    unlimited.storage.checkHealth = () =>
      new Promise((resolve) => setTimeout(() => resolve({ ok: true }), 60));
    expect(await unlimited.server.checkHealth()).toEqual({ ok: true });
  });

  it('rejects an invalid healthCheckTimeoutMs at construction', async () => {
    for (const value of [-1, Number.NaN]) {
      await expect(setup({ config: { healthCheckTimeoutMs: value } })).rejects.toMatchObject({
        code: 'INVALID_CONFIG',
      });
    }
  });

  it('serves GET /v1/health/live without auth and without touching storage', async () => {
    const t = await setup();
    const checkHealth = vi.fn(() => new Promise<never>(() => {}));
    t.storage.checkHealth = checkHealth;
    const getSessionById = vi.spyOn(t.storage, 'getSessionById');

    const res = await t.server.fetch(new Request('http://localhost:4000/v1/health/live'));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      ok: true,
      data: { status: 'ok', timestamp: '2026-12-22T08:00:00.000Z' },
    });
    expect(checkHealth).not.toHaveBeenCalled();
    expect(getSessionById).not.toHaveBeenCalled();
  });
});
