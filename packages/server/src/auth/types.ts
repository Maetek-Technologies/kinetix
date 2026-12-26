import type { KinetikAuthRole } from '../types';

export interface VerifiedIdentity {
  provider: string;
  subject: string;
  tenantId: string;
  role: KinetikAuthRole;
  /** Optional explicit canonical customer ID (e.g. for static demo/service tokens). */
  customerId?: string;
  email?: string;
  emailVerified?: boolean;
  displayName?: string;
  phone?: string;
  locale?: string;
  metadata?: Record<string, unknown>;
  /** ISO-8601 instant after which the verifier stops accepting this credential. */
  expiresAt?: string;
}

export interface IdentityProviderVerifier {
  readonly provider: string;
  verify(request: Request): Promise<VerifiedIdentity | null> | VerifiedIdentity | null;
}
