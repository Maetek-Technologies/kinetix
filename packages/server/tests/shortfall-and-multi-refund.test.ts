import { MemoryEventBusAdapter } from '@maetek/kinetik-adapter-memory';
import {
  KinetikError,
  type KinetikStreamEvent,
  KinetikValidationError,
  type SessionPaymentEntry,
  SessionPaymentEntrySchema,
  type WorkflowEffect,
  validateProduct,
  validateRuleSet,
  validateWorkflow,
} from '@maetek/kinetik-core';
import { describe, expect, it } from 'vitest';
import { executeEffects } from '../src/services/effect-executor';
import { TENANT, setup } from './harness';

const CARD = { paymentMethodId: 'pm_card_primary' };

type SetupOptions = NonNullable<Parameters<typeof setup>[0]>;

interface RideHarnessOptions {
  completeEffects?: WorkflowEffect[];
  refundEffects?: WorkflowEffect[];
  partialRefundEffects?: WorkflowEffect[];
  inProgressTimeout?: {
    afterSeconds: number;
    event: string;
    target?: string;
    payload?: Record<string, unknown>;
  };
  requiresAction?: SetupOptions['requiresAction'];
  fail?: SetupOptions['fail'];
  wrapPayments?: SetupOptions['wrapPayments'];
  eventBus?: NonNullable<SetupOptions['config']>['eventBus'];
}

async function setupRideFlow(options: RideHarnessOptions = {}) {
  const t = await setup({
    requiresAction: options.requiresAction,
    fail: options.fail,
    wrapPayments: options.wrapPayments,
    config: {
      operatorSessionAccess: 'tenant_wide',
      ...(options.eventBus ? { eventBus: options.eventBus } : {}),
    },
  });

  // RuleSet: 100 minor per unit of metrics.units + 14 minor fixed so units=14 -> 1414, units=36 -> 3614, etc.
  // Even simpler: exact metrics.fareMinor via rateMinor: 1 on metrics.fareMinor so we can hit 1414 and 3627 verbatim.
  await t.storage.saveRuleSet(
    TENANT,
    validateRuleSet({
      id: 'rs_ride',
      tenantId: TENANT,
      name: 'Metered Ride',
      version: 1,
      currency: 'USD',
      roundingMode: 'half_even',
      rules: [
        {
          id: 'r_fare',
          name: 'Metered fare',
          phase: 'base_rate',
          priority: 1,
          enabled: true,
          conditions: {},
          actions: [
            {
              type: 'add_per_unit',
              code: 'FARE',
              label: 'Metered fare',
              fact: 'metrics.fareMinor',
              rateMinor: 1,
            },
          ],
        },
      ],
    }),
  );

  await t.storage.saveProduct(
    TENANT,
    validateProduct({
      id: 'prod_ride',
      tenantId: TENANT,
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

  const completeEffects: WorkflowEffect[] = options.completeEffects ?? [
    { type: 'RECALCULATE_FINAL_QUOTE' },
    { type: 'CAPTURE_PAYMENT' },
    { type: 'COLLECT_PAYMENT_SHORTFALL' },
  ];

  const refundEffects: WorkflowEffect[] = options.refundEffects ?? [{ type: 'REFUND_PAYMENT' }];
  const partialRefundEffects: WorkflowEffect[] = options.partialRefundEffects ?? [
    { type: 'REFUND_PAYMENT' },
  ];

  await t.storage.saveWorkflow(
    TENANT,
    validateWorkflow({
      id: 'wf_ride',
      tenantId: TENANT,
      name: 'Ride Checkout',
      version: 1,
      initialState: 'Requested',
      states: {
        Requested: {
          id: 'Requested',
          label: 'Requested',
          uiStepSchema: { stepType: 'payment_authorization' },
          transitions: [
            {
              event: 'AUTHORIZE',
              target: 'InProgress',
              allowedActors: ['customer'],
              effects: [{ type: 'CREATE_PAYMENT_HOLD' }],
            },
            {
              event: 'CANCEL',
              target: 'Cancelled',
              allowedActors: ['customer', 'admin'],
            },
          ],
        },
        InProgress: {
          id: 'InProgress',
          label: 'In Progress',
          uiStepSchema: { stepType: 'live_fulfillment' },
          ...(options.inProgressTimeout
            ? {
                timeout: {
                  afterSeconds: options.inProgressTimeout.afterSeconds,
                  event: options.inProgressTimeout.event,
                  payload: options.inProgressTimeout.payload ?? {},
                },
              }
            : {}),
          transitions: [
            {
              event: 'COMPLETE',
              target: 'Completed',
              allowedActors: ['operator', 'admin'],
              effects: completeEffects,
            },
            {
              event: 'CANCEL',
              target: 'Cancelled',
              allowedActors: ['customer', 'admin'],
              effects: [{ type: 'RELEASE_PAYMENT_HOLD' }],
            },
            ...(options.inProgressTimeout
              ? [
                  {
                    event: options.inProgressTimeout.event,
                    target: options.inProgressTimeout.target ?? 'Cancelled',
                    allowedActors: ['system'] as const,
                    effects: [{ type: 'RELEASE_PAYMENT_HOLD' as const }],
                  },
                ]
              : []),
          ],
        },
        Completed: {
          id: 'Completed',
          label: 'Completed',
          terminal: true,
          uiStepSchema: { stepType: 'receipt' },
          transitions: [
            {
              event: 'PARTIAL_REFUND',
              target: 'Completed',
              allowedActors: ['admin', 'system'],
              effects: partialRefundEffects,
            },
            {
              event: 'REFUND',
              target: 'Refunded',
              allowedActors: ['admin', 'system'],
              effects: refundEffects,
            },
          ],
        },
        Refunded: {
          id: 'Refunded',
          label: 'Refunded',
          terminal: true,
          uiStepSchema: { stepType: 'cancelled' },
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

  async function createAuthorizedRide(quotedFareMinor = 1414) {
    const q = await t.quote(
      { productId: 'prod_ride', metrics: { fareMinor: quotedFareMinor } },
      'admin',
    );
    expect(q.status).toBe(201);
    const quoteId = q.body.data.quote.id;

    const created = await t.create(
      { quoteId, customerId: 'alice', workflowId: 'wf_ride' },
      'admin',
    );
    expect(created.status).toBe(201);
    const sessionId = created.body.data.session.id;

    const authorized = await t.send(sessionId, 'AUTHORIZE', CARD, 'alice');
    expect(authorized.status).toBe(200);
    return { sessionId, authorized };
  }

  return { ...t, createAuthorizedRide };
}

function getLedger(context: Record<string, unknown>): SessionPaymentEntry[] {
  const raw = context.paymentIntents;
  expect(Array.isArray(raw)).toBe(true);
  return (raw as unknown[]).map((entry) => SessionPaymentEntrySchema.parse(entry));
}

describe('multi-intent payment ledger, COLLECT_PAYMENT_SHORTFALL, and multi-charge REFUND_PAYMENT', () => {
  it('captures hold then collects shortfall in a second PaymentIntent and tracks both in context.paymentIntents', async () => {
    const t = await setupRideFlow();
    const { sessionId, authorized } = await t.createAuthorizedRide(1414);

    // After CREATE_PAYMENT_HOLD, ledger has 1 authorized hold entry
    const holdLedger = getLedger(authorized.body.data.session.context);
    expect(holdLedger).toHaveLength(1);
    expect(holdLedger[0]).toMatchObject({
      kind: 'hold',
      status: 'authorized',
      authorizedAmountMinor: 1414,
      capturedAmountMinor: 0,
      refundedAmountMinor: 0,
      paymentMethodId: CARD.paymentMethodId,
    });

    const completed = await t.send(
      sessionId,
      'COMPLETE',
      { actualMetrics: { fareMinor: 3627 } },
      'driver',
    );
    expect(completed.status).toBe(200);
    expect(completed.body.data.session.currentState).toBe('Completed');

    const ctx = completed.body.data.session.context;
    expect(ctx.capturedAmountMinor).toBe(3627);
    expect(ctx.paymentShortfallMinor).toBe(0);
    expect(ctx.paymentStatus).toBe('captured');

    const ledger = getLedger(ctx);
    expect(ledger).toHaveLength(2);
    expect(ledger[0]).toMatchObject({
      kind: 'hold',
      status: 'captured',
      authorizedAmountMinor: 1414,
      capturedAmountMinor: 1414,
      refundedAmountMinor: 0,
    });
    expect(ledger[1]).toMatchObject({
      kind: 'shortfall',
      status: 'captured',
      authorizedAmountMinor: 2213,
      capturedAmountMinor: 2213,
      refundedAmountMinor: 0,
    });
    expect(ledger[0]?.paymentIntentId).not.toBe(ledger[1]?.paymentIntentId);
    expect(ctx.paymentIntentId).toBe(ledger[0]?.paymentIntentId);

    // Provider holds both captured intents
    const intents = t.payments.listIntents(TENANT);
    expect(intents).toHaveLength(2);
    expect(intents.reduce((sum, item) => sum + item.capturedAmountMinor, 0)).toBe(3627);
  });

  it('skips COLLECT_PAYMENT_SHORTFALL when paymentShortfallMinor is 0', async () => {
    const t = await setupRideFlow();
    const { sessionId } = await t.createAuthorizedRide(1414);

    const completed = await t.send(
      sessionId,
      'COMPLETE',
      { actualMetrics: { fareMinor: 1200 } },
      'driver',
    );
    expect(completed.status).toBe(200);

    const ctx = completed.body.data.session.context;
    expect(ctx.capturedAmountMinor).toBe(1200);
    expect(ctx.paymentShortfallMinor ?? 0).toBe(0);

    const ledger = getLedger(ctx);
    expect(ledger).toHaveLength(1);
    expect(ledger[0]).toMatchObject({
      kind: 'hold',
      status: 'captured',
      capturedAmountMinor: 1200,
    });
    expect(t.payments.listIntents(TENANT)).toHaveLength(1);

    const effectsExecuted = (
      completed.body.data as unknown as {
        effectsExecuted: Array<{ type: string; status: string }>;
      }
    ).effectsExecuted;
    const shortfallEffect = effectsExecuted.find((e) => e.type === 'COLLECT_PAYMENT_SHORTFALL');
    expect(shortfallEffect?.status).toBe('skipped');
  });

  it('pauses at COLLECT_PAYMENT_SHORTFALL for 3-D Secure without re-capturing primary hold on confirm', async () => {
    const t = await setupRideFlow({
      // Only trigger 3DS for the shortfall capture (2213 minor), not the initial 1414 hold
      requiresAction: (input) => input.amountMinor === 2213,
    });
    const { sessionId } = await t.createAuthorizedRide(1414);

    // COMPLETE captures primary hold (1414), checkpoints CAPTURE_PAYMENT, then pauses on shortfall 3DS
    const paused = await t.send(
      sessionId,
      'COMPLETE',
      { actualMetrics: { fareMinor: 3627 } },
      'driver',
    );
    expect(paused.status).toBe(402);
    expect(paused.body.error.code).toBe('PAYMENT_ACTION_REQUIRED');

    const inspected = await t.get(sessionId, 'alice');
    expect(inspected.status).toBe(200);
    expect(inspected.body.data.session.currentState).toBe('InProgress');
    const pendingPayment = inspected.body.data.pendingPayment;
    expect(pendingPayment).not.toBeNull();
    expect(pendingPayment?.status).toBe('requires_action');
    expect(pendingPayment?.clientSecret).toBeTruthy();

    const shortfallIntentId = pendingPayment?.paymentIntentId as string;
    const intentsBeforeConfirm = t.payments.listIntents(TENANT);
    expect(intentsBeforeConfirm).toHaveLength(2);
    const primaryIntent = intentsBeforeConfirm.find((i) => i.id !== shortfallIntentId);
    expect(primaryIntent?.status).toBe('captured');
    expect(primaryIntent?.capturedAmountMinor).toBe(1414);

    // Primary hold ledger fields must be visible on GET /sessions/:id while shortfall awaits 3DS
    const pausedCtx = inspected.body.data.session.context;
    expect(pausedCtx.paymentIntentId).toBe(primaryIntent?.id);
    expect(pausedCtx.paymentStatus).toBe('captured');
    expect(pausedCtx.capturedAmountMinor).toBe(1414);
    expect(pausedCtx.paymentShortfallMinor).toBe(2213);
    expect(getLedger(pausedCtx)).toEqual([
      expect.objectContaining({
        paymentIntentId: primaryIntent?.id,
        kind: 'hold',
        status: 'captured',
        capturedAmountMinor: 1414,
      }),
    ]);
    expect(JSON.stringify(inspected.body.data.session)).not.toContain('_secret');

    // Customer passes 3-D Secure authentication and confirms
    t.payments.completeCustomerAction(TENANT, shortfallIntentId, 'succeeded');
    const confirmed = await t.confirm(sessionId, 'alice');
    expect(confirmed.status).toBe(200);
    expect(confirmed.body.data.session.currentState).toBe('Completed');
    expect(confirmed.body.data.pendingPayment).toBeNull();

    const ctx = confirmed.body.data.session.context;
    expect(ctx.capturedAmountMinor).toBe(3627);
    expect(ctx.paymentShortfallMinor).toBe(0);
    expect(ctx.paymentStatus).toBe('captured');

    const ledger = getLedger(ctx);
    expect(ledger).toHaveLength(2);
    expect(ledger[0]).toMatchObject({
      paymentIntentId: primaryIntent?.id,
      kind: 'hold',
      status: 'captured',
      capturedAmountMinor: 1414,
    });
    expect(ledger[1]).toMatchObject({
      paymentIntentId: shortfallIntentId,
      kind: 'shortfall',
      status: 'captured',
      capturedAmountMinor: 2213,
    });

    // Verify primary hold capture was NEVER re-called on confirm
    const primaryCaptures = t.payments
      .getOperationLog()
      .filter(
        (entry) => entry.operation === 'capture' && entry.paymentIntentId === primaryIntent?.id,
      );
    expect(primaryCaptures).toHaveLength(1);
  });

  it('leaves shortfall recorded when COLLECT_PAYMENT_SHORTFALL uses onFailure: record_shortfall and card declines', async () => {
    const t = await setupRideFlow({
      completeEffects: [
        { type: 'RECALCULATE_FINAL_QUOTE' },
        { type: 'CAPTURE_PAYMENT' },
        { type: 'COLLECT_PAYMENT_SHORTFALL', params: { onFailure: 'record_shortfall' } },
      ],
    });
    const { sessionId } = await t.createAuthorizedRide(1414);

    // Inject a definitive card decline only on the second capture (the shortfall charge)
    let captureCount = 0;
    const origCapture = t.payments.capture.bind(t.payments);
    t.payments.capture = async (input) => {
      captureCount += 1;
      if (captureCount === 2) {
        throw new KinetikError('PAYMENT_FAILED', 'Card declined for shortfall');
      }
      return origCapture(input);
    };

    const completed = await t.send(
      sessionId,
      'COMPLETE',
      { actualMetrics: { fareMinor: 3627 } },
      'driver',
    );
    expect(completed.status).toBe(200);
    expect(completed.body.data.session.currentState).toBe('Completed');

    const ctx = completed.body.data.session.context;
    expect(ctx.capturedAmountMinor).toBe(1414);
    expect(ctx.paymentShortfallMinor).toBe(2213);
    expect(ctx.paymentStatus).toBe('captured');

    const ledger = getLedger(ctx);
    expect(ledger).toHaveLength(1);
    expect(ledger[0]).toMatchObject({
      kind: 'hold',
      status: 'captured',
      capturedAmountMinor: 1414,
    });

    // PAYMENT_INDETERMINATE must NEVER be swallowed even with onFailure: record_shortfall
    const { sessionId: s2 } = await t.createAuthorizedRide(1414);
    let s2Captures = 0;
    t.payments.capture = async (input) => {
      s2Captures += 1;
      if (s2Captures === 2) {
        throw new KinetikError('PAYMENT_INDETERMINATE', 'Gateway timeout on shortfall');
      }
      return origCapture(input);
    };
    const indeterminate = await t.send(
      s2,
      'COMPLETE',
      { actualMetrics: { fareMinor: 3627 } },
      'driver',
    );
    expect(indeterminate.status).toBe(503);
    expect(indeterminate.body.error.code).toBe('PAYMENT_INDETERMINATE');
  });

  it('refunds across shortfall and primary PaymentIntents (partial and full) including post-terminal REFUND transition', async () => {
    const t = await setupRideFlow();

    // 1) Partial refund spanning shortfall (2213) + part of primary hold (287) = 2500, then full remaining refund
    const { sessionId: sPartial } = await t.createAuthorizedRide(1414);
    expect(
      (await t.send(sPartial, 'COMPLETE', { actualMetrics: { fareMinor: 3627 } }, 'driver')).status,
    ).toBe(200);

    const partial = await t.send(
      sPartial,
      'PARTIAL_REFUND',
      { refundAmountMinor: 2500, reason: 'route_adjustment' },
      'admin',
    );
    expect(partial.status).toBe(200);
    expect(partial.body.data.session.currentState).toBe('Completed');

    const partialCtx = partial.body.data.session.context;
    expect(partialCtx.refundedAmountMinor).toBe(2500);
    expect(partialCtx.paymentStatus).toBe('captured');

    const partialLedger = getLedger(partialCtx);
    expect(partialLedger).toHaveLength(2);
    const holdAfterPartial = partialLedger.find((e) => e.kind === 'hold');
    const shortfallAfterPartial = partialLedger.find((e) => e.kind === 'shortfall');
    expect(shortfallAfterPartial).toMatchObject({
      status: 'refunded',
      capturedAmountMinor: 2213,
      refundedAmountMinor: 2213,
    });
    expect(holdAfterPartial).toMatchObject({
      status: 'captured',
      capturedAmountMinor: 1414,
      refundedAmountMinor: 287,
    });

    // Verify LIFO order: shortfall intent was refunded before primary hold intent
    const refundOps = t.payments
      .getOperationLog()
      .filter((op) => op.operation === 'refund' && op.sessionId === sPartial);
    expect(refundOps.map((op) => op.paymentIntentId)).toEqual([
      shortfallAfterPartial?.paymentIntentId,
      holdAfterPartial?.paymentIntentId,
    ]);

    // Now post-terminal REFUND transition refunds the remaining 1127 on primary hold and moves to Refunded
    const restRefund = await t.send(sPartial, 'REFUND', {}, 'admin');
    expect(restRefund.status).toBe(200);
    expect(restRefund.body.data.session.currentState).toBe('Refunded');
    expect(restRefund.body.data.session.context.refundedAmountMinor).toBe(3627);
    expect(restRefund.body.data.session.context.paymentStatus).toBe('refunded');

    const finalLedger = getLedger(restRefund.body.data.session.context);
    expect(finalLedger.every((e) => e.status === 'refunded')).toBe(true);
    expect(finalLedger.reduce((sum, e) => sum + e.refundedAmountMinor, 0)).toBe(3627);

    // 2) Single-shot full post-terminal REFUND on a fresh session across both intents
    const { sessionId: sFull } = await t.createAuthorizedRide(1414);
    expect(
      (await t.send(sFull, 'COMPLETE', { actualMetrics: { fareMinor: 3627 } }, 'driver')).status,
    ).toBe(200);

    const fullRefund = await t.send(sFull, 'REFUND', { reason: 'full_dispute' }, 'admin');
    expect(fullRefund.status).toBe(200);
    expect(fullRefund.body.data.session.currentState).toBe('Refunded');
    expect(fullRefund.body.data.session.context.refundedAmountMinor).toBe(3627);
    expect(fullRefund.body.data.session.context.paymentStatus).toBe('refunded');

    const fullLedger = getLedger(fullRefund.body.data.session.context);
    expect(fullLedger).toHaveLength(2);
    expect(fullLedger.find((e) => e.kind === 'shortfall')?.refundedAmountMinor).toBe(2213);
    expect(fullLedger.find((e) => e.kind === 'hold')?.refundedAmountMinor).toBe(1414);

    // 3) Also verify RELEASE_PAYMENT_HOLD updates context.paymentIntents
    const { sessionId: sCancel } = await t.createAuthorizedRide(1414);
    const cancelled = await t.send(sCancel, 'CANCEL', {}, 'alice');
    expect(cancelled.status).toBe(200);
    const cancelLedger = getLedger(cancelled.body.data.session.context);
    expect(cancelLedger).toHaveLength(1);
    expect(cancelLedger[0]).toMatchObject({ kind: 'hold', status: 'released' });
    expect(cancelled.body.data.session.context.paymentStatus).toBe('released');
  });

  it('recovers cleanly when second intent refund fails with PAYMENT_INDETERMINATE', async () => {
    const t = await setupRideFlow();

    // Case 1: Full refund where 2nd intent fails with indeterminate_before
    const { sessionId } = await t.createAuthorizedRide(1414);
    const completed = await t.send(
      sessionId,
      'COMPLETE',
      { actualMetrics: { fareMinor: 3627 } },
      'driver',
    );
    expect(completed.status).toBe(200);
    const completedLedger = getLedger(completed.body.data.session.context);
    const holdId = completedLedger.find((e) => e.kind === 'hold')?.paymentIntentId as string;
    const shortfallId = completedLedger.find((e) => e.kind === 'shortfall')
      ?.paymentIntentId as string;

    // Wrap refund so the 1st call (shortfallId) succeeds, and the 2nd call (holdId) fails once with PAYMENT_INDETERMINATE
    let failHoldOnce = true;
    const origRefund = t.payments.refund.bind(t.payments);
    t.payments.refund = async (input) => {
      if (input.sessionId === sessionId && input.paymentIntentId === holdId && failHoldOnce) {
        failHoldOnce = false;
        throw new KinetikError('PAYMENT_INDETERMINATE', 'Network timeout refunding primary hold');
      }
      return origRefund(input);
    };

    const firstAttempt = await t.send(sessionId, 'REFUND', {}, 'admin', 'refund_key_1');
    expect(firstAttempt.status).toBe(503);
    expect(firstAttempt.body.error.code).toBe('PAYMENT_INDETERMINATE');

    // Shortfall intent is already refunded at provider; hold is still captured
    expect((await t.payments.getPaymentIntent(TENANT, shortfallId))?.status).toBe('refunded');
    expect((await t.payments.getPaymentIntent(TENANT, holdId))?.status).toBe('captured');

    // Retry REFUND: must skip already-refunded shortfall intent and refund only primary hold
    const retry = await t.send(sessionId, 'REFUND', {}, 'admin', 'refund_key_1');
    expect(retry.status).toBe(200);
    expect(retry.body.data.session.currentState).toBe('Refunded');
    expect(retry.body.data.session.context.refundedAmountMinor).toBe(3627);
    expect(retry.body.data.session.context.paymentStatus).toBe('refunded');

    // No internal progress key leaked to committed context
    expect(retry.body.data.session.context).not.toHaveProperty('__kinetikRefundProgress');

    // Shortfall refund was called ONCE (never re-sent on retry); hold refund was called once after the fault
    const ops = t.payments
      .getOperationLog()
      .filter((op) => op.operation === 'refund' && op.sessionId === sessionId);
    const shortfallRefundOps = ops.filter((op) => op.paymentIntentId === shortfallId);
    const holdRefundOps = ops.filter((op) => op.paymentIntentId === holdId);
    expect(shortfallRefundOps).toHaveLength(1);
    expect(holdRefundOps).toHaveLength(1);
    expect(shortfallRefundOps[0]?.idempotencyKey).toMatch(new RegExp(`:${shortfallId}$`));
    expect(holdRefundOps[0]?.idempotencyKey).toMatch(new RegExp(`:${holdId}$`));

    // Case 2: Partial refund (2500 = 2213 shortfall + 287 hold) where 2nd intent fails with indeterminate_after
    const { sessionId: s2 } = await t.createAuthorizedRide(1414);
    const comp2 = await t.send(s2, 'COMPLETE', { actualMetrics: { fareMinor: 3627 } }, 'driver');
    expect(comp2.status).toBe(200);
    const ledger2 = getLedger(comp2.body.data.session.context);
    const holdId2 = ledger2.find((e) => e.kind === 'hold')?.paymentIntentId as string;
    const shortfallId2 = ledger2.find((e) => e.kind === 'shortfall')?.paymentIntentId as string;

    let failHoldAfterOnce = true;
    t.payments.refund = async (input) => {
      const result = await origRefund(input);
      if (input.sessionId === s2 && input.paymentIntentId === holdId2 && failHoldAfterOnce) {
        failHoldAfterOnce = false;
        throw new KinetikError(
          'PAYMENT_INDETERMINATE',
          'Response lost after provider refunded hold',
        );
      }
      return result;
    };

    const firstPartial = await t.send(s2, 'PARTIAL_REFUND', { refundAmountMinor: 2500 }, 'admin');
    expect(firstPartial.status).toBe(503);
    expect(firstPartial.body.error.code).toBe('PAYMENT_INDETERMINATE');

    // Retry must skip shortfallId2 and replay holdId2's idempotency key for 287 (NOT refund 1414 or double-refund!)
    const retryPartial = await t.send(s2, 'PARTIAL_REFUND', { refundAmountMinor: 2500 }, 'admin');
    expect(retryPartial.status).toBe(200);
    expect(retryPartial.body.data.session.context.refundedAmountMinor).toBe(2500);
    expect(retryPartial.body.data.session.context.paymentStatus).toBe('captured');

    const ops2 = t.payments
      .getOperationLog()
      .filter((op) => op.operation === 'refund' && op.sessionId === s2);
    const shortfallOps2 = ops2.filter((op) => op.paymentIntentId === shortfallId2);
    const holdOps2 = ops2.filter((op) => op.paymentIntentId === holdId2);
    expect(shortfallOps2).toHaveLength(1);
    expect(holdOps2).toHaveLength(2);
    expect(holdOps2[0]?.idempotencyKey).toBe(holdOps2[1]?.idempotencyKey);
    expect(holdOps2[1]?.replayedFromCache).toBe(true);
    expect((await t.payments.getPaymentIntent(TENANT, holdId2))?.refundedAmountMinor).toBe(287);
    expect((await t.payments.getPaymentIntent(TENANT, shortfallId2))?.refundedAmountMinor).toBe(
      2213,
    );

    // Case 3: Definitive PAYMENT_FAILED on 2nd intent does not roll back 1st intent progress;
    // retrying skips 1st intent and retries 2nd intent with incremented attempt key.
    const { sessionId: s3 } = await t.createAuthorizedRide(1414);
    const comp3 = await t.send(s3, 'COMPLETE', { actualMetrics: { fareMinor: 3627 } }, 'driver');
    expect(comp3.status).toBe(200);
    const ledger3 = getLedger(comp3.body.data.session.context);
    const holdId3 = ledger3.find((e) => e.kind === 'hold')?.paymentIntentId as string;
    const shortfallId3 = ledger3.find((e) => e.kind === 'shortfall')?.paymentIntentId as string;

    let failHoldDefinitiveOnce = true;
    t.payments.refund = async (input) => {
      if (input.sessionId === s3 && input.paymentIntentId === holdId3 && failHoldDefinitiveOnce) {
        failHoldDefinitiveOnce = false;
        throw new KinetikError('PAYMENT_FAILED', 'Temporary provider rejection on hold refund');
      }
      return origRefund(input);
    };

    const failedRefund3 = await t.send(s3, 'REFUND', {}, 'admin');
    expect(failedRefund3.status).toBe(402);

    const retryRefund3 = await t.send(s3, 'REFUND', {}, 'admin');
    expect(retryRefund3.status).toBe(200);
    expect(retryRefund3.body.data.session.currentState).toBe('Refunded');
    expect(retryRefund3.body.data.session.context.refundedAmountMinor).toBe(3627);
    expect(retryRefund3.body.data.session.context.paymentStatus).toBe('refunded');
    expect(retryRefund3.body.data.session.context).not.toHaveProperty('__kinetikRefundProgress');

    const ops3 = t.payments
      .getOperationLog()
      .filter((op) => op.operation === 'refund' && op.sessionId === s3);
    expect(ops3.filter((op) => op.paymentIntentId === shortfallId3)).toHaveLength(1);
    expect(ops3.filter((op) => op.paymentIntentId === holdId3)).toHaveLength(1);
  });

  it('rejects invalid negative, zero, float, or non-numeric refundAmountMinor without triggering a full refund', async () => {
    const t = await setupRideFlow();
    const { sessionId } = await t.createAuthorizedRide(1414);
    expect(
      (await t.send(sessionId, 'COMPLETE', { actualMetrics: { fareMinor: 3627 } }, 'driver'))
        .status,
    ).toBe(200);

    for (const invalidAmount of [-100, 0, 12.5, '100', null]) {
      const res = await t.send(
        sessionId,
        'PARTIAL_REFUND',
        { refundAmountMinor: invalidAmount },
        'admin',
      );
      expect(res.status).toBe(402);
      expect(res.body.error.code).toBe('PAYMENT_FAILED');
    }

    // Zero provider refund calls should have occurred
    const refundOps = t.payments
      .getOperationLog()
      .filter((op) => op.operation === 'refund' && op.sessionId === sessionId);
    expect(refundOps).toHaveLength(0);

    // Also verify legacy session (without context.paymentIntents) rejects negative/float refundAmountMinor
    const stored = await t.storage.getSessionById(TENANT, sessionId);
    expect(stored).not.toBeNull();
    if (stored) {
      const { paymentIntents: _removed, ...legacyContext } = stored.context;
      await t.storage.compareAndSaveSession(
        TENANT,
        { ...stored, revision: (stored.revision ?? 0) + 1, context: legacyContext },
        stored.revision ?? 0,
      );
    }

    for (const invalidAmount of [-50, 0, 9.99]) {
      const res = await t.send(
        sessionId,
        'PARTIAL_REFUND',
        { refundAmountMinor: invalidAmount },
        'admin',
      );
      expect(res.status).toBe(402);
      expect(res.body.error.code).toBe('PAYMENT_FAILED');
    }
    expect(
      t.payments
        .getOperationLog()
        .filter((op) => op.operation === 'refund' && op.sessionId === sessionId),
    ).toHaveLength(0);

    // Also verify invalid effect.params.amountMinor is rejected in both validateWorkflow and executeEffects
    await expect(
      setupRideFlow({
        refundEffects: [{ type: 'REFUND_PAYMENT', params: { amountMinor: -25 } }],
      }),
    ).rejects.toThrow(KinetikValidationError);

    const completedSession = await t.storage.getSessionById(TENANT, sessionId);
    expect(completedSession).not.toBeNull();
    if (!completedSession) {
      return;
    }
    await expect(
      executeEffects({
        tenantId: TENANT,
        session: completedSession,
        effects: [{ type: 'REFUND_PAYMENT', params: { amountMinor: -25 } }],
        payload: {},
        actor: { id: 'admin', role: 'admin' },
        timestamp: '2026-12-22T08:05:00.000Z',
        now: () => '2026-12-22T08:05:00.000Z',
        inventoryTtlSeconds: 900,
        storage: t.storage,
        payments: t.payments,
        eventBus: new MemoryEventBusAdapter(),
        generateId: (prefix) => `${prefix}_1`,
      }),
    ).rejects.toMatchObject({
      code: 'INVALID_EFFECT_PARAMS',
    });
    expect(
      t.payments
        .getOperationLog()
        .filter((op) => op.operation === 'refund' && op.sessionId === sessionId),
    ).toHaveLength(0);
  });

  it('checkpoints Intent #1 refund via onContextProgress before publishing payment.updated', async () => {
    const baseBus = new MemoryEventBusAdapter();
    const probe: {
      failFirstRefundPublish: boolean;
      persistedStatusAtPublish?: string;
      targetSessionId?: string;
      shortfallIntentId?: string;
      storage?: Awaited<ReturnType<typeof setupRideFlow>>['storage'];
    } = { failFirstRefundPublish: true };

    const eventBus: MemoryEventBusAdapter = Object.assign(Object.create(baseBus), {
      subscribe: baseBus.subscribe.bind(baseBus),
      subscribeTenant: baseBus.subscribeTenant.bind(baseBus),
      publish: async (event: Parameters<MemoryEventBusAdapter['publish']>[0]) => {
        if (
          event.type === 'payment.updated' &&
          event.sessionId === probe.targetSessionId &&
          event.data.paymentIntentId === probe.shortfallIntentId &&
          event.data.status === 'refunded'
        ) {
          const persisted = await probe.storage?.getSessionById(TENANT, event.sessionId);
          const pendingIntents = persisted?.pendingTransition?.outcome.context.paymentIntents as
            | SessionPaymentEntry[]
            | undefined;
          probe.persistedStatusAtPublish = pendingIntents?.find(
            (e) => e.paymentIntentId === probe.shortfallIntentId,
          )?.status;

          if (probe.failFirstRefundPublish) {
            probe.failFirstRefundPublish = false;
            throw new KinetikError('EVENT_BUS_UNAVAILABLE', 'Simulated event bus outage');
          }
        }
        return baseBus.publish(event);
      },
    });

    const t = await setupRideFlow({ eventBus });
    probe.storage = t.storage;

    const { sessionId } = await t.createAuthorizedRide(1414);
    const completed = await t.send(
      sessionId,
      'COMPLETE',
      { actualMetrics: { fareMinor: 3627 } },
      'driver',
    );
    expect(completed.status).toBe(200);
    const completedLedger = getLedger(completed.body.data.session.context);
    const shortfallIntentId = completedLedger.find((e) => e.kind === 'shortfall')
      ?.paymentIntentId as string;
    const holdIntentId = completedLedger.find((e) => e.kind === 'hold')?.paymentIntentId as string;
    probe.shortfallIntentId = shortfallIntentId;
    probe.targetSessionId = sessionId;

    // First REFUND fails during eventBus.publish after Intent #1 refund was already checkpointed
    const first = await t.send(sessionId, 'REFUND', {}, 'admin');
    expect(first.status).toBe(400);
    expect(first.body.error.code).toBe('EVENT_BUS_UNAVAILABLE');
    // The durable CAS checkpoint MUST already have recorded Intent #1 as refunded before publish ran
    expect(probe.persistedStatusAtPublish).toBe('refunded');

    // Retry REFUND: must NOT roll back or replay Intent #1; only Intent #2 is refunded
    const retry = await t.send(sessionId, 'REFUND', {}, 'admin');
    expect(retry.status).toBe(200);
    expect(retry.body.data.session.currentState).toBe('Refunded');
    expect(retry.body.data.session.context.refundedAmountMinor).toBe(3627);
    expect(retry.body.data.session.context.paymentStatus).toBe('refunded');

    const refundOps = t.payments
      .getOperationLog()
      .filter((op) => op.operation === 'refund' && op.sessionId === sessionId);
    expect(refundOps.filter((op) => op.paymentIntentId === shortfallIntentId)).toHaveLength(1);
    expect(refundOps.filter((op) => op.paymentIntentId === holdIntentId)).toHaveLength(1);
  });

  it('preserves ledger paymentMethodId when adapter returns empty string on capture so COLLECT_PAYMENT_SHORTFALL succeeds', async () => {
    const t = await setupRideFlow({
      wrapPayments: (payments) => ({
        createHold: payments.createHold.bind(payments),
        releaseHold: payments.releaseHold.bind(payments),
        refund: payments.refund.bind(payments),
        getPaymentIntent: payments.getPaymentIntent.bind(payments),
        capture: async (input) => {
          const result = await payments.capture(input);
          // Simulate StripePaymentAdapter.toPaymentIntentRecord returning "" when payment_method is omitted
          if (input.paymentIntentId) {
            return { ...result, paymentMethodId: '' };
          }
          return result;
        },
      }),
    });

    const { sessionId } = await t.createAuthorizedRide(1414);

    // Clear top-level context.paymentMethodId so COLLECT_PAYMENT_SHORTFALL must rely on the ledger entry
    const stored = await t.storage.getSessionById(TENANT, sessionId);
    expect(stored).not.toBeNull();
    if (stored) {
      const { paymentMethodId: _removed, ...restContext } = stored.context;
      await t.storage.compareAndSaveSession(
        TENANT,
        { ...stored, revision: (stored.revision ?? 0) + 1, context: restContext },
        stored.revision ?? 0,
      );
    }

    const completed = await t.send(
      sessionId,
      'COMPLETE',
      { actualMetrics: { fareMinor: 3627 } },
      'driver',
    );
    expect(completed.status).toBe(200);
    expect(completed.body.data.session.context.capturedAmountMinor).toBe(3627);
    expect(completed.body.data.session.context.paymentShortfallMinor).toBe(0);

    const ledger = getLedger(completed.body.data.session.context);
    expect(ledger).toHaveLength(2);
    expect(ledger[0]?.paymentMethodId).toBe(CARD.paymentMethodId);
    expect(ledger[1]?.paymentMethodId).toBe(CARD.paymentMethodId);
  });

  it('surfaces captured primary hold ledger on GET /sessions/:id and reconciler while shortfall awaits 3DS', async () => {
    const t = await setupRideFlow({
      requiresAction: (input) => input.amountMinor === 2213,
    });
    const { sessionId } = await t.createAuthorizedRide(1414);

    const paused = await t.send(
      sessionId,
      'COMPLETE',
      { actualMetrics: { fareMinor: 3627 } },
      'driver',
    );
    expect(paused.status).toBe(402);
    expect(paused.body.error.code).toBe('PAYMENT_ACTION_REQUIRED');

    const inspected = await t.get(sessionId, 'alice');
    expect(inspected.status).toBe(200);
    const ctx = inspected.body.data.session.context;
    const shortfallIntentId = inspected.body.data.pendingPayment?.paymentIntentId as string;
    const primaryIntent = t.payments.listIntents(TENANT).find((i) => i.id !== shortfallIntentId);

    expect(ctx.paymentIntentId).toBe(primaryIntent?.id);
    expect(ctx.paymentStatus).toBe('captured');
    expect(ctx.capturedAmountMinor).toBe(1414);
    expect(ctx.paymentShortfallMinor).toBe(2213);
    expect(getLedger(ctx)).toEqual([
      expect.objectContaining({
        paymentIntentId: primaryIntent?.id,
        kind: 'hold',
        status: 'captured',
        capturedAmountMinor: 1414,
      }),
    ]);

    const recon = await t.server.reconcile(TENANT, { dryRun: true });
    expect(recon.summary.awaitingCustomerActionCount).toBe(1);
    expect(recon.pendingTransitions[0]).toMatchObject({
      sessionId,
      outcome: 'awaiting_customer_action',
    });
    expect(recon.summary.shortfallCount).toBe(1);
    expect(recon.shortfalls[0]).toMatchObject({
      sessionId,
      currentState: 'InProgress',
      paymentIntentId: primaryIntent?.id,
      capturedAmountMinor: 1414,
      shortfallMinor: 2213,
      currency: 'USD',
    });
  });

  it('immediately cancels waiting shortfall PI on onRequiresAction: record_shortfall, or records capture if already captured', async () => {
    const t = await setupRideFlow({
      requiresAction: (input) => input.amountMinor === 2213,
      completeEffects: [
        { type: 'RECALCULATE_FINAL_QUOTE' },
        { type: 'CAPTURE_PAYMENT' },
        { type: 'COLLECT_PAYMENT_SHORTFALL', params: { onRequiresAction: 'record_shortfall' } },
      ],
    });
    const { sessionId } = await t.createAuthorizedRide(1414);

    const completed = await t.send(
      sessionId,
      'COMPLETE',
      { actualMetrics: { fareMinor: 3627 } },
      'driver',
    );
    expect(completed.status).toBe(200);
    expect(completed.body.data.session.currentState).toBe('Completed');

    const ctx = completed.body.data.session.context;
    expect(ctx.paymentStatus).toBe('captured');
    expect(ctx.capturedAmountMinor).toBe(1414);
    expect(ctx.paymentShortfallMinor).toBe(2213);
    expect(getLedger(ctx)).toHaveLength(1);
    expect(getLedger(ctx)[0]).toMatchObject({
      kind: 'hold',
      status: 'captured',
      capturedAmountMinor: 1414,
    });

    const shortfallIntent = t.payments
      .listIntents(TENANT)
      .find((i) => i.sessionId === sessionId && i.authorizedAmountMinor === 2213);
    expect(shortfallIntent?.status).toBe('released');
    expect(
      t.payments
        .getOperationLog()
        .filter(
          (op) => op.operation === 'releaseHold' && op.paymentIntentId === shortfallIntent?.id,
        ),
    ).toHaveLength(1);

    // Late 3DS completion right before releaseHold returns 'captured' -> records capture instead
    const { sessionId: sCaptured } = await t.createAuthorizedRide(1414);
    const origRelease = t.payments.releaseHold.bind(t.payments);
    t.payments.releaseHold = async (input) => {
      t.payments.completeCustomerAction(TENANT, input.paymentIntentId, 'succeeded');
      return origRelease(input);
    };

    const capturedRes = await t.send(
      sCaptured,
      'COMPLETE',
      { actualMetrics: { fareMinor: 3627 } },
      'driver',
    );
    expect(capturedRes.status).toBe(200);
    expect(capturedRes.body.data.session.currentState).toBe('Completed');
    expect(capturedRes.body.data.session.context.capturedAmountMinor).toBe(3627);
    expect(capturedRes.body.data.session.context.paymentShortfallMinor).toBe(0);
    expect(getLedger(capturedRes.body.data.session.context)).toHaveLength(2);
    expect(
      t.payments
        .getOperationLog()
        .filter((op) => op.operation === 'capture' && op.sessionId === sCaptured),
    ).toHaveLength(2);

    // Stripe-like releaseHold throwing PAYMENT_FAILED after capture -> getPaymentIntent confirms 'captured'
    const { sessionId: sStripeRace } = await t.createAuthorizedRide(1414);
    t.payments.releaseHold = async (input) => {
      t.payments.completeCustomerAction(TENANT, input.paymentIntentId, 'succeeded');
      throw new KinetikError('PAYMENT_FAILED', 'Cannot cancel a succeeded PaymentIntent');
    };

    const stripeRaceRes = await t.send(
      sStripeRace,
      'COMPLETE',
      { actualMetrics: { fareMinor: 3627 } },
      'driver',
    );
    expect(stripeRaceRes.status).toBe(200);
    expect(stripeRaceRes.body.data.session.context.capturedAmountMinor).toBe(3627);
    expect(stripeRaceRes.body.data.session.context.paymentShortfallMinor).toBe(0);
    expect(
      t.payments
        .getOperationLog()
        .filter((op) => op.operation === 'capture' && op.sessionId === sStripeRace),
    ).toHaveLength(2);

    // Invalid params rejected cleanly in both validateWorkflow and executeEffects
    await expect(
      setupRideFlow({
        completeEffects: [
          { type: 'RECALCULATE_FINAL_QUOTE' },
          { type: 'CAPTURE_PAYMENT' },
          {
            type: 'COLLECT_PAYMENT_SHORTFALL',
            params: { onRequiresAction: 'ignore' },
          },
        ],
      }),
    ).rejects.toThrow(KinetikValidationError);

    await expect(
      setupRideFlow({
        completeEffects: [
          { type: 'RECALCULATE_FINAL_QUOTE' },
          { type: 'CAPTURE_PAYMENT' },
          {
            type: 'COLLECT_PAYMENT_SHORTFALL',
            params: { onFailure: 'record_shortfall', requiresActionTimeoutSeconds: 0 },
          },
        ],
      }),
    ).rejects.toThrow(KinetikValidationError);

    const tBadParams = await setupRideFlow();
    const { sessionId: sBadParams } = await tBadParams.createAuthorizedRide(1414);
    const badParamsSession = await tBadParams.storage.getSessionById(TENANT, sBadParams);
    expect(badParamsSession).not.toBeNull();
    if (!badParamsSession) {
      return;
    }

    await expect(
      executeEffects({
        tenantId: TENANT,
        session: {
          ...badParamsSession,
          context: { ...badParamsSession.context, paymentShortfallMinor: 2213 },
        },
        effects: [
          {
            type: 'COLLECT_PAYMENT_SHORTFALL',
            params: { onRequiresAction: 'ignore' },
          },
        ],
        payload: {},
        actor: { id: 'driver', role: 'operator' },
        timestamp: '2026-12-22T08:05:00.000Z',
        now: () => '2026-12-22T08:05:00.000Z',
        inventoryTtlSeconds: 900,
        storage: tBadParams.storage,
        payments: tBadParams.payments,
        eventBus: new MemoryEventBusAdapter(),
        generateId: (prefix) => `${prefix}_1`,
      }),
    ).rejects.toMatchObject({
      code: 'INVALID_EFFECT_PARAMS',
    });

    await expect(
      executeEffects({
        tenantId: TENANT,
        session: {
          ...badParamsSession,
          context: { ...badParamsSession.context, paymentShortfallMinor: 2213 },
        },
        effects: [
          {
            type: 'COLLECT_PAYMENT_SHORTFALL',
            params: { onFailure: 'record_shortfall', requiresActionTimeoutSeconds: 0 },
          },
        ],
        payload: {},
        actor: { id: 'driver', role: 'operator' },
        timestamp: '2026-12-22T08:05:00.000Z',
        now: () => '2026-12-22T08:05:00.000Z',
        inventoryTtlSeconds: 900,
        storage: tBadParams.storage,
        payments: tBadParams.payments,
        eventBus: new MemoryEventBusAdapter(),
        generateId: (prefix) => `${prefix}_2`,
      }),
    ).rejects.toMatchObject({
      code: 'INVALID_EFFECT_PARAMS',
    });
  });

  it('sets default 900s expiresAt and fallbackToShortfall with onFailure: record_shortfall and resolves after timeout via sweep/reconcile', async () => {
    const eventBus = new MemoryEventBusAdapter();
    const publishedEvents: KinetikStreamEvent[] = [];
    const t = await setupRideFlow({
      eventBus,
      requiresAction: (input) => input.amountMinor === 2213,
      completeEffects: [
        { type: 'RECALCULATE_FINAL_QUOTE' },
        { type: 'CAPTURE_PAYMENT' },
        { type: 'COLLECT_PAYMENT_SHORTFALL', params: { onFailure: 'record_shortfall' } },
      ],
    });
    const { sessionId } = await t.createAuthorizedRide(1414);
    eventBus.subscribe(TENANT, sessionId, (event) => {
      publishedEvents.push(event);
    });

    const paused = await t.send(
      sessionId,
      'COMPLETE',
      { actualMetrics: { fareMinor: 3627 } },
      'driver',
    );
    expect(paused.status).toBe(402);

    const storedPaused = await t.storage.getSessionById(TENANT, sessionId);
    const awaiting = storedPaused?.pendingTransition?.awaitingPayment;
    const expectedExpiresAt = new Date(
      Date.parse(storedPaused?.pendingTransition?.startedAt ?? '') + 900_000,
    ).toISOString();
    expect(awaiting).toMatchObject({
      fallbackToShortfall: true,
      expiresAt: expectedExpiresAt,
    });
    const shortfallIntentId = awaiting?.paymentIntentId as string;

    // Early confirm before 900s must NOT clear or extend expiresAt
    t.advance(300);
    const earlyConfirm = await t.confirm(sessionId, 'alice');
    expect(earlyConfirm.status).toBe(402);
    const afterEarlyConfirm = await t.storage.getSessionById(TENANT, sessionId);
    expect(afterEarlyConfirm?.pendingTransition?.awaitingPayment).toMatchObject({
      paymentIntentId: shortfallIntentId,
      fallbackToShortfall: true,
      expiresAt: expectedExpiresAt,
    });

    // At 899s: still awaiting customer action
    t.advance(599);
    const beforeExpiry = await t.server.reconcile(TENANT, { dryRun: false });
    expect(beforeExpiry.summary.awaitingCustomerActionCount).toBe(1);
    expect(beforeExpiry.summary.resumedCount).toBe(0);
    expect((await t.payments.getPaymentIntent(TENANT, shortfallIntentId))?.status).toBe(
      'requires_action',
    );

    // At 901s: dry-run reports would resume without canceling PI
    t.advance(2);
    const dryAfterExpiry = await t.server.reconcile(TENANT, { dryRun: true });
    expect(dryAfterExpiry.pendingTransitions[0]?.outcome).toBe('dry_run_would_resume');
    expect((await t.payments.getPaymentIntent(TENANT, shortfallIntentId))?.status).toBe(
      'requires_action',
    );

    // Capture lease and idempotencyKey seen when releaseHold runs during sweep
    let leaseAtRelease: string | undefined;
    let idempotencyKeyAtRelease: string | undefined;
    const origRelease = t.payments.releaseHold.bind(t.payments);
    t.payments.releaseHold = async (input) => {
      const current = await t.storage.getSessionById(TENANT, sessionId);
      leaseAtRelease = current?.pendingTransition?.leaseExpiresAt;
      idempotencyKeyAtRelease = input.idempotencyKey;
      return origRelease(input);
    };
    const pendingBeforeSweep = (await t.storage.getSessionById(TENANT, sessionId))
      ?.pendingTransition;
    const expectedCancelKey = `${pendingBeforeSweep?.id}:a${pendingBeforeSweep?.attempt}:COLLECT_PAYMENT_SHORTFALL:2:cancel_requires_action`;

    // Live sweep cancels waiting shortfall PI under CAS lease and completes transition with shortfall recorded
    const swept = await t.server.sweep(TENANT);
    expect(swept.summary.reconciledResumedCount).toBe(1);
    expect(swept.reconciliation?.pendingTransitions[0]).toMatchObject({
      sessionId,
      outcome: 'resumed',
      newState: 'Completed',
      reason: 'Shortfall requires_action timed out and was recorded as shortfall',
    });
    expect(Date.parse(leaseAtRelease ?? '')).toBeGreaterThan(Date.parse(swept.sweptAt));
    expect(idempotencyKeyAtRelease).toBe(expectedCancelKey);

    const shortfallReleasedEvent = publishedEvents.find(
      (event) =>
        event.type === 'payment.updated' &&
        event.data.paymentIntentId === shortfallIntentId &&
        event.data.status === 'released',
    );
    expect(shortfallReleasedEvent?.data).toMatchObject({
      paymentIntentId: shortfallIntentId,
      kind: 'shortfall',
      status: 'released',
      currency: 'USD',
      reason: 'requires_action_fallback',
    });

    const finished = await t.get(sessionId, 'alice');
    expect(finished.status).toBe(200);
    expect(finished.body.data.session.currentState).toBe('Completed');
    expect(finished.body.data.pendingPayment).toBeNull();
    expect(finished.body.data.session.context.capturedAmountMinor).toBe(1414);
    expect(finished.body.data.session.context.paymentShortfallMinor).toBe(2213);
    expect(finished.body.data.session.context.paymentStatus).toBe('captured');
    expect((await t.payments.getPaymentIntent(TENANT, shortfallIntentId))?.status).toBe('released');
    expect(swept.reconciliation?.summary.shortfallCount).toBe(1);
    expect(swept.reconciliation?.shortfalls[0]).toMatchObject({
      sessionId,
      currentState: 'Completed',
      capturedAmountMinor: 1414,
      shortfallMinor: 2213,
    });
  });

  it('commits late 3DS shortfall capture right before timeout with zero double-charge', async () => {
    const t = await setupRideFlow({
      requiresAction: (input) => input.amountMinor === 2213,
      completeEffects: [
        { type: 'RECALCULATE_FINAL_QUOTE' },
        { type: 'CAPTURE_PAYMENT' },
        {
          type: 'COLLECT_PAYMENT_SHORTFALL',
          params: { onFailure: 'record_shortfall', requiresActionTimeoutSeconds: 60 },
        },
      ],
    });

    // Case 1: releaseHold returns 'captured' after customer completes 3DS right before cancel
    const { sessionId: s1 } = await t.createAuthorizedRide(1414);
    expect(
      (await t.send(s1, 'COMPLETE', { actualMetrics: { fareMinor: 3627 } }, 'driver')).status,
    ).toBe(402);
    const pi1 = (await t.storage.getSessionById(TENANT, s1))?.pendingTransition?.awaitingPayment
      ?.paymentIntentId as string;

    const origRelease = t.payments.releaseHold.bind(t.payments);
    t.payments.releaseHold = async (input) => {
      if (input.paymentIntentId === pi1) {
        t.payments.completeCustomerAction(TENANT, input.paymentIntentId, 'succeeded');
      }
      return origRelease(input);
    };

    t.advance(61);
    const recon1 = await t.server.reconcile(TENANT, { dryRun: false });
    expect(recon1.summary.resumedCount).toBe(1);
    expect(recon1.summary.shortfallCount).toBe(0);

    const done1 = await t.get(s1, 'alice');
    expect(done1.body.data.session.currentState).toBe('Completed');
    expect(done1.body.data.session.context.capturedAmountMinor).toBe(3627);
    expect(done1.body.data.session.context.paymentShortfallMinor).toBe(0);
    expect(getLedger(done1.body.data.session.context)).toHaveLength(2);
    expect(
      t.payments
        .getOperationLog()
        .filter((op) => op.operation === 'capture' && op.sessionId === s1),
    ).toHaveLength(2);

    // Case 2: getPaymentIntent already reports 'captured' at timeout -> commits without calling releaseHold
    const { sessionId: s2 } = await t.createAuthorizedRide(1414);
    expect(
      (await t.send(s2, 'COMPLETE', { actualMetrics: { fareMinor: 3627 } }, 'driver')).status,
    ).toBe(402);
    const pi2 = (await t.storage.getSessionById(TENANT, s2))?.pendingTransition?.awaitingPayment
      ?.paymentIntentId as string;
    t.payments.completeCustomerAction(TENANT, pi2, 'succeeded');
    const releaseCallsBefore = t.payments
      .getOperationLog()
      .filter((op) => op.operation === 'releaseHold' && op.paymentIntentId === pi2).length;

    t.advance(61);
    const recon2 = await t.server.sweep(TENANT);
    expect(recon2.summary.reconciledResumedCount).toBe(1);
    expect(recon2.summary.shortfallCount).toBe(0);
    expect(
      t.payments
        .getOperationLog()
        .filter((op) => op.operation === 'releaseHold' && op.paymentIntentId === pi2).length,
    ).toBe(releaseCallsBefore);
    const done2 = await t.get(s2, 'alice');
    expect(done2.body.data.session.currentState).toBe('Completed');
    expect(done2.body.data.session.context.capturedAmountMinor).toBe(3627);
    expect(done2.body.data.session.context.paymentShortfallMinor).toBe(0);
    expect(
      t.payments
        .getOperationLog()
        .filter((op) => op.operation === 'capture' && op.sessionId === s2),
    ).toHaveLength(2);
  });

  it('does not mark lastFailure definitive when state timeout sweeps during awaitingPayment shortfall and reports paused shortfall in reconciler', async () => {
    const t = await setupRideFlow({
      requiresAction: (input) => input.amountMinor === 2213,
      inProgressTimeout: {
        afterSeconds: 300,
        event: 'IN_PROGRESS_TIMEOUT',
        target: 'Cancelled',
      },
      completeEffects: [
        { type: 'RECALCULATE_FINAL_QUOTE' },
        { type: 'CAPTURE_PAYMENT' },
        { type: 'COLLECT_PAYMENT_SHORTFALL', params: { onFailure: 'record_shortfall' } },
      ],
    });
    const { sessionId } = await t.createAuthorizedRide(1414);

    const paused = await t.send(
      sessionId,
      'COMPLETE',
      { actualMetrics: { fareMinor: 3627 } },
      'driver',
    );
    expect(paused.status).toBe(402);

    const storedBefore = await t.storage.getSessionById(TENANT, sessionId);
    const shortfallIntentId = storedBefore?.pendingTransition?.awaitingPayment
      ?.paymentIntentId as string;
    const primaryIntent = t.payments.listIntents(TENANT).find((i) => i.id !== shortfallIntentId);
    expect(primaryIntent?.status).toBe('captured');

    // Manual CANCEL while shortfall awaits 3DS must refuse without canceling or marking definitive
    const cancelAttempt = await t.send(sessionId, 'CANCEL', {}, 'alice');
    expect(cancelAttempt.status).toBe(409);
    expect(cancelAttempt.body.error.code).toBe('TRANSITION_PENDING');
    const afterCancel = await t.storage.getSessionById(TENANT, sessionId);
    expect(afterCancel?.pendingTransition?.lastFailure).not.toBe('definitive');
    expect(afterCancel?.pendingTransition?.awaitingPayment?.paymentIntentId).toBe(
      shortfallIntentId,
    );
    expect((await t.payments.getPaymentIntent(TENANT, shortfallIntentId))?.status).toBe(
      'requires_action',
    );

    // Advance past InProgress state timeout (300s) but before shortfall 900s fallback timeout
    t.advance(301);
    const swept = await t.server.sweep(TENANT);
    expect(swept.summary.firedTimeoutCount).toBe(0);
    expect(swept.timeouts[0]).toMatchObject({
      sessionId,
      fromState: 'InProgress',
      event: 'IN_PROGRESS_TIMEOUT',
      outcome: 'skipped_pending',
    });

    const afterSweep = await t.storage.getSessionById(TENANT, sessionId);
    expect(afterSweep?.currentState).toBe('InProgress');
    expect(afterSweep?.pendingTransition?.lastFailure).not.toBe('definitive');
    expect(afterSweep?.pendingTransition?.awaitingPayment?.paymentIntentId).toBe(shortfallIntentId);
    expect((await t.payments.getPaymentIntent(TENANT, shortfallIntentId))?.status).toBe(
      'requires_action',
    );

    expect(swept.reconciliation?.summary.awaitingCustomerActionCount).toBe(1);
    expect(swept.reconciliation?.summary.skippedDefinitiveCount).toBe(0);
    expect(swept.reconciliation?.summary.shortfallCount).toBe(1);
    expect(swept.reconciliation?.shortfalls[0]).toMatchObject({
      sessionId,
      currentState: 'InProgress',
      paymentIntentId: primaryIntent?.id,
      capturedAmountMinor: 1414,
      shortfallMinor: 2213,
      currency: 'USD',
    });

    // Legacy session check: reconciler also reports a pre-fix paused shortfall session whose
    // top-level context was not yet mirrored
    if (afterSweep) {
      const { paymentShortfallMinor: _removedShortfall, ...restLegacyContext } = afterSweep.context;
      const legacyContext = {
        ...restLegacyContext,
        paymentStatus: 'authorized',
        capturedAmountMinor: 0,
      };
      await t.storage.compareAndSaveSession(
        TENANT,
        {
          ...afterSweep,
          revision: (afterSweep.revision ?? 0) + 1,
          context: legacyContext,
        },
        afterSweep.revision ?? 0,
      );
    }
    const legacyRecon = await t.server.reconcile(TENANT, { dryRun: true });
    expect(legacyRecon.summary.shortfallCount).toBe(1);
    expect(legacyRecon.shortfalls[0]).toMatchObject({
      sessionId,
      paymentIntentId: primaryIntent?.id,
      capturedAmountMinor: 1414,
      shortfallMinor: 2213,
    });
  });

  it('omits cancel_requires_action idempotencyKey when executeEffects is called without idempotencyKey', async () => {
    const t = await setupRideFlow({
      requiresAction: (input) => input.amountMinor === 2213,
    });
    const { sessionId } = await t.createAuthorizedRide(1414);
    const stored = await t.storage.getSessionById(TENANT, sessionId);
    expect(stored).not.toBeNull();
    if (!stored) {
      return;
    }

    const releaseKeys: Array<string | undefined> = [];
    const origRelease = t.payments.releaseHold.bind(t.payments);
    t.payments.releaseHold = async (input) => {
      releaseKeys.push(input.idempotencyKey);
      return origRelease(input);
    };

    const result = await executeEffects({
      tenantId: TENANT,
      session: {
        ...stored,
        context: {
          ...stored.context,
          paymentShortfallMinor: 2213,
        },
      },
      effects: [
        { type: 'COLLECT_PAYMENT_SHORTFALL', params: { onRequiresAction: 'record_shortfall' } },
      ],
      payload: {},
      actor: { id: 'admin', role: 'admin' },
      timestamp: '2026-12-22T08:00:00.000Z',
      now: () => '2026-12-22T08:00:00.000Z',
      inventoryTtlSeconds: 900,
      storage: t.storage,
      payments: t.payments,
      eventBus: new MemoryEventBusAdapter(),
      generateId: (prefix) => `${prefix}_1`,
    });

    expect(releaseKeys).toEqual([undefined]);
    expect(result.effectsExecuted[0]).toMatchObject({
      type: 'COLLECT_PAYMENT_SHORTFALL',
      status: 'skipped',
      details: {
        onRequiresAction: 'record_shortfall',
        status: 'released',
        shortfallMinor: 2213,
      },
    });
    expect(result.pendingEvents[0]?.data).toMatchObject({
      kind: 'shortfall',
      status: 'released',
      reason: 'requires_action_fallback',
    });
  });

  it('rejects ambiguous refund payload amount keys instead of issuing a silent full refund', async () => {
    const t = await setupRideFlow();
    const { sessionId } = await t.createAuthorizedRide(1414);
    expect(
      (await t.send(sessionId, 'COMPLETE', { actualMetrics: { fareMinor: 3627 } }, 'driver'))
        .status,
    ).toBe(200);

    for (const badKey of ['amountMinor', 'amount', 'refundAmount', 'refundMinor']) {
      const rejected = await t.send(sessionId, 'PARTIAL_REFUND', { [badKey]: 450 }, 'admin');
      const error = rejected.body.error as { code: string; message?: string };
      expect(rejected.status).toBe(422);
      expect(error.code).toBe('INVALID_TRANSITION_PAYLOAD');
      expect(error.message).toContain(badKey);
      expect(error.message).toContain('refundAmountMinor');
    }

    expect(
      t.payments
        .getOperationLog()
        .filter((op) => op.operation === 'refund' && op.sessionId === sessionId),
    ).toHaveLength(0);

    const inspected = await t.get(sessionId, 'admin');
    expect(inspected.body.data.session.pendingTransition).toBeUndefined();
    expect(inspected.body.data.session.context.refundedAmountMinor ?? 0).toBe(0);

    // Explicit refundAmountMinor refunds exactly 450
    const partial = await t.send(sessionId, 'PARTIAL_REFUND', { refundAmountMinor: 450 }, 'admin');
    expect(partial.status).toBe(200);
    expect(partial.body.data.session.context.refundedAmountMinor).toBe(450);

    // Omitting amount keys (e.g. reason only) still performs a full refund on a fresh session
    const { sessionId: sFull } = await t.createAuthorizedRide(1414);
    expect(
      (await t.send(sFull, 'COMPLETE', { actualMetrics: { fareMinor: 3627 } }, 'driver')).status,
    ).toBe(200);
    const full = await t.send(sFull, 'REFUND', { reason: 'goodwill' }, 'admin');
    expect(full.status).toBe(200);
    expect(full.body.data.session.context.refundedAmountMinor).toBe(3627);
    expect(full.body.data.session.context.paymentStatus).toBe('refunded');

    // Also rejects ambiguous key even when effect.params.amountMinor is configured, while preserving default when omitted
    const tDefault = await setupRideFlow({
      partialRefundEffects: [{ type: 'REFUND_PAYMENT', params: { amountMinor: 200 } }],
    });
    const { sessionId: sDefault } = await tDefault.createAuthorizedRide(1414);
    expect(
      (await tDefault.send(sDefault, 'COMPLETE', { actualMetrics: { fareMinor: 3627 } }, 'driver'))
        .status,
    ).toBe(200);

    const rejectedWithDefault = await tDefault.send(
      sDefault,
      'PARTIAL_REFUND',
      { amountMinor: 450 },
      'admin',
    );
    expect(rejectedWithDefault.status).toBe(422);
    expect(rejectedWithDefault.body.error.code).toBe('INVALID_TRANSITION_PAYLOAD');
    expect(
      tDefault.payments
        .getOperationLog()
        .filter((op) => op.operation === 'refund' && op.sessionId === sDefault),
    ).toHaveLength(0);

    const defaultApplied = await tDefault.send(
      sDefault,
      'PARTIAL_REFUND',
      { reason: 'goodwill' },
      'admin',
    );
    expect(defaultApplied.status).toBe(200);
    expect(defaultApplied.body.data.session.context.refundedAmountMinor).toBe(200);
  });

  it('135: refuses a back-office refund payload that carries any number without refundAmountMinor', async () => {
    const t = await setupRideFlow();
    const { sessionId } = await t.createAuthorizedRide(1414);
    expect(
      (await t.send(sessionId, 'COMPLETE', { actualMetrics: { fareMinor: 3627 } }, 'driver'))
        .status,
    ).toBe(200);

    // $1.00 under an unknown name used to refund the whole fare.
    const rejected = await t.send(sessionId, 'PARTIAL_REFUND', { refundCents: 100 }, 'admin');
    const error = rejected.body.error as { code: string; message?: string };
    expect(rejected.status).toBe(422);
    expect(error.code).toBe('INVALID_TRANSITION_PAYLOAD');
    expect(error.message).toContain('refundCents');
    expect(error.message).toContain('refundAmountMinor');

    expect(
      t.payments
        .getOperationLog()
        .filter((op) => op.operation === 'refund' && op.sessionId === sessionId),
    ).toHaveLength(0);
    const inspected = await t.get(sessionId, 'admin');
    expect(inspected.body.data.session.pendingTransition).toBeUndefined();
    expect(inspected.body.data.session.context.refundedAmountMinor ?? 0).toBe(0);

    // A number next to refundAmountMinor is fine; the named amount is what is refunded.
    const partial = await t.send(
      sessionId,
      'PARTIAL_REFUND',
      { refundAmountMinor: 100, refundCents: 100 },
      'admin',
    );
    expect(partial.status).toBe(200);
    expect(partial.body.data.session.context.refundedAmountMinor).toBe(100);

    // No numbers at all is still a full refund.
    const full = await t.send(sessionId, 'REFUND', { reason: 'goodwill' }, 'admin');
    expect(full.status).toBe(200);
    expect(full.body.data.session.context.refundedAmountMinor).toBe(3627);
  });
});
