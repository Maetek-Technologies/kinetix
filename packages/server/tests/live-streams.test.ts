import {
  MemoryEventBusAdapter,
  MemoryPaymentAdapter,
  MemoryStorageAdapter,
} from '@maetek/kinetik-adapter-memory';
import {
  type EventBusAdapter,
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

async function openStreamReader(response: Response) {
  const reader = response.body?.getReader();
  expect(reader).toBeDefined();
  const decoder = new TextDecoder();
  let buffer = '';

  return {
    async readUntil(count: number, timeoutMs = 1500): Promise<ParsedFrame[]> {
      const deadline = Date.now() + timeoutMs;
      while (parseSseFrames(buffer).length < count) {
        const remaining = deadline - Date.now();
        if (remaining <= 0) {
          throw new Error(
            `Timed out waiting for ${count} SSE frames; received ${parseSseFrames(buffer).length}: ${buffer}`,
          );
        }
        const chunk = await Promise.race([
          reader?.read(),
          new Promise<never>((_, reject) =>
            setTimeout(() => reject(new Error('SSE read timeout')), remaining),
          ),
        ]);
        if (!chunk || chunk.done) {
          break;
        }
        buffer += decoder.decode(chunk.value, { stream: true });
      }
      return parseSseFrames(buffer);
    },
    getFrames(): ParsedFrame[] {
      return parseSseFrames(buffer);
    },
    async waitForClose(timeoutMs = 1500): Promise<ParsedFrame[]> {
      const deadline = Date.now() + timeoutMs;
      while (true) {
        const remaining = deadline - Date.now();
        if (remaining <= 0) {
          throw new Error(`Timed out waiting for SSE stream to close; received: ${buffer}`);
        }
        const chunk = await Promise.race([
          reader?.read(),
          new Promise<never>((_, reject) =>
            setTimeout(() => reject(new Error('SSE close timeout')), remaining),
          ),
        ]);
        if (!chunk || chunk.done) {
          break;
        }
        buffer += decoder.decode(chunk.value, { stream: true });
      }
      return parseSseFrames(buffer);
    },
    async close() {
      await reader?.cancel().catch(() => {});
    },
  };
}

async function createLiveStreamFixture(
  overrides: Partial<KinetikServerConfig> = {},
  busOverride?: EventBusAdapter,
) {
  const storage = new MemoryStorageAdapter();
  const payments = new MemoryPaymentAdapter();
  const eventBus = busOverride ?? new MemoryEventBusAdapter();
  const tenantId = 'tnt_live';

  await storage.saveRuleSet(
    tenantId,
    validateRuleSet({
      id: 'rs_ride',
      tenantId,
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
          actions: [{ type: 'add_fixed', code: 'BASE', label: 'Base', amountMinor: 2000 }],
        },
      ],
    }),
  );

  await storage.saveProduct(
    tenantId,
    validateProduct({
      id: 'prod_ride',
      tenantId,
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
    tenantId,
    validateWorkflow({
      id: 'wf_ride',
      tenantId,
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
              target: 'OfferOpen',
              allowedActors: ['customer'],
              effects: [
                { type: 'CREATE_PAYMENT_HOLD' },
                { type: 'EMIT_DISPATCH_EVENT', params: { pool: 'metro' } },
              ],
            },
          ],
        },
        OfferOpen: {
          id: 'OfferOpen',
          label: 'Offer Open',
          uiStepSchema: { stepType: 'awaiting_assignment' },
          transitions: [
            {
              event: 'CLAIM',
              target: 'Assigned',
              allowedActors: ['operator', 'system', 'admin'],
              effects: [{ type: 'ASSIGN_OPERATOR' }],
            },
            {
              event: 'RECLAIM',
              target: 'OfferOpen',
              allowedActors: ['operator', 'system', 'admin'],
              effects: [{ type: 'ASSIGN_OPERATOR' }],
            },
            {
              event: 'CANCEL',
              target: 'Cancelled',
              allowedActors: ['customer', 'system', 'admin'],
              effects: [{ type: 'RELEASE_PAYMENT_HOLD' }],
            },
          ],
        },
        Assigned: {
          id: 'Assigned',
          label: 'Assigned',
          uiStepSchema: { stepType: 'live_fulfillment' },
          transitions: [
            {
              event: 'COMPLETE',
              target: 'Done',
              allowedActors: ['operator', 'system', 'admin'],
            },
          ],
        },
        Done: {
          id: 'Done',
          label: 'Done',
          terminal: true,
          uiStepSchema: { stepType: 'receipt' },
        },
        Cancelled: {
          id: 'Cancelled',
          label: 'Cancelled',
          terminal: true,
          uiStepSchema: { stepType: 'cancelled' },
        },
      },
    }),
  );

  const tokens: Record<string, KinetikAuthContext> = {
    'Bearer admin': { userId: 'u_admin', role: 'admin', tenantId },
    'Bearer system': { userId: 'u_system', role: 'system', tenantId },
    'Bearer rider1': { userId: 'u_rider_1', role: 'customer', tenantId },
    'Bearer rider2': { userId: 'u_rider_2', role: 'customer', tenantId },
    'Bearer driverA': { userId: 'drv_A', role: 'operator', tenantId },
    'Bearer driverB': { userId: 'drv_B', role: 'operator', tenantId },
  };

  let seq = 0;
  const server = createKinetikServer({
    storage,
    payments,
    eventBus,
    sseKeepAliveMs: 0,
    now: () => '2026-12-25T15:00:00Z',
    generateId: (prefix) => `${prefix}_${++seq}`,
    auth: {
      verifyRequest: (req) => tokens[req.headers.get('Authorization') ?? ''] ?? null,
    },
    ...overrides,
  });

  async function reqJson<T>(
    bearer: string,
    method: string,
    path: string,
    body?: unknown,
  ): Promise<{ status: number; body: T }> {
    const res = await server.app.request(path, {
      method,
      headers: {
        Authorization: bearer,
        ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
      },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    return { status: res.status, body: (await res.json()) as T };
  }

  async function createSessionFor(bearer: string): Promise<string> {
    const qRes = await reqJson<{ data: { quote: { id: string } } }>(bearer, 'POST', '/v1/quotes', {
      productSlug: 'ride',
    });
    expect(qRes.status).toBe(201);
    const sRes = await reqJson<{ data: { session: { id: string } } }>(
      bearer,
      'POST',
      '/v1/checkout/sessions',
      { quoteId: qRes.body.data.quote.id },
    );
    expect(sRes.status).toBe(201);
    return sRes.body.data.session.id;
  }

  return { server, storage, payments, eventBus, tenantId, reqJson, createSessionFor };
}

describe('operator live feed, Last-Event-ID replay, and compact snapshots', () => {
  it('rejects customer with 403 and unauthenticated callers with 401 on GET /v1/operator/events/stream', async () => {
    const { server } = await createLiveStreamFixture();

    const customerRes = await server.app.request('/v1/operator/events/stream', {
      headers: { Authorization: 'Bearer rider1' },
    });
    expect(customerRes.status).toBe(403);

    const unauthRes = await server.app.request('/v1/operator/events/stream');
    expect(unauthRes.status).toBe(401);
  });

  it('isolates operator streams, emits redacted session.unavailable on rival claim/cancel, and strips clientSecret', async () => {
    const { server, eventBus, storage, tenantId, reqJson, createSessionFor } =
      await createLiveStreamFixture();

    // Non-claimable session in Quote state must never appear to operators
    const quoteOnlySess = await createSessionFor('Bearer rider1');
    const claimSess = await createSessionFor('Bearer rider1');
    const cancelSess = await createSessionFor('Bearer rider2');
    const reclaimSess = await createSessionFor('Bearer rider2');

    // Inject clientSecret and verbose fields onto sessions to verify defensive stripping
    const storedClaim = await storage.getSessionById(tenantId, claimSess);
    expect(storedClaim).not.toBeNull();
    if (storedClaim) {
      await storage.saveSession(tenantId, {
        ...storedClaim,
        context: {
          ...storedClaim.context,
          clientSecret: 'pi_secret_must_never_leak',
        },
      });
    }

    const ctrlA = new AbortController();
    const ctrlB = new AbortController();
    const resA = await server.fetch(
      new Request('http://localhost/v1/operator/events/stream', {
        headers: { Authorization: 'Bearer driverA' },
        signal: ctrlA.signal,
      }),
    );
    const resB = await server.fetch(
      new Request('http://localhost/v1/operator/events/stream', {
        headers: { Authorization: 'Bearer driverB' },
        signal: ctrlB.signal,
      }),
    );
    expect(resA.status).toBe(200);
    expect(resB.status).toBe(200);

    const readerA = await openStreamReader(resA);
    const readerB = await openStreamReader(resB);

    const [snapA] = await readerA.readUntil(1);
    const [snapB] = await readerB.readUntil(1);
    expect(snapA?.event).toBe('tenant.snapshot');
    expect(snapB?.event).toBe('tenant.snapshot');
    // Quote-only sessions are not claimable and must not appear in operator snapshots
    expect(JSON.stringify(snapA?.data)).not.toContain(quoteOnlySess);
    expect(JSON.stringify(snapB?.data)).not.toContain(quoteOnlySess);
    expect(JSON.stringify(snapA?.data)).not.toContain('pi_secret_must_never_leak');

    // Move three sessions into OfferOpen (claimable)
    for (const [bearer, sessId] of [
      ['Bearer rider1', claimSess],
      ['Bearer rider2', cancelSess],
      ['Bearer rider2', reclaimSess],
    ] as const) {
      const r = await reqJson(bearer, 'POST', `/v1/checkout/sessions/${sessId}/events`, {
        event: 'REQUEST_RIDE',
        payload: { paymentMethodId: 'pm_1' },
      });
      expect(r.status).toBe(200);
    }

    // Publish an event carrying clientSecret directly onto the bus for a claimable session
    await eventBus.publish({
      id: 'evt_secret_test',
      type: 'payment.updated',
      tenantId,
      sessionId: claimSess,
      timestamp: '2026-12-25T15:00:01Z',
      data: {
        status: 'requires_action',
        clientSecret: 'sec_live_123',
        nested: { clientSecret: 'sec_nested_456', safe: true },
      },
    });

    // Driver A claims claimSess -> A sees session.transitioned, B sees ONLY redacted session.unavailable
    expect(
      (
        await reqJson('Bearer driverA', 'POST', `/v1/checkout/sessions/${claimSess}/events`, {
          event: 'CLAIM',
        })
      ).status,
    ).toBe(200);

    // Driver A publishes telemetry and completes claimSess -> B must receive NONE of these
    expect(
      (
        await reqJson('Bearer driverA', 'POST', `/v1/checkout/sessions/${claimSess}/telemetry`, {
          coordinates: { lat: 37.77, lng: -122.41 },
          speedKmh: 40,
        })
      ).status,
    ).toBe(202);
    expect(
      (
        await reqJson('Bearer driverA', 'POST', `/v1/checkout/sessions/${claimSess}/events`, {
          event: 'COMPLETE',
        })
      ).status,
    ).toBe(200);

    // Customer cancels cancelSess -> both A and B receive redacted session.unavailable
    expect(
      (
        await reqJson('Bearer rider2', 'POST', `/v1/checkout/sessions/${cancelSess}/events`, {
          event: 'CANCEL',
        })
      ).status,
    ).toBe(200);

    // Driver A self-loop RECLAIM (OfferOpen -> OfferOpen with ASSIGN_OPERATOR) -> B gets redacted session.unavailable
    expect(
      (
        await reqJson('Bearer driverA', 'POST', `/v1/checkout/sessions/${reclaimSess}/events`, {
          event: 'RECLAIM',
        })
      ).status,
    ).toBe(200);

    // Expected frames for A:
    // 1 snapshot + 3*(payment.updated+dispatch.requested+session.transitioned=9) + evt_secret_test(1)
    // + claim(1) + telemetry(1) + complete(1) + cancel unavailable(1) + reclaim(1) = 16
    const framesA = await readerA.readUntil(16);
    // Expected frames for B:
    // 1 snapshot + 9 + evt_secret_test(1) + claim unavailable(1) + cancel unavailable(1) + reclaim unavailable(1) = 14
    const framesB = await readerB.readUntil(14);

    // Allow a brief tick to verify B does not receive delayed telemetry or COMPLETE frames
    await new Promise((resolve) => setTimeout(resolve, 40));
    expect(readerB.getFrames()).toHaveLength(14);

    ctrlA.abort();
    ctrlB.abort();
    await Promise.all([readerA.close(), readerB.close()]);

    // Verify clientSecret is completely stripped
    expect(JSON.stringify(framesA)).not.toContain('sec_live_123');
    expect(JSON.stringify(framesA)).not.toContain('sec_nested_456');
    expect(JSON.stringify(framesB)).not.toContain('sec_live_123');
    expect(JSON.stringify(framesB)).not.toContain('sec_nested_456');
    const secretEvtA = framesA.find((f) => f.id === 'evt_secret_test');
    expect(secretEvtA?.data.data).toEqual({
      status: 'requires_action',
      nested: { safe: true },
    });

    // Driver A received full CLAIM, telemetry, and COMPLETE for its own assigned session
    expect(
      framesA.some(
        (f) =>
          f.event === 'session.transitioned' &&
          f.data.sessionId === claimSess &&
          f.data.data.toState === 'Assigned',
      ),
    ).toBe(true);
    expect(
      framesA.some((f) => f.event === 'session.telemetry' && f.data.sessionId === claimSess),
    ).toBe(true);
    expect(
      framesA.some(
        (f) =>
          f.event === 'session.transitioned' &&
          f.data.sessionId === claimSess &&
          f.data.data.toState === 'Done',
      ),
    ).toBe(true);

    // Driver B NEVER received telemetry or COMPLETE or Quote-only session events
    expect(framesB.some((f) => f.event === 'session.telemetry')).toBe(false);
    expect(framesB.some((f) => f.data.sessionId === quoteOnlySess)).toBe(false);
    expect(framesB.some((f) => f.data.data.toState === 'Done')).toBe(false);

    // Driver B's unavailable frames contain strictly { sessionId, fromState, toState } with zero PII
    const unavailableB = framesB.filter((f) => f.event === 'session.unavailable');
    expect(unavailableB).toHaveLength(3);
    for (const frame of unavailableB) {
      expect(Object.keys(frame.data.data).sort()).toEqual(['fromState', 'sessionId', 'toState']);
      expect(JSON.stringify(frame.data.data)).not.toContain('drv_A');
      expect(JSON.stringify(frame.data.data)).not.toContain('u_rider_1');
      expect(JSON.stringify(frame.data.data)).not.toContain('u_rider_2');
    }
    expect(unavailableB.map((f) => f.data.data)).toEqual([
      { sessionId: claimSess, fromState: 'OfferOpen', toState: 'Assigned' },
      { sessionId: cancelSess, fromState: 'OfferOpen', toState: 'Cancelled' },
      { sessionId: reclaimSess, fromState: 'OfferOpen', toState: 'OfferOpen' },
    ]);

    // Driver A also received redacted session.unavailable for customer-cancelled cancelSess
    const unavailableA = framesA.filter((f) => f.event === 'session.unavailable');
    expect(unavailableA).toHaveLength(1);
    expect(unavailableA[0]?.data.data).toEqual({
      sessionId: cancelSess,
      fromState: 'OfferOpen',
      toState: 'Cancelled',
    });

    // Replaying past claimSess's CLAIM on Driver B's operator stream also emits redacted session.unavailable
    const anchorBeforeClaim = framesB.find(
      (f) =>
        f.event === 'session.transitioned' &&
        f.data.sessionId === claimSess &&
        f.data.data.toState === 'OfferOpen',
    );
    expect(anchorBeforeClaim).toBeDefined();
    const replayCtrlB = new AbortController();
    const replayResB = await server.fetch(
      new Request('http://localhost/v1/operator/events/stream', {
        headers: {
          Authorization: 'Bearer driverB',
          'Last-Event-ID': anchorBeforeClaim?.id ?? '',
        },
        signal: replayCtrlB.signal,
      }),
    );
    const replayReaderB = await openStreamReader(replayResB);
    const replayFramesB = await replayReaderB.readUntil(3);
    replayCtrlB.abort();
    await replayReaderB.close();
    expect(replayFramesB.map((f) => f.event)).toEqual([
      'session.unavailable',
      'session.unavailable',
      'session.unavailable',
    ]);
    for (const frame of replayFramesB) {
      expect(Object.keys(frame.data.data).sort()).toEqual(['fromState', 'sessionId', 'toState']);
    }
  });

  it('replays missed events via Last-Event-ID without gaps or duplicates, including when ?types= skips the anchor event', async () => {
    const baseBus = new MemoryEventBusAdapter();
    let publishDuringReplay: (() => Promise<void>) | null = null;
    const racingBus: EventBusAdapter = {
      publish: (e) => baseBus.publish(e),
      subscribe: (t, s, h) => baseBus.subscribe(t, s, h),
      subscribeTenant: (t, h) => baseBus.subscribeTenant(t, h),
      async listTenantEventsAfter(tenantId, lastEventId, options) {
        if (publishDuringReplay) {
          const fn = publishDuringReplay;
          publishDuringReplay = null;
          await fn();
        }
        return baseBus.listTenantEventsAfter(tenantId, lastEventId, options);
      },
    };

    const { server, tenantId, reqJson, createSessionFor } = await createLiveStreamFixture(
      {},
      racingBus,
    );

    const sessId = await createSessionFor('Bearer rider1');
    await reqJson('Bearer rider1', 'POST', `/v1/checkout/sessions/${sessId}/events`, {
      event: 'REQUEST_RIDE',
      payload: { paymentMethodId: 'pm_1' },
    });

    const publishedBefore = baseBus.getPublishedEvents(tenantId);
    const anchorPaymentEvent = publishedBefore.find((e) => e.type === 'payment.updated');
    expect(anchorPaymentEvent).toBeDefined();
    const lastBeforeReconnect = publishedBefore[publishedBefore.length - 1];
    expect(lastBeforeReconnect).toBeDefined();

    // Inject a live event RIGHT during replay so both replay result AND live buffer see it (must deduplicate!)
    publishDuringReplay = async () => {
      await baseBus.publish({
        id: 'evt_overlap_1',
        type: 'dispatch.requested',
        tenantId,
        sessionId: sessId,
        timestamp: '2026-12-25T15:00:05Z',
        data: { pool: 'metro' },
      });
    };

    // ?types=dispatch.requested skips the anchor event (payment.updated) — must still resolve anchor and replay!
    const ctrl = new AbortController();
    const res = await server.fetch(
      new Request('http://localhost/v1/admin/events/stream?types=dispatch.requested', {
        headers: {
          Authorization: 'Bearer admin',
          'Last-Event-ID': anchorPaymentEvent?.id ?? '',
        },
        signal: ctrl.signal,
      }),
    );
    expect(res.status).toBe(200);
    const reader = await openStreamReader(res);
    const frames = await reader.readUntil(2);

    // Emit one more live event after draining
    await baseBus.publish({
      id: 'evt_after_drain',
      type: 'dispatch.requested',
      tenantId,
      sessionId: sessId,
      timestamp: '2026-12-25T15:00:06Z',
      data: { pool: 'airport' },
    });
    const allFrames = await reader.readUntil(3);
    ctrl.abort();
    await reader.close();

    expect(frames.every((f) => f.event === 'dispatch.requested')).toBe(true);
    expect(allFrames.map((f) => f.id)).toEqual([
      publishedBefore.find((e) => e.type === 'dispatch.requested')?.id,
      'evt_overlap_1',
      'evt_after_drain',
    ]);

    // Reconnecting at the latest event replays 0 events and does NOT emit tenant.snapshot
    const caughtUpCtrl = new AbortController();
    const caughtUpRes = await server.fetch(
      new Request('http://localhost/v1/admin/events/stream', {
        headers: {
          Authorization: 'Bearer admin',
          'Last-Event-ID': 'evt_after_drain',
        },
        signal: caughtUpCtrl.signal,
      }),
    );
    const caughtUpReader = await openStreamReader(caughtUpRes);
    await baseBus.publish({
      id: 'evt_live_only',
      type: 'session.telemetry',
      tenantId,
      sessionId: sessId,
      timestamp: '2026-12-25T15:00:07Z',
      data: { speedKmh: 10 },
    });
    const caughtUpFrames = await caughtUpReader.readUntil(1);
    caughtUpCtrl.abort();
    await caughtUpReader.close();
    expect(caughtUpFrames.map((f) => `${f.event}:${f.id}`)).toEqual([
      'session.telemetry:evt_live_only',
    ]);
  });

  it('emits compact tenant.snapshot on fresh connect and evicted/truncated Last-Event-ID without finalQuote.trace, history, or processedIdempotencyKeys', async () => {
    const bus = new MemoryEventBusAdapter({ maxRetainedEvents: 2 });
    const { server, storage, tenantId, reqJson, createSessionFor } = await createLiveStreamFixture(
      {},
      bus,
    );

    const sessId = await createSessionFor('Bearer rider1');
    await reqJson('Bearer rider1', 'POST', `/v1/checkout/sessions/${sessId}/events`, {
      event: 'REQUEST_RIDE',
      payload: { paymentMethodId: 'pm_1' },
    });

    const stored = await storage.getSessionById(tenantId, sessId);
    expect(stored).not.toBeNull();
    if (stored) {
      await storage.saveSession(tenantId, {
        ...stored,
        processedIdempotencyKeys: ['idem_secret_1', 'idem_secret_2'],
        context: {
          ...stored.context,
          clientSecret: 'pi_secret_snap',
          finalQuote: {
            totalMinor: 2500,
            currency: 'USD',
            trace: [{ ruleId: 'r_huge', deltaMinor: 500 }],
          },
        },
      });
    }

    // Fresh connect emits compact tenant.snapshot
    const freshCtrl = new AbortController();
    const freshRes = await server.fetch(
      new Request('http://localhost/v1/admin/events/stream', {
        headers: { Authorization: 'Bearer admin' },
        signal: freshCtrl.signal,
      }),
    );
    const freshReader = await openStreamReader(freshRes);
    const [freshSnap] = await freshReader.readUntil(1);
    freshCtrl.abort();
    await freshReader.close();

    expect(freshSnap?.event).toBe('tenant.snapshot');
    expect(freshSnap?.data.data.truncated).toBe(false);
    const freshSessions = freshSnap?.data.data.sessions as Array<Record<string, unknown>>;
    expect(freshSessions).toHaveLength(1);
    const compact = freshSessions[0];
    expect(compact?.id).toBe(sessId);
    expect(compact).not.toHaveProperty('history');
    expect(compact).not.toHaveProperty('processedIdempotencyKeys');
    expect(compact).not.toHaveProperty('pendingTransition');
    expect(compact?.historyCount).toBeGreaterThanOrEqual(1);
    const compactContext = compact?.context as Record<string, unknown>;
    expect(compactContext).not.toHaveProperty('clientSecret');
    expect(compactContext.finalQuote).toEqual({ totalMinor: 2500, currency: 'USD' });

    // Evict older events and reconnect with evicted Last-Event-ID -> truncated compact tenant.snapshot
    const firstEventId = bus.getPublishedEvents(tenantId)[0]?.id ?? 'evt_1';
    for (let i = 0; i < 4; i += 1) {
      await bus.publish({
        id: `evt_evict_${i}`,
        type: 'session.telemetry',
        tenantId,
        sessionId: sessId,
        timestamp: '2026-12-25T15:01:00Z',
        data: { i },
      });
    }

    const truncCtrl = new AbortController();
    const truncRes = await server.fetch(
      new Request('http://localhost/v1/operator/events/stream', {
        headers: {
          Authorization: 'Bearer driverA',
          'Last-Event-ID': firstEventId,
        },
        signal: truncCtrl.signal,
      }),
    );
    const truncReader = await openStreamReader(truncRes);
    const [truncSnap] = await truncReader.readUntil(1);
    truncCtrl.abort();
    await truncReader.close();

    expect(truncSnap?.event).toBe('tenant.snapshot');
    expect(truncSnap?.data.data.truncated).toBe(true);
    const truncSessions = truncSnap?.data.data.sessions as Array<Record<string, unknown>>;
    expect(truncSessions).toHaveLength(1);
    expect(truncSessions[0]).not.toHaveProperty('history');
    expect(truncSessions[0]).not.toHaveProperty('processedIdempotencyKeys');
    expect((truncSessions[0]?.context as Record<string, unknown>).finalQuote).toEqual({
      totalMinor: 2500,
      currency: 'USD',
    });

    // EventBus without listTenantEventsAfter falls back to truncated compact tenant.snapshot
    const pubSubOnlyBus: EventBusAdapter = {
      publish: (e) => bus.publish(e),
      subscribe: (t, s, h) => bus.subscribe(t, s, h),
      subscribeTenant: (t, h) => bus.subscribeTenant(t, h),
    };
    const fallbackFixture = await createLiveStreamFixture({}, pubSubOnlyBus);
    const fbCtrl = new AbortController();
    const fbRes = await fallbackFixture.server.fetch(
      new Request('http://localhost/v1/admin/events/stream', {
        headers: {
          Authorization: 'Bearer admin',
          'Last-Event-ID': 'evt_any',
        },
        signal: fbCtrl.signal,
      }),
    );
    const fbReader = await openStreamReader(fbRes);
    const [fbSnap] = await fbReader.readUntil(1);
    fbCtrl.abort();
    await fbReader.close();
    expect(fbSnap?.event).toBe('tenant.snapshot');
    expect(fbSnap?.data.data.truncated).toBe(true);
  });

  it('includes quoteSummary with metrics in tenant.snapshot and session.snapshot and batch-hydrates legacy sessions', async () => {
    const { server, storage, tenantId, reqJson } = await createLiveStreamFixture({
      allowClientPricingContext: true,
    });

    const makeQuotedSession = async (distanceMiles: number, pickupLabel: string) => {
      const qRes = await reqJson<{ data: { quote: { id: string } } }>(
        'Bearer rider1',
        'POST',
        '/v1/quotes',
        {
          productSlug: 'ride',
          inputs: { pickupLabel },
          metrics: { distanceMiles },
        },
      );
      expect(qRes.status).toBe(201);
      const quoteId = qRes.body.data.quote.id;
      const sRes = await reqJson<{ data: { session: { id: string } } }>(
        'Bearer rider1',
        'POST',
        '/v1/checkout/sessions',
        { quoteId },
      );
      expect(sRes.status).toBe(201);
      const sessionId = sRes.body.data.session.id;
      const reqRes = await reqJson(
        'Bearer rider1',
        'POST',
        `/v1/checkout/sessions/${sessionId}/events`,
        { event: 'REQUEST_RIDE', payload: { paymentMethodId: 'pm_1' } },
      );
      expect(reqRes.status).toBe(200);
      return { sessionId, quoteId };
    };

    const fresh = await makeQuotedSession(4.5, 'Airport');
    const legacy = await makeQuotedSession(7.2, 'Harbor');

    // Strip persisted quoteSummary from the legacy session to simulate pre-quoteSummary records.
    const storedLegacy = await storage.getSessionById(tenantId, legacy.sessionId);
    expect(storedLegacy).not.toBeNull();
    if (storedLegacy) {
      const { quoteSummary: _omitted, ...withoutQuoteSummary } = storedLegacy;
      await storage.saveSession(tenantId, withoutQuoteSummary);
    }

    const batchSpy = vi.spyOn(storage, 'getQuotesByIds');
    const singleSpy = vi.spyOn(storage, 'getQuoteById');

    // 1. Admin tenant.snapshot includes quoteSummary.metrics and batch-hydrates legacy session
    const adminCtrl = new AbortController();
    const adminRes = await server.fetch(
      new Request('http://localhost/v1/admin/events/stream', {
        headers: { Authorization: 'Bearer admin' },
        signal: adminCtrl.signal,
      }),
    );
    const adminReader = await openStreamReader(adminRes);
    const [adminSnap] = await adminReader.readUntil(1);
    adminCtrl.abort();
    await adminReader.close();

    expect(adminSnap?.event).toBe('tenant.snapshot');
    const adminSessions = adminSnap?.data.data.sessions as Array<Record<string, unknown>>;
    const adminById = new Map(adminSessions.map((s) => [s.id as string, s]));
    expect(adminById.get(fresh.sessionId)?.quoteSummary).toEqual({
      id: fresh.quoteId,
      productSlug: 'ride',
      inputs: { pickupLabel: 'Airport' },
      metrics: { distanceMiles: 4.5 },
      subtotalMinor: 2000,
      totalMinor: 2000,
      currency: 'USD',
    });
    expect(adminById.get(legacy.sessionId)?.quoteSummary).toEqual({
      id: legacy.quoteId,
      productSlug: 'ride',
      inputs: { pickupLabel: 'Harbor' },
      metrics: { distanceMiles: 7.2 },
      subtotalMinor: 2000,
      totalMinor: 2000,
      currency: 'USD',
    });
    expect(batchSpy).toHaveBeenCalledTimes(1);
    expect(batchSpy).toHaveBeenCalledWith(tenantId, [legacy.quoteId]);
    expect(singleSpy).not.toHaveBeenCalled();

    // 2. Operator tenant.snapshot also batch-hydrates legacy quoteSummary.metrics
    batchSpy.mockClear();
    const opCtrl = new AbortController();
    const opRes = await server.fetch(
      new Request('http://localhost/v1/operator/events/stream', {
        headers: { Authorization: 'Bearer driverA' },
        signal: opCtrl.signal,
      }),
    );
    const opReader = await openStreamReader(opRes);
    const [opSnap] = await opReader.readUntil(1);
    opCtrl.abort();
    await opReader.close();

    expect(opSnap?.event).toBe('tenant.snapshot');
    const opSessions = opSnap?.data.data.sessions as Array<Record<string, unknown>>;
    const opById = new Map(opSessions.map((s) => [s.id as string, s]));
    expect(opById.get(legacy.sessionId)?.quoteSummary).toEqual({
      id: legacy.quoteId,
      productSlug: 'ride',
      inputs: { pickupLabel: 'Harbor' },
      metrics: { distanceMiles: 7.2 },
      subtotalMinor: 2000,
      totalMinor: 2000,
      currency: 'USD',
    });
    expect(batchSpy).toHaveBeenCalledWith(tenantId, [legacy.quoteId]);

    // 3. Session stream snapshot hydrates legacy session.quoteSummary for both customer and operator
    for (const bearer of ['Bearer rider1', 'Bearer driverA']) {
      const sessCtrl = new AbortController();
      const sessRes = await server.fetch(
        new Request(`http://localhost/v1/checkout/sessions/${legacy.sessionId}/stream`, {
          headers: { Authorization: bearer },
          signal: sessCtrl.signal,
        }),
      );
      const sessReader = await openStreamReader(sessRes);
      const [sessSnap] = await sessReader.readUntil(1);
      sessCtrl.abort();
      await sessReader.close();

      expect(sessSnap?.event).toBe('session.snapshot');
      const snapSession = sessSnap?.data.data.session as Record<string, unknown>;
      expect(snapSession.quoteSummary).toEqual({
        id: legacy.quoteId,
        productSlug: 'ride',
        inputs: { pickupLabel: 'Harbor' },
        metrics: { distanceMiles: 7.2 },
        subtotalMinor: 2000,
        totalMinor: 2000,
        currency: 'USD',
      });
    }

    batchSpy.mockRestore();
    singleSpy.mockRestore();
  });

  it('serializes async operator auth checks and stops processing queued events after disconnect', async () => {
    let authCalls = 0;
    let releaseFirstAuth = (): void => {};
    const firstAuthGate = new Promise<void>((resolve) => {
      releaseFirstAuth = resolve;
    });
    let firstAuthStartedResolve = (): void => {};
    const firstAuthStarted = new Promise<void>((resolve) => {
      firstAuthStartedResolve = resolve;
    });

    const { server, eventBus, tenantId, reqJson, createSessionFor } = await createLiveStreamFixture(
      {
        authorizeSession: async ({ action }) => {
          if (action !== 'stream') {
            return true;
          }
          authCalls += 1;
          if (authCalls === 1) {
            firstAuthStartedResolve();
            await firstAuthGate;
          }
          return true;
        },
      },
    );

    const sessId = await createSessionFor('Bearer rider1');
    await reqJson('Bearer rider1', 'POST', `/v1/checkout/sessions/${sessId}/events`, {
      event: 'REQUEST_RIDE',
      payload: { paymentMethodId: 'pm_1' },
    });

    const ctrl = new AbortController();
    const res = await server.fetch(
      new Request('http://localhost/v1/operator/events/stream', {
        headers: { Authorization: 'Bearer driverA' },
        signal: ctrl.signal,
      }),
    );
    const reader = await openStreamReader(res);
    // Initial snapshot hits authorizeSession call #1 and pauses
    await firstAuthStarted;

    // Publish 3 live events while snapshot auth is blocked (queued in buffer)
    await eventBus.publish({
      id: 'evt_q_1',
      type: 'dispatch.requested',
      tenantId,
      sessionId: sessId,
      timestamp: '2026-12-25T15:02:00Z',
      data: { n: 1 },
    });
    await eventBus.publish({
      id: 'evt_q_2',
      type: 'dispatch.requested',
      tenantId,
      sessionId: sessId,
      timestamp: '2026-12-25T15:02:01Z',
      data: { n: 2 },
    });
    await eventBus.publish({
      id: 'evt_q_3',
      type: 'dispatch.requested',
      tenantId,
      sessionId: sessId,
      timestamp: '2026-12-25T15:02:02Z',
      data: { n: 3 },
    });

    // Disconnect BEFORE releasing the gate
    ctrl.abort();
    await reader.close();
    releaseFirstAuth();
    await new Promise((resolve) => setTimeout(resolve, 40));

    // None of the 3 queued events may trigger authorizeSession after disconnect
    expect(authCalls).toBe(1);
  });

  it('revokes open session SSE and emits redacted session.unavailable on reassignment without leaking rival events or telemetry', async () => {
    const baseStorage = new MemoryStorageAdapter();
    const baseBus = new MemoryEventBusAdapter();
    const tenantId = 'tnt_live';

    let armSseFetchDelay = false;
    let delayedSessionId: string | null = null;
    let releaseDelayedFetch = (): void => {};
    const delayedFetchGate = new Promise<void>((resolve) => {
      releaseDelayedFetch = resolve;
    });
    let delayedFetchStartedResolve = (): void => {};
    const delayedFetchStarted = new Promise<void>((resolve) => {
      delayedFetchStartedResolve = resolve;
    });

    const storage: typeof baseStorage = Object.create(baseStorage);
    storage.getSessionById = async (t, sessionId) => {
      if (delayedSessionId !== null && sessionId === delayedSessionId) {
        delayedFetchStartedResolve();
        await delayedFetchGate;
      }
      return baseStorage.getSessionById(t, sessionId);
    };

    const eventBus: EventBusAdapter = {
      publish: async (event) => {
        if (armSseFetchDelay && event.type === 'session.transitioned') {
          armSseFetchDelay = false;
          delayedSessionId = event.sessionId;
        }
        await baseBus.publish(event);
      },
      subscribe: (t, s, h) => baseBus.subscribe(t, s, h),
      subscribeTenant: (t, h) => baseBus.subscribeTenant(t, h),
      listTenantEventsAfter: (t, id, opts) => baseBus.listTenantEventsAfter(t, id, opts),
    };

    await storage.saveRuleSet(
      tenantId,
      validateRuleSet({
        id: 'rs_ride',
        tenantId,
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
            actions: [{ type: 'add_fixed', code: 'BASE', label: 'Base', amountMinor: 2000 }],
          },
        ],
      }),
    );
    await storage.saveProduct(
      tenantId,
      validateProduct({
        id: 'prod_ride',
        tenantId,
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
      tenantId,
      validateWorkflow({
        id: 'wf_ride',
        tenantId,
        name: 'Ride Workflow Reassign',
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
                target: 'OfferOpen',
                allowedActors: ['customer'],
                effects: [{ type: 'CREATE_PAYMENT_HOLD' }],
              },
            ],
          },
          OfferOpen: {
            id: 'OfferOpen',
            label: 'Offer Open',
            uiStepSchema: { stepType: 'awaiting_assignment' },
            transitions: [
              {
                event: 'CLAIM',
                target: 'Assigned',
                allowedActors: ['operator', 'admin', 'system'],
                effects: [{ type: 'ASSIGN_OPERATOR' }],
              },
              {
                event: 'RECLAIM',
                target: 'OfferOpen',
                allowedActors: ['operator', 'admin', 'system'],
                effects: [{ type: 'ASSIGN_OPERATOR', params: { allowReassign: true } }],
              },
            ],
          },
          Assigned: {
            id: 'Assigned',
            label: 'Assigned',
            uiStepSchema: { stepType: 'live_fulfillment' },
            transitions: [
              {
                event: 'REASSIGN',
                target: 'Assigned',
                allowedActors: ['admin', 'system'],
                effects: [{ type: 'ASSIGN_OPERATOR', params: { allowReassign: true } }],
              },
              {
                event: 'UNASSIGN_AND_REASSIGN',
                target: 'Assigned',
                allowedActors: ['admin', 'system'],
                effects: [{ type: 'UNASSIGN_OPERATOR' }, { type: 'ASSIGN_OPERATOR' }],
              },
              {
                event: 'COMPLETE',
                target: 'Done',
                allowedActors: ['operator', 'admin', 'system'],
              },
            ],
          },
          Done: {
            id: 'Done',
            label: 'Done',
            terminal: true,
            uiStepSchema: { stepType: 'receipt' },
          },
        },
      }),
    );

    const tokens: Record<string, KinetikAuthContext> = {
      'Bearer admin': { userId: 'u_admin', role: 'admin', tenantId },
      'Bearer rider1': { userId: 'u_rider_1', role: 'customer', tenantId },
      'Bearer driverA': { userId: 'drv_A', role: 'operator', tenantId },
      'Bearer driverB': { userId: 'drv_B', role: 'operator', tenantId },
      'Bearer driverC': { userId: 'drv_C', role: 'operator', tenantId },
    };
    let seq = 0;
    const appServer = createKinetikServer({
      storage,
      payments: new MemoryPaymentAdapter(),
      eventBus,
      sseKeepAliveMs: 0,
      now: () => '2026-12-25T16:00:00Z',
      generateId: (prefix) => `${prefix}_${++seq}`,
      auth: {
        verifyRequest: (req) => tokens[req.headers.get('Authorization') ?? ''] ?? null,
      },
    });
    const callJson = async <T>(bearer: string, method: string, path: string, body?: unknown) => {
      const res = await appServer.app.request(path, {
        method,
        headers: {
          Authorization: bearer,
          ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
        },
        body: body !== undefined ? JSON.stringify(body) : undefined,
      });
      return { status: res.status, body: (await res.json()) as T };
    };
    const makeSess = async () => {
      const qRes = await callJson<{ data: { quote: { id: string } } }>(
        'Bearer rider1',
        'POST',
        '/v1/quotes',
        { productSlug: 'ride' },
      );
      const sRes = await callJson<{ data: { session: { id: string } } }>(
        'Bearer rider1',
        'POST',
        '/v1/checkout/sessions',
        { quoteId: qRes.body.data.quote.id },
      );
      const sessId = sRes.body.data.session.id;
      expect(
        (
          await callJson('Bearer rider1', 'POST', `/v1/checkout/sessions/${sessId}/events`, {
            event: 'REQUEST_RIDE',
            payload: { paymentMethodId: 'pm_1' },
          })
        ).status,
      ).toBe(200);
      return sessId;
    };

    // Case 1: ASSIGN_OPERATOR (allowReassign) in Assigned, with rival telemetry racing behind transition
    const reassignSess = await makeSess();
    expect(
      (
        await callJson('Bearer driverA', 'POST', `/v1/checkout/sessions/${reassignSess}/events`, {
          event: 'CLAIM',
        })
      ).status,
    ).toBe(200);

    // Case 2: [UNASSIGN_OPERATOR, ASSIGN_OPERATOR] in Assigned
    const unassignReassignSess = await makeSess();
    expect(
      (
        await callJson(
          'Bearer driverA',
          'POST',
          `/v1/checkout/sessions/${unassignReassignSess}/events`,
          { event: 'CLAIM' },
        )
      ).status,
    ).toBe(200);

    // Case 3: Reassign an already-assigned session in a claimable state (OfferOpen via RECLAIM)
    const offerReassignSess = await makeSess();
    expect(
      (
        await callJson(
          'Bearer admin',
          'POST',
          `/v1/checkout/sessions/${offerReassignSess}/events`,
          { event: 'RECLAIM', payload: { operatorId: 'drv_A' } },
        )
      ).status,
    ).toBe(200);

    const opCtrlA = new AbortController();
    const opCtrlC = new AbortController();
    const opResA = await appServer.fetch(
      new Request('http://localhost/v1/operator/events/stream', {
        headers: { Authorization: 'Bearer driverA' },
        signal: opCtrlA.signal,
      }),
    );
    const opResC = await appServer.fetch(
      new Request('http://localhost/v1/operator/events/stream', {
        headers: { Authorization: 'Bearer driverC' },
        signal: opCtrlC.signal,
      }),
    );
    const opReaderA = await openStreamReader(opResA);
    const opReaderC = await openStreamReader(opResC);
    const [opSnapA] = await opReaderA.readUntil(1);
    const [opSnapC] = await opReaderC.readUntil(1);
    expect(opSnapA?.event).toBe('tenant.snapshot');
    expect(opSnapC?.event).toBe('tenant.snapshot');

    const sessResA1 = await appServer.fetch(
      new Request(`http://localhost/v1/checkout/sessions/${reassignSess}/stream`, {
        headers: { Authorization: 'Bearer driverA' },
      }),
    );
    const sessReaderA1 = await openStreamReader(sessResA1);
    const [sessSnapA1] = await sessReaderA1.readUntil(1);
    expect(sessSnapA1?.event).toBe('session.snapshot');

    const sessResA2 = await appServer.fetch(
      new Request(`http://localhost/v1/checkout/sessions/${unassignReassignSess}/stream`, {
        headers: { Authorization: 'Bearer driverA' },
      }),
    );
    const sessReaderA2 = await openStreamReader(sessResA2);
    const [sessSnapA2] = await sessReaderA2.readUntil(1);
    expect(sessSnapA2?.event).toBe('session.snapshot');

    const anchorEventId = baseBus.getPublishedEvents(tenantId).at(-1)?.id ?? '';
    expect(anchorEventId.length).toBeGreaterThan(0);

    // Arm delay so the SSE auth re-check for session.transitioned pauses while driverB telemetry queues right behind it
    armSseFetchDelay = true;
    const reassignPromise = callJson(
      'Bearer admin',
      'POST',
      `/v1/checkout/sessions/${reassignSess}/events`,
      { event: 'REASSIGN', payload: { operatorId: 'drv_B' } },
    );
    await delayedFetchStarted;
    // Queue driverB telemetry BEFORE releasing the revoking transition's auth check
    await baseBus.publish({
      id: 'evt_rival_tel_race',
      type: 'session.telemetry',
      tenantId,
      sessionId: reassignSess,
      timestamp: '2026-12-25T16:00:01Z',
      data: { actorId: 'drv_B', coordinates: { lat: 37.78, lng: -122.4 }, speedKmh: 55 },
    });
    delayedSessionId = null;
    releaseDelayedFetch();
    expect((await reassignPromise).status).toBe(200);
    expect(
      (
        await callJson('Bearer driverB', 'POST', `/v1/checkout/sessions/${reassignSess}/events`, {
          event: 'COMPLETE',
        })
      ).status,
    ).toBe(200);

    // Trigger [UNASSIGN_OPERATOR, ASSIGN_OPERATOR]
    expect(
      (
        await callJson(
          'Bearer admin',
          'POST',
          `/v1/checkout/sessions/${unassignReassignSess}/events`,
          { event: 'UNASSIGN_AND_REASSIGN', payload: { operatorId: 'drv_B' } },
        )
      ).status,
    ).toBe(200);
    expect(
      (
        await callJson(
          'Bearer driverB',
          'POST',
          `/v1/checkout/sessions/${unassignReassignSess}/telemetry`,
          { coordinates: { lat: 37.79, lng: -122.41 }, speedKmh: 33 },
        )
      ).status,
    ).toBe(202);

    // Reassign OfferOpen session from drv_A to drv_B -> drv_A gets unavailable, unrelated drv_C gets nothing
    expect(
      (
        await callJson(
          'Bearer admin',
          'POST',
          `/v1/checkout/sessions/${offerReassignSess}/events`,
          { event: 'RECLAIM', payload: { operatorId: 'drv_B' } },
        )
      ).status,
    ).toBe(200);

    const closedFramesA1 = await sessReaderA1.waitForClose();
    const closedFramesA2 = await sessReaderA2.waitForClose();
    const opFramesA = await opReaderA.readUntil(4);
    await new Promise((resolve) => setTimeout(resolve, 40));

    expect(opReaderA.getFrames()).toHaveLength(4);
    expect(opReaderC.getFrames()).toHaveLength(1);

    opCtrlA.abort();
    opCtrlC.abort();
    await Promise.all([opReaderA.close(), opReaderC.close()]);

    // Open session streams received ONLY initial snapshot + single redacted session.unavailable before closing
    expect(closedFramesA1.map((f) => f.event)).toEqual(['session.snapshot', 'session.unavailable']);
    expect(closedFramesA1[1]?.data.data).toEqual({
      sessionId: reassignSess,
      fromState: 'Assigned',
      toState: 'Assigned',
    });
    expect(JSON.stringify(closedFramesA1)).not.toContain('drv_B');
    expect(JSON.stringify(closedFramesA1)).not.toContain('evt_rival_tel_race');

    expect(closedFramesA2.map((f) => f.event)).toEqual(['session.snapshot', 'session.unavailable']);
    expect(closedFramesA2[1]?.data.data).toEqual({
      sessionId: unassignReassignSess,
      fromState: 'Assigned',
      toState: 'Assigned',
    });
    expect(JSON.stringify(closedFramesA2)).not.toContain('drv_B');

    // Operator feed for replaced driverA received redacted session.unavailable for all 3 reassignments
    const unavailA = opFramesA.filter((f) => f.event === 'session.unavailable');
    expect(unavailA).toHaveLength(3);
    expect(unavailA.map((f) => f.data.data)).toEqual([
      { sessionId: reassignSess, fromState: 'Assigned', toState: 'Assigned' },
      { sessionId: unassignReassignSess, fromState: 'Assigned', toState: 'Assigned' },
      { sessionId: offerReassignSess, fromState: 'OfferOpen', toState: 'OfferOpen' },
    ]);
    expect(JSON.stringify(opFramesA)).not.toContain('drv_B');

    // Last-Event-ID replay delivers redacted session.unavailable to replaced driverA
    const replayCtrlA = new AbortController();
    const replayResA = await appServer.fetch(
      new Request('http://localhost/v1/operator/events/stream', {
        headers: {
          Authorization: 'Bearer driverA',
          'Last-Event-ID': anchorEventId,
        },
        signal: replayCtrlA.signal,
      }),
    );
    const replayReaderA = await openStreamReader(replayResA);
    const replayFramesA = await replayReaderA.readUntil(3);
    replayCtrlA.abort();
    await replayReaderA.close();
    expect(replayFramesA.map((f) => f.event)).toEqual([
      'session.unavailable',
      'session.unavailable',
      'session.unavailable',
    ]);
    expect(replayFramesA.map((f) => f.data.data)).toEqual([
      { sessionId: reassignSess, fromState: 'Assigned', toState: 'Assigned' },
      { sessionId: unassignReassignSess, fromState: 'Assigned', toState: 'Assigned' },
      { sessionId: offerReassignSess, fromState: 'OfferOpen', toState: 'OfferOpen' },
    ]);
    expect(JSON.stringify(replayFramesA)).not.toContain('drv_B');
  });

  it('closes an unassigned operator session SSE stream on rival claim with zero rival telemetry leaked', async () => {
    const { server, reqJson, createSessionFor } = await createLiveStreamFixture();
    const sessId = await createSessionFor('Bearer rider1');
    expect(
      (
        await reqJson('Bearer rider1', 'POST', `/v1/checkout/sessions/${sessId}/events`, {
          event: 'REQUEST_RIDE',
          payload: { paymentMethodId: 'pm_1' },
        })
      ).status,
    ).toBe(200);

    const streamResB = await server.fetch(
      new Request(`http://localhost/v1/checkout/sessions/${sessId}/stream`, {
        headers: { Authorization: 'Bearer driverB' },
      }),
    );
    expect(streamResB.status).toBe(200);
    const readerB = await openStreamReader(streamResB);
    const [snapB] = await readerB.readUntil(1);
    expect(snapB?.event).toBe('session.snapshot');

    expect(
      (
        await reqJson('Bearer driverA', 'POST', `/v1/checkout/sessions/${sessId}/events`, {
          event: 'CLAIM',
        })
      ).status,
    ).toBe(200);
    expect(
      (
        await reqJson('Bearer driverA', 'POST', `/v1/checkout/sessions/${sessId}/telemetry`, {
          coordinates: { lat: 37.77, lng: -122.41 },
          speedKmh: 48,
        })
      ).status,
    ).toBe(202);

    const framesB = await readerB.waitForClose();
    expect(framesB.map((f) => f.event)).toEqual(['session.snapshot', 'session.unavailable']);
    expect(framesB[1]?.data.data).toEqual({
      sessionId: sessId,
      fromState: 'OfferOpen',
      toState: 'Assigned',
    });
    expect(JSON.stringify(framesB)).not.toContain('drv_A');
  });

  it('emits redacted session.unavailable when a non-transition effect event triggers session stream revocation', async () => {
    const { server, storage, tenantId, reqJson, createSessionFor } =
      await createLiveStreamFixture();

    await storage.saveWorkflow(
      tenantId,
      validateWorkflow({
        id: 'wf_ride',
        tenantId,
        name: 'Ride Workflow Notification Reassign',
        version: 2,
        initialState: 'Quote',
        states: {
          Quote: {
            id: 'Quote',
            label: 'Quote',
            uiStepSchema: { stepType: 'payment_authorization' },
            transitions: [
              {
                event: 'REQUEST_RIDE',
                target: 'OfferOpen',
                allowedActors: ['customer'],
                effects: [{ type: 'CREATE_PAYMENT_HOLD' }],
              },
            ],
          },
          OfferOpen: {
            id: 'OfferOpen',
            label: 'Offer Open',
            uiStepSchema: { stepType: 'awaiting_assignment' },
            transitions: [
              {
                event: 'CLAIM',
                target: 'Assigned',
                allowedActors: ['operator', 'system', 'admin'],
                effects: [{ type: 'ASSIGN_OPERATOR' }],
              },
            ],
          },
          Assigned: {
            id: 'Assigned',
            label: 'Assigned',
            uiStepSchema: { stepType: 'live_fulfillment' },
            transitions: [
              {
                event: 'REASSIGN',
                target: 'Reassigned',
                allowedActors: ['admin', 'system'],
                effects: [
                  { type: 'ASSIGN_OPERATOR' },
                  { type: 'SEND_NOTIFICATION', params: { channel: 'push' } },
                ],
              },
            ],
          },
          Reassigned: {
            id: 'Reassigned',
            label: 'Reassigned',
            terminal: true,
            uiStepSchema: { stepType: 'receipt' },
          },
        },
      }),
    );

    const sessId = await createSessionFor('Bearer rider1');
    expect(
      (
        await reqJson('Bearer rider1', 'POST', `/v1/checkout/sessions/${sessId}/events`, {
          event: 'REQUEST_RIDE',
          payload: { paymentMethodId: 'pm_1' },
        })
      ).status,
    ).toBe(200);
    expect(
      (
        await reqJson('Bearer driverB', 'POST', `/v1/checkout/sessions/${sessId}/events`, {
          event: 'CLAIM',
        })
      ).status,
    ).toBe(200);

    const resB = await server.fetch(
      new Request(`http://localhost/v1/checkout/sessions/${sessId}/stream`, {
        headers: { Authorization: 'Bearer driverB' },
      }),
    );
    expect(resB.status).toBe(200);
    const readerB = await openStreamReader(resB);
    expect((await readerB.readUntil(1))[0]?.event).toBe('session.snapshot');

    expect(
      (
        await reqJson('Bearer admin', 'POST', `/v1/checkout/sessions/${sessId}/events`, {
          event: 'REASSIGN',
          payload: { operatorId: 'drv_A' },
        })
      ).status,
    ).toBe(200);

    const framesB = await readerB.waitForClose();
    expect(framesB.map((f) => f.event)).toEqual(['session.snapshot', 'session.unavailable']);
    expect(framesB[1]?.data.data).toEqual({
      sessionId: sessId,
      fromState: 'Assigned',
      toState: 'Reassigned',
    });
    expect(JSON.stringify(framesB)).not.toContain('drv_A');
  });

  it('supports authorizeSession for session.unavailable allow/deny, dynamic revocation, and fail-closed errors', async () => {
    let mode: 'allow' | 'deny' | 'throw' = 'allow';
    const seenPreViews: Array<{
      currentState: string;
      status: string;
      operatorId: string | undefined;
      contextOperatorId: unknown;
    }> = [];

    const { server, storage, tenantId, reqJson, createSessionFor } = await createLiveStreamFixture({
      authorizeSession: ({ auth, session, action }) => {
        if (action === 'stream' && auth.userId === 'drv_B') {
          seenPreViews.push({
            currentState: session.currentState,
            status: session.status,
            operatorId: session.operatorId,
            contextOperatorId: session.context.operatorId,
          });
          if (mode === 'throw') {
            throw new Error('authz backend down');
          }
          return mode === 'allow';
        }
        return true;
      },
    });

    // Helper: create an open offer session and claim with driverA while driverB watches
    const runOpenOffer = async () => {
      const sessId = await createSessionFor('Bearer rider1');
      expect(
        (
          await reqJson('Bearer rider1', 'POST', `/v1/checkout/sessions/${sessId}/events`, {
            event: 'REQUEST_RIDE',
            payload: { paymentMethodId: 'pm_1' },
          })
        ).status,
      ).toBe(200);
      const resB = await server.fetch(
        new Request(`http://localhost/v1/checkout/sessions/${sessId}/stream`, {
          headers: { Authorization: 'Bearer driverB' },
        }),
      );
      expect(resB.status).toBe(200);
      const readerB = await openStreamReader(resB);
      expect((await readerB.readUntil(1))[0]?.event).toBe('session.snapshot');
      expect(
        (
          await reqJson('Bearer driverA', 'POST', `/v1/checkout/sessions/${sessId}/events`, {
            event: 'CLAIM',
          })
        ).status,
      ).toBe(200);
      return { sessId, frames: await readerB.waitForClose() };
    };

    // 1. authorizeSession returns true -> allows redacted session.unavailable with reconstructed pre-transition view
    mode = 'allow';
    const allowResult = await runOpenOffer();
    expect(allowResult.frames.map((f) => f.event)).toEqual([
      'session.snapshot',
      'session.unavailable',
    ]);
    expect(allowResult.frames[1]?.data.data).toEqual({
      sessionId: allowResult.sessId,
      fromState: 'OfferOpen',
      toState: 'Assigned',
    });
    expect(seenPreViews.at(-1)).toEqual({
      currentState: 'OfferOpen',
      status: 'active',
      operatorId: undefined,
      contextOperatorId: undefined,
    });

    // 2. authorizeSession denies pre-transition view (allow initial connect, deny on post-claim check) -> suppresses session.unavailable and closes
    const denySessId = await createSessionFor('Bearer rider1');
    expect(
      (
        await reqJson('Bearer rider1', 'POST', `/v1/checkout/sessions/${denySessId}/events`, {
          event: 'REQUEST_RIDE',
          payload: { paymentMethodId: 'pm_1' },
        })
      ).status,
    ).toBe(200);
    const denyResB = await server.fetch(
      new Request(`http://localhost/v1/checkout/sessions/${denySessId}/stream`, {
        headers: { Authorization: 'Bearer driverB' },
      }),
    );
    const denyReaderB = await openStreamReader(denyResB);
    expect((await denyReaderB.readUntil(1))[0]?.event).toBe('session.snapshot');
    mode = 'deny';
    expect(
      (
        await reqJson('Bearer driverA', 'POST', `/v1/checkout/sessions/${denySessId}/events`, {
          event: 'CLAIM',
        })
      ).status,
    ).toBe(200);
    const denyFramesB = await denyReaderB.waitForClose();
    expect(denyFramesB.map((f) => f.event)).toEqual(['session.snapshot']);

    // 3. Dynamic revocation on an already-open assigned session stream closes without leaking subsequent events
    mode = 'allow';
    const assignedSessId = await createSessionFor('Bearer rider1');
    expect(
      (
        await reqJson('Bearer rider1', 'POST', `/v1/checkout/sessions/${assignedSessId}/events`, {
          event: 'REQUEST_RIDE',
          payload: { paymentMethodId: 'pm_1' },
        })
      ).status,
    ).toBe(200);
    expect(
      (
        await reqJson('Bearer driverB', 'POST', `/v1/checkout/sessions/${assignedSessId}/events`, {
          event: 'CLAIM',
        })
      ).status,
    ).toBe(200);
    const liveResB = await server.fetch(
      new Request(`http://localhost/v1/checkout/sessions/${assignedSessId}/stream`, {
        headers: { Authorization: 'Bearer driverB' },
      }),
    );
    const liveReaderB = await openStreamReader(liveResB);
    expect((await liveReaderB.readUntil(1))[0]?.event).toBe('session.snapshot');

    mode = 'deny';
    // Inject an event for assignedSessId -> dynamic re-check fails and closes stream without emitting telemetry
    const stored = await storage.getSessionById(tenantId, assignedSessId);
    expect(stored).not.toBeNull();
    await reqJson('Bearer driverB', 'POST', `/v1/checkout/sessions/${assignedSessId}/telemetry`, {
      coordinates: { lat: 37.77, lng: -122.41 },
    });
    const revokedFrames = await liveReaderB.waitForClose();
    expect(revokedFrames.map((f) => f.event)).toEqual(['session.snapshot']);

    // 4. authorizeSession throwing fails closed (suppresses session.unavailable and closes stream)
    mode = 'allow';
    const throwSessId = await createSessionFor('Bearer rider1');
    expect(
      (
        await reqJson('Bearer rider1', 'POST', `/v1/checkout/sessions/${throwSessId}/events`, {
          event: 'REQUEST_RIDE',
          payload: { paymentMethodId: 'pm_1' },
        })
      ).status,
    ).toBe(200);
    const throwResB = await server.fetch(
      new Request(`http://localhost/v1/checkout/sessions/${throwSessId}/stream`, {
        headers: { Authorization: 'Bearer driverB' },
      }),
    );
    const throwReaderB = await openStreamReader(throwResB);
    expect((await throwReaderB.readUntil(1))[0]?.event).toBe('session.snapshot');
    mode = 'throw';
    expect(
      (
        await reqJson('Bearer driverA', 'POST', `/v1/checkout/sessions/${throwSessId}/events`, {
          event: 'CLAIM',
        })
      ).status,
    ).toBe(200);
    const throwFramesB = await throwReaderB.waitForClose();
    expect(throwFramesB.map((f) => f.event)).toEqual(['session.snapshot']);

    // 5. Reassignment pre-transition view restores previousOperatorId and rejects non-existent own property on open offers
    await storage.saveWorkflow(
      tenantId,
      validateWorkflow({
        id: 'wf_ride',
        tenantId,
        name: 'Ride Workflow v2',
        version: 2,
        initialState: 'Quote',
        states: {
          Quote: {
            id: 'Quote',
            label: 'Quote',
            uiStepSchema: { stepType: 'payment_authorization' },
            transitions: [
              {
                event: 'REQUEST_RIDE',
                target: 'OfferOpen',
                allowedActors: ['customer'],
                effects: [{ type: 'CREATE_PAYMENT_HOLD' }],
              },
            ],
          },
          OfferOpen: {
            id: 'OfferOpen',
            label: 'Offer Open',
            uiStepSchema: { stepType: 'awaiting_assignment' },
            transitions: [
              {
                event: 'CLAIM',
                target: 'Assigned',
                allowedActors: ['operator', 'admin', 'system'],
                effects: [{ type: 'ASSIGN_OPERATOR' }],
              },
            ],
          },
          Assigned: {
            id: 'Assigned',
            label: 'Assigned',
            uiStepSchema: { stepType: 'live_fulfillment' },
            transitions: [
              {
                event: 'REASSIGN',
                target: 'Cancelled',
                allowedActors: ['admin', 'system'],
                effects: [{ type: 'ASSIGN_OPERATOR', params: { allowReassign: true } }],
              },
            ],
          },
          Cancelled: {
            id: 'Cancelled',
            label: 'Cancelled',
            terminal: true,
            uiStepSchema: { stepType: 'cancelled' },
          },
        },
      }),
    );
    mode = 'allow';
    const reassignSessId = await createSessionFor('Bearer rider1');
    expect(
      (
        await reqJson('Bearer rider1', 'POST', `/v1/checkout/sessions/${reassignSessId}/events`, {
          event: 'REQUEST_RIDE',
          payload: { paymentMethodId: 'pm_1' },
        })
      ).status,
    ).toBe(200);
    expect(
      (
        await reqJson('Bearer driverB', 'POST', `/v1/checkout/sessions/${reassignSessId}/events`, {
          event: 'CLAIM',
        })
      ).status,
    ).toBe(200);
    const reassignResB = await server.fetch(
      new Request(`http://localhost/v1/checkout/sessions/${reassignSessId}/stream`, {
        headers: { Authorization: 'Bearer driverB' },
      }),
    );
    const reassignReaderB = await openStreamReader(reassignResB);
    expect((await reassignReaderB.readUntil(1))[0]?.event).toBe('session.snapshot');
    seenPreViews.length = 0;
    expect(
      (
        await reqJson('Bearer admin', 'POST', `/v1/checkout/sessions/${reassignSessId}/events`, {
          event: 'REASSIGN',
          payload: { operatorId: 'drv_A' },
        })
      ).status,
    ).toBe(200);
    const reassignFramesB = await reassignReaderB.waitForClose();
    expect(reassignFramesB.map((f) => f.event)).toEqual([
      'session.snapshot',
      'session.unavailable',
    ]);
    expect(reassignFramesB[1]?.data.data).toEqual({
      sessionId: reassignSessId,
      fromState: 'Assigned',
      toState: 'Cancelled',
    });
    expect(seenPreViews.at(-1)).toEqual({
      currentState: 'Assigned',
      status: 'active',
      operatorId: 'drv_B',
      contextOperatorId: 'drv_B',
    });
  });

  it('strips stale operator latestTelemetry from compact tenant.snapshot payloads', async () => {
    const { server, storage, tenantId, reqJson, createSessionFor } =
      await createLiveStreamFixture();

    const sessId = await createSessionFor('Bearer rider1');
    await reqJson('Bearer rider1', 'POST', `/v1/checkout/sessions/${sessId}/events`, {
      event: 'REQUEST_RIDE',
      payload: { paymentMethodId: 'pm_1' },
    });

    const stored = await storage.getSessionById(tenantId, sessId);
    if (!stored) {
      throw new Error('Expected session');
    }
    await storage.saveSession(tenantId, {
      ...stored,
      latestTelemetry: {
        timestamp: '2026-12-25T15:00:05Z',
        data: {
          coordinates: { lat: 37.77, lng: -122.42 },
          actorId: 'drv_A',
          actorRole: 'operator',
        },
      },
    });

    const ctrl = new AbortController();
    const res = await server.fetch(
      new Request('http://localhost/v1/operator/events/stream', {
        headers: { Authorization: 'Bearer driverB' },
        signal: ctrl.signal,
      }),
    );
    const reader = await openStreamReader(res);
    const [snap] = await reader.readUntil(1);
    ctrl.abort();
    await reader.close();

    expect(snap?.event).toBe('tenant.snapshot');
    const sessions = snap?.data.data.sessions as Array<{ id: string; latestTelemetry?: unknown }>;
    const match = sessions.find((s) => s.id === sessId);
    expect(match).toBeDefined();
    expect(match?.latestTelemetry).toBeUndefined();
    expect(JSON.stringify(match)).not.toContain('drv_A');
  });

  it('shares a single tenant subscription and lazy getSessionById across 20 operator streams and fast-path skips unrelated operator telemetry', async () => {
    const baseBus = new MemoryEventBusAdapter();
    let subscribeTenantCalls = 0;
    let unsubscribeTenantCalls = 0;
    let fanOutCaptureActive = false;
    const onPublishStart = { fn: null as (() => void) | null };

    const trackedBus: EventBusAdapter = {
      publish: async (event) => {
        if (fanOutCaptureActive && event.type === 'session.transitioned') {
          onPublishStart.fn?.();
        }
        await baseBus.publish(event);
      },
      subscribe: (t, s, h) => baseBus.subscribe(t, s, h),
      subscribeTenant: (t, h) => {
        subscribeTenantCalls += 1;
        const unsub = baseBus.subscribeTenant(t, h);
        return () => {
          unsubscribeTenantCalls += 1;
          unsub();
        };
      },
      listTenantEventsAfter: (t, id, opts) => baseBus.listTenantEventsAfter(t, id, opts),
    };

    const driverTokens: Record<string, KinetikAuthContext> = {
      'Bearer rider1': { userId: 'u_rider_1', role: 'customer', tenantId: 'tnt_live' },
    };
    for (let i = 1; i <= 20; i += 1) {
      driverTokens[`Bearer drv_${i}`] = {
        userId: `drv_${i}`,
        role: 'operator',
        tenantId: 'tnt_live',
      };
    }

    const { server, storage, reqJson, createSessionFor } = await createLiveStreamFixture(
      {
        auth: {
          verifyRequest: (req) => driverTokens[req.headers.get('Authorization') ?? ''] ?? null,
        },
      },
      trackedBus,
    );

    const openSessId = await createSessionFor('Bearer rider1');
    expect(
      (
        await reqJson('Bearer rider1', 'POST', `/v1/checkout/sessions/${openSessId}/events`, {
          event: 'REQUEST_RIDE',
          payload: { paymentMethodId: 'pm_1' },
        })
      ).status,
    ).toBe(200);

    const assignedSessId = await createSessionFor('Bearer rider1');
    expect(
      (
        await reqJson('Bearer rider1', 'POST', `/v1/checkout/sessions/${assignedSessId}/events`, {
          event: 'REQUEST_RIDE',
          payload: { paymentMethodId: 'pm_1' },
        })
      ).status,
    ).toBe(200);
    expect(
      (
        await reqJson('Bearer drv_1', 'POST', `/v1/checkout/sessions/${assignedSessId}/events`, {
          event: 'CLAIM',
        })
      ).status,
    ).toBe(200);

    const streams: Array<{
      driverId: string;
      ctrl: AbortController;
      reader: Awaited<ReturnType<typeof openStreamReader>>;
    }> = [];

    for (let i = 1; i <= 20; i += 1) {
      const driverId = `drv_${i}`;
      const ctrl = new AbortController();
      const res = await server.fetch(
        new Request('http://localhost/v1/operator/events/stream', {
          headers: { Authorization: `Bearer ${driverId}` },
          signal: ctrl.signal,
        }),
      );
      expect(res.status).toBe(200);
      const reader = await openStreamReader(res);
      const [snap] = await reader.readUntil(1);
      expect(snap?.event).toBe('tenant.snapshot');
      streams.push({ driverId, ctrl, reader });
    }

    // All 20 operator streams share ONE subscribeTenant registration.
    expect(subscribeTenantCalls).toBe(1);
    expect(unsubscribeTenantCalls).toBe(0);

    const getSessionSpy = vi.spyOn(storage, 'getSessionById');

    // 1. Telemetry ping from drv_1 on assignedSessId -> <= 2 getSessionById calls (1 POST + <= 1 for drv_1).
    getSessionSpy.mockClear();
    expect(
      (
        await reqJson('Bearer drv_1', 'POST', `/v1/checkout/sessions/${assignedSessId}/telemetry`, {
          coordinates: { lat: 37.77, lng: -122.41 },
          speedKmh: 42,
        })
      ).status,
    ).toBe(202);

    const drv1TelemetryFrames = await streams[0]?.reader.readUntil(2);
    await new Promise((resolve) => setTimeout(resolve, 40));

    expect(getSessionSpy.mock.calls.length).toBeLessThanOrEqual(2);
    expect(drv1TelemetryFrames?.[1]?.event).toBe('session.telemetry');
    for (let i = 1; i < 20; i += 1) {
      expect(streams[i]?.reader.getFrames()).toHaveLength(1);
    }

    // 2. session.transitioned (drv_1 claims openSessId) -> exactly 1 getSessionById call from stream fan-out.
    let fanOutCalls = 0;
    onPublishStart.fn = () => {
      getSessionSpy.mockClear();
    };
    fanOutCaptureActive = true;
    expect(
      (
        await reqJson('Bearer drv_1', 'POST', `/v1/checkout/sessions/${openSessId}/events`, {
          event: 'CLAIM',
        })
      ).status,
    ).toBe(200);
    fanOutCaptureActive = false;
    onPublishStart.fn = null;

    const drv1ClaimFrames = await streams[0]?.reader.readUntil(3);
    expect(drv1ClaimFrames?.[2]?.event).toBe('session.transitioned');
    expect(drv1ClaimFrames?.[2]?.data.sessionId).toBe(openSessId);
    expect(drv1ClaimFrames?.[2]?.data.data.toState).toBe('Assigned');

    for (let i = 1; i < 20; i += 1) {
      const frames = await streams[i]?.reader.readUntil(2);
      expect(frames?.[1]?.event).toBe('session.unavailable');
      expect(frames?.[1]?.data.data).toEqual({
        sessionId: openSessId,
        fromState: 'OfferOpen',
        toState: 'Assigned',
      });
    }
    fanOutCalls = getSessionSpy.mock.calls.length;
    expect(fanOutCalls).toBe(1);

    // 3. Replay past drv_1's telemetry on drv_2 skips unrelated operator telemetry without calling getSessionById.
    const anchorBeforeTel = baseBus
      .getPublishedEvents('tnt_live')
      .find((e) => e.type === 'session.transitioned' && e.sessionId === assignedSessId);
    expect(anchorBeforeTel).toBeDefined();
    getSessionSpy.mockClear();
    const replayCtrl = new AbortController();
    const replayRes = await server.fetch(
      new Request('http://localhost/v1/operator/events/stream?types=session.telemetry', {
        headers: {
          Authorization: 'Bearer drv_2',
          'Last-Event-ID': anchorBeforeTel?.id ?? '',
        },
        signal: replayCtrl.signal,
      }),
    );
    const replayReader = await openStreamReader(replayRes);
    await new Promise((resolve) => setTimeout(resolve, 40));
    replayCtrl.abort();
    await replayReader.close();
    expect(replayReader.getFrames()).toHaveLength(0);
    // Replay still calls getSessionById once for the CLAIM transition (not 2x for telemetry).
    const replaySessionLookupsForTel = getSessionSpy.mock.calls.filter(
      ([, sessionId]) => sessionId === assignedSessId,
    );
    expect(replaySessionLookupsForTel).toHaveLength(1);

    // 4. Disconnecting 19 of 20 streams keeps hub subscribed; disconnecting the 20th unsubscribes once.
    for (let i = 0; i < 19; i += 1) {
      streams[i]?.ctrl.abort();
      await streams[i]?.reader.close();
    }
    expect(unsubscribeTenantCalls).toBe(0);
    streams[19]?.ctrl.abort();
    await streams[19]?.reader.close();
    expect(unsubscribeTenantCalls).toBe(1);

    // Reconnecting after full disconnect creates a fresh hub subscription.
    const reconnectCtrl = new AbortController();
    const reconnectRes = await server.fetch(
      new Request('http://localhost/v1/operator/events/stream', {
        headers: { Authorization: 'Bearer drv_1' },
        signal: reconnectCtrl.signal,
      }),
    );
    const reconnectReader = await openStreamReader(reconnectRes);
    await reconnectReader.readUntil(1);
    expect(subscribeTenantCalls).toBe(2);
    reconnectCtrl.abort();
    await reconnectReader.close();
    expect(unsubscribeTenantCalls).toBe(2);

    getSessionSpy.mockRestore();
  });

  it('preserves tenant_wide fan-out, stale operator telemetry guard, and authorizeSession fail-closed behavior with shared envelopes', async () => {
    const authzCalls: Array<{ userId: string; sessionId: string }> = [];
    let throwOnAuthz = false;
    const tokens: Record<string, KinetikAuthContext> = {
      'Bearer rider1': { userId: 'u_rider_1', role: 'customer', tenantId: 'tnt_live' },
      'Bearer drv_allow': { userId: 'drv_allow', role: 'operator', tenantId: 'tnt_live' },
      'Bearer drv_peer': { userId: 'drv_peer', role: 'operator', tenantId: 'tnt_live' },
      'Bearer drv_deny': { userId: 'drv_deny', role: 'operator', tenantId: 'tnt_live' },
      'Bearer drv_throw': { userId: 'drv_throw', role: 'operator', tenantId: 'tnt_live' },
    };

    const { server, storage, eventBus, tenantId, reqJson, createSessionFor } =
      await createLiveStreamFixture({
        operatorSessionAccess: 'tenant_wide',
        auth: {
          verifyRequest: (req) => tokens[req.headers.get('Authorization') ?? ''] ?? null,
        },
        authorizeSession: ({ auth, session, action }) => {
          if (action !== 'stream') {
            return true;
          }
          authzCalls.push({ userId: auth.userId, sessionId: session.id });
          if (auth.userId === 'drv_deny') {
            return false;
          }
          if (auth.userId === 'drv_throw' && throwOnAuthz) {
            throw new Error('authz failure');
          }
          return true;
        },
      });

    const sessId = await createSessionFor('Bearer rider1');
    expect(
      (
        await reqJson('Bearer rider1', 'POST', `/v1/checkout/sessions/${sessId}/events`, {
          event: 'REQUEST_RIDE',
          payload: { paymentMethodId: 'pm_1' },
        })
      ).status,
    ).toBe(200);
    expect(
      (
        await reqJson('Bearer drv_allow', 'POST', `/v1/checkout/sessions/${sessId}/events`, {
          event: 'CLAIM',
        })
      ).status,
    ).toBe(200);

    const openFor = async (bearer: string) => {
      const ctrl = new AbortController();
      const res = await server.fetch(
        new Request('http://localhost/v1/operator/events/stream', {
          headers: { Authorization: bearer },
          signal: ctrl.signal,
        }),
      );
      expect(res.status).toBe(200);
      const reader = await openStreamReader(res);
      await reader.readUntil(1);
      return { ctrl, reader };
    };

    const allowStream = await openFor('Bearer drv_allow');
    const peerStream = await openFor('Bearer drv_peer');
    const denyStream = await openFor('Bearer drv_deny');
    const throwStream = await openFor('Bearer drv_throw');

    const getSessionSpy = vi.spyOn(storage, 'getSessionById');
    authzCalls.length = 0;
    throwOnAuthz = true;

    // Live telemetry from drv_allow: tenant_wide bypasses assigned_only fast path, shares 1 getSessionById across all 4 listeners.
    await eventBus.publish({
      id: 'evt_tw_tel_1',
      type: 'session.telemetry',
      tenantId,
      sessionId: sessId,
      timestamp: '2026-12-25T15:05:00Z',
      data: { actorId: 'drv_allow', actorRole: 'operator', speedKmh: 33 },
    });

    const allowFrames = await allowStream.reader.readUntil(2);
    const peerFrames = await peerStream.reader.readUntil(2);
    await new Promise((resolve) => setTimeout(resolve, 40));

    expect(getSessionSpy).toHaveBeenCalledTimes(1);
    expect(allowFrames[1]?.id).toBe('evt_tw_tel_1');
    expect(peerFrames[1]?.id).toBe('evt_tw_tel_1');
    expect(denyStream.reader.getFrames()).toHaveLength(1);
    expect(throwStream.reader.getFrames()).toHaveLength(1);
    expect(authzCalls.map((c) => c.userId).sort()).toEqual([
      'drv_allow',
      'drv_deny',
      'drv_peer',
      'drv_throw',
    ]);

    // Stale operator telemetry from a different operator must still be suppressed even in tenant_wide mode.
    getSessionSpy.mockClear();
    await eventBus.publish({
      id: 'evt_tw_stale_1',
      type: 'session.telemetry',
      tenantId,
      sessionId: sessId,
      timestamp: '2026-12-25T15:05:01Z',
      data: { actorId: 'drv_other_stale', actorRole: 'operator', speedKmh: 99 },
    });
    await new Promise((resolve) => setTimeout(resolve, 40));

    expect(getSessionSpy).toHaveBeenCalledTimes(1);
    expect(allowStream.reader.getFrames()).toHaveLength(2);
    expect(peerStream.reader.getFrames()).toHaveLength(2);
    expect(denyStream.reader.getFrames()).toHaveLength(1);
    expect(throwStream.reader.getFrames()).toHaveLength(1);

    allowStream.ctrl.abort();
    peerStream.ctrl.abort();
    denyStream.ctrl.abort();
    throwStream.ctrl.abort();
    await Promise.all([
      allowStream.reader.close(),
      peerStream.reader.close(),
      denyStream.reader.close(),
      throwStream.reader.close(),
    ]);
    getSessionSpy.mockRestore();
  });

  it('skips authorizeSession on unrelated operator telemetry in assigned_only mode', async () => {
    const authzUsers: string[] = [];
    const tokens: Record<string, KinetikAuthContext> = {
      'Bearer rider1': { userId: 'u_rider_1', role: 'customer', tenantId: 'tnt_live' },
      'Bearer drv_1': { userId: 'drv_1', role: 'operator', tenantId: 'tnt_live' },
      'Bearer drv_2': { userId: 'drv_2', role: 'operator', tenantId: 'tnt_live' },
      'Bearer drv_3': { userId: 'drv_3', role: 'operator', tenantId: 'tnt_live' },
    };

    const { server, storage, reqJson, createSessionFor } = await createLiveStreamFixture({
      auth: {
        verifyRequest: (req) => tokens[req.headers.get('Authorization') ?? ''] ?? null,
      },
      authorizeSession: ({ auth, action }) => {
        if (action === 'stream') {
          authzUsers.push(auth.userId);
        }
        return true;
      },
    });

    const sessId = await createSessionFor('Bearer rider1');
    expect(
      (
        await reqJson('Bearer rider1', 'POST', `/v1/checkout/sessions/${sessId}/events`, {
          event: 'REQUEST_RIDE',
          payload: { paymentMethodId: 'pm_1' },
        })
      ).status,
    ).toBe(200);
    expect(
      (
        await reqJson('Bearer drv_1', 'POST', `/v1/checkout/sessions/${sessId}/events`, {
          event: 'CLAIM',
        })
      ).status,
    ).toBe(200);

    const openFor = async (bearer: string) => {
      const ctrl = new AbortController();
      const res = await server.fetch(
        new Request('http://localhost/v1/operator/events/stream', {
          headers: { Authorization: bearer },
          signal: ctrl.signal,
        }),
      );
      const reader = await openStreamReader(res);
      await reader.readUntil(1);
      return { ctrl, reader };
    };

    const s1 = await openFor('Bearer drv_1');
    const s2 = await openFor('Bearer drv_2');
    const s3 = await openFor('Bearer drv_3');

    const getSessionSpy = vi.spyOn(storage, 'getSessionById');
    authzUsers.length = 0;

    expect(
      (
        await reqJson('Bearer drv_1', 'POST', `/v1/checkout/sessions/${sessId}/telemetry`, {
          coordinates: { lat: 37.77, lng: -122.41 },
          speedKmh: 25,
        })
      ).status,
    ).toBe(202);
    await s1.reader.readUntil(2);
    await new Promise((resolve) => setTimeout(resolve, 40));

    expect(getSessionSpy.mock.calls.length).toBeLessThanOrEqual(2);
    expect(authzUsers).toEqual(['drv_1']);
    expect(s2.reader.getFrames()).toHaveLength(1);
    expect(s3.reader.getFrames()).toHaveLength(1);

    s1.ctrl.abort();
    s2.ctrl.abort();
    s3.ctrl.abort();
    await Promise.all([s1.reader.close(), s2.reader.close(), s3.reader.close()]);
    getSessionSpy.mockRestore();
  });

  it('delivers operator session.telemetry to admin and system callers on /v1/operator/events/stream in assigned_only mode', async () => {
    const { server, storage, reqJson, createSessionFor } = await createLiveStreamFixture();

    const sessId = await createSessionFor('Bearer rider1');
    expect(
      (
        await reqJson('Bearer rider1', 'POST', `/v1/checkout/sessions/${sessId}/events`, {
          event: 'REQUEST_RIDE',
          payload: { paymentMethodId: 'pm_1' },
        })
      ).status,
    ).toBe(200);
    expect(
      (
        await reqJson('Bearer driverA', 'POST', `/v1/checkout/sessions/${sessId}/events`, {
          event: 'CLAIM',
        })
      ).status,
    ).toBe(200);

    const openFor = async (bearer: string) => {
      const ctrl = new AbortController();
      const res = await server.fetch(
        new Request('http://localhost/v1/operator/events/stream', {
          headers: { Authorization: bearer },
          signal: ctrl.signal,
        }),
      );
      expect(res.status).toBe(200);
      const reader = await openStreamReader(res);
      await reader.readUntil(1);
      return { ctrl, reader };
    };

    const adminStream = await openFor('Bearer admin');
    const systemStream = await openFor('Bearer system');
    const unrelatedStream = await openFor('Bearer driverB');

    const getSessionSpy = vi.spyOn(storage, 'getSessionById');
    expect(
      (
        await reqJson('Bearer driverA', 'POST', `/v1/checkout/sessions/${sessId}/telemetry`, {
          coordinates: { lat: 37.77, lng: -122.41 },
          speedKmh: 28,
        })
      ).status,
    ).toBe(202);

    const adminFrames = await adminStream.reader.readUntil(2);
    const systemFrames = await systemStream.reader.readUntil(2);
    await new Promise((resolve) => setTimeout(resolve, 40));

    expect(adminFrames[1]?.event).toBe('session.telemetry');
    expect(systemFrames[1]?.event).toBe('session.telemetry');
    expect(unrelatedStream.reader.getFrames()).toHaveLength(1);
    // Only the telemetry ingest handler + shared envelope read (zero extra DB read for driverB).
    expect(getSessionSpy.mock.calls.length).toBeLessThanOrEqual(2);

    adminStream.ctrl.abort();
    systemStream.ctrl.abort();
    unrelatedStream.ctrl.abort();
    await Promise.all([
      adminStream.reader.close(),
      systemStream.reader.close(),
      unrelatedStream.reader.close(),
    ]);
    getSessionSpy.mockRestore();
  });

  it('does not cache null misses or mutable getWorkflowById fallbacks in tenantWorkflowCache', async () => {
    const { server, storage, eventBus, tenantId, reqJson, createSessionFor } =
      await createLiveStreamFixture();

    const sessId = await createSessionFor('Bearer rider1');
    expect(
      (
        await reqJson('Bearer rider1', 'POST', `/v1/checkout/sessions/${sessId}/events`, {
          event: 'REQUEST_RIDE',
          payload: { paymentMethodId: 'pm_1' },
        })
      ).status,
    ).toBe(200);

    const immutableWorkflow = await storage.getWorkflowVersion(tenantId, 'wf_ride', 1);
    const offerOpen = immutableWorkflow?.states.OfferOpen;
    expect(immutableWorkflow).not.toBeNull();
    expect(offerOpen).toBeDefined();
    if (!immutableWorkflow || !offerOpen) {
      throw new Error('Expected wf_ride v1 OfferOpen state to exist');
    }

    let phase: 'miss' | 'fallback_hidden' | 'fallback_visible' | 'immutable' = 'miss';
    const versionSpy = vi.spyOn(storage, 'getWorkflowVersion').mockImplementation(async () => {
      if (phase === 'immutable') {
        return immutableWorkflow;
      }
      return null;
    });
    const latestSpy = vi.spyOn(storage, 'getWorkflowById').mockImplementation(async () => {
      if (phase === 'fallback_visible') {
        return immutableWorkflow;
      }
      if (phase === 'fallback_hidden') {
        return {
          ...immutableWorkflow,
          states: {
            ...immutableWorkflow.states,
            OfferOpen: {
              ...offerOpen,
              transitions: offerOpen.transitions.filter(
                (t) => !t.allowedActors.includes('operator'),
              ),
            },
          },
        };
      }
      return null;
    });

    const ctrl = new AbortController();
    const res = await server.fetch(
      new Request('http://localhost/v1/operator/events/stream', {
        headers: { Authorization: 'Bearer driverA' },
        signal: ctrl.signal,
      }),
    );
    expect(res.status).toBe(200);
    const reader = await openStreamReader(res);
    const [initialSnap] = await reader.readUntil(1);
    // Miss is not cached and hides the session.
    expect(initialSnap?.data.data.sessions).toHaveLength(0);

    const emitCheck = async (id: string) => {
      await eventBus.publish({
        id,
        type: 'payment.updated',
        tenantId,
        sessionId: sessId,
        timestamp: '2026-12-25T15:06:00Z',
        data: { status: 'authorized' },
      });
    };

    // Mutable fallback returning non-claimable workflow is not cached.
    phase = 'fallback_hidden';
    await emitCheck('evt_wf_hidden');
    await new Promise((resolve) => setTimeout(resolve, 40));
    expect(reader.getFrames()).toHaveLength(1);

    // Updating the mutable fallback makes the session visible immediately.
    phase = 'fallback_visible';
    await emitCheck('evt_wf_visible');
    const afterVisible = await reader.readUntil(2);
    expect(afterVisible[1]?.id).toBe('evt_wf_visible');

    // Once getWorkflowVersion returns the immutable version, it is cached for subsequent lookups.
    phase = 'immutable';
    await emitCheck('evt_wf_imm_1');
    const afterImm1 = await reader.readUntil(3);
    expect(afterImm1[2]?.id).toBe('evt_wf_imm_1');

    const versionCallsAfterCache = versionSpy.mock.calls.length;
    const latestCallsAfterCache = latestSpy.mock.calls.length;
    await emitCheck('evt_wf_imm_2');
    const afterImm2 = await reader.readUntil(4);
    expect(afterImm2[3]?.id).toBe('evt_wf_imm_2');
    expect(versionSpy.mock.calls.length).toBe(versionCallsAfterCache);
    expect(latestSpy.mock.calls.length).toBe(latestCallsAfterCache);

    ctrl.abort();
    await reader.close();
    versionSpy.mockRestore();
    latestSpy.mockRestore();
  });
});

describe('ride stream shares one session read per position (rideshare-test-5 #140)', () => {
  for (const mode of ['plain', 'live-auth'] as const) {
    it(`reads the session once per telemetry ping for 0, 1 and 10 viewers (${mode} branch)`, async () => {
      const riders: Record<string, KinetikAuthContext> = {};
      for (let i = 1; i <= 10; i += 1) {
        riders[`Bearer viewer${i}`] = {
          userId: 'u_rider_1',
          role: 'customer',
          tenantId: 'tnt_live',
        };
      }
      const baseTokens: Record<string, KinetikAuthContext> = {
        'Bearer rider1': { userId: 'u_rider_1', role: 'customer', tenantId: 'tnt_live' },
        'Bearer driverA': { userId: 'drv_A', role: 'operator', tenantId: 'tnt_live' },
        ...riders,
      };
      const baseBus = new MemoryEventBusAdapter();
      let sessionSubscriptions = 0;
      let sessionUnsubscriptions = 0;
      const trackedBus: EventBusAdapter = {
        publish: (event) => baseBus.publish(event),
        subscribe: (t, sid, handler) => {
          sessionSubscriptions += 1;
          const unsub = baseBus.subscribe(t, sid, handler);
          return () => {
            sessionUnsubscriptions += 1;
            unsub();
          };
        },
        subscribeTenant: (t, handler) => baseBus.subscribeTenant(t, handler),
        listTenantEventsAfter: (t, id, opts) => baseBus.listTenantEventsAfter(t, id, opts),
      };
      const { server, storage, reqJson, createSessionFor } = await createLiveStreamFixture(
        {
          auth: {
            verifyRequest: (req) => baseTokens[req.headers.get('Authorization') ?? ''] ?? null,
          },
          ...(mode === 'live-auth' ? { authorizeSession: () => true } : {}),
        },
        trackedBus,
      );
      const sessionId = await createSessionFor('Bearer rider1');
      for (const [bearer, event] of [
        ['Bearer rider1', 'REQUEST_RIDE'],
        ['Bearer driverA', 'CLAIM'],
      ] as const) {
        expect(
          (
            await reqJson(bearer, 'POST', `/v1/checkout/sessions/${sessionId}/events`, {
              event,
              payload: { paymentMethodId: 'pm_1' },
            })
          ).status,
        ).toBe(200);
      }

      const getSessionById = vi.spyOn(storage, 'getSessionById');
      const ping = async (lat: number) => {
        const before = getSessionById.mock.calls.length;
        const res = await reqJson(
          'Bearer driverA',
          'POST',
          `/v1/checkout/sessions/${sessionId}/telemetry`,
          {
            coordinates: { lat, lng: -122.4 },
          },
        );
        expect(res.status).toBe(202);
        await new Promise((resolve) => setTimeout(resolve, 25));
        return getSessionById.mock.calls.length - before;
      };

      const readsWithNobody = await ping(37.7);

      const viewers: Array<{
        ctrl: AbortController;
        reader: Awaited<ReturnType<typeof openStreamReader>>;
      }> = [];
      const addViewer = async (index: number) => {
        const ctrl = new AbortController();
        const res = await server.fetch(
          new Request(`http://localhost/v1/checkout/sessions/${sessionId}/stream`, {
            headers: { Authorization: `Bearer viewer${index}` },
            signal: ctrl.signal,
          }),
        );
        expect(res.status).toBe(200);
        const reader = await openStreamReader(res);
        expect((await reader.readUntil(1))[0]?.event).toBe('session.snapshot');
        viewers.push({ ctrl, reader });
      };

      await addViewer(1);
      const readsWithOne = await ping(37.71);
      for (let i = 2; i <= 10; i += 1) {
        await addViewer(i);
      }
      const readsWithTen = await ping(37.72);

      expect(readsWithOne).toBe(readsWithNobody + 1);
      expect(readsWithTen).toBe(readsWithOne);
      // All ten viewers share one event-bus subscription for the ride.
      expect(sessionSubscriptions).toBe(1);

      // Every viewer still gets each position exactly once and in order.
      const expectedFrames = viewers.map((_, index) => (index === 0 ? 3 : 2));
      for (const [index, viewer] of viewers.entries()) {
        const frames = await viewer.reader.readUntil(expectedFrames[index] ?? 2);
        const telemetry = frames.filter((frame) => frame.event === 'session.telemetry');
        const lats = telemetry.map((frame) => (frame.data.data.coordinates as { lat: number }).lat);
        expect(lats).toEqual(index === 0 ? [37.71, 37.72] : [37.72]);
      }

      // A lookup failure fails closed for everyone and is still one read.
      getSessionById.mockImplementationOnce(async () => {
        throw new Error('db down');
      });
      const failingBefore = getSessionById.mock.calls.length;
      await baseBus.publish({
        id: 'evt_manual_fail',
        type: 'session.telemetry',
        tenantId: 'tnt_live',
        sessionId,
        timestamp: '2026-12-25T15:00:00Z',
        data: { actorId: 'drv_A', actorRole: 'operator', coordinates: { lat: 1, lng: 1 } },
      });
      await new Promise((resolve) => setTimeout(resolve, 25));
      expect(getSessionById.mock.calls.length - failingBefore).toBe(1);
      if (mode === 'plain') {
        for (const viewer of viewers) {
          expect(viewer.reader.getFrames().some((frame) => frame.id === 'evt_manual_fail')).toBe(
            false,
          );
        }
      }

      for (const viewer of viewers) {
        viewer.ctrl.abort();
        await viewer.reader.close();
      }
      await new Promise((resolve) => setTimeout(resolve, 10));
      expect(sessionUnsubscriptions).toBe(1);

      // A viewer that connects later gets a fresh subscription.
      await addViewer(1);
      expect(sessionSubscriptions).toBe(2);
      viewers.at(-1)?.ctrl.abort();
      getSessionById.mockRestore();
    });
  }

  it('suppresses stale operator telemetry for every viewer with one read', async () => {
    const { server, storage, eventBus, reqJson, createSessionFor } =
      await createLiveStreamFixture();
    const sessionId = await createSessionFor('Bearer rider1');
    await reqJson('Bearer rider1', 'POST', `/v1/checkout/sessions/${sessionId}/events`, {
      event: 'REQUEST_RIDE',
      payload: { paymentMethodId: 'pm_1' },
    });
    await reqJson('Bearer driverA', 'POST', `/v1/checkout/sessions/${sessionId}/events`, {
      event: 'CLAIM',
    });

    const readers: Array<Awaited<ReturnType<typeof openStreamReader>>> = [];
    const ctrls: AbortController[] = [];
    for (let i = 0; i < 3; i += 1) {
      const ctrl = new AbortController();
      const res = await server.fetch(
        new Request(`http://localhost/v1/checkout/sessions/${sessionId}/stream`, {
          headers: { Authorization: 'Bearer rider1' },
          signal: ctrl.signal,
        }),
      );
      const reader = await openStreamReader(res);
      await reader.readUntil(1);
      readers.push(reader);
      ctrls.push(ctrl);
    }

    const getSessionById = vi.spyOn(storage, 'getSessionById');
    const telemetry = (id: string, actorId: string): KinetikStreamEvent => ({
      id,
      type: 'session.telemetry',
      tenantId: 'tnt_live',
      sessionId,
      timestamp: '2026-12-25T15:00:00Z',
      data: { actorId, actorRole: 'operator', coordinates: { lat: 1, lng: 1 } },
    });
    await eventBus.publish(telemetry('evt_rival', 'drv_B'));
    await eventBus.publish(telemetry('evt_assigned', 'drv_A'));
    for (const reader of readers) {
      const frames = await reader.readUntil(2);
      expect(frames.map((frame) => frame.id).slice(1)).toEqual(['evt_assigned']);
    }
    expect(getSessionById).toHaveBeenCalledTimes(2);
    for (const ctrl of ctrls) {
      ctrl.abort();
    }
    getSessionById.mockRestore();
  });
});
