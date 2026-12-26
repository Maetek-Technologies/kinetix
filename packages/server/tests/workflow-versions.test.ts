import {
  type CheckoutWorkflow,
  auditWorkflowPublishRules,
  safeValidateWorkflow,
} from '@maetek/kinetik-core';
import { describe, expect, it } from 'vitest';
import { PRICE, TENANT, setup, workflow } from './harness';

/** Published as "version 1" again, with another first state, no PAY event, and no payment. */
const { Cart, ...others } = workflow('checkout', []).states;
const REPLACEMENT: CheckoutWorkflow = {
  ...workflow('checkout', []),
  initialState: 'Basket',
  states: {
    ...others,
    Basket: {
      ...(Cart as NonNullable<typeof Cart>),
      id: 'Basket',
      uiStepSchema: { stepType: 'collect_inputs' },
      transitions: [
        { event: 'ORDER', target: 'Paid', allowedActors: ['customer'] },
        { event: 'CANCEL', target: 'Cancelled', allowedActors: ['customer'] },
      ],
    },
  },
};

type Described = { availableTransitions: { event: string }[]; currentStep: { stepType: string } };

describe('workflow versions', () => {
  it('finishes a checkout on the version it started with', async () => {
    const t = await setup();
    const { id } = await t.session();
    const published = await t.call('admin', 'POST', '/v1/admin/workflows', {
      ...REPLACEMENT,
      allowAutoIncrement: true,
    });
    expect(published.body.data).toMatchObject({ workflow: { version: 2 } });

    const before = (await t.get(id)).body.data as unknown as Described;
    expect(before.currentStep.stepType).toBe('payment_authorization');
    expect(before.availableTransitions.map((item) => item.event)).toEqual(['PAY', 'CANCEL']);
    const paid = await t.send(id, 'PAY', { paymentMethodId: 'pm_1' });
    expect(paid.body.data.session).toMatchObject({ currentState: 'Paid', workflowVersion: 1 });
    expect(t.captured()).toBe(1);

    const later = await t.session();
    expect(later).toMatchObject({ currentState: 'Basket', workflowVersion: 2 });
    expect((await t.send(later.id, 'ORDER')).status).toBe(200);
  });

  it('finishes a 3-D Secure payment on the version it started with', async () => {
    const t = await setup({ requiresAction: () => true });
    const { id } = await t.session();
    const waiting = await t.send(id, 'PAY', { paymentMethodId: 'pm_3ds' });
    await t.storage.saveWorkflow(TENANT, REPLACEMENT, { allowAutoIncrement: true });

    // Another card is still accepted, because the old version allows PAY.
    const retried = await t.send(id, 'PAY', { paymentMethodId: 'pm_other' });
    expect(retried.body.error.code).toBe('PAYMENT_ACTION_REQUIRED');
    const intentId = retried.body.error.details?.paymentIntentId as string;
    expect(intentId).not.toBe(waiting.body.error.details?.paymentIntentId);
    t.payments.completeCustomerAction(TENANT, intentId);
    const confirmed = await t.confirm(id);
    expect(confirmed.body.data.session.currentState).toBe('Paid');
    expect((confirmed.body.data as unknown as Described).currentStep.stepType).toBe('receipt');
  });

  it('continues sessions whose version was never kept on the current one', async () => {
    const t = await setup();
    const { id } = await t.session();
    const stored = await t.storage.getSessionById(TENANT, id);
    await t.storage.saveSession(TENANT, {
      ...(stored as typeof stored & object),
      workflowVersion: 99,
    });
    expect((await t.send(id, 'PAY', { paymentMethodId: 'pm_1' })).status).toBe(200);
  });

  it('138: keeps a stored legacy refund workflow usable and its partial refunds safe', async () => {
    const t = await setup();
    const base = workflow('legacy', [{ type: 'CAPTURE_PAYMENT' }]);
    // Accepted by 0.7.0: the refund amount is called `amountMinor`. Publishing it today fails.
    const legacy = {
      ...base,
      states: {
        ...base.states,
        Paid: {
          ...(base.states.Paid as NonNullable<typeof base.states.Paid>),
          transitions: [
            {
              event: 'PARTIAL_REFUND',
              target: 'Paid',
              allowedActors: ['admin'],
              payloadSchema: {
                type: 'object',
                properties: { amountMinor: { type: 'integer' }, reason: { type: 'string' } },
                additionalProperties: false,
              },
              effects: [{ type: 'REFUND_PAYMENT' }],
            },
          ],
        },
      },
    } as CheckoutWorkflow;
    expect(safeValidateWorkflow(legacy).success).toBe(false);
    expect(auditWorkflowPublishRules(legacy)).toEqual([
      expect.objectContaining({
        code: 'REFUND_PAYLOAD_AMOUNT_KEY',
        path: 'states.Paid.transitions[0].payloadSchema.properties.amountMinor',
      }),
    ]);
    const rejectedPublish = await t.call('admin', 'POST', '/v1/admin/workflows', legacy);
    expect(rejectedPublish.status).toBe(422);

    // Put it straight into storage, as an upgrade from 0.7.0 would find it.
    await t.storage.saveWorkflow(TENANT, legacy);
    expect(await t.server.auditStoredDefinitions(TENANT)).toEqual([
      expect.objectContaining({
        kind: 'workflow',
        id: 'legacy',
        issues: [expect.objectContaining({ code: 'REFUND_PAYLOAD_AMOUNT_KEY' })],
      }),
    ]);

    const quoted = await t.quote();
    const created = await t.create(
      { quoteId: quoted.body.data.quote.id, customerId: 'alice', workflowId: 'legacy' },
      'admin',
    );
    expect(created.status).toBe(201);
    const id = created.body.data.session.id;
    const paid = await t.send(id, 'PAY', { paymentMethodId: 'pm_1' });
    expect(paid.status).toBe(200);
    expect(paid.body.data.session.context.capturedAmountMinor).toBe(PRICE);

    // The old name is still refused at runtime rather than refunding everything.
    const oldName = await t.send(id, 'PARTIAL_REFUND', { amountMinor: 100 }, 'admin');
    expect(oldName.status).toBe(422);
    expect(oldName.body.error.code).toBe('INVALID_TRANSITION_PAYLOAD');
    expect((await t.get(id, 'admin')).body.data.session.context.refundedAmountMinor ?? 0).toBe(0);

    // refundAmountMinor is accepted although the pinned schema does not list it.
    const partial = await t.send(id, 'PARTIAL_REFUND', { refundAmountMinor: 100 }, 'admin');
    expect(partial.status).toBe(200);
    expect(partial.body.data.session.context.refundedAmountMinor).toBe(100);
    expect(partial.body.data.session.context.paymentStatus).toBe('captured');

    // It is still checked as a positive integer.
    const invalid = await t.send(id, 'PARTIAL_REFUND', { refundAmountMinor: -5 }, 'admin');
    expect(invalid.status).toBeGreaterThanOrEqual(400);
    expect((await t.get(id, 'admin')).body.data.session.context.refundedAmountMinor).toBe(100);
  });
});
