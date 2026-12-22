/**
 * S3-compatible binding of the durable store (AaaS decision Q4, docs/rfc/aaas-rfc.md §4.3).
 *
 * The contract is the one of `durable-store.ts`: create-if-absent, read, list by prefix and delete by prefix,
 * and every call settles. This file is a binding, not a second contract. It reuses the reference store's own
 * validators (`assertDurableKey`, `assertDurablePrefix`, `assertDurableDeletePrefix`) and its error type, and it
 * takes the same decisions in the same order, so a caller cannot tell the two stores apart.
 *
 * **A conditional write is a hard requirement.** `putIfAbsent` is the only write, and it is a `PUT` carrying
 * `If-None-Match: "*"`. This binding has no unconditional put and no fallback: a store that replaced the
 * object would let a superseded owner overwrite the image a newer owner restored from, which is a data-loss
 * channel. A binding cannot see a server that ignores the condition and answers 200 all the same; that is
 * what the conformance suite is for (`ts/scripts/s3-durable-store-tests.ts`), and it has to be run against
 * the store of a deployment before this binding holds a real copy there. An answer that is neither 200/201
 * (created) nor 412/409 (already there) is reported as unavailable. Whether hotelbyte's S3-compatible store
 * offers conditional writes, and whether Litestream can copy into epoch-specific paths on it, is fact F-3 of
 * the RFC and is still open; that fact decides where this binding may be deployed, and nothing here guesses it.
 *
 * Four choices are worth naming:
 *
 *   - Signing is AWS Signature Version 4, computed here from `node:crypto`: canonical request, string to sign,
 *     derived key and HMAC. The payload is always hashed into `x-amz-content-sha256` (the empty-string hash for
 *     a request without a body), the time comes from `x-amz-date`, and the host, the date, every `x-amz-*`
 *     header and the condition header are signed. HTTP is the `fetch` of the platform. No SDK, no dependency.
 *     A clock that drifts from the server's turns every request into a 403, which is reported as unavailable.
 *   - Every request has a deadline (`timeoutMs`) and an `AbortController`; the timer stays armed until the body
 *     has been read, so a server that answers headers and then stalls is cut off as well. Nothing is retried:
 *     a retry of a conditional put is a second write, and a retry of anything else hides the outage the caller
 *     is supposed to see.
 *   - Nothing is created behind anyone's back and nothing is read from the environment. The endpoint, bucket,
 *     region, credentials, addressing style and deadline are injected; the bucket must already exist, because
 *     creating it is a deployment act. A missing bucket is an availability failure and never an empty store:
 *     a `get` that answers 404 is `null` only for `NoSuchKey`, and a list or delete against a bucket that is
 *     not there fails loudly, so a misconfigured deployment cannot look like a tenant that never had a copy.
 *   - A prefix delete is a list followed by `DeleteObjects` in batches of at most 1000 keys, with `Quiet` on.
 *     A batch that reports any error fails the whole call: a half-deleted prefix must not be reported as
 *     deleted.
 */

import { createHash, createHmac } from 'node:crypto'

import {
  assertDurableDeletePrefix,
  assertDurableKey,
  assertDurablePrefix,
  type DurableStore,
} from './durable-store.ts'
import { DurableStoreUnavailableError } from './errors.ts'

export type S3Addressing = 'path' | 'virtual-host'

export interface S3Credentials {
  readonly accessKeyId: string
  readonly secretAccessKey: string
  /** A temporary-credential token, signed as `x-amz-security-token` when present. */
  readonly sessionToken?: string
}

export interface S3DurableStoreOptions {
  /** `http://host[:port]` or `https://host[:port]`: scheme, host and port only. */
  readonly endpoint: string
  readonly bucket: string
  readonly region: string
  readonly credentials: S3Credentials
  readonly addressing: S3Addressing
  /** The deadline of every single request, in milliseconds. */
  readonly timeoutMs: number
  /** The clock the signatures are stamped with. The product takes the system clock; a suite can pin it. */
  readonly clock?: () => Date
}

/** A validated target: what a request is sent to and signed for. */
export interface S3Target {
  /** Where the bytes go: `scheme://host[:port]`, or `scheme://bucket.host[:port]` for virtual-host addressing. */
  readonly origin: string
  /** The `Host` header value, without the bucket. */
  readonly host: string
  readonly bucket: string
  readonly region: string
  readonly credentials: S3Credentials
  readonly addressing: S3Addressing
}

const BUCKET = /^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/
const REGION = /^[A-Za-z0-9][A-Za-z0-9-]{0,62}$/
const IPV4 = /^\d{1,3}(?:\.\d{1,3}){3}$/
/** Header-safe: printable ASCII without spaces, so no credential can end a header line early. */
const HEADER_TOKEN = /^[\x21-\x7e]+$/

/** Validates the injected configuration once. Every rule here is refused before any request exists. */
export function resolveS3Target(options: S3DurableStoreOptions): S3Target {
  let url: URL
  try {
    url = new URL(options.endpoint)
  } catch {
    throw new RangeError(`invalid S3 endpoint ${JSON.stringify(String(options.endpoint).slice(0, 80))}`)
  }
  if (
    (url.protocol !== 'http:' && url.protocol !== 'https:') || url.username !== '' || url.password !== '' ||
    url.search !== '' || url.hash !== '' || url.pathname !== '/'
  ) {
    throw new RangeError(`an S3 endpoint is scheme, host and port only, got ${JSON.stringify(String(options.endpoint).slice(0, 80))}`)
  }
  const bucket = options.bucket
  if (typeof bucket !== 'string' || !BUCKET.test(bucket) || bucket.includes('..') || IPV4.test(bucket)) {
    throw new RangeError(`invalid S3 bucket ${JSON.stringify(String(bucket).slice(0, 80))}`)
  }
  const region = options.region
  if (typeof region !== 'string' || !REGION.test(region)) {
    throw new RangeError(`invalid S3 region ${JSON.stringify(String(region).slice(0, 80))}`)
  }
  const credentials = options.credentials
  if (
    credentials === null || typeof credentials !== 'object' ||
    typeof credentials.accessKeyId !== 'string' || !HEADER_TOKEN.test(credentials.accessKeyId) ||
    typeof credentials.secretAccessKey !== 'string' || credentials.secretAccessKey.length === 0 ||
    (credentials.sessionToken !== undefined && (typeof credentials.sessionToken !== 'string' || !HEADER_TOKEN.test(credentials.sessionToken)))
  ) {
    throw new RangeError('invalid S3 credentials')
  }
  const addressing = options.addressing
  if (addressing !== 'path' && addressing !== 'virtual-host') {
    throw new RangeError(`invalid S3 addressing ${JSON.stringify(String(addressing).slice(0, 80))}`)
  }
  if (addressing === 'virtual-host' && (IPV4.test(url.hostname) || url.hostname.startsWith('['))) {
    throw new RangeError(`virtual-host addressing needs a DNS name, got ${JSON.stringify(url.hostname)}`)
  }
  return {
    origin: addressing === 'path' ? url.origin : `${url.protocol}//${bucket}.${url.host}`,
    host: url.host,
    bucket,
    region,
    credentials: {
      accessKeyId: credentials.accessKeyId,
      secretAccessKey: credentials.secretAccessKey,
      ...(credentials.sessionToken === undefined ? {} : { sessionToken: credentials.sessionToken }),
    },
    addressing,
  }
}

const ALGORITHM = 'AWS4-HMAC-SHA256'
const SERVICE = 's3'

/** The SHA-256 of the empty string: what a request without a body is signed with. */
export const EMPTY_PAYLOAD_SHA256 = 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855'

/** RFC 3986 encoding: everything but `A-Za-z0-9-._~` is percent-encoded, so the wire and the signature agree. */
export function awsUriEncode(value: string): string {
  return encodeURIComponent(value).replace(/[!'()*]/g, character => `%${character.charCodeAt(0).toString(16).toUpperCase()}`)
}

export function sha256Hex(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex')
}

/** `20261222T170143Z` and `20261222`, both in UTC. An invalid date is refused here. */
export function awsV4Timestamps(date: Date): { readonly amzDate: string; readonly dateStamp: string } {
  const iso = date.toISOString()
  const dateStamp = `${iso.slice(0, 4)}${iso.slice(5, 7)}${iso.slice(8, 10)}`
  return { amzDate: `${dateStamp}T${iso.slice(11, 13)}${iso.slice(14, 16)}${iso.slice(17, 19)}Z`, dateStamp }
}

/** Names and values encoded, then sorted by name and value: `delete=`, `list-type=2`, `prefix=acme%2F`. */
export function awsV4CanonicalQuery(query: ReadonlyArray<readonly [string, string]>): string {
  return query
    .map(([name, value]) => [awsUriEncode(name), awsUriEncode(value)] as const)
    .sort(([aName, aValue], [bName, bValue]) => {
      if (aName !== bName) return aName < bName ? -1 : 1
      if (aValue !== bValue) return aValue < bValue ? -1 : 1
      return 0
    })
    .map(([name, value]) => `${name}=${value}`)
    .join('&')
}

function canonicalHeaders(headers: ReadonlyArray<readonly [string, string]>): { canonical: string; signed: string } {
  const byName = new Map<string, string[]>()
  for (const [rawName, rawValue] of headers) {
    const name = rawName.toLowerCase()
    const value = rawValue.trim().replace(/\s+/g, ' ')
    const values = byName.get(name)
    if (values) values.push(value)
    else byName.set(name, [value])
  }
  const names = [...byName.keys()].sort()
  return {
    canonical: names.map(name => `${name}:${(byName.get(name) as string[]).join(',')}\n`).join(''),
    signed: names.join(';'),
  }
}

/** What is signed. `canonicalUri` is already encoded; `headers` does not carry `x-amz-date`, which is added here. */
export interface AwsV4Request {
  readonly method: string
  readonly canonicalUri: string
  readonly query: ReadonlyArray<readonly [string, string]>
  readonly headers: ReadonlyArray<readonly [string, string]>
  /** The hex SHA-256 of the request body. */
  readonly payloadHash: string
  readonly region: string
  readonly service: string
  readonly credentials: S3Credentials
  readonly date: Date
}

export interface AwsV4Signature {
  readonly canonicalRequest: string
  readonly stringToSign: string
  readonly signature: string
  readonly signedHeaders: string
  /** The `x-amz-date` value that was signed: it has to travel with the request. */
  readonly amzDate: string
  readonly authorization: string
}

/** The derived key: `HMAC(HMAC(HMAC(HMAC("AWS4" + secret, date), region), service), "aws4_request")`. */
export function awsV4SigningKey(secretAccessKey: string, dateStamp: string, region: string, service: string): Buffer {
  const step = (key: Buffer | string, value: string): Buffer => createHmac('sha256', key).update(value, 'utf8').digest()
  return step(step(step(step(`AWS4${secretAccessKey}`, dateStamp), region), service), 'aws4_request')
}

/** The whole of Signature Version 4 for a header-signed request. Pure: same input, same bytes. */
export function awsV4Sign(request: AwsV4Request): AwsV4Signature {
  const { amzDate, dateStamp } = awsV4Timestamps(request.date)
  const { canonical, signed } = canonicalHeaders([...request.headers, ['x-amz-date', amzDate]])
  const canonicalRequest = [
    request.method,
    request.canonicalUri,
    awsV4CanonicalQuery(request.query),
    canonical,
    signed,
    request.payloadHash,
  ].join('\n')
  const scope = `${dateStamp}/${request.region}/${request.service}/aws4_request`
  const stringToSign = [ALGORITHM, amzDate, scope, sha256Hex(Buffer.from(canonicalRequest, 'utf8'))].join('\n')
  const key = awsV4SigningKey(request.credentials.secretAccessKey, dateStamp, request.region, request.service)
  const signature = createHmac('sha256', key).update(stringToSign, 'utf8').digest('hex')
  const authorization = `${ALGORITHM} Credential=${request.credentials.accessKeyId}/${scope}, SignedHeaders=${signed}, Signature=${signature}`
  return { canonicalRequest, stringToSign, signature, signedHeaders: signed, amzDate, authorization }
}

export interface S3RequestInput {
  readonly method: 'GET' | 'PUT' | 'POST' | 'DELETE'
  /** An object key; omitted for a bucket-level request (list, batch delete). */
  readonly key?: string
  readonly query?: Readonly<Record<string, string>>
  /** Extra headers to sign and send, such as the condition of a create. */
  readonly headers?: Readonly<Record<string, string>>
  readonly body?: Uint8Array
  readonly date: Date
}

export interface S3SignedRequest {
  readonly method: string
  readonly url: string
  /** Exactly the headers that were signed, plus `authorization`. */
  readonly headers: Readonly<Record<string, string>>
  readonly canonicalRequest: string
  readonly stringToSign: string
  readonly signature: string
}

/** The request a binding would send: its URL, its headers and the bytes that were signed for it. */
export function signS3Request(target: S3Target, input: S3RequestInput): S3SignedRequest {
  if (input.key !== undefined) assertDurableKey(input.key)
  const path = target.addressing === 'path'
    ? (input.key === undefined ? `/${target.bucket}` : `/${target.bucket}/${input.key}`)
    : (input.key === undefined ? '/' : `/${input.key}`)
  const canonicalUri = path.split('/').map(awsUriEncode).join('/')
  const query = Object.entries(input.query ?? {})
  const host = target.addressing === 'path' ? target.host : `${target.bucket}.${target.host}`
  const payloadHash = input.body === undefined ? EMPTY_PAYLOAD_SHA256 : sha256Hex(input.body)
  const headers: Array<readonly [string, string]> = [
    ['host', host],
    ['x-amz-content-sha256', payloadHash],
    ...(target.credentials.sessionToken === undefined ? [] : [['x-amz-security-token', target.credentials.sessionToken] as const]),
    ...Object.entries(input.headers ?? {}),
  ]
  const signed = awsV4Sign({
    method: input.method,
    canonicalUri,
    query,
    headers,
    payloadHash,
    region: target.region,
    service: SERVICE,
    credentials: target.credentials,
    date: input.date,
  })
  const queryString = awsV4CanonicalQuery(query)
  return {
    method: input.method,
    url: `${target.origin}${canonicalUri}${query.length === 0 ? '' : `?${queryString}`}`,
    headers: { ...Object.fromEntries(headers), 'x-amz-date': signed.amzDate, authorization: signed.authorization },
    canonicalRequest: signed.canonicalRequest,
    stringToSign: signed.stringToSign,
    signature: signed.signature,
  }
}

/** 200 or 201 created the object; 412 (it exists) and 409 (a conflicting create) mean it was not written. */
export type S3PutOutcome = 'created' | 'exists' | 'unavailable'

export function classifyPutStatus(status: number): S3PutOutcome {
  if (status === 200 || status === 201) return 'created'
  if (status === 412 || status === 409) return 'exists'
  return 'unavailable'
}

export type S3GetOutcome = 'found' | 'absent' | 'unavailable'

export function classifyGetStatus(status: number): S3GetOutcome {
  if (status === 200) return 'found'
  if (status === 404) return 'absent'
  return 'unavailable'
}

export type S3ListOutcome = 'ok' | 'unavailable'

export function classifyListStatus(status: number): S3ListOutcome {
  return status === 200 ? 'ok' : 'unavailable'
}

export type S3DeleteOutcome = 'ok' | 'unavailable'

export function classifyDeleteStatus(status: number): S3DeleteOutcome {
  return status === 200 ? 'ok' : 'unavailable'
}

/** The most keys one `DeleteObjects` request may carry. */
export const S3_DELETE_BATCH = 1000

interface S3Response {
  readonly status: number
  readonly bytes: Uint8Array
}

interface S3ListPage {
  readonly keys: string[]
  readonly truncated: boolean
  readonly nextToken?: string
}

function decodeXml(text: string): string {
  return text.replace(/&(#x[0-9a-fA-F]+|#[0-9]+|amp|lt|gt|quot|apos);/g, (whole, entity: string) => {
    if (entity === 'amp') return '&'
    if (entity === 'lt') return '<'
    if (entity === 'gt') return '>'
    if (entity === 'quot') return '"'
    if (entity === 'apos') return "'"
    const code = entity.startsWith('#x') ? Number.parseInt(entity.slice(2), 16) : Number.parseInt(entity.slice(1), 10)
    return Number.isFinite(code) && code >= 0 && code <= 0x10ffff ? String.fromCodePoint(code) : whole
  })
}

function xmlTag(text: string, tag: string): string | undefined {
  const match = new RegExp(`<${tag}>([\\s\\S]*?)</${tag}>`).exec(text)
  return match ? decodeXml(match[1]) : undefined
}

function xmlEscape(text: string): string {
  return text.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;')
}

/** The `<Code>` and `<Message>` of an S3 error body, when it is one. */
function s3ErrorFields(bytes: Uint8Array): { code?: string; message?: string } {
  const text = Buffer.from(bytes).toString('utf8')
  const code = xmlTag(text, 'Code')
  const message = xmlTag(text, 'Message')
  return { ...(code === undefined ? {} : { code }), ...(message === undefined ? {} : { message }) }
}

function parseListPage(bytes: Uint8Array): S3ListPage | null {
  const text = Buffer.from(bytes).toString('utf8')
  if (!/<ListBucketResult[\s>]/.test(text)) return null
  const keys: string[] = []
  for (const contents of text.matchAll(/<Contents>([\s\S]*?)<\/Contents>/g)) {
    const key = xmlTag(contents[1], 'Key')
    if (key === undefined) return null
    keys.push(key)
  }
  const truncated = /<IsTruncated>\s*true\s*<\/IsTruncated>/i.test(text)
  const nextToken = truncated ? xmlTag(text, 'NextContinuationToken') : undefined
  return { keys, truncated, ...(nextToken === undefined ? {} : { nextToken }) }
}

/** Every `<Error>` of a quiet batch delete. An empty list means the batch was deleted in full. */
function parseDeleteErrors(bytes: Uint8Array): string[] {
  const text = Buffer.from(bytes).toString('utf8')
  const failed: string[] = []
  for (const block of text.matchAll(/<Error>([\s\S]*?)<\/Error>/g)) {
    failed.push(`${xmlTag(block[1], 'Key') ?? '(no key)'}: ${xmlTag(block[1], 'Code') ?? 'unknown'}`)
  }
  return failed
}

/**
 * The bytes as the platform's `fetch` types accept them: a Node buffer over its own `ArrayBuffer`. The return
 * type is left to inference on purpose: an annotated `Buffer` widens to `ArrayBufferLike`, which this tree's
 * `BodyInit` refuses.
 */
function bodyView(bytes: Uint8Array) {
  return Buffer.from(bytes)
}

function describeError(error: unknown): string {
  const own = error instanceof Error ? `${error.name}: ${error.message}` : String(error)
  const cause = (error as { cause?: unknown } | null)?.cause
  return cause instanceof Error && cause.message !== '' ? `${own} (${cause.message})` : own
}

const AUTHORIZATION = /AWS4-HMAC-SHA256\s+Credential=\S+,\s*SignedHeaders=\S+,\s*Signature=[0-9a-f]+/g

/** Takes credentials out of text that came from the network, so a failure message can carry a server's words. */
function redact(text: string, secrets: readonly string[]): string {
  let clean = text.replace(AUTHORIZATION, '[redacted-authorization]')
  for (const secret of secrets) {
    if (secret.length > 0) clean = clean.split(secret).join('[redacted]')
  }
  return clean
}

export class S3DurableStore implements DurableStore {
  private readonly target: S3Target
  private readonly timeoutMs: number
  private readonly clock: () => Date
  private readonly secrets: readonly string[]

  /** Validates the configuration and opens nothing: the first request is the first thing that leaves the process. */
  constructor(options: S3DurableStoreOptions) {
    this.target = resolveS3Target(options)
    if (typeof options.timeoutMs !== 'number' || !Number.isSafeInteger(options.timeoutMs) || options.timeoutMs <= 0) {
      throw new RangeError(`a durable store deadline is a positive integer number of milliseconds, got ${JSON.stringify(options.timeoutMs)}`)
    }
    if (options.clock !== undefined && typeof options.clock !== 'function') {
      throw new RangeError('the clock of a durable store is a function')
    }
    this.timeoutMs = options.timeoutMs
    this.clock = options.clock ?? (() => new Date())
    const { accessKeyId, secretAccessKey, sessionToken } = this.target.credentials
    this.secrets = [accessKeyId, secretAccessKey, ...(sessionToken === undefined ? [] : [sessionToken])]
  }

  async putIfAbsent(key: string, bytes: Uint8Array): Promise<boolean> {
    assertDurableKey(key)
    // The condition is the whole point of this write: there is no path through this binding that puts without it.
    const response = await this.send({ method: 'PUT', key, headers: { 'if-none-match': '*' }, body: bytes }, `put ${key}`)
    const outcome = classifyPutStatus(response.status)
    if (outcome === 'created') return true
    if (outcome === 'exists') return false
    throw this.refused(`put ${key}`, response)
  }

  async get(key: string): Promise<Uint8Array | null> {
    assertDurableKey(key)
    const response = await this.send({ method: 'GET', key }, `get ${key}`)
    const outcome = classifyGetStatus(response.status)
    if (outcome === 'found') return response.bytes
    if (outcome === 'absent' && s3ErrorFields(response.bytes).code !== 'NoSuchBucket') return null
    throw this.refused(`get ${key}`, response)
  }

  async list(prefix: string): Promise<string[]> {
    assertDurablePrefix(prefix)
    const keys: string[] = []
    let token: string | undefined
    for (;;) {
      const response = await this.send(
        { method: 'GET', query: { 'list-type': '2', prefix, ...(token === undefined ? {} : { 'continuation-token': token }) } },
        `list ${prefix}`,
      )
      if (classifyListStatus(response.status) !== 'ok') throw this.refused(`list ${prefix}`, response)
      const page = parseListPage(response.bytes)
      if (page === null) {
        throw this.unavailable(`list ${prefix}`, 'the answer is not a usable ListObjectsV2 result', new Error('unusable list answer'))
      }
      // A server that ignores the prefix would otherwise hand a delete every neighbour of the prefix.
      for (const key of page.keys) {
        if (!key.startsWith(prefix)) {
          throw this.unavailable(`list ${prefix}`, `the server listed a key outside the prefix: ${key.slice(0, 80)}`, new Error('a key outside the prefix'))
        }
        keys.push(key)
      }
      if (!page.truncated) return keys.sort()
      if (page.nextToken === undefined || page.nextToken === token) {
        throw this.unavailable(`list ${prefix}`, 'a truncated page came without a new continuation token', new Error('truncated without a token'))
      }
      token = page.nextToken
    }
  }

  async deletePrefix(prefix: string): Promise<number> {
    assertDurableDeletePrefix(prefix)
    const keys = await this.list(prefix)
    for (let offset = 0; offset < keys.length; offset += S3_DELETE_BATCH) {
      const batch = keys.slice(offset, offset + S3_DELETE_BATCH)
      const body = Buffer.from(
        `<?xml version="1.0" encoding="UTF-8"?><Delete><Quiet>true</Quiet>${batch.map(key => `<Object><Key>${xmlEscape(key)}</Key></Object>`).join('')}</Delete>`,
        'utf8',
      )
      const response = await this.send(
        { method: 'POST', query: { delete: '' }, headers: { 'content-md5': createHash('md5').update(body).digest('base64') }, body },
        `delete ${prefix}`,
      )
      if (classifyDeleteStatus(response.status) !== 'ok') {
        throw this.refused(`delete ${prefix}`, response)
      }
      const failed = parseDeleteErrors(response.bytes)
      if (failed.length > 0) {
        const detail = `${failed.length} of ${batch.length} objects were refused (${failed.slice(0, 3).join('; ')})`
        throw this.unavailable(`delete ${prefix}`, detail, new Error(detail))
      }
    }
    return keys.length
  }

  /** One request, one deadline, no retry. The timer stays armed until the body has been read in full. */
  private async send(input: Omit<S3RequestInput, 'date'>, what: string): Promise<S3Response> {
    const signed = signS3Request(this.target, { ...input, date: this.clock() })
    const controller = new AbortController()
    const timer = setTimeout(() => {
      controller.abort(new Error(`the request passed its ${this.timeoutMs} ms deadline`))
    }, this.timeoutMs)
    try {
      const response = await fetch(signed.url, {
        method: signed.method,
        headers: signed.headers,
        ...(input.body === undefined ? {} : { body: bodyView(input.body) }),
        signal: controller.signal,
        // A redirect would carry the signature of this request to a host nobody chose.
        redirect: 'error',
      })
      return { status: response.status, bytes: new Uint8Array(await response.arrayBuffer()) }
    } catch (error) {
      const detail = controller.signal.aborted ? `no answer within ${this.timeoutMs} ms` : describeError(error)
      throw this.unavailable(what, detail, error)
    } finally {
      clearTimeout(timer)
    }
  }

  /** The status and the server's own error fields, with every credential taken out before anything is cut short. */
  private describeResponse(response: S3Response): string {
    const { code, message } = s3ErrorFields(response.bytes)
    const parts = [`HTTP ${response.status}`]
    if (code !== undefined) parts.push(redact(code, this.secrets).slice(0, 64))
    if (message !== undefined) parts.push(redact(message, this.secrets).slice(0, 200))
    return parts.join(' ')
  }

  private unavailable(what: string, detail: string, cause: unknown): DurableStoreUnavailableError {
    const clean = redact(detail, this.secrets)
    return new DurableStoreUnavailableError(`durable ${what} failed: ${clean}`, { cause })
  }

  /** An answer that was received and refused: the status and the server's own error fields, nothing of the request. */
  private refused(what: string, response: S3Response): DurableStoreUnavailableError {
    const detail = this.describeResponse(response)
    return this.unavailable(what, detail, new Error(detail))
  }
}
