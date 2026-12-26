import { z } from 'zod';
import { ConditionGroupSchema } from '../pricing/schema';
import { JsonSchemaObjectSchema, validateAgainstJsonSchema } from '../primitives/json-schema';
import { CurrencyCodeSchema } from '../primitives/money';

export const WorkflowActorRoleSchema = z.enum(['customer', 'operator', 'system', 'admin']);

export type WorkflowActorRole = z.infer<typeof WorkflowActorRoleSchema>;

export const WorkflowEffectTypeSchema = z.enum([
  'CREATE_PAYMENT_HOLD',
  'CAPTURE_PAYMENT',
  'COLLECT_PAYMENT_SHORTFALL',
  'RELEASE_PAYMENT_HOLD',
  'APPLY_CANCELLATION_POLICY',
  'REFUND_PAYMENT',
  'EMIT_DISPATCH_EVENT',
  'ASSIGN_OPERATOR',
  'UNASSIGN_OPERATOR',
  'RECALCULATE_FINAL_QUOTE',
  'RESERVE_INVENTORY',
  'RELEASE_INVENTORY',
  'COMMIT_INVENTORY',
  'SEND_NOTIFICATION',
  'CUSTOM',
]);

export type WorkflowEffectType = z.infer<typeof WorkflowEffectTypeSchema>;

export const WorkflowEffectSchema = z.object({
  type: WorkflowEffectTypeSchema,
  params: z.record(z.string(), z.unknown()).optional(),
});

export type WorkflowEffect = z.infer<typeof WorkflowEffectSchema>;

const BuiltInEffectParamsSchemas: Partial<Record<WorkflowEffectType, z.ZodObject<z.ZodRawShape>>> =
  {
    CREATE_PAYMENT_HOLD: z
      .object({
        holdBufferPercent: z.number().finite().min(0).max(500).optional(),
        autoProvisionCustomer: z.boolean().optional(),
      })
      .strict(),
    CAPTURE_PAYMENT: z
      .object({
        autoProvisionCustomer: z.boolean().optional(),
      })
      .strict(),
    COLLECT_PAYMENT_SHORTFALL: z
      .object({
        onFailure: z.enum(['fail', 'record_shortfall']).optional(),
        onRequiresAction: z.enum(['wait', 'record_shortfall']).optional(),
        requiresActionTimeoutSeconds: z.number().finite().positive().optional(),
        autoProvisionCustomer: z.boolean().optional(),
      })
      .strict(),
    RELEASE_PAYMENT_HOLD: z
      .object({
        reason: z.string().min(1).optional(),
      })
      .strict(),
    APPLY_CANCELLATION_POLICY: z
      .object({
        mode: z.enum(['cancel', 'no_show']).optional(),
        chargeActors: z.array(WorkflowActorRoleSchema).optional(),
        referenceState: z.string().min(1).optional(),
        freeWindowSeconds: z.number().int().min(0).optional(),
        feeMinor: z.number().int().min(0).optional(),
        noShowFeeMinor: z.number().int().min(0).optional(),
        noShowWaitSeconds: z.number().int().min(0).optional(),
        onEarlyNoShow: z.enum(['release', 'reject']).optional(),
        waitTimeSource: z.enum(['server', 'client_bounded']).optional(),
        maxClockDriftSeconds: z.number().int().min(0).max(300).optional(),
        reason: z.string().min(1).optional(),
      })
      .strict(),
    REFUND_PAYMENT: z
      .object({
        amountMinor: z.number().int().positive().optional(),
        reason: z.string().min(1).optional(),
      })
      .strict(),
    ASSIGN_OPERATOR: z
      .object({
        operatorId: z.string().min(1).optional(),
        allowReassign: z.boolean().optional(),
      })
      .strict(),
    UNASSIGN_OPERATOR: z.object({}).strict(),
    RECALCULATE_FINAL_QUOTE: z
      .object({
        allowOperatorMetrics: z.boolean().optional(),
        enforceEligibility: z.boolean().optional(),
        metadata: z.record(z.string(), z.unknown()).optional(),
      })
      .strict(),
    RESERVE_INVENTORY: z
      .object({
        ttlSeconds: z.number().int().min(0).optional(),
        slotStart: z.string().min(1).optional(),
      })
      .strict(),
    RELEASE_INVENTORY: z.object({}).strict(),
    COMMIT_INVENTORY: z.object({}).strict(),
  };

/**
 * Param keys accepted by a closed built-in effect, or `undefined` for the open effect types
 * (`EMIT_DISPATCH_EVENT`, `SEND_NOTIFICATION`, `CUSTOM`), whose params are not validated.
 * An empty array means the effect accepts no params.
 */
export function getBuiltInEffectParamKeys(type: WorkflowEffectType): string[] | undefined {
  const schema = Object.hasOwn(BuiltInEffectParamsSchemas, type)
    ? BuiltInEffectParamsSchemas[type]
    : undefined;
  return schema ? Object.keys(schema.shape) : undefined;
}

function describeAllowedEffectParams(type: WorkflowEffectType): string {
  const keys = getBuiltInEffectParamKeys(type) ?? [];
  return keys.length > 0
    ? `Allowed params: ${keys.join(', ')}.`
    : `Effect "${type}" accepts no params.`;
}

function validateWorkflowEffects(
  effects: WorkflowEffect[] | undefined,
  basePath: string,
  states: Record<string, WorkflowStateNode>,
  issues: WorkflowGraphIssue[],
): void {
  if (!effects) {
    return;
  }

  for (let i = 0; i < effects.length; i += 1) {
    const effect = effects[i];
    if (!effect) {
      continue;
    }

    const effectPath = `${basePath}[${i}]`;
    const paramsSchema = Object.hasOwn(BuiltInEffectParamsSchemas, effect.type)
      ? BuiltInEffectParamsSchemas[effect.type]
      : undefined;

    if (paramsSchema) {
      const paramsToValidate = effect.params === undefined ? {} : effect.params;
      const parsed = paramsSchema.safeParse(paramsToValidate);
      if (!parsed.success) {
        for (const zodIssue of parsed.error.issues) {
          if (
            zodIssue.code === 'unrecognized_keys' &&
            'keys' in zodIssue &&
            Array.isArray(zodIssue.keys) &&
            zodIssue.keys.length > 0
          ) {
            for (const key of zodIssue.keys) {
              issues.push({
                path: `${effectPath}.params.${String(key)}`,
                code: 'INVALID_EFFECT_PARAMS',
                message: `Effect "${effect.type}" has unrecognized param "${String(key)}". ${describeAllowedEffectParams(effect.type)}`,
              });
            }
          } else {
            const subPath =
              zodIssue.path.length > 0 ? `.${zodIssue.path.map(String).join('.')}` : '';
            issues.push({
              path: `${effectPath}.params${subPath}`,
              code: 'INVALID_EFFECT_PARAMS',
              message: `Effect "${effect.type}" has invalid params: ${zodIssue.message}`,
            });
          }
        }
      }
    }

    if (
      effect.type === 'APPLY_CANCELLATION_POLICY' &&
      effect.params !== undefined &&
      typeof effect.params.referenceState === 'string' &&
      effect.params.referenceState.length > 0 &&
      !Object.hasOwn(states, effect.params.referenceState)
    ) {
      issues.push({
        path: `${effectPath}.params.referenceState`,
        code: 'UNKNOWN_EFFECT_REFERENCE_STATE',
        message: `Effect "APPLY_CANCELLATION_POLICY" referenceState "${effect.params.referenceState}" does not exist in states`,
      });
    }
  }
}

export const UiStepTypeSchema = z.enum([
  'collect_inputs',
  'payment_authorization',
  'awaiting_assignment',
  'live_fulfillment',
  'post_fulfillment',
  'receipt',
  'cancelled',
  'custom',
]);

export type UiStepType = z.infer<typeof UiStepTypeSchema>;

export const UiStepSchema = z.object({
  stepType: UiStepTypeSchema,
  title: z.string().optional(),
  description: z.string().optional(),
  inputSchema: JsonSchemaObjectSchema.optional(),
  metadata: z.record(z.string(), z.unknown()).optional(),
});

export type UiStep = z.infer<typeof UiStepSchema>;

export const WorkflowTransitionSchema = z.object({
  event: z.string().min(1),
  label: z.string().min(1).optional(),
  target: z.string().min(1),
  allowedActors: z.array(WorkflowActorRoleSchema).min(1),
  guard: ConditionGroupSchema.optional(),
  payloadSchema: JsonSchemaObjectSchema.optional(),
  effects: z.array(WorkflowEffectSchema).optional(),
  description: z.string().optional(),
});

export type WorkflowTransition = z.infer<typeof WorkflowTransitionSchema>;

export const WorkflowStateTimeoutSchema = z.object({
  afterSeconds: z.number().positive(),
  event: z.string().min(1),
  payload: z.record(z.string(), z.unknown()).optional(),
});

export type WorkflowStateTimeout = z.infer<typeof WorkflowStateTimeoutSchema>;

export const WorkflowStateNodeSchema = z.object({
  id: z.string().min(1),
  label: z.string().min(1),
  terminal: z.boolean().default(false),
  uiStepSchema: UiStepSchema,
  onEnterEffects: z.array(WorkflowEffectSchema).optional(),
  onExitEffects: z.array(WorkflowEffectSchema).optional(),
  transitions: z.array(WorkflowTransitionSchema).default([]),
  timeout: WorkflowStateTimeoutSchema.optional(),
});

export type WorkflowStateNode = z.infer<typeof WorkflowStateNodeSchema>;

export interface WorkflowGraphIssue {
  path: string;
  message: string;
  code: string;
}

export interface ValidateWorkflowGraphOptions {
  /**
   * `'publish'` (default) runs every rule. `'structural'` skips the publish-time rules, for
   * re-checking a workflow version that is already stored.
   */
  rules?: 'publish' | 'structural';
}

function transitionHasAssignOperator(
  workflow: { states: Record<string, WorkflowStateNode> },
  transition: WorkflowTransition,
): boolean {
  if (transition.effects?.some((effect) => effect.type === 'ASSIGN_OPERATOR')) {
    return true;
  }
  const targetNode = workflow.states[transition.target];
  return Boolean(targetNode?.onEnterEffects?.some((effect) => effect.type === 'ASSIGN_OPERATOR'));
}

export const AMBIGUOUS_REFUND_PAYLOAD_KEYS = [
  'amountMinor',
  'amount',
  'refundAmount',
  'refundMinor',
] as const;

/** Payload key `REFUND_PAYMENT` reads a partial refund amount from. */
export const REFUND_AMOUNT_PAYLOAD_KEY = 'refundAmountMinor';

/**
 * Payload keys `RECALCULATE_FINAL_QUOTE` reads metered usage from. Any other name is ignored and
 * the customer is charged the estimate.
 */
export const OPERATOR_METRICS_PAYLOAD_KEYS = [
  'actualDistanceMiles',
  'actualDurationMinutes',
  'actualMetrics',
] as const;

const AMBIGUOUS_REFUND_PAYLOAD_KEY_SET: ReadonlySet<string> = new Set(
  AMBIGUOUS_REFUND_PAYLOAD_KEYS,
);

function declaresNumericType(property: unknown): boolean {
  if (typeof property !== 'object' || property === null) {
    return false;
  }
  const type = (property as { type?: unknown }).type;
  const types = Array.isArray(type) ? type : [type];
  return types.some((entry) => entry === 'number' || entry === 'integer');
}

/**
 * Publish-time rule: a transition that invokes REFUND_PAYMENT must not take a number in its
 * payload unless it also declares `refundAmountMinor`, because any other amount is ignored and
 * the whole charge is refunded.
 */
function collectRefundPayloadIssues(
  workflow: { states: Record<string, WorkflowStateNode> },
  stateKey: string,
  transitionIndex: number,
  transition: WorkflowTransition,
  issues: WorkflowGraphIssue[],
): void {
  if (!transitionHasRefundPayment(workflow, transition)) {
    return;
  }
  const properties = transition.payloadSchema?.properties;
  if (!properties || Object.hasOwn(properties, REFUND_AMOUNT_PAYLOAD_KEY)) {
    return;
  }
  for (const badKey of Object.keys(properties)) {
    if (AMBIGUOUS_REFUND_PAYLOAD_KEY_SET.has(badKey) || declaresNumericType(properties[badKey])) {
      issues.push({
        path: `states.${stateKey}.transitions[${transitionIndex}].payloadSchema.properties.${badKey}`,
        code: 'REFUND_PAYLOAD_AMOUNT_KEY',
        message: `Transition "${transition.event}" invokes REFUND_PAYMENT and declares payloadSchema property "${badKey}", which is ignored at runtime and would issue a full refund. Use "refundAmountMinor" instead.`,
      });
    }
  }
}

/**
 * Issues from the publish-time rules only (currently `REFUND_PAYLOAD_AMOUNT_KEY`). Stored
 * workflow versions are not rejected for these, so use this to report versions that were stored
 * before a rule existed.
 */
export function auditWorkflowPublishRules(workflow: {
  states: Record<string, WorkflowStateNode>;
}): WorkflowGraphIssue[] {
  const issues: WorkflowGraphIssue[] = [];
  for (const key of Object.keys(workflow.states)) {
    const transitions = workflow.states[key]?.transitions ?? [];
    for (let i = 0; i < transitions.length; i += 1) {
      const transition = transitions[i];
      if (transition) {
        collectRefundPayloadIssues(workflow, key, i, transition, issues);
      }
    }
  }
  return issues;
}

/**
 * Non-fatal warnings for transitions that run `RECALCULATE_FINAL_QUOTE` with
 * `allowOperatorMetrics: true` (in the transition's effects, the source state's onExitEffects or
 * the target state's onEnterEffects) and declare a payloadSchema with none of
 * `OPERATOR_METRICS_PAYLOAD_KEYS`: whatever the operator reports there is ignored.
 */
export function findOperatorMetricsPayloadWarnings(workflow: {
  states: Record<string, WorkflowStateNode>;
}): WorkflowGraphIssue[] {
  const warnings: WorkflowGraphIssue[] = [];
  const allowsOperatorMetrics = (effects: WorkflowEffect[] | undefined): boolean =>
    Boolean(
      effects?.some(
        (effect) =>
          effect.type === 'RECALCULATE_FINAL_QUOTE' && effect.params?.allowOperatorMetrics === true,
      ),
    );
  for (const key of Object.keys(workflow.states)) {
    const node = workflow.states[key];
    const transitions = node?.transitions ?? [];
    for (let i = 0; i < transitions.length; i += 1) {
      const transition = transitions[i];
      const properties = transition?.payloadSchema?.properties;
      if (!transition || !properties) {
        continue;
      }
      const targetNode = Object.hasOwn(workflow.states, transition.target)
        ? workflow.states[transition.target]
        : undefined;
      if (
        !allowsOperatorMetrics(transition.effects) &&
        !allowsOperatorMetrics(node?.onExitEffects) &&
        !allowsOperatorMetrics(targetNode?.onEnterEffects)
      ) {
        continue;
      }
      if (OPERATOR_METRICS_PAYLOAD_KEYS.some((name) => Object.hasOwn(properties, name))) {
        continue;
      }
      warnings.push({
        path: `states.${key}.transitions[${i}].payloadSchema.properties`,
        code: 'OPERATOR_METRICS_PAYLOAD_KEYS',
        message: `Transition "${transition.event}" runs RECALCULATE_FINAL_QUOTE with allowOperatorMetrics but its payloadSchema declares none of ${OPERATOR_METRICS_PAYLOAD_KEYS.join(', ')}. Metered usage under any other name is ignored and the estimate is charged.`,
      });
    }
  }
  return warnings;
}

export function transitionHasRefundPayment(
  workflow: { states: Record<string, WorkflowStateNode> },
  transition: WorkflowTransition,
): boolean {
  if (transition.effects?.some((effect) => effect.type === 'REFUND_PAYMENT')) {
    return true;
  }
  if (!Object.hasOwn(workflow.states, transition.target)) {
    return false;
  }
  const targetNode = workflow.states[transition.target];
  return Boolean(targetNode?.onEnterEffects?.some((effect) => effect.type === 'REFUND_PAYMENT'));
}

/**
 * Validates a checkout workflow state graph. Rules 1-10 are structural and always run. Rule 11 is
 * a publish-time rule: it runs by default, and is skipped with `{ rules: 'structural' }`, which is
 * how an already stored workflow version is re-checked so that a rule added later cannot stop the
 * sessions that use it (see `auditWorkflowPublishRules`).
 *
 * 1. initialState exists in states
 * 2. each states record key matches its node.id
 * 3. every transition target exists in states
 * 4. at least one terminal state exists
 * 5. terminal states may only transition to other terminal states
 * 6. non-terminal states have at least one outgoing transition
 * 7. all states are reachable from initialState (forward BFS)
 * 8. every non-terminal state can reach at least one terminal state (reverse BFS)
 * 9. built-in effect params match their strict schemas across onEnterEffects, onExitEffects, and transitions
 * 10. APPLY_CANCELLATION_POLICY.params.referenceState (when provided) exists in states
 * 11. transitions invoking REFUND_PAYMENT (directly or via target onEnterEffects) do not declare a
 *     number/integer payload property (or one of AMBIGUOUS_REFUND_PAYLOAD_KEYS) without refundAmountMinor
 */
export function validateWorkflowGraph(
  workflow: {
    initialState: string;
    states: Record<string, WorkflowStateNode>;
  },
  options: ValidateWorkflowGraphOptions = {},
): WorkflowGraphIssue[] {
  const includePublishRules = options.rules !== 'structural';
  const issues: WorkflowGraphIssue[] = [];
  const stateKeys = Object.keys(workflow.states);

  if (!Object.hasOwn(workflow.states, workflow.initialState)) {
    issues.push({
      path: 'initialState',
      code: 'MISSING_INITIAL_STATE',
      message: `Initial state "${workflow.initialState}" does not exist in states`,
    });
  }

  const terminalStates: string[] = [];
  const reverseAdj = new Map<string, string[]>();
  for (const key of stateKeys) {
    reverseAdj.set(key, []);
  }

  for (const key of stateKeys) {
    const node = workflow.states[key];
    if (!node) {
      continue;
    }

    if (node.id !== key) {
      issues.push({
        path: `states.${key}.id`,
        code: 'STATE_KEY_MISMATCH',
        message: `State key "${key}" does not match node id "${node.id}"`,
      });
    }

    validateWorkflowEffects(
      node.onEnterEffects,
      `states.${key}.onEnterEffects`,
      workflow.states,
      issues,
    );
    validateWorkflowEffects(
      node.onExitEffects,
      `states.${key}.onExitEffects`,
      workflow.states,
      issues,
    );

    if (node.terminal) {
      terminalStates.push(key);
    } else if (node.transitions.length === 0) {
      issues.push({
        path: `states.${key}.transitions`,
        code: 'NON_TERMINAL_NO_TRANSITIONS',
        message: `Non-terminal state "${key}" must define at least one outgoing transition`,
      });
    }

    if (node.timeout) {
      const systemTimeoutTransitions = node.transitions.filter(
        (t) => t.event === node.timeout?.event && t.allowedActors.includes('system'),
      );
      if (systemTimeoutTransitions.length === 0) {
        issues.push({
          path: `states.${key}.timeout.event`,
          code: 'INVALID_TIMEOUT_EVENT',
          message: `State "${key}" timeout event "${node.timeout.event}" must match a transition on "${key}" whose allowedActors includes "system"`,
        });
      } else {
        const timeoutPayload = node.timeout.payload ?? {};
        const reservedKeys = findReservedContextKeys(timeoutPayload);
        const nonOperatorReservedKeys = reservedKeys.filter((k) => k !== 'operatorId');
        const hasOperatorId = reservedKeys.includes('operatorId');

        const eligibleTransitions = systemTimeoutTransitions.filter(
          (candidate) =>
            nonOperatorReservedKeys.length === 0 &&
            (!hasOperatorId || transitionHasAssignOperator(workflow, candidate)),
        );

        if (eligibleTransitions.length === 0) {
          issues.push({
            path: `states.${key}.timeout.payload`,
            code: 'INVALID_TIMEOUT_PAYLOAD',
            message: `State "${key}" timeout payload contains server-managed fields: ${reservedKeys.join(', ')}`,
          });
        } else {
          let firstSchemaSummary: string | null = null;
          const acceptedByAny = eligibleTransitions.some((candidate) => {
            if (!candidate.payloadSchema) {
              return true;
            }
            const schema =
              candidate.payloadSchema.properties &&
              candidate.payloadSchema.additionalProperties === undefined
                ? { ...candidate.payloadSchema, additionalProperties: false }
                : candidate.payloadSchema;
            const validation = validateAgainstJsonSchema(schema, timeoutPayload);
            if (!validation.valid && firstSchemaSummary === null) {
              firstSchemaSummary = validation.errors
                .map((e) => `${e.path || 'payload'}: ${e.message}`)
                .join('; ');
            }
            return validation.valid;
          });

          if (!acceptedByAny) {
            issues.push({
              path: `states.${key}.timeout.payload`,
              code: 'INVALID_TIMEOUT_PAYLOAD',
              message: `State "${key}" timeout payload does not satisfy payloadSchema for event "${node.timeout.event}": ${firstSchemaSummary ?? 'validation failed'}`,
            });
          }
        }
      }
    }

    for (let i = 0; i < node.transitions.length; i += 1) {
      const transition = node.transitions[i];
      if (!transition) {
        continue;
      }
      validateWorkflowEffects(
        transition.effects,
        `states.${key}.transitions[${i}].effects`,
        workflow.states,
        issues,
      );
      if (includePublishRules) {
        collectRefundPayloadIssues(workflow, key, i, transition, issues);
      }
      if (!Object.hasOwn(workflow.states, transition.target)) {
        issues.push({
          path: `states.${key}.transitions.${i}.target`,
          code: 'DANGLING_TARGET',
          message: `Transition "${transition.event}" from "${key}" targets unknown state "${transition.target}"`,
        });
      } else {
        reverseAdj.get(transition.target)?.push(key);
        const targetNode = workflow.states[transition.target];
        if (node.terminal && targetNode && !targetNode.terminal) {
          issues.push({
            path: `states.${key}.transitions.${i}.target`,
            code: 'TERMINAL_TO_NON_TERMINAL',
            message: `Terminal state "${key}" cannot transition to non-terminal state "${transition.target}"`,
          });
        }
      }
    }
  }

  if (terminalStates.length === 0) {
    issues.push({
      path: 'states',
      code: 'NO_TERMINAL_STATE',
      message: 'Workflow must define at least one terminal state',
    });
  }

  // Forward BFS reachability from initialState
  if (Object.hasOwn(workflow.states, workflow.initialState)) {
    const reachable = new Set<string>();
    const queue: string[] = [workflow.initialState];
    reachable.add(workflow.initialState);

    while (queue.length > 0) {
      const current = queue.shift();
      if (current === undefined) {
        break;
      }
      const node = workflow.states[current];
      if (!node) {
        continue;
      }
      for (const transition of node.transitions) {
        if (
          Object.hasOwn(workflow.states, transition.target) &&
          !reachable.has(transition.target)
        ) {
          reachable.add(transition.target);
          queue.push(transition.target);
        }
      }
    }

    for (const key of stateKeys) {
      if (!reachable.has(key)) {
        issues.push({
          path: `states.${key}`,
          code: 'UNREACHABLE_STATE',
          message: `State "${key}" is not reachable from initial state "${workflow.initialState}"`,
        });
      }
    }
  }

  // Reverse BFS from all terminal states to ensure no inescapable loops exist
  if (terminalStates.length > 0) {
    const canReachTerminal = new Set<string>(terminalStates);
    const revQueue: string[] = [...terminalStates];

    while (revQueue.length > 0) {
      const current = revQueue.shift();
      if (current === undefined) {
        break;
      }
      const parents = reverseAdj.get(current) ?? [];
      for (const parent of parents) {
        if (!canReachTerminal.has(parent)) {
          canReachTerminal.add(parent);
          revQueue.push(parent);
        }
      }
    }

    for (const key of stateKeys) {
      if (!canReachTerminal.has(key)) {
        issues.push({
          path: `states.${key}`,
          code: 'INESCAPABLE_LOOP',
          message: `State "${key}" cannot reach any terminal state`,
        });
      }
    }
  }

  return issues;
}

const CheckoutWorkflowObjectSchema = z.object({
  id: z.string().min(1),
  tenantId: z.string().min(1),
  name: z.string().min(1),
  version: z.number().int().positive().default(1),
  initialState: z.string().min(1),
  initialContextSchema: JsonSchemaObjectSchema.optional(),
  states: z.record(z.string(), WorkflowStateNodeSchema),
  metadata: z.record(z.string(), z.unknown()).optional(),
  createdAt: z.string().min(1).optional(),
  createdBy: z.string().min(1).optional(),
});

function refineWorkflowGraph(rules: 'publish' | 'structural') {
  return (workflow: z.infer<typeof CheckoutWorkflowObjectSchema>, ctx: z.RefinementCtx): void => {
    for (const issue of validateWorkflowGraph(workflow, { rules })) {
      ctx.addIssue({
        code: 'custom',
        path: issue.path.split('.'),
        message: issue.message,
        params: { kinetikCode: issue.code },
      });
    }
  };
}

export const CheckoutWorkflowSchema = CheckoutWorkflowObjectSchema.superRefine(
  refineWorkflowGraph('publish'),
);

/**
 * Same shape as `CheckoutWorkflowSchema`, checked with the structural rules only. For workflow
 * versions read back from storage: they were accepted when published and stay usable.
 */
export const StoredCheckoutWorkflowSchema = CheckoutWorkflowObjectSchema.superRefine(
  refineWorkflowGraph('structural'),
);

export type CheckoutWorkflow = z.infer<typeof CheckoutWorkflowSchema>;

export const WorkflowActorSchema = z.object({
  id: z.string().min(1),
  role: WorkflowActorRoleSchema,
  metadata: z.record(z.string(), z.unknown()).optional(),
});

export type WorkflowActor = z.infer<typeof WorkflowActorSchema>;

export const ClientTimestampSchema = z.string().datetime({ offset: true });

export const TransitionHistoryEntrySchema = z.object({
  event: z.string().min(1),
  fromState: z.string().min(1),
  toState: z.string().min(1),
  actor: WorkflowActorSchema,
  timestamp: z.string().min(1),
  clientTimestamp: ClientTimestampSchema.optional(),
  clientTimestampSkewed: z.boolean().optional(),
  idempotencyKey: z.string().min(1).optional(),
  payload: z.record(z.string(), z.unknown()).optional(),
  effectsEmitted: z.array(WorkflowEffectSchema),
});

export type TransitionHistoryEntry = z.infer<typeof TransitionHistoryEntrySchema>;

/**
 * Context keys that only the server may write. They decide how much is charged and which payment
 * intent is acted on, so they are never accepted from an event payload or a client's initialContext.
 */
export const RESERVED_CONTEXT_KEYS = [
  'paymentIntentId',
  'paymentStatus',
  'authorizedAmountMinor',
  'capturedAmountMinor',
  'refundedAmountMinor',
  'cancellationFeeMinor',
  'cancellationFeeBasis',
  'paymentShortfallMinor',
  'currency',
  'quotedSubtotalMinor',
  'quotedTotalMinor',
  'finalQuote',
  'finalMetrics',
  'finalRecalculatedAt',
  'finalSubtotalMinor',
  'finalTotalMinor',
  'finalChargeMinor',
  'inventoryReserved',
  'inventoryReservedUntil',
  'paymentCustomerId',
  'paymentIntents',
  'operatorId',
] as const;

export function findReservedContextKeys(input: Record<string, unknown>): string[] {
  return RESERVED_CONTEXT_KEYS.filter((key) => Object.hasOwn(input, key));
}

export const SessionPaymentKindSchema = z.enum(['hold', 'direct', 'shortfall']);

export type SessionPaymentKind = z.infer<typeof SessionPaymentKindSchema>;

export const SessionPaymentStatusSchema = z.enum([
  'requires_action',
  'processing',
  'authorized',
  'captured',
  'released',
  'refunded',
  'failed',
]);

export const SessionPaymentEntrySchema = z.object({
  paymentIntentId: z.string().min(1),
  kind: SessionPaymentKindSchema,
  status: SessionPaymentStatusSchema,
  currency: CurrencyCodeSchema,
  authorizedAmountMinor: z.number().int().min(0),
  capturedAmountMinor: z.number().int().min(0),
  refundedAmountMinor: z.number().int().min(0),
  paymentMethodId: z.string().min(1).optional(),
  createdAt: z.string().min(1),
  updatedAt: z.string().min(1),
});

export type SessionPaymentEntry = z.infer<typeof SessionPaymentEntrySchema>;

export const SessionTelemetrySnapshotSchema = z.object({
  timestamp: z.string().min(1),
  clientTimestamp: ClientTimestampSchema.optional(),
  clientTimestampSkewed: z.boolean().optional(),
  data: z.record(z.string(), z.unknown()),
});

export type SessionTelemetrySnapshot = z.infer<typeof SessionTelemetrySnapshotSchema>;

/**
 * Journal of a transition whose side effects have started but whose outcome is not committed yet.
 * It is persisted before any effect runs, so a crash or timeout can be resumed with the same
 * payment idempotency keys instead of charging again.
 */
export const PendingTransitionSchema = z.object({
  id: z.string().min(1),
  kind: z.enum(['create', 'event']),
  event: z.string().optional(),
  payload: z.record(z.string(), z.unknown()),
  actor: WorkflowActorSchema,
  /** Operator being claimed by an in-flight transition containing `ASSIGN_OPERATOR`. */
  claimingOperatorId: z.string().min(1).optional(),
  idempotencyKey: z.string().optional(),
  requestHash: z.string().optional(),
  startedAt: z.string().min(1),
  leaseExpiresAt: z.string().min(1),
  effects: z.array(WorkflowEffectSchema),
  nextEffectIndex: z.number().int().min(0),
  attempt: z.number().int().positive(),
  /** Whether the last attempt certainly failed, or may have taken effect at the provider. */
  lastFailure: z.enum(['definitive', 'indeterminate']).optional(),
  /** Set while the payment of the next effect waits for the customer to authenticate. */
  awaitingPayment: z
    .object({
      paymentIntentId: z.string().min(1),
      expiresAt: z.string().min(1).optional(),
      fallbackToShortfall: z.boolean().optional(),
    })
    .optional(),
  effectsExecuted: z.array(
    z.object({
      type: WorkflowEffectTypeSchema,
      status: z.enum(['executed', 'skipped']),
      details: z.record(z.string(), z.unknown()).optional(),
    }),
  ),
  /** Session fields to apply once every effect has completed. */
  outcome: z.object({
    currentState: z.string().min(1),
    status: z.enum(['active', 'completed']),
    operatorId: z.string().min(1).nullable().optional(),
    stateEnteredAt: z.string().min(1).optional(),
    stateTimeoutAt: z.string().min(1).nullable().optional(),
    latestTelemetry: SessionTelemetrySnapshotSchema.nullable().optional(),
    context: z.record(z.string(), z.unknown()),
    history: z.array(TransitionHistoryEntrySchema),
    processedIdempotencyKeys: z.array(z.string()),
    updatedAt: z.string().min(1),
  }),
});

export type PendingTransition = z.infer<typeof PendingTransitionSchema>;

export const SessionQuoteSummarySchema = z.object({
  id: z.string().min(1),
  productSlug: z.string().min(1),
  inputs: z.record(z.string(), z.unknown()),
  metrics: z.record(z.string(), z.unknown()).optional(),
  subtotalMinor: z.number().int(),
  totalMinor: z.number().int(),
  currency: CurrencyCodeSchema,
});

export type SessionQuoteSummary = z.infer<typeof SessionQuoteSummarySchema>;

export const SESSION_METADATA_KEY_REGEX = /^[A-Za-z0-9_.-]{1,64}$/;

export const FORBIDDEN_SESSION_METADATA_KEYS: ReadonlySet<string> = new Set([
  '__proto__',
  'constructor',
  'prototype',
]);

export const MAX_SESSION_METADATA_FILTER_ENTRIES = 20;

export function isValidSessionMetadataKey(key: string): boolean {
  return SESSION_METADATA_KEY_REGEX.test(key) && !FORBIDDEN_SESSION_METADATA_KEYS.has(key);
}

export const SessionMetadataValueSchema = z.union([z.string(), z.number().finite(), z.boolean()]);

export type SessionMetadataValue = z.infer<typeof SessionMetadataValueSchema>;

export const SessionMetadataSchema = z
  .custom<Record<string, SessionMetadataValue>>(
    (val) => {
      if (typeof val !== 'object' || val === null || Array.isArray(val)) {
        return false;
      }
      const proto = Object.getPrototypeOf(val);
      return proto === Object.prototype || proto === null;
    },
    { message: 'metadata must be a plain object' },
  )
  .superRefine((val, ctx) => {
    for (const key of Object.keys(val)) {
      if (FORBIDDEN_SESSION_METADATA_KEYS.has(key)) {
        ctx.addIssue({
          code: 'custom',
          path: [key],
          message: `Metadata key "${key}" is forbidden`,
        });
      } else if (!SESSION_METADATA_KEY_REGEX.test(key)) {
        ctx.addIssue({
          code: 'custom',
          path: [key],
          message: `Metadata key "${key}" must match ${SESSION_METADATA_KEY_REGEX.source}`,
        });
      }
      const parsedVal = SessionMetadataValueSchema.safeParse(val[key]);
      if (!parsedVal.success) {
        for (const issue of parsedVal.error.issues) {
          ctx.addIssue({
            code: 'custom',
            path: [key, ...issue.path],
            message: issue.message,
          });
        }
      }
    }
  });

export type SessionMetadata = Record<string, SessionMetadataValue>;

export const CheckoutSessionSchema = z.object({
  id: z.string().min(1),
  tenantId: z.string().min(1),
  workflowId: z.string().min(1),
  workflowVersion: z.number().int().positive(),
  productId: z.string().min(1),
  quoteId: z.string().min(1).optional(),
  /** Compact quote summary persisted at session creation for list/detail rendering without joins. */
  quoteSummary: SessionQuoteSummarySchema.optional(),
  /** User who owns this session. Customers can only access sessions they own. */
  customerId: z.string().min(1).optional(),
  /** Assigned operator (e.g. driver or courier) fulfilling this session. */
  operatorId: z.string().min(1).optional(),
  /** Incremented on every write; used for compare-and-swap. Absent means 0. */
  revision: z.number().int().min(0).optional(),
  pendingTransition: PendingTransitionSchema.optional(),
  currentState: z.string().min(1),
  status: z.enum(['active', 'completed']),
  /** Timestamp when the session entered `currentState`. */
  stateEnteredAt: z.string().min(1).optional(),
  /** ISO-8601 deadline when `currentState`'s declarative timeout becomes due, or null if none. */
  stateTimeoutAt: z.string().min(1).nullable().optional(),
  /** Most recent operator/driver telemetry ping persisted for snapshot and reload hydration. */
  latestTelemetry: SessionTelemetrySnapshotSchema.optional(),
  context: z.record(z.string(), z.unknown()),
  /** Back-office-writable primitive tags (`admin`/`system` only; `403 FORBIDDEN` for `customer`/`operator`) for filtering and reporting (e.g. `{ synthetic: true }`). Visible on session reads and snapshots to authorized viewers — MUST NOT be used to store secrets, fraud flags, or sensitive internal notes. */
  metadata: SessionMetadataSchema.optional(),
  history: z.array(TransitionHistoryEntrySchema),
  processedIdempotencyKeys: z.array(z.string()),
  createdAt: z.string().min(1),
  updatedAt: z.string().min(1),
});

export type CheckoutSession = z.infer<typeof CheckoutSessionSchema>;
