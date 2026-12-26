import {
  MemoryEventBusAdapter,
  MemoryPaymentAdapter,
  MemoryStorageAdapter,
} from '@maetek/kinetik-adapter-memory';
import {
  type CheckoutSession,
  type KinetikStreamEvent,
  type SessionMetadata,
  type SessionSummaryReport,
  validateProduct,
  validateRuleSet,
} from '@maetek/kinetik-core';
import { describe, expect, it, vi } from 'vitest';
import {
  type KinetikAuthContext,
  type SessionMetadataResolverRequest,
  createKinetikServer,
} from '../src';
import { TENANT, workflow } from './harness';

async function setupMetadataServer(options?: {
  resolveSessionMetadata?: Parameters<typeof createKinetikServer>[0]['resolveSessionMetadata'];
  onError?: Parameters<typeof createKinetikServer>[0]['onError'];
  operatorSessionAccess?: 'assigned_only' | 'tenant_wide';
  advanceClock?: () => string;
}) {
  let tick = 0;
  const now = options?.advanceClock ?? (() => `2026-12-25T12:00:0${tick++}.000Z`);
  const storage = new MemoryStorageAdapter();
  const payments = new MemoryPaymentAdapter();
  const eventBus = new MemoryEventBusAdapter();

  await storage.saveRuleSet(
    TENANT,
    validateRuleSet({
      id: 'rs_1',
      tenantId: TENANT,
      name: 'Standard',
      version: 1,
      currency: 'USD',
      roundingMode: 'half_even',
      rules: [
        {
          id: 'r1',
          name: 'Base',
          phase: 'base_rate',
          priority: 1,
          enabled: true,
          conditions: {},
          actions: [{ type: 'add_fixed', code: 'BASE', label: 'Base', amountMinor: 2500 }],
        },
      ],
    }),
  );

  await storage.saveProduct(
    TENANT,
    validateProduct({
      id: 'prod_ride',
      tenantId: TENANT,
      slug: 'ride',
      name: 'Ride',
      archetype: 'digital',
      baseCurrency: 'USD',
      defaultRuleSetId: 'rs_1',
      defaultWorkflowId: 'wf_1',
      active: true,
      inputSchema: { type: 'object', properties: {} },
      fulfillmentConfig: { deliveryMethod: 'download' },
    }),
  );

  await storage.saveWorkflow(TENANT, workflow('wf_1', [{ type: 'CAPTURE_PAYMENT' }]));

  const users: Record<string, KinetikAuthContext> = {
    admin: { userId: 'u_admin', role: 'admin', tenantId: TENANT },
    auditor: { userId: 'u_auditor', role: 'auditor', tenantId: TENANT },
    operator: { userId: 'u_op', role: 'operator', tenantId: TENANT },
    testCustomer: {
      userId: 'u_test_cust',
      role: 'customer',
      tenantId: TENANT,
      metadata: { isTestAccount: true },
    },
    realCustomer: {
      userId: 'u_real_cust',
      role: 'customer',
      tenantId: TENANT,
    },
  };

  const server = createKinetikServer({
    storage,
    payments,
    eventBus,
    now,
    operatorSessionAccess: options?.operatorSessionAccess,
    resolveSessionMetadata: options?.resolveSessionMetadata,
    onError: options?.onError,
    auth: {
      verifyRequest: (req) => {
        const token = req.headers.get('Authorization')?.replace('Bearer ', '');
        return token ? (users[token] ?? null) : null;
      },
    },
  });

  async function req(
    token: string,
    method: string,
    path: string,
    body?: unknown,
  ): Promise<{ status: number; json: Record<string, unknown> }> {
    const res = await server.app.request(path, {
      method,
      headers: {
        Authorization: `Bearer ${token}`,
        ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    return {
      status: res.status,
      json: (await res.json()) as Record<string, unknown>,
    };
  }

  async function createQuotedSession(token: string, extraBody?: Record<string, unknown>) {
    const q = await req(token, 'POST', '/v1/quotes', { productId: 'prod_ride', inputs: {} });
    expect(q.status).toBe(201);
    const quoteId = (q.json.data as { quote: { id: string } }).quote.id;
    const s = await req(token, 'POST', '/v1/checkout/sessions', {
      quoteId,
      ...extraBody,
    });
    return { quoteId, res: s };
  }

  return { server, storage, eventBus, req, createQuotedSession };
}

describe('resolveSessionMetadata hook & PATCH /v1/admin/sessions/:sessionId/metadata', () => {
  it('tags customer-created sessions via resolveSessionMetadata and filters them via excludeMetadata', async () => {
    const seenRequests: SessionMetadataResolverRequest[] = [];
    const { req, createQuotedSession } = await setupMetadataServer({
      resolveSessionMetadata: async (request) => {
        seenRequests.push(request);
        if (request.auth.metadata?.isTestAccount === true) {
          return { testAccount: true, source: 'hook' };
        }
        return undefined;
      },
    });

    const testRide = await createQuotedSession('testCustomer');
    expect(testRide.res.status).toBe(201);
    const testSession = (testRide.res.json.data as { session: CheckoutSession }).session;
    expect(testSession.metadata).toEqual({ testAccount: true, source: 'hook' });
    expect(seenRequests[0]?.quote?.id).toBe(testRide.quoteId);
    expect(seenRequests[0]?.product.id).toBe('prod_ride');
    expect(seenRequests[0]?.workflow.id).toBe('wf_1');
    expect(seenRequests[0]?.requestedMetadata).toBeUndefined();

    const realRide = await createQuotedSession('realCustomer');
    expect(realRide.res.status).toBe(201);
    const realSession = (realRide.res.json.data as { session: CheckoutSession }).session;
    expect(realSession.metadata).toBeUndefined();

    // Customers still cannot pass body.metadata directly even when hook is configured
    const forbidden = await createQuotedSession('testCustomer', {
      metadata: { testAccount: false },
    });
    expect(forbidden.res.status).toBe(403);
    expect((forbidden.res.json.error as { code: string }).code).toBe('FORBIDDEN');

    // Operators still cannot pass body.metadata directly
    const opForbidden = await req('operator', 'POST', '/v1/checkout/sessions', {
      productId: 'prod_ride',
      metadata: { source: 'op' },
    });
    expect(opForbidden.status).toBe(403);

    // Filter out testAccount rides in list and report endpoints
    const listFiltered = await req(
      'admin',
      'GET',
      '/v1/checkout/sessions?excludeMetadata.testAccount=true',
    );
    expect(listFiltered.status).toBe(200);
    const listedSessions = (listFiltered.json.data as { sessions: CheckoutSession[] }).sessions;
    expect(listedSessions.map((s) => s.id)).toEqual([realSession.id]);

    const reportFiltered = await req(
      'admin',
      'GET',
      '/v1/admin/reports/sessions?excludeMetadata.testAccount=true',
    );
    expect(reportFiltered.status).toBe(200);
    const report = (reportFiltered.json.data as { report: SessionSummaryReport }).report;
    expect(report.count).toBe(1);
    expect(report.byCurrency.USD?.quotedTotalMinor).toBe(2500);

    // Admin caller-supplied metadata overrides hook defaults on conflict
    const adminRide = await createQuotedSession('admin', {
      metadata: { source: 'admin-override', batch: 7 },
    });
    expect(adminRide.res.status).toBe(201);
    expect(seenRequests[2]?.requestedMetadata).toEqual({ source: 'admin-override', batch: 7 });
    // Hook sees caller metadata and returns defaults (simulate returning conflicting key)
    const { createQuotedSession: createConflict } = await setupMetadataServer({
      resolveSessionMetadata: () => ({ testAccount: true, source: 'hook-default' }),
    });
    const adminOverride = await createConflict('admin', {
      metadata: { source: 'caller-wins', tag: 'manual' },
    });
    expect(adminOverride.res.status).toBe(201);
    expect((adminOverride.res.json.data as { session: CheckoutSession }).session.metadata).toEqual({
      testAccount: true,
      source: 'caller-wins',
      tag: 'manual',
    });
  });

  it('invokes resolveSessionMetadata on quoteless sessions and omits empty hook objects', async () => {
    const hook = vi.fn((request: SessionMetadataResolverRequest): SessionMetadata | undefined => {
      if (request.auth.userId === 'u_test_cust') {
        return { testAccount: true };
      }
      return {};
    });
    const { req } = await setupMetadataServer({ resolveSessionMetadata: hook });

    const tagged = await req('testCustomer', 'POST', '/v1/checkout/sessions', {
      productId: 'prod_ride',
    });
    expect(tagged.status).toBe(201);
    expect((tagged.json.data as { session: CheckoutSession }).session.metadata).toEqual({
      testAccount: true,
    });
    expect(hook.mock.calls[0]?.[0]?.quote).toBeUndefined();

    const empty = await req('realCustomer', 'POST', '/v1/checkout/sessions', {
      productId: 'prod_ride',
    });
    expect(empty.status).toBe(201);
    expect((empty.json.data as { session: CheckoutSession }).session.metadata).toBeUndefined();
  });

  it('fails with 500 INVALID_CONFIG and invokes onError when resolveSessionMetadata returns invalid metadata', async () => {
    const onError = vi.fn();
    const { createQuotedSession } = await setupMetadataServer({
      resolveSessionMetadata: () =>
        ({ nested: { bad: true } }) as unknown as Record<string, string>,
      onError,
    });

    const res = await createQuotedSession('realCustomer');
    expect(res.res.status).toBe(500);
    expect((res.res.json.error as { code: string }).code).toBe('INVALID_CONFIG');
    expect(onError).toHaveBeenCalledTimes(1);
  });

  it('fails with 500 INVALID_CONFIG when resolveSessionMetadata returns null', async () => {
    const onError = vi.fn();
    const { createQuotedSession } = await setupMetadataServer({
      resolveSessionMetadata: () => null as unknown as undefined,
      onError,
    });

    const res = await createQuotedSession('realCustomer');
    expect(res.res.status).toBe(500);
    expect((res.res.json.error as { code: string }).code).toBe('INVALID_CONFIG');
    expect(onError).toHaveBeenCalledTimes(1);
  });

  it('supports merge, null key deletion, replace, validation, auth, and 404 on PATCH /v1/admin/sessions/:sessionId/metadata', async () => {
    const { req, createQuotedSession } = await setupMetadataServer();
    const created = await createQuotedSession('admin', {
      metadata: { env: 'staging', count: 1, keep: true },
    });
    expect(created.res.status).toBe(201);
    const session = (created.res.json.data as { session: CheckoutSession }).session;
    const initialRev = session.revision ?? 0;

    // 403 for customer, operator, auditor
    for (const roleToken of ['realCustomer', 'operator', 'auditor']) {
      const denied = await req(roleToken, 'PATCH', `/v1/admin/sessions/${session.id}/metadata`, {
        metadata: { hack: true },
      });
      expect(denied.status, `expected 403 for ${roleToken}`).toBe(403);
    }

    // 404 for unknown session
    const missing = await req('admin', 'PATCH', '/v1/admin/sessions/sess_missing/metadata', {
      metadata: { a: 1 },
    });
    expect(missing.status).toBe(404);
    expect((missing.json.error as { code: string }).code).toBe('SESSION_NOT_FOUND');

    // Merge updates and adds keys while preserving others
    const merged = await req('admin', 'PATCH', `/v1/admin/sessions/${session.id}/metadata`, {
      metadata: { env: 'prod', batch: 2 },
    });
    expect(merged.status).toBe(200);
    const mergedSession = (merged.json.data as { session: CheckoutSession }).session;
    expect(mergedSession.metadata).toEqual({ env: 'prod', count: 1, keep: true, batch: 2 });
    expect(mergedSession.revision).toBe(initialRev + 1);
    expect(mergedSession.updatedAt).not.toBe(session.updatedAt);

    // Merge with null deletes specific key
    const deleted = await req('admin', 'PATCH', `/v1/admin/sessions/${session.id}/metadata`, {
      metadata: { count: null, missingKey: null },
      mode: 'merge',
    });
    expect(deleted.status).toBe(200);
    const deletedSession = (deleted.json.data as { session: CheckoutSession }).session;
    expect(deletedSession.metadata).toEqual({ env: 'prod', keep: true, batch: 2 });
    expect(deletedSession.revision).toBe(initialRev + 2);

    // Replace overwrites all metadata
    const replaced = await req('admin', 'PATCH', `/v1/admin/sessions/${session.id}/metadata`, {
      metadata: { synthetic: true },
      mode: 'replace',
    });
    expect(replaced.status).toBe(200);
    const replacedSession = (replaced.json.data as { session: CheckoutSession }).session;
    expect(replacedSession.metadata).toEqual({ synthetic: true });
    expect(replacedSession.revision).toBe(initialRev + 3);

    // Deleting the last key omits the metadata property entirely
    const cleared = await req('admin', 'PATCH', `/v1/admin/sessions/${session.id}/metadata`, {
      metadata: { synthetic: null },
    });
    expect(cleared.status).toBe(200);
    const clearedSession = (cleared.json.data as { session: CheckoutSession }).session;
    expect(clearedSession.metadata).toBeUndefined();
    expect('metadata' in clearedSession).toBe(false);

    // Replace with {} also omits metadata
    await req('admin', 'PATCH', `/v1/admin/sessions/${session.id}/metadata`, {
      metadata: { temp: 'x' },
    });
    const replacedEmpty = await req('admin', 'PATCH', `/v1/admin/sessions/${session.id}/metadata`, {
      metadata: {},
      mode: 'replace',
    });
    expect(replacedEmpty.status).toBe(200);
    const replacedEmptySession = (replacedEmpty.json.data as { session: CheckoutSession }).session;
    expect(replacedEmptySession.metadata).toBeUndefined();
    expect('metadata' in replacedEmptySession).toBe(false);

    // Validation errors -> 400 VALIDATION_ERROR
    const invalidBodies = [
      { metadata: { a: null }, mode: 'replace' },
      { metadata: { 'bad key!': 'x' } },
      JSON.parse('{"metadata":{"__proto__":"bad"}}') as Record<string, unknown>,
      { metadata: { constructor: 'bad' } },
      { metadata: { nested: { ok: false } } },
      { metadata: { arr: [1, 2] } },
      { metadata: 'not-an-object' },
      { metadata: ['not-an-object'] },
      { metadata: { a: 1 }, mode: 'invalid' },
      {},
    ];
    for (const badBody of invalidBodies) {
      const invalid = await req(
        'admin',
        'PATCH',
        `/v1/admin/sessions/${session.id}/metadata`,
        badBody,
      );
      expect(invalid.status, `expected 400 for ${JSON.stringify(badBody)}`).toBe(400);
      expect((invalid.json.error as { code: string }).code).toBe('VALIDATION_ERROR');
    }
  });

  it('refuses to tag a session with a pendingTransition (409) and preserves latestTelemetry in storage while sanitizing it in the response', async () => {
    const { storage, req, createQuotedSession } = await setupMetadataServer({
      operatorSessionAccess: 'assigned_only',
    });
    const created = await createQuotedSession('realCustomer');
    const session = (created.res.json.data as { session: CheckoutSession }).session;

    const pendingTransition = {
      id: 'pt_1',
      kind: 'event' as const,
      event: 'PAY',
      payload: {},
      actor: { id: 'u_real_cust', role: 'customer' as const },
      startedAt: '2026-12-25T12:00:00.000Z',
      leaseExpiresAt: '2026-12-25T12:02:00.000Z',
      nextEffectIndex: 0,
      attempt: 1,
      effects: [],
      effectsExecuted: [],
      outcome: {
        currentState: session.currentState,
        status: session.status,
        context: session.context,
        history: session.history,
        processedIdempotencyKeys: session.processedIdempotencyKeys,
        updatedAt: session.updatedAt,
      },
    };
    const unassignedTelemetry = {
      timestamp: '2026-12-25T12:00:00.000Z',
      data: {
        actorId: 'u_op',
        actorRole: 'operator',
        coordinates: { lat: 37.7749, lng: -122.4194 },
      },
    };
    const withPending = {
      ...session,
      pendingTransition,
      latestTelemetry: unassignedTelemetry,
      revision: 5,
    };
    await storage.saveSession(TENANT, withPending);

    const refused = await req('admin', 'PATCH', `/v1/admin/sessions/${session.id}/metadata`, {
      metadata: { reviewed: true },
    });
    expect(refused.status).toBe(409);
    expect(refused.json.error).toMatchObject({
      code: 'SESSION_TRANSITION_IN_PROGRESS',
      details: { event: 'PAY' },
    });
    expect(await storage.getSessionById(TENANT, session.id)).toEqual(withPending);

    // Once the transition is gone the tag is accepted and telemetry stays untouched in storage.
    const { pendingTransition: _finished, ...settled } = withPending;
    await storage.saveSession(TENANT, settled);
    const patched = await req('admin', 'PATCH', `/v1/admin/sessions/${session.id}/metadata`, {
      metadata: { reviewed: true },
    });
    expect(patched.status).toBe(200);
    const responseSession = (patched.json.data as { session: CheckoutSession }).session;
    expect(responseSession.metadata).toEqual({ reviewed: true });
    expect(responseSession.latestTelemetry).toBeUndefined();
    expect(responseSession.revision).toBe(6);

    const stored = await storage.getSessionById(TENANT, session.id);
    expect(stored?.latestTelemetry).toEqual(unassignedTelemetry);
    expect(stored?.metadata).toEqual({ reviewed: true });
    expect(stored?.revision).toBe(6);
  });

  it('retries CAS conflicts up to 3 times and returns 409 SESSION_CONFLICT when all attempts fail', async () => {
    const { storage, req, createQuotedSession } = await setupMetadataServer();
    const created = await createQuotedSession('realCustomer');
    const session = (created.res.json.data as { session: CheckoutSession }).session;

    const origCompare = storage.compareAndSaveSession.bind(storage);
    let attempts = 0;
    storage.compareAndSaveSession = async (tenantId, next, expectedRevision, options) => {
      attempts += 1;
      if (attempts <= 2) {
        return false;
      }
      return origCompare(tenantId, next, expectedRevision, options);
    };

    const succeeded = await req('admin', 'PATCH', `/v1/admin/sessions/${session.id}/metadata`, {
      metadata: { retried: true },
    });
    expect(succeeded.status).toBe(200);
    expect(attempts).toBe(3);

    attempts = 0;
    storage.compareAndSaveSession = async () => {
      attempts += 1;
      return false;
    };

    const conflicted = await req('admin', 'PATCH', `/v1/admin/sessions/${session.id}/metadata`, {
      metadata: { retried: false },
    });
    expect(conflicted.status).toBe(409);
    expect((conflicted.json.error as { code: string }).code).toBe('SESSION_CONFLICT');
    // 1 initial attempt + 3 CAS retries
    expect(attempts).toBe(4);
  });

  it('publishes session.metadata_updated with who changed which keys, and nothing when the write fails', async () => {
    const { storage, eventBus, req, createQuotedSession } = await setupMetadataServer();
    const created = await createQuotedSession('admin', { metadata: { env: 'staging', keep: 1 } });
    const session = (created.res.json.data as { session: CheckoutSession }).session;
    const tenantEvents: KinetikStreamEvent[] = [];
    const sessionEvents: KinetikStreamEvent[] = [];
    eventBus.subscribeTenant(TENANT, (event) => tenantEvents.push(event));
    eventBus.subscribe(TENANT, session.id, (event) => sessionEvents.push(event));

    const merged = await req('admin', 'PATCH', `/v1/admin/sessions/${session.id}/metadata`, {
      metadata: { env: 'prod', keep: 1, flagged: true, missing: null },
    });
    expect(merged.status).toBe(200);
    expect(tenantEvents).toHaveLength(1);
    expect(sessionEvents).toEqual(tenantEvents);
    expect(tenantEvents[0]).toMatchObject({
      type: 'session.metadata_updated',
      tenantId: TENANT,
      sessionId: session.id,
      data: {
        metadata: { env: 'prod', keep: 1, flagged: true },
        changedKeys: ['env', 'flagged'],
        mode: 'merge',
        actorId: 'u_admin',
        actorRole: 'admin',
      },
    });
    expect(tenantEvents[0]?.id).toMatch(/^evt_/);

    const replaced = await req('admin', 'PATCH', `/v1/admin/sessions/${session.id}/metadata`, {
      metadata: { flagged: true },
      mode: 'replace',
    });
    expect(replaced.status).toBe(200);
    expect(tenantEvents[1]?.data).toEqual({
      metadata: { flagged: true },
      changedKeys: ['env', 'keep'],
      mode: 'replace',
      actorId: 'u_admin',
      actorRole: 'admin',
    });

    // Transition history is not used for tags: it only ever holds state transitions.
    const stored = await storage.getSessionById(TENANT, session.id);
    expect(stored?.history).toEqual(session.history);

    storage.compareAndSaveSession = async () => false;
    const conflicted = await req('admin', 'PATCH', `/v1/admin/sessions/${session.id}/metadata`, {
      metadata: { lost: true },
    });
    expect(conflicted.status).toBe(409);
    for (const denied of ['realCustomer', 'operator', 'auditor']) {
      await req(denied, 'PATCH', `/v1/admin/sessions/${session.id}/metadata`, {
        metadata: { hack: true },
      });
    }
    expect(tenantEvents).toHaveLength(2);
  });

  it('delivers session.metadata_updated on the admin stream, the ride stream and only to operators who may see the ride', async () => {
    const { server, req, createQuotedSession } = await setupMetadataServer({
      operatorSessionAccess: 'assigned_only',
    });
    const created = await createQuotedSession('realCustomer');
    const session = (created.res.json.data as { session: CheckoutSession }).session;

    const open = async (path: string, token: string) => {
      const controller = new AbortController();
      const res = await server.fetch(
        new Request(`http://localhost${path}`, {
          headers: { Authorization: `Bearer ${token}` },
          signal: controller.signal,
        }),
      );
      expect(res.status).toBe(200);
      const reader = res.body?.getReader();
      const decoder = new TextDecoder();
      let raw = '';
      const done = (async () => {
        while (true) {
          const chunk = await reader?.read();
          if (!chunk || chunk.done) {
            break;
          }
          raw += decoder.decode(chunk.value, { stream: true });
        }
      })().catch(() => {});
      return {
        async stop() {
          controller.abort();
          await done;
          return raw;
        },
      };
    };

    const admin = await open('/v1/admin/events/stream', 'admin');
    const auditor = await open('/v1/admin/events/stream', 'auditor');
    const operator = await open('/v1/operator/events/stream', 'operator');
    const rider = await open(`/v1/checkout/sessions/${session.id}/stream`, 'realCustomer');
    await new Promise((resolve) => setTimeout(resolve, 30));

    const patched = await req('admin', 'PATCH', `/v1/admin/sessions/${session.id}/metadata`, {
      metadata: { vip: true },
    });
    expect(patched.status).toBe(200);
    await new Promise((resolve) => setTimeout(resolve, 30));

    const frame = 'event: session.metadata_updated\n';
    for (const [name, stream] of [
      ['admin', admin],
      ['auditor', auditor],
      ['rider', rider],
    ] as const) {
      const raw = await stream.stop();
      expect(raw, name).toContain(frame);
      expect(raw, name).toContain('"changedKeys":["vip"]');
    }
    // The workflow offers operators nothing on this ride, so the operator may not see it.
    expect(await operator.stop()).not.toContain(frame);
  });
});
