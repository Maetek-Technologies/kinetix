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
import { createKinetikServer } from '@maetek/kinetik-server';
import { describe, expect, it } from 'vitest';
import {
  type FetchLike,
  type StreamConnectionState,
  createKinetikClient,
  subscribeToSessionStream,
} from '../src/index';

function makeSnapshotFrame(id: string, state: string): string {
  const event: KinetikStreamEvent = {
    id,
    type: 'session.snapshot',
    tenantId: 'tnt_test',
    sessionId: 'sess_1',
    timestamp: '2026-12-24T16:00:00Z',
    data: { state },
  };
  return `id: ${id}\nevent: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`;
}

describe('subscribeToSessionStream idle watchdog', () => {
  it('reconnects automatically when an open SSE stream goes silent past idleTimeoutMs', async () => {
    const encoder = new TextEncoder();
    const states: StreamConnectionState[] = [];
    const receivedEvents: KinetikStreamEvent[] = [];
    const seenLastEventIds: Array<string | null> = [];
    let fetchCalls = 0;
    let firstStreamAborted = false;

    let resolveSecondSnapshot: (() => void) | null = null;
    const secondSnapshotArrived = new Promise<void>((resolve) => {
      resolveSecondSnapshot = resolve;
    });

    const fetchImpl: FetchLike = async (_input, init) => {
      fetchCalls += 1;
      const attempt = fetchCalls;
      const reqHeaders = new Headers(init?.headers);
      seenLastEventIds.push(reqHeaders.get('Last-Event-ID'));

      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          if (attempt === 1) {
            controller.enqueue(encoder.encode(makeSnapshotFrame('evt_snap_1', 'Searching')));
            // Stream stays open and goes silent (half-open proxy drop).
            init?.signal?.addEventListener(
              'abort',
              () => {
                firstStreamAborted = true;
                try {
                  controller.error(new DOMException('The operation was aborted.', 'AbortError'));
                } catch {
                  // stream already closed
                }
              },
              { once: true },
            );
            return;
          }

          controller.enqueue(encoder.encode(makeSnapshotFrame('evt_snap_2', 'DriverAssigned')));
          init?.signal?.addEventListener(
            'abort',
            () => {
              try {
                controller.close();
              } catch {
                // stream already closed
              }
            },
            { once: true },
          );
        },
      });

      return new Response(stream, {
        status: 200,
        headers: { 'Content-Type': 'text/event-stream' },
      });
    };

    const sub = subscribeToSessionStream({
      url: 'https://kinetik.test/v1/checkout/sessions/sess_1/stream',
      fetchImpl,
      buildHeaders: async () => ({ Authorization: 'Bearer tok_1' }),
      options: {
        idleTimeoutMs: 35,
        initialRetryDelayMs: 10,
        maxRetryDelayMs: 20,
        onStateChange: (state) => states.push(state),
        onEvent: (event) => {
          receivedEvents.push(event);
          if (receivedEvents.length === 2) {
            resolveSecondSnapshot?.();
          }
        },
      },
    });

    await Promise.race([
      secondSnapshotArrived,
      new Promise((resolve) => setTimeout(resolve, 3000)),
    ]);

    const statesBeforeClose = [...states];
    const abortedBeforeClose = firstStreamAborted;
    sub.close();
    await sub.done;

    expect(abortedBeforeClose).toBe(true);
    expect(fetchCalls).toBe(2);
    expect(seenLastEventIds).toEqual([null, 'evt_snap_1']);
    expect(receivedEvents.map((e) => e.id)).toEqual(['evt_snap_1', 'evt_snap_2']);
    expect(statesBeforeClose).toEqual(['connecting', 'open', 'reconnecting', 'open']);
    expect(states[states.length - 1]).toBe('closed');
  });

  it('reconnects even when a silent ReadableStream ignores request signal abort', async () => {
    const encoder = new TextEncoder();
    const states: StreamConnectionState[] = [];
    const receivedEvents: KinetikStreamEvent[] = [];
    let fetchCalls = 0;
    let firstStreamCancelled = false;

    let resolveSecondSnapshot: (() => void) | null = null;
    const secondSnapshotArrived = new Promise<void>((resolve) => {
      resolveSecondSnapshot = resolve;
    });

    const fetchImpl: FetchLike = async () => {
      fetchCalls += 1;
      const attempt = fetchCalls;

      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          const id = attempt === 1 ? 'evt_snap_1' : 'evt_snap_2';
          controller.enqueue(encoder.encode(makeSnapshotFrame(id, 'Searching')));
          // Intentionally does NOT attach to init.signal
        },
        cancel() {
          if (attempt === 1) {
            firstStreamCancelled = true;
          }
        },
      });

      return new Response(stream, {
        status: 200,
        headers: { 'Content-Type': 'text/event-stream' },
      });
    };

    const sub = subscribeToSessionStream({
      url: 'https://kinetik.test/v1/checkout/sessions/sess_1/stream',
      fetchImpl,
      buildHeaders: async () => ({ Authorization: 'Bearer tok_1' }),
      options: {
        idleTimeoutMs: 35,
        initialRetryDelayMs: 10,
        maxRetryDelayMs: 20,
        onStateChange: (state) => states.push(state),
        onEvent: (event) => {
          receivedEvents.push(event);
          if (receivedEvents.length === 2) {
            resolveSecondSnapshot?.();
          }
        },
      },
    });

    await Promise.race([
      secondSnapshotArrived,
      new Promise((resolve) => setTimeout(resolve, 3000)),
    ]);

    const statesBeforeClose = [...states];
    sub.close();
    await sub.done;

    expect(firstStreamCancelled).toBe(true);
    expect(fetchCalls).toBe(2);
    expect(receivedEvents.map((e) => e.id)).toEqual(['evt_snap_1', 'evt_snap_2']);
    expect(statesBeforeClose).toEqual(['connecting', 'open', 'reconnecting', 'open']);
    expect(states[states.length - 1]).toBe('closed');
  });

  it('stays open without reconnecting while : keep-alive comments arrive within idleTimeoutMs', async () => {
    const encoder = new TextEncoder();
    const states: StreamConnectionState[] = [];
    const receivedEvents: KinetikStreamEvent[] = [];
    let fetchCalls = 0;
    let heartbeatTimer: ReturnType<typeof setInterval> | null = null;

    const fetchImpl: FetchLike = async (_input, init) => {
      fetchCalls += 1;
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(encoder.encode(makeSnapshotFrame('evt_snap_1', 'Searching')));
          heartbeatTimer = setInterval(() => {
            try {
              controller.enqueue(encoder.encode(': keep-alive\n\n'));
            } catch {
              if (heartbeatTimer !== null) {
                clearInterval(heartbeatTimer);
                heartbeatTimer = null;
              }
            }
          }, 20);

          init?.signal?.addEventListener(
            'abort',
            () => {
              if (heartbeatTimer !== null) {
                clearInterval(heartbeatTimer);
                heartbeatTimer = null;
              }
              try {
                controller.close();
              } catch {
                // stream already closed
              }
            },
            { once: true },
          );
        },
        cancel() {
          if (heartbeatTimer !== null) {
            clearInterval(heartbeatTimer);
            heartbeatTimer = null;
          }
        },
      });

      return new Response(stream, {
        status: 200,
        headers: { 'Content-Type': 'text/event-stream' },
      });
    };

    const sub = subscribeToSessionStream({
      url: 'https://kinetik.test/v1/checkout/sessions/sess_1/stream',
      fetchImpl,
      buildHeaders: async () => ({ Authorization: 'Bearer tok_1' }),
      options: {
        idleTimeoutMs: 150,
        initialRetryDelayMs: 10,
        maxRetryDelayMs: 20,
        onStateChange: (state) => states.push(state),
        onEvent: (event) => receivedEvents.push(event),
      },
    });

    try {
      // Wait > 2x idleTimeoutMs while heartbeats arrive every 20ms
      await new Promise((resolve) => setTimeout(resolve, 320));
    } finally {
      if (heartbeatTimer !== null) {
        clearInterval(heartbeatTimer);
        heartbeatTimer = null;
      }
      sub.close();
      await sub.done;
    }

    expect(fetchCalls).toBe(1);
    expect(receivedEvents.map((e) => e.id)).toEqual(['evt_snap_1']);
    expect(states).toEqual(['connecting', 'open', 'closed']);
  });

  it('disables the idle watchdog when idleTimeoutMs is 0', async () => {
    const encoder = new TextEncoder();
    const states: StreamConnectionState[] = [];
    let fetchCalls = 0;

    const fetchImpl: FetchLike = async (_input, init) => {
      fetchCalls += 1;
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(encoder.encode(makeSnapshotFrame('evt_snap_1', 'Searching')));
          init?.signal?.addEventListener(
            'abort',
            () => {
              try {
                controller.close();
              } catch {
                // stream already closed
              }
            },
            { once: true },
          );
        },
      });

      return new Response(stream, {
        status: 200,
        headers: { 'Content-Type': 'text/event-stream' },
      });
    };

    const sub = subscribeToSessionStream({
      url: 'https://kinetik.test/v1/checkout/sessions/sess_1/stream',
      fetchImpl,
      buildHeaders: async () => ({ Authorization: 'Bearer tok_1' }),
      options: {
        idleTimeoutMs: 0,
        initialRetryDelayMs: 5,
        onStateChange: (state) => states.push(state),
        onEvent: () => {},
      },
    });

    await new Promise((resolve) => setTimeout(resolve, 60));
    sub.close();
    await sub.done;

    expect(fetchCalls).toBe(1);
    expect(states).toEqual(['connecting', 'open', 'closed']);
  });

  it('keeps client session and tenant streams open end-to-end with server sseKeepAliveMs heartbeats', async () => {
    const tenantId = 'tnt_e2e_hb';
    const storage = new MemoryStorageAdapter();
    const payments = new MemoryPaymentAdapter();
    const eventBus = new MemoryEventBusAdapter();

    await storage.saveRuleSet(
      tenantId,
      validateRuleSet({
        id: 'rs_1',
        tenantId,
        name: 'Base',
        version: 1,
        currency: 'USD',
        roundingMode: 'half_even',
        rules: [
          {
            id: 'r1',
            name: 'Base',
            phase: 'base_rate',
            priority: 1,
            enabled: true,
            conditions: {},
            actions: [{ type: 'add_fixed', code: 'BASE', label: 'Base', amountMinor: 500 }],
          },
        ],
      }),
    );
    await storage.saveProduct(
      tenantId,
      validateProduct({
        id: 'prod_1',
        tenantId,
        slug: 'ride',
        name: 'Ride',
        archetype: 'digital',
        baseCurrency: 'USD',
        defaultRuleSetId: 'rs_1',
        defaultWorkflowId: 'wf_1',
        active: true,
        inputSchema: { type: 'object', properties: {} },
        fulfillmentConfig: { deliveryMethod: 'download' },
      }),
    );
    await storage.saveWorkflow(
      tenantId,
      validateWorkflow({
        id: 'wf_1',
        tenantId,
        name: 'Ride',
        version: 1,
        initialState: 'Open',
        states: {
          Open: {
            id: 'Open',
            label: 'Open',
            terminal: true,
            uiStepSchema: { stepType: 'receipt' },
          },
        },
      }),
    );

    const server = createKinetikServer({
      storage,
      payments,
      eventBus,
      sseKeepAliveMs: 20,
      auth: {
        verifyRequest: () => ({ userId: 'u_admin', role: 'admin', tenantId }),
      },
    });

    let streamFetchCount = 0;
    const serverFetch: FetchLike = async (input, init) => {
      const req = new Request(input, init);
      if (req.url.endsWith('/stream')) {
        streamFetchCount += 1;
      }
      return server.fetch(req);
    };

    const client = createKinetikClient({
      baseUrl: 'https://kinetik.test',
      tenantId,
      getAuthToken: () => 'tok_admin',
      fetch: serverFetch,
    });

    const quote = await client.createQuote({ productSlug: 'ride' });
    const created = await client.createSession({ quoteId: quote.quote.id });

    const sessionStates: StreamConnectionState[] = [];
    const tenantStates: StreamConnectionState[] = [];
    const sessionSub = client.subscribeSession(created.session.id, {
      idleTimeoutMs: 150,
      initialRetryDelayMs: 10,
      onStateChange: (s) => sessionStates.push(s),
      onEvent: () => {},
    });
    const tenantSub = client.subscribeTenantEvents({
      idleTimeoutMs: 150,
      initialRetryDelayMs: 10,
      onStateChange: (s) => tenantStates.push(s),
      onEvent: () => {},
    });

    await new Promise((resolve) => setTimeout(resolve, 320));

    sessionSub.close();
    tenantSub.close();
    await Promise.all([sessionSub.done, tenantSub.done]);

    expect(streamFetchCount).toBe(2);
    expect(sessionStates).toEqual(['connecting', 'open', 'closed']);
    expect(tenantStates).toEqual(['connecting', 'open', 'closed']);
  });
});

describe('reconnect after the server ends a stream with stream.auth_expired', () => {
  it('asks the token getter again, keeps the last real event id and delivers the notice', async () => {
    const encoder = new TextEncoder();
    const seen: Array<{ authorization: string | null; lastEventId: string | null }> = [];
    const received: KinetikStreamEvent[] = [];
    const states: StreamConnectionState[] = [];
    let tokenCalls = 0;
    let fetchCalls = 0;
    let finish: (() => void) | null = null;
    const secondOpen = new Promise<void>((resolve) => {
      finish = resolve;
    });

    const notice: KinetikStreamEvent = {
      id: 'evt_notice',
      type: 'stream.auth_expired',
      tenantId: 'tnt_test',
      sessionId: '*',
      timestamp: '2026-12-24T16:00:00Z',
      data: { reason: 'expired' },
    };

    const fetchImpl: FetchLike = async (_input, init) => {
      fetchCalls += 1;
      const attempt = fetchCalls;
      const headers = new Headers(init?.headers);
      seen.push({
        authorization: headers.get('Authorization'),
        lastEventId: headers.get('Last-Event-ID'),
      });
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          if (attempt === 1) {
            controller.enqueue(encoder.encode(makeSnapshotFrame('evt_real_7', 'Searching')));
            // Stream-level frame: no SSE id line, then the server closes.
            controller.enqueue(
              encoder.encode(`event: ${notice.type}\ndata: ${JSON.stringify(notice)}\n\n`),
            );
            controller.close();
            return;
          }
          controller.enqueue(encoder.encode(makeSnapshotFrame('evt_real_8', 'Assigned')));
          finish?.();
          init?.signal?.addEventListener('abort', () => controller.close(), { once: true });
        },
      });
      return new Response(stream, {
        status: 200,
        headers: { 'Content-Type': 'text/event-stream' },
      });
    };

    const client = createKinetikClient({
      baseUrl: 'http://kinetik.test',
      fetch: fetchImpl,
      getAuthToken: () => {
        tokenCalls += 1;
        return `token_${tokenCalls}`;
      },
    });
    const subscription = client.subscribeTenantEvents({
      initialRetryDelayMs: 5,
      onEvent: (event) => received.push(event),
      onStateChange: (state) => states.push(state),
    });

    await secondOpen;
    await new Promise((resolve) => setTimeout(resolve, 10));
    subscription.close();
    await subscription.done;

    expect(seen).toEqual([
      { authorization: 'Bearer token_1', lastEventId: null },
      { authorization: 'Bearer token_2', lastEventId: 'evt_real_7' },
    ]);
    expect(received.map((event) => event.type)).toEqual([
      'session.snapshot',
      'stream.auth_expired',
      'session.snapshot',
    ]);
    expect(states).toEqual(['connecting', 'open', 'reconnecting', 'open', 'closed']);
  });
});
