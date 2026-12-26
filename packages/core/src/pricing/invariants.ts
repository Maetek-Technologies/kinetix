import type { Product } from '../products/schema';
import { type QuoteResult, evaluatePricing } from './engine';
import type { CartContext, EnvironmentContext, RuleSet } from './schema';

export interface RuleInvariantScenario {
  id: string;
  description?: string;
  cart: CartContext;
  environment?: EnvironmentContext;
  expectEligible?: boolean;
  minTotalMinor?: number;
  maxTotalMinor?: number;
}

export interface MonotonicityCheck {
  /** ID of the scenario expected to cost less than or equal to `higherScenarioId`. */
  lowerScenarioId: string;
  /** ID of the scenario expected to cost more than or equal to `lowerScenarioId`. */
  higherScenarioId: string;
  /** When false, strictly requires `higher.totalMinor > lower.totalMinor`. Default: true. */
  allowEqual?: boolean;
  label?: string;
}

/**
 * A scenario the caller could not parse or validate (bad cart shape, inputs the product
 * rejects, missing id). It is reported in the batch result instead of aborting the batch.
 */
export interface InvalidRuleScenario {
  /** The scenario's `id`, or a positional label such as `scenarios[3]` when it has none. */
  scenarioId: string;
  message: string;
  details?: Record<string, unknown>;
}

export interface RuleInvariantOptions {
  requireNonNegativeTotals?: boolean;
  requireLineItemSumMatch?: boolean;
  monotonicity?: MonotonicityCheck[];
  /**
   * Scenarios rejected before evaluation. Each becomes an `INVALID_SCENARIO` violation
   * (so the report is `ok: false`), and monotonicity checks that reference one are skipped
   * rather than reported a second time as `MISSING_SCENARIO`.
   */
  invalidScenarios?: InvalidRuleScenario[];
}

export interface RuleInvariantViolation {
  code:
    | 'ELIGIBILITY_MISMATCH'
    | 'NEGATIVE_TOTAL'
    | 'LINE_ITEM_SUM_MISMATCH'
    | 'OUT_OF_RANGE'
    | 'MONOTONICITY_VIOLATION'
    | 'MISSING_SCENARIO'
    | 'INVALID_SCENARIO';
  scenarioId: string;
  message: string;
  details?: Record<string, unknown>;
}

export interface RuleInvariantReport {
  ok: boolean;
  scenariosEvaluated: number;
  violations: RuleInvariantViolation[];
  results: Array<{
    scenarioId: string;
    eligible: boolean;
    subtotalMinor: number;
    totalMinor: number;
    lineItemSumMinor: number;
    result: QuoteResult;
  }>;
}

export interface RuleRegressionOptions {
  maxDeltaMinor?: number;
  maxDeltaPercent?: number;
  allowEligibilityChanges?: boolean;
  /** Scenarios rejected before evaluation; any entry makes the report `ok: false`. */
  invalidScenarios?: InvalidRuleScenario[];
}

export interface RuleRegressionDiff {
  scenarioId: string;
  baselineEligible: boolean;
  candidateEligible: boolean;
  baselineTotalMinor: number;
  candidateTotalMinor: number;
  deltaMinor: number;
  deltaPercent: number | null;
  violated: boolean;
  reasons: string[];
}

export interface RuleRegressionReport {
  ok: boolean;
  baselineRuleSet: { id: string; version: number };
  candidateRuleSet: { id: string; version: number };
  /** Number of scenarios actually priced (invalid scenarios are not counted). */
  scenariosEvaluated: number;
  changedCount: number;
  /** Diffs that violated a threshold plus any `invalidScenarios`. */
  violationCount: number;
  diffs: RuleRegressionDiff[];
  /** Present only when at least one scenario was rejected before evaluation. */
  invalidScenarios?: InvalidRuleScenario[];
}

const DEFAULT_ENV: EnvironmentContext = { timestamp: '2026-01-01T12:00:00.000Z' };

/**
 * Checks deterministic pricing invariants across a set of test scenarios in-process.
 * Suitable for CI gates before deploying updated rulesets.
 */
export function checkRuleInvariants(
  product: Product,
  ruleSet: RuleSet,
  scenarios: RuleInvariantScenario[],
  options: RuleInvariantOptions = {},
): RuleInvariantReport {
  const requireNonNegativeTotals = options.requireNonNegativeTotals ?? true;
  const requireLineItemSumMatch = options.requireLineItemSumMatch ?? true;
  const violations: RuleInvariantViolation[] = [];
  const results: RuleInvariantReport['results'] = [];
  const byId = new Map<string, QuoteResult>();
  const invalidIds = new Set<string>();

  for (const invalid of options.invalidScenarios ?? []) {
    invalidIds.add(invalid.scenarioId);
    violations.push({
      code: 'INVALID_SCENARIO',
      scenarioId: invalid.scenarioId,
      message: invalid.message,
      ...(invalid.details !== undefined ? { details: invalid.details } : {}),
    });
  }

  for (const scenario of scenarios) {
    const result = evaluatePricing(
      product,
      scenario.cart,
      scenario.environment ?? DEFAULT_ENV,
      ruleSet,
    );
    const lineItemSumMinor = result.lineItems.reduce((sum, item) => sum + item.amountMinor, 0);
    byId.set(scenario.id, result);
    results.push({
      scenarioId: scenario.id,
      eligible: result.eligible,
      subtotalMinor: result.subtotalMinor,
      totalMinor: result.totalMinor,
      lineItemSumMinor,
      result,
    });

    if (scenario.expectEligible !== undefined && result.eligible !== scenario.expectEligible) {
      violations.push({
        code: 'ELIGIBILITY_MISMATCH',
        scenarioId: scenario.id,
        message: `Expected eligible=${scenario.expectEligible} but got ${result.eligible}`,
        details: { rejections: result.rejections },
      });
    }

    if (requireNonNegativeTotals && result.eligible && result.totalMinor < 0) {
      violations.push({
        code: 'NEGATIVE_TOTAL',
        scenarioId: scenario.id,
        message: `Scenario "${scenario.id}" produced negative totalMinor (${result.totalMinor})`,
        details: { totalMinor: result.totalMinor },
      });
    }

    if (requireLineItemSumMatch && result.eligible && lineItemSumMinor !== result.totalMinor) {
      violations.push({
        code: 'LINE_ITEM_SUM_MISMATCH',
        scenarioId: scenario.id,
        message: `Sum of line items (${lineItemSumMinor}) does not equal totalMinor (${result.totalMinor})`,
        details: { lineItemSumMinor, totalMinor: result.totalMinor },
      });
    }

    if (
      result.eligible &&
      scenario.minTotalMinor !== undefined &&
      result.totalMinor < scenario.minTotalMinor
    ) {
      violations.push({
        code: 'OUT_OF_RANGE',
        scenarioId: scenario.id,
        message: `totalMinor (${result.totalMinor}) is below minTotalMinor (${scenario.minTotalMinor})`,
        details: { totalMinor: result.totalMinor, minTotalMinor: scenario.minTotalMinor },
      });
    }

    if (
      result.eligible &&
      scenario.maxTotalMinor !== undefined &&
      result.totalMinor > scenario.maxTotalMinor
    ) {
      violations.push({
        code: 'OUT_OF_RANGE',
        scenarioId: scenario.id,
        message: `totalMinor (${result.totalMinor}) exceeds maxTotalMinor (${scenario.maxTotalMinor})`,
        details: { totalMinor: result.totalMinor, maxTotalMinor: scenario.maxTotalMinor },
      });
    }
  }

  for (const check of options.monotonicity ?? []) {
    const lower = byId.get(check.lowerScenarioId);
    const higher = byId.get(check.higherScenarioId);
    if (
      (!lower && invalidIds.has(check.lowerScenarioId)) ||
      (!higher && invalidIds.has(check.higherScenarioId))
    ) {
      // Already reported as INVALID_SCENARIO; the comparison cannot be made.
      continue;
    }
    if (!lower || !higher) {
      violations.push({
        code: 'MISSING_SCENARIO',
        scenarioId: !lower ? check.lowerScenarioId : check.higherScenarioId,
        message: `Monotonicity check references missing scenario "${!lower ? check.lowerScenarioId : check.higherScenarioId}"`,
      });
      continue;
    }
    if (!lower.eligible || !higher.eligible) {
      continue;
    }
    const allowEqual = check.allowEqual ?? true;
    const violated = allowEqual
      ? higher.totalMinor < lower.totalMinor
      : higher.totalMinor <= lower.totalMinor;
    if (violated) {
      const comparator = allowEqual ? '>=' : '>';
      violations.push({
        code: 'MONOTONICITY_VIOLATION',
        scenarioId: check.higherScenarioId,
        message: `${check.label ? `${check.label}: ` : ''}expected "${check.higherScenarioId}" (${higher.totalMinor}) ${comparator} "${check.lowerScenarioId}" (${lower.totalMinor})`,
        details: {
          lowerScenarioId: check.lowerScenarioId,
          lowerTotalMinor: lower.totalMinor,
          higherScenarioId: check.higherScenarioId,
          higherTotalMinor: higher.totalMinor,
        },
      });
    }
  }

  return {
    ok: violations.length === 0,
    scenariosEvaluated: scenarios.length,
    violations,
    results,
  };
}

/**
 * Compares a baseline ruleset against a candidate ruleset across a batch of scenarios,
 * surfacing eligibility flips and price deltas exceeding configured thresholds.
 */
export function compareRuleSetRegression(
  product: Product,
  baselineRuleSet: RuleSet,
  candidateRuleSet: RuleSet,
  scenarios: RuleInvariantScenario[],
  options: RuleRegressionOptions = {},
): RuleRegressionReport {
  const allowEligibilityChanges = options.allowEligibilityChanges ?? false;
  const diffs: RuleRegressionDiff[] = [];
  let changedCount = 0;
  let violationCount = 0;

  for (const scenario of scenarios) {
    const env = scenario.environment ?? DEFAULT_ENV;
    const baseline = evaluatePricing(product, scenario.cart, env, baselineRuleSet);
    const candidate = evaluatePricing(product, scenario.cart, env, candidateRuleSet);
    const deltaMinor = candidate.totalMinor - baseline.totalMinor;
    const deltaPercent =
      baseline.totalMinor === 0
        ? null
        : Number(((deltaMinor / baseline.totalMinor) * 100).toFixed(2));
    const reasons: string[] = [];

    if (!allowEligibilityChanges && baseline.eligible !== candidate.eligible) {
      reasons.push(`Eligibility changed from ${baseline.eligible} to ${candidate.eligible}`);
    }
    if (options.maxDeltaMinor !== undefined && Math.abs(deltaMinor) > options.maxDeltaMinor) {
      reasons.push(
        `Absolute delta (${Math.abs(deltaMinor)}) exceeds maxDeltaMinor (${options.maxDeltaMinor})`,
      );
    }
    if (
      options.maxDeltaPercent !== undefined &&
      deltaPercent !== null &&
      Math.abs(deltaPercent) > options.maxDeltaPercent
    ) {
      reasons.push(
        `Percent delta (${Math.abs(deltaPercent)}%) exceeds maxDeltaPercent (${options.maxDeltaPercent}%)`,
      );
    }

    const changed = baseline.eligible !== candidate.eligible || deltaMinor !== 0;
    const violated = reasons.length > 0;
    if (changed) {
      changedCount += 1;
    }
    if (violated) {
      violationCount += 1;
    }

    diffs.push({
      scenarioId: scenario.id,
      baselineEligible: baseline.eligible,
      candidateEligible: candidate.eligible,
      baselineTotalMinor: baseline.totalMinor,
      candidateTotalMinor: candidate.totalMinor,
      deltaMinor,
      deltaPercent,
      violated,
      reasons,
    });
  }

  const invalidScenarios = options.invalidScenarios ?? [];
  violationCount += invalidScenarios.length;

  return {
    ok: violationCount === 0,
    baselineRuleSet: { id: baselineRuleSet.id, version: baselineRuleSet.version },
    candidateRuleSet: { id: candidateRuleSet.id, version: candidateRuleSet.version },
    scenariosEvaluated: scenarios.length,
    changedCount,
    violationCount,
    diffs,
    ...(invalidScenarios.length > 0 ? { invalidScenarios } : {}),
  };
}
