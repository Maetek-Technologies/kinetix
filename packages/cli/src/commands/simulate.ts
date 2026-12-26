import { readFileSync } from 'node:fs';
import path from 'node:path';
import {
  CartContextSchema,
  type CheckoutSession,
  EnvironmentContextSchema,
  KinetikError,
  KinetikValidationError,
  KinetikWorkflowError,
  type MonotonicityCheck,
  type Product,
  type QuoteResult,
  type RuleInvariantOptions,
  type RuleInvariantReport,
  type RuleInvariantScenario,
  type RuleRegressionReport,
  type ValidationIssue,
  type WorkflowActor,
  type WorkflowEffect,
  checkRuleInvariants,
  compareRuleSetRegression,
  createCheckoutSession,
  evaluatePricing,
  transitionSession,
  validateProduct,
  validateProductInputs,
  validateRuleSet,
  validateWorkflow,
} from '@maetek/kinetik-core';
import { z } from 'zod';
import { collectCustomEffectNames } from './validate';

const SimulationEventSchema = z.object({
  event: z.string().min(1),
  actor: z.object({
    id: z.string().min(1),
    role: z.enum(['customer', 'operator', 'admin', 'system']),
  }),
  payload: z.record(z.string(), z.unknown()).optional(),
  idempotencyKey: z.string().min(1).optional(),
  timestamp: z.string().min(1).optional(),
});

export const SimulationInputSchema = z.object({
  product: z.unknown(),
  ruleSet: z.unknown(),
  cart: z.unknown(),
  environment: z.unknown().optional(),
  workflow: z.unknown().optional(),
  registeredCustomEffects: z.array(z.string()).optional(),
  session: z
    .object({
      id: z.string().min(1).optional(),
      productId: z.string().min(1).optional(),
      quoteId: z.string().min(1).optional(),
      timestamp: z.string().min(1).optional(),
      initialContext: z.record(z.string(), z.unknown()).optional(),
    })
    .optional(),
  events: z.array(SimulationEventSchema).optional(),
});

export interface SimulatedTransitionStep {
  event: string;
  fromState: string;
  toState: string;
  effects: WorkflowEffect[];
}

export interface WorkflowSimulationSummary {
  initialState: string;
  finalState: string;
  operatorId?: string;
  steps: SimulatedTransitionStep[];
  requiredCustomEffects: string[];
  note?: string;
  error?: {
    event: string;
    code?: string;
    message: string;
  };
}

const SIMULATION_EFFECT_NOTE =
  'Payment, inventory, and custom effects are not executed in pure in-process simulation. Use `kinetik simulate --chaos` for full effect execution.';

export interface SimulateResult {
  ok: boolean;
  command: 'simulate';
  quote?: QuoteResult;
  workflowRun?: WorkflowSimulationSummary;
  invariants?: RuleInvariantReport;
  regression?: RuleRegressionReport;
  error?: {
    message: string;
    issues?: ValidationIssue[];
  };
}

export interface SimulateCommandOptions {
  cwd: string;
  inputPath: string;
  invariants?: boolean;
  candidatePath?: string;
  maxDeltaMinor?: number;
  maxDeltaPercent?: number;
}

function asNonEmptyString(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

function isBackOfficeRole(role: WorkflowActor['role']): boolean {
  return role === 'admin' || role === 'system';
}

function formatSimulationError(error: unknown): { message: string; issues?: ValidationIssue[] } {
  if (error instanceof KinetikValidationError) {
    const issueSummary = error.issues
      .map(
        (issue) => `${issue.code ?? 'VALIDATION_ERROR'} (${issue.path || '$'}): ${issue.message}`,
      )
      .join('; ');
    return {
      message: issueSummary ? `${error.message}: ${issueSummary}` : error.message,
      issues: error.issues,
    };
  }
  return {
    message: error instanceof Error ? error.message : String(error),
  };
}

/** Mirrors server `executeEffects` handling for operator assignment/unassignment. */
function applyOperatorEffects(
  session: CheckoutSession,
  effects: readonly WorkflowEffect[],
  actor: WorkflowActor,
  payload: Record<string, unknown>,
  fromState: string,
): CheckoutSession {
  let operatorId: string | null | undefined = session.operatorId;
  let context: Record<string, unknown> = { ...session.context };

  for (const effect of effects) {
    if (effect.type === 'ASSIGN_OPERATOR') {
      const assignee =
        actor.role === 'operator'
          ? asNonEmptyString(actor.id)
          : (asNonEmptyString(payload.operatorId) ?? asNonEmptyString(effect.params?.operatorId));
      if (!assignee) {
        throw new KinetikWorkflowError(
          'INVALID_TRANSITION_PAYLOAD',
          'ASSIGN_OPERATOR requires operatorId in payload or effect params',
          { fromState, actorRole: actor.role },
        );
      }

      const existingOperatorId: string | undefined =
        operatorId ?? asNonEmptyString(context.operatorId);
      const allowBackOfficeReassign =
        isBackOfficeRole(actor.role) && effect.params?.allowReassign !== false;
      if (existingOperatorId && existingOperatorId !== assignee && !allowBackOfficeReassign) {
        throw new KinetikError(
          'OPERATOR_ALREADY_ASSIGNED',
          `Checkout session "${session.id}" is already assigned to another operator`,
          { sessionId: session.id },
        );
      }

      operatorId = assignee;
      context.operatorId = assignee;
    } else if (effect.type === 'UNASSIGN_OPERATOR') {
      operatorId = null;
      const { operatorId: _removedOperatorId, ...nextContext } = context;
      context = nextContext;
    }
  }

  const { operatorId: _ignoredOperatorId, ...sessionWithoutOperator } = session;
  return {
    ...sessionWithoutOperator,
    ...(typeof operatorId === 'string' ? { operatorId } : {}),
    context,
  };
}

/** Mirrors server `effect-executor.ts` early-no-show wait check for `APPLY_CANCELLATION_POLICY`. */
function validateSimulatedCancellationEffects(
  product: Product,
  session: CheckoutSession,
  effects: readonly WorkflowEffect[],
  stepTimestamp: string,
): void {
  const productPolicy =
    product.archetype === 'on_demand_service' || product.archetype === 'time_slot_resource'
      ? product.fulfillmentConfig.cancellationPolicy
      : undefined;

  for (const effect of effects) {
    if (effect.type !== 'APPLY_CANCELLATION_POLICY') {
      continue;
    }
    const mode = effect.params?.mode === 'no_show' ? 'no_show' : 'cancel';
    const onEarlyNoShow = effect.params?.onEarlyNoShow === 'reject' ? 'reject' : 'release';
    if (mode !== 'no_show' || onEarlyNoShow !== 'reject') {
      continue;
    }

    const paramNoShowWaitSeconds =
      typeof effect.params?.noShowWaitSeconds === 'number' &&
      Number.isInteger(effect.params.noShowWaitSeconds) &&
      effect.params.noShowWaitSeconds >= 0
        ? effect.params.noShowWaitSeconds
        : undefined;
    const noShowWaitSeconds = paramNoShowWaitSeconds ?? productPolicy?.noShowWaitSeconds;
    if (noShowWaitSeconds === undefined) {
      continue;
    }

    const referenceState = asNonEmptyString(effect.params?.referenceState);
    const lastHistoryEntry = session.history[session.history.length - 1];
    const currentEntryAppended =
      lastHistoryEntry !== undefined &&
      lastHistoryEntry.toState === session.currentState &&
      lastHistoryEntry.timestamp === stepTimestamp;
    const priorHistory = currentEntryAppended ? session.history.slice(0, -1) : session.history;

    let anchorEntry: (typeof priorHistory)[number] | undefined;
    let anchorTimestamp: string;
    if (referenceState) {
      for (let idx = priorHistory.length - 1; idx >= 0; idx -= 1) {
        if (priorHistory[idx]?.toState === referenceState) {
          anchorEntry = priorHistory[idx];
          break;
        }
      }
      anchorTimestamp =
        anchorEntry?.timestamp ??
        (session.history[0]?.fromState === referenceState ? session.createdAt : stepTimestamp);
    } else {
      const originState = currentEntryAppended ? lastHistoryEntry.fromState : undefined;
      if (originState) {
        for (let idx = priorHistory.length - 1; idx >= 0; idx -= 1) {
          if (priorHistory[idx]?.toState === originState) {
            anchorEntry = priorHistory[idx];
            break;
          }
        }
      } else if (priorHistory.length > 0) {
        anchorEntry = priorHistory[priorHistory.length - 1];
      }
      anchorTimestamp =
        anchorEntry?.timestamp ??
        (currentEntryAppended ? session.createdAt : session.stateEnteredAt) ??
        session.createdAt;
    }

    const nowMs = Date.parse(stepTimestamp);
    const anchorMs = Date.parse(anchorTimestamp);
    const elapsedSeconds =
      Number.isFinite(nowMs) && Number.isFinite(anchorMs)
        ? Math.max(0, (nowMs - anchorMs) / 1000)
        : 0;

    if (elapsedSeconds < noShowWaitSeconds) {
      const remainingSeconds = Math.ceil(noShowWaitSeconds - elapsedSeconds);
      throw new KinetikError(
        'NO_SHOW_WAIT_NOT_ELAPSED',
        `No-show wait window has not elapsed (${remainingSeconds}s remaining)`,
        {
          elapsedSeconds,
          elapsedSource: 'server',
          noShowWaitSeconds,
          remainingSeconds,
        },
      );
    }
  }
}

/**
 * Evaluates pricing rules and optional workflow transitions strictly in-process
 * using `@maetek/kinetik-core` with zero server startup.
 */
export function runSimulateInProcess(input: unknown): SimulateResult {
  try {
    const spec = SimulationInputSchema.parse(input);
    const product = validateProduct(spec.product);
    const ruleSet = validateRuleSet(spec.ruleSet);
    const cart = CartContextSchema.parse(spec.cart);
    const inputValidation = validateProductInputs(product, cart.inputs);
    if (!inputValidation.success) {
      throw inputValidation.error;
    }
    const environment = EnvironmentContextSchema.parse(
      spec.environment ?? { timestamp: '2026-01-01T12:00:00.000Z' },
    );

    const quote = evaluatePricing(product, cart, environment, ruleSet);

    if (!spec.workflow) {
      return {
        ok: true,
        command: 'simulate',
        quote,
      };
    }

    if (!quote.eligible) {
      const reasons =
        quote.rejections.length > 0
          ? quote.rejections.map((r) => `${r.code}: ${r.message}`).join('; ')
          : 'unspecified reason';
      return {
        ok: false,
        command: 'simulate',
        error: {
          message: `Cannot simulate workflow: quote is ineligible (${reasons})`,
        },
        quote,
      };
    }

    const workflow = validateWorkflow(spec.workflow);
    const customEffects = collectCustomEffectNames(workflow, spec.registeredCustomEffects);
    if (customEffects.issues.length > 0) {
      const summaryMessage = customEffects.issues
        .map((issue) => `${issue.code} (${issue.path}): ${issue.message}`)
        .join('; ');
      return {
        ok: false,
        command: 'simulate',
        quote,
        workflowRun: {
          initialState: workflow.initialState,
          finalState: workflow.initialState,
          steps: [],
          requiredCustomEffects: customEffects.requiredCustomEffects,
          error: {
            event: '$workflow',
            message: summaryMessage,
          },
        },
        error: {
          message: summaryMessage,
        },
      };
    }

    const timestamp = spec.session?.timestamp ?? environment.timestamp;
    const { session: initialSession } = createCheckoutSession(workflow, {
      id: spec.session?.id ?? 'sim_session_1',
      productId: spec.session?.productId ?? product.id,
      quoteId: spec.session?.quoteId ?? 'sim_quote_1',
      timestamp,
      initialContext: {
        currency: quote.currency,
        quotedTotalMinor: quote.totalMinor,
        ...(spec.session?.initialContext ?? {}),
      },
    });

    let currentSession = initialSession;
    const steps: SimulatedTransitionStep[] = [];

    for (const step of spec.events ?? []) {
      const fromState = currentSession.currentState;
      const stepTimestamp = step.timestamp ?? timestamp;
      try {
        const result = transitionSession(workflow, currentSession, {
          event: step.event,
          actor: step.actor,
          payload: step.payload,
          idempotencyKey: step.idempotencyKey,
          timestamp: stepTimestamp,
        });
        if (!result.replayed) {
          validateSimulatedCancellationEffects(
            product,
            result.session,
            result.effectsToExecute,
            stepTimestamp,
          );
        }
        currentSession = result.replayed
          ? result.session
          : applyOperatorEffects(
              result.session,
              result.effectsToExecute,
              step.actor,
              step.payload ?? {},
              fromState,
            );
        steps.push({
          event: step.event,
          fromState,
          toState: result.transition.target,
          effects: result.effectsToExecute,
        });
      } catch (error) {
        return {
          ok: false,
          command: 'simulate',
          quote,
          workflowRun: {
            initialState: initialSession.currentState,
            finalState: currentSession.currentState,
            ...(currentSession.operatorId !== undefined
              ? { operatorId: currentSession.operatorId }
              : {}),
            steps,
            requiredCustomEffects: customEffects.requiredCustomEffects,
            note: SIMULATION_EFFECT_NOTE,
            error: {
              event: step.event,
              ...(error instanceof KinetikError ? { code: error.code } : {}),
              message: error instanceof Error ? error.message : String(error),
            },
          },
        };
      }
    }

    return {
      ok: true,
      command: 'simulate',
      quote,
      workflowRun: {
        initialState: initialSession.currentState,
        finalState: currentSession.currentState,
        ...(currentSession.operatorId !== undefined
          ? { operatorId: currentSession.operatorId }
          : {}),
        steps,
        requiredCustomEffects: customEffects.requiredCustomEffects,
        note: SIMULATION_EFFECT_NOTE,
      },
    };
  } catch (error) {
    return {
      ok: false,
      command: 'simulate',
      error: formatSimulationError(error),
    };
  }
}

const InvariantScenarioSchema = z.object({
  id: z.string().min(1),
  description: z.string().optional(),
  cart: z.record(z.string(), z.unknown()),
  environment: z.record(z.string(), z.unknown()).optional(),
  expectEligible: z.boolean().optional(),
  minTotalMinor: z.number().int().optional(),
  maxTotalMinor: z.number().int().optional(),
});

const InvariantInputSchema = z.object({
  product: z.unknown(),
  ruleSet: z.unknown(),
  // Each scenario is validated on its own so one bad entry cannot abort the batch.
  scenarios: z.array(z.unknown()),
  options: z
    .object({
      requireNonNegativeTotals: z.boolean().optional(),
      requireLineItemSumMatch: z.boolean().optional(),
      monotonicity: z
        .array(
          z.object({
            lowerScenarioId: z.string().min(1),
            higherScenarioId: z.string().min(1),
            allowEqual: z.boolean().optional(),
            label: z.string().optional(),
          }),
        )
        .optional(),
    })
    .optional(),
});

type InvalidScenario = NonNullable<RuleInvariantOptions['invalidScenarios']>[number];

function describeScenarioFailure(
  error: unknown,
  pathPrefix = '',
): { message: string; issues?: Array<{ path: string; message: string; code?: string }> } {
  if (error instanceof z.ZodError) {
    const issues = error.issues.map((issue) => {
      const issuePath = [pathPrefix, issue.path.map(String).join('.')].filter(Boolean).join('.');
      return { path: issuePath || '$', message: issue.message };
    });
    return {
      message: `Invalid scenario: ${issues.map((i) => `${i.path}: ${i.message}`).join('; ')}`,
      issues,
    };
  }
  if (error instanceof KinetikValidationError) {
    const formatted = formatSimulationError(error);
    return {
      message: formatted.message,
      issues: error.issues.map((issue) => ({
        path: issue.path || '$',
        message: issue.message,
        ...(issue.code ? { code: issue.code } : {}),
      })),
    };
  }
  return { message: error instanceof Error ? error.message : String(error) };
}

/**
 * Validates every scenario independently. A scenario that fails (wrong shape, missing id,
 * inputs the product rejects) is returned in `invalid` and the rest are still evaluated.
 */
function parseAndValidateScenarios(
  product: Product,
  rawScenarios: readonly unknown[],
): { scenarios: RuleInvariantScenario[]; invalid: InvalidScenario[] } {
  const scenarios: RuleInvariantScenario[] = [];
  const invalid: InvalidScenario[] = [];

  rawScenarios.forEach((raw, index) => {
    const rawId =
      typeof raw === 'object' && raw !== null && !Array.isArray(raw)
        ? (raw as Record<string, unknown>).id
        : undefined;
    const scenarioId =
      typeof rawId === 'string' && rawId.length > 0 ? rawId : `scenarios[${index}]`;
    let section = '';
    try {
      const s = InvariantScenarioSchema.parse(raw);
      section = 'cart';
      const cart = CartContextSchema.parse(s.cart);
      const inputValidation = validateProductInputs(product, cart.inputs);
      if (!inputValidation.success) {
        throw new KinetikValidationError(
          `Invalid inputs for scenario "${s.id}" on product "${product.slug}"`,
          inputValidation.error.issues,
          { scenarioId: s.id, productId: product.id, archetype: product.archetype },
        );
      }
      section = 'environment';
      const environment = s.environment ? EnvironmentContextSchema.parse(s.environment) : undefined;
      scenarios.push({
        id: s.id,
        description: s.description,
        cart,
        environment,
        expectEligible: s.expectEligible,
        minTotalMinor: s.minTotalMinor,
        maxTotalMinor: s.maxTotalMinor,
      });
    } catch (error) {
      const failure = describeScenarioFailure(error, section);
      invalid.push({
        scenarioId,
        message: failure.message,
        details: { index, ...(failure.issues ? { issues: failure.issues } : {}) },
      });
    }
  });

  return { scenarios, invalid };
}

/** Runs rule invariant checks across a scenario matrix strictly in-process. */
export function runInvariantsInProcess(input: unknown): SimulateResult {
  try {
    const spec = InvariantInputSchema.parse(input);
    const product = validateProduct(spec.product);
    const ruleSet = validateRuleSet(spec.ruleSet);
    const { scenarios, invalid } = parseAndValidateScenarios(product, spec.scenarios);
    const report = checkRuleInvariants(product, ruleSet, scenarios, {
      requireNonNegativeTotals: spec.options?.requireNonNegativeTotals,
      requireLineItemSumMatch: spec.options?.requireLineItemSumMatch,
      monotonicity: spec.options?.monotonicity as MonotonicityCheck[] | undefined,
      invalidScenarios: invalid,
    });
    return {
      ok: report.ok,
      command: 'simulate',
      invariants: report,
    };
  } catch (error) {
    return {
      ok: false,
      command: 'simulate',
      error: formatSimulationError(error),
    };
  }
}

/** Runs baseline-vs-candidate ruleset regression testing across a batch of scenarios. */
export function runRegressionInProcess(
  input: unknown,
  candidateRuleSetDoc: unknown,
  options?: { maxDeltaMinor?: number; maxDeltaPercent?: number },
): SimulateResult {
  try {
    const spec = InvariantInputSchema.parse(input);
    const product = validateProduct(spec.product);
    const baselineRuleSet = validateRuleSet(spec.ruleSet);
    const candidateRuleSet = validateRuleSet(candidateRuleSetDoc);
    const { scenarios, invalid } = parseAndValidateScenarios(product, spec.scenarios);
    const report = compareRuleSetRegression(product, baselineRuleSet, candidateRuleSet, scenarios, {
      maxDeltaMinor: options?.maxDeltaMinor,
      maxDeltaPercent: options?.maxDeltaPercent,
      invalidScenarios: invalid,
    });
    return {
      ok: report.ok,
      command: 'simulate',
      regression: report,
    };
  } catch (error) {
    return {
      ok: false,
      command: 'simulate',
      error: formatSimulationError(error),
    };
  }
}

/** Loads a JSON simulation payload from disk and executes it in-process. */
export function runSimulateCommand(options: SimulateCommandOptions): SimulateResult {
  try {
    const resolvedPath = path.resolve(options.cwd, options.inputPath);
    const raw = JSON.parse(readFileSync(resolvedPath, 'utf8')) as unknown;
    if (options.candidatePath) {
      const candidateRaw = JSON.parse(
        readFileSync(path.resolve(options.cwd, options.candidatePath), 'utf8'),
      ) as unknown;
      return runRegressionInProcess(raw, candidateRaw, {
        maxDeltaMinor: options.maxDeltaMinor,
        maxDeltaPercent: options.maxDeltaPercent,
      });
    }
    if (options.invariants) {
      return runInvariantsInProcess(raw);
    }
    return runSimulateInProcess(raw);
  } catch (error) {
    return {
      ok: false,
      command: 'simulate',
      error: {
        message: error instanceof Error ? error.message : String(error),
      },
    };
  }
}
