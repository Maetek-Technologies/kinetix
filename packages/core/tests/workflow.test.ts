import { describe, expect, it } from 'vitest';
import {
  AMBIGUOUS_REFUND_PAYLOAD_KEYS,
  CheckoutSessionSchema,
  type CheckoutWorkflow,
  CheckoutWorkflowSchema,
  type EnsurePaymentCustomerInput,
  KinetikValidationError,
  KinetikWorkflowError,
  OPERATOR_METRICS_PAYLOAD_KEYS,
  type PaymentAdapter,
  type PaymentCustomerRecord,
  PendingTransitionSchema,
  RESERVED_CONTEXT_KEYS,
  SessionMetadataSchema,
  type SessionPaymentEntry,
  SessionPaymentEntrySchema,
  SessionTelemetrySnapshotSchema,
  StoredCheckoutWorkflowSchema,
  TransitionHistoryEntrySchema,
  WorkflowEffectTypeSchema,
  auditWorkflowPublishRules,
  canTransition,
  createCheckoutSession,
  findOperatorMetricsPayloadWarnings,
  findReservedContextKeys,
  getAvailableTransitions,
  getBuiltInEffectParamKeys,
  safeValidateStoredWorkflow,
  safeValidateWorkflow,
  transitionSession,
  validateStoredWorkflow,
  validateWorkflow,
  validateWorkflowGraph,
} from '../src/index';
import {
  linearRetailWorkflow,
  metrorideCheckoutWorkflow,
  metrorideStandardProduct,
  sneakerProduct,
} from './fixtures/metroride';

const customer = { id: 'usr_cust_1', role: 'customer' as const };
const operator = { id: 'usr_drv_1', role: 'operator' as const };
const admin = { id: 'usr_admin_1', role: 'admin' as const };

describe('checkout workflow state machine', () => {
  it('executes linear retail flow (Cart -> Pay -> Receipt)', () => {
    expect(validateWorkflow(linearRetailWorkflow).id).toBe('wf_linear_retail');

    const init = createCheckoutSession(linearRetailWorkflow, {
      id: 'sess_retail_1',
      productId: sneakerProduct.id,
      timestamp: '2026-12-22T10:00:00Z',
    });
    expect(init.session.currentState).toBe('Cart');
    expect(init.session.status).toBe('active');

    const step1 = transitionSession(linearRetailWorkflow, init.session, {
      event: 'PROCEED_TO_PAY',
      actor: customer,
      timestamp: '2026-12-22T10:01:00Z',
    });
    expect(step1.session.currentState).toBe('Pay');

    const step2 = transitionSession(linearRetailWorkflow, step1.session, {
      event: 'SUBMIT_PAYMENT',
      actor: customer,
      payload: { paymentMethodId: 'pm_card_visa' },
      idempotencyKey: 'idem_pay_1',
      timestamp: '2026-12-22T10:02:00Z',
    });
    expect(step2.session.currentState).toBe('Receipt');
    expect(step2.session.status).toBe('completed');
    expect(step2.effectsToExecute.map((e) => e.type)).toEqual([
      'RESERVE_INVENTORY',
      'CAPTURE_PAYMENT',
    ]);
    expect(step2.session.history).toHaveLength(2);
  });

  it('executes the full 5-stage MetroRide flow with ordered effects', () => {
    expect(validateWorkflow(metrorideCheckoutWorkflow).id).toBe('wf_metroride_trip');

    let { session } = createCheckoutSession(metrorideCheckoutWorkflow, {
      id: 'sess_ride_1',
      productId: metrorideStandardProduct.id,
      quoteId: 'qt_123',
      timestamp: '2026-12-22T08:00:00Z',
    });
    expect(session.currentState).toBe('Quote');

    // Stage 1 -> 2: Quote -> PreAuthHold
    const s1 = transitionSession(metrorideCheckoutWorkflow, session, {
      event: 'AUTHORIZE_PAYMENT',
      actor: customer,
      payload: { paymentMethodId: 'pm_apple_pay' },
      idempotencyKey: 'idem_auth_1',
      timestamp: '2026-12-22T08:00:10Z',
    });
    expect(s1.session.currentState).toBe('PreAuthHold');
    // Transition effect comes before target onEnterEffect.
    expect(s1.effectsToExecute.map((e) => e.type)).toEqual([
      'CREATE_PAYMENT_HOLD',
      'EMIT_DISPATCH_EVENT',
    ]);
    session = s1.session;

    // Stage 2 -> 3: PreAuthHold -> DispatchMatch
    const s2 = transitionSession(metrorideCheckoutWorkflow, session, {
      event: 'OPERATOR_ASSIGNED',
      actor: operator,
      payload: { operatorId: 'drv_42' },
      timestamp: '2026-12-22T08:00:45Z',
    });
    expect(s2.session.currentState).toBe('DispatchMatch');
    expect(s2.session.context.operatorId).toBeUndefined();
    expect(s2.effectsToExecute.map((e) => e.type)).toEqual([
      'ASSIGN_OPERATOR',
      'SEND_NOTIFICATION',
    ]);
    // Server executeEffects applies ASSIGN_OPERATOR onto session.operatorId
    session = { ...s2.session, operatorId: 'drv_42' };

    // Stage 3 -> 4: DispatchMatch -> InProgressMetering
    const s3 = transitionSession(metrorideCheckoutWorkflow, session, {
      event: 'TRIP_STARTED',
      actor: operator,
      timestamp: '2026-12-22T08:05:00Z',
    });
    expect(s3.session.currentState).toBe('InProgressMetering');
    session = s3.session;

    // Stage 4 -> 5: InProgressMetering -> FinalCaptureAndTip
    const s4 = transitionSession(metrorideCheckoutWorkflow, session, {
      event: 'TRIP_COMPLETED',
      actor: operator,
      payload: { actualDistanceMiles: 4.2, actualDurationMinutes: 13, tipMinor: 300 },
      timestamp: '2026-12-22T08:18:00Z',
    });
    expect(s4.session.currentState).toBe('FinalCaptureAndTip');
    expect(s4.session.status).toBe('completed');
    expect(s4.effectsToExecute.map((e) => e.type)).toEqual([
      'RECALCULATE_FINAL_QUOTE',
      'CAPTURE_PAYMENT',
    ]);
    expect(s4.session.history).toHaveLength(4);
  });

  it('supports cancellation from PreAuthHold and releases the payment hold', () => {
    const init = createCheckoutSession(metrorideCheckoutWorkflow, {
      id: 'sess_ride_cancel',
      productId: metrorideStandardProduct.id,
      timestamp: '2026-12-22T09:00:00Z',
    });
    const held = transitionSession(metrorideCheckoutWorkflow, init.session, {
      event: 'AUTHORIZE_PAYMENT',
      actor: customer,
      payload: { paymentMethodId: 'pm_card' },
      timestamp: '2026-12-22T09:00:10Z',
    });
    const cancelled = transitionSession(metrorideCheckoutWorkflow, held.session, {
      event: 'CANCEL',
      actor: customer,
      timestamp: '2026-12-22T09:00:30Z',
    });
    expect(cancelled.session.currentState).toBe('Cancelled');
    expect(cancelled.session.status).toBe('completed');
    expect(cancelled.effectsToExecute.map((e) => e.type)).toEqual(['RELEASE_PAYMENT_HOLD']);
  });

  it('blocks illegal jumps, terminal transitions, unauthorized actors, guard failures, and bad payloads', () => {
    const init = createCheckoutSession(metrorideCheckoutWorkflow, {
      id: 'sess_guards',
      productId: metrorideStandardProduct.id,
      timestamp: '2026-12-22T11:00:00Z',
    });

    // Illegal jump: Quote -> InProgressMetering
    expect(() =>
      transitionSession(metrorideCheckoutWorkflow, init.session, {
        event: 'TRIP_STARTED',
        actor: operator,
        timestamp: '2026-12-22T11:00:05Z',
      }),
    ).toThrow(KinetikWorkflowError);
    expect(
      canTransition(metrorideCheckoutWorkflow, init.session, {
        event: 'TRIP_STARTED',
        actor: operator,
      }),
    ).toMatchObject({ allowed: false, code: 'ILLEGAL_TRANSITION' });

    // Unauthorized actor: operator cannot AUTHORIZE_PAYMENT
    expect(
      canTransition(metrorideCheckoutWorkflow, init.session, {
        event: 'AUTHORIZE_PAYMENT',
        actor: operator,
        payload: { paymentMethodId: 'pm_1' },
      }),
    ).toMatchObject({ allowed: false, code: 'UNAUTHORIZED_ACTOR' });

    // Invalid payload: missing paymentMethodId
    expect(
      canTransition(metrorideCheckoutWorkflow, init.session, {
        event: 'AUTHORIZE_PAYMENT',
        actor: customer,
        payload: {},
      }),
    ).toMatchObject({ allowed: false, code: 'INVALID_TRANSITION_PAYLOAD' });

    // Guard failure: TRIP_STARTED without operatorId in session.context
    const dispatchNoOperator = {
      ...init.session,
      currentState: 'DispatchMatch',
      context: {},
    };
    expect(
      canTransition(metrorideCheckoutWorkflow, dispatchNoOperator, {
        event: 'TRIP_STARTED',
        actor: operator,
      }),
    ).toMatchObject({ allowed: false, code: 'GUARD_FAILED' });

    // Terminal state transition blocked
    const finished = {
      ...init.session,
      currentState: 'FinalCaptureAndTip',
      status: 'completed' as const,
    };
    expect(
      canTransition(metrorideCheckoutWorkflow, finished, {
        event: 'CANCEL',
        actor: customer,
      }),
    ).toMatchObject({ allowed: false, code: 'TRANSITION_FROM_TERMINAL_STATE' });
  });

  it('replays duplicate idempotency keys without re-emitting effects', () => {
    const init = createCheckoutSession(metrorideCheckoutWorkflow, {
      id: 'sess_idem',
      productId: metrorideStandardProduct.id,
      timestamp: '2026-12-22T12:00:00Z',
    });

    const first = transitionSession(metrorideCheckoutWorkflow, init.session, {
      event: 'AUTHORIZE_PAYMENT',
      actor: customer,
      payload: { paymentMethodId: 'pm_123' },
      idempotencyKey: 'idem_xyz',
      timestamp: '2026-12-22T12:00:05Z',
    });
    expect(first.replayed).toBe(false);
    expect(first.effectsToExecute).toHaveLength(2);

    const retry = transitionSession(metrorideCheckoutWorkflow, first.session, {
      event: 'AUTHORIZE_PAYMENT',
      actor: customer,
      payload: { paymentMethodId: 'pm_123' },
      idempotencyKey: 'idem_xyz',
      timestamp: '2026-12-22T12:00:15Z',
    });
    expect(retry.replayed).toBe(true);
    expect(retry.effectsToExecute).toEqual([]);
    expect(retry.session).toBe(first.session);
  });

  it('returns available transitions filtered by actor role', () => {
    const init = createCheckoutSession(metrorideCheckoutWorkflow, {
      id: 'sess_avail',
      productId: metrorideStandardProduct.id,
      timestamp: '2026-12-22T12:00:00Z',
    });
    const custEvents = getAvailableTransitions(
      metrorideCheckoutWorkflow,
      init.session,
      customer,
    ).map((t) => t.event);
    const opEvents = getAvailableTransitions(metrorideCheckoutWorkflow, init.session, operator).map(
      (t) => t.event,
    );
    expect(custEvents).toEqual(['AUTHORIZE_PAYMENT', 'CANCEL']);
    expect(opEvents).toEqual([]);
  });

  it('rejects malformed workflow graphs (missing initial, dangling target, orphan, terminal edge, inescapable loop)', () => {
    const missingInitial = safeValidateWorkflow({
      ...linearRetailWorkflow,
      initialState: 'NonExistent',
    });
    expect(missingInitial.success).toBe(false);

    const danglingTarget = safeValidateWorkflow({
      id: 'wf_dangling',
      tenantId: 'tnt',
      name: 'Dangling',
      initialState: 'Start',
      states: {
        Start: {
          id: 'Start',
          label: 'Start',
          uiStepSchema: { stepType: 'collect_inputs' },
          transitions: [{ event: 'GO', target: 'Ghost', allowedActors: ['customer'] }],
        },
        Done: {
          id: 'Done',
          label: 'Done',
          terminal: true,
          uiStepSchema: { stepType: 'receipt' },
          transitions: [],
        },
      },
    });
    expect(danglingTarget.success).toBe(false);

    const terminalToNonTerminal = safeValidateWorkflow({
      id: 'wf_bad_term',
      tenantId: 'tnt',
      name: 'Bad Terminal',
      initialState: 'Active',
      states: {
        Active: {
          id: 'Active',
          label: 'Active',
          terminal: false,
          uiStepSchema: { stepType: 'collect_inputs' },
          transitions: [{ event: 'FINISH', target: 'Done', allowedActors: ['customer'] }],
        },
        Done: {
          id: 'Done',
          label: 'Done',
          terminal: true,
          uiStepSchema: { stepType: 'receipt' },
          transitions: [{ event: 'REOPEN', target: 'Active', allowedActors: ['system'] }],
        },
      },
    });
    expect(terminalToNonTerminal.success).toBe(false);

    const inescapableLoop = safeValidateWorkflow({
      id: 'wf_loop',
      tenantId: 'tnt',
      name: 'Loop',
      initialState: 'Start',
      states: {
        Start: {
          id: 'Start',
          label: 'Start',
          uiStepSchema: { stepType: 'collect_inputs' },
          transitions: [
            { event: 'FINISH', target: 'Done', allowedActors: ['customer'] },
            { event: 'TRAP', target: 'LoopA', allowedActors: ['customer'] },
          ],
        },
        LoopA: {
          id: 'LoopA',
          label: 'Loop A',
          uiStepSchema: { stepType: 'custom' },
          transitions: [{ event: 'NEXT', target: 'LoopB', allowedActors: ['system'] }],
        },
        LoopB: {
          id: 'LoopB',
          label: 'Loop B',
          uiStepSchema: { stepType: 'custom' },
          transitions: [{ event: 'BACK', target: 'LoopA', allowedActors: ['system'] }],
        },
        Done: {
          id: 'Done',
          label: 'Done',
          terminal: true,
          uiStepSchema: { stepType: 'receipt' },
          transitions: [],
        },
      },
    });
    expect(inescapableLoop.success).toBe(false);

    const orphanState = safeValidateWorkflow({
      id: 'wf_orphan',
      tenantId: 'tnt',
      name: 'Orphan',
      initialState: 'Start',
      states: {
        Start: {
          id: 'Start',
          label: 'Start',
          uiStepSchema: { stepType: 'collect_inputs' },
          transitions: [{ event: 'FINISH', target: 'Done', allowedActors: ['customer'] }],
        },
        Orphan: {
          id: 'Orphan',
          label: 'Orphan',
          uiStepSchema: { stepType: 'custom' },
          transitions: [{ event: 'FINISH', target: 'Done', allowedActors: ['system'] }],
        },
        Done: {
          id: 'Done',
          label: 'Done',
          terminal: true,
          uiStepSchema: { stepType: 'receipt' },
          transitions: [],
        },
      },
    });
    expect(orphanState.success).toBe(false);
  });

  it('reserves paymentCustomerId, paymentIntents, and operatorId in RESERVED_CONTEXT_KEYS', () => {
    expect(
      findReservedContextKeys({
        paymentCustomerId: 'cus_1',
        paymentIntents: [],
        operatorId: 'op_1',
      }),
    ).toEqual(['paymentCustomerId', 'paymentIntents', 'operatorId']);

    expect(WorkflowEffectTypeSchema.safeParse('ASSIGN_OPERATOR').success).toBe(true);
    expect(
      CheckoutWorkflowSchema.safeParse({
        ...linearRetailWorkflow,
        initialContextSchema: {
          type: 'object',
          properties: { promoSource: { type: 'string' } },
        },
      }).success,
    ).toBe(true);

    const init = createCheckoutSession(linearRetailWorkflow, {
      id: 'sess_reserved_1',
      productId: sneakerProduct.id,
      timestamp: '2026-12-22T10:00:00Z',
    });
    expect(CheckoutSessionSchema.safeParse({ ...init.session, operatorId: 'drv_1' }).success).toBe(
      true,
    );
    expect(
      PendingTransitionSchema.safeParse({
        id: 'sess_reserved_1:1',
        kind: 'event',
        event: 'ASSIGN',
        payload: {},
        actor: { id: 'sys', role: 'system' },
        startedAt: '2026-12-22T10:00:00Z',
        leaseExpiresAt: '2026-12-22T10:00:30Z',
        effects: [],
        nextEffectIndex: 0,
        attempt: 1,
        effectsExecuted: [],
        outcome: {
          currentState: 'Cart',
          status: 'active',
          operatorId: 'drv_1',
          context: {},
          history: [],
          processedIdempotencyKeys: [],
          updatedAt: '2026-12-22T10:00:00Z',
        },
      }).success,
    ).toBe(true);

    // operatorId in payload is rejected on transitions without ASSIGN_OPERATOR
    expect(
      canTransition(linearRetailWorkflow, init.session, {
        event: 'PROCEED_TO_PAY',
        actor: customer,
        payload: { operatorId: 'drv_spoof' },
      }),
    ).toMatchObject({ allowed: false, code: 'INVALID_TRANSITION_PAYLOAD' });

    // operatorId in payload is permitted through canTransition ONLY on ASSIGN_OPERATOR transitions,
    // and transitionSession never copies reserved keys into session.context.
    const assignWorkflow: CheckoutWorkflow = {
      id: 'wf_assign_op',
      tenantId: 'tnt',
      name: 'Assign Op',
      version: 1,
      initialState: 'Open',
      states: {
        Open: {
          id: 'Open',
          label: 'Open',
          terminal: false,
          uiStepSchema: { stepType: 'awaiting_assignment' },
          transitions: [
            {
              event: 'CLAIM',
              target: 'Assigned',
              allowedActors: ['operator', 'system'],
              payloadSchema: {
                type: 'object',
                properties: { operatorId: { type: 'string', minLength: 1 } },
              },
              effects: [{ type: 'ASSIGN_OPERATOR' }],
            },
          ],
        },
        Assigned: {
          id: 'Assigned',
          label: 'Assigned',
          terminal: true,
          uiStepSchema: { stepType: 'receipt' },
          transitions: [],
        },
      },
    };
    const openInit = createCheckoutSession(assignWorkflow, {
      id: 'sess_claim_1',
      productId: sneakerProduct.id,
      timestamp: '2026-12-22T10:00:00Z',
    });
    expect(
      canTransition(assignWorkflow, openInit.session, {
        event: 'CLAIM',
        actor: operator,
        payload: { operatorId: 'drv_other' },
      }).allowed,
    ).toBe(true);
    // Other reserved keys remain rejected even when ASSIGN_OPERATOR is present
    expect(
      canTransition(assignWorkflow, openInit.session, {
        event: 'CLAIM',
        actor: operator,
        payload: { operatorId: 'drv_other', capturedAmountMinor: 0 },
      }),
    ).toMatchObject({ allowed: false, code: 'INVALID_TRANSITION_PAYLOAD' });

    const claimed = transitionSession(assignWorkflow, openInit.session, {
      event: 'CLAIM',
      actor: operator,
      payload: { operatorId: 'drv_other' },
      timestamp: '2026-12-22T10:01:00Z',
    });
    expect(claimed.session.context.operatorId).toBeUndefined();
  });

  it('merges only payloadSchema-declared properties into session.context', () => {
    const wfStrict: CheckoutWorkflow = {
      id: 'wf_payload_hygiene_strict',
      tenantId: 'tnt',
      name: 'Payload Hygiene Strict',
      version: 1,
      initialState: 'Open',
      states: {
        Open: {
          id: 'Open',
          label: 'Open',
          terminal: false,
          uiStepSchema: { stepType: 'collect_inputs' },
          transitions: [
            {
              event: 'SUBMIT',
              target: 'Done',
              allowedActors: ['customer'],
              payloadSchema: {
                type: 'object',
                properties: {
                  note: { type: 'string' },
                },
              },
            },
          ],
        },
        Done: {
          id: 'Done',
          label: 'Done',
          terminal: true,
          uiStepSchema: { stepType: 'receipt' },
          transitions: [],
        },
      },
    };

    const strictSession = createCheckoutSession(wfStrict, {
      id: 'sess_strict_1',
      productId: sneakerProduct.id,
      timestamp: '2026-12-22T10:00:00Z',
    }).session;

    // Undeclared key is rejected when additionalProperties is omitted
    expect(
      canTransition(wfStrict, strictSession, {
        event: 'SUBMIT',
        actor: customer,
        payload: { note: 'leave at door', sneaky: 1 },
      }),
    ).toMatchObject({ allowed: false, code: 'INVALID_TRANSITION_PAYLOAD' });

    // Even when additionalProperties: true explicitly permits extra keys in payload,
    // only properties declared in payloadSchema.properties are merged into session.context.
    const wfLoose: CheckoutWorkflow = {
      ...wfStrict,
      id: 'wf_payload_hygiene_loose',
      states: {
        ...wfStrict.states,
        Open: {
          id: 'Open',
          label: 'Open',
          terminal: false,
          uiStepSchema: { stepType: 'collect_inputs' },
          transitions: [
            {
              event: 'SUBMIT',
              target: 'Done',
              allowedActors: ['customer'],
              payloadSchema: {
                type: 'object',
                additionalProperties: true,
                properties: {
                  note: { type: 'string' },
                },
              },
            },
          ],
        },
      },
    };

    const looseSession = createCheckoutSession(wfLoose, {
      id: 'sess_loose_1',
      productId: sneakerProduct.id,
      timestamp: '2026-12-22T10:00:00Z',
    }).session;

    const result = transitionSession(wfLoose, looseSession, {
      event: 'SUBMIT',
      actor: customer,
      payload: { note: 'leave at door', sneaky: 1 },
      timestamp: '2026-12-22T10:01:00Z',
    });
    expect(result.session.context).toEqual({ note: 'leave at door' });
    expect(Object.hasOwn(result.session.context, 'sneaky')).toBe(false);
  });

  it('prefers caller-role failure over unauthorized-actor failure when multiple transitions share an event', () => {
    const wfSharedEvent: CheckoutWorkflow = {
      id: 'wf_shared_event',
      tenantId: 'tnt',
      name: 'Shared Event',
      version: 1,
      initialState: 'Active',
      states: {
        Active: {
          id: 'Active',
          label: 'Active',
          terminal: false,
          uiStepSchema: { stepType: 'live_fulfillment' },
          transitions: [
            {
              event: 'CANCEL',
              target: 'Done',
              allowedActors: ['admin'],
            },
            {
              event: 'CANCEL',
              target: 'Done',
              allowedActors: ['customer'],
              guard: {
                all: [{ fact: 'context.cancellable', operator: 'eq', value: true }],
              },
            },
          ],
        },
        Done: {
          id: 'Done',
          label: 'Done',
          terminal: true,
          uiStepSchema: { stepType: 'cancelled' },
          transitions: [],
        },
      },
    };

    const { session } = createCheckoutSession(wfSharedEvent, {
      id: 'sess_shared_1',
      productId: sneakerProduct.id,
      initialContext: { cancellable: false },
      timestamp: '2026-12-22T10:00:00Z',
    });

    const customerCheck = canTransition(wfSharedEvent, session, {
      event: 'CANCEL',
      actor: customer,
    });
    expect(customerCheck).toMatchObject({ allowed: false, code: 'GUARD_FAILED' });

    const operatorCheck = canTransition(wfSharedEvent, session, {
      event: 'CANCEL',
      actor: operator,
    });
    expect(operatorCheck).toMatchObject({ allowed: false, code: 'UNAUTHORIZED_ACTOR' });
  });

  it('exposes session.operatorId and session.customerId to valueFromFact guards', () => {
    const wfGuarded: CheckoutWorkflow = {
      id: 'wf_fact_guard',
      tenantId: 'tnt',
      name: 'Fact Guard',
      version: 1,
      initialState: 'Assigned',
      states: {
        Assigned: {
          id: 'Assigned',
          label: 'Assigned',
          terminal: false,
          uiStepSchema: { stepType: 'live_fulfillment' },
          transitions: [
            {
              event: 'START_TRIP',
              target: 'Done',
              allowedActors: ['operator'],
              guard: {
                all: [
                  {
                    fact: 'actor.id',
                    operator: 'eq',
                    valueFromFact: 'session.operatorId',
                  },
                ],
              },
            },
            {
              event: 'CUSTOMER_CONFIRM',
              target: 'Done',
              allowedActors: ['customer'],
              guard: {
                all: [
                  {
                    fact: 'actor.id',
                    operator: 'eq',
                    valueFromFact: 'session.customerId',
                  },
                ],
              },
            },
          ],
        },
        Done: {
          id: 'Done',
          label: 'Done',
          terminal: true,
          uiStepSchema: { stepType: 'receipt' },
          transitions: [],
        },
      },
    };

    const { session: baseSession } = createCheckoutSession(wfGuarded, {
      id: 'sess_guarded_1',
      productId: metrorideStandardProduct.id,
      customerId: 'usr_cust_1',
      timestamp: '2026-12-22T10:00:00Z',
    });

    // Unassigned session: undefined === undefined must not match
    expect(
      canTransition(wfGuarded, baseSession, {
        event: 'START_TRIP',
        actor: operator,
      }),
    ).toMatchObject({ allowed: false, code: 'GUARD_FAILED' });

    const assignedSession = {
      ...baseSession,
      operatorId: 'usr_drv_1',
    };

    // Assigned operator succeeds
    expect(
      canTransition(wfGuarded, assignedSession, {
        event: 'START_TRIP',
        actor: operator,
      }).allowed,
    ).toBe(true);

    // Different operator fails guard
    expect(
      canTransition(wfGuarded, assignedSession, {
        event: 'START_TRIP',
        actor: { id: 'usr_drv_2', role: 'operator' },
      }),
    ).toMatchObject({ allowed: false, code: 'GUARD_FAILED' });

    // Owning customer succeeds, different customer fails guard
    expect(
      canTransition(wfGuarded, assignedSession, {
        event: 'CUSTOMER_CONFIRM',
        actor: customer,
      }).allowed,
    ).toBe(true);
    expect(
      canTransition(wfGuarded, assignedSession, {
        event: 'CUSTOMER_CONFIRM',
        actor: { id: 'usr_cust_other', role: 'customer' },
      }),
    ).toMatchObject({ allowed: false, code: 'GUARD_FAILED' });
  });

  it('allows declared terminal-to-terminal transitions (e.g. Paid -> Refunded) while setting status completed', () => {
    const wfPostCompletion: CheckoutWorkflow = {
      id: 'wf_post_completion_refund',
      tenantId: 'tnt',
      name: 'Post-Completion Refund Workflow',
      version: 1,
      initialState: 'Checkout',
      states: {
        Checkout: {
          id: 'Checkout',
          label: 'Checkout',
          terminal: false,
          uiStepSchema: { stepType: 'payment_authorization' },
          transitions: [
            {
              event: 'PAY',
              target: 'Paid',
              allowedActors: ['customer'],
              effects: [{ type: 'CAPTURE_PAYMENT' }, { type: 'COLLECT_PAYMENT_SHORTFALL' }],
            },
          ],
        },
        Paid: {
          id: 'Paid',
          label: 'Paid',
          terminal: true,
          uiStepSchema: { stepType: 'receipt' },
          transitions: [
            {
              event: 'REFUND',
              target: 'Refunded',
              allowedActors: ['admin'],
              effects: [{ type: 'REFUND_PAYMENT' }],
            },
          ],
        },
        Refunded: {
          id: 'Refunded',
          label: 'Refunded',
          terminal: true,
          uiStepSchema: { stepType: 'receipt' },
          transitions: [],
        },
      },
    };

    expect(validateWorkflowGraph(wfPostCompletion)).toEqual([]);
    expect(validateWorkflow(wfPostCompletion).id).toBe('wf_post_completion_refund');

    const { session: initial } = createCheckoutSession(wfPostCompletion, {
      id: 'sess_post_refund_1',
      productId: sneakerProduct.id,
      timestamp: '2026-12-24T10:00:00Z',
    });

    const paid = transitionSession(wfPostCompletion, initial, {
      event: 'PAY',
      actor: customer,
      timestamp: '2026-12-24T10:01:00Z',
    });
    expect(paid.session.currentState).toBe('Paid');
    expect(paid.session.status).toBe('completed');
    expect(paid.effectsToExecute.map((e) => e.type)).toEqual([
      'CAPTURE_PAYMENT',
      'COLLECT_PAYMENT_SHORTFALL',
    ]);

    expect(
      getAvailableTransitions(wfPostCompletion, paid.session, admin).map((t) => t.event),
    ).toEqual(['REFUND']);
    expect(getAvailableTransitions(wfPostCompletion, paid.session, customer)).toEqual([]);

    const refunded = transitionSession(wfPostCompletion, paid.session, {
      event: 'REFUND',
      actor: admin,
      timestamp: '2026-12-24T10:05:00Z',
    });
    expect(refunded.session.currentState).toBe('Refunded');
    expect(refunded.session.status).toBe('completed');
    expect(refunded.effectsToExecute.map((e) => e.type)).toEqual(['REFUND_PAYMENT']);
    expect(getAvailableTransitions(wfPostCompletion, refunded.session, admin)).toEqual([]);
  });

  it('rejects terminal state transitioning to a non-terminal state in validateWorkflowGraph', () => {
    const issues = validateWorkflowGraph({
      initialState: 'InProgress',
      states: {
        InProgress: {
          id: 'InProgress',
          label: 'In Progress',
          terminal: false,
          uiStepSchema: { stepType: 'live_fulfillment' },
          transitions: [
            {
              event: 'COMPLETE',
              target: 'Paid',
              allowedActors: ['operator'],
            },
          ],
        },
        Paid: {
          id: 'Paid',
          label: 'Paid',
          terminal: true,
          uiStepSchema: { stepType: 'receipt' },
          transitions: [
            {
              event: 'REOPEN',
              target: 'InProgress',
              allowedActors: ['admin'],
            },
          ],
        },
      },
    });

    expect(issues.map((i) => i.code)).toContain('TERMINAL_TO_NON_TERMINAL');
    expect(
      safeValidateWorkflow({
        id: 'wf_term_to_non_term',
        tenantId: 'tnt',
        name: 'Invalid Terminal To Non-Terminal',
        version: 1,
        initialState: 'InProgress',
        states: {
          InProgress: {
            id: 'InProgress',
            label: 'In Progress',
            terminal: false,
            uiStepSchema: { stepType: 'live_fulfillment' },
            transitions: [{ event: 'COMPLETE', target: 'Paid', allowedActors: ['operator'] }],
          },
          Paid: {
            id: 'Paid',
            label: 'Paid',
            terminal: true,
            uiStepSchema: { stepType: 'receipt' },
            transitions: [{ event: 'REOPEN', target: 'InProgress', allowedActors: ['admin'] }],
          },
        },
      }).success,
    ).toBe(false);
  });

  it('still rejects events on terminal states with no declared transitions', () => {
    const { session: initial } = createCheckoutSession(linearRetailWorkflow, {
      id: 'sess_terminal_leaf_1',
      productId: sneakerProduct.id,
      timestamp: '2026-12-24T10:00:00Z',
    });
    const pay = transitionSession(linearRetailWorkflow, initial, {
      event: 'PROCEED_TO_PAY',
      actor: customer,
      timestamp: '2026-12-24T10:01:00Z',
    });
    const receipt = transitionSession(linearRetailWorkflow, pay.session, {
      event: 'SUBMIT_PAYMENT',
      actor: customer,
      payload: { paymentMethodId: 'pm_card_visa' },
      timestamp: '2026-12-24T10:02:00Z',
    });

    expect(receipt.session.currentState).toBe('Receipt');
    expect(receipt.session.status).toBe('completed');
    expect(getAvailableTransitions(linearRetailWorkflow, receipt.session, admin)).toEqual([]);
    expect(
      canTransition(linearRetailWorkflow, receipt.session, {
        event: 'REFUND',
        actor: admin,
      }),
    ).toMatchObject({ allowed: false, code: 'TRANSITION_FROM_TERMINAL_STATE' });
    expect(() =>
      transitionSession(linearRetailWorkflow, receipt.session, {
        event: 'REFUND',
        actor: admin,
        timestamp: '2026-12-24T10:03:00Z',
      }),
    ).toThrow(KinetikWorkflowError);
  });

  it('validates SessionPaymentEntrySchema, COLLECT_PAYMENT_SHORTFALL, and PaymentAdapter.ensureCustomer contract', async () => {
    expect(WorkflowEffectTypeSchema.safeParse('COLLECT_PAYMENT_SHORTFALL').success).toBe(true);

    const validEntry: SessionPaymentEntry = {
      paymentIntentId: 'pi_shortfall_1',
      kind: 'shortfall',
      status: 'captured',
      currency: 'USD',
      authorizedAmountMinor: 500,
      capturedAmountMinor: 500,
      refundedAmountMinor: 0,
      paymentMethodId: 'pm_card_visa',
      createdAt: '2026-12-24T10:00:00Z',
      updatedAt: '2026-12-24T10:00:05Z',
    };
    expect(SessionPaymentEntrySchema.parse(validEntry)).toEqual(validEntry);
    expect(
      SessionPaymentEntrySchema.safeParse({
        ...validEntry,
        kind: 'invalid_kind',
      }).success,
    ).toBe(false);

    const ensureCustomerFn: NonNullable<PaymentAdapter['ensureCustomer']> = async (
      input: EnsurePaymentCustomerInput,
    ): Promise<PaymentCustomerRecord> => ({
      provider: 'memory',
      paymentCustomerId: `cus_${input.tenantId}_${input.customerId}`,
    });
    const provisioned = await ensureCustomerFn({
      tenantId: 'tnt_1',
      customerId: 'cust_1',
      email: 'rider@example.com',
      name: 'Demo Rider',
      idempotencyKey: 'idem_cus_1',
    });
    expect(provisioned).toEqual({
      provider: 'memory',
      paymentCustomerId: 'cus_tnt_1_cust_1',
    });
  });

  it('computes stateTimeoutAt on state entry and clears it when transitioning to a state without timeout', () => {
    const timedWorkflow = validateWorkflow({
      id: 'wf_timed_dispatch',
      tenantId: 'tnt',
      name: 'Timed Dispatch',
      version: 1,
      initialState: 'Quote',
      states: {
        Quote: {
          id: 'Quote',
          label: 'Quote',
          uiStepSchema: { stepType: 'collect_inputs' },
          timeout: {
            afterSeconds: 120,
            event: 'QUOTE_EXPIRED',
            payload: { reason: 'quote_timeout' },
          },
          transitions: [
            {
              event: 'AUTHORIZE',
              target: 'PreAuthHold',
              allowedActors: ['customer'],
              effects: [{ type: 'CREATE_PAYMENT_HOLD' }],
            },
            {
              event: 'QUOTE_EXPIRED',
              target: 'Cancelled',
              allowedActors: ['system'],
            },
          ],
        },
        PreAuthHold: {
          id: 'PreAuthHold',
          label: 'Awaiting Driver',
          uiStepSchema: { stepType: 'awaiting_assignment' },
          timeout: {
            afterSeconds: 300,
            event: 'DISPATCH_TIMEOUT',
            payload: { reason: 'no_driver_available' },
          },
          transitions: [
            {
              event: 'DRIVER_ACCEPTED',
              target: 'InProgress',
              allowedActors: ['operator'],
              effects: [{ type: 'ASSIGN_OPERATOR' }],
            },
            {
              event: 'DISPATCH_TIMEOUT',
              target: 'Cancelled',
              allowedActors: ['system'],
              effects: [{ type: 'RELEASE_PAYMENT_HOLD' }],
            },
          ],
        },
        InProgress: {
          id: 'InProgress',
          label: 'In Progress',
          uiStepSchema: { stepType: 'live_fulfillment' },
          transitions: [
            {
              event: 'COMPLETE',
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
          uiStepSchema: { stepType: 'receipt' },
        },
        Cancelled: {
          id: 'Cancelled',
          label: 'Cancelled',
          terminal: true,
          uiStepSchema: { stepType: 'cancelled' },
        },
      },
    });

    const created = createCheckoutSession(timedWorkflow, {
      id: 'sess_timed_1',
      productId: metrorideStandardProduct.id,
      timestamp: '2026-12-24T10:00:00.000Z',
    });
    expect(created.session.stateEnteredAt).toBe('2026-12-24T10:00:00.000Z');
    expect(created.session.stateTimeoutAt).toBe('2026-12-24T10:02:00.000Z');

    const held = transitionSession(timedWorkflow, created.session, {
      event: 'AUTHORIZE',
      actor: customer,
      timestamp: '2026-12-24T10:01:00.000Z',
    });
    expect(held.session.currentState).toBe('PreAuthHold');
    expect(held.session.stateEnteredAt).toBe('2026-12-24T10:01:00.000Z');
    expect(held.session.stateTimeoutAt).toBe('2026-12-24T10:06:00.000Z');

    const accepted = transitionSession(timedWorkflow, held.session, {
      event: 'DRIVER_ACCEPTED',
      actor: operator,
      timestamp: '2026-12-24T10:02:30.000Z',
    });
    expect(accepted.session.currentState).toBe('InProgress');
    expect(accepted.session.stateEnteredAt).toBe('2026-12-24T10:02:30.000Z');
    expect(accepted.session.stateTimeoutAt).toBeNull();
  });

  it('rejects state timeout whose event has no system-allowed transition', () => {
    const missingEventIssues = validateWorkflowGraph({
      initialState: 'Waiting',
      states: {
        Waiting: {
          id: 'Waiting',
          label: 'Waiting',
          terminal: false,
          uiStepSchema: { stepType: 'awaiting_assignment' },
          timeout: { afterSeconds: 60, event: 'NO_SUCH_EVENT' },
          transitions: [{ event: 'CANCEL', target: 'Done', allowedActors: ['customer'] }],
        },
        Done: {
          id: 'Done',
          label: 'Done',
          terminal: true,
          uiStepSchema: { stepType: 'cancelled' },
          transitions: [],
        },
      },
    });
    expect(missingEventIssues.map((i) => i.code)).toContain('INVALID_TIMEOUT_EVENT');

    const customerOnlyIssues = validateWorkflowGraph({
      initialState: 'Waiting',
      states: {
        Waiting: {
          id: 'Waiting',
          label: 'Waiting',
          terminal: false,
          uiStepSchema: { stepType: 'awaiting_assignment' },
          timeout: { afterSeconds: 60, event: 'CANCEL' },
          transitions: [{ event: 'CANCEL', target: 'Done', allowedActors: ['customer'] }],
        },
        Done: {
          id: 'Done',
          label: 'Done',
          terminal: true,
          uiStepSchema: { stepType: 'cancelled' },
          transitions: [],
        },
      },
    });
    expect(customerOnlyIssues.map((i) => i.code)).toContain('INVALID_TIMEOUT_EVENT');

    const parsed = safeValidateWorkflow({
      id: 'wf_bad_timeout',
      tenantId: 'tnt',
      name: 'Bad Timeout',
      version: 1,
      initialState: 'Waiting',
      states: {
        Waiting: {
          id: 'Waiting',
          label: 'Waiting',
          terminal: false,
          uiStepSchema: { stepType: 'awaiting_assignment' },
          timeout: { afterSeconds: 60, event: 'CANCEL' },
          transitions: [{ event: 'CANCEL', target: 'Done', allowedActors: ['customer'] }],
        },
        Done: {
          id: 'Done',
          label: 'Done',
          terminal: true,
          uiStepSchema: { stepType: 'cancelled' },
          transitions: [],
        },
      },
    });
    expect(parsed.success).toBe(false);
  });

  it('rejects state timeout whose payload contains reserved keys or fails payloadSchema', () => {
    const reservedIssues = validateWorkflowGraph({
      initialState: 'Waiting',
      states: {
        Waiting: {
          id: 'Waiting',
          label: 'Waiting',
          terminal: false,
          uiStepSchema: { stepType: 'awaiting_assignment' },
          timeout: {
            afterSeconds: 60,
            event: 'EXPIRE',
            payload: { capturedAmountMinor: 0 },
          },
          transitions: [{ event: 'EXPIRE', target: 'Done', allowedActors: ['system'] }],
        },
        Done: {
          id: 'Done',
          label: 'Done',
          terminal: true,
          uiStepSchema: { stepType: 'cancelled' },
          transitions: [],
        },
      },
    });
    expect(reservedIssues.map((i) => i.code)).toContain('INVALID_TIMEOUT_PAYLOAD');

    const operatorWithoutAssignIssues = validateWorkflowGraph({
      initialState: 'Waiting',
      states: {
        Waiting: {
          id: 'Waiting',
          label: 'Waiting',
          terminal: false,
          uiStepSchema: { stepType: 'awaiting_assignment' },
          timeout: {
            afterSeconds: 60,
            event: 'EXPIRE',
            payload: { operatorId: 'drv_fallback' },
          },
          transitions: [{ event: 'EXPIRE', target: 'Done', allowedActors: ['system'] }],
        },
        Done: {
          id: 'Done',
          label: 'Done',
          terminal: true,
          uiStepSchema: { stepType: 'cancelled' },
          transitions: [],
        },
      },
    });
    expect(operatorWithoutAssignIssues.map((i) => i.code)).toContain('INVALID_TIMEOUT_PAYLOAD');

    const schemaMismatchIssues = validateWorkflowGraph({
      initialState: 'Waiting',
      states: {
        Waiting: {
          id: 'Waiting',
          label: 'Waiting',
          terminal: false,
          uiStepSchema: { stepType: 'awaiting_assignment' },
          timeout: {
            afterSeconds: 60,
            event: 'EXPIRE',
            payload: { reason: 123 },
          },
          transitions: [
            {
              event: 'EXPIRE',
              target: 'Done',
              allowedActors: ['system'],
              payloadSchema: {
                type: 'object',
                required: ['reason'],
                properties: { reason: { type: 'string' } },
              },
            },
          ],
        },
        Done: {
          id: 'Done',
          label: 'Done',
          terminal: true,
          uiStepSchema: { stepType: 'cancelled' },
          transitions: [],
        },
      },
    });
    expect(schemaMismatchIssues.map((i) => i.code)).toContain('INVALID_TIMEOUT_PAYLOAD');

    expect(
      safeValidateWorkflow({
        id: 'wf_bad_timeout_payload',
        tenantId: 'tnt',
        name: 'Bad Timeout Payload',
        version: 1,
        initialState: 'Waiting',
        states: {
          Waiting: {
            id: 'Waiting',
            label: 'Waiting',
            terminal: false,
            uiStepSchema: { stepType: 'awaiting_assignment' },
            timeout: {
              afterSeconds: 60,
              event: 'EXPIRE',
              payload: { reason: 123 },
            },
            transitions: [
              {
                event: 'EXPIRE',
                target: 'Done',
                allowedActors: ['system'],
                payloadSchema: {
                  type: 'object',
                  required: ['reason'],
                  properties: { reason: { type: 'string' } },
                },
              },
            ],
          },
          Done: {
            id: 'Done',
            label: 'Done',
            terminal: true,
            uiStepSchema: { stepType: 'cancelled' },
            transitions: [],
          },
        },
      }).success,
    ).toBe(false);

    // Valid operatorId when transition emits ASSIGN_OPERATOR and payload matches payloadSchema
    const validAssignTimeout = safeValidateWorkflow({
      id: 'wf_valid_timeout_assign',
      tenantId: 'tnt',
      name: 'Valid Timeout Assign',
      version: 1,
      initialState: 'Waiting',
      states: {
        Waiting: {
          id: 'Waiting',
          label: 'Waiting',
          terminal: false,
          uiStepSchema: { stepType: 'awaiting_assignment' },
          timeout: {
            afterSeconds: 60,
            event: 'FALLBACK_ASSIGN',
            payload: { operatorId: 'drv_fallback' },
          },
          transitions: [
            {
              event: 'FALLBACK_ASSIGN',
              target: 'Done',
              allowedActors: ['system'],
              effects: [{ type: 'ASSIGN_OPERATOR' }],
              payloadSchema: {
                type: 'object',
                required: ['operatorId'],
                properties: { operatorId: { type: 'string' } },
              },
            },
          ],
        },
        Done: {
          id: 'Done',
          label: 'Done',
          terminal: true,
          uiStepSchema: { stepType: 'receipt' },
          transitions: [],
        },
      },
    });
    expect(validAssignTimeout.success).toBe(true);
  });

  it('preserves optional ISO-8601 clientTimestamp on history entries without replacing authoritative server timestamp', () => {
    const init = createCheckoutSession(linearRetailWorkflow, {
      id: 'sess_client_ts_1',
      productId: sneakerProduct.id,
      timestamp: '2026-12-24T10:00:00.000Z',
    });

    const step1 = transitionSession(linearRetailWorkflow, init.session, {
      event: 'PROCEED_TO_PAY',
      actor: customer,
      timestamp: '2026-12-24T10:05:00.000Z',
      clientTimestamp: '2026-12-24T09:58:12.500Z',
    });

    expect(step1.session.history).toHaveLength(1);
    expect(step1.session.history[0]?.timestamp).toBe('2026-12-24T10:05:00.000Z');
    expect(step1.session.history[0]?.clientTimestamp).toBe('2026-12-24T09:58:12.500Z');
    expect(step1.session.stateEnteredAt).toBe('2026-12-24T10:05:00.000Z');
    expect(step1.session.updatedAt).toBe('2026-12-24T10:05:00.000Z');
    expect(CheckoutSessionSchema.safeParse(step1.session).success).toBe(true);

    // Rejects malformed clientTimestamp in transitionSession and schemas
    expect(() =>
      transitionSession(linearRetailWorkflow, step1.session, {
        event: 'SUBMIT_PAYMENT',
        actor: customer,
        payload: { paymentMethodId: 'pm_card_visa' },
        timestamp: '2026-12-24T10:06:00.000Z',
        clientTimestamp: '2026-12-24T09:59:00',
      }),
    ).toThrow(KinetikValidationError);

    expect(
      TransitionHistoryEntrySchema.safeParse({
        event: 'PROCEED_TO_PAY',
        fromState: 'Cart',
        toState: 'Pay',
        actor: customer,
        timestamp: '2026-12-24T10:05:00.000Z',
        clientTimestamp: 'not-a-timestamp',
        effectsEmitted: [],
      }).success,
    ).toBe(false);

    expect(
      SessionTelemetrySnapshotSchema.safeParse({
        timestamp: '2026-12-24T10:05:00.000Z',
        clientTimestamp: '2026-12-24T09:58:00+02:00',
        data: { coordinates: { lat: 37.7, lng: -122.4 } },
      }).success,
    ).toBe(true);

    expect(
      SessionTelemetrySnapshotSchema.safeParse({
        timestamp: '2026-12-24T10:05:00.000Z',
        clientTimestamp: '2026-12-24',
        data: { coordinates: { lat: 37.7, lng: -122.4 } },
      }).success,
    ).toBe(false);

    // Preserves optional clientTimestampSkewed when true and omits it when not set
    expect(step1.session.history[0]?.clientTimestampSkewed).toBeUndefined();
    const skewedStep = transitionSession(linearRetailWorkflow, step1.session, {
      event: 'SUBMIT_PAYMENT',
      actor: customer,
      payload: { paymentMethodId: 'pm_card_visa' },
      timestamp: '2026-12-24T10:06:00.000Z',
      clientTimestamp: '2099-01-01T00:00:00Z',
      clientTimestampSkewed: true,
    });
    expect(skewedStep.session.history[1]?.clientTimestamp).toBe('2099-01-01T00:00:00Z');
    expect(skewedStep.session.history[1]?.clientTimestampSkewed).toBe(true);
    expect(CheckoutSessionSchema.safeParse(skewedStep.session).success).toBe(true);
    expect(
      SessionTelemetrySnapshotSchema.safeParse({
        timestamp: '2026-12-24T10:06:00.000Z',
        clientTimestamp: '2099-01-01T00:00:00Z',
        clientTimestampSkewed: true,
        data: { coordinates: { lat: 37.7, lng: -122.4 } },
      }).success,
    ).toBe(true);
  });

  it('validates strict built-in effect params and referenceState across onEnterEffects, onExitEffects, and transitions', () => {
    const buildWorkflow = (overrides: {
      onEnterEffects?: CheckoutWorkflow['states'][string]['onEnterEffects'];
      onExitEffects?: CheckoutWorkflow['states'][string]['onExitEffects'];
      transitionEffects?: CheckoutWorkflow['states'][string]['transitions'][number]['effects'];
    }): CheckoutWorkflow => ({
      id: 'wf_effect_params',
      tenantId: 'tnt',
      name: 'Effect Params Validation',
      version: 1,
      initialState: 'Open',
      states: {
        Open: {
          id: 'Open',
          label: 'Open',
          terminal: false,
          uiStepSchema: { stepType: 'awaiting_assignment' },
          onEnterEffects: overrides.onEnterEffects,
          onExitEffects: overrides.onExitEffects,
          transitions: [
            {
              event: 'FINISH',
              target: 'Done',
              allowedActors: ['customer', 'operator', 'admin', 'system'],
              effects: overrides.transitionEffects,
            },
          ],
        },
        Done: {
          id: 'Done',
          label: 'Done',
          terminal: true,
          uiStepSchema: { stepType: 'receipt' },
          transitions: [],
        },
      },
    });

    // Valid built-in effects (including undefined params, metadata, onEarlyNoShow, existing referenceState)
    const validWorkflow = buildWorkflow({
      onEnterEffects: [
        {
          type: 'CREATE_PAYMENT_HOLD',
          params: { holdBufferPercent: 500, autoProvisionCustomer: true },
        },
        { type: 'RESERVE_INVENTORY', params: { ttlSeconds: 0, slotStart: '2026-12-26T10:00:00Z' } },
        { type: 'UNASSIGN_OPERATOR' },
        { type: 'RELEASE_INVENTORY' },
        { type: 'COMMIT_INVENTORY', params: {} },
      ],
      onExitEffects: [
        { type: 'ASSIGN_OPERATOR', params: { operatorId: 'drv_1', allowReassign: false } },
        { type: 'RELEASE_PAYMENT_HOLD', params: { reason: 'timeout' } },
      ],
      transitionEffects: [
        {
          type: 'RECALCULATE_FINAL_QUOTE',
          params: {
            allowOperatorMetrics: true,
            enforceEligibility: false,
            metadata: { source: 'meter', nested: { ok: true } },
          },
        },
        { type: 'CAPTURE_PAYMENT', params: { autoProvisionCustomer: false } },
        {
          type: 'COLLECT_PAYMENT_SHORTFALL',
          params: {
            onFailure: 'record_shortfall',
            onRequiresAction: 'wait',
            requiresActionTimeoutSeconds: 900,
            autoProvisionCustomer: true,
          },
        },
        {
          type: 'APPLY_CANCELLATION_POLICY',
          params: {
            mode: 'no_show',
            chargeActors: ['customer', 'operator'],
            referenceState: 'Open',
            freeWindowSeconds: 0,
            feeMinor: 500,
            noShowFeeMinor: 1000,
            noShowWaitSeconds: 300,
            onEarlyNoShow: 'reject',
            waitTimeSource: 'client_bounded',
            maxClockDriftSeconds: 120,
            reason: 'rider_no_show',
          },
        },
        {
          type: 'APPLY_CANCELLATION_POLICY',
          params: { onEarlyNoShow: 'release', waitTimeSource: 'server', maxClockDriftSeconds: 0 },
        },
        {
          type: 'APPLY_CANCELLATION_POLICY',
          params: { maxClockDriftSeconds: 300 },
        },
        { type: 'REFUND_PAYMENT', params: { amountMinor: 250, reason: 'goodwill' } },
        // Open effects accept arbitrary params (and CUSTOM missing name stays a CLI check)
        { type: 'EMIT_DISPATCH_EVENT', params: { channel: 'nearby', radiusKm: 5 } },
        { type: 'SEND_NOTIFICATION', params: { template: 'driver_matched', locale: 'en' } },
        { type: 'CUSTOM', params: { customFlag: true } },
      ],
    });
    expect(validateWorkflowGraph(validWorkflow)).toEqual([]);
    expect(safeValidateWorkflow(validWorkflow).success).toBe(true);

    // Invalid params across onEnterEffects, onExitEffects, and transition.effects
    const invalidWorkflow = buildWorkflow({
      onEnterEffects: [
        { type: 'APPLY_CANCELLATION_POLICY', params: { mode: 'noshow' } },
        { type: 'UNASSIGN_OPERATOR', params: { force: true } },
      ],
      onExitEffects: [
        { type: 'APPLY_CANCELLATION_POLICY', params: { freeWindow: 60 } },
        { type: 'COLLECT_PAYMENT_SHORTFALL', params: { onFailure: 'recordshortfall' } },
      ],
      transitionEffects: [
        {
          type: 'APPLY_CANCELLATION_POLICY',
          params: { referenceState: 'GhostState', onEarlyNoShow: 'invalid' },
        },
        { type: 'RECALCULATE_FINAL_QUOTE', params: { enforceEligiblity: true } },
        { type: 'CREATE_PAYMENT_HOLD', params: { holdBufferPercent: 501 } },
        { type: 'CAPTURE_PAYMENT', params: { extraKey: true } },
        { type: 'RELEASE_PAYMENT_HOLD', params: { reason: '' } },
        { type: 'REFUND_PAYMENT', params: { amountMinor: 0 } },
        { type: 'ASSIGN_OPERATOR', params: { operatorId: '' } },
        { type: 'RESERVE_INVENTORY', params: { ttlSeconds: -1 } },
        { type: 'RELEASE_INVENTORY', params: { sku: 'ABC' } },
        { type: 'COMMIT_INVENTORY', params: { sku: 'ABC' } },
      ],
    });

    const issues = validateWorkflowGraph(invalidWorkflow);
    expect(issues).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          code: 'INVALID_EFFECT_PARAMS',
          path: 'states.Open.onEnterEffects[0].params.mode',
        }),
        expect.objectContaining({
          code: 'INVALID_EFFECT_PARAMS',
          path: 'states.Open.onEnterEffects[1].params.force',
        }),
        expect.objectContaining({
          code: 'INVALID_EFFECT_PARAMS',
          path: 'states.Open.onExitEffects[0].params.freeWindow',
        }),
        expect.objectContaining({
          code: 'INVALID_EFFECT_PARAMS',
          path: 'states.Open.onExitEffects[1].params.onFailure',
        }),
        expect.objectContaining({
          code: 'UNKNOWN_EFFECT_REFERENCE_STATE',
          path: 'states.Open.transitions[0].effects[0].params.referenceState',
        }),
        expect.objectContaining({
          code: 'INVALID_EFFECT_PARAMS',
          path: 'states.Open.transitions[0].effects[0].params.onEarlyNoShow',
        }),
        expect.objectContaining({
          code: 'INVALID_EFFECT_PARAMS',
          path: 'states.Open.transitions[0].effects[1].params.enforceEligiblity',
        }),
        expect.objectContaining({
          code: 'INVALID_EFFECT_PARAMS',
          path: 'states.Open.transitions[0].effects[2].params.holdBufferPercent',
        }),
        expect.objectContaining({
          code: 'INVALID_EFFECT_PARAMS',
          path: 'states.Open.transitions[0].effects[3].params.extraKey',
        }),
        expect.objectContaining({
          code: 'INVALID_EFFECT_PARAMS',
          path: 'states.Open.transitions[0].effects[4].params.reason',
        }),
        expect.objectContaining({
          code: 'INVALID_EFFECT_PARAMS',
          path: 'states.Open.transitions[0].effects[5].params.amountMinor',
        }),
        expect.objectContaining({
          code: 'INVALID_EFFECT_PARAMS',
          path: 'states.Open.transitions[0].effects[6].params.operatorId',
        }),
        expect.objectContaining({
          code: 'INVALID_EFFECT_PARAMS',
          path: 'states.Open.transitions[0].effects[7].params.ttlSeconds',
        }),
        expect.objectContaining({
          code: 'INVALID_EFFECT_PARAMS',
          path: 'states.Open.transitions[0].effects[8].params.sku',
        }),
        expect.objectContaining({
          code: 'INVALID_EFFECT_PARAMS',
          path: 'states.Open.transitions[0].effects[9].params.sku',
        }),
      ]),
    );
    expect(safeValidateWorkflow(invalidWorkflow).success).toBe(false);
    const safeInvalid = safeValidateWorkflow(invalidWorkflow);
    expect(safeInvalid.success).toBe(false);
    if (!safeInvalid.success) {
      expect(safeInvalid.error.issues).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            code: 'INVALID_EFFECT_PARAMS',
            path: 'states.Open.onEnterEffects[0].params.mode',
          }),
          expect.objectContaining({
            code: 'UNKNOWN_EFFECT_REFERENCE_STATE',
            path: 'states.Open.transitions[0].effects[0].params.referenceState',
          }),
        ]),
      );
      expect(safeInvalid.error.issues.every((i) => i.code !== 'custom')).toBe(true);
    }

    // Empty referenceState emits INVALID_EFFECT_PARAMS without duplicate UNKNOWN_EFFECT_REFERENCE_STATE
    const emptyRefIssues = validateWorkflowGraph(
      buildWorkflow({
        transitionEffects: [{ type: 'APPLY_CANCELLATION_POLICY', params: { referenceState: '' } }],
      }),
    );
    expect(emptyRefIssues.map((i) => i.code)).toEqual(['INVALID_EFFECT_PARAMS']);

    // Non-finite holdBufferPercent, non-positive requiresActionTimeoutSeconds, and invalid drift bounds are rejected
    const numericEdgeIssues = validateWorkflowGraph(
      buildWorkflow({
        transitionEffects: [
          { type: 'CREATE_PAYMENT_HOLD', params: { holdBufferPercent: Number.NaN } },
          { type: 'COLLECT_PAYMENT_SHORTFALL', params: { requiresActionTimeoutSeconds: 0 } },
          { type: 'REFUND_PAYMENT', params: { amountMinor: 1.5 } },
          {
            type: 'APPLY_CANCELLATION_POLICY',
            params: { waitTimeSource: 'client', maxClockDriftSeconds: 301 },
          },
          {
            type: 'APPLY_CANCELLATION_POLICY',
            params: { maxClockDriftSeconds: -1 },
          },
          {
            type: 'APPLY_CANCELLATION_POLICY',
            params: { maxClockDriftSeconds: 1.5 },
          },
        ],
      }),
    );
    expect(numericEdgeIssues.map((i) => i.path)).toEqual([
      'states.Open.transitions[0].effects[0].params.holdBufferPercent',
      'states.Open.transitions[0].effects[1].params.requiresActionTimeoutSeconds',
      'states.Open.transitions[0].effects[2].params.amountMinor',
      'states.Open.transitions[0].effects[3].params.waitTimeSource',
      'states.Open.transitions[0].effects[3].params.maxClockDriftSeconds',
      'states.Open.transitions[0].effects[4].params.maxClockDriftSeconds',
      'states.Open.transitions[0].effects[5].params.maxClockDriftSeconds',
    ]);
  });

  it('exposes pure elapsed time facts to workflow guards across transitionSession, canTransition, and getAvailableTransitions', () => {
    const wfTimed: CheckoutWorkflow = {
      id: 'wf_timed_guards',
      tenantId: 'tnt',
      name: 'Timed Guards',
      version: 1,
      initialState: 'Requested',
      states: {
        Requested: {
          id: 'Requested',
          label: 'Requested',
          terminal: false,
          uiStepSchema: { stepType: 'awaiting_assignment' },
          timeout: { afterSeconds: 600, event: 'EXPIRE' },
          transitions: [
            {
              event: 'ARRIVE',
              target: 'Arrived',
              allowedActors: ['operator'],
            },
            {
              event: 'EXPIRE',
              target: 'Cancelled',
              allowedActors: ['system'],
            },
          ],
        },
        Arrived: {
          id: 'Arrived',
          label: 'Driver Arrived',
          terminal: false,
          uiStepSchema: { stepType: 'live_fulfillment' },
          timeout: { afterSeconds: 900, event: 'CANCEL_LONG' },
          transitions: [
            {
              event: 'NO_SHOW',
              target: 'NoShow',
              allowedActors: ['operator'],
              guard: {
                all: [{ fact: 'session.elapsedInStateSeconds', operator: 'gte', value: 300 }],
              },
            },
            {
              event: 'TIMING_NO_SHOW',
              target: 'NoShow',
              allowedActors: ['operator'],
              guard: {
                all: [
                  { fact: 'timing.elapsedInStateSeconds', operator: 'gte', value: 300 },
                  { fact: 'timing.elapsedSinceCreatedSeconds', operator: 'gte', value: 360 },
                  { fact: 'timing.now', operator: 'exists', value: true },
                  {
                    fact: 'timing.stateEnteredAt',
                    operator: 'eq',
                    valueFromFact: 'session.stateEnteredAt',
                  },
                ],
              },
            },
            {
              event: 'CHECK_CREATED',
              target: 'Cancelled',
              allowedActors: ['admin'],
              guard: {
                all: [
                  { fact: 'session.elapsedSinceCreatedSeconds', operator: 'gte', value: 360 },
                  { fact: 'session.createdAt', operator: 'exists', value: true },
                  { fact: 'session.stateTimeoutAt', operator: 'exists', value: true },
                ],
              },
            },
            {
              event: 'CANCEL_LONG',
              target: 'Cancelled',
              allowedActors: ['system'],
            },
          ],
        },
        NoShow: {
          id: 'NoShow',
          label: 'No Show',
          terminal: true,
          uiStepSchema: { stepType: 'cancelled' },
          transitions: [],
        },
        Cancelled: {
          id: 'Cancelled',
          label: 'Cancelled',
          terminal: true,
          uiStepSchema: { stepType: 'cancelled' },
          transitions: [],
        },
      },
    };

    const init = createCheckoutSession(wfTimed, {
      id: 'sess_timed_1',
      productId: metrorideStandardProduct.id,
      timestamp: '2026-12-22T10:00:00.000Z',
    });
    const arrived = transitionSession(wfTimed, init.session, {
      event: 'ARRIVE',
      actor: operator,
      timestamp: '2026-12-22T10:01:00.000Z',
    }).session;

    // Early: 299s in Arrived (359s since created)
    const earlyTs = '2026-12-22T10:05:59.000Z';
    expect(
      canTransition(wfTimed, arrived, { event: 'NO_SHOW', actor: operator, timestamp: earlyTs }),
    ).toMatchObject({ allowed: false, code: 'GUARD_FAILED' });
    expect(
      canTransition(wfTimed, arrived, {
        event: 'TIMING_NO_SHOW',
        actor: operator,
        timestamp: earlyTs,
      }),
    ).toMatchObject({ allowed: false, code: 'GUARD_FAILED' });
    expect(() =>
      transitionSession(wfTimed, arrived, {
        event: 'NO_SHOW',
        actor: operator,
        timestamp: earlyTs,
      }),
    ).toThrow(KinetikWorkflowError);
    expect(
      getAvailableTransitions(wfTimed, arrived, operator, undefined, earlyTs).map((t) => t.event),
    ).toEqual([]);
    expect(
      getAvailableTransitions(wfTimed, arrived, admin, undefined, earlyTs).map((t) => t.event),
    ).toEqual([]);

    // Omitted or invalid timestamp omits timing/elapsed facts cleanly without NaN
    expect(canTransition(wfTimed, arrived, { event: 'NO_SHOW', actor: operator })).toMatchObject({
      allowed: false,
      code: 'GUARD_FAILED',
    });
    expect(
      canTransition(wfTimed, arrived, {
        event: 'NO_SHOW',
        actor: operator,
        timestamp: 'not-a-timestamp',
      }),
    ).toMatchObject({ allowed: false, code: 'GUARD_FAILED' });
    expect(
      getAvailableTransitions(wfTimed, arrived, operator, undefined, 'not-a-timestamp').map(
        (t) => t.event,
      ),
    ).toEqual([]);

    // Timestamp earlier than stateEnteredAt clamps elapsed seconds to 0
    expect(
      canTransition(wfTimed, arrived, {
        event: 'NO_SHOW',
        actor: operator,
        timestamp: '2026-12-22T09:59:00.000Z',
      }),
    ).toMatchObject({ allowed: false, code: 'GUARD_FAILED' });

    // Exactly at 300s in Arrived (360s since created)
    const readyTs = '2026-12-22T10:06:00.000Z';
    expect(
      canTransition(wfTimed, arrived, { event: 'NO_SHOW', actor: operator, timestamp: readyTs })
        .allowed,
    ).toBe(true);
    expect(
      canTransition(wfTimed, arrived, {
        event: 'TIMING_NO_SHOW',
        actor: operator,
        timestamp: readyTs,
      }).allowed,
    ).toBe(true);
    expect(
      getAvailableTransitions(wfTimed, arrived, operator, undefined, readyTs).map((t) => t.event),
    ).toEqual(['NO_SHOW', 'TIMING_NO_SHOW']);
    expect(
      getAvailableTransitions(wfTimed, arrived, admin, undefined, readyTs).map((t) => t.event),
    ).toEqual(['CHECK_CREATED']);
    expect(
      transitionSession(wfTimed, arrived, {
        event: 'NO_SHOW',
        actor: operator,
        timestamp: readyTs,
      }).session.currentState,
    ).toBe('NoShow');

    // Legacy session lacking stateEnteredAt falls back to last history timestamp
    const legacyWithHistory = { ...arrived, stateEnteredAt: undefined };
    expect(
      canTransition(wfTimed, legacyWithHistory, {
        event: 'NO_SHOW',
        actor: operator,
        timestamp: earlyTs,
      }),
    ).toMatchObject({ allowed: false, code: 'GUARD_FAILED' });
    expect(
      canTransition(wfTimed, legacyWithHistory, {
        event: 'NO_SHOW',
        actor: operator,
        timestamp: readyTs,
      }).allowed,
    ).toBe(true);
    expect(
      getAvailableTransitions(wfTimed, legacyWithHistory, operator, undefined, readyTs).map(
        (t) => t.event,
      ),
    ).toEqual(['NO_SHOW', 'TIMING_NO_SHOW']);

    // Legacy session lacking both stateEnteredAt and history falls back to createdAt
    const legacyNoHistory = {
      ...arrived,
      stateEnteredAt: undefined,
      history: [],
    };
    expect(
      canTransition(wfTimed, legacyNoHistory, {
        event: 'NO_SHOW',
        actor: operator,
        timestamp: '2026-12-22T10:04:59.000Z',
      }),
    ).toMatchObject({ allowed: false, code: 'GUARD_FAILED' });
    expect(
      canTransition(wfTimed, legacyNoHistory, {
        event: 'NO_SHOW',
        actor: operator,
        timestamp: '2026-12-22T10:05:00.000Z',
      }).allowed,
    ).toBe(true);

    // Non-finite stateEnteredAt and createdAt omit elapsed fields safely
    const corruptTimestamps = {
      ...arrived,
      stateEnteredAt: 'bad-entered',
      createdAt: 'bad-created',
    };
    expect(
      canTransition(wfTimed, corruptTimestamps, {
        event: 'NO_SHOW',
        actor: operator,
        timestamp: readyTs,
      }),
    ).toMatchObject({ allowed: false, code: 'GUARD_FAILED' });
    expect(
      canTransition(wfTimed, corruptTimestamps, {
        event: 'CHECK_CREATED',
        actor: admin,
        timestamp: readyTs,
      }),
    ).toMatchObject({ allowed: false, code: 'GUARD_FAILED' });
  });

  it('validates SessionMetadataSchema and persists valid metadata on createCheckoutSession', () => {
    expect(SessionMetadataSchema.parse({ synthetic: true, batch: 3, tag: 'seed_1.v2-a' })).toEqual({
      synthetic: true,
      batch: 3,
      tag: 'seed_1.v2-a',
    });
    expect(SessionMetadataSchema.safeParse({}).success).toBe(true);

    // Rejects prototype pollution keys (including own __proto__ from JSON.parse)
    const protoPayload = JSON.parse('{"__proto__": true}');
    expect(SessionMetadataSchema.safeParse(protoPayload).success).toBe(false);
    expect(SessionMetadataSchema.safeParse({ constructor: 'x' }).success).toBe(false);
    expect(SessionMetadataSchema.safeParse({ prototype: true }).success).toBe(false);

    // Rejects invalid key characters / lengths and non-primitive or non-finite values
    expect(SessionMetadataSchema.safeParse({ '': 'empty' }).success).toBe(false);
    expect(SessionMetadataSchema.safeParse({ 'bad key': 'space' }).success).toBe(false);
    expect(SessionMetadataSchema.safeParse({ bad$key: 'dollar' }).success).toBe(false);
    expect(SessionMetadataSchema.safeParse({ ['k'.repeat(65)]: 'long' }).success).toBe(false);
    expect(SessionMetadataSchema.safeParse({ nested: { a: 1 } }).success).toBe(false);
    expect(SessionMetadataSchema.safeParse({ arr: [1] }).success).toBe(false);
    expect(SessionMetadataSchema.safeParse({ nil: null }).success).toBe(false);
    expect(SessionMetadataSchema.safeParse({ nan: Number.NaN }).success).toBe(false);
    expect(SessionMetadataSchema.safeParse({ inf: Number.POSITIVE_INFINITY }).success).toBe(false);
    expect(SessionMetadataSchema.safeParse(['not', 'an', 'object']).success).toBe(false);

    const created = createCheckoutSession(linearRetailWorkflow, {
      id: 'sess_meta_1',
      productId: sneakerProduct.id,
      metadata: { synthetic: true, batch: 3, tag: 'seed' },
      timestamp: '2026-12-25T10:00:00.000Z',
    });
    expect(created.session.metadata).toEqual({ synthetic: true, batch: 3, tag: 'seed' });
    expect(CheckoutSessionSchema.parse(created.session).metadata).toEqual({
      synthetic: true,
      batch: 3,
      tag: 'seed',
    });

    expect(() =>
      createCheckoutSession(linearRetailWorkflow, {
        id: 'sess_meta_bad',
        productId: sneakerProduct.id,
        metadata: protoPayload,
        timestamp: '2026-12-25T10:00:00.000Z',
      }),
    ).toThrow(KinetikValidationError);
  });

  it('rejects ambiguous refund payloadSchema amount keys without refundAmountMinor', () => {
    const buildRefundWorkflow = (options: {
      transitionEffects?: CheckoutWorkflow['states'][string]['transitions'][number]['effects'];
      targetOnEnterEffects?: CheckoutWorkflow['states'][string]['onEnterEffects'];
      properties?: Record<string, { type: 'number' | 'string' }>;
    }): CheckoutWorkflow => ({
      id: 'wf_refund_keys',
      tenantId: 'tnt',
      name: 'Refund Keys',
      version: 1,
      initialState: 'Paid',
      states: {
        Paid: {
          id: 'Paid',
          label: 'Paid',
          terminal: false,
          uiStepSchema: { stepType: 'receipt' },
          transitions: [
            {
              event: 'PARTIAL_REFUND',
              target: 'Refunded',
              allowedActors: ['admin'],
              payloadSchema: options.properties
                ? { type: 'object', properties: options.properties }
                : undefined,
              effects: options.transitionEffects,
            },
          ],
        },
        Refunded: {
          id: 'Refunded',
          label: 'Refunded',
          terminal: true,
          uiStepSchema: { stepType: 'cancelled' },
          onEnterEffects: options.targetOnEnterEffects,
          transitions: [],
        },
      },
    });

    for (const badKey of ['amountMinor', 'amount', 'refundAmount', 'refundMinor']) {
      const wf = buildRefundWorkflow({
        transitionEffects: [{ type: 'REFUND_PAYMENT' }],
        properties: { [badKey]: { type: 'number' }, reason: { type: 'string' } },
      });
      const issues = validateWorkflowGraph(wf);
      expect(issues).toEqual([
        {
          path: `states.Paid.transitions[0].payloadSchema.properties.${badKey}`,
          code: 'REFUND_PAYLOAD_AMOUNT_KEY',
          message: `Transition "PARTIAL_REFUND" invokes REFUND_PAYMENT and declares payloadSchema property "${badKey}", which is ignored at runtime and would issue a full refund. Use "refundAmountMinor" instead.`,
        },
      ]);
      const safeResult = safeValidateWorkflow(wf);
      expect(safeResult.success).toBe(false);
      if (!safeResult.success) {
        expect(safeResult.error.issues).toEqual([
          expect.objectContaining({
            path: `states.Paid.transitions[0].payloadSchema.properties.${badKey}`,
            code: 'REFUND_PAYLOAD_AMOUNT_KEY',
          }),
        ]);
      }
    }

    // Also catches REFUND_PAYMENT declared in target state's onEnterEffects
    const onEnterWf = buildRefundWorkflow({
      targetOnEnterEffects: [{ type: 'REFUND_PAYMENT' }],
      properties: { amountMinor: { type: 'number' }, refundAmount: { type: 'number' } },
    });
    expect(validateWorkflowGraph(onEnterWf).map((i) => ({ code: i.code, path: i.path }))).toEqual([
      {
        code: 'REFUND_PAYLOAD_AMOUNT_KEY',
        path: 'states.Paid.transitions[0].payloadSchema.properties.amountMinor',
      },
      {
        code: 'REFUND_PAYLOAD_AMOUNT_KEY',
        path: 'states.Paid.transitions[0].payloadSchema.properties.refundAmount',
      },
    ]);

    // Accepts refundAmountMinor, reason-only, or refundAmountMinor alongside legacy keys
    expect(
      validateWorkflowGraph(
        buildRefundWorkflow({
          transitionEffects: [{ type: 'REFUND_PAYMENT' }],
          properties: { refundAmountMinor: { type: 'number' }, reason: { type: 'string' } },
        }),
      ),
    ).toEqual([]);
    expect(
      validateWorkflowGraph(
        buildRefundWorkflow({
          transitionEffects: [{ type: 'REFUND_PAYMENT' }],
          properties: { reason: { type: 'string' } },
        }),
      ),
    ).toEqual([]);
    expect(
      validateWorkflowGraph(
        buildRefundWorkflow({
          transitionEffects: [{ type: 'REFUND_PAYMENT' }],
          properties: { refundAmountMinor: { type: 'number' }, amountMinor: { type: 'number' } },
        }),
      ),
    ).toEqual([]);
  });
});

describe('rideshare-test-5 remediation: refund payload rule, stored workflows, effect param hints', () => {
  const buildRefundWorkflow = (
    properties: Record<string, unknown> | undefined,
    extra: Record<string, unknown> = {},
  ): CheckoutWorkflow =>
    ({
      id: 'wf_refund_rule',
      tenantId: 'tnt_1',
      name: 'Refund rule',
      version: 1,
      initialState: 'Paid',
      states: {
        Paid: {
          id: 'Paid',
          label: 'Paid',
          terminal: false,
          uiStepSchema: { stepType: 'receipt' },
          transitions: [
            {
              event: 'PARTIAL_REFUND',
              target: 'Refunded',
              allowedActors: ['admin'],
              payloadSchema: properties ? { type: 'object', properties, ...extra } : undefined,
              effects: [{ type: 'REFUND_PAYMENT' }],
            },
          ],
        },
        Refunded: {
          id: 'Refunded',
          label: 'Refunded',
          terminal: true,
          uiStepSchema: { stepType: 'cancelled' },
          transitions: [],
        },
      },
    }) as unknown as CheckoutWorkflow;

  it('135: flags any number/integer payload property on a REFUND_PAYMENT transition without refundAmountMinor', () => {
    for (const type of ['number', 'integer', ['integer', 'null']]) {
      const wf = buildRefundWorkflow({ refundCents: { type }, reason: { type: 'string' } });
      expect(validateWorkflowGraph(wf)).toEqual([
        {
          path: 'states.Paid.transitions[0].payloadSchema.properties.refundCents',
          code: 'REFUND_PAYLOAD_AMOUNT_KEY',
          message: expect.stringContaining('"refundCents"'),
        },
      ]);
    }
    const parsed = safeValidateWorkflow(
      buildRefundWorkflow({ refundCents: { type: 'integer' }, reason: { type: 'string' } }),
    );
    expect(parsed.success).toBe(false);
    if (!parsed.success) {
      expect(parsed.error.issues).toEqual([
        expect.objectContaining({
          path: 'states.Paid.transitions[0].payloadSchema.properties.refundCents',
          code: 'REFUND_PAYLOAD_AMOUNT_KEY',
        }),
      ]);
    }

    // The four legacy names stay flagged whatever type they declare.
    expect(AMBIGUOUS_REFUND_PAYLOAD_KEYS).toEqual([
      'amountMinor',
      'amount',
      'refundAmount',
      'refundMinor',
    ]);
    for (const badKey of AMBIGUOUS_REFUND_PAYLOAD_KEYS) {
      expect(
        validateWorkflowGraph(buildRefundWorkflow({ [badKey]: { type: 'string' } })).map(
          (issue) => issue.code,
        ),
      ).toEqual(['REFUND_PAYLOAD_AMOUNT_KEY']);
    }

    // Declaring refundAmountMinor, or no numbers at all, is fine.
    expect(
      validateWorkflowGraph(
        buildRefundWorkflow({
          refundAmountMinor: { type: 'integer' },
          itemCount: { type: 'integer' },
        }),
      ),
    ).toEqual([]);
    expect(
      validateWorkflowGraph(
        buildRefundWorkflow({ reason: { type: 'string' }, urgent: { type: 'boolean' } }),
      ),
    ).toEqual([]);
    expect(validateWorkflowGraph(buildRefundWorkflow(undefined))).toEqual([]);
  });

  it('138: publish-time rules are skipped for stored workflows and reported by auditWorkflowPublishRules', () => {
    const legacy = buildRefundWorkflow(
      { amountMinor: { type: 'integer' } },
      { additionalProperties: false },
    );

    expect(validateWorkflowGraph(legacy).map((issue) => issue.code)).toEqual([
      'REFUND_PAYLOAD_AMOUNT_KEY',
    ]);
    expect(validateWorkflowGraph(legacy, { rules: 'structural' })).toEqual([]);
    expect(safeValidateWorkflow(legacy).success).toBe(false);
    expect(() => validateWorkflow(legacy)).toThrow(KinetikValidationError);
    expect(CheckoutWorkflowSchema.safeParse(legacy).success).toBe(false);
    expect(StoredCheckoutWorkflowSchema.safeParse(legacy).success).toBe(true);
    expect(safeValidateStoredWorkflow(legacy).success).toBe(true);
    expect(auditWorkflowPublishRules(legacy)).toEqual(validateWorkflowGraph(legacy));
    expect(
      auditWorkflowPublishRules(buildRefundWorkflow({ refundAmountMinor: { type: 'integer' } })),
    ).toEqual([]);

    // Structural rules still apply to stored workflows.
    const broken = { ...legacy, initialState: 'Nowhere' };
    expect(safeValidateStoredWorkflow(broken).success).toBe(false);
    expect(() => validateStoredWorkflow(broken)).toThrow(KinetikValidationError);

    // A session can be created on the stored legacy workflow.
    const stored = validateStoredWorkflow(legacy);
    const { session } = createCheckoutSession(stored, {
      id: 'ses_legacy',
      productId: 'prod_1',
      timestamp: '2026-12-26T10:00:00.000Z',
    });
    expect(session.currentState).toBe('Paid');

    // refundAmountMinor is accepted although the pinned schema does not declare it and is closed.
    const accepted = canTransition(stored, session, {
      event: 'PARTIAL_REFUND',
      actor: admin,
      payload: { refundAmountMinor: 100 },
    });
    expect(accepted.allowed).toBe(true);
    expect(
      getAvailableTransitions(stored, session, admin, { refundAmountMinor: 100 }).map(
        (t) => t.event,
      ),
    ).toEqual(['PARTIAL_REFUND']);
    const moved = transitionSession(stored, session, {
      event: 'PARTIAL_REFUND',
      actor: admin,
      payload: { refundAmountMinor: 100 },
      timestamp: '2026-12-26T10:01:00.000Z',
    });
    expect(moved.session.history[0]?.payload).toEqual({ refundAmountMinor: 100 });

    // Other undeclared keys are still refused.
    const refused = canTransition(stored, session, {
      event: 'PARTIAL_REFUND',
      actor: admin,
      payload: { refundCents: 100 },
    });
    expect(refused).toMatchObject({ allowed: false, code: 'INVALID_TRANSITION_PAYLOAD' });

    // Transitions that do not refund get no such allowance.
    const noRefund = validateStoredWorkflow({
      ...legacy,
      states: {
        ...legacy.states,
        Paid: {
          ...legacy.states.Paid,
          transitions: [{ ...legacy.states.Paid?.transitions[0], effects: [] }],
        },
      },
    });
    expect(
      canTransition(noRefund, session, {
        event: 'PARTIAL_REFUND',
        actor: admin,
        payload: { refundAmountMinor: 100 },
      }),
    ).toMatchObject({ allowed: false, code: 'INVALID_TRANSITION_PAYLOAD' });
  });

  it('127: findOperatorMetricsPayloadWarnings names transitions whose payloadSchema lacks the metric keys', () => {
    expect(OPERATOR_METRICS_PAYLOAD_KEYS).toEqual([
      'actualDistanceMiles',
      'actualDurationMinutes',
      'actualMetrics',
    ]);
    const build = (
      properties: Record<string, unknown> | undefined,
      params?: Record<string, unknown>,
    ) =>
      validateWorkflow({
        id: 'wf_metrics',
        tenantId: 'tnt_1',
        name: 'Metrics',
        version: 1,
        initialState: 'InProgress',
        states: {
          InProgress: {
            id: 'InProgress',
            label: 'In progress',
            uiStepSchema: { stepType: 'live_fulfillment' },
            transitions: [
              {
                event: 'COMPLETE',
                target: 'Done',
                allowedActors: ['operator'],
                payloadSchema: properties ? { type: 'object', properties } : undefined,
                effects: [{ type: 'RECALCULATE_FINAL_QUOTE', ...(params ? { params } : {}) }],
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
      });

    expect(
      findOperatorMetricsPayloadWarnings(
        build({ distanceMiles: { type: 'number' } }, { allowOperatorMetrics: true }),
      ),
    ).toEqual([
      {
        path: 'states.InProgress.transitions[0].payloadSchema.properties',
        code: 'OPERATOR_METRICS_PAYLOAD_KEYS',
        message: expect.stringContaining(
          'actualDistanceMiles, actualDurationMinutes, actualMetrics',
        ),
      },
    ]);
    expect(
      findOperatorMetricsPayloadWarnings(
        build({ actualDistanceMiles: { type: 'number' } }, { allowOperatorMetrics: true }),
      ),
    ).toEqual([]);
    expect(
      findOperatorMetricsPayloadWarnings(
        build({ actualMetrics: { type: 'object' } }, { allowOperatorMetrics: true }),
      ),
    ).toEqual([]);
    // No payloadSchema, or allowOperatorMetrics not set to true: nothing to warn about.
    expect(
      findOperatorMetricsPayloadWarnings(build(undefined, { allowOperatorMetrics: true })),
    ).toEqual([]);
    expect(
      findOperatorMetricsPayloadWarnings(build({ distanceMiles: { type: 'number' } })),
    ).toEqual([]);
    expect(
      findOperatorMetricsPayloadWarnings(
        build({ distanceMiles: { type: 'number' } }, { allowOperatorMetrics: false }),
      ),
    ).toEqual([]);
  });

  it('136: cancellationFeeBasis is a server-managed context key', () => {
    expect(RESERVED_CONTEXT_KEYS).toContain('cancellationFeeBasis');
    expect(findReservedContextKeys({ cancellationFeeBasis: 'server' })).toEqual([
      'cancellationFeeBasis',
    ]);
  });

  it('128: unrecognized effect params name the allowed keys', () => {
    const build = (effect: Record<string, unknown>) =>
      ({
        ...buildRefundWorkflow(undefined),
        states: {
          ...buildRefundWorkflow(undefined).states,
          Refunded: { ...buildRefundWorkflow(undefined).states.Refunded, onEnterEffects: [effect] },
        },
      }) as unknown as CheckoutWorkflow;

    expect(
      validateWorkflowGraph(
        build({ type: 'APPLY_CANCELLATION_POLICY', params: { noShowWait: 300 } }),
      ),
    ).toEqual([
      {
        path: 'states.Refunded.onEnterEffects[0].params.noShowWait',
        code: 'INVALID_EFFECT_PARAMS',
        message:
          'Effect "APPLY_CANCELLATION_POLICY" has unrecognized param "noShowWait". Allowed params: mode, chargeActors, referenceState, freeWindowSeconds, feeMinor, noShowFeeMinor, noShowWaitSeconds, onEarlyNoShow, waitTimeSource, maxClockDriftSeconds, reason.',
      },
    ]);
    expect(
      validateWorkflowGraph(build({ type: 'COMMIT_INVENTORY', params: { sku: 'x' } })),
    ).toEqual([
      {
        path: 'states.Refunded.onEnterEffects[0].params.sku',
        code: 'INVALID_EFFECT_PARAMS',
        message:
          'Effect "COMMIT_INVENTORY" has unrecognized param "sku". Effect "COMMIT_INVENTORY" accepts no params.',
      },
    ]);
    expect(getBuiltInEffectParamKeys('REFUND_PAYMENT')).toEqual(['amountMinor', 'reason']);
    expect(getBuiltInEffectParamKeys('UNASSIGN_OPERATOR')).toEqual([]);
    expect(getBuiltInEffectParamKeys('CUSTOM')).toBeUndefined();
  });
});
