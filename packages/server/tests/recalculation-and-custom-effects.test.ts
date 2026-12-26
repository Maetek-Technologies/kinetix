import {
  MemoryEventBusAdapter,
  MemoryPaymentAdapter,
  MemoryStorageAdapter,
} from '@maetek/kinetik-adapter-memory';
import {
  type CheckoutSession,
  type CheckoutWorkflow,
  type SessionReplayResult,
  validateProduct,
  validateRuleSet,
  validateWorkflow,
} from '@maetek/kinetik-core';
import { describe, expect, it, vi } from 'vitest';
import {
  type FinalMetricsRequest,
  type KinetikAuthContext,
  type KinetikServerConfig,
  createKinetikServer,
} from '../src';

const TENANT = 'tnt_recalc';

const USERS: Record<string, KinetikAuthContext> = {
  admin: { userId: 'usr_admin', role: 'admin', tenantId: TENANT },
  system: { userId: 'usr_system', role: 'system', tenantId: TENANT },
  alice: { userId: 'cust_alice', role: 'customer', tenantId: TENANT },
  driver: { userId: 'drv_1', role: 'operator', tenantId: TENANT },
};

interface TestReply {
  status: number;
  body: {
    ok: boolean;
    data?: {
      quote?: { id: string; result: { totalMinor: number } };
      session?: CheckoutSession;
      replay?: SessionReplayResult;
    };
    error?: { code: string; message: string; details?: Record<string, unknown> };
  };
}

function makeMeteredRuleSet(options: { withMaxDistanceEligibility?: boolean } = {}) {
  return validateRuleSet({
    id: 'rs_ride',
    tenantId: TENANT,
    name: 'Ride Pricing',
    version: 1,
    currency: 'USD',
    roundingMode: 'half_even',
    rules: [
      ...(options.withMaxDistanceEligibility
        ? [
            {
              id: 'r_max_distance',
              name: 'Max 20 miles estimate boundary',
              phase: 'eligibility' as const,
              priority: 1,
              enabled: true,
              conditions: {
                all: [{ fact: 'metrics.distanceMiles', operator: 'gt' as const, value: 20 }],
              },
              actions: [
                {
                  type: 'reject' as const,
                  code: 'MAX_DISTANCE_EXCEEDED',
                  message: 'Trip exceeds 20 mile service boundary',
                },
              ],
            },
          ]
        : []),
      {
        id: 'r_base',
        name: 'Base Fare',
        phase: 'base_rate',
        priority: 1,
        enabled: true,
        conditions: {},
        actions: [{ type: 'add_fixed', code: 'BASE', label: 'Base Fare', amountMinor: 300 }],
      },
      {
        id: 'r_distance',
        name: 'Distance',
        phase: 'base_rate',
        priority: 2,
        enabled: true,
        conditions: {},
        actions: [
          {
            type: 'add_per_unit',
            code: 'MILES',
            label: 'Distance',
            fact: 'metrics.distanceMiles',
            rateMinor: 200,
          },
        ],
      },
      {
        id: 'r_duration',
        name: 'Duration',
        phase: 'base_rate',
        priority: 3,
        enabled: true,
        conditions: {},
        actions: [
          {
            type: 'add_per_unit',
            code: 'MINUTES',
            label: 'Duration',
            fact: 'metrics.durationMinutes',
            rateMinor: 50,
          },
        ],
      },
      {
        id: 'r_tolls',
        name: 'Tolls Passthrough',
        phase: 'fees_and_taxes',
        priority: 1,
        enabled: true,
        conditions: {
          all: [{ fact: 'metrics.tollsMinor', operator: 'gt', value: 0 }],
        },
        actions: [
          {
            type: 'add_per_unit',
            code: 'TOLLS',
            label: 'Tolls',
            fact: 'metrics.tollsMinor',
            rateMinor: 1,
          },
        ],
      },
    ],
  });
}

function makeTwoStepTipWorkflow(
  id = 'wf_ride_tip',
  recalcParams?: Record<string, unknown>,
): CheckoutWorkflow {
  return validateWorkflow({
    id,
    tenantId: TENANT,
    name: 'Ride With Post-Dropoff Tip',
    version: 1,
    initialState: 'Dispatched',
    initialContextSchema: {
      type: 'object',
      properties: {
        paymentMethodId: { type: 'string', minLength: 1 },
      },
      additionalProperties: false,
    },
    states: {
      Dispatched: {
        id: 'Dispatched',
        label: 'Dispatched',
        uiStepSchema: { stepType: 'awaiting_assignment' },
        transitions: [
          {
            event: 'CLAIM',
            target: 'InProgress',
            allowedActors: ['operator', 'system', 'admin'],
            effects: [{ type: 'ASSIGN_OPERATOR' }],
          },
        ],
      },
      InProgress: {
        id: 'InProgress',
        label: 'In Progress',
        uiStepSchema: { stepType: 'live_fulfillment' },
        transitions: [
          {
            event: 'COMPLETE_TRIP',
            target: 'AwaitingTip',
            allowedActors: ['operator', 'system', 'admin'],
            effects: [
              recalcParams
                ? { type: 'RECALCULATE_FINAL_QUOTE', params: recalcParams }
                : { type: 'RECALCULATE_FINAL_QUOTE' },
            ],
          },
        ],
      },
      AwaitingTip: {
        id: 'AwaitingTip',
        label: 'Awaiting Tip',
        uiStepSchema: { stepType: 'post_fulfillment' },
        transitions: [
          {
            event: 'SUBMIT_TIP',
            target: 'Completed',
            allowedActors: ['customer'],
            effects: [{ type: 'RECALCULATE_FINAL_QUOTE' }, { type: 'CAPTURE_PAYMENT' }],
          },
        ],
      },
      Completed: {
        id: 'Completed',
        label: 'Completed',
        terminal: true,
        uiStepSchema: { stepType: 'receipt' },
      },
    },
  });
}

async function createHarness(
  options: {
    withMaxDistanceEligibility?: boolean;
    workflow?: CheckoutWorkflow;
    config?: Partial<KinetikServerConfig>;
  } = {},
) {
  const storage = new MemoryStorageAdapter();
  const payments = new MemoryPaymentAdapter({ autoIncrementAuthorization: true });
  const eventBus = new MemoryEventBusAdapter();

  await storage.saveRuleSet(
    TENANT,
    makeMeteredRuleSet({ withMaxDistanceEligibility: options.withMaxDistanceEligibility }),
  );

  const wf = options.workflow ?? makeTwoStepTipWorkflow();
  await storage.saveWorkflow(TENANT, wf);

  await storage.saveProduct(
    TENANT,
    validateProduct({
      id: 'prod_ride',
      tenantId: TENANT,
      slug: 'ride',
      name: 'MetroRide Standard',
      archetype: 'digital',
      baseCurrency: 'USD',
      defaultRuleSetId: 'rs_ride',
      defaultWorkflowId: wf.id,
      active: true,
      inputSchema: { type: 'object', properties: {} },
      fulfillmentConfig: { deliveryMethod: 'download' },
    }),
  );

  const server = createKinetikServer({
    storage,
    payments,
    eventBus,
    now: () => '2026-12-24T15:00:00Z',
    resolvePricingContext: ({ requested }) => ({
      metrics: requested.metrics ?? { distanceMiles: 5, durationMinutes: 10 },
    }),
    auth: {
      verifyRequest: (req) => USERS[req.headers.get('Authorization') ?? ''] ?? null,
    },
    ...options.config,
  });

  async function req(
    user: string,
    method: string,
    path: string,
    body?: unknown,
  ): Promise<TestReply> {
    const res = await server.app.request(path, {
      method,
      headers: {
        Authorization: user,
        'Content-Type': 'application/json',
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    return {
      status: res.status,
      body: (await res.json()) as TestReply['body'],
    };
  }

  async function createQuotedSession(initialMetrics?: Record<string, unknown>) {
    const q = await req('alice', 'POST', '/v1/quotes', {
      productId: 'prod_ride',
      ...(initialMetrics ? { metrics: initialMetrics } : {}),
    });
    expect(q.status).toBe(201);
    const quoteId = q.body.data?.quote?.id as string;

    const created = await req('alice', 'POST', '/v1/checkout/sessions', {
      quoteId,
      initialContext: { paymentMethodId: 'pm_card_visa' },
    });
    expect(created.status).toBe(201);
    const sessionId = created.body.data?.session?.id as string;
    return { quoteId, sessionId, quotedTotalMinor: q.body.data?.quote?.result.totalMinor };
  }

  return { server, storage, payments, eventBus, req, createQuotedSession };
}

describe('RECALCULATE_FINAL_QUOTE metric preservation, dual-mode metering, eligibility, and CUSTOM fail-fast', () => {
  it('preserves context.finalMetrics when RECALCULATE_FINAL_QUOTE runs a second time for a tip', async () => {
    const h = await createHarness();
    // Initial quote: 300 + (5 * 200) + (10 * 50) = 1800
    const { sessionId, quotedTotalMinor } = await h.createQuotedSession();
    expect(quotedTotalMinor).toBe(1800);

    expect(
      (
        await h.req('driver', 'POST', `/v1/checkout/sessions/${sessionId}/events`, {
          event: 'CLAIM',
        })
      ).status,
    ).toBe(200);

    // 1st recalculation: operator meters distanceMiles = 12 (durationMinutes remains 10)
    // Expected fare: 300 + (12 * 200) + (10 * 50) = 3200
    const completed = await h.req('driver', 'POST', `/v1/checkout/sessions/${sessionId}/events`, {
      event: 'COMPLETE_TRIP',
      payload: { actualDistanceMiles: 12 },
    });
    expect(completed.status).toBe(200);
    expect(completed.body.data?.session?.context.finalTotalMinor).toBe(3200);
    expect(completed.body.data?.session?.context.finalChargeMinor).toBe(3200);
    expect(completed.body.data?.session?.context.finalMetrics).toEqual({
      distanceMiles: 12,
      durationMinutes: 10,
    });

    // 2nd recalculation: customer adds tipMinor = 300 with no metered fields
    const tipped = await h.req('alice', 'POST', `/v1/checkout/sessions/${sessionId}/events`, {
      event: 'SUBMIT_TIP',
      payload: { tipMinor: 300 },
    });
    expect(tipped.status).toBe(200);
    const finalSession = tipped.body.data?.session as CheckoutSession;
    expect(finalSession.context.finalTotalMinor).toBe(3200);
    expect(finalSession.context.tipMinor).toBe(300);
    expect(finalSession.context.finalChargeMinor).toBe(3500);
    expect(finalSession.context.capturedAmountMinor).toBe(3500);
    expect(finalSession.context.finalMetrics).toEqual({
      distanceMiles: 12,
      durationMinutes: 10,
    });

    // Replay proves zero drift on finalMetered
    const replayRes = await h.req('admin', 'POST', `/v1/admin/sessions/${sessionId}/replay`, {});
    expect(replayRes.status).toBe(200);
    expect(replayRes.body.data?.replay?.finalMetered?.deterministicMatch).toBe(true);
  });

  it('rejects metered payload from customer on second RECALCULATE_FINAL_QUOTE', async () => {
    const h = await createHarness();
    const { sessionId } = await h.createQuotedSession();

    await h.req('driver', 'POST', `/v1/checkout/sessions/${sessionId}/events`, { event: 'CLAIM' });
    await h.req('driver', 'POST', `/v1/checkout/sessions/${sessionId}/events`, {
      event: 'COMPLETE_TRIP',
      payload: { actualDistanceMiles: 12 },
    });

    for (const spoofedPayload of [
      { tipMinor: 300, actualDistanceMiles: 1 },
      { tipMinor: 300, actualDurationMinutes: 1 },
      { tipMinor: 300, actualMetrics: { distanceMiles: 1 } },
    ]) {
      const rejected = await h.req('alice', 'POST', `/v1/checkout/sessions/${sessionId}/events`, {
        event: 'SUBMIT_TIP',
        payload: spoofedPayload,
      });
      expect(rejected.status).toBe(403);
      expect(rejected.body.error?.code).toBe('UNTRUSTED_PRICING_INPUT');
    }

    // Session remains in AwaitingTip with preserved metered fare (3200) and can complete cleanly
    const current = await h.req('alice', 'GET', `/v1/checkout/sessions/${sessionId}`);
    expect(current.body.data?.session?.currentState).toBe('AwaitingTip');
    expect(current.body.data?.session?.context.finalTotalMinor).toBe(3200);

    const cleanTip = await h.req('alice', 'POST', `/v1/checkout/sessions/${sessionId}/events`, {
      event: 'SUBMIT_TIP',
      payload: { tipMinor: 300 },
    });
    expect(cleanTip.status).toBe(200);
    expect(cleanTip.body.data?.session?.context.finalTotalMinor).toBe(3200);
    expect(cleanTip.body.data?.session?.context.finalChargeMinor).toBe(3500);
  });

  it('supports resolveFinalMetrics and allowOperatorMetrics: false for server-side metering', async () => {
    const capturedRequests: FinalMetricsRequest[] = [];
    const strictHarness = await createHarness({
      workflow: makeTwoStepTipWorkflow('wf_server_metered', { allowOperatorMetrics: false }),
      config: {
        resolveFinalMetrics: async (req) => {
          capturedRequests.push(req);
          // Only return telemetry metrics during COMPLETE_TRIP; return empty on customer tip step
          if (req.actor?.role === 'customer') {
            return {};
          }
          return { distanceMiles: 15, durationMinutes: 20 };
        },
      },
    });

    const { sessionId } = await strictHarness.createQuotedSession();
    await strictHarness.req('driver', 'POST', `/v1/checkout/sessions/${sessionId}/events`, {
      event: 'CLAIM',
    });

    // Operator attempting to pass metered usage when allowOperatorMetrics: false -> 403
    const spoofedOp = await strictHarness.req(
      'driver',
      'POST',
      `/v1/checkout/sessions/${sessionId}/events`,
      {
        event: 'COMPLETE_TRIP',
        payload: { actualDistanceMiles: 2 },
      },
    );
    expect(spoofedOp.status).toBe(403);
    expect(spoofedOp.body.error?.code).toBe('UNTRUSTED_PRICING_INPUT');

    // Operator sending clean completion payload uses resolveFinalMetrics (15 mi, 20 min)
    // Expected fare: 300 + (15 * 200) + (20 * 50) = 4300
    const cleanOp = await strictHarness.req(
      'driver',
      'POST',
      `/v1/checkout/sessions/${sessionId}/events`,
      {
        event: 'COMPLETE_TRIP',
        payload: {},
      },
    );
    expect(cleanOp.status).toBe(200);
    expect(cleanOp.body.data?.session?.context.finalTotalMinor).toBe(4300);
    expect(capturedRequests).toHaveLength(1);
    expect(capturedRequests[0]?.session.id).toBe(sessionId);

    // Hybrid mode (default allowOperatorMetrics: true + resolveFinalMetrics):
    // server-resolved GPS distance overrides operator distance while keeping operator tollsMinor
    const hybridHarness = await createHarness({
      config: {
        resolveFinalMetrics: () => ({ distanceMiles: 14 }),
      },
    });
    const { sessionId: hybridSessionId } = await hybridHarness.createQuotedSession();
    await hybridHarness.req('driver', 'POST', `/v1/checkout/sessions/${hybridSessionId}/events`, {
      event: 'CLAIM',
    });
    const hybridComplete = await hybridHarness.req(
      'driver',
      'POST',
      `/v1/checkout/sessions/${hybridSessionId}/events`,
      {
        event: 'COMPLETE_TRIP',
        payload: {
          actualDistanceMiles: 1,
          actualMetrics: { tollsMinor: 450 },
        },
      },
    );
    expect(hybridComplete.status).toBe(200);
    // 300 base + (14 * 200) + (10 * 50) + 450 tolls = 4050
    expect(hybridComplete.body.data?.session?.context.finalTotalMinor).toBe(4050);
    expect(hybridComplete.body.data?.session?.context.finalMetrics).toEqual({
      distanceMiles: 14,
      durationMinutes: 10,
      tollsMinor: 450,
    });
  });

  it('skips eligibility checks on RECALCULATE_FINAL_QUOTE by default and enforces them when enforceEligibility is true', async () => {
    // Default behavior: skipEligibility = true so a ride exceeding initial 20-mile boundary still bills
    const defaultHarness = await createHarness({ withMaxDistanceEligibility: true });
    const { sessionId } = await defaultHarness.createQuotedSession({
      distanceMiles: 10,
      durationMinutes: 15,
    });
    await defaultHarness.req('driver', 'POST', `/v1/checkout/sessions/${sessionId}/events`, {
      event: 'CLAIM',
    });

    const overBoundary = await defaultHarness.req(
      'driver',
      'POST',
      `/v1/checkout/sessions/${sessionId}/events`,
      {
        event: 'COMPLETE_TRIP',
        payload: { actualDistanceMiles: 30 },
      },
    );
    expect(overBoundary.status).toBe(200);
    // 300 + (30 * 200) + (15 * 50) = 7050
    expect(overBoundary.body.data?.session?.context.finalTotalMinor).toBe(7050);

    const replayRes = await defaultHarness.req(
      'admin',
      'POST',
      `/v1/admin/sessions/${sessionId}/replay`,
      {},
    );
    expect(replayRes.status).toBe(200);
    expect(replayRes.body.data?.replay?.finalMetered?.deterministicMatch).toBe(true);

    // Opt-in enforceEligibility: true rejects when final metered usage violates eligibility rule
    const enforcedHarness = await createHarness({
      withMaxDistanceEligibility: true,
      workflow: makeTwoStepTipWorkflow('wf_enforce_elig', { enforceEligibility: true }),
    });
    const { sessionId: enforcedId } = await enforcedHarness.createQuotedSession({
      distanceMiles: 10,
      durationMinutes: 15,
    });
    await enforcedHarness.req('driver', 'POST', `/v1/checkout/sessions/${enforcedId}/events`, {
      event: 'CLAIM',
    });

    const rejected = await enforcedHarness.req(
      'driver',
      'POST',
      `/v1/checkout/sessions/${enforcedId}/events`,
      {
        event: 'COMPLETE_TRIP',
        payload: { actualDistanceMiles: 30 },
      },
    );
    expect(rejected.status).toBe(422);
    expect(rejected.body.error?.code).toBe('FINAL_QUOTE_INELIGIBLE');
  });

  it('fails and rolls back transition when CUSTOM effect handler is missing', async () => {
    const onError = vi.fn();
    const customWf = validateWorkflow({
      id: 'wf_missing_custom',
      tenantId: TENANT,
      name: 'Missing Custom Handler Workflow',
      version: 1,
      initialState: 'Booked',
      initialContextSchema: {
        type: 'object',
        properties: {
          paymentMethodId: { type: 'string', minLength: 1 },
        },
        additionalProperties: false,
      },
      states: {
        Booked: {
          id: 'Booked',
          label: 'Booked',
          uiStepSchema: { stepType: 'custom' },
          transitions: [
            {
              event: 'CANCEL_WITH_MISSING_HANDLER',
              target: 'Cancelled',
              allowedActors: ['customer'],
              effects: [{ type: 'CUSTOM', params: { name: 'unregistered_policy' } }],
            },
            {
              event: 'CANCEL_WITHOUT_NAME',
              target: 'Cancelled',
              allowedActors: ['customer'],
              effects: [{ type: 'CUSTOM', params: {} }],
            },
            {
              event: 'PLAIN_CANCEL',
              target: 'Cancelled',
              allowedActors: ['customer'],
              effects: [],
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
    });

    const h = await createHarness({
      workflow: customWf,
      config: { onError },
    });
    const { sessionId } = await h.createQuotedSession();

    // 1) Named handler missing -> HTTP 500 MISSING_CUSTOM_EFFECT_HANDLER + rollback
    const missingNamed = await h.req('alice', 'POST', `/v1/checkout/sessions/${sessionId}/events`, {
      event: 'CANCEL_WITH_MISSING_HANDLER',
    });
    expect(missingNamed.status).toBe(500);
    expect(missingNamed.body.error?.code).toBe('MISSING_CUSTOM_EFFECT_HANDLER');
    expect(onError).toHaveBeenCalledTimes(1);

    const afterFirstFail = await h.storage.getSessionById(TENANT, sessionId);
    expect(afterFirstFail?.currentState).toBe('Booked');
    expect(afterFirstFail?.pendingTransition).toBeUndefined();

    // 2) params.name missing -> HTTP 500 MISSING_CUSTOM_EFFECT_HANDLER + rollback
    const missingName = await h.req('alice', 'POST', `/v1/checkout/sessions/${sessionId}/events`, {
      event: 'CANCEL_WITHOUT_NAME',
    });
    expect(missingName.status).toBe(500);
    expect(missingName.body.error?.code).toBe('MISSING_CUSTOM_EFFECT_HANDLER');
    expect(onError).toHaveBeenCalledTimes(2);

    const afterSecondFail = await h.storage.getSessionById(TENANT, sessionId);
    expect(afterSecondFail?.currentState).toBe('Booked');
    expect(afterSecondFail?.pendingTransition).toBeUndefined();

    // 3) Session remains unlocked and transitions cleanly on a valid event
    const recovered = await h.req('alice', 'POST', `/v1/checkout/sessions/${sessionId}/events`, {
      event: 'PLAIN_CANCEL',
    });
    expect(recovered.status).toBe(200);
    expect(recovered.body.data?.session?.currentState).toBe('Cancelled');
  });

  it('127: reports whether operator metrics were applied in the RECALCULATE_FINAL_QUOTE result', async () => {
    type Executed = { type: string; status: string; details?: Record<string, unknown> };
    const recalcDetails = (reply: TestReply) =>
      (reply.body.data as unknown as { effectsExecuted: Executed[] }).effectsExecuted.find(
        (entry) => entry.type === 'RECALCULATE_FINAL_QUOTE',
      )?.details;

    // The documented names are applied and reported.
    const named = await createHarness();
    const first = await named.createQuotedSession();
    await named.req('driver', 'POST', `/v1/checkout/sessions/${first.sessionId}/events`, {
      event: 'CLAIM',
    });
    const applied = await named.req(
      'driver',
      'POST',
      `/v1/checkout/sessions/${first.sessionId}/events`,
      {
        event: 'COMPLETE_TRIP',
        payload: { actualDistanceMiles: 12, actualMetrics: { durationMinutes: 30 } },
      },
    );
    expect(applied.status).toBe(200);
    expect(applied.body.data?.session?.context.finalMetrics).toMatchObject({
      distanceMiles: 12,
      durationMinutes: 30,
    });
    expect(recalcDetails(applied)).toMatchObject({
      operatorMetricsApplied: true,
      operatorMetricsKeys: ['actualDistanceMiles', 'actualMetrics'],
    });

    // Any other name is ignored: the estimate is charged, and the result now says so.
    const guessed = await createHarness();
    const second = await guessed.createQuotedSession();
    await guessed.req('driver', 'POST', `/v1/checkout/sessions/${second.sessionId}/events`, {
      event: 'CLAIM',
    });
    const ignored = await guessed.req(
      'driver',
      'POST',
      `/v1/checkout/sessions/${second.sessionId}/events`,
      { event: 'COMPLETE_TRIP', payload: { distanceMiles: 12, durationMinutes: 30 } },
    );
    expect(ignored.status).toBe(200);
    expect(ignored.body.data?.session?.context.finalTotalMinor).toBe(second.quotedTotalMinor);
    expect(recalcDetails(ignored)).toMatchObject({
      operatorMetricsApplied: false,
      operatorMetricsKeys: [],
    });
  });
});
