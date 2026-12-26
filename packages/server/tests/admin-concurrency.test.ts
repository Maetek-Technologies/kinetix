import type { CheckoutWorkflow, Product, RuleSet } from '@maetek/kinetik-core';
import { describe, expect, it } from 'vitest';
import { TENANT, setup } from './harness';

async function adminPost(
  app: Awaited<ReturnType<typeof setup>>['server']['app'],
  path: string,
  body: Record<string, unknown>,
  headers: Record<string, string> = {},
) {
  const res = await app.request(path, {
    method: 'POST',
    headers: {
      Authorization: 'admin',
      'Content-Type': 'application/json',
      ...headers,
    },
    body: JSON.stringify(body),
  });
  return {
    status: res.status,
    etag: res.headers.get('ETag'),
    body: (await res.json()) as {
      ok: boolean;
      data?: Record<string, unknown>;
      error?: { code: string; message: string; details?: Record<string, unknown> };
    },
  };
}

async function adminGet(
  app: Awaited<ReturnType<typeof setup>>['server']['app'],
  path: string,
  authHeader = 'admin',
) {
  const res = await app.request(path, {
    method: 'GET',
    headers: {
      Authorization: authHeader,
    },
  });
  return {
    status: res.status,
    etag: res.headers.get('ETag'),
    body: (await res.json()) as {
      ok: boolean;
      data?: Record<string, unknown>;
      error?: { code: string; message: string; details?: Record<string, unknown> };
    },
  };
}

describe('admin optimistic concurrency', () => {
  it('prevents two admins from silently overwriting pricing rules via If-Match or stale version', async () => {
    const t = await setup();
    const initial = (await t.storage.getRuleSetById(TENANT, 'default')) as RuleSet;
    expect(initial.version).toBe(1);

    // Re-posting identical content at v1 stays idempotent and returns ETag: "1"
    const same = await adminPost(t.server.app, '/v1/admin/rulesets', initial);
    expect(same.status).toBe(201);
    expect(same.etag).toBe('"1"');
    expect((same.body.data?.ruleSet as RuleSet).version).toBe(1);

    const makeUpdatedRules = (amountMinor: number) => [
      {
        ...initial.rules[0],
        actions: [{ type: 'add_fixed', code: 'ITEM', label: 'Item', amountMinor }],
      },
    ];

    // Admin A publishes v2 using If-Match: "1"
    const adminA = await adminPost(
      t.server.app,
      '/v1/admin/rulesets',
      { ...initial, rules: makeUpdatedRules(15_000) },
      { 'If-Match': '"1"' },
    );
    expect(adminA.status).toBe(201);
    expect(adminA.etag).toBe('"2"');
    expect((adminA.body.data?.ruleSet as RuleSet).version).toBe(2);

    // Admin B with stale If-Match: "1" gets 409 VERSION_CONFLICT
    const adminBIfMatch = await adminPost(
      t.server.app,
      '/v1/admin/rulesets',
      { ...initial, rules: makeUpdatedRules(9_000) },
      { 'If-Match': '"1"' },
    );
    expect(adminBIfMatch.status).toBe(409);
    expect(adminBIfMatch.body.error?.code).toBe('VERSION_CONFLICT');

    // Admin B with stale body version: 1 and no If-Match gets 409 VERSION_CONFLICT
    const adminBStaleVersion = await adminPost(t.server.app, '/v1/admin/rulesets', {
      ...initial,
      version: 1,
      rules: makeUpdatedRules(9_000),
    });
    expect(adminBStaleVersion.status).toBe(409);
    expect(adminBStaleVersion.body.error?.code).toBe('VERSION_CONFLICT');

    // Admin B with stale body expectedVersion: 1 gets 409 VERSION_CONFLICT
    const adminBBodyExpected = await adminPost(t.server.app, '/v1/admin/rulesets', {
      ...initial,
      expectedVersion: 1,
      rules: makeUpdatedRules(9_000),
    });
    expect(adminBBodyExpected.status).toBe(409);
    expect(adminBBodyExpected.body.error?.code).toBe('VERSION_CONFLICT');

    // Weak ETag W/"2" and unquoted "3" are both accepted cleanly
    const weakUpdate = await adminPost(
      t.server.app,
      '/v1/admin/rulesets',
      { ...initial, rules: makeUpdatedRules(16_000) },
      { 'If-Match': 'W/"2"' },
    );
    expect(weakUpdate.status).toBe(201);
    expect(weakUpdate.etag).toBe('"3"');
    expect((weakUpdate.body.data?.ruleSet as RuleSet).version).toBe(3);

    const unquotedUpdate = await adminPost(
      t.server.app,
      '/v1/admin/rulesets',
      { ...initial, rules: makeUpdatedRules(17_000) },
      { 'If-Match': '3' },
    );
    expect(unquotedUpdate.status).toBe(201);
    expect(unquotedUpdate.etag).toBe('"4"');
    expect((unquotedUpdate.body.data?.ruleSet as RuleSet).version).toBe(4);

    // Opting into allowAutoIncrement: true publishes v5 without bumping version
    const autoInc = await adminPost(t.server.app, '/v1/admin/rulesets', {
      ...initial,
      version: 1,
      allowAutoIncrement: true,
      rules: makeUpdatedRules(18_000),
    });
    expect(autoInc.status).toBe(201);
    expect(autoInc.etag).toBe('"5"');
    expect((autoInc.body.data?.ruleSet as RuleSet).version).toBe(5);
  });

  it('enforces optimistic concurrency and returns ETag on workflows and products', async () => {
    const t = await setup();

    const wf = (await t.storage.getWorkflowById(TENANT, 'checkout')) as CheckoutWorkflow;
    const wfUpdated = await adminPost(
      t.server.app,
      '/v1/admin/workflows',
      { ...wf, name: 'checkout-v2' },
      { 'If-Match': '"1"' },
    );
    expect(wfUpdated.status).toBe(201);
    expect(wfUpdated.etag).toBe('"2"');
    expect((wfUpdated.body.data?.workflow as CheckoutWorkflow).version).toBe(2);

    const wfStale = await adminPost(
      t.server.app,
      '/v1/admin/workflows',
      { ...wf, name: 'checkout-stale' },
      { 'If-Match': '"1"' },
    );
    expect(wfStale.status).toBe(409);
    expect(wfStale.body.error?.code).toBe('VERSION_CONFLICT');

    // Product creation with expectedVersion: null succeeds once, then conflicts
    const newProdPayload = {
      id: 'prod_conc',
      slug: 'conc-item',
      name: 'Conc Item',
      archetype: 'digital',
      baseCurrency: 'USD',
      active: true,
      inputSchema: { type: 'object', properties: {} },
      fulfillmentConfig: { deliveryMethod: 'download' },
      expectedVersion: null,
    };
    const prodCreate = await adminPost(t.server.app, '/v1/admin/products', newProdPayload);
    expect(prodCreate.status).toBe(201);
    expect(prodCreate.etag).toBe('"1"');
    expect((prodCreate.body.data?.product as Product).version).toBe(1);

    const prodDupCreate = await adminPost(t.server.app, '/v1/admin/products', newProdPayload);
    expect(prodDupCreate.status).toBe(409);
    expect(prodDupCreate.body.error?.code).toBe('VERSION_CONFLICT');

    // Identical product save stays idempotent
    const { expectedVersion: _ev, ...prodWithoutExpected } = newProdPayload;
    const prodSame = await adminPost(t.server.app, '/v1/admin/products', prodWithoutExpected);
    expect(prodSame.status).toBe(201);
    expect(prodSame.etag).toBe('"1"');
    expect((prodSame.body.data?.product as Product).version).toBe(1);

    // Update product with If-Match: "1" -> bumps to version 2
    const prodV2 = await adminPost(
      t.server.app,
      '/v1/admin/products',
      { ...prodWithoutExpected, name: 'Conc Item v2' },
      { 'If-Match': '"1"' },
    );
    expect(prodV2.status).toBe(201);
    expect(prodV2.etag).toBe('"2"');
    expect((prodV2.body.data?.product as Product).version).toBe(2);

    // Stale product update with If-Match: "1" or stale version fails with 409
    const prodStaleIfMatch = await adminPost(
      t.server.app,
      '/v1/admin/products',
      { ...prodWithoutExpected, name: 'Conc Item stale' },
      { 'If-Match': '"1"' },
    );
    expect(prodStaleIfMatch.status).toBe(409);
    expect(prodStaleIfMatch.body.error?.code).toBe('VERSION_CONFLICT');

    const prodStaleBody = await adminPost(t.server.app, '/v1/admin/products', {
      ...prodWithoutExpected,
      name: 'Conc Item stale body',
    });
    expect(prodStaleBody.status).toBe(409);
    expect(prodStaleBody.body.error?.code).toBe('VERSION_CONFLICT');
  });

  it('rejects malformed If-Match headers and disagreeing If-Match / body.expectedVersion with 400', async () => {
    const t = await setup();
    const initial = (await t.storage.getRuleSetById(TENANT, 'default')) as RuleSet;

    for (const badHeader of ['"abc"', '""', '"-1"', '"1.5"', '*']) {
      const res = await adminPost(t.server.app, '/v1/admin/rulesets', initial, {
        'If-Match': badHeader,
      });
      expect(res.status, `If-Match: ${badHeader}`).toBe(400);
      expect(res.body.error?.code).toBe('INVALID_HEADER');
    }

    const disagree = await adminPost(
      t.server.app,
      '/v1/admin/rulesets',
      { ...initial, expectedVersion: 2 },
      { 'If-Match': '"1"' },
    );
    expect(disagree.status).toBe(400);

    const disagreeNull = await adminPost(
      t.server.app,
      '/v1/admin/rulesets',
      { ...initial, expectedVersion: null },
      { 'If-Match': '"1"' },
    );
    expect(disagreeNull.status).toBe(400);

    // Agreeing header and body succeed
    const agree = await adminPost(
      t.server.app,
      '/v1/admin/rulesets',
      { ...initial, name: 'Agreed', expectedVersion: 1 },
      { 'If-Match': '"1"' },
    );
    expect(agree.status).toBe(201);
    expect(agree.etag).toBe('"2"');
  });

  it('lists and retrieves ruleset and workflow version history with admin-only access and validation', async () => {
    const t = await setup();
    const rsV1 = (await t.storage.getRuleSetById(TENANT, 'default')) as RuleSet;
    const wfV1 = (await t.storage.getWorkflowById(TENANT, 'checkout')) as CheckoutWorkflow;

    const rsV2Res = await adminPost(
      t.server.app,
      '/v1/admin/rulesets',
      { ...rsV1, name: 'Default v2' },
      { 'If-Match': '"1"' },
    );
    expect(rsV2Res.status).toBe(201);
    const rsV3Res = await adminPost(
      t.server.app,
      '/v1/admin/rulesets',
      { ...rsV1, name: 'Default v3' },
      { 'If-Match': '"2"' },
    );
    expect(rsV3Res.status).toBe(201);

    const wfV2Res = await adminPost(
      t.server.app,
      '/v1/admin/workflows',
      { ...wfV1, name: 'Checkout v2' },
      { 'If-Match': '"1"' },
    );
    expect(wfV2Res.status).toBe(201);
    const wfV3Res = await adminPost(
      t.server.app,
      '/v1/admin/workflows',
      { ...wfV1, name: 'Checkout v3' },
      { 'If-Match': '"2"' },
    );
    expect(wfV3Res.status).toBe(201);

    // List versions newest first ([v3, v2, v1])
    const rsList = await adminGet(t.server.app, '/v1/admin/rulesets/default/versions');
    expect(rsList.status).toBe(200);
    const rsVersions = rsList.body.data?.versions as RuleSet[];
    expect(rsVersions.map((v) => v.version)).toEqual([3, 2, 1]);
    expect(rsVersions.map((v) => v.name)).toEqual(['Default v3', 'Default v2', rsV1.name]);

    const wfList = await adminGet(t.server.app, '/v1/admin/workflows/checkout/versions');
    expect(wfList.status).toBe(200);
    const wfVersions = wfList.body.data?.versions as CheckoutWorkflow[];
    expect(wfVersions.map((v) => v.version)).toEqual([3, 2, 1]);
    expect(wfVersions.map((v) => v.name)).toEqual(['Checkout v3', 'Checkout v2', wfV1.name]);

    // Specific version snapshots
    const rsOne = await adminGet(t.server.app, '/v1/admin/rulesets/default/versions/1');
    expect(rsOne.status).toBe(200);
    expect((rsOne.body.data?.ruleSet as RuleSet).version).toBe(1);
    expect((rsOne.body.data?.ruleSet as RuleSet).name).toBe(rsV1.name);

    const rsTwo = await adminGet(t.server.app, '/v1/admin/rulesets/default/versions/2');
    expect(rsTwo.status).toBe(200);
    expect((rsTwo.body.data?.ruleSet as RuleSet).version).toBe(2);
    expect((rsTwo.body.data?.ruleSet as RuleSet).name).toBe('Default v2');

    const wfOne = await adminGet(t.server.app, '/v1/admin/workflows/checkout/versions/1');
    expect(wfOne.status).toBe(200);
    expect((wfOne.body.data?.workflow as CheckoutWorkflow).version).toBe(1);
    expect((wfOne.body.data?.workflow as CheckoutWorkflow).name).toBe(wfV1.name);

    const wfThree = await adminGet(t.server.app, '/v1/admin/workflows/checkout/versions/3');
    expect(wfThree.status).toBe(200);
    expect((wfThree.body.data?.workflow as CheckoutWorkflow).version).toBe(3);
    expect((wfThree.body.data?.workflow as CheckoutWorkflow).name).toBe('Checkout v3');

    // 404 for unknown definition IDs and missing version numbers
    expect((await adminGet(t.server.app, '/v1/admin/rulesets/missing/versions')).status).toBe(404);
    expect((await adminGet(t.server.app, '/v1/admin/rulesets/missing/versions/1')).status).toBe(
      404,
    );
    expect((await adminGet(t.server.app, '/v1/admin/rulesets/default/versions/99')).status).toBe(
      404,
    );
    expect((await adminGet(t.server.app, '/v1/admin/workflows/missing/versions')).status).toBe(404);
    expect((await adminGet(t.server.app, '/v1/admin/workflows/missing/versions/1')).status).toBe(
      404,
    );
    expect((await adminGet(t.server.app, '/v1/admin/workflows/checkout/versions/99')).status).toBe(
      404,
    );

    // 400 INVALID_VERSION for non-positive-integer :version
    for (const badVersion of ['0', '-1', '1.5', 'abc']) {
      const rsBad = await adminGet(
        t.server.app,
        `/v1/admin/rulesets/default/versions/${badVersion}`,
      );
      expect(rsBad.status, `ruleset version ${badVersion}`).toBe(400);
      expect(rsBad.body.error?.code).toBe('INVALID_VERSION');

      const wfBad = await adminGet(
        t.server.app,
        `/v1/admin/workflows/checkout/versions/${badVersion}`,
      );
      expect(wfBad.status, `workflow version ${badVersion}`).toBe(400);
      expect(wfBad.body.error?.code).toBe('INVALID_VERSION');
    }

    // 403 for non-admin callers on all 4 endpoints
    for (const caller of ['alice', 'driver']) {
      expect(
        (await adminGet(t.server.app, '/v1/admin/rulesets/default/versions', caller)).status,
      ).toBe(403);
      expect(
        (await adminGet(t.server.app, '/v1/admin/rulesets/default/versions/1', caller)).status,
      ).toBe(403);
      expect(
        (await adminGet(t.server.app, '/v1/admin/workflows/checkout/versions', caller)).status,
      ).toBe(403);
      expect(
        (await adminGet(t.server.app, '/v1/admin/workflows/checkout/versions/1', caller)).status,
      ).toBe(403);
    }
  });

  it('stamps server-recorded audit metadata, overwrites client-forged values, and ignores audit fields on idempotent resaves', async () => {
    const t = await setup({
      config: {
        auth: {
          verifyRequest: (req) => {
            const token = req.headers.get('Authorization');
            if (token === 'adminA') {
              return { userId: 'usr_admin_a', role: 'admin', tenantId: TENANT };
            }
            if (token === 'adminB') {
              return { userId: 'usr_admin_b', role: 'admin', tenantId: TENANT };
            }
            return null;
          },
        },
      },
    });

    const baseRs = (await t.storage.getRuleSetById(TENANT, 'default')) as RuleSet;
    const baseWf = (await t.storage.getWorkflowById(TENANT, 'checkout')) as CheckoutWorkflow;

    // 1. Ruleset created with forged audit metadata (including non-string/cross-type fields)
    const rsPayload = {
      ...baseRs,
      id: 'audited_rs',
      name: 'Audited Rules',
      createdAt: '1999-01-01T00:00:00.000Z',
      createdBy: 'forged_user',
      updatedAt: 12345,
      updatedBy: 'forged_updater',
    };
    const rsCreate = await adminPost(t.server.app, '/v1/admin/rulesets', rsPayload, {
      Authorization: 'adminA',
    });
    expect(rsCreate.status).toBe(201);
    const createdRs = rsCreate.body.data?.ruleSet as RuleSet;
    expect(createdRs.version).toBe(1);
    expect(createdRs.createdAt).toBe('2026-12-22T08:00:00.000Z');
    expect(createdRs.createdBy).toBe('usr_admin_a');

    // 2. Workflow created with forged audit metadata
    const wfPayload = {
      ...baseWf,
      id: 'audited_wf',
      name: 'Audited Workflow',
      createdAt: '1999-01-01T00:00:00.000Z',
      createdBy: 'forged_user',
      updatedAt: '1999-01-01T00:00:00.000Z',
      updatedBy: 'forged_updater',
    };
    const wfCreate = await adminPost(t.server.app, '/v1/admin/workflows', wfPayload, {
      Authorization: 'adminA',
    });
    expect(wfCreate.status).toBe(201);
    const createdWf = wfCreate.body.data?.workflow as CheckoutWorkflow;
    expect(createdWf.version).toBe(1);
    expect(createdWf.createdAt).toBe('2026-12-22T08:00:00.000Z');
    expect(createdWf.createdBy).toBe('usr_admin_a');

    // 3. Product created with forged audit metadata
    const prodPayload = {
      id: 'audited_prod',
      slug: 'audited-prod',
      name: 'Audited Product',
      archetype: 'digital',
      baseCurrency: 'USD',
      active: true,
      inputSchema: { type: 'object', properties: {} },
      fulfillmentConfig: { deliveryMethod: 'download' },
      updatedAt: '1999-01-01T00:00:00.000Z',
      updatedBy: 'forged_user',
      createdAt: 99999,
      createdBy: 'forged_creator',
    };
    const prodCreate = await adminPost(t.server.app, '/v1/admin/products', prodPayload, {
      Authorization: 'adminA',
    });
    expect(prodCreate.status).toBe(201);
    const createdProd = prodCreate.body.data?.product as Product;
    expect(createdProd.version).toBe(1);
    expect(createdProd.updatedAt).toBe('2026-12-22T08:00:00.000Z');
    expect(createdProd.updatedBy).toBe('usr_admin_a');

    // 4. Advance clock and have a different admin re-save identical definitions
    t.advance(3600);

    const rsResave = await adminPost(
      t.server.app,
      '/v1/admin/rulesets',
      { ...rsPayload, createdAt: '2099-01-01T00:00:00.000Z', createdBy: 'another_forger' },
      { Authorization: 'adminB' },
    );
    expect(rsResave.status).toBe(201);
    expect(rsResave.etag).toBe('"1"');
    const resavedRs = rsResave.body.data?.ruleSet as RuleSet;
    expect(resavedRs.version).toBe(1);
    expect(resavedRs.createdAt).toBe('2026-12-22T08:00:00.000Z');
    expect(resavedRs.createdBy).toBe('usr_admin_a');

    const wfResave = await adminPost(t.server.app, '/v1/admin/workflows', wfPayload, {
      Authorization: 'adminB',
    });
    expect(wfResave.status).toBe(201);
    expect((wfResave.body.data?.workflow as CheckoutWorkflow).version).toBe(1);
    expect((wfResave.body.data?.workflow as CheckoutWorkflow).createdAt).toBe(
      '2026-12-22T08:00:00.000Z',
    );
    expect((wfResave.body.data?.workflow as CheckoutWorkflow).createdBy).toBe('usr_admin_a');

    const prodResave = await adminPost(t.server.app, '/v1/admin/products', prodPayload, {
      Authorization: 'adminB',
    });
    expect(prodResave.status).toBe(201);
    expect((prodResave.body.data?.product as Product).version).toBe(1);
    expect((prodResave.body.data?.product as Product).updatedAt).toBe('2026-12-22T08:00:00.000Z');
    expect((prodResave.body.data?.product as Product).updatedBy).toBe('usr_admin_a');

    // 5. Real updates by adminB record adminB and the new timestamp as v2
    const rsUpdate = await adminPost(
      t.server.app,
      '/v1/admin/rulesets',
      { ...rsPayload, name: 'Audited Rules v2' },
      { Authorization: 'adminB', 'If-Match': '"1"' },
    );
    expect(rsUpdate.status).toBe(201);
    expect((rsUpdate.body.data?.ruleSet as RuleSet).version).toBe(2);
    expect((rsUpdate.body.data?.ruleSet as RuleSet).createdAt).toBe('2026-12-22T09:00:00.000Z');
    expect((rsUpdate.body.data?.ruleSet as RuleSet).createdBy).toBe('usr_admin_b');

    const wfUpdate = await adminPost(
      t.server.app,
      '/v1/admin/workflows',
      { ...wfPayload, name: 'Audited Workflow v2' },
      { Authorization: 'adminB', 'If-Match': '"1"' },
    );
    expect(wfUpdate.status).toBe(201);

    const prodUpdate = await adminPost(
      t.server.app,
      '/v1/admin/products',
      { ...prodPayload, name: 'Audited Product v2' },
      { Authorization: 'adminB', 'If-Match': '"1"' },
    );
    expect(prodUpdate.status).toBe(201);
    expect((prodUpdate.body.data?.product as Product).updatedAt).toBe('2026-12-22T09:00:00.000Z');
    expect((prodUpdate.body.data?.product as Product).updatedBy).toBe('usr_admin_b');

    // 6. Version list endpoints return createdAt and createdBy for every version
    const rsVersionsRes = await adminGet(
      t.server.app,
      '/v1/admin/rulesets/audited_rs/versions',
      'adminA',
    );
    expect(rsVersionsRes.status).toBe(200);
    const rsVersions = rsVersionsRes.body.data?.versions as RuleSet[];
    expect(rsVersions).toHaveLength(2);
    expect(rsVersions[0]).toMatchObject({
      version: 2,
      createdAt: '2026-12-22T09:00:00.000Z',
      createdBy: 'usr_admin_b',
    });
    expect(rsVersions[1]).toMatchObject({
      version: 1,
      createdAt: '2026-12-22T08:00:00.000Z',
      createdBy: 'usr_admin_a',
    });

    const wfVersionsRes = await adminGet(
      t.server.app,
      '/v1/admin/workflows/audited_wf/versions',
      'adminA',
    );
    expect(wfVersionsRes.status).toBe(200);
    const wfVersions = wfVersionsRes.body.data?.versions as CheckoutWorkflow[];
    expect(wfVersions).toHaveLength(2);
    expect(wfVersions[0]).toMatchObject({
      version: 2,
      createdAt: '2026-12-22T09:00:00.000Z',
      createdBy: 'usr_admin_b',
    });
    expect(wfVersions[1]).toMatchObject({
      version: 1,
      createdAt: '2026-12-22T08:00:00.000Z',
      createdBy: 'usr_admin_a',
    });
  });

  it('publishes multi-artifact bundles atomically via POST /v1/admin/definitions/publish and enforces admin RBAC and tenant scoping', async () => {
    const t = await setup({
      config: {
        auth: {
          verifyRequest: (req) => {
            const token = req.headers.get('Authorization');
            if (token === 'adminA')
              return { userId: 'usr_admin_a', role: 'admin', tenantId: TENANT };
            if (token === 'alice')
              return { userId: 'usr_alice', role: 'customer', tenantId: TENANT };
            if (token === 'driver')
              return { userId: 'usr_driver', role: 'operator', tenantId: TENANT };
            if (token === 'auditor')
              return { userId: 'usr_auditor', role: 'auditor', tenantId: TENANT };
            return null;
          },
        },
      },
    });

    const prod = (await t.storage.getProductById(TENANT, 'shoe')) as Product;
    const rs = (await t.storage.getRuleSetById(TENANT, 'default')) as RuleSet;
    const wf = (await t.storage.getWorkflowById(TENANT, 'checkout')) as CheckoutWorkflow;

    // Non-admin roles receive 403
    for (const token of ['alice', 'driver', 'auditor']) {
      const denied = await adminPost(
        t.server.app,
        '/v1/admin/definitions/publish',
        { products: [{ product: prod, options: { expectedVersion: 1 } }] },
        { Authorization: token },
      );
      expect(denied.status, `expected 403 for ${token}`).toBe(403);
      expect(denied.body.error?.code).toBe('ADMIN_REQUIRED');
    }

    // Invalid bundle payload shapes return 400
    const badShape = await adminPost(
      t.server.app,
      '/v1/admin/definitions/publish',
      { products: 'not-an-array' },
      { Authorization: 'adminA' },
    );
    expect(badShape.status).toBe(400);

    // Invalid artifact fails validation before any write runs
    const badProd = await adminPost(
      t.server.app,
      '/v1/admin/definitions/publish',
      {
        products: [
          { product: { ...prod, baseCurrency: 'INVALID' }, options: { expectedVersion: 1 } },
        ],
        ruleSet: { ruleSet: { ...rs, name: 'Should Not Write' }, options: { expectedVersion: 1 } },
      },
      { Authorization: 'adminA' },
    );
    expect(badProd.status).toBe(422);
    expect((await t.storage.getRuleSetById(TENANT, 'default'))?.version).toBe(1);

    // Happy path: stamps tenantId, updatedBy/createdBy, ignores client-forged metadata
    const ok = await adminPost(
      t.server.app,
      '/v1/admin/definitions/publish',
      {
        products: [
          {
            product: {
              ...prod,
              tenantId: 'spoofed_tenant',
              name: 'Bundle Product v2',
              updatedAt: '1999-01-01T00:00:00.000Z',
              updatedBy: 'forged',
            },
            options: { expectedVersion: 1 },
          },
        ],
        ruleSet: {
          ruleSet: {
            ...rs,
            tenantId: 'spoofed_tenant',
            name: 'Bundle RuleSet v2',
            createdAt: '1999-01-01T00:00:00.000Z',
            createdBy: 'forged',
          },
          options: { expectedVersion: 1 },
        },
        workflow: {
          workflow: {
            ...wf,
            tenantId: 'spoofed_tenant',
            name: 'Bundle Workflow v2',
            createdAt: '1999-01-01T00:00:00.000Z',
            createdBy: 'forged',
          },
          options: { expectedVersion: 1 },
        },
      },
      { Authorization: 'adminA' },
    );
    expect(ok.status).toBe(200);
    const okData = ok.body.data as {
      products: Product[];
      ruleSet: RuleSet;
      workflow: CheckoutWorkflow;
    };
    expect(okData.products[0]).toMatchObject({
      tenantId: TENANT,
      version: 2,
      name: 'Bundle Product v2',
      updatedBy: 'usr_admin_a',
      updatedAt: '2026-12-22T08:00:00.000Z',
    });
    expect(okData.ruleSet).toMatchObject({
      tenantId: TENANT,
      version: 2,
      name: 'Bundle RuleSet v2',
      createdBy: 'usr_admin_a',
      createdAt: '2026-12-22T08:00:00.000Z',
    });
    expect(okData.workflow).toMatchObject({
      tenantId: TENANT,
      version: 2,
      name: 'Bundle Workflow v2',
      createdBy: 'usr_admin_a',
      createdAt: '2026-12-22T08:00:00.000Z',
    });

    // Stale RuleSet rolls back Product update atomically and names conflicting artifact
    const conflictRs = await adminPost(
      t.server.app,
      '/v1/admin/definitions/publish',
      {
        products: [
          { product: { ...prod, name: 'Should Rollback' }, options: { expectedVersion: 2 } },
        ],
        ruleSet: { ruleSet: { ...rs, name: 'Stale RS' }, options: { expectedVersion: 1 } },
        workflow: {
          workflow: { ...wf, name: 'Should Rollback WF' },
          options: { expectedVersion: 2 },
        },
      },
      { Authorization: 'adminA' },
    );
    expect(conflictRs.status).toBe(409);
    expect(conflictRs.body.error?.code).toBe('VERSION_CONFLICT');
    expect(conflictRs.body.error?.details).toMatchObject({
      artifactKind: 'ruleSet',
      artifactId: 'default',
    });
    expect((await t.storage.getProductById(TENANT, 'shoe'))?.version).toBe(2);
    expect((await t.storage.getProductById(TENANT, 'shoe'))?.name).toBe('Bundle Product v2');
    expect((await t.storage.getWorkflowById(TENANT, 'checkout'))?.version).toBe(2);

    // Stale Workflow rolls back Product and RuleSet updates atomically
    const conflictWf = await adminPost(
      t.server.app,
      '/v1/admin/definitions/publish',
      {
        products: [
          { product: { ...prod, name: 'Should Rollback 2' }, options: { expectedVersion: 2 } },
        ],
        ruleSet: {
          ruleSet: { ...rs, name: 'Should Rollback RS 2' },
          options: { expectedVersion: 2 },
        },
        workflow: { workflow: { ...wf, name: 'Stale WF' }, options: { expectedVersion: 1 } },
      },
      { Authorization: 'adminA' },
    );
    expect(conflictWf.status).toBe(409);
    expect(conflictWf.body.error?.code).toBe('VERSION_CONFLICT');
    expect(conflictWf.body.error?.details).toMatchObject({
      artifactKind: 'workflow',
      artifactId: 'checkout',
    });
    expect((await t.storage.getProductById(TENANT, 'shoe'))?.version).toBe(2);
    expect((await t.storage.getRuleSetById(TENANT, 'default'))?.version).toBe(2);
  });

  it('falls back to sequential saves on custom storage adapters without publishDefinitions and reports alreadyPublished on failure', async () => {
    const base = await setup();
    const { publishDefinitions: _omit, ...legacyStorage } = base.storage as typeof base.storage & {
      publishDefinitions?: unknown;
    };
    const boundStorage = Object.assign(
      Object.create(Object.getPrototypeOf(base.storage)),
      legacyStorage,
      {
        publishDefinitions: undefined,
      },
    );
    const t = await setup({ config: { storage: boundStorage } });
    // Re-seed onto base.storage directly so boundStorage sees the data
    const prod = (await base.storage.getProductById(TENANT, 'shoe')) as Product;
    const rs = (await base.storage.getRuleSetById(TENANT, 'default')) as RuleSet;
    const wf = (await base.storage.getWorkflowById(TENANT, 'checkout')) as CheckoutWorkflow;
    await base.storage.saveRuleSet(TENANT, { ...rs, name: 'RS v2' }, { expectedVersion: 1 });

    const res = await adminPost(t.server.app, '/v1/admin/definitions/publish', {
      products: [{ product: { ...prod, name: 'Prod v2' }, options: { expectedVersion: 1 } }],
      ruleSet: { ruleSet: { ...rs, name: 'Stale RS' }, options: { expectedVersion: 1 } },
      workflow: { workflow: { ...wf, name: 'WF v2' }, options: { expectedVersion: 1 } },
    });
    expect(res.status).toBe(409);
    expect(res.body.error?.code).toBe('VERSION_CONFLICT');
    expect(res.body.error?.message).toContain('Already published: Product (shoe v2).');
    expect(res.body.error?.details).toMatchObject({
      artifactKind: 'ruleSet',
      artifactId: 'default',
      alreadyPublished: ['Product (shoe v2)'],
    });
    expect((await base.storage.getProductById(TENANT, 'shoe'))?.version).toBe(2);
    expect((await base.storage.getWorkflowById(TENANT, 'checkout'))?.version).toBe(1);
  });
});

describe('session metadata tags racing a transition (rideshare-test-5 #139)', () => {
  const patchTag = (t: Awaited<ReturnType<typeof setup>>, sessionId: string, tag: string) =>
    t.call('admin', 'PATCH', `/v1/admin/sessions/${sessionId}/metadata`, {
      metadata: { tag },
    });

  it('refuses a tag with 409 SESSION_TRANSITION_IN_PROGRESS while a charge is running, so the step still commits', async () => {
    let duringCharge: (() => Promise<void>) | null = null;
    const t = await setup({
      wrapPayments: (payments) =>
        new Proxy(payments, {
          get(target, prop, receiver) {
            const value = Reflect.get(target, prop, receiver);
            if (typeof value !== 'function') {
              return value;
            }
            return async (...args: unknown[]) => {
              const hook = duringCharge;
              duringCharge = null;
              await hook?.();
              return (value as (...inner: unknown[]) => unknown).apply(target, args);
            };
          },
        }),
    });
    const session = await t.session();

    let tagStatus = 0;
    let tagCode = '';
    duringCharge = async () => {
      const tagged = await patchTag(t, session.id, 'mid-charge');
      tagStatus = tagged.status;
      tagCode = tagged.body.error.code;
    };

    const paid = await t.send(session.id, 'PAY', { paymentMethodId: 'pm_1' });
    expect(tagStatus).toBe(409);
    expect(tagCode).toBe('SESSION_TRANSITION_IN_PROGRESS');
    expect(paid.status).toBe(200);
    expect(paid.body.data.session.currentState).toBe('Paid');
    expect(t.captured()).toBe(1);

    const stored = await t.storage.getSessionById(TENANT, session.id);
    expect(stored?.pendingTransition).toBeUndefined();
    expect(stored?.metadata).toBeUndefined();

    // Once the step has committed the tag is accepted again.
    const later = await patchTag(t, session.id, 'after');
    expect(later.status).toBe(200);
    expect(later.body.data.session.metadata).toEqual({ tag: 'after' });
  });

  it('refuses a tag while a transition waits for 3-D Secure and leaves the journal untouched', async () => {
    const t = await setup({ requiresAction: () => true });
    const session = await t.session();
    const waiting = await t.send(session.id, 'PAY', { paymentMethodId: 'pm_3ds' });
    expect(waiting.status).toBe(402);
    const before = await t.storage.getSessionById(TENANT, session.id);
    expect(before?.pendingTransition).toBeDefined();

    const tagged = await patchTag(t, session.id, 'while-waiting');
    expect(tagged.status).toBe(409);
    expect(tagged.body.error.code).toBe('SESSION_TRANSITION_IN_PROGRESS');
    expect(await t.storage.getSessionById(TENANT, session.id)).toEqual(before);
  });

  function interceptClaim(
    t: Awaited<ReturnType<typeof setup>>,
    beforeClaim: (claimAttempt: number) => Promise<void>,
  ) {
    const original = t.storage.compareAndSaveSession.bind(t.storage);
    let claims = 0;
    let busy = false;
    t.storage.compareAndSaveSession = async (tenantId, next, expectedRevision, options) => {
      const isClaim =
        !busy && next.pendingTransition?.event === 'PAY' && next.currentState === 'Cart';
      if (isClaim && next.pendingTransition?.nextEffectIndex === 0) {
        claims += 1;
        busy = true;
        try {
          await beforeClaim(claims);
        } finally {
          busy = false;
        }
      }
      return original(tenantId, next, expectedRevision, options);
    };
    return { claims: () => claims };
  }

  it('re-reads and claims again when a tag lands just before the claim, charging exactly once', async () => {
    const t = await setup();
    const session = await t.session();
    const intercepted = interceptClaim(t, async (attempt) => {
      if (attempt === 1) {
        expect((await patchTag(t, session.id, 'just-before')).status).toBe(200);
      }
    });

    const paid = await t.send(session.id, 'PAY', { paymentMethodId: 'pm_1' });
    expect(paid.status).toBe(200);
    expect(intercepted.claims()).toBe(2);
    expect(paid.body.data.session.currentState).toBe('Paid');
    expect(paid.body.data.session.metadata).toEqual({ tag: 'just-before' });
    expect(paid.body.data.session.history.filter((entry) => entry.event === 'PAY')).toHaveLength(1);
    expect(t.captured()).toBe(1);
    expect(t.payments.listIntents(TENANT)).toHaveLength(1);
  });

  it('gives up with 409 SESSION_CONFLICT after a bounded number of claim attempts and charges nothing', async () => {
    const t = await setup();
    const session = await t.session();
    const intercepted = interceptClaim(t, async (attempt) => {
      expect((await patchTag(t, session.id, `tag-${attempt}`)).status).toBe(200);
    });

    const refused = await t.send(session.id, 'PAY', { paymentMethodId: 'pm_1' });
    expect(refused.status).toBe(409);
    expect(refused.body.error.code).toBe('SESSION_CONFLICT');
    expect(intercepted.claims()).toBe(3);
    expect(t.payments.listIntents(TENANT)).toHaveLength(0);
    const stored = await t.storage.getSessionById(TENANT, session.id);
    expect(stored?.currentState).toBe('Cart');
    expect(stored?.pendingTransition).toBeUndefined();
  });

  it('does not retry the claim when a real transition won the race', async () => {
    const t = await setup();
    const session = await t.session();
    const intercepted = interceptClaim(t, async () => {
      expect((await t.send(session.id, 'CANCEL')).status).toBe(200);
    });

    const refused = await t.send(session.id, 'PAY', { paymentMethodId: 'pm_1' });
    expect(refused.status).toBe(409);
    expect(refused.body.error.code).toBe('SESSION_CONFLICT');
    expect(intercepted.claims()).toBe(1);
    expect(t.payments.listIntents(TENANT)).toHaveLength(0);
    expect((await t.storage.getSessionById(TENANT, session.id))?.currentState).toBe('Cancelled');
  });
});
