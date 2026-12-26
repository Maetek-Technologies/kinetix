import {
  AMBIGUOUS_REFUND_PAYLOAD_KEYS,
  type CheckoutSession,
  type CurrencyCode,
  type Customer,
  type EventBusAdapter,
  KinetikError,
  type KinetikStreamEvent,
  KinetikWorkflowError,
  type PaymentAdapter,
  type PaymentCustomerRecord,
  type PaymentIntentRecord,
  type PaymentIntentStatus,
  type PendingTransition,
  type SessionPaymentEntry,
  SessionPaymentEntrySchema,
  type SessionPaymentKind,
  type StorageAdapter,
  type WorkflowActor,
  type WorkflowActorRole,
  type WorkflowEffect,
  evaluatePricing,
} from '@maetek/kinetik-core';
import {
  type CustomEffectHandler,
  type ExecutedEffectRecord,
  type FinalMetricsResolver,
  isBackOfficeRole,
} from '../types';
import { SessionInventory, resolveInventoryTarget } from './inventory';

export interface ExecuteEffectsInput {
  tenantId: string;
  session: CheckoutSession;
  effects: WorkflowEffect[];
  payload: Record<string, unknown>;
  /** Who triggered the effects. Amounts and metrics in a customer's payload are not trusted. */
  actor?: WorkflowActor;
  /** Position of effects[0] in the whole transition, so idempotency keys are stable on resume. */
  firstEffectIndex?: number;
  /** Payment created by an earlier run of effects[0], which waited for the customer. */
  awaitedPaymentIntentId?: string;
  /** Full awaitingPayment metadata persisted on the pending transition, if any. */
  awaitedPayment?: PendingTransition['awaitingPayment'];
  allowClientPricingContext?: boolean;
  /** Stable identifier of the pending transition (independent of retry attempt) for mid-effect progress tracking. */
  transitionId?: string;
  idempotencyKey?: string;
  /**
   * Invoked after irreversible sub-operations (e.g. per-intent refunds) so partial context can be
   * persisted before continuing. Receives any events buffered up to that checkpoint so the caller
   * can publish them strictly after the checkpoint write succeeds.
   */
  onContextProgress?: (
    context: Record<string, unknown>,
    pendingEvents?: KinetikStreamEvent[],
  ) => Promise<void> | void;
  timestamp: string;
  /** The current time, for expiries. `timestamp` stays the same when a transition is resumed. */
  now: () => string;
  inventoryTtlSeconds: number;
  storage: StorageAdapter;
  payments: PaymentAdapter;
  eventBus: EventBusAdapter;
  generateId: (prefix: string) => string;
  customEffectHandlers?: Record<string, CustomEffectHandler>;
  resolveFinalMetrics?: FinalMetricsResolver;
}

export interface ExecuteEffectsResult {
  session: CheckoutSession;
  /** Explicitly `null` when an effect (e.g. UNASSIGN_OPERATOR) cleared operator assignment. */
  operatorId?: string | null;
  /** True when operator assignment was cleared or changed so prior telemetry must be dropped. */
  clearTelemetry?: boolean;
  effectsExecuted: ExecutedEffectRecord[];
  pendingEvents: KinetikStreamEvent[];
}

function asNonNegativeInt(value: unknown): number | undefined {
  if (typeof value === 'number' && Number.isInteger(value) && value >= 0) {
    return value;
  }
  return undefined;
}

function asNonNegativeFiniteNumber(value: unknown): number | undefined {
  if (typeof value === 'number' && Number.isFinite(value) && value >= 0) {
    return value;
  }
  return undefined;
}

function asString(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

const VALID_ACTOR_ROLES: ReadonlySet<string> = new Set<WorkflowActorRole>([
  'customer',
  'operator',
  'system',
  'admin',
]);

function parseActorRoles(value: unknown, paramName: string): WorkflowActorRole[] {
  if (!Array.isArray(value)) {
    throw new KinetikError(
      'INVALID_EFFECT_PARAMS',
      `APPLY_CANCELLATION_POLICY ${paramName} must be an array of actor roles`,
      { [paramName]: value },
    );
  }
  const roles: WorkflowActorRole[] = [];
  for (const item of value) {
    if (typeof item !== 'string' || !VALID_ACTOR_ROLES.has(item)) {
      throw new KinetikError(
        'INVALID_EFFECT_PARAMS',
        `APPLY_CANCELLATION_POLICY ${paramName} contains invalid actor role "${String(item)}"`,
        { [paramName]: value },
      );
    }
    roles.push(item as WorkflowActorRole);
  }
  return roles;
}

function parseOptionalNonNegativeIntParam(value: unknown, paramName: string): number | undefined {
  if (value === undefined) {
    return undefined;
  }
  const parsed = asNonNegativeInt(value);
  if (parsed === undefined) {
    throw new KinetikError(
      'INVALID_EFFECT_PARAMS',
      `APPLY_CANCELLATION_POLICY ${paramName} must be a non-negative integer`,
      { [paramName]: value },
    );
  }
  return parsed;
}

/** Resolves an already-stored PSP customer reference from `Customer.paymentCustomers`. */
export function findExistingPaymentCustomer(
  paymentCustomers: Record<string, string> | undefined,
): PaymentCustomerRecord | null {
  if (!paymentCustomers) {
    return null;
  }
  if (typeof paymentCustomers.stripe === 'string' && paymentCustomers.stripe.length > 0) {
    return { provider: 'stripe', paymentCustomerId: paymentCustomers.stripe };
  }
  if (typeof paymentCustomers.default === 'string' && paymentCustomers.default.length > 0) {
    return { provider: 'default', paymentCustomerId: paymentCustomers.default };
  }
  for (const [provider, id] of Object.entries(paymentCustomers)) {
    if (typeof id === 'string' && id.length > 0) {
      return { provider, paymentCustomerId: id };
    }
  }
  return null;
}

export interface EnsureStoredPaymentCustomerInput {
  tenantId: string;
  customerId: string;
  existingCustomer: Customer | null;
  createCustomerIfMissing: boolean;
  defaultIdentities?: Customer['identities'];
  idempotencyKey?: string;
  nowIso: string;
  storage: StorageAdapter;
  payments: PaymentAdapter;
}

export interface EnsureStoredPaymentCustomerResult {
  customer: Customer;
  provider: string;
  paymentCustomerId: string;
}

/**
 * Returns an existing entry from `Customer.paymentCustomers` or provisions one via
 * `payments.ensureCustomer` and persists it on the stored `Customer`.
 */
export async function ensureStoredPaymentCustomer(
  input: EnsureStoredPaymentCustomerInput,
): Promise<EnsureStoredPaymentCustomerResult> {
  const {
    tenantId,
    customerId,
    existingCustomer,
    createCustomerIfMissing,
    defaultIdentities,
    idempotencyKey,
    nowIso,
    storage,
    payments,
  } = input;

  if (existingCustomer) {
    const existingMatch = findExistingPaymentCustomer(existingCustomer.paymentCustomers);
    if (existingMatch) {
      return {
        customer: existingCustomer,
        provider: existingMatch.provider,
        paymentCustomerId: existingMatch.paymentCustomerId,
      };
    }
  }

  if (!existingCustomer && !createCustomerIfMissing) {
    throw new KinetikError('CUSTOMER_NOT_FOUND', `Customer "${customerId}" not found`, {
      customerId,
    });
  }

  if (!payments.ensureCustomer) {
    throw new KinetikError(
      'PAYMENT_CONFIGURATION_ERROR',
      'The payment adapter does not implement ensureCustomer',
    );
  }

  const baseCustomer: Customer = existingCustomer ?? {
    id: customerId,
    tenantId,
    status: 'active',
    profile: {},
    identities: defaultIdentities ?? [],
    attributes: {},
    paymentCustomers: {},
    savedAddresses: [],
    createdAt: nowIso,
    updatedAt: nowIso,
  };

  const email =
    baseCustomer.profile.email ??
    baseCustomer.identities.find(
      (identity) => typeof identity.email === 'string' && identity.email.length > 0,
    )?.email;
  const name = baseCustomer.profile.displayName;
  const phone = baseCustomer.profile.phone;
  const effectiveIdempotencyKey = idempotencyKey
    ? `ensure_customer:${tenantId}:${customerId}:${idempotencyKey}`
    : `ensure_customer:${tenantId}:${customerId}`;

  const ensured = await payments.ensureCustomer({
    tenantId,
    customerId,
    ...(email ? { email } : {}),
    ...(name ? { name } : {}),
    ...(phone ? { phone } : {}),
    idempotencyKey: effectiveIdempotencyKey,
  });

  const latest = (await storage.getCustomerById(tenantId, customerId)) ?? baseCustomer;
  const existingForProvider = latest.paymentCustomers[ensured.provider];
  if (typeof existingForProvider === 'string' && existingForProvider.length > 0) {
    return {
      customer: latest,
      provider: ensured.provider,
      paymentCustomerId: existingForProvider,
    };
  }

  const updated: Customer = {
    ...latest,
    paymentCustomers: {
      ...latest.paymentCustomers,
      [ensured.provider]: ensured.paymentCustomerId,
    },
    updatedAt: nowIso,
  };
  const saved = await storage.saveCustomer(tenantId, updated);
  return {
    customer: saved,
    provider: ensured.provider,
    paymentCustomerId: ensured.paymentCustomerId,
  };
}

const REFUND_PROGRESS_KEY = '__kinetikRefundProgress';

interface RefundProgressState {
  key: string;
  refundedByIntent: Record<string, number>;
}

/** Reports whether an in-flight multi-step external payment operation has already moved funds. */
export function hasInFlightExternalProgress(context: Record<string, unknown>): boolean {
  return (
    Object.hasOwn(context, REFUND_PROGRESS_KEY) &&
    context[REFUND_PROGRESS_KEY] !== undefined &&
    isPlainRecord(context[REFUND_PROGRESS_KEY])
  );
}

/** Strips any transient internal progress metadata before starting a fresh transition. */
export function stripInFlightExternalProgress(
  context: Record<string, unknown>,
): Record<string, unknown> {
  if (!Object.hasOwn(context, REFUND_PROGRESS_KEY)) {
    return context;
  }
  const { [REFUND_PROGRESS_KEY]: _ignored, ...rest } = context;
  return rest;
}

/** Keeps internal progress metadata aligned with the trusted persisted journal on resume. */
export function preserveInFlightExternalProgress(
  targetContext: Record<string, unknown>,
  trustedJournalContext: Record<string, unknown> | undefined,
): Record<string, unknown> {
  const cleaned = stripInFlightExternalProgress(targetContext);
  if (trustedJournalContext && hasInFlightExternalProgress(trustedJournalContext)) {
    return {
      ...cleaned,
      [REFUND_PROGRESS_KEY]: trustedJournalContext[REFUND_PROGRESS_KEY],
    };
  }
  return cleaned;
}

function readRefundProgress(
  context: Record<string, unknown>,
  progressKey: string,
): Record<string, number> {
  const raw = context[REFUND_PROGRESS_KEY];
  if (!isPlainRecord(raw) || raw.key !== progressKey || !isPlainRecord(raw.refundedByIntent)) {
    return {};
  }
  const parsed: Record<string, number> = {};
  for (const [paymentIntentId, amount] of Object.entries(raw.refundedByIntent)) {
    const validAmount = asNonNegativeInt(amount);
    if (paymentIntentId.length > 0 && validAmount !== undefined && validAmount > 0) {
      parsed[paymentIntentId] = validAmount;
    }
  }
  return parsed;
}

function readPaymentEntries(context: Record<string, unknown>): SessionPaymentEntry[] {
  const raw = context.paymentIntents;
  if (!Array.isArray(raw)) {
    return [];
  }
  const entries: SessionPaymentEntry[] = [];
  for (const item of raw) {
    const parsed = SessionPaymentEntrySchema.safeParse(item);
    if (parsed.success) {
      entries.push({ ...parsed.data });
    }
  }
  return entries;
}

function findPaymentEntry(
  context: Record<string, unknown>,
  paymentIntentId: string,
): SessionPaymentEntry | undefined {
  return readPaymentEntries(context).find((entry) => entry.paymentIntentId === paymentIntentId);
}

function entryFromIntent(
  intent: PaymentIntentRecord,
  kind: SessionPaymentKind,
  existing?: SessionPaymentEntry,
): SessionPaymentEntry {
  const paymentMethodId = asString(intent.paymentMethodId) ?? asString(existing?.paymentMethodId);
  return {
    paymentIntentId: intent.id,
    kind: existing?.kind ?? kind,
    status: intent.status,
    currency: intent.currency,
    authorizedAmountMinor: intent.authorizedAmountMinor,
    capturedAmountMinor: intent.capturedAmountMinor,
    refundedAmountMinor: intent.refundedAmountMinor,
    ...(paymentMethodId ? { paymentMethodId } : {}),
    createdAt: existing?.createdAt ?? intent.createdAt,
    updatedAt: intent.updatedAt,
  };
}

/** Inserts or updates a PaymentIntent entry in `context.paymentIntents` by `paymentIntentId`. */
export function upsertPaymentEntry(
  context: Record<string, unknown>,
  entry: SessionPaymentEntry,
): SessionPaymentEntry[] {
  const existing = readPaymentEntries(context);
  const index = existing.findIndex((item) => item.paymentIntentId === entry.paymentIntentId);
  const next =
    index >= 0
      ? [
          ...existing.slice(0, index),
          {
            ...entry,
            createdAt: existing[index]?.createdAt ?? entry.createdAt,
          },
          ...existing.slice(index + 1),
        ]
      : [...existing, entry];
  context.paymentIntents = next;
  return next;
}

/** Recomputes top-level aggregate payment fields on `context` from `context.paymentIntents`. */
export function syncAggregatePaymentFields(context: Record<string, unknown>): void {
  const entries = readPaymentEntries(context);
  if (entries.length === 0) {
    return;
  }

  const primary =
    entries.find((entry) => entry.kind === 'hold' || entry.kind === 'direct') ?? entries[0];
  if (!asString(context.paymentIntentId) && primary) {
    context.paymentIntentId = primary.paymentIntentId;
  }

  const totalAuthorized = entries.reduce(
    (sum, entry) => sum + (entry.status === 'failed' ? 0 : entry.authorizedAmountMinor),
    0,
  );
  const totalCaptured = entries.reduce((sum, entry) => sum + entry.capturedAmountMinor, 0);
  const totalRefunded = entries.reduce((sum, entry) => sum + entry.refundedAmountMinor, 0);

  if (totalAuthorized > 0 || context.authorizedAmountMinor !== undefined) {
    context.authorizedAmountMinor = totalAuthorized;
  }

  const hasCaptureState = entries.some(
    (entry) => entry.status === 'captured' || entry.status === 'refunded',
  );
  if (totalCaptured > 0 || hasCaptureState || context.capturedAmountMinor !== undefined) {
    context.capturedAmountMinor = totalCaptured;
  }

  const hasRefundState = entries.some((entry) => entry.status === 'refunded');
  if (totalRefunded > 0 || hasRefundState || context.refundedAmountMinor !== undefined) {
    context.refundedAmountMinor = totalRefunded;
  }

  if (totalCaptured > 0) {
    context.paymentStatus = totalRefunded >= totalCaptured ? 'refunded' : 'captured';
  } else if (hasCaptureState) {
    context.paymentStatus = entries.every(
      (entry) => entry.status === 'refunded' || entry.status === 'failed',
    )
      ? 'refunded'
      : 'captured';
  } else if (entries.some((entry) => entry.status === 'authorized')) {
    context.paymentStatus = 'authorized';
  } else if (entries.some((entry) => entry.status === 'requires_action')) {
    context.paymentStatus = 'requires_action';
  } else if (entries.some((entry) => entry.status === 'processing')) {
    context.paymentStatus = 'processing';
  } else if (entries.every((entry) => entry.status === 'released')) {
    context.paymentStatus = 'released';
  } else {
    context.paymentStatus = entries[entries.length - 1]?.status ?? context.paymentStatus;
  }
}

/** Merges the metered usage in a payload into `target` and returns the payload keys it used. */
function applyPayloadMetrics(
  target: Record<string, unknown>,
  payload: Record<string, unknown>,
): string[] {
  const applied: string[] = [];
  if (typeof payload.actualDistanceMiles === 'number') {
    target.distanceMiles = payload.actualDistanceMiles;
    applied.push('actualDistanceMiles');
  }
  if (typeof payload.actualDurationMinutes === 'number') {
    target.durationMinutes = payload.actualDurationMinutes;
    applied.push('actualDurationMinutes');
  }
  if (isPlainRecord(payload.actualMetrics)) {
    Object.assign(target, payload.actualMetrics);
    applied.push('actualMetrics');
  }
  return applied;
}

function requireAmount(...candidates: unknown[]): number {
  for (const candidate of candidates) {
    const amount = asNonNegativeInt(candidate);
    if (amount !== undefined) {
      return amount;
    }
  }
  throw new KinetikError(
    'MISSING_PAYMENT_AMOUNT',
    'No trusted payment amount is available; create the session from a quote',
  );
}

/** The payment exists, but the customer has to authenticate before the transition can continue. */
export class CustomerActionRequiredError extends KinetikError {
  constructor(
    sessionId: string,
    public readonly paymentIntentId: string,
    public readonly pendingEvent?: KinetikStreamEvent,
    public readonly awaitingOptions?: {
      expiresAt?: string;
      fallbackToShortfall?: boolean;
    },
  ) {
    super(
      'PAYMENT_ACTION_REQUIRED',
      'The customer must authenticate this payment; load the session to get pendingPayment',
      { sessionId, paymentIntentId },
    );
  }
}

export type CancelWaitingPaymentResult =
  | { outcome: 'canceled'; intent: PaymentIntentRecord }
  | { outcome: 'captured'; intent: PaymentIntentRecord };

/**
 * Attempts to cancel a waiting `requires_action` PaymentIntent safely.
 * Always inspects the returned status and falls back to `getPaymentIntent` on error so a late
 * customer authentication that captured right before cancellation is never treated as canceled.
 */
export async function cancelWaitingPayment(params: {
  payments: PaymentAdapter;
  tenantId: string;
  sessionId: string;
  paymentIntentId: string;
  idempotencyKey?: string;
  reason?: string;
}): Promise<CancelWaitingPaymentResult> {
  const { payments, tenantId, sessionId, paymentIntentId, idempotencyKey, reason } = params;
  let released: PaymentIntentRecord | undefined;
  let releaseError: unknown;
  try {
    released = await payments.releaseHold({
      tenantId,
      sessionId,
      paymentIntentId,
      ...(idempotencyKey ? { idempotencyKey } : {}),
      ...(reason ? { reason } : {}),
    });
  } catch (error) {
    releaseError = error;
  }

  if (released) {
    if (released.status === 'captured') {
      return { outcome: 'captured', intent: released };
    }
    if (released.status === 'released') {
      return { outcome: 'canceled', intent: released };
    }
  }

  const current = await payments.getPaymentIntent(tenantId, paymentIntentId).catch(() => null);
  if (current?.status === 'captured') {
    return { outcome: 'captured', intent: current };
  }
  if (current?.status === 'released') {
    return { outcome: 'canceled', intent: current };
  }

  const observedStatus = current?.status ?? released?.status ?? 'unknown';
  const err = new KinetikError(
    'PAYMENT_INDETERMINATE',
    `Could not confirm cancellation of waiting payment intent "${paymentIntentId}" (status "${observedStatus}")${
      releaseError
        ? `: ${releaseError instanceof Error ? releaseError.message : String(releaseError)}`
        : ''
    }`,
    { paymentIntentId, ...(observedStatus !== 'unknown' ? { status: observedStatus } : {}) },
  );
  if (releaseError !== undefined) {
    (err as Error & { cause?: unknown }).cause = releaseError;
  }
  throw err;
}

/** An awaited payment failed or was abandoned after customer authentication. */
export class PaymentFailedError extends KinetikError {
  constructor(
    message: string,
    details: Record<string, unknown>,
    public readonly pendingEvent?: KinetikStreamEvent,
  ) {
    super('PAYMENT_FAILED', message, details);
  }
}

function requireStatus(
  operation: string,
  intent: PaymentIntentRecord,
  allowed: readonly PaymentIntentStatus[],
): void {
  if (!allowed.includes(intent.status)) {
    throw new KinetikError(
      intent.status === 'processing' ? 'PAYMENT_INDETERMINATE' : 'PAYMENT_FAILED',
      `Payment ${operation} did not succeed (status "${intent.status}")`,
      { operation, paymentIntentId: intent.id, status: intent.status },
    );
  }
}

/** Creates a payment, or reads back the one the customer was asked to authenticate. */
async function obtainPayment(
  input: ExecuteEffectsInput,
  operation: 'hold' | 'capture',
  required: 'authorized' | 'captured',
  awaitedPaymentIntentId: string | undefined,
  create: () => Promise<PaymentIntentRecord>,
): Promise<PaymentIntentRecord> {
  const { tenantId, session, payments, timestamp } = input;
  const buildStatusEvent = (
    intent: PaymentIntentRecord,
    status: PaymentIntentStatus,
  ): KinetikStreamEvent => ({
    id: input.generateId('evt'),
    type: 'payment.updated',
    tenantId,
    sessionId: session.id,
    timestamp,
    data: { paymentIntentId: intent.id, status, currency: intent.currency },
  });

  if (!awaitedPaymentIntentId) {
    const intent = await create();
    if (intent.status === 'requires_action') {
      throw new CustomerActionRequiredError(
        session.id,
        intent.id,
        buildStatusEvent(intent, intent.status),
      );
    }
    requireStatus(operation, intent, [required]);
    return intent;
  }

  // Repeating the create call would only replay its "requires_action" response.
  const intent = await payments.getPaymentIntent(tenantId, awaitedPaymentIntentId);
  if (intent?.status === required) {
    return intent;
  }
  if (intent?.status === 'requires_action') {
    throw new CustomerActionRequiredError(session.id, intent.id);
  }
  if (intent?.status !== 'failed' && intent?.status !== 'released') {
    throw new KinetikError(
      'PAYMENT_INDETERMINATE',
      `Payment ${operation} has no usable result yet (status "${intent?.status ?? 'unknown'}")`,
      { operation, paymentIntentId: awaitedPaymentIntentId, status: intent?.status },
    );
  }
  if (intent.status === 'failed') {
    try {
      // The provider would accept another attempt on this payment. The customer starts a new one.
      await payments.releaseHold({
        tenantId,
        sessionId: session.id,
        paymentIntentId: intent.id,
        idempotencyKey: input.idempotencyKey ? `${input.idempotencyKey}:abandon` : undefined,
      });
    } catch (error) {
      throw new KinetikError(
        'PAYMENT_INDETERMINATE',
        `Could not cancel the failed payment: ${error instanceof Error ? error.message : error}`,
        { operation, paymentIntentId: intent.id },
      );
    }
  }
  throw new PaymentFailedError(
    'The customer did not complete the payment',
    {
      operation,
      paymentIntentId: intent.id,
    },
    buildStatusEvent(intent, 'failed'),
  );
}

export async function executeEffects(input: ExecuteEffectsInput): Promise<ExecuteEffectsResult> {
  const {
    tenantId,
    effects,
    payload,
    idempotencyKey,
    timestamp,
    storage,
    payments,
    generateId,
    customEffectHandlers,
  } = input;

  const pendingEvents: KinetikStreamEvent[] = [];
  const eventBus: EventBusAdapter = {
    publish: async (event) => {
      pendingEvents.push(event);
    },
    subscribe: input.eventBus.subscribe.bind(input.eventBus),
    subscribeTenant: input.eventBus.subscribeTenant.bind(input.eventBus),
  };

  const firstEffectIndex = input.firstEffectIndex ?? 0;
  const trustedBackOffice = input.actor !== undefined && isBackOfficeRole(input.actor.role);
  const canSupplyMeteredUsage = input.actor !== undefined && input.actor.role !== 'customer';
  const payloadAmount = trustedBackOffice ? payload.amountMinor : undefined;

  let operatorId: string | null | undefined = input.session.operatorId;
  let clearTelemetry = false;
  let context: Record<string, unknown> = { ...input.session.context };
  const buildSessionSnapshot = (updatedAt?: string): CheckoutSession => {
    const {
      operatorId: _ignoredOperatorId,
      latestTelemetry: _ignoredLatestTelemetry,
      ...sessionWithoutOperatorOrTelemetry
    } = input.session;
    return {
      ...sessionWithoutOperatorOrTelemetry,
      ...(typeof operatorId === 'string' ? { operatorId } : {}),
      ...(!clearTelemetry && _ignoredLatestTelemetry !== undefined
        ? { latestTelemetry: _ignoredLatestTelemetry }
        : {}),
      context,
      ...(updatedAt !== undefined ? { updatedAt } : {}),
    };
  };
  const effectsExecuted: ExecutedEffectRecord[] = [];
  const inventory = new SessionInventory(
    storage,
    tenantId,
    input.session.id,
    input.now,
    input.inventoryTtlSeconds,
  );
  const hasReservation = () => context.inventoryReserved === true;

  const resolvePaymentCustomerId = async (
    effectParams: Record<string, unknown> | undefined,
    skipAutoProvision: boolean,
  ): Promise<string | undefined> => {
    let paymentCustomerId = asString(context.paymentCustomerId);
    let storedCustomer: Customer | null = null;
    if (!paymentCustomerId && input.session.customerId) {
      storedCustomer = await storage.getCustomerById(tenantId, input.session.customerId);
      paymentCustomerId = findExistingPaymentCustomer(
        storedCustomer?.paymentCustomers,
      )?.paymentCustomerId;
    }
    if (
      !paymentCustomerId &&
      !skipAutoProvision &&
      payments.ensureCustomer &&
      input.session.customerId &&
      effectParams?.autoProvisionCustomer !== false &&
      storedCustomer?.status !== 'suspended'
    ) {
      const ensured = await ensureStoredPaymentCustomer({
        tenantId,
        customerId: input.session.customerId,
        existingCustomer: storedCustomer,
        createCustomerIfMissing: true,
        nowIso: input.now(),
        storage,
        payments,
      });
      paymentCustomerId = ensured.paymentCustomerId;
    }
    return paymentCustomerId;
  };

  for (let offset = 0; offset < effects.length; offset += 1) {
    const effect = effects[offset];
    const i = firstEffectIndex + offset;
    if (!effect) {
      continue;
    }

    const awaitedPaymentIntentId = offset === 0 ? input.awaitedPaymentIntentId : undefined;
    const effectIdempotencyKey = idempotencyKey
      ? `${idempotencyKey}:${effect.type}:${i}`
      : undefined;

    switch (effect.type) {
      case 'CREATE_PAYMENT_HOLD': {
        const paymentMethodId =
          asString(context.paymentMethodId) ?? asString(payload.paymentMethodId);
        const amountMinor = requireAmount(context.quotedTotalMinor, payloadAmount);
        const currency = (asString(context.currency) ?? 'USD') as CurrencyCode;

        if (!paymentMethodId) {
          throw new KinetikError(
            'MISSING_PAYMENT_METHOD',
            'CREATE_PAYMENT_HOLD requires paymentMethodId in session context or event payload',
          );
        }

        const paymentCustomerId = await resolvePaymentCustomerId(
          effect.params,
          Boolean(awaitedPaymentIntentId),
        );

        let holdBufferPercent = 0;
        if (effect.params?.holdBufferPercent !== undefined) {
          const parsedBuffer = asNonNegativeFiniteNumber(effect.params.holdBufferPercent);
          if (parsedBuffer === undefined || parsedBuffer > 500) {
            throw new KinetikError(
              'INVALID_EFFECT_PARAMS',
              'CREATE_PAYMENT_HOLD holdBufferPercent must be a finite number between 0 and 500',
              { holdBufferPercent: effect.params.holdBufferPercent },
            );
          }
          holdBufferPercent = parsedBuffer;
        }
        const holdAmountMinor =
          holdBufferPercent > 0
            ? Math.ceil((amountMinor * (100 + holdBufferPercent)) / 100)
            : amountMinor;

        const createHold = () =>
          payments.createHold({
            tenantId,
            sessionId: input.session.id,
            amountMinor: holdAmountMinor,
            currency,
            paymentMethodId,
            ...(paymentCustomerId ? { paymentCustomerId } : {}),
            idempotencyKey: effectIdempotencyKey,
            metadata: {
              quoteId: input.session.quoteId,
              effectIndex: i,
              ...(holdBufferPercent > 0
                ? { quotedAmountMinor: amountMinor, holdBufferPercent }
                : {}),
            },
          });
        // A payment that already waits for the customer keeps its lock, and its deadline.
        if (hasReservation() && !awaitedPaymentIntentId) {
          await inventory.lockForPayment(false);
        }
        const intent = await obtainPayment(
          input,
          'hold',
          'authorized',
          awaitedPaymentIntentId,
          createHold,
        );

        context.paymentIntentId = intent.id;
        upsertPaymentEntry(
          context,
          entryFromIntent(intent, 'hold', findPaymentEntry(context, intent.id)),
        );
        syncAggregatePaymentFields(context);
        if (hasReservation()) {
          await inventory.lockForPayment(true);
          context.inventoryReservedUntil = undefined;
        }

        await eventBus.publish({
          id: generateId('evt'),
          type: 'payment.updated',
          tenantId,
          sessionId: input.session.id,
          timestamp,
          data: {
            paymentIntentId: intent.id,
            status: intent.status,
            authorizedAmountMinor: intent.authorizedAmountMinor,
            currency: intent.currency,
          },
        });

        effectsExecuted.push({
          type: effect.type,
          status: 'executed',
          details: {
            paymentIntentId: intent.id,
            authorizedAmountMinor: intent.authorizedAmountMinor,
            ...(holdBufferPercent > 0 ? { quotedAmountMinor: amountMinor, holdBufferPercent } : {}),
          },
        });
        break;
      }

      case 'RECALCULATE_FINAL_QUOTE': {
        if (!input.session.quoteId) {
          effectsExecuted.push({
            type: effect.type,
            status: 'skipped',
            details: { reason: 'Session has no quoteId to recalculate from' },
          });
          break;
        }

        const hasMeteredPayload =
          payload.actualDistanceMiles !== undefined ||
          payload.actualDurationMinutes !== undefined ||
          payload.actualMetrics !== undefined;
        if (hasMeteredPayload) {
          if (!canSupplyMeteredUsage && !input.allowClientPricingContext) {
            throw new KinetikError(
              'UNTRUSTED_PRICING_INPUT',
              'Customers cannot supply the metered usage that determines their final price',
            );
          }
          if (input.actor?.role === 'operator' && effect.params?.allowOperatorMetrics === false) {
            throw new KinetikError(
              'UNTRUSTED_PRICING_INPUT',
              'Operators are not permitted to supply metered usage for this transition',
            );
          }
        }

        const storedQuote = await storage.getQuoteById(tenantId, input.session.quoteId);
        if (!storedQuote) {
          throw new KinetikError(
            'NOT_FOUND',
            `Original quote "${input.session.quoteId}" not found for recalculation`,
          );
        }

        const product = await storage.getProductById(tenantId, storedQuote.productId);
        const { ruleSetId, ruleSetVersion } = storedQuote;
        const ruleSet =
          (await storage.getRuleSetVersion(tenantId, ruleSetId, ruleSetVersion)) ??
          // Quotes from before versions were kept can only use the current rules.
          (await storage.getRuleSetById(tenantId, ruleSetId));
        if (!product || !ruleSet) {
          throw new KinetikError(
            'NOT_FOUND',
            'Product or ruleset for original quote is no longer available',
          );
        }

        const mergedMetrics: Record<string, unknown> = isPlainRecord(context.finalMetrics)
          ? { ...context.finalMetrics }
          : { ...(storedQuote.cartContext.metrics ?? {}) };
        const operatorMetricsKeys = applyPayloadMetrics(mergedMetrics, payload);
        if (input.resolveFinalMetrics) {
          const updatedSession = buildSessionSnapshot();
          const resolvedMetrics = await input.resolveFinalMetrics({
            tenantId,
            session: updatedSession,
            quote: storedQuote,
            product,
            effect,
            payload,
            actor: input.actor,
            currentMetrics: { ...mergedMetrics },
            timestamp,
          });
          if (isPlainRecord(resolvedMetrics)) {
            Object.assign(mergedMetrics, resolvedMetrics);
          }
          if (trustedBackOffice && hasMeteredPayload) {
            applyPayloadMetrics(mergedMetrics, payload);
          }
        }

        const recalculated = evaluatePricing(
          product,
          {
            ...storedQuote.cartContext,
            metrics: mergedMetrics,
          },
          {
            ...storedQuote.environmentContext,
            timestamp,
          },
          ruleSet,
          { skipEligibility: effect.params?.enforceEligibility !== true },
        );

        if (!recalculated.eligible) {
          throw new KinetikError(
            'FINAL_QUOTE_INELIGIBLE',
            'Final metered quote failed eligibility checks',
            { rejections: recalculated.rejections },
          );
        }

        const tipMinor =
          asNonNegativeInt(payload.tipMinor) ?? asNonNegativeInt(context.tipMinor) ?? 0;
        const finalChargeMinor = recalculated.totalMinor + tipMinor;
        if (recalculated.totalMinor < 0) {
          throw new KinetikError(
            'INVALID_QUOTE_TOTAL',
            `Final quote total cannot be negative (${recalculated.totalMinor})`,
          );
        }
        if (!Number.isSafeInteger(finalChargeMinor)) {
          throw new KinetikError(
            'INVALID_QUOTE_TOTAL',
            `Final charge amount overflows safe integer range (${finalChargeMinor})`,
          );
        }

        context.finalQuote = recalculated;
        context.finalMetrics = mergedMetrics;
        context.finalRecalculatedAt = timestamp;
        context.finalSubtotalMinor = recalculated.subtotalMinor;
        context.finalTotalMinor = recalculated.totalMinor;
        context.tipMinor = tipMinor;
        context.finalChargeMinor = finalChargeMinor;

        effectsExecuted.push({
          type: effect.type,
          status: 'executed',
          details: {
            finalSubtotalMinor: recalculated.subtotalMinor,
            finalTotalMinor: recalculated.totalMinor,
            tipMinor,
            finalChargeMinor,
            // Only OPERATOR_METRICS_PAYLOAD_KEYS are read; false means the payload changed nothing.
            operatorMetricsApplied: operatorMetricsKeys.length > 0,
            operatorMetricsKeys,
          },
        });
        break;
      }

      case 'CAPTURE_PAYMENT': {
        const paymentIntentId = asString(context.paymentIntentId);
        const paymentMethodId =
          asString(context.paymentMethodId) ?? asString(payload.paymentMethodId);
        const amountMinor = requireAmount(
          context.finalChargeMinor,
          context.quotedTotalMinor,
          payloadAmount,
        );
        const currency = (asString(context.currency) ?? 'USD') as CurrencyCode;

        const paymentCustomerId = await resolvePaymentCustomerId(
          effect.params,
          Boolean(awaitedPaymentIntentId),
        );

        const capture = () =>
          payments.capture({
            tenantId,
            sessionId: input.session.id,
            paymentIntentId,
            paymentMethodId,
            ...(paymentCustomerId ? { paymentCustomerId } : {}),
            amountMinor,
            currency,
            idempotencyKey: effectIdempotencyKey,
            metadata: {
              quoteId: input.session.quoteId,
              effectIndex: i,
            },
          });
        // A payment that already waits for the customer keeps its lock, and its deadline.
        if (hasReservation() && !awaitedPaymentIntentId) {
          await inventory.lockForPayment(context.paymentStatus === 'authorized');
        }
        const intent = await obtainPayment(
          input,
          'capture',
          'captured',
          awaitedPaymentIntentId,
          capture,
        );

        context.paymentIntentId = intent.id;
        const existingCaptureEntry = findPaymentEntry(context, intent.id);
        const captureKind: SessionPaymentKind =
          existingCaptureEntry?.kind ?? (paymentIntentId ? 'hold' : 'direct');
        upsertPaymentEntry(context, entryFromIntent(intent, captureKind, existingCaptureEntry));
        const shortfallMinor = intent.shortfallMinor ?? 0;
        if (shortfallMinor > 0) {
          context.paymentShortfallMinor = shortfallMinor;
        } else {
          context.paymentShortfallMinor = undefined;
        }
        syncAggregatePaymentFields(context);
        if (hasReservation()) {
          await inventory.commit();
          context.inventoryReservedUntil = undefined;
        }

        await eventBus.publish({
          id: generateId('evt'),
          type: 'payment.updated',
          tenantId,
          sessionId: input.session.id,
          timestamp,
          data: {
            paymentIntentId: intent.id,
            status: intent.status,
            capturedAmountMinor: intent.capturedAmountMinor,
            currency: intent.currency,
            ...(shortfallMinor > 0 ? { shortfallMinor, requestedAmountMinor: amountMinor } : {}),
          },
        });

        effectsExecuted.push({
          type: effect.type,
          status: 'executed',
          details: {
            paymentIntentId: intent.id,
            capturedAmountMinor: intent.capturedAmountMinor,
            ...(shortfallMinor > 0 ? { shortfallMinor, requestedAmountMinor: amountMinor } : {}),
          },
        });
        break;
      }

      case 'COLLECT_PAYMENT_SHORTFALL': {
        const shortfallMinor = asNonNegativeInt(context.paymentShortfallMinor) ?? 0;
        if (shortfallMinor <= 0) {
          effectsExecuted.push({
            type: effect.type,
            status: 'skipped',
            details: { reason: 'No payment shortfall to collect' },
          });
          break;
        }

        const onFailureRaw = effect.params?.onFailure;
        if (
          onFailureRaw !== undefined &&
          onFailureRaw !== 'fail' &&
          onFailureRaw !== 'record_shortfall'
        ) {
          throw new KinetikError(
            'INVALID_EFFECT_PARAMS',
            'COLLECT_PAYMENT_SHORTFALL onFailure must be "fail" or "record_shortfall"',
            { onFailure: onFailureRaw },
          );
        }
        const onFailure: 'fail' | 'record_shortfall' =
          onFailureRaw === 'record_shortfall' ? 'record_shortfall' : 'fail';

        const onRequiresActionRaw = effect.params?.onRequiresAction;
        if (
          onRequiresActionRaw !== undefined &&
          onRequiresActionRaw !== 'wait' &&
          onRequiresActionRaw !== 'record_shortfall'
        ) {
          throw new KinetikError(
            'INVALID_EFFECT_PARAMS',
            'COLLECT_PAYMENT_SHORTFALL onRequiresAction must be "wait" or "record_shortfall"',
            { onRequiresAction: onRequiresActionRaw },
          );
        }
        const onRequiresAction: 'wait' | 'record_shortfall' =
          onRequiresActionRaw === 'record_shortfall' ? 'record_shortfall' : 'wait';

        const requiresActionTimeoutRaw = effect.params?.requiresActionTimeoutSeconds;
        if (
          requiresActionTimeoutRaw !== undefined &&
          (typeof requiresActionTimeoutRaw !== 'number' ||
            !Number.isFinite(requiresActionTimeoutRaw) ||
            requiresActionTimeoutRaw <= 0)
        ) {
          throw new KinetikError(
            'INVALID_EFFECT_PARAMS',
            'COLLECT_PAYMENT_SHORTFALL requiresActionTimeoutSeconds must be a positive finite number',
            { requiresActionTimeoutSeconds: requiresActionTimeoutRaw },
          );
        }
        const fallbackToShortfall = onRequiresAction === 'wait' && onFailure === 'record_shortfall';
        const timeoutSeconds =
          requiresActionTimeoutRaw !== undefined
            ? requiresActionTimeoutRaw
            : fallbackToShortfall
              ? 900
              : undefined;

        const paymentMethodId =
          asString(context.paymentMethodId) ??
          asString(payload.paymentMethodId) ??
          readPaymentEntries(context).find((entry) => entry.paymentMethodId)?.paymentMethodId;
        if (!paymentMethodId && !awaitedPaymentIntentId) {
          throw new KinetikError(
            'MISSING_PAYMENT_METHOD',
            'COLLECT_PAYMENT_SHORTFALL requires paymentMethodId in session context or event payload',
          );
        }

        const currency = (asString(context.currency) ?? 'USD') as CurrencyCode;
        const paymentCustomerId = await resolvePaymentCustomerId(
          effect.params,
          Boolean(awaitedPaymentIntentId),
        );

        const primaryPaymentIntentId = asString(context.paymentIntentId);
        const collectShortfall = () =>
          payments.capture({
            tenantId,
            sessionId: input.session.id,
            paymentMethodId,
            ...(paymentCustomerId ? { paymentCustomerId } : {}),
            amountMinor: shortfallMinor,
            currency,
            idempotencyKey: effectIdempotencyKey,
            metadata: {
              quoteId: input.session.quoteId,
              effectIndex: i,
              paymentKind: 'shortfall',
              ...(primaryPaymentIntentId ? { primaryPaymentIntentId } : {}),
            },
          });

        let intent: PaymentIntentRecord;
        try {
          intent = await obtainPayment(
            input,
            'capture',
            'captured',
            awaitedPaymentIntentId,
            collectShortfall,
          );
        } catch (error) {
          if (error instanceof CustomerActionRequiredError) {
            const nowMs = Date.parse(input.now());
            const awaitingExpiresAt =
              input.awaitedPayment?.paymentIntentId === error.paymentIntentId &&
              input.awaitedPayment.expiresAt
                ? input.awaitedPayment.expiresAt
                : timeoutSeconds !== undefined
                  ? new Date(nowMs + timeoutSeconds * 1000).toISOString()
                  : undefined;
            const shouldCancelNow =
              onRequiresAction === 'record_shortfall' ||
              (fallbackToShortfall &&
                awaitingExpiresAt !== undefined &&
                Date.parse(awaitingExpiresAt) <= nowMs);

            if (shouldCancelNow) {
              const cancelResult = await cancelWaitingPayment({
                payments,
                tenantId,
                sessionId: input.session.id,
                paymentIntentId: error.paymentIntentId,
                ...(effectIdempotencyKey
                  ? { idempotencyKey: `${effectIdempotencyKey}:cancel_requires_action` }
                  : {}),
                reason: 'requires_action_fallback',
              });
              if (cancelResult.outcome === 'captured') {
                intent = cancelResult.intent;
              } else {
                pendingEvents.push({
                  id: generateId('evt'),
                  type: 'payment.updated',
                  tenantId,
                  sessionId: input.session.id,
                  timestamp,
                  data: {
                    paymentIntentId: cancelResult.intent.id,
                    kind: 'shortfall',
                    status: cancelResult.intent.status,
                    currency: cancelResult.intent.currency,
                    reason: 'requires_action_fallback',
                  },
                });
                effectsExecuted.push({
                  type: effect.type,
                  status: 'skipped',
                  details: {
                    reason:
                      onRequiresAction === 'record_shortfall'
                        ? 'Shortfall payment required customer authentication and was recorded as shortfall'
                        : 'Shortfall payment authentication timed out and was recorded as shortfall',
                    paymentIntentId: cancelResult.intent.id,
                    shortfallMinor,
                    ...(onRequiresAction === 'record_shortfall'
                      ? { onRequiresAction: 'record_shortfall' }
                      : { onFailure: 'record_shortfall', timedOut: true }),
                    status: cancelResult.intent.status,
                  },
                });
                break;
              }
            } else {
              throw new CustomerActionRequiredError(
                input.session.id,
                error.paymentIntentId,
                error.pendingEvent,
                {
                  ...(awaitingExpiresAt ? { expiresAt: awaitingExpiresAt } : {}),
                  ...(fallbackToShortfall ? { fallbackToShortfall: true } : {}),
                },
              );
            }
          } else if (
            onFailure === 'record_shortfall' &&
            error instanceof KinetikError &&
            error.code === 'PAYMENT_FAILED'
          ) {
            if (error instanceof PaymentFailedError && error.pendingEvent) {
              pendingEvents.push(error.pendingEvent);
            }
            effectsExecuted.push({
              type: effect.type,
              status: 'skipped',
              details: {
                reason: error.message,
                shortfallMinor,
                onFailure: 'record_shortfall',
                errorCode: error.code,
              },
            });
            break;
          } else {
            throw error;
          }
        }

        upsertPaymentEntry(
          context,
          entryFromIntent(intent, 'shortfall', findPaymentEntry(context, intent.id)),
        );
        const remainingShortfall = Math.max(0, shortfallMinor - intent.capturedAmountMinor);
        context.paymentShortfallMinor = remainingShortfall;
        syncAggregatePaymentFields(context);

        await eventBus.publish({
          id: generateId('evt'),
          type: 'payment.updated',
          tenantId,
          sessionId: input.session.id,
          timestamp,
          data: {
            paymentIntentId: intent.id,
            kind: 'shortfall',
            status: intent.status,
            capturedAmountMinor: intent.capturedAmountMinor,
            currency: intent.currency,
            remainingShortfallMinor: remainingShortfall,
          },
        });

        effectsExecuted.push({
          type: effect.type,
          status: 'executed',
          details: {
            paymentIntentId: intent.id,
            capturedAmountMinor: intent.capturedAmountMinor,
            remainingShortfallMinor: remainingShortfall,
          },
        });
        break;
      }

      case 'RELEASE_PAYMENT_HOLD': {
        const paymentIntentId = asString(context.paymentIntentId);
        if (!paymentIntentId) {
          effectsExecuted.push({
            type: effect.type,
            status: 'skipped',
            details: { reason: 'No paymentIntentId on session context' },
          });
          break;
        }

        const intent = await payments.releaseHold({
          tenantId,
          sessionId: input.session.id,
          paymentIntentId,
          idempotencyKey: effectIdempotencyKey,
          reason: asString(payload.reason) ?? asString(effect.params?.reason),
        });
        requireStatus('release', intent, ['released']);

        const existingHoldEntry = findPaymentEntry(context, intent.id);
        upsertPaymentEntry(
          context,
          entryFromIntent(intent, existingHoldEntry?.kind ?? 'hold', existingHoldEntry),
        );
        syncAggregatePaymentFields(context);
        if (hasReservation()) {
          // In case the workflow has no RELEASE_INVENTORY, the stock lapses instead of staying locked.
          await inventory.unlock();
        }

        await eventBus.publish({
          id: generateId('evt'),
          type: 'payment.updated',
          tenantId,
          sessionId: input.session.id,
          timestamp,
          data: {
            paymentIntentId: intent.id,
            status: intent.status,
            currency: intent.currency,
          },
        });

        effectsExecuted.push({
          type: effect.type,
          status: 'executed',
          details: { paymentIntentId: intent.id, status: intent.status },
        });
        break;
      }

      case 'APPLY_CANCELLATION_POLICY': {
        const modeRaw = effect.params?.mode;
        if (modeRaw !== undefined && modeRaw !== 'cancel' && modeRaw !== 'no_show') {
          throw new KinetikError(
            'INVALID_EFFECT_PARAMS',
            'APPLY_CANCELLATION_POLICY mode must be "cancel" or "no_show"',
            { mode: modeRaw },
          );
        }
        const mode: 'cancel' | 'no_show' = modeRaw === 'no_show' ? 'no_show' : 'cancel';

        const chargeActors: WorkflowActorRole[] =
          effect.params?.chargeActors !== undefined
            ? parseActorRoles(effect.params.chargeActors, 'chargeActors')
            : mode === 'no_show'
              ? ['customer', 'operator', 'system', 'admin']
              : ['customer'];

        const referenceStateRaw = effect.params?.referenceState;
        if (
          referenceStateRaw !== undefined &&
          (typeof referenceStateRaw !== 'string' || referenceStateRaw.length === 0)
        ) {
          throw new KinetikError(
            'INVALID_EFFECT_PARAMS',
            'APPLY_CANCELLATION_POLICY referenceState must be a non-empty string',
            { referenceState: referenceStateRaw },
          );
        }
        const referenceState = referenceStateRaw;

        const paramFreeWindowSeconds = parseOptionalNonNegativeIntParam(
          effect.params?.freeWindowSeconds,
          'freeWindowSeconds',
        );
        const paramFeeMinor = parseOptionalNonNegativeIntParam(effect.params?.feeMinor, 'feeMinor');
        const paramNoShowFeeMinor = parseOptionalNonNegativeIntParam(
          effect.params?.noShowFeeMinor,
          'noShowFeeMinor',
        );
        const paramNoShowWaitSeconds = parseOptionalNonNegativeIntParam(
          effect.params?.noShowWaitSeconds,
          'noShowWaitSeconds',
        );

        const onEarlyNoShowRaw = effect.params?.onEarlyNoShow;
        if (
          onEarlyNoShowRaw !== undefined &&
          onEarlyNoShowRaw !== 'release' &&
          onEarlyNoShowRaw !== 'reject'
        ) {
          throw new KinetikError(
            'INVALID_EFFECT_PARAMS',
            'APPLY_CANCELLATION_POLICY onEarlyNoShow must be "release" or "reject"',
            { onEarlyNoShow: onEarlyNoShowRaw },
          );
        }
        const onEarlyNoShow: 'release' | 'reject' = onEarlyNoShowRaw ?? 'release';

        const waitTimeSourceRaw = effect.params?.waitTimeSource;
        if (
          waitTimeSourceRaw !== undefined &&
          waitTimeSourceRaw !== 'server' &&
          waitTimeSourceRaw !== 'client_bounded'
        ) {
          throw new KinetikError(
            'INVALID_EFFECT_PARAMS',
            'APPLY_CANCELLATION_POLICY waitTimeSource must be "server" or "client_bounded"',
            { waitTimeSource: waitTimeSourceRaw },
          );
        }
        const waitTimeSource: 'server' | 'client_bounded' = waitTimeSourceRaw ?? 'server';

        const paramMaxClockDriftSeconds = parseOptionalNonNegativeIntParam(
          effect.params?.maxClockDriftSeconds,
          'maxClockDriftSeconds',
        );
        if (paramMaxClockDriftSeconds !== undefined && paramMaxClockDriftSeconds > 300) {
          throw new KinetikError(
            'INVALID_EFFECT_PARAMS',
            'APPLY_CANCELLATION_POLICY maxClockDriftSeconds must be between 0 and 300',
            { maxClockDriftSeconds: paramMaxClockDriftSeconds },
          );
        }
        const maxClockDriftSeconds = paramMaxClockDriftSeconds ?? 60;

        const product = await storage.getProductById(tenantId, input.session.productId);
        const productPolicy =
          product &&
          (product.archetype === 'on_demand_service' || product.archetype === 'time_slot_resource')
            ? product.fulfillmentConfig.cancellationPolicy
            : undefined;

        const freeWindowSeconds = paramFreeWindowSeconds ?? productPolicy?.freeWindowSeconds ?? 0;
        const feeMinor = paramFeeMinor ?? productPolicy?.feeMinor ?? 0;
        const noShowFeeMinor = paramNoShowFeeMinor ?? productPolicy?.noShowFeeMinor;
        const noShowWaitSeconds = paramNoShowWaitSeconds ?? productPolicy?.noShowWaitSeconds;

        const lastHistoryEntry = input.session.history[input.session.history.length - 1];
        const currentEntryAppended =
          lastHistoryEntry !== undefined &&
          lastHistoryEntry.toState === input.session.currentState &&
          lastHistoryEntry.timestamp === timestamp;
        const priorHistory = currentEntryAppended
          ? input.session.history.slice(0, -1)
          : input.session.history;

        let anchorEntry: (typeof priorHistory)[number] | undefined;
        let anchorIndex = -1;
        let anchorTimestamp: string;
        if (referenceState) {
          for (let idx = priorHistory.length - 1; idx >= 0; idx -= 1) {
            if (priorHistory[idx]?.toState === referenceState) {
              anchorEntry = priorHistory[idx];
              anchorIndex = idx;
              break;
            }
          }
          anchorTimestamp =
            anchorEntry?.timestamp ??
            (input.session.history[0]?.fromState === referenceState
              ? input.session.createdAt
              : timestamp);
        } else if (mode === 'no_show') {
          const originState = currentEntryAppended ? lastHistoryEntry.fromState : undefined;
          if (originState) {
            for (let idx = priorHistory.length - 1; idx >= 0; idx -= 1) {
              if (priorHistory[idx]?.toState === originState) {
                anchorEntry = priorHistory[idx];
                anchorIndex = idx;
                break;
              }
            }
          } else if (priorHistory.length > 0) {
            anchorIndex = priorHistory.length - 1;
            anchorEntry = priorHistory[anchorIndex];
          }
          anchorTimestamp =
            anchorEntry?.timestamp ??
            (currentEntryAppended ? input.session.createdAt : input.session.stateEnteredAt) ??
            input.session.createdAt;
        } else {
          for (let idx = priorHistory.length - 1; idx >= 0; idx -= 1) {
            if (
              priorHistory[idx]?.effectsEmitted.some(
                (emitted) => emitted.type === 'CREATE_PAYMENT_HOLD',
              )
            ) {
              anchorEntry = priorHistory[idx];
              anchorIndex = idx;
              break;
            }
          }
          if (!anchorEntry) {
            const legacyIdx = priorHistory.findIndex((entry) => entry.toState === 'PreAuthHold');
            if (legacyIdx >= 0) {
              anchorIndex = legacyIdx;
              anchorEntry = priorHistory[legacyIdx];
            }
          }
          anchorTimestamp = anchorEntry?.timestamp ?? input.session.createdAt;
        }

        // Measure elapsed time against authoritative server receipt timestamp by default.
        // Only opt into bounded client timestamps for no-show waits when explicitly enabled.
        const serverNowMs = Date.parse(timestamp);
        const anchorServerMs = Date.parse(anchorTimestamp);
        const serverElapsedSeconds =
          Number.isFinite(serverNowMs) && Number.isFinite(anchorServerMs)
            ? Math.max(0, (serverNowMs - anchorServerMs) / 1000)
            : 0;

        let elapsedSeconds = serverElapsedSeconds;
        let elapsedSource: 'server' | 'client_bounded' = 'server';

        if (
          mode === 'no_show' &&
          waitTimeSource === 'client_bounded' &&
          noShowWaitSeconds !== undefined &&
          serverElapsedSeconds < noShowWaitSeconds
        ) {
          const currentEntry = currentEntryAppended ? lastHistoryEntry : undefined;
          const anchorClientTs = anchorEntry?.clientTimestamp;
          const currentClientTs = currentEntry?.clientTimestamp;
          const preAnchorServerTimestamp =
            anchorIndex > 0
              ? (priorHistory[anchorIndex - 1]?.timestamp ?? input.session.createdAt)
              : input.session.createdAt;
          const preAnchorServerMs = Date.parse(preAnchorServerTimestamp);
          const clientAnchorMs =
            anchorClientTs !== undefined ? Date.parse(anchorClientTs) : Number.NaN;
          const clientNowMs =
            currentClientTs !== undefined ? Date.parse(currentClientTs) : Number.NaN;
          const maxDriftMs = maxClockDriftSeconds * 1000;

          if (
            anchorEntry !== undefined &&
            anchorClientTs !== undefined &&
            anchorEntry.clientTimestampSkewed !== true &&
            currentEntry !== undefined &&
            currentClientTs !== undefined &&
            currentEntry.clientTimestampSkewed !== true &&
            Number.isFinite(serverNowMs) &&
            Number.isFinite(anchorServerMs) &&
            Number.isFinite(preAnchorServerMs) &&
            Number.isFinite(clientAnchorMs) &&
            Number.isFinite(clientNowMs) &&
            (serverNowMs - preAnchorServerMs) / 1000 >= noShowWaitSeconds &&
            clientAnchorMs >= preAnchorServerMs - maxDriftMs &&
            clientNowMs <= serverNowMs + maxDriftMs &&
            clientAnchorMs <= anchorServerMs + maxDriftMs
          ) {
            const clientElapsedSeconds = Math.max(0, (clientNowMs - clientAnchorMs) / 1000);
            if (clientElapsedSeconds > elapsedSeconds) {
              elapsedSeconds = clientElapsedSeconds;
              elapsedSource = 'client_bounded';
            }
          }
        }

        const withinGraceWindow =
          mode === 'no_show'
            ? noShowWaitSeconds !== undefined && elapsedSeconds < noShowWaitSeconds
            : elapsedSeconds <= freeWindowSeconds;

        if (
          mode === 'no_show' &&
          withinGraceWindow &&
          onEarlyNoShow === 'reject' &&
          noShowWaitSeconds !== undefined
        ) {
          const remainingSeconds = Math.ceil(noShowWaitSeconds - elapsedSeconds);
          throw new KinetikError(
            'NO_SHOW_WAIT_NOT_ELAPSED',
            `No-show wait window has not elapsed (${remainingSeconds}s remaining)`,
            {
              elapsedSeconds,
              elapsedSource,
              noShowWaitSeconds,
              remainingSeconds,
            },
          );
        }

        const paymentIntentId = asString(context.paymentIntentId);
        if (!paymentIntentId) {
          context.cancellationFeeMinor = 0;
          context.cancellationFeeBasis = 'server';
          effectsExecuted.push({
            type: effect.type,
            status: 'skipped',
            details: {
              reason: 'No paymentIntentId on session context',
              mode,
              cancellationFeeMinor: 0,
              cancellationFeeBasis: 'server',
              elapsedSeconds,
              elapsedSource,
            },
          });
          break;
        }

        const actorRole: WorkflowActorRole =
          input.actor?.role ?? lastHistoryEntry?.actor.role ?? 'customer';
        const actorIsChargeable = chargeActors.includes(actorRole);

        const applicableFeeMinor = mode === 'no_show' ? (noShowFeeMinor ?? feeMinor) : feeMinor;

        const existingEntry = findPaymentEntry(context, paymentIntentId);
        const authorizedAmountMinor =
          existingEntry?.authorizedAmountMinor ?? asNonNegativeInt(context.authorizedAmountMinor);
        const cappedFeeMinor =
          authorizedAmountMinor !== undefined
            ? Math.min(applicableFeeMinor, authorizedAmountMinor)
            : applicableFeeMinor;
        const cappedAtAuthorized =
          authorizedAmountMinor !== undefined && applicableFeeMinor > authorizedAmountMinor;
        const shouldCharge = actorIsChargeable && !withinGraceWindow && cappedFeeMinor > 0;

        const explicitReason = asString(payload.reason) ?? asString(effect.params?.reason);

        if (shouldCharge) {
          const currency = (asString(context.currency) ??
            product?.baseCurrency ??
            'USD') as CurrencyCode;
          const captureReason =
            explicitReason ?? (mode === 'no_show' ? 'no_show_fee' : 'cancellation_fee');
          const intent = await payments.capture({
            tenantId,
            sessionId: input.session.id,
            paymentIntentId,
            amountMinor: cappedFeeMinor,
            currency,
            idempotencyKey: effectIdempotencyKey ? `${effectIdempotencyKey}:capture` : undefined,
            metadata: {
              quoteId: input.session.quoteId,
              effectIndex: i,
              cancellationMode: mode,
              reason: captureReason,
            },
          });
          requireStatus('capture', intent, ['captured']);

          context.paymentIntentId = intent.id;
          upsertPaymentEntry(
            context,
            entryFromIntent(intent, existingEntry?.kind ?? 'hold', existingEntry),
          );
          context.cancellationFeeMinor = intent.capturedAmountMinor;
          // A fee that rests on the phone's clock is a claim, not proof: mark it for review.
          context.cancellationFeeBasis = elapsedSource;
          syncAggregatePaymentFields(context);
          if (hasReservation()) {
            await inventory.unlock();
          }

          await eventBus.publish({
            id: generateId('evt'),
            type: 'payment.updated',
            tenantId,
            sessionId: input.session.id,
            timestamp,
            data: {
              paymentIntentId: intent.id,
              status: intent.status,
              capturedAmountMinor: intent.capturedAmountMinor,
              cancellationFeeMinor: intent.capturedAmountMinor,
              cancellationFeeBasis: elapsedSource,
              currency: intent.currency,
              reason: captureReason,
              mode,
            },
          });

          effectsExecuted.push({
            type: effect.type,
            status: 'executed',
            details: {
              action: 'charged_fee',
              mode,
              paymentIntentId: intent.id,
              status: intent.status,
              capturedAmountMinor: intent.capturedAmountMinor,
              cancellationFeeMinor: intent.capturedAmountMinor,
              cancellationFeeBasis: elapsedSource,
              requestedFeeMinor: applicableFeeMinor,
              elapsedSeconds,
              elapsedSource,
              anchorTimestamp,
              ...(cappedAtAuthorized ? { cappedAtAuthorized: true, authorizedAmountMinor } : {}),
            },
          });
          break;
        }

        const releaseReason =
          explicitReason ??
          (!actorIsChargeable
            ? 'cancelled_by_non_chargeable_actor'
            : mode === 'no_show'
              ? 'no_show_within_wait_window'
              : applicableFeeMinor === 0
                ? 'cancelled_without_fee'
                : 'cancelled_within_free_window');
        const intent = await payments.releaseHold({
          tenantId,
          sessionId: input.session.id,
          paymentIntentId,
          idempotencyKey: effectIdempotencyKey ? `${effectIdempotencyKey}:release` : undefined,
          reason: releaseReason,
        });
        requireStatus('release', intent, ['released']);

        upsertPaymentEntry(
          context,
          entryFromIntent(intent, existingEntry?.kind ?? 'hold', existingEntry),
        );
        context.cancellationFeeMinor = 0;
        context.cancellationFeeBasis = 'server';
        syncAggregatePaymentFields(context);
        if (hasReservation()) {
          await inventory.unlock();
        }

        await eventBus.publish({
          id: generateId('evt'),
          type: 'payment.updated',
          tenantId,
          sessionId: input.session.id,
          timestamp,
          data: {
            paymentIntentId: intent.id,
            status: intent.status,
            cancellationFeeMinor: 0,
            currency: intent.currency,
            reason: releaseReason,
            mode,
          },
        });

        effectsExecuted.push({
          type: effect.type,
          status: 'executed',
          details: {
            action: 'released',
            mode,
            paymentIntentId: intent.id,
            status: intent.status,
            cancellationFeeMinor: 0,
            cancellationFeeBasis: 'server',
            elapsedSeconds,
            elapsedSource,
            anchorTimestamp,
            reason: releaseReason,
          },
        });
        break;
      }

      case 'REFUND_PAYMENT': {
        const payloadRefundAmount = trustedBackOffice ? payload.refundAmountMinor : undefined;
        if (trustedBackOffice && payloadRefundAmount === undefined) {
          // Any number in the payload may be meant as an amount. Without "refundAmountMinor" it
          // would be ignored and the whole charge refunded, so refuse instead of guessing.
          const matchedKey =
            AMBIGUOUS_REFUND_PAYLOAD_KEYS.find(
              (key) => Object.hasOwn(payload, key) && payload[key] !== undefined,
            ) ?? Object.keys(payload).find((key) => typeof payload[key] === 'number');
          if (matchedKey) {
            throw new KinetikWorkflowError(
              'INVALID_TRANSITION_PAYLOAD',
              `REFUND_PAYMENT requires "refundAmountMinor" in the event payload for partial refunds; received "${matchedKey}" which would be ignored. Omit amount fields for a full refund or pass "refundAmountMinor".`,
              { fromState: input.session.currentState, actorRole: input.actor?.role },
            );
          }
        }
        const paramRefundAmount = effect.params?.amountMinor;
        let requestedAmountMinor: number | undefined;
        if (payloadRefundAmount !== undefined) {
          if (
            typeof payloadRefundAmount !== 'number' ||
            !Number.isInteger(payloadRefundAmount) ||
            payloadRefundAmount <= 0
          ) {
            throw new KinetikError(
              'PAYMENT_FAILED',
              `Refund amount (${String(payloadRefundAmount)}) must be a positive integer`,
              { refundAmountMinor: payloadRefundAmount },
            );
          }
          requestedAmountMinor = payloadRefundAmount;
        } else if (paramRefundAmount !== undefined) {
          if (
            typeof paramRefundAmount !== 'number' ||
            !Number.isInteger(paramRefundAmount) ||
            paramRefundAmount <= 0
          ) {
            throw new KinetikError(
              'INVALID_EFFECT_PARAMS',
              `REFUND_PAYMENT amountMinor (${String(paramRefundAmount)}) must be a positive integer`,
              { amountMinor: paramRefundAmount },
            );
          }
          requestedAmountMinor = paramRefundAmount;
        }
        const reason = asString(payload.reason) ?? asString(effect.params?.reason);

        const ledgerEntries = readPaymentEntries(context);
        if (ledgerEntries.length === 0) {
          const paymentIntentId = asString(context.paymentIntentId);
          if (!paymentIntentId) {
            effectsExecuted.push({
              type: effect.type,
              status: 'skipped',
              details: { reason: 'No paymentIntentId on session context' },
            });
            break;
          }

          const intent = await payments.refund({
            tenantId,
            sessionId: input.session.id,
            paymentIntentId,
            amountMinor: requestedAmountMinor,
            idempotencyKey: effectIdempotencyKey
              ? `${effectIdempotencyKey}:${paymentIntentId}`
              : undefined,
            reason,
          });
          // A partially refunded payment stays "captured".
          requireStatus('refund', intent, ['refunded', 'captured']);

          upsertPaymentEntry(context, entryFromIntent(intent, 'direct'));
          syncAggregatePaymentFields(context);
          delete context[REFUND_PROGRESS_KEY];

          await eventBus.publish({
            id: generateId('evt'),
            type: 'payment.updated',
            tenantId,
            sessionId: input.session.id,
            timestamp,
            data: {
              paymentIntentId: intent.id,
              status: intent.status,
              refundedAmountMinor: intent.refundedAmountMinor,
              currency: intent.currency,
            },
          });

          effectsExecuted.push({
            type: effect.type,
            status: 'executed',
            details: {
              paymentIntentId: intent.id,
              refundedAmountMinor: intent.refundedAmountMinor,
              refunds: [
                {
                  paymentIntentId: intent.id,
                  amountMinor: requestedAmountMinor ?? intent.refundedAmountMinor,
                  status: intent.status,
                },
              ],
            },
          });
          break;
        }

        const progressKey = input.transitionId
          ? `${input.transitionId}:${effect.type}:${i}`
          : (effectIdempotencyKey ?? `${effect.type}:${i}`);
        const completedByIntent = readRefundProgress(context, progressKey);
        const alreadyRefundedInEffect = Object.values(completedByIntent).reduce(
          (sum, amt) => sum + amt,
          0,
        );

        const orderedEntries = ledgerEntries
          .map((entry, index) => ({ entry, index }))
          .sort((a, b) => {
            const tierA = a.entry.kind === 'shortfall' ? 0 : 1;
            const tierB = b.entry.kind === 'shortfall' ? 0 : 1;
            if (tierA !== tierB) {
              return tierA - tierB;
            }
            const timeA = Date.parse(a.entry.createdAt);
            const timeB = Date.parse(b.entry.createdAt);
            if (Number.isFinite(timeA) && Number.isFinite(timeB) && timeA !== timeB) {
              return timeB - timeA;
            }
            return b.index - a.index;
          })
          .map(({ entry }) => entry);

        const refundableEntries = orderedEntries.filter(
          (entry) =>
            !Object.hasOwn(completedByIntent, entry.paymentIntentId) &&
            (entry.status === 'captured' || entry.status === 'refunded') &&
            entry.capturedAmountMinor - entry.refundedAmountMinor > 0,
        );

        const refundedIntents: Array<{
          paymentIntentId: string;
          amountMinor: number;
          status: PaymentIntentStatus;
        }> = [];
        for (const [paymentIntentId, amountMinor] of Object.entries(completedByIntent)) {
          const existingEntry = findPaymentEntry(context, paymentIntentId);
          refundedIntents.push({
            paymentIntentId,
            amountMinor,
            status: existingEntry?.status ?? 'refunded',
          });
        }

        let remaining =
          requestedAmountMinor !== undefined
            ? requestedAmountMinor - alreadyRefundedInEffect
            : undefined;

        if (remaining !== undefined && remaining <= 0) {
          delete context[REFUND_PROGRESS_KEY];
          syncAggregatePaymentFields(context);
          effectsExecuted.push({
            type: effect.type,
            status: 'executed',
            details: {
              paymentIntentId:
                asString(context.paymentIntentId) ?? refundedIntents[0]?.paymentIntentId,
              refundedAmountMinor: context.refundedAmountMinor,
              refunds: refundedIntents,
            },
          });
          break;
        }

        if (refundableEntries.length === 0) {
          if (alreadyRefundedInEffect > 0 && remaining === undefined) {
            delete context[REFUND_PROGRESS_KEY];
            syncAggregatePaymentFields(context);
            effectsExecuted.push({
              type: effect.type,
              status: 'executed',
              details: {
                paymentIntentId:
                  asString(context.paymentIntentId) ?? refundedIntents[0]?.paymentIntentId,
                refundedAmountMinor: context.refundedAmountMinor,
                refunds: refundedIntents,
              },
            });
            break;
          }
          throw new KinetikError(
            'PAYMENT_FAILED',
            'No refundable captured payment intents are available on this session',
            { sessionId: input.session.id },
          );
        }

        const totalAvailableRefundable = refundableEntries.reduce(
          (sum, entry) => sum + (entry.capturedAmountMinor - entry.refundedAmountMinor),
          0,
        );
        if (remaining !== undefined && remaining > totalAvailableRefundable) {
          throw new KinetikError(
            'PAYMENT_FAILED',
            `Refund amount (${requestedAmountMinor}) exceeds total refundable amount (${totalAvailableRefundable + alreadyRefundedInEffect})`,
            {
              requestedAmountMinor,
              refundableAmountMinor: totalAvailableRefundable + alreadyRefundedInEffect,
            },
          );
        }

        for (let idx = 0; idx < refundableEntries.length; idx += 1) {
          const entry = refundableEntries[idx];
          if (!entry) {
            continue;
          }
          if (remaining !== undefined && remaining <= 0) {
            break;
          }

          const entryRefundable = entry.capturedAmountMinor - entry.refundedAmountMinor;
          const refundAmountForEntry =
            remaining === undefined ? entryRefundable : Math.min(remaining, entryRefundable);
          if (refundAmountForEntry <= 0) {
            continue;
          }

          const intent = await payments.refund({
            tenantId,
            sessionId: input.session.id,
            paymentIntentId: entry.paymentIntentId,
            amountMinor: refundAmountForEntry,
            idempotencyKey: effectIdempotencyKey
              ? `${effectIdempotencyKey}:${entry.paymentIntentId}`
              : undefined,
            reason,
          });
          // A partially refunded payment stays "captured".
          requireStatus('refund', intent, ['refunded', 'captured']);

          upsertPaymentEntry(context, entryFromIntent(intent, entry.kind, entry));
          syncAggregatePaymentFields(context);

          completedByIntent[entry.paymentIntentId] = refundAmountForEntry;
          const progressState: RefundProgressState = {
            key: progressKey,
            refundedByIntent: { ...completedByIntent },
          };
          context[REFUND_PROGRESS_KEY] = progressState;

          if (remaining !== undefined) {
            remaining -= refundAmountForEntry;
          }

          refundedIntents.push({
            paymentIntentId: intent.id,
            amountMinor: refundAmountForEntry,
            status: intent.status,
          });

          await eventBus.publish({
            id: generateId('evt'),
            type: 'payment.updated',
            tenantId,
            sessionId: input.session.id,
            timestamp,
            data: {
              paymentIntentId: intent.id,
              status: intent.status,
              refundedAmountMinor: intent.refundedAmountMinor,
              currency: intent.currency,
            },
          });

          const hasMoreIntentsToRefund =
            (remaining === undefined || remaining > 0) && idx + 1 < refundableEntries.length;
          if (hasMoreIntentsToRefund && input.onContextProgress) {
            const checkpointEvents = pendingEvents.splice(0);
            await input.onContextProgress({ ...context }, checkpointEvents);
          }
        }

        delete context[REFUND_PROGRESS_KEY];

        effectsExecuted.push({
          type: effect.type,
          status: 'executed',
          details: {
            paymentIntentId:
              asString(context.paymentIntentId) ?? refundedIntents[0]?.paymentIntentId,
            refundedAmountMinor: context.refundedAmountMinor,
            refunds: refundedIntents,
          },
        });
        break;
      }

      case 'EMIT_DISPATCH_EVENT': {
        await eventBus.publish({
          id: generateId('evt'),
          type: 'dispatch.requested',
          tenantId,
          sessionId: input.session.id,
          timestamp,
          data: {
            productId: input.session.productId,
            quoteId: input.session.quoteId,
            currentState: input.session.currentState,
            params: effect.params ?? {},
          },
        });

        effectsExecuted.push({
          type: effect.type,
          status: 'executed',
        });
        break;
      }

      case 'SEND_NOTIFICATION': {
        await eventBus.publish({
          id: generateId('evt'),
          type: 'notification.sent',
          tenantId,
          sessionId: input.session.id,
          timestamp,
          data: {
            currentState: input.session.currentState,
            params: effect.params ?? {},
          },
        });

        effectsExecuted.push({
          type: effect.type,
          status: 'executed',
          details: effect.params,
        });
        break;
      }

      case 'RESERVE_INVENTORY': {
        const product = await storage.getProductById(tenantId, input.session.productId);
        const quote = input.session.quoteId
          ? await storage.getQuoteById(tenantId, input.session.quoteId)
          : null;
        const target = resolveInventoryTarget(product, quote, effect.params);
        if (!target) {
          effectsExecuted.push({
            type: effect.type,
            status: 'skipped',
            details: { reason: 'Inventory is not tracked for this product' },
          });
          break;
        }
        if (target.kind === 'time_slot') {
          await storage.ensureStockOnHand(tenantId, target.sku, target.initialCapacity);
        }
        const reservation = await inventory.reserve(
          target.sku,
          target.quantity,
          asNonNegativeInt(effect.params?.ttlSeconds) || undefined,
        );

        const isNew = !hasReservation();
        context.inventoryReserved = true;
        context.inventoryReservedUntil = reservation.expiresAt ?? undefined;
        effectsExecuted.push({
          type: effect.type,
          status: 'executed',
          details: {
            sku: reservation.sku,
            quantity: reservation.quantity,
            expiresAt: reservation.expiresAt,
            isNew,
            ...(target.kind === 'time_slot'
              ? { slotStart: target.slotStart, capacityPerSlot: target.initialCapacity }
              : {}),
          },
        });
        break;
      }

      case 'COMMIT_INVENTORY':
      case 'RELEASE_INVENTORY': {
        const isCommit = effect.type === 'COMMIT_INVENTORY';
        const reservation = !hasReservation()
          ? null
          : isCommit
            ? await inventory.commit()
            : await inventory.release();
        if (!reservation) {
          effectsExecuted.push({
            type: effect.type,
            status: 'skipped',
            details: { reason: 'The session has no reserved inventory' },
          });
          break;
        }
        context.inventoryReserved = isCommit;
        context.inventoryReservedUntil = undefined;
        effectsExecuted.push({
          type: effect.type,
          status: 'executed',
          details: { sku: reservation.sku, quantity: reservation.quantity },
        });
        break;
      }

      case 'ASSIGN_OPERATOR': {
        const assignee =
          input.actor?.role === 'operator'
            ? asString(input.actor.id)
            : (asString(payload.operatorId) ?? asString(effect.params?.operatorId));
        if (!assignee) {
          throw new KinetikWorkflowError(
            'INVALID_TRANSITION_PAYLOAD',
            'ASSIGN_OPERATOR requires operatorId in payload or effect params',
            { fromState: input.session.currentState, actorRole: input.actor?.role },
          );
        }

        const existingOperatorId: string | undefined = operatorId ?? asString(context.operatorId);
        const allowBackOfficeReassign =
          input.actor !== undefined &&
          isBackOfficeRole(input.actor.role) &&
          effect.params?.allowReassign !== false;
        if (existingOperatorId && existingOperatorId !== assignee && !allowBackOfficeReassign) {
          throw new KinetikError(
            'OPERATOR_ALREADY_ASSIGNED',
            `Checkout session "${input.session.id}" is already assigned to another operator`,
            { sessionId: input.session.id },
          );
        }

        if (existingOperatorId !== assignee) {
          clearTelemetry = true;
        }
        operatorId = assignee;
        context.operatorId = assignee;
        effectsExecuted.push({
          type: effect.type,
          status: 'executed',
          details: {
            operatorId: assignee,
            ...(existingOperatorId && existingOperatorId !== assignee
              ? { previousOperatorId: existingOperatorId }
              : {}),
          },
        });
        break;
      }

      case 'UNASSIGN_OPERATOR': {
        const previousOperatorId: string | undefined = operatorId ?? asString(context.operatorId);
        operatorId = null;
        clearTelemetry = true;
        const { operatorId: _removedOperatorId, ...nextContext } = context;
        context = nextContext;
        effectsExecuted.push({
          type: effect.type,
          status: 'executed',
          ...(previousOperatorId ? { details: { previousOperatorId } } : {}),
        });
        break;
      }

      case 'CUSTOM': {
        const handlerName = asString(effect.params?.name);
        const handler = handlerName ? customEffectHandlers?.[handlerName] : undefined;
        if (!handlerName || !handler) {
          throw new KinetikError(
            'MISSING_CUSTOM_EFFECT_HANDLER',
            handlerName
              ? `No custom effect handler registered for "${handlerName}"`
              : 'CUSTOM workflow effect is missing params.name',
            {
              sessionId: input.session.id,
              ...(handlerName ? { handlerName } : {}),
            },
          );
        }

        const updatedSession = buildSessionSnapshot();
        const details = await handler({
          tenantId,
          session: updatedSession,
          effect,
          payload,
          idempotencyKey: effectIdempotencyKey,
          timestamp,
          storage,
          payments,
          eventBus,
          generateId,
        });

        effectsExecuted.push({
          type: effect.type,
          status: 'executed',
          details,
        });
        break;
      }
    }
  }

  return {
    session: buildSessionSnapshot(timestamp),
    ...(operatorId === null || typeof operatorId === 'string' ? { operatorId } : {}),
    ...(clearTelemetry ? { clearTelemetry: true } : {}),
    effectsExecuted,
    pendingEvents,
  };
}
