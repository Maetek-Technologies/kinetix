import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  DOWNTOWN_DROPOFF,
  DOWNTOWN_PICKUP,
  METRORIDE_GEOFENCE,
  metrorideRuleSet,
  metrorideStandardProduct,
  metrorideWorkflow,
} from '../../../examples/rideshare-reference/src/metroride-config';
import {
  runCli,
  runInvariantsInProcess,
  runRegressionInProcess,
  runSimulateCommand,
  runSimulateInProcess,
  runValidateCommand,
  validateDomainDocument,
} from '../src';

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(path.join(tmpdir(), 'kinetik-cli-val-'));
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

const SAMPLE_PRODUCT = {
  id: 'prod_pass',
  tenantId: 'tnt_demo',
  slug: 'day-pass',
  name: 'Day Pass',
  archetype: 'digital',
  baseCurrency: 'USD',
  active: true,
  inputSchema: {
    type: 'object',
    properties: {
      quantity: { type: 'number', minimum: 1 },
    },
    required: ['quantity'],
  },
  fulfillmentConfig: {
    deliveryMethod: 'email',
  },
};

const SAMPLE_RULESET = {
  id: 'rs_pass',
  tenantId: 'tnt_demo',
  name: 'Day Pass Rules',
  version: 1,
  currency: 'USD',
  rules: [
    {
      id: 'base_rate',
      name: 'Base Rate',
      phase: 'base_rate',
      priority: 1,
      enabled: true,
      conditions: { all: [] },
      actions: [
        {
          type: 'add_per_unit',
          code: 'PASS_UNIT',
          label: 'Day Pass',
          fact: 'inputs.quantity',
          rateMinor: 1500,
        },
      ],
    },
  ],
};

const SAMPLE_WORKFLOW = {
  id: 'wf_pass',
  tenantId: 'tnt_demo',
  name: 'Linear Checkout',
  version: 1,
  initialState: 'Pay',
  states: {
    Pay: {
      id: 'Pay',
      label: 'Pay',
      terminal: false,
      uiStepSchema: { stepType: 'payment_authorization', title: 'Pay' },
      transitions: [
        {
          event: 'SUBMIT_PAYMENT',
          target: 'Receipt',
          allowedActors: ['customer'],
          effects: [{ type: 'CAPTURE_PAYMENT' }],
        },
      ],
    },
    Receipt: {
      id: 'Receipt',
      label: 'Receipt',
      terminal: true,
      uiStepSchema: { stepType: 'receipt', title: 'Receipt' },
      transitions: [],
    },
  },
};

describe('validate & simulate commands', () => {
  it('validates domain directories and emits clean JSON via runCli --json', async () => {
    const dir = makeTempDir();
    mkdirSync(path.join(dir, 'config/products'), { recursive: true });
    mkdirSync(path.join(dir, 'config/rulesets'), { recursive: true });
    mkdirSync(path.join(dir, 'config/workflows'), { recursive: true });
    mkdirSync(path.join(dir, 'config/screens'), { recursive: true });

    writeFileSync(path.join(dir, 'config/products/pass.json'), JSON.stringify(SAMPLE_PRODUCT));
    writeFileSync(path.join(dir, 'config/rulesets/pass.json'), JSON.stringify(SAMPLE_RULESET));
    writeFileSync(path.join(dir, 'config/workflows/pass.json'), JSON.stringify(SAMPLE_WORKFLOW));
    writeFileSync(
      path.join(dir, 'config/screens/home.mobile.json'),
      JSON.stringify({
        id: 'home-mobile',
        title: 'Home',
        target: 'mobile',
        patterns: ['bottom_sheet', 'floating_action_button'],
        minTouchTargetPx: 48,
      }),
    );

    const validOut: string[] = [];
    const exitOk = await runCli(['validate', '--json'], {
      cwd: dir,
      stdout: (chunk) => validOut.push(chunk),
    });
    expect(exitOk).toBe(0);
    const parsedOk = JSON.parse(validOut.join('')) as { ok: boolean; checkedFiles: number };
    expect(parsedOk.ok).toBe(true);
    expect(parsedOk.checkedFiles).toBe(4);
    expect(validOut.join('')).not.toContain('\x1b[');

    // Add a workflow with a dangling transition and verify failure
    const badWorkflow = {
      ...SAMPLE_WORKFLOW,
      states: {
        Pay: {
          ...SAMPLE_WORKFLOW.states.Pay,
          transitions: [
            {
              event: 'BROKEN',
              target: 'NonExistent',
              allowedActors: ['customer'],
              effects: [],
            },
          ],
        },
      },
    };
    const badFile = path.join(dir, 'config/workflows/bad.json');
    writeFileSync(badFile, JSON.stringify(badWorkflow));

    const result = runValidateCommand({ cwd: dir, file: badFile, kind: 'workflow' });
    expect(result.ok).toBe(false);
    expect(result.results[0]?.issues.length).toBeGreaterThan(0);
  });

  it('runs deterministic pricing and workflow simulation in-process', () => {
    const dir = makeTempDir();
    const inputPath = path.join(dir, 'sim.json');
    writeFileSync(
      inputPath,
      JSON.stringify({
        product: SAMPLE_PRODUCT,
        ruleSet: SAMPLE_RULESET,
        cart: { inputs: { quantity: 3 } },
        environment: { timestamp: '2026-12-23T15:00:00.000Z' },
        workflow: SAMPLE_WORKFLOW,
        events: [
          {
            event: 'SUBMIT_PAYMENT',
            actor: { id: 'cust_1', role: 'customer' },
            idempotencyKey: 'sim_key_1',
          },
        ],
      }),
    );

    const sim = runSimulateCommand({ cwd: dir, inputPath });
    expect(sim.ok).toBe(true);
    expect(sim.quote?.eligible).toBe(true);
    expect(sim.quote?.totalMinor).toBe(4500);
    expect(sim.workflowRun?.initialState).toBe('Pay');
    expect(sim.workflowRun?.finalState).toBe('Receipt');
    expect(sim.workflowRun?.steps[0]?.effects.map((e) => e.type)).toEqual(['CAPTURE_PAYMENT']);
  });

  it('resolves domain directories relative to configPath directory even when invoked from another cwd', async () => {
    const projectDir = makeTempDir();
    const unrelatedCwd = makeTempDir();

    mkdirSync(path.join(projectDir, 'domain/products'), { recursive: true });
    mkdirSync(path.join(projectDir, 'domain/rulesets'), { recursive: true });
    mkdirSync(path.join(projectDir, 'domain/workflows'), { recursive: true });
    mkdirSync(path.join(projectDir, 'domain/screens'), { recursive: true });

    writeFileSync(
      path.join(projectDir, 'kinetik.config.json'),
      JSON.stringify({
        name: 'remote-workspace',
        domain: {
          productsDir: 'domain/products',
          ruleSetsDir: 'domain/rulesets',
          workflowsDir: 'domain/workflows',
          screensDir: 'domain/screens',
        },
      }),
    );
    writeFileSync(
      path.join(projectDir, 'domain/products/pass.json'),
      JSON.stringify(SAMPLE_PRODUCT),
    );
    writeFileSync(
      path.join(projectDir, 'domain/rulesets/pass.json'),
      JSON.stringify(SAMPLE_RULESET),
    );
    writeFileSync(
      path.join(projectDir, 'domain/workflows/pass.json'),
      JSON.stringify(SAMPLE_WORKFLOW),
    );
    writeFileSync(
      path.join(projectDir, 'domain/screens/home.mobile.json'),
      JSON.stringify({
        id: 'home-mobile',
        title: 'Home',
        target: 'mobile',
        patterns: ['bottom_sheet', 'floating_action_button'],
        minTouchTargetPx: 48,
      }),
    );

    const relConfigPath = path.relative(unrelatedCwd, path.join(projectDir, 'kinetik.config.json'));

    const result = runValidateCommand({
      cwd: unrelatedCwd,
      configPath: relConfigPath,
    });
    expect(result.ok).toBe(true);
    expect(result.checkedFiles).toBe(5);
    expect(result.validCount).toBe(5);
    expect(result.invalidCount).toBe(0);
    expect(result.warnings).toEqual([]);

    const cliOut: string[] = [];
    const exitCode = await runCli(['validate', '--config', relConfigPath, '--json'], {
      cwd: unrelatedCwd,
      stdout: (chunk) => cliOut.push(chunk),
    });
    expect(exitCode).toBe(0);
    const parsed = JSON.parse(cliOut.join('')) as {
      ok: boolean;
      checkedFiles: number;
      warnings: unknown[];
    };
    expect(parsed.ok).toBe(true);
    expect(parsed.checkedFiles).toBe(5);
    expect(parsed.warnings).toEqual([]);
  });

  it('warns (and fails strict) for missing configured domain directories, but only notes empty ones', async () => {
    const projectDir = makeTempDir();
    const unrelatedCwd = makeTempDir();

    mkdirSync(path.join(projectDir, 'domain/products'), { recursive: true });
    mkdirSync(path.join(projectDir, 'domain/rulesets'), { recursive: true });
    // domain/rulesets is intentionally empty; domain/workflows and domain/screens are intentionally missing

    writeFileSync(
      path.join(projectDir, 'kinetik.config.json'),
      JSON.stringify({
        name: 'partial-workspace',
        domain: {
          productsDir: 'domain/products',
          ruleSetsDir: 'domain/rulesets',
          workflowsDir: 'domain/workflows',
          screensDir: 'domain/screens',
        },
      }),
    );
    writeFileSync(
      path.join(projectDir, 'domain/products/pass.json'),
      JSON.stringify(SAMPLE_PRODUCT),
    );

    const relConfigPath = path.relative(unrelatedCwd, path.join(projectDir, 'kinetik.config.json'));

    const nonStrict = runValidateCommand({
      cwd: unrelatedCwd,
      configPath: relConfigPath,
    });
    expect(nonStrict.ok).toBe(true);
    expect(nonStrict.checkedFiles).toBe(2);
    // An existing-but-empty directory is an informational note, not a warning.
    expect(nonStrict.warnings.map((w) => w.code)).toEqual([
      'DOMAIN_DIR_MISSING',
      'DOMAIN_DIR_MISSING',
    ]);
    expect(nonStrict.notes.map((n) => n.code)).toEqual(['DOMAIN_DIR_EMPTY']);
    expect(nonStrict.notes[0]?.path).toBe('domain.ruleSetsDir');

    const strictResult = runValidateCommand({
      cwd: unrelatedCwd,
      configPath: relConfigPath,
      strict: true,
    });
    // Strict still fails, but only because two configured directories are missing.
    expect(strictResult.ok).toBe(false);
    expect(strictResult.warnings).toHaveLength(2);
    expect(strictResult.notes).toHaveLength(1);

    const cliOut: string[] = [];
    const exitStrict = await runCli(['validate', '--config', relConfigPath, '--strict', '--json'], {
      cwd: unrelatedCwd,
      stdout: (chunk) => cliOut.push(chunk),
    });
    expect(exitStrict).toBe(1);
    const parsedStrict = JSON.parse(cliOut.join('')) as {
      ok: boolean;
      warnings: Array<{ code: string }>;
    };
    expect(parsedStrict.ok).toBe(false);
    expect(parsedStrict.warnings).toHaveLength(2);

    // Text mode names the cause instead of the contradictory "Invalid: 2/2 passed".
    const textOut: string[] = [];
    const textErr: string[] = [];
    const exitText = await runCli(['validate', '--config', relConfigPath, '--strict'], {
      cwd: unrelatedCwd,
      stdout: (chunk) => textOut.push(chunk),
      stderr: (chunk) => textErr.push(chunk),
    });
    expect(exitText).toBe(1);
    expect(textOut.join('')).toContain('Failed (strict): 2/2 files valid, 2 warnings');
    expect(textOut.join('')).not.toContain('Invalid');
    expect(textOut.join('')).not.toContain('passed');
    expect(textErr.join('')).toContain('Warning [DOMAIN_DIR_MISSING] (domain.workflowsDir)');
    expect(textErr.join('')).not.toContain('Warning [DOMAIN_DIR_EMPTY]');
    expect(textOut.join('')).toContain('Note [DOMAIN_DIR_EMPTY] (domain.ruleSetsDir)');

    // Once the missing directories exist (even empty), strict passes.
    mkdirSync(path.join(projectDir, 'domain/workflows'), { recursive: true });
    mkdirSync(path.join(projectDir, 'domain/screens'), { recursive: true });
    const strictEmpty = runValidateCommand({
      cwd: unrelatedCwd,
      configPath: relConfigPath,
      strict: true,
    });
    expect(strictEmpty.ok).toBe(true);
    expect(strictEmpty.warnings).toEqual([]);
    expect(strictEmpty.notes).toHaveLength(3);
  });

  it('passes kinetik validate --strict right after kinetik init and prints a truthful summary', async () => {
    const dir = makeTempDir();
    expect(await runCli(['init', '--name', 'fresh'], { cwd: dir, stdout: () => {} })).toBe(0);

    const out: string[] = [];
    const err: string[] = [];
    const exit = await runCli(['validate', '--strict'], {
      cwd: dir,
      stdout: (chunk) => out.push(chunk),
      stderr: (chunk) => err.push(chunk),
    });
    expect(err.join('')).toBe('');
    expect(exit).toBe(0);
    expect(out.join('')).toContain('Valid: 1/1 files valid');
    expect(out.join('')).not.toContain('warning');

    // Non-strict runs with warnings stay valid but say so.
    rmSync(path.join(dir, 'config/screens'), { recursive: true, force: true });
    const warnOut: string[] = [];
    const warnExit = await runCli(['validate'], {
      cwd: dir,
      stdout: (chunk) => warnOut.push(chunk),
      stderr: () => {},
    });
    expect(warnExit).toBe(0);
    expect(warnOut.join('')).toContain('Valid: 1/1 files valid, 1 warning');
    expect(warnOut.join('')).not.toContain('1 warnings');

    // Text mode prints each invalid file's issues, not only the count.
    mkdirSync(path.join(dir, 'config/screens'), { recursive: true });
    writeFileSync(
      path.join(dir, 'config/screens/bad.json'),
      JSON.stringify({
        id: 'bad',
        title: 'Bad',
        target: 'desktop',
        patterns: ['floating_action_button'],
      }),
    );
    const badOut: string[] = [];
    const badErr: string[] = [];
    const badExit = await runCli(['validate'], {
      cwd: dir,
      stdout: (chunk) => badOut.push(chunk),
      stderr: (chunk) => badErr.push(chunk),
    });
    expect(badExit).toBe(1);
    expect(badOut.join('')).toContain('Invalid: 1/2 files valid');
    expect(badErr.join('')).toContain('bad.json');
    expect(badErr.join('')).toContain('[DISALLOWED_PATTERN] (patterns.0)');
  });

  it('rejects unknown Kinetik.* component names in screens with a did-you-mean suggestion', async () => {
    const screen = {
      id: 'home',
      title: 'Home',
      target: 'web',
      patterns: ['responsive_breakpoints'],
    };

    const typo = validateDomainDocument('screen', { ...screen, components: ['Kinetik.Pagee'] });
    expect(typo.valid).toBe(false);
    expect(typo.issues).toEqual([
      expect.objectContaining({ code: 'UNKNOWN_COMPONENT', path: 'components.0' }),
    ]);
    expect(typo.issues[0]?.message).toContain('"Kinetik.Pagee"');
    expect(typo.issues[0]?.message).toContain('Did you mean "Kinetik.Page"?');

    const prefixStyle = validateDomainDocument('screen', {
      ...screen,
      components: ['Kinetik.Page', 'KinetikDataGird', 'Kinetik.Zzzzzzzzzzzz'],
    });
    expect(prefixStyle.valid).toBe(false);
    expect(prefixStyle.issues.map((i) => i.path)).toEqual(['components.1', 'components.2']);
    expect(prefixStyle.issues[0]?.message).toContain('Did you mean "Kinetik.DataGrid"?');
    expect(prefixStyle.issues[1]?.message).not.toContain('Did you mean');

    // Built-ins in either spelling, taxonomy commerce components, and app-owned names pass.
    const ok = validateDomainDocument('screen', {
      ...screen,
      components: [
        'Kinetik.Page',
        'Kinetik.DataGrid',
        'Kinetik.Action',
        'Kinetik.Sheet',
        'Kinetik.StatusBanner',
        'Kinetik.TargetProvider',
        'KinetikTargetProvider',
        'QuoteReceiptCard',
        'MyAppHeader',
        'acme.FancyMap',
      ],
    });
    expect(ok).toEqual({ valid: true, kind: 'screen', issues: [] });

    // Archetype issues and component issues are reported together.
    const both = validateDomainDocument('screen', {
      ...screen,
      target: 'desktop',
      patterns: ['floating_action_button'],
      components: ['Kinetik.Pagee'],
    });
    expect(both.issues.map((i) => i.code).sort()).toEqual([
      'DISALLOWED_PATTERN',
      'UNKNOWN_COMPONENT',
    ]);

    const dir = makeTempDir();
    writeFileSync(
      path.join(dir, 'screen.json'),
      JSON.stringify({ ...screen, components: ['Kinetik.Pagee'] }),
    );
    const err: string[] = [];
    const exit = await runCli(
      ['validate', '--file', 'screen.json', '--kind', 'screen', '--strict'],
      {
        cwd: dir,
        stdout: () => {},
        stderr: (chunk) => err.push(chunk),
      },
    );
    expect(exit).toBe(1);
    expect(err.join('')).toContain('[UNKNOWN_COMPONENT] (components.0)');
  });

  it('lists requiredCustomEffects on workflow validation and simulation, rejects missing params.name with MISSING_CUSTOM_EFFECT_NAME, and flags unknown handlers against registeredCustomEffects', () => {
    const customWorkflow = {
      ...SAMPLE_WORKFLOW,
      states: {
        Pay: {
          ...SAMPLE_WORKFLOW.states.Pay,
          onEnterEffects: [{ type: 'CUSTOM', params: { name: 'fraudScreen' } }],
          onExitEffects: [{ type: 'CUSTOM', params: { name: 'auditStepExit' } }],
          transitions: [
            {
              event: 'SUBMIT_PAYMENT',
              target: 'Receipt',
              allowedActors: ['customer'],
              effects: [
                { type: 'CAPTURE_PAYMENT' },
                { type: 'CUSTOM', params: { name: 'notifyWebhook' } },
                { type: 'CUSTOM', params: { name: 'fraudScreen' } },
              ],
            },
          ],
        },
        Receipt: SAMPLE_WORKFLOW.states.Receipt,
      },
    };

    const docVal = validateDomainDocument('workflow', customWorkflow);
    expect(docVal.valid).toBe(true);
    expect(docVal.requiredCustomEffects).toEqual(['auditStepExit', 'fraudScreen', 'notifyWebhook']);

    const sim = runSimulateInProcess({
      product: SAMPLE_PRODUCT,
      ruleSet: SAMPLE_RULESET,
      cart: { inputs: { quantity: 2 } },
      environment: { timestamp: '2026-12-23T15:00:00.000Z' },
      workflow: customWorkflow,
      events: [
        {
          event: 'SUBMIT_PAYMENT',
          actor: { id: 'cust_1', role: 'customer' },
          idempotencyKey: 'sim_custom_1',
        },
      ],
    });
    expect(sim.ok).toBe(true);
    expect(sim.workflowRun?.requiredCustomEffects).toEqual([
      'auditStepExit',
      'fraudScreen',
      'notifyWebhook',
    ]);

    const missingNameWorkflow = {
      ...SAMPLE_WORKFLOW,
      states: {
        Pay: {
          ...SAMPLE_WORKFLOW.states.Pay,
          transitions: [
            {
              event: 'SUBMIT_PAYMENT',
              target: 'Receipt',
              allowedActors: ['customer'],
              effects: [{ type: 'CUSTOM', params: {} }],
            },
          ],
        },
        Receipt: SAMPLE_WORKFLOW.states.Receipt,
      },
    };

    const missingNameVal = validateDomainDocument('workflow', missingNameWorkflow);
    expect(missingNameVal.valid).toBe(false);
    expect(missingNameVal.issues.map((i) => i.code)).toContain('MISSING_CUSTOM_EFFECT_NAME');

    const blankNameWorkflow = {
      ...SAMPLE_WORKFLOW,
      states: {
        Pay: {
          ...SAMPLE_WORKFLOW.states.Pay,
          onEnterEffects: [{ type: 'CUSTOM', params: { name: '   ' } }],
        },
        Receipt: SAMPLE_WORKFLOW.states.Receipt,
      },
    };
    const blankNameVal = validateDomainDocument('workflow', blankNameWorkflow);
    expect(blankNameVal.valid).toBe(false);
    expect(blankNameVal.issues.map((i) => i.code)).toContain('MISSING_CUSTOM_EFFECT_NAME');

    const simMissing = runSimulateInProcess({
      product: SAMPLE_PRODUCT,
      ruleSet: SAMPLE_RULESET,
      cart: { inputs: { quantity: 1 } },
      workflow: missingNameWorkflow,
    });
    expect(simMissing.ok).toBe(false);
    expect(simMissing.error?.message).toContain('MISSING_CUSTOM_EFFECT_NAME');

    // Check against registeredCustomEffects
    const unknownHandlerVal = validateDomainDocument('workflow', customWorkflow, {
      registeredCustomEffects: ['auditStepExit', 'fraudScreen'],
    });
    expect(unknownHandlerVal.valid).toBe(false);
    expect(unknownHandlerVal.requiredCustomEffects).toEqual([
      'auditStepExit',
      'fraudScreen',
      'notifyWebhook',
    ]);
    expect(unknownHandlerVal.issues.map((i) => i.code)).toEqual(['UNKNOWN_CUSTOM_EFFECT']);
    expect(unknownHandlerVal.issues[0]?.message).toContain('notifyWebhook');

    const allRegisteredVal = validateDomainDocument('workflow', customWorkflow, {
      registeredCustomEffects: ['auditStepExit', 'fraudScreen', 'notifyWebhook'],
    });
    expect(allRegisteredVal.valid).toBe(true);
    expect(allRegisteredVal.issues).toEqual([]);

    const dir = makeTempDir();
    const wfPath = path.join(dir, 'custom-wf.json');
    writeFileSync(wfPath, JSON.stringify(customWorkflow));
    const cmdUnknown = runValidateCommand({
      cwd: dir,
      file: wfPath,
      kind: 'workflow',
      registeredCustomEffects: ['fraudScreen'],
    });
    expect(cmdUnknown.ok).toBe(false);
    expect(cmdUnknown.results[0]?.issues.map((i) => i.code)).toEqual([
      'UNKNOWN_CUSTOM_EFFECT',
      'UNKNOWN_CUSTOM_EFFECT',
    ]);
  });

  it('simulates the reference metrorideWorkflow happy path end-to-end with ASSIGN_OPERATOR', () => {
    const sim = runSimulateInProcess({
      product: metrorideStandardProduct,
      ruleSet: metrorideRuleSet,
      cart: {
        inputs: {
          origin: DOWNTOWN_PICKUP,
          destination: DOWNTOWN_DROPOFF,
          vehicleTier: 'standard',
          passengerCount: 2,
        },
        metrics: { distanceMiles: 4.2, durationMinutes: 14 },
        customer: { loyaltyTier: 'gold' },
      },
      environment: {
        timestamp: '2026-12-23T15:00:00.000Z',
        hourOfDay: 15,
        geofences: { downtown: METRORIDE_GEOFENCE },
      },
      workflow: metrorideWorkflow,
      registeredCustomEffects: ['metroride_cancel_with_policy'],
      events: [
        {
          event: 'AUTHORIZE_PAYMENT',
          actor: { id: 'usr_rider_1', role: 'customer' },
          payload: { paymentMethodId: 'pm_card_visa' },
          idempotencyKey: 'sim_mr_1',
        },
        {
          event: 'OPERATOR_ASSIGNED',
          actor: { id: 'drv_42', role: 'operator' },
          idempotencyKey: 'sim_mr_2',
        },
        {
          event: 'TRIP_STARTED',
          actor: { id: 'drv_42', role: 'operator' },
          idempotencyKey: 'sim_mr_3',
        },
        {
          event: 'TRIP_COMPLETED',
          actor: { id: 'drv_42', role: 'operator' },
          payload: { actualDistanceMiles: 4.5, actualDurationMinutes: 15, tipMinor: 300 },
          idempotencyKey: 'sim_mr_4',
        },
      ],
    });

    expect(sim.ok).toBe(true);
    expect(sim.quote?.eligible).toBe(true);
    expect(sim.workflowRun?.initialState).toBe('Quote');
    expect(sim.workflowRun?.finalState).toBe('FinalCaptureAndTip');
    expect(sim.workflowRun?.operatorId).toBe('drv_42');
    expect(sim.workflowRun?.requiredCustomEffects).toEqual(['metroride_cancel_with_policy']);
    expect(sim.workflowRun?.steps.map((s) => s.event)).toEqual([
      'AUTHORIZE_PAYMENT',
      'OPERATOR_ASSIGNED',
      'TRIP_STARTED',
      'TRIP_COMPLETED',
    ]);
  });

  it('handles ASSIGN_OPERATOR conflicts, back-office reassignment, UNASSIGN_OPERATOR, and idempotent replay in simulator', () => {
    const dispatchWorkflow = {
      id: 'wf_dispatch_ops',
      tenantId: 'tnt_demo',
      name: 'Dispatch Ops',
      version: 1,
      initialState: 'Pending',
      states: {
        Pending: {
          id: 'Pending',
          label: 'Pending',
          terminal: false,
          uiStepSchema: { stepType: 'awaiting_assignment', title: 'Pending' },
          transitions: [
            {
              event: 'ASSIGN',
              target: 'Matched',
              allowedActors: ['operator', 'admin', 'system'],
              payloadSchema: {
                type: 'object',
                properties: { operatorId: { type: 'string', minLength: 1 } },
              },
              effects: [{ type: 'ASSIGN_OPERATOR' }],
            },
            {
              event: 'START_WITH_SESSION_GUARD',
              target: 'Done',
              allowedActors: ['operator', 'system'],
              guard: { all: [{ fact: 'session.operatorId', operator: 'exists', value: true }] },
            },
            {
              event: 'START_WITH_CONTEXT_GUARD',
              target: 'Done',
              allowedActors: ['operator', 'system'],
              guard: { all: [{ fact: 'context.operatorId', operator: 'exists', value: true }] },
            },
          ],
        },
        Matched: {
          id: 'Matched',
          label: 'Matched',
          terminal: false,
          uiStepSchema: { stepType: 'live_fulfillment', title: 'Matched' },
          transitions: [
            {
              event: 'REASSIGN',
              target: 'Matched',
              allowedActors: ['operator', 'admin', 'system'],
              payloadSchema: {
                type: 'object',
                properties: { operatorId: { type: 'string', minLength: 1 } },
              },
              effects: [{ type: 'ASSIGN_OPERATOR' }],
            },
            {
              event: 'REASSIGN_LOCKED',
              target: 'Matched',
              allowedActors: ['admin', 'system'],
              payloadSchema: {
                type: 'object',
                properties: { operatorId: { type: 'string', minLength: 1 } },
              },
              effects: [{ type: 'ASSIGN_OPERATOR', params: { allowReassign: false } }],
            },
            {
              event: 'UNASSIGN',
              target: 'Pending',
              allowedActors: ['operator', 'admin', 'system'],
              effects: [{ type: 'UNASSIGN_OPERATOR' }],
            },
            {
              event: 'START_WITH_SESSION_GUARD',
              target: 'Done',
              allowedActors: ['operator', 'system'],
              guard: { all: [{ fact: 'session.operatorId', operator: 'exists', value: true }] },
            },
            {
              event: 'START_WITH_CONTEXT_GUARD',
              target: 'Done',
              allowedActors: ['operator', 'system'],
              guard: { all: [{ fact: 'context.operatorId', operator: 'exists', value: true }] },
            },
          ],
        },
        Done: {
          id: 'Done',
          label: 'Done',
          terminal: true,
          uiStepSchema: { stepType: 'receipt', title: 'Done' },
          transitions: [],
        },
      },
    };

    const baseSim = {
      product: SAMPLE_PRODUCT,
      ruleSet: SAMPLE_RULESET,
      cart: { inputs: { quantity: 1 } },
      workflow: dispatchWorkflow,
    };

    // ASSIGN sets both session.operatorId and context.operatorId (and uses actor.id for operator role)
    const assigned = runSimulateInProcess({
      ...baseSim,
      events: [
        {
          event: 'ASSIGN',
          actor: { id: 'drv_42', role: 'operator' },
          payload: { operatorId: 'drv_spoofed' },
        },
        {
          event: 'START_WITH_CONTEXT_GUARD',
          actor: { id: 'drv_42', role: 'operator' },
        },
      ],
    });
    expect(assigned.ok).toBe(true);
    expect(assigned.workflowRun?.operatorId).toBe('drv_42');
    expect(assigned.workflowRun?.finalState).toBe('Done');

    // Missing operatorId on system ASSIGN fails with INVALID_TRANSITION_PAYLOAD
    const missingAssignee = runSimulateInProcess({
      ...baseSim,
      events: [{ event: 'ASSIGN', actor: { id: 'sys_1', role: 'system' } }],
    });
    expect(missingAssignee.ok).toBe(false);
    expect(missingAssignee.workflowRun?.error?.message).toContain('operatorId');

    // Second operator cannot overwrite existing assignment
    const operatorConflict = runSimulateInProcess({
      ...baseSim,
      events: [
        { event: 'ASSIGN', actor: { id: 'drv_42', role: 'operator' } },
        { event: 'REASSIGN', actor: { id: 'drv_99', role: 'operator' } },
      ],
    });
    expect(operatorConflict.ok).toBe(false);
    expect(operatorConflict.workflowRun?.error?.message).toContain('already assigned');

    // Admin can reassign when allowReassign !== false
    const adminReassign = runSimulateInProcess({
      ...baseSim,
      events: [
        { event: 'ASSIGN', actor: { id: 'drv_42', role: 'operator' } },
        {
          event: 'REASSIGN',
          actor: { id: 'adm_1', role: 'admin' },
          payload: { operatorId: 'drv_99' },
        },
      ],
    });
    expect(adminReassign.ok).toBe(true);
    expect(adminReassign.workflowRun?.operatorId).toBe('drv_99');

    // Admin reassignment fails when allowReassign === false
    const adminLocked = runSimulateInProcess({
      ...baseSim,
      events: [
        { event: 'ASSIGN', actor: { id: 'drv_42', role: 'operator' } },
        {
          event: 'REASSIGN_LOCKED',
          actor: { id: 'adm_1', role: 'admin' },
          payload: { operatorId: 'drv_99' },
        },
      ],
    });
    expect(adminLocked.ok).toBe(false);
    expect(adminLocked.workflowRun?.error?.message).toContain('already assigned');

    // UNASSIGN_OPERATOR clears session.operatorId and context.operatorId
    const unassignedSessionGuard = runSimulateInProcess({
      ...baseSim,
      events: [
        { event: 'ASSIGN', actor: { id: 'drv_42', role: 'operator' } },
        { event: 'UNASSIGN', actor: { id: 'adm_1', role: 'admin' } },
        { event: 'START_WITH_SESSION_GUARD', actor: { id: 'sys_1', role: 'system' } },
      ],
    });
    expect(unassignedSessionGuard.ok).toBe(false);
    expect(unassignedSessionGuard.workflowRun?.error?.event).toBe('START_WITH_SESSION_GUARD');
    expect(unassignedSessionGuard.workflowRun?.error?.message).toContain('Guard condition failed');

    const unassignedContextGuard = runSimulateInProcess({
      ...baseSim,
      events: [
        { event: 'ASSIGN', actor: { id: 'drv_42', role: 'operator' } },
        { event: 'UNASSIGN', actor: { id: 'adm_1', role: 'admin' } },
        { event: 'START_WITH_CONTEXT_GUARD', actor: { id: 'sys_1', role: 'system' } },
      ],
    });
    expect(unassignedContextGuard.ok).toBe(false);
    expect(unassignedContextGuard.workflowRun?.error?.event).toBe('START_WITH_CONTEXT_GUARD');
    expect(unassignedContextGuard.workflowRun?.error?.message).toContain('Guard condition failed');

    // Replaying UNASSIGN idempotencyKey after re-assignment skips effect execution
    const replayedUnassign = runSimulateInProcess({
      ...baseSim,
      events: [
        { event: 'ASSIGN', actor: { id: 'drv_42', role: 'operator' }, idempotencyKey: 'k_a1' },
        { event: 'UNASSIGN', actor: { id: 'adm_1', role: 'admin' }, idempotencyKey: 'k_u1' },
        { event: 'ASSIGN', actor: { id: 'drv_99', role: 'operator' }, idempotencyKey: 'k_a2' },
        { event: 'UNASSIGN', actor: { id: 'adm_1', role: 'admin' }, idempotencyKey: 'k_u1' },
      ],
    });
    expect(replayedUnassign.ok).toBe(true);
    expect(replayedUnassign.workflowRun?.operatorId).toBe('drv_99');

    // Re-assignment succeeds after unassign
    const clearedSummary = runSimulateInProcess({
      ...baseSim,
      events: [
        { event: 'ASSIGN', actor: { id: 'drv_42', role: 'operator' } },
        { event: 'UNASSIGN', actor: { id: 'adm_1', role: 'admin' } },
      ],
    });
    expect(clearedSummary.ok).toBe(true);
    expect(clearedSummary.workflowRun?.operatorId).toBeUndefined();
    expect(clearedSummary.workflowRun?.finalState).toBe('Pending');
  });

  it('rejects on_demand_service products missing tier or origin/destination schema properties during validation', () => {
    const missingTier = validateDomainDocument('product', {
      ...metrorideStandardProduct,
      inputSchema: {
        type: 'object',
        properties: {
          origin: metrorideStandardProduct.inputSchema.properties?.origin,
          destination: metrorideStandardProduct.inputSchema.properties?.destination,
        },
      },
    });
    expect(missingTier.valid).toBe(false);
    expect(missingTier.issues.some((i) => i.path === 'inputSchema.properties')).toBe(true);

    const missingCoords = validateDomainDocument('product', {
      ...metrorideStandardProduct,
      inputSchema: {
        type: 'object',
        properties: {
          vehicleTier: { type: 'string', enum: ['standard', 'xl'] },
        },
      },
    });
    expect(missingCoords.valid).toBe(false);
    expect(missingCoords.issues.map((i) => i.path)).toContain('inputSchema.properties.origin');
    expect(missingCoords.issues.map((i) => i.path)).toContain('inputSchema.properties.destination');
  });

  it('validates cart inputs with validateProductInputs across simulate, invariants, and regression', async () => {
    const badCart = {
      inputs: {
        origin: DOWNTOWN_PICKUP,
        destination: DOWNTOWN_DROPOFF,
        vehicleTier: 'helicopter',
        passengerCount: 2,
      },
      metrics: { distanceMiles: 3, durationMinutes: 10 },
    };
    const env = {
      timestamp: '2026-12-23T15:00:00.000Z',
      hourOfDay: 15,
      geofences: { downtown: METRORIDE_GEOFENCE },
    };

    const simRes = runSimulateInProcess({
      product: metrorideStandardProduct,
      ruleSet: metrorideRuleSet,
      cart: badCart,
      environment: env,
    });
    expect(simRes.ok).toBe(false);
    expect(simRes.error?.message).toContain('INVALID_SERVICE_TIER');
    expect(simRes.error?.issues?.some((i) => i.code === 'INVALID_SERVICE_TIER')).toBe(true);

    // A bad scenario no longer aborts the batch: it becomes that scenario's INVALID_SCENARIO
    // violation and the remaining scenarios are still evaluated.
    const goodCart = { ...badCart, inputs: { ...badCart.inputs, vehicleTier: 'standard' } };
    const batch = [
      { id: 'good-before', cart: goodCart, environment: env },
      { id: 'bad-tier', cart: badCart, environment: env },
      { id: 'bad-shape', cart: 'not-a-cart' },
      { cart: goodCart, environment: env },
      { id: 'good-after', cart: goodCart, environment: env },
    ];

    const invRes = runInvariantsInProcess({
      product: metrorideStandardProduct,
      ruleSet: metrorideRuleSet,
      scenarios: batch,
      options: {
        monotonicity: [
          { lowerScenarioId: 'good-before', higherScenarioId: 'bad-tier' },
          { lowerScenarioId: 'good-before', higherScenarioId: 'good-after' },
          { lowerScenarioId: 'good-before', higherScenarioId: 'never-defined' },
        ],
      },
    });
    expect(invRes.ok).toBe(false);
    expect(invRes.error).toBeUndefined();
    expect(invRes.invariants?.ok).toBe(false);
    expect(invRes.invariants?.scenariosEvaluated).toBe(2);
    expect(invRes.invariants?.results.map((r) => r.scenarioId)).toEqual([
      'good-before',
      'good-after',
    ]);
    const invalid = invRes.invariants?.violations.filter((v) => v.code === 'INVALID_SCENARIO');
    expect(invalid?.map((v) => v.scenarioId)).toEqual(['bad-tier', 'bad-shape', 'scenarios[3]']);
    expect(invalid?.[0]?.message).toContain('INVALID_SERVICE_TIER');
    expect(
      (invalid?.[0]?.details?.issues as Array<{ code?: string }>).some(
        (i) => i.code === 'INVALID_SERVICE_TIER',
      ),
    ).toBe(true);
    expect(invalid?.[1]?.message).toContain('cart');
    expect(invalid?.[2]?.message).toContain('id');
    expect(invalid?.[2]?.details?.index).toBe(3);
    // No duplicate MISSING_SCENARIO for a scenario already reported as invalid; a scenario
    // that was never supplied is still MISSING_SCENARIO.
    const missing = invRes.invariants?.violations.filter((v) => v.code === 'MISSING_SCENARIO');
    expect(missing?.map((v) => v.scenarioId)).toEqual(['never-defined']);

    const regRes = runRegressionInProcess(
      {
        product: metrorideStandardProduct,
        ruleSet: metrorideRuleSet,
        scenarios: batch,
      },
      metrorideRuleSet,
    );
    expect(regRes.ok).toBe(false);
    expect(regRes.error).toBeUndefined();
    expect(regRes.regression?.ok).toBe(false);
    expect(regRes.regression?.scenariosEvaluated).toBe(2);
    expect(regRes.regression?.diffs.map((d) => d.scenarioId)).toEqual([
      'good-before',
      'good-after',
    ]);
    expect(regRes.regression?.diffs.every((d) => !d.violated)).toBe(true);
    expect(regRes.regression?.invalidScenarios?.map((s) => s.scenarioId)).toEqual([
      'bad-tier',
      'bad-shape',
      'scenarios[3]',
    ]);
    expect(regRes.regression?.invalidScenarios?.[0]?.message).toContain('INVALID_SERVICE_TIER');

    // A structurally wrong top-level input still fails as a whole.
    const notArray = runInvariantsInProcess({
      product: metrorideStandardProduct,
      ruleSet: metrorideRuleSet,
      scenarios: 'nope',
    });
    expect(notArray.ok).toBe(false);
    expect(notArray.invariants).toBeUndefined();
    expect(notArray.error?.message).toBeTruthy();

    // Text mode names each invalid scenario on stderr.
    const dir = makeTempDir();
    writeFileSync(
      path.join(dir, 'inv.json'),
      JSON.stringify({
        product: metrorideStandardProduct,
        ruleSet: metrorideRuleSet,
        scenarios: batch,
      }),
    );
    const err: string[] = [];
    const exit = await runCli(['simulate', '--input', 'inv.json', '--invariants'], {
      cwd: dir,
      stdout: () => {},
      stderr: (chunk) => err.push(chunk),
    });
    expect(exit).toBe(1);
    expect(err.join('')).toContain('[INVALID_SCENARIO] bad-tier');
    expect(err.join('')).toContain('[INVALID_SCENARIO] scenarios[3]');
  });

  it('warns with OPERATOR_METRICS_PAYLOAD_KEYS when allowOperatorMetrics is on and the payload declares none of the metric keys', () => {
    const build = (properties: Record<string, unknown>) => ({
      ...SAMPLE_WORKFLOW,
      states: {
        Pay: {
          ...SAMPLE_WORKFLOW.states.Pay,
          transitions: [
            {
              event: 'SUBMIT_PAYMENT',
              target: 'Receipt',
              allowedActors: ['operator'],
              payloadSchema: { type: 'object', properties },
              effects: [
                { type: 'RECALCULATE_FINAL_QUOTE', params: { allowOperatorMetrics: true } },
              ],
            },
          ],
        },
        Receipt: SAMPLE_WORKFLOW.states.Receipt,
      },
    });

    const wrong = validateDomainDocument('workflow', build({ distanceMiles: { type: 'number' } }));
    expect(wrong.valid).toBe(true);
    expect(wrong.warnings?.map((warning) => warning.code)).toEqual([
      'OPERATOR_METRICS_PAYLOAD_KEYS',
    ]);

    const right = validateDomainDocument(
      'workflow',
      build({ actualDistanceMiles: { type: 'number' } }),
    );
    expect(right.valid).toBe(true);
    expect(right.warnings).toBeUndefined();
  });

  it('rejects invalid built-in effect params and unknown referenceState while keeping open effects unrestricted', async () => {
    const validWorkflow = {
      ...SAMPLE_WORKFLOW,
      states: {
        Pay: {
          ...SAMPLE_WORKFLOW.states.Pay,
          onEnterEffects: [
            { type: 'EMIT_DISPATCH_EVENT', params: { channel: 'nearby', radiusKm: 4 } },
            { type: 'SEND_NOTIFICATION', params: { template: 'ready', locale: 'en-US' } },
          ],
          transitions: [
            {
              event: 'SUBMIT_PAYMENT',
              target: 'Receipt',
              allowedActors: ['customer'],
              effects: [
                {
                  type: 'RECALCULATE_FINAL_QUOTE',
                  params: { enforceEligibility: true, metadata: { source: 'gps' } },
                },
                {
                  type: 'APPLY_CANCELLATION_POLICY',
                  params: { mode: 'no_show', referenceState: 'Pay', onEarlyNoShow: 'reject' },
                },
                { type: 'CUSTOM', params: { name: 'auditHook', arbitrary: 42 } },
              ],
            },
          ],
        },
        Receipt: SAMPLE_WORKFLOW.states.Receipt,
      },
    };
    expect(validateDomainDocument('workflow', validWorkflow).valid).toBe(true);

    const invalidCases: Array<{
      name: string;
      effect: unknown;
      expectedPath: string;
      expectedCode: string;
    }> = [
      {
        name: 'misspelled mode',
        effect: { type: 'APPLY_CANCELLATION_POLICY', params: { mode: 'noshow' } },
        expectedPath: 'states.Pay.transitions[0].effects[0].params.mode',
        expectedCode: 'INVALID_EFFECT_PARAMS',
      },
      {
        name: 'misspelled onFailure',
        effect: { type: 'COLLECT_PAYMENT_SHORTFALL', params: { onFailure: 'recordshortfall' } },
        expectedPath: 'states.Pay.transitions[0].effects[0].params.onFailure',
        expectedCode: 'INVALID_EFFECT_PARAMS',
      },
      {
        name: 'unknown referenceState',
        effect: { type: 'APPLY_CANCELLATION_POLICY', params: { referenceState: 'MissingState' } },
        expectedPath: 'states.Pay.transitions[0].effects[0].params.referenceState',
        expectedCode: 'UNKNOWN_EFFECT_REFERENCE_STATE',
      },
      {
        name: 'unknown param key freeWindow',
        effect: { type: 'APPLY_CANCELLATION_POLICY', params: { freeWindow: 60 } },
        expectedPath: 'states.Pay.transitions[0].effects[0].params.freeWindow',
        expectedCode: 'INVALID_EFFECT_PARAMS',
      },
      {
        name: 'typo enforceEligiblity',
        effect: { type: 'RECALCULATE_FINAL_QUOTE', params: { enforceEligiblity: true } },
        expectedPath: 'states.Pay.transitions[0].effects[0].params.enforceEligiblity',
        expectedCode: 'INVALID_EFFECT_PARAMS',
      },
      {
        name: 'invalid onEarlyNoShow',
        effect: { type: 'APPLY_CANCELLATION_POLICY', params: { onEarlyNoShow: 'invalid' } },
        expectedPath: 'states.Pay.transitions[0].effects[0].params.onEarlyNoShow',
        expectedCode: 'INVALID_EFFECT_PARAMS',
      },
      {
        name: 'stray key on UNASSIGN_OPERATOR',
        effect: { type: 'UNASSIGN_OPERATOR', params: { force: true } },
        expectedPath: 'states.Pay.transitions[0].effects[0].params.force',
        expectedCode: 'INVALID_EFFECT_PARAMS',
      },
    ];

    for (const tc of invalidCases) {
      const wf = {
        ...SAMPLE_WORKFLOW,
        states: {
          Pay: {
            ...SAMPLE_WORKFLOW.states.Pay,
            transitions: [
              {
                event: 'SUBMIT_PAYMENT',
                target: 'Receipt',
                allowedActors: ['customer'],
                effects: [tc.effect],
              },
            ],
          },
          Receipt: SAMPLE_WORKFLOW.states.Receipt,
        },
      };
      const result = validateDomainDocument('workflow', wf);
      expect(result.valid, tc.name).toBe(false);
      expect(
        result.issues.some((i) => i.path === tc.expectedPath && i.code === tc.expectedCode),
        `${tc.name}: expected code ${tc.expectedCode} at path ${tc.expectedPath}, got ${JSON.stringify(result.issues)}`,
      ).toBe(true);
    }

    // Verify CLI `kinetik validate --file ... --kind workflow --json` preserves documented graph codes
    const cliDir = makeTempDir();
    const cliBadWfPath = path.join(cliDir, 'bad-wf.json');
    writeFileSync(
      cliBadWfPath,
      JSON.stringify({
        ...SAMPLE_WORKFLOW,
        states: {
          Pay: {
            ...SAMPLE_WORKFLOW.states.Pay,
            transitions: [
              {
                event: 'SUBMIT_PAYMENT',
                target: 'Receipt',
                allowedActors: ['admin'],
                payloadSchema: { type: 'object', properties: { amountMinor: { type: 'number' } } },
                effects: [
                  {
                    type: 'APPLY_CANCELLATION_POLICY',
                    params: { mode: 'noshow', referenceState: 'GhostState' },
                  },
                  { type: 'REFUND_PAYMENT' },
                ],
              },
            ],
          },
          Receipt: SAMPLE_WORKFLOW.states.Receipt,
        },
      }),
    );
    const cliOut: string[] = [];
    const cliExit = await runCli(
      ['validate', '--file', cliBadWfPath, '--kind', 'workflow', '--json'],
      { cwd: cliDir, stdout: (chunk) => cliOut.push(chunk) },
    );
    expect(cliExit).toBe(1);
    const cliJson = JSON.parse(cliOut.join('')) as {
      ok: boolean;
      results: Array<{ issues: Array<{ code: string; path: string }> }>;
    };
    expect(cliJson.ok).toBe(false);
    const cliCodes = cliJson.results[0]?.issues.map((i) => i.code);
    expect(cliCodes).toEqual(
      expect.arrayContaining([
        'INVALID_EFFECT_PARAMS',
        'UNKNOWN_EFFECT_REFERENCE_STATE',
        'REFUND_PAYLOAD_AMOUNT_KEY',
      ]),
    );
    expect(cliCodes).not.toContain('custom');
  });

  it('blocks workflow simulation on ineligible quotes while preserving pricing-only ok: true', () => {
    const eligibilityRuleSet = {
      ...SAMPLE_RULESET,
      rules: [
        {
          id: 'min_qty',
          name: 'Minimum Quantity',
          phase: 'eligibility',
          priority: 1,
          enabled: true,
          conditions: { all: [{ fact: 'inputs.quantity', operator: 'lt', value: 2 }] },
          actions: [{ type: 'reject', code: 'MIN_QTY', message: 'Minimum quantity is 2' }],
        },
        ...SAMPLE_RULESET.rules,
      ],
    };

    const pricingOnly = runSimulateInProcess({
      product: SAMPLE_PRODUCT,
      ruleSet: eligibilityRuleSet,
      cart: { inputs: { quantity: 1 } },
    });
    expect(pricingOnly.ok).toBe(true);
    expect(pricingOnly.quote?.eligible).toBe(false);
    expect(pricingOnly.quote?.rejections.map((r) => r.code)).toEqual(['MIN_QTY']);

    const withWorkflow = runSimulateInProcess({
      product: SAMPLE_PRODUCT,
      ruleSet: eligibilityRuleSet,
      cart: { inputs: { quantity: 1 } },
      workflow: SAMPLE_WORKFLOW,
      events: [{ event: 'SUBMIT_PAYMENT', actor: { id: 'cust_1', role: 'customer' } }],
    });
    expect(withWorkflow.ok).toBe(false);
    expect(withWorkflow.workflowRun).toBeUndefined();
    expect(withWorkflow.error?.message).toContain('Cannot simulate workflow: quote is ineligible');
    expect(withWorkflow.error?.message).toContain('MIN_QTY: Minimum quantity is 2');
    expect(withWorkflow.quote?.eligible).toBe(false);
    expect(Array.isArray(withWorkflow.quote?.trace)).toBe(true);
    expect(withWorkflow.quote?.trace.length).toBeGreaterThan(0);
  });

  it('rejects REFUND_PAYMENT transitions declaring ambiguous payloadSchema amount keys without refundAmountMinor', () => {
    const buildWf = (
      properties: Record<string, { type: 'number' | 'string' }>,
      useOnEnter = false,
    ) => ({
      ...SAMPLE_WORKFLOW,
      states: {
        Pay: {
          ...SAMPLE_WORKFLOW.states.Pay,
          transitions: [
            {
              event: 'SUBMIT_PAYMENT',
              target: 'Receipt',
              allowedActors: ['admin'],
              payloadSchema: { type: 'object', properties },
              effects: useOnEnter ? [] : [{ type: 'REFUND_PAYMENT' }],
            },
          ],
        },
        Receipt: {
          ...SAMPLE_WORKFLOW.states.Receipt,
          ...(useOnEnter ? { onEnterEffects: [{ type: 'REFUND_PAYMENT' }] } : {}),
        },
      },
    });

    const badTransition = validateDomainDocument(
      'workflow',
      buildWf({ amountMinor: { type: 'number' } }),
    );
    expect(badTransition.valid).toBe(false);
    expect(
      badTransition.issues.some(
        (i) =>
          i.code === 'REFUND_PAYLOAD_AMOUNT_KEY' &&
          i.path === 'states.Pay.transitions[0].payloadSchema.properties.amountMinor' &&
          i.message.includes('refundAmountMinor'),
      ),
    ).toBe(true);

    const badOnEnter = validateDomainDocument(
      'workflow',
      buildWf({ refundAmount: { type: 'number' } }, true),
    );
    expect(badOnEnter.valid).toBe(false);
    expect(
      badOnEnter.issues.some(
        (i) =>
          i.code === 'REFUND_PAYLOAD_AMOUNT_KEY' &&
          i.path === 'states.Pay.transitions[0].payloadSchema.properties.refundAmount' &&
          i.message.includes('refundAmountMinor'),
      ),
    ).toBe(true);

    expect(
      validateDomainDocument(
        'workflow',
        buildWf({ refundAmountMinor: { type: 'number' }, reason: { type: 'string' } }),
      ).valid,
    ).toBe(true);
    expect(validateDomainDocument('workflow', buildWf({ reason: { type: 'string' } })).valid).toBe(
      true,
    );
  });

  it('enforces APPLY_CANCELLATION_POLICY early no-show wait window and exposes simulation note in runSimulateInProcess', () => {
    const noShowProduct = {
      id: 'prod_noshow',
      tenantId: 'tnt_demo',
      slug: 'noshow-ride',
      name: 'No-Show Ride',
      archetype: 'on_demand_service',
      baseCurrency: 'USD',
      active: true,
      inputSchema: {
        type: 'object',
        properties: {
          origin: {
            type: 'object',
            properties: { lat: { type: 'number' }, lng: { type: 'number' } },
            required: ['lat', 'lng'],
          },
          destination: {
            type: 'object',
            properties: { lat: { type: 'number' }, lng: { type: 'number' } },
            required: ['lat', 'lng'],
          },
          vehicleTier: { type: 'string', enum: ['standard'] },
        },
        required: ['origin', 'destination', 'vehicleTier'],
      },
      fulfillmentConfig: {
        requiresOperatorMatch: true,
        requiresOriginDestination: true,
        supportsLiveMetering: false,
        cancellationPolicy: {
          freeWindowSeconds: 120,
          feeMinor: 500,
          noShowWaitSeconds: 300,
          noShowFeeMinor: 500,
        },
      },
    };

    const makeNoShowWorkflow = (params: Record<string, unknown>) => ({
      id: 'wf_noshow',
      tenantId: 'tnt_demo',
      name: 'No-Show Workflow',
      version: 1,
      initialState: 'Requested',
      states: {
        Requested: {
          id: 'Requested',
          label: 'Requested',
          terminal: false,
          uiStepSchema: { stepType: 'awaiting_assignment', title: 'Requested' },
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
          terminal: false,
          uiStepSchema: { stepType: 'live_fulfillment', title: 'Arrived' },
          transitions: [
            {
              event: 'MARK_NO_SHOW',
              target: 'NoShow',
              allowedActors: ['operator'],
              effects: [{ type: 'APPLY_CANCELLATION_POLICY', params }],
            },
          ],
        },
        NoShow: {
          id: 'NoShow',
          label: 'No Show',
          terminal: true,
          uiStepSchema: { stepType: 'receipt', title: 'No Show' },
          transitions: [],
        },
      },
    });

    const baseInput = {
      product: noShowProduct,
      ruleSet: {
        ...SAMPLE_RULESET,
        rules: [
          {
            ...SAMPLE_RULESET.rules[0],
            actions: [{ type: 'add_fixed', code: 'BASE', label: 'Base', amountMinor: 1500 }],
          },
        ],
      },
      cart: {
        inputs: {
          origin: DOWNTOWN_PICKUP,
          destination: DOWNTOWN_DROPOFF,
          vehicleTier: 'standard',
        },
      },
      environment: { timestamp: '2026-12-23T15:00:00.000Z' },
      session: { timestamp: '2026-12-23T15:00:00.000Z' },
    };

    // Explicit referenceState: 10s elapsed of 300s -> rejected with NO_SHOW_WAIT_NOT_ELAPSED
    const earlyWithRef = runSimulateInProcess({
      ...baseInput,
      workflow: makeNoShowWorkflow({
        mode: 'no_show',
        referenceState: 'Arrived',
        onEarlyNoShow: 'reject',
      }),
      events: [
        {
          event: 'ARRIVE',
          actor: { id: 'drv_1', role: 'operator' },
          timestamp: '2026-12-23T15:00:00.000Z',
        },
        {
          event: 'MARK_NO_SHOW',
          actor: { id: 'drv_1', role: 'operator' },
          timestamp: '2026-12-23T15:00:10.000Z',
        },
      ],
    });
    expect(earlyWithRef.ok).toBe(false);
    expect(earlyWithRef.workflowRun?.finalState).toBe('Arrived');
    expect(earlyWithRef.workflowRun?.steps).toHaveLength(1);
    expect(earlyWithRef.workflowRun?.error?.code).toBe('NO_SHOW_WAIT_NOT_ELAPSED');
    expect(earlyWithRef.workflowRun?.error?.message).toContain('290s remaining');
    expect(earlyWithRef.workflowRun?.note).toContain('kinetik simulate --chaos');

    // Without referenceState (origin-state fallback): 10s elapsed -> rejected
    const earlyOrigin = runSimulateInProcess({
      ...baseInput,
      workflow: makeNoShowWorkflow({
        mode: 'no_show',
        onEarlyNoShow: 'reject',
      }),
      events: [
        {
          event: 'ARRIVE',
          actor: { id: 'drv_1', role: 'operator' },
          timestamp: '2026-12-23T15:00:00.000Z',
        },
        {
          event: 'MARK_NO_SHOW',
          actor: { id: 'drv_1', role: 'operator' },
          timestamp: '2026-12-23T15:00:10.000Z',
        },
      ],
    });
    expect(earlyOrigin.ok).toBe(false);
    expect(earlyOrigin.workflowRun?.error?.code).toBe('NO_SHOW_WAIT_NOT_ELAPSED');

    // At 300s elapsed -> allowed
    const afterWait = runSimulateInProcess({
      ...baseInput,
      workflow: makeNoShowWorkflow({
        mode: 'no_show',
        referenceState: 'Arrived',
        onEarlyNoShow: 'reject',
      }),
      events: [
        {
          event: 'ARRIVE',
          actor: { id: 'drv_1', role: 'operator' },
          timestamp: '2026-12-23T15:00:00.000Z',
        },
        {
          event: 'MARK_NO_SHOW',
          actor: { id: 'drv_1', role: 'operator' },
          timestamp: '2026-12-23T15:05:00.000Z',
        },
      ],
    });
    expect(afterWait.ok).toBe(true);
    expect(afterWait.workflowRun?.finalState).toBe('NoShow');
    expect(afterWait.workflowRun?.note).toContain('kinetik simulate --chaos');

    // Effect param override of noShowWaitSeconds (60s overrides product 300s)
    const paramOverride = runSimulateInProcess({
      ...baseInput,
      workflow: makeNoShowWorkflow({
        mode: 'no_show',
        onEarlyNoShow: 'reject',
        noShowWaitSeconds: 60,
      }),
      events: [
        {
          event: 'ARRIVE',
          actor: { id: 'drv_1', role: 'operator' },
          timestamp: '2026-12-23T15:00:00.000Z',
        },
        {
          event: 'MARK_NO_SHOW',
          actor: { id: 'drv_1', role: 'operator' },
          timestamp: '2026-12-23T15:01:00.000Z',
        },
      ],
    });
    expect(paramOverride.ok).toBe(true);
    expect(paramOverride.workflowRun?.finalState).toBe('NoShow');

    // Initial state as origin (uses session.createdAt)
    const initialOriginWorkflow = {
      id: 'wf_noshow_init',
      tenantId: 'tnt_demo',
      name: 'No-Show Init',
      version: 1,
      initialState: 'Arrived',
      states: {
        Arrived: {
          id: 'Arrived',
          label: 'Arrived',
          terminal: false,
          uiStepSchema: { stepType: 'live_fulfillment', title: 'Arrived' },
          transitions: [
            {
              event: 'MARK_NO_SHOW',
              target: 'NoShow',
              allowedActors: ['operator'],
              effects: [
                {
                  type: 'APPLY_CANCELLATION_POLICY',
                  params: { mode: 'no_show', onEarlyNoShow: 'reject' },
                },
              ],
            },
          ],
        },
        NoShow: {
          id: 'NoShow',
          label: 'No Show',
          terminal: true,
          uiStepSchema: { stepType: 'receipt', title: 'No Show' },
          transitions: [],
        },
      },
    };
    const earlyInit = runSimulateInProcess({
      ...baseInput,
      workflow: initialOriginWorkflow,
      events: [
        {
          event: 'MARK_NO_SHOW',
          actor: { id: 'drv_1', role: 'operator' },
          timestamp: '2026-12-23T15:00:10.000Z',
        },
      ],
    });
    expect(earlyInit.ok).toBe(false);
    expect(earlyInit.workflowRun?.error?.code).toBe('NO_SHOW_WAIT_NOT_ELAPSED');
  });
});
