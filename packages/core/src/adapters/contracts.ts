import type { Customer, CustomerIdentity, CustomerStatus } from '../customers/schema';
import type { InventoryReservation, StockLevel } from '../inventory/reservations';
import type { QuoteResult } from '../pricing/engine';
import type { CartContext, EnvironmentContext, RuleSet } from '../pricing/schema';
import type { CurrencyCode } from '../primitives/money';
import type { SaveDefinitionOptions } from '../primitives/versioning';
import type { Product } from '../products/schema';
import type {
  CheckoutSession,
  CheckoutWorkflow,
  SessionMetadataValue,
  SessionTelemetrySnapshot,
} from '../workflow/schema';

export interface StoredQuote {
  id: string;
  tenantId: string;
  productId: string;
  productSlug: string;
  ruleSetId: string;
  /** The version the customer was quoted under. A final quote is calculated with it too. */
  ruleSetVersion: number;
  cartContext: CartContext;
  environmentContext: EnvironmentContext;
  result: QuoteResult;
  createdAt: string;
  expiresAt: string;
}

export interface IdempotencyRecord {
  key: string;
  tenantId: string;
  scope: string;
  /** 0 while the request is still being processed (see claimIdempotencyRecord). */
  statusCode: number;
  /** Fingerprint of the caller and request body, used to reject reuse of a key. */
  requestHash?: string;
  responseBody: unknown;
  createdAt: string;
}

export interface ListProductsOptions {
  activeOnly?: boolean;
}

export type SessionSortBy = 'updatedAt' | 'createdAt';

export type SessionSummaryGroupBy = 'operatorId' | 'productId' | 'status' | 'state' | 'day';

export interface ListSessionsOptions {
  state?: string;
  /** Match sessions whose `currentState` is any of these values (combined with `state` if both set). */
  states?: string[];
  status?: 'active' | 'completed';
  customerId?: string;
  operatorId?: string;
  productId?: string;
  hasPendingTransition?: boolean;
  paymentStatus?: PaymentIntentStatus;
  /** Inclusive ISO-8601 lower bound on `createdAt`. */
  createdAfter?: string;
  /** Inclusive ISO-8601 upper bound on `createdAt`. */
  createdBefore?: string;
  /** Inclusive ISO-8601 lower bound on `updatedAt`. */
  updatedAfter?: string;
  /** Inclusive ISO-8601 upper bound on `updatedAt`. */
  updatedBefore?: string;
  /** Return sessions whose `stateTimeoutAt` is non-null and `<= dueTimeoutBefore`. */
  dueTimeoutBefore?: string;
  /** Match sessions whose `metadata[key]` equals `String(value)` for every entry. */
  metadata?: Record<string, SessionMetadataValue>;
  /** Exclude sessions whose `metadata[key]` equals `String(value)`. Missing `metadata` or missing keys match. */
  excludeMetadata?: Record<string, SessionMetadataValue>;
  /** Keyset sort column. Default: `'updatedAt'`. */
  sortBy?: SessionSortBy;
  limit?: number;
  cursor?: string;
}

export interface SessionPage {
  sessions: CheckoutSession[];
  nextCursor: string | null;
}

export interface SummarizeSessionsOptions
  extends Omit<ListSessionsOptions, 'limit' | 'cursor' | 'sortBy'> {
  groupBy?: SessionSummaryGroupBy;
  /** Optional IANA time zone (e.g. `'America/Los_Angeles'`) used when `groupBy === 'day'`. Defaults to `'UTC'`. */
  timeZone?: string;
}

export interface SessionCurrencyTotals {
  /** Number of matching sessions attributed to this currency. */
  sessionCount: number;
  /** Sum of `context.quotedTotalMinor` (falling back to `quoteSummary.totalMinor`). */
  quotedTotalMinor: number;
  /** Sum of `context.finalTotalMinor`. */
  finalTotalMinor: number;
  /** Sum of `context.capturedAmountMinor`. */
  capturedMinor: number;
  /** Sum of `context.refundedAmountMinor`. */
  refundedMinor: number;
  /** Sum of `context.paymentShortfallMinor`. */
  shortfallMinor: number;
  /** Sum of non-negative `context.tipMinor`. */
  tipMinor: number;
  /** `capturedMinor - refundedMinor`. */
  netCapturedMinor: number;
}

export interface SessionSummaryBucket {
  count: number;
  byStatus: Record<string, number>;
  byState: Record<string, number>;
  byPaymentStatus: Record<string, number>;
  /** Per-currency monetary aggregates; minor units are never summed across currencies. */
  byCurrency: Record<string, SessionCurrencyTotals>;
}

export interface SessionSummaryReport extends SessionSummaryBucket {
  groupBy?: SessionSummaryGroupBy;
  /** Present when `groupBy` is requested. Missing `operatorId` values group under `'unassigned'`; `day` uses `YYYY-MM-DD` in `options.timeZone` (default `'UTC'`). */
  groups?: Record<string, SessionSummaryBucket>;
}

export interface ListCustomersOptions {
  status?: CustomerStatus;
  email?: string;
  provider?: string;
  query?: string;
  limit?: number;
  cursor?: string;
}

export interface CustomerPage {
  customers: Customer[];
  nextCursor: string | null;
}

export interface CompareAndSaveSessionOptions {
  /**
   * When present, atomically verifies that the operator has fewer than `maxActiveSessions` other
   * active sessions (counting committed `operatorId`/`context.operatorId` against
   * `session.currentState` and pending `pendingTransition.claimingOperatorId` against
   * `pendingTransition.outcome.currentState ?? session.currentState`, excluding `session.id`)
   * before writing. Throws `KinetikError('OPERATOR_AT_CAPACITY')` without writing if the operator
   * is at capacity.
   *
   * Optional state filters narrow which sessions count toward capacity:
   * - `includeStates`: only sessions in one of these states count (an empty array matches none).
   * - `excludeStates`: sessions in any of these states are excluded from the count.
   * Cannot specify both `includeStates` and `excludeStates`.
   */
  operatorClaim?: {
    operatorId: string;
    maxActiveSessions: number;
    excludeStates?: readonly string[];
    includeStates?: readonly string[];
  };
}

export interface SaveSessionTelemetryOptions {
  /**
   * When `true` (default), operator telemetry is only persisted if the session is currently
   * assigned to `telemetry.data.actorId`. When `false` (used in `tenant_wide` mode), unassigned
   * sessions also accept operator telemetry while sessions assigned to a different operator are
   * still rejected.
   */
  requireAssignedOperator?: boolean;
}

export interface StorageHealthResult {
  ok: boolean;
  missingTables?: string[];
  /** Required columns absent from existing tables, as `"table.column"`. */
  missingColumns?: string[];
  message?: string;
}

export interface PublishDefinitionsInput {
  products?: Array<{ product: Product; options?: SaveDefinitionOptions }>;
  ruleSet?: { ruleSet: RuleSet; options?: SaveDefinitionOptions };
  workflow?: { workflow: CheckoutWorkflow; options?: SaveDefinitionOptions };
}

export interface PublishDefinitionsResult {
  products: Product[];
  ruleSet?: RuleSet;
  workflow?: CheckoutWorkflow;
}

export interface StorageAdapter {
  /** Verifies storage connectivity and required schema objects when supported by the adapter. */
  checkHealth?(): Promise<StorageHealthResult>;

  /**
   * Atomically saves any combination of products, a ruleset, and a workflow for a tenant.
   * If any artifact fails validation, slug uniqueness, or optimistic concurrency checks, no
   * partial writes may remain.
   */
  publishDefinitions?(
    tenantId: string,
    input: PublishDefinitionsInput,
  ): Promise<PublishDefinitionsResult>;

  saveProduct(
    tenantId: string,
    product: Product,
    options?: SaveDefinitionOptions,
  ): Promise<Product>;
  getProductById(tenantId: string, productId: string): Promise<Product | null>;
  getProductBySlug(tenantId: string, slug: string): Promise<Product | null>;
  listProducts(tenantId: string, options?: ListProductsOptions): Promise<Product[]>;

  /**
   * Stores the ruleset as decided by planRuleSetVersion() and returns it with its final version.
   * Stored versions must never be changed or deleted: quotes depend on them.
   */
  saveRuleSet(
    tenantId: string,
    ruleSet: RuleSet,
    options?: SaveDefinitionOptions,
  ): Promise<RuleSet>;
  /** The latest version. */
  getRuleSetById(tenantId: string, ruleSetId: string): Promise<RuleSet | null>;
  getRuleSetVersion(tenantId: string, ruleSetId: string, version: number): Promise<RuleSet | null>;
  /** All stored versions of a ruleset, ordered newest first (`version DESC`). */
  listRuleSetVersions(tenantId: string, ruleSetId: string): Promise<RuleSet[]>;
  /** The latest version of each ruleset. */
  listRuleSets(tenantId: string): Promise<RuleSet[]>;

  /**
   * Stores the workflow as decided by planWorkflowVersion() and returns it with its final version.
   * Stored versions must never be changed or deleted: running sessions depend on them.
   */
  saveWorkflow(
    tenantId: string,
    workflow: CheckoutWorkflow,
    options?: SaveDefinitionOptions,
  ): Promise<CheckoutWorkflow>;
  /** The latest version. */
  getWorkflowById(tenantId: string, workflowId: string): Promise<CheckoutWorkflow | null>;
  getWorkflowVersion(
    tenantId: string,
    workflowId: string,
    version: number,
  ): Promise<CheckoutWorkflow | null>;
  /** All stored versions of a workflow, ordered newest first (`version DESC`). */
  listWorkflowVersions(tenantId: string, workflowId: string): Promise<CheckoutWorkflow[]>;
  /** The latest version of each workflow. */
  listWorkflows(tenantId: string): Promise<CheckoutWorkflow[]>;

  saveQuote(tenantId: string, quote: StoredQuote): Promise<StoredQuote>;
  getQuoteById(tenantId: string, quoteId: string): Promise<StoredQuote | null>;
  /** Optional batch quote lookup. Missing or cross-tenant quote IDs are omitted. */
  getQuotesByIds?(tenantId: string, quoteIds: string[]): Promise<StoredQuote[]>;

  /** Unconditional upsert, for seeding and imports. The server uses compareAndSaveSession. */
  saveSession(tenantId: string, session: CheckoutSession): Promise<CheckoutSession>;
  /**
   * Atomically saves the session only if the stored revision equals expectedRevision (a stored
   * session without a revision counts as 0), or, when expectedRevision is null, only if no session
   * with this ID exists. Returns false without writing otherwise. Payment safety depends on this
   * being atomic across processes.
   */
  compareAndSaveSession(
    tenantId: string,
    session: CheckoutSession,
    expectedRevision: number | null,
    options?: CompareAndSaveSessionOptions,
  ): Promise<boolean>;
  getSessionById(tenantId: string, sessionId: string): Promise<CheckoutSession | null>;
  /**
   * Optional out-of-band persistence for the session's latest telemetry snapshot without bumping
   * `session.revision` or interfering with `pendingTransition` leases. Must be a no-op if the
   * session does not exist in `tenantId`, or if `telemetry.data.actorRole === 'operator'` and
   * `telemetry.data.actorId` does not match the session's currently assigned operator (unless
   * `options.requireAssignedOperator === false`, in which case unassigned sessions are also
   * permitted).
   */
  saveSessionTelemetry?(
    tenantId: string,
    sessionId: string,
    telemetry: SessionTelemetrySnapshot,
    options?: SaveSessionTelemetryOptions,
  ): Promise<void>;
  /**
   * Optional out-of-band removal of the session's latest telemetry snapshot (e.g. when an
   * operator is unassigned or reassigned) without bumping `session.revision`.
   */
  clearSessionTelemetry?(tenantId: string, sessionId: string): Promise<void>;
  /** Lists tenant-scoped checkout sessions ordered by most recently updated first. */
  listSessions(tenantId: string, options?: ListSessionsOptions): Promise<CheckoutSession[]>;
  /** Lists a keyset-paginated page of tenant-scoped checkout sessions ordered by `(${sortBy} DESC, id DESC)`. */
  listSessionsPage(tenantId: string, options?: ListSessionsOptions): Promise<SessionPage>;
  /** Computes server-side session counts and per-currency monetary aggregates for matching sessions. */
  summarizeSessions(
    tenantId: string,
    options?: SummarizeSessionsOptions,
  ): Promise<SessionSummaryReport>;

  getIdempotencyRecord(
    tenantId: string,
    scope: string,
    key: string,
  ): Promise<IdempotencyRecord | null>;
  /** Atomically inserts the record. Returns false without writing if the key already exists. */
  claimIdempotencyRecord(tenantId: string, record: IdempotencyRecord): Promise<boolean>;
  saveIdempotencyRecord(tenantId: string, record: IdempotencyRecord): Promise<IdempotencyRecord>;

  /** `now` decides which held reservations have lapsed. Null if no stock was ever set. */
  getStockLevel(tenantId: string, sku: string, now: string): Promise<StockLevel | null>;
  listStockLevels(tenantId: string, now: string): Promise<StockLevel[]>;
  setStockOnHand(tenantId: string, sku: string, onHand: number): Promise<void>;
  /** Atomically initializes on-hand stock for a SKU only if no stock row exists yet. */
  ensureStockOnHand(tenantId: string, sku: string, initialOnHand: number): Promise<void>;
  /** Atomically adds to on-hand stock. Returns false without writing if it would drop below 0. */
  adjustStockOnHand(tenantId: string, sku: string, delta: number): Promise<boolean>;

  getReservation(tenantId: string, reservationId: string): Promise<InventoryReservation | null>;
  /**
   * Atomically creates or changes a reservation, and the on-hand stock with it, as decided by
   * planReservation(). Returns false without writing if there is not enough stock. Changes to one
   * SKU must be serialized across processes, or stock can be sold twice.
   */
  applyReservation(tenantId: string, next: InventoryReservation, now: string): Promise<boolean>;
  /** Locked reservations of the SKU whose expiresAt has passed, oldest first. */
  listOverdueReservations(
    tenantId: string,
    sku: string,
    now: string,
    limit: number,
  ): Promise<InventoryReservation[]>;

  saveCustomer(tenantId: string, customer: Customer): Promise<Customer>;
  getCustomerById(tenantId: string, customerId: string): Promise<Customer | null>;
  getCustomerByIdentity(
    tenantId: string,
    provider: string,
    subject: string,
  ): Promise<Customer | null>;
  listCustomers(tenantId: string, options?: ListCustomersOptions): Promise<Customer[]>;
  /** Lists a keyset-paginated page of tenant-scoped customers ordered by `(updatedAt DESC, id DESC)`. */
  listCustomersPage(tenantId: string, options?: ListCustomersOptions): Promise<CustomerPage>;
  linkCustomerIdentity(
    tenantId: string,
    customerId: string,
    identity: CustomerIdentity,
  ): Promise<Customer>;
  unlinkCustomerIdentity(
    tenantId: string,
    customerId: string,
    provider: string,
    subject: string,
  ): Promise<Customer>;
}

export type PaymentIntentStatus =
  /** Waiting for the customer to authenticate, e.g. with 3-D Secure. */
  | 'requires_action'
  /** The provider has not decided yet. */
  | 'processing'
  | 'authorized'
  | 'captured'
  | 'released'
  | 'refunded'
  | 'failed';

export interface PaymentIntentRecord {
  id: string;
  tenantId: string;
  sessionId: string;
  status: PaymentIntentStatus;
  currency: CurrencyCode;
  authorizedAmountMinor: number;
  capturedAmountMinor: number;
  refundedAmountMinor: number;
  /**
   * Uncollected amount (requested minus captured) when a capture had to be capped at the
   * authorized hold because incremental authorization and overcapture were unavailable or declined.
   * Present and > 0 only when the capture was short.
   */
  shortfallMinor?: number;
  paymentMethodId: string;
  /**
   * Lets the customer's device complete a "requires_action" payment. Never store or log it, or show
   * it to anyone but the customer.
   */
  clientSecret?: string;
  metadata?: Record<string, unknown>;
  createdAt: string;
  updatedAt: string;
}

export interface PaymentWebhookRequest {
  /** The exact request body, which the signature covers. */
  body: string;
  getHeader(name: string): string | undefined;
}

/** Identifies the payment that changed. Its status is always read back from the provider. */
export interface PaymentWebhookEvent {
  tenantId: string;
  sessionId: string;
  paymentIntentId: string;
}

export interface CreatePaymentHoldInput {
  tenantId: string;
  sessionId: string;
  amountMinor: number;
  currency: CurrencyCode;
  paymentMethodId: string;
  paymentCustomerId?: string;
  idempotencyKey?: string;
  metadata?: Record<string, unknown>;
}

export interface CapturePaymentInput {
  tenantId: string;
  sessionId: string;
  paymentIntentId?: string;
  paymentMethodId?: string;
  paymentCustomerId?: string;
  amountMinor: number;
  currency: CurrencyCode;
  idempotencyKey?: string;
  metadata?: Record<string, unknown>;
}

export interface ReleasePaymentHoldInput {
  tenantId: string;
  sessionId: string;
  paymentIntentId: string;
  idempotencyKey?: string;
  reason?: string;
}

export interface RefundPaymentInput {
  tenantId: string;
  sessionId: string;
  paymentIntentId: string;
  amountMinor?: number;
  idempotencyKey?: string;
  reason?: string;
}

export interface EnsurePaymentCustomerInput {
  tenantId: string;
  customerId: string;
  email?: string;
  name?: string;
  phone?: string;
  idempotencyKey?: string;
  metadata?: Record<string, unknown>;
}

export interface PaymentCustomerRecord {
  provider: string;
  paymentCustomerId: string;
}

/**
 * Implementations must be idempotent per idempotencyKey, and must throw:
 * - KinetikError('PAYMENT_INDETERMINATE') when the outcome is unknown (timeouts, provider 5xx).
 *   The server retries these with the same key. Errors that are not a KinetikError count as this.
 * - any other KinetikError only when the operation certainly did not take effect.
 *
 * createHold and capture may return status "requires_action". The server then waits for the customer
 * and reads the result with getPaymentIntent, which must return a clientSecret while the status is
 * "requires_action". releaseHold must also cancel "requires_action" and "failed" payments, so that
 * they cannot complete later.
 */
export interface PaymentAdapter {
  createHold(input: CreatePaymentHoldInput): Promise<PaymentIntentRecord>;
  capture(input: CapturePaymentInput): Promise<PaymentIntentRecord>;
  releaseHold(input: ReleasePaymentHoldInput): Promise<PaymentIntentRecord>;
  refund(input: RefundPaymentInput): Promise<PaymentIntentRecord>;
  getPaymentIntent(tenantId: string, paymentIntentId: string): Promise<PaymentIntentRecord | null>;
  /**
   * Provisions or returns a provider-side customer record (e.g. Stripe `cus_*`) for the given
   * Kinetik customer. Implementations must be idempotent per idempotencyKey.
   */
  ensureCustomer?(input: EnsurePaymentCustomerInput): Promise<PaymentCustomerRecord>;
  /**
   * Verifies a webhook and returns the payment it is about, or null for irrelevant events. Must
   * throw a KinetikError when the signature is invalid.
   */
  parseWebhook?(
    request: PaymentWebhookRequest,
  ): Promise<PaymentWebhookEvent | null> | PaymentWebhookEvent | null;
}

export type KinetikStreamEventType =
  | 'session.snapshot'
  | 'tenant.snapshot'
  | 'session.created'
  | 'session.transitioned'
  | 'session.unavailable'
  | 'session.telemetry'
  /** A back-office caller changed `session.metadata` (no state transition). */
  | 'session.metadata_updated'
  /**
   * Stream-level frame written by the server just before it closes an SSE stream whose credential
   * expired or was revoked. Never published on the event bus and never replayed.
   */
  | 'stream.auth_expired'
  | 'dispatch.requested'
  | 'payment.updated'
  | 'notification.sent';

export interface KinetikStreamEvent {
  id: string;
  type: KinetikStreamEventType;
  tenantId: string;
  sessionId: string;
  timestamp: string;
  data: Record<string, unknown>;
}

export type EventSubscriber = (event: KinetikStreamEvent) => void;

export interface ListTenantEventsAfterOptions {
  /** Maximum number of subsequent events to return before marking `truncated: true`. */
  limit?: number;
}

export interface ListTenantEventsAfterResult {
  events: KinetikStreamEvent[];
  /** `true` when `lastEventId` is unknown/evicted, replay is unsupported, or `limit` cut off later events. */
  truncated: boolean;
}

export interface EventBusAdapter {
  publish(event: KinetikStreamEvent): Promise<void>;
  subscribe(tenantId: string, sessionId: string, handler: EventSubscriber): () => void;
  subscribeTenant(tenantId: string, handler: EventSubscriber): () => void;
  /**
   * Optional replay hook returning all tenant events strictly after `lastEventId` in publish order.
   * Adapters that cannot guarantee gap-free replay must return `{ events: [], truncated: true }`.
   */
  listTenantEventsAfter?(
    tenantId: string,
    lastEventId: string,
    options?: ListTenantEventsAfterOptions,
  ): Promise<ListTenantEventsAfterResult>;
}
