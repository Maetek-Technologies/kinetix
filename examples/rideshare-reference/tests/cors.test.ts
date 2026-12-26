import { describe, expect, it } from 'vitest';
import { LOCAL_DEV_CORS_ORIGINS, parseCorsOrigins, resolveCorsOrigins } from '../src/cors';
import { DEMO_TOKENS, METRORIDE_TENANT_ID, createMetroRideApp } from '../src/index';

describe('MetroRide CORS origin resolution', () => {
  it('parses a comma-separated CORS_ORIGINS value', () => {
    expect(parseCorsOrigins(undefined)).toBeUndefined();
    expect(parseCorsOrigins('')).toBeUndefined();
    expect(parseCorsOrigins(' , ,')).toBeUndefined();
    expect(parseCorsOrigins('https://a.example, https://b.example ,')).toEqual([
      'https://a.example',
      'https://b.example',
    ]);
  });

  it('defaults to the local reference-app origins outside production when CORS_ORIGINS is unset', () => {
    const origins = resolveCorsOrigins({ corsOriginsEnv: undefined, isProduction: false });
    expect(origins).toEqual([...LOCAL_DEV_CORS_ORIGINS]);
    for (const port of [1420, 1421, 1422]) {
      expect(origins).toContain(`http://localhost:${port}`);
      expect(origins).toContain(`http://127.0.0.1:${port}`);
    }
    // Packaged Tauri v2 webviews (macOS/Linux/iOS and Windows/Android respectively).
    expect(origins).toContain('tauri://localhost');
    expect(origins).toContain('http://tauri.localhost');
    expect(resolveCorsOrigins({ corsOriginsEnv: '  ', isProduction: false })).toEqual(origins);
  });

  it('allows no browser origin in production when CORS_ORIGINS is unset', () => {
    expect(resolveCorsOrigins({ corsOriginsEnv: undefined, isProduction: true })).toBeUndefined();
    expect(resolveCorsOrigins({ corsOriginsEnv: '', isProduction: true })).toBeUndefined();
    expect(resolveCorsOrigins({ corsOriginsEnv: ' , ', isProduction: true })).toBeUndefined();
  });

  it('uses exactly the configured origins when CORS_ORIGINS is set, in any environment', () => {
    for (const isProduction of [true, false]) {
      expect(
        resolveCorsOrigins({
          corsOriginsEnv: 'https://kinetik.build, https://studio.kinetik.build',
          isProduction,
        }),
      ).toEqual(['https://kinetik.build', 'https://studio.kinetik.build']);
    }
  });

  it('answers a preflight from the customer app with the local default and refuses it without origins', async () => {
    const preflight = () =>
      new Request('http://localhost:4000/v1/catalog/products/metroride-standard', {
        method: 'OPTIONS',
        headers: {
          Origin: 'http://localhost:1420',
          'Access-Control-Request-Method': 'GET',
          'Access-Control-Request-Headers': 'authorization,x-kinetik-tenant',
        },
      });

    const local = await createMetroRideApp({
      corsOrigins: resolveCorsOrigins({ corsOriginsEnv: undefined, isProduction: false }),
    });
    const allowed = await local.fetch(preflight());
    expect(allowed.headers.get('Access-Control-Allow-Origin')).toBe('http://localhost:1420');

    const getRes = await local.fetch(
      new Request('http://localhost:4000/v1/catalog/products/metroride-standard', {
        headers: {
          Origin: 'http://localhost:1420',
          Authorization: `Bearer ${DEMO_TOKENS.rider}`,
          'X-Kinetik-Tenant': METRORIDE_TENANT_ID,
        },
      }),
    );
    expect(getRes.status).toBe(200);
    expect(getRes.headers.get('Access-Control-Allow-Origin')).toBe('http://localhost:1420');

    const production = await createMetroRideApp({
      corsOrigins: resolveCorsOrigins({ corsOriginsEnv: undefined, isProduction: true }),
    });
    const refused = await production.fetch(preflight());
    expect(refused.headers.get('Access-Control-Allow-Origin')).toBeNull();
  });
});
