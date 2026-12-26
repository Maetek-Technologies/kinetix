import {
  MemoryEventBusAdapter,
  MemoryPaymentAdapter,
  MemoryStorageAdapter,
} from '@maetek/kinetik-adapter-memory';
import type { CheckoutWorkflow, GeoPoint, OnDemandService, RuleSet } from '@maetek/kinetik-core';
import { type KinetikAuthContext, createKinetikServer } from '@maetek/kinetik-server';
import { describe, expect, it, vi } from 'vitest';
import {
  type FetchLike,
  KinetikClientError,
  type OfflineQueueBridge,
  type QueueStatus,
  type QueuedOperatorCommand,
  type TauriInvokeFn,
  classifyOfflineSyncError,
  createKinetikClient,
  createOfflineCommandQueue,
  createTauriOfflineQueueBridge,
  flushOfflineQueue,
  generateIdempotencyKey,
  isTauriRuntime,
} from '../src/index';

const TENANT_ID = 'tnt_offline_test';
const PICKUP: GeoPoint = { lat: 37.7749, lng: -122.4194 };
const DROPOFF: GeoPoint = { lat: 37.7897, lng: -122.4014 };

const product: OnDemandService = {
  id: 'prod_offline_ride',
  tenantId: TENANT_ID,
  slug: 'offline-ride',
  name: 'Offline Ride',
  version: 1,
  archetype: 'on_demand_service',
  baseCurrency: 'USD',
  defaultWorkflowId: 'wf_offline_ride',
  defaultRuleSetId: 'rs_offline_ride',
  active: true,
  inputSchema: {
    type: 'object',
    required: ['origin', 'destination', 'vehicleTier'],
    properties: {
      origin: { type: 'object', format: 'coordinates', properties: {} },
      destination: { type: 'object', format: 'coordinates', properties: {} },
      vehicleTier: { type: 'string', enum: ['standard'] },
    },
  },
  fulfillmentConfig: {
    requiresOperatorMatch: true,
    requiresOriginDestination: true,
    supportsLiveMetering: true,
    serviceTiers: [{ code: 'standard', label: 'Standard', capacity: 4 }],
  },
};

const ruleSet: RuleSet = {
  id: 'rs_offline_ride',
  tenantId: TENANT_ID,
  name: 'Offline Ride Pricing',
  version: 1,
  currency: 'USD',
  roundingMode: 'half_even',
  rules: [
    {
      id: 'base_fare',
      name: 'Base fare',
      phase: 'base_rate',
      priority: 1,
      enabled: true,
      conditions: {},
      actions: [{ type: 'add_fixed', code: 'BASE', label: 'Base', amountMinor: 1200 }],
    },
  ],
};

const workflow: CheckoutWorkflow = {
  id: 'wf_offline_ride',
  tenantId: TENANT_ID,
  name: 'Offline Ride Workflow',
  version: 1,
  initialState: 'Quote',
  states: {
    Quote: {
      id: 'Quote',
      label: 'Quote',
      terminal: false,
      uiStepSchema: { stepType: 'payment_authorization' },
      transitions: [
        {
          event: 'AUTHORIZE',
          target: 'PreAuthHold',
          allowedActors: ['customer'],
          payloadSchema: {
            type: 'object',
            required: ['paymentMethodId'],
            properties: { paymentMethodId: { type: 'string', minLength: 1 } },
          },
          effects: [{ type: 'CREATE_PAYMENT_HOLD' }],
        },
      ],
    },
    PreAuthHold: {
      id: 'PreAuthHold',
      label: 'Waiting for Driver',
      terminal: false,
      uiStepSchema: { stepType: 'live_fulfillment' },
      transitions: [
        {
          event: 'ACCEPT_DISPATCH',
          target: 'Matched',
          allowedActors: ['operator'],
          effects: [{ type: 'ASSIGN_OPERATOR' }],
        },
      ],
    },
    Matched: {
      id: 'Matched',
      label: 'Matched',
      terminal: false,
      uiStepSchema: { stepType: 'live_fulfillment' },
      transitions: [
        {
          event: 'TRIP_STARTED',
          target: 'InProgress',
          allowedActors: ['operator'],
        },
        {
          event: 'CANCEL',
          target: 'Cancelled',
          allowedActors: ['customer', 'operator'],
          effects: [{ type: 'RELEASE_PAYMENT_HOLD' }],
        },
      ],
    },
    InProgress: {
      id: 'InProgress',
      label: 'In Progress',
      terminal: false,
      uiStepSchema: { stepType: 'live_fulfillment' },
      transitions: [
        {
          event: 'TRIP_COMPLETED',
          target: 'Completed',
          allowedActors: ['operator'],
          effects: [{ type: 'CAPTURE_PAYMENT' }],
        },
      ],
    },
    Completed: {
      id: 'Completed',
      label: 'Completed',
      terminal: true,
      uiStepSchema: { stepType: 'post_fulfillment' },
      transitions: [],
    },
    Cancelled: {
      id: 'Cancelled',
      label: 'Cancelled',
      terminal: true,
      uiStepSchema: { stepType: 'post_fulfillment' },
      transitions: [
        {
          event: 'REFUND',
          target: 'Refunded',
          allowedActors: ['admin'],
        },
      ],
    },
    Refunded: {
      id: 'Refunded',
      label: 'Refunded',
      terminal: true,
      uiStepSchema: { stepType: 'post_fulfillment' },
      transitions: [],
    },
  },
};

async function createRideHarness() {
  const storage = new MemoryStorageAdapter();
  const payments = new MemoryPaymentAdapter({
    now: () => '2026-12-24T10:00:00Z',
    autoIncrementAuthorization: true,
  });
  const eventBus = new MemoryEventBusAdapter();
  const users: Record<string, KinetikAuthContext> = {
    tok_admin: { userId: 'u_admin', role: 'admin', tenantId: TENANT_ID },
    tok_cust: { userId: 'u_cust', role: 'customer', tenantId: TENANT_ID },
    tok_op: { userId: 'u_op', role: 'operator', tenantId: TENANT_ID },
  };
  let seq = 0;

  const server = createKinetikServer({
    storage,
    payments,
    eventBus,
    now: () => '2026-12-24T10:00:00Z',
    generateId: (prefix) => `${prefix}_${++seq}`,
    auth: {
      verifyRequest: (req) => {
        const token = req.headers.get('Authorization')?.replace('Bearer ', '');
        return token ? (users[token] ?? null) : null;
      },
    },
  });

  const serverFetch: FetchLike = async (input, init) => server.fetch(new Request(input, init));

  const makeClient = (token: string, customFetch: FetchLike = serverFetch) =>
    createKinetikClient({
      baseUrl: 'https://kinetik.test',
      tenantId: TENANT_ID,
      getAuthToken: () => token,
      fetch: customFetch,
    });

  const admin = makeClient('tok_admin');
  const customer = makeClient('tok_cust');
  const operator = makeClient('tok_op');

  await admin.admin.upsertProduct(product);
  await admin.admin.upsertRuleSet(ruleSet);
  await admin.admin.upsertWorkflow(workflow);

  const createMatchedRide = async () => {
    const { quote } = await customer.createQuote({
      productSlug: 'offline-ride',
      inputs: { origin: PICKUP, destination: DROPOFF, vehicleTier: 'standard' },
    });
    const created = await customer.createSession({ quoteId: quote.id });
    await customer.dispatchEvent(created.session.id, {
      event: 'AUTHORIZE',
      payload: { paymentMethodId: 'pm_card' },
    });
    const matched = await operator.dispatchEvent(created.session.id, {
      event: 'ACCEPT_DISPATCH',
    });
    return matched.session;
  };

  return { customer, operator, makeClient, serverFetch, createMatchedRide };
}

describe('offline command queue sync', () => {
  it('drops permanently rejected command and remaining commands for that session while continuing to flush other sessions', async () => {
    const { customer, operator, createMatchedRide } = await createRideHarness();
    const rideA = await createMatchedRide();
    const rideB = await createMatchedRide();

    // Rider cancels Ride A while operator is offline in a tunnel
    await customer.dispatchEvent(rideA.id, { event: 'CANCEL' });

    const queue = createOfflineCommandQueue();
    await queue.enqueue({
      idempotencyKey: 'idem_a_start',
      sessionId: rideA.id,
      kind: 'transition',
      event: 'TRIP_STARTED',
      payload: {},
      createdAt: '2026-12-24T10:01:00Z',
      attempts: 0,
    });
    await queue.enqueue({
      idempotencyKey: 'idem_a_gps',
      sessionId: rideA.id,
      kind: 'telemetry',
      payload: { coordinates: PICKUP, speedKmh: 28 },
      createdAt: '2026-12-24T10:01:05Z',
      attempts: 0,
    });
    await queue.enqueue({
      idempotencyKey: 'idem_b_start',
      sessionId: rideB.id,
      kind: 'transition',
      event: 'TRIP_STARTED',
      payload: {},
      createdAt: '2026-12-24T10:01:10Z',
      attempts: 0,
    });
    await queue.enqueue({
      idempotencyKey: 'idem_a_complete',
      sessionId: rideA.id,
      kind: 'transition',
      event: 'TRIP_COMPLETED',
      payload: {},
      createdAt: '2026-12-24T10:01:15Z',
      attempts: 0,
    });

    const result = await flushOfflineQueue(queue, operator);

    expect(result.flushed).toBe(1);
    expect(result.remaining).toBe(0);
    expect(result.error).toBeUndefined();
    expect(result.dropped.map((entry) => entry.command.idempotencyKey)).toEqual([
      'idem_a_start',
      'idem_a_gps',
      'idem_a_complete',
    ]);
    expect(result.dropped.every((entry) => entry.code === 'ILLEGAL_TRANSITION')).toBe(true);
    expect(await queue.list()).toEqual([]);

    const rideBAfter = await operator.getSession(rideB.id);
    expect(rideBAfter.session.currentState).toBe('InProgress');
  });

  it('treats network error, 408, 429, 503, and 409 TRANSITION_IN_PROGRESS/SESSION_CONFLICT as transient and records attempt without dropping', async () => {
    expect(classifyOfflineSyncError(new TypeError('Failed to fetch'))).toBe('transient');
    expect(
      classifyOfflineSyncError(
        new KinetikClientError({ status: 408, code: 'REQUEST_TIMEOUT', message: 'Timed out' }),
      ),
    ).toBe('transient');
    expect(
      classifyOfflineSyncError(
        new KinetikClientError({ status: 429, code: 'RATE_LIMITED', message: 'Too many requests' }),
      ),
    ).toBe('transient');
    expect(
      classifyOfflineSyncError(
        new KinetikClientError({
          status: 503,
          code: 'SERVICE_UNAVAILABLE',
          message: 'Unavailable',
        }),
      ),
    ).toBe('transient');
    expect(
      classifyOfflineSyncError(
        new KinetikClientError({
          status: 409,
          code: 'TRANSITION_IN_PROGRESS',
          message: 'Transition lock busy',
        }),
      ),
    ).toBe('transient');
    expect(
      classifyOfflineSyncError(
        new KinetikClientError({
          status: 409,
          code: 'REQUEST_IN_PROGRESS',
          message: 'Idempotent request in flight',
        }),
      ),
    ).toBe('transient');
    expect(
      classifyOfflineSyncError(
        new KinetikClientError({
          status: 409,
          code: 'SESSION_CONFLICT',
          message: 'Concurrent revision conflict',
        }),
      ),
    ).toBe('transient');

    // Permanent classifications
    for (const [status, code] of [
      [400, 'BAD_REQUEST'],
      [403, 'FORBIDDEN'],
      [404, 'SESSION_NOT_FOUND'],
      [409, 'IDEMPOTENCY_CONFLICT'],
      [422, 'ILLEGAL_TRANSITION'],
    ] as const) {
      expect(
        classifyOfflineSyncError(new KinetikClientError({ status, code, message: code })),
      ).toBe('permanent');
    }

    const { makeClient, serverFetch, createMatchedRide } = await createRideHarness();
    const ride = await createMatchedRide();

    const transientResponses: Array<() => Promise<Response>> = [
      async () => {
        throw new TypeError('network unreachable');
      },
      async () =>
        Response.json(
          { ok: false, error: { code: 'REQUEST_TIMEOUT', message: 'Request timed out' } },
          { status: 408 },
        ),
      async () =>
        Response.json(
          { ok: false, error: { code: 'RATE_LIMITED', message: 'Slow down' } },
          { status: 429 },
        ),
      async () =>
        Response.json(
          { ok: false, error: { code: 'SERVICE_UNAVAILABLE', message: 'Gateway down' } },
          { status: 503 },
        ),
      async () =>
        Response.json(
          { ok: false, error: { code: 'TRANSITION_IN_PROGRESS', message: 'Busy transition' } },
          { status: 409 },
        ),
      async () =>
        Response.json(
          { ok: false, error: { code: 'REQUEST_IN_PROGRESS', message: 'In flight' } },
          { status: 409 },
        ),
      async () =>
        Response.json(
          { ok: false, error: { code: 'SESSION_CONFLICT', message: 'CAS conflict' } },
          { status: 409 },
        ),
    ];

    let callIndex = 0;
    const flakyOperator = makeClient('tok_op', async (input, init) => {
      const handler = transientResponses[callIndex];
      callIndex += 1;
      if (handler) {
        return handler();
      }
      return serverFetch(input, init);
    });

    const queue = createOfflineCommandQueue();
    await queue.enqueue({
      idempotencyKey: 'idem_transient_1',
      sessionId: ride.id,
      kind: 'transition',
      event: 'TRIP_STARTED',
      payload: {},
      createdAt: '2026-12-24T10:02:00Z',
      attempts: 0,
    });
    await queue.enqueue({
      idempotencyKey: 'idem_transient_2',
      sessionId: ride.id,
      kind: 'transition',
      event: 'TRIP_COMPLETED',
      payload: {},
      createdAt: '2026-12-24T10:02:05Z',
      attempts: 0,
    });

    const expectedErrors = [
      'network unreachable',
      'Request timed out',
      'Slow down',
      'Gateway down',
      'Busy transition',
      'In flight',
      'CAS conflict',
    ];

    for (let i = 0; i < expectedErrors.length; i += 1) {
      const res = await flushOfflineQueue(queue, flakyOperator);
      expect(res.flushed).toBe(0);
      expect(res.remaining).toBe(2);
      expect(res.dropped).toEqual([]);
      expect(res.error).toBe(expectedErrors[i]);

      const listed = await queue.list();
      expect(listed).toHaveLength(2);
      expect(listed[0]?.idempotencyKey).toBe('idem_transient_1');
      expect(listed[0]?.attempts).toBe(i + 1);
      expect(listed[0]?.lastError).toBe(expectedErrors[i]);
      expect(listed[1]?.idempotencyKey).toBe('idem_transient_2');
      expect(listed[1]?.attempts).toBe(0);
    }

    // Once transient failures clear, both commands flush in FIFO order
    const recovered = await flushOfflineQueue(queue, flakyOperator);
    expect(recovered).toMatchObject({
      flushed: 2,
      remaining: 0,
      dropped: [],
    });
    expect(recovered.flushedCommands.map((c) => c.idempotencyKey)).toEqual([
      'idem_transient_1',
      'idem_transient_2',
    ]);
    expect(await queue.list()).toEqual([]);

    const finalRide = await flakyOperator.getSession(ride.id);
    expect(finalRide.session.currentState).toBe('Completed');
  });

  it('respects dropSessionOnPermanentError: false by dropping only the rejected command', async () => {
    const { operator, createMatchedRide } = await createRideHarness();
    const ride = await createMatchedRide();

    const queue = createOfflineCommandQueue();
    // TRIP_COMPLETED is illegal while ride is still in Matched (422 ILLEGAL_TRANSITION)
    await queue.enqueue({
      idempotencyKey: 'idem_premature_complete',
      sessionId: ride.id,
      kind: 'transition',
      event: 'TRIP_COMPLETED',
      payload: {},
      createdAt: '2026-12-24T10:03:00Z',
      attempts: 0,
    });
    // TRIP_STARTED is valid from Matched -> InProgress
    await queue.enqueue({
      idempotencyKey: 'idem_valid_start',
      sessionId: ride.id,
      kind: 'transition',
      event: 'TRIP_STARTED',
      payload: {},
      createdAt: '2026-12-24T10:03:05Z',
      attempts: 0,
    });

    const result = await flushOfflineQueue(queue, operator, {
      dropSessionOnPermanentError: false,
    });

    expect(result.flushed).toBe(1);
    expect(result.remaining).toBe(0);
    expect(result.error).toBeUndefined();
    expect(result.dropped).toHaveLength(1);
    expect(result.dropped[0]?.command.idempotencyKey).toBe('idem_premature_complete');
    expect(result.dropped[0]?.code).toBe('ILLEGAL_TRANSITION');
    expect(await queue.list()).toEqual([]);

    const updatedRide = await operator.getSession(ride.id);
    expect(updatedRide.session.currentState).toBe('InProgress');
  });

  it('delegates all queue operations including recordAttempt to a custom bridge and supports in-memory deduplication', async () => {
    const key = generateIdempotencyKey();
    expect(typeof key).toBe('string');
    expect(key.length).toBeGreaterThan(0);

    // In-memory deduplication, recordAttempt on missing key, and clear
    const memQueue = createOfflineCommandQueue();
    const cmd: QueuedOperatorCommand = {
      idempotencyKey: 'idem_mem_1',
      sessionId: 'sess_1',
      kind: 'transition',
      event: 'TRIP_STARTED',
      payload: { a: 1 },
      createdAt: '2026-12-24T10:04:00Z',
      attempts: 0,
    };
    await memQueue.enqueue(cmd);
    const dup = await memQueue.enqueue({ ...cmd, event: 'OTHER' });
    expect(dup.event).toBe('TRIP_STARTED');
    expect(await memQueue.recordAttempt('missing_key', 'boom')).toBeNull();
    const attempted = await memQueue.recordAttempt('idem_mem_1', 'timeout');
    expect(attempted?.attempts).toBe(1);
    expect(attempted?.lastError).toBe('timeout');
    expect(await memQueue.clear()).toBe(1);
    expect(await memQueue.list()).toEqual([]);

    // Custom persistence bridge delegation
    const bridge: OfflineQueueBridge = {
      enqueue: vi.fn(async (c) => c),
      list: vi.fn(async () => [cmd]),
      ack: vi.fn(async () => true),
      recordAttempt: vi.fn(async (idempotencyKey, lastError) => ({
        ...cmd,
        idempotencyKey,
        attempts: 1,
        ...(lastError !== undefined ? { lastError } : {}),
      })),
      clear: vi.fn(async () => 1),
    };

    const bridgedQueue = createOfflineCommandQueue(bridge);
    await bridgedQueue.enqueue(cmd);
    expect(bridge.enqueue).toHaveBeenCalledWith(cmd);
    expect(await bridgedQueue.list()).toEqual([cmd]);
    expect(await bridgedQueue.recordAttempt('idem_mem_1', '503 unavailable')).toMatchObject({
      idempotencyKey: 'idem_mem_1',
      attempts: 1,
      lastError: '503 unavailable',
    });
    expect(bridge.recordAttempt).toHaveBeenCalledWith('idem_mem_1', '503 unavailable');
    expect(await bridgedQueue.ack('idem_mem_1')).toBe(true);
    expect(bridge.ack).toHaveBeenCalledWith('idem_mem_1');
    expect(await bridgedQueue.clear()).toBe(1);
    expect(bridge.clear).toHaveBeenCalledTimes(1);
  });

  it('treats HTML 404/403 proxy responses (INVALID_RESPONSE) as transient without dropping queued commands', async () => {
    expect(
      classifyOfflineSyncError(
        new KinetikClientError({
          status: 404,
          code: 'INVALID_RESPONSE',
          message: 'Expected JSON response (status 404)',
        }),
      ),
    ).toBe('transient');
    expect(
      classifyOfflineSyncError(
        new KinetikClientError({
          status: 403,
          code: 'INVALID_RESPONSE',
          message: 'Expected JSON response (status 403)',
        }),
      ),
    ).toBe('transient');

    const { makeClient, serverFetch, createMatchedRide } = await createRideHarness();
    const ride = await createMatchedRide();

    const proxyResponses: Array<() => Promise<Response>> = [
      async () =>
        new Response('<html><body><h1>404 Not Found</h1></body></html>', {
          status: 404,
          headers: { 'content-type': 'text/html' },
        }),
      async () =>
        new Response('<html><body><h1>403 Forbidden</h1></body></html>', {
          status: 403,
          headers: { 'content-type': 'text/html' },
        }),
    ];

    let callIndex = 0;
    const proxiedOperator = makeClient('tok_op', async (input, init) => {
      const handler = proxyResponses[callIndex];
      callIndex += 1;
      if (handler) {
        return handler();
      }
      return serverFetch(input, init);
    });

    const queue = createOfflineCommandQueue();
    await queue.enqueue({
      idempotencyKey: 'idem_proxy_html_1',
      sessionId: ride.id,
      kind: 'transition',
      event: 'TRIP_STARTED',
      payload: {},
      createdAt: '2026-12-24T10:05:00Z',
      attempts: 0,
    });

    const first = await flushOfflineQueue(queue, proxiedOperator);
    expect(first.flushed).toBe(0);
    expect(first.remaining).toBe(1);
    expect(first.dropped).toEqual([]);
    expect(first.error).toContain('404');

    const second = await flushOfflineQueue(queue, proxiedOperator);
    expect(second.flushed).toBe(0);
    expect(second.remaining).toBe(1);
    expect(second.dropped).toEqual([]);
    expect(second.error).toContain('403');

    const recovered = await flushOfflineQueue(queue, proxiedOperator);
    expect(recovered).toMatchObject({
      flushed: 1,
      remaining: 0,
      dropped: [],
    });
    expect(recovered.flushedCommands.map((c) => c.idempotencyKey)).toEqual(['idem_proxy_html_1']);
    const updated = await proxiedOperator.getSession(ride.id);
    expect(updated.session.currentState).toBe('InProgress');
  });

  it('treats non-Kinetik JSON 404/403 bodies (REQUEST_FAILED) as transient without dropping queued commands', async () => {
    expect(
      classifyOfflineSyncError(
        new KinetikClientError({
          status: 404,
          code: 'REQUEST_FAILED',
          message: 'Request failed with status 404',
        }),
      ),
    ).toBe('transient');
    expect(
      classifyOfflineSyncError(
        new KinetikClientError({
          status: 403,
          code: 'REQUEST_FAILED',
          message: 'Request failed with status 403',
        }),
      ),
    ).toBe('transient');

    const { makeClient, serverFetch, createMatchedRide } = await createRideHarness();
    const ride = await createMatchedRide();

    const nonKinetikResponses: Array<() => Promise<Response>> = [
      // Standard gateway 404 JSON without Kinetik envelope
      async () => Response.json({ message: 'Not Found' }, { status: 404 }),
      // Proxy JSON with non-Kinetik error string
      async () => Response.json({ error: 'Forbidden by WAF' }, { status: 403 }),
      // Malformed envelope where ok: false and error lacks string code/message
      async () =>
        Response.json({ ok: false, error: { code: 403, detail: 'proxy' } }, { status: 403 }),
      // JSON null error body
      async () => Response.json(null, { status: 404 }),
    ];

    let callIndex = 0;
    const proxiedOperator = makeClient('tok_op', async (input, init) => {
      const handler = nonKinetikResponses[callIndex];
      callIndex += 1;
      if (handler) {
        return handler();
      }
      return serverFetch(input, init);
    });

    // Verify KinetikClient itself throws REQUEST_FAILED for malformed/non-Kinetik JSON
    await expect(proxiedOperator.getSession(ride.id)).rejects.toMatchObject({
      name: 'KinetikClientError',
      status: 404,
      code: 'REQUEST_FAILED',
    });
    await expect(proxiedOperator.getSession(ride.id)).rejects.toMatchObject({
      name: 'KinetikClientError',
      status: 403,
      code: 'REQUEST_FAILED',
    });
    await expect(proxiedOperator.getSession(ride.id)).rejects.toMatchObject({
      name: 'KinetikClientError',
      status: 403,
      code: 'REQUEST_FAILED',
    });
    await expect(proxiedOperator.getSession(ride.id)).rejects.toMatchObject({
      name: 'KinetikClientError',
      status: 404,
      code: 'REQUEST_FAILED',
    });

    // Reset callIndex to run the same responses through flushOfflineQueue
    callIndex = 0;
    const queue = createOfflineCommandQueue();
    await queue.enqueue({
      idempotencyKey: 'idem_proxy_json_1',
      sessionId: ride.id,
      kind: 'transition',
      event: 'TRIP_STARTED',
      payload: {},
      createdAt: '2026-12-24T10:06:00Z',
      attempts: 0,
    });

    for (let i = 0; i < nonKinetikResponses.length; i += 1) {
      const res = await flushOfflineQueue(queue, proxiedOperator);
      expect(res.flushed).toBe(0);
      expect(res.remaining).toBe(1);
      expect(res.dropped).toEqual([]);
      expect(res.error).toContain('failed with status');
    }

    const recovered = await flushOfflineQueue(queue, proxiedOperator);
    expect(recovered).toMatchObject({
      flushed: 1,
      remaining: 0,
      dropped: [],
    });
    expect(recovered.flushedCommands.map((c) => c.idempotencyKey)).toEqual(['idem_proxy_json_1']);
    const updated = await proxiedOperator.getSession(ride.id);
    expect(updated.session.currentState).toBe('InProgress');
  });

  it('still classifies genuine Kinetik 404/403/409 refusals as permanent (except transient conflict codes)', async () => {
    const { makeClient, createMatchedRide } = await createRideHarness();
    const ride = await createMatchedRide();

    const responses: Array<() => Promise<Response>> = [
      async () =>
        Response.json(
          { ok: false, error: { code: 'SESSION_NOT_FOUND', message: 'No such session' } },
          { status: 404 },
        ),
      async () =>
        Response.json(
          { ok: false, error: { code: 'FORBIDDEN', message: 'Actor not allowed' } },
          { status: 403 },
        ),
      async () =>
        Response.json(
          { ok: false, error: { code: 'IDEMPOTENCY_CONFLICT', message: 'Payload mismatch' } },
          { status: 409 },
        ),
      async () =>
        Response.json(
          { ok: false, error: { code: 'TRANSITION_IN_PROGRESS', message: 'Busy' } },
          { status: 409 },
        ),
    ];

    let callIndex = 0;
    const client = makeClient('tok_op', async () => {
      const handler = responses[callIndex];
      callIndex += 1;
      if (!handler) {
        throw new Error('Unexpected call');
      }
      return handler();
    });

    const caught: unknown[] = [];
    for (let i = 0; i < responses.length; i += 1) {
      try {
        await client.dispatchEvent(ride.id, { event: 'TRIP_STARTED' });
      } catch (err) {
        caught.push(err);
      }
    }

    expect(caught).toHaveLength(4);
    expect(classifyOfflineSyncError(caught[0])).toBe('permanent');
    expect(classifyOfflineSyncError(caught[1])).toBe('permanent');
    expect(classifyOfflineSyncError(caught[2])).toBe('permanent');
    expect(classifyOfflineSyncError(caught[3])).toBe('transient');
  });

  it('drops only a permanently refused telemetry command while a following transition for the same session still flushes', async () => {
    const { operator, createMatchedRide } = await createRideHarness();
    const ride = await createMatchedRide();

    const queue = createOfflineCommandQueue();
    // Invalid coordinates trigger a genuine permanent 400 VALIDATION_ERROR on telemetry
    await queue.enqueue({
      idempotencyKey: 'idem_bad_telemetry',
      sessionId: ride.id,
      kind: 'telemetry',
      payload: { coordinates: { lat: 999, lng: -122.4194 }, speedKmh: 25 },
      createdAt: '2026-12-24T10:07:00Z',
      attempts: 0,
    });
    // Subsequent valid transition for the same session must still flush and succeed
    await queue.enqueue({
      idempotencyKey: 'idem_follow_transition',
      sessionId: ride.id,
      kind: 'transition',
      event: 'TRIP_STARTED',
      payload: {},
      createdAt: '2026-12-24T10:07:05Z',
      attempts: 0,
    });

    const result = await flushOfflineQueue(queue, operator);

    expect(result.flushed).toBe(1);
    expect(result.remaining).toBe(0);
    expect(result.error).toBeUndefined();
    expect(result.dropped).toHaveLength(1);
    expect(result.dropped[0]?.command.idempotencyKey).toBe('idem_bad_telemetry');
    expect(result.dropped[0]?.command.kind).toBe('telemetry');
    expect(result.dropped[0]?.code).toBe('VALIDATION_ERROR');
    expect(await queue.list()).toEqual([]);

    const updatedRide = await operator.getSession(ride.id);
    expect(updatedRide.session.currentState).toBe('InProgress');
  });

  it('forwards distinct queued createdAt timestamps as clientTimestamp when flushed together while server receipt timestamp stays authoritative', async () => {
    const { operator, createMatchedRide } = await createRideHarness();
    const ride = await createMatchedRide();

    const queue = createOfflineCommandQueue();
    await queue.enqueue({
      idempotencyKey: 'idem_offline_ts_1',
      sessionId: ride.id,
      kind: 'transition',
      event: 'TRIP_STARTED',
      payload: {},
      createdAt: '2026-12-24T09:50:00Z',
      attempts: 0,
    });
    await queue.enqueue({
      idempotencyKey: 'idem_offline_ts_2',
      sessionId: ride.id,
      kind: 'telemetry',
      payload: { coordinates: DROPOFF, speedKmh: 42 },
      createdAt: '2026-12-24T09:52:30Z',
      attempts: 0,
    });
    await queue.enqueue({
      idempotencyKey: 'idem_offline_ts_3',
      sessionId: ride.id,
      kind: 'transition',
      event: 'TRIP_COMPLETED',
      payload: {},
      createdAt: '2026-12-24T09:55:00Z',
      attempts: 0,
    });

    const result = await flushOfflineQueue(queue, operator);

    expect(result).toMatchObject({
      flushed: 3,
      remaining: 0,
      dropped: [],
    });
    expect(result.flushedCommands.map((c) => c.idempotencyKey)).toEqual([
      'idem_offline_ts_1',
      'idem_offline_ts_2',
      'idem_offline_ts_3',
    ]);

    const { session } = await operator.getSession(ride.id);
    expect(session.currentState).toBe('Completed');

    const startedEntry = session.history.find((entry) => entry.event === 'TRIP_STARTED');
    const completedEntry = session.history.find((entry) => entry.event === 'TRIP_COMPLETED');
    expect(startedEntry?.timestamp).toBe('2026-12-24T10:00:00Z');
    expect(startedEntry?.clientTimestamp).toBe('2026-12-24T09:50:00Z');
    expect(completedEntry?.timestamp).toBe('2026-12-24T10:00:00Z');
    expect(completedEntry?.clientTimestamp).toBe('2026-12-24T09:55:00Z');

    expect(session.latestTelemetry?.timestamp).toBe('2026-12-24T10:00:00Z');
    expect(session.latestTelemetry?.clientTimestamp).toBe('2026-12-24T09:52:30Z');
  });

  it('rejects malformed clientTimestamp with HTTP 400 VALIDATION_ERROR', async () => {
    const { operator, createMatchedRide } = await createRideHarness();
    const ride = await createMatchedRide();

    await expect(
      operator.dispatchEvent(ride.id, {
        event: 'TRIP_STARTED',
        clientTimestamp: 'not-an-iso-timestamp',
      }),
    ).rejects.toMatchObject({
      name: 'KinetikClientError',
      status: 400,
      code: 'VALIDATION_ERROR',
    });

    await expect(
      operator.publishTelemetry(ride.id, {
        coordinates: PICKUP,
        clientTimestamp: '2026-12-24T09:50:00',
      }),
    ).rejects.toMatchObject({
      name: 'KinetikClientError',
      status: 400,
      code: 'VALIDATION_ERROR',
    });
  });

  it('detects Tauri runtime via window.__TAURI_INTERNALS__ without throwing in Node', () => {
    expect(isTauriRuntime()).toBe(false);

    try {
      vi.stubGlobal('window', {});
      expect(isTauriRuntime()).toBe(false);

      vi.stubGlobal('window', { __TAURI_INTERNALS__: {} });
      expect(isTauriRuntime()).toBe(true);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('createTauriOfflineQueueBridge invokes all plugin commands with exact args and null mapping', async () => {
    const cmd: QueuedOperatorCommand = {
      idempotencyKey: 'idem_tauri_1',
      sessionId: 'sess_tauri_1',
      kind: 'transition',
      event: 'TRIP_STARTED',
      payload: { odometer: 120 },
      createdAt: '2026-12-24T10:10:00Z',
      attempts: 0,
    };
    const updatedCmd: QueuedOperatorCommand = {
      ...cmd,
      attempts: 1,
      lastError: '503 Service Unavailable',
    };
    const recoveryStatus: QueueStatus = {
      persistent: true,
      recoveryNotice: {
        recoveredAtMs: 1735050000000,
        backupPath: '/app/data/kinetik_offline_queue.corrupt.1735050000000.json',
        reason: 'corrupt json',
      },
    };
    const cleanStatus: QueueStatus = {
      persistent: false,
      recoveryNotice: null,
    };

    const invokeMock = vi.fn(async (commandName: string, args?: Record<string, unknown>) => {
      switch (commandName) {
        case 'plugin:kinetik|enqueue_command':
          return (args as { command: QueuedOperatorCommand }).command;
        case 'plugin:kinetik|list_commands':
          return [cmd];
        case 'plugin:kinetik|ack_command':
          return true;
        case 'plugin:kinetik|record_command_attempt': {
          const { lastError } = args as { idempotencyKey: string; lastError: string | null };
          return lastError === null ? null : { ...cmd, attempts: 1, lastError };
        }
        case 'plugin:kinetik|clear_commands':
          return 2;
        case 'plugin:kinetik|get_queue_status':
          return recoveryStatus;
        default:
          throw new Error(`Unexpected command: ${commandName}`);
      }
    });

    const bridge = createTauriOfflineQueueBridge(invokeMock as unknown as TauriInvokeFn);

    expect(await bridge.enqueue(cmd)).toEqual(cmd);
    expect(invokeMock).toHaveBeenNthCalledWith(1, 'plugin:kinetik|enqueue_command', {
      command: cmd,
    });

    expect(await bridge.list()).toEqual([cmd]);
    expect(invokeMock).toHaveBeenNthCalledWith(2, 'plugin:kinetik|list_commands');

    expect(await bridge.ack('idem_tauri_1')).toBe(true);
    expect(invokeMock).toHaveBeenNthCalledWith(3, 'plugin:kinetik|ack_command', {
      idempotencyKey: 'idem_tauri_1',
    });

    expect(await bridge.recordAttempt('idem_tauri_1', '503 Service Unavailable')).toEqual(
      updatedCmd,
    );
    expect(invokeMock).toHaveBeenNthCalledWith(4, 'plugin:kinetik|record_command_attempt', {
      idempotencyKey: 'idem_tauri_1',
      lastError: '503 Service Unavailable',
    });

    expect(await bridge.recordAttempt('idem_tauri_missing')).toBeNull();
    expect(invokeMock).toHaveBeenNthCalledWith(5, 'plugin:kinetik|record_command_attempt', {
      idempotencyKey: 'idem_tauri_missing',
      lastError: null,
    });

    expect(await bridge.recordAttempt('idem_tauri_empty', '')).toEqual({
      ...cmd,
      attempts: 1,
      lastError: '',
    });
    expect(invokeMock).toHaveBeenNthCalledWith(6, 'plugin:kinetik|record_command_attempt', {
      idempotencyKey: 'idem_tauri_empty',
      lastError: '',
    });

    expect(await bridge.clear()).toBe(2);
    expect(invokeMock).toHaveBeenNthCalledWith(7, 'plugin:kinetik|clear_commands');

    expect(await bridge.getQueueStatus()).toEqual(recoveryStatus);
    expect(invokeMock).toHaveBeenNthCalledWith(8, 'plugin:kinetik|get_queue_status');

    invokeMock.mockResolvedValueOnce(cleanStatus);
    expect(await bridge.getQueueStatus()).toEqual(cleanStatus);

    // Passes into createOfflineCommandQueue cleanly
    const queue = createOfflineCommandQueue(bridge);
    expect(await queue.list()).toEqual([cmd]);
  });

  it('returns empty flushedCommands on an empty queue', async () => {
    const { operator } = await createRideHarness();
    const queue = createOfflineCommandQueue();

    const result = await flushOfflineQueue(queue, operator);

    expect(result).toEqual({
      flushed: 0,
      flushedCommands: [],
      remaining: 0,
      dropped: [],
    });
  });

  it('returns all flushed commands in exact FIFO order on a full flush', async () => {
    const { operator, createMatchedRide } = await createRideHarness();
    const ride = await createMatchedRide();
    const queue = createOfflineCommandQueue();

    const cmd1: QueuedOperatorCommand = {
      idempotencyKey: 'idem_full_1',
      sessionId: ride.id,
      kind: 'transition',
      event: 'TRIP_STARTED',
      payload: { odometer: 100 },
      createdAt: '2026-12-24T10:20:00Z',
      attempts: 0,
    };
    const cmd2: QueuedOperatorCommand = {
      idempotencyKey: 'idem_full_2',
      sessionId: ride.id,
      kind: 'telemetry',
      payload: { coordinates: PICKUP, speedKmh: 35 },
      createdAt: '2026-12-24T10:20:10Z',
      attempts: 0,
    };
    const cmd3: QueuedOperatorCommand = {
      idempotencyKey: 'idem_full_3',
      sessionId: ride.id,
      kind: 'transition',
      event: 'TRIP_COMPLETED',
      payload: { odometer: 112 },
      createdAt: '2026-12-24T10:20:20Z',
      attempts: 0,
    };

    await queue.enqueue(cmd1);
    await queue.enqueue(cmd2);
    await queue.enqueue(cmd3);

    const result = await flushOfflineQueue(queue, operator);

    expect(result.flushed).toBe(3);
    expect(result.flushedCommands).toHaveLength(result.flushed);
    expect(result.flushedCommands).toEqual([cmd1, cmd2, cmd3]);
    expect(result.remaining).toBe(0);
    expect(result.dropped).toEqual([]);
    expect(result.error).toBeUndefined();
  });

  it('excludes permanently dropped commands from flushedCommands during mixed flush + permanent drop', async () => {
    const { customer, operator, createMatchedRide } = await createRideHarness();
    const rideA = await createMatchedRide();
    const rideB = await createMatchedRide();

    // Cancel Ride A so its queued commands hit permanent 422 ILLEGAL_TRANSITION
    await customer.dispatchEvent(rideA.id, { event: 'CANCEL' });

    const queue = createOfflineCommandQueue();
    const rideBStart: QueuedOperatorCommand = {
      idempotencyKey: 'idem_mix_b_start',
      sessionId: rideB.id,
      kind: 'transition',
      event: 'TRIP_STARTED',
      payload: {},
      createdAt: '2026-12-24T10:21:00Z',
      attempts: 0,
    };
    const rideAStart: QueuedOperatorCommand = {
      idempotencyKey: 'idem_mix_a_start',
      sessionId: rideA.id,
      kind: 'transition',
      event: 'TRIP_STARTED',
      payload: {},
      createdAt: '2026-12-24T10:21:05Z',
      attempts: 0,
    };
    const rideBComplete: QueuedOperatorCommand = {
      idempotencyKey: 'idem_mix_b_complete',
      sessionId: rideB.id,
      kind: 'transition',
      event: 'TRIP_COMPLETED',
      payload: {},
      createdAt: '2026-12-24T10:21:10Z',
      attempts: 0,
    };

    await queue.enqueue(rideBStart);
    await queue.enqueue(rideAStart);
    await queue.enqueue(rideBComplete);

    const result = await flushOfflineQueue(queue, operator);

    expect(result.flushed).toBe(2);
    expect(result.flushedCommands).toHaveLength(result.flushed);
    expect(result.flushedCommands).toEqual([rideBStart, rideBComplete]);
    expect(result.dropped.map((entry) => entry.command.idempotencyKey)).toEqual([
      'idem_mix_a_start',
    ]);
    expect(result.remaining).toBe(0);
    expect(result.error).toBeUndefined();
  });

  it('returns flushed commands prior to a transient error in exact FIFO order on partial flush', async () => {
    const { makeClient, serverFetch, createMatchedRide } = await createRideHarness();
    const ride = await createMatchedRide();

    let callCount = 0;
    const flakyOperator = makeClient('tok_op', async (input, init) => {
      callCount += 1;
      // Succeed on first 2 commands, fail transiently on 3rd
      if (callCount === 3) {
        return Response.json(
          { ok: false, error: { code: 'SERVICE_UNAVAILABLE', message: 'Upstream busy' } },
          { status: 503 },
        );
      }
      return serverFetch(input, init);
    });

    const queue = createOfflineCommandQueue();
    const cmd1: QueuedOperatorCommand = {
      idempotencyKey: 'idem_partial_1',
      sessionId: ride.id,
      kind: 'transition',
      event: 'TRIP_STARTED',
      payload: {},
      createdAt: '2026-12-24T10:22:00Z',
      attempts: 0,
    };
    const cmd2: QueuedOperatorCommand = {
      idempotencyKey: 'idem_partial_2',
      sessionId: ride.id,
      kind: 'telemetry',
      payload: { coordinates: PICKUP, speedKmh: 20 },
      createdAt: '2026-12-24T10:22:05Z',
      attempts: 0,
    };
    const cmd3: QueuedOperatorCommand = {
      idempotencyKey: 'idem_partial_3',
      sessionId: ride.id,
      kind: 'transition',
      event: 'TRIP_COMPLETED',
      payload: {},
      createdAt: '2026-12-24T10:22:10Z',
      attempts: 0,
    };

    await queue.enqueue(cmd1);
    await queue.enqueue(cmd2);
    await queue.enqueue(cmd3);

    const partial = await flushOfflineQueue(queue, flakyOperator);
    expect(partial.flushed).toBe(2);
    expect(partial.flushedCommands).toHaveLength(partial.flushed);
    expect(partial.flushedCommands).toEqual([cmd1, cmd2]);
    expect(partial.remaining).toBe(1);
    expect(partial.dropped).toEqual([]);
    expect(partial.error).toBe('Upstream busy');

    // Subsequent flush finishes the remaining command
    const remainder = await flushOfflineQueue(queue, flakyOperator);
    expect(remainder.flushed).toBe(1);
    expect(remainder.flushedCommands).toHaveLength(1);
    expect(remainder.flushedCommands[0]?.idempotencyKey).toBe('idem_partial_3');
    expect(remainder.flushedCommands[0]?.attempts).toBe(1);
    expect(remainder.remaining).toBe(0);
  });

  it('clones commands into flushedCommands so caller mutations do not alias queue references', async () => {
    const { operator, createMatchedRide } = await createRideHarness();
    const ride = await createMatchedRide();

    const storedCommand: QueuedOperatorCommand = {
      idempotencyKey: 'idem_clone_1',
      sessionId: ride.id,
      kind: 'transition',
      event: 'TRIP_STARTED',
      payload: { note: 'original' },
      createdAt: '2026-12-24T10:23:00Z',
      attempts: 0,
    };

    // Custom queue returning the live object reference directly without cloning in list()
    const backingStore: QueuedOperatorCommand[] = [storedCommand];
    const nonCloningQueue = createOfflineCommandQueue({
      enqueue: async (c) => {
        backingStore.push(c);
        return c;
      },
      list: async () => backingStore,
      ack: async (key) => {
        const idx = backingStore.findIndex((c) => c.idempotencyKey === key);
        if (idx >= 0) {
          backingStore.splice(idx, 1);
          return true;
        }
        return false;
      },
      recordAttempt: async () => null,
      clear: async () => 0,
    });

    const result = await flushOfflineQueue(nonCloningQueue, operator);
    expect(result.flushed).toBe(1);
    expect(result.flushedCommands).toHaveLength(1);

    // Mutate the returned flushed command and its payload
    const returned = result.flushedCommands[0];
    expect(returned).toBeDefined();
    if (returned) {
      returned.event = 'MUTATED_EVENT';
      returned.payload.note = 'mutated';
    }

    // Original command reference must remain untouched
    expect(storedCommand.event).toBe('TRIP_STARTED');
    expect(storedCommand.payload.note).toBe('original');
  });

  async function createNoShowRideHarness() {
    const storage = new MemoryStorageAdapter();
    const payments = new MemoryPaymentAdapter({
      now: () => '2026-12-24T10:00:00Z',
      autoIncrementAuthorization: true,
    });
    const eventBus = new MemoryEventBusAdapter();
    const users: Record<string, KinetikAuthContext> = {
      tok_admin: { userId: 'u_admin', role: 'admin', tenantId: TENANT_ID },
      tok_cust: { userId: 'u_cust', role: 'customer', tenantId: TENANT_ID },
      tok_op: { userId: 'u_op', role: 'operator', tenantId: TENANT_ID },
    };
    let seq = 0;

    const server = createKinetikServer({
      storage,
      payments,
      eventBus,
      now: () => '2026-12-24T10:00:00Z',
      generateId: (prefix) => `${prefix}_${++seq}`,
      auth: {
        verifyRequest: (req) => {
          const token = req.headers.get('Authorization')?.replace('Bearer ', '');
          return token ? (users[token] ?? null) : null;
        },
      },
    });

    const serverFetch: FetchLike = async (input, init) => server.fetch(new Request(input, init));
    const makeClient = (token: string) =>
      createKinetikClient({
        baseUrl: 'https://kinetik.test',
        tenantId: TENANT_ID,
        getAuthToken: () => token,
        fetch: serverFetch,
      });

    const admin = makeClient('tok_admin');
    const customer = makeClient('tok_cust');
    const operator = makeClient('tok_op');

    const nsProduct: OnDemandService = {
      ...product,
      id: 'prod_ns_ride',
      slug: 'ns-ride',
      defaultWorkflowId: 'wf_ns_ride',
      fulfillmentConfig: {
        ...product.fulfillmentConfig,
        cancellationPolicy: {
          freeWindowSeconds: 120,
          feeMinor: 500,
          noShowFeeMinor: 500,
          noShowWaitSeconds: 300,
        },
      },
    };
    const nsWorkflow: CheckoutWorkflow = {
      ...workflow,
      id: 'wf_ns_ride',
      states: {
        ...workflow.states,
        Matched: {
          id: 'Matched',
          label: 'Matched',
          terminal: false,
          uiStepSchema: { stepType: 'live_fulfillment' },
          transitions: [
            {
              event: 'ARRIVE',
              target: 'Arrived',
              allowedActors: ['operator'],
            },
            {
              event: 'TRIP_STARTED',
              target: 'InProgress',
              allowedActors: ['operator'],
            },
            {
              event: 'CANCEL',
              target: 'Cancelled',
              allowedActors: ['customer', 'operator'],
              effects: [{ type: 'RELEASE_PAYMENT_HOLD' }],
            },
          ],
        },
        Arrived: {
          id: 'Arrived',
          label: 'Arrived',
          terminal: false,
          uiStepSchema: { stepType: 'live_fulfillment' },
          transitions: [
            {
              event: 'NO_SHOW',
              target: 'NoShow',
              allowedActors: ['operator'],
              effects: [
                {
                  type: 'APPLY_CANCELLATION_POLICY',
                  params: { mode: 'no_show', onEarlyNoShow: 'reject' },
                },
              ],
            },
            {
              event: 'TRIP_STARTED',
              target: 'InProgress',
              allowedActors: ['operator'],
            },
          ],
        },
        NoShow: {
          id: 'NoShow',
          label: 'No Show',
          terminal: true,
          uiStepSchema: { stepType: 'post_fulfillment' },
          transitions: [],
        },
      },
    };

    await admin.admin.upsertProduct(nsProduct);
    await admin.admin.upsertRuleSet(ruleSet);
    await admin.admin.upsertWorkflow(nsWorkflow);

    const createMatchedRide = async () => {
      const { quote } = await customer.createQuote({
        productSlug: 'ns-ride',
        inputs: { origin: PICKUP, destination: DROPOFF, vehicleTier: 'standard' },
      });
      const created = await customer.createSession({ quoteId: quote.id });
      await customer.dispatchEvent(created.session.id, {
        event: 'AUTHORIZE',
        payload: { paymentMethodId: 'pm_card' },
      });
      const matched = await operator.dispatchEvent(created.session.id, {
        event: 'ACCEPT_DISPATCH',
      });
      return matched.session;
    };

    return { operator, createMatchedRide };
  }

  it('drops only NO_SHOW on NO_SHOW_WAIT_NOT_ELAPSED when later transitions for the same session are queued', async () => {
    const { operator, createMatchedRide } = await createNoShowRideHarness();
    const ride = await createMatchedRide();

    const queue = createOfflineCommandQueue();
    await queue.enqueue({
      idempotencyKey: 'idem_ns_arrive',
      sessionId: ride.id,
      kind: 'transition',
      event: 'ARRIVE',
      payload: {},
      createdAt: '2026-12-24T10:00:00Z',
      attempts: 0,
    });
    await queue.enqueue({
      idempotencyKey: 'idem_ns_reject',
      sessionId: ride.id,
      kind: 'transition',
      event: 'NO_SHOW',
      payload: {},
      createdAt: '2026-12-24T10:00:01Z',
      attempts: 0,
    });
    await queue.enqueue({
      idempotencyKey: 'idem_ns_start',
      sessionId: ride.id,
      kind: 'transition',
      event: 'TRIP_STARTED',
      payload: {},
      createdAt: '2026-12-24T10:00:10Z',
      attempts: 0,
    });
    await queue.enqueue({
      idempotencyKey: 'idem_ns_complete',
      sessionId: ride.id,
      kind: 'transition',
      event: 'TRIP_COMPLETED',
      payload: {},
      createdAt: '2026-12-24T10:05:00Z',
      attempts: 0,
    });

    const result = await flushOfflineQueue(queue, operator);

    expect(result.flushed).toBe(3);
    expect(result.flushedCommands.map((c) => c.idempotencyKey)).toEqual([
      'idem_ns_arrive',
      'idem_ns_start',
      'idem_ns_complete',
    ]);
    expect(result.dropped).toHaveLength(1);
    expect(result.dropped[0]?.command.idempotencyKey).toBe('idem_ns_reject');
    expect(result.dropped[0]?.code).toBe('NO_SHOW_WAIT_NOT_ELAPSED');
    expect(result.remaining).toBe(0);
    expect(result.error).toBeUndefined();
    expect((await operator.getSession(ride.id)).session.currentState).toBe('Completed');
  });

  it('drops a refused NO_SHOW and never re-sends it when no later transition exists for that session', async () => {
    const { operator, createMatchedRide } = await createNoShowRideHarness();
    const ride = await createMatchedRide();

    const queue = createOfflineCommandQueue();
    await queue.enqueue({
      idempotencyKey: 'idem_ns_only_arrive',
      sessionId: ride.id,
      kind: 'transition',
      event: 'ARRIVE',
      payload: {},
      createdAt: '2026-12-24T10:00:00Z',
      attempts: 0,
    });
    await queue.enqueue({
      idempotencyKey: 'idem_ns_only_reject',
      sessionId: ride.id,
      kind: 'transition',
      event: 'NO_SHOW',
      payload: {},
      createdAt: '2026-12-24T10:00:01Z',
      attempts: 0,
    });

    const result = await flushOfflineQueue(queue, operator);

    expect(result.flushed).toBe(1);
    expect(result.flushedCommands.map((c) => c.idempotencyKey)).toEqual(['idem_ns_only_arrive']);
    expect(result.dropped).toHaveLength(1);
    expect(result.dropped[0]?.command.idempotencyKey).toBe('idem_ns_only_reject');
    expect(result.dropped[0]?.code).toBe('NO_SHOW_WAIT_NOT_ELAPSED');
    expect(result.dropped[0]?.message).toContain('wait window');
    expect(result.remaining).toBe(0);
    expect(result.error).toBeUndefined();
    expect(await queue.list()).toEqual([]);

    // A later sync must not fire the refused no-show by itself.
    const dispatchSpy = vi.spyOn(operator, 'dispatchEvent');
    const second = await flushOfflineQueue(queue, operator);
    expect(second.flushed).toBe(0);
    expect(second.dropped).toEqual([]);
    expect(second.remaining).toBe(0);
    expect(dispatchSpy).not.toHaveBeenCalled();
    dispatchSpy.mockRestore();
    expect((await operator.getSession(ride.id)).session.currentState).toBe('Arrived');
  });

  it('sends queued telemetry of the same session in the same flush after a refused NO_SHOW', async () => {
    const { operator, createMatchedRide } = await createNoShowRideHarness();
    const rideA = await createMatchedRide();
    const rideB = await createMatchedRide();

    const queue = createOfflineCommandQueue();
    await queue.enqueue({
      idempotencyKey: 'idem_ns_def_a_arrive',
      sessionId: rideA.id,
      kind: 'transition',
      event: 'ARRIVE',
      payload: {},
      createdAt: '2026-12-24T10:00:00Z',
      attempts: 0,
    });
    await queue.enqueue({
      idempotencyKey: 'idem_ns_def_a_reject',
      sessionId: rideA.id,
      kind: 'transition',
      event: 'NO_SHOW',
      payload: {},
      createdAt: '2026-12-24T10:00:01Z',
      attempts: 0,
    });
    await queue.enqueue({
      idempotencyKey: 'idem_ns_def_a_gps',
      sessionId: rideA.id,
      kind: 'telemetry',
      payload: { coordinates: PICKUP, speedKmh: 0 },
      createdAt: '2026-12-24T10:00:05Z',
      attempts: 0,
    });
    await queue.enqueue({
      idempotencyKey: 'idem_ns_def_b_start',
      sessionId: rideB.id,
      kind: 'transition',
      event: 'TRIP_STARTED',
      payload: {},
      createdAt: '2026-12-24T10:00:06Z',
      attempts: 0,
    });

    const result = await flushOfflineQueue(queue, operator);

    expect(result.flushed).toBe(3);
    expect(result.flushedCommands.map((c) => c.idempotencyKey)).toEqual([
      'idem_ns_def_a_arrive',
      'idem_ns_def_a_gps',
      'idem_ns_def_b_start',
    ]);
    expect(result.dropped.map((entry) => [entry.command.idempotencyKey, entry.code])).toEqual([
      ['idem_ns_def_a_reject', 'NO_SHOW_WAIT_NOT_ELAPSED'],
    ]);
    expect(result.remaining).toBe(0);
    expect(result.error).toBeUndefined();
    expect(await queue.list()).toEqual([]);
    expect((await operator.getSession(rideA.id)).session.currentState).toBe('Arrived');
    expect((await operator.getSession(rideB.id)).session.currentState).toBe('InProgress');
  });
});
