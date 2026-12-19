/**
 * The signed-assertion CallerAuthenticator skeleton suite (AaaS A3.1 of #674, docs/adr-expansions.md §8.27;
 * threats S-7, S-8 and S-14 in docs/design/aaas-security-design.md).
 *
 * Everything is offline and deterministic: the clock is a number the suite moves by hand, the keys are
 * fixed byte arrays, and the HTTP cases run on 127.0.0.1 over an isolated mkdtemp state root. No shared
 * state root is opened.
 *
 *   V  verification keys: one per organization, distinct from the OrganizationKeyring, unknown organization refused
 *   T  time: expiry, not-yet-valid, bounded clock skew (zero by default), maximum lifetime
 *   D  request digest: method, path and body bytes are all bound; a missing or unreadable body fails closed
 *   M  malformed input: every character of the token, missing fields, header forms, throwing formats
 *   C  constant-time comparison
 *   F  format parameterization: a second, differently shaped format drives the same skeleton
 *   H  over real HTTP through the booking surface: a digest-bound assertion is served; an assertion for
 *      organization B signed with A's key (S-8), a changed body and an expired assertion (S-14) are refused
 *
 * The reference format below is UNRESOLVED and TEST-ONLY: which assertion format the hotel-be BFF can
 * issue is an open fact (docs/design/aaas-security-design.md §6), so no production wire format is chosen.
 *
 * Run: cd ts && npx tsx scripts/tenant-assertion-authenticator-tests.ts
 */

import assert from 'node:assert/strict'
import { createHmac } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { BookingTenancy } from '../src/booking-surface/tenancy.ts'
import {
  DEFAULT_MAX_ASSERTION_LIFETIME_MS,
  MAX_CLOCK_SKEW_MS,
  SignedAssertionAuthenticator,
  StaticAssertionVerificationKeyring,
  StaticOrganizationKeyring,
  computeRequestDigest,
  computeRequestDigestFor,
  constantTimeEqual,
  deriveSeamTenant,
  type AssertionClaims,
  type AssertionFormat,
  type AssertionVerificationKeyring,
  type CallerRequest,
} from '../src/tenant-seam/index.ts'
import { CALLERS, makeFleet, makeService, rowsOf, sseEvents, tenantOf, userTurn } from './tenant-seam-test-kit.ts'

let passed = 0
async function check(label: string, assertion: () => void | Promise<void>): Promise<void> {
  await assertion()
  passed += 1
  console.log(`  ok - ${label}`)
}

// ---- the unresolved, test-only reference format -------------------------------------------------

const REFERENCE_PREFIX = 'ref1'

/**
 * REFERENCE FORMAT — UNRESOLVED, TEST-ONLY. NOT A PRODUCTION WIRE FORMAT.
 *
 * `ref1.<base64url(JSON claims)>.<base64url(HMAC-SHA256(key, "ref1." + payload))>`.
 * It exists only so the verification skeleton can be exercised offline; the production format is
 * whatever the hotel-be BFF is able to issue (open fact, security design §6).
 */
function makeReferenceFormat(): AssertionFormat & { issue(claims: AssertionClaims, key: Uint8Array): string } {
  return {
    issue(claims, key) {
      const payload = Buffer.from(JSON.stringify(claims), 'utf8').toString('base64url')
      const mac = createHmac('sha256', key).update(`${REFERENCE_PREFIX}.${payload}`).digest('base64url')
      return `${REFERENCE_PREFIX}.${payload}.${mac}`
    },
    parse(token) {
      if (typeof token !== 'string') return null
      const parts = token.split('.')
      if (parts.length !== 3 || parts[0] !== REFERENCE_PREFIX) return null
      let value: unknown
      try {
        value = JSON.parse(Buffer.from(parts[1]!, 'base64url').toString('utf8')) as unknown
      } catch {
        return null
      }
      if (typeof value !== 'object' || value === null || Array.isArray(value)) return null
      const record = value as Record<string, unknown>
      return {
        organization: record.organization as string,
        issuer: record.issuer as string,
        subject: record.subject as string,
        scope: record.scope as string,
        issuedAtMs: record.issuedAtMs as number,
        expiresAtMs: record.expiresAtMs as number,
        requestDigest: record.requestDigest as string,
      }
    },
    verify(token, verificationKey) {
      const parts = token.split('.')
      if (parts.length !== 3 || parts[0] !== REFERENCE_PREFIX) return false
      const expected = createHmac('sha256', verificationKey).update(`${REFERENCE_PREFIX}.${parts[1]}`).digest()
      const provided = Buffer.from(parts[2]!, 'base64url')
      return constantTimeEqual(provided, expected)
    },
  }
}

// ---- fixtures ----------------------------------------------------------------------------------

const NOW = 1_700_000_000_000
const LIFETIME = 60_000
const POST = '/a2a/booking-copilot/turn'
const BODY = Buffer.from('{"hello":"world"}', 'utf8')

const ACME_KEY = Buffer.alloc(32, 0x41)
const GLOBEX_KEY = Buffer.alloc(32, 0x42)
/** The OrganizationKeyring key: tenant-derivation material, never an assertion verification key. */
const SEAM_KEY = Buffer.alloc(32, 0x31)

const KEYS = new StaticAssertionVerificationKeyring({ acme: ACME_KEY, globex: GLOBEX_KEY })
const SEAM_KEYRING = new StaticOrganizationKeyring({ acme: SEAM_KEY })
const referenceFormat = makeReferenceFormat()

let clockNow = NOW
const auth = new SignedAssertionAuthenticator({ format: referenceFormat, keys: KEYS, now: () => clockNow })

function baseClaims(overrides: Partial<AssertionClaims> = {}): AssertionClaims {
  return {
    organization: 'acme',
    issuer: 'https://idp.acme.example',
    subject: 'alice',
    scope: 'booking:read',
    issuedAtMs: NOW - 1_000,
    expiresAtMs: NOW + LIFETIME,
    requestDigest: computeRequestDigestFor('POST', POST, BODY),
    ...overrides,
  }
}

function tokenFor(overrides: Partial<AssertionClaims> = {}, key: Uint8Array = ACME_KEY): string {
  return referenceFormat.issue(baseClaims(overrides), key)
}

interface RequestOptions {
  readonly method?: string
  readonly path?: string
  readonly body?: Uint8Array
  readonly readBody?: () => Promise<Uint8Array>
}

function requestFor(token: string, options: RequestOptions = {}): CallerRequest {
  return {
    method: options.method ?? 'POST',
    path: options.path ?? POST,
    headers: { authorization: `Bearer ${token}` },
    readBody: options.readBody ?? (async () => options.body ?? BODY),
  }
}

/** A format that accepts whatever claims it is constructed with, to test the guards around a format. */
function staticClaimsFormat(claims: unknown, verifyResult: unknown = true): AssertionFormat {
  return {
    parse: () => claims as AssertionClaims,
    verify: () => verifyResult as boolean,
  }
}

/** A keyring that returns one fixed key for every organization, to test organization-id validation. */
const permissiveKeyring: AssertionVerificationKeyring = { verificationKeyFor: () => ACME_KEY }

/** A format with a different wire shape (a single prefixed token, hex MAC over a base64url body). */
function makeAlternateFormat(): AssertionFormat & { issue(claims: AssertionClaims, key: Uint8Array): string } {
  return {
    issue(claims, key) {
      const body = Buffer.from(JSON.stringify(claims), 'utf8').toString('base64url')
      const mac = createHmac('sha256', key).update(`alt2:${body}`).digest('hex')
      return `alt2:${body}.${mac}`
    },
    parse(token) {
      if (!token.startsWith('alt2:')) return null
      const rest = token.slice(5)
      const dot = rest.lastIndexOf('.')
      if (dot <= 0) return null
      try {
        const value = JSON.parse(Buffer.from(rest.slice(0, dot), 'base64url').toString('utf8')) as Record<string, unknown>
        if (typeof value !== 'object' || value === null) return null
        return {
          organization: value.organization as string,
          issuer: value.issuer as string,
          subject: value.subject as string,
          scope: value.scope as string,
          issuedAtMs: value.issuedAtMs as number,
          expiresAtMs: value.expiresAtMs as number,
          requestDigest: value.requestDigest as string,
        }
      } catch {
        return null
      }
    },
    verify(token, verificationKey) {
      if (!token.startsWith('alt2:')) return false
      const rest = token.slice(5)
      const dot = rest.lastIndexOf('.')
      if (dot <= 0) return false
      const expected = createHmac('sha256', verificationKey).update(`alt2:${rest.slice(0, dot)}`).digest()
      const provided = Buffer.from(rest.slice(dot + 1), 'hex')
      if (provided.byteLength !== expected.byteLength) return false
      return constantTimeEqual(provided, expected)
    },
  }
}

// ---- helpers ------------------------------------------------------------------------------------

const BASE64URL = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_'

/** A different character at `index` whose decoded value is guaranteed to differ (padding bits are skipped). */
function tamperedAt(token: string, index: number): string {
  const original = token[index]!
  if (original === '.') return `${token.slice(0, index)}A${token.slice(index + 1)}`
  const value = BASE64URL.indexOf(original)
  const replacement = BASE64URL[(value + 4) % 64]!
  return `${token.slice(0, index)}${replacement}${token.slice(index + 1)}`
}

async function rejectsAll(tokens: readonly string[], label: string): Promise<void> {
  for (const token of tokens) {
    assert.equal(await auth.authenticate(requestFor(token)), null, `${label}: ${token.slice(0, 60)}`)
  }
}

const root = mkdtempSync(join(tmpdir(), 'gotry-tenant-assertion-'))
const cleanups: Array<() => void | Promise<void>> = []

try {
  // ---- V: verification keys ----------------------------------------------------------------
  console.log('-- V verification keys')

  await check('V1 a correctly signed assertion for acme authenticates as the caller it names', async () => {
    clockNow = NOW
    const caller = await auth.authenticate(requestFor(tokenFor()))
    assert.deepEqual(caller, { organization: 'acme', issuer: 'https://idp.acme.example', subject: 'alice', scope: 'booking:read' })
    assert.equal(Object.isFrozen(caller), true, 'the caller is a frozen value')
  })

  await check('V2 (S-8) an assertion for organization B signed with organization A\'s key is rejected, and its positive control is accepted', async () => {
    clockNow = NOW
    // A's key, claiming to be B: the key looked up is B's, and B's key does not verify A's signature.
    assert.equal(await auth.authenticate(requestFor(tokenFor({ organization: 'globex' }, ACME_KEY))), null)
    // B's key, claiming to be A: the same confusion in the other direction.
    assert.equal(await auth.authenticate(requestFor(tokenFor({ organization: 'acme' }, GLOBEX_KEY))), null)
    // Positive control: the same claims signed with B's own key are accepted as B.
    const globex = await auth.authenticate(requestFor(tokenFor({ organization: 'globex', issuer: 'https://idp.globex.example', subject: 'alice' }, GLOBEX_KEY)))
    assert.deepEqual(globex, { organization: 'globex', issuer: 'https://idp.globex.example', subject: 'alice', scope: 'booking:read' })
  })

  await check('V3 an organization the verification keyring does not serve is refused, even with a well-formed, signed token', async () => {
    clockNow = NOW
    assert.equal(KEYS.verificationKeyFor('initech'), null)
    assert.equal(await auth.authenticate(requestFor(tokenFor({ organization: 'initech' }, ACME_KEY))), null)
    // The seam's OrganizationKeyring holds acme only; the assertion keyring serves acme and globex. Neither covers initech.
    assert.equal(SEAM_KEYRING.keyFor('initech'), null)
  })

  await check('V4 the assertion verification keyring is separate from the OrganizationKeyring (not the tenant-derivation key)', async () => {
    clockNow = NOW
    // Two distinct interfaces: an OrganizationKeyring (keyFor) is not an AssertionVerificationKeyring (verificationKeyFor).
    assert.throws(() => new SignedAssertionAuthenticator({ format: referenceFormat, keys: SEAM_KEYRING as unknown as AssertionVerificationKeyring }), /assertion_authenticator_verification_keys_required/)
    // The two lookups hold different materials for the same organization.
    assert.notEqual(Buffer.compare(Buffer.from(KEYS.verificationKeyFor('acme')!), Buffer.from(SEAM_KEYRING.keyFor('acme')!)), 0)
    // A token signed with the organization's derivation key does not verify against the assertion keyring.
    assert.equal(await auth.authenticate(requestFor(tokenFor({}, SEAM_KEY))), null)
    // And the seam still derives the ledger tenant from the OrganizationKeyring, from the authenticated caller only.
    const caller = (await auth.authenticate(requestFor(tokenFor())))!
    const tenant = deriveSeamTenant(caller, SEAM_KEYRING)
    assert.equal(tenant.organization, 'acme')
    assert.match(tenant.ledgerTenant, /^t-[0-9a-f]{32}$/)
  })

  await check('V5 StaticAssertionVerificationKeyring validates organizations and key sizes and copies the key bytes', () => {
    assert.throws(() => new StaticAssertionVerificationKeyring({ acme: Buffer.alloc(31) }), RangeError)
    assert.throws(() => new StaticAssertionVerificationKeyring({ 'Bad_Org': ACME_KEY }), /organization id/)
    const material = Buffer.alloc(32, 0x7a)
    const original = Buffer.from(material)
    const keyring = new StaticAssertionVerificationKeyring({ acme: material })
    material[0] = 0x00
    assert.deepEqual(Buffer.from(keyring.verificationKeyFor('acme')!), original, 'the constructor copied the key bytes')
    assert.equal(keyring.verificationKeyFor('globex'), null)
  })

  // ---- T: time -----------------------------------------------------------------------------
  console.log('-- T time')

  await check('T1 (S-14) an expired assertion is rejected, and the boundary is exact: valid one millisecond before expiry', async () => {
    const token = tokenFor()
    clockNow = NOW + LIFETIME - 1
    assert.deepEqual(await auth.authenticate(requestFor(token)), { organization: 'acme', issuer: 'https://idp.acme.example', subject: 'alice', scope: 'booking:read' })
    clockNow = NOW + LIFETIME
    assert.equal(await auth.authenticate(requestFor(token)), null, 'expiry is exclusive: now == expiresAtMs is rejected')
    clockNow = NOW + LIFETIME + 1
    assert.equal(await auth.authenticate(requestFor(token)), null)
    clockNow = NOW
  })

  await check('T2 an assertion used before its issue time is rejected; at its issue time it is accepted', async () => {
    const token = tokenFor()
    clockNow = NOW - 1_000 - 1 // issuedAtMs is NOW - 1000
    assert.equal(await auth.authenticate(requestFor(token)), null)
    clockNow = NOW - 1_000
    assert.ok(await auth.authenticate(requestFor(token)))
    clockNow = NOW
  })

  await check('T3 clock skew is zero by default and a deployment opts in explicitly, bounded by MAX_CLOCK_SKEW_MS', async () => {
    assert.equal(MAX_CLOCK_SKEW_MS, 5 * 60_000)
    // Default: zero tolerance at both ends.
    clockNow = NOW + LIFETIME
    assert.equal(await auth.authenticate(requestFor(tokenFor())), null)
    clockNow = NOW - 1_001
    assert.equal(await auth.authenticate(requestFor(tokenFor())), null)
    // Explicit skew: applied to both ends of the validity window.
    const skewed = new SignedAssertionAuthenticator({ format: referenceFormat, keys: KEYS, now: () => clockNow, clockSkewMs: 5_000 })
    clockNow = NOW + LIFETIME + 4_999
    assert.ok(await skewed.authenticate(requestFor(tokenFor())))
    clockNow = NOW + LIFETIME + 5_000
    assert.equal(await skewed.authenticate(requestFor(tokenFor())), null)
    clockNow = NOW - 1_000 - 4_999
    assert.ok(await skewed.authenticate(requestFor(tokenFor())))
    // The documented window is `issuedAtMs - clockSkewMs <= now < expiresAtMs + clockSkewMs`: lower bound closed, upper bound open.
    clockNow = NOW - 1_000 - 5_000
    assert.ok(await skewed.authenticate(requestFor(tokenFor())))
    clockNow = NOW - 1_000 - 5_001
    assert.equal(await skewed.authenticate(requestFor(tokenFor())), null)
    clockNow = NOW
    assert.throws(() => new SignedAssertionAuthenticator({ format: referenceFormat, keys: KEYS, clockSkewMs: -1 }), RangeError)
    assert.throws(() => new SignedAssertionAuthenticator({ format: referenceFormat, keys: KEYS, clockSkewMs: 1.5 }), RangeError)
    assert.throws(() => new SignedAssertionAuthenticator({ format: referenceFormat, keys: KEYS, clockSkewMs: MAX_CLOCK_SKEW_MS + 1 }), RangeError)
  })

  await check('T4 the validity window is bounded: a correctly signed assertion claiming a longer lifetime than allowed is rejected', async () => {
    assert.equal(DEFAULT_MAX_ASSERTION_LIFETIME_MS, 5 * 60_000)
    // Default cap: 5 minutes. One millisecond over is rejected even though the assertion is signed and current.
    clockNow = NOW
    const over = tokenFor({ issuedAtMs: NOW - 1_000, expiresAtMs: NOW - 1_000 + DEFAULT_MAX_ASSERTION_LIFETIME_MS + 1 })
    assert.equal(await auth.authenticate(requestFor(over)), null)
    const atCap = tokenFor({ issuedAtMs: NOW - 1_000, expiresAtMs: NOW - 1_000 + DEFAULT_MAX_ASSERTION_LIFETIME_MS })
    assert.ok(await auth.authenticate(requestFor(atCap)))
    // Custom cap.
    const short = new SignedAssertionAuthenticator({ format: referenceFormat, keys: KEYS, now: () => clockNow, maxLifetimeMs: 10_000 })
    assert.equal(await short.authenticate(requestFor(tokenFor({ issuedAtMs: NOW - 1_000, expiresAtMs: NOW - 1_000 + 10_001 }))), null)
    assert.ok(await short.authenticate(requestFor(tokenFor({ issuedAtMs: NOW - 1_000, expiresAtMs: NOW - 1_000 + 10_000 }))))
    assert.throws(() => new SignedAssertionAuthenticator({ format: referenceFormat, keys: KEYS, maxLifetimeMs: 0 }), RangeError)
    assert.throws(() => new SignedAssertionAuthenticator({ format: referenceFormat, keys: KEYS, maxLifetimeMs: 1.5 }), RangeError)
  })

  await check('T5 a reversed validity window is rejected even when clock skew would otherwise cover both ends', async () => {
    const skewed = new SignedAssertionAuthenticator({ format: referenceFormat, keys: KEYS, now: () => clockNow, clockSkewMs: 5_000 })
    clockNow = NOW
    const reversed = tokenFor({ issuedAtMs: NOW + 100, expiresAtMs: NOW + 50 })
    assert.equal(await skewed.authenticate(requestFor(reversed)), null)
    // Without skew, an empty window is equally closed (at now == expiresAt the expiry check refuses it).
    assert.equal(await auth.authenticate(requestFor(tokenFor({ issuedAtMs: NOW, expiresAtMs: NOW }))), null)
  })

  await check('T6 the injected clock is the only clock trusted; a non-finite reading fails closed', async () => {
    clockNow = NOW
    assert.ok(await auth.authenticate(requestFor(tokenFor())))
    clockNow = Number.NaN
    assert.equal(await auth.authenticate(requestFor(tokenFor())), null)
    clockNow = Number.POSITIVE_INFINITY
    assert.equal(await auth.authenticate(requestFor(tokenFor())), null)
    clockNow = NOW
    const fromString = new SignedAssertionAuthenticator({ format: referenceFormat, keys: KEYS, now: () => '1700000000000' as unknown as number })
    assert.equal(await fromString.authenticate(requestFor(tokenFor())), null)
    assert.throws(() => new SignedAssertionAuthenticator({ format: referenceFormat, keys: KEYS, now: 'nope' as unknown as () => number }), TypeError)
  })

  // ---- D: request-digest binding -----------------------------------------------------------
  console.log('-- D request-digest binding')

  await check('D1 the digest is deterministic, 64 hex characters, and separates method, path and body', () => {
    const digest = computeRequestDigestFor('POST', POST, BODY)
    assert.match(digest, /^[0-9a-f]{64}$/)
    assert.equal(digest, computeRequestDigestFor('POST', POST, Buffer.from(BODY)))
    const variants = new Set([
      digest,
      computeRequestDigestFor('PUT', POST, BODY),
      computeRequestDigestFor('POST', `${POST}/x`, BODY),
      computeRequestDigestFor('POST', POST, Buffer.concat([BODY, Buffer.from([0])])),
      computeRequestDigestFor('POST', POST, new Uint8Array()),
    ])
    assert.equal(variants.size, 5, 'every component changes the digest')
    // The canonical form is a JSON array, so boundary shifts between fields cannot collide.
    assert.notEqual(computeRequestDigestFor('GET', '/ab', BODY), computeRequestDigestFor('GETA', '/b', BODY))
  })

  await check('D2 (S-14) the same assertion on a request with a changed method, path or body is rejected', async () => {
    clockNow = NOW
    const token = tokenFor()
    assert.ok(await auth.authenticate(requestFor(token)), 'positive control')
    assert.equal(await auth.authenticate(requestFor(token, { method: 'PUT' })), null, 'changed method')
    assert.equal(await auth.authenticate(requestFor(token, { path: '/a2a/booking-copilot/other' })), null, 'changed path')
    assert.equal(await auth.authenticate(requestFor(token, { body: Buffer.from('{"hello":"worlD"}', 'utf8') })), null, 'changed body')
    assert.equal(await auth.authenticate(requestFor(token, { body: Buffer.concat([BODY, Buffer.from(' ', 'utf8')]) })), null, 'body with one extra byte')
    assert.equal(await auth.authenticate(requestFor(token, { body: new Uint8Array() })), null, 'empty body')
  })

  await check('D3 computeRequestDigest reads the body through the request and refuses a missing, failed or mistyped read', async () => {
    const digest = computeRequestDigestFor('POST', POST, BODY)
    assert.equal(await computeRequestDigest({ method: 'POST', path: POST, headers: {}, readBody: async () => BODY }), digest)
    // No readBody: fail closed.
    assert.equal(await computeRequestDigest({ method: 'POST', path: POST, headers: {} }), null)
    // readBody throws: fail closed.
    assert.equal(await computeRequestDigest({ method: 'POST', path: POST, headers: {}, readBody: async () => { throw new Error('aborted') } }), null)
    // readBody returns something that is not bytes: fail closed.
    assert.equal(await computeRequestDigest({ method: 'POST', path: POST, headers: {}, readBody: async () => 'not-bytes' as unknown as Uint8Array }), null)
    // Missing or empty method/path: fail closed.
    assert.equal(await computeRequestDigest({ method: '', path: POST, headers: {}, readBody: async () => BODY }), null)
    assert.equal(await computeRequestDigest({ method: 'POST', path: '', headers: {}, readBody: async () => BODY }), null)
  })

  await check('D4 a request the authenticator cannot read the body of is refused, even when the assertion binds the empty-body digest', async () => {
    clockNow = NOW
    const emptyDigest = computeRequestDigestFor('POST', POST, new Uint8Array())
    const emptyToken = tokenFor({ requestDigest: emptyDigest })
    // Positive control: with the empty body actually present the assertion is accepted.
    assert.ok(await auth.authenticate(requestFor(emptyToken, { body: new Uint8Array() })))
    // No readBody at all.
    assert.equal(await auth.authenticate({ method: 'POST', path: POST, headers: { authorization: `Bearer ${emptyToken}` } }), null)
    // readBody rejects.
    assert.equal(await auth.authenticate(requestFor(emptyToken, { readBody: async () => { throw new Error('stream reset') } })), null)
    // readBody yields a non-bytes value.
    assert.equal(await auth.authenticate(requestFor(emptyToken, { readBody: async () => 'x' as unknown as Uint8Array })), null)
    // Missing method/path on the request.
    assert.equal(await auth.authenticate({ method: '', path: POST, headers: { authorization: `Bearer ${emptyToken}` }, readBody: async () => new Uint8Array() }), null)
  })

  // ---- M: malformed input and fail-closed behaviour ----------------------------------------
  console.log('-- M malformed input')

  await check('M1 changing any single character of the token is rejected', async () => {
    clockNow = NOW
    const token = tokenFor()
    assert.ok(await auth.authenticate(requestFor(token)), 'positive control')
    for (let index = 0; index < token.length; index += 1) {
      const tampered = tamperedAt(token, index)
      assert.notEqual(tampered, token)
      assert.equal(await auth.authenticate(requestFor(tampered)), null, `character ${index} of ${token.length}`)
    }
    // Structural tampering: prepend, append, truncate, duplicate.
    await rejectsAll([`x${token}`, `${token}x`, token.slice(0, -1), token.slice(1), `${token}${token}`, ''], 'structural')
  })

  await check('M2 malformed tokens and any missing or mistyped claim field are rejected', async () => {
    clockNow = NOW
    await rejectsAll(['not-a-token', 'ref1', 'ref1.', 'ref1..', 'ref1.x.y', 'ref2.abc.def'], 'malformed')
    // A payload that is not a JSON object.
    for (const payload of ['[]', '"string"', '42', 'null', '{"unterminated"']) {
      const token = `ref1.${Buffer.from(payload, 'utf8').toString('base64url')}.AAAA`
      assert.equal(await auth.authenticate(requestFor(token)), null, payload)
    }
    // Each claim field missing in turn (JSON.stringify drops undefined).
    const fields: Array<keyof AssertionClaims> = ['organization', 'issuer', 'subject', 'scope', 'requestDigest', 'issuedAtMs', 'expiresAtMs']
    for (const field of fields) {
      const missing = { ...baseClaims(), [field]: undefined }
      const token = referenceFormat.issue(missing as unknown as AssertionClaims, ACME_KEY)
      assert.equal(await auth.authenticate(requestFor(token)), null, `missing ${field}`)
    }
    // Mistyped fields pass none of the well-formedness checks.
    const mistyped: Array<[string, Partial<AssertionClaims>]> = [
      ['subject number', { subject: 42 as unknown as string }],
      ['scope empty', { scope: '' }],
      ['issuedAtMs string', { issuedAtMs: String(NOW) as unknown as number }],
      ['expiresAtMs non-integer', { expiresAtMs: NOW + 1500.5 }],
      ['requestDigest empty', { requestDigest: '' }],
    ]
    for (const [label, overrides] of mistyped) {
      const token = referenceFormat.issue({ ...baseClaims(), ...overrides }, ACME_KEY)
      assert.equal(await auth.authenticate(requestFor(token)), null, label)
    }
    // A non-integer timestamp passes a permissive format but is refused by the skeleton itself.
    const nonInteger = new SignedAssertionAuthenticator({ format: staticClaimsFormat(baseClaims({ expiresAtMs: NOW + 1500.5 })), keys: permissiveKeyring, now: () => NOW })
    assert.equal(await nonInteger.authenticate(requestFor('any')), null)
  })

  await check('M3 header forms: the scheme is required and case-insensitive, the token is bounded, a custom header is honoured', async () => {
    clockNow = NOW
    const token = tokenFor()
    // Lowercase scheme: HTTP schemes are case-insensitive.
    assert.ok(await auth.authenticate({ method: 'POST', path: POST, headers: { authorization: `bearer ${token}` }, readBody: async () => BODY }))
    assert.ok(await auth.authenticate({ method: 'POST', path: POST, headers: { authorization: `BEARER ${token}` }, readBody: async () => BODY }))
    // The token alone (no scheme), a wrong scheme, and no separator are refused.
    assert.equal(await auth.authenticate({ method: 'POST', path: POST, headers: { authorization: token }, readBody: async () => BODY }), null)
    assert.equal(await auth.authenticate({ method: 'POST', path: POST, headers: { authorization: `Token ${token}` }, readBody: async () => BODY }), null)
    assert.equal(await auth.authenticate({ method: 'POST', path: POST, headers: { authorization: `Bearer${token}` }, readBody: async () => BODY }), null)
    assert.equal(await auth.authenticate({ method: 'POST', path: POST, headers: { authorization: 'Bearer ' }, readBody: async () => BODY }), null)
    // Seven arbitrary characters in front of a valid token: if the scheme check were skipped (the slice still
    // takes the 7 characters after it) this would verify as if it had said "Bearer ".
    assert.equal(await auth.authenticate({ method: 'POST', path: POST, headers: { authorization: `xxxxxxx${token}` }, readBody: async () => BODY }), null)
    // Missing header, non-string header value, no headers at all.
    assert.equal(await auth.authenticate({ method: 'POST', path: POST, headers: {}, readBody: async () => BODY }), null)
    assert.equal(await auth.authenticate({ method: 'POST', path: POST, headers: { authorization: [`Bearer ${token}`] as unknown as string }, readBody: async () => BODY }), null)
    // An oversized token is refused before the format is consulted.
    const permissive = new SignedAssertionAuthenticator({ format: staticClaimsFormat(baseClaims()), keys: permissiveKeyring, now: () => NOW })
    assert.equal(await permissive.authenticate({ method: 'POST', path: POST, headers: { authorization: `Bearer ${'a'.repeat(20_000)}` }, readBody: async () => BODY }), null)
    // Custom header and scheme.
    const custom = new SignedAssertionAuthenticator({ format: referenceFormat, keys: KEYS, now: () => clockNow, headerName: 'X-GoTry-Assertion', scheme: 'Assertion' })
    assert.ok(await custom.authenticate({ method: 'POST', path: POST, headers: { 'x-gotry-assertion': `Assertion ${token}` }, readBody: async () => BODY }))
    assert.equal(await custom.authenticate({ method: 'POST', path: POST, headers: { authorization: `Bearer ${token}` }, readBody: async () => BODY }), null)
    assert.throws(() => new SignedAssertionAuthenticator({ format: referenceFormat, keys: KEYS, headerName: '' }), TypeError)
    assert.throws(() => new SignedAssertionAuthenticator({ format: referenceFormat, keys: KEYS, scheme: '' }), TypeError)
    assert.throws(() => new SignedAssertionAuthenticator({ format: referenceFormat, keys: KEYS, scheme: 42 as unknown as string }), TypeError)
  })

  await check('M4 a format that throws, returns junk or verifies non-true gets a null, never a throw (S-8 stays closed)', async () => {
    clockNow = NOW
    const valid = baseClaims()
    const base = (format: AssertionFormat, keyring: AssertionVerificationKeyring = KEYS) => new SignedAssertionAuthenticator({ format, keys: keyring, now: () => clockNow })
    // parse throws / verify throws.
    assert.equal(await base({ parse: () => { throw new Error('boom') }, verify: () => true }).authenticate(requestFor('x')), null)
    assert.equal(await base({ parse: () => valid, verify: () => { throw new Error('boom') } }).authenticate(requestFor('x')), null)
    // parse returns null or a non-object.
    assert.equal(await base({ parse: () => null, verify: () => true }).authenticate(requestFor('x')), null)
    assert.equal(await base(staticClaimsFormat('not-an-object')).authenticate(requestFor('x')), null)
    // verify returns a truthy non-boolean: only an exact `true` verifies.
    assert.equal(await base(staticClaimsFormat(valid, 1)).authenticate(requestFor('x')), null)
    assert.equal(await base(staticClaimsFormat(valid, 'yes')).authenticate(requestFor('x')), null)
    // verify false.
    assert.equal(await base(staticClaimsFormat(valid, false)).authenticate(requestFor('x')), null)
    // A keyring that yields no key, an empty key or a non-bytes key refuses even when the format would accept anything.
    for (const key of [null, new Uint8Array(0), 'not-a-key' as unknown as Uint8Array]) {
      const keyring: AssertionVerificationKeyring = { verificationKeyFor: () => key }
      assert.equal(await base(staticClaimsFormat(valid), keyring).authenticate(requestFor('x')), null)
    }
    // An organizational id that is not path-safe is refused even when the keyring would hand out a key for it.
    const badOrg = new SignedAssertionAuthenticator({ format: staticClaimsFormat(baseClaims({ organization: 'Bad_Org' })), keys: permissiveKeyring, now: () => clockNow })
    assert.equal(await badOrg.authenticate(requestFor('x')), null)
    // The organization is validated before the key is looked up and before the format verifies anything.
    const calls: string[] = []
    const spy: AssertionFormat = {
      parse: () => baseClaims({ organization: 'Bad_Org' }),
      verify: () => { calls.push('verify'); return true },
    }
    const spyKeyring: AssertionVerificationKeyring = { verificationKeyFor: (org) => { calls.push(`key:${org}`); return ACME_KEY } }
    assert.equal(await base(spy, spyKeyring).authenticate(requestFor('x')), null)
    assert.deepEqual(calls, [])
    // Calls with nothing at all never throw.
    assert.equal(await auth.authenticate(undefined as unknown as CallerRequest), null)
    assert.equal(await auth.authenticate({ method: 'POST', path: POST, headers: undefined as never }), null)
    // Constructor requires format + keyring.
    assert.throws(() => new SignedAssertionAuthenticator({ format: {} as AssertionFormat, keys: KEYS }), TypeError)
    assert.throws(() => new SignedAssertionAuthenticator({ format: referenceFormat, keys: {} as AssertionVerificationKeyring }), TypeError)
  })

  // ---- C: constant-time comparison ---------------------------------------------------------
  console.log('-- C constant-time comparison')

  await check('C1 constantTimeEqual compares equal-length bytes, and returns false (never throws) on mismatch or different lengths', () => {
    assert.equal(constantTimeEqual(new Uint8Array([1, 2, 3]), new Uint8Array([1, 2, 3])), true)
    assert.equal(constantTimeEqual(new Uint8Array([1, 2, 3]), new Uint8Array([1, 2, 4])), false)
    assert.equal(constantTimeEqual(new Uint8Array([1, 2, 3]), new Uint8Array([1, 2])), false)
    assert.equal(constantTimeEqual(new Uint8Array([1, 2, 3]), new Uint8Array([1, 2, 3, 0])), false)
    assert.equal(constantTimeEqual(new Uint8Array(), new Uint8Array()), true)
    assert.equal(constantTimeEqual(null as never, new Uint8Array()), false)
    assert.equal(constantTimeEqual('abc' as never, new Uint8Array()), false)
  })

  // ---- F: format parameterization ----------------------------------------------------------
  console.log('-- F format parameterization')

  await check('F1 a second, differently shaped format drives the same skeleton: accept, reject expired, reject tamper, reject cross-organization', async () => {
    clockNow = NOW
    const alternate = makeAlternateFormat()
    const altAuth = new SignedAssertionAuthenticator({ format: alternate, keys: KEYS, now: () => clockNow })
    const claims = baseClaims()
    const token = alternate.issue(claims, ACME_KEY)
    assert.equal(token.includes('.'), true)
    assert.ok(!token.startsWith('ref1.'), 'a different wire shape from the reference format')
    assert.deepEqual(await altAuth.authenticate(requestFor(token)), { organization: 'acme', issuer: 'https://idp.acme.example', subject: 'alice', scope: 'booking:read' })
    // The signature check is the format's: a token from the reference format is not of this format.
    assert.equal(await altAuth.authenticate(requestFor(tokenFor())), null)
    // Expired.
    clockNow = NOW + LIFETIME
    assert.equal(await altAuth.authenticate(requestFor(token)), null)
    clockNow = NOW
    // Changed body.
    assert.equal(await altAuth.authenticate(requestFor(token, { body: Buffer.from('{}') })), null)
    // Cross-organization signed with the wrong key.
    assert.equal(await altAuth.authenticate(requestFor(alternate.issue({ ...claims, organization: 'globex' }, ACME_KEY))), null)
    // Tampered MAC.
    const tampered = `${token.slice(0, -1)}${token.endsWith('0') ? '1' : '0'}`
    assert.equal(await altAuth.authenticate(requestFor(tampered)), null)
  })

  await check('F2 the skeleton hands the format the whole token and the key of the organization the claims name', async () => {
    clockNow = NOW
    const seen: Array<{ token: string; key: Uint8Array }> = []
    const spyFormat: AssertionFormat = {
      parse: () => baseClaims({ organization: 'globex' }),
      verify: (token, key) => { seen.push({ token, key }); return true },
    }
    const spyAuth = new SignedAssertionAuthenticator({ format: spyFormat, keys: KEYS, now: () => clockNow })
    const caller = await spyAuth.authenticate(requestFor('opaque-token-value'))
    assert.equal(caller?.organization, 'globex')
    assert.equal(seen.length, 1)
    assert.equal(seen[0]!.token, 'opaque-token-value')
    assert.deepEqual(Buffer.from(seen[0]!.key), GLOBEX_KEY, 'the key of globex, the organization the claims name')
  })

  // ---- H: over real HTTP through the booking surface ---------------------------------------
  console.log('-- H HTTP through the booking surface')

  const fleet = makeFleet(join(root, 'fleet'), cleanups)
  let httpNow = NOW
  const httpAuth = new SignedAssertionAuthenticator({ format: referenceFormat, keys: KEYS, now: () => httpNow })
  const readCounts: number[] = []
  const readBytes: number[] = []
  const service = await makeService(fleet, 'assertion-a', cleanups, {
    wrapTenancy: (real) => Object.assign(Object.create(real) as BookingTenancy, {
      authenticate: async (request: CallerRequest) => {
        let count = 0
        const readBody = request.readBody
        const wrapped: CallerRequest = readBody
          ? {
            ...request,
            readBody: async () => {
              count += 1
              const bytes = await readBody()
              readBytes.push(bytes.byteLength)
              return bytes
            },
          }
          : request
        const caller = await httpAuth.authenticate(wrapped)
        readCounts.push(count)
        return caller
      },
    }),
  })

  const acmeAlice = CALLERS['cred-acme-alice']!
  function httpToken(raw: string, overrides: Partial<AssertionClaims> = {}, key: Uint8Array = ACME_KEY): string {
    return referenceFormat.issue(baseClaims({
      organization: 'acme',
      issuer: acmeAlice.issuer,
      subject: acmeAlice.subject,
      scope: acmeAlice.scope,
      issuedAtMs: httpNow - 1_000,
      expiresAtMs: httpNow + LIFETIME,
      requestDigest: computeRequestDigestFor('POST', POST, Buffer.from(raw, 'utf8')),
      ...overrides,
    }), key)
  }

  await check('H1 a digest-bound assertion is served over real HTTP: the planner runs, the ledger row lands in the caller\'s tenant, the body is read once', async () => {
    const turn = userTurn('task-assert-h1', 'ctx-assert-h1', 'find hotels as alice')
    const raw = JSON.stringify(turn)
    const token = httpToken(raw)
    const reply = await service.post(raw, token)
    assert.equal(reply.status, 200, reply.text)
    assert.ok(sseEvents(reply.text).some((event) => event.event === 'operation'))
    assert.equal(service.planner.calls.length, 1)
    const rows = rowsOf(service, 'cred-acme-alice')
    assert.ok(rows && rows.length > 0, 'the rows landed in the authenticated caller\'s own ledger')
    for (const row of rows!) assert.equal(row.tenant_id, tenantOf('cred-acme-alice').ledgerTenant)
    assert.equal(readCounts.at(-1), 1, 'the authenticator asked for the body exactly once')
    assert.equal(readBytes.at(-1), Buffer.byteLength(raw), 'the exact raw bytes the server received')
  })

  await check('H2 (S-8) an assertion for organization B signed with A\'s key is answered 401 and opens no tenant', async () => {
    const raw = JSON.stringify(userTurn('task-assert-h2', 'ctx-assert-h2', 'find hotels as alice'))
    const before = service.quotas.snapshot().tenants.length
    const plannerBefore = service.planner.calls.length
    const forged = httpToken(raw, { organization: 'globex', issuer: 'https://idp.globex.example' }, ACME_KEY)
    const reply = await service.post(raw, forged)
    assert.equal(reply.status, 401)
    assert.deepEqual(JSON.parse(reply.text), { error: { code: 'unauthorized' } })
    assert.equal(service.quotas.snapshot().tenants.length, before, 'no tenant was opened')
    assert.equal(service.planner.calls.length, plannerBefore, 'the planner was never asked')
    // Positive control: the same claims signed with globex's own key are served and land in globex's tenant.
    const globexToken = httpToken(raw, { organization: 'globex', issuer: 'https://idp.globex.example' }, GLOBEX_KEY)
    const accepted = await service.post(raw, globexToken)
    assert.equal(accepted.status, 200, accepted.text)
    assert.ok((rowsOf(service, 'cred-globex-alice') ?? []).length > 0)
  })

  await check('H3 (S-14) the same assertion with a changed body, and an expired assertion, are answered 401', async () => {
    const raw = JSON.stringify(userTurn('task-assert-h3', 'ctx-assert-h3', 'find hotels as alice'))
    const token = httpToken(raw)
    const otherRaw = JSON.stringify(userTurn('task-assert-h3', 'ctx-assert-h3', 'find hotels as bob'))
    const plannerBefore = service.planner.calls.length
    const changedBody = await service.post(otherRaw, token)
    assert.equal(changedBody.status, 401)
    assert.deepEqual(JSON.parse(changedBody.text), { error: { code: 'unauthorized' } })
    assert.equal(service.planner.calls.length, plannerBefore, 'the planner was never asked for the changed body')
    // Expire the assertion by moving the verifier's clock past its window.
    httpNow = NOW + LIFETIME
    const expired = await service.post(raw, token)
    assert.equal(expired.status, 401)
    assert.equal(service.planner.calls.length, plannerBefore)
    httpNow = NOW
    // A request with no credential at all is refused as before.
    const anonymous = await service.post(raw, null)
    assert.equal(anonymous.status, 401)
  })

  await check('H4 the header-only form of the service is unchanged: the ordinary credential table authenticates and the assertion wrapper is not involved', async () => {
    const headerOnly = await makeService(fleet, 'header-only-b', cleanups)
    const reply = await headerOnly.post(userTurn('task-assert-h4', 'ctx-assert-h4', 'find hotels as bob'), 'cred-acme-bob')
    assert.equal(reply.status, 200, reply.text)
    assert.ok((rowsOf(headerOnly, 'cred-acme-bob') ?? []).length > 0)
    // A bare assertion token presented to the header-only form (its credential table knows no such credential) is refused.
    const raw = JSON.stringify(userTurn('task-assert-h4b', 'ctx-assert-h4b', 'find hotels as bob'))
    assert.equal((await headerOnly.post(raw, httpToken(raw))).status, 401)
  })

  console.log(`tenant-assertion-authenticator tests: ${passed} checks passed`)
} finally {
  for (const cleanup of cleanups.reverse()) {
    try { await cleanup() } catch { /* best effort */ }
  }
  rmSync(root, { recursive: true, force: true })
}
