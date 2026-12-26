import { describe, expect, it } from 'vitest';
import {
  checkRuleInvariants,
  compareRuleSetRegression,
  validateProduct,
  validateRuleSet,
} from '../src';

const product = validateProduct({
  id: 'ride_inv',
  tenantId: 'tnt_inv',
  slug: 'ride-inv',
  name: 'Ride Invariant Test',
  archetype: 'on_demand_service',
  baseCurrency: 'USD',
  active: true,
  inputSchema: { type: 'object', properties: {} },
  fulfillmentConfig: {
    requiresOperatorMatch: true,
    requiresOriginDestination: false,
    supportsLiveMetering: true,
  },
});

const baseline = validateRuleSet({
  id: 'rs_inv',
  tenantId: 'tnt_inv',
  name: 'Base',
  version: 1,
  currency: 'USD',
  roundingMode: 'half_even',
  rules: [
    {
      id: 'dist',
      name: 'Distance',
      phase: 'base_rate',
      priority: 1,
      enabled: true,
      conditions: {},
      actions: [
        {
          type: 'add_per_unit',
          code: 'DIST',
          label: 'Distance',
          fact: 'metrics.distanceMiles',
          rateMinor: 200,
        },
      ],
    },
    {
      id: 'region_gate',
      name: 'Supported region',
      phase: 'eligibility',
      priority: 1,
      enabled: true,
      conditions: { all: [{ fact: 'env.region', operator: 'eq', value: 'blocked' }] },
      actions: [{ type: 'reject', code: 'OUT_OF_AREA', message: 'Outside service area' }],
    },
  ],
});

describe('rule invariant checks and regression comparison', () => {
  it('passes valid scenarios with monotonicity and catches violations', () => {
    const scenarios = [
      {
        id: 'short',
        cart: { quantity: 1, inputs: {}, metrics: { distanceMiles: 2 } },
        expectEligible: true,
      },
      {
        id: 'long',
        cart: { quantity: 1, inputs: {}, metrics: { distanceMiles: 10 } },
        expectEligible: true,
      },
      {
        id: 'blocked',
        cart: { quantity: 1, inputs: {}, metrics: { distanceMiles: 5 } },
        environment: { timestamp: '2026-01-01T12:00:00Z', region: 'blocked' },
        expectEligible: false,
      },
    ];

    const pass = checkRuleInvariants(product, baseline, scenarios, {
      monotonicity: [
        {
          lowerScenarioId: 'short',
          higherScenarioId: 'long',
          allowEqual: false,
          label: 'Distance monotonicity',
        },
      ],
    });
    expect(pass.ok).toBe(true);
    expect(pass.violations).toEqual([]);

    // Flip monotonicity expectation and add negative-total rule
    const badRuleSet = validateRuleSet({
      ...baseline,
      rules: [
        ...baseline.rules,
        {
          id: 'mega_discount',
          name: 'Buggy negative discount',
          phase: 'modifiers',
          priority: 1,
          enabled: true,
          conditions: { all: [{ fact: 'metrics.distanceMiles', operator: 'eq', value: 2 }] },
          actions: [{ type: 'add_fixed', code: 'BUG', label: 'Bug', amountMinor: -9999 }],
        },
      ],
    });
    const fail = checkRuleInvariants(product, badRuleSet, scenarios, {
      monotonicity: [{ lowerScenarioId: 'long', higherScenarioId: 'short', allowEqual: true }],
    });
    expect(fail.ok).toBe(false);
    expect(fail.violations.map((v) => v.code)).toContain('NEGATIVE_TOTAL');
    expect(fail.violations.map((v) => v.code)).toContain('MONOTONICITY_VIOLATION');
  });

  it('detects regression deltas exceeding maxDeltaMinor and maxDeltaPercent', () => {
    const candidate = validateRuleSet({
      ...baseline,
      version: 2,
      rules: [
        {
          ...baseline.rules[0],
          actions: [
            {
              type: 'add_per_unit',
              code: 'DIST',
              label: 'Distance',
              fact: 'metrics.distanceMiles',
              rateMinor: 300,
            },
          ],
        },
        baseline.rules[1],
      ],
    });

    const scenarios = [
      { id: 's1', cart: { quantity: 1, inputs: {}, metrics: { distanceMiles: 5 } } },
    ];
    const strict = compareRuleSetRegression(product, baseline, candidate, scenarios, {
      maxDeltaMinor: 200,
      maxDeltaPercent: 10,
    });
    expect(strict.ok).toBe(false);
    expect(strict.changedCount).toBe(1);
    expect(strict.violationCount).toBe(1);
    expect(strict.diffs[0]?.deltaMinor).toBe(500);
    expect(strict.diffs[0]?.deltaPercent).toBe(50);

    const relaxed = compareRuleSetRegression(product, baseline, candidate, scenarios, {
      maxDeltaMinor: 1000,
      maxDeltaPercent: 60,
    });
    expect(relaxed.ok).toBe(true);
  });

  it('reports caller-supplied invalid scenarios as INVALID_SCENARIO without a duplicate MISSING_SCENARIO', () => {
    const scenarios = [
      { id: 'short', cart: { quantity: 1, inputs: {}, metrics: { distanceMiles: 2 } } },
      { id: 'long', cart: { quantity: 1, inputs: {}, metrics: { distanceMiles: 10 } } },
    ];
    const invalidScenarios = [
      { scenarioId: 'broken', message: 'cart: expected object', details: { index: 1 } },
    ];

    const report = checkRuleInvariants(product, baseline, scenarios, {
      invalidScenarios,
      monotonicity: [
        { lowerScenarioId: 'short', higherScenarioId: 'long' },
        { lowerScenarioId: 'short', higherScenarioId: 'broken' },
        { lowerScenarioId: 'broken', higherScenarioId: 'long' },
        { lowerScenarioId: 'short', higherScenarioId: 'absent' },
      ],
    });
    expect(report.ok).toBe(false);
    // Valid scenarios are still evaluated.
    expect(report.scenariosEvaluated).toBe(2);
    expect(report.results.map((r) => r.scenarioId)).toEqual(['short', 'long']);
    expect(report.violations).toEqual([
      {
        code: 'INVALID_SCENARIO',
        scenarioId: 'broken',
        message: 'cart: expected object',
        details: { index: 1 },
      },
      {
        code: 'MISSING_SCENARIO',
        scenarioId: 'absent',
        message: 'Monotonicity check references missing scenario "absent"',
      },
    ]);

    // Without invalid scenarios the report is unchanged.
    const clean = checkRuleInvariants(product, baseline, scenarios, { invalidScenarios: [] });
    expect(clean.ok).toBe(true);
    expect(clean.violations).toEqual([]);

    const regression = compareRuleSetRegression(product, baseline, baseline, scenarios, {
      invalidScenarios,
    });
    expect(regression.ok).toBe(false);
    expect(regression.scenariosEvaluated).toBe(2);
    expect(regression.changedCount).toBe(0);
    expect(regression.violationCount).toBe(1);
    expect(regression.diffs.every((d) => !d.violated)).toBe(true);
    expect(regression.invalidScenarios).toEqual(invalidScenarios);

    const cleanRegression = compareRuleSetRegression(product, baseline, baseline, scenarios);
    expect(cleanRegression.ok).toBe(true);
    expect(cleanRegression).not.toHaveProperty('invalidScenarios');
  });
});
