import {
  type CheckoutSession,
  type CompareAndSaveSessionOptions,
  KinetikError,
  type KinetikStreamEvent,
  type PaymentIntentStatus,
  type PendingTransition,
  type WorkflowEffect,
} from '@maetek/kinetik-core';
import { HttpError } from '../errors';
import { type ExecutedEffectRecord, type KinetikServerConfig, isBackOfficeRole } from '../types';
import {
  CustomerActionRequiredError,
  PaymentFailedError,
  executeEffects,
  hasInFlightExternalProgress,
  preserveInFlightExternalProgress,
  stripInFlightExternalProgress,
} from './effect-executor';
import { OutOfStockError, SessionInventory } from './inventory';

/**
 * Effects that cannot be undone when a transition fails, so that it must be resumed instead.
 * RESERVE_INVENTORY is not one of them: rolling back gives the stock back.
 */
const EXTERNAL_EFFECTS: ReadonlySet<WorkflowEffect['type']> = new Set([
  'CREATE_PAYMENT_HOLD',
  'CAPTURE_PAYMENT',
  'COLLECT_PAYMENT_SHORTFALL',
  'RELEASE_PAYMENT_HOLD',
  'APPLY_CANCELLATION_POLICY',
  'REFUND_PAYMENT',
  'COMMIT_INVENTORY',
  'RELEASE_INVENTORY',
  'CUSTOM',
]);

/** Abandoned payments to cancel at most when a checkout runs out of stock. */
const RECLAIM_LIMIT = 20;

export type NewPendingTransition = Pick<
  PendingTransition,
  | 'kind'
  | 'event'
  | 'payload'
  | 'actor'
  | 'idempotencyKey'
  | 'requestHash'
  | 'startedAt'
  | 'effects'
  | 'outcome'
>;

export interface TransitionRunnerConfig
  extends Pick<
    KinetikServerConfig,
    | 'storage'
    | 'payments'
    | 'eventBus'
    | 'customEffectHandlers'
    | 'resolveFinalMetrics'
    | 'maxActiveSessionsPerOperator'
    | 'operatorCapacityExcludeStates'
    | 'operatorCapacityIncludeStates'
  > {
  now: () => string;
  generateId: (prefix: string) => string;
  leaseSeconds: number;
  inventoryTtlSeconds: number;
  allowClientPricingContext: boolean;
}

export interface TransitionRunResult {
  session: CheckoutSession;
  effectsExecuted: ExecutedEffectRecord[];
}

/** Another request changed the session, so this one no longer holds the claim. */
class SessionConflictError extends HttpError {
  /**
   * True when the very first write of a new transition lost the compare-and-swap: nothing was
   * journaled, no effect ran and no idempotency key was derived.
   */
  readonly atClaim: boolean;

  constructor(sessionId: string, atClaim = false) {
    super(
      409,
      'SESSION_CONFLICT',
      `Checkout session "${sessionId}" was changed by another request; reload it and try again`,
    );
    this.atClaim = atClaim;
  }
}

/**
 * Whether `start()` failed before it journaled anything, so that the caller may re-read the
 * session and start again. Conflicts while effects run or at commit are never claim-time.
 */
export function isClaimTimeSessionConflict(error: unknown): boolean {
  return error instanceof SessionConflictError && error.atClaim;
}

/** The session as clients and effect handlers may see it, without the internal journal. */
export function withoutPending(session: CheckoutSession): CheckoutSession {
  const { pendingTransition: _pending, ...rest } = session;
  return rest;
}

/** Merges a pending transition's outcome onto a session, treating `operatorId: null` and `latestTelemetry: null` as deletions. */
function applyOutcome(
  base: CheckoutSession,
  outcome: PendingTransition['outcome'],
): CheckoutSession {
  const {
    operatorId: outcomeOperatorId,
    latestTelemetry: outcomeLatestTelemetry,
    ...restOutcome
  } = outcome;
  let merged: CheckoutSession = {
    ...withoutPending(base),
    ...restOutcome,
  };
  if (outcomeLatestTelemetry === null) {
    const { latestTelemetry: _ignoredTelemetry, ...sessionWithoutTelemetry } = merged;
    merged = sessionWithoutTelemetry;
  } else if (outcomeLatestTelemetry !== undefined) {
    merged.latestTelemetry = outcomeLatestTelemetry;
  }
  if (outcomeOperatorId === null) {
    const { operatorId: _ignoredOperatorId, ...sessionWithoutOperator } = merged;
    const { operatorId: _ignoredContextOperatorId, ...contextWithoutOperator } = merged.context;
    return {
      ...sessionWithoutOperator,
      context: contextWithoutOperator,
    };
  }
  if (outcomeOperatorId !== undefined) {
    merged.operatorId = outcomeOperatorId;
  }
  return merged;
}

const PAYMENT_LEDGER_CONTEXT_KEYS = [
  'paymentIntentId',
  'paymentStatus',
  'authorizedAmountMinor',
  'capturedAmountMinor',
  'refundedAmountMinor',
  'cancellationFeeMinor',
  'cancellationFeeBasis',
  'paymentShortfallMinor',
  'currency',
  'paymentIntents',
] as const;

function mirrorPaymentLedger(
  baseContext: Record<string, unknown>,
  outcomeContext: Record<string, unknown>,
): Record<string, unknown> {
  const next = { ...baseContext };
  for (const key of PAYMENT_LEDGER_CONTEXT_KEYS) {
    if (Object.hasOwn(outcomeContext, key)) {
      if (outcomeContext[key] === undefined) {
        delete next[key];
      } else {
        next[key] = outcomeContext[key];
      }
    }
  }
  return next;
}

export function hasExternalProgress(pending: PendingTransition): boolean {
  return (
    pending.effectsExecuted.some(
      (record) => record.status === 'executed' && EXTERNAL_EFFECTS.has(record.type),
    ) || hasInFlightExternalProgress(pending.outcome.context)
  );
}

function resolveAssignOperatorTarget(
  transition: Pick<PendingTransition, 'actor' | 'payload' | 'effects'>,
): string | undefined {
  if (transition.actor.role === 'operator') {
    return transition.actor.id;
  }
  if (
    typeof transition.payload.operatorId === 'string' &&
    transition.payload.operatorId.length > 0
  ) {
    return transition.payload.operatorId;
  }
  const assignEffect = transition.effects.find((effect) => effect.type === 'ASSIGN_OPERATOR');
  return typeof assignEffect?.params?.operatorId === 'string' &&
    assignEffect.params.operatorId.length > 0
    ? assignEffect.params.operatorId
    : undefined;
}

function isDefinitiveFailure(error: unknown): boolean {
  return error instanceof KinetikError && error.code !== 'PAYMENT_INDETERMINATE';
}

/**
 * Applies a transition so that its side effects happen at most once:
 * 1. claim the session with a compare-and-swap write that journals the transition;
 * 2. run the effects, using idempotency keys derived from the journal;
 * 3. commit the outcome with another compare-and-swap.
 * Interrupted transitions stay journaled and are resumed with the same keys.
 */
export class TransitionRunner {
  constructor(private readonly config: TransitionRunnerConfig) {}

  isLeased(pending: PendingTransition): boolean {
    return Date.parse(pending.leaseExpiresAt) > Date.parse(this.config.now());
  }

  /** Starts a transition. `isNew` inserts the session instead of updating it. */
  async start(
    tenantId: string,
    base: CheckoutSession,
    transition: NewPendingTransition,
    isNew = false,
  ): Promise<TransitionRunResult> {
    const expectedRevision = isNew ? null : (base.revision ?? 0);
    const revision = isNew ? 0 : (base.revision ?? 0) + 1;

    const sanitizedOutcome = {
      ...transition.outcome,
      context: stripInFlightExternalProgress(transition.outcome.context),
    };

    if (transition.effects.length === 0) {
      const session = { ...applyOutcome(base, sanitizedOutcome), revision };
      await this.write(tenantId, session, expectedRevision, undefined, true);
      return { session, effectsExecuted: [] };
    }

    const hasAssignOperator = transition.effects.some(
      (effect) => effect.type === 'ASSIGN_OPERATOR',
    );
    const intendedAssignee = hasAssignOperator
      ? resolveAssignOperatorTarget(transition)
      : undefined;
    const nextState = transition.outcome.currentState;
    const matchesCapacityStateFilter =
      (this.config.operatorCapacityIncludeStates === undefined ||
        this.config.operatorCapacityIncludeStates.includes(nextState)) &&
      (this.config.operatorCapacityExcludeStates === undefined ||
        !this.config.operatorCapacityExcludeStates.includes(nextState));
    const operatorClaim =
      intendedAssignee !== undefined &&
      this.config.maxActiveSessionsPerOperator !== undefined &&
      transition.outcome.status === 'active' &&
      matchesCapacityStateFilter
        ? {
            operatorId: intendedAssignee,
            maxActiveSessions: this.config.maxActiveSessionsPerOperator,
            ...(this.config.operatorCapacityExcludeStates !== undefined
              ? { excludeStates: this.config.operatorCapacityExcludeStates }
              : {}),
            ...(this.config.operatorCapacityIncludeStates !== undefined
              ? { includeStates: this.config.operatorCapacityIncludeStates }
              : {}),
          }
        : undefined;

    const claimed: CheckoutSession = {
      ...base,
      revision,
      pendingTransition: {
        ...transition,
        ...(intendedAssignee !== undefined ? { claimingOperatorId: intendedAssignee } : {}),
        outcome: sanitizedOutcome,
        // The revision never repeats, so a later attempt can never reuse this attempt's keys.
        id: `${base.id}:${revision}`,
        leaseExpiresAt: this.leaseExpiry(),
        nextEffectIndex: 0,
        attempt: 1,
        effectsExecuted: [],
      },
    };
    try {
      await this.write(tenantId, claimed, expectedRevision, operatorClaim, true);
    } catch (error) {
      const blocksReassignConflict = transition.effects.some(
        (effect) =>
          effect.type === 'ASSIGN_OPERATOR' &&
          !(isBackOfficeRole(transition.actor.role) && effect.params?.allowReassign !== false),
      );
      if (error instanceof SessionConflictError && blocksReassignConflict) {
        const latest = await this.config.storage.getSessionById(tenantId, base.id);
        const latestOperatorId =
          latest?.operatorId ??
          (typeof latest?.context.operatorId === 'string' && latest.context.operatorId.length > 0
            ? latest.context.operatorId
            : undefined);
        const pendingAssign = latest?.pendingTransition?.effects.some(
          (effect) => effect.type === 'ASSIGN_OPERATOR',
        )
          ? latest.pendingTransition
          : undefined;
        const pendingAssignee = pendingAssign
          ? resolveAssignOperatorTarget(pendingAssign)
          : undefined;
        const winningAssignee = latestOperatorId ?? pendingAssignee;
        if (winningAssignee && winningAssignee !== intendedAssignee) {
          throw new KinetikError(
            'OPERATOR_ALREADY_ASSIGNED',
            `Checkout session "${base.id}" is already assigned to another operator`,
            { sessionId: base.id },
          );
        }
      }
      throw error;
    }
    return this.run(tenantId, claimed);
  }

  /** Continues an interrupted transition from its first unfinished effect. */
  async resume(
    tenantId: string,
    session: CheckoutSession,
    pending: PendingTransition,
  ): Promise<TransitionRunResult> {
    const sanitizedPending: PendingTransition = {
      ...pending,
      outcome: {
        ...pending.outcome,
        context: preserveInFlightExternalProgress(
          pending.outcome.context,
          session.pendingTransition?.outcome.context,
        ),
      },
    };
    return this.run(tenantId, await this.claim(tenantId, session, sanitizedPending));
  }

  /**
   * Cancels the payment that waits for the customer and forgets its transition, so that another
   * event can follow. Fails if the payment can no longer be canceled.
   */
  async abandon(
    tenantId: string,
    session: CheckoutSession,
    pending: PendingTransition,
    paymentIntentId: string,
    options: { requireRollback?: boolean } = {},
  ): Promise<CheckoutSession> {
    const requireRollback = options.requireRollback ?? true;
    if (hasExternalProgress(pending)) {
      throw new HttpError(
        409,
        'TRANSITION_PENDING',
        `The unfinished "${pending.event ?? 'create'}" transition cannot be replaced; earlier external effects have already run`,
        { details: { event: pending.event, paymentIntentId } },
      );
    }
    const { payments } = this.config;
    const claimed = await this.claim(tenantId, session, pending);
    let status: PaymentIntentStatus | undefined;
    try {
      const released = await payments.releaseHold({
        tenantId,
        sessionId: session.id,
        paymentIntentId,
        idempotencyKey: `${pending.id}:a${pending.attempt}:abandon`,
      });
      status = released.status;
    } catch {
      // It may have been canceled already.
      const current = await payments.getPaymentIntent(tenantId, paymentIntentId).catch(() => null);
      status = current?.status;
    }

    const isCanceled = status === 'released';
    if (isCanceled) {
      await this.giveBackInventory(tenantId, session.id, pending);
    }
    const next = this.afterFailure(claimed, pending, isCanceled);
    await this.write(tenantId, next, claimed.revision ?? 0);
    if (!isCanceled || (requireRollback && next.pendingTransition)) {
      throw new HttpError(
        409,
        'TRANSITION_PENDING',
        `The unfinished "${pending.event ?? 'create'}" transition cannot be replaced; its payment may have completed`,
        { details: { event: pending.event, paymentIntentId } },
      );
    }
    return next;
  }

  private async claim(
    tenantId: string,
    session: CheckoutSession,
    pending: PendingTransition,
  ): Promise<CheckoutSession> {
    const { lastFailure: _lastFailure, ...rest } = pending;
    const claimed: CheckoutSession = {
      ...session,
      revision: (session.revision ?? 0) + 1,
      pendingTransition: { ...rest, leaseExpiresAt: this.leaseExpiry() },
    };
    await this.write(tenantId, claimed, session.revision ?? 0);
    return claimed;
  }

  private async run(tenantId: string, claimed: CheckoutSession): Promise<TransitionRunResult> {
    let current = claimed;
    let pending = claimed.pendingTransition as PendingTransition;
    const pendingEvents: KinetikStreamEvent[] = [];
    let committed: CheckoutSession;

    try {
      while (pending.nextEffectIndex < pending.effects.length) {
        const index = pending.nextEffectIndex;
        const effect = pending.effects[index] as WorkflowEffect;
        const execute = () =>
          executeEffects({
            tenantId,
            session: applyOutcome(current, pending.outcome),
            effects: [effect],
            firstEffectIndex: index,
            awaitedPaymentIntentId: pending.awaitingPayment?.paymentIntentId,
            awaitedPayment: pending.awaitingPayment,
            payload: pending.payload,
            actor: pending.actor,
            transitionId: pending.id,
            idempotencyKey: `${pending.id}:a${pending.attempt}`,
            onContextProgress: async (progressContext, progressEvents) => {
              pending = {
                ...pending,
                leaseExpiresAt: this.leaseExpiry(),
                outcome: {
                  ...pending.outcome,
                  context: progressContext,
                },
              };
              const next: CheckoutSession = {
                ...current,
                context: mirrorPaymentLedger(current.context, progressContext),
                revision: (current.revision ?? 0) + 1,
                pendingTransition: pending,
              };
              await this.write(tenantId, next, current.revision ?? 0);
              current = next;
              if (progressEvents && progressEvents.length > 0) {
                for (const event of progressEvents) {
                  await this.config.eventBus.publish(event);
                }
              }
            },
            timestamp: pending.startedAt,
            now: this.config.now,
            inventoryTtlSeconds: this.config.inventoryTtlSeconds,
            storage: this.config.storage,
            payments: this.config.payments,
            eventBus: this.config.eventBus,
            generateId: this.config.generateId,
            customEffectHandlers: this.config.customEffectHandlers,
            resolveFinalMetrics: this.config.resolveFinalMetrics,
            allowClientPricingContext: this.config.allowClientPricingContext,
          });
        let result: Awaited<ReturnType<typeof execute>>;
        try {
          result = await execute();
        } catch (error) {
          // Stock is checked before any payment is made, so the effect can simply run again.
          if (
            !(error instanceof OutOfStockError) ||
            !(await this.reclaimInventory(tenantId, error.sku))
          ) {
            throw error;
          }
          result = await execute();
        }

        const { awaitingPayment: _awaitingPayment, ...rest } = pending;
        const nextOperatorId =
          result.operatorId !== undefined ? result.operatorId : result.session.operatorId;
        pending = {
          ...rest,
          nextEffectIndex: index + 1,
          leaseExpiresAt: this.leaseExpiry(),
          outcome: {
            ...pending.outcome,
            ...(nextOperatorId !== undefined ? { operatorId: nextOperatorId } : {}),
            ...(result.clearTelemetry ? { latestTelemetry: null } : {}),
            context: result.session.context,
          },
          effectsExecuted: [...pending.effectsExecuted, ...result.effectsExecuted],
        };
        pendingEvents.push(...result.pendingEvents);

        // The commit below records the last effect.
        if (EXTERNAL_EFFECTS.has(effect.type) && index + 1 < pending.effects.length) {
          const next = {
            ...current,
            context: mirrorPaymentLedger(current.context, pending.outcome.context),
            revision: (current.revision ?? 0) + 1,
            pendingTransition: pending,
          };
          await this.write(tenantId, next, current.revision ?? 0);
          current = next;
        }
      }

      committed = {
        ...applyOutcome(current, pending.outcome),
        revision: (current.revision ?? 0) + 1,
      };
      await this.write(tenantId, committed, current.revision ?? 0);
      if (pending.outcome.latestTelemetry === null) {
        await this.config.storage.clearSessionTelemetry?.(tenantId, current.id).catch(() => {});
      }
    } catch (error) {
      if (error instanceof CustomerActionRequiredError) {
        const existingAwaiting =
          pending.awaitingPayment?.paymentIntentId === error.paymentIntentId
            ? pending.awaitingPayment
            : undefined;
        const expiresAt = error.awaitingOptions?.expiresAt ?? existingAwaiting?.expiresAt;
        const fallbackToShortfall =
          error.awaitingOptions?.fallbackToShortfall ?? existingAwaiting?.fallbackToShortfall;
        const awaitingPayment = {
          paymentIntentId: error.paymentIntentId,
          ...(expiresAt ? { expiresAt } : {}),
          ...(fallbackToShortfall !== undefined ? { fallbackToShortfall } : {}),
        };
        const persisted = await this.recordFailure(
          tenantId,
          current,
          { ...pending, awaitingPayment },
          false,
        );
        if (persisted && error.pendingEvent) {
          await this.config.eventBus.publish(error.pendingEvent);
        }
      } else if (!(error instanceof SessionConflictError)) {
        const persisted = await this.recordFailure(
          tenantId,
          current,
          pending,
          isDefinitiveFailure(error),
        );
        if (persisted && error instanceof PaymentFailedError && error.pendingEvent) {
          await this.config.eventBus.publish(error.pendingEvent);
        }
      }
      throw error;
    }

    for (const event of pendingEvents) {
      await this.config.eventBus.publish(event);
    }
    return { session: committed, effectsExecuted: pending.effectsExecuted };
  }

  private inventoryOf(tenantId: string, sessionId: string): SessionInventory {
    const { storage, now, inventoryTtlSeconds } = this.config;
    return new SessionInventory(storage, tenantId, sessionId, now, inventoryTtlSeconds);
  }

  private canRollBack(pending: PendingTransition): boolean {
    return pending.kind === 'event' && !hasExternalProgress(pending);
  }

  /**
   * Undoes the inventory changes of a transition that certainly failed. Runs while the session is
   * still claimed, so that it cannot undo those of a later transition.
   */
  private async giveBackInventory(
    tenantId: string,
    sessionId: string,
    pending: PendingTransition,
  ): Promise<void> {
    if (pending.outcome.context.inventoryReserved !== true) {
      return;
    }
    const inventory = this.inventoryOf(tenantId, sessionId);
    const reservedHere = pending.effectsExecuted.some(
      (record) => record.type === 'RESERVE_INVENTORY' && record.details?.isNew === true,
    );
    if (reservedHere && this.canRollBack(pending)) {
      await inventory.release();
    } else {
      await inventory.unlockAfterFailure();
    }
  }

  /** Cancels payments that customers left unauthenticated for too long, to free their stock. */
  private async reclaimInventory(tenantId: string, sku: string): Promise<boolean> {
    const { storage, now } = this.config;
    const overdue = await storage.listOverdueReservations(tenantId, sku, now(), RECLAIM_LIMIT);
    let reclaimed = false;
    for (const { id } of overdue) {
      const session = await storage.getSessionById(tenantId, id);
      const pending = session?.pendingTransition;
      if (!session || !pending?.awaitingPayment || this.isLeased(pending)) {
        continue;
      }
      const { paymentIntentId } = pending.awaitingPayment;
      try {
        await this.abandon(tenantId, session, pending, paymentIntentId, {
          requireRollback: false,
        });
      } catch {
        // The payment went through after all, or another request is handling it.
        continue;
      }
      reclaimed = true;
      await this.config.eventBus.publish({
        id: this.config.generateId('evt'),
        type: 'payment.updated',
        tenantId,
        sessionId: id,
        timestamp: now(),
        data: { paymentIntentId, status: 'failed', reason: 'expired' },
      });
    }
    return reclaimed;
  }

  private afterFailure(
    current: CheckoutSession,
    pending: PendingTransition,
    definitive: boolean,
  ): CheckoutSession {
    const revision = (current.revision ?? 0) + 1;
    // Nothing happened outside the session: forget the transition so any event can follow.
    if (definitive && this.canRollBack(pending)) {
      return { ...withoutPending(current), revision };
    }
    const { awaitingPayment, ...rest } = pending;
    return {
      ...current,
      revision,
      pendingTransition: {
        ...rest,
        leaseExpiresAt: this.config.now(),
        ...(definitive
          ? // Providers replay the stored failure for a used key, so a new attempt needs a new one.
            { lastFailure: 'definitive', attempt: pending.attempt + 1 }
          : { lastFailure: 'indeterminate', ...(awaitingPayment ? { awaitingPayment } : {}) }),
      },
    };
  }

  private async recordFailure(
    tenantId: string,
    current: CheckoutSession,
    pending: PendingTransition,
    definitive: boolean,
  ): Promise<boolean> {
    const next = this.afterFailure(current, pending, definitive);
    try {
      if (definitive) {
        await this.giveBackInventory(tenantId, current.id, pending);
      }
      return await this.config.storage.compareAndSaveSession(tenantId, next, current.revision ?? 0);
    } catch {
      // The journal is still stored. It becomes resumable when the lease expires.
      return false;
    }
  }

  private async write(
    tenantId: string,
    session: CheckoutSession,
    expectedRevision: number | null,
    operatorClaim?: CompareAndSaveSessionOptions['operatorClaim'],
    atClaim = false,
  ): Promise<void> {
    const saved = operatorClaim
      ? await this.config.storage.compareAndSaveSession(tenantId, session, expectedRevision, {
          operatorClaim,
        })
      : await this.config.storage.compareAndSaveSession(tenantId, session, expectedRevision);
    if (!saved) {
      throw new SessionConflictError(session.id, atClaim);
    }
  }

  private leaseExpiry(): string {
    return new Date(Date.parse(this.config.now()) + this.config.leaseSeconds * 1000).toISOString();
  }
}
