import { serve } from '@hono/node-server';
import {
  PostgresStorageAdapter,
  bootstrapKinetikSchema,
  kinetikSchema,
} from '@maetek/kinetik-adapter-postgres';
import { StripePaymentAdapter } from '@maetek/kinetik-payment-stripe';
import { createOidcJwksVerifier } from '@maetek/kinetik-server';
import { drizzle } from 'drizzle-orm/node-postgres';
import pg from 'pg';
import { type MetroRideTokenSet, createMetroRideApp } from './app';
import { resolveCorsOrigins } from './cors';
import { DEMO_TOKENS, METRORIDE_TENANT_ID } from './metroride-config';

function resolveTokens(isProduction: boolean): MetroRideTokenSet | undefined {
  const admin = process.env.KINETIK_ADMIN_TOKEN?.trim() || undefined;
  const auditor = process.env.KINETIK_AUDITOR_TOKEN?.trim() || undefined;
  const driver = process.env.KINETIK_OPERATOR_TOKEN?.trim() || undefined;
  const rider = process.env.KINETIK_CUSTOMER_TOKEN?.trim() || undefined;

  if (isProduction) {
    if (!admin || admin.length < 16) {
      throw new Error(
        'Production startup blocked: KINETIK_ADMIN_TOKEN must be set to at least 16 characters.',
      );
    }
    return { admin, auditor, driver, rider };
  }

  if (admin || auditor || driver || rider) {
    return { admin, auditor, driver, rider };
  }

  return undefined;
}

async function main() {
  const port = Number(process.env.PORT ?? 4000);
  const isProduction = process.env.NODE_ENV === 'production';
  const databaseUrl = process.env.DATABASE_URL?.trim();
  const corsOrigins = resolveCorsOrigins({
    corsOriginsEnv: process.env.CORS_ORIGINS,
    isProduction,
  });
  const tokens = resolveTokens(isProduction);

  let pool: pg.Pool | null = null;
  let storage: PostgresStorageAdapter | undefined;

  if (databaseUrl) {
    pool = new pg.Pool({
      connectionString: databaseUrl,
      max: 10,
    });
    const db = drizzle(pool, { schema: kinetikSchema });
    await bootstrapKinetikSchema(db);
    storage = new PostgresStorageAdapter({ db });
  }

  const stripeSecretKey = process.env.STRIPE_SECRET_KEY?.trim();
  const stripeWebhookSecret = process.env.STRIPE_WEBHOOK_SECRET?.trim() || undefined;
  const payments = stripeSecretKey
    ? new StripePaymentAdapter({
        apiKey: stripeSecretKey,
        webhookSecret: stripeWebhookSecret,
      })
    : undefined;

  const oidcIssuer = process.env.OIDC_ISSUER?.trim();
  const oidcJwksUri = process.env.OIDC_JWKS_URI?.trim();
  const oidcAudience = process.env.OIDC_AUDIENCE?.trim() || undefined;
  const oidcProvider = process.env.OIDC_PROVIDER?.trim() || 'oidc';
  const extraAuthProviders =
    oidcIssuer && oidcJwksUri
      ? [
          createOidcJwksVerifier({
            provider: oidcProvider,
            issuer: oidcIssuer,
            jwksUri: oidcJwksUri,
            audience: oidcAudience,
            defaultTenantId: METRORIDE_TENANT_ID,
            defaultRole: 'customer',
          }),
        ]
      : undefined;

  const sweeperIntervalMs = Number(process.env.SWEEPER_INTERVAL_MS ?? 30_000);
  const { kinetik, fetch } = await createMetroRideApp({
    storage,
    payments,
    tokens,
    extraAuthProviders,
    corsOrigins,
    sweeperIntervalMs,
  });

  if (Number.isFinite(sweeperIntervalMs) && sweeperIntervalMs > 0) {
    kinetik.startSweeper();
  }

  const server = serve({ fetch, port }, (info) => {
    const activeRoles = tokens
      ? Object.entries(tokens)
          .filter(([, value]) => Boolean(value))
          .map(([role]) => role)
          .join(', ')
      : 'demo (local only)';
    console.log(
      `Kinetik MetroRide API listening on http://0.0.0.0:${info.port} (storage=${storage ? 'postgres' : 'memory'}, payments=${payments ? 'stripe' : 'memory'}, tenant=${METRORIDE_TENANT_ID}, auth=${activeRoles}, cors=${corsOrigins?.length ?? 0})`,
    );
    if (!isProduction && !process.env.CORS_ORIGINS?.trim()) {
      console.log(
        'CORS_ORIGINS is not set: allowing the local reference apps (localhost/127.0.0.1 :1420-:1422 and Tauri webviews). Set CORS_ORIGINS to override.',
      );
    }
    if (!isProduction && !tokens) {
      console.log(
        `Local demo tokens -> admin: ${DEMO_TOKENS.admin}, auditor: ${DEMO_TOKENS.auditor}, rider: ${DEMO_TOKENS.rider}, driver: ${DEMO_TOKENS.driver}`,
      );
    }
  });

  let shuttingDown = false;
  const shutdown = (signal: string) => {
    if (shuttingDown) {
      return;
    }
    shuttingDown = true;
    console.log(`Received ${signal}, shutting down gracefully...`);
    kinetik.stopSweeper();
    server.close((err) => {
      if (err) {
        console.error('Error closing HTTP server:', err);
      }
      void (pool ? pool.end() : Promise.resolve()).finally(() => {
        process.exit(err ? 1 : 0);
      });
    });
  };

  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGINT', () => shutdown('SIGINT'));
}

main().catch((err) => {
  console.error('Failed to start MetroRide server:', err);
  process.exitCode = 1;
});
