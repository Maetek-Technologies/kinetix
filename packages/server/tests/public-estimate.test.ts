import {
  MemoryEventBusAdapter,
  MemoryPaymentAdapter,
  MemoryStorageAdapter,
} from '@maetek/kinetik-adapter-memory';
import {
  type GeoPoint,
  type GeoPolygon,
  type OnDemandService,
  type QuoteResult,
  type RuleSet,
  validateProduct,
  validateRuleSet,
} from '@maetek/kinetik-core';
import { describe, expect, it, vi } from 'vitest';
import { type KinetikAuthContext, type KinetikServerConfig, createKinetikServer } from '../src';

const TENANT = 'tnt_public_est';
const GEOFENCE: GeoPolygon = [
  { lat: 37.7, lng: -122.52 },
  { lat: 37.7, lng: -122.36 },
  { lat: 37.82, lng: -122.36 },
  { lat: 37.82, lng: -122.52 },
];
const PICKUP: GeoPoint = { lat: 37.7749, lng: -122.4194 };
const DROPOFF: GeoPoint = { lat: 37.7897, lng: -122.4014 };
const OUTSIDE: GeoPoint = { lat: 37.6213, lng: -122.379 };

const rideProduct: OnDemandService = {
  id: 'prod_ride',
  tenantId: TENANT,
  slug: 'metroride-standard',
  name: 'MetroRide Standard',
  version: 1,
  archetype: 'on_demand_service',
  baseCurrency: 'USD',
  defaultRuleSetId: 'rs_ride',
  active: true,
  inputSchema: {
    type: 'object',
    required: ['origin', 'destination', 'vehicleTier'],
    properties: {
      origin: { type: 'object', format: 'coordinates', properties: {} },
      destination: { type: 'object', format: 'coordinates', properties: {} },
      vehicleTier: { type: 'string', enum: ['standard', 'xl'] },
    },
  },
  fulfillmentConfig: {
    requiresOperatorMatch: true,
    requiresOriginDestination: true,
    supportsLiveMetering: true,
    serviceTiers: [
      { code: 'standard', label: 'Standard', capacity: 4 },
      { code: 'xl', label: 'XL', capacity: 6 },
    ],
  },
};

const rideRuleSet: RuleSet = {
  id: 'rs_ride',
  tenantId: TENANT,
  name: 'MetroRide Pricing',
  version: 1,
  currency: 'USD',
  roundingMode: 'half_even',
  rules: [
    {
      id: 'elig_zone',
      name: 'Service zone check',
      phase: 'eligibility',
      priority: 1,
      enabled: true,
      conditions: {
        not: { fact: 'inputs.origin', operator: 'within_polygon', value: 'env.geofences.downtown' },
      },
      actions: [{ type: 'reject', code: 'OUT_OF_ZONE', message: 'Pickup outside service zone.' }],
    },
    {
      id: 'base_fare',
      name: 'Base and distance fare',
      phase: 'base_rate',
      priority: 1,
      enabled: true,
      conditions: {},
      actions: [
        { type: 'add_fixed', code: 'BASE', label: 'Base fare', amountMinor: 500 },
        {
          type: 'add_per_unit',
          code: 'DISTANCE',
          label: 'Distance',
          fact: 'metrics.distanceKm',
          rateMinor: 200,
        },
      ],
    },
  ],
};

interface EstimateEnvelope {
  ok: boolean;
  data?: {
    estimate: QuoteResult;
    productId: string;
    productSlug: string;
    ruleSetId: string;
    ruleSetVersion: number;
  };
  error?: {
    code: string;
    message: string;
    details?: Record<string, unknown>;
  };
}

async function createEstimateEnv(config: Partial<KinetikServerConfig> = {}) {
  const storage = new MemoryStorageAdapter();
  const payments = new MemoryPaymentAdapter({ now: () => '2026-12-22T08:00:00Z' });
  const eventBus = new MemoryEventBusAdapter();

  await storage.saveProduct(TENANT, validateProduct(rideProduct));
  await storage.saveRuleSet(TENANT, validateRuleSet(rideRuleSet));
  await storage.saveRuleSet(
    TENANT,
    validateRuleSet({
      ...rideRuleSet,
      id: 'rs_staff_free',
      name: 'Staff Free',
      rules: [
        {
          id: 'free',
          name: 'Free',
          phase: 'base_rate',
          priority: 1,
          enabled: true,
          conditions: {},
          actions: [{ type: 'add_fixed', code: 'STAFF', label: 'Staff', amountMinor: 1 }],
        },
      ],
    }),
  );

  const users: Record<string, KinetikAuthContext> = {
    alice: { userId: 'u_alice', role: 'customer', tenantId: TENANT },
  };

  const server = createKinetikServer({
    storage,
    payments,
    eventBus,
    now: () => '2026-12-22T08:00:00Z',
    auth: {
      verifyRequest: (req) => {
        const token = req.headers.get('Authorization')?.replace('Bearer ', '');
        return token ? (users[token] ?? null) : null;
      },
    },
    ...config,
  });

  return { server, storage };
}

describe('POST /v1/quotes/estimate', () => {
  it('computes a public price estimate without auth and does not write a StoredQuote', async () => {
    const { server, storage } = await createEstimateEnv({
      resolvePricingContext: () => ({
        metrics: { distanceKm: 4.5 },
        environment: { geofences: { downtown: GEOFENCE } },
      }),
    });
    const saveQuoteSpy = vi.spyOn(storage, 'saveQuote');

    const res = await server.app.request('/v1/quotes/estimate', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Kinetik-Tenant': TENANT,
      },
      body: JSON.stringify({
        productSlug: 'metroride-standard',
        inputs: { origin: PICKUP, destination: DROPOFF, vehicleTier: 'standard' },
      }),
    });

    const body = (await res.json()) as EstimateEnvelope;
    expect(res.status).toBe(200);
    expect(body.ok).toBe(true);
    expect(body.data?.estimate.totalMinor).toBe(1400); // 500 + 4.5 * 200
    expect(body.data?.productId).toBe('prod_ride');
    expect(body.data?.productSlug).toBe('metroride-standard');
    expect(body.data?.ruleSetId).toBe('rs_ride');
    expect(body.data?.ruleSetVersion).toBe(1);
    expect(saveQuoteSpy).not.toHaveBeenCalled();
  });

  it('resolves tenant from body.tenantId or publicEstimates.defaultTenantId and returns 400 MISSING_TENANT when absent', async () => {
    const resolver = () => ({
      metrics: { distanceKm: 3 },
      environment: { geofences: { downtown: GEOFENCE } },
    });

    const noDefault = await createEstimateEnv({ resolvePricingContext: resolver });

    const missingRes = await noDefault.server.app.request('/v1/quotes/estimate', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        productSlug: 'metroride-standard',
        inputs: { origin: PICKUP, destination: DROPOFF, vehicleTier: 'standard' },
      }),
    });
    const missingBody = (await missingRes.json()) as EstimateEnvelope;
    expect(missingRes.status).toBe(400);
    expect(missingBody.error?.code).toBe('MISSING_TENANT');

    const bodyTenantRes = await noDefault.server.app.request('/v1/quotes/estimate', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        tenantId: TENANT,
        productSlug: 'metroride-standard',
        inputs: { origin: PICKUP, destination: DROPOFF, vehicleTier: 'standard' },
      }),
    });
    const bodyTenantPayload = (await bodyTenantRes.json()) as EstimateEnvelope;
    expect(bodyTenantRes.status).toBe(200);
    expect(bodyTenantPayload.data?.estimate.totalMinor).toBe(1100);

    const withDefault = await createEstimateEnv({
      publicEstimates: { defaultTenantId: TENANT },
      resolvePricingContext: resolver,
    });
    const defaultTenantRes = await withDefault.server.app.request('/v1/quotes/estimate', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        productSlug: 'metroride-standard',
        inputs: { origin: PICKUP, destination: DROPOFF, vehicleTier: 'standard' },
      }),
    });
    const defaultTenantPayload = (await defaultTenantRes.json()) as EstimateEnvelope;
    expect(defaultTenantRes.status).toBe(200);
    expect(defaultTenantPayload.data?.estimate.totalMinor).toBe(1100);
  });

  it('rejects client-supplied pricing metrics on public estimate without resolvePricingContext', async () => {
    const withoutResolver = await createEstimateEnv();

    const rejectedRes = await withoutResolver.server.app.request('/v1/quotes/estimate', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Kinetik-Tenant': TENANT,
      },
      body: JSON.stringify({
        productSlug: 'metroride-standard',
        inputs: { origin: PICKUP, destination: DROPOFF, vehicleTier: 'standard' },
        metrics: { distanceKm: 0.01 },
      }),
    });
    const rejectedBody = (await rejectedRes.json()) as EstimateEnvelope;
    expect(rejectedRes.status).toBe(403);
    expect(rejectedBody.error?.code).toBe('UNTRUSTED_PRICING_INPUT');

    const withResolver = await createEstimateEnv({
      resolvePricingContext: ({ auth }) => {
        expect(auth).toEqual({ userId: 'anonymous', role: 'customer', tenantId: TENANT });
        return {
          metrics: { distanceKm: 5 },
          environment: { geofences: { downtown: GEOFENCE } },
        };
      },
    });

    const ignoredOverrideRes = await withResolver.server.app.request('/v1/quotes/estimate', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Kinetik-Tenant': TENANT,
      },
      body: JSON.stringify({
        productSlug: 'metroride-standard',
        inputs: { origin: PICKUP, destination: DROPOFF, vehicleTier: 'standard' },
        metrics: { distanceKm: 0 },
      }),
    });
    const ignoredOverrideBody = (await ignoredOverrideRes.json()) as EstimateEnvelope;
    expect(ignoredOverrideRes.status).toBe(200);
    expect(ignoredOverrideBody.data?.estimate.totalMinor).toBe(1500); // 500 + 5 * 200 (client 0 ignored)
  });

  it('returns 422 QUOTE_INELIGIBLE on eligibility rejections and blocks non-default ruleset overrides', async () => {
    const { server } = await createEstimateEnv({
      resolvePricingContext: () => ({
        metrics: { distanceKm: 2 },
        environment: { geofences: { downtown: GEOFENCE } },
      }),
    });

    const ineligibleRes = await server.app.request('/v1/quotes/estimate', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Kinetik-Tenant': TENANT,
      },
      body: JSON.stringify({
        productSlug: 'metroride-standard',
        inputs: { origin: OUTSIDE, destination: DROPOFF, vehicleTier: 'standard' },
      }),
    });
    const ineligibleBody = (await ineligibleRes.json()) as EstimateEnvelope;
    expect(ineligibleRes.status).toBe(422);
    expect(ineligibleBody.error?.code).toBe('QUOTE_INELIGIBLE');
    expect(ineligibleBody.error?.details?.rejections).toEqual([
      expect.objectContaining({ code: 'OUT_OF_ZONE' }),
    ]);

    const rulesetOverrideRes = await server.app.request('/v1/quotes/estimate', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Kinetik-Tenant': TENANT,
      },
      body: JSON.stringify({
        productSlug: 'metroride-standard',
        ruleSetId: 'rs_staff_free',
        inputs: { origin: PICKUP, destination: DROPOFF, vehicleTier: 'standard' },
      }),
    });
    const rulesetOverrideBody = (await rulesetOverrideRes.json()) as EstimateEnvelope;
    expect(rulesetOverrideRes.status).toBe(403);
    expect(rulesetOverrideBody.error?.code).toBe('RULESET_NOT_ALLOWED');
  });

  it('returns 404 when publicEstimates is disabled', async () => {
    const { server } = await createEstimateEnv({
      publicEstimates: false,
      resolvePricingContext: () => ({
        metrics: { distanceKm: 2 },
        environment: { geofences: { downtown: GEOFENCE } },
      }),
    });

    const unauthRes = await server.app.request('/v1/quotes/estimate', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Kinetik-Tenant': TENANT,
      },
      body: JSON.stringify({
        productSlug: 'metroride-standard',
        inputs: { origin: PICKUP, destination: DROPOFF, vehicleTier: 'standard' },
      }),
    });
    const unauthBody = (await unauthRes.json()) as EstimateEnvelope;
    expect(unauthRes.status).toBe(404);
    expect(unauthBody.error?.code).toBe('NOT_FOUND');

    const authRes = await server.app.request('/v1/quotes/estimate', {
      method: 'POST',
      headers: {
        Authorization: 'Bearer alice',
        'Content-Type': 'application/json',
        'X-Kinetik-Tenant': TENANT,
      },
      body: JSON.stringify({
        productSlug: 'metroride-standard',
        inputs: { origin: PICKUP, destination: DROPOFF, vehicleTier: 'standard' },
      }),
    });
    expect(authRes.status).toBe(404);
  });
});

describe('publicCatalog: GET /v1/catalog/products/:slug without sign-in (rideshare-test-5 #145)', () => {
  const PUBLIC_PRODUCT = {
    id: 'prod_ride',
    tenantId: TENANT,
    slug: 'metroride-standard',
    name: 'MetroRide Standard',
    archetype: 'on_demand_service',
    baseCurrency: 'USD',
    inputSchema: rideProduct.inputSchema,
    fulfillmentConfig: {
      requiresOriginDestination: true,
      serviceTiers: [
        { code: 'standard', label: 'Standard', capacity: 4 },
        { code: 'xl', label: 'XL', capacity: 6 },
      ],
    },
  };

  async function seedInternals(storage: Awaited<ReturnType<typeof createEstimateEnv>>['storage']) {
    await storage.saveProduct(
      TENANT,
      validateProduct({
        ...rideProduct,
        description: undefined,
        defaultWorkflowId: 'wf_secret',
        metadata: { internalNote: 'margin 40%' },
        updatedBy: 'u_admin',
        updatedAt: '2026-12-22T08:00:00Z',
        fulfillmentConfig: {
          ...rideProduct.fulfillmentConfig,
          serviceTiers: [
            { code: 'standard', label: 'Standard', capacity: 4, metadata: { costCenter: 'cc_1' } },
            { code: 'xl', label: 'XL', capacity: 6 },
          ],
          cancellationPolicy: { freeWindowSeconds: 120, feeMinor: 500 },
        },
      }),
      { allowAutoIncrement: true },
    );
  }

  it('stays 401 without credentials by default', async () => {
    const { server } = await createEstimateEnv();
    const res = await server.app.request('/v1/catalog/products/metroride-standard', {
      headers: { 'X-Kinetik-Tenant': TENANT },
    });
    expect(res.status).toBe(401);
  });

  it('returns only the public parts of a product to anonymous callers when enabled', async () => {
    const { server, storage } = await createEstimateEnv({ publicCatalog: true });
    await seedInternals(storage);

    const res = await server.app.request('/v1/catalog/products/metroride-standard', {
      headers: { 'X-Kinetik-Tenant': TENANT },
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { ok: boolean; data: Record<string, unknown> };
    expect(body).toEqual({
      ok: true,
      data: { product: PUBLIC_PRODUCT, workflow: null, inventory: null },
    });
    const raw = JSON.stringify(body);
    for (const secret of [
      'wf_secret',
      'rs_ride',
      'margin',
      'cc_1',
      'cancellationPolicy',
      'updatedBy',
      'requiresOperatorMatch',
      '"version"',
    ]) {
      expect(raw, `must not expose ${secret}`).not.toContain(secret);
    }
  });

  it('resolves the tenant from the header, ?tenantId= or a default, and answers 400 MISSING_TENANT otherwise', async () => {
    const { server } = await createEstimateEnv({ publicCatalog: true });
    const viaQuery = await server.app.request(
      `/v1/catalog/products/metroride-standard?tenantId=${TENANT}`,
    );
    expect(viaQuery.status).toBe(200);

    const missing = await server.app.request('/v1/catalog/products/metroride-standard');
    expect(missing.status).toBe(400);
    expect(((await missing.json()) as { error: { code: string } }).error.code).toBe(
      'MISSING_TENANT',
    );

    const otherTenant = await server.app.request('/v1/catalog/products/metroride-standard', {
      headers: { 'X-Kinetik-Tenant': 'tnt_unknown' },
    });
    expect(otherTenant.status).toBe(404);

    const { server: withDefault } = await createEstimateEnv({
      publicCatalog: { defaultTenantId: TENANT },
    });
    expect((await withDefault.app.request('/v1/catalog/products/metroride-standard')).status).toBe(
      200,
    );

    const { server: sharedDefault } = await createEstimateEnv({
      publicCatalog: true,
      publicEstimates: { defaultTenantId: TENANT },
    });
    expect(
      (await sharedDefault.app.request('/v1/catalog/products/metroride-standard')).status,
    ).toBe(200);
  });

  it('hides inactive and unknown products and keeps every other route behind auth', async () => {
    const { server, storage } = await createEstimateEnv({ publicCatalog: true });
    await storage.saveProduct(
      TENANT,
      validateProduct({ ...rideProduct, id: 'prod_off', slug: 'retired', active: false }),
    );
    for (const slug of ['retired', 'nope']) {
      const res = await server.app.request(`/v1/catalog/products/${slug}`, {
        headers: { 'X-Kinetik-Tenant': TENANT },
      });
      expect(res.status).toBe(404);
      expect(((await res.json()) as { error: { code: string } }).error.code).toBe(
        'PRODUCT_NOT_FOUND',
      );
    }
    for (const [method, path] of [
      ['GET', '/v1/admin/products'],
      ['GET', '/v1/checkout/sessions'],
      ['POST', '/v1/catalog/products/metroride-standard'],
      ['GET', '/v1/catalog/products'],
    ] as const) {
      const res = await server.app.request(path, {
        method,
        headers: { 'X-Kinetik-Tenant': TENANT },
      });
      expect([401, 404], `${method} ${path}`).toContain(res.status);
      expect(res.status === 404 && path.startsWith('/v1/admin')).toBe(false);
    }
    expect(
      (
        await server.app.request('/v1/admin/products', {
          headers: { 'X-Kinetik-Tenant': TENANT },
        })
      ).status,
    ).toBe(401);
  });

  it('keeps the full authenticated response and still answers 401 for a bad token', async () => {
    const { server, storage } = await createEstimateEnv({ publicCatalog: true });
    await seedInternals(storage);

    const signedIn = await server.app.request('/v1/catalog/products/metroride-standard', {
      headers: { Authorization: 'Bearer alice' },
    });
    expect(signedIn.status).toBe(200);
    const full = (
      (await signedIn.json()) as {
        data: { product: Record<string, unknown>; workflow: unknown; inventory: unknown };
      }
    ).data;
    expect(full.product.defaultRuleSetId).toBe('rs_ride');
    expect(full.product.defaultWorkflowId).toBe('wf_secret');
    expect(full.product.metadata).toEqual({ internalNote: 'margin 40%' });
    expect(Object.keys(full)).toEqual(['product', 'workflow', 'inventory']);

    const badToken = await server.app.request('/v1/catalog/products/metroride-standard', {
      headers: { Authorization: 'Bearer expired', 'X-Kinetik-Tenant': TENANT },
    });
    expect(badToken.status).toBe(401);
  });
});
