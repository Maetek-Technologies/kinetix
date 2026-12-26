import { type Customer, KinetikError, type StorageAdapter } from '@maetek/kinetik-core';
import { HttpError } from '../errors';
import type { KinetikAuthConfig, KinetikAuthContext } from '../types';
import type { IdentityProviderVerifier, VerifiedIdentity } from './types';

export interface StaticTokenEntry extends Omit<VerifiedIdentity, 'provider' | 'subject'> {
  subject?: string;
}

export interface StaticTokenVerifierConfig {
  provider?: string;
  tokens: Record<string, StaticTokenEntry>;
}

export interface MultiIdpAuthConfig {
  providers: readonly IdentityProviderVerifier[];
  /** Optional StorageAdapter used for canonical Customer resolution and JIT provisioning. */
  storage?: StorageAdapter;
  /** Automatically creates a Customer record on first verified login. Default: `true`. */
  autoProvisionCustomers?: boolean;
  now?: () => string;
  generateId?: (prefix: string) => string;
}

function defaultGenerateId(prefix: string): string {
  const globalCrypto = globalThis.crypto;
  if (globalCrypto && typeof globalCrypto.randomUUID === 'function') {
    return `${prefix}_${globalCrypto.randomUUID().replace(/-/g, '')}`;
  }
  return `${prefix}_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 10)}`;
}

/**
 * Simple bearer-token verifier for local dev, CLI automation, or internal service tokens.
 * Plugs directly into `createMultiIdpAuth` alongside OIDC/JWKS verifiers.
 */
export function createStaticTokenVerifier(
  config: StaticTokenVerifierConfig,
): IdentityProviderVerifier {
  const provider = config.provider ?? 'static';
  return {
    provider,
    verify(request: Request): VerifiedIdentity | null {
      const authHeader = request.headers.get('Authorization');
      if (!authHeader || !authHeader.startsWith('Bearer ')) {
        return null;
      }
      const token = authHeader.slice('Bearer '.length).trim();
      if (!token || !Object.hasOwn(config.tokens, token)) {
        return null;
      }
      const entry = config.tokens[token];
      if (!entry) {
        return null;
      }
      return {
        ...entry,
        provider,
        subject: entry.subject ?? entry.customerId ?? token,
      };
    },
  };
}

/**
 * Composes multiple identity providers into a single `KinetikAuthConfig`.
 * When `storage` is provided, customer identities are resolved (and JIT-provisioned
 * by default) into one canonical tenant-scoped `Customer` record across all IdPs.
 */
export function createMultiIdpAuth(config: MultiIdpAuthConfig): KinetikAuthConfig {
  const autoProvision = config.autoProvisionCustomers ?? true;
  const now = config.now ?? (() => new Date().toISOString());
  const generateId = config.generateId ?? defaultGenerateId;

  return {
    async verifyRequest(request: Request): Promise<KinetikAuthContext | null> {
      let identity: VerifiedIdentity | null = null;
      for (const provider of config.providers) {
        const verified = await provider.verify(request);
        if (verified) {
          identity = verified;
          break;
        }
      }

      if (!identity) {
        return null;
      }

      const shouldResolveCustomer =
        config.storage !== undefined &&
        identity.role !== 'auditor' &&
        (identity.role === 'customer' || identity.customerId !== undefined);

      if (!shouldResolveCustomer || !config.storage) {
        return {
          userId: identity.customerId ?? identity.subject,
          customerId: identity.customerId,
          role: identity.role,
          tenantId: identity.tenantId,
          identity: { provider: identity.provider, subject: identity.subject },
          metadata: identity.metadata,
          ...(identity.expiresAt !== undefined ? { expiresAt: identity.expiresAt } : {}),
        };
      }

      const storage = config.storage;
      let customer: Customer | null = identity.customerId
        ? await storage.getCustomerById(identity.tenantId, identity.customerId)
        : await storage.getCustomerByIdentity(
            identity.tenantId,
            identity.provider,
            identity.subject,
          );

      if (!customer && autoProvision) {
        const timestamp = now();
        const candidate: Customer = {
          id: identity.customerId ?? generateId('cust'),
          tenantId: identity.tenantId,
          status: 'active',
          profile: {
            ...(identity.displayName ? { displayName: identity.displayName } : {}),
            ...(identity.email ? { email: identity.email } : {}),
            ...(identity.phone ? { phone: identity.phone } : {}),
            ...(identity.locale ? { locale: identity.locale } : {}),
          },
          identities: [
            {
              provider: identity.provider,
              subject: identity.subject,
              ...(identity.email ? { email: identity.email } : {}),
              ...(identity.emailVerified !== undefined
                ? { emailVerified: identity.emailVerified }
                : {}),
              linkedAt: timestamp,
            },
          ],
          attributes: {},
          paymentCustomers: {},
          savedAddresses: [],
          createdAt: timestamp,
          updatedAt: timestamp,
        };

        try {
          customer = await storage.saveCustomer(identity.tenantId, candidate);
        } catch (error) {
          if (error instanceof KinetikError && error.code === 'IDENTITY_CONFLICT') {
            customer = await storage.getCustomerByIdentity(
              identity.tenantId,
              identity.provider,
              identity.subject,
            );
          } else {
            throw error;
          }
        }
      }

      if (customer && customer.status === 'suspended') {
        throw new HttpError(403, 'CUSTOMER_SUSPENDED', `Customer "${customer.id}" is suspended`);
      }

      const resolvedCustomerId = customer?.id ?? identity.customerId;
      return {
        userId: resolvedCustomerId ?? identity.subject,
        customerId: resolvedCustomerId,
        role: identity.role,
        tenantId: identity.tenantId,
        identity: { provider: identity.provider, subject: identity.subject },
        metadata: identity.metadata,
        ...(identity.expiresAt !== undefined ? { expiresAt: identity.expiresAt } : {}),
      };
    },
  };
}
