import type {
  CheckoutSession,
  CheckoutWorkflow,
  EventBusAdapter,
  PaymentAdapter,
  PaymentIntentStatus,
  Product,
  SessionMetadata,
  SessionQuoteSummary,
  StorageAdapter,
  StoredQuote,
  SweepOptions,
  SweepReport,
  ValidationIssue,
  WorkflowActor,
  WorkflowActorRole,
  WorkflowEffect,
  WorkflowEffectType,
} from '@maetek/kinetik-core';

/** Valid authentication roles, extending workflow actor roles with read-only `auditor`. */
export type KinetikAuthRole = WorkflowActorRole | 'auditor';

export interface KinetikAuthContext {
  userId: string;
  role: KinetikAuthRole;
  tenantId: string;
  /** Canonical Kinetik customer ID when resolved against storage. */
  customerId?: string;
  /** External identity provider link that authenticated this request. */
  identity?: {
    provider: string;
    subject: string;
  };
  metadata?: Record<string, unknown>;
  /**
   * ISO-8601 instant after which this credential is no longer accepted. When set, SSE streams
   * opened with it send a final `stream.auth_expired` frame and close at that instant, so the
   * client reconnects with a fresh credential. The JWKS verifier sets it to the token's `exp`
   * plus its `clockToleranceSeconds`, the same instant at which it starts refusing requests.
   * Unparsable values are ignored.
   */
  expiresAt?: string;
}

export interface KinetikAuthConfig {
  verifyRequest: (
    request: Request,
  ) => Promise<KinetikAuthContext | null> | KinetikAuthContext | null;
}

/** A payment that waits for the customer to authenticate, e.g. with 3-D Secure. */
export interface PendingPayment {
  /** The event that continues once the payment succeeds. Absent while the session is created. */
  event?: string;
  paymentIntentId: string;
  status: PaymentIntentStatus;
  /** Only for the customer who owns the session, while status is "requires_action". */
  clientSecret?: string;
}

export interface ExecutedEffectRecord {
  type: WorkflowEffectType;
  status: 'executed' | 'skipped';
  details?: Record<string, unknown>;
}

export type { SessionQuoteSummary };

export interface EffectExecutionContext {
  tenantId: string;
  session: CheckoutSession;
  effect: WorkflowEffect;
  payload: Record<string, unknown>;
  idempotencyKey?: string;
  timestamp: string;
  storage: StorageAdapter;
  payments: PaymentAdapter;
  eventBus: EventBusAdapter;
  generateId: (prefix: string) => string;
}

export type CustomEffectHandler = (
  ctx: EffectExecutionContext,
) => Promise<Record<string, unknown> | undefined> | Record<string, unknown> | undefined;

/** Facts that pricing rules can read and that therefore affect the price. */
export interface ResolvedPricingContext {
  metrics?: Record<string, unknown>;
  environment?: Record<string, unknown>;
  customer?: Record<string, unknown>;
}

export interface PricingContextRequest {
  auth: KinetikAuthContext;
  product: Product;
  /** Product inputs, already validated against the product's inputSchema. */
  inputs: Record<string, unknown>;
  /** What the client sent. Untrusted when auth.role is not admin or system. */
  requested: ResolvedPricingContext;
  timestamp: string;
}

export type PricingContextResolver = (
  request: PricingContextRequest,
) => Promise<ResolvedPricingContext> | ResolvedPricingContext;

export interface FinalMetricsRequest {
  tenantId: string;
  session: CheckoutSession;
  quote: StoredQuote;
  product: Product;
  effect: WorkflowEffect;
  payload: Record<string, unknown>;
  actor?: WorkflowActor;
  /** Baseline metrics (previous context.finalMetrics or initial quote metrics) plus any allowed payload overrides. */
  currentMetrics: Record<string, unknown>;
  timestamp: string;
}

export type FinalMetricsResolver = (
  request: FinalMetricsRequest,
) => Promise<Record<string, unknown>> | Record<string, unknown>;

export interface SessionMetadataResolverRequest {
  tenantId: string;
  auth: KinetikAuthContext;
  product: Product;
  quote?: StoredQuote;
  workflow: CheckoutWorkflow;
  initialContext?: Record<string, unknown>;
  /** Back-office caller-supplied metadata (if any); caller metadata overrides hook defaults on conflict. */
  requestedMetadata?: SessionMetadata;
}

export type SessionMetadataResolver = (
  request: SessionMetadataResolverRequest,
) => Promise<SessionMetadata | undefined> | SessionMetadata | undefined;

export type SessionAction = 'read' | 'event' | 'telemetry' | 'stream';

export interface SessionAuthorizationRequest {
  auth: KinetikAuthContext;
  session: CheckoutSession;
  action: SessionAction;
  /**
   * The workflow event being dispatched. Only set for `action: 'event'` on
   * `POST /v1/checkout/sessions/:sessionId/events` (not on `payment/confirm`).
   */
  event?: string;
  /**
   * The caller-supplied event payload, exactly as sent and not yet validated against the
   * transition's `payloadSchema`. Only set together with `event`.
   */
  payload?: Record<string, unknown>;
}

export interface KinetikCorsConfig {
  /** Allowed browser origins, or `'*'` to allow any origin. Default: `'*'`. */
  origins?: '*' | readonly string[];
  allowMethods?: readonly string[];
  allowHeaders?: readonly string[];
  exposeHeaders?: readonly string[];
  maxAge?: number;
}

export interface KinetikPublicEstimatesConfig {
  /** Fallback tenant ID when neither `X-Kinetik-Tenant` nor `body.tenantId` is supplied. */
  defaultTenantId?: string;
}

export interface KinetikPublicCatalogConfig {
  /**
   * Fallback tenant ID when neither `X-Kinetik-Tenant` nor `?tenantId=` is supplied. Falls back
   * to `publicEstimates.defaultTenantId` when omitted.
   */
  defaultTenantId?: string;
}

export interface KinetikSweeperConfig {
  /** Interval in milliseconds between automatic sweep runs. Must be a positive number. */
  intervalMs: number;
  /** Tenants to sweep on each tick. */
  tenantIds: readonly string[];
  /** Optional default sweep options passed to `sweep()` on each tick. */
  options?: SweepOptions;
  /** Optional callback invoked after each tenant sweep completes. */
  onSweepComplete?: (report: SweepReport) => void;
  /** Optional callback invoked if a tenant sweep throws an unexpected error. */
  onSweepError?: (error: unknown, tenantId: string) => void;
}

export interface KinetikServerConfig {
  storage: StorageAdapter;
  payments: PaymentAdapter;
  eventBus: EventBusAdapter;
  auth: KinetikAuthConfig;
  /** Enables CORS headers and preflight `OPTIONS` handling before auth middleware. */
  cors?: boolean | KinetikCorsConfig;
  /**
   * Enables stateless anonymous price estimates at `POST /v1/quotes/estimate`.
   * Pass `false` to disable (`404`), or `{ defaultTenantId }` to provide a fallback tenant.
   * Default: `true`.
   */
  publicEstimates?: boolean | KinetikPublicEstimatesConfig;
  /**
   * Lets callers without credentials read a reduced product at
   * `GET /v1/catalog/products/:slug`: only what a visitor needs to render the configurator and
   * request an estimate (no workflow, inventory, pricing/workflow references, fulfillment config
   * or audit metadata). The tenant is resolved like the public estimate's. Requests that carry an
   * `Authorization` header are authenticated as usual and get the full response. Default: `false`.
   */
  publicCatalog?: boolean | KinetikPublicCatalogConfig;
  now?: () => string;
  generateId?: (prefix: string) => string;
  defaultQuoteTtlSeconds?: number;
  customEffectHandlers?: Record<string, CustomEffectHandler>;
  /**
   * Computes trip distance, surge, geofences, loyalty tier and similar facts on the server. Its
   * result replaces whatever a customer or operator sent; admin and system values take precedence.
   */
  resolvePricingContext?: PricingContextResolver;
  /**
   * Computes final metered usage (e.g. from server-side telemetry) during
   * `RECALCULATE_FINAL_QUOTE`. Returned metrics merge over baseline and operator-supplied metrics.
   */
  resolveFinalMetrics?: FinalMetricsResolver;
  /**
   * Computes default primitive session metadata tags during `POST /v1/checkout/sessions`.
   * Runs server-side (so it may tag customer-created sessions); back-office caller-supplied
   * metadata overrides hook defaults on key conflict.
   */
  resolveSessionMetadata?: SessionMetadataResolver;
  /**
   * Lets non-back-office callers supply metrics, environment and customer attributes, and so choose
   * their own price. For local simulators and tests only. Default: false.
   */
  allowClientPricingContext?: boolean;
  /**
   * Controls which checkout sessions an `operator` may access by default (before `authorizeSession`).
   * - `'assigned_only'` (default): operators can only access sessions assigned to them
   *   (`session.operatorId === auth.userId`), or unassigned sessions whose current workflow state
   *   exposes a self-claim transition (`allowedActors` includes `'operator'` and emits `ASSIGN_OPERATOR`).
   * - `'tenant_wide'`: operators can access all sessions in their tenant unless restricted by `authorizeSession`.
   */
  operatorSessionAccess?: 'assigned_only' | 'tenant_wide';
  /**
   * Optional maximum number of active sessions that may be assigned to (or concurrently claimed by)
   * a single operator within a tenant. When set, transitions containing `ASSIGN_OPERATOR` fail with
   * `409 OPERATOR_AT_CAPACITY` if the operator is already at the limit on other active sessions.
   */
  maxActiveSessionsPerOperator?: number;
  /**
   * Optional workflow states excluded from `maxActiveSessionsPerOperator` capacity checks.
   * Sessions in these states do not count toward capacity, and `ASSIGN_OPERATOR` transitions
   * targeting one of these states skip the check. Cannot be combined with
   * `operatorCapacityIncludeStates`.
   */
  operatorCapacityExcludeStates?: readonly string[];
  /**
   * Optional allowlist of workflow states counted toward `maxActiveSessionsPerOperator` capacity
   * checks. Only sessions in these states count, and `ASSIGN_OPERATOR` transitions targeting a
   * state outside this list skip the check. Cannot be combined with
   * `operatorCapacityExcludeStates`.
   */
  operatorCapacityIncludeStates?: readonly string[];
  /**
   * Further restricts session access, e.g. to the assigned operator. Runs after built-in customer
   * ownership and `operatorSessionAccess` checks, and cannot widen them. Also re-checked on live
   * session and operator SSE streams (failing closed on error, closing open session streams on
   * revocation, and checked against a reconstructed pre-transition view before emitting
   * `session.unavailable` notices).
   */
  authorizeSession?: (request: SessionAuthorizationRequest) => Promise<boolean> | boolean;
  /**
   * Re-checks the credential an open SSE stream was opened with, every
   * `streamAuthRecheckSeconds`. Returning `false` (or throwing) sends a final
   * `stream.auth_expired` frame with `reason: 'revoked'` and closes the stream. Use it to end
   * streams of users who signed out or lost a role. No timer runs unless both options are set.
   */
  revalidateStreamAuth?: (auth: KinetikAuthContext) => boolean | Promise<boolean>;
  /** Interval in seconds between `revalidateStreamAuth` calls per open stream. Must be positive. */
  streamAuthRecheckSeconds?: number;
  /**
   * Upper bound in milliseconds for `storage.checkHealth()` behind `GET /v1/health` and
   * `server.checkHealth()`. When it elapses the check answers `503 STORAGE_UNHEALTHY` instead of
   * hanging with the database. Pass `0` to wait indefinitely. Default: `2000`.
   */
  healthCheckTimeoutMs?: number;
  /**
   * How long an interrupted transition stays locked before it can be resumed. Set it above your
   * payment provider's request timeout. Default: 120.
   */
  transitionLeaseSeconds?: number;
  /**
   * How long RESERVE_INVENTORY keeps stock for a customer who has not paid, and how long a customer
   * has to authenticate a payment before others can get its stock. Default: 900.
   */
  inventoryReservationTtlSeconds?: number;
  /**
   * Optional HMAC-SHA256 secret used to sign pricing audit records returned by
   * `GET /v1/checkout/sessions/:sessionId/audit`.
   */
  auditSigningSecret?: string;
  /** Optional key identifier included in signed pricing audit records. */
  auditSigningKeyId?: string;
  /**
   * Optional periodic background sweeper configuration. Call `startSweeper()` to start and
   * `stopSweeper()` to stop.
   */
  sweeper?: KinetikSweeperConfig;
  /**
   * Interval in milliseconds between `: keep-alive\n\n` SSE comment heartbeats emitted on
   * session and admin SSE streams. Pass `0` to disable. Default: `15_000`.
   */
  sseKeepAliveMs?: number;
  /**
   * Maximum allowed future clock skew in seconds for caller-supplied `clientTimestamp` values
   * relative to server receipt time (`now()`). Accepts a non-negative finite number or `Infinity`.
   * Default: `300`.
   */
  maxClientTimestampFutureSkewSeconds?: number;
  /**
   * Policy when a valid ISO-8601 `clientTimestamp` exceeds `maxClientTimestampFutureSkewSeconds`:
   * - `'flag'` (default): preserve `clientTimestamp` and set `clientTimestampSkewed: true` on
   *   recorded history entries and telemetry snapshots so queued offline steps are never dropped.
   * - `'reject'`: reject the request with `400 VALIDATION_ERROR`.
   */
  clientTimestampFuturePolicy?: 'flag' | 'reject';
  /**
   * Optional callback invoked when a request fails with an unhandled 500 error.
   * Receives the raw error and request context before a sanitized response is sent.
   */
  onError?: (
    error: unknown,
    context: { method: string; path: string; tenantId?: string },
  ) => void | Promise<void>;
}

export interface ApiSuccessEnvelope<T> {
  ok: true;
  data: T;
}

export interface ApiErrorPayload {
  code: string;
  message: string;
  details?: Record<string, unknown>;
  issues?: ValidationIssue[];
}

export interface ApiErrorEnvelope {
  ok: false;
  error: ApiErrorPayload;
}

/** Returns true for trusted back-office roles (`admin` and `system`). Never includes `auditor`. */
export function isBackOfficeRole(role: KinetikAuthRole): role is 'admin' | 'system' {
  return role === 'admin' || role === 'system';
}

/** Returns true for roles permitted to read tenant-wide audit and admin data (`admin`, `system`, `auditor`). */
export function isAuditReadRole(role: KinetikAuthRole): role is 'admin' | 'system' | 'auditor' {
  return role === 'admin' || role === 'system' || role === 'auditor';
}
