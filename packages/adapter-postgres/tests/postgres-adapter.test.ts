import { PGlite } from '@electric-sql/pglite';
import {
  MemoryEventBusAdapter,
  MemoryPaymentAdapter,
  MemoryStorageAdapter,
} from '@maetek/kinetik-adapter-memory';
import {
  type CheckoutSession,
  type CheckoutWorkflow,
  type InventoryReservation,
  KinetikError,
  type Product,
  type RuleSet,
  type StorageAdapter,
  type StoredQuote,
} from '@maetek/kinetik-core';
import { createKinetikServer } from '@maetek/kinetik-server';
import { sql } from 'drizzle-orm';
import { PgDialect, getTableConfig } from 'drizzle-orm/pg-core';
import { drizzle } from 'drizzle-orm/pglite';
import { describe, expect, it } from 'vitest';
import {
  PostgresStorageAdapter,
  bootstrapKinetikSchema,
  kinetikSchema,
  pointToWkt,
  polygonToWkt,
  stContainsPointSql,
  stWithinRadiusKmSql,
} from '../src/index';

const sampleProductA: Product = {
  id: 'prod_a',
  tenantId: 'tnt_1',
  slug: 'ride-standard',
  name: 'Ride Standard',
  version: 1,
  archetype: 'on_demand_service',
  baseCurrency: 'USD',
  defaultRuleSetId: 'rs_1',
  defaultWorkflowId: 'wf_1',
  active: true,
  inputSchema: { type: 'object', properties: {} },
  fulfillmentConfig: {
    requiresOperatorMatch: true,
    requiresOriginDestination: false,
    supportsLiveMetering: true,
  },
};

const sampleRuleSet: RuleSet = {
  id: 'rs_1',
  tenantId: 'tnt_1',
  name: 'Standard Pricing',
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
      actions: [{ type: 'add_fixed', code: 'BASE', label: 'Base fare', amountMinor: 500 }],
    },
  ],
};

const sampleWorkflow: CheckoutWorkflow = {
  id: 'wf_1',
  tenantId: 'tnt_1',
  name: 'Simple Flow',
  version: 1,
  initialState: 'Quote',
  states: {
    Quote: {
      id: 'Quote',
      label: 'Quote',
      terminal: false,
      uiStepSchema: { stepType: 'payment_authorization' },
      transitions: [
        {
          event: 'PAY',
          target: 'Done',
          allowedActors: ['customer'],
          effects: [{ type: 'CAPTURE_PAYMENT' }],
        },
      ],
    },
    Done: {
      id: 'Done',
      label: 'Done',
      terminal: true,
      uiStepSchema: { stepType: 'receipt' },
      transitions: [],
    },
  },
};

function runStorageContractSuite(
  name: string,
  createAdapter: () => Promise<{ adapter: StorageAdapter; cleanup?: () => Promise<void> }>,
) {
  describe(`StorageAdapter contract: ${name}`, () => {
    it('never reserves more than the stock, and tracks it through every status', async () => {
      const { adapter, cleanup } = await createAdapter();
      const now = '2026-12-22T12:00:00.000Z';
      const later = '2026-12-22T12:15:00.000Z';
      const hold = (id: string, quantity = 1): InventoryReservation => ({
        id,
        sku: 'SKU',
        quantity,
        status: 'held',
        expiresAt: later,
      });
      const level = async (at = now) => {
        const stock = await adapter.getStockLevel('tnt_1', 'SKU', at);
        return stock && [stock.onHand, stock.reserved, stock.available];
      };
      try {
        expect(await level()).toBeNull();
        expect(await adapter.applyReservation('tnt_1', hold('a'), now)).toBe(false);
        expect(await adapter.adjustStockOnHand('tnt_1', 'SKU', -1)).toBe(false);
        expect(await adapter.adjustStockOnHand('tnt_1', 'SKU', 5)).toBe(true);
        await adapter.setStockOnHand('tnt_2', 'SKU', 100);
        await adapter.setStockOnHand('tnt_1', 'OTHER', 7);

        const races = await Promise.all(
          ['a', 'b', 'c', 'd'].map((id) => adapter.applyReservation('tnt_1', hold(id, 2), now)),
        );
        expect(races.filter(Boolean)).toHaveLength(2);
        expect(await level()).toEqual([5, 4, 1]);
        expect((await adapter.listStockLevels('tnt_1', now)).map((s) => s.sku)).toEqual([
          'OTHER',
          'SKU',
        ]);

        // Holds lapse; locks do not.
        expect(await level(later)).toEqual([5, 0, 5]);
        expect(
          await adapter.applyReservation('tnt_1', { ...hold('a', 2), status: 'locked' }, now),
        ).toBe(true);
        expect(await level(later)).toEqual([5, 2, 3]);
        expect(await adapter.listOverdueReservations('tnt_1', 'SKU', now, 5)).toEqual([]);
        expect(
          (await adapter.listOverdueReservations('tnt_1', 'SKU', later, 5)).map((r) => r.id),
        ).toEqual(['a']);
        expect(await adapter.getReservation('tnt_1', 'a')).toEqual({
          ...hold('a', 2),
          status: 'locked',
        });
        expect(await adapter.getReservation('tnt_2', 'a')).toBeNull();

        // Selling takes units off the shelf once; releasing a sale puts them back once.
        const sold = { ...hold('a', 2), status: 'committed' as const, expiresAt: null };
        await adapter.applyReservation('tnt_1', sold, later);
        await adapter.applyReservation('tnt_1', sold, later);
        expect(await level(later)).toEqual([3, 0, 3]);
        const released = { ...sold, status: 'released' as const };
        await adapter.applyReservation('tnt_1', released, later);
        await adapter.applyReservation('tnt_1', released, later);
        expect(await level(later)).toEqual([5, 0, 5]);

        // Reducing stock does not break a reservation that already has its units.
        await adapter.applyReservation('tnt_1', { ...hold('e', 3), status: 'locked' }, later);
        await adapter.setStockOnHand('tnt_1', 'SKU', 1);
        expect(
          await adapter.applyReservation(
            'tnt_1',
            { ...hold('e', 3), status: 'committed', expiresAt: null },
            later,
          ),
        ).toBe(true);
        expect(await level(later)).toEqual([-2, 0, 0]);
      } finally {
        await cleanup?.();
      }
    });

    it('keeps every published workflow version unchanged', async () => {
      const { adapter, cleanup } = await createAdapter();
      const named = (name: string, version = 1) => ({ ...sampleWorkflow, name, version });
      const publish = async (name: string, version?: number) =>
        (await adapter.saveWorkflow('tnt_1', named(name, version), { allowAutoIncrement: true }))
          .version;
      try {
        expect(await publish('one')).toBe(1);
        expect(await publish('one')).toBe(1);
        expect(await publish('two')).toBe(2);
        expect(await publish('two')).toBe(2);
        expect(await publish('two', 5)).toBe(5);
        expect(await publish('one')).toBe(6);

        const omitCreatedAt = <T extends { createdAt?: string }>(value: T | null) => {
          if (!value) {
            return value;
          }
          const { createdAt: _createdAt, ...rest } = value;
          return rest;
        };
        expect(omitCreatedAt(await adapter.getWorkflowVersion('tnt_1', 'wf_1', 1))).toEqual(
          named('one'),
        );
        expect(omitCreatedAt(await adapter.getWorkflowVersion('tnt_1', 'wf_1', 2))).toEqual(
          named('two', 2),
        );
        expect(await adapter.getWorkflowVersion('tnt_1', 'wf_1', 3)).toBeNull();
        expect(await adapter.getWorkflowVersion('tnt_2', 'wf_1', 1)).toBeNull();
        expect(await adapter.getWorkflowById('tnt_1', 'wf_1')).toEqual(named('one', 6));
        expect(await adapter.listWorkflows('tnt_1')).toEqual([named('one', 6)]);
        expect((await adapter.listWorkflowVersions('tnt_1', 'wf_1')).map(omitCreatedAt)).toEqual([
          named('one', 6),
          named('two', 5),
          named('two', 2),
          named('one', 1),
        ]);
        expect(await adapter.listWorkflowVersions('tnt_2', 'wf_1')).toEqual([]);
        expect(await adapter.listWorkflowVersions('tnt_1', 'wf_missing')).toEqual([]);

        const raced = await Promise.all(['a', 'b', 'c', 'd'].map((name) => publish(name)));
        expect([...raced].sort((x, y) => x - y)).toEqual([7, 8, 9, 10]);
        expect((await adapter.getWorkflowById('tnt_1', 'wf_1'))?.version).toBe(10);
      } finally {
        await cleanup?.();
      }
    });

    it('keeps every published ruleset version unchanged', async () => {
      const { adapter, cleanup } = await createAdapter();
      const named = (name: string, version = 1) => ({ ...sampleRuleSet, name, version });
      const publish = async (name: string, version?: number) =>
        (await adapter.saveRuleSet('tnt_1', named(name, version), { allowAutoIncrement: true }))
          .version;
      try {
        expect(await publish('one')).toBe(1);
        expect(await publish('one')).toBe(1);
        expect(await publish('two')).toBe(2);
        expect(await publish('two')).toBe(2);
        expect(await publish('two', 5)).toBe(5);
        expect(await publish('one')).toBe(6);

        const omitCreatedAt = <T extends { createdAt?: string }>(value: T | null) => {
          if (!value) {
            return value;
          }
          const { createdAt: _createdAt, ...rest } = value;
          return rest;
        };
        expect(omitCreatedAt(await adapter.getRuleSetVersion('tnt_1', 'rs_1', 1))).toEqual(
          named('one'),
        );
        expect(omitCreatedAt(await adapter.getRuleSetVersion('tnt_1', 'rs_1', 2))).toEqual(
          named('two', 2),
        );
        expect(await adapter.getRuleSetVersion('tnt_1', 'rs_1', 3)).toBeNull();
        expect(await adapter.getRuleSetVersion('tnt_2', 'rs_1', 1)).toBeNull();
        expect(await adapter.getRuleSetById('tnt_1', 'rs_1')).toEqual(named('one', 6));
        expect(await adapter.listRuleSets('tnt_1')).toEqual([named('one', 6)]);
        expect((await adapter.listRuleSetVersions('tnt_1', 'rs_1')).map(omitCreatedAt)).toEqual([
          named('one', 6),
          named('two', 5),
          named('two', 2),
          named('one', 1),
        ]);
        expect(await adapter.listRuleSetVersions('tnt_2', 'rs_1')).toEqual([]);
        expect(await adapter.listRuleSetVersions('tnt_1', 'rs_missing')).toEqual([]);

        const raced = await Promise.all(['a', 'b', 'c', 'd'].map((name) => publish(name)));
        expect([...raced].sort((x, y) => x - y)).toEqual([7, 8, 9, 10]);
        expect((await adapter.getRuleSetById('tnt_1', 'rs_1'))?.version).toBe(10);
      } finally {
        await cleanup?.();
      }
    });

    it('rejects stale concurrent saveRuleSet, saveWorkflow, and saveProduct with VERSION_CONFLICT', async () => {
      const { adapter, cleanup } = await createAdapter();
      try {
        // Create-only with expectedVersion: null succeeds once, then rejects on duplicate
        const createdRs = await adapter.saveRuleSet('tnt_1', sampleRuleSet, {
          expectedVersion: null,
        });
        expect(createdRs.version).toBe(1);
        await expect(
          adapter.saveRuleSet('tnt_1', sampleRuleSet, { expectedVersion: null }),
        ).rejects.toMatchObject({ code: 'VERSION_CONFLICT' });

        const createdWf = await adapter.saveWorkflow('tnt_1', sampleWorkflow, {
          expectedVersion: 0,
        });
        expect(createdWf.version).toBe(1);
        await expect(
          adapter.saveWorkflow('tnt_1', sampleWorkflow, { expectedVersion: 0 }),
        ).rejects.toMatchObject({ code: 'VERSION_CONFLICT' });

        const createdProd = await adapter.saveProduct('tnt_1', sampleProductA, {
          expectedVersion: null,
        });
        expect(createdProd.version).toBe(1);
        await expect(
          adapter.saveProduct('tnt_1', sampleProductA, { expectedVersion: null }),
        ).rejects.toMatchObject({ code: 'VERSION_CONFLICT' });

        // Identical saves remain idempotent with unchanged version
        expect((await adapter.saveRuleSet('tnt_1', sampleRuleSet)).version).toBe(1);
        expect((await adapter.saveWorkflow('tnt_1', sampleWorkflow)).version).toBe(1);
        expect((await adapter.saveProduct('tnt_1', sampleProductA)).version).toBe(1);

        // Changed content at stale version without allowAutoIncrement or matching expectedVersion fails
        await expect(
          adapter.saveRuleSet('tnt_1', { ...sampleRuleSet, name: 'Stale RS' }),
        ).rejects.toMatchObject({ code: 'VERSION_CONFLICT' });
        await expect(
          adapter.saveWorkflow('tnt_1', { ...sampleWorkflow, name: 'Stale WF' }),
        ).rejects.toMatchObject({ code: 'VERSION_CONFLICT' });
        await expect(
          adapter.saveProduct('tnt_1', { ...sampleProductA, name: 'Stale Prod' }),
        ).rejects.toMatchObject({ code: 'VERSION_CONFLICT' });

        // Concurrent updates expecting version 1: exactly one wins with v2, the other gets VERSION_CONFLICT
        const rsRace = await Promise.allSettled([
          adapter.saveRuleSet(
            'tnt_1',
            { ...sampleRuleSet, name: 'Admin A RS' },
            { expectedVersion: 1 },
          ),
          adapter.saveRuleSet(
            'tnt_1',
            { ...sampleRuleSet, name: 'Admin B RS' },
            { expectedVersion: 1 },
          ),
        ]);
        const rsFulfilled = rsRace.filter((r) => r.status === 'fulfilled');
        const rsRejected = rsRace.filter((r) => r.status === 'rejected');
        expect(rsFulfilled).toHaveLength(1);
        expect(rsRejected).toHaveLength(1);
        expect(rsFulfilled[0]?.status === 'fulfilled' && rsFulfilled[0].value.version).toBe(2);
        expect(rsRejected[0]?.status === 'rejected' && rsRejected[0].reason).toMatchObject({
          code: 'VERSION_CONFLICT',
        });

        const wfRace = await Promise.allSettled([
          adapter.saveWorkflow(
            'tnt_1',
            { ...sampleWorkflow, name: 'Admin A WF' },
            { expectedVersion: 1 },
          ),
          adapter.saveWorkflow(
            'tnt_1',
            { ...sampleWorkflow, name: 'Admin B WF' },
            { expectedVersion: 1 },
          ),
        ]);
        const wfFulfilled = wfRace.filter((r) => r.status === 'fulfilled');
        const wfRejected = wfRace.filter((r) => r.status === 'rejected');
        expect(wfFulfilled).toHaveLength(1);
        expect(wfRejected).toHaveLength(1);
        expect(wfFulfilled[0]?.status === 'fulfilled' && wfFulfilled[0].value.version).toBe(2);
        expect(wfRejected[0]?.status === 'rejected' && wfRejected[0].reason).toMatchObject({
          code: 'VERSION_CONFLICT',
        });

        const prodRace = await Promise.allSettled([
          adapter.saveProduct(
            'tnt_1',
            { ...sampleProductA, name: 'Admin A Prod' },
            { expectedVersion: 1 },
          ),
          adapter.saveProduct(
            'tnt_1',
            { ...sampleProductA, name: 'Admin B Prod' },
            { expectedVersion: 1 },
          ),
        ]);
        const prodFulfilled = prodRace.filter((r) => r.status === 'fulfilled');
        const prodRejected = prodRace.filter((r) => r.status === 'rejected');
        expect(prodFulfilled).toHaveLength(1);
        expect(prodRejected).toHaveLength(1);
        expect(prodFulfilled[0]?.status === 'fulfilled' && prodFulfilled[0].value.version).toBe(2);
        expect(prodRejected[0]?.status === 'rejected' && prodRejected[0].reason).toMatchObject({
          code: 'VERSION_CONFLICT',
        });
      } finally {
        await cleanup?.();
      }
    });

    it('publishes product, ruleSet, and workflow atomically and rolls back all writes on conflict', async () => {
      const { adapter, cleanup } = await createAdapter();
      try {
        expect(typeof adapter.publishDefinitions).toBe('function');

        // Seed v1 of all three artifacts
        const seedResult = await adapter.publishDefinitions?.('tnt_1', {
          products: [{ product: sampleProductA, options: { expectedVersion: null } }],
          ruleSet: { ruleSet: sampleRuleSet, options: { expectedVersion: null } },
          workflow: { workflow: sampleWorkflow, options: { expectedVersion: null } },
        });
        expect(seedResult?.products).toHaveLength(1);
        expect(seedResult?.products[0]?.version).toBe(1);
        expect(seedResult?.ruleSet?.version).toBe(1);
        expect(seedResult?.workflow?.version).toBe(1);

        // Advance ruleSet to v2 independently
        const rsV2 = await adapter.saveRuleSet(
          'tnt_1',
          { ...sampleRuleSet, name: 'Standard Pricing v2' },
          { expectedVersion: 1 },
        );
        expect(rsV2.version).toBe(2);

        // Valid Product + stale RuleSet -> VERSION_CONFLICT naming RuleSet AND Product stays untouched
        await expect(
          adapter.publishDefinitions?.('tnt_1', {
            products: [
              {
                product: {
                  ...sampleProductA,
                  slug: 'ride-standard-renamed',
                  name: 'Should Not Save',
                },
                options: { expectedVersion: 1 },
              },
            ],
            ruleSet: {
              ruleSet: { ...sampleRuleSet, name: 'Stale RS' },
              options: { expectedVersion: 1 },
            },
            workflow: {
              workflow: { ...sampleWorkflow, name: 'Should Not Save WF' },
              options: { expectedVersion: 1 },
            },
          }),
        ).rejects.toMatchObject({
          code: 'VERSION_CONFLICT',
          details: expect.objectContaining({ artifactKind: 'ruleSet', artifactId: 'rs_1' }),
        });

        const prodAfterRsConflict = await adapter.getProductById('tnt_1', 'prod_a');
        expect(prodAfterRsConflict?.version).toBe(1);
        expect(prodAfterRsConflict?.name).toBe('Ride Standard');
        expect(prodAfterRsConflict?.slug).toBe('ride-standard');
        expect(await adapter.getProductBySlug('tnt_1', 'ride-standard-renamed')).toBeNull();
        expect((await adapter.getWorkflowById('tnt_1', 'wf_1'))?.version).toBe(1);
        expect((await adapter.getWorkflowById('tnt_1', 'wf_1'))?.name).toBe('Simple Flow');

        // Valid Product + valid RuleSet + stale Workflow -> VERSION_CONFLICT naming Workflow AND neither Product nor RuleSet changes
        const wfV2 = await adapter.saveWorkflow(
          'tnt_1',
          { ...sampleWorkflow, name: 'Simple Flow v2' },
          { expectedVersion: 1 },
        );
        expect(wfV2.version).toBe(2);

        await expect(
          adapter.publishDefinitions?.('tnt_1', {
            products: [
              {
                product: { ...sampleProductA, name: 'Should Rollback Prod' },
                options: { expectedVersion: 1 },
              },
            ],
            ruleSet: {
              ruleSet: { ...sampleRuleSet, name: 'Should Rollback RS' },
              options: { expectedVersion: 2 },
            },
            workflow: {
              workflow: { ...sampleWorkflow, name: 'Stale WF' },
              options: { expectedVersion: 1 },
            },
          }),
        ).rejects.toMatchObject({
          code: 'VERSION_CONFLICT',
          details: expect.objectContaining({ artifactKind: 'workflow', artifactId: 'wf_1' }),
        });

        expect((await adapter.getProductById('tnt_1', 'prod_a'))?.version).toBe(1);
        expect((await adapter.getProductById('tnt_1', 'prod_a'))?.name).toBe('Ride Standard');
        expect((await adapter.getRuleSetById('tnt_1', 'rs_1'))?.version).toBe(2);
        expect((await adapter.getRuleSetById('tnt_1', 'rs_1'))?.name).toBe('Standard Pricing v2');

        // Valid Product A + duplicate-slug Product B -> DUPLICATE_SLUG AND Product A stays unchanged
        await expect(
          adapter.publishDefinitions?.('tnt_1', {
            products: [
              {
                product: { ...sampleProductA, name: 'Product A Renamed' },
                options: { expectedVersion: 1 },
              },
              {
                product: {
                  ...sampleProductA,
                  id: 'prod_b',
                  slug: 'ride-standard',
                  name: 'Dup Slug',
                },
                options: { expectedVersion: null },
              },
            ],
          }),
        ).rejects.toMatchObject({
          code: 'DUPLICATE_SLUG',
          details: expect.objectContaining({ artifactKind: 'product', artifactId: 'prod_b' }),
        });
        expect((await adapter.getProductById('tnt_1', 'prod_a'))?.version).toBe(1);
        expect((await adapter.getProductById('tnt_1', 'prod_a'))?.name).toBe('Ride Standard');
        expect(await adapter.getProductById('tnt_1', 'prod_b')).toBeNull();

        // Matching versions publish all three atomically
        const okResult = await adapter.publishDefinitions?.('tnt_1', {
          products: [
            {
              product: { ...sampleProductA, name: 'Ride Standard v2' },
              options: { expectedVersion: 1 },
            },
          ],
          ruleSet: {
            ruleSet: { ...sampleRuleSet, name: 'Standard Pricing v3' },
            options: { expectedVersion: 2 },
          },
          workflow: {
            workflow: { ...sampleWorkflow, name: 'Simple Flow v3' },
            options: { expectedVersion: 2 },
          },
        });
        expect(okResult?.products[0]?.version).toBe(2);
        expect(okResult?.ruleSet?.version).toBe(3);
        expect(okResult?.workflow?.version).toBe(3);
      } finally {
        await cleanup?.();
      }
    });

    it('supports tenant-scoped CRUD, activeOnly, slug rename, and DUPLICATE_SLUG conflicts', async () => {
      const { adapter, cleanup } = await createAdapter();
      try {
        await adapter.saveProduct('tnt_1', sampleProductA);
        await adapter.saveProduct('tnt_1', {
          ...sampleProductA,
          id: 'prod_inactive',
          slug: 'ride-legacy',
          active: false,
        });
        await adapter.saveProduct('tnt_2', {
          ...sampleProductA,
          tenantId: 'tnt_2',
        });

        expect((await adapter.getProductBySlug('tnt_1', 'ride-standard'))?.id).toBe('prod_a');
        expect((await adapter.getProductBySlug('tnt_2', 'ride-standard'))?.tenantId).toBe('tnt_2');
        expect(await adapter.getProductById('tnt_2', 'prod_inactive')).toBeNull();
        expect(await adapter.listProducts('tnt_1')).toHaveLength(2);
        expect(await adapter.listProducts('tnt_1', { activeOnly: true })).toHaveLength(1);

        // Duplicate slug owned by a different product ID in same tenant fails
        await expect(
          adapter.saveProduct('tnt_1', {
            ...sampleProductA,
            id: 'prod_other',
          }),
        ).rejects.toThrow(KinetikError);

        // Renaming slug frees old slug
        const renamed = await adapter.saveProduct(
          'tnt_1',
          { ...sampleProductA, slug: 'ride-plus' },
          { expectedVersion: 1 },
        );
        expect(renamed.version).toBe(2);
        expect(await adapter.getProductBySlug('tnt_1', 'ride-standard')).toBeNull();
        expect((await adapter.getProductBySlug('tnt_1', 'ride-plus'))?.id).toBe('prod_a');

        // Rulesets & workflows
        await adapter.saveRuleSet('tnt_1', sampleRuleSet);
        await adapter.saveWorkflow('tnt_1', sampleWorkflow);
        expect((await adapter.getRuleSetById('tnt_1', 'rs_1'))?.name).toBe('Standard Pricing');
        expect(await adapter.getRuleSetById('tnt_2', 'rs_1')).toBeNull();
        expect(await adapter.listRuleSets('tnt_1')).toHaveLength(1);
        expect((await adapter.getWorkflowById('tnt_1', 'wf_1'))?.id).toBe('wf_1');
        expect(await adapter.listWorkflows('tnt_1')).toHaveLength(1);

        // Quotes
        const quote: StoredQuote = {
          id: 'qt_1',
          tenantId: 'tnt_1',
          productId: 'prod_a',
          productSlug: 'ride-plus',
          ruleSetId: 'rs_1',
          ruleSetVersion: 1,
          cartContext: { quantity: 1, inputs: {} },
          environmentContext: { timestamp: '2026-12-22T12:00:00Z' },
          result: {
            eligible: true,
            currency: 'USD',
            rejections: [],
            lineItems: [],
            subtotalMinor: 500,
            totalMinor: 500,
            phaseTotals: { base_rate: 500, modifiers: 0, fees_and_taxes: 0 },
            trace: [],
            ruleSetId: 'rs_1',
            ruleSetVersion: 1,
            productId: 'prod_a',
            evaluatedAt: '2026-12-22T12:00:00Z',
          },
          createdAt: '2026-12-22T12:00:00Z',
          expiresAt: '2026-12-22T12:15:00Z',
        };
        await adapter.saveQuote('tnt_1', quote);
        expect((await adapter.getQuoteById('tnt_1', 'qt_1'))?.result.totalMinor).toBe(500);
        expect(await adapter.getQuoteById('tnt_2', 'qt_1')).toBeNull();

        // Sessions
        const session: CheckoutSession = {
          id: 'sess_1',
          tenantId: 'tnt_1',
          workflowId: 'wf_1',
          workflowVersion: 1,
          productId: 'prod_a',
          quoteId: 'qt_1',
          currentState: 'Quote',
          status: 'active',
          context: { quotedTotalMinor: 500 },
          history: [],
          processedIdempotencyKeys: [],
          createdAt: '2026-12-22T12:00:00Z',
          updatedAt: '2026-12-22T12:00:00Z',
        };
        await adapter.saveSession('tnt_1', session);
        await adapter.saveSession('tnt_1', {
          ...session,
          currentState: 'Done',
          status: 'completed',
          updatedAt: '2026-12-22T12:01:00Z',
        });
        expect((await adapter.getSessionById('tnt_1', 'sess_1'))?.currentState).toBe('Done');
        expect(await adapter.getSessionById('tnt_2', 'sess_1')).toBeNull();

        // listSessions filtering, tenant isolation, sorting, and limit
        await adapter.saveSession('tnt_1', {
          ...session,
          id: 'sess_q1',
          customerId: 'cust_a',
          currentState: 'PreAuthHold',
          status: 'active',
          context: { quotedTotalMinor: 1500 },
          updatedAt: '2026-12-22T12:05:00Z',
        });
        await adapter.saveSession('tnt_1', {
          ...session,
          id: 'sess_q2',
          customerId: 'cust_b',
          currentState: 'DispatchMatch',
          status: 'active',
          context: { quotedTotalMinor: 1800, operatorId: 'drv_1' },
          updatedAt: '2026-12-22T12:10:00Z',
        });
        await adapter.saveSession('tnt_1', {
          ...session,
          id: 'sess_q3',
          customerId: 'cust_c',
          operatorId: 'drv_2',
          currentState: 'DispatchMatch',
          status: 'active',
          context: { quotedTotalMinor: 1900 },
          updatedAt: '2026-12-22T12:08:00Z',
        });
        await adapter.saveSession('tnt_2', {
          ...session,
          id: 'sess_other_tenant',
          tenantId: 'tnt_2',
          customerId: 'cust_a',
          currentState: 'PreAuthHold',
          status: 'active',
          updatedAt: '2026-12-22T12:20:00Z',
        });
        expect(
          (await adapter.listSessions('tnt_1', { state: 'PreAuthHold' })).map((s) => s.id),
        ).toEqual(['sess_q1']);
        expect(
          (await adapter.listSessions('tnt_1', { operatorId: 'drv_1' })).map((s) => s.id),
        ).toEqual(['sess_q2']);
        expect(
          (await adapter.listSessions('tnt_1', { operatorId: 'drv_2' })).map((s) => s.id),
        ).toEqual(['sess_q3']);
        expect(
          (await adapter.listSessions('tnt_1', { customerId: 'cust_a' })).map((s) => s.id),
        ).toEqual(['sess_q1']);
        expect(
          (await adapter.listSessions('tnt_1', { status: 'active', limit: 1 })).map((s) => s.id),
        ).toEqual(['sess_q2']);

        // Compare-and-swap: a session without a revision counts as 0
        expect(await adapter.compareAndSaveSession('tnt_1', { ...session, revision: 1 }, 5)).toBe(
          false,
        );
        const races = await Promise.all(
          ['A', 'B', 'C'].map((currentState) =>
            adapter.compareAndSaveSession('tnt_1', { ...session, currentState, revision: 1 }, 0),
          ),
        );
        expect(races.filter(Boolean)).toHaveLength(1);
        expect((await adapter.getSessionById('tnt_1', 'sess_1'))?.revision).toBe(1);
        expect(await adapter.compareAndSaveSession('tnt_1', session, null)).toBe(false);
        expect(await adapter.compareAndSaveSession('tnt_1', { ...session, id: 's2' }, 0)).toBe(
          false,
        );
        expect(await adapter.compareAndSaveSession('tnt_1', { ...session, id: 's2' }, null)).toBe(
          true,
        );

        // Idempotency claims
        const claim = {
          key: 'claim_1',
          tenantId: 'tnt_1',
          scope: 'create_session:u1',
          statusCode: 0,
          requestHash: 'hash_1',
          responseBody: { sessionId: 'sess_9' },
          createdAt: '2026-12-22T12:01:00Z',
        };
        expect(await adapter.claimIdempotencyRecord('tnt_1', claim)).toBe(true);
        expect(await adapter.claimIdempotencyRecord('tnt_1', claim)).toBe(false);
        await adapter.saveIdempotencyRecord('tnt_1', { ...claim, statusCode: 201 });
        expect(
          await adapter.getIdempotencyRecord('tnt_1', 'create_session:u1', 'claim_1'),
        ).toMatchObject({ statusCode: 201, requestHash: 'hash_1' });

        // Idempotency records
        await adapter.saveIdempotencyRecord('tnt_1', {
          key: 'idem_1',
          tenantId: 'tnt_1',
          scope: 'session_event:sess_1',
          statusCode: 200,
          responseBody: { ok: true, data: { toState: 'Done' } },
          createdAt: '2026-12-22T12:01:00Z',
        });
        expect(
          (await adapter.getIdempotencyRecord('tnt_1', 'session_event:sess_1', 'idem_1'))
            ?.statusCode,
        ).toBe(200);
        expect(
          await adapter.getIdempotencyRecord('tnt_2', 'session_event:sess_1', 'idem_1'),
        ).toBeNull();
      } finally {
        await cleanup?.();
      }
    });

    it('manages customers, multi-IdP identity linking, conflict detection, and filtering', async () => {
      const { adapter, cleanup } = await createAdapter();
      try {
        const now = '2026-12-23T12:00:00Z';
        const later = '2026-12-23T13:00:00Z';

        await adapter.saveCustomer('tnt_1', {
          id: 'cust_1',
          tenantId: 'tnt_1',
          status: 'active',
          profile: { displayName: 'Alex Rivera', email: 'Alex@Example.com' },
          identities: [
            {
              provider: 'clerk',
              subject: 'user_clerk_1',
              email: 'alex@example.com',
              emailVerified: true,
              linkedAt: now,
            },
          ],
          attributes: { loyaltyTier: 'gold' },
          paymentCustomers: { stripe: 'cus_1' },
          savedAddresses: [],
          createdAt: now,
          updatedAt: now,
        });

        await adapter.saveCustomer('tnt_1', {
          id: 'cust_2',
          tenantId: 'tnt_1',
          status: 'suspended',
          profile: { displayName: 'Sam Lee', email: 'sam@example.com' },
          identities: [{ provider: 'auth0', subject: 'auth0|sam', linkedAt: later }],
          attributes: {},
          paymentCustomers: {},
          savedAddresses: [],
          createdAt: later,
          updatedAt: later,
        });

        expect((await adapter.getCustomerById('tnt_1', 'cust_1'))?.profile.displayName).toBe(
          'Alex Rivera',
        );
        expect(await adapter.getCustomerById('tnt_2', 'cust_1')).toBeNull();
        expect((await adapter.getCustomerByIdentity('tnt_1', 'clerk', 'user_clerk_1'))?.id).toBe(
          'cust_1',
        );
        expect(await adapter.getCustomerByIdentity('tnt_2', 'clerk', 'user_clerk_1')).toBeNull();

        // Filter by status, case-insensitive email, and provider
        expect(await adapter.listCustomers('tnt_1', { status: 'active' })).toHaveLength(1);
        expect(await adapter.listCustomers('tnt_1', { email: 'alex@example.com' })).toHaveLength(1);
        expect(await adapter.listCustomers('tnt_1', { provider: 'auth0' })).toHaveLength(1);

        // Link a second IdP identity to cust_1
        const linked = await adapter.linkCustomerIdentity('tnt_1', 'cust_1', {
          provider: 'auth0',
          subject: 'auth0|alex',
          linkedAt: later,
        });
        expect(linked.identities).toHaveLength(2);
        expect((await adapter.getCustomerByIdentity('tnt_1', 'auth0', 'auth0|alex'))?.id).toBe(
          'cust_1',
        );

        // Cannot steal an identity linked to another customer
        await expect(
          adapter.linkCustomerIdentity('tnt_1', 'cust_1', {
            provider: 'auth0',
            subject: 'auth0|sam',
            linkedAt: later,
          }),
        ).rejects.toMatchObject({ code: 'IDENTITY_CONFLICT' });

        // Unlink restores clean state
        const unlinked = await adapter.unlinkCustomerIdentity(
          'tnt_1',
          'cust_1',
          'clerk',
          'user_clerk_1',
        );
        expect(unlinked.identities).toHaveLength(1);
        expect(await adapter.getCustomerByIdentity('tnt_1', 'clerk', 'user_clerk_1')).toBeNull();
      } finally {
        await cleanup?.();
      }
    });

    it('filters sessions by dueTimeoutBefore and clears stateTimeoutAt on CAS updates', async () => {
      const { adapter, cleanup } = await createAdapter();
      try {
        const base: CheckoutSession = {
          id: 'sess_t1',
          tenantId: 'tnt_1',
          workflowId: 'wf_1',
          workflowVersion: 1,
          productId: 'prod_a',
          currentState: 'PreAuthHold',
          status: 'active',
          context: {},
          history: [],
          processedIdempotencyKeys: [],
          createdAt: '2026-12-24T10:00:00.000Z',
          updatedAt: '2026-12-24T10:00:00.000Z',
        };

        await adapter.saveSession('tnt_1', {
          ...base,
          id: 'sess_overdue_early',
          stateEnteredAt: '2026-12-24T10:00:00.000Z',
          stateTimeoutAt: '2026-12-24T10:02:00.000Z',
        });
        await adapter.saveSession('tnt_1', {
          ...base,
          id: 'sess_overdue_late',
          stateEnteredAt: '2026-12-24T10:00:00.000Z',
          stateTimeoutAt: '2026-12-24T10:05:00.000Z',
        });
        await adapter.saveSession('tnt_1', {
          ...base,
          id: 'sess_future',
          stateEnteredAt: '2026-12-24T10:00:00.000Z',
          stateTimeoutAt: '2026-12-24T10:20:00.000Z',
        });
        await adapter.saveSession('tnt_1', {
          ...base,
          id: 'sess_no_timeout',
          stateEnteredAt: '2026-12-24T10:00:00.000Z',
          stateTimeoutAt: null,
        });
        await adapter.saveSession('tnt_2', {
          ...base,
          id: 'sess_other_tenant_overdue',
          tenantId: 'tnt_2',
          stateEnteredAt: '2026-12-24T10:00:00.000Z',
          stateTimeoutAt: '2026-12-24T10:01:00.000Z',
        });

        const due = await adapter.listSessions('tnt_1', {
          dueTimeoutBefore: '2026-12-24T10:05:00.000Z',
        });
        expect(due.map((s) => s.id)).toEqual(['sess_overdue_early', 'sess_overdue_late']);

        // Clearing stateTimeoutAt via compareAndSaveSession removes it from dueTimeoutBefore queries
        const cleared = await adapter.compareAndSaveSession(
          'tnt_1',
          {
            ...base,
            id: 'sess_overdue_early',
            currentState: 'Done',
            status: 'completed',
            revision: 1,
            stateEnteredAt: '2026-12-24T10:05:00.000Z',
            stateTimeoutAt: null,
            updatedAt: '2026-12-24T10:05:00.000Z',
          },
          0,
        );
        expect(cleared).toBe(true);

        const dueAfterClear = await adapter.listSessions('tnt_1', {
          dueTimeoutBefore: '2026-12-24T10:05:00.000Z',
        });
        expect(dueAfterClear.map((s) => s.id)).toEqual(['sess_overdue_late']);
      } finally {
        await cleanup?.();
      }
    });

    it('paginates 125 sessions without skipping or duplicating rows including tied updatedAt timestamps', async () => {
      const { adapter, cleanup } = await createAdapter();
      try {
        const base: CheckoutSession = {
          id: 'sess_base',
          tenantId: 'tnt_1',
          workflowId: 'wf_1',
          workflowVersion: 1,
          productId: 'prod_a',
          currentState: 'Quote',
          status: 'active',
          context: {},
          history: [],
          processedIdempotencyKeys: [],
          createdAt: '2026-12-24T00:00:00.000Z',
          updatedAt: '2026-12-24T00:00:00.000Z',
        };

        // 25 distinct timestamps x 5 tied sessions each = 125 sessions
        const seededIds: string[] = [];
        for (let i = 0; i < 125; i += 1) {
          const bucket = Math.floor(i / 5);
          const minute = String(bucket).padStart(2, '0');
          // Mix 'Z' and '.000Z' forms for the exact same instant to verify SQL/memory parity
          const updatedAt =
            i % 2 === 0 ? `2026-12-24T12:${minute}:00.000Z` : `2026-12-24T12:${minute}:00Z`;
          const id = `sess_${String(i).padStart(3, '0')}`;
          seededIds.push(id);
          const session: CheckoutSession = {
            ...base,
            id,
            status: i % 10 === 0 ? 'completed' : 'active',
            revision: 1,
            updatedAt,
          };
          if (i % 3 === 0) {
            await adapter.compareAndSaveSession('tnt_1', session, null);
          } else {
            await adapter.saveSession('tnt_1', session);
          }
        }

        // Distractor in another tenant must never appear
        await adapter.saveSession('tnt_2', {
          ...base,
          id: 'sess_999',
          tenantId: 'tnt_2',
          updatedAt: '2026-12-24T12:24:00.000Z',
        });

        // Page size 17 forces page boundaries right through the middle of 5-way tied timestamps
        const collected: CheckoutSession[] = [];
        let cursor: string | undefined;
        let pageCount = 0;
        do {
          pageCount += 1;
          expect(pageCount).toBeLessThanOrEqual(10);
          const page = await adapter.listSessionsPage('tnt_1', { limit: 17, cursor });
          collected.push(...page.sessions);
          cursor = page.nextCursor ?? undefined;
        } while (cursor !== undefined);

        expect(collected).toHaveLength(125);
        expect(new Set(collected.map((s) => s.id)).size).toBe(125);

        for (let i = 1; i < collected.length; i += 1) {
          const prev = collected[i - 1];
          const curr = collected[i];
          if (!prev || !curr) {
            throw new Error('Expected collected sessions');
          }
          const prevMs = Date.parse(prev.updatedAt);
          const currMs = Date.parse(curr.updatedAt);
          expect(prevMs).toBeGreaterThanOrEqual(currMs);
          if (prevMs === currMs) {
            expect(prev.id > curr.id).toBe(true);
          }
        }

        // Filtered pagination (active only: 125 - 13 = 112 sessions)
        const activeCollected: string[] = [];
        let activeCursor: string | undefined;
        do {
          const page = await adapter.listSessionsPage('tnt_1', {
            status: 'active',
            limit: 25,
            cursor: activeCursor,
          });
          activeCollected.push(...page.sessions.map((s) => s.id));
          activeCursor = page.nextCursor ?? undefined;
        } while (activeCursor !== undefined);
        expect(activeCollected).toHaveLength(112);
        expect(new Set(activeCollected).size).toBe(112);

        // Malformed cursor throws INVALID_CURSOR
        await expect(
          adapter.listSessionsPage('tnt_1', { cursor: '%%%malformed%%%' }),
        ).rejects.toMatchObject({ code: 'INVALID_CURSOR' });
      } finally {
        await cleanup?.();
      }
    });

    it('paginates over 100 customers via cursor without skipping or duplicating', async () => {
      const { adapter, cleanup } = await createAdapter();
      try {
        for (let i = 0; i < 125; i += 1) {
          const bucketMinute = Math.floor(i / 5);
          const paddedMin = String(bucketMinute).padStart(2, '0');
          const paddedIdx = String(i).padStart(3, '0');
          const updatedAt =
            i % 2 === 0
              ? `2026-12-24T14:${paddedMin}:00.000Z`
              : `2026-12-24T14:${paddedMin}:00+00:00`;
          await adapter.saveCustomer('tnt_1', {
            id: `cust_page_${paddedIdx}`,
            tenantId: 'tnt_1',
            status: i % 10 === 0 ? 'suspended' : 'active',
            profile: {
              displayName: `Rider ${paddedIdx}`,
              email: `rider${paddedIdx}@example.com`,
            },
            identities: [],
            attributes: {},
            paymentCustomers: {},
            savedAddresses: [],
            createdAt: `2026-12-24T13:${paddedMin}:00.000Z`,
            updatedAt,
          });
        }

        // Another tenant's customer must never appear
        await adapter.saveCustomer('tnt_2', {
          id: 'cust_other_tenant',
          tenantId: 'tnt_2',
          status: 'active',
          profile: { displayName: 'Other Tenant' },
          identities: [],
          attributes: {},
          paymentCustomers: {},
          savedAddresses: [],
          createdAt: '2026-12-24T15:00:00.000Z',
          updatedAt: '2026-12-24T15:00:00.000Z',
        });

        // Page size 17 cuts across 5-way tied timestamps
        const collected: string[] = [];
        const collectedCustomers = [];
        let cursor: string | undefined;
        let pageCount = 0;
        do {
          pageCount += 1;
          expect(pageCount).toBeLessThanOrEqual(10);
          const page = await adapter.listCustomersPage('tnt_1', { limit: 17, cursor });
          collected.push(...page.customers.map((c) => c.id));
          collectedCustomers.push(...page.customers);
          cursor = page.nextCursor ?? undefined;
        } while (cursor !== undefined);

        expect(collected).toHaveLength(125);
        expect(new Set(collected).size).toBe(125);

        for (let i = 1; i < collectedCustomers.length; i += 1) {
          const prev = collectedCustomers[i - 1];
          const curr = collectedCustomers[i];
          if (!prev || !curr) {
            throw new Error('Expected collected customers');
          }
          const prevMs = Date.parse(prev.updatedAt);
          const currMs = Date.parse(curr.updatedAt);
          expect(prevMs).toBeGreaterThanOrEqual(currMs);
          if (prevMs === currMs) {
            expect(prev.id > curr.id).toBe(true);
          }
        }

        await expect(
          adapter.listCustomersPage('tnt_1', { cursor: '%%%bad-cursor%%%' }),
        ).rejects.toMatchObject({ code: 'INVALID_CURSOR' });
      } finally {
        await cleanup?.();
      }
    });

    it('searches customers case-insensitively by displayName, email, phone, id, and linked identity email', async () => {
      const { adapter, cleanup } = await createAdapter();
      try {
        const ts = '2026-12-24T16:00:00.000Z';
        await adapter.saveCustomer('tnt_1', {
          id: 'cust_alpha_01',
          tenantId: 'tnt_1',
          status: 'active',
          profile: {
            displayName: 'Alex Rivera',
            email: 'alex.primary@example.com',
            phone: '+1-415-555-0142',
          },
          identities: [],
          attributes: {},
          paymentCustomers: {},
          savedAddresses: [],
          createdAt: ts,
          updatedAt: ts,
        });
        await adapter.saveCustomer('tnt_1', {
          id: 'cust_vip_98765',
          tenantId: 'tnt_1',
          status: 'active',
          profile: {
            displayName: 'Jordan Chen',
          },
          identities: [
            {
              provider: 'google',
              subject: 'google|jordan',
              email: 'Jordan.SSO@Enterprise.io',
              emailVerified: true,
              linkedAt: ts,
            },
          ],
          attributes: {},
          paymentCustomers: {},
          savedAddresses: [],
          createdAt: ts,
          updatedAt: ts,
        });
        await adapter.saveCustomer('tnt_1', {
          id: 'cust_unmatched',
          tenantId: 'tnt_1',
          status: 'active',
          profile: {
            displayName: 'Taylor Swiftly',
            email: 'taylor@other.org',
            phone: '+1-212-555-0100',
          },
          identities: [],
          attributes: {},
          paymentCustomers: {},
          savedAddresses: [],
          createdAt: ts,
          updatedAt: ts,
        });
        await adapter.saveCustomer('tnt_2', {
          id: 'cust_other_rivera',
          tenantId: 'tnt_2',
          status: 'active',
          profile: { displayName: 'Alex Rivera Other Tenant' },
          identities: [],
          attributes: {},
          paymentCustomers: {},
          savedAddresses: [],
          createdAt: ts,
          updatedAt: ts,
        });

        expect(
          (await adapter.listCustomersPage('tnt_1', { query: 'rivera' })).customers.map(
            (c) => c.id,
          ),
        ).toEqual(['cust_alpha_01']);

        expect(
          (await adapter.listCustomersPage('tnt_1', { query: 'ALEX.PRIMARY' })).customers.map(
            (c) => c.id,
          ),
        ).toEqual(['cust_alpha_01']);

        expect(
          (await adapter.listCustomersPage('tnt_1', { query: '555-0142' })).customers.map(
            (c) => c.id,
          ),
        ).toEqual(['cust_alpha_01']);

        expect(
          (await adapter.listCustomersPage('tnt_1', { query: 'VIP_987' })).customers.map(
            (c) => c.id,
          ),
        ).toEqual(['cust_vip_98765']);

        expect(
          (
            await adapter.listCustomersPage('tnt_1', { query: 'jordan.sso@enterprise' })
          ).customers.map((c) => c.id),
        ).toEqual(['cust_vip_98765']);
      } finally {
        await cleanup?.();
      }
    });

    it('escapes %, _, and \\ wildcards literally in customer query search', async () => {
      const { adapter, cleanup } = await createAdapter();
      try {
        const ts = '2026-12-24T17:00:00.000Z';
        const seed = async (id: string, displayName: string, identityEmail?: string) => {
          await adapter.saveCustomer('tnt_1', {
            id,
            tenantId: 'tnt_1',
            status: 'active',
            profile: { displayName },
            identities: identityEmail
              ? [
                  {
                    provider: 'oidc',
                    subject: `sub_${id}`,
                    email: identityEmail,
                    linkedAt: ts,
                  },
                ]
              : [],
            attributes: {},
            paymentCustomers: {},
            savedAddresses: [],
            createdAt: ts,
            updatedAt: ts,
          });
        };

        await seed('cust_pct_literal', 'Coupon 100% Off');
        await seed('cust_pct_decoy', 'Coupon 1000 Off');
        await seed('cust_under_literal', 'Tag foo_bar user');
        await seed('cust_under_decoy', 'Tag fooxbar user');
        await seed('cust_slash_literal', 'Path a\\b corp');
        await seed('cust_slash_decoy', 'Path ab corp');
        await seed('cust_ident_pct', 'Identity User', 'promo+100%@example.com');

        expect(
          (await adapter.listCustomersPage('tnt_1', { query: '100%' })).customers
            .map((c) => c.id)
            .sort(),
        ).toEqual(['cust_ident_pct', 'cust_pct_literal']);

        expect(
          (await adapter.listCustomersPage('tnt_1', { query: 'foo_bar' })).customers.map(
            (c) => c.id,
          ),
        ).toEqual(['cust_under_literal']);

        expect(
          (await adapter.listCustomersPage('tnt_1', { query: 'a\\b' })).customers.map((c) => c.id),
        ).toEqual(['cust_slash_literal']);
      } finally {
        await cleanup?.();
      }
    });

    it('enforces atomic operatorClaim capacity across committed and pending claimingOperatorId sessions', async () => {
      const { adapter, cleanup } = await createAdapter();
      try {
        const ts = '2026-12-25T12:00:00.000Z';
        const makeSession = (
          id: string,
          overrides: Partial<CheckoutSession> = {},
        ): CheckoutSession => ({
          id,
          tenantId: 'tnt_1',
          workflowId: 'wf_1',
          workflowVersion: 1,
          productId: 'prod_a',
          currentState: 'Searching',
          status: 'active',
          context: {},
          history: [],
          processedIdempotencyKeys: [],
          createdAt: ts,
          updatedAt: ts,
          ...overrides,
        });

        await adapter.saveSession('tnt_1', makeSession('sess_cap_1'));
        await adapter.saveSession('tnt_1', makeSession('sess_cap_2'));
        // Completed session and other-tenant active session must NOT count against capacity
        await adapter.saveSession(
          'tnt_1',
          makeSession('sess_done', { status: 'completed', operatorId: 'drv_A' }),
        );
        await adapter.saveSession(
          'tnt_2',
          makeSession('sess_other_tenant', { tenantId: 'tnt_2', operatorId: 'drv_A' }),
        );

        // Concurrent claims using pendingTransition.claimingOperatorId (not yet committed to operatorId)
        const pendingClaim = (id: string): CheckoutSession =>
          makeSession(id, {
            revision: 1,
            pendingTransition: {
              id: `${id}:1`,
              kind: 'event',
              event: 'CLAIM',
              payload: {},
              actor: { id: 'drv_A', role: 'operator' },
              claimingOperatorId: 'drv_A',
              startedAt: ts,
              leaseExpiresAt: '2026-12-25T12:02:00.000Z',
              effects: [{ type: 'ASSIGN_OPERATOR' }],
              nextEffectIndex: 0,
              attempt: 1,
              effectsExecuted: [],
              outcome: {
                currentState: 'Assigned',
                status: 'active',
                operatorId: 'drv_A',
                context: { operatorId: 'drv_A' },
                history: [],
                processedIdempotencyKeys: [],
                updatedAt: ts,
              },
            },
          });

        const races = await Promise.allSettled([
          adapter.compareAndSaveSession('tnt_1', pendingClaim('sess_cap_1'), 0, {
            operatorClaim: { operatorId: 'drv_A', maxActiveSessions: 1 },
          }),
          adapter.compareAndSaveSession('tnt_1', pendingClaim('sess_cap_2'), 0, {
            operatorClaim: { operatorId: 'drv_A', maxActiveSessions: 1 },
          }),
        ]);
        const fulfilled = races.filter((r) => r.status === 'fulfilled');
        const rejected = races.filter((r) => r.status === 'rejected');
        expect(fulfilled).toHaveLength(1);
        expect(fulfilled[0]?.status === 'fulfilled' && fulfilled[0].value).toBe(true);
        expect(rejected).toHaveLength(1);
        expect(rejected[0]?.status === 'rejected' && rejected[0].reason).toMatchObject({
          code: 'OPERATOR_AT_CAPACITY',
        });

        // Self-exclusion: updating the winning session (id === session.id) still succeeds
        const winnerId =
          (await adapter.getSessionById('tnt_1', 'sess_cap_1'))?.revision === 1
            ? 'sess_cap_1'
            : 'sess_cap_2';
        const loserId = winnerId === 'sess_cap_1' ? 'sess_cap_2' : 'sess_cap_1';
        expect(
          await adapter.compareAndSaveSession(
            'tnt_1',
            makeSession(winnerId, { revision: 2, operatorId: 'drv_A' }),
            1,
            { operatorClaim: { operatorId: 'drv_A', maxActiveSessions: 1 } },
          ),
        ).toBe(true);
        // Loser remained untouched at revision 0
        expect((await adapter.getSessionById('tnt_1', loserId))?.revision ?? 0).toBe(0);

        // Stale expectedRevision returns false instead of throwing OPERATOR_AT_CAPACITY
        expect(
          await adapter.compareAndSaveSession(
            'tnt_1',
            makeSession(loserId, { revision: 2, operatorId: 'drv_A' }),
            99,
            { operatorClaim: { operatorId: 'drv_A', maxActiveSessions: 1 } },
          ),
        ).toBe(false);

        // Legacy committed context.operatorId (without top-level operatorId) also counts
        await adapter.saveSession(
          'tnt_1',
          makeSession('sess_ctx_op', { context: { operatorId: 'drv_ctx' } }),
        );
        await expect(
          adapter.compareAndSaveSession(
            'tnt_1',
            makeSession(loserId, { revision: 1, operatorId: 'drv_ctx' }),
            0,
            { operatorClaim: { operatorId: 'drv_ctx', maxActiveSessions: 1 } },
          ),
        ).rejects.toMatchObject({ code: 'OPERATOR_AT_CAPACITY' });

        // Concurrent new-session inserts (expectedRevision: null) with operatorClaim
        const newRaces = await Promise.allSettled([
          adapter.compareAndSaveSession(
            'tnt_1',
            makeSession('sess_new_1', { operatorId: 'drv_new' }),
            null,
            { operatorClaim: { operatorId: 'drv_new', maxActiveSessions: 1 } },
          ),
          adapter.compareAndSaveSession(
            'tnt_1',
            makeSession('sess_new_2', { operatorId: 'drv_new' }),
            null,
            { operatorClaim: { operatorId: 'drv_new', maxActiveSessions: 1 } },
          ),
        ]);
        expect(newRaces.filter((r) => r.status === 'fulfilled' && r.value)).toHaveLength(1);
        expect(newRaces.filter((r) => r.status === 'rejected')).toHaveLength(1);
        const newErr = newRaces.find((r) => r.status === 'rejected');
        expect(newErr?.status === 'rejected' && newErr.reason).toMatchObject({
          code: 'OPERATOR_AT_CAPACITY',
        });
      } finally {
        await cleanup?.();
      }
    });

    it('enforces includeStates and excludeStates on operatorClaim across committed and pending claimingOperatorId sessions', async () => {
      const { adapter, cleanup } = await createAdapter();
      try {
        const ts = '2026-12-25T12:00:00.000Z';
        const makeSession = (
          id: string,
          overrides: Partial<CheckoutSession> = {},
        ): CheckoutSession => ({
          id,
          tenantId: 'tnt_1',
          workflowId: 'wf_1',
          workflowVersion: 1,
          productId: 'prod_a',
          currentState: 'Searching',
          status: 'active',
          context: {},
          history: [],
          processedIdempotencyKeys: [],
          createdAt: ts,
          updatedAt: ts,
          ...overrides,
        });
        const pendingClaim = (
          id: string,
          operatorId: string,
          fromState: string,
          outcomeState: string,
        ): CheckoutSession =>
          makeSession(id, {
            currentState: fromState,
            revision: 1,
            pendingTransition: {
              id: `${id}:1`,
              kind: 'event',
              event: 'ACCEPT',
              payload: {},
              actor: { id: operatorId, role: 'operator' },
              claimingOperatorId: operatorId,
              startedAt: ts,
              leaseExpiresAt: '2026-12-25T12:02:00.000Z',
              effects: [{ type: 'ASSIGN_OPERATOR' }],
              nextEffectIndex: 0,
              attempt: 1,
              effectsExecuted: [],
              outcome: {
                currentState: outcomeState,
                status: 'active',
                operatorId,
                context: { operatorId },
                history: [],
                processedIdempotencyKeys: [],
                updatedAt: ts,
              },
            },
          });

        // Rejects mutually exclusive includeStates and excludeStates
        await expect(
          adapter.compareAndSaveSession('tnt_1', makeSession('sess_bad'), null, {
            operatorClaim: {
              operatorId: 'drv_bad',
              maxActiveSessions: 1,
              includeStates: ['EnRoute'],
              excludeStates: ['AwaitingTip'],
            },
          }),
        ).rejects.toMatchObject({ code: 'INVALID_CONFIG' });

        // Rejects mutually exclusive includeStates and excludeStates before revision check
        await expect(
          adapter.compareAndSaveSession('tnt_1', makeSession('sess_bad'), 99, {
            operatorClaim: {
              operatorId: 'drv_bad',
              maxActiveSessions: 1,
              includeStates: ['EnRoute'],
              excludeStates: ['AwaitingTip'],
            },
          }),
        ).rejects.toMatchObject({ code: 'INVALID_CONFIG' });

        // Committed session in excluded AwaitingTip allows another claim under maxActiveSessions: 1
        await adapter.saveSession(
          'tnt_1',
          makeSession('sess_tip', { currentState: 'AwaitingTip', operatorId: 'drv_ex' }),
        );
        await adapter.saveSession('tnt_1', makeSession('sess_next'));
        expect(
          await adapter.compareAndSaveSession(
            'tnt_1',
            pendingClaim('sess_next', 'drv_ex', 'Searching', 'EnRoute'),
            0,
            {
              operatorClaim: {
                operatorId: 'drv_ex',
                maxActiveSessions: 1,
                excludeStates: ['AwaitingTip'],
              },
            },
          ),
        ).toBe(true);

        // Now drv_ex has an in-flight claim targeting EnRoute (currentState is still Searching) -> blocks next EnRoute claim
        await adapter.saveSession('tnt_1', makeSession('sess_blocked'));
        await expect(
          adapter.compareAndSaveSession(
            'tnt_1',
            pendingClaim('sess_blocked', 'drv_ex', 'Searching', 'EnRoute'),
            0,
            {
              operatorClaim: {
                operatorId: 'drv_ex',
                maxActiveSessions: 1,
                excludeStates: ['AwaitingTip'],
              },
            },
          ),
        ).rejects.toMatchObject({ code: 'OPERATOR_AT_CAPACITY' });

        // Empty excludeStates excludes nothing, so AwaitingTip alone still counts
        await adapter.saveSession(
          'tnt_1',
          makeSession('sess_only_tip', { currentState: 'AwaitingTip', operatorId: 'drv_only_tip' }),
        );
        await expect(
          adapter.compareAndSaveSession(
            'tnt_1',
            pendingClaim('sess_blocked', 'drv_only_tip', 'Searching', 'EnRoute'),
            0,
            {
              operatorClaim: {
                operatorId: 'drv_only_tip',
                maxActiveSessions: 1,
                excludeStates: [],
              },
            },
          ),
        ).rejects.toMatchObject({ code: 'OPERATOR_AT_CAPACITY' });

        // Concurrent pending claims starting from Searching with includeStates: ['EnRoute', 'InProgress']
        await adapter.saveSession('tnt_1', makeSession('sess_inc_1'));
        await adapter.saveSession('tnt_1', makeSession('sess_inc_2'));
        const incRaces = await Promise.allSettled([
          adapter.compareAndSaveSession(
            'tnt_1',
            pendingClaim('sess_inc_1', 'drv_inc', 'Searching', 'EnRoute'),
            0,
            {
              operatorClaim: {
                operatorId: 'drv_inc',
                maxActiveSessions: 1,
                includeStates: ['EnRoute', 'InProgress'],
              },
            },
          ),
          adapter.compareAndSaveSession(
            'tnt_1',
            pendingClaim('sess_inc_2', 'drv_inc', 'Searching', 'EnRoute'),
            0,
            {
              operatorClaim: {
                operatorId: 'drv_inc',
                maxActiveSessions: 1,
                includeStates: ['EnRoute', 'InProgress'],
              },
            },
          ),
        ]);
        expect(incRaces.filter((r) => r.status === 'fulfilled' && r.value)).toHaveLength(1);
        const incRejected = incRaces.filter((r) => r.status === 'rejected');
        expect(incRejected).toHaveLength(1);
        expect(incRejected[0]?.status === 'rejected' && incRejected[0].reason).toMatchObject({
          code: 'OPERATOR_AT_CAPACITY',
        });

        // Claiming operator is evaluated against outcome.currentState (EnRoute), not session.currentState (Searching)
        await adapter.saveSession('tnt_1', makeSession('sess_inc_check_search'));
        expect(
          await adapter.compareAndSaveSession(
            'tnt_1',
            pendingClaim('sess_inc_check_search', 'drv_inc', 'Searching', 'Searching'),
            0,
            {
              operatorClaim: {
                operatorId: 'drv_inc',
                maxActiveSessions: 1,
                includeStates: ['Searching'],
              },
            },
          ),
        ).toBe(true);

        // Legacy context.operatorId also respects includeStates / excludeStates
        await adapter.saveSession(
          'tnt_1',
          makeSession('sess_ctx_tip', {
            currentState: 'AwaitingTip',
            context: { operatorId: 'drv_ctx_f' },
          }),
        );
        await adapter.saveSession('tnt_1', makeSession('sess_ctx_next'));
        expect(
          await adapter.compareAndSaveSession(
            'tnt_1',
            makeSession('sess_ctx_next', {
              revision: 1,
              currentState: 'EnRoute',
              operatorId: 'drv_ctx_f',
            }),
            0,
            {
              operatorClaim: {
                operatorId: 'drv_ctx_f',
                maxActiveSessions: 1,
                includeStates: ['EnRoute'],
              },
            },
          ),
        ).toBe(true);

        // Empty includeStates matches zero rows safely (no invalid SQL IN ())
        await adapter.saveSession('tnt_1', makeSession('sess_empty_inc'));
        expect(
          await adapter.compareAndSaveSession(
            'tnt_1',
            makeSession('sess_empty_inc', {
              revision: 1,
              currentState: 'EnRoute',
              operatorId: 'drv_ex',
            }),
            0,
            {
              operatorClaim: {
                operatorId: 'drv_ex',
                maxActiveSessions: 1,
                includeStates: [],
              },
            },
          ),
        ).toBe(true);
      } finally {
        await cleanup?.();
      }
    });

    it('supports states, date bounds, productId, stable sortBy createdAt paging, getQuotesByIds, and multi-currency summarizeSessions', async () => {
      const { adapter, cleanup } = await createAdapter();
      try {
        const makeSession = (
          id: string,
          overrides: Partial<CheckoutSession> = {},
        ): CheckoutSession => ({
          id,
          tenantId: 'tnt_1',
          workflowId: 'wf_1',
          workflowVersion: 1,
          productId: 'prod_a',
          currentState: 'Requested',
          status: 'active',
          context: {},
          history: [],
          processedIdempotencyKeys: [],
          createdAt: '2026-12-25T10:00:00.000Z',
          updatedAt: '2026-12-25T10:00:00.000Z',
          ...overrides,
        });

        await adapter.saveSession(
          'tnt_1',
          makeSession('s_usd_1', {
            productId: 'prod_ride',
            operatorId: 'op_1',
            currentState: 'Completed',
            status: 'completed',
            revision: 0,
            createdAt: '2026-12-25T10:01:00.000Z',
            updatedAt: '2026-12-25T10:01:00.000Z',
            context: {
              currency: 'USD',
              quotedTotalMinor: 2000,
              finalTotalMinor: 2500,
              capturedAmountMinor: 2000,
              refundedAmountMinor: 500,
              paymentShortfallMinor: 500,
              paymentStatus: 'captured',
            },
          }),
        );
        await adapter.saveSession(
          'tnt_1',
          makeSession('s_usd_2', {
            productId: 'prod_ride',
            operatorId: 'op_1',
            currentState: 'Cancelled',
            status: 'completed',
            createdAt: '2026-12-25T10:02:00.000Z',
            updatedAt: '2026-12-25T10:02:00.000Z',
            context: {
              currency: 'USD',
              quotedTotalMinor: 1500,
              capturedAmountMinor: 300,
              refundedAmountMinor: 300,
              paymentStatus: 'refunded',
            },
          }),
        );
        await adapter.saveSession(
          'tnt_1',
          makeSession('s_eur_1', {
            productId: 'prod_delivery',
            currentState: 'Completed',
            status: 'completed',
            createdAt: '2026-12-25T10:02:00.000Z',
            updatedAt: '2026-12-25T10:05:00.000Z',
            context: {
              currency: 'EUR',
              quotedTotalMinor: 1200,
              finalTotalMinor: 1400,
              capturedAmountMinor: 1400,
              refundedAmountMinor: 0,
              paymentStatus: 'captured',
            },
          }),
        );
        await adapter.saveSession(
          'tnt_1',
          makeSession('s_jpy_1', {
            productId: 'prod_ride',
            operatorId: 'op_2',
            currentState: 'Active',
            status: 'active',
            createdAt: '2026-12-25T10:03:00.000Z',
            updatedAt: '2026-12-25T10:06:00.000Z',
            quoteSummary: {
              id: 'qt_jpy',
              productSlug: 'ride-jp',
              inputs: { zone: 'shibuya' },
              subtotalMinor: 1800,
              totalMinor: 2100,
              currency: 'JPY',
            },
            context: {
              paymentStatus: 'authorized',
            },
          }),
        );
        // Cross-tenant distractor
        await adapter.saveSession(
          'tnt_2',
          makeSession('s_other_tenant', {
            tenantId: 'tnt_2',
            productId: 'prod_ride',
            currentState: 'Completed',
            status: 'completed',
            createdAt: '2026-12-25T10:02:00.000Z',
            updatedAt: '2026-12-25T10:02:00.000Z',
            context: { currency: 'USD', capturedAmountMinor: 99999, paymentStatus: 'captured' },
          }),
        );

        // states filter (including empty set)
        const closed = await adapter.listSessions('tnt_1', {
          states: ['Completed', 'Cancelled'],
          sortBy: 'createdAt',
        });
        expect(closed.map((s) => s.id)).toEqual(['s_usd_2', 's_eur_1', 's_usd_1']);
        expect(await adapter.listSessions('tnt_1', { states: [] })).toEqual([]);

        // productId + createdAfter/createdBefore + updatedAfter/updatedBefore (inclusive)
        const prodFiltered = await adapter.listSessions('tnt_1', {
          productId: 'prod_ride',
          createdAfter: '2026-12-25T10:02:00.000Z',
          createdBefore: '2026-12-25T10:03:00.000Z',
          sortBy: 'createdAt',
        });
        expect(prodFiltered.map((s) => s.id)).toEqual(['s_jpy_1', 's_usd_2']);

        const updatedFiltered = await adapter.listSessions('tnt_1', {
          updatedAfter: '2026-12-25T10:02:00.000Z',
          updatedBefore: '2026-12-25T10:05:00.000Z',
          sortBy: 'updatedAt',
        });
        expect(updatedFiltered.map((s) => s.id)).toEqual(['s_eur_1', 's_usd_2']);

        // Stable sortBy: 'createdAt' keyset paging unaffected by a later update/refund on page-2 row
        const page1 = await adapter.listSessionsPage('tnt_1', {
          sortBy: 'createdAt',
          limit: 2,
        });
        expect(page1.sessions.map((s) => s.id)).toEqual(['s_jpy_1', 's_usd_2']);
        expect(page1.nextCursor).not.toBeNull();

        // Update s_usd_1 (on page 2) with a much later updatedAt via compareAndSaveSession
        const updatedOk = await adapter.compareAndSaveSession(
          'tnt_1',
          {
            ...makeSession('s_usd_1', {
              productId: 'prod_ride',
              operatorId: 'op_1',
              currentState: 'Completed',
              status: 'completed',
              revision: 1,
              createdAt: '2026-12-25T10:01:00.000Z',
              updatedAt: '2026-12-25T12:00:00.000Z',
              context: {
                currency: 'USD',
                quotedTotalMinor: 2000,
                finalTotalMinor: 2500,
                capturedAmountMinor: 2000,
                refundedAmountMinor: 1000,
                paymentShortfallMinor: 500,
                paymentStatus: 'captured',
              },
            }),
          },
          0,
        );
        expect(updatedOk).toBe(true);

        const page2 = await adapter.listSessionsPage('tnt_1', {
          sortBy: 'createdAt',
          limit: 2,
          cursor: page1.nextCursor ?? undefined,
        });
        expect(page2.sessions.map((s) => s.id)).toEqual(['s_eur_1', 's_usd_1']);
        expect(page2.nextCursor).toBeNull();

        // Batch quote lookup (dedupes IDs, omits missing & cross-tenant)
        const makeQuote = (id: string, tenantId: string): StoredQuote => ({
          id,
          tenantId,
          productId: 'prod_a',
          productSlug: 'ride-standard',
          ruleSetId: 'rs_1',
          ruleSetVersion: 1,
          cartContext: { quantity: 1, inputs: { id } },
          environmentContext: { timestamp: '2026-12-25T10:00:00.000Z' },
          result: {
            eligible: true,
            currency: 'USD',
            rejections: [],
            lineItems: [],
            subtotalMinor: 1000,
            totalMinor: 1000,
            phaseTotals: { base_rate: 1000, modifiers: 0, fees_and_taxes: 0 },
            trace: [],
            ruleSetId: 'rs_1',
            ruleSetVersion: 1,
            productId: 'prod_a',
            evaluatedAt: '2026-12-25T10:00:00.000Z',
          },
          createdAt: '2026-12-25T10:00:00.000Z',
          expiresAt: '2026-12-25T11:00:00.000Z',
        });
        await adapter.saveQuote('tnt_1', makeQuote('qt_1', 'tnt_1'));
        await adapter.saveQuote('tnt_1', makeQuote('qt_2', 'tnt_1'));
        await adapter.saveQuote('tnt_2', makeQuote('qt_3', 'tnt_2'));

        expect(adapter.getQuotesByIds).toBeDefined();
        expect(await adapter.getQuotesByIds?.('tnt_1', [])).toEqual([]);
        const batchQuotes =
          (await adapter.getQuotesByIds?.('tnt_1', [
            'qt_1',
            'qt_1',
            'qt_2',
            'qt_3',
            'qt_missing',
          ])) ?? [];
        expect(batchQuotes.map((q) => q.id).sort()).toEqual(['qt_1', 'qt_2']);

        // Multi-currency summarizeSessions with groupBy
        const summary = await adapter.summarizeSessions('tnt_1', {
          groupBy: 'operatorId',
        });
        expect(summary.count).toBe(4);
        expect(summary.byStatus).toEqual({ completed: 3, active: 1 });
        expect(summary.byState).toEqual({ Completed: 2, Cancelled: 1, Active: 1 });
        expect(summary.byPaymentStatus).toEqual({ captured: 2, refunded: 1, authorized: 1 });
        expect(summary.byCurrency).toEqual({
          USD: {
            sessionCount: 2,
            quotedTotalMinor: 3500,
            finalTotalMinor: 2500,
            capturedMinor: 2300,
            refundedMinor: 1300,
            shortfallMinor: 500,
            tipMinor: 0,
            netCapturedMinor: 1000,
          },
          EUR: {
            sessionCount: 1,
            quotedTotalMinor: 1200,
            finalTotalMinor: 1400,
            capturedMinor: 1400,
            refundedMinor: 0,
            shortfallMinor: 0,
            tipMinor: 0,
            netCapturedMinor: 1400,
          },
          JPY: {
            sessionCount: 1,
            quotedTotalMinor: 2100,
            finalTotalMinor: 0,
            capturedMinor: 0,
            refundedMinor: 0,
            shortfallMinor: 0,
            tipMinor: 0,
            netCapturedMinor: 0,
          },
        });
        expect(summary.groupBy).toBe('operatorId');
        expect(summary.groups?.op_1?.count).toBe(2);
        expect(summary.groups?.op_1?.byCurrency.USD?.netCapturedMinor).toBe(1000);
        expect(summary.groups?.op_2?.byCurrency.JPY?.quotedTotalMinor).toBe(2100);
        expect(summary.groups?.unassigned?.byCurrency.EUR?.capturedMinor).toBe(1400);

        const byProduct = await adapter.summarizeSessions('tnt_1', {
          states: ['Completed'],
          groupBy: 'productId',
        });
        expect(byProduct.count).toBe(2);
        expect(Object.keys(byProduct.groups ?? {}).sort()).toEqual(['prod_delivery', 'prod_ride']);

        // Ungrouped summarizeSessions (matching rows + empty filter result)
        const ungrouped = await adapter.summarizeSessions('tnt_1');
        expect(ungrouped.count).toBe(4);
        expect(ungrouped.byStatus).toEqual({ completed: 3, active: 1 });
        expect(ungrouped.byState).toEqual({ Completed: 2, Cancelled: 1, Active: 1 });
        expect(ungrouped.byPaymentStatus).toEqual({ captured: 2, refunded: 1, authorized: 1 });
        expect(ungrouped.byCurrency).toEqual(summary.byCurrency);
        expect(ungrouped.groupBy).toBeUndefined();
        expect(ungrouped.groups).toBeUndefined();

        const emptyUngrouped = await adapter.summarizeSessions('tnt_1', {
          states: ['NonExistentState'],
        });
        expect(emptyUngrouped).toEqual({
          count: 0,
          byStatus: {},
          byState: {},
          byPaymentStatus: {},
          byCurrency: {},
        });
      } finally {
        await cleanup?.();
      }
    });

    it('filters by metadata/excludeMetadata and groups summaries by day, status, and state with UTC rollover', async () => {
      const { adapter, cleanup } = await createAdapter();
      try {
        const makeSession = (
          id: string,
          overrides: Partial<CheckoutSession> = {},
        ): CheckoutSession => ({
          id,
          tenantId: 'tnt_1',
          workflowId: 'wf_1',
          workflowVersion: 1,
          productId: 'prod_ride',
          currentState: 'Completed',
          status: 'completed',
          context: {},
          history: [],
          processedIdempotencyKeys: [],
          createdAt: '2026-12-25T10:00:00.000Z',
          updatedAt: '2026-12-25T10:00:00.000Z',
          ...overrides,
        });

        // No metadata (real ride)
        await adapter.saveSession(
          'tnt_1',
          makeSession('m_real_none', {
            createdAt: '2026-12-25T18:00:00.000Z',
            updatedAt: '2026-12-25T18:00:00.000Z',
            context: {
              currency: 'USD',
              quotedTotalMinor: 1000,
              capturedAmountMinor: 1000,
              tipMinor: 100,
              paymentStatus: 'captured',
            },
          }),
        );
        // Metadata without `synthetic` key (real ride)
        await adapter.saveSession(
          'tnt_1',
          makeSession('m_real_other_key', {
            createdAt: '2026-12-25T23:30:00-05:00', // UTC 2026-12-26T04:30:00Z
            updatedAt: '2026-12-26T04:30:00.000Z',
            metadata: { channel: 'web', batch: 3 },
            context: {
              currency: 'USD',
              quotedTotalMinor: 2000,
              capturedAmountMinor: 2000,
              tipMinor: 250,
              paymentStatus: 'captured',
            },
          }),
        );
        // Metadata with synthetic: false (real ride)
        await adapter.saveSession(
          'tnt_1',
          makeSession('m_real_false', {
            currentState: 'Cancelled',
            createdAt: '2026-12-26T12:00:00.000Z',
            updatedAt: '2026-12-26T12:00:00.000Z',
            metadata: { synthetic: false, tag: 'prod' },
            context: {
              currency: 'EUR',
              quotedTotalMinor: 1500,
              capturedAmountMinor: 500,
              refundedAmountMinor: 500,
              paymentStatus: 'refunded',
            },
          }),
        );
        // Metadata with synthetic: true (seeded ride)
        await adapter.saveSession(
          'tnt_1',
          makeSession('m_synth_true', {
            status: 'active',
            currentState: 'InProgress',
            createdAt: '2026-12-26T15:00:00.000Z',
            updatedAt: '2026-12-26T15:00:00.000Z',
            metadata: { synthetic: true, batch: 3, tag: 'seed' },
            context: {
              currency: 'USD',
              quotedTotalMinor: 9999,
              capturedAmountMinor: 9999,
              tipMinor: 999,
              paymentStatus: 'captured',
            },
          }),
        );

        // Include filter matches boolean, number, and string values identically via string coercion
        const synthOnly = await adapter.listSessions('tnt_1', { metadata: { synthetic: true } });
        expect(synthOnly.map((s) => s.id)).toEqual(['m_synth_true']);

        const batch3 = await adapter.listSessions('tnt_1', { metadata: { batch: '3' } });
        expect(batch3.map((s) => s.id).sort()).toEqual(['m_real_other_key', 'm_synth_true']);

        const seedTag = await adapter.listSessions('tnt_1', {
          metadata: { tag: 'seed', batch: 3 },
        });
        expect(seedTag.map((s) => s.id)).toEqual(['m_synth_true']);

        // Exclude filter preserves missing metadata, missing key, and different value
        const realOnly = await adapter.listSessions('tnt_1', {
          excludeMetadata: { synthetic: true },
        });
        expect(realOnly.map((s) => s.id).sort()).toEqual([
          'm_real_false',
          'm_real_none',
          'm_real_other_key',
        ]);

        // Combined include + exclude
        const batch3Real = await adapter.listSessions('tnt_1', {
          metadata: { batch: 3 },
          excludeMetadata: { synthetic: true },
        });
        expect(batch3Real.map((s) => s.id)).toEqual(['m_real_other_key']);

        // Summary with excludeMetadata excludes synthetic ride and matches UTC day rollover
        const byDay = await adapter.summarizeSessions('tnt_1', {
          excludeMetadata: { synthetic: true },
          groupBy: 'day',
        });
        expect(byDay.count).toBe(3);
        expect(byDay.groupBy).toBe('day');
        expect(Object.keys(byDay.groups ?? {}).sort()).toEqual(['2026-12-25', '2026-12-26']);
        expect(byDay.groups?.['2026-12-25']?.count).toBe(1);
        expect(byDay.groups?.['2026-12-25']?.byCurrency.USD).toMatchObject({
          sessionCount: 1,
          capturedMinor: 1000,
          tipMinor: 100,
          netCapturedMinor: 1000,
        });
        expect(byDay.groups?.['2026-12-26']?.count).toBe(2);
        expect(byDay.groups?.['2026-12-26']?.byCurrency.USD).toMatchObject({
          sessionCount: 1,
          capturedMinor: 2000,
          tipMinor: 250,
          netCapturedMinor: 2000,
        });
        expect(byDay.groups?.['2026-12-26']?.byCurrency.EUR).toMatchObject({
          sessionCount: 1,
          capturedMinor: 500,
          refundedMinor: 500,
          netCapturedMinor: 0,
        });

        // Summary with groupBy: 'status' and groupBy: 'state'
        const byStatus = await adapter.summarizeSessions('tnt_1', { groupBy: 'status' });
        expect(byStatus.groupBy).toBe('status');
        expect(byStatus.groups?.completed?.count).toBe(3);
        expect(byStatus.groups?.active?.count).toBe(1);
        expect(byStatus.groups?.active?.byCurrency.USD?.tipMinor).toBe(999);

        const byState = await adapter.summarizeSessions('tnt_1', { groupBy: 'state' });
        expect(byState.groupBy).toBe('state');
        expect(byState.groups?.Completed?.count).toBe(2);
        expect(byState.groups?.Completed?.byCurrency.USD?.tipMinor).toBe(350);
        expect(byState.groups?.Cancelled?.count).toBe(1);
        expect(byState.groups?.InProgress?.count).toBe(1);

        // Invalid metadata filter keys and > 20 entries throw INVALID_QUERY
        const protoFilter = JSON.parse('{"__proto__": "true"}') as Record<string, string>;
        await expect(
          adapter.listSessions('tnt_1', { metadata: protoFilter }),
        ).rejects.toMatchObject({ code: 'INVALID_QUERY' });
        await expect(
          adapter.summarizeSessions('tnt_1', { excludeMetadata: { constructor: 'x' } }),
        ).rejects.toMatchObject({ code: 'INVALID_QUERY' });
        await expect(
          adapter.listSessions('tnt_1', { metadata: { "bad'key": '1' } }),
        ).rejects.toMatchObject({ code: 'INVALID_QUERY' });

        const tooManyInclude: Record<string, string> = {};
        for (let i = 0; i < 11; i += 1) {
          tooManyInclude[`k${i}`] = 'v';
        }
        const tooManyExclude: Record<string, string> = {};
        for (let i = 0; i < 10; i += 1) {
          tooManyExclude[`x${i}`] = 'v';
        }
        await expect(
          adapter.listSessions('tnt_1', {
            metadata: tooManyInclude,
            excludeMetadata: tooManyExclude,
          }),
        ).rejects.toMatchObject({ code: 'INVALID_QUERY' });
      } finally {
        await cleanup?.();
      }
    });

    it('aggregates non-negative finite context.tipMinor in summarizeSessions and ignores negative or non-numeric values', async () => {
      const { adapter, cleanup } = await createAdapter();
      try {
        const makeTipSession = (id: string, tipMinor: unknown): CheckoutSession => ({
          id,
          tenantId: 'tnt_tip',
          workflowId: 'wf_1',
          workflowVersion: 1,
          productId: 'prod_ride',
          operatorId: 'op_tip',
          currentState: 'Completed',
          status: 'completed',
          context: {
            currency: 'USD',
            quotedTotalMinor: 1000,
            finalTotalMinor: 1000,
            capturedAmountMinor: 1000,
            refundedAmountMinor: 0,
            paymentStatus: 'captured',
            ...(tipMinor !== undefined ? { tipMinor } : {}),
          },
          history: [],
          processedIdempotencyKeys: [],
          createdAt: '2026-12-25T10:00:00.000Z',
          updatedAt: '2026-12-25T10:00:00.000Z',
        });

        await adapter.saveSession('tnt_tip', makeTipSession('tip_pos_1', 250));
        await adapter.saveSession('tnt_tip', makeTipSession('tip_pos_2', 150));
        await adapter.saveSession('tnt_tip', makeTipSession('tip_zero', 0));
        await adapter.saveSession('tnt_tip', makeTipSession('tip_missing', undefined));
        await adapter.saveSession('tnt_tip', makeTipSession('tip_neg', -300));
        await adapter.saveSession('tnt_tip', makeTipSession('tip_str', '500'));
        await adapter.saveSession('tnt_tip', makeTipSession('tip_null', null));

        const summary = await adapter.summarizeSessions('tnt_tip', { groupBy: 'operatorId' });
        expect(summary.count).toBe(7);
        expect(summary.byCurrency.USD).toEqual({
          sessionCount: 7,
          quotedTotalMinor: 7000,
          finalTotalMinor: 7000,
          capturedMinor: 7000,
          refundedMinor: 0,
          shortfallMinor: 0,
          tipMinor: 400,
          netCapturedMinor: 7000,
        });
        expect(summary.groups?.op_tip?.byCurrency.USD?.tipMinor).toBe(400);
      } finally {
        await cleanup?.();
      }
    });

    it('groups summarizeSessions groupBy=day using IANA timeZone and rejects invalid timeZone', async () => {
      const { adapter, cleanup } = await createAdapter();
      try {
        await adapter.saveSession('tnt_tz', {
          id: 'tz_pst_prev_day',
          tenantId: 'tnt_tz',
          workflowId: 'wf_1',
          workflowVersion: 1,
          productId: 'prod_ride',
          operatorId: 'op_tz',
          currentState: 'Completed',
          status: 'completed',
          context: {
            currency: 'USD',
            quotedTotalMinor: 1800,
            capturedAmountMinor: 1800,
            tipMinor: 200,
            paymentStatus: 'captured',
          },
          history: [],
          processedIdempotencyKeys: [],
          createdAt: '2026-12-26T02:00:00.000Z', // 2026-12-25T18:00:00-08:00 (PST)
          updatedAt: '2026-12-26T02:00:00.000Z',
        });

        const utcDefault = await adapter.summarizeSessions('tnt_tz', { groupBy: 'day' });
        expect(utcDefault.groupBy).toBe('day');
        expect(Object.keys(utcDefault.groups ?? {})).toEqual(['2026-12-26']);
        expect(utcDefault.groups?.['2026-12-26']?.count).toBe(1);
        expect(utcDefault.groups?.['2026-12-26']?.byCurrency.USD?.tipMinor).toBe(200);

        const utcExplicit = await adapter.summarizeSessions('tnt_tz', {
          groupBy: 'day',
          timeZone: 'UTC',
        });
        expect(Object.keys(utcExplicit.groups ?? {})).toEqual(['2026-12-26']);

        const pst = await adapter.summarizeSessions('tnt_tz', {
          groupBy: 'day',
          timeZone: 'America/Los_Angeles',
        });
        expect(pst.groupBy).toBe('day');
        expect(Object.keys(pst.groups ?? {})).toEqual(['2026-12-25']);
        expect(pst.groups?.['2026-12-25']?.count).toBe(1);
        expect(pst.groups?.['2026-12-25']?.byCurrency.USD?.tipMinor).toBe(200);

        await expect(
          adapter.summarizeSessions('tnt_tz', {
            groupBy: 'day',
            timeZone: 'Mars/Olympus',
          }),
        ).rejects.toMatchObject({ code: 'INVALID_QUERY' });

        await expect(
          adapter.summarizeSessions('tnt_tz', {
            timeZone: 'America/Los Angeles',
          }),
        ).rejects.toMatchObject({ code: 'INVALID_QUERY' });

        await expect(
          adapter.summarizeSessions('tnt_tz', {
            groupBy: 'day',
            timeZone: 'UTC\n',
          }),
        ).rejects.toMatchObject({ code: 'INVALID_QUERY' });

        await expect(
          adapter.summarizeSessions('tnt_tz', {
            groupBy: 'day',
            timeZone: 'A'.repeat(101),
          }),
        ).rejects.toMatchObject({ code: 'INVALID_QUERY' });

        for (const offset of ['+05:00', '-08:00', '+0500', '+05']) {
          await expect(
            adapter.summarizeSessions('tnt_tz', {
              groupBy: 'day',
              timeZone: offset,
            }),
          ).rejects.toMatchObject({ code: 'INVALID_QUERY' });
        }
      } finally {
        await cleanup?.();
      }
    });

    it('isolates saveSessionTelemetry from session revision and merges newer telemetry on read', async () => {
      const { adapter, cleanup } = await createAdapter();
      try {
        expect(adapter.saveSessionTelemetry).toBeDefined();

        const missingTel = {
          timestamp: '2026-12-25T10:00:00.000Z',
          data: { coordinates: { lat: 0, lng: 0 }, actorId: 'drv_1', actorRole: 'operator' },
        };
        await adapter.saveSessionTelemetry?.('tnt_1', 'sess_missing', missingTel);
        expect(await adapter.getSessionById('tnt_1', 'sess_missing')).toBeNull();

        const baseSession: CheckoutSession = {
          id: 'sess_tel',
          tenantId: 'tnt_1',
          workflowId: 'wf_1',
          workflowVersion: 1,
          productId: 'prod_a',
          operatorId: 'drv_1',
          currentState: 'Active',
          status: 'active',
          stateTimeoutAt: '2026-12-25T12:00:00.000Z',
          revision: 3,
          context: { operatorId: 'drv_1' },
          history: [],
          processedIdempotencyKeys: [],
          createdAt: '2026-12-25T10:00:00.000Z',
          updatedAt: '2026-12-25T10:00:00.000Z',
        };
        await adapter.saveSession('tnt_1', baseSession);

        // Cross-tenant telemetry write must not affect tnt_1's session
        await adapter.saveSessionTelemetry?.('tnt_2', 'sess_tel', {
          timestamp: '2026-12-25T11:00:00.000Z',
          data: { coordinates: { lat: 99, lng: 99 }, actorId: 'evil', actorRole: 'operator' },
        });

        const tel1 = {
          timestamp: '2026-12-25T10:00:10.000Z',
          data: {
            coordinates: { lat: 37.775, lng: -122.419 },
            actorId: 'drv_1',
            actorRole: 'operator',
            speedKmh: 30,
          },
        };
        await adapter.saveSessionTelemetry?.('tnt_1', 'sess_tel', tel1);
        tel1.data.speedKmh = 999; // Caller mutation after save must not leak

        const expectedTel1 = {
          timestamp: '2026-12-25T10:00:10.000Z',
          data: {
            coordinates: { lat: 37.775, lng: -122.419 },
            actorId: 'drv_1',
            actorRole: 'operator',
            speedKmh: 30,
          },
        };

        const loaded = await adapter.getSessionById('tnt_1', 'sess_tel');
        expect(loaded?.revision).toBe(3);
        expect(loaded?.latestTelemetry).toEqual(expectedTel1);
        if (loaded?.latestTelemetry) {
          loaded.latestTelemetry.data.speedKmh = 777; // Caller mutation on read must not leak
        }
        expect((await adapter.getSessionById('tnt_1', 'sess_tel'))?.latestTelemetry).toEqual(
          expectedTel1,
        );

        const listed = await adapter.listSessions('tnt_1');
        expect(listed[0]?.latestTelemetry).toEqual(expectedTel1);
        const paged = await adapter.listSessionsPage('tnt_1');
        expect(paged.sessions[0]?.latestTelemetry).toEqual(expectedTel1);
        const due = await adapter.listSessions('tnt_1', {
          dueTimeoutBefore: '2026-12-25T12:30:00.000Z',
        });
        expect(due[0]?.latestTelemetry).toEqual(expectedTel1);

        // CAS at original revision 3 succeeds (telemetry never bumped revision), and older legacy telemetry loses to isolated
        const olderLegacy = {
          timestamp: '2026-12-25T10:00:05.000Z',
          data: { coordinates: { lat: 1, lng: 1 }, speedKmh: 5 },
        };
        expect(
          await adapter.compareAndSaveSession(
            'tnt_1',
            { ...baseSession, revision: 4, latestTelemetry: olderLegacy },
            3,
          ),
        ).toBe(true);
        expect((await adapter.getSessionById('tnt_1', 'sess_tel'))?.latestTelemetry).toEqual(
          expectedTel1,
        );

        // Newer legacy telemetry wins over older isolated telemetry
        const newerLegacy = {
          timestamp: '2026-12-25T10:00:20.000Z',
          data: { coordinates: { lat: 37.78, lng: -122.41 }, speedKmh: 45 },
        };
        expect(
          await adapter.compareAndSaveSession(
            'tnt_1',
            { ...baseSession, revision: 5, latestTelemetry: newerLegacy },
            4,
          ),
        ).toBe(true);
        expect((await adapter.getSessionById('tnt_1', 'sess_tel'))?.latestTelemetry).toEqual(
          newerLegacy,
        );

        // Tied timestamp favors isolated telemetry over legacy
        const tiedIsolated = {
          timestamp: '2026-12-25T10:00:20.000Z',
          data: { coordinates: { lat: 37.781, lng: -122.409 }, speedKmh: 50 },
        };
        await adapter.saveSessionTelemetry?.('tnt_1', 'sess_tel', tiedIsolated);
        expect((await adapter.getSessionById('tnt_1', 'sess_tel'))?.latestTelemetry).toEqual(
          tiedIsolated,
        );

        // Newer isolated telemetry overwrites and wins cleanly
        const tel2 = {
          timestamp: '2026-12-25T10:00:30.000Z',
          data: { coordinates: { lat: 37.79, lng: -122.4 }, speedKmh: 60 },
        };
        await adapter.saveSessionTelemetry?.('tnt_1', 'sess_tel', tel2);
        const finalLoaded = await adapter.getSessionById('tnt_1', 'sess_tel');
        expect(finalLoaded?.revision).toBe(5);
        expect(finalLoaded?.latestTelemetry).toEqual(tel2);

        // Out-of-order telemetry writes must not regress newer snapshots; equal timestamp overwrites
        const tel1005 = {
          timestamp: '2026-12-25T10:05:00.000Z',
          data: { coordinates: { lat: 37.8, lng: -122.41 }, speedKmh: 65 },
        };
        const tel1002 = {
          timestamp: '2026-12-25T10:02:00.000Z',
          data: { coordinates: { lat: 37.795, lng: -122.405 }, speedKmh: 55 },
        };
        const tel1005Updated = {
          timestamp: '2026-12-25T10:05:00.000Z',
          data: { coordinates: { lat: 37.801, lng: -122.411 }, speedKmh: 70 },
        };
        await adapter.saveSessionTelemetry?.('tnt_1', 'sess_tel', tel1005);
        await adapter.saveSessionTelemetry?.('tnt_1', 'sess_tel', tel1002);
        expect((await adapter.getSessionById('tnt_1', 'sess_tel'))?.latestTelemetry).toEqual(
          tel1005,
        );
        await adapter.saveSessionTelemetry?.('tnt_1', 'sess_tel', tel1005Updated);
        expect((await adapter.getSessionById('tnt_1', 'sess_tel'))?.latestTelemetry).toEqual(
          tel1005Updated,
        );
      } finally {
        await cleanup?.();
      }
    });

    it('clears isolated telemetry via clearSessionTelemetry and rejects stale operator telemetry writes', async () => {
      const { adapter, cleanup } = await createAdapter();
      try {
        expect(adapter.clearSessionTelemetry).toBeDefined();

        // Clearing a missing session is a safe no-op
        await adapter.clearSessionTelemetry?.('tnt_1', 'sess_missing');

        const assignedSession: CheckoutSession = {
          id: 'sess_clear',
          tenantId: 'tnt_1',
          workflowId: 'wf_1',
          workflowVersion: 1,
          productId: 'prod_a',
          operatorId: 'drv_1',
          currentState: 'Active',
          status: 'active',
          revision: 4,
          context: { operatorId: 'drv_1' },
          history: [],
          processedIdempotencyKeys: [],
          createdAt: '2026-12-25T10:00:00.000Z',
          updatedAt: '2026-12-25T10:00:00.000Z',
        };
        await adapter.saveSession('tnt_1', assignedSession);

        const drv1Tel = {
          timestamp: '2026-12-25T10:01:00.000Z',
          data: {
            coordinates: { lat: 37.775, lng: -122.419 },
            actorId: 'drv_1',
            actorRole: 'operator',
            speedKmh: 35,
          },
        };
        await adapter.saveSessionTelemetry?.('tnt_1', 'sess_clear', drv1Tel);
        expect((await adapter.getSessionById('tnt_1', 'sess_clear'))?.latestTelemetry).toEqual(
          drv1Tel,
        );

        // Stale or different operator write must be ignored without overwriting drv_1
        await adapter.saveSessionTelemetry?.('tnt_1', 'sess_clear', {
          timestamp: '2026-12-25T10:02:00.000Z',
          data: {
            coordinates: { lat: 37.8, lng: -122.5 },
            actorId: 'drv_2',
            actorRole: 'operator',
            speedKmh: 99,
          },
        });
        // Operator telemetry missing actorId must also be ignored
        await adapter.saveSessionTelemetry?.('tnt_1', 'sess_clear', {
          timestamp: '2026-12-25T10:03:00.000Z',
          data: {
            coordinates: { lat: 37.81, lng: -122.51 },
            actorRole: 'operator',
          },
        });
        expect((await adapter.getSessionById('tnt_1', 'sess_clear'))?.latestTelemetry).toEqual(
          drv1Tel,
        );

        // Cross-tenant clearSessionTelemetry must not affect tnt_1
        await adapter.clearSessionTelemetry?.('tnt_2', 'sess_clear');
        expect((await adapter.getSessionById('tnt_1', 'sess_clear'))?.latestTelemetry).toEqual(
          drv1Tel,
        );

        // Tenant-scoped clear removes isolated telemetry without bumping revision
        await adapter.clearSessionTelemetry?.('tnt_1', 'sess_clear');
        const afterClear = await adapter.getSessionById('tnt_1', 'sess_clear');
        expect(afterClear?.revision).toBe(4);
        expect(afterClear?.latestTelemetry).toBeUndefined();
        expect((await adapter.listSessions('tnt_1'))[0]?.latestTelemetry).toBeUndefined();
        expect(
          (await adapter.listSessionsPage('tnt_1')).sessions[0]?.latestTelemetry,
        ).toBeUndefined();

        // Context-only operatorId fallback still accepts the matching operator
        const ctxAssignedSession: CheckoutSession = {
          ...assignedSession,
          id: 'sess_ctx_op',
          operatorId: undefined,
          context: { operatorId: 'drv_ctx' },
        };
        await adapter.saveSession('tnt_1', ctxAssignedSession);
        const drvCtxTel = {
          timestamp: '2026-12-25T10:04:00.000Z',
          data: {
            coordinates: { lat: 37.77, lng: -122.41 },
            actorId: 'drv_ctx',
            actorRole: 'operator',
          },
        };
        await adapter.saveSessionTelemetry?.('tnt_1', 'sess_ctx_op', drvCtxTel);
        expect((await adapter.getSessionById('tnt_1', 'sess_ctx_op'))?.latestTelemetry).toEqual(
          drvCtxTel,
        );

        // Unassigned session rejects operator telemetry but allows admin telemetry
        const unassignedSession: CheckoutSession = {
          ...assignedSession,
          id: 'sess_unassigned',
          operatorId: undefined,
          context: {},
        };
        await adapter.saveSession('tnt_1', unassignedSession);
        await adapter.saveSessionTelemetry?.('tnt_1', 'sess_unassigned', drv1Tel);
        expect(
          (await adapter.getSessionById('tnt_1', 'sess_unassigned'))?.latestTelemetry,
        ).toBeUndefined();

        const adminTel = {
          timestamp: '2026-12-25T10:05:00.000Z',
          data: {
            coordinates: { lat: 37.76, lng: -122.43 },
            actorId: 'adm_1',
            actorRole: 'admin',
          },
        };
        await adapter.saveSessionTelemetry?.('tnt_1', 'sess_unassigned', adminTel);
        expect((await adapter.getSessionById('tnt_1', 'sess_unassigned'))?.latestTelemetry).toEqual(
          adminTel,
        );

        // requireAssignedOperator: false permits unassigned operator telemetry while still blocking rival operators on assigned sessions
        const unassignedOpTel = {
          timestamp: '2026-12-25T10:06:00.000Z',
          data: {
            coordinates: { lat: 37.765, lng: -122.425 },
            actorId: 'drv_1',
            actorRole: 'operator',
          },
        };
        await adapter.saveSessionTelemetry?.('tnt_1', 'sess_unassigned', unassignedOpTel, {
          requireAssignedOperator: false,
        });
        expect((await adapter.getSessionById('tnt_1', 'sess_unassigned'))?.latestTelemetry).toEqual(
          unassignedOpTel,
        );

        await adapter.saveSessionTelemetry?.(
          'tnt_1',
          'sess_ctx_op',
          {
            timestamp: '2026-12-25T10:07:00.000Z',
            data: {
              coordinates: { lat: 37.9, lng: -122.9 },
              actorId: 'drv_rival',
              actorRole: 'operator',
            },
          },
          { requireAssignedOperator: false },
        );
        expect((await adapter.getSessionById('tnt_1', 'sess_ctx_op'))?.latestTelemetry).toEqual(
          drvCtxTel,
        );
      } finally {
        await cleanup?.();
      }
    });
  });
}

runStorageContractSuite('MemoryStorageAdapter', async () => ({
  adapter: new MemoryStorageAdapter(),
}));

runStorageContractSuite('PostgresStorageAdapter (PGlite)', async () => {
  const client = new PGlite();
  const db = drizzle(client, { schema: kinetikSchema });
  await bootstrapKinetikSchema(db);
  return {
    adapter: new PostgresStorageAdapter({ db }),
    cleanup: () => client.close(),
  };
});

describe('bootstrapKinetikSchema', () => {
  it('keeps workflows and rulesets that were saved before versions existed', async () => {
    const client = new PGlite();
    const db = drizzle(client, { schema: kinetikSchema });
    try {
      await bootstrapKinetikSchema(db);
      const old = { ...sampleWorkflow, version: 3 };
      await db
        .insert(kinetikSchema.kinetikWorkflows)
        .values({ tenantId: 'tnt_1', id: old.id, definition: old });
      const oldRules = { ...sampleRuleSet, version: 5 };
      await db
        .insert(kinetikSchema.kinetikRuleSets)
        .values({ tenantId: 'tnt_1', id: oldRules.id, definition: oldRules });
      await bootstrapKinetikSchema(db);
      await bootstrapKinetikSchema(db);

      const adapter = new PostgresStorageAdapter({ db });
      expect(
        (await adapter.saveWorkflow('tnt_1', { ...old, name: 'New' }, { expectedVersion: 3 }))
          .version,
      ).toBe(4);
      expect(await adapter.getWorkflowVersion('tnt_1', old.id, 3)).toEqual({
        ...old,
        createdAt: expect.any(String),
      });
      expect(
        (await adapter.saveRuleSet('tnt_1', { ...oldRules, name: 'New' }, { expectedVersion: 5 }))
          .version,
      ).toBe(6);
      expect(await adapter.getRuleSetVersion('tnt_1', oldRules.id, 5)).toEqual({
        ...oldRules,
        createdAt: expect.any(String),
      });

      // Legacy product JSONB missing `version` is treated as version 1
      const { version: _v, ...legacyProductDef } = sampleProductA;
      await db.insert(kinetikSchema.kinetikProducts).values({
        tenantId: 'tnt_1',
        id: sampleProductA.id,
        slug: sampleProductA.slug,
        active: true,
        definition: legacyProductDef as Product,
      });
      await expect(
        adapter.saveProduct(
          'tnt_1',
          { ...sampleProductA, name: 'Bad Expect' },
          { expectedVersion: 2 },
        ),
      ).rejects.toMatchObject({ code: 'VERSION_CONFLICT' });
      const upgraded = await adapter.saveProduct(
        'tnt_1',
        { ...sampleProductA, name: 'Upgraded' },
        { expectedVersion: 1 },
      );
      expect(upgraded.version).toBe(2);
    } finally {
      await client.close();
    }
  });

  it('backfills createdAt from version table created_at when legacy JSONB lacks it and preserves stored audit fields', async () => {
    const client = new PGlite();
    const db = drizzle(client, { schema: kinetikSchema });
    try {
      await bootstrapKinetikSchema(db);
      const legacyCreatedAt = new Date('2025-06-15T10:30:00.000Z');
      const dbFallbackAt = new Date('2026-02-01T00:00:00.000Z');

      // Legacy ruleset v1 without createdAt/createdBy in JSONB
      const legacyRs = { ...sampleRuleSet, version: 1 };
      // New ruleset v2 with explicit server-stamped createdAt/createdBy in JSONB
      const stampedRs = {
        ...sampleRuleSet,
        name: 'Stamped RS',
        version: 2,
        createdAt: '2026-01-02T03:04:05.000Z',
        createdBy: 'usr_admin',
      };
      await db.insert(kinetikSchema.kinetikRuleSetVersions).values([
        {
          tenantId: 'tnt_1',
          id: legacyRs.id,
          version: 1,
          definition: legacyRs,
          createdAt: legacyCreatedAt,
        },
        {
          tenantId: 'tnt_1',
          id: stampedRs.id,
          version: 2,
          definition: stampedRs,
          createdAt: dbFallbackAt,
        },
      ]);

      // Legacy workflow v1 without createdAt/createdBy in JSONB
      const legacyWf = { ...sampleWorkflow, version: 1 };
      // New workflow v2 with explicit server-stamped createdAt/createdBy in JSONB
      const stampedWf = {
        ...sampleWorkflow,
        name: 'Stamped WF',
        version: 2,
        createdAt: '2026-01-03T04:05:06.000Z',
        createdBy: 'usr_admin_2',
      };
      await db.insert(kinetikSchema.kinetikWorkflowVersions).values([
        {
          tenantId: 'tnt_1',
          id: legacyWf.id,
          version: 1,
          definition: legacyWf,
          createdAt: legacyCreatedAt,
        },
        {
          tenantId: 'tnt_1',
          id: stampedWf.id,
          version: 2,
          definition: stampedWf,
          createdAt: dbFallbackAt,
        },
      ]);

      const adapter = new PostgresStorageAdapter({ db });

      expect(await adapter.getRuleSetVersion('tnt_1', legacyRs.id, 1)).toEqual({
        ...legacyRs,
        createdAt: '2025-06-15T10:30:00.000Z',
      });
      expect(await adapter.getRuleSetVersion('tnt_1', stampedRs.id, 2)).toEqual(stampedRs);
      expect(await adapter.listRuleSetVersions('tnt_1', legacyRs.id)).toEqual([
        stampedRs,
        { ...legacyRs, createdAt: '2025-06-15T10:30:00.000Z' },
      ]);

      expect(await adapter.getWorkflowVersion('tnt_1', legacyWf.id, 1)).toEqual({
        ...legacyWf,
        createdAt: '2025-06-15T10:30:00.000Z',
      });
      expect(await adapter.getWorkflowVersion('tnt_1', stampedWf.id, 2)).toEqual(stampedWf);
      expect(await adapter.listWorkflowVersions('tnt_1', legacyWf.id)).toEqual([
        stampedWf,
        { ...legacyWf, createdAt: '2025-06-15T10:30:00.000Z' },
      ]);
    } finally {
      await client.close();
    }
  });

  it('keeps migrations.ts in exact 1:1 parity with Drizzle schema.ts (tables, columns, nullability, PKs, and indexes)', async () => {
    const client = new PGlite();
    const db = drizzle(client, { schema: kinetikSchema });
    try {
      await bootstrapKinetikSchema(db);

      const expectedTables = Object.values(kinetikSchema)
        .map((table) => getTableConfig(table))
        .sort((a, b) => a.name.localeCompare(b.name));

      const tablesRes = await db.execute<{ table_name: string }>(
        sql`SELECT table_name FROM information_schema.tables WHERE table_schema = 'public' AND table_type = 'BASE TABLE' ORDER BY table_name`,
      );
      expect(tablesRes.rows.map((r) => r.table_name)).toEqual(expectedTables.map((t) => t.name));

      const colsRes = await db.execute<{
        table_name: string;
        column_name: string;
        is_nullable: string;
      }>(
        sql`SELECT table_name, column_name, is_nullable FROM information_schema.columns WHERE table_schema = 'public' ORDER BY table_name, column_name`,
      );
      const pkRes = await db.execute<{ table_name: string; column_name: string }>(
        sql`SELECT t.relname AS table_name, a.attname AS column_name
            FROM pg_constraint c
            JOIN pg_class t ON t.oid = c.conrelid
            JOIN pg_namespace n ON n.oid = t.relnamespace
            JOIN pg_attribute a ON a.attrelid = t.oid AND a.attnum = ANY(c.conkey)
            WHERE n.nspname = 'public' AND c.contype = 'p'
            ORDER BY t.relname, a.attname`,
      );
      const idxRes = await db.execute<{
        table_name: string;
        index_name: string;
        is_unique: boolean;
      }>(
        sql`SELECT t.relname AS table_name, ic.relname AS index_name, ix.indisunique AS is_unique
            FROM pg_index ix
            JOIN pg_class t ON t.oid = ix.indrelid
            JOIN pg_class ic ON ic.oid = ix.indexrelid
            JOIN pg_namespace n ON n.oid = t.relnamespace
            WHERE n.nspname = 'public' AND NOT ix.indisprimary
            ORDER BY t.relname, ic.relname`,
      );

      for (const table of expectedTables) {
        const expectedCols = table.columns
          .map((col) => ({ name: col.name, notNull: col.notNull }))
          .sort((a, b) => a.name.localeCompare(b.name));
        const actualCols = colsRes.rows
          .filter((r) => r.table_name === table.name)
          .map((r) => ({ name: r.column_name, notNull: r.is_nullable === 'NO' }))
          .sort((a, b) => a.name.localeCompare(b.name));
        expect(actualCols, `columns mismatch for ${table.name}`).toEqual(expectedCols);

        const expectedPk = [
          ...table.columns.filter((c) => c.primary).map((c) => c.name),
          ...table.primaryKeys.flatMap((pk) => pk.columns.map((c) => c.name)),
        ].sort();
        const actualPk = pkRes.rows
          .filter((r) => r.table_name === table.name)
          .map((r) => r.column_name)
          .sort();
        expect(actualPk, `primary key mismatch for ${table.name}`).toEqual(expectedPk);

        const expectedIndexes = table.indexes
          .map((idx) => ({ name: idx.config.name ?? '', unique: idx.config.unique }))
          .sort((a, b) => a.name.localeCompare(b.name));
        const actualIndexes = idxRes.rows
          .filter((r) => r.table_name === table.name)
          .map((r) => ({ name: r.index_name, unique: r.is_unique }))
          .sort((a, b) => a.name.localeCompare(b.name));
        expect(actualIndexes, `indexes mismatch for ${table.name}`).toEqual(expectedIndexes);
      }
    } finally {
      await client.close();
    }
  });

  it('adds created_at column, backfills legacy kinetik_sessions rows from payload.createdAt, and creates index idempotently', async () => {
    const client = new PGlite();
    const db = drizzle(client, { schema: kinetikSchema });
    try {
      await db.execute(sql`
        CREATE TABLE kinetik_sessions (
          tenant_id text NOT NULL,
          id text NOT NULL,
          workflow_id text NOT NULL,
          product_id text NOT NULL,
          current_state text NOT NULL,
          status text NOT NULL,
          state_timeout_at timestamptz,
          payload jsonb NOT NULL,
          updated_at timestamptz NOT NULL DEFAULT now(),
          PRIMARY KEY (tenant_id, id)
        );
      `);
      const legacyCreatedAt = '2026-01-15T08:30:45.000Z';
      const legacyUpdatedAt = '2026-06-20T14:00:00.000Z';
      await db.execute(sql`
        INSERT INTO kinetik_sessions (tenant_id, id, workflow_id, product_id, current_state, status, payload, updated_at)
        VALUES (
          'tnt_legacy',
          'sess_legacy_1',
          'wf_1',
          'prod_1',
          'Completed',
          'completed',
          ${JSON.stringify({
            id: 'sess_legacy_1',
            tenantId: 'tnt_legacy',
            workflowId: 'wf_1',
            workflowVersion: 1,
            productId: 'prod_1',
            currentState: 'Completed',
            status: 'completed',
            context: {},
            history: [],
            processedIdempotencyKeys: [],
            createdAt: legacyCreatedAt,
            updatedAt: legacyUpdatedAt,
          })}::jsonb,
          ${legacyUpdatedAt}::timestamptz
        );
      `);

      await bootstrapKinetikSchema(db);
      await bootstrapKinetikSchema(db);

      const rowRes = await db.execute<{ created_at: Date; is_nullable: string }>(sql`
        SELECT s.created_at, c.is_nullable
        FROM kinetik_sessions s
        JOIN information_schema.columns c
          ON c.table_schema = 'public' AND c.table_name = 'kinetik_sessions' AND c.column_name = 'created_at'
        WHERE s.tenant_id = 'tnt_legacy' AND s.id = 'sess_legacy_1'
      `);
      expect(rowRes.rows).toHaveLength(1);
      expect(rowRes.rows[0]?.is_nullable).toBe('NO');
      expect(new Date(rowRes.rows[0]?.created_at ?? 0).toISOString()).toBe(legacyCreatedAt);

      const idxRes = await db.execute<{ indexname: string; indexdef: string }>(sql`
        SELECT indexname, indexdef FROM pg_indexes
        WHERE tablename = 'kinetik_sessions' AND indexname = 'kinetik_sessions_tenant_created_id_idx'
      `);
      expect(idxRes.rows).toHaveLength(1);
      expect(idxRes.rows[0]?.indexdef).toContain('(tenant_id, created_at DESC, id DESC)');
    } finally {
      await client.close();
    }
  });
});

describe('PostgresStorageAdapter + @maetek/kinetik-server integration', () => {
  it('persists full quote -> session -> payment capture lifecycle in real PostgreSQL (PGlite)', async () => {
    const client = new PGlite();
    const db = drizzle(client, { schema: kinetikSchema });
    await bootstrapKinetikSchema(db);

    try {
      const storage = new PostgresStorageAdapter({ db });
      const payments = new MemoryPaymentAdapter({ now: () => '2026-12-22T12:00:00Z' });
      const eventBus = new MemoryEventBusAdapter();

      await storage.saveProduct('tnt_1', sampleProductA);
      await storage.saveRuleSet('tnt_1', sampleRuleSet);
      await storage.saveWorkflow('tnt_1', sampleWorkflow);

      const server = createKinetikServer({
        storage,
        payments,
        eventBus,
        now: () => '2026-12-22T12:00:00Z',
        auth: {
          verifyRequest: () => ({ userId: 'usr_1', role: 'customer', tenantId: 'tnt_1' }),
        },
      });

      const quoteRes = await server.app.request('/v1/quotes', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ productSlug: 'ride-standard' }),
      });
      expect(quoteRes.status).toBe(201);
      const quoteId = ((await quoteRes.json()) as { data: { quote: { id: string } } }).data.quote
        .id;

      const sessRes = await server.app.request('/v1/checkout/sessions', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ quoteId }),
      });
      expect(sessRes.status).toBe(201);
      const sessionId = ((await sessRes.json()) as { data: { session: { id: string } } }).data
        .session.id;

      const payRes = await server.app.request(`/v1/checkout/sessions/${sessionId}/events`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Idempotency-Key': 'pg_idem_1' },
        body: JSON.stringify({ event: 'PAY', payload: { paymentMethodId: 'pm_pg_card' } }),
      });
      expect(payRes.status).toBe(200);

      const persisted = await storage.getSessionById('tnt_1', sessionId);
      expect(persisted?.currentState).toBe('Done');
      expect(persisted?.status).toBe('completed');
      expect(persisted?.context.capturedAmountMinor).toBe(500);
    } finally {
      await client.close();
    }
  });

  it('filters listSessions by hasPendingTransition/paymentStatus and prevents concurrent time-slot overselling', async () => {
    const client = new PGlite();
    const db = drizzle(client, { schema: kinetikSchema });
    await bootstrapKinetikSchema(db);

    try {
      const storage = new PostgresStorageAdapter({ db });
      const payments = new MemoryPaymentAdapter({ now: () => '2026-12-22T12:00:00Z' });
      const eventBus = new MemoryEventBusAdapter();

      // ensureStockOnHand initializes once and never overwrites decremented stock
      await storage.ensureStockOnHand('tnt_1', 'slot:room:10am', 2);
      await storage.adjustStockOnHand('tnt_1', 'slot:room:10am', -1);
      await storage.ensureStockOnHand('tnt_1', 'slot:room:10am', 99);
      const level = await storage.getStockLevel('tnt_1', 'slot:room:10am', '2026-12-22T12:00:00Z');
      expect(level?.onHand).toBe(1);

      // Seed a session with pendingTransition and one authorized
      const baseSession: CheckoutSession = {
        id: 'sess_pending',
        tenantId: 'tnt_1',
        workflowId: 'wf_1',
        workflowVersion: 1,
        productId: 'prod_a',
        currentState: 'Quote',
        status: 'active',
        context: { paymentStatus: 'processing' },
        history: [],
        processedIdempotencyKeys: [],
        pendingTransition: {
          id: 'sess_pending:1',
          kind: 'event',
          event: 'PAY',
          payload: {},
          actor: { id: 'u1', role: 'customer' },
          startedAt: '2026-12-22T12:00:00.000Z',
          leaseExpiresAt: '2026-12-22T12:02:00.000Z',
          effects: [{ type: 'CAPTURE_PAYMENT' }],
          nextEffectIndex: 0,
          attempt: 1,
          effectsExecuted: [],
          outcome: {
            currentState: 'Done',
            status: 'completed',
            context: {},
            history: [],
            processedIdempotencyKeys: [],
            updatedAt: '2026-12-22T12:00:00.000Z',
          },
        },
        createdAt: '2026-12-22T12:00:00.000Z',
        updatedAt: '2026-12-22T12:00:00.000Z',
      };
      await storage.saveSession('tnt_1', baseSession);
      await storage.saveSession('tnt_1', {
        ...baseSession,
        id: 'sess_auth',
        pendingTransition: undefined,
        context: { paymentStatus: 'authorized' },
      });

      const pendingList = await storage.listSessions('tnt_1', { hasPendingTransition: true });
      expect(pendingList.map((s) => s.id)).toEqual(['sess_pending']);

      const nonPendingList = await storage.listSessions('tnt_1', { hasPendingTransition: false });
      expect(nonPendingList.map((s) => s.id)).toEqual(['sess_auth']);

      const authList = await storage.listSessions('tnt_1', { paymentStatus: 'authorized' });
      expect(authList.map((s) => s.id)).toEqual(['sess_auth']);

      // Concurrent time-slot bookings on capacityPerSlot = 1: exactly one wins
      await storage.saveProduct('tnt_1', {
        id: 'room_1',
        tenantId: 'tnt_1',
        slug: 'room-1',
        name: 'Room 1',
        version: 1,
        archetype: 'time_slot_resource',
        baseCurrency: 'USD',
        defaultRuleSetId: 'rs_1',
        defaultWorkflowId: 'wf_slot',
        active: true,
        inputSchema: { type: 'object', properties: { slotStart: { type: 'string' } } },
        fulfillmentConfig: { slotDurationMinutes: 60, minBookingSlots: 1, capacityPerSlot: 1 },
      });
      await storage.saveRuleSet('tnt_1', sampleRuleSet);
      await storage.saveWorkflow('tnt_1', {
        id: 'wf_slot',
        tenantId: 'tnt_1',
        name: 'Slot Flow',
        version: 1,
        initialState: 'Draft',
        states: {
          Draft: {
            id: 'Draft',
            label: 'Draft',
            terminal: false,
            uiStepSchema: { stepType: 'payment_authorization' },
            onEnterEffects: [{ type: 'RESERVE_INVENTORY' }],
            transitions: [
              {
                event: 'PAY',
                target: 'Booked',
                allowedActors: ['customer'],
                effects: [{ type: 'CAPTURE_PAYMENT' }],
              },
            ],
          },
          Booked: {
            id: 'Booked',
            label: 'Booked',
            terminal: true,
            uiStepSchema: { stepType: 'receipt' },
            transitions: [],
          },
        },
      });

      const server = createKinetikServer({
        storage,
        payments,
        eventBus,
        now: () => '2026-12-22T12:00:00Z',
        auth: {
          verifyRequest: () => ({ userId: 'usr_1', role: 'customer', tenantId: 'tnt_1' }),
        },
      });

      const quote = async () => {
        const res = await server.app.request('/v1/quotes', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            productSlug: 'room-1',
            inputs: { slotStart: '2026-12-26T09:00:00Z' },
          }),
        });
        return ((await res.json()) as { data: { quote: { id: string } } }).data.quote.id;
      };
      const [q1, q2] = await Promise.all([quote(), quote()]);
      const [s1, s2] = await Promise.all([
        server.app.request('/v1/checkout/sessions', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ quoteId: q1 }),
        }),
        server.app.request('/v1/checkout/sessions', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ quoteId: q2 }),
        }),
      ]);
      expect([s1.status, s2.status].sort()).toEqual([201, 409]);
    } finally {
      await client.close();
    }
  });

  it('filters sessions by dueTimeoutBefore using state_timeout_at index', async () => {
    const client = new PGlite();
    const db = drizzle(client, { schema: kinetikSchema });
    await bootstrapKinetikSchema(db);

    try {
      const storage = new PostgresStorageAdapter({ db });
      const base: CheckoutSession = {
        id: 'sess_idx_1',
        tenantId: 'tnt_1',
        workflowId: 'wf_1',
        workflowVersion: 1,
        productId: 'prod_a',
        currentState: 'PreAuthHold',
        status: 'active',
        context: {},
        history: [],
        processedIdempotencyKeys: [],
        createdAt: '2026-12-24T10:00:00.000Z',
        updatedAt: '2026-12-24T10:00:00.000Z',
      };

      await storage.saveSession('tnt_1', {
        ...base,
        id: 'sess_idx_due',
        stateEnteredAt: '2026-12-24T10:00:00.000Z',
        stateTimeoutAt: '2026-12-24T10:03:00.000Z',
      });
      await storage.saveSession('tnt_1', {
        ...base,
        id: 'sess_idx_future',
        stateEnteredAt: '2026-12-24T10:00:00.000Z',
        stateTimeoutAt: '2026-12-24T10:30:00.000Z',
      });

      const idxRes = await db.execute<{ indexname: string; indexdef: string }>(
        sql`SELECT indexname, indexdef FROM pg_indexes WHERE tablename = 'kinetik_sessions' AND indexname = 'kinetik_sessions_timeout_idx'`,
      );
      expect(idxRes.rows).toHaveLength(1);
      expect(idxRes.rows[0]?.indexdef).toContain('state_timeout_at IS NOT NULL');

      const keysetIdxRes = await db.execute<{ indexname: string; indexdef: string }>(
        sql`SELECT indexname, indexdef FROM pg_indexes WHERE tablename = 'kinetik_sessions' AND indexname = 'kinetik_sessions_tenant_updated_id_idx'`,
      );
      expect(keysetIdxRes.rows).toHaveLength(1);
      expect(keysetIdxRes.rows[0]?.indexdef).toContain('(tenant_id, updated_at DESC, id DESC)');

      const custKeysetIdxRes = await db.execute<{ indexname: string; indexdef: string }>(
        sql`SELECT indexname, indexdef FROM pg_indexes WHERE tablename = 'kinetik_customers' AND indexname = 'kinetik_customers_tenant_updated_id_idx'`,
      );
      expect(custKeysetIdxRes.rows).toHaveLength(1);
      expect(custKeysetIdxRes.rows[0]?.indexdef).toContain('(tenant_id, updated_at DESC, id DESC)');

      const due = await storage.listSessions('tnt_1', {
        dueTimeoutBefore: '2026-12-24T10:05:00.000Z',
      });
      expect(due.map((s) => s.id)).toEqual(['sess_idx_due']);
    } finally {
      await client.close();
    }
  });

  it('handles JSON null identities safely during customer query search without scalar crash', async () => {
    const client = new PGlite();
    const db = drizzle(client, { schema: kinetikSchema });
    await bootstrapKinetikSchema(db);

    try {
      const storage = new PostgresStorageAdapter({ db });
      const ts = '2026-12-25T00:00:00.000Z';

      // Insert a legacy/malformed customer row whose JSONB payload has `"identities": null`
      await db.execute(
        sql`INSERT INTO kinetik_customers (tenant_id, id, status, email, payload, created_at, updated_at)
            VALUES (
              'tnt_1',
              'cust_null_identities',
              'active',
              'nullid@example.com',
              ${JSON.stringify({
                id: 'cust_null_identities',
                tenantId: 'tnt_1',
                status: 'active',
                profile: { displayName: 'Null Identities User', email: 'nullid@example.com' },
                identities: null,
                attributes: {},
                paymentCustomers: {},
                savedAddresses: [],
                createdAt: ts,
                updatedAt: ts,
              })}::jsonb,
              ${ts}::timestamptz,
              ${ts}::timestamptz
            )`,
      );

      await storage.saveCustomer('tnt_1', {
        id: 'cust_valid_identities',
        tenantId: 'tnt_1',
        status: 'active',
        profile: { displayName: 'Casey Valid' },
        identities: [
          {
            provider: 'oidc',
            subject: 'sub_casey',
            email: 'casey.sso@example.com',
            emailVerified: true,
            linkedAt: ts,
          },
        ],
        attributes: {},
        paymentCustomers: {},
        savedAddresses: [],
        createdAt: ts,
        updatedAt: ts,
      });

      const unmatchedPage = await storage.listCustomersPage('tnt_1', {
        query: 'casey.sso@example.com',
      });
      expect(unmatchedPage.customers.map((c) => c.id)).toEqual(['cust_valid_identities']);

      const matchedNullRow = await storage.listCustomers('tnt_1', {
        query: 'Null Identities',
      });
      expect(matchedNullRow.map((c) => c.id)).toEqual(['cust_null_identities']);
    } finally {
      await client.close();
    }
  });

  it('enforces maxActiveSessionsPerOperator atomically in PostgreSQL (PGlite) including transitions with effects', async () => {
    const client = new PGlite();
    const db = drizzle(client, { schema: kinetikSchema });
    await bootstrapKinetikSchema(db);

    try {
      const storage = new PostgresStorageAdapter({ db });
      const payments = new MemoryPaymentAdapter({ now: () => '2026-12-25T12:00:00.000Z' });
      const eventBus = new MemoryEventBusAdapter();

      await storage.saveRuleSet('tnt_1', sampleRuleSet);
      await storage.saveWorkflow('tnt_1', {
        id: 'wf_claim_limit',
        tenantId: 'tnt_1',
        name: 'Claim Limit Flow',
        version: 1,
        initialState: 'Searching',
        states: {
          Searching: {
            id: 'Searching',
            label: 'Searching',
            terminal: false,
            uiStepSchema: { stepType: 'awaiting_assignment' },
            transitions: [
              {
                event: 'CLAIM',
                target: 'Assigned',
                allowedActors: ['operator', 'admin'],
                effects: [
                  { type: 'ASSIGN_OPERATOR' },
                  { type: 'CUSTOM', params: { name: 'afterAssign' } },
                ],
              },
            ],
          },
          Assigned: {
            id: 'Assigned',
            label: 'Assigned',
            terminal: false,
            uiStepSchema: { stepType: 'live_fulfillment' },
            transitions: [
              {
                event: 'COMPLETE',
                target: 'Done',
                allowedActors: ['operator', 'admin'],
              },
            ],
          },
          Done: {
            id: 'Done',
            label: 'Done',
            terminal: true,
            uiStepSchema: { stepType: 'receipt' },
            transitions: [],
          },
        },
      });
      await storage.saveProduct('tnt_1', {
        ...sampleProductA,
        defaultWorkflowId: 'wf_claim_limit',
      });

      let firstEntered!: () => void;
      const firstEnteredPromise = new Promise<void>((resolve) => {
        firstEntered = resolve;
      });
      let releaseFirst!: () => void;
      const releaseFirstPromise = new Promise<void>((resolve) => {
        releaseFirst = resolve;
      });
      let enteredCount = 0;

      const server = createKinetikServer({
        storage,
        payments,
        eventBus,
        maxActiveSessionsPerOperator: 1,
        now: () => '2026-12-25T12:00:00.000Z',
        customEffectHandlers: {
          afterAssign: async ({ session }) => {
            enteredCount += 1;
            if (enteredCount === 1) {
              firstEntered();
              await releaseFirstPromise;
            }
            return { sessionId: session.id };
          },
        },
        auth: {
          verifyRequest: (request) => {
            const user = request.headers.get('x-user') ?? 'cust_1';
            return {
              userId: user,
              role: user.startsWith('drv_') ? 'operator' : 'customer',
              tenantId: 'tnt_1',
            };
          },
        },
      });

      const createSession = async () => {
        const res = await server.app.request('/v1/checkout/sessions', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'x-user': 'cust_1' },
          body: JSON.stringify({ productId: 'prod_a' }),
        });
        expect(res.status).toBe(201);
        return ((await res.json()) as { data: { session: { id: string } } }).data.session.id;
      };

      const [s1, s2] = await Promise.all([createSession(), createSession()]);

      const claim1Promise = server.app.request(`/v1/checkout/sessions/${s1}/events`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-user': 'drv_A' },
        body: JSON.stringify({ event: 'CLAIM' }),
      });

      await firstEnteredPromise;

      // While s1 is still paused inside afterAssign (operatorId not yet committed), s2 must see claimingOperatorId
      const claim2Res = await server.app.request(`/v1/checkout/sessions/${s2}/events`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-user': 'drv_A' },
        body: JSON.stringify({ event: 'CLAIM' }),
      });
      expect(claim2Res.status).toBe(409);
      const claim2Body = (await claim2Res.json()) as { error?: { code: string } };
      expect(claim2Body.error?.code).toBe('OPERATOR_AT_CAPACITY');

      releaseFirst();
      const claim1Res = await claim1Promise;
      expect(claim1Res.status).toBe(200);
      expect((await storage.getSessionById('tnt_1', s1))?.operatorId).toBe('drv_A');
      expect((await storage.getSessionById('tnt_1', s2))?.operatorId).toBeUndefined();

      const idxRes = await db.execute<{ indexname: string }>(
        sql`SELECT indexname FROM pg_indexes WHERE tablename = 'kinetik_sessions' AND indexname IN ('kinetik_sessions_active_operator_idx', 'kinetik_sessions_active_claiming_operator_idx') ORDER BY indexname`,
      );
      expect(idxRes.rows.map((r) => r.indexname)).toEqual([
        'kinetik_sessions_active_claiming_operator_idx',
        'kinetik_sessions_active_operator_idx',
      ]);
    } finally {
      await client.close();
    }
  });

  it('handles concurrent telemetry pings and state transitions with zero SESSION_CONFLICT errors in PostgreSQL (PGlite)', async () => {
    const client = new PGlite();
    const db = drizzle(client, { schema: kinetikSchema });
    try {
      await bootstrapKinetikSchema(db);
      const storage = new PostgresStorageAdapter({ db });
      const payments = new MemoryPaymentAdapter();
      const eventBus = new MemoryEventBusAdapter();

      await storage.saveRuleSet('tnt_1', sampleRuleSet);
      await storage.saveWorkflow('tnt_1', {
        id: 'wf_tel_stress',
        tenantId: 'tnt_1',
        name: 'Telemetry Stress Flow',
        version: 1,
        initialState: 'Active',
        states: {
          Active: {
            id: 'Active',
            label: 'Active',
            terminal: false,
            uiStepSchema: { stepType: 'live_fulfillment' },
            transitions: [
              {
                event: 'CLAIM',
                target: 'Active',
                allowedActors: ['operator'],
                effects: [{ type: 'ASSIGN_OPERATOR' }],
              },
              {
                event: 'STEP',
                target: 'Active',
                allowedActors: ['operator'],
                effects: [{ type: 'CUSTOM', params: { name: 'tick' } }],
              },
              {
                event: 'COMPLETE',
                target: 'Done',
                allowedActors: ['operator'],
              },
            ],
          },
          Done: {
            id: 'Done',
            label: 'Done',
            terminal: true,
            uiStepSchema: { stepType: 'receipt' },
            transitions: [],
          },
        },
      });
      await storage.saveProduct('tnt_1', {
        ...sampleProductA,
        defaultWorkflowId: 'wf_tel_stress',
      });

      let clockMs = Date.parse('2026-12-25T15:00:00.000Z');
      const server = createKinetikServer({
        storage,
        payments,
        eventBus,
        operatorSessionAccess: 'tenant_wide',
        now: () => {
          clockMs += 1000;
          return new Date(clockMs).toISOString();
        },
        customEffectHandlers: {
          tick: async () => {
            await new Promise((resolve) => setTimeout(resolve, 10));
            return { ok: true };
          },
        },
        auth: {
          verifyRequest: (request) => ({
            userId: request.headers.get('x-user') ?? 'op_1',
            role: (request.headers.get('x-role') as 'operator' | 'admin') ?? 'operator',
            tenantId: 'tnt_1',
          }),
        },
      });

      const createRes = await server.app.request('/v1/checkout/sessions', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-role': 'admin', 'x-user': 'adm_1' },
        body: JSON.stringify({ productId: 'prod_a' }),
      });
      expect(createRes.status).toBe(201);
      const createData = (await createRes.json()) as {
        data: { session: { id: string; revision?: number } };
      };
      const sessionId = createData.data.session.id;
      const claimRes = await server.app.request(`/v1/checkout/sessions/${sessionId}/events`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-role': 'operator',
          'x-user': 'op_1',
        },
        body: JSON.stringify({ event: 'CLAIM', payload: {} }),
      });
      expect(claimRes.status).toBe(200);
      const claimData = (await claimRes.json()) as {
        data: { session: { revision?: number } };
      };
      const initialRevision = claimData.data.session.revision ?? 0;

      // Fire 20 telemetry pings interleaved with 5 sequential state transitions
      const telemetryTasks: Promise<Response>[] = [];
      const transitionResponses: Response[] = [];
      const runTransitions = async () => {
        for (let i = 0; i < 4; i += 1) {
          transitionResponses.push(
            await server.app.request(`/v1/checkout/sessions/${sessionId}/events`, {
              method: 'POST',
              headers: {
                'Content-Type': 'application/json',
                'x-role': 'operator',
                'x-user': 'op_1',
              },
              body: JSON.stringify({ event: 'STEP', payload: { step: i } }),
            }),
          );
        }
        transitionResponses.push(
          await server.app.request(`/v1/checkout/sessions/${sessionId}/events`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'x-role': 'operator', 'x-user': 'op_1' },
            body: JSON.stringify({ event: 'COMPLETE', payload: {} }),
          }),
        );
      };

      for (let i = 1; i <= 20; i += 1) {
        telemetryTasks.push(
          Promise.resolve(
            server.app.request(`/v1/checkout/sessions/${sessionId}/telemetry`, {
              method: 'POST',
              headers: {
                'Content-Type': 'application/json',
                'x-role': 'operator',
                'x-user': 'op_1',
              },
              body: JSON.stringify({
                coordinates: { lat: 37.77 + i * 0.001, lng: -122.41 },
                speedKmh: i,
              }),
            }),
          ),
        );
      }

      const [telemetryResponses] = await Promise.all([
        Promise.all(telemetryTasks),
        runTransitions(),
      ]);

      for (const res of telemetryResponses) {
        expect(res.status).toBe(202);
      }
      for (const res of transitionResponses) {
        expect(res.status).toBe(200);
        const body = (await res.json()) as { ok: boolean; error?: { code: string } };
        expect(body.ok).toBe(true);
        expect(body.error?.code).not.toBe('SESSION_CONFLICT');
      }

      // Raw kinetik_sessions payload must have no telemetry-induced revision bumps
      const rawRow = await db.execute<{
        revision: number;
      }>(
        sql`SELECT (payload->>'revision')::integer AS revision FROM kinetik_sessions WHERE tenant_id = 'tnt_1' AND id = ${sessionId}`,
      );
      // 4 STEP transitions (each 2 CAS writes: pendingTransition lease + commit) + 1 COMPLETE (1 CAS write) = +9
      expect(rawRow.rows[0]?.revision).toBe(initialRevision + 9);

      const finalGet = await server.app.request(`/v1/checkout/sessions/${sessionId}`, {
        headers: { 'x-role': 'admin', 'x-user': 'adm_1' },
      });
      const finalBody = (await finalGet.json()) as {
        data: {
          session: {
            currentState: string;
            latestTelemetry?: { timestamp: string; data: { speedKmh?: number } };
          };
        };
      };
      expect(finalBody.data.session.currentState).toBe('Done');
      const telRow = await db.execute<{ speed: string }>(
        sql`SELECT payload->'data'->>'speedKmh' AS speed FROM kinetik_session_telemetry WHERE tenant_id = 'tnt_1' AND session_id = ${sessionId}`,
      );
      expect(finalBody.data.session.latestTelemetry?.data.speedKmh).toBe(
        Number(telRow.rows[0]?.speed),
      );
      expect(finalBody.data.session.latestTelemetry?.data.speedKmh).toBe(20);
    } finally {
      await client.close();
    }
  });

  it('uses FOR SHARE when guarding operator saveSessionTelemetry in PostgreSQL', async () => {
    const client = new PGlite();
    const db = drizzle(client, { schema: kinetikSchema });
    try {
      await bootstrapKinetikSchema(db);
      const capturedSql: string[] = [];
      const origExecute = db.execute.bind(db);
      const dialect = new PgDialect();
      db.execute = ((query: Parameters<typeof origExecute>[0]) => {
        if (query && typeof query === 'object' && 'getSQL' in query) {
          capturedSql.push(dialect.sqlToQuery(query.getSQL()).sql);
        }
        return origExecute(query);
      }) as typeof db.execute;

      const storage = new PostgresStorageAdapter({ db });
      await storage.saveSession('tnt_1', {
        id: 'sess_lock',
        tenantId: 'tnt_1',
        workflowId: 'wf_1',
        workflowVersion: 1,
        productId: 'prod_a',
        operatorId: 'drv_1',
        currentState: 'Active',
        status: 'active',
        context: { operatorId: 'drv_1' },
        history: [],
        processedIdempotencyKeys: [],
        createdAt: '2026-12-25T10:00:00.000Z',
        updatedAt: '2026-12-25T10:00:00.000Z',
      });

      const tel = {
        timestamp: '2026-12-25T10:01:00.000Z',
        data: {
          coordinates: { lat: 37.77, lng: -122.41 },
          actorId: 'drv_1',
          actorRole: 'operator',
        },
      };
      await storage.saveSessionTelemetry('tnt_1', 'sess_lock', tel);
      expect((await storage.getSessionById('tnt_1', 'sess_lock'))?.latestTelemetry).toEqual(tel);
      expect(
        capturedSql.some(
          (stmt) =>
            stmt.includes('kinetik_session_telemetry') &&
            stmt.includes('FOR SHARE') &&
            stmt.includes(
              "nullif(coalesce(nullif(payload->>'operatorId', ''), payload->'context'->>'operatorId'), '')",
            ),
        ),
      ).toBe(true);

      // Empty-string operatorId normalizes to NULL identically to Memory/core.
      await storage.saveSession('tnt_1', {
        id: 'sess_empty_op',
        tenantId: 'tnt_1',
        workflowId: 'wf_1',
        workflowVersion: 1,
        productId: 'prod_a',
        operatorId: '',
        currentState: 'OfferOpen',
        status: 'active',
        context: { operatorId: '' },
        history: [],
        processedIdempotencyKeys: [],
        createdAt: '2026-12-25T10:00:00.000Z',
        updatedAt: '2026-12-25T10:00:00.000Z',
      });
      await storage.saveSessionTelemetry('tnt_1', 'sess_empty_op', tel, {
        requireAssignedOperator: true,
      });
      expect(
        (await storage.getSessionById('tnt_1', 'sess_empty_op'))?.latestTelemetry,
      ).toBeUndefined();
      await storage.saveSessionTelemetry('tnt_1', 'sess_empty_op', tel, {
        requireAssignedOperator: false,
      });
      expect((await storage.getSessionById('tnt_1', 'sess_empty_op'))?.latestTelemetry).toEqual(
        tel,
      );

      await storage.saveSession('tnt_1', {
        id: 'sess_empty_top_ctx_op',
        tenantId: 'tnt_1',
        workflowId: 'wf_1',
        workflowVersion: 1,
        productId: 'prod_a',
        operatorId: '',
        currentState: 'Active',
        status: 'active',
        context: { operatorId: 'drv_1' },
        history: [],
        processedIdempotencyKeys: [],
        createdAt: '2026-12-25T10:00:00.000Z',
        updatedAt: '2026-12-25T10:00:00.000Z',
      });
      await storage.saveSessionTelemetry('tnt_1', 'sess_empty_top_ctx_op', tel, {
        requireAssignedOperator: true,
      });
      expect(
        (await storage.getSessionById('tnt_1', 'sess_empty_top_ctx_op'))?.latestTelemetry,
      ).toEqual(tel);
    } finally {
      await client.close();
    }
  });

  it('verifies all 14 required tables in checkHealth() using search_path-aware to_regclass', async () => {
    const memoryStorage = new MemoryStorageAdapter();
    expect(await memoryStorage.checkHealth()).toEqual({ ok: true });

    const client = new PGlite();
    const db = drizzle(client, { schema: kinetikSchema });
    try {
      await bootstrapKinetikSchema(db);
      const storage = new PostgresStorageAdapter({ db });

      expect(await storage.checkHealth()).toEqual({ ok: true });

      const schemaTables = Object.values(kinetikSchema).map((table) => getTableConfig(table).name);
      expect(schemaTables).toHaveLength(14);

      await db.execute(sql`DROP TABLE kinetik_session_telemetry`);
      const missingResult = await storage.checkHealth();
      expect(missingResult.ok).toBe(false);
      expect(missingResult.missingTables).toEqual(['kinetik_session_telemetry']);
      expect(missingResult.message).toContain('kinetik_session_telemetry');
      expect(missingResult.message).toContain(
        'Run Kinetik migrations before starting this release.',
      );

      // Unqualified to_regclass respects search_path for custom schemas.
      await db.execute(sql`CREATE SCHEMA custom_kinetik`);
      await db.execute(sql`SET search_path TO custom_kinetik`);
      const emptyCustomResult = await storage.checkHealth();
      expect(emptyCustomResult.ok).toBe(false);
      expect(emptyCustomResult.missingTables).toHaveLength(14);
      expect(emptyCustomResult.missingTables?.slice().sort()).toEqual(schemaTables.slice().sort());

      await bootstrapKinetikSchema(db);
      expect(await storage.checkHealth()).toEqual({ ok: true });
    } finally {
      await client.close();
    }
  });

  it('reports a missing column as "table.column" in checkHealth() and recovers after migrations', async () => {
    const client = new PGlite();
    const db = drizzle(client, { schema: kinetikSchema });
    try {
      await bootstrapKinetikSchema(db);
      const storage = new PostgresStorageAdapter({ db });
      expect(await storage.checkHealth()).toEqual({ ok: true });

      await db.execute(sql`ALTER TABLE kinetik_sessions DROP COLUMN created_at`);
      const missingColumn = await storage.checkHealth();
      expect(missingColumn).toEqual({
        ok: false,
        missingColumns: ['kinetik_sessions.created_at'],
        message:
          'Missing required Kinetik database columns: kinetik_sessions.created_at. Run Kinetik migrations before starting this release.',
      });

      // A missing table is reported once as a table, never as each of its columns.
      await db.execute(sql`DROP TABLE kinetik_session_telemetry`);
      const both = await storage.checkHealth();
      expect(both.ok).toBe(false);
      expect(both.missingTables).toEqual(['kinetik_session_telemetry']);
      expect(both.missingColumns).toEqual(['kinetik_sessions.created_at']);
      expect(both.message).toBe(
        'Missing required Kinetik database tables: kinetik_session_telemetry. Missing required Kinetik database columns: kinetik_sessions.created_at. Run Kinetik migrations before starting this release.',
      );

      await bootstrapKinetikSchema(db);
      expect(await storage.checkHealth()).toEqual({ ok: true });
    } finally {
      await client.close();
    }
  });

  it('reads missing columns from array- and rows-shaped db.execute results', async () => {
    type Db = ConstructorParameters<typeof PostgresStorageAdapter>[0]['db'];
    const results: unknown[] = [
      [],
      { rows: [{ table_name: 'kinetik_sessions', column_name: 'created_at' }, { other: 1 }] },
    ];
    const queuedDb = { execute: async () => results.shift() } as unknown as Db;
    expect(await new PostgresStorageAdapter({ db: queuedDb }).checkHealth()).toEqual({
      ok: false,
      missingColumns: ['kinetik_sessions.created_at'],
      message:
        'Missing required Kinetik database columns: kinetik_sessions.created_at. Run Kinetik migrations before starting this release.',
    });

    const badSecond: unknown[] = [[], { command: 'SELECT' }];
    const badDb = { execute: async () => badSecond.shift() } as unknown as Db;
    expect(await new PostgresStorageAdapter({ db: badDb }).checkHealth()).toEqual({
      ok: false,
      message: 'Unexpected database health check result shape',
    });
  });

  it('handles array-shaped db.execute results and query failures in checkHealth()', async () => {
    const arrayDb = {
      execute: async () => [{ name: 'kinetik_customers' }],
    } as unknown as ConstructorParameters<typeof PostgresStorageAdapter>[0]['db'];
    const arrayStorage = new PostgresStorageAdapter({ db: arrayDb });
    const missing = await arrayStorage.checkHealth();
    expect(missing).toEqual({
      ok: false,
      missingTables: ['kinetik_customers'],
      message:
        'Missing required Kinetik database tables: kinetik_customers. Run Kinetik migrations before starting this release.',
    });

    const unexpectedObjectDb = {
      execute: async () => ({ command: 'SELECT' }),
    } as unknown as ConstructorParameters<typeof PostgresStorageAdapter>[0]['db'];
    const unexpectedObjectStorage = new PostgresStorageAdapter({ db: unexpectedObjectDb });
    expect(await unexpectedObjectStorage.checkHealth()).toEqual({
      ok: false,
      message: 'Unexpected database health check result shape',
    });

    const nullDb = {
      execute: async () => null,
    } as unknown as ConstructorParameters<typeof PostgresStorageAdapter>[0]['db'];
    const nullStorage = new PostgresStorageAdapter({ db: nullDb });
    expect(await nullStorage.checkHealth()).toEqual({
      ok: false,
      message: 'Unexpected database health check result shape',
    });

    const rawError = new Error('database connection refused');
    const failingDb = {
      execute: async () => {
        throw rawError;
      },
    } as unknown as ConstructorParameters<typeof PostgresStorageAdapter>[0]['db'];
    const failingStorage = new PostgresStorageAdapter({ db: failingDb });
    const failingHealth = await failingStorage.checkHealth();
    expect(failingHealth).toEqual({
      ok: false,
      message: 'database connection refused',
    });
    expect(Object.keys(failingHealth)).not.toContain('cause');
    expect((failingHealth as { cause?: unknown }).cause).toBe(rawError);
  });
});

describe('PostGIS SQL helpers', () => {
  it('formats validated WKT and generates parameterized Drizzle SQL', () => {
    const point = { lat: 37.7749, lng: -122.4194 };
    const center = { lat: 37.7897, lng: -122.4014 };
    const polygon = [
      { lat: 37.7, lng: -122.52 },
      { lat: 37.7, lng: -122.36 },
      { lat: 37.82, lng: -122.36 },
    ];

    expect(pointToWkt(point)).toBe('POINT(-122.4194 37.7749)');
    // Auto-closes ring
    expect(polygonToWkt(polygon)).toBe(
      'POLYGON((-122.52 37.7, -122.36 37.7, -122.36 37.82, -122.52 37.7))',
    );
    expect(() => pointToWkt({ lat: 99, lng: 0 })).toThrow(KinetikError);
    expect(() => polygonToWkt([point, center])).toThrow(KinetikError);

    const dialect = new PgDialect();
    const containsQuery = dialect.sqlToQuery(stContainsPointSql(point, polygon));
    expect(containsQuery.sql).toContain('ST_Contains');
    expect(containsQuery.params).toContain(-122.4194);
    expect(containsQuery.params).toContain(37.7749);

    const radiusQuery = dialect.sqlToQuery(stWithinRadiusKmSql(point, center, 2.5));
    expect(radiusQuery.sql).toContain('ST_DWithin');
    expect(radiusQuery.params).toContain(2500);
    expect(() => stWithinRadiusKmSql(point, center, -5)).toThrow(RangeError);
  });
});
