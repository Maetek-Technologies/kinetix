import type { KinetikAuthRole } from '../types';
import type { IdentityProviderVerifier, VerifiedIdentity } from './types';

export interface OidcJwksKey extends JsonWebKey {
  kid?: string;
  alg?: string;
  use?: string;
}

export interface OidcJwksDocument {
  keys: OidcJwksKey[];
}

export interface OidcClaimsMapping {
  tenantId: string;
  role?: KinetikAuthRole;
  customerId?: string;
  metadata?: Record<string, unknown>;
}

export interface OidcJwksVerifierConfig {
  /** Logical provider name stored on CustomerIdentity.provider (e.g. "clerk", "auth0", "entra"). */
  provider: string;
  /** Exact JWT `iss` claim expected for tokens issued by this IdP. */
  issuer: string;
  /** Expected `aud` claim (single string or list of accepted audiences). */
  audience?: string | readonly string[];
  /** Remote JWKS endpoint URL (cached in memory). Required unless `jwks` is provided. */
  jwksUri?: string;
  /** Optional inline JWKS document for offline testing or pinned keys. */
  jwks?: OidcJwksDocument;
  /** Default tenant ID when `mapClaims` is not supplied. */
  defaultTenantId?: string;
  /** Default role when `mapClaims` is not supplied. Default: "customer". */
  defaultRole?: KinetikAuthRole;
  /** Cache TTL for fetched JWKS documents in milliseconds. Default: 300_000 (5 min). */
  jwksCacheTtlMs?: number;
  /** Allowed clock skew in seconds for `exp` / `nbf`. Default: 60. */
  clockToleranceSeconds?: number;
  /** Require a finite numeric `exp` claim on verified JWTs. Default: true. */
  requireExpiration?: boolean;
  /** Custom `fetch` implementation for JWKS retrieval. */
  fetch?: typeof globalThis.fetch;
  /** Clock override for testing. */
  nowMs?: () => number;
  /** Extracts tenant/role/metadata from verified JWT claims. */
  mapClaims?: (
    claims: Record<string, unknown>,
    request: Request,
  ) => OidcClaimsMapping | null | Promise<OidcClaimsMapping | null>;
}

interface JwtHeader {
  alg?: string;
  kid?: string;
  typ?: string;
}

function decodeBase64Url(input: string): Uint8Array {
  const normalized = input.replace(/-/g, '+').replace(/_/g, '/');
  const padded = normalized + '='.repeat((4 - (normalized.length % 4)) % 4);
  const binary = atob(padded);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

function decodeJsonSegment<T>(segment: string): T | null {
  try {
    const bytes = decodeBase64Url(segment);
    const text = new TextDecoder().decode(bytes);
    const parsed: unknown = JSON.parse(text);
    return typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)
      ? (parsed as T)
      : null;
  } catch {
    return null;
  }
}

function hasValidAudience(claimAud: unknown, expected?: string | readonly string[]): boolean {
  if (!expected) {
    return true;
  }
  const accepted = Array.isArray(expected) ? expected : [expected];
  if (typeof claimAud === 'string') {
    return accepted.includes(claimAud);
  }
  if (Array.isArray(claimAud)) {
    return claimAud.some((item) => typeof item === 'string' && accepted.includes(item));
  }
  return false;
}

function asNonEmptyString(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

/** Largest timestamp a `Date` can represent. */
const MAX_DATE_MS = 8.64e15;

/**
 * Verifies RS256 and ES256 OIDC JWTs using standard Web Crypto (`globalThis.crypto.subtle`)
 * with zero external dependencies — compatible with Node.js, Bun, Deno, and Cloudflare Workers.
 */
export function createOidcJwksVerifier(config: OidcJwksVerifierConfig): IdentityProviderVerifier {
  if (!config.jwks && !config.jwksUri) {
    throw new Error(`OIDC verifier "${config.provider}" requires either "jwks" or "jwksUri"`);
  }

  const cacheTtlMs = config.jwksCacheTtlMs ?? 300_000;
  const clockToleranceSeconds = config.clockToleranceSeconds ?? 60;
  const requireExpiration = config.requireExpiration ?? true;
  const fetchFn = config.fetch ?? ((input, init) => globalThis.fetch(input, init));
  const nowMs = config.nowMs ?? (() => Date.now());

  let cachedJwks: OidcJwksDocument | null = config.jwks ?? null;
  let cachedAtMs = config.jwks ? Number.POSITIVE_INFINITY : 0;

  async function loadJwks(forceRefresh = false): Promise<OidcJwksDocument | null> {
    if (config.jwks) {
      return config.jwks;
    }
    const now = nowMs();
    if (!forceRefresh && cachedJwks && now - cachedAtMs < cacheTtlMs) {
      return cachedJwks;
    }
    if (!config.jwksUri) {
      return null;
    }
    try {
      const response = await fetchFn(config.jwksUri);
      if (!response.ok) {
        return null;
      }
      const doc = (await response.json()) as Partial<OidcJwksDocument>;
      if (!Array.isArray(doc.keys)) {
        return null;
      }
      cachedJwks = { keys: doc.keys };
      cachedAtMs = now;
      return cachedJwks;
    } catch {
      return null;
    }
  }

  async function findCandidateKeys(header: JwtHeader): Promise<OidcJwksKey[]> {
    const filterKeys = (doc: OidcJwksDocument | null): OidcJwksKey[] => {
      if (!doc) return [];
      return doc.keys.filter((key) => {
        if (key.use && key.use !== 'sig') return false;
        if (header.kid && key.kid && key.kid !== header.kid) return false;
        if (header.alg === 'RS256') return key.kty === 'RSA';
        if (header.alg === 'ES256') return key.kty === 'EC' && (!key.crv || key.crv === 'P-256');
        return false;
      });
    };

    const initial = filterKeys(await loadJwks(false));
    if (initial.length > 0 || !config.jwksUri || config.jwks) {
      return initial;
    }
    // Retry once on cache miss (handles key rotation).
    return filterKeys(await loadJwks(true));
  }

  async function verifySignature(
    alg: string,
    signingInput: Uint8Array,
    signature: Uint8Array,
    jwk: OidcJwksKey,
  ): Promise<boolean> {
    try {
      const subtle = globalThis.crypto?.subtle;
      if (!subtle) {
        return false;
      }
      const inputBuffer = new Uint8Array(signingInput).buffer;
      const sigBuffer = new Uint8Array(signature).buffer;

      if (alg === 'RS256') {
        const key = await subtle.importKey(
          'jwk',
          jwk,
          { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' },
          false,
          ['verify'],
        );
        return await subtle.verify('RSASSA-PKCS1-v1_5', key, sigBuffer, inputBuffer);
      }

      if (alg === 'ES256') {
        const key = await subtle.importKey(
          'jwk',
          jwk,
          { name: 'ECDSA', namedCurve: 'P-256' },
          false,
          ['verify'],
        );
        return await subtle.verify({ name: 'ECDSA', hash: 'SHA-256' }, key, sigBuffer, inputBuffer);
      }

      return false;
    } catch {
      return false;
    }
  }

  return {
    provider: config.provider,
    async verify(request: Request): Promise<VerifiedIdentity | null> {
      const authHeader = request.headers.get('Authorization');
      if (!authHeader || !authHeader.startsWith('Bearer ')) {
        return null;
      }
      const token = authHeader.slice('Bearer '.length).trim();
      const parts = token.split('.');
      if (parts.length !== 3) {
        return null;
      }
      const [encodedHeader, encodedPayload, encodedSignature] = parts;
      if (!encodedHeader || !encodedPayload || !encodedSignature) {
        return null;
      }

      const header = decodeJsonSegment<JwtHeader>(encodedHeader);
      const claims = decodeJsonSegment<Record<string, unknown>>(encodedPayload);
      if (!header || !claims) {
        return null;
      }

      // Return null silently if issued by a different provider so multi-IdP chains can continue.
      if (claims.iss !== config.issuer) {
        return null;
      }

      if (header.alg !== 'RS256' && header.alg !== 'ES256') {
        return null;
      }

      const subject = asNonEmptyString(claims.sub);
      if (!subject) {
        return null;
      }

      const nowSeconds = Math.floor(nowMs() / 1000);
      if (claims.exp === undefined) {
        if (requireExpiration) {
          return null;
        }
      } else if (
        typeof claims.exp !== 'number' ||
        !Number.isFinite(claims.exp) ||
        nowSeconds > claims.exp + clockToleranceSeconds
      ) {
        return null;
      }
      if (typeof claims.nbf === 'number' && nowSeconds + clockToleranceSeconds < claims.nbf) {
        return null;
      }
      if (!hasValidAudience(claims.aud, config.audience)) {
        return null;
      }

      const candidates = await findCandidateKeys(header);
      if (candidates.length === 0) {
        return null;
      }

      const signingInput = new TextEncoder().encode(`${encodedHeader}.${encodedPayload}`);
      let signature: Uint8Array;
      try {
        signature = decodeBase64Url(encodedSignature);
      } catch {
        return null;
      }

      let verified = false;
      for (const jwk of candidates) {
        if (await verifySignature(header.alg, signingInput, signature, jwk)) {
          verified = true;
          break;
        }
      }
      if (!verified) {
        return null;
      }

      const mapping = config.mapClaims
        ? await config.mapClaims(claims, request)
        : config.defaultTenantId
          ? { tenantId: config.defaultTenantId, role: config.defaultRole ?? 'customer' }
          : null;
      if (!mapping) {
        return null;
      }

      return {
        provider: config.provider,
        subject,
        tenantId: mapping.tenantId,
        role: mapping.role ?? config.defaultRole ?? 'customer',
        customerId: mapping.customerId,
        email: asNonEmptyString(claims.email),
        emailVerified:
          typeof claims.email_verified === 'boolean' ? claims.email_verified : undefined,
        displayName: asNonEmptyString(claims.name) ?? asNonEmptyString(claims.preferred_username),
        phone: asNonEmptyString(claims.phone_number),
        locale: asNonEmptyString(claims.locale),
        metadata: mapping.metadata,
        // Requests are accepted until `exp + clockToleranceSeconds`; streams end at the same instant.
        ...(typeof claims.exp === 'number' &&
        (claims.exp + clockToleranceSeconds) * 1000 <= MAX_DATE_MS
          ? { expiresAt: new Date((claims.exp + clockToleranceSeconds) * 1000).toISOString() }
          : {}),
      };
    },
  };
}
