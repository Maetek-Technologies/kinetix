import {
  type CheckoutSession,
  type CheckoutWorkflow,
  type CompareAndSaveSessionOptions,
  type Customer,
  type CustomerIdentity,
  type CustomerPage,
  type IdempotencyRecord,
  type InventoryReservation,
  KinetikError,
  type ListCustomersOptions,
  type ListProductsOptions,
  type ListSessionsOptions,
  MAX_SESSION_METADATA_FILTER_ENTRIES,
  type Product,
  type PublishDefinitionsInput,
  type PublishDefinitionsResult,
  type RuleSet,
  type SaveDefinitionOptions,
  type SaveSessionTelemetryOptions,
  type SessionCurrencyTotals,
  type SessionPage,
  type SessionSummaryBucket,
  type SessionSummaryReport,
  type SessionTelemetrySnapshot,
  type StockLevel,
  type StorageAdapter,
  type StorageHealthResult,
  type StoredQuote,
  type SummarizeSessionsOptions,
  decodeKeysetCursor,
  encodeKeysetCursor,
  isValidSessionMetadataKey,
  isValidTimeZone,
  mergeLatestTelemetry,
  planProductVersion,
  planReservation,
  planRuleSetVersion,
  planWorkflowVersion,
} from '@maetek/kinetik-core';
import {
  type SQL,
  and,
  asc,
  desc,
  eq,
  gte,
  inArray,
  isNotNull,
  lte,
  ne,
  notInArray,
  or,
  sql,
} from 'drizzle-orm';
import { type PgDatabase, type PgQueryResultHKT, getTableConfig } from 'drizzle-orm/pg-core';
import {
  kinetikCustomerIdentities,
  kinetikCustomers,
  kinetikIdempotencyKeys,
  kinetikProducts,
  kinetikQuotes,
  kinetikReservations,
  kinetikRuleSetVersions,
  kinetikRuleSets,
  kinetikSchema,
  kinetikSessionTelemetry,
  kinetikSessions,
  kinetikStock,
  kinetikWorkflowVersions,
  kinetikWorkflows,
} from './schema';

// biome-ignore lint/suspicious/noExplicitAny: Accepts any Drizzle Postgres driver (pg, postgres.js, Neon, PGlite).
export type KinetikPostgresDb = PgDatabase<PgQueryResultHKT, any, any>;

export interface PostgresStorageAdapterOptions {
  db: KinetikPostgresDb;
}

function getPgErrorCode(error: unknown): string | undefined {
  if (typeof error !== 'object' || error === null) {
    return undefined;
  }
  const record = error as { code?: unknown; cause?: unknown };
  if (typeof record.code === 'string') {
    return record.code;
  }
  if (typeof record.cause === 'object' && record.cause !== null) {
    const cause = record.cause as { code?: unknown };
    if (typeof cause.code === 'string') {
      return cause.code;
    }
  }
  return undefined;
}

const MAX_VERSION_ATTEMPTS = 50;
const RETRY_VERSION_WRITE = Symbol('RETRY_VERSION_WRITE');

const REQUIRED_KINETIK_TABLES = [
  'kinetik_products',
  'kinetik_rulesets',
  'kinetik_ruleset_versions',
  'kinetik_workflows',
  'kinetik_workflow_versions',
  'kinetik_quotes',
  'kinetik_sessions',
  'kinetik_session_telemetry',
  'kinetik_idempotency_keys',
  'kinetik_stock',
  'kinetik_reservations',
  'kinetik_geofences',
  'kinetik_customers',
  'kinetik_customer_identities',
] as const;

/** Every column the adapter expects, read from the Drizzle schema so the list cannot drift. */
const REQUIRED_KINETIK_COLUMNS: ReadonlyArray<{ table: string; column: string }> = Object.values(
  kinetikSchema,
).flatMap((table) => {
  const config = getTableConfig(table);
  return config.columns.map((column) => ({ table: config.name, column: column.name }));
});

function toHealthRows(result: unknown): Array<Record<string, unknown>> | null {
  if (Array.isArray(result)) {
    return result as Array<Record<string, unknown>>;
  }
  if (
    typeof result === 'object' &&
    result !== null &&
    Array.isArray((result as { rows?: unknown }).rows)
  ) {
    return (result as { rows: Array<Record<string, unknown>> }).rows;
  }
  return null;
}

type ReservationRow = typeof kinetikReservations.$inferSelect;

function toReservation(row: ReservationRow): InventoryReservation {
  return {
    id: row.id,
    sku: row.sku,
    quantity: row.quantity,
    status: row.status,
    expiresAt: row.expiresAt?.toISOString() ?? null,
  };
}

/** SQL counterpart of isReservationActive(). */
function isActiveSql(now: string) {
  return sql`(${kinetikReservations.status} = 'locked' OR (${kinetikReservations.status} = 'held' AND ${kinetikReservations.expiresAt} > ${now}::timestamptz))`;
}

const reservedUnitsSql = sql<number>`coalesce(sum(${kinetikReservations.quantity}), 0)::integer`;

function escapeLikePattern(query: string): string {
  return `%${query.replace(/[\\%_]/g, (char) => `\\${char}`)}%`;
}

function withBackfilledCreatedAt<T extends { createdAt?: string }>(
  definition: T,
  createdAt: Date,
): T {
  if (definition.createdAt !== undefined && definition.createdAt !== '') {
    return definition;
  }
  return { ...definition, createdAt: createdAt.toISOString() };
}

function withMergedTelemetry(
  session: CheckoutSession,
  telemetryPayload: SessionTelemetrySnapshot | null,
): CheckoutSession {
  const merged = mergeLatestTelemetry(session.latestTelemetry, telemetryPayload);
  if (merged === undefined || merged === session.latestTelemetry) {
    return session;
  }
  return { ...session, latestTelemetry: merged };
}

function createEmptySummaryBucket(): SessionSummaryBucket {
  return {
    count: 0,
    byStatus: {},
    byState: {},
    byPaymentStatus: {},
    byCurrency: {},
  };
}

function addAggRowToBucket(
  bucket: SessionSummaryBucket,
  row: {
    status: string;
    currentState: string;
    paymentStatus: string;
    currency: string | null;
    sessionCount: string;
    quotedTotalMinor: string;
    finalTotalMinor: string;
    capturedMinor: string;
    refundedMinor: string;
    shortfallMinor: string;
    tipMinor: string;
  },
): void {
  const count = Number(row.sessionCount);
  bucket.count += count;
  bucket.byStatus[row.status] = (bucket.byStatus[row.status] ?? 0) + count;
  bucket.byState[row.currentState] = (bucket.byState[row.currentState] ?? 0) + count;
  bucket.byPaymentStatus[row.paymentStatus] =
    (bucket.byPaymentStatus[row.paymentStatus] ?? 0) + count;
  if (row.currency !== null && row.currency.length > 0) {
    let totals: SessionCurrencyTotals | undefined = bucket.byCurrency[row.currency];
    if (!totals) {
      totals = {
        sessionCount: 0,
        quotedTotalMinor: 0,
        finalTotalMinor: 0,
        capturedMinor: 0,
        refundedMinor: 0,
        shortfallMinor: 0,
        tipMinor: 0,
        netCapturedMinor: 0,
      };
      bucket.byCurrency[row.currency] = totals;
    }
    totals.sessionCount += count;
    totals.quotedTotalMinor += Number(row.quotedTotalMinor);
    totals.finalTotalMinor += Number(row.finalTotalMinor);
    totals.capturedMinor += Number(row.capturedMinor);
    totals.refundedMinor += Number(row.refundedMinor);
    totals.shortfallMinor += Number(row.shortfallMinor);
    totals.tipMinor += Number(row.tipMinor);
    totals.netCapturedMinor = totals.capturedMinor - totals.refundedMinor;
  }
}

export class PostgresStorageAdapter implements StorageAdapter {
  private readonly db: KinetikPostgresDb;

  constructor(options: PostgresStorageAdapterOptions) {
    this.db = options.db;
  }

  private async saveProductInTx(
    tx: KinetikPostgresDb,
    tenantId: string,
    product: Product,
    options?: SaveDefinitionOptions,
  ): Promise<Product> {
    try {
      const rows = await tx
        .select({ definition: kinetikProducts.definition })
        .from(kinetikProducts)
        .where(and(eq(kinetikProducts.tenantId, tenantId), eq(kinetikProducts.id, product.id)))
        .for('update');
      const existing = rows[0]?.definition ?? null;
      const existingVersion = existing ? ((existing as { version?: number }).version ?? 1) : null;
      const saved = planProductVersion(existing, product, options);

      if (existing === null) {
        const inserted = await tx
          .insert(kinetikProducts)
          .values({
            tenantId,
            id: saved.id,
            slug: saved.slug,
            active: saved.active,
            definition: saved,
            updatedAt: new Date(),
          })
          .onConflictDoNothing({
            target: [kinetikProducts.tenantId, kinetikProducts.id],
          })
          .returning({ id: kinetikProducts.id });
        if (inserted.length === 0) {
          throw RETRY_VERSION_WRITE;
        }
        return saved;
      }

      if (saved.version === existingVersion) {
        return saved;
      }

      const updated = await tx
        .update(kinetikProducts)
        .set({
          slug: saved.slug,
          active: saved.active,
          definition: saved,
          updatedAt: new Date(),
        })
        .where(
          and(
            eq(kinetikProducts.tenantId, tenantId),
            eq(kinetikProducts.id, saved.id),
            sql`coalesce((${kinetikProducts.definition}->>'version')::bigint, 1) = ${existingVersion}`,
          ),
        )
        .returning({ id: kinetikProducts.id });
      if (updated.length === 0) {
        throw RETRY_VERSION_WRITE;
      }
      return saved;
    } catch (error) {
      if (getPgErrorCode(error) === '23505') {
        throw new KinetikError(
          'DUPLICATE_SLUG',
          `Product slug "${product.slug}" is already used by another product in tenant "${tenantId}"`,
          { tenantId, slug: product.slug },
        );
      }
      throw error;
    }
  }

  async saveProduct(
    tenantId: string,
    product: Product,
    options?: SaveDefinitionOptions,
  ): Promise<Product> {
    for (let attempt = 0; attempt < MAX_VERSION_ATTEMPTS; attempt += 1) {
      try {
        return await this.db.transaction(
          async (tx) => this.saveProductInTx(tx, tenantId, product, options),
          { isolationLevel: 'read committed' },
        );
      } catch (error) {
        if (error === RETRY_VERSION_WRITE) {
          continue;
        }
        throw error;
      }
    }
    throw new KinetikError(
      'VERSION_CONFLICT',
      `Product "${product.id}" is being changed by other requests; try again`,
    );
  }

  async getProductById(tenantId: string, productId: string): Promise<Product | null> {
    const rows = await this.db
      .select({ definition: kinetikProducts.definition })
      .from(kinetikProducts)
      .where(and(eq(kinetikProducts.tenantId, tenantId), eq(kinetikProducts.id, productId)))
      .limit(1);
    return rows[0]?.definition ?? null;
  }

  async getProductBySlug(tenantId: string, slug: string): Promise<Product | null> {
    const rows = await this.db
      .select({ definition: kinetikProducts.definition })
      .from(kinetikProducts)
      .where(and(eq(kinetikProducts.tenantId, tenantId), eq(kinetikProducts.slug, slug)))
      .limit(1);
    return rows[0]?.definition ?? null;
  }

  async listProducts(tenantId: string, options?: ListProductsOptions): Promise<Product[]> {
    const condition = options?.activeOnly
      ? and(eq(kinetikProducts.tenantId, tenantId), eq(kinetikProducts.active, true))
      : eq(kinetikProducts.tenantId, tenantId);

    const rows = await this.db
      .select({ definition: kinetikProducts.definition })
      .from(kinetikProducts)
      .where(condition);
    return rows.map((row) => row.definition);
  }

  private async saveRuleSetInTx(
    tx: KinetikPostgresDb,
    tenantId: string,
    ruleSet: RuleSet,
    options?: SaveDefinitionOptions,
  ): Promise<RuleSet> {
    const currentRows = await tx
      .select({ definition: kinetikRuleSets.definition })
      .from(kinetikRuleSets)
      .where(and(eq(kinetikRuleSets.tenantId, tenantId), eq(kinetikRuleSets.id, ruleSet.id)))
      .for('update');
    const versionRows = await tx
      .select({ definition: kinetikRuleSetVersions.definition })
      .from(kinetikRuleSetVersions)
      .where(
        and(
          eq(kinetikRuleSetVersions.tenantId, tenantId),
          eq(kinetikRuleSetVersions.id, ruleSet.id),
        ),
      )
      .orderBy(desc(kinetikRuleSetVersions.version))
      .limit(1);
    const latest = versionRows[0]?.definition ?? currentRows[0]?.definition ?? null;

    const saved = planRuleSetVersion(latest, ruleSet, options);
    if (saved !== latest) {
      if (latest === null) {
        const claimed = await tx
          .insert(kinetikRuleSets)
          .values({ tenantId, id: saved.id, definition: saved, updatedAt: new Date() })
          .onConflictDoNothing({
            target: [kinetikRuleSets.tenantId, kinetikRuleSets.id],
          })
          .returning({ id: kinetikRuleSets.id });
        if (claimed.length === 0) {
          throw RETRY_VERSION_WRITE;
        }
      }
      const inserted = await tx
        .insert(kinetikRuleSetVersions)
        .values({
          tenantId,
          id: saved.id,
          version: saved.version,
          definition: saved,
        })
        .onConflictDoNothing()
        .returning({ version: kinetikRuleSetVersions.version });
      if (inserted.length === 0) {
        throw RETRY_VERSION_WRITE;
      }
    }

    // Also when nothing changed, in case an earlier save was interrupted before this step.
    const values = { definition: saved, updatedAt: new Date() };
    await tx
      .insert(kinetikRuleSets)
      .values({ tenantId, id: saved.id, ...values })
      .onConflictDoUpdate({
        target: [kinetikRuleSets.tenantId, kinetikRuleSets.id],
        set: values,
        // A concurrent save may already have published a later version.
        setWhere: sql`(${kinetikRuleSets.definition}->>'version')::bigint < ${saved.version}`,
      });
    return saved;
  }

  async saveRuleSet(
    tenantId: string,
    ruleSet: RuleSet,
    options?: SaveDefinitionOptions,
  ): Promise<RuleSet> {
    for (let attempt = 0; attempt < MAX_VERSION_ATTEMPTS; attempt += 1) {
      try {
        return await this.db.transaction(
          async (tx) => this.saveRuleSetInTx(tx, tenantId, ruleSet, options),
          { isolationLevel: 'read committed' },
        );
      } catch (error) {
        if (error === RETRY_VERSION_WRITE) {
          continue;
        }
        throw error;
      }
    }
    throw new KinetikError(
      'CONFLICT',
      `RuleSet "${ruleSet.id}" is being changed by other requests; try again`,
    );
  }

  async getRuleSetById(tenantId: string, ruleSetId: string): Promise<RuleSet | null> {
    const rows = await this.db
      .select({ definition: kinetikRuleSets.definition })
      .from(kinetikRuleSets)
      .where(and(eq(kinetikRuleSets.tenantId, tenantId), eq(kinetikRuleSets.id, ruleSetId)))
      .limit(1);
    return rows[0]?.definition ?? null;
  }

  async getRuleSetVersion(
    tenantId: string,
    ruleSetId: string,
    version: number,
  ): Promise<RuleSet | null> {
    const rows = await this.db
      .select({
        definition: kinetikRuleSetVersions.definition,
        createdAt: kinetikRuleSetVersions.createdAt,
      })
      .from(kinetikRuleSetVersions)
      .where(
        and(
          eq(kinetikRuleSetVersions.tenantId, tenantId),
          eq(kinetikRuleSetVersions.id, ruleSetId),
          eq(kinetikRuleSetVersions.version, version),
        ),
      )
      .limit(1);
    return rows[0] ? withBackfilledCreatedAt(rows[0].definition, rows[0].createdAt) : null;
  }

  async listRuleSetVersions(tenantId: string, ruleSetId: string): Promise<RuleSet[]> {
    const rows = await this.db
      .select({
        definition: kinetikRuleSetVersions.definition,
        createdAt: kinetikRuleSetVersions.createdAt,
      })
      .from(kinetikRuleSetVersions)
      .where(
        and(
          eq(kinetikRuleSetVersions.tenantId, tenantId),
          eq(kinetikRuleSetVersions.id, ruleSetId),
        ),
      )
      .orderBy(desc(kinetikRuleSetVersions.version));
    return rows.map((row) => withBackfilledCreatedAt(row.definition, row.createdAt));
  }

  async listRuleSets(tenantId: string): Promise<RuleSet[]> {
    const rows = await this.db
      .select({ definition: kinetikRuleSets.definition })
      .from(kinetikRuleSets)
      .where(eq(kinetikRuleSets.tenantId, tenantId));
    return rows.map((row) => row.definition);
  }

  private async saveWorkflowInTx(
    tx: KinetikPostgresDb,
    tenantId: string,
    workflow: CheckoutWorkflow,
    options?: SaveDefinitionOptions,
  ): Promise<CheckoutWorkflow> {
    const currentRows = await tx
      .select({ definition: kinetikWorkflows.definition })
      .from(kinetikWorkflows)
      .where(and(eq(kinetikWorkflows.tenantId, tenantId), eq(kinetikWorkflows.id, workflow.id)))
      .for('update');
    const versionRows = await tx
      .select({ definition: kinetikWorkflowVersions.definition })
      .from(kinetikWorkflowVersions)
      .where(
        and(
          eq(kinetikWorkflowVersions.tenantId, tenantId),
          eq(kinetikWorkflowVersions.id, workflow.id),
        ),
      )
      .orderBy(desc(kinetikWorkflowVersions.version))
      .limit(1);
    const latest = versionRows[0]?.definition ?? currentRows[0]?.definition ?? null;

    const saved = planWorkflowVersion(latest, workflow, options);
    if (saved !== latest) {
      if (latest === null) {
        const claimed = await tx
          .insert(kinetikWorkflows)
          .values({ tenantId, id: saved.id, definition: saved, updatedAt: new Date() })
          .onConflictDoNothing({
            target: [kinetikWorkflows.tenantId, kinetikWorkflows.id],
          })
          .returning({ id: kinetikWorkflows.id });
        if (claimed.length === 0) {
          throw RETRY_VERSION_WRITE;
        }
      }
      const inserted = await tx
        .insert(kinetikWorkflowVersions)
        .values({
          tenantId,
          id: saved.id,
          version: saved.version,
          definition: saved,
        })
        .onConflictDoNothing()
        .returning({ version: kinetikWorkflowVersions.version });
      if (inserted.length === 0) {
        throw RETRY_VERSION_WRITE;
      }
    }

    // Also when nothing changed, in case an earlier save was interrupted before this step.
    const values = { definition: saved, updatedAt: new Date() };
    await tx
      .insert(kinetikWorkflows)
      .values({ tenantId, id: saved.id, ...values })
      .onConflictDoUpdate({
        target: [kinetikWorkflows.tenantId, kinetikWorkflows.id],
        set: values,
        // A concurrent save may already have published a later version.
        setWhere: sql`(${kinetikWorkflows.definition}->>'version')::bigint < ${saved.version}`,
      });
    return saved;
  }

  async saveWorkflow(
    tenantId: string,
    workflow: CheckoutWorkflow,
    options?: SaveDefinitionOptions,
  ): Promise<CheckoutWorkflow> {
    for (let attempt = 0; attempt < MAX_VERSION_ATTEMPTS; attempt += 1) {
      try {
        return await this.db.transaction(
          async (tx) => this.saveWorkflowInTx(tx, tenantId, workflow, options),
          { isolationLevel: 'read committed' },
        );
      } catch (error) {
        if (error === RETRY_VERSION_WRITE) {
          continue;
        }
        throw error;
      }
    }
    throw new KinetikError(
      'CONFLICT',
      `Workflow "${workflow.id}" is being changed by other requests; try again`,
    );
  }

  async publishDefinitions(
    tenantId: string,
    input: PublishDefinitionsInput,
  ): Promise<PublishDefinitionsResult> {
    const wrapArtifactError = (
      error: unknown,
      artifactKind: 'product' | 'ruleSet' | 'workflow',
      artifactId: string,
      label: string,
    ): never => {
      if (error instanceof KinetikError) {
        throw new KinetikError(error.code, `${label} "${artifactId}": ${error.message}`, {
          ...(error.details ?? {}),
          artifactKind,
          artifactId,
        });
      }
      throw error;
    };

    const indexedProducts = (input.products ?? []).map((entry, index) => ({ entry, index }));
    indexedProducts.sort((a, b) => {
      if (a.entry.product.id < b.entry.product.id) return -1;
      if (a.entry.product.id > b.entry.product.id) return 1;
      return a.index - b.index;
    });

    for (let attempt = 0; attempt < MAX_VERSION_ATTEMPTS; attempt += 1) {
      try {
        return await this.db.transaction(
          async (tx) => {
            const savedProducts: Product[] = new Array(indexedProducts.length);
            for (const { entry, index } of indexedProducts) {
              try {
                savedProducts[index] = await this.saveProductInTx(
                  tx,
                  tenantId,
                  entry.product,
                  entry.options,
                );
              } catch (error) {
                if (error === RETRY_VERSION_WRITE) {
                  throw error;
                }
                wrapArtifactError(error, 'product', entry.product.id, 'Product');
              }
            }

            let savedRuleSet: RuleSet | undefined;
            if (input.ruleSet) {
              try {
                savedRuleSet = await this.saveRuleSetInTx(
                  tx,
                  tenantId,
                  input.ruleSet.ruleSet,
                  input.ruleSet.options,
                );
              } catch (error) {
                if (error === RETRY_VERSION_WRITE) {
                  throw error;
                }
                wrapArtifactError(error, 'ruleSet', input.ruleSet.ruleSet.id, 'RuleSet');
              }
            }

            let savedWorkflow: CheckoutWorkflow | undefined;
            if (input.workflow) {
              try {
                savedWorkflow = await this.saveWorkflowInTx(
                  tx,
                  tenantId,
                  input.workflow.workflow,
                  input.workflow.options,
                );
              } catch (error) {
                if (error === RETRY_VERSION_WRITE) {
                  throw error;
                }
                wrapArtifactError(error, 'workflow', input.workflow.workflow.id, 'Workflow');
              }
            }

            return {
              products: savedProducts,
              ...(savedRuleSet !== undefined ? { ruleSet: savedRuleSet } : {}),
              ...(savedWorkflow !== undefined ? { workflow: savedWorkflow } : {}),
            };
          },
          { isolationLevel: 'read committed' },
        );
      } catch (error) {
        if (error === RETRY_VERSION_WRITE) {
          continue;
        }
        throw error;
      }
    }
    throw new KinetikError(
      'VERSION_CONFLICT',
      'Definitions bundle is being changed by other requests; try again',
    );
  }

  async getWorkflowById(tenantId: string, workflowId: string): Promise<CheckoutWorkflow | null> {
    const rows = await this.db
      .select({ definition: kinetikWorkflows.definition })
      .from(kinetikWorkflows)
      .where(and(eq(kinetikWorkflows.tenantId, tenantId), eq(kinetikWorkflows.id, workflowId)))
      .limit(1);
    return rows[0]?.definition ?? null;
  }

  async getWorkflowVersion(
    tenantId: string,
    workflowId: string,
    version: number,
  ): Promise<CheckoutWorkflow | null> {
    const rows = await this.db
      .select({
        definition: kinetikWorkflowVersions.definition,
        createdAt: kinetikWorkflowVersions.createdAt,
      })
      .from(kinetikWorkflowVersions)
      .where(
        and(
          eq(kinetikWorkflowVersions.tenantId, tenantId),
          eq(kinetikWorkflowVersions.id, workflowId),
          eq(kinetikWorkflowVersions.version, version),
        ),
      )
      .limit(1);
    return rows[0] ? withBackfilledCreatedAt(rows[0].definition, rows[0].createdAt) : null;
  }

  async listWorkflowVersions(tenantId: string, workflowId: string): Promise<CheckoutWorkflow[]> {
    const rows = await this.db
      .select({
        definition: kinetikWorkflowVersions.definition,
        createdAt: kinetikWorkflowVersions.createdAt,
      })
      .from(kinetikWorkflowVersions)
      .where(
        and(
          eq(kinetikWorkflowVersions.tenantId, tenantId),
          eq(kinetikWorkflowVersions.id, workflowId),
        ),
      )
      .orderBy(desc(kinetikWorkflowVersions.version));
    return rows.map((row) => withBackfilledCreatedAt(row.definition, row.createdAt));
  }

  async listWorkflows(tenantId: string): Promise<CheckoutWorkflow[]> {
    const rows = await this.db
      .select({ definition: kinetikWorkflows.definition })
      .from(kinetikWorkflows)
      .where(eq(kinetikWorkflows.tenantId, tenantId));
    return rows.map((row) => row.definition);
  }

  async saveQuote(tenantId: string, quote: StoredQuote): Promise<StoredQuote> {
    await this.db
      .insert(kinetikQuotes)
      .values({
        tenantId,
        id: quote.id,
        productId: quote.productId,
        expiresAt: new Date(quote.expiresAt),
        payload: quote,
        createdAt: new Date(quote.createdAt),
      })
      .onConflictDoUpdate({
        target: [kinetikQuotes.tenantId, kinetikQuotes.id],
        set: {
          productId: quote.productId,
          expiresAt: new Date(quote.expiresAt),
          payload: quote,
        },
      });
    return quote;
  }

  async getQuoteById(tenantId: string, quoteId: string): Promise<StoredQuote | null> {
    const rows = await this.db
      .select({ payload: kinetikQuotes.payload })
      .from(kinetikQuotes)
      .where(and(eq(kinetikQuotes.tenantId, tenantId), eq(kinetikQuotes.id, quoteId)))
      .limit(1);
    return rows[0]?.payload ?? null;
  }

  async getQuotesByIds(tenantId: string, quoteIds: string[]): Promise<StoredQuote[]> {
    const uniqueIds = Array.from(new Set(quoteIds));
    if (uniqueIds.length === 0) {
      return [];
    }
    const rows = await this.db
      .select({ payload: kinetikQuotes.payload })
      .from(kinetikQuotes)
      .where(and(eq(kinetikQuotes.tenantId, tenantId), inArray(kinetikQuotes.id, uniqueIds)));
    return rows.map((row) => row.payload);
  }

  async saveSession(tenantId: string, session: CheckoutSession): Promise<CheckoutSession> {
    const stateTimeoutAt = session.stateTimeoutAt ? new Date(session.stateTimeoutAt) : null;
    const createdAt = new Date(session.createdAt);
    const updatedAt = new Date(session.updatedAt);
    await this.db
      .insert(kinetikSessions)
      .values({
        tenantId,
        id: session.id,
        workflowId: session.workflowId,
        productId: session.productId,
        currentState: session.currentState,
        status: session.status,
        stateTimeoutAt,
        payload: session,
        createdAt,
        updatedAt,
      })
      .onConflictDoUpdate({
        target: [kinetikSessions.tenantId, kinetikSessions.id],
        set: {
          workflowId: session.workflowId,
          productId: session.productId,
          currentState: session.currentState,
          status: session.status,
          stateTimeoutAt,
          payload: session,
          createdAt,
          updatedAt,
        },
      });
    return session;
  }

  async compareAndSaveSession(
    tenantId: string,
    session: CheckoutSession,
    expectedRevision: number | null,
    options?: CompareAndSaveSessionOptions,
  ): Promise<boolean> {
    const values = {
      workflowId: session.workflowId,
      productId: session.productId,
      currentState: session.currentState,
      status: session.status,
      stateTimeoutAt: session.stateTimeoutAt ? new Date(session.stateTimeoutAt) : null,
      payload: session,
      updatedAt: new Date(session.updatedAt),
    };

    const operatorClaim = options?.operatorClaim;
    if (operatorClaim?.includeStates !== undefined && operatorClaim.excludeStates !== undefined) {
      throw new KinetikError(
        'INVALID_CONFIG',
        'operatorClaim cannot specify both includeStates and excludeStates',
      );
    }
    const shouldCheckCapacity =
      operatorClaim !== undefined &&
      (operatorClaim.includeStates === undefined || operatorClaim.includeStates.length > 0);
    if (!shouldCheckCapacity) {
      if (expectedRevision === null) {
        const inserted = await this.db
          .insert(kinetikSessions)
          .values({ tenantId, id: session.id, ...values, createdAt: new Date(session.createdAt) })
          .onConflictDoNothing()
          .returning({ id: kinetikSessions.id });
        return inserted.length > 0;
      }

      const updated = await this.db
        .update(kinetikSessions)
        .set(values)
        .where(
          and(
            eq(kinetikSessions.tenantId, tenantId),
            eq(kinetikSessions.id, session.id),
            sql`coalesce((${kinetikSessions.payload}->>'revision')::integer, 0) = ${expectedRevision}`,
          ),
        )
        .returning({ id: kinetikSessions.id });
      return updated.length > 0;
    }

    const committedOperatorMatch = sql`coalesce(${kinetikSessions.payload}->>'operatorId', ${kinetikSessions.payload}->'context'->>'operatorId') = ${operatorClaim.operatorId}`;
    const claimingOperatorMatch = sql`${kinetikSessions.payload}->'pendingTransition'->>'claimingOperatorId' = ${operatorClaim.operatorId}`;
    const claimingStateExpr = sql<string>`coalesce(${kinetikSessions.payload}->'pendingTransition'->'outcome'->>'currentState', ${kinetikSessions.currentState})`;
    let committedMatch: SQL | undefined = committedOperatorMatch;
    let claimingMatch: SQL | undefined = claimingOperatorMatch;
    if (operatorClaim.includeStates !== undefined) {
      const includeStates = [...operatorClaim.includeStates];
      committedMatch = and(
        committedOperatorMatch,
        inArray(kinetikSessions.currentState, includeStates),
      );
      claimingMatch = and(claimingOperatorMatch, inArray(claimingStateExpr, includeStates));
    } else if (
      operatorClaim.excludeStates !== undefined &&
      operatorClaim.excludeStates.length > 0
    ) {
      const excludeStates = [...operatorClaim.excludeStates];
      committedMatch = and(
        committedOperatorMatch,
        notInArray(kinetikSessions.currentState, excludeStates),
      );
      claimingMatch = and(claimingOperatorMatch, notInArray(claimingStateExpr, excludeStates));
    }

    return this.db.transaction(
      async (tx) => {
        await tx.execute(
          sql`SELECT pg_advisory_xact_lock(hashtext(${tenantId}::text), hashtext(${operatorClaim.operatorId}::text))`,
        );

        if (expectedRevision === null) {
          const existing = await tx
            .select({ id: kinetikSessions.id })
            .from(kinetikSessions)
            .where(and(eq(kinetikSessions.tenantId, tenantId), eq(kinetikSessions.id, session.id)))
            .limit(1);
          if (existing.length > 0) {
            return false;
          }
        } else {
          const existing = await tx
            .select({
              revision: sql<number>`coalesce((${kinetikSessions.payload}->>'revision')::integer, 0)`,
            })
            .from(kinetikSessions)
            .where(and(eq(kinetikSessions.tenantId, tenantId), eq(kinetikSessions.id, session.id)))
            .for('update');
          if (existing.length === 0 || existing[0]?.revision !== expectedRevision) {
            return false;
          }
        }

        const countRows = await tx
          .select({
            count: sql<number>`count(*)::integer`,
          })
          .from(kinetikSessions)
          .where(
            and(
              eq(kinetikSessions.tenantId, tenantId),
              eq(kinetikSessions.status, 'active'),
              ne(kinetikSessions.id, session.id),
              or(committedMatch, claimingMatch),
            ),
          );
        const activeCount = countRows[0]?.count ?? 0;
        if (activeCount >= operatorClaim.maxActiveSessions) {
          throw new KinetikError(
            'OPERATOR_AT_CAPACITY',
            `Operator "${operatorClaim.operatorId}" has reached the maximum of ${operatorClaim.maxActiveSessions} active sessions`,
            {
              operatorId: operatorClaim.operatorId,
              maxActiveSessions: operatorClaim.maxActiveSessions,
              activeSessionCount: activeCount,
            },
          );
        }

        if (expectedRevision === null) {
          const inserted = await tx
            .insert(kinetikSessions)
            .values({ tenantId, id: session.id, ...values, createdAt: new Date(session.createdAt) })
            .onConflictDoNothing()
            .returning({ id: kinetikSessions.id });
          return inserted.length > 0;
        }

        const updated = await tx
          .update(kinetikSessions)
          .set(values)
          .where(
            and(
              eq(kinetikSessions.tenantId, tenantId),
              eq(kinetikSessions.id, session.id),
              sql`coalesce((${kinetikSessions.payload}->>'revision')::integer, 0) = ${expectedRevision}`,
            ),
          )
          .returning({ id: kinetikSessions.id });
        return updated.length > 0;
      },
      { isolationLevel: 'read committed' },
    );
  }

  async saveSessionTelemetry(
    tenantId: string,
    sessionId: string,
    telemetry: SessionTelemetrySnapshot,
    options?: SaveSessionTelemetryOptions,
  ): Promise<void> {
    const parsedMs = Date.parse(telemetry.timestamp);
    const updatedAt = Number.isFinite(parsedMs) ? new Date(parsedMs) : new Date();
    if (telemetry.data?.actorRole === 'operator') {
      if (typeof telemetry.data.actorId !== 'string' || telemetry.data.actorId.length === 0) {
        return;
      }
      const requireAssignedOperator = options?.requireAssignedOperator ?? true;
      const operatorExpr = sql`nullif(coalesce(nullif(payload->>'operatorId', ''), payload->'context'->>'operatorId'), '')`;
      const operatorCondition = requireAssignedOperator
        ? sql`${operatorExpr} = ${telemetry.data.actorId}`
        : sql`(${operatorExpr} IS NULL OR ${operatorExpr} = ${telemetry.data.actorId})`;
      await this.db.execute(sql`
        INSERT INTO kinetik_session_telemetry (tenant_id, session_id, payload, updated_at)
        SELECT ${tenantId}, ${sessionId}, ${JSON.stringify(telemetry)}::jsonb, ${updatedAt.toISOString()}::timestamptz
        FROM kinetik_sessions
        WHERE tenant_id = ${tenantId}
          AND id = ${sessionId}
          AND ${operatorCondition}
        FOR SHARE
        ON CONFLICT (tenant_id, session_id) DO UPDATE
          SET payload = EXCLUDED.payload,
              updated_at = EXCLUDED.updated_at
          WHERE EXCLUDED.updated_at >= kinetik_session_telemetry.updated_at
      `);
      return;
    }
    await this.db.execute(sql`
      INSERT INTO kinetik_session_telemetry (tenant_id, session_id, payload, updated_at)
      SELECT ${tenantId}, ${sessionId}, ${JSON.stringify(telemetry)}::jsonb, ${updatedAt.toISOString()}::timestamptz
      FROM kinetik_sessions
      WHERE tenant_id = ${tenantId} AND id = ${sessionId}
      ON CONFLICT (tenant_id, session_id) DO UPDATE
        SET payload = EXCLUDED.payload,
            updated_at = EXCLUDED.updated_at
        WHERE EXCLUDED.updated_at >= kinetik_session_telemetry.updated_at
    `);
  }

  async clearSessionTelemetry(tenantId: string, sessionId: string): Promise<void> {
    await this.db.execute(sql`
      DELETE FROM kinetik_session_telemetry
      WHERE tenant_id = ${tenantId} AND session_id = ${sessionId}
    `);
  }

  async getSessionById(tenantId: string, sessionId: string): Promise<CheckoutSession | null> {
    const rows = await this.db
      .select({
        payload: kinetikSessions.payload,
        telemetryPayload: kinetikSessionTelemetry.payload,
      })
      .from(kinetikSessions)
      .leftJoin(
        kinetikSessionTelemetry,
        and(
          eq(kinetikSessionTelemetry.tenantId, kinetikSessions.tenantId),
          eq(kinetikSessionTelemetry.sessionId, kinetikSessions.id),
        ),
      )
      .where(and(eq(kinetikSessions.tenantId, tenantId), eq(kinetikSessions.id, sessionId)))
      .limit(1);
    const row = rows[0];
    return row ? withMergedTelemetry(row.payload, row.telemetryPayload) : null;
  }

  private buildSessionFilterConditions(tenantId: string, options: ListSessionsOptions) {
    const conditions = [eq(kinetikSessions.tenantId, tenantId)];

    if (options.state !== undefined) {
      conditions.push(eq(kinetikSessions.currentState, options.state));
    }
    if (options.states !== undefined) {
      if (options.states.length === 0) {
        conditions.push(sql`FALSE`);
      } else {
        conditions.push(inArray(kinetikSessions.currentState, options.states));
      }
    }
    if (options.status !== undefined) {
      conditions.push(eq(kinetikSessions.status, options.status));
    }
    if (options.customerId !== undefined) {
      conditions.push(sql`${kinetikSessions.payload}->>'customerId' = ${options.customerId}`);
    }
    if (options.operatorId !== undefined) {
      conditions.push(
        sql`coalesce(${kinetikSessions.payload}->>'operatorId', ${kinetikSessions.payload}->'context'->>'operatorId') = ${options.operatorId}`,
      );
    }
    if (options.productId !== undefined) {
      conditions.push(eq(kinetikSessions.productId, options.productId));
    }
    if (options.hasPendingTransition === true) {
      conditions.push(sql`${kinetikSessions.payload}->'pendingTransition' IS NOT NULL`);
    }
    if (options.hasPendingTransition === false) {
      conditions.push(sql`${kinetikSessions.payload}->'pendingTransition' IS NULL`);
    }
    if (options.paymentStatus !== undefined) {
      conditions.push(
        sql`${kinetikSessions.payload}->'context'->>'paymentStatus' = ${options.paymentStatus}`,
      );
    }
    if (options.createdAfter !== undefined) {
      conditions.push(gte(kinetikSessions.createdAt, new Date(options.createdAfter)));
    }
    if (options.createdBefore !== undefined) {
      conditions.push(lte(kinetikSessions.createdAt, new Date(options.createdBefore)));
    }
    if (options.updatedAfter !== undefined) {
      conditions.push(gte(kinetikSessions.updatedAt, new Date(options.updatedAfter)));
    }
    if (options.updatedBefore !== undefined) {
      conditions.push(lte(kinetikSessions.updatedAt, new Date(options.updatedBefore)));
    }
    if (options.dueTimeoutBefore !== undefined) {
      conditions.push(isNotNull(kinetikSessions.stateTimeoutAt));
      conditions.push(lte(kinetikSessions.stateTimeoutAt, new Date(options.dueTimeoutBefore)));
    }
    let metadataFilterCount = 0;
    if (options.metadata !== undefined) {
      for (const key of Object.keys(options.metadata)) {
        if (!isValidSessionMetadataKey(key)) {
          throw new KinetikError('INVALID_QUERY', `Invalid metadata filter key "${key}"`);
        }
        const value = options.metadata[key];
        if (value === undefined) {
          continue;
        }
        metadataFilterCount += 1;
        if (metadataFilterCount > MAX_SESSION_METADATA_FILTER_ENTRIES) {
          throw new KinetikError(
            'INVALID_QUERY',
            `At most ${MAX_SESSION_METADATA_FILTER_ENTRIES} metadata filter entries are allowed`,
          );
        }
        conditions.push(sql`${kinetikSessions.payload}->'metadata'->>${key} = ${String(value)}`);
      }
    }
    if (options.excludeMetadata !== undefined) {
      for (const key of Object.keys(options.excludeMetadata)) {
        if (!isValidSessionMetadataKey(key)) {
          throw new KinetikError('INVALID_QUERY', `Invalid metadata filter key "${key}"`);
        }
        const value = options.excludeMetadata[key];
        if (value === undefined) {
          continue;
        }
        metadataFilterCount += 1;
        if (metadataFilterCount > MAX_SESSION_METADATA_FILTER_ENTRIES) {
          throw new KinetikError(
            'INVALID_QUERY',
            `At most ${MAX_SESSION_METADATA_FILTER_ENTRIES} metadata filter entries are allowed`,
          );
        }
        conditions.push(
          sql`(${kinetikSessions.payload}->'metadata'->>${key}) IS DISTINCT FROM ${String(value)}`,
        );
      }
    }

    return conditions;
  }

  async listSessionsPage(
    tenantId: string,
    options: ListSessionsOptions = {},
  ): Promise<SessionPage> {
    const cursor = options.cursor !== undefined ? decodeKeysetCursor(options.cursor) : undefined;
    if (options.dueTimeoutBefore !== undefined) {
      if (cursor !== undefined) {
        throw new KinetikError(
          'INVALID_CURSOR',
          'Cursor pagination cannot be combined with dueTimeoutBefore',
        );
      }
      return {
        sessions: await this.listSessions(tenantId, options),
        nextCursor: null,
      };
    }

    const limit = Math.max(1, Math.min(options.limit ?? 50, 500));
    const sortBy = options.sortBy ?? 'updatedAt';
    const sortColumn =
      sortBy === 'createdAt' ? kinetikSessions.createdAt : kinetikSessions.updatedAt;
    const conditions = this.buildSessionFilterConditions(tenantId, options);
    if (cursor !== undefined) {
      conditions.push(
        sql`(${sortColumn}, ${kinetikSessions.id}) < (${cursor.updatedAt}::timestamptz, ${cursor.id})`,
      );
    }

    const rows = await this.db
      .select({
        id: kinetikSessions.id,
        sortAt: sortColumn,
        payload: kinetikSessions.payload,
        telemetryPayload: kinetikSessionTelemetry.payload,
      })
      .from(kinetikSessions)
      .leftJoin(
        kinetikSessionTelemetry,
        and(
          eq(kinetikSessionTelemetry.tenantId, kinetikSessions.tenantId),
          eq(kinetikSessionTelemetry.sessionId, kinetikSessions.id),
        ),
      )
      .where(and(...conditions))
      .orderBy(desc(sortColumn), desc(kinetikSessions.id))
      .limit(limit + 1);

    const hasMore = rows.length > limit;
    const pageRows = hasMore ? rows.slice(0, limit) : rows;
    const lastRow = pageRows[pageRows.length - 1];
    const nextCursor =
      hasMore && lastRow ? encodeKeysetCursor(lastRow.sortAt.toISOString(), lastRow.id) : null;

    return {
      sessions: pageRows.map((row) => withMergedTelemetry(row.payload, row.telemetryPayload)),
      nextCursor,
    };
  }

  async summarizeSessions(
    tenantId: string,
    options: SummarizeSessionsOptions = {},
  ): Promise<SessionSummaryReport> {
    const conditions = this.buildSessionFilterConditions(tenantId, options);
    const timeZone = options.timeZone ?? 'UTC';
    if (!isValidTimeZone(timeZone)) {
      throw new KinetikError('INVALID_QUERY', `Invalid timeZone "${timeZone}"`);
    }
    const paymentStatusSql = sql<string>`coalesce(nullif(${kinetikSessions.payload}->'context'->>'paymentStatus', ''), 'none')`;
    const currencySql = sql<
      string | null
    >`coalesce(nullif(${kinetikSessions.payload}->'context'->>'currency', ''), nullif(${kinetikSessions.payload}->'quoteSummary'->>'currency', ''))`;
    const groupKeySql =
      options.groupBy === 'productId'
        ? sql<string>`${kinetikSessions.productId}`
        : options.groupBy === 'status'
          ? sql<string>`${kinetikSessions.status}`
          : options.groupBy === 'state'
            ? sql<string>`${kinetikSessions.currentState}`
            : options.groupBy === 'day'
              ? sql<string>`to_char((${kinetikSessions.createdAt} AT TIME ZONE ${timeZone}), 'YYYY-MM-DD')`
              : options.groupBy === 'operatorId'
                ? sql<string>`coalesce(nullif(${kinetikSessions.payload}->>'operatorId', ''), nullif(${kinetikSessions.payload}->'context'->>'operatorId', ''), 'unassigned')`
                : undefined;

    const baseSelect = {
      status: kinetikSessions.status,
      currentState: kinetikSessions.currentState,
      paymentStatus: paymentStatusSql,
      currency: currencySql,
      sessionCount: sql<string>`count(*)::text`,
      quotedTotalMinor: sql<string>`coalesce(sum(CASE WHEN jsonb_typeof(${kinetikSessions.payload}->'context'->'quotedTotalMinor') = 'number' THEN (${kinetikSessions.payload}->'context'->>'quotedTotalMinor')::numeric WHEN jsonb_typeof(${kinetikSessions.payload}->'quoteSummary'->'totalMinor') = 'number' THEN (${kinetikSessions.payload}->'quoteSummary'->>'totalMinor')::numeric ELSE 0 END), 0)::text`,
      finalTotalMinor: sql<string>`coalesce(sum(CASE WHEN jsonb_typeof(${kinetikSessions.payload}->'context'->'finalTotalMinor') = 'number' THEN (${kinetikSessions.payload}->'context'->>'finalTotalMinor')::numeric ELSE 0 END), 0)::text`,
      capturedMinor: sql<string>`coalesce(sum(CASE WHEN jsonb_typeof(${kinetikSessions.payload}->'context'->'capturedAmountMinor') = 'number' THEN (${kinetikSessions.payload}->'context'->>'capturedAmountMinor')::numeric ELSE 0 END), 0)::text`,
      refundedMinor: sql<string>`coalesce(sum(CASE WHEN jsonb_typeof(${kinetikSessions.payload}->'context'->'refundedAmountMinor') = 'number' THEN (${kinetikSessions.payload}->'context'->>'refundedAmountMinor')::numeric ELSE 0 END), 0)::text`,
      shortfallMinor: sql<string>`coalesce(sum(CASE WHEN jsonb_typeof(${kinetikSessions.payload}->'context'->'paymentShortfallMinor') = 'number' THEN (${kinetikSessions.payload}->'context'->>'paymentShortfallMinor')::numeric ELSE 0 END), 0)::text`,
      tipMinor: sql<string>`coalesce(sum(CASE WHEN jsonb_typeof(${kinetikSessions.payload}->'context'->'tipMinor') = 'number' AND (${kinetikSessions.payload}->'context'->>'tipMinor')::numeric >= 0 THEN (${kinetikSessions.payload}->'context'->>'tipMinor')::numeric ELSE 0 END), 0)::text`,
    };

    const groupByExprs = [
      ...(groupKeySql !== undefined ? [sql`"kinetik_group_key"`] : []),
      kinetikSessions.status,
      kinetikSessions.currentState,
      paymentStatusSql,
      currencySql,
    ];

    const rows = await this.db
      .select(
        groupKeySql !== undefined
          ? { ...baseSelect, groupKey: sql<string>`${groupKeySql} as "kinetik_group_key"` }
          : baseSelect,
      )
      .from(kinetikSessions)
      .where(and(...conditions))
      .groupBy(...groupByExprs);

    const overall = createEmptySummaryBucket();
    const groups: Record<string, SessionSummaryBucket> | undefined =
      options.groupBy !== undefined ? {} : undefined;

    for (const row of rows) {
      addAggRowToBucket(overall, row);
      if (groups !== undefined && 'groupKey' in row) {
        let groupBucket = groups[row.groupKey];
        if (!groupBucket) {
          groupBucket = createEmptySummaryBucket();
          groups[row.groupKey] = groupBucket;
        }
        addAggRowToBucket(groupBucket, row);
      }
    }

    return {
      ...overall,
      ...(options.groupBy !== undefined ? { groupBy: options.groupBy, groups } : {}),
    };
  }

  async listSessions(
    tenantId: string,
    options: ListSessionsOptions = {},
  ): Promise<CheckoutSession[]> {
    if (options.dueTimeoutBefore === undefined) {
      return (await this.listSessionsPage(tenantId, options)).sessions;
    }

    const limit = Math.max(1, Math.min(options.limit ?? 50, 500));
    const conditions = this.buildSessionFilterConditions(tenantId, options);
    const rows = await this.db
      .select({
        payload: kinetikSessions.payload,
        telemetryPayload: kinetikSessionTelemetry.payload,
      })
      .from(kinetikSessions)
      .leftJoin(
        kinetikSessionTelemetry,
        and(
          eq(kinetikSessionTelemetry.tenantId, kinetikSessions.tenantId),
          eq(kinetikSessionTelemetry.sessionId, kinetikSessions.id),
        ),
      )
      .where(and(...conditions))
      .orderBy(asc(kinetikSessions.stateTimeoutAt), asc(kinetikSessions.id))
      .limit(limit);

    return rows.map((row) => withMergedTelemetry(row.payload, row.telemetryPayload));
  }

  async getIdempotencyRecord(
    tenantId: string,
    scope: string,
    key: string,
  ): Promise<IdempotencyRecord | null> {
    const rows = await this.db
      .select({
        key: kinetikIdempotencyKeys.key,
        tenantId: kinetikIdempotencyKeys.tenantId,
        scope: kinetikIdempotencyKeys.scope,
        statusCode: kinetikIdempotencyKeys.statusCode,
        requestHash: kinetikIdempotencyKeys.requestHash,
        responseBody: kinetikIdempotencyKeys.responseBody,
        createdAt: kinetikIdempotencyKeys.createdAt,
      })
      .from(kinetikIdempotencyKeys)
      .where(
        and(
          eq(kinetikIdempotencyKeys.tenantId, tenantId),
          eq(kinetikIdempotencyKeys.scope, scope),
          eq(kinetikIdempotencyKeys.key, key),
        ),
      )
      .limit(1);

    const row = rows[0];
    if (!row) {
      return null;
    }

    return {
      key: row.key,
      tenantId: row.tenantId,
      scope: row.scope,
      statusCode: row.statusCode,
      ...(row.requestHash ? { requestHash: row.requestHash } : {}),
      responseBody: row.responseBody,
      createdAt: row.createdAt.toISOString(),
    };
  }

  async claimIdempotencyRecord(tenantId: string, record: IdempotencyRecord): Promise<boolean> {
    const inserted = await this.db
      .insert(kinetikIdempotencyKeys)
      .values({
        tenantId,
        scope: record.scope,
        key: record.key,
        statusCode: record.statusCode,
        requestHash: record.requestHash,
        responseBody: record.responseBody,
        createdAt: new Date(record.createdAt),
      })
      .onConflictDoNothing()
      .returning({ key: kinetikIdempotencyKeys.key });
    return inserted.length > 0;
  }

  async saveIdempotencyRecord(
    tenantId: string,
    record: IdempotencyRecord,
  ): Promise<IdempotencyRecord> {
    await this.db
      .insert(kinetikIdempotencyKeys)
      .values({
        tenantId,
        scope: record.scope,
        key: record.key,
        statusCode: record.statusCode,
        requestHash: record.requestHash,
        responseBody: record.responseBody,
        createdAt: new Date(record.createdAt),
      })
      .onConflictDoUpdate({
        target: [
          kinetikIdempotencyKeys.tenantId,
          kinetikIdempotencyKeys.scope,
          kinetikIdempotencyKeys.key,
        ],
        set: {
          statusCode: record.statusCode,
          requestHash: record.requestHash,
          responseBody: record.responseBody,
        },
      });
    return record;
  }

  async getStockLevel(tenantId: string, sku: string, now: string): Promise<StockLevel | null> {
    const levels = await this.queryStockLevels(tenantId, now, sku);
    return levels[0] ?? null;
  }

  async listStockLevels(tenantId: string, now: string): Promise<StockLevel[]> {
    return this.queryStockLevels(tenantId, now);
  }

  private async queryStockLevels(
    tenantId: string,
    now: string,
    sku?: string,
  ): Promise<StockLevel[]> {
    const rows = await this.db
      .select({
        sku: kinetikStock.sku,
        onHand: kinetikStock.onHand,
        reserved: reservedUnitsSql,
      })
      .from(kinetikStock)
      .leftJoin(
        kinetikReservations,
        and(
          eq(kinetikReservations.tenantId, kinetikStock.tenantId),
          eq(kinetikReservations.sku, kinetikStock.sku),
          isActiveSql(now),
        ),
      )
      .where(and(eq(kinetikStock.tenantId, tenantId), sku ? eq(kinetikStock.sku, sku) : undefined))
      .groupBy(kinetikStock.sku, kinetikStock.onHand)
      .orderBy(asc(kinetikStock.sku));
    return rows.map((row) => ({ ...row, available: Math.max(0, row.onHand - row.reserved) }));
  }

  async setStockOnHand(tenantId: string, sku: string, onHand: number): Promise<void> {
    const values = { onHand, updatedAt: new Date() };
    await this.db
      .insert(kinetikStock)
      .values({ tenantId, sku, ...values })
      .onConflictDoUpdate({ target: [kinetikStock.tenantId, kinetikStock.sku], set: values });
  }

  async ensureStockOnHand(tenantId: string, sku: string, initialOnHand: number): Promise<void> {
    await this.db
      .insert(kinetikStock)
      .values({ tenantId, sku, onHand: initialOnHand, updatedAt: new Date() })
      .onConflictDoNothing();
  }

  async adjustStockOnHand(tenantId: string, sku: string, delta: number): Promise<boolean> {
    const set = { onHand: sql`${kinetikStock.onHand} + ${delta}`, updatedAt: new Date() };
    if (delta >= 0) {
      await this.db
        .insert(kinetikStock)
        .values({ tenantId, sku, onHand: delta })
        .onConflictDoUpdate({ target: [kinetikStock.tenantId, kinetikStock.sku], set });
      return true;
    }
    const updated = await this.db
      .update(kinetikStock)
      .set(set)
      .where(
        and(
          eq(kinetikStock.tenantId, tenantId),
          eq(kinetikStock.sku, sku),
          sql`${kinetikStock.onHand} + ${delta} >= 0`,
        ),
      )
      .returning({ sku: kinetikStock.sku });
    return updated.length > 0;
  }

  async getReservation(
    tenantId: string,
    reservationId: string,
  ): Promise<InventoryReservation | null> {
    const rows = await this.db
      .select()
      .from(kinetikReservations)
      .where(
        and(eq(kinetikReservations.tenantId, tenantId), eq(kinetikReservations.id, reservationId)),
      )
      .limit(1);
    return rows[0] ? toReservation(rows[0]) : null;
  }

  async applyReservation(
    tenantId: string,
    next: InventoryReservation,
    now: string,
  ): Promise<boolean> {
    const isStock = and(eq(kinetikStock.tenantId, tenantId), eq(kinetikStock.sku, next.sku));
    // Read committed, so that the reads after the row lock see what earlier holders of it wrote.
    return this.db.transaction(
      async (tx) => {
        const [stock] = await tx
          .select({ onHand: kinetikStock.onHand })
          .from(kinetikStock)
          .where(isStock)
          .for('update');
        const [previous] = await tx
          .select()
          .from(kinetikReservations)
          .where(
            and(eq(kinetikReservations.tenantId, tenantId), eq(kinetikReservations.id, next.id)),
          );
        const [others] = await tx
          .select({ units: reservedUnitsSql })
          .from(kinetikReservations)
          .where(
            and(
              eq(kinetikReservations.tenantId, tenantId),
              eq(kinetikReservations.sku, next.sku),
              ne(kinetikReservations.id, next.id),
              isActiveSql(now),
            ),
          );

        const plan = planReservation({
          onHand: stock?.onHand ?? 0,
          reservedByOthers: others?.units ?? 0,
          previous: previous ? toReservation(previous) : null,
          next,
          now,
        });
        if (!plan) {
          return false;
        }

        if (stock && plan.onHand !== stock.onHand) {
          await tx
            .update(kinetikStock)
            .set({ onHand: plan.onHand, updatedAt: new Date() })
            .where(isStock);
        }
        const values = {
          sku: next.sku,
          quantity: next.quantity,
          status: next.status,
          expiresAt: next.expiresAt ? new Date(next.expiresAt) : null,
          updatedAt: new Date(),
        };
        await tx
          .insert(kinetikReservations)
          .values({ tenantId, id: next.id, ...values })
          .onConflictDoUpdate({
            target: [kinetikReservations.tenantId, kinetikReservations.id],
            set: values,
          });
        return true;
      },
      { isolationLevel: 'read committed' },
    );
  }

  async listOverdueReservations(
    tenantId: string,
    sku: string,
    now: string,
    limit: number,
  ): Promise<InventoryReservation[]> {
    const rows = await this.db
      .select()
      .from(kinetikReservations)
      .where(
        and(
          eq(kinetikReservations.tenantId, tenantId),
          eq(kinetikReservations.sku, sku),
          eq(kinetikReservations.status, 'locked'),
          lte(kinetikReservations.expiresAt, new Date(now)),
        ),
      )
      .orderBy(asc(kinetikReservations.expiresAt))
      .limit(limit);
    return rows.map(toReservation);
  }

  async saveCustomer(tenantId: string, customer: Customer): Promise<Customer> {
    try {
      await this.db.transaction(async (tx) => {
        await tx
          .delete(kinetikCustomerIdentities)
          .where(
            and(
              eq(kinetikCustomerIdentities.tenantId, tenantId),
              eq(kinetikCustomerIdentities.customerId, customer.id),
            ),
          );

        const values = {
          status: customer.status,
          email: customer.profile.email ?? null,
          payload: customer,
          createdAt: new Date(customer.createdAt),
          updatedAt: new Date(customer.updatedAt),
        };
        await tx
          .insert(kinetikCustomers)
          .values({ tenantId, id: customer.id, ...values })
          .onConflictDoUpdate({
            target: [kinetikCustomers.tenantId, kinetikCustomers.id],
            set: {
              status: values.status,
              email: values.email,
              payload: values.payload,
              updatedAt: values.updatedAt,
            },
          });

        for (const identity of customer.identities) {
          await tx.insert(kinetikCustomerIdentities).values({
            tenantId,
            provider: identity.provider,
            subject: identity.subject,
            customerId: customer.id,
            linkedAt: new Date(identity.linkedAt),
          });
        }
      });
      return customer;
    } catch (error) {
      if (getPgErrorCode(error) === '23505') {
        throw new KinetikError(
          'IDENTITY_CONFLICT',
          'One or more identities are already linked to another customer',
        );
      }
      throw error;
    }
  }

  async getCustomerById(tenantId: string, customerId: string): Promise<Customer | null> {
    const rows = await this.db
      .select({ payload: kinetikCustomers.payload })
      .from(kinetikCustomers)
      .where(and(eq(kinetikCustomers.tenantId, tenantId), eq(kinetikCustomers.id, customerId)))
      .limit(1);
    return rows[0]?.payload ?? null;
  }

  async getCustomerByIdentity(
    tenantId: string,
    provider: string,
    subject: string,
  ): Promise<Customer | null> {
    const rows = await this.db
      .select({ payload: kinetikCustomers.payload })
      .from(kinetikCustomerIdentities)
      .innerJoin(
        kinetikCustomers,
        and(
          eq(kinetikCustomers.tenantId, kinetikCustomerIdentities.tenantId),
          eq(kinetikCustomers.id, kinetikCustomerIdentities.customerId),
        ),
      )
      .where(
        and(
          eq(kinetikCustomerIdentities.tenantId, tenantId),
          eq(kinetikCustomerIdentities.provider, provider),
          eq(kinetikCustomerIdentities.subject, subject),
        ),
      )
      .limit(1);
    return rows[0]?.payload ?? null;
  }

  private buildCustomerFilterConditions(tenantId: string, options: ListCustomersOptions) {
    const conditions = [eq(kinetikCustomers.tenantId, tenantId)];

    if (options.status !== undefined) {
      conditions.push(eq(kinetikCustomers.status, options.status));
    }
    if (options.email !== undefined) {
      conditions.push(sql`lower(${kinetikCustomers.email}) = lower(${options.email})`);
    }
    if (options.provider !== undefined) {
      conditions.push(
        sql`EXISTS (
          SELECT 1 FROM kinetik_customer_identities i
          WHERE i.tenant_id = ${kinetikCustomers.tenantId}
            AND i.customer_id = ${kinetikCustomers.id}
            AND i.provider = ${options.provider}
        )`,
      );
    }
    const trimmedQuery = options.query?.trim();
    if (trimmedQuery !== undefined && trimmedQuery.length > 0) {
      const pattern = escapeLikePattern(trimmedQuery);
      conditions.push(
        sql`(
          ${kinetikCustomers.id} ILIKE ${pattern} ESCAPE '\\'
          OR ${kinetikCustomers.email} ILIKE ${pattern} ESCAPE '\\'
          OR ${kinetikCustomers.payload}->'profile'->>'displayName' ILIKE ${pattern} ESCAPE '\\'
          OR ${kinetikCustomers.payload}->'profile'->>'phone' ILIKE ${pattern} ESCAPE '\\'
          OR EXISTS (
            SELECT 1
            FROM jsonb_array_elements(
              CASE WHEN jsonb_typeof(${kinetikCustomers.payload}->'identities') = 'array' THEN ${kinetikCustomers.payload}->'identities' ELSE '[]'::jsonb END
            ) AS elem
            WHERE elem->>'email' ILIKE ${pattern} ESCAPE '\\'
          )
        )`,
      );
    }

    return conditions;
  }

  async listCustomersPage(
    tenantId: string,
    options: ListCustomersOptions = {},
  ): Promise<CustomerPage> {
    const cursor = options.cursor !== undefined ? decodeKeysetCursor(options.cursor) : undefined;
    const limit = Math.max(1, Math.min(options.limit ?? 50, 100));
    const conditions = this.buildCustomerFilterConditions(tenantId, options);
    if (cursor !== undefined) {
      conditions.push(
        sql`(${kinetikCustomers.updatedAt}, ${kinetikCustomers.id}) < (${cursor.updatedAt}::timestamptz, ${cursor.id})`,
      );
    }

    const rows = await this.db
      .select({
        id: kinetikCustomers.id,
        updatedAt: kinetikCustomers.updatedAt,
        payload: kinetikCustomers.payload,
      })
      .from(kinetikCustomers)
      .where(and(...conditions))
      .orderBy(desc(kinetikCustomers.updatedAt), desc(kinetikCustomers.id))
      .limit(limit + 1);

    const hasMore = rows.length > limit;
    const pageRows = hasMore ? rows.slice(0, limit) : rows;
    const lastRow = pageRows[pageRows.length - 1];
    const nextCursor =
      hasMore && lastRow ? encodeKeysetCursor(lastRow.updatedAt.toISOString(), lastRow.id) : null;

    return {
      customers: pageRows.map((row) => row.payload),
      nextCursor,
    };
  }

  async listCustomers(tenantId: string, options: ListCustomersOptions = {}): Promise<Customer[]> {
    return (await this.listCustomersPage(tenantId, options)).customers;
  }

  async linkCustomerIdentity(
    tenantId: string,
    customerId: string,
    identity: CustomerIdentity,
  ): Promise<Customer> {
    return this.db.transaction(async (tx) => {
      const existingRows = await tx
        .select({ payload: kinetikCustomers.payload })
        .from(kinetikCustomers)
        .where(and(eq(kinetikCustomers.tenantId, tenantId), eq(kinetikCustomers.id, customerId)))
        .limit(1);
      const existing = existingRows[0]?.payload;
      if (!existing) {
        throw new KinetikError('CUSTOMER_NOT_FOUND', `Customer "${customerId}" not found`);
      }

      const ownerRows = await tx
        .select({ customerId: kinetikCustomerIdentities.customerId })
        .from(kinetikCustomerIdentities)
        .where(
          and(
            eq(kinetikCustomerIdentities.tenantId, tenantId),
            eq(kinetikCustomerIdentities.provider, identity.provider),
            eq(kinetikCustomerIdentities.subject, identity.subject),
          ),
        )
        .limit(1);
      const ownerId = ownerRows[0]?.customerId;
      if (ownerId && ownerId !== customerId) {
        throw new KinetikError(
          'IDENTITY_CONFLICT',
          `Identity "${identity.provider}:${identity.subject}" is already linked to another customer`,
        );
      }

      await tx
        .insert(kinetikCustomerIdentities)
        .values({
          tenantId,
          provider: identity.provider,
          subject: identity.subject,
          customerId,
          linkedAt: new Date(identity.linkedAt),
        })
        .onConflictDoUpdate({
          target: [
            kinetikCustomerIdentities.tenantId,
            kinetikCustomerIdentities.provider,
            kinetikCustomerIdentities.subject,
          ],
          set: { linkedAt: new Date(identity.linkedAt) },
        });

      const nextIdentities = existing.identities.filter(
        (item) => !(item.provider === identity.provider && item.subject === identity.subject),
      );
      nextIdentities.push(identity);

      const updated: Customer = {
        ...existing,
        identities: nextIdentities,
        updatedAt:
          identity.linkedAt > existing.updatedAt ? identity.linkedAt : new Date().toISOString(),
      };
      await tx
        .update(kinetikCustomers)
        .set({ payload: updated, updatedAt: new Date(updated.updatedAt) })
        .where(and(eq(kinetikCustomers.tenantId, tenantId), eq(kinetikCustomers.id, customerId)));

      return updated;
    });
  }

  async unlinkCustomerIdentity(
    tenantId: string,
    customerId: string,
    provider: string,
    subject: string,
  ): Promise<Customer> {
    return this.db.transaction(async (tx) => {
      const existingRows = await tx
        .select({ payload: kinetikCustomers.payload })
        .from(kinetikCustomers)
        .where(and(eq(kinetikCustomers.tenantId, tenantId), eq(kinetikCustomers.id, customerId)))
        .limit(1);
      const existing = existingRows[0]?.payload;
      if (!existing) {
        throw new KinetikError('CUSTOMER_NOT_FOUND', `Customer "${customerId}" not found`);
      }

      await tx
        .delete(kinetikCustomerIdentities)
        .where(
          and(
            eq(kinetikCustomerIdentities.tenantId, tenantId),
            eq(kinetikCustomerIdentities.provider, provider),
            eq(kinetikCustomerIdentities.subject, subject),
            eq(kinetikCustomerIdentities.customerId, customerId),
          ),
        );

      const updated: Customer = {
        ...existing,
        identities: existing.identities.filter(
          (item) => !(item.provider === provider && item.subject === subject),
        ),
        updatedAt: new Date().toISOString(),
      };
      await tx
        .update(kinetikCustomers)
        .set({ payload: updated, updatedAt: new Date(updated.updatedAt) })
        .where(and(eq(kinetikCustomers.tenantId, tenantId), eq(kinetikCustomers.id, customerId)));

      return updated;
    });
  }

  async checkHealth(): Promise<StorageHealthResult> {
    try {
      const tableNames = sql.join(
        REQUIRED_KINETIK_TABLES.map((name) => sql`${name}`),
        sql`, `,
      );
      const tableRows = toHealthRows(
        await this.db.execute<{ name: string }>(sql`
        SELECT t.name
        FROM unnest(ARRAY[${tableNames}]::text[]) AS t(name)
        WHERE to_regclass(t.name) IS NULL
      `),
      );
      if (tableRows === null) {
        return {
          ok: false,
          message: 'Unexpected database health check result shape',
        };
      }
      const missingTables = tableRows
        .map((row) => row.name)
        .filter((name): name is string => typeof name === 'string');

      // A table that exists but lacks a column added by a later release fails every read.
      const columnTables = sql.join(
        REQUIRED_KINETIK_COLUMNS.map((entry) => sql`${entry.table}`),
        sql`, `,
      );
      const columnNames = sql.join(
        REQUIRED_KINETIK_COLUMNS.map((entry) => sql`${entry.column}`),
        sql`, `,
      );
      const columnRows = toHealthRows(
        await this.db.execute<{ table_name: string; column_name: string }>(sql`
        SELECT e.table_name, e.column_name
        FROM unnest(ARRAY[${columnTables}]::text[], ARRAY[${columnNames}]::text[])
          AS e(table_name, column_name)
        WHERE to_regclass(e.table_name) IS NOT NULL
          AND NOT EXISTS (
            SELECT 1
            FROM pg_attribute a
            WHERE a.attrelid = to_regclass(e.table_name)
              AND a.attname = e.column_name
              AND a.attnum > 0
              AND NOT a.attisdropped
          )
      `),
      );
      if (columnRows === null) {
        return {
          ok: false,
          message: 'Unexpected database health check result shape',
        };
      }
      const missingColumns = columnRows
        .filter(
          (row): row is { table_name: string; column_name: string } =>
            typeof row.table_name === 'string' && typeof row.column_name === 'string',
        )
        .map((row) => `${row.table_name}.${row.column_name}`);

      if (missingTables.length > 0 || missingColumns.length > 0) {
        const problems = [
          ...(missingTables.length > 0
            ? [`Missing required Kinetik database tables: ${missingTables.join(', ')}.`]
            : []),
          ...(missingColumns.length > 0
            ? [`Missing required Kinetik database columns: ${missingColumns.join(', ')}.`]
            : []),
        ];
        return {
          ok: false,
          ...(missingTables.length > 0 ? { missingTables } : {}),
          ...(missingColumns.length > 0 ? { missingColumns } : {}),
          message: `${problems.join(' ')} Run Kinetik migrations before starting this release.`,
        };
      }
      return { ok: true };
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
      return health;
    }
  }
}
