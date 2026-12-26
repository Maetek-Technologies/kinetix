import {
  MemoryEventBusAdapter,
  MemoryPaymentAdapter,
  MemoryStorageAdapter,
} from '@maetek/kinetik-adapter-memory';
import {
  type KinetikStreamEvent,
  validateProduct,
  validateRuleSet,
  validateWorkflow,
} from '@maetek/kinetik-core';
import { describe, expect, it, vi } from 'vitest';
import { type KinetikAuthContext, type KinetikServerConfig, createKinetikServer } from '../src';

interface ParsedFrame {
  id: string;
  event: string;
  data: KinetikStreamEvent;
}

function parseSseFrames(text: string): ParsedFrame[] {
  const frames: ParsedFrame[] = [];
  for (const block of text.split('\n\n')) {
    const trimmed = block.trim();
    if (!trimmed) {
      continue;
    }
    let id = '';
    let event = '';
    let rawData = '';
    for (const line of trimmed.split('\n')) {
      if (line.startsWith(':')) {
        continue;
      }
      if (line.startsWith('id: ')) {
        id = line.slice(4);
      } else if (line.startsWith('event: ')) {
        event = line.slice(7);
      } else if (line.startsWith('data: ')) {
        rawData = line.slice(6);
      }
    }
    if (event && rawData) {
      frames.push({ id, event, data: JSON.parse(rawData) as KinetikStreamEvent });
    }
  }
  return frames;
}

async function readFrames(
  response: Response,
  expectedCount: number,
  controller: AbortController,
): Promise<ParsedFrame[]> {
  const reader = response.body?.getReader();
  expect(reader).toBeDefined();
  const decoder = new TextDecoder();
  let buffer = '';
  while (parseSseFrames(buffer).length < expectedCount) {
    const chunk = await reader?.read();
    if (!chunk || chunk.done) {
      break;
    }
    buffer += decoder.decode(chunk.value, { stream: true });
  }
  controller.abort();
  return parseSseFrames(buffer);
}

async function createStreamFixture(overrides: Partial<KinetikServerConfig> = {}) {
  const storage = new MemoryStorageAdapter();
  const payments = new MemoryPaymentAdapter();
  const eventBus = new MemoryEventBusAdapter();
  const tenantId = 'tnt_ops';
  const otherTenantId = 'tnt_other';

  for (const tid of [tenantId, otherTenantId]) {
    await storage.saveRuleSet(
      tid,
      validateRuleSet({
        id: 'rs_ride',
        tenantId: tid,
        name: 'Ride Pricing',
        version: 1,
        currency: 'USD',
        roundingMode: 'half_even',
        rules: [
          {
            id: 'base',
            name: 'Base',
            phase: 'base_rate',
            priority: 1,
            enabled: true,
            conditions: {},
            actions: [{ type: 'add_fixed', code: 'BASE', label: 'Base', amountMinor: 1800 }],
          },
        ],
      }),
    );

    await storage.saveProduct(
      tid,
      validateProduct({
        id: 'prod_ride',
        tenantId: tid,
        slug: 'ride',
        name: 'Ride',
        archetype: 'digital',
        baseCurrency: 'USD',
        defaultRuleSetId: 'rs_ride',
        defaultWorkflowId: 'wf_ride',
        active: true,
        inputSchema: { type: 'object', properties: {} },
        fulfillmentConfig: { deliveryMethod: 'download' },
      }),
    );

    await storage.saveWorkflow(
      tid,
      validateWorkflow({
        id: 'wf_ride',
        tenantId: tid,
        name: 'Ride Workflow',
        version: 1,
        initialState: 'Quote',
        states: {
          Quote: {
            id: 'Quote',
            label: 'Quote',
            uiStepSchema: { stepType: 'payment_authorization' },
            transitions: [
              {
                event: 'REQUEST_RIDE',
                target: 'Searching',
                allowedActors: ['customer'],
                effects: [
                  { type: 'CREATE_PAYMENT_HOLD' },
                  { type: 'EMIT_DISPATCH_EVENT', params: { pool: 'metro' } },
                ],
              },
            ],
          },
          Searching: {
            id: 'Searching',
            label: 'Searching',
            uiStepSchema: { stepType: 'live_fulfillment' },
            transitions: [
              {
                event: 'ACCEPT_RIDE',
                target: 'Active',
                allowedActors: ['operator'],
                effects: [{ type: 'ASSIGN_OPERATOR' }],
              },
            ],
          },
          Active: {
            id: 'Active',
            label: 'Active',
            terminal: true,
            uiStepSchema: { stepType: 'receipt' },
          },
        },
      }),
    );
  }

  const tokens: Record<string, KinetikAuthContext> = {
    'Bearer admin': { userId: 'u_admin', role: 'admin', tenantId },
    'Bearer system': { userId: 'u_system', role: 'system', tenantId },
    'Bearer rider1': { userId: 'u_rider_1', role: 'customer', tenantId },
    'Bearer rider2': { userId: 'u_rider_2', role: 'customer', tenantId },
    'Bearer driver1': { userId: 'u_driver_1', role: 'operator', tenantId },
    'Bearer other_rider': { userId: 'u_other_rider', role: 'customer', tenantId: otherTenantId },
  };

  let seq = 0;
  const server = createKinetikServer({
    storage,
    payments,
    eventBus,
    now: () => '2026-12-24T15:00:00Z',
    generateId: (prefix) => `${prefix}_${++seq}`,
    auth: {
      verifyRequest: (req) => tokens[req.headers.get('Authorization') ?? ''] ?? null,
    },
    ...overrides,
  });

  async function createSessionFor(bearer: string): Promise<string> {
    const qRes = await server.app.request('/v1/quotes', {
      method: 'POST',
      headers: { Authorization: bearer, 'Content-Type': 'application/json' },
      body: JSON.stringify({ productSlug: 'ride' }),
    });
    expect(qRes.status).toBe(201);
    const quoteId = ((await qRes.json()) as { data: { quote: { id: string } } }).data.quote.id;

    const sRes = await server.app.request('/v1/checkout/sessions', {
      method: 'POST',
      headers: { Authorization: bearer, 'Content-Type': 'application/json' },
      body: JSON.stringify({ quoteId }),
    });
    expect(sRes.status).toBe(201);
    return ((await sRes.json()) as { data: { session: { id: string } } }).data.session.id;
  }

  return { server, eventBus, tenantId, otherTenantId, createSessionFor };
}

describe('GET /v1/admin/events/stream', () => {
  it('streams events across multiple sessions to admin on GET /v1/admin/events/stream with optional types filter', async () => {
    const { server, createSessionFor } = await createStreamFixture();

    const sess1 = await createSessionFor('Bearer rider1');
    const sess2 = await createSessionFor('Bearer rider2');
    const otherSess = await createSessionFor('Bearer other_rider');

    const allController = new AbortController();
    const allStreamRes = await server.fetch(
      new Request('http://localhost/v1/admin/events/stream', {
        headers: { Authorization: 'Bearer admin' },
        signal: allController.signal,
      }),
    );
    expect(allStreamRes.status).toBe(200);
    expect(allStreamRes.headers.get('Content-Type')).toContain('text/event-stream');

    const filteredController = new AbortController();
    const filteredStreamRes = await server.fetch(
      new Request(
        'http://localhost/v1/admin/events/stream?types=dispatch.requested,session.telemetry',
        {
          headers: { Authorization: 'Bearer system' },
          signal: filteredController.signal,
        },
      ),
    );
    expect(filteredStreamRes.status).toBe(200);

    // Trigger activity in another tenant (must never leak to tnt_ops streams)
    const otherReq = await server.app.request(`/v1/checkout/sessions/${otherSess}/events`, {
      method: 'POST',
      headers: { Authorization: 'Bearer other_rider', 'Content-Type': 'application/json' },
      body: JSON.stringify({
        event: 'REQUEST_RIDE',
        payload: { paymentMethodId: 'pm_other' },
      }),
    });
    expect(otherReq.status).toBe(200);

    // Session 1: REQUEST_RIDE -> emits payment.updated + dispatch.requested + session.transitioned (3 events)
    const req1 = await server.app.request(`/v1/checkout/sessions/${sess1}/events`, {
      method: 'POST',
      headers: { Authorization: 'Bearer rider1', 'Content-Type': 'application/json' },
      body: JSON.stringify({
        event: 'REQUEST_RIDE',
        payload: { paymentMethodId: 'pm_1' },
      }),
    });
    expect(req1.status).toBe(200);

    // Session 2: REQUEST_RIDE -> emits payment.updated + dispatch.requested + session.transitioned (3 events)
    const req2 = await server.app.request(`/v1/checkout/sessions/${sess2}/events`, {
      method: 'POST',
      headers: { Authorization: 'Bearer rider2', 'Content-Type': 'application/json' },
      body: JSON.stringify({
        event: 'REQUEST_RIDE',
        payload: { paymentMethodId: 'pm_2' },
      }),
    });
    expect(req2.status).toBe(200);

    // Session 1: ACCEPT_RIDE + telemetry -> emits session.transitioned + session.telemetry (2 events)
    const accept1 = await server.app.request(`/v1/checkout/sessions/${sess1}/events`, {
      method: 'POST',
      headers: { Authorization: 'Bearer driver1', 'Content-Type': 'application/json' },
      body: JSON.stringify({ event: 'ACCEPT_RIDE', payload: {} }),
    });
    expect(accept1.status).toBe(200);

    const tel1 = await server.app.request(`/v1/checkout/sessions/${sess1}/telemetry`, {
      method: 'POST',
      headers: { Authorization: 'Bearer driver1', 'Content-Type': 'application/json' },
      body: JSON.stringify({
        coordinates: { lat: 37.7749, lng: -122.4194 },
        speedKmh: 38,
      }),
    });
    expect(tel1.status).toBe(202);

    const allFrames = await readFrames(allStreamRes, 9, allController);
    expect(allFrames).toHaveLength(9);
    expect(allFrames[0]?.event).toBe('tenant.snapshot');
    const allLiveFrames = allFrames.slice(1);
    expect(allLiveFrames.every((f) => f.data.tenantId === 'tnt_ops')).toBe(true);
    expect(new Set(allLiveFrames.map((f) => f.data.sessionId))).toEqual(new Set([sess1, sess2]));
    expect(allLiveFrames.map((f) => `${f.data.sessionId}:${f.event}`)).toEqual([
      `${sess1}:payment.updated`,
      `${sess1}:dispatch.requested`,
      `${sess1}:session.transitioned`,
      `${sess2}:payment.updated`,
      `${sess2}:dispatch.requested`,
      `${sess2}:session.transitioned`,
      `${sess1}:session.transitioned`,
      `${sess1}:session.telemetry`,
    ]);

    const filteredFrames = await readFrames(filteredStreamRes, 4, filteredController);
    expect(filteredFrames[0]?.event).toBe('tenant.snapshot');
    expect(filteredFrames.slice(1).map((f) => `${f.data.sessionId}:${f.event}`)).toEqual([
      `${sess1}:dispatch.requested`,
      `${sess2}:dispatch.requested`,
      `${sess1}:session.telemetry`,
    ]);
  });

  it('rejects customer and operator roles on GET /v1/admin/events/stream with 403', async () => {
    const { server } = await createStreamFixture();

    const customerRes = await server.app.request('/v1/admin/events/stream', {
      headers: { Authorization: 'Bearer rider1' },
    });
    expect(customerRes.status).toBe(403);
    expect(((await customerRes.json()) as { error: { code: string } }).error.code).toBe(
      'ADMIN_REQUIRED',
    );

    const operatorRes = await server.app.request('/v1/admin/events/stream', {
      headers: { Authorization: 'Bearer driver1' },
    });
    expect(operatorRes.status).toBe(403);
    expect(((await operatorRes.json()) as { error: { code: string } }).error.code).toBe(
      'ADMIN_REQUIRED',
    );

    const unauthRes = await server.app.request('/v1/admin/events/stream');
    expect(unauthRes.status).toBe(401);
  });

  it('emits : keep-alive SSE comment frames on sseKeepAliveMs interval and cleans up on abort', async () => {
    const clearIntervalSpy = vi.spyOn(globalThis, 'clearInterval');
    try {
      const { server, createSessionFor } = await createStreamFixture({
        sseKeepAliveMs: 25,
      });
      const sessionId = await createSessionFor('Bearer rider1');

      const adminController = new AbortController();
      const adminRes = await server.fetch(
        new Request('http://localhost/v1/admin/events/stream', {
          headers: { Authorization: 'Bearer admin' },
          signal: adminController.signal,
        }),
      );
      expect(adminRes.status).toBe(200);

      const sessionController = new AbortController();
      const sessionRes = await server.fetch(
        new Request(`http://localhost/v1/checkout/sessions/${sessionId}/stream`, {
          headers: { Authorization: 'Bearer rider1' },
          signal: sessionController.signal,
        }),
      );
      expect(sessionRes.status).toBe(200);

      const collectRawUntilAbort = async (response: Response) => {
        const reader = response.body?.getReader();
        expect(reader).toBeDefined();
        const decoder = new TextDecoder();
        let raw = '';
        while (true) {
          const chunk = await reader?.read();
          if (!chunk || chunk.done) {
            break;
          }
          raw += decoder.decode(chunk.value, { stream: true });
        }
        return raw;
      };

      const adminReadPromise = collectRawUntilAbort(adminRes);
      const sessionReadPromise = collectRawUntilAbort(sessionRes);

      await new Promise((resolve) => setTimeout(resolve, 85));
      const clearsBeforeAbort = clearIntervalSpy.mock.calls.length;

      adminController.abort();
      sessionController.abort();

      const [adminRaw, sessionRaw] = await Promise.all([adminReadPromise, sessionReadPromise]);

      expect(adminRaw).toContain(': connected\n\n');
      expect(adminRaw).toContain(': keep-alive\n\n');
      expect(adminRaw.split(': keep-alive\n\n').length - 1).toBeGreaterThanOrEqual(2);

      expect(sessionRaw).toContain('event: session.snapshot\n');
      expect(sessionRaw).toContain(': keep-alive\n\n');
      expect(sessionRaw.split(': keep-alive\n\n').length - 1).toBeGreaterThanOrEqual(2);

      expect(clearIntervalSpy.mock.calls.length - clearsBeforeAbort).toBeGreaterThanOrEqual(2);

      // Verify ReadableStream.cancel() also clears the keep-alive interval
      const cancelRes = await server.fetch(
        new Request('http://localhost/v1/admin/events/stream', {
          headers: { Authorization: 'Bearer admin' },
        }),
      );
      const cancelReader = cancelRes.body?.getReader();
      expect(cancelReader).toBeDefined();
      const clearsBeforeCancel = clearIntervalSpy.mock.calls.length;
      await cancelReader?.cancel();
      expect(clearIntervalSpy.mock.calls.length - clearsBeforeCancel).toBeGreaterThanOrEqual(1);

      // Verify sseKeepAliveMs: 0 disables keep-alive heartbeats
      const { server: disabledServer } = await createStreamFixture({
        sseKeepAliveMs: 0,
      });
      const disabledController = new AbortController();
      const disabledRes = await disabledServer.fetch(
        new Request('http://localhost/v1/admin/events/stream', {
          headers: { Authorization: 'Bearer admin' },
          signal: disabledController.signal,
        }),
      );
      const disabledReadPromise = collectRawUntilAbort(disabledRes);
      await new Promise((resolve) => setTimeout(resolve, 55));
      disabledController.abort();
      const disabledRaw = await disabledReadPromise;
      expect(disabledRaw).toContain(': connected\n\n');
      expect(disabledRaw).toContain('event: tenant.snapshot\n');
      expect(disabledRaw).not.toContain(': keep-alive\n\n');
    } finally {
      clearIntervalSpy.mockRestore();
    }
  });
});

describe('streams end with the sign-in (rideshare-test-5 #153)', () => {
  const NOW_MS = Date.parse('2026-12-24T15:00:00Z');
  const tenantId = 'tnt_ops';

  function expiringAuth(
    expiresInMs: Record<string, number | undefined>,
  ): KinetikServerConfig['auth'] {
    const users: Record<string, KinetikAuthContext> = {
      'Bearer admin': { userId: 'u_admin', role: 'admin', tenantId },
      'Bearer rider1': { userId: 'u_rider_1', role: 'customer', tenantId },
      'Bearer driver1': { userId: 'u_driver_1', role: 'operator', tenantId },
    };
    return {
      verifyRequest: (req) => {
        const bearer = req.headers.get('Authorization') ?? '';
        const user = users[bearer];
        if (!user) {
          return null;
        }
        const ttl = expiresInMs[bearer];
        return ttl === undefined
          ? user
          : { ...user, expiresAt: new Date(NOW_MS + ttl).toISOString() };
      },
    };
  }

  async function open(
    server: Awaited<ReturnType<typeof createStreamFixture>>['server'],
    path: string,
    bearer: string,
  ) {
    const controller = new AbortController();
    const res = await server.fetch(
      new Request(`http://localhost${path}`, {
        headers: { Authorization: bearer },
        signal: controller.signal,
      }),
    );
    expect(res.status).toBe(200);
    const reader = res.body?.getReader();
    const decoder = new TextDecoder();
    let raw = '';
    let ended = false;
    const done = (async () => {
      while (true) {
        const chunk = await reader?.read();
        if (!chunk || chunk.done) {
          break;
        }
        raw += decoder.decode(chunk.value, { stream: true });
      }
      ended = true;
    })().catch(() => {});
    return {
      raw: () => raw,
      ended: () => ended,
      abort: () => controller.abort(),
      /** Resolves true when the server ended the stream by itself within the time limit. */
      async closedByServer(timeoutMs = 1000) {
        await Promise.race([done, new Promise((resolve) => setTimeout(resolve, timeoutMs))]);
        const byServer = ended;
        controller.abort();
        await done;
        return byServer;
      },
    };
  }

  function lastBlock(raw: string): string {
    return raw.trim().split('\n\n').at(-1) ?? '';
  }

  it('sends stream.auth_expired and closes the admin, operator and ride streams at expiresAt', async () => {
    const { server, createSessionFor } = await createStreamFixture({
      sseKeepAliveMs: 0,
      auth: expiringAuth({ 'Bearer admin': 60, 'Bearer rider1': 60, 'Bearer driver1': 60 }),
    });
    const sessionId = await createSessionFor('Bearer rider1');

    const streams = {
      admin: await open(server, '/v1/admin/events/stream', 'Bearer admin'),
      operator: await open(server, '/v1/operator/events/stream', 'Bearer driver1'),
      ride: await open(server, `/v1/checkout/sessions/${sessionId}/stream`, 'Bearer rider1'),
    };
    await new Promise((resolve) => setTimeout(resolve, 20));
    for (const [name, stream] of Object.entries(streams)) {
      expect(stream.ended(), `${name} must still be open before expiry`).toBe(false);
    }

    for (const [name, stream] of Object.entries(streams)) {
      expect(await stream.closedByServer(), `${name} must be closed by the server`).toBe(true);
      const block = lastBlock(stream.raw());
      expect(block, name).toContain('event: stream.auth_expired\n');
      // No SSE id line: the client keeps its last real event id for Last-Event-ID replay.
      expect(block.startsWith('event: '), name).toBe(true);
      const data = JSON.parse(block.split('\ndata: ')[1] ?? '{}') as KinetikStreamEvent;
      expect(data.type).toBe('stream.auth_expired');
      expect(data.tenantId).toBe(tenantId);
      expect(data.sessionId).toBe(name === 'ride' ? sessionId : '*');
      expect(data.data).toEqual({
        reason: 'expired',
        expiresAt: new Date(NOW_MS + 60).toISOString(),
      });
    }
    expect(streams.admin.raw()).toContain('event: tenant.snapshot\n');
    expect(streams.ride.raw()).toContain('event: session.snapshot\n');
  });

  it('delivers nothing after the expiry and never publishes the frame on the event bus', async () => {
    const { server, eventBus, createSessionFor } = await createStreamFixture({
      sseKeepAliveMs: 0,
      auth: expiringAuth({ 'Bearer admin': 40 }),
    });
    const published: string[] = [];
    eventBus.subscribeTenant(tenantId, (event) => published.push(event.type));
    const admin = await open(server, '/v1/admin/events/stream', 'Bearer admin');
    expect(await admin.closedByServer()).toBe(true);

    await createSessionFor('Bearer rider1');
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(admin.raw()).not.toContain('event: session.created');
    expect(published).toEqual(['session.created']);
  });

  it('keeps streams without expiresAt open and clears the expiry timer on disconnect', async () => {
    const { server } = await createStreamFixture({
      sseKeepAliveMs: 0,
      auth: expiringAuth({ 'Bearer driver1': 60_000 }),
    });
    const forever = await open(server, '/v1/admin/events/stream', 'Bearer admin');

    const setTimeoutSpy = vi.spyOn(globalThis, 'setTimeout');
    const clearTimeoutSpy = vi.spyOn(globalThis, 'clearTimeout');
    try {
      const expiring = await open(server, '/v1/operator/events/stream', 'Bearer driver1');
      const expiryCall = setTimeoutSpy.mock.results.find(
        (_, index) => setTimeoutSpy.mock.calls[index]?.[1] === 60_000,
      );
      expect(expiryCall).toBeDefined();
      expiring.abort();
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(clearTimeoutSpy.mock.calls.some(([handle]) => handle === expiryCall?.value)).toBe(
        true,
      );
    } finally {
      setTimeoutSpy.mockRestore();
      clearTimeoutSpy.mockRestore();
    }

    await new Promise((resolve) => setTimeout(resolve, 60));
    expect(forever.ended()).toBe(false);
    expect(await forever.closedByServer(20)).toBe(false);
    expect(forever.raw()).not.toContain('stream.auth_expired');
  });

  it('closes with reason "revoked" when revalidateStreamAuth returns false or throws', async () => {
    for (const failure of ['false', 'throw'] as const) {
      const calls: string[] = [];
      let valid = true;
      const { server, createSessionFor } = await createStreamFixture({
        sseKeepAliveMs: 0,
        streamAuthRecheckSeconds: 0.02,
        revalidateStreamAuth: (auth) => {
          calls.push(auth.userId);
          if (valid) {
            return true;
          }
          if (failure === 'throw') {
            throw new Error('identity provider down');
          }
          return false;
        },
      });
      const sessionId = await createSessionFor('Bearer rider1');
      const admin = await open(server, '/v1/admin/events/stream', 'Bearer admin');
      const ride = await open(server, `/v1/checkout/sessions/${sessionId}/stream`, 'Bearer rider1');

      await new Promise((resolve) => setTimeout(resolve, 70));
      expect(calls).toContain('u_admin');
      expect(calls).toContain('u_rider_1');
      expect(admin.ended()).toBe(false);
      expect(ride.ended()).toBe(false);

      valid = false;
      for (const stream of [admin, ride]) {
        expect(await stream.closedByServer(), failure).toBe(true);
        const block = lastBlock(stream.raw());
        expect(block).toContain('event: stream.auth_expired\n');
        expect(block).toContain('"data":{"reason":"revoked"}');
      }
      const callsAfterClose = calls.length;
      await new Promise((resolve) => setTimeout(resolve, 60));
      expect(calls.length).toBe(callsAfterClose);
    }
  });

  it('runs no recheck timer unless both revalidateStreamAuth and streamAuthRecheckSeconds are set', async () => {
    const revalidateStreamAuth = vi.fn(() => false);
    const { server } = await createStreamFixture({ sseKeepAliveMs: 0, revalidateStreamAuth });
    const admin = await open(server, '/v1/admin/events/stream', 'Bearer admin');
    await new Promise((resolve) => setTimeout(resolve, 60));
    expect(revalidateStreamAuth).not.toHaveBeenCalled();
    expect(await admin.closedByServer(20)).toBe(false);

    for (const value of [0, -5, Number.NaN]) {
      await expect(
        createStreamFixture({ revalidateStreamAuth, streamAuthRecheckSeconds: value }),
      ).rejects.toMatchObject({ code: 'INVALID_CONFIG' });
    }
  });
});
