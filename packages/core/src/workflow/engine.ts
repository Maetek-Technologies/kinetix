import { KinetikValidationError, KinetikWorkflowError, type WorkflowErrorCode } from '../errors';
import { evaluateConditionGroup } from '../pricing/engine';
import { type JsonSchemaObject, validateAgainstJsonSchema } from '../primitives/json-schema';
import {
  type CheckoutSession,
  type CheckoutWorkflow,
  CheckoutWorkflowSchema,
  ClientTimestampSchema,
  REFUND_AMOUNT_PAYLOAD_KEY,
  RESERVED_CONTEXT_KEYS,
  type SessionMetadata,
  SessionMetadataSchema,
  type SessionQuoteSummary,
  StoredCheckoutWorkflowSchema,
  type TransitionHistoryEntry,
  type WorkflowActor,
  type WorkflowEffect,
  type WorkflowTransition,
  findReservedContextKeys,
  transitionHasRefundPayment,
} from './schema';

const RESERVED_CONTEXT_KEY_SET: ReadonlySet<string> = new Set(RESERVED_CONTEXT_KEYS);

export interface CreateCheckoutSessionParams {
  id: string;
  productId: string;
  quoteId?: string;
  quoteSummary?: SessionQuoteSummary;
  customerId?: string;
  initialContext?: Record<string, unknown>;
  metadata?: SessionMetadata;
  timestamp: string;
}

export interface CreateCheckoutSessionResult {
  session: CheckoutSession;
  effectsToExecute: WorkflowEffect[];
}

export interface TransitionRequest {
  event: string;
  actor: WorkflowActor;
  payload?: Record<string, unknown>;
  idempotencyKey?: string;
  timestamp: string;
  clientTimestamp?: string;
  clientTimestampSkewed?: boolean;
}

export interface TransitionResult {
  session: CheckoutSession;
  transition: WorkflowTransition;
  effectsToExecute: WorkflowEffect[];
  replayed: boolean;
}

export type CanTransitionResult =
  | { allowed: true; transition: WorkflowTransition }
  | { allowed: false; code: WorkflowErrorCode; reason: string };

function formatWorkflowValidationError(
  issues: {
    path: (string | number | symbol)[];
    message: string;
    code: string;
    params?: Record<string, unknown>;
  }[],
): KinetikValidationError {
  return new KinetikValidationError(
    'Invalid checkout workflow definition',
    issues.map((issue) => ({
      path: issue.path.map(String).join('.'),
      message: issue.message,
      code: typeof issue.params?.kinetikCode === 'string' ? issue.params.kinetikCode : issue.code,
    })),
  );
}

export function safeValidateWorkflow(
  input: unknown,
): { success: true; data: CheckoutWorkflow } | { success: false; error: KinetikValidationError } {
  const parsed = CheckoutWorkflowSchema.safeParse(input);
  if (parsed.success) {
    return { success: true, data: parsed.data };
  }
  return {
    success: false,
    error: formatWorkflowValidationError(parsed.error.issues),
  };
}

export function validateWorkflow(input: unknown): CheckoutWorkflow {
  const result = safeValidateWorkflow(input);
  if (!result.success) {
    throw result.error;
  }
  return result.data;
}

/**
 * Checks a workflow version that is already stored. Only the structural rules apply: a
 * publish-time rule added after the version was stored must not stop the sessions that use it.
 * Use `validateWorkflow` for anything that is about to be published, and
 * `auditWorkflowPublishRules` to list what a stored version would fail today.
 */
export function safeValidateStoredWorkflow(
  input: unknown,
): { success: true; data: CheckoutWorkflow } | { success: false; error: KinetikValidationError } {
  const parsed = StoredCheckoutWorkflowSchema.safeParse(input);
  if (parsed.success) {
    return { success: true, data: parsed.data };
  }
  return {
    success: false,
    error: formatWorkflowValidationError(parsed.error.issues),
  };
}

export function validateStoredWorkflow(input: unknown): CheckoutWorkflow {
  const result = safeValidateStoredWorkflow(input);
  if (!result.success) {
    throw result.error;
  }
  return result.data;
}

function computeStateTimeoutAt(timestamp: string, afterSeconds: number): string {
  const baseMs = Date.parse(timestamp);
  if (!Number.isFinite(baseMs)) {
    throw new KinetikWorkflowError(
      'INVALID_WORKFLOW',
      `Invalid timestamp "${timestamp}" when computing state timeout`,
    );
  }
  return new Date(baseMs + afterSeconds * 1000).toISOString();
}

export function createCheckoutSession(
  workflowInput: CheckoutWorkflow,
  params: CreateCheckoutSessionParams,
): CreateCheckoutSessionResult {
  // The workflow comes from storage or was validated by the caller; see validateStoredWorkflow.
  const workflow = validateStoredWorkflow(workflowInput);
  const initialNode = workflow.states[workflow.initialState];
  if (!initialNode) {
    throw new KinetikWorkflowError(
      'INVALID_WORKFLOW',
      `Initial state "${workflow.initialState}" not found in workflow "${workflow.id}"`,
      { fromState: workflow.initialState },
    );
  }

  const effectsToExecute: WorkflowEffect[] = initialNode.onEnterEffects
    ? [...initialNode.onEnterEffects]
    : [];

  const stateTimeoutAt = initialNode.timeout
    ? computeStateTimeoutAt(params.timestamp, initialNode.timeout.afterSeconds)
    : null;

  let validatedMetadata: SessionMetadata | undefined;
  if (params.metadata !== undefined) {
    const parsedMetadata = SessionMetadataSchema.safeParse(params.metadata);
    if (!parsedMetadata.success) {
      throw new KinetikValidationError(
        'Invalid session metadata',
        parsedMetadata.error.issues.map((issue) => ({
          path: issue.path.length > 0 ? `metadata.${issue.path.map(String).join('.')}` : 'metadata',
          message: issue.message,
          code: issue.code,
        })),
      );
    }
    validatedMetadata = { ...parsedMetadata.data };
  }

  const session: CheckoutSession = {
    id: params.id,
    tenantId: workflow.tenantId,
    workflowId: workflow.id,
    workflowVersion: workflow.version,
    productId: params.productId,
    quoteId: params.quoteId,
    ...(params.quoteSummary !== undefined ? { quoteSummary: params.quoteSummary } : {}),
    customerId: params.customerId,
    currentState: workflow.initialState,
    status: initialNode.terminal ? 'completed' : 'active',
    stateEnteredAt: params.timestamp,
    stateTimeoutAt,
    context: params.initialContext ? { ...params.initialContext } : {},
    ...(validatedMetadata !== undefined ? { metadata: validatedMetadata } : {}),
    history: [],
    processedIdempotencyKeys: [],
    createdAt: params.timestamp,
    updatedAt: params.timestamp,
  };

  return { session, effectsToExecute };
}

function buildGuardContext(
  session: CheckoutSession,
  actor: WorkflowActor,
  payload: Record<string, unknown>,
  timestamp?: string,
): Record<string, unknown> {
  const contextOperatorId = session.operatorId ?? session.context.operatorId;
  const enteredAt =
    session.stateEnteredAt ??
    session.history[session.history.length - 1]?.timestamp ??
    session.createdAt;
  const nowMs = timestamp !== undefined ? Date.parse(timestamp) : Number.NaN;
  const enteredMs = Date.parse(enteredAt);
  const createdMs = Date.parse(session.createdAt);
  const hasValidNow = Number.isFinite(nowMs);
  const elapsedInStateSeconds =
    hasValidNow && Number.isFinite(enteredMs) ? Math.max(0, (nowMs - enteredMs) / 1000) : undefined;
  const elapsedSinceCreatedSeconds =
    hasValidNow && Number.isFinite(createdMs) ? Math.max(0, (nowMs - createdMs) / 1000) : undefined;

  return {
    session: {
      id: session.id,
      currentState: session.currentState,
      status: session.status,
      productId: session.productId,
      quoteId: session.quoteId,
      customerId: session.customerId,
      operatorId: session.operatorId,
      stateEnteredAt: enteredAt,
      createdAt: session.createdAt,
      stateTimeoutAt: session.stateTimeoutAt,
      ...(elapsedInStateSeconds !== undefined ? { elapsedInStateSeconds } : {}),
      ...(elapsedSinceCreatedSeconds !== undefined ? { elapsedSinceCreatedSeconds } : {}),
    },
    ...(hasValidNow
      ? {
          timing: {
            now: timestamp,
            stateEnteredAt: enteredAt,
            ...(elapsedInStateSeconds !== undefined ? { elapsedInStateSeconds } : {}),
            ...(elapsedSinceCreatedSeconds !== undefined ? { elapsedSinceCreatedSeconds } : {}),
          },
        }
      : {}),
    context:
      contextOperatorId !== undefined
        ? { ...session.context, operatorId: contextOperatorId }
        : session.context,
    payload,
    actor,
  };
}

function transitionHasAssignOperator(
  workflow: CheckoutWorkflow,
  transition: WorkflowTransition,
): boolean {
  if (transition.effects?.some((effect) => effect.type === 'ASSIGN_OPERATOR')) {
    return true;
  }
  const targetNode = workflow.states[transition.target];
  return Boolean(targetNode?.onEnterEffects?.some((effect) => effect.type === 'ASSIGN_OPERATOR'));
}

function normalizePayloadSchema(schema: JsonSchemaObject): JsonSchemaObject {
  if (schema.properties && schema.additionalProperties === undefined) {
    return { ...schema, additionalProperties: false };
  }
  return schema;
}

/**
 * A transition that refunds always takes `refundAmountMinor`, also when its payloadSchema was
 * stored before that name was required and does not list it. The executor checks the value.
 */
function payloadForSchemaCheck(
  workflow: CheckoutWorkflow,
  transition: WorkflowTransition,
  payload: Record<string, unknown>,
): Record<string, unknown> {
  if (
    !Object.hasOwn(payload, REFUND_AMOUNT_PAYLOAD_KEY) ||
    !transition.payloadSchema ||
    Object.hasOwn(transition.payloadSchema.properties ?? {}, REFUND_AMOUNT_PAYLOAD_KEY) ||
    !transitionHasRefundPayment(workflow, transition)
  ) {
    return payload;
  }
  const { [REFUND_AMOUNT_PAYLOAD_KEY]: _refundAmountMinor, ...rest } = payload;
  return rest;
}

function pickContextPayload(
  payload: Record<string, unknown>,
  transition: WorkflowTransition,
): Record<string, unknown> {
  const allowedKeys = transition.payloadSchema?.properties
    ? Object.keys(transition.payloadSchema.properties)
    : Object.keys(payload);
  const picked: Record<string, unknown> = {};
  for (const key of allowedKeys) {
    if (RESERVED_CONTEXT_KEY_SET.has(key)) {
      continue;
    }
    if (Object.hasOwn(payload, key)) {
      picked[key] = payload[key];
    }
  }
  return picked;
}

export function canTransition(
  workflow: CheckoutWorkflow,
  session: CheckoutSession,
  request: Pick<TransitionRequest, 'event' | 'actor' | 'payload'> & { timestamp?: string },
): CanTransitionResult {
  const currentNode = workflow.states[session.currentState];
  if (!currentNode) {
    return {
      allowed: false,
      code: 'INVALID_WORKFLOW',
      reason: `Current session state "${session.currentState}" does not exist in workflow "${workflow.id}"`,
    };
  }

  if (currentNode.terminal && currentNode.transitions.length === 0) {
    return {
      allowed: false,
      code: 'TRANSITION_FROM_TERMINAL_STATE',
      reason: `Cannot dispatch event "${request.event}" from terminal state "${session.currentState}"`,
    };
  }

  const matchingTransitions = currentNode.transitions.filter((t) => t.event === request.event);
  if (matchingTransitions.length === 0) {
    return {
      allowed: false,
      code: 'ILLEGAL_TRANSITION',
      reason: `Event "${request.event}" is not allowed from state "${session.currentState}"`,
    };
  }

  const payload = request.payload ?? {};
  const reservedKeys = findReservedContextKeys(payload);
  const nonOperatorReservedKeys = reservedKeys.filter((key) => key !== 'operatorId');
  const hasOperatorIdInPayload = reservedKeys.includes('operatorId');
  if (
    nonOperatorReservedKeys.length > 0 ||
    (hasOperatorIdInPayload &&
      !matchingTransitions.some((candidate) => transitionHasAssignOperator(workflow, candidate)))
  ) {
    return {
      allowed: false,
      code: 'INVALID_TRANSITION_PAYLOAD',
      reason: `Payload for event "${request.event}" contains server-managed fields: ${reservedKeys.join(', ')}`,
    };
  }
  const guardContext = buildGuardContext(session, request.actor, payload, request.timestamp);

  let firstFailure: { code: WorkflowErrorCode; reason: string } | null = null;
  let roleMatchedFailure: { code: WorkflowErrorCode; reason: string } | null = null;

  for (const candidate of matchingTransitions) {
    if (!candidate.allowedActors.includes(request.actor.role)) {
      if (!firstFailure) {
        firstFailure = {
          code: 'UNAUTHORIZED_ACTOR',
          reason: `Actor role "${request.actor.role}" is not permitted to trigger "${request.event}" from "${session.currentState}" (allowed: ${candidate.allowedActors.join(', ')})`,
        };
      }
      continue;
    }

    if (hasOperatorIdInPayload && !transitionHasAssignOperator(workflow, candidate)) {
      const failure = {
        code: 'INVALID_TRANSITION_PAYLOAD' as const,
        reason: `Payload for event "${request.event}" contains server-managed fields: operatorId`,
      };
      roleMatchedFailure ??= failure;
      firstFailure ??= failure;
      continue;
    }

    if (candidate.payloadSchema) {
      const validation = validateAgainstJsonSchema(
        normalizePayloadSchema(candidate.payloadSchema),
        payloadForSchemaCheck(workflow, candidate, payload),
      );
      if (!validation.valid) {
        const summary = validation.errors
          .map((e) => `${e.path || 'payload'}: ${e.message}`)
          .join('; ');
        const failure = {
          code: 'INVALID_TRANSITION_PAYLOAD' as const,
          reason: `Invalid payload for event "${request.event}": ${summary}`,
        };
        roleMatchedFailure ??= failure;
        firstFailure ??= failure;
        continue;
      }
    }

    if (candidate.guard) {
      const guardResult = evaluateConditionGroup(candidate.guard, guardContext);
      if (!guardResult.matched) {
        const failure = {
          code: 'GUARD_FAILED' as const,
          reason: `Guard condition failed for event "${request.event}" from state "${session.currentState}"`,
        };
        roleMatchedFailure ??= failure;
        firstFailure ??= failure;
        continue;
      }
    }

    return { allowed: true, transition: candidate };
  }

  const chosenFailure = roleMatchedFailure ?? firstFailure;
  return {
    allowed: false,
    code: chosenFailure?.code ?? 'ILLEGAL_TRANSITION',
    reason:
      chosenFailure?.reason ??
      `No transition matched event "${request.event}" from state "${session.currentState}"`,
  };
}

export function getAvailableTransitions(
  workflow: CheckoutWorkflow,
  session: CheckoutSession,
  actor: WorkflowActor,
  payload?: Record<string, unknown>,
  timestamp?: string,
): WorkflowTransition[] {
  const currentNode = workflow.states[session.currentState];
  if (!currentNode || (currentNode.terminal && currentNode.transitions.length === 0)) {
    return [];
  }

  if (payload !== undefined) {
    const reservedKeys = findReservedContextKeys(payload);
    if (reservedKeys.some((key) => key !== 'operatorId')) {
      return [];
    }
  }

  const hasOperatorIdInPayload = payload !== undefined && Object.hasOwn(payload, 'operatorId');
  const guardContext = buildGuardContext(session, actor, payload ?? {}, timestamp);

  return currentNode.transitions.filter((transition) => {
    if (!transition.allowedActors.includes(actor.role)) {
      return false;
    }
    if (hasOperatorIdInPayload && !transitionHasAssignOperator(workflow, transition)) {
      return false;
    }
    if (transition.payloadSchema && payload !== undefined) {
      const validPayload = validateAgainstJsonSchema(
        normalizePayloadSchema(transition.payloadSchema),
        payloadForSchemaCheck(workflow, transition, payload),
      );
      if (!validPayload.valid) {
        return false;
      }
    }
    if (transition.guard) {
      return evaluateConditionGroup(transition.guard, guardContext).matched;
    }
    return true;
  });
}

export function transitionSession(
  workflow: CheckoutWorkflow,
  session: CheckoutSession,
  request: TransitionRequest,
): TransitionResult {
  if (request.clientTimestamp !== undefined) {
    const parsedClientTs = ClientTimestampSchema.safeParse(request.clientTimestamp);
    if (!parsedClientTs.success) {
      throw new KinetikValidationError(
        'Invalid clientTimestamp: expected ISO-8601 date-time string with timezone offset',
        parsedClientTs.error.issues.map((issue) => ({
          path: 'clientTimestamp',
          message: issue.message,
          code: issue.code,
        })),
      );
    }
  }

  // Idempotent replay: if this key was already processed, return the current session without re-emitting effects.
  if (request.idempotencyKey && session.processedIdempotencyKeys.includes(request.idempotencyKey)) {
    const previousEntry = session.history.find(
      (entry) => entry.idempotencyKey === request.idempotencyKey,
    );
    const prevNode = previousEntry ? workflow.states[previousEntry.fromState] : undefined;
    const matchedTransition = prevNode?.transitions.find(
      (t) => t.event === previousEntry?.event && t.target === previousEntry.toState,
    );

    if (matchedTransition) {
      return {
        session,
        transition: matchedTransition,
        effectsToExecute: [],
        replayed: true,
      };
    }

    const fallbackNode = workflow.states[session.currentState];
    const fallbackTransition = fallbackNode?.transitions[0] ?? {
      event: previousEntry?.event ?? request.event,
      target: session.currentState,
      allowedActors: [request.actor.role],
    };

    return {
      session,
      transition: fallbackTransition,
      effectsToExecute: [],
      replayed: true,
    };
  }

  const check = canTransition(workflow, session, request);
  if (!check.allowed) {
    throw new KinetikWorkflowError(check.code, check.reason, {
      fromState: session.currentState,
      event: request.event,
      actorRole: request.actor.role,
    });
  }

  const { transition } = check;
  const fromNode = workflow.states[session.currentState];
  const targetNode = workflow.states[transition.target];

  if (!fromNode || !targetNode) {
    throw new KinetikWorkflowError(
      'INVALID_WORKFLOW',
      `Transition target "${transition.target}" does not exist in workflow "${workflow.id}"`,
      { fromState: session.currentState, event: request.event, actorRole: request.actor.role },
    );
  }

  const effectsToExecute: WorkflowEffect[] = [
    ...(fromNode.onExitEffects ?? []),
    ...(transition.effects ?? []),
    ...(targetNode.onEnterEffects ?? []),
  ];

  const payload = request.payload ?? {};
  const nextContext: Record<string, unknown> = {
    ...session.context,
    ...pickContextPayload(payload, transition),
  };

  const historyEntry: TransitionHistoryEntry = {
    event: request.event,
    fromState: session.currentState,
    toState: transition.target,
    actor: request.actor,
    timestamp: request.timestamp,
    ...(request.clientTimestamp !== undefined ? { clientTimestamp: request.clientTimestamp } : {}),
    ...(request.clientTimestamp !== undefined && request.clientTimestampSkewed
      ? { clientTimestampSkewed: true }
      : {}),
    idempotencyKey: request.idempotencyKey,
    payload: Object.keys(payload).length > 0 ? payload : undefined,
    effectsEmitted: effectsToExecute,
  };

  const nextIdempotencyKeys = request.idempotencyKey
    ? [...session.processedIdempotencyKeys, request.idempotencyKey]
    : [...session.processedIdempotencyKeys];

  const stateTimeoutAt = targetNode.timeout
    ? computeStateTimeoutAt(request.timestamp, targetNode.timeout.afterSeconds)
    : null;

  const nextSession: CheckoutSession = {
    ...session,
    currentState: transition.target,
    status: targetNode.terminal ? 'completed' : 'active',
    stateEnteredAt: request.timestamp,
    stateTimeoutAt,
    context: nextContext,
    history: [...session.history, historyEntry],
    processedIdempotencyKeys: nextIdempotencyKeys,
    updatedAt: request.timestamp,
  };

  return {
    session: nextSession,
    transition,
    effectsToExecute,
    replayed: false,
  };
}

export const WorkflowEngine = {
  validateWorkflow,
  safeValidateWorkflow,
  validateStoredWorkflow,
  safeValidateStoredWorkflow,
  createSession: createCheckoutSession,
  canTransition,
  getAvailableTransitions,
  transition: transitionSession,
} as const;
