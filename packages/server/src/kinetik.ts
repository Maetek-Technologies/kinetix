import {
  type CartContext,
  CartContextSchema,
  type CheckoutSession,
  type CheckoutWorkflow,
  ClientTimestampSchema,
  type Customer,
  CustomerIdentitySchema,
  CustomerProfileSchema,
  CustomerStatusSchema,
  type EnvironmentContext,
  EnvironmentContextSchema,
  FORBIDDEN_SESSION_METADATA_KEYS,
  GeoPointSchema,
  KinetikError,
  type KinetikStreamEvent,
  KinetikValidationError,
  KinetikWorkflowError,
  type ListSessionsOptions,
  MAX_SESSION_METADATA_FILTER_ENTRIES,
  type PaymentIntentStatus,
  type PendingTransition,
  type Product,
  type PublishDefinitionsInput,
  type PublishDefinitionsResult,
  RESERVED_CONTEXT_KEYS,
  type ReconciliationOptions,
  type ReconciliationReport,
  type RuleSet,
  type SaveDefinitionOptions,
  SavedAddressSchema,
  type SessionMetadata,
  SessionMetadataSchema,
  type SessionMetadataValue,
  SessionMetadataValueSchema,
  SessionPaymentStatusSchema,
  type SessionQuoteSummary,
  type SessionSortBy,
  type SessionSummaryGroupBy,
  type StockLevel,
  type StorageHealthResult,
  type StoredQuote,
  type SweepOptions,
  type SweepReport,
  type ValidationIssue,
  type WorkflowActor,
  type WorkflowActorRole,
  auditWorkflowPublishRules,
  buildPricingAuditRecord,
  canTransition,
  canonicalJson,
  createCheckoutSession,
  decodeKeysetCursor,
  encodeKeysetCursor,
  evaluatePricing,
  findReservedContextKeys,
  formatSlotSku,
  getAvailableTransitions,
  isValidSessionMetadataKey,
  isValidTimeZone,
  replaySessionPricing,
  sanitizeSessionTelemetry,
  transitionSession,
  validateAgainstJsonSchema,
  validateCustomer,
  validateProduct,
  validateProductInputs,
  validateRuleSet,
  validateWorkflow,
} from '@maetek/kinetik-core';
import { type Context, Hono } from 'hono';
import { HttpError, mapErrorToHttp } from './errors';
import {
  ensureStoredPaymentCustomer,
  findExistingPaymentCustomer,
} from './services/effect-executor';
import { trackedSku } from './services/inventory';
import { resolveQuoteContext } from './services/quote-context';
import { reconcileTenantSessions } from './services/reconciler';
import { hashRequest } from './services/request-hash';
import { sweepTenant } from './services/sweeper';
import {
  TransitionRunner,
  isClaimTimeSessionConflict,
  withoutPending,
} from './services/transition-runner';
import {
  type ApiSuccessEnvelope,
  type ExecutedEffectRecord,
  type KinetikAuthContext,
  type KinetikServerConfig,
  type KinetikSweeperConfig,
  type PendingPayment,
  type SessionAction,
  isAuditReadRole,
  isBackOfficeRole,
} from './types';

const RESERVED_CONTEXT_KEY_SET: ReadonlySet<string> = new Set(RESERVED_CONTEXT_KEYS);

type AppVariables = {
  auth: KinetikAuthContext;
  /** Set when an anonymous caller reads the catalog under `publicCatalog`. */
  publicCatalog?: boolean;
};

type AppContext = Context<{ Variables: AppVariables }>;

function defaultGenerateId(prefix: string): string {
  const globalCrypto = globalThis.crypto;
  if (globalCrypto && typeof globalCrypto.randomUUID === 'function') {
    return `${prefix}_${globalCrypto.randomUUID().replace(/-/g, '')}`;
  }
  return `${prefix}_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 10)}`;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function parseOptionalClientTimestamp(
  raw: unknown,
  nowIso: string,
  maxFutureSkewSeconds: number,
  policy: 'flag' | 'reject',
): { clientTimestamp?: string; clientTimestampSkewed?: boolean } {
  if (raw === undefined) {
    return {};
  }
  const parsed = ClientTimestampSchema.safeParse(raw);
  if (!parsed.success) {
    throw new HttpError(
      400,
      'VALIDATION_ERROR',
      'clientTimestamp must be a valid ISO-8601 date-time string with timezone offset',
      {
        issues: parsed.error.issues.map((issue) => ({
          path: 'clientTimestamp',
          message: issue.message,
          code: issue.code,
        })),
      },
    );
  }
  const clientMs = Date.parse(parsed.data);
  const nowMs = Date.parse(nowIso);
  if (
    Number.isFinite(clientMs) &&
    Number.isFinite(nowMs) &&
    clientMs - nowMs > maxFutureSkewSeconds * 1000
  ) {
    if (policy === 'reject') {
      const message = `clientTimestamp exceeds maximum allowed future skew of ${maxFutureSkewSeconds} seconds`;
      throw new HttpError(400, 'VALIDATION_ERROR', message, {
        issues: [
          {
            path: 'clientTimestamp',
            message,
            code: 'custom',
          },
        ],
      });
    }
    return { clientTimestamp: parsed.data, clientTimestampSkewed: true };
  }
  return { clientTimestamp: parsed.data };
}

function parseOptionalIsoQueryBound(name: string, raw: string | undefined): string | undefined {
  const trimmed = raw?.trim();
  if (!trimmed) {
    return undefined;
  }
  const parsed = ClientTimestampSchema.safeParse(trimmed);
  if (!parsed.success) {
    throw new HttpError(
      400,
      'VALIDATION_ERROR',
      `Query parameter "${name}" must be a valid ISO-8601 date-time string with timezone offset`,
      {
        issues: parsed.error.issues.map((issue) => ({
          path: name,
          message: issue.message,
          code: issue.code,
        })),
      },
    );
  }
  return parsed.data;
}

function parseSessionFilterQuery(
  c: AppContext,
): Omit<ListSessionsOptions, 'limit' | 'cursor' | 'dueTimeoutBefore'> {
  const state = c.req.query('state')?.trim() || undefined;
  const rawStates = (c.req.queries('states') ?? [])
    .flatMap((entry) => entry.split(','))
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0);
  const states = rawStates.length > 0 ? Array.from(new Set(rawStates)) : undefined;

  const statusRaw = c.req.query('status')?.trim() || undefined;
  if (statusRaw !== undefined && statusRaw !== 'active' && statusRaw !== 'completed') {
    throw new HttpError(
      400,
      'INVALID_QUERY',
      'Query parameter "status" must be "active" or "completed"',
    );
  }

  const paymentStatusRaw = c.req.query('paymentStatus')?.trim() || undefined;
  let paymentStatus: PaymentIntentStatus | undefined;
  if (paymentStatusRaw !== undefined) {
    const parsedPayment = SessionPaymentStatusSchema.safeParse(paymentStatusRaw);
    if (!parsedPayment.success) {
      throw new HttpError(
        400,
        'INVALID_QUERY',
        `Query parameter "paymentStatus" is invalid: "${paymentStatusRaw}"`,
      );
    }
    paymentStatus = parsedPayment.data;
  }

  const hasPendingRaw = c.req.query('hasPendingTransition')?.trim() || undefined;
  let hasPendingTransition: boolean | undefined;
  if (hasPendingRaw === 'true') {
    hasPendingTransition = true;
  } else if (hasPendingRaw === 'false') {
    hasPendingTransition = false;
  } else if (hasPendingRaw !== undefined) {
    throw new HttpError(
      400,
      'INVALID_QUERY',
      'Query parameter "hasPendingTransition" must be "true" or "false"',
    );
  }

  const sortByRaw = c.req.query('sortBy')?.trim() || undefined;
  if (sortByRaw !== undefined && sortByRaw !== 'updatedAt' && sortByRaw !== 'createdAt') {
    throw new HttpError(
      400,
      'INVALID_QUERY',
      'Query parameter "sortBy" must be "updatedAt" or "createdAt"',
    );
  }
  const sortBy: SessionSortBy | undefined = sortByRaw;

  const createdAfter = parseOptionalIsoQueryBound('createdAfter', c.req.query('createdAfter'));
  const createdBefore = parseOptionalIsoQueryBound('createdBefore', c.req.query('createdBefore'));
  const updatedAfter = parseOptionalIsoQueryBound('updatedAfter', c.req.query('updatedAfter'));
  const updatedBefore = parseOptionalIsoQueryBound('updatedBefore', c.req.query('updatedBefore'));

  const customerId = c.req.query('customerId')?.trim() || undefined;
  const operatorId = c.req.query('operatorId')?.trim() || undefined;
  const productId = c.req.query('productId')?.trim() || undefined;

  const metadata: Record<string, string> = {};
  const excludeMetadata: Record<string, string> = {};
  let metadataFilterCount = 0;
  const searchParams = new URL(c.req.url).searchParams;
  searchParams.forEach((paramValue, paramName) => {
    let target: Record<string, string>;
    let key: string;
    if (paramName.startsWith('metadata.')) {
      target = metadata;
      key = paramName.slice('metadata.'.length);
    } else if (paramName.startsWith('excludeMetadata.')) {
      target = excludeMetadata;
      key = paramName.slice('excludeMetadata.'.length);
    } else {
      return;
    }
    if (!isValidSessionMetadataKey(key)) {
      throw new HttpError(400, 'INVALID_QUERY', `Invalid metadata filter key "${key}"`);
    }
    if (!Object.hasOwn(target, key)) {
      metadataFilterCount += 1;
      if (metadataFilterCount > MAX_SESSION_METADATA_FILTER_ENTRIES) {
        throw new HttpError(
          400,
          'INVALID_QUERY',
          `At most ${MAX_SESSION_METADATA_FILTER_ENTRIES} metadata filter entries are allowed`,
        );
      }
    }
    target[key] = paramValue;
  });

  return {
    ...(state !== undefined ? { state } : {}),
    ...(states !== undefined ? { states } : {}),
    ...(statusRaw !== undefined ? { status: statusRaw } : {}),
    ...(customerId !== undefined ? { customerId } : {}),
    ...(operatorId !== undefined ? { operatorId } : {}),
    ...(productId !== undefined ? { productId } : {}),
    ...(hasPendingTransition !== undefined ? { hasPendingTransition } : {}),
    ...(paymentStatus !== undefined ? { paymentStatus } : {}),
    ...(createdAfter !== undefined ? { createdAfter } : {}),
    ...(createdBefore !== undefined ? { createdBefore } : {}),
    ...(updatedAfter !== undefined ? { updatedAfter } : {}),
    ...(updatedBefore !== undefined ? { updatedBefore } : {}),
    ...(Object.keys(metadata).length > 0 ? { metadata } : {}),
    ...(Object.keys(excludeMetadata).length > 0 ? { excludeMetadata } : {}),
    ...(sortBy !== undefined ? { sortBy } : {}),
  };
}

const VALID_SESSION_REPORT_GROUP_BY: ReadonlySet<SessionSummaryGroupBy> = new Set([
  'operatorId',
  'productId',
  'status',
  'state',
  'day',
]);

function parseSessionReportGroupBy(c: AppContext): SessionSummaryGroupBy | undefined {
  const groupByRaw = c.req.query('groupBy')?.trim() || undefined;
  if (
    groupByRaw !== undefined &&
    !VALID_SESSION_REPORT_GROUP_BY.has(groupByRaw as SessionSummaryGroupBy)
  ) {
    throw new HttpError(
      400,
      'INVALID_QUERY',
      'Query parameter "groupBy" must be "operatorId", "productId", "status", "state", or "day"',
    );
  }
  return groupByRaw as SessionSummaryGroupBy | undefined;
}

function parseSessionReportTimeZone(c: AppContext): string | undefined {
  const timeZoneRaw = c.req.query('timeZone')?.trim() || undefined;
  if (timeZoneRaw !== undefined && !isValidTimeZone(timeZoneRaw)) {
    throw new HttpError(
      400,
      'INVALID_QUERY',
      `Query parameter "timeZone" must be a valid IANA time zone (got "${timeZoneRaw}")`,
    );
  }
  return timeZoneRaw;
}

function parseSessionMetadataPatch(body: Record<string, unknown>): {
  mode: 'merge' | 'replace';
  entries: Array<[string, SessionMetadataValue | null]>;
} {
  const rawMode = body.mode === undefined ? 'merge' : body.mode;
  if (rawMode !== 'merge' && rawMode !== 'replace') {
    throw new HttpError(400, 'VALIDATION_ERROR', 'mode must be "merge" or "replace"', {
      issues: [
        {
          path: 'mode',
          message: 'mode must be "merge" or "replace"',
          code: 'custom',
        },
      ],
    });
  }

  const rawMetadata = body.metadata;
  const isPlainObj =
    typeof rawMetadata === 'object' &&
    rawMetadata !== null &&
    !Array.isArray(rawMetadata) &&
    (Object.getPrototypeOf(rawMetadata) === Object.prototype ||
      Object.getPrototypeOf(rawMetadata) === null);
  if (!isPlainObj) {
    throw new HttpError(400, 'VALIDATION_ERROR', 'Invalid session metadata', {
      issues: [
        {
          path: 'metadata',
          message: 'metadata must be a plain object',
          code: 'custom',
        },
      ],
    });
  }

  const record = rawMetadata as Record<string, unknown>;
  const issues: ValidationIssue[] = [];
  const entries: Array<[string, SessionMetadataValue | null]> = [];

  for (const key of Object.keys(record)) {
    if (!isValidSessionMetadataKey(key)) {
      issues.push({
        path: `metadata.${key}`,
        message: FORBIDDEN_SESSION_METADATA_KEYS.has(key)
          ? `Metadata key "${key}" is forbidden`
          : `Metadata key "${key}" is invalid`,
        code: 'custom',
      });
    }
    const value = record[key];
    if (value === null) {
      if (rawMode === 'replace') {
        issues.push({
          path: `metadata.${key}`,
          message: 'null values are not allowed when mode is "replace"',
          code: 'custom',
        });
      } else {
        entries.push([key, null]);
      }
      continue;
    }
    const parsedVal = SessionMetadataValueSchema.safeParse(value);
    if (!parsedVal.success) {
      for (const issue of parsedVal.error.issues) {
        issues.push({
          path:
            issue.path.length > 0
              ? `metadata.${key}.${issue.path.map(String).join('.')}`
              : `metadata.${key}`,
          message: issue.message,
          code: issue.code,
        });
      }
      continue;
    }
    entries.push([key, parsedVal.data]);
  }

  if (issues.length > 0) {
    throw new HttpError(400, 'VALIDATION_ERROR', 'Invalid session metadata', { issues });
  }

  return { mode: rawMode, entries };
}

async function readJsonBody(c: AppContext): Promise<Record<string, unknown>> {
  let body: unknown;
  try {
    body = await c.req.json();
  } catch {
    throw new HttpError(400, 'INVALID_JSON', 'Request body must be valid JSON');
  }
  if (!isPlainRecord(body)) {
    throw new HttpError(400, 'INVALID_JSON', 'Request body must be a JSON object');
  }
  return body;
}

async function readOptionalJsonBody(c: AppContext): Promise<Record<string, unknown>> {
  const rawText = await c.req.text();
  if (rawText.trim().length === 0) {
    return {};
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText);
  } catch {
    throw new HttpError(400, 'INVALID_JSON', 'Request body must be valid JSON');
  }
  if (!isPlainRecord(parsed)) {
    throw new HttpError(400, 'INVALID_JSON', 'Request body must be a JSON object');
  }
  return parsed;
}

function success<T>(data: T): ApiSuccessEnvelope<T> {
  return { ok: true, data };
}

/** Webhooks are authenticated by their signature instead of auth.verifyRequest. */
const PAYMENT_WEBHOOK_PATH = '/v1/webhooks/payments';

/** Stateless anonymous price estimates when `config.publicEstimates !== false`. */
const PUBLIC_ESTIMATE_PATH = '/v1/quotes/estimate';
const HEALTH_PATH = '/v1/health';
const HEALTH_LIVE_PATH = '/v1/health/live';
const PUBLIC_CATALOG_PRODUCT_PREFIX = '/v1/catalog/products/';
const DEFAULT_HEALTH_CHECK_TIMEOUT_MS = 2000;
/** How often a transition whose claim lost to a harmless write (a tag, a position) is re-claimed. */
const MAX_CLAIM_RETRIES = 2;
/** Longest delay `setTimeout` accepts. */
const MAX_TIMER_DELAY_MS = 2_147_483_647;

/** Trims a configured or caller-supplied tenant ID, treating blanks as absent. */
function nonEmptyTrimmed(value: unknown): string | undefined {
  if (typeof value !== 'string') {
    return undefined;
  }
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

/**
 * What an anonymous visitor needs to render a product's configurator and ask for an estimate.
 * An allow-list: pricing and workflow references, internal metadata, SKUs, cancellation terms and
 * audit fields never leave the server.
 */
function toPublicProduct(product: Product): Record<string, unknown> {
  let fulfillmentConfig: Record<string, unknown>;
  switch (product.archetype) {
    case 'on_demand_service':
      fulfillmentConfig = {
        requiresOriginDestination: product.fulfillmentConfig.requiresOriginDestination,
        ...(product.fulfillmentConfig.serviceTiers
          ? {
              serviceTiers: product.fulfillmentConfig.serviceTiers.map((tier) => ({
                code: tier.code,
                label: tier.label,
                ...(tier.capacity !== undefined ? { capacity: tier.capacity } : {}),
              })),
            }
          : {}),
      };
      break;
    case 'time_slot_resource': {
      const config = product.fulfillmentConfig;
      fulfillmentConfig = {
        slotDurationMinutes: config.slotDurationMinutes,
        minBookingSlots: config.minBookingSlots,
        ...(config.maxBookingSlots !== undefined
          ? { maxBookingSlots: config.maxBookingSlots }
          : {}),
        ...(config.advanceBookingMinMinutes !== undefined
          ? { advanceBookingMinMinutes: config.advanceBookingMinMinutes }
          : {}),
        ...(config.advanceBookingMaxDays !== undefined
          ? { advanceBookingMaxDays: config.advanceBookingMaxDays }
          : {}),
        ...(config.timezone !== undefined ? { timezone: config.timezone } : {}),
      };
      break;
    }
    case 'physical':
      fulfillmentConfig = { requiresShipping: product.fulfillmentConfig.requiresShipping };
      break;
    default:
      fulfillmentConfig = { deliveryMethod: product.fulfillmentConfig.deliveryMethod };
  }
  return {
    id: product.id,
    tenantId: product.tenantId,
    slug: product.slug,
    name: product.name,
    ...(product.description !== undefined ? { description: product.description } : {}),
    archetype: product.archetype,
    baseCurrency: product.baseCurrency,
    inputSchema: product.inputSchema,
    fulfillmentConfig,
  };
}

/**
 * A session without the fields that a tag or a position ping may change. Two reads with the same
 * fingerprint describe the same workflow, payment and assignment state.
 */
function transitionRelevantFingerprint(session: CheckoutSession): string {
  const {
    revision: _revision,
    updatedAt: _updatedAt,
    metadata: _metadata,
    latestTelemetry: _latestTelemetry,
    pendingTransition: _pendingTransition,
    ...rest
  } = session;
  return canonicalJson(rest);
}

const DEFAULT_CORS_METHODS = ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'] as const;
const DEFAULT_CORS_HEADERS = [
  'Authorization',
  'Content-Type',
  'X-Kinetik-Tenant',
  'Idempotency-Key',
  'If-Match',
  'Last-Event-ID',
] as const;
const DEFAULT_CORS_EXPOSE_HEADERS = ['ETag', 'X-Idempotency-Replayed'] as const;

function parseIfMatchHeader(raw: string | undefined): number | undefined {
  if (raw === undefined) {
    return undefined;
  }
  const trimmed = raw.trim();
  const match = /^(?:W\/)?"(\d+)"$|^(\d+)$/.exec(trimmed);
  const digits = match?.[1] ?? match?.[2];
  if (digits === undefined) {
    throw new HttpError(
      400,
      'INVALID_HEADER',
      'If-Match header must be an integer version ETag such as "3", W/"3", or 3',
    );
  }
  const parsed = Number(digits);
  if (!Number.isSafeInteger(parsed) || parsed < 0) {
    throw new HttpError(
      400,
      'INVALID_HEADER',
      'If-Match header must be a non-negative integer version',
    );
  }
  return parsed;
}

function parseExpectedVersionValue(rawExpectedVersion: unknown): number | null | undefined {
  if (rawExpectedVersion === undefined) {
    return undefined;
  }
  if (rawExpectedVersion === null) {
    return null;
  }
  if (
    typeof rawExpectedVersion === 'number' &&
    Number.isSafeInteger(rawExpectedVersion) &&
    rawExpectedVersion >= 0
  ) {
    return rawExpectedVersion;
  }
  throw new HttpError(
    400,
    'VALIDATION_ERROR',
    'expectedVersion must be null or a non-negative integer',
  );
}

function parseAllowAutoIncrementValue(rawAllowAutoIncrement: unknown): boolean | undefined {
  if (rawAllowAutoIncrement === undefined) {
    return undefined;
  }
  if (typeof rawAllowAutoIncrement !== 'boolean') {
    throw new HttpError(400, 'VALIDATION_ERROR', 'allowAutoIncrement must be a boolean');
  }
  return rawAllowAutoIncrement;
}

function parseSaveDefinitionRequest(
  rawIfMatch: string | undefined,
  body: Record<string, unknown>,
): { definitionBody: Record<string, unknown>; options?: SaveDefinitionOptions } {
  const headerExpectedVersion = parseIfMatchHeader(rawIfMatch);
  const {
    expectedVersion: rawExpectedVersion,
    allowAutoIncrement: rawAllowAutoIncrement,
    createdAt: _clientCreatedAt,
    createdBy: _clientCreatedBy,
    updatedAt: _clientUpdatedAt,
    updatedBy: _clientUpdatedBy,
    ...rest
  } = body;

  const bodyExpectedVersion = parseExpectedVersionValue(rawExpectedVersion);

  if (headerExpectedVersion !== undefined && bodyExpectedVersion !== undefined) {
    const normalizedBody = bodyExpectedVersion === null ? 0 : bodyExpectedVersion;
    if (headerExpectedVersion !== normalizedBody) {
      throw new HttpError(
        400,
        'CONFLICTING_VERSION_EXPECTATION',
        'If-Match header and body.expectedVersion disagree',
        { details: { ifMatch: headerExpectedVersion, expectedVersion: bodyExpectedVersion } },
      );
    }
  }

  const allowAutoIncrement = parseAllowAutoIncrementValue(rawAllowAutoIncrement);

  const expectedVersion =
    bodyExpectedVersion !== undefined ? bodyExpectedVersion : headerExpectedVersion;
  const options: SaveDefinitionOptions | undefined =
    expectedVersion !== undefined || allowAutoIncrement !== undefined
      ? {
          ...(expectedVersion !== undefined ? { expectedVersion } : {}),
          ...(allowAutoIncrement !== undefined ? { allowAutoIncrement } : {}),
        }
      : undefined;

  return { definitionBody: rest, options };
}

function parseDefinitionOptionsObject(
  rawOptions: unknown,
  fieldPath: string,
): SaveDefinitionOptions | undefined {
  if (rawOptions === undefined) {
    return undefined;
  }
  if (!isPlainRecord(rawOptions)) {
    throw new HttpError(400, 'VALIDATION_ERROR', `${fieldPath} must be a JSON object`);
  }
  const expectedVersion = parseExpectedVersionValue(rawOptions.expectedVersion);
  const allowAutoIncrement = parseAllowAutoIncrementValue(rawOptions.allowAutoIncrement);
  if (expectedVersion === undefined && allowAutoIncrement === undefined) {
    return undefined;
  }
  return {
    ...(expectedVersion !== undefined ? { expectedVersion } : {}),
    ...(allowAutoIncrement !== undefined ? { allowAutoIncrement } : {}),
  };
}

function stripClientAuditMetadata(body: Record<string, unknown>): Record<string, unknown> {
  const {
    createdAt: _clientCreatedAt,
    createdBy: _clientCreatedBy,
    updatedAt: _clientUpdatedAt,
    updatedBy: _clientUpdatedBy,
    ...rest
  } = body;
  return rest;
}

function wrapPublishArtifactError(
  error: unknown,
  artifactKind: 'product' | 'ruleSet' | 'workflow',
  artifactId: string,
  label: string,
  alreadyPublished: string[],
): never {
  if (error instanceof KinetikError) {
    const suffix =
      alreadyPublished.length > 0 ? ` Already published: ${alreadyPublished.join(', ')}.` : '';
    throw new KinetikError(error.code, `${label} "${artifactId}": ${error.message}${suffix}`, {
      ...(error.details ?? {}),
      artifactKind,
      artifactId,
      ...(alreadyPublished.length > 0 ? { alreadyPublished } : {}),
    });
  }
  throw error;
}

function requireAdmin(auth: KinetikAuthContext): void {
  if (auth.role !== 'admin') {
    throw new HttpError(403, 'ADMIN_REQUIRED', 'This endpoint requires the admin role');
  }
}

function requireAdminRead(auth: KinetikAuthContext): void {
  if (auth.role !== 'admin' && auth.role !== 'auditor') {
    throw new HttpError(403, 'ADMIN_REQUIRED', 'This endpoint requires the admin or auditor role');
  }
}

function requireNotAuditor(
  auth: KinetikAuthContext,
): asserts auth is KinetikAuthContext & { role: WorkflowActorRole } {
  if (auth.role === 'auditor') {
    throw new HttpError(
      403,
      'READ_ONLY_ROLE',
      'The auditor role is read-only and cannot perform mutations',
    );
  }
}

function parsePositiveVersionParam(raw: string): number {
  if (!/^[1-9]\d*$/.test(raw)) {
    throw new HttpError(400, 'INVALID_VERSION', 'Version must be a positive integer');
  }
  const parsed = Number(raw);
  if (!Number.isSafeInteger(parsed) || parsed < 1) {
    throw new HttpError(400, 'INVALID_VERSION', 'Version must be a positive integer');
  }
  return parsed;
}

const MAX_STOCK = 2_147_483_647;

function requireStockInteger(body: Record<string, unknown>, field: string, min: number): number {
  const value = body[field];
  if (typeof value !== 'number' || !Number.isInteger(value) || value < min || value > MAX_STOCK) {
    throw new HttpError(
      422,
      'VALIDATION_ERROR',
      `"${field}" must be an integer from ${min} to ${MAX_STOCK}`,
    );
  }
  return value;
}

function requireSameRequest(storedHash: string | undefined, requestHash: string): void {
  if (storedHash !== undefined && storedHash !== requestHash) {
    throw new HttpError(
      422,
      'IDEMPOTENCY_KEY_REUSED',
      'This Idempotency-Key was already used for a different request',
    );
  }
}

/** The session fields a transition changes. */
function toOutcome(session: CheckoutSession): PendingTransition['outcome'] {
  const {
    currentState,
    status,
    operatorId,
    stateEnteredAt,
    stateTimeoutAt,
    latestTelemetry,
    context,
    history,
    processedIdempotencyKeys,
    updatedAt,
  } = session;
  return {
    currentState,
    status,
    ...(operatorId !== undefined ? { operatorId } : {}),
    ...(stateEnteredAt !== undefined ? { stateEnteredAt } : {}),
    ...(stateTimeoutAt !== undefined ? { stateTimeoutAt } : {}),
    ...(latestTelemetry !== undefined ? { latestTelemetry } : {}),
    context,
    history,
    processedIdempotencyKeys,
    updatedAt,
  };
}

function toQuoteSummary(quote: StoredQuote): SessionQuoteSummary {
  return {
    id: quote.id,
    productSlug: quote.productSlug,
    inputs: quote.cartContext.inputs,
    ...(quote.cartContext.metrics !== undefined ? { metrics: quote.cartContext.metrics } : {}),
    subtotalMinor: quote.result.subtotalMinor,
    totalMinor: quote.result.totalMinor,
    currency: quote.result.currency,
  };
}

interface SseFramePayload {
  id: string;
  type: string;
  timestamp: string;
  sessionId: string;
  tenantId: string;
  data: Record<string, unknown>;
}

interface SseStreamWriter {
  sendEvent: (event: SseFramePayload) => void;
  /** A stream-level frame without an SSE `id:` line, so it never becomes a `Last-Event-ID`. */
  sendNotice: (event: SseFramePayload) => void;
  sendComment: (comment: string) => void;
  close: () => void;
}

interface SharedTenantEventEnvelope {
  event: KinetikStreamEvent;
  /** Lazily fetches the session at most once across all operator listeners for this event. */
  getSession: () => Promise<CheckoutSession | null>;
}

interface TenantEventHub {
  listeners: Set<(envelope: SharedTenantEventEnvelope) => void>;
  unsubscribe: () => void;
}

function formatSseFrame(event: SseFramePayload, withId = true): string {
  const payload = JSON.stringify(event);
  return `${withId ? `id: ${event.id}\n` : ''}event: ${event.type}\ndata: ${payload}\n\n`;
}

const DEFAULT_SSE_KEEP_ALIVE_MS = 15_000;
const HEALTH_TIMED_OUT = Symbol('HEALTH_TIMED_OUT');
const SNAPSHOT_SESSION_LIMIT = 200;
const SNAPSHOT_MAX_PAGE_SCANS = 10;
const MAX_TENANT_WORKFLOW_CACHE_ENTRIES = 500;

function parseEventTypesQuery(raw: string | undefined): Set<string> | null {
  const trimmed = raw?.trim();
  if (!trimmed) {
    return null;
  }
  const values = trimmed
    .split(',')
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0);
  return values.length > 0 ? new Set(values) : null;
}

function getAssignedOperatorId(session: CheckoutSession): string | undefined {
  if (session.operatorId) {
    return session.operatorId;
  }
  return typeof session.context.operatorId === 'string' && session.context.operatorId.length > 0
    ? session.context.operatorId
    : undefined;
}

function isStaleOperatorTelemetryEvent(
  event: KinetikStreamEvent,
  session: CheckoutSession,
  allowUnassignedOperator = false,
): boolean {
  if (event.type !== 'session.telemetry' || event.data.actorRole !== 'operator') {
    return false;
  }
  const actorId = event.data.actorId;
  const currentOperatorId = getAssignedOperatorId(session);
  if (typeof actorId !== 'string' || actorId.length === 0) {
    return true;
  }
  if (allowUnassignedOperator) {
    return currentOperatorId !== undefined && actorId !== currentOperatorId;
  }
  return !currentOperatorId || actorId !== currentOperatorId;
}

function isStateClaimableByOperator(workflow: CheckoutWorkflow | null, stateId: string): boolean {
  if (!workflow) {
    return false;
  }
  const node = workflow.states[stateId];
  if (!node || node.terminal) {
    return false;
  }
  return node.transitions.some((transition) => {
    if (!transition.allowedActors.includes('operator')) {
      return false;
    }
    if (transition.effects?.some((effect) => effect.type === 'ASSIGN_OPERATOR')) {
      return true;
    }
    const targetNode = workflow.states[transition.target];
    return Boolean(targetNode?.onEnterEffects?.some((effect) => effect.type === 'ASSIGN_OPERATOR'));
  });
}

function hasExecutedAssignOperator(data: Record<string, unknown>): boolean {
  if (!Array.isArray(data.effectsExecuted)) {
    return false;
  }
  return data.effectsExecuted.some(
    (entry) =>
      isPlainRecord(entry) && entry.type === 'ASSIGN_OPERATOR' && entry.status === 'executed',
  );
}

function getPreviousOperatorId(data: Record<string, unknown>): string | undefined {
  if (!Array.isArray(data.effectsExecuted)) {
    return undefined;
  }
  const firstOperatorEffect = data.effectsExecuted.find(
    (entry) =>
      isPlainRecord(entry) &&
      (entry.type === 'ASSIGN_OPERATOR' || entry.type === 'UNASSIGN_OPERATOR') &&
      entry.status === 'executed',
  );
  if (!isPlainRecord(firstOperatorEffect) || !isPlainRecord(firstOperatorEffect.details)) {
    return undefined;
  }
  const previous = firstOperatorEffect.details.previousOperatorId;
  return typeof previous === 'string' && previous.length > 0 ? previous : undefined;
}

function stripClientSecret(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map((item) => stripClientSecret(item));
  }
  if (!isPlainRecord(value)) {
    return value;
  }
  const sanitized: Record<string, unknown> = {};
  for (const [key, entry] of Object.entries(value)) {
    if (key === 'clientSecret') {
      continue;
    }
    sanitized[key] = stripClientSecret(entry);
  }
  return sanitized;
}

function toCompactSessionSummary(
  rawSession: CheckoutSession,
  allowUnassignedOperator = false,
): Record<string, unknown> {
  const session = sanitizeSessionTelemetry(withoutPending(rawSession), {
    allowUnassignedOperator,
  });
  const compactContext = stripClientSecret(session.context) as Record<string, unknown>;
  if (isPlainRecord(compactContext.finalQuote)) {
    const { trace: _trace, ...compactFinalQuote } = compactContext.finalQuote;
    compactContext.finalQuote = compactFinalQuote;
  }
  return {
    id: session.id,
    tenantId: session.tenantId,
    workflowId: session.workflowId,
    workflowVersion: session.workflowVersion,
    productId: session.productId,
    ...(session.quoteId !== undefined ? { quoteId: session.quoteId } : {}),
    ...(session.quoteSummary !== undefined
      ? { quoteSummary: stripClientSecret(session.quoteSummary) }
      : {}),
    ...(session.customerId !== undefined ? { customerId: session.customerId } : {}),
    ...(session.operatorId !== undefined ? { operatorId: session.operatorId } : {}),
    ...(session.revision !== undefined ? { revision: session.revision } : {}),
    currentState: session.currentState,
    status: session.status,
    ...(session.stateEnteredAt !== undefined ? { stateEnteredAt: session.stateEnteredAt } : {}),
    ...(session.stateTimeoutAt !== undefined ? { stateTimeoutAt: session.stateTimeoutAt } : {}),
    ...(session.latestTelemetry !== undefined
      ? { latestTelemetry: stripClientSecret(session.latestTelemetry) }
      : {}),
    context: compactContext,
    historyCount: session.history.length,
    createdAt: session.createdAt,
    updatedAt: session.updatedAt,
  };
}

function createSseResponse(
  reqSignal: AbortSignal,
  keepAliveMs: number,
  subscribe: (writer: SseStreamWriter) => () => void,
): Response {
  const encoder = new TextEncoder();
  let unsubscribe: (() => void) | null = null;
  let keepAliveTimer: ReturnType<typeof setInterval> | null = null;
  let onAbort: (() => void) | null = null;
  let closed = false;

  const cleanup = () => {
    closed = true;
    if (keepAliveTimer !== null) {
      clearInterval(keepAliveTimer);
      keepAliveTimer = null;
    }
    if (onAbort !== null) {
      reqSignal.removeEventListener('abort', onAbort);
      onAbort = null;
    }
    if (unsubscribe !== null) {
      const unsub = unsubscribe;
      unsubscribe = null;
      unsub();
    }
  };

  const stream = new ReadableStream<Uint8Array>({
    start: (controller) => {
      const enqueueRaw = (raw: string) => {
        if (closed) {
          return;
        }
        try {
          controller.enqueue(encoder.encode(raw));
        } catch {
          cleanup();
        }
      };

      const writer: SseStreamWriter = {
        sendEvent: (event) => enqueueRaw(formatSseFrame(event)),
        sendNotice: (event) => enqueueRaw(formatSseFrame(event, false)),
        sendComment: (comment) => enqueueRaw(`: ${comment}\n\n`),
        close: () => {
          cleanup();
          try {
            controller.close();
          } catch {
            // stream already closed
          }
        },
      };

      unsubscribe = subscribe(writer);
      if (closed) {
        cleanup();
        return;
      }

      if (reqSignal.aborted) {
        cleanup();
        try {
          controller.close();
        } catch {
          // stream already closed
        }
        return;
      }

      onAbort = () => {
        cleanup();
        try {
          controller.close();
        } catch {
          // stream already closed
        }
      };
      reqSignal.addEventListener('abort', onAbort, { once: true });

      if (Number.isFinite(keepAliveMs) && keepAliveMs > 0) {
        const timer = setInterval(() => {
          writer.sendComment('keep-alive');
        }, keepAliveMs);
        (timer as unknown as { unref?: () => void }).unref?.();
        keepAliveTimer = timer;
      }
    },
    cancel: () => {
      cleanup();
    },
  });

  return new Response(stream, {
    status: 200,
    headers: {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
    },
  });
}

export class Kinetik {
  public readonly app: Hono<{ Variables: AppVariables }>;
  public readonly fetch: (request: Request) => Response | Promise<Response>;

  private readonly config: KinetikServerConfig;
  private readonly now: () => string;
  private readonly generateId: (prefix: string) => string;
  private readonly defaultQuoteTtlSeconds: number;
  private readonly maxClientTimestampFutureSkewSeconds: number;
  private readonly clientTimestampFuturePolicy: 'flag' | 'reject';
  private readonly runner: TransitionRunner;
  private readonly tenantHubs = new Map<string, TenantEventHub>();
  /** One event-bus subscription and one session read per event for all viewers of a ride. */
  private readonly sessionHubs = new Map<string, TenantEventHub>();
  private readonly healthCheckTimeoutMs: number;
  private readonly tenantWorkflowCache = new Map<string, CheckoutWorkflow | null>();
  private sweeperTimer: ReturnType<typeof setInterval> | null = null;
  private sweeperInFlight = false;

  constructor(config: KinetikServerConfig) {
    if (
      config.maxClientTimestampFutureSkewSeconds !== undefined &&
      (typeof config.maxClientTimestampFutureSkewSeconds !== 'number' ||
        Number.isNaN(config.maxClientTimestampFutureSkewSeconds) ||
        config.maxClientTimestampFutureSkewSeconds < 0)
    ) {
      throw new KinetikError(
        'INVALID_CONFIG',
        'maxClientTimestampFutureSkewSeconds must be a non-negative finite number or Infinity',
      );
    }
    if (
      config.clientTimestampFuturePolicy !== undefined &&
      config.clientTimestampFuturePolicy !== 'flag' &&
      config.clientTimestampFuturePolicy !== 'reject'
    ) {
      throw new KinetikError(
        'INVALID_CONFIG',
        'clientTimestampFuturePolicy must be "flag" or "reject"',
      );
    }
    if (
      config.maxActiveSessionsPerOperator !== undefined &&
      (!Number.isInteger(config.maxActiveSessionsPerOperator) ||
        config.maxActiveSessionsPerOperator < 1)
    ) {
      throw new KinetikError(
        'INVALID_CONFIG',
        'maxActiveSessionsPerOperator must be a positive integer',
      );
    }
    if (
      config.operatorCapacityExcludeStates !== undefined &&
      config.operatorCapacityIncludeStates !== undefined
    ) {
      throw new KinetikError(
        'INVALID_CONFIG',
        'Cannot specify both operatorCapacityExcludeStates and operatorCapacityIncludeStates',
      );
    }
    for (const [key, states] of [
      ['operatorCapacityExcludeStates', config.operatorCapacityExcludeStates],
      ['operatorCapacityIncludeStates', config.operatorCapacityIncludeStates],
    ] as const) {
      if (
        states !== undefined &&
        (!Array.isArray(states) ||
          states.some((state) => typeof state !== 'string' || state.trim().length === 0))
      ) {
        throw new KinetikError('INVALID_CONFIG', `${key} must contain only non-empty strings`);
      }
    }
    if (
      config.healthCheckTimeoutMs !== undefined &&
      (typeof config.healthCheckTimeoutMs !== 'number' ||
        Number.isNaN(config.healthCheckTimeoutMs) ||
        config.healthCheckTimeoutMs < 0)
    ) {
      throw new KinetikError(
        'INVALID_CONFIG',
        'healthCheckTimeoutMs must be a non-negative number (0 disables the limit)',
      );
    }
    if (
      config.streamAuthRecheckSeconds !== undefined &&
      (typeof config.streamAuthRecheckSeconds !== 'number' ||
        !Number.isFinite(config.streamAuthRecheckSeconds) ||
        config.streamAuthRecheckSeconds <= 0)
    ) {
      throw new KinetikError(
        'INVALID_CONFIG',
        'streamAuthRecheckSeconds must be a positive finite number',
      );
    }
    this.config = config;
    this.healthCheckTimeoutMs = config.healthCheckTimeoutMs ?? DEFAULT_HEALTH_CHECK_TIMEOUT_MS;
    this.now = config.now ?? (() => new Date().toISOString());
    this.generateId = config.generateId ?? defaultGenerateId;
    this.defaultQuoteTtlSeconds = config.defaultQuoteTtlSeconds ?? 900;
    this.maxClientTimestampFutureSkewSeconds = config.maxClientTimestampFutureSkewSeconds ?? 300;
    this.clientTimestampFuturePolicy = config.clientTimestampFuturePolicy ?? 'flag';
    this.runner = new TransitionRunner({
      storage: config.storage,
      payments: config.payments,
      eventBus: config.eventBus,
      customEffectHandlers: config.customEffectHandlers,
      resolveFinalMetrics: config.resolveFinalMetrics,
      maxActiveSessionsPerOperator: config.maxActiveSessionsPerOperator,
      operatorCapacityExcludeStates:
        config.operatorCapacityExcludeStates !== undefined
          ? [...config.operatorCapacityExcludeStates]
          : undefined,
      operatorCapacityIncludeStates:
        config.operatorCapacityIncludeStates !== undefined
          ? [...config.operatorCapacityIncludeStates]
          : undefined,
      now: this.now,
      generateId: this.generateId,
      leaseSeconds: config.transitionLeaseSeconds ?? 120,
      inventoryTtlSeconds: config.inventoryReservationTtlSeconds ?? 900,
      allowClientPricingContext: config.allowClientPricingContext ?? false,
    });

    this.app = new Hono<{ Variables: AppVariables }>();
    this.registerErrorHandling();
    this.registerRoutes();
    this.fetch = (request: Request) => this.app.fetch(request);
  }

  /**
   * Scans a tenant for stuck pending transitions, expiring payment holds, and captured shortfalls.
   * By default runs in dry-run mode; pass `{ dryRun: false }` to safely resume eligible transitions.
   */
  async reconcile(
    tenantId: string,
    options?: ReconciliationOptions,
  ): Promise<ReconciliationReport> {
    return reconcileTenantSessions(
      {
        storage: this.config.storage,
        payments: this.config.payments,
        now: this.now,
        isLeased: (pending) => this.runner.isLeased(pending),
        finishPending: (session, pending) => this.finishPending(session, pending),
      },
      tenantId,
      options,
    );
  }

  /**
   * Lists stored workflow versions that would fail today's publish-time rules. Such versions keep
   * working for sessions (they are only checked structurally), so this never blocks traffic; run it
   * after an upgrade to find definitions worth republishing.
   */
  async auditStoredDefinitions(tenantId: string): Promise<StoredDefinitionAuditEntry[]> {
    const entries: StoredDefinitionAuditEntry[] = [];
    const latest = await this.config.storage.listWorkflows(tenantId);
    for (const head of latest) {
      const versions = await this.config.storage.listWorkflowVersions(tenantId, head.id);
      for (const workflow of versions.length > 0 ? versions : [head]) {
        const issues = auditWorkflowPublishRules(workflow);
        if (issues.length > 0) {
          entries.push({
            kind: 'workflow',
            id: workflow.id,
            version: workflow.version,
            issues: issues.map((issue) => ({
              code: issue.code,
              path: issue.path,
              message: issue.message,
            })),
          });
        }
      }
    }
    return entries;
  }
  /**
   * Executes a unified tenant sweep: fires due declarative state timeouts as `system:timeout`
   * through the CAS-safe transition pipeline, then runs `reconcile()`.
   */
  async sweep(tenantId: string, options?: SweepOptions): Promise<SweepReport> {
    return sweepTenant(
      {
        storage: this.config.storage,
        now: this.now,
        isLeased: (pending) => this.runner.isLeased(pending),
        loadSessionWorkflow: (session) => this.loadSessionWorkflow(session),
        dispatchSystemEvent: async ({
          tenantId: targetTenantId,
          session,
          workflow,
          event,
          payload,
          actor,
          idempotencyKey,
        }) => {
          const auth: KinetikAuthContext & { role: WorkflowActorRole } = {
            userId: actor.id,
            role: actor.role,
            tenantId: targetTenantId,
          };
          const requestHash = await hashRequest(actor.id, { event, payload });
          const result = await this.dispatchEventInternal({
            auth,
            session,
            workflow,
            eventName: event,
            payload,
            scopedEventKey: idempotencyKey,
            requestHash,
          });
          return { session: result.session, replayed: result.replayed };
        },
        reconcile: (targetTenantId, reconcileOptions) =>
          this.reconcile(targetTenantId, reconcileOptions),
      },
      tenantId,
      options,
    );
  }

  /**
   * Starts the periodic background sweeper configured in `config.sweeper` (or the given override).
   * Calls `.unref?.()` on the timer so Node processes and test runners do not hang on exit.
   */
  startSweeper(overrideConfig?: KinetikSweeperConfig): void {
    const sweeperConfig = overrideConfig ?? this.config.sweeper;
    if (!sweeperConfig) {
      throw new KinetikError(
        'INVALID_SWEEPER_CONFIG',
        'Sweeper configuration with intervalMs and tenantIds is required to start the sweeper',
      );
    }
    if (!Number.isFinite(sweeperConfig.intervalMs) || sweeperConfig.intervalMs <= 0) {
      throw new KinetikError(
        'INVALID_SWEEPER_CONFIG',
        'Sweeper intervalMs must be a positive finite number',
      );
    }

    this.stopSweeper();

    const runTick = async () => {
      if (this.sweeperInFlight) {
        return;
      }
      this.sweeperInFlight = true;
      try {
        for (const tenantId of sweeperConfig.tenantIds) {
          try {
            const report = await this.sweep(tenantId, sweeperConfig.options);
            sweeperConfig.onSweepComplete?.(report);
          } catch (error) {
            if (sweeperConfig.onSweepError) {
              sweeperConfig.onSweepError(error, tenantId);
            } else {
              this.notifyOnError(error, { method: 'SWEEP', path: 'sweeper', tenantId });
            }
          }
        }
      } finally {
        this.sweeperInFlight = false;
      }
    };

    const timer = setInterval(() => {
      void runTick();
    }, sweeperConfig.intervalMs);
    (timer as { unref?: () => void }).unref?.();
    this.sweeperTimer = timer;
  }

  private async runHealthCheckWithCause(): Promise<{
    health: StorageHealthResult;
    rawError?: unknown;
    timedOut?: boolean;
  }> {
    if (!this.config.storage.checkHealth) {
      return { health: { ok: true } };
    }
    const timeoutMs = this.healthCheckTimeoutMs;
    let timer: ReturnType<typeof setTimeout> | null = null;
    try {
      const check = Promise.resolve().then(() => this.config.storage.checkHealth?.());
      let outcome: StorageHealthResult | undefined | typeof HEALTH_TIMED_OUT;
      if (Number.isFinite(timeoutMs) && timeoutMs > 0) {
        // A hung database must not hang the probe: platforms would restart every instance at once.
        check.catch(() => {});
        outcome = await Promise.race([
          check,
          new Promise<typeof HEALTH_TIMED_OUT>((resolve) => {
            timer = setTimeout(() => resolve(HEALTH_TIMED_OUT), timeoutMs);
          }),
        ]);
      } else {
        outcome = await check;
      }
      if (outcome === HEALTH_TIMED_OUT) {
        const message = `Storage health check timed out after ${timeoutMs} ms`;
        return { health: { ok: false, message }, rawError: new Error(message), timedOut: true };
      }
      const health = outcome ?? { ok: true };
      const cause =
        typeof health === 'object' && health !== null && 'cause' in health
          ? (health as { cause?: unknown }).cause
          : undefined;
      return { health, rawError: cause };
    } catch (error) {
      const health: StorageHealthResult = {
        ok: false,
        message: error instanceof Error ? error.message : String(error),
      };
      Object.defineProperty(health, 'cause', {
        value: error,
        enumerable: false,
        configurable: true,
      });
      return { health, rawError: error };
    } finally {
      if (timer !== null) {
        clearTimeout(timer);
      }
    }
  }

  /**
   * Checks storage health when the configured adapter implements `checkHealth()`.
   * Returns `{ ok: true }` if the adapter does not expose a health check hook.
   */
  async checkHealth(): Promise<StorageHealthResult> {
    const { health } = await this.runHealthCheckWithCause();
    return health;
  }

  /** Stops the periodic background sweeper if it is running. */
  stopSweeper(): void {
    if (this.sweeperTimer !== null) {
      clearInterval(this.sweeperTimer);
      this.sweeperTimer = null;
    }
  }

  private notifyOnError(
    error: unknown,
    context: { method: string; path: string; tenantId?: string },
  ): void {
    try {
      Promise.resolve(this.config.onError?.(error, context)).catch(() => {});
    } catch {
      // Ignore errors thrown synchronously by user-provided onError callbacks.
    }
  }

  private get allowUnassignedOperatorTelemetry(): boolean {
    return this.config.operatorSessionAccess === 'tenant_wide';
  }

  private canOperatorAccessSession(
    workflow: CheckoutWorkflow | null,
    session: CheckoutSession,
    auth: KinetikAuthContext,
    action: SessionAction,
  ): boolean {
    if (this.config.operatorSessionAccess === 'tenant_wide') {
      return true;
    }
    const assignedOperatorId = getAssignedOperatorId(session);
    if (action === 'telemetry') {
      return assignedOperatorId !== undefined && assignedOperatorId === auth.userId;
    }
    if (assignedOperatorId !== undefined) {
      return assignedOperatorId === auth.userId;
    }
    if (session.status === 'completed') {
      return false;
    }
    return isStateClaimableByOperator(workflow, session.currentState);
  }

  private createEventEnvelope(
    tenantId: string,
    event: KinetikStreamEvent,
  ): SharedTenantEventEnvelope {
    let sessionPromise: Promise<CheckoutSession | null> | undefined;
    return {
      event,
      getSession: () => {
        if (!sessionPromise) {
          sessionPromise = this.config.storage.getSessionById(tenantId, event.sessionId);
        }
        return sessionPromise;
      },
    };
  }

  /**
   * Registers a listener on a hub that holds a single event-bus subscription for its key and
   * hands every listener the same envelope, so the session is read at most once per event however
   * many streams are open on this server instance.
   */
  private subscribeShared(
    hubs: Map<string, TenantEventHub>,
    key: string,
    tenantId: string,
    subscribeBus: (handler: (event: KinetikStreamEvent) => void) => () => void,
    listener: (envelope: SharedTenantEventEnvelope) => void,
  ): () => void {
    let hub = hubs.get(key);
    if (!hub) {
      const listeners = new Set<(envelope: SharedTenantEventEnvelope) => void>();
      listeners.add(listener);
      const unsubscribe = subscribeBus((event) => {
        const envelope = this.createEventEnvelope(tenantId, event);
        // Snapshot listeners so synchronous add/remove during dispatch cannot skip entries.
        for (const entry of Array.from(listeners)) {
          if (!listeners.has(entry)) {
            continue;
          }
          entry(envelope);
        }
      });
      hub = { listeners, unsubscribe };
      hubs.set(key, hub);
    } else {
      hub.listeners.add(listener);
    }

    const ownedHub = hub;
    let removed = false;
    return () => {
      if (removed) {
        return;
      }
      removed = true;
      const currentHub = hubs.get(key);
      if (currentHub !== ownedHub) {
        return;
      }
      currentHub.listeners.delete(listener);
      if (currentHub.listeners.size === 0) {
        hubs.delete(key);
        currentHub.unsubscribe();
      }
    };
  }

  private subscribeTenantShared(
    tenantId: string,
    listener: (envelope: SharedTenantEventEnvelope) => void,
  ): () => void {
    return this.subscribeShared(
      this.tenantHubs,
      tenantId,
      tenantId,
      (handler) => this.config.eventBus.subscribeTenant(tenantId, handler),
      listener,
    );
  }

  /** All viewers of one ride on this instance share a subscription and one read per event. */
  private subscribeSessionShared(
    tenantId: string,
    sessionId: string,
    listener: (envelope: SharedTenantEventEnvelope) => void,
  ): () => void {
    return this.subscribeShared(
      this.sessionHubs,
      JSON.stringify([tenantId, sessionId]),
      tenantId,
      (handler) => this.config.eventBus.subscribe(tenantId, sessionId, handler),
      listener,
    );
  }

  /**
   * Ends a stream when the credential it was opened with stops being valid: at `auth.expiresAt`,
   * or when `revalidateStreamAuth` says so. The client gets a final `stream.auth_expired` frame,
   * the stream closes, and the client reconnects with a fresh credential. Returns the cleanup that
   * clears both timers.
   */
  private guardStreamAuth(
    auth: KinetikAuthContext,
    frameSessionId: string,
    writer: SseStreamWriter,
  ): () => void {
    let stopped = false;
    let expiryTimer: ReturnType<typeof setTimeout> | null = null;
    let recheckTimer: ReturnType<typeof setInterval> | null = null;

    const stop = () => {
      stopped = true;
      if (expiryTimer !== null) {
        clearTimeout(expiryTimer);
        expiryTimer = null;
      }
      if (recheckTimer !== null) {
        clearInterval(recheckTimer);
        recheckTimer = null;
      }
    };

    const end = (reason: 'expired' | 'revoked') => {
      if (stopped) {
        return;
      }
      stop();
      writer.sendNotice({
        id: this.generateId('evt'),
        type: 'stream.auth_expired',
        tenantId: auth.tenantId,
        sessionId: frameSessionId,
        timestamp: this.now(),
        data: {
          reason,
          ...(reason === 'expired' && auth.expiresAt !== undefined
            ? { expiresAt: auth.expiresAt }
            : {}),
        },
      });
      writer.close();
    };

    const expiresAtMs = auth.expiresAt !== undefined ? Date.parse(auth.expiresAt) : Number.NaN;
    if (Number.isFinite(expiresAtMs)) {
      const serverNowMs = Date.parse(this.now());
      const remainingAtOpen =
        expiresAtMs - (Number.isFinite(serverNowMs) ? serverNowMs : Date.now());
      const deadline = Date.now() + Math.max(0, remainingAtOpen);
      const arm = () => {
        const remaining = deadline - Date.now();
        if (remaining <= 0) {
          end('expired');
          return;
        }
        const timer = setTimeout(arm, Math.min(remaining, MAX_TIMER_DELAY_MS));
        (timer as { unref?: () => void }).unref?.();
        expiryTimer = timer;
      };
      // Always asynchronous, so a stream never closes before its response exists.
      const timer = setTimeout(arm, Math.min(Math.max(0, remainingAtOpen), MAX_TIMER_DELAY_MS));
      (timer as { unref?: () => void }).unref?.();
      expiryTimer = timer;
    }

    const { revalidateStreamAuth, streamAuthRecheckSeconds } = this.config;
    if (revalidateStreamAuth && streamAuthRecheckSeconds !== undefined) {
      let checking = false;
      const timer = setInterval(() => {
        if (stopped || checking) {
          return;
        }
        checking = true;
        Promise.resolve()
          .then(() => revalidateStreamAuth(auth))
          .then(
            (stillValid) => {
              checking = false;
              if (!stillValid) {
                end('revoked');
              }
            },
            () => {
              // Fail closed: an unanswered check must not keep a stream open.
              checking = false;
              end('revoked');
            },
          );
      }, streamAuthRecheckSeconds * 1000);
      (timer as { unref?: () => void }).unref?.();
      recheckTimer = timer;
    }

    return stop;
  }

  /** An SSE response whose lifetime is bound to the caller's credential. */
  private openAuthBoundSseStream(
    c: AppContext,
    auth: KinetikAuthContext,
    frameSessionId: string,
    subscribe: (writer: SseStreamWriter) => () => void,
  ): Response {
    const keepAliveMs = this.config.sseKeepAliveMs ?? DEFAULT_SSE_KEEP_ALIVE_MS;
    return createSseResponse(c.req.raw.signal, keepAliveMs, (writer) => {
      const unsubscribe = subscribe(writer);
      const stopGuard = this.guardStreamAuth(auth, frameSessionId, writer);
      return () => {
        stopGuard();
        unsubscribe();
      };
    });
  }

  private async resolveWorkflowCached(
    session: CheckoutSession,
    workflowCache: Map<string, CheckoutWorkflow | null>,
  ): Promise<CheckoutWorkflow | null> {
    const cacheKey = JSON.stringify([
      session.tenantId,
      session.workflowId,
      session.workflowVersion,
    ]);
    if (workflowCache.has(cacheKey)) {
      const cached = workflowCache.get(cacheKey) ?? null;
      workflowCache.delete(cacheKey);
      workflowCache.set(cacheKey, cached);
      return cached;
    }
    const { workflow, cacheable } = await this.findSessionWorkflowWithCacheability(session);
    if (cacheable && workflow !== null) {
      if (workflowCache.has(cacheKey)) {
        workflowCache.delete(cacheKey);
      } else if (workflowCache.size >= MAX_TENANT_WORKFLOW_CACHE_ENTRIES) {
        const oldestKey = workflowCache.keys().next().value;
        if (oldestKey !== undefined) {
          workflowCache.delete(oldestKey);
        }
      }
      workflowCache.set(cacheKey, workflow);
    }
    return workflow;
  }

  private async buildCompactTenantSnapshot(
    auth: KinetikAuthContext,
    reason: 'initial' | 'truncated',
    mode: 'admin' | 'operator',
    workflowCache: Map<string, CheckoutWorkflow | null>,
    isClosed: () => boolean,
  ): Promise<KinetikStreamEvent | null> {
    const visibleSessions: CheckoutSession[] = [];
    let hasMore = false;

    if (mode === 'admin') {
      const page = await this.config.storage.listSessionsPage(auth.tenantId, {
        limit: SNAPSHOT_SESSION_LIMIT,
      });
      if (isClosed()) {
        return null;
      }
      visibleSessions.push(...page.sessions);
      hasMore = page.nextCursor !== null;
    } else {
      let pageCursor: string | undefined;
      for (let scan = 0; scan < SNAPSHOT_MAX_PAGE_SCANS; scan += 1) {
        if (isClosed()) {
          return null;
        }
        const page = await this.config.storage.listSessionsPage(auth.tenantId, {
          limit: SNAPSHOT_SESSION_LIMIT,
          cursor: pageCursor,
        });
        for (const session of page.sessions) {
          if (isClosed()) {
            return null;
          }
          if (await this.canAccessSession(auth, session, 'stream', workflowCache)) {
            if (visibleSessions.length < SNAPSHOT_SESSION_LIMIT) {
              visibleSessions.push(session);
            } else {
              hasMore = true;
              break;
            }
          }
        }
        if (hasMore || page.nextCursor === null) {
          break;
        }
        if (scan === SNAPSHOT_MAX_PAGE_SCANS - 1) {
          hasMore = true;
        }
        pageCursor = page.nextCursor;
      }
    }

    if (isClosed()) {
      return null;
    }
    const hydratedSessions = await this.hydrateSessionQuoteSummaries(
      auth.tenantId,
      visibleSessions,
    );
    if (isClosed()) {
      return null;
    }
    const compactSessions = hydratedSessions.map((session) =>
      toCompactSessionSummary(session, this.allowUnassignedOperatorTelemetry),
    );
    return {
      id: this.generateId('evt'),
      type: 'tenant.snapshot',
      tenantId: auth.tenantId,
      sessionId: '*',
      timestamp: this.now(),
      data: {
        reason,
        truncated: reason === 'truncated',
        sessions: compactSessions,
        hasMore,
      },
    };
  }

  private async buildOperatorUnavailableEvent(
    auth: KinetikAuthContext,
    event: KinetikStreamEvent,
    postTransitionSession: CheckoutSession,
    workflowCache: Map<string, CheckoutWorkflow | null>,
  ): Promise<KinetikStreamEvent | null> {
    if (
      auth.role !== 'operator' ||
      event.type !== 'session.transitioned' ||
      this.config.operatorSessionAccess === 'tenant_wide' ||
      typeof event.data.fromState !== 'string' ||
      typeof event.data.toState !== 'string'
    ) {
      return null;
    }

    const fromState = event.data.fromState;
    const toState = event.data.toState;
    const previousOperatorId = getPreviousOperatorId(event.data);
    const wasAssignedToCaller = previousOperatorId === auth.userId;
    const workflow =
      !wasAssignedToCaller || this.config.authorizeSession
        ? await this.resolveWorkflowCached(postTransitionSession, workflowCache)
        : null;
    const wasOpenOfferLost =
      previousOperatorId === undefined &&
      isStateClaimableByOperator(workflow, fromState) &&
      (!isStateClaimableByOperator(workflow, toState) || hasExecutedAssignOperator(event.data));

    if (!wasAssignedToCaller && !wasOpenOfferLost) {
      return null;
    }

    if (this.config.authorizeSession) {
      const base = withoutPending(postTransitionSession);
      let preSession: CheckoutSession;
      if (previousOperatorId !== undefined) {
        preSession = {
          ...base,
          currentState: fromState,
          status: workflow?.states[fromState]?.terminal ? 'completed' : 'active',
          operatorId: previousOperatorId,
          context: { ...base.context, operatorId: previousOperatorId },
        };
      } else {
        const { operatorId: _removedContextOperatorId, ...nextContext } = base.context;
        const { operatorId: _removedOperatorId, ...rest } = base;
        preSession = {
          ...rest,
          currentState: fromState,
          status: workflow?.states[fromState]?.terminal ? 'completed' : 'active',
          context: nextContext,
        };
      }

      try {
        const preAuthorized = await this.config.authorizeSession({
          auth,
          session: preSession,
          action: 'stream',
        });
        if (!preAuthorized) {
          return null;
        }
      } catch {
        return null;
      }
    }

    return {
      id: event.id,
      type: 'session.unavailable',
      tenantId: event.tenantId,
      sessionId: event.sessionId,
      timestamp: event.timestamp,
      data: {
        sessionId: event.sessionId,
        fromState,
        toState,
      },
    };
  }

  private async filterOperatorStreamEvent(
    auth: KinetikAuthContext,
    envelope: SharedTenantEventEnvelope,
    workflowCache: Map<string, CheckoutWorkflow | null>,
  ): Promise<KinetikStreamEvent | null> {
    const { event } = envelope;
    if (event.tenantId !== auth.tenantId || event.type === 'tenant.snapshot') {
      return null;
    }
    if (
      auth.role === 'operator' &&
      event.type === 'session.telemetry' &&
      this.config.operatorSessionAccess !== 'tenant_wide' &&
      event.data.actorRole === 'operator' &&
      typeof event.data.actorId === 'string' &&
      event.data.actorId !== auth.userId
    ) {
      return null;
    }
    const session = await envelope.getSession();
    if (!session) {
      return null;
    }
    const allowed = await this.canAccessSession(auth, session, 'stream', workflowCache);
    if (allowed) {
      if (isStaleOperatorTelemetryEvent(event, session, this.allowUnassignedOperatorTelemetry)) {
        return null;
      }
      return {
        ...event,
        data: stripClientSecret(event.data) as Record<string, unknown>,
      };
    }

    return this.buildOperatorUnavailableEvent(auth, event, session, workflowCache);
  }

  private createTenantSseStream(
    c: AppContext,
    auth: KinetikAuthContext,
    mode: 'admin' | 'operator',
  ): Response {
    const allowedTypes = parseEventTypesQuery(c.req.query('types'));
    const lastEventId = c.req.header('Last-Event-ID')?.trim() || undefined;

    return this.openAuthBoundSseStream(c, auth, '*', (writer) => {
      let closed = false;
      let phase: 'buffering' | 'live' = 'buffering';
      const bufferedLive: SharedTenantEventEnvelope[] = [];
      const seenIds = new Set<string>();
      const workflowCache = this.tenantWorkflowCache;
      const operatorQueue: SharedTenantEventEnvelope[] = [];
      let operatorDraining = false;

      const matchesFilter = (event: KinetikStreamEvent): boolean =>
        !allowedTypes || allowedTypes.has(event.type);

      const processOperatorQueue = async () => {
        if (operatorDraining || closed) {
          return;
        }
        operatorDraining = true;
        try {
          while (!closed && operatorQueue.length > 0) {
            const next = operatorQueue.shift();
            if (!next) {
              continue;
            }
            let outgoing: KinetikStreamEvent | null = null;
            try {
              outgoing = await this.filterOperatorStreamEvent(auth, next, workflowCache);
            } catch {
              // Fail closed on lookup failures so unauthorized data is never emitted.
              outgoing = null;
            }
            if (closed || !outgoing || !matchesFilter(outgoing)) {
              continue;
            }
            writer.sendEvent(outgoing);
          }
        } finally {
          operatorDraining = false;
          if (!closed && operatorQueue.length > 0) {
            void processOperatorQueue();
          }
        }
      };

      const dispatchEvent = (envelope: SharedTenantEventEnvelope) => {
        if (closed) {
          return;
        }
        if (mode === 'admin') {
          if (matchesFilter(envelope.event)) {
            writer.sendEvent(envelope.event);
          }
          return;
        }
        operatorQueue.push(envelope);
        void processOperatorQueue();
      };

      // Subscribe before replay/snapshot so live arrivals during async fetches are buffered without gaps.
      const unsubBus = this.subscribeTenantShared(auth.tenantId, (envelope) => {
        if (closed) {
          return;
        }
        if (phase === 'buffering') {
          bufferedLive.push(envelope);
          return;
        }
        dispatchEvent(envelope);
      });

      writer.sendComment('connected');

      void (async () => {
        try {
          if (lastEventId) {
            let replay: { events: KinetikStreamEvent[]; truncated: boolean } = {
              events: [],
              truncated: true,
            };
            if (typeof this.config.eventBus.listTenantEventsAfter === 'function') {
              try {
                replay = await this.config.eventBus.listTenantEventsAfter(
                  auth.tenantId,
                  lastEventId,
                );
              } catch {
                replay = { events: [], truncated: true };
              }
            }
            if (closed) {
              return;
            }
            if (replay.truncated) {
              const snapshot = await this.buildCompactTenantSnapshot(
                auth,
                'truncated',
                mode,
                workflowCache,
                () => closed,
              );
              if (closed || !snapshot) {
                return;
              }
              writer.sendEvent(snapshot);
            } else {
              for (const event of replay.events) {
                if (closed) {
                  return;
                }
                if (seenIds.has(event.id)) {
                  continue;
                }
                seenIds.add(event.id);
                dispatchEvent(this.createEventEnvelope(auth.tenantId, event));
              }
            }
          } else {
            const snapshot = await this.buildCompactTenantSnapshot(
              auth,
              'initial',
              mode,
              workflowCache,
              () => closed,
            );
            if (closed || !snapshot) {
              return;
            }
            writer.sendEvent(snapshot);
          }

          while (!closed && bufferedLive.length > 0) {
            const batch = bufferedLive.splice(0, bufferedLive.length);
            for (const envelope of batch) {
              if (seenIds.has(envelope.event.id)) {
                continue;
              }
              seenIds.add(envelope.event.id);
              dispatchEvent(envelope);
            }
          }
          phase = 'live';
          seenIds.clear();
        } catch {
          // Swallow stream initialization failures after disconnect/errors without unhandled rejections.
        }
      })();

      return () => {
        closed = true;
        bufferedLive.length = 0;
        operatorQueue.length = 0;
        seenIds.clear();
        unsubBus();
      };
    });
  }

  private async findSessionWorkflowWithCacheability(
    session: CheckoutSession,
  ): Promise<{ workflow: CheckoutWorkflow | null; cacheable: boolean }> {
    const { tenantId, workflowId, workflowVersion } = session;
    const versioned = await this.config.storage.getWorkflowVersion(
      tenantId,
      workflowId,
      workflowVersion,
    );
    if (versioned !== null) {
      return { workflow: versioned, cacheable: true };
    }
    const fallback = await this.config.storage.getWorkflowById(tenantId, workflowId);
    return { workflow: fallback, cacheable: false };
  }

  private async findSessionWorkflow(session: CheckoutSession): Promise<CheckoutWorkflow | null> {
    const { workflow } = await this.findSessionWorkflowWithCacheability(session);
    return workflow;
  }

  private async canAccessSession(
    auth: KinetikAuthContext,
    rawSession: CheckoutSession,
    action: SessionAction,
    workflowCache?: Map<string, CheckoutWorkflow | null>,
    dispatched?: { event?: string; payload: Record<string, unknown> },
  ): Promise<boolean> {
    const clean = withoutPending(rawSession);
    let allowed = true;
    if (auth.role === 'auditor') {
      allowed = action === 'read' || action === 'stream';
    } else if (auth.role === 'customer') {
      allowed = clean.customerId === auth.userId;
    } else if (auth.role === 'operator') {
      const assignedOperatorId =
        clean.operatorId ??
        (typeof clean.context.operatorId === 'string' && clean.context.operatorId.length > 0
          ? clean.context.operatorId
          : undefined);
      let workflow: CheckoutWorkflow | null = null;
      if (
        this.config.operatorSessionAccess !== 'tenant_wide' &&
        action !== 'telemetry' &&
        assignedOperatorId === undefined
      ) {
        workflow = workflowCache
          ? await this.resolveWorkflowCached(clean, workflowCache)
          : await this.findSessionWorkflow(clean);
      }
      allowed = this.canOperatorAccessSession(workflow, clean, auth, action);
    }
    if (allowed && this.config.authorizeSession) {
      allowed = await this.config.authorizeSession({
        auth,
        session: clean,
        action,
        ...(dispatched
          ? {
              ...(dispatched.event !== undefined ? { event: dispatched.event } : {}),
              payload: dispatched.payload,
            }
          : {}),
      });
    }
    return allowed;
  }

  /** Loads a session the caller may access. Others look missing, so IDs cannot be probed. */
  private async loadSession(
    auth: KinetikAuthContext,
    sessionId: string,
    action: SessionAction,
    dispatched?: { event?: string; payload: Record<string, unknown> },
  ): Promise<CheckoutSession> {
    const rawSession = await this.config.storage.getSessionById(auth.tenantId, sessionId);
    if (
      !rawSession ||
      !(await this.canAccessSession(auth, rawSession, action, undefined, dispatched))
    ) {
      throw new HttpError(404, 'SESSION_NOT_FOUND', `Checkout session "${sessionId}" not found`);
    }
    return sanitizeSessionTelemetry(rawSession, {
      allowUnassignedOperator: this.allowUnassignedOperatorTelemetry,
    });
  }

  private async loadWorkflow(tenantId: string, workflowId: string): Promise<CheckoutWorkflow> {
    const workflow = await this.config.storage.getWorkflowById(tenantId, workflowId);
    if (!workflow) {
      throw new HttpError(404, 'WORKFLOW_NOT_FOUND', `Workflow "${workflowId}" not found`);
    }
    return workflow;
  }

  /** The workflow version the session started with, whatever was published since. */
  private async loadSessionWorkflow(session: CheckoutSession): Promise<CheckoutWorkflow> {
    const { tenantId, workflowId, workflowVersion } = session;
    return (
      (await this.config.storage.getWorkflowVersion(tenantId, workflowId, workflowVersion)) ??
      // Sessions from before versions were kept can only continue on the current one.
      (await this.loadWorkflow(tenantId, workflowId))
    );
  }

  private async evaluateQuoteRequest(
    auth: KinetikAuthContext,
    body: Record<string, unknown>,
    options: { lookupStoredCustomer: boolean },
  ) {
    const productSlug = typeof body.productSlug === 'string' ? body.productSlug : undefined;
    const productId = typeof body.productId === 'string' ? body.productId : undefined;
    if (!productSlug && !productId) {
      throw new HttpError(400, 'MISSING_PRODUCT', 'Either productSlug or productId is required');
    }

    const product = productId
      ? await this.config.storage.getProductById(auth.tenantId, productId)
      : await this.config.storage.getProductBySlug(auth.tenantId, productSlug as string);

    if (!product || !product.active) {
      throw new HttpError(404, 'PRODUCT_NOT_FOUND', 'Active product not found');
    }

    const ruleSetId =
      typeof body.ruleSetId === 'string' ? body.ruleSetId : product.defaultRuleSetId;
    if (!ruleSetId) {
      throw new HttpError(
        400,
        'MISSING_RULESET',
        `No ruleSetId supplied and product "${product.slug}" has no defaultRuleSetId`,
      );
    }

    if (!isBackOfficeRole(auth.role) && ruleSetId !== product.defaultRuleSetId) {
      throw new HttpError(
        403,
        'RULESET_NOT_ALLOWED',
        "Customers and operators can only be quoted with the product's default ruleset",
      );
    }

    const ruleSet = await this.config.storage.getRuleSetById(auth.tenantId, ruleSetId);
    if (!ruleSet) {
      throw new HttpError(404, 'RULESET_NOT_FOUND', `RuleSet "${ruleSetId}" not found`);
    }

    const inputs = isPlainRecord(body.inputs) ? body.inputs : {};
    const inputCheck = validateProductInputs(product, inputs);
    if (!inputCheck.success) {
      throw inputCheck.error;
    }

    const timestamp = this.now();
    let storedCustomer: Customer | null = null;
    if (options.lookupStoredCustomer) {
      const requestedCustomerId =
        isPlainRecord(body.customer) && typeof body.customer.id === 'string'
          ? body.customer.id
          : undefined;
      const targetCustomerId = isBackOfficeRole(auth.role)
        ? (requestedCustomerId ?? auth.customerId)
        : (auth.customerId ?? auth.userId);
      storedCustomer = targetCustomerId
        ? await this.config.storage.getCustomerById(auth.tenantId, targetCustomerId)
        : null;
    }

    const quoteContext = await resolveQuoteContext({
      auth,
      body,
      product,
      inputs,
      timestamp,
      config: this.config,
      storedCustomer,
    });

    const cartParsed = CartContextSchema.safeParse({
      quantity: body.quantity ?? 1,
      inputs,
      metrics: quoteContext.metrics,
      promoCodes: Array.isArray(body.promoCodes) ? body.promoCodes : undefined,
      customer: quoteContext.customer,
      metadata: isPlainRecord(body.metadata) ? body.metadata : undefined,
    });
    if (!cartParsed.success) {
      throw new KinetikValidationError(
        'Invalid cart context',
        cartParsed.error.issues.map((i) => ({
          path: i.path.join('.'),
          message: i.message,
          code: i.code,
        })),
      );
    }
    const cartContext: CartContext = cartParsed.data;

    const envParsed = EnvironmentContextSchema.safeParse(quoteContext.environment);
    if (!envParsed.success) {
      throw new KinetikValidationError(
        'Invalid environment context',
        envParsed.error.issues.map((i) => ({
          path: i.path.join('.'),
          message: i.message,
          code: i.code,
        })),
      );
    }
    const environmentContext: EnvironmentContext = envParsed.data;

    const result = evaluatePricing(product, cartContext, environmentContext, ruleSet);
    if (!result.eligible) {
      throw new HttpError(422, 'QUOTE_INELIGIBLE', 'Requested quote is ineligible', {
        details: {
          rejections: result.rejections,
          trace: result.trace,
        },
      });
    }

    if (result.totalMinor < 0) {
      throw new HttpError(
        422,
        'INVALID_QUOTE_TOTAL',
        `Quote total cannot be negative (${result.totalMinor})`,
      );
    }

    return {
      product,
      ruleSet,
      cartContext,
      environmentContext,
      result,
      timestamp,
    };
  }

  private async loadStock(tenantId: string, sku: string): Promise<StockLevel> {
    const stock = await this.config.storage.getStockLevel(tenantId, sku, this.now());
    if (!stock) {
      throw new HttpError(404, 'STOCK_NOT_FOUND', `No stock has been set for SKU "${sku}"`);
    }
    return stock;
  }

  private async ensureCustomerPaymentProfile(
    tenantId: string,
    customerId: string,
    existing: Customer | null,
    options: {
      createIfMissing: boolean;
      defaultIdentities?: Customer['identities'];
      idempotencyKey?: string;
    },
  ): Promise<{ customer: Customer; provider: string; paymentCustomerId: string }> {
    if (existing) {
      const found = findExistingPaymentCustomer(existing.paymentCustomers);
      if (found) {
        return {
          customer: existing,
          provider: found.provider,
          paymentCustomerId: found.paymentCustomerId,
        };
      }
    }
    if (!this.config.payments.ensureCustomer) {
      throw new HttpError(
        501,
        'PAYMENT_CUSTOMER_UNSUPPORTED',
        'The payment adapter does not support customer provisioning',
      );
    }
    return ensureStoredPaymentCustomer({
      tenantId,
      customerId,
      existingCustomer: existing,
      createCustomerIfMissing: options.createIfMissing,
      defaultIdentities: options.defaultIdentities,
      idempotencyKey: options.idempotencyKey,
      nowIso: this.now(),
      storage: this.config.storage,
      payments: this.config.payments,
    });
  }

  private requireUnlocked(session: CheckoutSession): void {
    if (session.pendingTransition && this.runner.isLeased(session.pendingTransition)) {
      throw new HttpError(
        409,
        'TRANSITION_IN_PROGRESS',
        `Another transition is in progress for checkout session "${session.id}"`,
      );
    }
  }

  private async loadQuoteSummary(
    tenantId: string,
    session: CheckoutSession,
    preloadedQuote?: StoredQuote | null,
  ): Promise<SessionQuoteSummary | null> {
    if (session.quoteSummary) {
      return session.quoteSummary;
    }
    if (!session.quoteId) {
      return null;
    }
    const quote =
      preloadedQuote?.id === session.quoteId
        ? preloadedQuote
        : await this.config.storage.getQuoteById(tenantId, session.quoteId);
    return quote ? toQuoteSummary(quote) : null;
  }

  private async hydrateSessionQuoteSummaries(
    tenantId: string,
    sessions: CheckoutSession[],
  ): Promise<CheckoutSession[]> {
    const missingQuoteIds = Array.from(
      new Set(
        sessions
          .filter(
            (session): session is CheckoutSession & { quoteId: string } =>
              session.quoteSummary === undefined && typeof session.quoteId === 'string',
          )
          .map((session) => session.quoteId),
      ),
    );
    if (missingQuoteIds.length === 0) {
      return sessions;
    }

    const fetchedQuotes =
      typeof this.config.storage.getQuotesByIds === 'function'
        ? await this.config.storage.getQuotesByIds(tenantId, missingQuoteIds)
        : (
            await Promise.all(
              missingQuoteIds.map((quoteId) => this.config.storage.getQuoteById(tenantId, quoteId)),
            )
          ).filter((quote): quote is StoredQuote => quote !== null);

    if (fetchedQuotes.length === 0) {
      return sessions;
    }

    const summaryByQuoteId = new Map<string, SessionQuoteSummary>();
    for (const quote of fetchedQuotes) {
      summaryByQuoteId.set(quote.id, toQuoteSummary(quote));
    }

    return sessions.map((session) => {
      if (session.quoteSummary !== undefined || !session.quoteId) {
        return session;
      }
      const summary = summaryByQuoteId.get(session.quoteId);
      return summary ? { ...session, quoteSummary: summary } : session;
    });
  }

  private async completeSessionCreation(
    auth: KinetikAuthContext & { role: WorkflowActorRole },
    session: CheckoutSession,
    workflow: CheckoutWorkflow,
    effectsExecuted: ExecutedEffectRecord[],
    idempotency: { key: string; scope: string; requestHash: string } | undefined,
    preloadedQuote?: StoredQuote | null,
  ) {
    const timestamp = this.now();
    await this.config.eventBus.publish({
      id: this.generateId('evt'),
      type: 'session.created',
      tenantId: auth.tenantId,
      sessionId: session.id,
      timestamp,
      data: {
        currentState: session.currentState,
        status: session.status,
        productId: session.productId,
        quoteId: session.quoteId,
      },
    });

    const quoteSummary = await this.loadQuoteSummary(auth.tenantId, session, preloadedQuote);
    const responseBody = success({
      session,
      currentStep: workflow.states[session.currentState]?.uiStepSchema ?? null,
      availableTransitions: getAvailableTransitions(
        workflow,
        session,
        {
          id: auth.userId,
          role: auth.role,
        },
        undefined,
        timestamp,
      ),
      effectsExecuted,
      quoteSummary,
    });

    if (idempotency) {
      await this.config.storage.saveIdempotencyRecord(auth.tenantId, {
        ...idempotency,
        tenantId: auth.tenantId,
        statusCode: 201,
        responseBody,
        createdAt: timestamp,
      });
    }
    return responseBody;
  }

  private async publishDefinitionsSequentially(
    tenantId: string,
    input: PublishDefinitionsInput,
  ): Promise<PublishDefinitionsResult> {
    const alreadyPublished: string[] = [];
    const savedProducts: Product[] = [];
    for (const entry of input.products ?? []) {
      try {
        const savedProduct = await this.config.storage.saveProduct(
          tenantId,
          entry.product,
          entry.options,
        );
        savedProducts.push(savedProduct);
        alreadyPublished.push(`Product (${savedProduct.slug} v${savedProduct.version})`);
      } catch (error) {
        wrapPublishArtifactError(error, 'product', entry.product.id, 'Product', alreadyPublished);
      }
    }

    let savedRuleSet: RuleSet | undefined;
    if (input.ruleSet) {
      try {
        savedRuleSet = await this.config.storage.saveRuleSet(
          tenantId,
          input.ruleSet.ruleSet,
          input.ruleSet.options,
        );
        alreadyPublished.push(`RuleSet (${savedRuleSet.id} v${savedRuleSet.version})`);
      } catch (error) {
        wrapPublishArtifactError(
          error,
          'ruleSet',
          input.ruleSet.ruleSet.id,
          'RuleSet',
          alreadyPublished,
        );
      }
    }

    let savedWorkflow: CheckoutWorkflow | undefined;
    if (input.workflow) {
      try {
        savedWorkflow = await this.config.storage.saveWorkflow(
          tenantId,
          input.workflow.workflow,
          input.workflow.options,
        );
      } catch (error) {
        wrapPublishArtifactError(
          error,
          'workflow',
          input.workflow.workflow.id,
          'Workflow',
          alreadyPublished,
        );
      }
    }

    return {
      products: savedProducts,
      ...(savedRuleSet !== undefined ? { ruleSet: savedRuleSet } : {}),
      ...(savedWorkflow !== undefined ? { workflow: savedWorkflow } : {}),
    };
  }

  private async publishTransition(
    session: CheckoutSession,
    event: string | undefined,
    fromState: string,
    actor: WorkflowActor,
    effectsExecuted: ExecutedEffectRecord[],
    timestamp: string,
  ): Promise<void> {
    await this.config.eventBus.publish({
      id: this.generateId('evt'),
      type: 'session.transitioned',
      tenantId: session.tenantId,
      sessionId: session.id,
      timestamp,
      data: {
        event,
        fromState,
        toState: session.currentState,
        status: session.status,
        actor,
        effectsExecuted,
      },
    });
  }

  /** The payment the customer has to authenticate. Only the session's owner gets its secret. */
  private async describePendingPayment(
    auth: KinetikAuthContext,
    session: CheckoutSession,
  ): Promise<PendingPayment | null> {
    const pending = session.pendingTransition;
    if (!pending?.awaitingPayment) {
      return null;
    }
    const { paymentIntentId } = pending.awaitingPayment;
    const base = { event: pending.event, paymentIntentId };
    if (auth.role !== 'customer') {
      return { ...base, status: 'requires_action' };
    }
    try {
      const intent = await this.config.payments.getPaymentIntent(auth.tenantId, paymentIntentId);
      return {
        ...base,
        status: intent?.status ?? 'requires_action',
        ...(intent?.clientSecret ? { clientSecret: intent.clientSecret } : {}),
      };
    } catch {
      // The session stays readable while the payment provider is down.
      return { ...base, status: 'requires_action' };
    }
  }

  private async describeSession(auth: KinetikAuthContext, stored: CheckoutSession) {
    const session = sanitizeSessionTelemetry(withoutPending(stored), {
      allowUnassignedOperator: this.allowUnassignedOperatorTelemetry,
    });
    const [workflow, pendingPayment, quoteSummary] = await Promise.all([
      this.loadSessionWorkflow(session),
      this.describePendingPayment(auth, stored),
      this.loadQuoteSummary(auth.tenantId, session),
    ]);
    return {
      session,
      currentStep: workflow.states[session.currentState]?.uiStepSchema ?? null,
      availableTransitions:
        auth.role === 'auditor'
          ? []
          : getAvailableTransitions(
              workflow,
              session,
              {
                id: auth.userId,
                role: auth.role,
              },
              undefined,
              this.now(),
            ),
      pendingPayment,
      quoteSummary,
    };
  }

  /** Continues an unfinished transition on behalf of the actor who started it. */
  private async finishPending(
    session: CheckoutSession,
    pending: PendingTransition,
  ): Promise<CheckoutSession> {
    const { tenantId } = session;
    const { actor } = pending;
    this.requireUnlocked(session);
    const workflow = await this.loadSessionWorkflow(session);
    const result = await this.runner.resume(tenantId, session, pending);

    if (pending.kind === 'create') {
      const idempotency =
        pending.idempotencyKey && pending.requestHash
          ? {
              key: pending.idempotencyKey,
              scope: `create_session:${actor.id}`,
              requestHash: pending.requestHash,
            }
          : undefined;
      await this.completeSessionCreation(
        { tenantId, userId: actor.id, role: actor.role },
        result.session,
        workflow,
        result.effectsExecuted,
        idempotency,
      );
    } else {
      const timestamp = this.now();
      await this.publishTransition(
        result.session,
        pending.event,
        session.currentState,
        actor,
        result.effectsExecuted,
        timestamp,
      );
      if (pending.idempotencyKey && pending.requestHash) {
        const prefix = `${actor.id}:`;
        const rawKey = pending.idempotencyKey.startsWith(prefix)
          ? pending.idempotencyKey.slice(prefix.length)
          : pending.idempotencyKey;
        const responseBody = success({
          session: result.session,
          fromState: session.currentState,
          toState: result.session.currentState,
          event: pending.event,
          currentStep: workflow.states[result.session.currentState]?.uiStepSchema ?? null,
          availableTransitions: getAvailableTransitions(
            workflow,
            result.session,
            actor,
            undefined,
            timestamp,
          ),
          effectsExecuted: result.effectsExecuted,
          replayed: false,
        });
        await this.config.storage.saveIdempotencyRecord(tenantId, {
          key: rawKey,
          tenantId,
          scope: `session_event:${session.id}:${actor.id}`,
          requestHash: pending.requestHash,
          statusCode: 200,
          responseBody,
          createdAt: timestamp,
        });
      }
    }
    return result.session;
  }

  /** Continues an interrupted event transition when the caller retries the same event. */
  private async resumeEvent(
    auth: KinetikAuthContext & { role: WorkflowActorRole },
    workflow: CheckoutWorkflow,
    session: CheckoutSession,
    pending: PendingTransition,
    request: {
      event: string;
      payload: Record<string, unknown>;
      idempotencyKey?: string;
      requestHash: string;
    },
  ) {
    if (pending.kind !== 'event' || pending.event !== request.event) {
      throw new HttpError(
        409,
        'TRANSITION_PENDING',
        `Checkout session "${session.id}" has an unfinished "${pending.event ?? 'create'}" transition; retry it first`,
        { details: { event: pending.event } },
      );
    }
    if (request.idempotencyKey && request.idempotencyKey === pending.idempotencyKey) {
      requireSameRequest(pending.requestHash, request.requestHash);
    }

    // After an unknown outcome the original request must be repeated exactly, because the provider
    // may already have carried it out. After a certain failure the caller may correct the payload.
    const isDefinitive = pending.lastFailure === 'definitive';
    const payload = isDefinitive ? request.payload : pending.payload;
    const actor: WorkflowActor = isDefinitive
      ? { id: auth.userId, role: auth.role }
      : pending.actor;
    const check = canTransition(workflow, session, {
      event: request.event,
      actor: { id: auth.userId, role: auth.role },
      payload,
      timestamp: pending.startedAt,
    });
    if (!check.allowed) {
      throw new KinetikWorkflowError(check.code, check.reason, {
        fromState: session.currentState,
        event: request.event,
        actorRole: auth.role,
      });
    }
    if (check.transition.target !== pending.outcome.currentState) {
      throw new HttpError(
        409,
        'TRANSITION_PENDING',
        `The unfinished "${request.event}" transition leads to a different state than this request`,
        { details: { event: pending.event } },
      );
    }

    const keys = pending.outcome.processedIdempotencyKeys;
    const allowedPayloadKeys = check.transition.payloadSchema?.properties
      ? Object.keys(check.transition.payloadSchema.properties)
      : Object.keys(payload);
    const mergedPayload: Record<string, unknown> = {};
    if (isDefinitive) {
      for (const key of allowedPayloadKeys) {
        if (!RESERVED_CONTEXT_KEY_SET.has(key) && Object.hasOwn(payload, key)) {
          mergedPayload[key] = payload[key];
        }
      }
    }
    return this.runner.resume(auth.tenantId, session, {
      ...pending,
      actor,
      payload,
      outcome: {
        ...pending.outcome,
        context: isDefinitive
          ? { ...pending.outcome.context, ...mergedPayload }
          : pending.outcome.context,
        processedIdempotencyKeys:
          request.idempotencyKey && !keys.includes(request.idempotencyKey)
            ? [...keys, request.idempotencyKey]
            : keys,
      },
    });
  }

  /**
   * After a transition lost its claim before anything was journaled or executed: returns the
   * stored session to claim again when the only difference is a tag (`metadata`) or a position
   * (`latestTelemetry`), which also move `revision` and `updatedAt`. Returns null when another
   * transition is pending or changed the session, or when the caller may no longer send the event;
   * the caller then reports the original conflict. The transition is evaluated again on the
   * returned session, so guards see the new tags.
   */
  private async rebaseAfterClaimConflict(
    auth: KinetikAuthContext,
    base: CheckoutSession,
    eventName: string,
    payload: Record<string, unknown>,
  ): Promise<CheckoutSession | null> {
    const latest = await this.config.storage.getSessionById(auth.tenantId, base.id);
    if (
      !latest ||
      latest.pendingTransition ||
      transitionRelevantFingerprint(latest) !== transitionRelevantFingerprint(base)
    ) {
      return null;
    }
    if (
      !(await this.canAccessSession(auth, latest, 'event', undefined, {
        event: eventName,
        payload,
      }))
    ) {
      return null;
    }
    return sanitizeSessionTelemetry(latest, {
      allowUnassignedOperator: this.allowUnassignedOperatorTelemetry,
    });
  }

  /** Shared CAS-safe event transition pipeline used by HTTP event dispatch and system timeouts. */
  private async dispatchEventInternal(params: {
    auth: KinetikAuthContext & { role: WorkflowActorRole };
    session: CheckoutSession;
    workflow: CheckoutWorkflow;
    eventName: string;
    payload: Record<string, unknown>;
    clientTimestamp?: string;
    clientTimestampSkewed?: boolean;
    scopedEventKey?: string;
    requestHash: string;
  }): Promise<{
    session: CheckoutSession;
    fromState: string;
    effectsExecuted: ExecutedEffectRecord[];
    replayed: boolean;
    timestamp: string;
  }> {
    const {
      auth,
      workflow,
      eventName,
      payload,
      clientTimestamp,
      clientTimestampSkewed,
      scopedEventKey,
      requestHash,
    } = params;
    let session = params.session;
    const nowIso = this.now();
    const actor: WorkflowActor = { id: auth.userId, role: auth.role };
    const fromState = session.currentState;

    this.requireUnlocked(session);

    let finalSession: CheckoutSession;
    let effectsExecuted: ExecutedEffectRecord[] = [];
    let replayed = false;

    const waiting = session.pendingTransition;
    if (waiting?.awaitingPayment && waiting.kind === 'event') {
      const isRetry =
        waiting.event === eventName &&
        (await hashRequest('', waiting.payload)) === (await hashRequest('', payload));
      if (!isRetry) {
        // The caller changed direction (e.g. another card or timeout). Check that the new event is
        // valid before canceling the payment they were asked to authenticate.
        transitionSession(workflow, session, {
          event: eventName,
          actor,
          payload,
          ...(clientTimestamp !== undefined ? { clientTimestamp } : {}),
          ...(clientTimestamp !== undefined && clientTimestampSkewed
            ? { clientTimestampSkewed: true }
            : {}),
          timestamp: nowIso,
        });
        session = await this.runner.abandon(
          auth.tenantId,
          session,
          waiting,
          waiting.awaitingPayment.paymentIntentId,
        );
      }
    }

    if (session.pendingTransition) {
      const result = await this.resumeEvent(auth, workflow, session, session.pendingTransition, {
        event: eventName,
        payload,
        idempotencyKey: scopedEventKey,
        requestHash,
      });
      finalSession = result.session;
      effectsExecuted = result.effectsExecuted;
    } else {
      for (let claimAttempt = 0; ; claimAttempt += 1) {
        const transitioned = transitionSession(workflow, session, {
          event: eventName,
          actor,
          payload,
          ...(clientTimestamp !== undefined ? { clientTimestamp } : {}),
          ...(clientTimestamp !== undefined && clientTimestampSkewed
            ? { clientTimestampSkewed: true }
            : {}),
          idempotencyKey: scopedEventKey,
          timestamp: nowIso,
        });
        replayed = transitioned.replayed;
        finalSession = transitioned.session;
        if (replayed) {
          break;
        }
        try {
          const result = await this.runner.start(auth.tenantId, session, {
            kind: 'event',
            event: eventName,
            payload,
            actor,
            idempotencyKey: scopedEventKey,
            requestHash,
            startedAt: nowIso,
            effects: transitioned.effectsToExecute,
            outcome: toOutcome(transitioned.session),
          });
          finalSession = result.session;
          effectsExecuted = result.effectsExecuted;
          break;
        } catch (error) {
          if (!isClaimTimeSessionConflict(error) || claimAttempt >= MAX_CLAIM_RETRIES) {
            throw error;
          }
          const rebased = await this.rebaseAfterClaimConflict(auth, session, eventName, payload);
          if (!rebased) {
            throw error;
          }
          session = rebased;
        }
      }
    }

    if (!replayed) {
      await this.publishTransition(
        finalSession,
        eventName,
        fromState,
        actor,
        effectsExecuted,
        nowIso,
      );
    }

    return {
      session: finalSession,
      fromState,
      effectsExecuted,
      replayed,
      timestamp: nowIso,
    };
  }

  private shouldReportError(err: unknown, status: number): boolean {
    if (status >= 500) {
      return true;
    }
    if (err instanceof KinetikError) {
      if (err.code === 'PAYMENT_CONFIGURATION_ERROR' || err.code === 'PAYMENT_INDETERMINATE') {
        return true;
      }
      if (
        (err.code.startsWith('PAYMENT_') || err.code === 'WEBHOOK_SIGNATURE_INVALID') &&
        err.cause !== undefined
      ) {
        return true;
      }
    }
    return false;
  }

  private registerErrorHandling(): void {
    this.app.onError((err, c) => {
      const mapped = mapErrorToHttp(err);
      if (this.shouldReportError(err, mapped.status)) {
        this.notifyOnError(err, {
          method: c.req.method,
          path: c.req.path,
          tenantId: c.get('auth')?.tenantId,
        });
      }
      return c.json(mapped.body, mapped.status as 400);
    });

    this.app.notFound((c) => {
      return c.json(
        {
          ok: false,
          error: {
            code: 'NOT_FOUND',
            message: `Route ${c.req.method} ${c.req.path} not found`,
          },
        },
        404,
      );
    });
  }

  private registerRoutes(): void {
    if (this.config.cors) {
      const corsCfg = this.config.cors === true ? {} : this.config.cors;
      const allowAll = !corsCfg.origins || corsCfg.origins === '*';
      const allowSet =
        corsCfg.origins && Array.isArray(corsCfg.origins)
          ? new Set(corsCfg.origins.map((origin) => origin.trim()).filter(Boolean))
          : null;
      const allowMethods = (corsCfg.allowMethods ?? DEFAULT_CORS_METHODS).join(', ');
      const allowHeaders = (corsCfg.allowHeaders ?? DEFAULT_CORS_HEADERS).join(', ');
      const exposeHeaderList = (corsCfg.exposeHeaders ?? DEFAULT_CORS_EXPOSE_HEADERS).filter(
        Boolean,
      );
      const exposeHeaders = exposeHeaderList.join(', ');
      const maxAge = String(corsCfg.maxAge ?? 86_400);

      this.app.use('*', async (c, next) => {
        const origin = c.req.header('Origin') ?? null;
        const allowedOrigin = allowAll
          ? (origin ?? '*')
          : origin !== null && allowSet?.has(origin)
            ? origin
            : null;

        if (c.req.method === 'OPTIONS') {
          const headers = new Headers();
          if (allowedOrigin !== null) {
            headers.set('Access-Control-Allow-Origin', allowedOrigin);
            headers.set('Access-Control-Allow-Methods', allowMethods);
            headers.set('Access-Control-Allow-Headers', allowHeaders);
            headers.set('Access-Control-Max-Age', maxAge);
            if (origin !== null) {
              headers.set('Vary', 'Origin');
            }
          }
          return new Response(null, { status: allowedOrigin !== null ? 204 : 403, headers });
        }

        await next();

        if (allowedOrigin !== null) {
          c.res.headers.set('Access-Control-Allow-Origin', allowedOrigin);
          if (exposeHeaderList.length > 0) {
            const existingExpose = c.res.headers.get('Access-Control-Expose-Headers');
            if (!existingExpose) {
              c.res.headers.set('Access-Control-Expose-Headers', exposeHeaders);
            } else {
              const seen = new Set(
                existingExpose
                  .split(',')
                  .map((v) => v.trim().toLowerCase())
                  .filter(Boolean),
              );
              const merged = [existingExpose];
              for (const header of exposeHeaderList) {
                if (!seen.has(header.toLowerCase())) {
                  seen.add(header.toLowerCase());
                  merged.push(header);
                }
              }
              c.res.headers.set('Access-Control-Expose-Headers', merged.join(', '));
            }
          }
          if (origin !== null) {
            const existingVary = c.res.headers.get('Vary');
            if (!existingVary) {
              c.res.headers.set('Vary', 'Origin');
            } else if (!existingVary.split(',').some((v) => v.trim().toLowerCase() === 'origin')) {
              c.res.headers.set('Vary', `${existingVary}, Origin`);
            }
          }
        }
        if ((c.res.headers.get('Content-Type') ?? '').includes('text/event-stream')) {
          c.res.headers.set('X-Accel-Buffering', 'no');
        }
      });
    }

    // Public health endpoint
    // Liveness: answers without touching storage, so a hung database never looks like a dead process.
    this.app.get(HEALTH_LIVE_PATH, (c) =>
      c.json(
        success({
          status: 'ok',
          timestamp: this.now(),
        }),
      ),
    );

    this.app.get(HEALTH_PATH, async (c) => {
      const { health, rawError, timedOut } = await this.runHealthCheckWithCause();
      if (!health.ok) {
        const hasMissingTables =
          Array.isArray(health.missingTables) && health.missingTables.length > 0;
        const hasMissingColumns =
          Array.isArray(health.missingColumns) && health.missingColumns.length > 0;
        const hasSchemaDetails = hasMissingTables || hasMissingColumns;
        const internalMessage = health.message ?? 'Storage health check failed';
        this.notifyOnError(rawError ?? new Error(internalMessage), {
          method: c.req.method,
          path: c.req.path,
        });
        return c.json(
          {
            ok: false,
            error: {
              code: 'STORAGE_UNHEALTHY',
              // Schema gaps and the timeout carry no internals; other adapter messages may.
              message:
                hasSchemaDetails || timedOut ? internalMessage : 'Storage health check failed',
              ...(hasSchemaDetails
                ? {
                    details: {
                      ...(hasMissingTables ? { missingTables: health.missingTables } : {}),
                      ...(hasMissingColumns ? { missingColumns: health.missingColumns } : {}),
                    },
                  }
                : {}),
            },
          },
          503,
        );
      }
      return c.json(
        success({
          status: 'ok',
          timestamp: this.now(),
        }),
      );
    });

    // Authentication & tenant boundary middleware for all remaining /v1/* routes
    this.app.use('/v1/*', async (c, next) => {
      if (
        c.req.path === HEALTH_PATH ||
        c.req.path === HEALTH_LIVE_PATH ||
        c.req.path === PAYMENT_WEBHOOK_PATH ||
        c.req.path === PUBLIC_ESTIMATE_PATH
      ) {
        await next();
        return;
      }

      const authCtx = await this.config.auth.verifyRequest(c.req.raw);
      if (!authCtx) {
        // A caller who sent credentials always gets 401 for bad ones, so an expired sign-in is
        // refreshed instead of silently downgraded to the public view.
        const publicCatalog = this.config.publicCatalog;
        if (
          publicCatalog !== undefined &&
          publicCatalog !== false &&
          c.req.method === 'GET' &&
          c.req.path.startsWith(PUBLIC_CATALOG_PRODUCT_PREFIX) &&
          !c.req.header('Authorization')
        ) {
          const tenantId =
            nonEmptyTrimmed(c.req.header('X-Kinetik-Tenant')) ??
            nonEmptyTrimmed(c.req.query('tenantId')) ??
            nonEmptyTrimmed(
              typeof publicCatalog === 'object' ? publicCatalog.defaultTenantId : undefined,
            ) ??
            nonEmptyTrimmed(
              typeof this.config.publicEstimates === 'object' &&
                this.config.publicEstimates !== null
                ? this.config.publicEstimates.defaultTenantId
                : undefined,
            );
          if (!tenantId) {
            throw new HttpError(
              400,
              'MISSING_TENANT',
              'Tenant ID is required via X-Kinetik-Tenant header, ?tenantId=, or publicCatalog.defaultTenantId',
            );
          }
          c.set('auth', { userId: 'anonymous', role: 'customer', tenantId });
          c.set('publicCatalog', true);
          await next();
          return;
        }
        throw new HttpError(401, 'UNAUTHORIZED', 'Authentication required');
      }

      const tenantHeader = c.req.header('X-Kinetik-Tenant');
      if (tenantHeader && tenantHeader !== authCtx.tenantId) {
        throw new HttpError(
          403,
          'TENANT_MISMATCH',
          `Header X-Kinetik-Tenant ("${tenantHeader}") does not match authenticated tenant ("${authCtx.tenantId}")`,
        );
      }

      c.set('auth', authCtx);
      await next();
    });

    // Payment provider webhooks. They finish payments whose customer never came back to confirm.
    this.app.post(PAYMENT_WEBHOOK_PATH, async (c) => {
      const { payments, storage } = this.config;
      if (!payments.parseWebhook) {
        throw new HttpError(404, 'NOT_FOUND', 'The payment adapter does not support webhooks');
      }
      const event = await payments.parseWebhook({
        body: await c.req.text(),
        getHeader: (name) => c.req.header(name),
      });
      const session = event ? await storage.getSessionById(event.tenantId, event.sessionId) : null;
      const pending = session?.pendingTransition;
      const awaitedId = pending?.awaitingPayment?.paymentIntentId;

      if (
        session &&
        pending &&
        pending.lastFailure !== 'definitive' &&
        (awaitedId === undefined || awaitedId === event?.paymentIntentId)
      ) {
        if (this.runner.isLeased(pending)) {
          return c.json(success({ received: true, status: 'already_in_progress' }));
        }
        try {
          await this.finishPending(session, pending);
        } catch (error) {
          if (
            error instanceof HttpError &&
            (error.code === 'TRANSITION_IN_PROGRESS' || error.code === 'SESSION_CONFLICT')
          ) {
            return c.json(success({ received: true, status: 'already_in_progress' }));
          }
          // A certain outcome, such as a failed payment, is recorded. The provider retries the rest.
          if (!(error instanceof KinetikError) || error.code === 'PAYMENT_INDETERMINATE') {
            throw error;
          }
        }
      }
      return c.json(success({ received: true }));
    });

    // Admin endpoints
    this.app.post('/v1/admin/products', async (c) => {
      const auth = c.get('auth');
      requireAdmin(auth);
      const body = await readJsonBody(c);
      const { definitionBody, options } = parseSaveDefinitionRequest(
        c.req.header('If-Match'),
        body,
      );
      const validated = validateProduct({ ...definitionBody, tenantId: auth.tenantId });
      const product = { ...validated, updatedAt: this.now(), updatedBy: auth.userId };
      const saved = await this.config.storage.saveProduct(auth.tenantId, product, options);
      c.header('ETag', `"${saved.version}"`);
      return c.json(success({ product: saved }), 201);
    });

    this.app.get('/v1/admin/products', async (c) => {
      const auth = c.get('auth');
      requireAdminRead(auth);
      const activeOnly = c.req.query('activeOnly') === 'true';
      const products = await this.config.storage.listProducts(auth.tenantId, { activeOnly });
      return c.json(success({ products }));
    });

    this.app.post('/v1/admin/rulesets', async (c) => {
      const auth = c.get('auth');
      requireAdmin(auth);
      const body = await readJsonBody(c);
      const { definitionBody, options } = parseSaveDefinitionRequest(
        c.req.header('If-Match'),
        body,
      );
      const validated = validateRuleSet({ ...definitionBody, tenantId: auth.tenantId });
      const ruleSet = { ...validated, createdAt: this.now(), createdBy: auth.userId };
      const saved = await this.config.storage.saveRuleSet(auth.tenantId, ruleSet, options);
      c.header('ETag', `"${saved.version}"`);
      return c.json(success({ ruleSet: saved }), 201);
    });

    this.app.get('/v1/admin/rulesets', async (c) => {
      const auth = c.get('auth');
      requireAdminRead(auth);
      const ruleSets = await this.config.storage.listRuleSets(auth.tenantId);
      return c.json(success({ ruleSets }));
    });

    this.app.get('/v1/admin/rulesets/:ruleSetId/versions', async (c) => {
      const auth = c.get('auth');
      requireAdminRead(auth);
      const ruleSetId = c.req.param('ruleSetId');
      const versions = await this.config.storage.listRuleSetVersions(auth.tenantId, ruleSetId);
      if (versions.length === 0) {
        throw new HttpError(404, 'RULESET_NOT_FOUND', `RuleSet "${ruleSetId}" not found`);
      }
      return c.json(success({ versions }));
    });

    this.app.get('/v1/admin/rulesets/:ruleSetId/versions/:version', async (c) => {
      const auth = c.get('auth');
      requireAdminRead(auth);
      const ruleSetId = c.req.param('ruleSetId');
      const version = parsePositiveVersionParam(c.req.param('version'));
      const ruleSet = await this.config.storage.getRuleSetVersion(
        auth.tenantId,
        ruleSetId,
        version,
      );
      if (!ruleSet) {
        throw new HttpError(
          404,
          'RULESET_NOT_FOUND',
          `RuleSet "${ruleSetId}" version ${version} not found`,
        );
      }
      c.header('ETag', `"${ruleSet.version}"`);
      return c.json(success({ ruleSet }));
    });

    this.app.post('/v1/admin/workflows', async (c) => {
      const auth = c.get('auth');
      requireAdmin(auth);
      const body = await readJsonBody(c);
      const { definitionBody, options } = parseSaveDefinitionRequest(
        c.req.header('If-Match'),
        body,
      );
      const validated = validateWorkflow({ ...definitionBody, tenantId: auth.tenantId });
      const workflow = { ...validated, createdAt: this.now(), createdBy: auth.userId };
      const saved = await this.config.storage.saveWorkflow(auth.tenantId, workflow, options);
      c.header('ETag', `"${saved.version}"`);
      return c.json(success({ workflow: saved }), 201);
    });

    this.app.get('/v1/admin/workflows', async (c) => {
      const auth = c.get('auth');
      requireAdminRead(auth);
      const workflows = await this.config.storage.listWorkflows(auth.tenantId);
      return c.json(success({ workflows }));
    });

    this.app.get('/v1/admin/workflows/:workflowId/versions', async (c) => {
      const auth = c.get('auth');
      requireAdminRead(auth);
      const workflowId = c.req.param('workflowId');
      const versions = await this.config.storage.listWorkflowVersions(auth.tenantId, workflowId);
      if (versions.length === 0) {
        throw new HttpError(404, 'WORKFLOW_NOT_FOUND', `Workflow "${workflowId}" not found`);
      }
      return c.json(success({ versions }));
    });

    this.app.get('/v1/admin/workflows/:workflowId/versions/:version', async (c) => {
      const auth = c.get('auth');
      requireAdminRead(auth);
      const workflowId = c.req.param('workflowId');
      const version = parsePositiveVersionParam(c.req.param('version'));
      const workflow = await this.config.storage.getWorkflowVersion(
        auth.tenantId,
        workflowId,
        version,
      );
      if (!workflow) {
        throw new HttpError(
          404,
          'WORKFLOW_NOT_FOUND',
          `Workflow "${workflowId}" version ${version} not found`,
        );
      }
      c.header('ETag', `"${workflow.version}"`);
      return c.json(success({ workflow }));
    });

    this.app.post('/v1/admin/definitions/publish', async (c) => {
      const auth = c.get('auth');
      requireAdmin(auth);
      const body = await readJsonBody(c);
      const nowIso = this.now();

      const publishProducts: Array<{ product: Product; options?: SaveDefinitionOptions }> = [];
      if (body.products !== undefined) {
        if (!Array.isArray(body.products)) {
          throw new HttpError(400, 'VALIDATION_ERROR', 'products must be an array');
        }
        for (let i = 0; i < body.products.length; i += 1) {
          const entry = body.products[i];
          if (!isPlainRecord(entry) || !isPlainRecord(entry.product)) {
            throw new HttpError(
              400,
              'VALIDATION_ERROR',
              `products[${i}] must be an object with a product object`,
            );
          }
          const options = parseDefinitionOptionsObject(entry.options, `products[${i}].options`);
          const validated = validateProduct({
            ...stripClientAuditMetadata(entry.product),
            tenantId: auth.tenantId,
          });
          publishProducts.push({
            product: { ...validated, updatedAt: nowIso, updatedBy: auth.userId },
            ...(options ? { options } : {}),
          });
        }
      }

      let publishRuleSet: { ruleSet: RuleSet; options?: SaveDefinitionOptions } | undefined;
      if (body.ruleSet !== undefined) {
        if (!isPlainRecord(body.ruleSet) || !isPlainRecord(body.ruleSet.ruleSet)) {
          throw new HttpError(
            400,
            'VALIDATION_ERROR',
            'ruleSet must be an object with a ruleSet object',
          );
        }
        const options = parseDefinitionOptionsObject(body.ruleSet.options, 'ruleSet.options');
        const validated = validateRuleSet({
          ...stripClientAuditMetadata(body.ruleSet.ruleSet),
          tenantId: auth.tenantId,
        });
        publishRuleSet = {
          ruleSet: { ...validated, createdAt: nowIso, createdBy: auth.userId },
          ...(options ? { options } : {}),
        };
      }

      let publishWorkflow:
        | { workflow: CheckoutWorkflow; options?: SaveDefinitionOptions }
        | undefined;
      if (body.workflow !== undefined) {
        if (!isPlainRecord(body.workflow) || !isPlainRecord(body.workflow.workflow)) {
          throw new HttpError(
            400,
            'VALIDATION_ERROR',
            'workflow must be an object with a workflow object',
          );
        }
        const options = parseDefinitionOptionsObject(body.workflow.options, 'workflow.options');
        const validated = validateWorkflow({
          ...stripClientAuditMetadata(body.workflow.workflow),
          tenantId: auth.tenantId,
        });
        publishWorkflow = {
          workflow: { ...validated, createdAt: nowIso, createdBy: auth.userId },
          ...(options ? { options } : {}),
        };
      }

      const publishInput: PublishDefinitionsInput = {
        products: publishProducts,
        ...(publishRuleSet ? { ruleSet: publishRuleSet } : {}),
        ...(publishWorkflow ? { workflow: publishWorkflow } : {}),
      };

      const result: PublishDefinitionsResult = this.config.storage.publishDefinitions
        ? await this.config.storage.publishDefinitions(auth.tenantId, publishInput)
        : await this.publishDefinitionsSequentially(auth.tenantId, publishInput);

      return c.json(success(result), 200);
    });

    // Inventory
    this.app.get('/v1/admin/inventory', async (c) => {
      const auth = c.get('auth');
      requireAdminRead(auth);
      const stock = await this.config.storage.listStockLevels(auth.tenantId, this.now());
      return c.json(success({ stock }));
    });

    this.app.get('/v1/admin/inventory/:sku', async (c) => {
      const auth = c.get('auth');
      requireAdminRead(auth);
      return c.json(success({ stock: await this.loadStock(auth.tenantId, c.req.param('sku')) }));
    });

    this.app.put('/v1/admin/inventory/:sku', async (c) => {
      const auth = c.get('auth');
      requireAdmin(auth);
      const sku = c.req.param('sku');
      const onHand = requireStockInteger(await readJsonBody(c), 'onHand', 0);
      await this.config.storage.setStockOnHand(auth.tenantId, sku, onHand);
      return c.json(success({ stock: await this.loadStock(auth.tenantId, sku) }));
    });

    this.app.post('/v1/admin/inventory/:sku/adjust', async (c) => {
      const auth = c.get('auth');
      requireAdmin(auth);
      const sku = c.req.param('sku');
      const delta = requireStockInteger(await readJsonBody(c), 'delta', -MAX_STOCK);
      if (!(await this.config.storage.adjustStockOnHand(auth.tenantId, sku, delta))) {
        throw new HttpError(
          409,
          'INSUFFICIENT_STOCK',
          `Stock of "${sku}" is too low to remove ${-delta}`,
        );
      }
      return c.json(success({ stock: await this.loadStock(auth.tenantId, sku) }));
    });

    // Reconciliation
    this.app.get('/v1/admin/reconciliation', async (c) => {
      const auth = c.get('auth');
      requireAdminRead(auth);
      const parseOptionalNum = (name: string): number | undefined => {
        const raw = c.req.query(name);
        if (raw === undefined || raw === '') {
          return undefined;
        }
        const parsed = Number(raw);
        if (!Number.isFinite(parsed) || parsed <= 0) {
          throw new HttpError(
            400,
            'INVALID_RECONCILIATION_OPTIONS',
            `Query parameter "${name}" must be a positive finite number`,
          );
        }
        return parsed;
      };
      const report = await this.reconcile(auth.tenantId, {
        dryRun: true,
        maxAutoResumeAgeHours: parseOptionalNum('maxAutoResumeAgeHours'),
        holdWarningHours: parseOptionalNum('holdWarningHours'),
        limit: parseOptionalNum('limit'),
      });
      return c.json(success({ report }));
    });

    this.app.post('/v1/admin/reconciliation/run', async (c) => {
      const auth = c.get('auth');
      requireAdmin(auth);
      let body: Record<string, unknown> = {};
      const rawText = await c.req.text();
      if (rawText.trim().length > 0) {
        let parsed: unknown;
        try {
          parsed = JSON.parse(rawText);
        } catch {
          throw new HttpError(400, 'INVALID_JSON', 'Request body must be valid JSON');
        }
        if (!isPlainRecord(parsed)) {
          throw new HttpError(400, 'INVALID_JSON', 'Request body must be a JSON object');
        }
        body = parsed;
      }
      const report = await this.reconcile(auth.tenantId, {
        dryRun: body.dryRun === true,
        maxAutoResumeAgeHours:
          body.maxAutoResumeAgeHours !== undefined
            ? (body.maxAutoResumeAgeHours as number)
            : undefined,
        holdWarningHours:
          body.holdWarningHours !== undefined ? (body.holdWarningHours as number) : undefined,
        limit: body.limit !== undefined ? (body.limit as number) : undefined,
      });
      return c.json(success({ report }));
    });

    // Unified sweep: due state timeouts + interrupted payment reconciliation
    this.app.post('/v1/admin/sweep', async (c) => {
      const auth = c.get('auth');
      requireAdmin(auth);
      const body = await readOptionalJsonBody(c);
      const parseOptionalBool = (field: string): boolean | undefined => {
        if (body[field] === undefined) {
          return undefined;
        }
        if (typeof body[field] !== 'boolean') {
          throw new HttpError(400, 'INVALID_SWEEP_OPTIONS', `"${field}" must be a boolean`);
        }
        return body[field];
      };
      const report = await this.sweep(auth.tenantId, {
        dryRun: parseOptionalBool('dryRun') ?? false,
        skipTimeouts: parseOptionalBool('skipTimeouts'),
        skipReconciliation: parseOptionalBool('skipReconciliation'),
        ...(body.timeoutLimit !== undefined ? { timeoutLimit: body.timeoutLimit as number } : {}),
        ...(body.maxAutoResumeAgeHours !== undefined
          ? { maxAutoResumeAgeHours: body.maxAutoResumeAgeHours as number }
          : {}),
        ...(body.holdWarningHours !== undefined
          ? { holdWarningHours: body.holdWarningHours as number }
          : {}),
        ...(body.limit !== undefined ? { limit: body.limit as number } : {}),
      });
      return c.json(success({ report }));
    });

    // Reporting: server-side per-currency session totals & breakdowns
    this.app.get('/v1/admin/reports/sessions', async (c) => {
      const auth = c.get('auth');
      requireAdminRead(auth);
      const { sortBy: _sortBy, ...filters } = parseSessionFilterQuery(c);
      const groupBy = parseSessionReportGroupBy(c);
      const timeZone = parseSessionReportTimeZone(c);
      const report = await this.config.storage.summarizeSessions(auth.tenantId, {
        ...filters,
        ...(groupBy !== undefined ? { groupBy } : {}),
        ...(timeZone !== undefined ? { timeZone } : {}),
      });
      return c.json(success({ report }));
    });

    // Operator self-report: per-currency session totals & breakdowns scoped to the caller
    this.app.get('/v1/operator/reports/sessions', async (c) => {
      const auth = c.get('auth');
      if (auth.role !== 'operator' && !isBackOfficeRole(auth.role)) {
        throw new HttpError(
          403,
          'OPERATOR_REQUIRED',
          'This endpoint requires the operator, admin, or system role',
        );
      }
      const { sortBy: _sortBy, ...filters } = parseSessionFilterQuery(c);
      const groupBy = parseSessionReportGroupBy(c);
      const timeZone = parseSessionReportTimeZone(c);
      let scopedOperatorId = filters.operatorId;
      if (auth.role === 'operator') {
        if (filters.operatorId !== undefined && filters.operatorId !== auth.userId) {
          throw new HttpError(
            403,
            'FORBIDDEN',
            'Operators cannot request reports for another operatorId',
          );
        }
        if (filters.customerId !== undefined) {
          throw new HttpError(
            403,
            'FORBIDDEN',
            'Operators cannot filter session reports by customerId',
          );
        }
        scopedOperatorId = auth.userId;
      }
      const report = await this.config.storage.summarizeSessions(auth.tenantId, {
        ...filters,
        ...(scopedOperatorId !== undefined ? { operatorId: scopedOperatorId } : {}),
        ...(groupBy !== undefined ? { groupBy } : {}),
        ...(timeZone !== undefined ? { timeZone } : {}),
      });
      return c.json(success({ report }));
    });

    // Catalog lookup
    this.app.get('/v1/catalog/products/:slug', async (c) => {
      const auth = c.get('auth');
      const slug = c.req.param('slug');
      const product = await this.config.storage.getProductBySlug(auth.tenantId, slug);
      if (!product || !product.active) {
        throw new HttpError(404, 'PRODUCT_NOT_FOUND', `Active product "${slug}" not found`);
      }
      if (c.get('publicCatalog')) {
        return c.json(
          success({ product: toPublicProduct(product), workflow: null, inventory: null }),
        );
      }

      const workflow = product.defaultWorkflowId
        ? await this.config.storage.getWorkflowById(auth.tenantId, product.defaultWorkflowId)
        : null;

      let inventory: {
        inStock: boolean;
        available?: number;
        capacity?: number;
        sku?: string;
      } | null = null;
      const sku = trackedSku(product);
      if (sku) {
        const stock = await this.config.storage.getStockLevel(auth.tenantId, sku, this.now());
        inventory = { inStock: (stock?.available ?? 0) > 0 };
      } else if (product.archetype === 'time_slot_resource') {
        const slotStart = c.req.query('slotStart')?.trim();
        if (slotStart) {
          const slotSku = formatSlotSku(product.id, slotStart);
          const stock = await this.config.storage.getStockLevel(auth.tenantId, slotSku, this.now());
          const capacity = product.fulfillmentConfig.capacityPerSlot;
          const available = stock ? stock.available : capacity;
          inventory = { inStock: available > 0, available, capacity, sku: slotSku };
        }
      }

      return c.json(success({ product, workflow, inventory }));
    });

    // Stateless anonymous pricing estimate
    this.app.post(PUBLIC_ESTIMATE_PATH, async (c) => {
      if (this.config.publicEstimates === false) {
        throw new HttpError(404, 'NOT_FOUND', `Route ${c.req.method} ${c.req.path} not found`);
      }

      const body = await readJsonBody(c);
      const headerTenant = c.req.header('X-Kinetik-Tenant')?.trim();
      const bodyTenant = typeof body.tenantId === 'string' ? body.tenantId.trim() : undefined;
      const defaultTenant =
        typeof this.config.publicEstimates === 'object' &&
        this.config.publicEstimates !== null &&
        typeof this.config.publicEstimates.defaultTenantId === 'string'
          ? this.config.publicEstimates.defaultTenantId.trim()
          : undefined;
      const tenantId =
        (headerTenant && headerTenant.length > 0 ? headerTenant : undefined) ??
        (bodyTenant && bodyTenant.length > 0 ? bodyTenant : undefined) ??
        (defaultTenant && defaultTenant.length > 0 ? defaultTenant : undefined);

      if (!tenantId) {
        throw new HttpError(
          400,
          'MISSING_TENANT',
          'Tenant ID is required via X-Kinetik-Tenant header, body.tenantId, or publicEstimates.defaultTenantId',
        );
      }

      const auth: KinetikAuthContext = {
        userId: 'anonymous',
        role: 'customer',
        tenantId,
      };
      c.set('auth', auth);

      const { product, ruleSet, result } = await this.evaluateQuoteRequest(auth, body, {
        lookupStoredCustomer: false,
      });

      return c.json(
        success({
          estimate: result,
          productId: product.id,
          productSlug: product.slug,
          ruleSetId: ruleSet.id,
          ruleSetVersion: ruleSet.version,
        }),
      );
    });

    // Pricing quote evaluation
    this.app.post('/v1/quotes', async (c) => {
      const auth = c.get('auth');
      requireNotAuditor(auth);
      const body = await readJsonBody(c);

      const { product, ruleSet, cartContext, environmentContext, result, timestamp } =
        await this.evaluateQuoteRequest(auth, body, { lookupStoredCustomer: true });

      const requestedTtlSeconds =
        typeof body.ttlSeconds === 'number' &&
        Number.isFinite(body.ttlSeconds) &&
        body.ttlSeconds > 0
          ? body.ttlSeconds
          : this.defaultQuoteTtlSeconds;
      const ttlSeconds = !isBackOfficeRole(auth.role)
        ? Math.min(requestedTtlSeconds, this.defaultQuoteTtlSeconds)
        : requestedTtlSeconds;
      const expiresAt = new Date(Date.parse(timestamp) + ttlSeconds * 1000).toISOString();

      const storedQuote: StoredQuote = {
        id: this.generateId('qt'),
        tenantId: auth.tenantId,
        productId: product.id,
        productSlug: product.slug,
        ruleSetId: ruleSet.id,
        ruleSetVersion: ruleSet.version,
        cartContext,
        environmentContext,
        result,
        createdAt: timestamp,
        expiresAt,
      };

      const saved = await this.config.storage.saveQuote(auth.tenantId, storedQuote);
      return c.json(success({ quote: saved }), 201);
    });

    // Stored quote retrieval (owning customer, authorized session operator, or back-office)
    this.app.get('/v1/quotes/:quoteId', async (c) => {
      const auth = c.get('auth');
      const quoteId = c.req.param('quoteId');
      const quote = await this.config.storage.getQuoteById(auth.tenantId, quoteId);
      if (!quote) {
        throw new HttpError(404, 'QUOTE_NOT_FOUND', `Quote "${quoteId}" not found`);
      }

      let allowed = false;
      if (isAuditReadRole(auth.role)) {
        allowed = true;
      } else if (auth.role === 'customer') {
        allowed = quote.cartContext.customer?.id === auth.userId;
      } else if (auth.role === 'operator') {
        const workflowCache = new Map<string, CheckoutWorkflow | null>();
        const checkedIds = new Set<string>();
        const assignedSessions = await this.config.storage.listSessions(auth.tenantId, {
          operatorId: auth.userId,
          limit: 500,
        });
        for (const session of assignedSessions) {
          checkedIds.add(session.id);
          if (
            session.quoteId === quoteId &&
            (await this.canAccessSession(auth, session, 'read', workflowCache))
          ) {
            allowed = true;
            break;
          }
        }
        if (!allowed) {
          const recentSessions = await this.config.storage.listSessions(auth.tenantId, {
            limit: 500,
          });
          for (const session of recentSessions) {
            if (checkedIds.has(session.id) || session.quoteId !== quoteId) {
              continue;
            }
            if (await this.canAccessSession(auth, session, 'read', workflowCache)) {
              allowed = true;
              break;
            }
          }
        }
      }

      if (!allowed) {
        throw new HttpError(404, 'QUOTE_NOT_FOUND', `Quote "${quoteId}" not found`);
      }

      return c.json(success({ quote }));
    });

    // Checkout session creation
    this.app.post('/v1/checkout/sessions', async (c) => {
      const auth = c.get('auth');
      requireNotAuditor(auth);
      const { tenantId } = auth;
      const body = await readJsonBody(c);

      const idempotencyKey = c.req.header('Idempotency-Key');
      const idempotency = idempotencyKey
        ? {
            key: idempotencyKey,
            scope: `create_session:${auth.userId}`,
            requestHash: await hashRequest(auth.userId, body),
          }
        : undefined;
      let sessionId: string | undefined;

      if (idempotency) {
        const existing = await this.config.storage.getIdempotencyRecord(
          tenantId,
          idempotency.scope,
          idempotency.key,
        );
        if (existing) {
          requireSameRequest(existing.requestHash, idempotency.requestHash);
          if (existing.statusCode !== 0) {
            c.header('X-Idempotency-Replayed', 'true');
            return c.json(existing.responseBody, existing.statusCode as 201);
          }

          // An earlier attempt was interrupted. Continue with the session ID it reserved.
          sessionId = (existing.responseBody as { sessionId: string }).sessionId;
          const started = await this.config.storage.getSessionById(tenantId, sessionId);
          if (started) {
            this.requireUnlocked(started);
            const workflow = await this.loadSessionWorkflow(started);
            const result =
              started.pendingTransition?.kind === 'create'
                ? await this.runner.resume(tenantId, started, started.pendingTransition)
                : {
                    session: sanitizeSessionTelemetry(withoutPending(started), {
                      allowUnassignedOperator: this.allowUnassignedOperatorTelemetry,
                    }),
                    effectsExecuted: [],
                  };
            return c.json(
              await this.completeSessionCreation(
                auth,
                result.session,
                workflow,
                result.effectsExecuted,
                idempotency,
              ),
              201,
            );
          }
        }
      }

      const quoteId = typeof body.quoteId === 'string' ? body.quoteId : undefined;
      if (body.initialContext !== undefined && !isPlainRecord(body.initialContext)) {
        throw new HttpError(422, 'INVALID_INITIAL_CONTEXT', 'initialContext must be a JSON object');
      }
      const rawInitialContext: Record<string, unknown> = isPlainRecord(body.initialContext)
        ? { ...body.initialContext }
        : {};
      const reservedKeys = findReservedContextKeys(rawInitialContext);
      if (reservedKeys.length > 0) {
        throw new HttpError(
          422,
          'RESERVED_CONTEXT_KEY',
          `initialContext contains server-managed fields: ${reservedKeys.join(', ')}`,
        );
      }

      let callerMetadata: SessionMetadata | undefined;
      if (Object.hasOwn(body, 'metadata') && body.metadata !== undefined) {
        if (!isBackOfficeRole(auth.role)) {
          throw new HttpError(
            403,
            'FORBIDDEN',
            'Only back-office roles (admin or system) may set session metadata',
          );
        }
        const parsedMetadata = SessionMetadataSchema.safeParse(body.metadata);
        if (!parsedMetadata.success) {
          throw new HttpError(400, 'VALIDATION_ERROR', 'Invalid session metadata', {
            issues: parsedMetadata.error.issues.map((issue) => ({
              path:
                issue.path.length > 0 ? `metadata.${issue.path.map(String).join('.')}` : 'metadata',
              message: issue.message,
              code: issue.code,
            })),
          });
        }
        callerMetadata = parsedMetadata.data;
      }

      const nowIso = this.now();
      let productId = typeof body.productId === 'string' ? body.productId : undefined;
      let customerId = typeof body.customerId === 'string' ? body.customerId : undefined;

      if (auth.role === 'operator' && customerId !== undefined && customerId !== auth.userId) {
        throw new HttpError(
          403,
          'FORBIDDEN',
          'Operators cannot create checkout sessions for another customer',
        );
      }

      let quote: StoredQuote | null = null;
      if (quoteId) {
        quote = await this.config.storage.getQuoteById(tenantId, quoteId);
        const quotedFor = quote?.cartContext.customer?.id;
        if (!quote || (auth.role === 'customer' && quotedFor !== auth.userId)) {
          throw new HttpError(404, 'QUOTE_NOT_FOUND', `Quote "${quoteId}" not found`);
        }
        if (
          auth.role === 'operator' &&
          typeof quotedFor === 'string' &&
          quotedFor !== auth.userId
        ) {
          throw new HttpError(
            403,
            'FORBIDDEN',
            'Operators cannot create checkout sessions for another customer',
          );
        }
        if (Date.parse(quote.expiresAt) <= Date.parse(nowIso)) {
          throw new HttpError(
            422,
            'QUOTE_EXPIRED',
            `Quote "${quoteId}" expired at ${quote.expiresAt}`,
          );
        }
        productId = quote.productId;
        customerId ??= typeof quotedFor === 'string' ? quotedFor : undefined;
      }
      if (auth.role === 'customer') {
        customerId = auth.userId;
      }

      if (!productId) {
        throw new HttpError(400, 'MISSING_PRODUCT', 'Either quoteId or productId is required');
      }

      const product = await this.config.storage.getProductById(tenantId, productId);
      if (!product) {
        throw new HttpError(404, 'PRODUCT_NOT_FOUND', `Product "${productId}" not found`);
      }

      const workflowId =
        typeof body.workflowId === 'string' ? body.workflowId : product.defaultWorkflowId;
      if (!workflowId) {
        throw new HttpError(
          400,
          'MISSING_WORKFLOW',
          `No workflowId supplied and product "${product.slug}" has no defaultWorkflowId`,
        );
      }
      if (!isBackOfficeRole(auth.role) && workflowId !== product.defaultWorkflowId) {
        throw new HttpError(
          403,
          'WORKFLOW_NOT_ALLOWED',
          "Customers and operators can only check out with the product's default workflow",
        );
      }
      const workflow = await this.loadWorkflow(tenantId, workflowId);

      const initialContext: Record<string, unknown> = {};
      if (isBackOfficeRole(auth.role)) {
        Object.assign(initialContext, rawInitialContext);
      } else if (!workflow.initialContextSchema) {
        const suppliedKeys = Object.keys(rawInitialContext);
        if (suppliedKeys.length > 0) {
          throw new HttpError(
            422,
            'INVALID_INITIAL_CONTEXT',
            `Workflow "${workflow.id}" does not declare initialContextSchema; initialContext keys are not allowed (${suppliedKeys.join(', ')})`,
          );
        }
      } else {
        const schema =
          workflow.initialContextSchema.additionalProperties === undefined
            ? { ...workflow.initialContextSchema, additionalProperties: false }
            : workflow.initialContextSchema;
        const validation = validateAgainstJsonSchema(schema, rawInitialContext);
        if (!validation.valid) {
          const summary = validation.errors
            .map((e) => `${e.path || 'initialContext'}: ${e.message}`)
            .join('; ');
          throw new HttpError(
            422,
            'INVALID_INITIAL_CONTEXT',
            `Invalid initialContext for workflow "${workflow.id}": ${summary}`,
            { issues: validation.errors },
          );
        }
        for (const key of Object.keys(workflow.initialContextSchema.properties)) {
          if (Object.hasOwn(rawInitialContext, key) && !RESERVED_CONTEXT_KEY_SET.has(key)) {
            initialContext[key] = rawInitialContext[key];
          }
        }
      }

      if (quote) {
        initialContext.quotedSubtotalMinor = quote.result.subtotalMinor;
        initialContext.quotedTotalMinor = quote.result.totalMinor;
        initialContext.currency = quote.result.currency;
      }

      let metadata: SessionMetadata | undefined = callerMetadata;
      if (this.config.resolveSessionMetadata) {
        const rawResolved = await this.config.resolveSessionMetadata({
          tenantId,
          auth,
          product,
          ...(quote ? { quote } : {}),
          workflow,
          ...(Object.keys(initialContext).length > 0
            ? { initialContext: { ...initialContext } }
            : {}),
          ...(callerMetadata !== undefined ? { requestedMetadata: { ...callerMetadata } } : {}),
        });
        if (rawResolved !== undefined) {
          const parsedResolved = SessionMetadataSchema.safeParse(rawResolved);
          if (!parsedResolved.success) {
            throw new KinetikError(
              'INVALID_CONFIG',
              'resolveSessionMetadata returned invalid session metadata',
              {
                issues: parsedResolved.error.issues.map((issue) => ({
                  path:
                    issue.path.length > 0
                      ? `metadata.${issue.path.map(String).join('.')}`
                      : 'metadata',
                  message: issue.message,
                  code: issue.code,
                })),
              },
            );
          }
          const merged: SessionMetadata = {
            ...parsedResolved.data,
            ...(callerMetadata ?? {}),
          };
          metadata = Object.keys(merged).length > 0 ? merged : callerMetadata;
        }
      }

      if (idempotency && !sessionId) {
        sessionId = this.generateId('sess');
        const claimed = await this.config.storage.claimIdempotencyRecord(tenantId, {
          ...idempotency,
          tenantId,
          statusCode: 0,
          responseBody: { sessionId },
          createdAt: nowIso,
        });
        if (!claimed) {
          throw new HttpError(
            409,
            'REQUEST_IN_PROGRESS',
            'A request with this Idempotency-Key is already being processed',
          );
        }
      }

      const created = createCheckoutSession(workflow, {
        id: sessionId ?? this.generateId('sess'),
        productId: product.id,
        quoteId,
        ...(quote ? { quoteSummary: toQuoteSummary(quote) } : {}),
        customerId,
        initialContext,
        ...(metadata !== undefined ? { metadata } : {}),
        timestamp: nowIso,
      });

      const result = await this.runner.start(
        tenantId,
        created.session,
        {
          kind: 'create',
          payload: {},
          actor: { id: auth.userId, role: auth.role },
          idempotencyKey,
          requestHash: idempotency?.requestHash,
          startedAt: nowIso,
          effects: created.effectsToExecute,
          outcome: toOutcome(created.session),
        },
        true,
      );

      return c.json(
        await this.completeSessionCreation(
          auth,
          result.session,
          workflow,
          result.effectsExecuted,
          idempotency,
          quote,
        ),
        201,
      );
    });

    // Session listing (tenant- and actor-scoped; customers can only list their own sessions)
    this.app.get('/v1/checkout/sessions', async (c) => {
      const auth = c.get('auth');
      const filters = parseSessionFilterQuery(c);
      const sortBy: SessionSortBy = filters.sortBy ?? 'updatedAt';

      const limitRaw = c.req.query('limit')?.trim() || undefined;
      let limit = 50;
      if (limitRaw !== undefined) {
        const parsed = Number(limitRaw);
        if (!Number.isInteger(parsed) || parsed < 1) {
          throw new HttpError(
            400,
            'INVALID_QUERY',
            'Query parameter "limit" must be a positive integer',
          );
        }
        limit = Math.min(parsed, 100);
      }

      const rawCursor = c.req.query('cursor');
      const cursor = rawCursor !== undefined && rawCursor !== '' ? rawCursor : undefined;
      if (cursor !== undefined) {
        decodeKeysetCursor(cursor);
      }

      const customerId = auth.role === 'customer' ? auth.userId : filters.customerId;
      const operatorId = filters.operatorId;
      const queryOptions: Omit<ListSessionsOptions, 'limit' | 'cursor'> = {
        ...filters,
        customerId,
        operatorId,
        sortBy,
      };

      if (
        auth.role === 'operator' &&
        this.config.operatorSessionAccess !== 'tenant_wide' &&
        operatorId !== undefined &&
        operatorId !== auth.userId
      ) {
        return c.json(success({ sessions: [], nextCursor: null }));
      }

      const mayFilter =
        Boolean(this.config.authorizeSession) ||
        (auth.role === 'operator' && this.config.operatorSessionAccess !== 'tenant_wide');

      if (!mayFilter) {
        const page = await this.config.storage.listSessionsPage(auth.tenantId, {
          ...queryOptions,
          limit,
          cursor,
        });
        const sessions = await this.hydrateSessionQuoteSummaries(
          auth.tenantId,
          page.sessions.map((session) =>
            sanitizeSessionTelemetry(withoutPending(session), {
              allowUnassignedOperator: this.allowUnassignedOperatorTelemetry,
            }),
          ),
        );
        return c.json(
          success({
            sessions,
            nextCursor: page.nextCursor,
          }),
        );
      }

      const batchLimit = Math.min(500, Math.max(limit * 4, 50));
      const maxPageScans = 20;
      const workflowCache = new Map<string, CheckoutWorkflow | null>();
      const visible: CheckoutSession[] = [];
      let pageCursor: string | undefined = cursor;
      let foundExtraVisible = false;
      let lastStorageNextCursor: string | null = null;

      for (let scan = 0; scan < maxPageScans; scan += 1) {
        const page = await this.config.storage.listSessionsPage(auth.tenantId, {
          ...queryOptions,
          limit: batchLimit,
          cursor: pageCursor,
        });
        lastStorageNextCursor = page.nextCursor;

        for (const session of page.sessions) {
          if (await this.canAccessSession(auth, session, 'read', workflowCache)) {
            if (visible.length < limit) {
              visible.push(
                sanitizeSessionTelemetry(withoutPending(session), {
                  allowUnassignedOperator: this.allowUnassignedOperatorTelemetry,
                }),
              );
            } else {
              foundExtraVisible = true;
              break;
            }
          }
        }

        if (foundExtraVisible || page.nextCursor === null) {
          break;
        }
        pageCursor = page.nextCursor;
      }

      const lastVisible = visible[visible.length - 1];
      let nextCursor: string | null = null;
      if (foundExtraVisible && lastVisible) {
        const sortTime = sortBy === 'createdAt' ? lastVisible.createdAt : lastVisible.updatedAt;
        nextCursor = encodeKeysetCursor(new Date(sortTime).toISOString(), lastVisible.id);
      } else if (!foundExtraVisible && lastStorageNextCursor !== null) {
        nextCursor = lastStorageNextCursor;
      }

      const sessions = await this.hydrateSessionQuoteSummaries(auth.tenantId, visible);
      return c.json(success({ sessions, nextCursor }));
    });

    // Customer self-service routes
    this.app.get('/v1/customers/me', async (c) => {
      const auth = c.get('auth');
      const customerId = auth.customerId ?? auth.userId;
      let customer = await this.config.storage.getCustomerById(auth.tenantId, customerId);
      if (!customer && auth.role === 'customer') {
        const timestamp = this.now();
        customer = await this.config.storage.saveCustomer(auth.tenantId, {
          id: customerId,
          tenantId: auth.tenantId,
          status: 'active',
          profile: {},
          identities: auth.identity
            ? [
                {
                  provider: auth.identity.provider,
                  subject: auth.identity.subject,
                  linkedAt: timestamp,
                },
              ]
            : [],
          attributes: {},
          paymentCustomers: {},
          savedAddresses: [],
          createdAt: timestamp,
          updatedAt: timestamp,
        });
      }
      if (!customer) {
        throw new HttpError(404, 'CUSTOMER_NOT_FOUND', `Customer "${customerId}" not found`);
      }
      return c.json(success({ customer }));
    });

    this.app.patch('/v1/customers/me', async (c) => {
      const auth = c.get('auth');
      requireNotAuditor(auth);
      const body = await readJsonBody(c);
      const forbiddenFields = [
        'attributes',
        'status',
        'paymentCustomers',
        'identities',
        'tenantId',
        'id',
      ];
      const attempted = forbiddenFields.filter((field) => Object.hasOwn(body, field));
      if (attempted.length > 0) {
        throw new HttpError(
          403,
          'FORBIDDEN_FIELD',
          `Customers cannot modify server-managed fields: ${attempted.join(', ')}`,
        );
      }

      const customerId = auth.customerId ?? auth.userId;
      const existing = await this.config.storage.getCustomerById(auth.tenantId, customerId);
      const timestamp = this.now();
      const base: Customer = existing ?? {
        id: customerId,
        tenantId: auth.tenantId,
        status: 'active',
        profile: {},
        identities: auth.identity
          ? [
              {
                provider: auth.identity.provider,
                subject: auth.identity.subject,
                linkedAt: timestamp,
              },
            ]
          : [],
        attributes: {},
        paymentCustomers: {},
        savedAddresses: [],
        createdAt: timestamp,
        updatedAt: timestamp,
      };

      const nextProfile = Object.hasOwn(body, 'profile')
        ? CustomerProfileSchema.safeParse(body.profile)
        : null;
      if (nextProfile && !nextProfile.success) {
        throw new KinetikValidationError(
          'Invalid customer profile',
          nextProfile.error.issues.map((i) => ({
            path: i.path.join('.'),
            message: i.message,
            code: i.code,
          })),
        );
      }

      const nextAddresses = Object.hasOwn(body, 'savedAddresses')
        ? SavedAddressSchema.array().safeParse(body.savedAddresses)
        : null;
      if (nextAddresses && !nextAddresses.success) {
        throw new KinetikValidationError(
          'Invalid saved addresses',
          nextAddresses.error.issues.map((i) => ({
            path: i.path.join('.'),
            message: i.message,
            code: i.code,
          })),
        );
      }

      const updated: Customer = {
        ...base,
        profile: nextProfile ? nextProfile.data : base.profile,
        savedAddresses: nextAddresses ? nextAddresses.data : base.savedAddresses,
        updatedAt: timestamp,
      };
      const saved = await this.config.storage.saveCustomer(auth.tenantId, updated);
      return c.json(success({ customer: saved }));
    });

    this.app.post('/v1/customers/me/payment-customer', async (c) => {
      const auth = c.get('auth');
      requireNotAuditor(auth);
      await readOptionalJsonBody(c);
      const customerId = auth.customerId ?? auth.userId;
      const existing = await this.config.storage.getCustomerById(auth.tenantId, customerId);
      if (!existing && auth.role !== 'customer') {
        throw new HttpError(404, 'CUSTOMER_NOT_FOUND', `Customer "${customerId}" not found`);
      }
      if (existing?.status === 'suspended') {
        throw new HttpError(403, 'CUSTOMER_SUSPENDED', `Customer "${customerId}" is suspended`);
      }
      const ensured = await this.ensureCustomerPaymentProfile(auth.tenantId, customerId, existing, {
        createIfMissing: auth.role === 'customer',
        defaultIdentities: auth.identity
          ? [
              {
                provider: auth.identity.provider,
                subject: auth.identity.subject,
                linkedAt: this.now(),
              },
            ]
          : [],
        idempotencyKey: c.req.header('Idempotency-Key'),
      });
      return c.json(success(ensured));
    });

    // Admin customer & multi-IdP identity linking routes
    this.app.get('/v1/admin/customers', async (c) => {
      const auth = c.get('auth');
      requireAdminRead(auth);

      const statusRaw = c.req.query('status')?.trim() || undefined;
      if (statusRaw !== undefined) {
        const parsedStatus = CustomerStatusSchema.safeParse(statusRaw);
        if (!parsedStatus.success) {
          throw new HttpError(
            400,
            'INVALID_QUERY',
            'Query parameter "status" must be "active" or "suspended"',
          );
        }
      }

      const limitRaw = c.req.query('limit')?.trim() || undefined;
      let limit = 50;
      if (limitRaw !== undefined) {
        const parsed = Number(limitRaw);
        if (!Number.isInteger(parsed) || parsed < 1) {
          throw new HttpError(
            400,
            'INVALID_QUERY',
            'Query parameter "limit" must be a positive integer',
          );
        }
        limit = Math.min(parsed, 100);
      }

      const rawCursor = c.req.query('cursor');
      const cursor = rawCursor !== undefined && rawCursor !== '' ? rawCursor : undefined;
      if (cursor !== undefined) {
        decodeKeysetCursor(cursor);
      }

      const page = await this.config.storage.listCustomersPage(auth.tenantId, {
        status: statusRaw as Customer['status'] | undefined,
        email: c.req.query('email')?.trim() || undefined,
        provider: c.req.query('provider')?.trim() || undefined,
        query: c.req.query('query')?.trim() || undefined,
        limit,
        cursor,
      });
      return c.json(success({ customers: page.customers, nextCursor: page.nextCursor }));
    });

    this.app.post('/v1/admin/customers', async (c) => {
      const auth = c.get('auth');
      requireAdmin(auth);
      const body = await readJsonBody(c);
      const timestamp = this.now();

      const customer = validateCustomer({
        id: typeof body.id === 'string' ? body.id : this.generateId('cust'),
        tenantId: auth.tenantId,
        status: body.status ?? 'active',
        profile: body.profile ?? {},
        identities: body.identities ?? [],
        attributes: body.attributes ?? {},
        paymentCustomers: body.paymentCustomers ?? {},
        savedAddresses: body.savedAddresses ?? [],
        createdAt: typeof body.createdAt === 'string' ? body.createdAt : timestamp,
        updatedAt: typeof body.updatedAt === 'string' ? body.updatedAt : timestamp,
      });
      const saved = await this.config.storage.saveCustomer(auth.tenantId, customer);
      return c.json(success({ customer: saved }), 201);
    });

    this.app.get('/v1/admin/customers/:customerId', async (c) => {
      const auth = c.get('auth');
      requireAdminRead(auth);
      const customerId = c.req.param('customerId');
      const customer = await this.config.storage.getCustomerById(auth.tenantId, customerId);
      if (!customer) {
        throw new HttpError(404, 'CUSTOMER_NOT_FOUND', `Customer "${customerId}" not found`);
      }
      return c.json(success({ customer }));
    });

    this.app.patch('/v1/admin/customers/:customerId', async (c) => {
      const auth = c.get('auth');
      requireAdmin(auth);
      const customerId = c.req.param('customerId');
      const existing = await this.config.storage.getCustomerById(auth.tenantId, customerId);
      if (!existing) {
        throw new HttpError(404, 'CUSTOMER_NOT_FOUND', `Customer "${customerId}" not found`);
      }
      const body = await readJsonBody(c);
      const customer = validateCustomer({
        ...existing,
        ...(Object.hasOwn(body, 'status') ? { status: body.status } : {}),
        ...(Object.hasOwn(body, 'profile') ? { profile: body.profile } : {}),
        ...(Object.hasOwn(body, 'attributes') ? { attributes: body.attributes } : {}),
        ...(Object.hasOwn(body, 'paymentCustomers')
          ? { paymentCustomers: body.paymentCustomers }
          : {}),
        ...(Object.hasOwn(body, 'savedAddresses') ? { savedAddresses: body.savedAddresses } : {}),
        id: existing.id,
        tenantId: auth.tenantId,
        createdAt: existing.createdAt,
        updatedAt: this.now(),
      });
      const saved = await this.config.storage.saveCustomer(auth.tenantId, customer);
      return c.json(success({ customer: saved }));
    });

    this.app.post('/v1/admin/customers/:customerId/identities', async (c) => {
      const auth = c.get('auth');
      requireAdmin(auth);
      const customerId = c.req.param('customerId');
      const body = await readJsonBody(c);
      const parsed = CustomerIdentitySchema.safeParse({
        ...body,
        linkedAt: typeof body.linkedAt === 'string' ? body.linkedAt : this.now(),
      });
      if (!parsed.success) {
        throw new KinetikValidationError(
          'Invalid customer identity',
          parsed.error.issues.map((i) => ({
            path: i.path.join('.'),
            message: i.message,
            code: i.code,
          })),
        );
      }
      const customer = await this.config.storage.linkCustomerIdentity(
        auth.tenantId,
        customerId,
        parsed.data,
      );
      return c.json(success({ customer }));
    });

    this.app.delete('/v1/admin/customers/:customerId/identities/:provider/:subject', async (c) => {
      const auth = c.get('auth');
      requireAdmin(auth);
      const customerId = c.req.param('customerId');
      const provider = c.req.param('provider');
      const subject = c.req.param('subject');
      const customer = await this.config.storage.unlinkCustomerIdentity(
        auth.tenantId,
        customerId,
        provider,
        subject,
      );
      return c.json(success({ customer }));
    });

    this.app.post('/v1/admin/customers/:customerId/payment-customer', async (c) => {
      const auth = c.get('auth');
      requireAdmin(auth);
      await readOptionalJsonBody(c);
      const customerId = c.req.param('customerId');
      const existing = await this.config.storage.getCustomerById(auth.tenantId, customerId);
      if (!existing) {
        throw new HttpError(404, 'CUSTOMER_NOT_FOUND', `Customer "${customerId}" not found`);
      }
      const ensured = await this.ensureCustomerPaymentProfile(auth.tenantId, customerId, existing, {
        createIfMissing: false,
        idempotencyKey: c.req.header('Idempotency-Key'),
      });
      return c.json(success(ensured));
    });

    // Session retrieval
    this.app.get('/v1/checkout/sessions/:sessionId', async (c) => {
      const auth = c.get('auth');
      const sessionId = c.req.param('sessionId');
      const session = await this.loadSession(auth, sessionId, 'read');
      return c.json(success(await this.describeSession(auth, session)));
    });

    // Exportable quote-vs-charge pricing audit record (canonical SHA-256 digest + optional HMAC)
    this.app.get('/v1/checkout/sessions/:sessionId/audit', async (c) => {
      const auth = c.get('auth');
      const sessionId = c.req.param('sessionId');
      const session = withoutPending(await this.loadSession(auth, sessionId, 'read'));
      if (!session.quoteId) {
        throw new HttpError(
          404,
          'QUOTE_NOT_FOUND',
          `Checkout session "${sessionId}" has no associated quote to audit`,
        );
      }
      const quote = await this.config.storage.getQuoteById(auth.tenantId, session.quoteId);
      if (!quote) {
        throw new HttpError(404, 'QUOTE_NOT_FOUND', `Quote "${session.quoteId}" not found`);
      }
      const audit = await buildPricingAuditRecord({
        session,
        quote,
        signingSecret: this.config.auditSigningSecret,
        signingKeyId: this.config.auditSigningKeyId,
        generatedAt: this.now(),
      });
      return c.json(success({ audit }));
    });

    // Admin deterministic price-trace replay & candidate ruleset diff
    this.app.post('/v1/admin/sessions/:sessionId/replay', async (c) => {
      const auth = c.get('auth');
      requireAdmin(auth);
      const sessionId = c.req.param('sessionId');
      const rawSession = await this.config.storage.getSessionById(auth.tenantId, sessionId);
      if (!rawSession) {
        throw new HttpError(404, 'SESSION_NOT_FOUND', `Checkout session "${sessionId}" not found`);
      }
      const session = sanitizeSessionTelemetry(rawSession, {
        allowUnassignedOperator: this.allowUnassignedOperatorTelemetry,
      });
      if (!session.quoteId) {
        throw new HttpError(
          404,
          'QUOTE_NOT_FOUND',
          `Checkout session "${sessionId}" has no associated quote to replay`,
        );
      }
      const quote = await this.config.storage.getQuoteById(auth.tenantId, session.quoteId);
      if (!quote) {
        throw new HttpError(404, 'QUOTE_NOT_FOUND', `Quote "${session.quoteId}" not found`);
      }
      const product = await this.config.storage.getProductById(auth.tenantId, quote.productId);
      if (!product) {
        throw new HttpError(404, 'PRODUCT_NOT_FOUND', `Product "${quote.productId}" not found`);
      }
      const pinnedRuleSet =
        (await this.config.storage.getRuleSetVersion(
          auth.tenantId,
          quote.ruleSetId,
          quote.ruleSetVersion,
        )) ?? (await this.config.storage.getRuleSetById(auth.tenantId, quote.ruleSetId));
      if (!pinnedRuleSet) {
        throw new HttpError(
          404,
          'RULESET_NOT_FOUND',
          `RuleSet "${quote.ruleSetId}" v${quote.ruleSetVersion} not found`,
        );
      }

      let body: Record<string, unknown> = {};
      const rawText = await c.req.text();
      if (rawText.trim().length > 0) {
        let parsed: unknown;
        try {
          parsed = JSON.parse(rawText);
        } catch {
          throw new HttpError(400, 'INVALID_JSON', 'Request body must be valid JSON');
        }
        if (!isPlainRecord(parsed)) {
          throw new HttpError(400, 'INVALID_JSON', 'Request body must be a JSON object');
        }
        body = parsed;
      }

      let candidateRuleSet: ReturnType<typeof validateRuleSet> | undefined;
      if (isPlainRecord(body.candidateRuleSet)) {
        candidateRuleSet = validateRuleSet({
          ...body.candidateRuleSet,
          tenantId: auth.tenantId,
        });
      } else if (
        typeof body.candidateRuleSetId === 'string' &&
        body.candidateRuleSetId.length > 0
      ) {
        const version =
          typeof body.candidateRuleSetVersion === 'number' &&
          Number.isInteger(body.candidateRuleSetVersion) &&
          body.candidateRuleSetVersion > 0
            ? body.candidateRuleSetVersion
            : undefined;
        const loaded = version
          ? await this.config.storage.getRuleSetVersion(
              auth.tenantId,
              body.candidateRuleSetId,
              version,
            )
          : await this.config.storage.getRuleSetById(auth.tenantId, body.candidateRuleSetId);
        if (!loaded) {
          throw new HttpError(
            404,
            'RULESET_NOT_FOUND',
            `Candidate ruleset "${body.candidateRuleSetId}"${version ? ` v${version}` : ''} not found`,
          );
        }
        candidateRuleSet = loaded;
      }

      const replay = replaySessionPricing({
        session: withoutPending(session),
        quote,
        product,
        pinnedRuleSet,
        ...(candidateRuleSet ? { candidateRuleSet } : {}),
      });
      return c.json(success({ replay }));
    });

    // Admin session metadata merge/replace (CAS-safe, preserves pendingTransition & latestTelemetry)
    this.app.patch('/v1/admin/sessions/:sessionId/metadata', async (c) => {
      const auth = c.get('auth');
      requireAdmin(auth);
      const sessionId = c.req.param('sessionId');
      const body = await readJsonBody(c);
      const { mode, entries } = parseSessionMetadataPatch(body);

      const maxCasRetries = 3;
      for (let attempt = 0; attempt <= maxCasRetries; attempt += 1) {
        const existing = await this.config.storage.getSessionById(auth.tenantId, sessionId);
        if (!existing) {
          throw new HttpError(
            404,
            'SESSION_NOT_FOUND',
            `Checkout session "${sessionId}" not found`,
          );
        }
        // A tag moves the revision, which would make a running transition lose its commit after
        // its effects (a charge, say) already happened. The transition goes first.
        if (existing.pendingTransition) {
          throw new HttpError(
            409,
            'SESSION_TRANSITION_IN_PROGRESS',
            `Checkout session "${sessionId}" has an unfinished "${existing.pendingTransition.event ?? 'create'}" transition; tag it once that has finished`,
            { details: { event: existing.pendingTransition.event ?? null } },
          );
        }

        const nextMetadata: SessionMetadata =
          mode === 'replace' ? {} : { ...(existing.metadata ?? {}) };
        for (const [key, value] of entries) {
          if (value === null) {
            delete nextMetadata[key];
          } else {
            nextMetadata[key] = value;
          }
        }

        const { metadata: _previousMetadata, ...rest } = existing;
        const expectedRevision = existing.revision ?? 0;
        const updated: CheckoutSession = {
          ...rest,
          ...(Object.keys(nextMetadata).length > 0 ? { metadata: nextMetadata } : {}),
          revision: expectedRevision + 1,
          updatedAt: this.now(),
        };

        const saved = await this.config.storage.compareAndSaveSession(
          auth.tenantId,
          updated,
          expectedRevision,
        );
        if (saved) {
          const previousMetadata = existing.metadata ?? {};
          const changedKeys = Array.from(
            new Set([...Object.keys(previousMetadata), ...Object.keys(nextMetadata)]),
          )
            .filter((key) => previousMetadata[key] !== nextMetadata[key])
            .sort();
          // The trace of a tag: who changed which keys, live for boards and for any audit sink.
          await this.config.eventBus.publish({
            id: this.generateId('evt'),
            type: 'session.metadata_updated',
            tenantId: auth.tenantId,
            sessionId,
            timestamp: updated.updatedAt,
            data: {
              metadata: nextMetadata,
              changedKeys,
              mode,
              actorId: auth.userId,
              actorRole: auth.role,
            },
          });
          return c.json(
            success({
              session: sanitizeSessionTelemetry(withoutPending(updated), {
                allowUnassignedOperator: this.allowUnassignedOperatorTelemetry,
              }),
            }),
          );
        }
      }

      throw new HttpError(
        409,
        'SESSION_CONFLICT',
        'Session was modified concurrently; please retry',
      );
    });

    // Finishes a transition after the customer has authenticated its payment
    this.app.post('/v1/checkout/sessions/:sessionId/payment/confirm', async (c) => {
      const auth = c.get('auth');
      requireNotAuditor(auth);
      const session = await this.loadSession(auth, c.req.param('sessionId'), 'event');
      const pending = session.pendingTransition;
      if (!pending) {
        // Nothing to do, or a webhook got here first.
        return c.json(success(await this.describeSession(auth, session)));
      }
      if (pending.lastFailure === 'definitive') {
        throw new HttpError(
          409,
          'TRANSITION_PENDING',
          `The "${pending.event ?? 'create'}" transition failed; send it again with a valid payment`,
          { details: { event: pending.event } },
        );
      }
      const finished = await this.finishPending(session, pending);
      return c.json(success(await this.describeSession(auth, finished)));
    });

    // Session transition event dispatch
    this.app.post('/v1/checkout/sessions/:sessionId/events', async (c) => {
      const auth = c.get('auth');
      requireNotAuditor(auth);
      const sessionId = c.req.param('sessionId');
      const idempotencyKey = c.req.header('Idempotency-Key');
      const scope = `session_event:${sessionId}:${auth.userId}`;
      const scopedEventKey = idempotencyKey ? `${auth.userId}:${idempotencyKey}` : undefined;

      // The body is read first so that `authorizeSession` can judge the event and its payload.
      const body = await readJsonBody(c);
      const eventName = typeof body.event === 'string' && body.event.length > 0 ? body.event : null;
      const payload = isPlainRecord(body.payload) ? body.payload : {};
      const session = await this.loadSession(auth, sessionId, 'event', {
        ...(eventName !== null ? { event: eventName } : {}),
        payload,
      });
      const { clientTimestamp, clientTimestampSkewed } = parseOptionalClientTimestamp(
        body.clientTimestamp,
        this.now(),
        this.maxClientTimestampFutureSkewSeconds,
        this.clientTimestampFuturePolicy,
      );
      const requestHash = await hashRequest(auth.userId, body);

      if (idempotencyKey) {
        const existing = await this.config.storage.getIdempotencyRecord(
          auth.tenantId,
          scope,
          idempotencyKey,
        );
        if (existing) {
          requireSameRequest(existing.requestHash, requestHash);
          const replayBody =
            isPlainRecord(existing.responseBody) && isPlainRecord(existing.responseBody.data)
              ? {
                  ok: true as const,
                  data: { ...existing.responseBody.data, replayed: true },
                }
              : existing.responseBody;
          c.header('X-Idempotency-Replayed', 'true');
          return c.json(replayBody, existing.statusCode as 200);
        }
      }

      const workflow = await this.loadSessionWorkflow(session);

      if (!eventName) {
        throw new HttpError(
          400,
          'MISSING_EVENT',
          'Request body must include a non-empty event name',
        );
      }
      const actor: WorkflowActor = { id: auth.userId, role: auth.role };

      const {
        session: finalSession,
        fromState,
        effectsExecuted,
        replayed,
        timestamp: nowIso,
      } = await this.dispatchEventInternal({
        auth,
        session,
        workflow,
        eventName,
        payload,
        ...(clientTimestamp !== undefined ? { clientTimestamp } : {}),
        ...(clientTimestampSkewed ? { clientTimestampSkewed: true } : {}),
        scopedEventKey,
        requestHash,
      });

      if (replayed) {
        c.header('X-Idempotency-Replayed', 'true');
      }

      const responseBody = success({
        session: finalSession,
        fromState,
        toState: finalSession.currentState,
        event: eventName,
        currentStep: workflow.states[finalSession.currentState]?.uiStepSchema ?? null,
        availableTransitions: getAvailableTransitions(
          workflow,
          finalSession,
          actor,
          undefined,
          nowIso,
        ),
        effectsExecuted,
        replayed,
      });

      if (idempotencyKey && !replayed) {
        await this.config.storage.saveIdempotencyRecord(auth.tenantId, {
          key: idempotencyKey,
          tenantId: auth.tenantId,
          scope,
          requestHash,
          statusCode: 200,
          responseBody,
          createdAt: nowIso,
        });
      }

      return c.json(responseBody, 200);
    });

    // Live operator/driver telemetry ingest
    this.app.post('/v1/checkout/sessions/:sessionId/telemetry', async (c) => {
      const auth = c.get('auth');
      if (auth.role !== 'operator' && auth.role !== 'system' && auth.role !== 'admin') {
        throw new HttpError(
          403,
          'UNAUTHORIZED_ACTOR',
          'Only operator, system, or admin actors may publish session telemetry',
        );
      }

      const sessionId = c.req.param('sessionId');
      const session = await this.loadSession(auth, sessionId, 'telemetry');

      const body = await readJsonBody(c);
      const timestamp = this.now();
      const { clientTimestamp, clientTimestampSkewed } = parseOptionalClientTimestamp(
        body.clientTimestamp,
        timestamp,
        this.maxClientTimestampFutureSkewSeconds,
        this.clientTimestampFuturePolicy,
      );
      const coordinatesParsed = GeoPointSchema.safeParse(body.coordinates);
      if (!coordinatesParsed.success) {
        throw new KinetikValidationError(
          'Invalid telemetry coordinates',
          coordinatesParsed.error.issues.map((i) => ({
            path: `coordinates.${i.path.join('.')}`,
            message: i.message,
            code: i.code,
          })),
        );
      }

      const telemetryData: Record<string, unknown> = {
        coordinates: coordinatesParsed.data,
        actorId: auth.userId,
        actorRole: auth.role,
      };
      if (typeof body.heading === 'number' && Number.isFinite(body.heading)) {
        telemetryData.heading = body.heading;
      }
      if (typeof body.speedKmh === 'number' && Number.isFinite(body.speedKmh)) {
        telemetryData.speedKmh = body.speedKmh;
      }
      if (typeof body.etaSeconds === 'number' && Number.isFinite(body.etaSeconds)) {
        telemetryData.etaSeconds = body.etaSeconds;
      }

      const telemetrySnapshot = {
        timestamp,
        ...(clientTimestamp !== undefined ? { clientTimestamp } : {}),
        ...(clientTimestampSkewed ? { clientTimestampSkewed: true } : {}),
        data: telemetryData,
      };
      const reportTelemetryPersistenceError = (err: unknown): void => {
        this.notifyOnError(err, {
          method: c.req.method,
          path: c.req.path,
          tenantId: auth.tenantId,
        });
      };
      if (this.config.storage.saveSessionTelemetry) {
        await this.config.storage
          .saveSessionTelemetry(auth.tenantId, session.id, telemetrySnapshot, {
            requireAssignedOperator: !this.allowUnassignedOperatorTelemetry,
          })
          .catch(reportTelemetryPersistenceError);
      } else if (!session.pendingTransition) {
        const expectedRevision = session.revision ?? 0;
        await this.config.storage
          .compareAndSaveSession(
            auth.tenantId,
            {
              ...session,
              revision: expectedRevision + 1,
              latestTelemetry: telemetrySnapshot,
            },
            expectedRevision,
          )
          .catch((err) => {
            reportTelemetryPersistenceError(err);
            return false;
          });
      }

      const event = {
        id: this.generateId('evt'),
        type: 'session.telemetry' as const,
        tenantId: auth.tenantId,
        sessionId: session.id,
        timestamp,
        data: telemetryData,
      };
      await this.config.eventBus.publish(event);

      return c.json(success({ event }), 202);
    });

    // Real-time Server-Sent Events stream
    this.app.get('/v1/checkout/sessions/:sessionId/stream', async (c) => {
      const auth = c.get('auth');
      const sessionId = c.req.param('sessionId');
      const loadedSession = withoutPending(await this.loadSession(auth, sessionId, 'stream'));
      const [session = loadedSession] = await this.hydrateSessionQuoteSummaries(auth.tenantId, [
        loadedSession,
      ]);
      const needsLiveAuthCheck =
        Boolean(this.config.authorizeSession) ||
        (auth.role === 'operator' && this.config.operatorSessionAccess !== 'tenant_wide');
      const sanitizeEvent = (event: KinetikStreamEvent): KinetikStreamEvent =>
        auth.role === 'customer'
          ? event
          : {
              ...event,
              data: stripClientSecret(event.data) as Record<string, unknown>,
            };
      const snapshotData =
        auth.role === 'customer'
          ? { session }
          : { session: stripClientSecret(session) as CheckoutSession };

      return this.openAuthBoundSseStream(c, auth, sessionId, (writer) => {
        if (!needsLiveAuthCheck) {
          let closed = false;
          const pendingQueue: SharedTenantEventEnvelope[] = [];
          let checking = false;

          const drainQueue = async () => {
            if (checking || closed) {
              return;
            }
            checking = true;
            try {
              while (!closed && pendingQueue.length > 0) {
                const envelope = pendingQueue.shift();
                if (!envelope) {
                  continue;
                }
                const next = envelope.event;
                if (next.type === 'session.telemetry' && next.data.actorRole === 'operator') {
                  let latest: CheckoutSession | null = null;
                  try {
                    // One read per position, shared by every viewer of this ride.
                    latest = await envelope.getSession();
                  } catch {
                    // Fail closed so stale operator telemetry is never leaked on lookup failure.
                    latest = null;
                  }
                  if (closed) {
                    return;
                  }
                  if (
                    !latest ||
                    isStaleOperatorTelemetryEvent(
                      next,
                      latest,
                      this.allowUnassignedOperatorTelemetry,
                    )
                  ) {
                    continue;
                  }
                }
                writer.sendEvent(sanitizeEvent(next));
              }
            } finally {
              checking = false;
              if (!closed && pendingQueue.length > 0) {
                void drainQueue();
              }
            }
          };

          // Subscribe before sending snapshot so no in-flight transition is missed.
          const unsub = this.subscribeSessionShared(auth.tenantId, sessionId, (envelope) => {
            if (closed) {
              return;
            }
            const { event } = envelope;
            if (
              !checking &&
              pendingQueue.length === 0 &&
              !(event.type === 'session.telemetry' && event.data.actorRole === 'operator')
            ) {
              writer.sendEvent(sanitizeEvent(event));
              return;
            }
            pendingQueue.push(envelope);
            void drainQueue();
          });

          writer.sendEvent({
            id: this.generateId('evt'),
            type: 'session.snapshot',
            tenantId: auth.tenantId,
            sessionId: session.id,
            timestamp: this.now(),
            data: snapshotData,
          });

          return () => {
            closed = true;
            pendingQueue.length = 0;
            unsub();
          };
        }

        let closed = false;
        const workflowCache = new Map<string, CheckoutWorkflow | null>();
        const eventQueue: SharedTenantEventEnvelope[] = [];
        let draining = false;
        let lastAuthorizedSession: CheckoutSession = session;

        const closeRevoked = async (event: KinetikStreamEvent, latest: CheckoutSession | null) => {
          if (closed) {
            return;
          }
          let unavailable: KinetikStreamEvent | null = null;
          if (latest) {
            try {
              unavailable = await this.buildOperatorUnavailableEvent(
                auth,
                event,
                latest,
                workflowCache,
              );
            } catch {
              unavailable = null;
            }
          }
          if (closed) {
            return;
          }
          if (
            unavailable === null &&
            auth.role === 'operator' &&
            this.config.operatorSessionAccess !== 'tenant_wide' &&
            event.type !== 'session.transitioned'
          ) {
            let authorized = true;
            if (this.config.authorizeSession) {
              try {
                authorized = await this.config.authorizeSession({
                  auth,
                  session: lastAuthorizedSession,
                  action: 'stream',
                });
              } catch {
                authorized = false;
              }
            }
            if (authorized) {
              unavailable = {
                id: event.id,
                type: 'session.unavailable',
                tenantId: auth.tenantId,
                sessionId,
                timestamp: event.timestamp,
                data: {
                  sessionId,
                  fromState: lastAuthorizedSession.currentState,
                  ...(latest ? { toState: latest.currentState } : {}),
                },
              };
            }
          }
          if (closed) {
            return;
          }
          if (unavailable) {
            writer.sendEvent(unavailable);
          }
          closed = true;
          eventQueue.length = 0;
          writer.close();
        };

        const processQueue = async () => {
          if (draining || closed) {
            return;
          }
          draining = true;
          try {
            while (!closed && eventQueue.length > 0) {
              const envelope = eventQueue.shift();
              if (!envelope) {
                continue;
              }
              const next = envelope.event;
              let latest: CheckoutSession | null = null;
              let allowed = false;
              try {
                // One read per event shared by all viewers; each viewer applies its own check.
                latest = await envelope.getSession();
                if (latest) {
                  allowed = await this.canAccessSession(auth, latest, 'stream', workflowCache);
                }
              } catch {
                allowed = false;
              }
              if (closed) {
                return;
              }
              if (!allowed) {
                await closeRevoked(next, latest);
                return;
              }
              if (latest) {
                lastAuthorizedSession = withoutPending(latest);
              }
              if (
                latest &&
                isStaleOperatorTelemetryEvent(next, latest, this.allowUnassignedOperatorTelemetry)
              ) {
                continue;
              }
              writer.sendEvent(sanitizeEvent(next));
            }
          } finally {
            draining = false;
            if (!closed && eventQueue.length > 0) {
              void processQueue();
            }
          }
        };

        // Subscribe before sending snapshot so no in-flight transition is missed.
        const unsub = this.subscribeSessionShared(auth.tenantId, sessionId, (envelope) => {
          if (closed) {
            return;
          }
          eventQueue.push(envelope);
          void processQueue();
        });

        writer.sendEvent({
          id: this.generateId('evt'),
          type: 'session.snapshot',
          tenantId: auth.tenantId,
          sessionId: session.id,
          timestamp: this.now(),
          data: snapshotData,
        });

        return () => {
          closed = true;
          eventQueue.length = 0;
          unsub();
        };
      });
    });

    // Real-time tenant-wide Server-Sent Events stream for admin/system/auditor callers
    this.app.get('/v1/admin/events/stream', async (c) => {
      const auth = c.get('auth');
      if (!isAuditReadRole(auth.role)) {
        throw new HttpError(
          403,
          'ADMIN_REQUIRED',
          'This endpoint requires the admin, system, or auditor role',
        );
      }

      return this.createTenantSseStream(c, auth, 'admin');
    });

    // Real-time isolated Server-Sent Events stream for operators (and back-office roles)
    this.app.get('/v1/operator/events/stream', async (c) => {
      const auth = c.get('auth');
      if (auth.role !== 'operator' && !isBackOfficeRole(auth.role)) {
        throw new HttpError(
          403,
          'OPERATOR_REQUIRED',
          'This endpoint requires the operator, admin, or system role',
        );
      }

      return this.createTenantSseStream(c, auth, 'operator');
    });
  }
}

export interface StoredDefinitionAuditEntry {
  kind: 'workflow';
  id: string;
  version: number;
  issues: Array<{ code: string; path: string; message: string }>;
}

export function createKinetikServer(config: KinetikServerConfig): Kinetik {
  return new Kinetik(config);
}
