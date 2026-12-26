import { type FetchLike, KinetikClientError, createKinetikClient } from '@maetek/kinetik-client';
import type { RuleSet } from '@maetek/kinetik-core';
import {
  DEMO_TOKENS,
  METRORIDE_TENANT_ID,
  createMetroRideApp,
  metrorideRuleSet,
  metrorideStandardProduct,
  metrorideWorkflow,
} from '@maetek/kinetik-example-rideshare';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { App, STUDIO_STORAGE_KEY } from '../src/App';
import {
  buildRebasePlan,
  classifyRebaseArtifact,
  describeRuleSetMergeConflict,
  detectPublishConflicts,
  mergeRuleSet,
  stripAuditAndVersion,
} from '../src/utils/publish-diff';

function withPeakSurgeFactor(ruleSet: RuleSet, factor: number): RuleSet {
  return {
    ...ruleSet,
    rules: ruleSet.rules.map((rule) =>
      rule.id === 'mod_peak_surge'
        ? {
            ...rule,
            actions: rule.actions.map((action) =>
              action.type === 'multiply_subtotal' ? { ...action, factor } : action,
            ),
          }
        : rule,
    ),
  };
}

function getPeakSurgeFactor(ruleSet: RuleSet): number | undefined {
  const rule = ruleSet.rules.find((item) => item.id === 'mod_peak_surge');
  const action = rule?.actions.find((item) => item.type === 'multiply_subtotal');
  return action?.type === 'multiply_subtotal' ? action.factor : undefined;
}

function ensureLocalStorage(): () => void {
  if (typeof globalThis.localStorage !== 'undefined') {
    return () => {};
  }
  const store = new Map<string, string>();
  const memoryStorage: Storage = {
    get length() {
      return store.size;
    },
    clear: () => store.clear(),
    getItem: (key) => store.get(key) ?? null,
    key: (index) => [...store.keys()][index] ?? null,
    removeItem: (key) => {
      store.delete(key);
    },
    setItem: (key, value) => {
      store.set(key, value);
    },
  };
  vi.stubGlobal('localStorage', memoryStorage);
  return () => vi.unstubAllGlobals();
}

beforeEach(() => {
  try {
    localStorage.clear();
  } catch {
    // Ignore when localStorage is unavailable
  }
  window.history.replaceState(null, '', '/');
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  try {
    localStorage.clear();
  } catch {
    // Ignore when localStorage is unavailable
  }
});

async function createInProcessAdminClient() {
  const { kinetik } = await createMetroRideApp({ now: () => '2026-12-22T18:00:00Z' });
  const inProcessFetch: FetchLike = async (input, init) => {
    const { signal: _signal, ...rest } = init ?? {};
    return kinetik.fetch(new Request(input, rest));
  };
  return createKinetikClient({
    baseUrl: 'https://api.kinetik.build',
    tenantId: METRORIDE_TENANT_ID,
    getAuthToken: () => DEMO_TOKENS.admin,
    fetch: inProcessFetch,
  });
}

describe('Studio optimistic concurrency on publish', () => {
  it('passes expectedVersion (and not allowAutoIncrement) on atomic publish and increments expectedVersion across edits', async () => {
    const adminClient = await createInProcessAdminClient();
    const publishDefinitionsSpy = vi.spyOn(adminClient.admin, 'publishDefinitions');
    const upsertProductSpy = vi.spyOn(adminClient.admin, 'upsertProduct');
    const upsertRuleSetSpy = vi.spyOn(adminClient.admin, 'upsertRuleSet');
    const upsertWorkflowSpy = vi.spyOn(adminClient.admin, 'upsertWorkflow');

    render(<App initialTab="rules" publishClient={adminClient} />);

    // First publish at v1
    fireEvent.click(screen.getByRole('button', { name: 'Publish to Server' }));
    await waitFor(() => {
      expect(screen.getByTestId('publish-status').textContent).toContain('Published');
    });

    expect(publishDefinitionsSpy).toHaveBeenCalledTimes(1);
    expect(publishDefinitionsSpy).toHaveBeenLastCalledWith({
      products: [
        { product: expect.objectContaining({ version: 1 }), options: { expectedVersion: 1 } },
      ],
      ruleSet: {
        ruleSet: expect.objectContaining({ version: 1 }),
        options: { expectedVersion: 1 },
      },
      workflow: {
        workflow: expect.objectContaining({ version: 1 }),
        options: { expectedVersion: 1 },
      },
    });
    const firstCall = publishDefinitionsSpy.mock.calls[0]?.[0];
    expect(firstCall?.products?.[0]?.options).not.toHaveProperty('allowAutoIncrement');
    expect(firstCall?.ruleSet?.options).not.toHaveProperty('allowAutoIncrement');
    expect(firstCall?.workflow?.options).not.toHaveProperty('allowAutoIncrement');
    expect(upsertProductSpy).not.toHaveBeenCalled();
    expect(upsertRuleSetSpy).not.toHaveBeenCalled();
    expect(upsertWorkflowSpy).not.toHaveBeenCalled();

    // Edit ruleSet and publish -> server bumps ruleSet to v2
    fireEvent.click(screen.getByRole('button', { name: '+ Add Rule' }));
    fireEvent.click(screen.getByRole('button', { name: 'Publish to Server' }));
    await waitFor(() => {
      expect(screen.getByTestId('publish-status').textContent).toContain('(v2)');
    });
    expect(publishDefinitionsSpy).toHaveBeenLastCalledWith(
      expect.objectContaining({
        ruleSet: {
          ruleSet: expect.objectContaining({ version: 1 }),
          options: { expectedVersion: 1 },
        },
      }),
    );

    // Edit again and publish -> Studio now sends expectedVersion: 2 and reaches v3
    fireEvent.click(screen.getByRole('button', { name: '+ Add Rule' }));
    fireEvent.click(screen.getByRole('button', { name: 'Publish to Server' }));
    await waitFor(() => {
      expect(screen.getByTestId('publish-status').textContent).toContain('(v3)');
    });
    expect(publishDefinitionsSpy).toHaveBeenLastCalledWith(
      expect.objectContaining({
        ruleSet: {
          ruleSet: expect.objectContaining({ version: 2 }),
          options: { expectedVersion: 2 },
        },
      }),
    );
  });

  it('aborts pre-flight without discarding local edits and requires two-step confirmation for Discard Local & Reload Latest', async () => {
    const adminClient = await createInProcessAdminClient();

    render(<App initialTab="rules" publishClient={adminClient} />);

    // Another admin updates product & ruleSet on the server to v2 while Studio holds v1
    const [remoteProduct] = await adminClient.admin.listProducts();
    const [remoteRuleSet] = await adminClient.admin.listRuleSets();
    if (!remoteProduct || !remoteRuleSet) {
      throw new Error('Expected remoteProduct and remoteRuleSet to exist');
    }
    const savedRemoteProduct = await adminClient.admin.upsertProduct(
      { ...remoteProduct, name: 'MetroRide Remote v2' },
      { expectedVersion: remoteProduct.version },
    );
    const savedRemoteRuleSet = await adminClient.admin.upsertRuleSet(
      {
        ...remoteRuleSet,
        rules: [
          ...remoteRuleSet.rules,
          {
            id: 'remote_admin_fee',
            name: 'Remote Admin Fee',
            phase: 'fees_and_taxes',
            priority: 99,
            enabled: true,
            conditions: {},
            actions: [{ type: 'add_fixed', code: 'REMOTE', label: 'Remote Fee', amountMinor: 300 }],
          },
        ],
      },
      { expectedVersion: remoteRuleSet.version },
    );
    expect(savedRemoteProduct.version).toBe(2);
    expect(savedRemoteRuleSet.version).toBe(2);

    const upsertProductSpy = vi.spyOn(adminClient.admin, 'upsertProduct');
    const upsertRuleSetSpy = vi.spyOn(adminClient.admin, 'upsertRuleSet');
    const upsertWorkflowSpy = vi.spyOn(adminClient.admin, 'upsertWorkflow');

    // Studio user edits ruleSet locally and attempts to publish with stale v1
    fireEvent.click(screen.getByRole('button', { name: '+ Add Rule' }));
    fireEvent.click(screen.getByRole('button', { name: 'Publish to Server' }));

    // Conflict UI appears with Product & RuleSet diffs and ZERO upsert calls ran
    await waitFor(() => {
      expect(screen.getByTestId('publish-conflict-banner')).toBeTruthy();
    });
    const banner = screen.getByTestId('publish-conflict-banner');
    expect(banner.textContent).toContain('Product:');
    expect(banner.textContent).toContain('RuleSet:');
    expect(banner.textContent).toContain('local v1 vs remote v2');
    expect(banner.textContent).toContain('remote_admin_fee');
    expect(upsertProductSpy).not.toHaveBeenCalled();
    expect(upsertRuleSetSpy).not.toHaveBeenCalled();
    expect(upsertWorkflowSpy).not.toHaveBeenCalled();

    expect(
      screen.getByRole('button', { name: 'Rebase My Changes onto Latest Versions' }),
    ).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Copy My Changes (JSON)' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Discard Local & Reload Latest' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Force Publish Overwrite' })).toBeTruthy();

    const [serverRuleSetAfterConflict] = await adminClient.admin.listRuleSets();
    expect(serverRuleSetAfterConflict).toBeDefined();
    expect(serverRuleSetAfterConflict?.version).toBe(2);
    expect(serverRuleSetAfterConflict?.rules.some((r) => r.id === 'remote_admin_fee')).toBe(true);

    // First click opens in-app confirmation prompt and preserves local edits
    fireEvent.click(screen.getByRole('button', { name: 'Discard Local & Reload Latest' }));
    expect(screen.getByTestId('conflict-confirm-prompt')).toBeTruthy();
    expect(screen.getByTestId('publish-conflict-banner')).toBeTruthy();
    expect(screen.getByTestId('rule-sandbox').textContent).not.toContain('Remote Admin Fee');
    expect(screen.getByTestId('rule-sandbox').textContent).toContain('rule_custom_');

    // Cancel closes the confirmation prompt without discarding
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(screen.queryByTestId('conflict-confirm-prompt')).toBeNull();
    expect(screen.getByTestId('rule-sandbox').textContent).toContain('rule_custom_');

    // Second confirmation click loads remote v2 definitions and clears conflict banner
    fireEvent.click(screen.getByRole('button', { name: 'Discard Local & Reload Latest' }));
    fireEvent.click(screen.getByRole('button', { name: 'Confirm Discard & Reload' }));
    await waitFor(() => {
      expect(screen.queryByTestId('publish-conflict-banner')).toBeNull();
      expect(screen.getByTestId('publish-status').textContent).toContain('Reloaded');
    });
    expect(screen.getByTestId('rule-sandbox').textContent).toContain('Remote Admin Fee');

    // Editing and publishing after reload succeeds with expectedVersion: 2 -> v3
    fireEvent.click(screen.getByRole('button', { name: '+ Add Rule' }));
    fireEvent.click(screen.getByRole('button', { name: 'Publish to Server' }));
    await waitFor(() => {
      expect(screen.getByTestId('publish-status').textContent).toContain('(v3)');
    });
  });

  it('aborts pre-flight before calling upsertProduct when RuleSet is stale', async () => {
    const adminClient = await createInProcessAdminClient();

    const [remoteRuleSet] = await adminClient.admin.listRuleSets();
    if (!remoteRuleSet) {
      throw new Error('Expected remoteRuleSet to exist');
    }
    await adminClient.admin.upsertRuleSet(
      { ...remoteRuleSet, name: 'Remote RuleSet v2' },
      { expectedVersion: remoteRuleSet.version },
    );

    const upsertProductSpy = vi.spyOn(adminClient.admin, 'upsertProduct');
    const upsertRuleSetSpy = vi.spyOn(adminClient.admin, 'upsertRuleSet');
    const upsertWorkflowSpy = vi.spyOn(adminClient.admin, 'upsertWorkflow');

    render(<App initialTab="rules" publishClient={adminClient} />);

    fireEvent.click(screen.getByRole('button', { name: '+ Add Rule' }));
    fireEvent.click(screen.getByRole('button', { name: 'Publish to Server' }));

    await waitFor(() => {
      expect(screen.getByTestId('publish-conflict-banner')).toBeTruthy();
    });
    expect(upsertProductSpy).toHaveBeenCalledTimes(0);
    expect(upsertRuleSetSpy).toHaveBeenCalledTimes(0);
    expect(upsertWorkflowSpy).toHaveBeenCalledTimes(0);
    expect(screen.getByTestId('publish-conflict-banner').textContent).toContain('RuleSet:');
    expect(screen.getByTestId('rule-sandbox').textContent).toContain('rule_custom_');
  });

  it('aborts pre-flight before calling upsertProduct or upsertRuleSet when Workflow is stale', async () => {
    const adminClient = await createInProcessAdminClient();

    const [remoteWorkflow] = await adminClient.admin.listWorkflows();
    if (!remoteWorkflow) {
      throw new Error('Expected remoteWorkflow to exist');
    }
    await adminClient.admin.upsertWorkflow(
      { ...remoteWorkflow, name: 'Remote Workflow v2' },
      { expectedVersion: remoteWorkflow.version },
    );

    const upsertProductSpy = vi.spyOn(adminClient.admin, 'upsertProduct');
    const upsertRuleSetSpy = vi.spyOn(adminClient.admin, 'upsertRuleSet');
    const upsertWorkflowSpy = vi.spyOn(adminClient.admin, 'upsertWorkflow');

    render(<App initialTab="workflow" publishClient={adminClient} />);

    fireEvent.click(screen.getByRole('button', { name: 'Publish to Server' }));

    await waitFor(() => {
      expect(screen.getByTestId('publish-conflict-banner')).toBeTruthy();
    });
    expect(upsertProductSpy).toHaveBeenCalledTimes(0);
    expect(upsertRuleSetSpy).toHaveBeenCalledTimes(0);
    expect(upsertWorkflowSpy).toHaveBeenCalledTimes(0);
    expect(screen.getByTestId('publish-conflict-banner').textContent).toContain('Workflow:');
    expect(screen.getByTestId('publish-conflict-banner').textContent).toContain(
      'Remote Workflow v2',
    );
  });

  it('renders human-readable diffs for product fields, pricing rule IDs, and workflow state IDs plus JSON comparison', async () => {
    const adminClient = await createInProcessAdminClient();
    const [remoteProduct] = await adminClient.admin.listProducts();
    const [remoteRuleSet] = await adminClient.admin.listRuleSets();
    const [remoteWorkflow] = await adminClient.admin.listWorkflows();
    if (!remoteProduct || !remoteRuleSet || !remoteWorkflow) {
      throw new Error('Expected seeded MetroRide artifacts on server');
    }

    const firstRule = remoteRuleSet.rules[0];
    if (!firstRule) {
      throw new Error('Expected at least one rule in remoteRuleSet');
    }
    const firstStateId = Object.keys(remoteWorkflow.states)[0];
    const firstState = firstStateId ? remoteWorkflow.states[firstStateId] : undefined;
    if (!firstStateId || !firstState) {
      throw new Error('Expected at least one state in remoteWorkflow');
    }

    await adminClient.admin.upsertProduct(
      {
        ...remoteProduct,
        name: 'MetroRide Remote Renamed',
        active: false,
      },
      { expectedVersion: remoteProduct.version },
    );
    await adminClient.admin.upsertRuleSet(
      {
        ...remoteRuleSet,
        name: 'MetroRide Remote Rules',
        rules: [
          { ...firstRule, priority: firstRule.priority + 10 },
          ...remoteRuleSet.rules.slice(1),
          {
            id: 'remote_surge_cap',
            name: 'Remote Surge Cap',
            phase: 'fees_and_taxes',
            priority: 80,
            enabled: true,
            conditions: {},
            actions: [{ type: 'add_fixed', code: 'CAP', label: 'Cap Fee', amountMinor: 150 }],
          },
        ],
      },
      { expectedVersion: remoteRuleSet.version },
    );
    await adminClient.admin.upsertWorkflow(
      {
        ...remoteWorkflow,
        name: 'MetroRide Remote Workflow',
        states: {
          ...remoteWorkflow.states,
          [firstStateId]: {
            ...firstState,
            label: `${firstState.label} (Remote)`,
            transitions: [
              ...firstState.transitions,
              {
                event: 'FLAG_REVIEW',
                target: 'remote_review_hold',
                allowedActors: ['admin'],
              },
            ],
          },
          remote_review_hold: {
            id: 'remote_review_hold',
            label: 'Remote Review Hold',
            terminal: true,
            uiStepSchema: { stepType: 'receipt' },
            transitions: [],
          },
        },
      },
      { expectedVersion: remoteWorkflow.version },
    );

    render(<App initialTab="rules" publishClient={adminClient} />);
    fireEvent.click(screen.getByRole('button', { name: '+ Add Rule' }));
    fireEvent.click(screen.getByRole('button', { name: 'Publish to Server' }));

    await waitFor(() => {
      expect(screen.getByTestId('publish-conflict-banner')).toBeTruthy();
    });

    const bannerText = screen.getByTestId('publish-conflict-banner').textContent ?? '';
    // Product diffs
    expect(bannerText).toContain('name:');
    expect(bannerText).toContain('active:');
    // RuleSet diffs (added local rule, remote-only rule, modified rule)
    expect(bannerText).toMatch(/rule rule_custom_.*: added locally/);
    expect(bannerText).toContain('rule remote_surge_cap: removed locally / only on server');
    expect(bannerText).toContain(`rule ${firstRule.id}: modified`);
    // Workflow diffs (remote-only state, modified state)
    expect(bannerText).toContain('state remote_review_hold: removed locally / only on server');
    expect(bannerText).toContain(`state ${firstStateId}: modified`);
    // Collapsible JSON comparison
    expect(bannerText).toContain(`Compare JSON (${remoteProduct.id})`);
    expect(bannerText).toContain('MetroRide Remote Renamed');

    // Pure diff helper ignores object key ordering differences
    const reorderedRule = Object.fromEntries(Object.entries(firstRule).reverse());
    const noDiffWhenReordered = detectPublishConflicts(
      [remoteProduct],
      { ...remoteRuleSet, version: 1, rules: [reorderedRule as typeof firstRule] },
      remoteWorkflow,
      [remoteProduct],
      [{ ...remoteRuleSet, version: 2, rules: [firstRule] }],
      [remoteWorkflow],
    );
    expect(noDiffWhenReordered[0]?.diffLines).toEqual(['version: local v1 vs remote v2']);
  });

  it('merges a locally added rule with a server-side ruleset rename without asking, and publishes both against server v2', async () => {
    const adminClient = await createInProcessAdminClient();
    const publishDefinitionsSpy = vi.spyOn(adminClient.admin, 'publishDefinitions');

    const [remoteRuleSet] = await adminClient.admin.listRuleSets();
    if (!remoteRuleSet) {
      throw new Error('Expected remoteRuleSet to exist');
    }
    await adminClient.admin.upsertRuleSet(
      { ...remoteRuleSet, name: 'Server RuleSet v2' },
      { expectedVersion: remoteRuleSet.version },
    );

    render(<App initialTab="rules" publishClient={adminClient} />);
    fireEvent.click(screen.getByRole('button', { name: '+ Add Rule' }));
    fireEvent.click(screen.getByRole('button', { name: 'Publish to Server' }));

    await waitFor(() => {
      expect(screen.getByTestId('publish-conflict-banner')).toBeTruthy();
    });

    // Local added a rule, the server renamed the ruleset: nothing overlaps, so nothing to choose.
    const rebaseBtn = screen.getByRole('button', {
      name: 'Rebase My Changes onto Latest Versions',
    }) as HTMLButtonElement;
    expect(rebaseBtn.disabled).toBe(false);
    expect(screen.getByTestId('publish-conflict-banner').textContent).toContain(
      'nothing to choose',
    );
    expect(screen.queryByLabelText('Keep My Version (overwrite server v2)')).toBeNull();
    expect(screen.queryByLabelText('Take Server Version (v2)')).toBeNull();

    fireEvent.click(rebaseBtn);
    await waitFor(() => {
      expect(screen.queryByTestId('publish-conflict-banner')).toBeNull();
      expect(screen.getByTestId('publish-status').textContent).toContain('merged by rule');
    });

    // Local added rule is preserved intact after rebase
    expect(screen.getByTestId('rule-sandbox').textContent).toContain('rule_custom_');

    // Subsequent publish uses expectedVersion: 2, carries both changes, and advances to v3
    fireEvent.click(screen.getByRole('button', { name: 'Publish to Server' }));
    await waitFor(() => {
      expect(screen.getByTestId('publish-status').textContent).toContain('(v3)');
    });
    expect(publishDefinitionsSpy).toHaveBeenLastCalledWith(
      expect.objectContaining({
        ruleSet: {
          ruleSet: expect.objectContaining({ version: 2, name: 'Server RuleSet v2' }),
          options: { expectedVersion: 2 },
        },
      }),
    );
    const [serverRuleSet] = await adminClient.admin.listRuleSets();
    expect(serverRuleSet?.version).toBe(3);
    expect(serverRuleSet?.name).toBe('Server RuleSet v2');
    expect(serverRuleSet?.rules.some((r) => r.id.startsWith('rule_custom_'))).toBe(true);
  });

  it('keeps both price changes when two people edit different rules of the same ruleset (no prompt)', async () => {
    const adminClient = await createInProcessAdminClient();
    const [remoteRuleSet] = await adminClient.admin.listRuleSets();
    if (!remoteRuleSet) {
      throw new Error('Expected remoteRuleSet to exist');
    }
    // Colleague changes the peak surge factor on the server.
    await adminClient.admin.upsertRuleSet(withPeakSurgeFactor(remoteRuleSet, 1.5), {
      expectedVersion: remoteRuleSet.version,
    });

    // I remove the platinum discount locally.
    render(<App initialTab="rules" publishClient={adminClient} />);
    fireEvent.click(screen.getByRole('button', { name: 'Edit mod_platinum_discount' }));
    fireEvent.click(screen.getByRole('button', { name: 'Delete mod_platinum_discount' }));
    fireEvent.click(screen.getByRole('button', { name: 'Publish to Server' }));
    await waitFor(() => {
      expect(screen.getByTestId('publish-conflict-banner')).toBeTruthy();
    });

    const banner = screen.getByTestId('publish-conflict-banner').textContent ?? '';
    expect(banner).toContain('rule mod_peak_surge: took server change');
    expect(banner).toContain('rule mod_platinum_discount: deleted locally');
    expect(document.querySelector('[data-testid^="rebase-merge-choice-"]')).toBeNull();
    const rebaseBtn = screen.getByRole('button', {
      name: 'Rebase My Changes onto Latest Versions',
    }) as HTMLButtonElement;
    expect(rebaseBtn.disabled).toBe(false);
    fireEvent.click(rebaseBtn);
    await waitFor(() => {
      expect(screen.queryByTestId('publish-conflict-banner')).toBeNull();
    });

    fireEvent.click(screen.getByRole('button', { name: 'Publish to Server' }));
    await waitFor(() => {
      expect(screen.getByTestId('publish-status').textContent).toContain('(v3)');
    });
    const [serverRuleSet] = await adminClient.admin.listRuleSets();
    expect(serverRuleSet?.version).toBe(3);
    expect(serverRuleSet ? getPeakSurgeFactor(serverRuleSet) : undefined).toBe(1.5);
    expect(serverRuleSet?.rules.some((r) => r.id === 'mod_platinum_discount')).toBe(false);
  });

  it('Copy My Changes (JSON) writes workspace JSON to clipboard and falls back to inline textarea when unavailable', async () => {
    const adminClient = await createInProcessAdminClient();
    const [remoteRuleSet] = await adminClient.admin.listRuleSets();
    if (!remoteRuleSet) {
      throw new Error('Expected remoteRuleSet to exist');
    }
    await adminClient.admin.upsertRuleSet(
      { ...remoteRuleSet, name: 'Server RuleSet v2' },
      { expectedVersion: remoteRuleSet.version },
    );

    const originalClipboard = Object.getOwnPropertyDescriptor(navigator, 'clipboard');
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText },
    });

    try {
      render(<App initialTab="rules" publishClient={adminClient} />);
      fireEvent.click(screen.getByRole('button', { name: '+ Add Rule' }));
      fireEvent.click(screen.getByRole('button', { name: 'Publish to Server' }));

      await waitFor(() => {
        expect(screen.getByTestId('publish-conflict-banner')).toBeTruthy();
      });

      // Clipboard success path
      fireEvent.click(screen.getByRole('button', { name: 'Copy My Changes (JSON)' }));
      await waitFor(() => {
        expect(screen.getByTestId('conflict-copy-status').textContent).toContain('Copied');
      });
      expect(writeText).toHaveBeenCalledTimes(1);
      const copiedPayload = JSON.parse(writeText.mock.calls[0]?.[0] as string) as {
        products: unknown[];
        ruleSet: { rules: Array<{ id: string }> };
        workflow: unknown;
      };
      expect(Array.isArray(copiedPayload.products)).toBe(true);
      expect(copiedPayload.ruleSet.rules.some((r) => r.id.startsWith('rule_custom_'))).toBe(true);
      expect(copiedPayload.workflow).toBeTruthy();
      expect(screen.queryByTestId('conflict-copy-fallback')).toBeNull();

      // Clipboard rejection fallback path
      writeText.mockRejectedValueOnce(new Error('Permission denied'));
      fireEvent.click(screen.getByRole('button', { name: 'Copy My Changes (JSON)' }));
      await waitFor(() => {
        expect(screen.getByTestId('conflict-copy-status').textContent).toContain(
          'Clipboard unavailable',
        );
        expect(screen.getByTestId('conflict-copy-fallback')).toBeTruthy();
      });
      const fallbackEl = screen.getByTestId('conflict-copy-fallback') as HTMLTextAreaElement;
      expect(fallbackEl.value).toContain('rule_custom_');
    } finally {
      if (originalClipboard) {
        Object.defineProperty(navigator, 'clipboard', originalClipboard);
      } else {
        Reflect.deleteProperty(navigator, 'clipboard');
      }
    }
  });

  it('requires two-step confirmation before retrying with allowAutoIncrement: true on Force Publish Overwrite', async () => {
    const adminClient = await createInProcessAdminClient();

    render(<App initialTab="rules" publishClient={adminClient} />);

    // Another admin bumps ruleSet to v2
    const [remoteRuleSet] = await adminClient.admin.listRuleSets();
    if (!remoteRuleSet) {
      throw new Error('Expected remoteRuleSet to exist');
    }
    await adminClient.admin.upsertRuleSet(
      { ...remoteRuleSet, name: 'Remote Conflict Name' },
      { expectedVersion: remoteRuleSet.version },
    );

    const publishDefinitionsSpy = vi.spyOn(adminClient.admin, 'publishDefinitions');
    const upsertProductSpy = vi.spyOn(adminClient.admin, 'upsertProduct');
    const upsertRuleSetSpy = vi.spyOn(adminClient.admin, 'upsertRuleSet');
    const upsertWorkflowSpy = vi.spyOn(adminClient.admin, 'upsertWorkflow');

    // Studio user adds a local rule and hits conflict on publish
    fireEvent.click(screen.getByRole('button', { name: '+ Add Rule' }));
    fireEvent.click(screen.getByRole('button', { name: 'Publish to Server' }));

    await waitFor(() => {
      expect(screen.getByTestId('publish-conflict-banner')).toBeTruthy();
    });
    expect(screen.getByTestId('publish-conflict-banner').textContent).toContain('RuleSet:');

    // First click opens confirmation prompt and does NOT overwrite server
    fireEvent.click(screen.getByRole('button', { name: 'Force Publish Overwrite' }));
    expect(screen.getByTestId('conflict-confirm-prompt')).toBeTruthy();
    expect(publishDefinitionsSpy).not.toHaveBeenCalled();
    expect(upsertProductSpy).not.toHaveBeenCalled();
    expect(upsertRuleSetSpy).not.toHaveBeenCalled();
    expect(upsertWorkflowSpy).not.toHaveBeenCalled();

    // Second confirmation click retries with { allowAutoIncrement: true } and publishes v3
    fireEvent.click(screen.getByRole('button', { name: 'Confirm Force Overwrite' }));

    await waitFor(() => {
      expect(screen.queryByTestId('publish-conflict-banner')).toBeNull();
      expect(screen.getByTestId('publish-status').textContent).toContain('(v3)');
    });

    expect(publishDefinitionsSpy).toHaveBeenLastCalledWith({
      products: [{ product: expect.anything(), options: { allowAutoIncrement: true } }],
      ruleSet: { ruleSet: expect.anything(), options: { allowAutoIncrement: true } },
      workflow: { workflow: expect.anything(), options: { allowAutoIncrement: true } },
    });

    const [serverRuleSet] = await adminClient.admin.listRuleSets();
    expect(serverRuleSet).toBeDefined();
    expect(serverRuleSet?.version).toBe(3);
    expect(serverRuleSet?.rules.some((r) => r.id.startsWith('rule_custom_'))).toBe(true);
  });

  it('populates the structured diff UI on a residual TOCTOU 409 VERSION_CONFLICT during atomic publish and leaves server product unchanged', async () => {
    const adminClient = await createInProcessAdminClient();
    const originalPublishDefinitions = adminClient.admin.publishDefinitions.bind(adminClient.admin);
    let injectedRace = false;

    vi.spyOn(adminClient.admin, 'publishDefinitions').mockImplementation(async (input, opts) => {
      if (!injectedRace && input.ruleSet) {
        injectedRace = true;
        // Simulate another admin racing in between pre-flight list and publishDefinitions
        await adminClient.admin.upsertRuleSet(
          { ...input.ruleSet.ruleSet, name: 'TOCTOU Remote v2' },
          { expectedVersion: input.ruleSet.ruleSet.version },
        );
      }
      return originalPublishDefinitions(input, opts);
    });

    render(<App initialTab="rules" publishClient={adminClient} />);
    fireEvent.click(screen.getByRole('button', { name: '+ Add Rule' }));
    fireEvent.click(screen.getByRole('button', { name: 'Publish to Server' }));

    await waitFor(() => {
      expect(screen.getByTestId('publish-conflict-banner')).toBeTruthy();
    });

    const bannerText = screen.getByTestId('publish-conflict-banner').textContent ?? '';
    expect(bannerText).toContain('RuleSet:');
    expect(bannerText).toContain('local v1 vs remote v2');
    expect(bannerText).toContain('TOCTOU Remote v2');
    expect(bannerText).not.toContain('Already published:');
    expect(screen.getByTestId('rule-sandbox').textContent).toContain('rule_custom_');
    expect((await adminClient.admin.listProducts())[0]?.version).toBe(1);
  });

  it('shows standard error alert without conflict actions for non-conflict publish errors', async () => {
    const adminClient = await createInProcessAdminClient();
    vi.spyOn(adminClient.admin, 'publishDefinitions').mockRejectedValue(
      new KinetikClientError({
        status: 500,
        code: 'INTERNAL_ERROR',
        message: 'Database unavailable',
      }),
    );

    render(<App initialTab="product" publishClient={adminClient} />);

    fireEvent.click(screen.getByRole('button', { name: 'Publish to Server' }));

    await waitFor(() => {
      expect(screen.getByRole('alert').textContent).toContain('Database unavailable');
    });
    expect(screen.queryByTestId('publish-conflict-banner')).toBeNull();
    expect(
      screen.queryByRole('button', { name: 'Rebase My Changes onto Latest Versions' }),
    ).toBeNull();
    expect(screen.queryByRole('button', { name: 'Copy My Changes (JSON)' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Discard Local & Reload Latest' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Force Publish Overwrite' })).toBeNull();
  });

  it('falls back to sequential saves on 404 from publishDefinitions and reports already-published items on mid-publish conflict', async () => {
    const restoreStorage = ensureLocalStorage();
    try {
      const adminClient = await createInProcessAdminClient();
      const originalUpsertRuleSet = adminClient.admin.upsertRuleSet.bind(adminClient.admin);
      let injectedRace = false;

      vi.spyOn(adminClient.admin, 'publishDefinitions').mockRejectedValue(
        new KinetikClientError({
          status: 404,
          code: 'NOT_FOUND',
          message: 'Route POST /v1/admin/definitions/publish not found',
        }),
      );
      vi.spyOn(adminClient.admin, 'upsertRuleSet').mockImplementation(async (ruleSet, opts) => {
        if (!injectedRace) {
          injectedRace = true;
          await originalUpsertRuleSet(
            { ...ruleSet, name: 'Mid-Publish Remote v2' },
            { expectedVersion: ruleSet.version },
          );
        }
        return originalUpsertRuleSet(ruleSet, opts);
      });

      render(<App initialTab="product" publishClient={adminClient} />);
      fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'Edited Before Race' } });
      fireEvent.click(screen.getByRole('button', { name: 'Publish to Server' }));

      await waitFor(() => {
        expect(screen.getByTestId('publish-conflict-banner')).toBeTruthy();
      });

      const bannerText = screen.getByTestId('publish-conflict-banner').textContent ?? '';
      expect(bannerText).toContain('Already published: Product (metroride-standard v2).');
      expect(bannerText).toContain('Mid-Publish Remote v2');
      // baseWorkspace advances for the product that actually saved sequentially
      const persisted = JSON.parse(localStorage.getItem(STUDIO_STORAGE_KEY) ?? '{}') as {
        baseWorkspace: {
          products: Array<{ name: string; version: number }>;
          ruleSet: { version: number };
        };
      };
      expect(persisted.baseWorkspace.products[0]).toMatchObject({
        name: 'Edited Before Race',
        version: 2,
      });
      expect(persisted.baseWorkspace.ruleSet.version).toBe(1);
    } finally {
      restoreStorage();
    }
  });

  it('falls back to sequential saves when a mock client omits publishDefinitions and reports already-published items on error', async () => {
    const adminClient = await createInProcessAdminClient();
    const { publishDefinitions: _omitted, ...legacyAdmin } = adminClient.admin;
    const legacyClient = {
      ...adminClient,
      admin: {
        ...legacyAdmin,
        upsertRuleSet: vi.fn().mockRejectedValue(
          new KinetikClientError({
            status: 500,
            code: 'INTERNAL_ERROR',
            message: 'RuleSet storage failed',
          }),
        ),
      },
    } as unknown as typeof adminClient;

    render(<App initialTab="product" publishClient={legacyClient} />);
    fireEvent.click(screen.getByRole('button', { name: 'Publish to Server' }));

    await waitFor(() => {
      expect(screen.getByRole('alert').textContent).toContain('RuleSet storage failed');
    });
    expect(screen.getByRole('alert').textContent).toContain(
      'Already published: Product (metroride-standard v1).',
    );
  });

  it('sends expectedVersion: null atomically when publishing brand-new definitions not present on the server', async () => {
    const adminClient = await createInProcessAdminClient();
    const publishDefinitionsSpy = vi.spyOn(adminClient.admin, 'publishDefinitions');

    render(<App initialTab="product" publishClient={adminClient} />);

    // Switch to Coworking Pass template, which is not seeded in createMetroRideApp()
    fireEvent.click(screen.getByRole('button', { name: 'Coworking Pass' }));
    fireEvent.click(screen.getByRole('button', { name: 'Publish to Server' }));

    await waitFor(() => {
      expect(screen.getByTestId('publish-status').textContent).toContain(
        'Published deskflow-day-pass',
      );
    });
    expect(screen.queryByTestId('publish-conflict-banner')).toBeNull();

    expect(publishDefinitionsSpy).toHaveBeenCalledTimes(1);
    expect(publishDefinitionsSpy).toHaveBeenCalledWith({
      products: [
        {
          product: expect.objectContaining({ id: 'prod_deskflow_pass', version: 1 }),
          options: { expectedVersion: null },
        },
      ],
      ruleSet: {
        ruleSet: expect.objectContaining({ id: 'rs_deskflow_pricing', version: 1 }),
        options: { expectedVersion: null },
      },
      workflow: {
        workflow: expect.objectContaining({ id: 'wf_deskflow_booking', version: 1 }),
        options: { expectedVersion: null },
      },
    });
  });
});

describe('Studio 3-way rebase classification and conflict resolution', () => {
  it('stripAuditAndVersion removes version and audit fields without mutating the source artifact', () => {
    const productWithAudit = {
      ...metrorideStandardProduct,
      version: 3,
      createdAt: '2026-01-01T00:00:00Z',
      createdBy: 'usr_a',
      updatedAt: '2026-01-02T00:00:00Z',
      updatedBy: 'usr_b',
    };
    const stripped = stripAuditAndVersion(productWithAudit) as Record<string, unknown>;
    expect(stripped).not.toHaveProperty('version');
    expect(stripped).not.toHaveProperty('createdAt');
    expect(stripped).not.toHaveProperty('createdBy');
    expect(stripped).not.toHaveProperty('updatedAt');
    expect(stripped).not.toHaveProperty('updatedBy');
    expect(stripped.id).toBe(metrorideStandardProduct.id);
    // Original artifact untouched
    expect(productWithAudit.version).toBe(3);
    expect(productWithAudit.updatedBy).toBe('usr_b');
  });

  it('classifies auto_take_remote, auto_keep_local, and manual_required accurately (including missing base and audit-only diffs)', () => {
    const baseProduct = { ...metrorideStandardProduct, version: 1, description: 'A' };
    const baseRuleSet = withPeakSurgeFactor({ ...metrorideRuleSet, version: 1 }, 1.6);
    const baseWorkflow = { ...metrorideWorkflow, version: 1 };

    // Local edited only product description -> "B"; remote edited only RuleSet peak surge -> 1.5x
    const localProduct = { ...baseProduct, description: 'B' };
    const remoteRuleSet = {
      ...withPeakSurgeFactor(baseRuleSet, 1.5),
      version: 2,
      createdAt: '2026-12-25T00:00:00Z',
      createdBy: 'colleague',
      updatedAt: '2026-12-25T00:00:00Z',
      updatedBy: 'colleague',
    };

    expect(
      classifyRebaseArtifact(
        { ...baseRuleSet, updatedAt: '2026-12-20T00:00:00Z', updatedBy: 'me' },
        remoteRuleSet,
        baseRuleSet,
      ),
    ).toBe('auto_take_remote');
    expect(classifyRebaseArtifact(localProduct, { ...baseProduct, version: 2 }, baseProduct)).toBe(
      'auto_keep_local',
    );
    expect(
      classifyRebaseArtifact({ ...baseRuleSet, name: 'Local edit' }, remoteRuleSet, baseRuleSet),
    ).toBe('manual_required');
    expect(classifyRebaseArtifact(baseRuleSet, remoteRuleSet, null)).toBe('manual_required');
    expect(classifyRebaseArtifact(baseRuleSet, { ...baseRuleSet, version: 2 }, baseRuleSet)).toBe(
      'manual_required',
    );

    const conflicts = detectPublishConflicts(
      [localProduct],
      baseRuleSet,
      baseWorkflow,
      [baseProduct],
      [remoteRuleSet],
      [baseWorkflow],
    );
    const plan = buildRebasePlan(
      { products: [localProduct], ruleSet: baseRuleSet, workflow: baseWorkflow },
      { products: [baseProduct], ruleSets: [remoteRuleSet], workflows: [baseWorkflow] },
      { products: [baseProduct], ruleSet: baseRuleSet, workflow: baseWorkflow },
      conflicts,
    );
    expect(plan).toHaveLength(1);
    expect(plan[0]?.kind).toBe('ruleSet');
    expect(plan[0]?.resolution).toBe('auto_take_remote');

    const noBasePlan = buildRebasePlan(
      { products: [localProduct], ruleSet: baseRuleSet, workflow: baseWorkflow },
      { products: [baseProduct], ruleSets: [remoteRuleSet], workflows: [baseWorkflow] },
      null,
      conflicts,
    );
    expect(noBasePlan[0]?.resolution).toBe('manual_required');
  });

  describe('mergeRuleSet (3-way merge by rule id)', () => {
    const base: RuleSet = { ...metrorideRuleSet, version: 1 };
    const ids = (ruleSet: RuleSet) => ruleSet.rules.map((rule) => rule.id);
    const editRule = (
      ruleSet: RuleSet,
      ruleId: string,
      patch: Partial<RuleSet['rules'][number]>,
    ): RuleSet => ({
      ...ruleSet,
      rules: ruleSet.rules.map((rule) =>
        rule.id === ruleId ? ({ ...rule, ...patch } as RuleSet['rules'][number]) : rule,
      ),
    });
    const withoutRule = (ruleSet: RuleSet, ruleId: string): RuleSet => ({
      ...ruleSet,
      rules: ruleSet.rules.filter((rule) => rule.id !== ruleId),
    });
    const newRule = (id: string, name = id): RuleSet['rules'][number] => ({
      ...(base.rules.find((rule) => rule.id === 'fee_booking') as RuleSet['rules'][number]),
      id,
      name,
    });
    const asRemote = (ruleSet: RuleSet): RuleSet => ({
      ...ruleSet,
      version: 2,
      createdAt: '2026-12-25T00:00:00Z',
      createdBy: 'colleague',
    });
    const merge = (
      local: RuleSet,
      remote: RuleSet,
      choices?: Record<string, 'local' | 'remote'>,
    ) => {
      const result = mergeRuleSet(base, local, remote, choices);
      if (!result) {
        throw new Error('Expected a merge result');
      }
      return result;
    };

    it('takes rules changed on one side only from that side and publishes against the remote version', () => {
      const local = editRule(base, 'base_standard', { name: 'Start price (mine)' });
      const remote = asRemote(editRule(base, 'fee_booking', { name: 'Booking fee (colleague)' }));
      const result = merge(local, remote);

      expect(result.conflicts).toEqual([]);
      expect(result.unresolved).toEqual([]);
      expect(result.merged.version).toBe(2);
      expect(result.merged.createdBy).toBe('colleague');
      expect(result.merged.rules.find((r) => r.id === 'base_standard')?.name).toBe(
        'Start price (mine)',
      );
      expect(result.merged.rules.find((r) => r.id === 'fee_booking')?.name).toBe(
        'Booking fee (colleague)',
      );
      expect(ids(result.merged)).toEqual(ids(base));
      expect(result.autoMerged).toEqual(
        expect.arrayContaining([
          'rule base_standard: kept local change',
          'rule fee_booking: took server change',
        ]),
      );
      // Inputs are not mutated
      expect(base.rules.find((r) => r.id === 'base_standard')?.name).not.toBe('Start price (mine)');
    });

    it('adds rules added on either side, keeping server order and placing local additions after their local predecessor', () => {
      const localRules = [...base.rules];
      localRules.splice(1, 0, newRule('rule_local_new'));
      const local = { ...base, rules: localRules };
      const remote = asRemote({ ...base, rules: [...base.rules, newRule('rule_remote_new')] });
      const result = merge(local, remote);

      expect(result.conflicts).toEqual([]);
      const expected = [...ids(base), 'rule_remote_new'];
      expected.splice(1, 0, 'rule_local_new');
      expect(ids(result.merged)).toEqual(expected);
    });

    it('deletes rules deleted on one side and untouched on the other', () => {
      const local = withoutRule(base, 'mod_platinum_discount');
      const remote = asRemote(withoutRule(base, 'mod_min_fare_xl'));
      const result = merge(local, remote);

      expect(result.conflicts).toEqual([]);
      expect(ids(result.merged)).toEqual(
        ids(base).filter((id) => id !== 'mod_platinum_discount' && id !== 'mod_min_fare_xl'),
      );
    });

    it('takes an identical change made on both sides once, without a conflict', () => {
      const local = editRule(withoutRule(base, 'mod_min_fare_xl'), 'fee_booking', { name: 'Same' });
      const remote = asRemote(
        editRule(withoutRule(base, 'mod_min_fare_xl'), 'fee_booking', { name: 'Same' }),
      );
      const result = merge(local, remote);
      expect(result.conflicts).toEqual([]);
      expect(result.merged.rules.find((r) => r.id === 'fee_booking')?.name).toBe('Same');
      expect(ids(result.merged)).not.toContain('mod_min_fare_xl');
    });

    it('asks per rule when the same rule changed differently on both sides, and applies the choice to that rule only', () => {
      const local = editRule(
        editRule(base, 'mod_peak_surge', { name: 'Surge (mine)' }),
        'base_standard',
        { name: 'Start price (mine)' },
      );
      const remote = asRemote(
        editRule(editRule(base, 'mod_peak_surge', { name: 'Surge (colleague)' }), 'fee_booking', {
          name: 'Booking fee (colleague)',
        }),
      );

      const pending = merge(local, remote);
      expect(pending.conflicts.map((c) => [c.key, c.kind, c.reason])).toEqual([
        ['rule:mod_peak_surge', 'rule', 'both_modified'],
      ]);
      expect(pending.unresolved).toEqual(['rule:mod_peak_surge']);
      expect(describeRuleSetMergeConflict(pending.conflicts[0] as never)).toBe(
        'Rule mod_peak_surge: changed differently locally and on the server',
      );

      const mine = merge(local, remote, { 'rule:mod_peak_surge': 'local' });
      expect(mine.unresolved).toEqual([]);
      expect(mine.merged.rules.find((r) => r.id === 'mod_peak_surge')?.name).toBe('Surge (mine)');
      const theirs = merge(local, remote, { 'rule:mod_peak_surge': 'remote' });
      expect(theirs.merged.rules.find((r) => r.id === 'mod_peak_surge')?.name).toBe(
        'Surge (colleague)',
      );
      // The non-overlapping edits survive either choice.
      for (const result of [mine, theirs]) {
        expect(result.merged.rules.find((r) => r.id === 'base_standard')?.name).toBe(
          'Start price (mine)',
        );
        expect(result.merged.rules.find((r) => r.id === 'fee_booking')?.name).toBe(
          'Booking fee (colleague)',
        );
      }
    });

    it('asks when a rule is changed on one side and deleted on the other, in both directions', () => {
      const localEdited = editRule(base, 'mod_peak_surge', { name: 'Surge (mine)' });
      const remoteDeleted = asRemote(withoutRule(base, 'mod_peak_surge'));
      const a = merge(localEdited, remoteDeleted);
      expect(a.conflicts.map((c) => [c.key, c.reason])).toEqual([
        ['rule:mod_peak_surge', 'local_modified_remote_deleted'],
      ]);
      expect(
        ids(merge(localEdited, remoteDeleted, { 'rule:mod_peak_surge': 'remote' }).merged),
      ).not.toContain('mod_peak_surge');
      const keptMine = merge(localEdited, remoteDeleted, { 'rule:mod_peak_surge': 'local' }).merged;
      expect(keptMine.rules.find((r) => r.id === 'mod_peak_surge')?.name).toBe('Surge (mine)');
      // Kept after its local predecessor, not appended at the end
      expect(ids(keptMine)).toEqual(ids(base));

      const localDeleted = withoutRule(base, 'mod_peak_surge');
      const remoteEdited = asRemote(
        editRule(base, 'mod_peak_surge', { name: 'Surge (colleague)' }),
      );
      const b = merge(localDeleted, remoteEdited);
      expect(b.conflicts.map((c) => [c.key, c.reason])).toEqual([
        ['rule:mod_peak_surge', 'local_deleted_remote_modified'],
      ]);
      expect(
        ids(merge(localDeleted, remoteEdited, { 'rule:mod_peak_surge': 'local' }).merged),
      ).not.toContain('mod_peak_surge');
    });

    it('asks when both sides add the same rule id with different content', () => {
      const local = { ...base, rules: [...base.rules, newRule('rule_same_id', 'Mine')] };
      const remote = asRemote({
        ...base,
        rules: [...base.rules, newRule('rule_same_id', 'Theirs')],
      });
      const result = merge(local, remote);
      expect(result.conflicts.map((c) => [c.key, c.reason])).toEqual([
        ['rule:rule_same_id', 'both_added'],
      ]);
    });

    it('merges ruleset-level fields one by one and asks only for a field changed differently on both sides', () => {
      const local = { ...base, name: 'Mine', metadata: { owner: 'me' } };
      const remoteOther = asRemote({ ...base, roundingMode: 'half_up' as const });
      const clean = merge(local, remoteOther);
      expect(clean.conflicts).toEqual([]);
      expect(clean.merged.name).toBe('Mine');
      expect(clean.merged.metadata).toEqual({ owner: 'me' });
      expect(clean.merged.roundingMode).toBe('half_up');

      const remoteSame = asRemote({ ...base, name: 'Theirs' });
      const pending = merge(local, remoteSame);
      expect(pending.conflicts.map((c) => [c.key, c.kind])).toEqual([['field:name', 'field']]);
      expect(merge(local, remoteSame, { 'field:name': 'local' }).merged.name).toBe('Mine');
      expect(merge(local, remoteSame, { 'field:name': 'remote' }).merged.name).toBe('Theirs');
      expect(merge(local, remoteSame, { 'field:name': 'remote' }).merged.metadata).toEqual({
        owner: 'me',
      });
    });

    it('keeps a local-only reorder, and asks when both sides reorder differently', () => {
      const reversed = { ...base, rules: [...base.rules].reverse() };
      const remoteEdit = asRemote(
        editRule(base, 'fee_booking', { name: 'Booking fee (colleague)' }),
      );
      const kept = merge(reversed, remoteEdit);
      expect(kept.conflicts).toEqual([]);
      expect(ids(kept.merged)).toEqual(ids(reversed));
      expect(kept.merged.rules.find((r) => r.id === 'fee_booking')?.name).toBe(
        'Booking fee (colleague)',
      );

      const rotated = asRemote({
        ...base,
        rules: [...base.rules.slice(1), base.rules[0] as never],
      });
      const both = merge(reversed, rotated);
      expect(both.conflicts.map((c) => [c.key, c.reason])).toEqual([['order', 'both_reordered']]);
      expect(ids(merge(reversed, rotated, { order: 'local' }).merged)).toEqual(ids(reversed));
      expect(ids(merge(reversed, rotated, { order: 'remote' }).merged)).toEqual(ids(rotated));
    });

    it('buildRebasePlan uses merge_rules for a ruleset changed on both sides and keeps whole-artifact choices elsewhere', () => {
      const baseProduct = { ...metrorideStandardProduct, version: 1, description: 'A' };
      const baseWorkflow = { ...metrorideWorkflow, version: 1 };
      const local = editRule(base, 'base_standard', { name: 'Start price (mine)' });
      const remote = asRemote(editRule(base, 'fee_booking', { name: 'Booking fee (colleague)' }));
      const localProduct = { ...baseProduct, description: 'B' };
      const remoteProduct = { ...baseProduct, description: 'C', version: 2 };
      const conflicts = detectPublishConflicts(
        [localProduct],
        local,
        baseWorkflow,
        [remoteProduct],
        [remote],
        [baseWorkflow],
      );
      const remoteWorkspace = {
        products: [remoteProduct],
        ruleSets: [remote],
        workflows: [baseWorkflow],
      };
      const localWorkspace = { products: [localProduct], ruleSet: local, workflow: baseWorkflow };

      const plan = buildRebasePlan(
        localWorkspace,
        remoteWorkspace,
        { products: [baseProduct], ruleSet: base, workflow: baseWorkflow },
        conflicts,
      );
      const rulePlan = plan.find((item) => item.kind === 'ruleSet');
      expect(rulePlan?.resolution).toBe('merge_rules');
      expect(rulePlan?.ruleSetMerge?.conflicts).toEqual([]);
      expect(rulePlan?.ruleSetMerge?.merged.version).toBe(2);
      // Products changed on both sides still need a whole-artifact choice.
      expect(plan.find((item) => item.kind === 'product')?.resolution).toBe('manual_required');

      // Without a baseline the ruleset also falls back to the whole-artifact choice.
      const noBase = buildRebasePlan(localWorkspace, remoteWorkspace, null, conflicts);
      expect(noBase.find((item) => item.kind === 'ruleSet')?.resolution).toBe('manual_required');
      expect(noBase.find((item) => item.kind === 'ruleSet')?.ruleSetMerge).toBeUndefined();
    });

    it('returns null for duplicate rule ids so callers fall back to a whole-ruleset choice', () => {
      const dup = { ...base, rules: [...base.rules, base.rules[0] as never] };
      expect(mergeRuleSet(base, dup, asRemote(base))).toBeNull();
    });
  });

  it('MetroRide scenario: auto-adopts untouched server RuleSet v2 (1.5x) while keeping local product description ("B")', async () => {
    const restoreStorage = ensureLocalStorage();
    try {
      const adminClient = await createInProcessAdminClient();
      const baseProduct = { ...metrorideStandardProduct, version: 1, description: 'A' };
      const baseRuleSet = withPeakSurgeFactor({ ...metrorideRuleSet, version: 1 }, 1.6);
      const baseWorkflow = { ...metrorideWorkflow, version: 1 };

      // Sync initial server state to description "A" and peak 1.6x, then colleague publishes RuleSet v2 with 1.5x
      await adminClient.admin.upsertProduct(baseProduct, { allowAutoIncrement: true });
      await adminClient.admin.upsertRuleSet(baseRuleSet, { allowAutoIncrement: true });
      const [serverProdV2] = await adminClient.admin.listProducts();
      const [serverRsV2] = await adminClient.admin.listRuleSets();
      const [serverWfV1] = await adminClient.admin.listWorkflows();
      if (!serverProdV2 || !serverRsV2 || !serverWfV1) {
        throw new Error('Expected seeded MetroRide artifacts');
      }

      const colleagueRs = await adminClient.admin.upsertRuleSet(
        withPeakSurgeFactor(serverRsV2, 1.5),
        { expectedVersion: serverRsV2.version },
      );
      expect(colleagueRs.version).toBe(serverRsV2.version + 1);
      expect(getPeakSurgeFactor(colleagueRs)).toBe(1.5);

      // Local workspace has baseWorkspace at (description "A", peak 1.6x) and local edit ONLY on product description -> "B"
      const localEditedProduct = { ...serverProdV2, description: 'B' };
      localStorage.setItem(
        STUDIO_STORAGE_KEY,
        JSON.stringify({
          products: [localEditedProduct],
          activeProductIndex: 0,
          ruleSet: serverRsV2,
          workflow: serverWfV1,
          templateId: 'rideshare',
          baseWorkspace: {
            products: [serverProdV2],
            ruleSet: serverRsV2,
            workflow: serverWfV1,
          },
        }),
      );

      render(<App initialTab="product" publishClient={adminClient} />);

      fireEvent.click(screen.getByRole('button', { name: 'Publish to Server' }));
      await waitFor(() => {
        expect(screen.getByTestId('publish-conflict-banner')).toBeTruthy();
      });

      const banner = screen.getByTestId('publish-conflict-banner');
      expect(banner.textContent).toContain(
        `Unchanged locally — will adopt server v${colleagueRs.version}`,
      );
      const rebaseBtn = screen.getByRole('button', {
        name: 'Rebase My Changes onto Latest Versions',
      }) as HTMLButtonElement;
      expect(rebaseBtn.disabled).toBe(false);

      fireEvent.click(rebaseBtn);
      await waitFor(() => {
        expect(screen.queryByTestId('publish-conflict-banner')).toBeNull();
        const status = screen.getByTestId('publish-status').textContent ?? '';
        expect(status).toContain('adopted server');
        expect(status).not.toContain('cleanly');
      });

      // Publish now succeeds with BOTH local description "B" AND colleague's peak surge 1.5x intact
      fireEvent.click(screen.getByRole('button', { name: 'Publish to Server' }));
      await waitFor(() => {
        expect(screen.getByTestId('publish-status').textContent).toContain('Published');
      });

      const [finalProduct] = await adminClient.admin.listProducts();
      const [finalRuleSet] = await adminClient.admin.listRuleSets();
      expect(finalProduct?.description).toBe('B');
      expect(finalRuleSet ? getPeakSurgeFactor(finalRuleSet) : undefined).toBe(1.5);
    } finally {
      restoreStorage();
    }
  });

  it('true conflict: asks only for the rule changed on both sides, and taking the server rule updates the baseline so later remote edits auto-adopt', async () => {
    const restoreStorage = ensureLocalStorage();
    try {
      const adminClient = await createInProcessAdminClient();
      const [remoteRuleSet] = await adminClient.admin.listRuleSets();
      if (!remoteRuleSet) {
        throw new Error('Expected remoteRuleSet');
      }
      await adminClient.admin.upsertRuleSet(
        {
          ...withPeakSurgeFactor(remoteRuleSet, 1.5),
          name: 'Colleague RuleSet v2',
        },
        { expectedVersion: remoteRuleSet.version },
      );

      // Local deletes the very rule the colleague changed.
      render(<App initialTab="rules" publishClient={adminClient} />);
      fireEvent.click(screen.getByRole('button', { name: 'Edit mod_peak_surge' }));
      fireEvent.click(screen.getByRole('button', { name: 'Delete mod_peak_surge' }));
      fireEvent.click(screen.getByRole('button', { name: 'Publish to Server' }));

      await waitFor(() => {
        expect(screen.getByTestId('publish-conflict-banner')).toBeTruthy();
      });

      const rebaseBtn = screen.getByRole('button', {
        name: 'Rebase My Changes onto Latest Versions',
      }) as HTMLButtonElement;
      expect(rebaseBtn.disabled).toBe(true);
      // One prompt, for that rule only; the rename merges by itself and there is no whole-ruleset choice.
      expect(document.querySelectorAll('[data-testid^="rebase-merge-choice-"]')).toHaveLength(1);
      expect(screen.getByTestId('rebase-merge-choice-rule:mod_peak_surge').textContent).toContain(
        'deleted locally, changed on the server',
      );
      expect(screen.getByTestId('publish-conflict-banner').textContent).toContain(
        'name: took server change',
      );
      expect(screen.queryByLabelText('Take Server Version (v2)')).toBeNull();

      fireEvent.click(screen.getByLabelText('rule:mod_peak_surge: take server version'));
      expect(rebaseBtn.disabled).toBe(false);

      fireEvent.click(rebaseBtn);
      await waitFor(() => {
        expect(screen.queryByTestId('publish-conflict-banner')).toBeNull();
        expect(screen.getByTestId('publish-status').textContent).toContain('merged by rule');
      });
      expect(screen.getByRole('button', { name: 'Edit mod_peak_surge' })).toBeTruthy();

      // Colleague now publishes RuleSet v3 -> because baseWorkspace updated to v2 on rebase, it auto-adopts!
      await adminClient.admin.upsertRuleSet(
        {
          ...withPeakSurgeFactor(remoteRuleSet, 1.4),
          version: 2,
          name: 'Colleague RuleSet v3',
        },
        { expectedVersion: 2 },
      );

      fireEvent.click(screen.getByRole('button', { name: 'Publish to Server' }));
      await waitFor(() => {
        expect(screen.getByTestId('publish-conflict-banner')).toBeTruthy();
      });
      expect(screen.getByTestId('publish-conflict-banner').textContent).toContain(
        'Unchanged locally — will adopt server v3',
      );
      expect(
        (
          screen.getByRole('button', {
            name: 'Rebase My Changes onto Latest Versions',
          }) as HTMLButtonElement
        ).disabled,
      ).toBe(false);
    } finally {
      restoreStorage();
    }
  });

  it('requires explicit manual choice when baseWorkspace is missing (imported JSON and pre-fix localStorage)', async () => {
    const restoreStorage = ensureLocalStorage();
    try {
      const adminClient = await createInProcessAdminClient();
      const [remoteRuleSet] = await adminClient.admin.listRuleSets();
      if (!remoteRuleSet) {
        throw new Error('Expected remoteRuleSet');
      }
      await adminClient.admin.upsertRuleSet(
        { ...remoteRuleSet, name: 'Server RuleSet v2' },
        { expectedVersion: remoteRuleSet.version },
      );

      // Case A: Pre-fix localStorage payload with NO baseWorkspace
      localStorage.setItem(
        STUDIO_STORAGE_KEY,
        JSON.stringify({
          products: [metrorideStandardProduct],
          activeProductIndex: 0,
          ruleSet: metrorideRuleSet,
          workflow: metrorideWorkflow,
          templateId: 'rideshare',
        }),
      );
      const viewA = render(<App initialTab="rules" publishClient={adminClient} />);
      fireEvent.click(screen.getByRole('button', { name: 'Publish to Server' }));
      await waitFor(() => {
        expect(screen.getByTestId('publish-conflict-banner')).toBeTruthy();
      });
      expect(screen.getByTestId('publish-conflict-banner').textContent).toContain(
        'No local baseline available',
      );
      expect(
        (
          screen.getByRole('button', {
            name: 'Rebase My Changes onto Latest Versions',
          }) as HTMLButtonElement
        ).disabled,
      ).toBe(true);
      expect(screen.getByLabelText('Keep My Version (overwrite server v2)')).toBeTruthy();
      expect(screen.getByLabelText('Take Server Version (v2)')).toBeTruthy();
      viewA.unmount();

      // Case B: Imported JSON clears baseWorkspace -> even untouched-looking RuleSet requires explicit manual choice
      localStorage.clear();
      render(<App initialTab="product" publishClient={adminClient} />);
      fireEvent.click(screen.getByRole('button', { name: 'Import JSON' }));
      fireEvent.change(screen.getByLabelText('Workspace JSON'), {
        target: {
          value: JSON.stringify({
            product: metrorideStandardProduct,
            ruleSet: metrorideRuleSet,
            workflow: metrorideWorkflow,
          }),
        },
      });
      fireEvent.click(screen.getByRole('button', { name: 'Load JSON' }));
      await waitFor(() => {
        expect(screen.getByTestId('publish-status').textContent).toContain('Imported');
      });
      const persistedAfterImport = JSON.parse(localStorage.getItem(STUDIO_STORAGE_KEY) ?? '{}') as {
        baseWorkspace?: unknown;
      };
      expect(persistedAfterImport.baseWorkspace).toBeNull();

      fireEvent.click(screen.getByRole('button', { name: 'Publish to Server' }));
      await waitFor(() => {
        expect(screen.getByTestId('publish-conflict-banner')).toBeTruthy();
      });
      expect(
        (
          screen.getByRole('button', {
            name: 'Rebase My Changes onto Latest Versions',
          }) as HTMLButtonElement
        ).disabled,
      ).toBe(true);
      fireEvent.click(screen.getByLabelText('Take Server Version (v2)'));
      expect(
        (
          screen.getByRole('button', {
            name: 'Rebase My Changes onto Latest Versions',
          }) as HTMLButtonElement
        ).disabled,
      ).toBe(false);
    } finally {
      restoreStorage();
    }
  });

  it('keeps stored baseWorkspace isolated from subsequent local edits and updates it on reload and clean publish', async () => {
    const restoreStorage = ensureLocalStorage();
    try {
      const adminClient = await createInProcessAdminClient();
      render(<App initialTab="product" publishClient={adminClient} />);

      // Initial load persists baseWorkspace
      const initialSaved = JSON.parse(localStorage.getItem(STUDIO_STORAGE_KEY) ?? '{}') as {
        baseWorkspace: { products: Array<{ name: string }> } | null;
      };
      expect(initialSaved.baseWorkspace?.products[0]?.name).toBe('MetroRide Standard');

      // Local edit must NOT mutate baseWorkspace
      fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'Local Edited Name' } });
      const afterEditSaved = JSON.parse(localStorage.getItem(STUDIO_STORAGE_KEY) ?? '{}') as {
        products: Array<{ name: string }>;
        baseWorkspace: { products: Array<{ name: string }> } | null;
      };
      expect(afterEditSaved.products[0]?.name).toBe('Local Edited Name');
      expect(afterEditSaved.baseWorkspace?.products[0]?.name).toBe('MetroRide Standard');

      // Clean publish updates baseWorkspace to match newly published v2
      fireEvent.click(screen.getByRole('button', { name: 'Publish to Server' }));
      await waitFor(() => {
        expect(screen.getByTestId('publish-status').textContent).toContain('Published');
      });
      const afterPublishSaved = JSON.parse(localStorage.getItem(STUDIO_STORAGE_KEY) ?? '{}') as {
        baseWorkspace: { products: Array<{ name: string; version: number }> } | null;
      };
      expect(afterPublishSaved.baseWorkspace?.products[0]?.name).toBe('Local Edited Name');
      expect(afterPublishSaved.baseWorkspace?.products[0]?.version).toBe(2);

      // Reload from server updates baseWorkspace to the reloaded server v3 snapshot
      const [serverProduct] = await adminClient.admin.listProducts();
      if (!serverProduct) {
        throw new Error('Expected serverProduct to exist');
      }
      await adminClient.admin.upsertProduct(
        { ...serverProduct, name: 'Reloaded Server v3' },
        { expectedVersion: serverProduct.version },
      );
      fireEvent.click(screen.getByRole('button', { name: 'Publish to Server' }));
      await waitFor(() => {
        expect(screen.getByTestId('publish-conflict-banner')).toBeTruthy();
      });
      fireEvent.click(screen.getByRole('button', { name: 'Discard Local & Reload Latest' }));
      fireEvent.click(screen.getByRole('button', { name: 'Confirm Discard & Reload' }));
      await waitFor(() => {
        expect(screen.queryByTestId('publish-conflict-banner')).toBeNull();
        expect(screen.getByTestId('publish-status').textContent).toContain('Reloaded');
      });
      const afterReloadSaved = JSON.parse(localStorage.getItem(STUDIO_STORAGE_KEY) ?? '{}') as {
        baseWorkspace: { products: Array<{ name: string; version: number }> } | null;
      };
      expect(afterReloadSaved.baseWorkspace?.products[0]?.name).toBe('Reloaded Server v3');
      expect(afterReloadSaved.baseWorkspace?.products[0]?.version).toBe(3);
    } finally {
      restoreStorage();
    }
  });
});
