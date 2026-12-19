/**
 * The signed-assertion CallerAuthenticator skeleton (AaaS A3.1 of #674, docs/adr-expansions.md §8.27;
 * threats S-7, S-8 and S-14 in docs/design/aaas-security-design.md).
 *
 * ADR-27 (accepted 2026-11-19) fixes the production authenticator's form: a short-lived signed assertion
 * bound to the request digest, issued per organization at the BFF. Which wire format the hotel-be BFF can
 * issue is an open fact (security design §6), so this module implements only the verification skeleton —
 * organization key lookup, signature verification through an injected format, expiry and request-digest
 * binding — and never chooses a wire format. The format is a two-method interface (`parse` + `verify`);
 * a reference implementation lives with the test suite, clearly marked unresolved and test-only.
 *
 * Verification keys come from an injected per-organization lookup (`verificationKeyFor`). They are NOT
 * the organization keys of `OrganizationKeyring`, which derive ledger tenant ids and prompt cache
 * partitions; key storage and rotation for assertions are deployment concerns and are not designed here.
 *
 * Every failure — no credential, malformed token, missing field, unknown organization, bad signature,
 * expired or not-yet-valid assertion, digest mismatch, unreadable body — is `null` ("no valid
 * credential"), never a throw. The server maps `null` to 401 and treats a throw as the authenticator
 * being down (503).
 */

import { createHash, timingSafeEqual } from 'node:crypto'
import type { IncomingHttpHeaders } from 'node:http'
import { assertOrganizationId } from '../tenant-state/ids.ts'
import type { AuthenticatedCaller, CallerAuthenticator, CallerRequest } from './seam.ts'

/** Domain separator of the canonical request digest; the BFF signs exactly this value. */
const REQUEST_DIGEST_CONTEXT = 'gotry/assertion-request-digest/v1'
const MAX_ASSERTION_CHARS = 16_384
const MIN_VERIFICATION_KEY_BYTES = 32
const DEFAULT_HEADER_NAME = 'authorization'
const DEFAULT_SCHEME = 'Bearer'

/**
 * Upper bound of the configurable clock-skew tolerance. Any positive tolerance widens the window in
 * which a captured assertion stays acceptable (S-14), so a deployment may opt in explicitly but never
 * without a bound.
 */
export const MAX_CLOCK_SKEW_MS = 5 * 60_000

/** Longest lifetime a correctly signed assertion may claim by default: "short-lived" is enforced, not assumed. */
export const DEFAULT_MAX_ASSERTION_LIFETIME_MS = 5 * 60_000

/**
 * Constant-time comparison of two byte strings. The length check only reveals a length (fixed-size
 * digests and MACs); equal-length inputs are compared with `timingSafeEqual`. Formats should use this
 * for their signature comparison.
 */
export function constantTimeEqual(left: Uint8Array, right: Uint8Array): boolean {
  if (!(left instanceof Uint8Array) || !(right instanceof Uint8Array)) return false
  if (left.byteLength !== right.byteLength) return false
  return timingSafeEqual(left, right)
}

/**
 * The request digest an assertion binds to: SHA-256 over the domain separator and the unambiguous JSON
 * array `[method, path, sha256hex(body)]`.
 *
 * Coverage: the HTTP method, the request path as the seam receives it (the booking surface strips the
 * query string before the seam and ignores it), and the SHA-256 of the exact raw body bytes. Headers
 * are deliberately excluded: intermediaries rewrite `host`, `content-length` and `connection`, and the
 * assertion itself travels in a header. Authority-bearing fields beyond the body are validated by the
 * surface after authentication (e.g. the schema-version header), so they cannot escalate a replayed
 * assertion.
 */
export function computeRequestDigestFor(method: string, path: string, body: Uint8Array): string {
  const bodyDigest = createHash('sha256').update(body).digest('hex')
  const canonical = `${REQUEST_DIGEST_CONTEXT}\n${JSON.stringify([method, path, bodyDigest])}`
  return createHash('sha256').update(canonical, 'utf8').digest('hex')
}

/**
 * The digest of a request as the authenticator sees it, or `null` when it cannot be computed: the
 * request has no `readBody`, the body cannot be read, or the method/path are missing. Fail closed —
 * an authenticator that binds the body must not accept a request whose body it never saw.
 */
export async function computeRequestDigest(request: CallerRequest): Promise<string | null> {
  if (typeof request?.method !== 'string' || request.method.length === 0) return null
  if (typeof request.path !== 'string' || request.path.length === 0) return null
  if (typeof request.readBody !== 'function') return null
  let body: Uint8Array
  try {
    body = await request.readBody()
  } catch {
    return null
  }
  if (!(body instanceof Uint8Array)) return null
  return computeRequestDigestFor(request.method, request.path, body)
}

/** The claims an assertion vouches for, once parsed and before any verification. */
export interface AssertionClaims {
  /** The organization the assertion claims to be issued for; the verification key is looked up by it. */
  readonly organization: string
  /** The organization's subject namespace (its identity provider). */
  readonly issuer: string
  /** The end user within that namespace. */
  readonly subject: string
  /** An authorization attribute inside the tenant, as ADR-23 binds it. */
  readonly scope: string
  /** Validity window, epoch milliseconds. */
  readonly issuedAtMs: number
  readonly expiresAtMs: number
  /** `computeRequestDigestFor` of the exact request the assertion was issued for. */
  readonly requestDigest: string
}

/**
 * The wire format of a signed assertion. The production format is an open question (which assertion
 * format the hotel-be BFF can issue — docs/design/aaas-security-design.md §6); the verifier only sees
 * this interface, so choosing a format later touches nothing here.
 */
export interface AssertionFormat {
  /** Parses an opaque token into unverified claims, or `null` when the token is not of this format. */
  parse(token: string): AssertionClaims | null
  /**
   * Verifies the signature over the token with the organization's verification key. Compare in
   * constant time (see `constantTimeEqual`); a format that throws is treated as a failed verification.
   */
  verify(token: string, verificationKey: Uint8Array): boolean
}

/** The per-organization verification-key lookup. Distinct from `OrganizationKeyring` by design. */
export interface AssertionVerificationKeyring {
  /** The verification key of one organization, or `null` for an organization this service does not serve. */
  verificationKeyFor(organization: string): Uint8Array | null
}

/** A verification keyring over a fixed set of keys. Storage and rotation are deployment concerns. */
export class StaticAssertionVerificationKeyring implements AssertionVerificationKeyring {
  private readonly keys = new Map<string, Uint8Array>()

  constructor(keys: Readonly<Record<string, Uint8Array>>) {
    for (const [organization, key] of Object.entries(keys)) {
      assertOrganizationId(organization)
      if (!(key instanceof Uint8Array) || key.byteLength < MIN_VERIFICATION_KEY_BYTES) {
        throw new RangeError(`the assertion verification key of organization ${organization} must be at least ${MIN_VERIFICATION_KEY_BYTES} bytes`)
      }
      this.keys.set(organization, Uint8Array.from(key))
    }
  }

  verificationKeyFor(organization: string): Uint8Array | null {
    return this.keys.get(organization) ?? null
  }
}

export interface SignedAssertionAuthenticatorOptions {
  readonly format: AssertionFormat
  readonly keys: AssertionVerificationKeyring
  /** Epoch milliseconds. Defaults to `Date.now`; tests inject a manual clock. */
  readonly now?: () => number
  /**
   * Clock-skew tolerance, applied to both ends of the validity window:
   * accepted while `issuedAtMs - clockSkewMs <= now < expiresAtMs + clockSkewMs`.
   *
   * The default is zero. The BFF and the replica sit on the same intranet behind the same clock
   * discipline, and any positive tolerance directly extends the replay window of a captured assertion
   * (S-14). A deployment whose clocks are known to drift may opt in explicitly, bounded by
   * `MAX_CLOCK_SKEW_MS`; the verifier's own injected clock is the only clock it trusts.
   */
  readonly clockSkewMs?: number
  /** Longest lifetime a correctly signed assertion may claim. Default `DEFAULT_MAX_ASSERTION_LIFETIME_MS`. */
  readonly maxLifetimeMs?: number
  /** Header carrying the assertion. Default `authorization`. */
  readonly headerName?: string
  /** Auth scheme in front of the token. Default `Bearer`. */
  readonly scheme?: string
}

function isWellFormedClaims(claims: AssertionClaims | null): claims is AssertionClaims {
  if (typeof claims !== 'object' || claims === null) return false
  const value = claims as unknown as Record<string, unknown>
  return typeof value.organization === 'string' && value.organization.length > 0
    && typeof value.issuer === 'string' && value.issuer.length > 0
    && typeof value.subject === 'string' && value.subject.length > 0
    && typeof value.scope === 'string' && value.scope.length > 0
    && typeof value.requestDigest === 'string' && value.requestDigest.length > 0
    && typeof value.issuedAtMs === 'number' && Number.isSafeInteger(value.issuedAtMs)
    && typeof value.expiresAtMs === 'number' && Number.isSafeInteger(value.expiresAtMs)
}

/**
 * Verifies per-organization signed assertions bound to the request digest. In-process; no network, no
 * clock of its own (the injected `now`), no key storage (the injected keyring).
 */
export class SignedAssertionAuthenticator implements CallerAuthenticator {
  private readonly format: AssertionFormat
  private readonly keys: AssertionVerificationKeyring
  private readonly now: () => number
  private readonly clockSkewMs: number
  private readonly maxLifetimeMs: number
  private readonly headerName: string
  private readonly scheme: string

  constructor(options: SignedAssertionAuthenticatorOptions) {
    if (typeof options?.format?.parse !== 'function' || typeof options.format.verify !== 'function') {
      throw new TypeError('assertion_authenticator_format_required')
    }
    if (typeof options.keys?.verificationKeyFor !== 'function') {
      throw new TypeError('assertion_authenticator_verification_keys_required')
    }
    const now = options.now ?? (() => Date.now())
    if (typeof now !== 'function') throw new TypeError('assertion_authenticator_now_invalid')
    const clockSkewMs = options.clockSkewMs ?? 0
    if (!Number.isSafeInteger(clockSkewMs) || clockSkewMs < 0 || clockSkewMs > MAX_CLOCK_SKEW_MS) {
      throw new RangeError(`assertion_authenticator_clock_skew_invalid: must be an integer between 0 and ${MAX_CLOCK_SKEW_MS}`)
    }
    const maxLifetimeMs = options.maxLifetimeMs ?? DEFAULT_MAX_ASSERTION_LIFETIME_MS
    if (!Number.isSafeInteger(maxLifetimeMs) || maxLifetimeMs <= 0) {
      throw new RangeError('assertion_authenticator_max_lifetime_invalid: must be a positive integer')
    }
    const headerName = (options.headerName ?? DEFAULT_HEADER_NAME).toLowerCase()
    if (headerName.length === 0) throw new TypeError('assertion_authenticator_header_invalid')
    const scheme = options.scheme ?? DEFAULT_SCHEME
    if (typeof scheme !== 'string' || scheme.length === 0) throw new TypeError('assertion_authenticator_scheme_invalid')
    this.format = options.format
    this.keys = options.keys
    this.now = now
    this.clockSkewMs = clockSkewMs
    this.maxLifetimeMs = maxLifetimeMs
    this.headerName = headerName
    this.scheme = scheme
  }

  async authenticate(request: CallerRequest): Promise<AuthenticatedCaller | null> {
    try {
      const token = this.extractToken(request?.headers)
      if (token === null) return null
      // Parse unverified claims only to learn which organization's key to verify with; nothing is
      // trusted until `verify` succeeds below.
      const claims = this.format.parse(token)
      if (!isWellFormedClaims(claims)) return null
      let organization: string
      try {
        organization = assertOrganizationId(claims.organization)
      } catch {
        return null
      }
      const key = this.keys.verificationKeyFor(organization)
      if (!(key instanceof Uint8Array) || key.byteLength === 0) return null
      if (this.format.verify(token, key) !== true) return null
      const now = this.now()
      if (typeof now !== 'number' || !Number.isFinite(now)) return null
      if (claims.expiresAtMs <= claims.issuedAtMs) return null
      if (claims.expiresAtMs - claims.issuedAtMs > this.maxLifetimeMs) return null
      if (now < claims.issuedAtMs - this.clockSkewMs) return null
      if (now >= claims.expiresAtMs + this.clockSkewMs) return null
      const expectedDigest = await computeRequestDigest(request)
      if (expectedDigest === null) return null
      if (!constantTimeEqual(Buffer.from(claims.requestDigest, 'utf8'), Buffer.from(expectedDigest, 'utf8'))) return null
      return Object.freeze({ organization, issuer: claims.issuer, subject: claims.subject, scope: claims.scope })
    } catch {
      return null
    }
  }

  private extractToken(headers: IncomingHttpHeaders | undefined): string | null {
    const raw = headers?.[this.headerName]
    if (typeof raw !== 'string') return null
    const value = raw.trim()
    const prefix = `${this.scheme} `
    if (value.length <= prefix.length || value.slice(0, prefix.length).toLowerCase() !== prefix.toLowerCase()) return null
    const token = value.slice(prefix.length).trim()
    if (token.length === 0 || token.length > MAX_ASSERTION_CHARS) return null
    return token
  }
}
