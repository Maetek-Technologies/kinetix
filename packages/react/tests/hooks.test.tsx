import {
  MemoryEventBusAdapter,
  MemoryPaymentAdapter,
  MemoryStorageAdapter,
} from '@maetek/kinetik-adapter-memory';
import {
  type FetchLike,
  KinetikClientError,
  type StreamSessionOptions,
  type StreamTenantEventsOptions,
  createKinetikClient,
} from '@maetek/kinetik-client';
import type {
  CheckoutWorkflow,
  GeoPoint,
  GeoPolygon,
  KinetikStreamEvent,
  OnDemandService,
  RuleSet,
  SessionMetadataValue,
} from '@maetek/kinetik-core';
import { type KinetikAuthContext, createKinetikServer } from '@maetek/kinetik-server';
import { act, cleanup, renderHook, waitFor } from '@testing-library/react';
import type { ReactNode } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  KinetikProvider,
  useCheckoutSession,
  useCheckoutSessions,
  useOperatorEvents,
  useProduct,
  useQuote,
  useTenantEvents,
} from '../src/index';

afterEach(() => {
  cleanup();
});

const TENANT_ID = 'tnt_react_test';
const GEOFENCE: GeoPolygon = [
  { lat: 37.7, lng: -122.52 },
  { lat: 37.7, lng: -122.36 },
  { lat: 37.82, lng: -122.36 },
  { lat: 37.82, lng: -122.52 },
];
const PICKUP: GeoPoint = { lat: 37.7749, lng: -122.4194 };
const DROPOFF: GeoPoint = { lat: 37.7897, lng: -122.4014 };
const OUTSIDE: GeoPoint = { lat: 37.6213, lng: -122.379 };

const product: OnDemandService = {
  id: 'prod_ride',
  tenantId: TENANT_ID,
  slug: 'metroride-standard',
  name: 'MetroRide Standard',
  version: 1,
  archetype: 'on_demand_service',
  baseCurrency: 'USD',
  defaultRuleSetId: 'rs_ride',
  defaultWorkflowId: 'wf_ride',
  active: true,
  inputSchema: {
    type: 'object',
    required: ['origin', 'destination', 'vehicleTier'],
    properties: {
      origin: { type: 'object', format: 'coordinates', properties: {} },
      destination: { type: 'object', format: 'coordinates', properties: {} },
      vehicleTier: { type: 'string', enum: ['standard', 'xl'] },
    },
  },
  fulfillmentConfig: {
    requiresOperatorMatch: true,
    requiresOriginDestination: true,
    supportsLiveMetering: true,
    serviceTiers: [
      { code: 'standard', label: 'Standard', capacity: 4 },
      { code: 'xl', label: 'XL', capacity: 6 },
    ],
  },
};

const ruleSet: RuleSet = {
  id: 'rs_ride',
  tenantId: TENANT_ID,
  name: 'Pricing',
  version: 1,
  currency: 'USD',
  roundingMode: 'half_even',
  rules: [
    {
      id: 'elig_pickup',
      name: 'Pickup geofence',
      phase: 'eligibility',
      priority: 1,
      enabled: true,
      conditions: {
        not: { fact: 'inputs.origin', operator: 'within_polygon', value: 'env.geofences.downtown' },
      },
      actions: [{ type: 'reject', code: 'OUT_OF_ZONE', message: 'Pickup outside geofence.' }],
    },
    {
      id: 'base',
      name: 'Base',
      phase: 'base_rate',
      priority: 1,
      enabled: true,
      conditions: {},
      actions: [{ type: 'add_fixed', code: 'BASE', label: 'Base fare', amountMinor: 1500 }],
    },
  ],
};

const workflow: CheckoutWorkflow = {
  id: 'wf_ride',
  tenantId: TENANT_ID,
  name: 'Ride Flow',
  version: 1,
  initialState: 'Quote',
  states: {
    Quote: {
      id: 'Quote',
      label: 'Quote',
      terminal: false,
      uiStepSchema: { stepType: 'payment_authorization', title: 'Confirm payment' },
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
      label: 'Matching',
      terminal: false,
      uiStepSchema: { stepType: 'awaiting_assignment', title: 'Finding driver' },
      transitions: [
        {
          event: 'CLAIM',
          target: 'PreAuthHold',
          allowedActors: ['operator', 'system'],
          effects: [{ type: 'ASSIGN_OPERATOR' }],
        },
        {
          event: 'COMPLETE',
          target: 'Done',
          allowedActors: ['operator', 'system'],
          effects: [{ type: 'ASSIGN_OPERATOR' }, { type: 'CAPTURE_PAYMENT' }],
        },
      ],
    },
    Done: {
      id: 'Done',
      label: 'Done',
      terminal: true,
      uiStepSchema: { stepType: 'receipt', title: 'Completed' },
      transitions: [],
    },
  },
};

async function createTestEnv() {
  const storage = new MemoryStorageAdapter();
  const payments = new MemoryPaymentAdapter({
    now: () => '2026-12-22T08:00:00Z',
    requiresAction: (input) => input.paymentMethodId === 'pm_3ds',
  });
  const eventBus = new MemoryEventBusAdapter();

  await storage.saveProduct(TENANT_ID, product);
  await storage.saveRuleSet(TENANT_ID, ruleSet);
  await storage.saveWorkflow(TENANT_ID, workflow);

  const users: Record<string, KinetikAuthContext> = {
    cust: { userId: 'u_cust', role: 'customer', tenantId: TENANT_ID },
    op: { userId: 'u_op', role: 'operator', tenantId: TENANT_ID },
    admin: { userId: 'u_admin', role: 'admin', tenantId: TENANT_ID },
  };

  const server = createKinetikServer({
    storage,
    payments,
    eventBus,
    now: () => '2026-12-22T08:00:00Z',
    allowClientPricingContext: true,
    auth: {
      verifyRequest: (req) => {
        const tok = req.headers.get('Authorization')?.replace('Bearer ', '');
        return tok ? (users[tok] ?? null) : null;
      },
    },
  });

  // Bridge cross-realm jsdom AbortSignal vs. Node undici RequestInit.
  const serverFetch: FetchLike = async (input, init) => {
    const { signal: _signal, ...rest } = init ?? {};
    return server.fetch(new Request(input, rest));
  };
  const customerClient = createKinetikClient({
    baseUrl: 'http://kinetik.local',
    tenantId: TENANT_ID,
    getAuthToken: () => 'cust',
    fetch: serverFetch,
  });
  const operatorClient = createKinetikClient({
    baseUrl: 'http://kinetik.local',
    tenantId: TENANT_ID,
    getAuthToken: () => 'op',
    fetch: serverFetch,
  });
  const adminClient = createKinetikClient({
    baseUrl: 'http://kinetik.local',
    tenantId: TENANT_ID,
    getAuthToken: () => 'admin',
    fetch: serverFetch,
  });
  const anonymousClient = createKinetikClient({
    baseUrl: 'http://kinetik.local',
    tenantId: TENANT_ID,
    fetch: serverFetch,
  });

  const wrapper = ({ children }: { children: ReactNode }) => (
    <KinetikProvider client={customerClient} tenantId={TENANT_ID}>
      {children}
    </KinetikProvider>
  );

  return {
    adminClient,
    anonymousClient,
    customerClient,
    operatorClient,
    payments,
    storage,
    wrapper,
  };
}

describe('@maetek/kinetik-react hooks', () => {
  it('loads product schema and workflow with useProduct', async () => {
    const { wrapper } = await createTestEnv();
    const { result } = renderHook(() => useProduct('metroride-standard'), { wrapper });

    await waitFor(() => {
      expect(result.current.isLoading).toBe(false);
    });
    expect(result.current.product?.slug).toBe('metroride-standard');
    expect(result.current.workflow?.id).toBe('wf_ride');
  });

  it('fetches debounced live quotes and extracts eligibility rejections with useQuote', async () => {
    const { wrapper } = await createTestEnv();

    const { result, rerender } = renderHook(
      ({ origin }: { origin: GeoPoint }) =>
        useQuote(
          'metroride-standard',
          { origin, destination: DROPOFF, vehicleTier: 'standard' },
          { debounceMs: 10, environment: { geofences: { downtown: GEOFENCE } } },
        ),
      { initialProps: { origin: PICKUP }, wrapper },
    );

    await waitFor(() => {
      expect(result.current.breakdown?.totalMinor).toBe(1500);
    });
    expect(result.current.rejections).toHaveLength(0);

    // Move pickup outside geofence
    rerender({ origin: OUTSIDE });
    await waitFor(() => {
      expect(result.current.rejections).toHaveLength(1);
    });
    expect(result.current.rejections[0]?.code).toBe('OUT_OF_ZONE');
    expect(result.current.quote).toBeNull();
  });

  it('useQuote with estimateOnly calls client.estimateQuote and populates breakdown', async () => {
    const { anonymousClient, storage } = await createTestEnv();
    const estimateSpy = vi.spyOn(anonymousClient, 'estimateQuote');
    const createQuoteSpy = vi.spyOn(anonymousClient, 'createQuote');
    const saveQuoteSpy = vi.spyOn(storage, 'saveQuote');

    const anonWrapper = ({ children }: { children: ReactNode }) => (
      <KinetikProvider client={anonymousClient} tenantId={TENANT_ID}>
        {children}
      </KinetikProvider>
    );

    const { result, rerender } = renderHook(
      ({ origin }: { origin: GeoPoint }) =>
        useQuote(
          'metroride-standard',
          { origin, destination: DROPOFF, vehicleTier: 'standard' },
          {
            estimateOnly: true,
            debounceMs: 10,
            environment: { geofences: { downtown: GEOFENCE } },
          },
        ),
      { initialProps: { origin: PICKUP }, wrapper: anonWrapper },
    );

    await waitFor(() => {
      expect(result.current.breakdown?.totalMinor).toBe(1500);
    });
    expect(result.current.quote).toBeNull();
    expect(result.current.rejections).toHaveLength(0);
    expect(estimateSpy).toHaveBeenCalledTimes(1);
    expect(createQuoteSpy).not.toHaveBeenCalled();
    expect(saveQuoteSpy).not.toHaveBeenCalled();

    rerender({ origin: OUTSIDE });
    await waitFor(() => {
      expect(result.current.rejections).toHaveLength(1);
    });
    expect(result.current.rejections[0]?.code).toBe('OUT_OF_ZONE');
    expect(result.current.breakdown).toBeNull();
    expect(result.current.quote).toBeNull();
  });

  it('manages checkout session state, idempotent transitions, and live SSE telemetry', async () => {
    const { customerClient, operatorClient, wrapper } = await createTestEnv();

    const { quote } = await customerClient.createQuote({
      productSlug: 'metroride-standard',
      inputs: { origin: PICKUP, destination: DROPOFF, vehicleTier: 'standard' },
      environment: { geofences: { downtown: GEOFENCE } },
    });
    const { session } = await customerClient.createSession({ quoteId: quote.id });

    const { result } = renderHook(() => useCheckoutSession(session.id), { wrapper });

    await waitFor(() => {
      expect(result.current.session?.currentState).toBe('Quote');
      expect(result.current.connectionState).toBe('open');
    });

    await act(async () => {
      await result.current.dispatchEvent('AUTHORIZE', { paymentMethodId: 'pm_card' });
    });

    expect(result.current.session?.currentState).toBe('PreAuthHold');
    expect(result.current.currentStep?.stepType).toBe('awaiting_assignment');

    // Operator claims session and sends telemetry ping over live SSE
    await act(async () => {
      await operatorClient.dispatchEvent(session.id, { event: 'CLAIM' });
      await operatorClient.publishTelemetry(session.id, {
        coordinates: PICKUP,
        etaSeconds: 120,
      });
    });

    await waitFor(() => {
      expect(result.current.latestTelemetry?.type).toBe('session.telemetry');
    });

    // Operator completes session -> SSE triggers reconciliation in customer hook
    await act(async () => {
      await operatorClient.dispatchEvent(session.id, { event: 'COMPLETE' });
    });

    await waitFor(() => {
      expect(result.current.session?.currentState).toBe('Done');
      expect(result.current.session?.status).toBe('completed');
    });
  });

  it('refreshes session.metadata and revision when a back-office tag arrives as session.metadata_updated', async () => {
    const { adminClient, customerClient, wrapper } = await createTestEnv();
    const { quote } = await customerClient.createQuote({
      productSlug: 'metroride-standard',
      inputs: { origin: PICKUP, destination: DROPOFF, vehicleTier: 'standard' },
      environment: { geofences: { downtown: GEOFENCE } },
    });
    const { session } = await customerClient.createSession({ quoteId: quote.id });
    const seen: string[] = [];
    const { result } = renderHook(
      () => useCheckoutSession(session.id, { onEvent: (event) => seen.push(event.type) }),
      { wrapper },
    );
    await waitFor(() => {
      expect(result.current.connectionState).toBe('open');
      expect(result.current.session?.id).toBe(session.id);
    });
    const revisionBefore = result.current.session?.revision ?? 0;

    await act(async () => {
      await adminClient.admin.updateSessionMetadata(session.id, { metadata: { vip: true } });
    });

    await waitFor(() => {
      expect(seen).toContain('session.metadata_updated');
      expect(result.current.session?.metadata).toEqual({ vip: true });
      expect(result.current.session?.revision).toBe(revisionBefore + 1);
    });
    expect(result.current.session?.currentState).toBe('Quote');
    expect(result.current.error).toBeNull();
  });

  it('exposes a payment that needs 3-D Secure, and follows it when a webhook completes it', async () => {
    const { customerClient, payments, wrapper } = await createTestEnv();
    const { quote } = await customerClient.createQuote({
      productSlug: 'metroride-standard',
      inputs: { origin: PICKUP, destination: DROPOFF, vehicleTier: 'standard' },
      environment: { geofences: { downtown: GEOFENCE } },
    });
    const { session } = await customerClient.createSession({ quoteId: quote.id });
    const { result } = renderHook(() => useCheckoutSession(session.id), { wrapper });
    await waitFor(() => {
      expect(result.current.connectionState).toBe('open');
    });

    await act(async () => {
      await expect(
        result.current.dispatchEvent('AUTHORIZE', { paymentMethodId: 'pm_3ds' }),
      ).rejects.toMatchObject({ code: 'PAYMENT_ACTION_REQUIRED' });
    });
    expect(result.current.error).toBeNull();
    const { paymentIntentId = '', clientSecret } = result.current.pendingPayment ?? {};
    expect(clientSecret).toBe(`${paymentIntentId}_secret`);

    // Another client stands in for the webhook; the hook learns about it from the stream.
    payments.completeCustomerAction(TENANT_ID, paymentIntentId);
    await act(async () => {
      await customerClient.confirmPayment(session.id);
    });
    await waitFor(() => {
      expect(result.current.session?.currentState).toBe('PreAuthHold');
      expect(result.current.pendingPayment).toBeNull();
    });

    await act(async () => {
      const confirmed = await result.current.confirmPayment();
      expect(confirmed.session.currentState).toBe('PreAuthHold');
    });
  });

  it('hydrates latestTelemetry immediately from persisted session.latestTelemetry on initial load and session.snapshot', async () => {
    const { customerClient, operatorClient, wrapper } = await createTestEnv();

    const { quote } = await customerClient.createQuote({
      productSlug: 'metroride-standard',
      inputs: { origin: PICKUP, destination: DROPOFF, vehicleTier: 'standard' },
      metrics: { distanceMiles: 4.2 },
      environment: { geofences: { downtown: GEOFENCE } },
    });
    const { session } = await customerClient.createSession({ quoteId: quote.id });
    await customerClient.dispatchEvent(session.id, {
      event: 'AUTHORIZE',
      payload: { paymentMethodId: 'pm_card' },
    });

    // Claim session and publish telemetry BEFORE mounting useCheckoutSession
    await operatorClient.dispatchEvent(session.id, { event: 'CLAIM' });
    await operatorClient.publishTelemetry(session.id, {
      coordinates: PICKUP,
      heading: 135,
      etaSeconds: 95,
    });

    // 1. Mount without SSE (stream: false) -> hydrates latestTelemetry from client.getSession
    const { result: nonStreamResult, unmount: unmountNonStream } = renderHook(
      () => useCheckoutSession(session.id, { stream: false }),
      { wrapper },
    );

    await waitFor(() => {
      expect(nonStreamResult.current.isLoading).toBe(false);
    });
    expect(nonStreamResult.current.latestTelemetry?.type).toBe('session.telemetry');
    expect(nonStreamResult.current.latestTelemetry?.sessionId).toBe(session.id);
    expect(nonStreamResult.current.latestTelemetry?.data).toMatchObject({
      coordinates: PICKUP,
      heading: 135,
      etaSeconds: 95,
    });
    unmountNonStream();

    // 2. Mount with SSE (stream: true) while getSession is pending -> hydrates directly from SSE session.snapshot
    let releaseGetSession!: () => void;
    const holdGetSession = new Promise<void>((resolve) => {
      releaseGetSession = resolve;
    });
    const origGetSession = customerClient.getSession.bind(customerClient);
    vi.spyOn(customerClient, 'getSession').mockImplementationOnce(async (id, opts) => {
      await holdGetSession;
      return origGetSession(id, opts);
    });

    const { result: streamResult } = renderHook(() => useCheckoutSession(session.id), { wrapper });

    await waitFor(() => {
      expect(streamResult.current.connectionState).toBe('open');
      expect(streamResult.current.latestTelemetry?.type).toBe('session.telemetry');
    });
    expect(streamResult.current.isLoading).toBe(true);
    expect(streamResult.current.quoteSummary).toMatchObject({
      id: quote.id,
      productSlug: 'metroride-standard',
      inputs: { origin: PICKUP, destination: DROPOFF, vehicleTier: 'standard' },
      metrics: { distanceMiles: 4.2 },
    });
    expect(streamResult.current.latestTelemetry?.data).toMatchObject({
      coordinates: PICKUP,
      heading: 135,
      etaSeconds: 95,
    });

    releaseGetSession();
    await waitFor(() => {
      expect(streamResult.current.isLoading).toBe(false);
    });
    expect(streamResult.current.quoteSummary?.inputs).toEqual({
      origin: PICKUP,
      destination: DROPOFF,
      vehicleTier: 'standard',
    });
    expect(streamResult.current.quoteSummary?.metrics).toEqual({ distanceMiles: 4.2 });
  });

  it('reloads step, transitions, and pendingPayment when reconnect snapshot has a newer state or revision', async () => {
    const { customerClient, payments, wrapper } = await createTestEnv();
    const { quote } = await customerClient.createQuote({
      productSlug: 'metroride-standard',
      inputs: { origin: PICKUP, destination: DROPOFF, vehicleTier: 'standard' },
      environment: { geofences: { downtown: GEOFENCE } },
    });
    const { session: initialSession } = await customerClient.createSession({ quoteId: quote.id });

    let streamHandlers: StreamSessionOptions | null = null;
    vi.spyOn(customerClient, 'subscribeSession').mockImplementation((_id, options) => {
      streamHandlers = options;
      return { close: vi.fn(), done: Promise.resolve() };
    });
    const getSessionSpy = vi.spyOn(customerClient, 'getSession');

    const { result } = renderHook(() => useCheckoutSession(initialSession.id), { wrapper });

    await waitFor(() => {
      expect(result.current.isLoading).toBe(false);
      expect(result.current.currentStep?.stepType).toBe('payment_authorization');
    });
    expect(result.current.availableTransitions.map((t) => t.event)).toEqual(['AUTHORIZE']);
    expect(result.current.pendingPayment).toBeNull();
    expect(getSessionSpy).toHaveBeenCalledTimes(1);

    // Initial SSE open + snapshot matching current state/revision must not trigger a duplicate reload
    act(() => {
      streamHandlers?.onStateChange?.('open');
      streamHandlers?.onEvent({
        id: 'evt_snap_1',
        type: 'session.snapshot',
        tenantId: TENANT_ID,
        sessionId: initialSession.id,
        timestamp: '2026-12-22T08:00:01Z',
        data: { session: initialSession },
      });
    });
    expect(getSessionSpy).toHaveBeenCalledTimes(1);

    // Server enters 3DS pending while SSE is disconnected (same currentState, newer revision)
    await expect(
      customerClient.dispatchEvent(initialSession.id, {
        event: 'AUTHORIZE',
        payload: { paymentMethodId: 'pm_3ds' },
      }),
    ).rejects.toMatchObject({ code: 'PAYMENT_ACTION_REQUIRED' });
    const pendingView = await customerClient.getSession(initialSession.id);
    const paymentIntentId = pendingView.pendingPayment?.paymentIntentId ?? '';
    expect(paymentIntentId).not.toBe('');
    getSessionSpy.mockClear();

    act(() => {
      streamHandlers?.onStateChange?.('reconnecting');
      streamHandlers?.onStateChange?.('open');
      streamHandlers?.onEvent({
        id: 'evt_snap_2',
        type: 'session.snapshot',
        tenantId: TENANT_ID,
        sessionId: initialSession.id,
        timestamp: '2026-12-22T08:00:02Z',
        data: { session: pendingView.session },
      });
    });

    await waitFor(() => {
      expect(result.current.pendingPayment?.paymentIntentId).toBe(paymentIntentId);
    });
    expect(result.current.pendingPayment?.clientSecret).toBe(`${paymentIntentId}_secret`);
    expect(getSessionSpy).toHaveBeenCalledTimes(1);

    // Server finishes 3DS and advances to PreAuthHold while SSE is disconnected
    payments.completeCustomerAction(TENANT_ID, paymentIntentId);
    const heldView = await customerClient.confirmPayment(initialSession.id);
    expect(heldView.session.currentState).toBe('PreAuthHold');
    getSessionSpy.mockClear();

    act(() => {
      streamHandlers?.onStateChange?.('reconnecting');
      streamHandlers?.onStateChange?.('open');
      streamHandlers?.onEvent({
        id: 'evt_snap_3',
        type: 'session.snapshot',
        tenantId: TENANT_ID,
        sessionId: initialSession.id,
        timestamp: '2026-12-22T08:00:03Z',
        data: { session: heldView.session },
      });
    });

    await waitFor(() => {
      expect(result.current.session?.currentState).toBe('PreAuthHold');
      expect(result.current.currentStep?.stepType).toBe('awaiting_assignment');
    });
    expect(result.current.availableTransitions).toEqual([]);
    expect(result.current.pendingPayment).toBeNull();
    expect(getSessionSpy).toHaveBeenCalledTimes(1);
  });

  it('clears stream connection error when SSE transitions back to open', async () => {
    const { customerClient, wrapper } = await createTestEnv();
    const { quote } = await customerClient.createQuote({
      productSlug: 'metroride-standard',
      inputs: { origin: PICKUP, destination: DROPOFF, vehicleTier: 'standard' },
      environment: { geofences: { downtown: GEOFENCE } },
    });
    const { session } = await customerClient.createSession({ quoteId: quote.id });

    let streamHandlers: StreamSessionOptions | null = null;
    vi.spyOn(customerClient, 'subscribeSession').mockImplementation((_id, options) => {
      streamHandlers = options;
      return { close: vi.fn(), done: Promise.resolve() };
    });

    const { result } = renderHook(() => useCheckoutSession(session.id), { wrapper });

    await waitFor(() => {
      expect(result.current.isLoading).toBe(false);
    });

    act(() => {
      streamHandlers?.onStateChange?.('open');
      streamHandlers?.onStateChange?.('reconnecting');
      streamHandlers?.onError?.(new Error('Stream dropped'));
    });

    expect(result.current.error?.message).toBe('Stream dropped');

    act(() => {
      streamHandlers?.onStateChange?.('open');
    });

    expect(result.current.connectionState).toBe('open');
    expect(result.current.error).toBeNull();
  });

  it('preserves user action error (e.g. 402 PAYMENT_FAILED) when SSE stream emits open', async () => {
    const { customerClient, payments, wrapper } = await createTestEnv();
    const { quote } = await customerClient.createQuote({
      productSlug: 'metroride-standard',
      inputs: { origin: PICKUP, destination: DROPOFF, vehicleTier: 'standard' },
      environment: { geofences: { downtown: GEOFENCE } },
    });
    const { session } = await customerClient.createSession({ quoteId: quote.id });

    let streamHandlers: StreamSessionOptions | null = null;
    vi.spyOn(customerClient, 'subscribeSession').mockImplementation((_id, options) => {
      streamHandlers = options;
      return { close: vi.fn(), done: Promise.resolve() };
    });

    const { result } = renderHook(() => useCheckoutSession(session.id), { wrapper });

    await waitFor(() => {
      expect(result.current.isLoading).toBe(false);
    });

    act(() => {
      streamHandlers?.onStateChange?.('open');
    });

    payments.injectFault({
      operation: 'createHold',
      mode: 'declined',
      times: 1,
      message: 'Card declined',
    });

    await act(async () => {
      await expect(
        result.current.dispatchEvent('AUTHORIZE', { paymentMethodId: 'pm_card' }),
      ).rejects.toMatchObject({ status: 402, code: 'PAYMENT_FAILED' });
    });

    expect(result.current.error).toBeInstanceOf(KinetikClientError);
    expect((result.current.error as KinetikClientError).status).toBe(402);
    expect((result.current.error as KinetikClientError).code).toBe('PAYMENT_FAILED');

    // SSE reconnects and emits open (and snapshot) -> user action error must stay visible
    const latestView = await customerClient.getSession(session.id);
    act(() => {
      streamHandlers?.onStateChange?.('reconnecting');
      streamHandlers?.onStateChange?.('open');
      streamHandlers?.onEvent({
        id: 'evt_snap_after_fail',
        type: 'session.snapshot',
        tenantId: TENANT_ID,
        sessionId: session.id,
        timestamp: '2026-12-22T08:00:05Z',
        data: { session: latestView.session },
      });
    });

    expect(result.current.connectionState).toBe('open');
    expect(result.current.error).toBeInstanceOf(KinetikClientError);
    expect((result.current.error as KinetikClientError).code).toBe('PAYMENT_FAILED');
  });

  it('streams operator events with useOperatorEvents and stays connected across inline array/callback re-renders', async () => {
    const { customerClient, operatorClient } = await createTestEnv();
    const subscribeSpy = vi.spyOn(operatorClient, 'subscribeOperatorEvents');
    const opWrapper = ({ children }: { children: ReactNode }) => (
      <KinetikProvider client={operatorClient} tenantId={TENANT_ID}>
        {children}
      </KinetikProvider>
    );

    const seenEvents: KinetikStreamEvent[] = [];
    const { result, rerender, unmount } = renderHook(
      ({ tick }: { tick: number }) =>
        useOperatorEvents({
          types: ['session.created', 'session.transitioned'],
          onEvent: (event) => {
            void tick;
            seenEvents.push(event);
          },
          onError: () => {},
        }),
      { initialProps: { tick: 0 }, wrapper: opWrapper },
    );

    await waitFor(() => {
      expect(result.current.connectionState).toBe('open');
      expect(result.current.latestEvent?.type).toBe('tenant.snapshot');
    });
    expect(subscribeSpy).toHaveBeenCalledTimes(1);

    // Inline types array and inline callbacks on re-render must NOT tear down or reconnect SSE
    rerender({ tick: 1 });
    rerender({ tick: 2 });
    expect(subscribeSpy).toHaveBeenCalledTimes(1);

    const { quote } = await customerClient.createQuote({
      productSlug: 'metroride-standard',
      inputs: { origin: PICKUP, destination: DROPOFF, vehicleTier: 'standard' },
      environment: { geofences: { downtown: GEOFENCE } },
    });
    const { session } = await customerClient.createSession({ quoteId: quote.id });
    await customerClient.dispatchEvent(session.id, {
      event: 'AUTHORIZE',
      payload: { paymentMethodId: 'pm_card' },
    });

    await waitFor(() => {
      expect(
        seenEvents.some((e) => e.type === 'session.transitioned' && e.sessionId === session.id),
      ).toBe(true);
      expect(result.current.latestEvent?.sessionId).toBe(session.id);
    });

    unmount();
    const subResult = subscribeSpy.mock.results[0]?.value as { close: () => void } | undefined;
    expect(subResult).toBeDefined();
  });

  it('supports useTenantEvents, enabled toggle, reconnect(), error recovery, and unmount cleanup', async () => {
    const { adminClient } = await createTestEnv();
    const closeFns: Array<ReturnType<typeof vi.fn>> = [];
    const handlersList: StreamTenantEventsOptions[] = [];

    const subscribeSpy = vi
      .spyOn(adminClient, 'subscribeTenantEvents')
      .mockImplementation((opts) => {
        handlersList.push(opts);
        const close = vi.fn();
        closeFns.push(close);
        return { close, done: Promise.resolve() };
      });

    const adminWrapper = ({ children }: { children: ReactNode }) => (
      <KinetikProvider client={adminClient} tenantId={TENANT_ID}>
        {children}
      </KinetikProvider>
    );

    const onEventCalls: KinetikStreamEvent[] = [];
    const onErrorCalls: Error[] = [];

    const { result, rerender, unmount } = renderHook(
      ({ enabled }: { enabled: boolean }) =>
        useTenantEvents({
          enabled,
          types: ['session.created', 'session.unavailable'],
          onEvent: (event) => onEventCalls.push(event),
          onError: (err) => onErrorCalls.push(err),
        }),
      { initialProps: { enabled: false }, wrapper: adminWrapper },
    );

    expect(result.current.connectionState).toBe('closed');
    expect(subscribeSpy).not.toHaveBeenCalled();

    // Enable -> opens subscription
    rerender({ enabled: true });
    expect(subscribeSpy).toHaveBeenCalledTimes(1);
    expect(handlersList[0]?.types).toEqual(['session.created', 'session.unavailable']);

    act(() => {
      handlersList[0]?.onStateChange?.('open');
      handlersList[0]?.onEvent({
        id: 'evt_t1',
        type: 'session.created',
        tenantId: TENANT_ID,
        sessionId: 'sess_1',
        timestamp: '2026-12-22T08:00:01Z',
        data: {},
      });
    });

    expect(result.current.connectionState).toBe('open');
    expect(result.current.latestEvent?.id).toBe('evt_t1');
    expect(onEventCalls).toHaveLength(1);

    // Stream error propagates and clears on recovery to open
    act(() => {
      handlersList[0]?.onError?.(new Error('Network blip'));
    });
    expect(result.current.error?.message).toBe('Network blip');
    expect(onErrorCalls.map((e) => e.message)).toEqual(['Network blip']);

    act(() => {
      handlersList[0]?.onStateChange?.('open');
    });
    expect(result.current.error).toBeNull();

    // Manual reconnect() closes old subscription and starts a new one
    act(() => {
      result.current.reconnect();
    });
    expect(closeFns[0]).toHaveBeenCalledTimes(1);
    expect(subscribeSpy).toHaveBeenCalledTimes(2);

    // Disabling closes active subscription and resets connectionState to closed
    rerender({ enabled: false });
    expect(closeFns[1]).toHaveBeenCalledTimes(1);
    expect(result.current.connectionState).toBe('closed');

    // Re-enable and unmount -> cleans up on unmount
    rerender({ enabled: true });
    expect(subscribeSpy).toHaveBeenCalledTimes(3);
    unmount();
    expect(closeFns[2]).toHaveBeenCalledTimes(1);
  });

  it('useCheckoutSessions forwards metadata and excludeMetadata filters on initial load and loadMore', async () => {
    const { customerClient, wrapper } = await createTestEnv();
    const listSpy = vi
      .spyOn(customerClient, 'listSessions')
      .mockResolvedValueOnce({ sessions: [], nextCursor: 'cur_meta_2' })
      .mockResolvedValueOnce({ sessions: [], nextCursor: null });

    const { result } = renderHook(
      () =>
        useCheckoutSessions({
          metadata: { source: 'promo' },
          excludeMetadata: { synthetic: true },
        }),
      { wrapper },
    );

    await waitFor(() => {
      expect(result.current.isLoading).toBe(false);
    });
    expect(listSpy).toHaveBeenCalledTimes(1);
    expect(listSpy.mock.calls[0]?.[0]).toMatchObject({
      metadata: { source: 'promo' },
      excludeMetadata: { synthetic: true },
    });

    await act(async () => {
      await result.current.loadMore();
    });

    expect(listSpy).toHaveBeenCalledTimes(2);
    expect(listSpy.mock.calls[1]?.[0]).toMatchObject({
      cursor: 'cur_meta_2',
      metadata: { source: 'promo' },
      excludeMetadata: { synthetic: true },
    });
  });

  it('useCheckoutSessions avoids duplicate fetches across equivalent metadata object literals and preserves undefined when omitted', async () => {
    const { customerClient, wrapper } = await createTestEnv();
    const listSpy = vi
      .spyOn(customerClient, 'listSessions')
      .mockResolvedValue({ sessions: [], nextCursor: null });

    type MetadataFilterProps = {
      metadata?: Record<string, SessionMetadataValue>;
      excludeMetadata?: Record<string, SessionMetadataValue>;
    };

    const { result, rerender } = renderHook(
      ({ metadata, excludeMetadata }: MetadataFilterProps) =>
        useCheckoutSessions({ metadata, excludeMetadata }),
      {
        initialProps: {
          metadata: { a: 1, b: 'x' },
          excludeMetadata: { synthetic: true, env: 'test' },
        } as MetadataFilterProps,
        wrapper,
      },
    );

    await waitFor(() => {
      expect(result.current.isLoading).toBe(false);
    });
    expect(listSpy).toHaveBeenCalledTimes(1);
    expect(listSpy.mock.calls[0]?.[0]).toMatchObject({
      metadata: { a: 1, b: 'x' },
      excludeMetadata: { env: 'test', synthetic: true },
    });

    // Re-render with fresh object literals having identical entries in a different key order
    rerender({
      metadata: { b: 'x', a: 1 },
      excludeMetadata: { env: 'test', synthetic: true },
    });
    await waitFor(() => {
      expect(result.current.isLoading).toBe(false);
    });
    expect(listSpy).toHaveBeenCalledTimes(1);

    // Re-render with empty objects -> fetches once, stable across fresh empty object literals
    rerender({ metadata: {}, excludeMetadata: {} });
    await waitFor(() => {
      expect(listSpy).toHaveBeenCalledTimes(2);
    });
    rerender({ metadata: {}, excludeMetadata: {} });
    await waitFor(() => {
      expect(result.current.isLoading).toBe(false);
    });
    expect(listSpy).toHaveBeenCalledTimes(2);

    // Re-render with omitted metadata / excludeMetadata -> preserves undefined
    rerender({ metadata: undefined, excludeMetadata: undefined });
    await waitFor(() => {
      expect(listSpy).toHaveBeenCalledTimes(3);
    });
    expect(listSpy.mock.calls[2]?.[0]?.metadata).toBeUndefined();
    expect(listSpy.mock.calls[2]?.[0]?.excludeMetadata).toBeUndefined();
  });

  it('auto-reopens a closed session stream after successful refetch() when driver regains access', async () => {
    const { customerClient, operatorClient } = await createTestEnv();
    const { quote } = await customerClient.createQuote({
      productSlug: 'metroride-standard',
      inputs: { origin: PICKUP, destination: DROPOFF, vehicleTier: 'standard' },
      environment: { geofences: { downtown: GEOFENCE } },
    });
    const { session } = await customerClient.createSession({ quoteId: quote.id });
    await customerClient.dispatchEvent(session.id, {
      event: 'AUTHORIZE',
      payload: { paymentMethodId: 'pm_card' },
    });
    await operatorClient.dispatchEvent(session.id, { event: 'CLAIM' });

    const origSubscribe = operatorClient.subscribeSession.bind(operatorClient);
    let firstHandlers: StreamSessionOptions | null = null;
    const firstClose = vi.fn();
    const subscribeSpy = vi
      .spyOn(operatorClient, 'subscribeSession')
      .mockImplementationOnce((_id, options) => {
        firstHandlers = options;
        return { close: firstClose, done: Promise.resolve() };
      })
      .mockImplementation((id, options) => origSubscribe(id, options));

    const opWrapper = ({ children }: { children: ReactNode }) => (
      <KinetikProvider client={operatorClient} tenantId={TENANT_ID}>
        {children}
      </KinetikProvider>
    );

    const { result } = renderHook(() => useCheckoutSession(session.id), { wrapper: opWrapper });

    await waitFor(() => {
      expect(result.current.isLoading).toBe(false);
    });
    expect(subscribeSpy).toHaveBeenCalledTimes(1);

    act(() => {
      firstHandlers?.onStateChange?.('open');
    });
    expect(result.current.connectionState).toBe('open');

    // Simulate 403/404 revocation closing the stream permanently
    act(() => {
      firstHandlers?.onError?.(
        new KinetikClientError({ status: 403, code: 'FORBIDDEN', message: 'Access revoked' }),
      );
      firstHandlers?.onStateChange?.('closed');
    });

    expect(result.current.connectionState).toBe('closed');
    expect(result.current.error?.message).toBe('Access revoked');

    // Failed refetch() while still revoked must NOT reopen the closed stream
    vi.spyOn(operatorClient, 'getSession').mockRejectedValueOnce(
      new KinetikClientError({ status: 403, code: 'FORBIDDEN', message: 'Still revoked' }),
    );
    await act(async () => {
      await result.current.refetch();
    });
    expect(subscribeSpy).toHaveBeenCalledTimes(1);
    expect(result.current.error?.message).toBe('Still revoked');

    // Driver regains access and calls refetch() -> stream automatically reopens
    await act(async () => {
      await result.current.refetch();
    });

    await waitFor(() => {
      expect(subscribeSpy).toHaveBeenCalledTimes(2);
      expect(result.current.connectionState).toBe('open');
    });
    expect(result.current.error).toBeNull();

    // Subsequent live events arrive on the reopened stream
    await act(async () => {
      await operatorClient.publishTelemetry(session.id, {
        coordinates: DROPOFF,
        etaSeconds: 45,
      });
    });

    await waitFor(() => {
      expect(result.current.latestTelemetry?.data).toMatchObject({
        coordinates: DROPOFF,
        etaSeconds: 45,
      });
    });

    // Calling refetch() while the stream is already open must not reopen it
    await act(async () => {
      await result.current.refetch();
    });
    expect(subscribeSpy).toHaveBeenCalledTimes(2);
  });

  it('reconnect() explicitly reopens the SSE stream cleanly without redundant getSession reload', async () => {
    const { customerClient, wrapper } = await createTestEnv();
    const { quote } = await customerClient.createQuote({
      productSlug: 'metroride-standard',
      inputs: { origin: PICKUP, destination: DROPOFF, vehicleTier: 'standard' },
      environment: { geofences: { downtown: GEOFENCE } },
    });
    const { session } = await customerClient.createSession({ quoteId: quote.id });

    const closeFns: Array<ReturnType<typeof vi.fn>> = [];
    const handlersList: StreamSessionOptions[] = [];
    const subscribeSpy = vi
      .spyOn(customerClient, 'subscribeSession')
      .mockImplementation((_id, opts) => {
        handlersList.push(opts);
        const close = vi.fn();
        closeFns.push(close);
        return { close, done: Promise.resolve() };
      });
    const getSessionSpy = vi.spyOn(customerClient, 'getSession');

    const { result } = renderHook(() => useCheckoutSession(session.id), { wrapper });

    await waitFor(() => {
      expect(result.current.isLoading).toBe(false);
    });
    expect(getSessionSpy).toHaveBeenCalledTimes(1);
    expect(subscribeSpy).toHaveBeenCalledTimes(1);

    act(() => {
      handlersList[0]?.onStateChange?.('open');
    });
    expect(result.current.connectionState).toBe('open');

    // Explicit reconnect() closes old subscription and opens a new one without reloading session
    act(() => {
      result.current.reconnect();
    });

    expect(closeFns[0]).toHaveBeenCalledTimes(1);
    expect(subscribeSpy).toHaveBeenCalledTimes(2);
    expect(getSessionSpy).toHaveBeenCalledTimes(1);
    expect(result.current.isLoading).toBe(false);

    act(() => {
      handlersList[1]?.onStateChange?.('open');
      handlersList[1]?.onEvent({
        id: 'evt_after_reconnect',
        type: 'session.telemetry',
        tenantId: TENANT_ID,
        sessionId: session.id,
        timestamp: '2026-12-22T08:01:00Z',
        data: { etaSeconds: 30 },
      });
    });

    expect(result.current.connectionState).toBe('open');
    expect(result.current.latestTelemetry?.id).toBe('evt_after_reconnect');
  });
});
