import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import {
  type CheckoutSession,
  type PaymentIntentRecord,
  type StoredQuote,
  createCheckoutSession,
  evaluatePricing,
  validateProduct,
  validateRuleSet,
  validateWorkflow,
} from '@maetek/kinetik-core';
import { afterEach, describe, expect, it } from 'vitest';
import { MCP_TOOLS, handleMcpRequest, runChaosSimulation, runCli } from '../src';
import { evaluateChaosPaymentInvariant } from '../src/commands/chaos';

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(path.join(tmpdir(), 'kinetik-cli-chaos-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

const PRODUCT = validateProduct({
  id: 'prod_ride',
  tenantId: 'tnt_chaos',
  slug: 'ride-chaos',
  name: 'Chaos Ride',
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

const RULESET = validateRuleSet({
  id: 'rs_ride',
  tenantId: 'tnt_chaos',
  name: 'Ride Rules',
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
          rateMinor: 250,
        },
      ],
    },
  ],
});

const CANDIDATE_RULESET = validateRuleSet({
  ...RULESET,
  version: 2,
  rules: [
    {
      ...RULESET.rules[0],
      actions: [
        {
          type: 'add_per_unit',
          code: 'DIST',
          label: 'Distance',
          fact: 'metrics.distanceMiles',
          rateMinor: 350,
        },
      ],
    },
  ],
});

const WORKFLOW = validateWorkflow({
  id: 'wf_chaos',
  tenantId: 'tnt_chaos',
  name: 'Chaos Flow',
  version: 1,
  initialState: 'Quote',
  states: {
    Quote: {
      id: 'Quote',
      label: 'Quote',
      uiStepSchema: { stepType: 'payment_authorization' },
      transitions: [
        {
          event: 'HOLD',
          target: 'Held',
          allowedActors: ['customer'],
          effects: [{ type: 'CREATE_PAYMENT_HOLD' }],
        },
      ],
    },
    Held: {
      id: 'Held',
      label: 'Held',
      uiStepSchema: { stepType: 'live_fulfillment' },
      transitions: [
        {
          event: 'FINISH',
          target: 'Done',
          allowedActors: ['operator'],
          effects: [{ type: 'ASSIGN_OPERATOR' }, { type: 'CAPTURE_PAYMENT' }],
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

describe('CLI chaos simulation, invariants, replay, and new MCP tools', () => {
  it('runs kinetik simulate --chaos --json and proves single-charge safety under indeterminate timeouts', async () => {
    const dir = makeTempDir();
    const inputPath = path.join(dir, 'chaos.json');
    writeFileSync(
      inputPath,
      JSON.stringify({
        product: PRODUCT,
        ruleSet: RULESET,
        cart: { quantity: 1, inputs: {}, metrics: { distanceMiles: 4 } },
        workflow: WORKFLOW,
        events: [
          {
            event: 'HOLD',
            actor: { id: 'rider_1', role: 'customer' },
            payload: { paymentMethodId: 'pm_card' },
          },
          { event: 'FINISH', actor: { id: 'driver_1', role: 'operator' }, payload: {} },
        ],
      }),
    );

    const out: string[] = [];
    const code = await runCli(['simulate', '--input', inputPath, '--chaos', '--json'], {
      cwd: dir,
      stdout: (chunk) => out.push(chunk),
    });

    expect(code).toBe(0);
    const parsed = JSON.parse(out.join(''));
    expect(parsed.ok).toBe(true);
    expect(parsed.mode).toBe('chaos');
    expect(parsed.finalState).toBe('Done');
    expect(parsed.retriesPerformed).toBe(2);
    expect(parsed.paymentIntents).toHaveLength(1);
    expect(parsed.invariants.singleChargePreserved).toBe(true);
  });

  it('runs kinetik simulate --invariants and --candidate regression checks', async () => {
    const dir = makeTempDir();
    const inputPath = path.join(dir, 'invariants.json');
    const candidatePath = path.join(dir, 'candidate.json');

    writeFileSync(
      inputPath,
      JSON.stringify({
        product: PRODUCT,
        ruleSet: RULESET,
        scenarios: [
          { id: 'short', cart: { quantity: 1, inputs: {}, metrics: { distanceMiles: 2 } } },
          { id: 'long', cart: { quantity: 1, inputs: {}, metrics: { distanceMiles: 10 } } },
        ],
        options: {
          monotonicity: [{ lowerScenarioId: 'short', higherScenarioId: 'long', allowEqual: false }],
        },
      }),
    );
    writeFileSync(candidatePath, JSON.stringify(CANDIDATE_RULESET));

    const outInv: string[] = [];
    expect(
      await runCli(['simulate', '--input', inputPath, '--invariants', '--json'], {
        cwd: dir,
        stdout: (c) => outInv.push(c),
      }),
    ).toBe(0);
    expect(JSON.parse(outInv.join('')).invariants.ok).toBe(true);

    const outReg: string[] = [];
    expect(
      await runCli(
        [
          'simulate',
          '--input',
          inputPath,
          '--candidate',
          candidatePath,
          '--max-delta-minor',
          '100',
          '--json',
        ],
        {
          cwd: dir,
          stdout: (c) => outReg.push(c),
        },
      ),
    ).toBe(1);
    expect(JSON.parse(outReg.join('')).regression.violationCount).toBe(2);
  });

  it('runs kinetik replay --input and exposes 13 MCP tools including replay & invariants', async () => {
    expect(MCP_TOOLS).toHaveLength(13);

    const cart = { quantity: 1, inputs: {}, metrics: { distanceMiles: 4 } };
    const env = { timestamp: '2026-12-24T12:00:00.000Z' };
    const result = evaluatePricing(PRODUCT, cart, env, RULESET);
    const quote: StoredQuote = {
      id: 'qt_r',
      tenantId: 'tnt_chaos',
      productId: PRODUCT.id,
      productSlug: PRODUCT.slug,
      ruleSetId: RULESET.id,
      ruleSetVersion: 1,
      cartContext: cart,
      environmentContext: env,
      result,
      createdAt: env.timestamp,
      expiresAt: '2026-12-24T12:15:00.000Z',
    };
    const { session } = createCheckoutSession(WORKFLOW, {
      id: 'sess_r',
      productId: PRODUCT.id,
      quoteId: quote.id,
      timestamp: env.timestamp,
    });

    const dir = makeTempDir();
    const replayPath = path.join(dir, 'replay.json');
    const candidatePath = path.join(dir, 'cand.json');
    writeFileSync(
      replayPath,
      JSON.stringify({ session, quote, product: PRODUCT, pinnedRuleSet: RULESET }),
    );
    writeFileSync(candidatePath, JSON.stringify(CANDIDATE_RULESET));

    const out: string[] = [];
    const code = await runCli(
      ['replay', '--input', replayPath, '--candidate', candidatePath, '--json'],
      { cwd: dir, stdout: (c) => out.push(c) },
    );
    expect(code).toBe(0);
    const parsed = JSON.parse(out.join(''));
    expect(parsed.replay.initialQuote.deterministicMatch).toBe(true);
    expect(parsed.replay.candidateComparison.initialQuote.deltaMinor).toBe(400);

    // MCP kinetik_replay_pricing
    const mcpReplay = handleMcpRequest({
      jsonrpc: '2.0',
      id: 10,
      method: 'tools/call',
      params: {
        name: 'kinetik_replay_pricing',
        arguments: {
          session,
          quote,
          product: PRODUCT,
          pinnedRuleSet: RULESET,
          candidateRuleSet: CANDIDATE_RULESET,
        },
      },
    });
    const replayText = (mcpReplay?.result as { content: Array<{ text: string }> }).content[0]?.text;
    expect(JSON.parse(replayText ?? '{}').replay.initialQuote.deterministicMatch).toBe(true);

    // MCP kinetik_check_rule_invariants
    const mcpInv = handleMcpRequest({
      jsonrpc: '2.0',
      id: 11,
      method: 'tools/call',
      params: {
        name: 'kinetik_check_rule_invariants',
        arguments: {
          product: PRODUCT,
          ruleSet: RULESET,
          scenarios: [{ id: 's1', cart, expectEligible: true }],
        },
      },
    });
    const invText = (mcpInv?.result as { content: Array<{ text: string }> }).content[0]?.text;
    expect(JSON.parse(invText ?? '{}').invariants.ok).toBe(true);
  });

  it('supports two-part hold + shortfall charge (2431 > 1838) with 3 injected faults in runChaosSimulation', async () => {
    const shortfallRuleSet = validateRuleSet({
      id: 'rs_shortfall',
      tenantId: 'tnt_chaos',
      name: 'Shortfall Rules',
      version: 1,
      currency: 'USD',
      roundingMode: 'half_even',
      rules: [
        {
          id: 'base',
          name: 'Base',
          phase: 'base_rate',
          priority: 1,
          enabled: true,
          conditions: {},
          actions: [{ type: 'add_fixed', code: 'BASE', label: 'Base', amountMinor: 1245 }],
        },
        {
          id: 'dist',
          name: 'Distance',
          phase: 'base_rate',
          priority: 2,
          enabled: true,
          conditions: {},
          actions: [
            {
              type: 'add_per_unit',
              code: 'DIST',
              label: 'Distance',
              fact: 'metrics.distanceMiles',
              rateMinor: 593,
            },
          ],
        },
      ],
    });

    const shortfallWorkflow = validateWorkflow({
      id: 'wf_shortfall',
      tenantId: 'tnt_chaos',
      name: 'Shortfall Flow',
      version: 1,
      initialState: 'Quote',
      states: {
        Quote: {
          id: 'Quote',
          label: 'Quote',
          uiStepSchema: { stepType: 'payment_authorization' },
          transitions: [
            {
              event: 'HOLD',
              target: 'Held',
              allowedActors: ['customer'],
              effects: [{ type: 'CREATE_PAYMENT_HOLD' }],
            },
          ],
        },
        Held: {
          id: 'Held',
          label: 'Held',
          uiStepSchema: { stepType: 'live_fulfillment' },
          transitions: [
            {
              event: 'FINISH',
              target: 'Done',
              allowedActors: ['operator'],
              effects: [
                { type: 'ASSIGN_OPERATOR' },
                { type: 'RECALCULATE_FINAL_QUOTE' },
                { type: 'CAPTURE_PAYMENT' },
                { type: 'COLLECT_PAYMENT_SHORTFALL' },
              ],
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

    const res = await runChaosSimulation({
      product: PRODUCT,
      ruleSet: shortfallRuleSet,
      cart: { quantity: 1, inputs: {}, metrics: { distanceMiles: 1 } },
      workflow: shortfallWorkflow,
      faults: [
        { operation: 'createHold', mode: 'indeterminate_after', times: 1 },
        { operation: 'capture', mode: 'capture_authorized_shortfall', times: 1 },
        { operation: 'capture', mode: 'indeterminate_after', times: 1 },
      ],
      events: [
        {
          event: 'HOLD',
          actor: { id: 'rider_1', role: 'customer' },
          payload: { paymentMethodId: 'pm_card' },
        },
        {
          event: 'FINISH',
          actor: { id: 'driver_1', role: 'operator' },
          payload: { actualDistanceMiles: 2 },
        },
      ],
    });

    expect(res.ok).toBe(true);
    expect(res.finalState).toBe('Done');
    expect(res.retriesPerformed).toBe(2);
    expect(res.invariants.singleChargePreserved).toBe(true);
    const captured = res.paymentIntents.filter((intent) => intent.status === 'captured');
    expect(captured).toHaveLength(2);
    expect(captured.reduce((sum, intent) => sum + intent.capturedAmountMinor, 0)).toBe(2431);
  });

  it('rejects orphan duplicate intents, aggregate mismatch, and over-capture in evaluateChaosPaymentInvariant', () => {
    const baseSession: CheckoutSession = {
      id: 'sess_inv',
      tenantId: 'tnt_chaos',
      workflowId: 'wf_chaos',
      workflowVersion: 1,
      productId: 'prod_ride',
      currentState: 'Done',
      status: 'completed',
      context: {
        currency: 'USD',
        quotedTotalMinor: 1838,
        finalTotalMinor: 2431,
        tipMinor: 300,
        finalChargeMinor: 2731,
        capturedAmountMinor: 2731,
        paymentIntents: [
          {
            paymentIntentId: 'pi_1',
            kind: 'hold',
            status: 'captured',
            currency: 'USD',
            authorizedAmountMinor: 1838,
            capturedAmountMinor: 1838,
            refundedAmountMinor: 0,
            createdAt: '2026-12-24T12:00:00.000Z',
            updatedAt: '2026-12-24T12:01:00.000Z',
          },
          {
            paymentIntentId: 'pi_2',
            kind: 'shortfall',
            status: 'captured',
            currency: 'USD',
            authorizedAmountMinor: 893,
            capturedAmountMinor: 893,
            refundedAmountMinor: 0,
            createdAt: '2026-12-24T12:01:00.000Z',
            updatedAt: '2026-12-24T12:01:00.000Z',
          },
        ],
      },
      history: [],
      processedIdempotencyKeys: [],
      createdAt: '2026-12-24T12:00:00.000Z',
      updatedAt: '2026-12-24T12:01:00.000Z',
    };

    const intent = (id: string, capturedAmountMinor: number): PaymentIntentRecord => ({
      id,
      tenantId: 'tnt_chaos',
      sessionId: 'sess_inv',
      paymentMethodId: 'pm_card',
      status: 'captured',
      currency: 'USD',
      authorizedAmountMinor: capturedAmountMinor,
      capturedAmountMinor,
      refundedAmountMinor: 0,
      createdAt: '2026-12-24T12:00:00.000Z',
      updatedAt: '2026-12-24T12:01:00.000Z',
    });

    // Valid multi-intent capture where finalChargeMinor already includes tipMinor (not double-counted)
    expect(
      evaluateChaosPaymentInvariant(baseSession, [intent('pi_1', 1838), intent('pi_2', 893)], [])
        .singleChargePreserved,
    ).toBe(true);

    // Orphan duplicate intent not in session ledger
    expect(
      evaluateChaosPaymentInvariant(
        baseSession,
        [intent('pi_1', 1838), intent('pi_2', 893), intent('pi_orphan', 500)],
        [],
      ).singleChargePreserved,
    ).toBe(false);

    // Aggregate capturedAmountMinor mismatch
    expect(
      evaluateChaosPaymentInvariant(
        {
          ...baseSession,
          context: { ...baseSession.context, capturedAmountMinor: 2000 },
        },
        [intent('pi_1', 1838), intent('pi_2', 893)],
        [],
      ).singleChargePreserved,
    ).toBe(false);

    // Exceeds finalChargeMinor (even though finalTotalMinor + tipMinor === 2731, no double-adding tip)
    expect(
      evaluateChaosPaymentInvariant(
        {
          ...baseSession,
          context: {
            ...baseSession.context,
            capturedAmountMinor: 2732,
            paymentIntents: [
              { ...(baseSession.context.paymentIntents as Record<string, unknown>[])[0] },
              {
                ...(baseSession.context.paymentIntents as Record<string, unknown>[])[1],
                capturedAmountMinor: 894,
              },
            ],
          },
        },
        [intent('pi_1', 1838), intent('pi_2', 894)],
        [],
      ).singleChargePreserved,
    ).toBe(false);

    // Fallback to finalTotalMinor + tipMinor when finalChargeMinor is absent
    const { finalChargeMinor: _omittedFinalCharge, ...ctxWithoutFinalCharge } = baseSession.context;
    expect(
      evaluateChaosPaymentInvariant(
        { ...baseSession, context: ctxWithoutFinalCharge },
        [intent('pi_1', 1838), intent('pi_2', 893)],
        [],
      ).singleChargePreserved,
    ).toBe(true);

    // Fallback to quotedTotalMinor + tipMinor when both finalChargeMinor and finalTotalMinor are absent
    const { finalTotalMinor: _omittedFinalTotal, ...ctxQuotedOnly } = ctxWithoutFinalCharge;
    expect(
      evaluateChaosPaymentInvariant(
        { ...baseSession, context: ctxQuotedOnly },
        [intent('pi_1', 1838), intent('pi_2', 893)],
        [],
      ).singleChargePreserved,
    ).toBe(false);
    expect(
      evaluateChaosPaymentInvariant(
        {
          ...baseSession,
          context: {
            ...ctxQuotedOnly,
            capturedAmountMinor: 2138,
            paymentIntents: [
              { ...(baseSession.context.paymentIntents as Record<string, unknown>[])[0] },
              {
                ...(baseSession.context.paymentIntents as Record<string, unknown>[])[1],
                capturedAmountMinor: 300,
              },
            ],
          },
        },
        [intent('pi_1', 1838), intent('pi_2', 300)],
        [],
      ).singleChargePreserved,
    ).toBe(true);
  });

  it('advances the chaos clock from event timestamps so no-show waits are enforced and satisfied', async () => {
    const noShowWorkflow = validateWorkflow({
      id: 'wf_chaos_no_show',
      tenantId: 'tnt_chaos',
      name: 'Chaos No-Show Flow',
      version: 1,
      initialState: 'Quote',
      states: {
        Quote: {
          id: 'Quote',
          label: 'Quote',
          uiStepSchema: { stepType: 'payment_authorization' },
          transitions: [
            {
              event: 'HOLD',
              target: 'Held',
              allowedActors: ['customer'],
              effects: [{ type: 'CREATE_PAYMENT_HOLD' }],
            },
          ],
        },
        Held: {
          id: 'Held',
          label: 'Held',
          uiStepSchema: { stepType: 'live_fulfillment' },
          transitions: [
            {
              event: 'ARRIVE',
              target: 'Arrived',
              allowedActors: ['operator'],
              effects: [{ type: 'ASSIGN_OPERATOR' }],
            },
          ],
        },
        Arrived: {
          id: 'Arrived',
          label: 'Arrived',
          uiStepSchema: { stepType: 'live_fulfillment' },
          transitions: [
            {
              event: 'NO_SHOW',
              target: 'NoShow',
              allowedActors: ['operator'],
              effects: [
                {
                  type: 'APPLY_CANCELLATION_POLICY',
                  params: {
                    mode: 'no_show',
                    noShowWaitSeconds: 300,
                    noShowFeeMinor: 500,
                    onEarlyNoShow: 'reject',
                  },
                },
              ],
            },
          ],
        },
        NoShow: {
          id: 'NoShow',
          label: 'No Show',
          terminal: true,
          uiStepSchema: { stepType: 'receipt' },
        },
      },
    });

    const buildInput = (noShowTimestamp: string | undefined) => ({
      product: PRODUCT,
      ruleSet: RULESET,
      cart: { quantity: 1, inputs: {}, metrics: { distanceMiles: 4 } },
      environment: { timestamp: '2026-03-01T10:00:00.000Z' },
      workflow: noShowWorkflow,
      faults: [],
      events: [
        {
          event: 'HOLD',
          actor: { id: 'rider_1', role: 'customer' },
          payload: { paymentMethodId: 'pm_card' },
          timestamp: '2026-03-01T10:00:05.000Z',
        },
        {
          event: 'ARRIVE',
          actor: { id: 'driver_1', role: 'operator' },
          timestamp: '2026-03-01T10:05:00.000Z',
        },
        {
          event: 'NO_SHOW',
          actor: { id: 'driver_1', role: 'operator' },
          ...(noShowTimestamp ? { timestamp: noShowTimestamp } : {}),
        },
      ],
    });

    // 10 s after arrival: refused.
    const early = await runChaosSimulation(buildInput('2026-03-01T10:05:10.000Z'));
    expect(early.ok).toBe(false);
    expect(early.error?.event).toBe('NO_SHOW');
    expect(early.error?.code).toBe('NO_SHOW_WAIT_NOT_ELAPSED');
    expect(early.finalState).toBe('Arrived');

    // 340 s after arrival: passes.
    const late = await runChaosSimulation(buildInput('2026-03-01T10:10:40.000Z'));
    expect(late.error).toBeUndefined();
    expect(late.ok).toBe(true);
    expect(late.finalState).toBe('NoShow');

    // A step without a timestamp keeps the current clock (0 s after arrival): refused.
    const untimed = await runChaosSimulation(buildInput(undefined));
    expect(untimed.ok).toBe(false);
    expect(untimed.error?.code).toBe('NO_SHOW_WAIT_NOT_ELAPSED');

    // The clock never moves backwards: an earlier timestamp behaves like "no time passed".
    const backwards = await runChaosSimulation(buildInput('2026-03-01T09:00:00.000Z'));
    expect(backwards.ok).toBe(false);
    expect(backwards.error?.code).toBe('NO_SHOW_WAIT_NOT_ELAPSED');

    // An unparseable event timestamp is an input error, not a silent fixed clock.
    const garbage = await runChaosSimulation(buildInput('not-a-date'));
    expect(garbage.ok).toBe(false);
    expect(garbage.stage).toBe('input');
    expect(garbage.error?.message).toContain('events.2.timestamp');
  });

  it('prints the real input error in text mode for simulate --chaos and omits singleCharge when nothing ran', async () => {
    const dir = makeTempDir();
    const inputPath = path.join(dir, 'empty.json');
    writeFileSync(inputPath, '{}');

    const out: string[] = [];
    const err: string[] = [];
    const code = await runCli(['simulate', '--input', inputPath, '--chaos'], {
      cwd: dir,
      stdout: (chunk) => out.push(chunk),
      stderr: (chunk) => err.push(chunk),
    });
    expect(code).toBe(1);
    const stdoutText = out.join('');
    const stderrText = err.join('');
    expect(stdoutText).not.toContain('singleCharge');
    expect(stdoutText).toContain('Chaos not run');
    expect(stderrText).toContain('Invalid chaos simulation input');
    expect(stderrText).toMatch(/^\s*cart: .+$/m);
    // Zod issues are rendered as `path: message` lines, not a raw JSON dump.
    expect(stderrText).not.toContain('"code"');
    expect(stderrText).not.toContain('[\n');

    // JSON shape is preserved; the new `stage` field says no run happened.
    const jsonOut: string[] = [];
    const jsonCode = await runCli(['simulate', '--input', inputPath, '--chaos', '--json'], {
      cwd: dir,
      stdout: (chunk) => jsonOut.push(chunk),
    });
    expect(jsonCode).toBe(1);
    const parsed = JSON.parse(jsonOut.join(''));
    expect(parsed.ok).toBe(false);
    expect(parsed.stage).toBe('input');
    expect(parsed.invariants.evaluated).toBe(false);
    expect(parsed.invariants.singleChargePreserved).toBe(false);
    expect(parsed.error.message).toContain('cart: ');
    expect(parsed.retriesPerformed).toBe(0);

    // A domain document that fails validation is reported with its field path.
    const badProductPath = path.join(dir, 'bad-product.json');
    writeFileSync(
      badProductPath,
      JSON.stringify({
        product: { ...PRODUCT, baseCurrency: 'dollars' },
        ruleSet: RULESET,
        cart: { quantity: 1, inputs: {}, metrics: { distanceMiles: 4 } },
        workflow: WORKFLOW,
      }),
    );
    const badErr: string[] = [];
    const badOut: string[] = [];
    const badCode = await runCli(['simulate', '--input', badProductPath, '--chaos'], {
      cwd: dir,
      stdout: (chunk) => badOut.push(chunk),
      stderr: (chunk) => badErr.push(chunk),
    });
    expect(badCode).toBe(1);
    expect(badOut.join('')).not.toContain('singleCharge');
    expect(badErr.join('')).toContain('baseCurrency');
  });

  it('prints the failing event, code, and message in text mode when a chaos event is refused', async () => {
    const dir = makeTempDir();
    const inputPath = path.join(dir, 'refused.json');
    writeFileSync(
      inputPath,
      JSON.stringify({
        product: PRODUCT,
        ruleSet: RULESET,
        cart: { quantity: 1, inputs: {}, metrics: { distanceMiles: 4 } },
        workflow: WORKFLOW,
        faults: [],
        events: [{ event: 'NOT_AN_EVENT', actor: { id: 'rider_1', role: 'customer' } }],
      }),
    );
    const out: string[] = [];
    const err: string[] = [];
    const code = await runCli(['simulate', '--input', inputPath, '--chaos'], {
      cwd: dir,
      stdout: (chunk) => out.push(chunk),
      stderr: (chunk) => err.push(chunk),
    });
    expect(code).toBe(1);
    expect(out.join('')).toContain('Chaos failed');
    expect(out.join('')).toContain('singleCharge=true');
    expect(err.join('')).toContain('NOT_AN_EVENT');
    expect(err.join('')).toMatch(/\[[A-Z_]+\]/);

    const okOut: string[] = [];
    const okPath = path.join(dir, 'ok.json');
    writeFileSync(
      okPath,
      JSON.stringify({
        product: PRODUCT,
        ruleSet: RULESET,
        cart: { quantity: 1, inputs: {}, metrics: { distanceMiles: 4 } },
        workflow: WORKFLOW,
        events: [
          {
            event: 'HOLD',
            actor: { id: 'rider_1', role: 'customer' },
            payload: { paymentMethodId: 'pm_card' },
          },
        ],
      }),
    );
    const okCode = await runCli(['simulate', '--input', okPath, '--chaos'], {
      cwd: dir,
      stdout: (chunk) => okOut.push(chunk),
    });
    expect(okCode).toBe(0);
    expect(okOut.join('')).toContain('Chaos passed');
    expect(okOut.join('')).toContain('singleCharge=true');
  });
});
