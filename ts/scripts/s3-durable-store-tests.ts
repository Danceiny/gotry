/**
 * The S3-compatible binding of the durable store (AaaS decision Q4, #674, docs/rfc/aaas-rfc.md §4.3).
 *
 * Two halves:
 *
 *   A  the contract of the binding that needs no object store: Signature Version 4 against the public AWS
 *      test-suite vectors and against five S3 requests whose canonical request, string to sign and signature
 *      were produced by an independent signer (botocore 1.45.6) and are pinned here byte for byte; the shape
 *      of every request; keys and prefixes refused before a byte leaves the process; the status mapping; a
 *      failure that carries no credential; a deadline that cuts a server that never answers; no retry and no
 *      redirect; list paging; batch delete. The requests of this half go to a loopback HTTP server that
 *      records them, so the real `fetch` path is what is checked. This half always runs.
 *   B  the binding over a real S3-compatible server: the same conformance suite the reference directory
 *      store passes, plus what only an object store can show — a second `putIfAbsent` of a key leaves the
 *      first bytes in place, a list of more than 1000 objects comes back whole, a prefix delete takes whole
 *      segments only, an unreachable or silent server fails at the deadline, a bucket that is not there is an
 *      outage and is not created, and a deliberately broken binding that ignores the condition header turns
 *      named checks red.
 *
 * B needs a server and is skipped without one: set `GOTRY_S3_TEST_ENDPOINT` (scheme, host and port) and the
 * suite runs it for real. `GOTRY_S3_TEST_BUCKET` (default `gotry-s3-durable-test`), `GOTRY_S3_TEST_REGION`
 * (default `us-east-1`), `GOTRY_S3_TEST_ACCESS_KEY_ID` / `GOTRY_S3_TEST_SECRET_ACCESS_KEY` (default `test` /
 * `test`), `GOTRY_S3_TEST_SESSION_TOKEN`, `GOTRY_S3_TEST_ADDRESSING` (`path`, the default, or `virtual-host`)
 * and `GOTRY_S3_TEST_SERVER` (a label for the evidence line) complete the configuration. `virtual-host` needs
 * a host name in the endpoint (for example `http://localhost:9000`): with one, B1–B4, B6 and the missing-bucket
 * probe of B5 run against the real server in that style. The two loopback probes of B5 (a closed port, a silent
 * server) always run in `path`, whatever the variable says, because a loopback IP cannot be addressed
 * virtual-host and what they prove is the deadline. An endpoint whose host is an IP address together with
 * `virtual-host`, or any other value of the variable, is refused with a structured line and exit 1, not with a
 * stack trace. The bucket is created by the suite if it is not there, with a signed request the product never
 * makes. None of these variables is
 * read by the product runtime: the binding takes its endpoint, bucket, region, credentials, addressing style
 * and deadline by injection. Without the endpoint variable the suite prints a structured skip and exits 0, so
 * CI stays green on a machine that has no object store. Every run owns a fresh key namespace and removes it
 * at the end, so a second run against the same server touches nothing of the first.
 *
 * `GOTRY_S3_TEST_EXPECT_UNAVAILABLE=1` runs the outage mode instead of B: the server named by the endpoint
 * variable is expected to be down, and every operation must fail with `DurableStoreUnavailableError` inside
 * its deadline. It is how the evidence for "the store went away" is produced and reproduced.
 *
 * Run: cd ts && npx tsx scripts/s3-durable-store-tests.ts
 */

import assert from 'node:assert/strict'
import { createHash, randomBytes } from 'node:crypto'
import { createServer, type IncomingHttpHeaders, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'

import { assertDurableKey, type DurableStore } from '../src/tenant-state/durable-store.ts'
import { DurableStoreUnavailableError } from '../src/tenant-state/errors.ts'
import {
  EMPTY_PAYLOAD_SHA256,
  S3_DELETE_BATCH,
  S3DurableStore,
  awsUriEncode,
  awsV4CanonicalQuery,
  awsV4Sign,
  classifyDeleteStatus,
  classifyGetStatus,
  classifyListStatus,
  classifyPutStatus,
  resolveS3Target,
  sha256Hex,
  signS3Request,
  type S3Addressing,
  type S3Credentials,
  type S3DurableStoreOptions,
  type S3RequestInput,
  type S3Target,
} from '../src/tenant-state/s3-durable-store.ts'
import { runDurableStoreConformance } from './tenant-state-durable-conformance.ts'

const SUITE = 's3-durable-store'
const BUCKET = 'gotry-durable'
const CREDENTIALS: S3Credentials = {
  accessKeyId: 'AKIDEXAMPLE',
  secretAccessKey: 'wJalrXUtnFEMI/K7MDENG+bPxRfiCYEXAMPLEKEY',
  sessionToken: 'session-token-EXAMPLE',
}
/** The instant the five pinned S3 vectors were signed for. */
const PINNED = new Date('2026-12-22T17:01:43Z')
const EMPTY = EMPTY_PAYLOAD_SHA256
const UNRESERVED = '-._~0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz'

let passed = 0
async function check(label: string, body: () => void | Promise<void>): Promise<void> {
  await body()
  passed += 1
  console.log(`  ok - ${label}`)
}

function optionsFor(endpoint: string, overrides: Partial<S3DurableStoreOptions> = {}): S3DurableStoreOptions {
  return { endpoint, bucket: BUCKET, region: 'us-east-1', credentials: CREDENTIALS, addressing: 'path', timeoutMs: 5_000, ...overrides }
}

interface Recorded {
  readonly method: string
  readonly url: string
  readonly headers: IncomingHttpHeaders
  readonly body: Buffer
}

interface Loopback {
  readonly origin: string
  readonly requests: Recorded[]
  reply(handler: (request: Recorded, response: ServerResponse) => void): void
  close(): Promise<void>
}

/** A recording HTTP server on the loopback interface: what the binding really sends, and a scripted answer. */
async function startLoopback(): Promise<Loopback> {
  const requests: Recorded[] = []
  let handler: (request: Recorded, response: ServerResponse) => void = (_request, response) => {
    response.writeHead(500).end()
  }
  const server = createServer((request, response) => {
    const chunks: Buffer[] = []
    request.on('data', chunk => chunks.push(chunk as Buffer))
    request.on('end', () => {
      const recorded: Recorded = {
        method: request.method ?? '',
        url: request.url ?? '',
        headers: request.headers,
        body: Buffer.concat(chunks),
      }
      requests.push(recorded)
      try {
        handler(recorded, response)
      } catch (error) {
        response.writeHead(500).end(String(error))
      }
    })
  })
  await new Promise<void>((resolve) => { server.listen(0, '127.0.0.1', resolve) })
  const { port } = server.address() as AddressInfo
  return {
    origin: `http://127.0.0.1:${port}`,
    requests,
    reply(next) {
      handler = next
    },
    async close() {
      server.closeAllConnections()
      await new Promise<void>((resolve, reject) => {
        server.close(error => (error ? reject(error) : resolve()))
      })
    },
  }
}

function respond(status: number, body = '', headers: Record<string, string> = {}): (request: Recorded, response: ServerResponse) => void {
  return (_request, response) => {
    response.writeHead(status, headers).end(body)
  }
}

function errorXml(code: string, message: string): string {
  return `<?xml version="1.0" encoding="UTF-8"?><Error><Code>${code}</Code><Message>${message}</Message></Error>`
}

function listXml(keys: readonly string[], truncated = false, nextToken?: string): string {
  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<ListBucketResult xmlns="http://s3.amazonaws.com/doc/2006-03-01/">',
    `<Name>${BUCKET}</Name><IsTruncated>${truncated}</IsTruncated>`,
    ...(nextToken === undefined ? [] : [`<NextContinuationToken>${nextToken}</NextContinuationToken>`]),
    ...keys.map(key => `<Contents><Key>${key}</Key><Size>1</Size></Contents>`),
    '</ListBucketResult>',
  ].join('')
}

/** Every message an error and its causes carry, which is what a log line or a metric label would show. */
function errorText(error: unknown): string {
  const parts: string[] = []
  for (let current = error; current !== undefined && current !== null; current = (current as { cause?: unknown }).cause) {
    parts.push(current instanceof Error ? `${current.name}: ${current.message}` : String(current))
  }
  return parts.join(' | ')
}

async function unavailable(run: () => Promise<unknown>): Promise<DurableStoreUnavailableError> {
  let thrown: unknown
  await assert.rejects(run, (error: unknown) => {
    thrown = error
    return error instanceof DurableStoreUnavailableError
  })
  const error = thrown as DurableStoreUnavailableError
  assert.notEqual(error.cause, undefined, 'an availability failure carries its cause')
  return error
}

// ---------------------------------------------------------------------------------------------------------------
// A  the contract of the binding (no object store)
// ---------------------------------------------------------------------------------------------------------------

/** The public AWS Signature Version 4 test suite (awslabs/aws-c-auth, tests/aws-signing-test-suite/v4). */
const AWS_VECTORS = [
  {
    name: 'get-vanilla',
    method: 'GET',
    query: [] as ReadonlyArray<readonly [string, string]>,
    headers: [['host', 'example.amazonaws.com']] as ReadonlyArray<readonly [string, string]>,
    canonicalRequest: `GET\n/\n\nhost:example.amazonaws.com\nx-amz-date:20150830T123600Z\n\nhost;x-amz-date\n${EMPTY}`,
    stringToSign: 'AWS4-HMAC-SHA256\n20150830T123600Z\n20150830/us-east-1/service/aws4_request\nbb579772317eb040ac9ed261061d46c1f17a8133879d6129b6e1c25292927e63',
    signature: '5fa00fa31553b73ebf1942676e86291e8372ff2a2260956d9b8aae1d763fbf31',
  },
  {
    name: 'get-vanilla-query-order-key-case',
    method: 'GET',
    query: [['Param2', 'value2'], ['Param1', 'value1']] as ReadonlyArray<readonly [string, string]>,
    headers: [['host', 'example.amazonaws.com']] as ReadonlyArray<readonly [string, string]>,
    canonicalRequest: `GET\n/\nParam1=value1&Param2=value2\nhost:example.amazonaws.com\nx-amz-date:20150830T123600Z\n\nhost;x-amz-date\n${EMPTY}`,
    stringToSign: 'AWS4-HMAC-SHA256\n20150830T123600Z\n20150830/us-east-1/service/aws4_request\n816cd5b414d056048ba4f7c5386d6e0533120fb1fcfa93762cf0fc39e2cf19e0',
    signature: 'b97d918cfa904a5beff61c982a1b6f458b799221646efd99d3219ec94cdf2500',
  },
  {
    name: 'get-header-value-trim',
    method: 'GET',
    query: [] as ReadonlyArray<readonly [string, string]>,
    headers: [
      ['host', 'example.amazonaws.com'],
      ['My-Header1', ' value1 '],
      ['My-Header2', '  "a   b   c"  '],
    ] as ReadonlyArray<readonly [string, string]>,
    canonicalRequest: `GET\n/\n\nhost:example.amazonaws.com\nmy-header1:value1\nmy-header2:"a b c"\nx-amz-date:20150830T123600Z\n\nhost;my-header1;my-header2;x-amz-date\n${EMPTY}`,
    stringToSign: 'AWS4-HMAC-SHA256\n20150830T123600Z\n20150830/us-east-1/service/aws4_request\na726db9b0df21c14f559d0a978e563112acb1b9e05476f0a6a1c7d68f28605c7',
    signature: 'acc3ed3afb60bb290fc8d2dd0098b9911fcaa05412b367055dee359757a9c736',
  },
  {
    name: 'get-vanilla-query-unreserved',
    method: 'GET',
    query: [[UNRESERVED, UNRESERVED]] as ReadonlyArray<readonly [string, string]>,
    headers: [['host', 'example.amazonaws.com']] as ReadonlyArray<readonly [string, string]>,
    canonicalRequest: `GET\n/\n${UNRESERVED}=${UNRESERVED}\nhost:example.amazonaws.com\nx-amz-date:20150830T123600Z\n\nhost;x-amz-date\n${EMPTY}`,
    stringToSign: 'AWS4-HMAC-SHA256\n20150830T123600Z\n20150830/us-east-1/service/aws4_request\nc30d4703d9f799439be92736156d47ccfb2d879ddf56f5befa6d1d6aab979177',
    signature: '9c3e54bfcdf0b19771a7f523ee5669cdf59bc7cc0884027167c21bb143a40197',
  },
  {
    name: 'post-vanilla',
    method: 'POST',
    query: [] as ReadonlyArray<readonly [string, string]>,
    headers: [['host', 'example.amazonaws.com']] as ReadonlyArray<readonly [string, string]>,
    canonicalRequest: `POST\n/\n\nhost:example.amazonaws.com\nx-amz-date:20150830T123600Z\n\nhost;x-amz-date\n${EMPTY}`,
    stringToSign: 'AWS4-HMAC-SHA256\n20150830T123600Z\n20150830/us-east-1/service/aws4_request\n553f88c9e4d10fc9e109e2aeb65f030801b70c2f6468faca261d401ae622fc87',
    signature: '5da7c1a2acd57cee7505fc6676e4e544621c30862966e37dddb68e92efbe5d6b',
  },
] as const

interface S3Vector {
  readonly name: string
  readonly endpoint: string
  readonly addressing: S3Addressing
  readonly input: Omit<S3RequestInput, 'date'>
  readonly url: string
  readonly canonicalRequest: string
  readonly stringToSign: string
  readonly signature: string
  readonly authorization: string
}

/**
 * Five S3 requests signed by botocore 1.45.6 (`S3SigV4Auth`, clock pinned to 2026-12-22T17:01:43Z, credentials
 * AKIDEXAMPLE / wJalrXUtnFEMI/K7MDENG+bPxRfiCYEXAMPLEKEY, region us-east-1, bucket gotry-durable). They are
 * expected values produced by an implementation this repository does not contain; the binding has to meet them
 * byte for byte. Regenerating them is a manual step: the signing is deterministic, so a change here is a change
 * in this binding or in the request it builds.
 */
const S3_VECTORS: readonly S3Vector[] = [
  {
    name: "put (path style, conditional)",
    endpoint: "http://127.0.0.1:9000",
    addressing: "path",
    input: { method: "PUT", key: "acme/t1/e3/snap-1.db", headers: {"if-none-match": "*"}, body: Buffer.from("first bytes", 'utf8') },
    url: "http://127.0.0.1:9000/gotry-durable/acme/t1/e3/snap-1.db",
    canonicalRequest: "PUT\n/gotry-durable/acme/t1/e3/snap-1.db\n\nhost:127.0.0.1:9000\nif-none-match:*\nx-amz-content-sha256:d67e08ade6e823c063affb00fea95adabffa75cf1a660d8fcea3223d68e8e44d\nx-amz-date:20261222T170143Z\n\nhost;if-none-match;x-amz-content-sha256;x-amz-date\nd67e08ade6e823c063affb00fea95adabffa75cf1a660d8fcea3223d68e8e44d",
    stringToSign: "AWS4-HMAC-SHA256\n20261222T170143Z\n20261222/us-east-1/s3/aws4_request\na8b7f18c647111620c2626af64aee18adc2b9ca4ce83cf559d81aee308ec4244",
    signature: "70eb9d38602b372036d3f2d38810575deeb6b4fd102d0553b65ebea306f55815",
    authorization: "AWS4-HMAC-SHA256 Credential=AKIDEXAMPLE/20261222/us-east-1/s3/aws4_request, SignedHeaders=host;if-none-match;x-amz-content-sha256;x-amz-date, Signature=70eb9d38602b372036d3f2d38810575deeb6b4fd102d0553b65ebea306f55815",
  },
  {
    name: "get (path style)",
    endpoint: "http://127.0.0.1:9000",
    addressing: "path",
    input: { method: "GET", key: "acme/t1/e3/snap-1.db" },
    url: "http://127.0.0.1:9000/gotry-durable/acme/t1/e3/snap-1.db",
    canonicalRequest: "GET\n/gotry-durable/acme/t1/e3/snap-1.db\n\nhost:127.0.0.1:9000\nx-amz-content-sha256:e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855\nx-amz-date:20261222T170143Z\n\nhost;x-amz-content-sha256;x-amz-date\ne3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855",
    stringToSign: "AWS4-HMAC-SHA256\n20261222T170143Z\n20261222/us-east-1/s3/aws4_request\ncc8d54ab0433b15e5003e8ce1d555b3b6aedee89ea4a2af0020054e23d276e80",
    signature: "be1793431db453fc024ac8dcdb180e53e5172dce0b8c26cc5328ecfccfd31099",
    authorization: "AWS4-HMAC-SHA256 Credential=AKIDEXAMPLE/20261222/us-east-1/s3/aws4_request, SignedHeaders=host;x-amz-content-sha256;x-amz-date, Signature=be1793431db453fc024ac8dcdb180e53e5172dce0b8c26cc5328ecfccfd31099",
  },
  {
    name: "list page (prefix and continuation token)",
    endpoint: "http://127.0.0.1:9000",
    addressing: "path",
    input: { method: "GET", query: {"list-type": "2", "prefix": "acme/t1/", "continuation-token": "abc+def/123="} },
    url: "http://127.0.0.1:9000/gotry-durable?continuation-token=abc%2Bdef%2F123%3D&list-type=2&prefix=acme%2Ft1%2F",
    canonicalRequest: "GET\n/gotry-durable\ncontinuation-token=abc%2Bdef%2F123%3D&list-type=2&prefix=acme%2Ft1%2F\nhost:127.0.0.1:9000\nx-amz-content-sha256:e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855\nx-amz-date:20261222T170143Z\n\nhost;x-amz-content-sha256;x-amz-date\ne3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855",
    stringToSign: "AWS4-HMAC-SHA256\n20261222T170143Z\n20261222/us-east-1/s3/aws4_request\n837d25537247c740f71c57145ed04a56e04c3eef313d29b5463767c10d5b39f1",
    signature: "8e8608627bf39c0697fb18c7d7220470bad52adc25fd4f405e01fb08f1004a5a",
    authorization: "AWS4-HMAC-SHA256 Credential=AKIDEXAMPLE/20261222/us-east-1/s3/aws4_request, SignedHeaders=host;x-amz-content-sha256;x-amz-date, Signature=8e8608627bf39c0697fb18c7d7220470bad52adc25fd4f405e01fb08f1004a5a",
  },
  {
    name: "batch delete (quiet, content-md5)",
    endpoint: "http://127.0.0.1:9000",
    addressing: "path",
    input: { method: "POST", query: {"delete": ""}, headers: {"content-md5": "yXQZkJaT74quoMsS0YtotA=="}, body: Buffer.from("<?xml version=\"1.0\" encoding=\"UTF-8\"?><Delete><Quiet>true</Quiet><Object><Key>acme/t1/e3/snap-1.db</Key></Object></Delete>", 'utf8') },
    url: "http://127.0.0.1:9000/gotry-durable?delete=",
    canonicalRequest: "POST\n/gotry-durable\ndelete=\ncontent-md5:yXQZkJaT74quoMsS0YtotA==\nhost:127.0.0.1:9000\nx-amz-content-sha256:4861597a4e2c9e977db71522983325162373db222857fdd3692312a1031223d4\nx-amz-date:20261222T170143Z\n\ncontent-md5;host;x-amz-content-sha256;x-amz-date\n4861597a4e2c9e977db71522983325162373db222857fdd3692312a1031223d4",
    stringToSign: "AWS4-HMAC-SHA256\n20261222T170143Z\n20261222/us-east-1/s3/aws4_request\n45583b453d7b804c6224a79e691cee0915adab83ecab3d891ee83095b5f074a1",
    signature: "a56235b0266f891e5352be11d497d75f90193d8b6176a80f7afa5798d83e60b4",
    authorization: "AWS4-HMAC-SHA256 Credential=AKIDEXAMPLE/20261222/us-east-1/s3/aws4_request, SignedHeaders=content-md5;host;x-amz-content-sha256;x-amz-date, Signature=a56235b0266f891e5352be11d497d75f90193d8b6176a80f7afa5798d83e60b4",
  },
  {
    name: "get (virtual-host style)",
    endpoint: "http://s3.example.com:9000",
    addressing: "virtual-host",
    input: { method: "GET", key: "acme/t1/e3/snap-1.db" },
    url: "http://gotry-durable.s3.example.com:9000/acme/t1/e3/snap-1.db",
    canonicalRequest: "GET\n/acme/t1/e3/snap-1.db\n\nhost:gotry-durable.s3.example.com:9000\nx-amz-content-sha256:e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855\nx-amz-date:20261222T170143Z\n\nhost;x-amz-content-sha256;x-amz-date\ne3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855",
    stringToSign: "AWS4-HMAC-SHA256\n20261222T170143Z\n20261222/us-east-1/s3/aws4_request\n483c38e60bcef6df9355930f5ad68ba34f21b12c2d2cf0469c199508d3dc7a3b",
    signature: "3e9371d51a13bcc91ab7d37a2990bc307df70e9e1d2170d5f3bab87cfa82a9c4",
    authorization: "AWS4-HMAC-SHA256 Credential=AKIDEXAMPLE/20261222/us-east-1/s3/aws4_request, SignedHeaders=host;x-amz-content-sha256;x-amz-date, Signature=3e9371d51a13bcc91ab7d37a2990bc307df70e9e1d2170d5f3bab87cfa82a9c4",
  },
]

async function offlineContract(): Promise<void> {
  console.log('-- A the contract of the binding (no object store)')

  await check('A1 Signature Version 4 reproduces the public AWS test-suite vectors byte for byte', () => {
    const credentials = { accessKeyId: 'AKIDEXAMPLE', secretAccessKey: 'wJalrXUtnFEMI/K7MDENG+bPxRfiCYEXAMPLEKEY' }
    for (const vector of AWS_VECTORS) {
      const signed = awsV4Sign({
        method: vector.method,
        canonicalUri: '/',
        query: vector.query,
        headers: vector.headers,
        payloadHash: EMPTY_PAYLOAD_SHA256,
        region: 'us-east-1',
        service: 'service',
        credentials,
        date: new Date('2015-08-30T12:36:00Z'),
      })
      assert.equal(signed.canonicalRequest, vector.canonicalRequest, `${vector.name}: canonical request`)
      assert.equal(signed.stringToSign, vector.stringToSign, `${vector.name}: string to sign`)
      assert.equal(signed.signature, vector.signature, `${vector.name}: signature`)
    }
  })

  await check('A2 five S3 requests match, byte for byte, what an independent signer (botocore 1.45.6) signed', () => {
    for (const vector of S3_VECTORS) {
      const signed = signS3Request(
        resolveS3Target({ endpoint: vector.endpoint, bucket: BUCKET, region: 'us-east-1', credentials: { accessKeyId: 'AKIDEXAMPLE', secretAccessKey: 'wJalrXUtnFEMI/K7MDENG+bPxRfiCYEXAMPLEKEY' }, addressing: vector.addressing, timeoutMs: 1_000 }),
        { ...vector.input, date: PINNED },
      )
      assert.equal(signed.method, vector.input.method, `${vector.name}: method`)
      assert.equal(signed.url, vector.url, `${vector.name}: url`)
      assert.equal(signed.canonicalRequest, vector.canonicalRequest, `${vector.name}: canonical request`)
      assert.equal(signed.stringToSign, vector.stringToSign, `${vector.name}: string to sign`)
      assert.equal(signed.signature, vector.signature, `${vector.name}: signature`)
      assert.equal(signed.headers.authorization, vector.authorization, `${vector.name}: authorization`)
    }
  })

  await check('A3 the encoders are the ones of the specification: unreserved stays, everything else is percent-encoded, parameters sort by name then value', () => {
    assert.equal(awsUriEncode(UNRESERVED), UNRESERVED)
    assert.equal(awsUriEncode('a b/c*d'), 'a%20b%2Fc%2Ad')
    assert.equal(awsUriEncode("!'()*"), '%21%27%28%29%2A')
    assert.equal(awsUriEncode('é'), '%C3%A9')
    assert.equal(awsV4CanonicalQuery([['b', '2'], ['a', '1 /x'], ['a', '1']]), 'a=1&a=1%20%2Fx&b=2')
    assert.equal(awsV4CanonicalQuery([['delete', '']]), 'delete=')
  })

  await check('A4 the status mapping is a pure function: 200/201 create, 412/409 exist, 404 reads as absent, the rest is unavailable', () => {
    assert.deepEqual([200, 201, 412, 409, 400, 403, 404, 409.5, 500, 503, 0].map(classifyPutStatus), [
      'created', 'created', 'exists', 'exists', 'unavailable', 'unavailable', 'unavailable', 'unavailable', 'unavailable', 'unavailable', 'unavailable',
    ])
    assert.deepEqual([200, 201, 206, 304, 404, 403, 500, 503].map(classifyGetStatus), [
      'found', 'unavailable', 'unavailable', 'unavailable', 'absent', 'unavailable', 'unavailable', 'unavailable',
    ])
    assert.deepEqual([200, 204, 206, 404, 500].map(classifyListStatus), ['ok', 'unavailable', 'unavailable', 'unavailable', 'unavailable'])
    assert.deepEqual([200, 204, 404, 500].map(classifyDeleteStatus), ['ok', 'unavailable', 'unavailable', 'unavailable'])
    // A 409 is only a create conflict on the put: on a read it is nothing the store can answer.
    assert.equal(classifyGetStatus(409), 'unavailable')
  })

  await check('A5 constructing a store opens nothing and refuses a configuration that could not be signed safely', async () => {
    const server = await startLoopback()
    try {
      new S3DurableStore(optionsFor(server.origin))
      assert.equal(server.requests.length, 0, 'constructing a store must not reach a server')
      for (const endpoint of ['not a url', 'ftp://host', 'http://host/s3', 'http://user:secret@host', 'http://host?x=1', 'http://host#f']) {
        assert.throws(() => new S3DurableStore(optionsFor(server.origin, { endpoint })), RangeError, endpoint)
      }
      for (const bucket of ['', 'ab', 'UPPER', 'a..b', '192.168.0.1', 'a/b', '-lead', 'trail-', 'a'.repeat(64)]) {
        assert.throws(() => new S3DurableStore(optionsFor(server.origin, { bucket })), RangeError, bucket)
      }
      for (const region of ['', 'us east', 'us/east', 'us\neast']) {
        assert.throws(() => new S3DurableStore(optionsFor(server.origin, { region })), RangeError, JSON.stringify(region))
      }
      for (const credentials of [
        { accessKeyId: '', secretAccessKey: 's' },
        { accessKeyId: 'has space', secretAccessKey: 's' },
        { accessKeyId: 'a\nb', secretAccessKey: 's' },
        { accessKeyId: 'a', secretAccessKey: '' },
        { accessKeyId: 'a', secretAccessKey: 's', sessionToken: 'bad token' },
      ]) {
        assert.throws(() => new S3DurableStore(optionsFor(server.origin, { credentials })), RangeError, JSON.stringify(credentials))
      }
      assert.throws(() => new S3DurableStore(optionsFor(server.origin, { addressing: 'auto' as S3Addressing })), RangeError)
      assert.throws(() => new S3DurableStore(optionsFor(server.origin, { addressing: 'virtual-host' })), RangeError, 'virtual-host addressing on an IP host')
      assert.throws(() => new S3DurableStore(optionsFor(server.origin, { endpoint: 'http://[::1]:9000', addressing: 'virtual-host' })), RangeError)
      for (const timeoutMs of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, '5' as unknown as number]) {
        assert.throws(() => new S3DurableStore(optionsFor(server.origin, { timeoutMs })), RangeError, String(timeoutMs))
      }
      assert.throws(() => new S3DurableStore(optionsFor(server.origin, { clock: 'now' as unknown as () => Date })), RangeError)
      new S3DurableStore(optionsFor('http://s3.example.com:9000', { addressing: 'virtual-host' }))
      assert.equal(server.requests.length, 0, 'a refused configuration reaches no server either')
    } finally {
      await server.close()
    }
  })

  await check('A6 what leaves the process is a conditional put, a plain get, a ListObjectsV2 and a batch delete, each signed', async () => {
    const server = await startLoopback()
    try {
      const store = new S3DurableStore(optionsFor(server.origin, { clock: () => PINNED }))
      const bytes = Buffer.from('the first bytes')

      server.reply(respond(200))
      assert.equal(await store.putIfAbsent('acme/t1/e3/snap-1.db', bytes), true)
      const put = server.requests.at(-1) as Recorded
      assert.equal(put.method, 'PUT')
      assert.equal(put.url, `/gotry-durable/acme/t1/e3/snap-1.db`)
      assert.equal(put.headers['if-none-match'], '*', 'the condition is on the wire')
      assert.equal(put.headers['x-amz-content-sha256'], sha256Hex(bytes), 'the body hash is signed')
      assert.equal(put.headers['x-amz-date'], '20261222T170143Z')
      assert.equal(put.headers['x-amz-security-token'], CREDENTIALS.sessionToken)
      assert.equal(put.headers.host, server.origin.slice('http://'.length))
      assert.match(
        put.headers.authorization ?? '',
        /^AWS4-HMAC-SHA256 Credential=AKIDEXAMPLE\/20261222\/us-east-1\/s3\/aws4_request, SignedHeaders=host;if-none-match;x-amz-content-sha256;x-amz-date;x-amz-security-token, Signature=[0-9a-f]{64}$/,
      )
      assert.equal(Buffer.compare(put.body, bytes), 0, 'the object bytes are the caller\'s bytes')

      server.reply(respond(200, 'stored'))
      assert.equal(Buffer.from((await store.get('acme/t1/e3/snap-1.db')) as Uint8Array).toString(), 'stored')
      const get = server.requests.at(-1) as Recorded
      assert.equal(get.method, 'GET')
      assert.equal(get.url, '/gotry-durable/acme/t1/e3/snap-1.db')
      assert.equal(get.headers['if-none-match'], undefined, 'a read carries no condition')
      assert.equal(get.headers['x-amz-content-sha256'], EMPTY_PAYLOAD_SHA256, 'a read is signed with the empty hash')

      server.reply(respond(200, listXml(['acme/t1/e3/snap-1.db'])))
      assert.deepEqual(await store.list('acme/t1/'), ['acme/t1/e3/snap-1.db'])
      const list = server.requests.at(-1) as Recorded
      assert.equal(list.method, 'GET')
      assert.equal(list.url, '/gotry-durable?list-type=2&prefix=acme%2Ft1%2F')
      assert.equal(list.body.length, 0)

      server.reply((request, response) => {
        if (request.method === 'GET') {
          response.writeHead(200, { 'content-type': 'application/xml' }).end(listXml(['acme/t1/e3/snap-1.db']))
          return
        }
        response.writeHead(200, { 'content-type': 'application/xml' }).end('<DeleteResult/>')
      })
      assert.equal(await store.deletePrefix('acme/t1/'), 1)
      const remove = server.requests.at(-1) as Recorded
      assert.equal(remove.method, 'POST')
      assert.equal(remove.url, '/gotry-durable?delete=')
      const expectedBody = '<?xml version="1.0" encoding="UTF-8"?><Delete><Quiet>true</Quiet><Object><Key>acme/t1/e3/snap-1.db</Key></Object></Delete>'
      assert.equal(remove.body.toString('utf8'), expectedBody)
      assert.equal(remove.headers['content-md5'], createHash('md5').update(expectedBody).digest('base64'))
      assert.equal(remove.headers['x-amz-content-sha256'], sha256Hex(Buffer.from(expectedBody)))
    } finally {
      await server.close()
    }
  })

  await check('A7 a key or prefix that could leave the store is refused before a byte leaves the process', async () => {
    const server = await startLoopback()
    try {
      const store = new S3DurableStore(optionsFor(server.origin))
      for (const bad of ['', '/', 'a//b', '../x', 'acme/../x', '.tmp/x', 'acme/.hidden', 'a b', 'a\u0000b', 'a'.repeat(513)]) {
        await assert.rejects(() => store.putIfAbsent(bad, Buffer.from('x')), RangeError, `put ${JSON.stringify(bad)}`)
        await assert.rejects(() => store.get(bad), RangeError, `get ${JSON.stringify(bad)}`)
      }
      for (const bad of ['', '../', 'a//', 'a b']) {
        await assert.rejects(() => store.list(bad), RangeError, `list ${JSON.stringify(bad)}`)
      }
      for (const bad of ['', 'acme', 'acme/t1', '../']) {
        await assert.rejects(() => store.deletePrefix(bad), RangeError, `delete ${JSON.stringify(bad)}`)
      }
      assert.equal(server.requests.length, 0, 'no refused request reached the server')
    } finally {
      await server.close()
    }
  })

  await check('A8 the status mapping holds over real HTTP, and a bucket that is not there is an outage, never an empty store', async () => {
    const server = await startLoopback()
    try {
      const store = new S3DurableStore(optionsFor(server.origin))
      for (const [status, expected] of [[200, true], [201, true], [412, false], [409, false]] as const) {
        server.reply(respond(status))
        assert.equal(await store.putIfAbsent('acme/a', Buffer.from('x')), expected, `put ${status}`)
      }
      for (const status of [400, 403, 404, 500, 503]) {
        server.reply(respond(status, errorXml('AccessDenied', 'no')))
        await unavailable(() => store.putIfAbsent('acme/a', Buffer.from('x')))
      }

      server.reply(respond(200, 'bytes'))
      assert.equal(Buffer.from((await store.get('acme/a')) as Uint8Array).toString(), 'bytes')
      server.reply(respond(404, errorXml('NoSuchKey', 'The specified key does not exist.')))
      assert.equal(await store.get('acme/a'), null)
      server.reply(respond(404, ''))
      assert.equal(await store.get('acme/a'), null, 'a 404 without a body still reads as absent')
      server.reply(respond(404, errorXml('NoSuchBucket', 'The specified bucket does not exist.')))
      const missing = await unavailable(() => store.get('acme/a'))
      assert.match(missing.message, /NoSuchBucket/)
      for (const status of [403, 409, 500, 503]) {
        server.reply(respond(status, errorXml('InternalError', 'no')))
        await unavailable(() => store.get('acme/a'))
      }

      server.reply(respond(404, errorXml('NoSuchBucket', 'The specified bucket does not exist.')))
      await unavailable(() => store.list('acme/'))
      await unavailable(() => store.deletePrefix('acme/'))
    } finally {
      await server.close()
    }
  })

  await check('A9 a failure carries its cause and no credential, whatever the server echoes back', async () => {
    const server = await startLoopback()
    try {
      const store = new S3DurableStore(optionsFor(server.origin))
      server.reply((request, response) => {
        const authorization = request.headers.authorization ?? ''
        response.writeHead(500, { 'content-type': 'application/xml' }).end(
          errorXml('InternalError', `echo ${authorization} ${CREDENTIALS.sessionToken} ${CREDENTIALS.secretAccessKey} ${CREDENTIALS.accessKeyId}`),
        )
      })
      for (const run of [
        () => store.putIfAbsent('acme/a', Buffer.from('x')),
        () => store.get('acme/a'),
        () => store.list('acme/'),
        () => store.deletePrefix('acme/'),
      ]) {
        const error = await unavailable(run)
        const signature = /Signature=([0-9a-f]+)/.exec((server.requests.at(-1) as Recorded).headers.authorization ?? '')?.[1] ?? ''
        const text = `${errorText(error)} ${JSON.stringify(error.stack ?? '')}`
        for (const secret of [CREDENTIALS.secretAccessKey, CREDENTIALS.accessKeyId, CREDENTIALS.sessionToken as string, signature, 'AWS4-HMAC-SHA256 Credential=']) {
          assert.ok(!text.includes(secret), `a failure leaked ${secret.slice(0, 12)}…: ${text}`)
        }
      }

      server.reply((request, response) => {
        response.writeHead(403, { 'www-authenticate': `AWS4-HMAC-SHA256 Credential=${CREDENTIALS.accessKeyId}` }).end()
      })
      const refused = await unavailable(() => store.get('acme/a'))
      assert.equal(refused.message, 'durable get acme/a failed: HTTP 403')
    } finally {
      await server.close()
    }
  })

  await check('A10 nothing is retried and no redirect is followed: one call, one request, or an availability failure', async () => {
    const server = await startLoopback()
    try {
      const store = new S3DurableStore(optionsFor(server.origin))
      server.reply(respond(500, errorXml('InternalError', 'again')))
      await unavailable(() => store.putIfAbsent('acme/a', Buffer.from('x')))
      await unavailable(() => store.get('acme/a'))
      await unavailable(() => store.list('acme/'))
      await unavailable(() => store.deletePrefix('acme/'))
      assert.equal(server.requests.length, 4, `four calls, four requests, got ${server.requests.length}`)

      server.reply(respond(302, '', { location: `${server.origin}/gotry-durable/elsewhere` }))
      const moved = await unavailable(() => store.get('acme/a'))
      assert.equal(server.requests.length, 5, 'a redirect is not followed')
      assert.match(moved.message, /redirect/)
    } finally {
      await server.close()
    }
  })

  await check('A11 a server that never answers is cut off at the deadline, and an endpoint that is not there fails at once', async () => {
    const silent = await startLoopback()
    try {
      silent.reply(() => { /* the request hangs: no status, no body, ever */ })
      const store = new S3DurableStore(optionsFor(silent.origin, { timeoutMs: 250 }))
      for (const run of [
        () => store.putIfAbsent('acme/a', Buffer.from('x')),
        () => store.get('acme/a'),
        () => store.list('acme/'),
      ]) {
        const started = Date.now()
        const error = await unavailable(run)
        const elapsed = Date.now() - started
        assert.ok(elapsed >= 200 && elapsed < 3_000, `the call settled after ${elapsed} ms`)
        assert.match(error.message, /no answer within 250 ms/)
      }
    } finally {
      await silent.close()
    }

    const closed = await startLoopback()
    const origin = closed.origin
    await closed.close()
    const dead = new S3DurableStore(optionsFor(origin, { timeoutMs: 5_000 }))
    const started = Date.now()
    await unavailable(() => dead.get('acme/a'))
    assert.ok(Date.now() - started < 5_000, 'a refused connection does not wait for the deadline')
  })

  await check('A12 a list follows continuation tokens to the end, sorts the keys, and refuses an answer it cannot trust', async () => {
    const server = await startLoopback()
    try {
      const store = new S3DurableStore(optionsFor(server.origin))
      server.reply((request, response) => {
        const query = new URL(request.url, 'http://x').searchParams
        if (query.get('continuation-token') === null) {
          response.writeHead(200, { 'content-type': 'application/xml' }).end(listXml(['acme/b', 'acme/a'], true, 'token/one+two='))
        } else {
          assert.equal(query.get('continuation-token'), 'token/one+two=')
          response.writeHead(200, { 'content-type': 'application/xml' }).end(listXml(['acme/a/c', 'acme/ab']))
        }
      })
      assert.deepEqual(await store.list('acme/'), ['acme/a', 'acme/a/c', 'acme/ab', 'acme/b'])
      assert.equal(server.requests[0].url, '/gotry-durable?list-type=2&prefix=acme%2F')
      assert.equal(server.requests[1].url, '/gotry-durable?continuation-token=token%2Fone%2Btwo%3D&list-type=2&prefix=acme%2F')

      server.reply(respond(200, '<ListBucketResult><IsTruncated>true</IsTruncated><Contents><Key>acme/a</Key></Contents></ListBucketResult>'))
      await unavailable(() => store.list('acme/'))
      server.reply(respond(200, '<ListBucketResult><IsTruncated>true</IsTruncated><NextContinuationToken>same</NextContinuationToken></ListBucketResult>'))
      await unavailable(() => store.list('acme/'))
      server.reply(respond(200, '<ListBucketResult><Contents><Size>1</Size></Contents></ListBucketResult>'))
      await unavailable(() => store.list('acme/'))
      server.reply(respond(200, '<html>not an object store</html>'))
      await unavailable(() => store.list('acme/'))

      // A server that ignores the prefix parameter must not be able to turn a delete of `acme/` into a delete of `acme2/`.
      server.reply(respond(200, listXml(['acme/a', 'acme2/b'])))
      const outside = await unavailable(() => store.list('acme/'))
      assert.match(outside.message, /outside the prefix/)
      await unavailable(() => store.deletePrefix('acme/'))
      assert.equal(server.requests.at(-1)?.method, 'GET', 'no delete batch was sent for an answer that could not be trusted')
    } finally {
      await server.close()
    }
  })

  await check('A13 a prefix delete lists, then deletes in batches of at most 1000, counts what it listed, and fails loudly on any refusal', async () => {
    const server = await startLoopback()
    try {
      const store = new S3DurableStore(optionsFor(server.origin))
      const keys = Array.from({ length: 1_500 }, (_, index) => `acme/k-${String(index).padStart(4, '0')}`)
      const batches: string[][] = []
      server.reply((request, response) => {
        if (request.method === 'GET') {
          const first = new URL(request.url, 'http://x').searchParams.get('continuation-token') === null
          response.writeHead(200, { 'content-type': 'application/xml' }).end(
            first ? listXml(keys.slice(0, 1_000), true, 'more') : listXml(keys.slice(1_000)),
          )
          return
        }
        const body = request.body.toString('utf8')
        const deleted = [...body.matchAll(/<Key>([^<]+)<\/Key>/g)].map(match => match[1])
        batches.push(deleted)
        assert.equal(request.headers['content-md5'], createHash('md5').update(request.body).digest('base64'))
        response.writeHead(200, { 'content-type': 'application/xml' }).end('<DeleteResult/>')
      })
      assert.equal(await store.deletePrefix('acme/'), 1_500)
      assert.deepEqual(batches.map(batch => batch.length), [S3_DELETE_BATCH, 500])
      assert.deepEqual(batches.flat(), keys, 'every listed key was deleted exactly once')

      server.reply((request, response) => {
        if (request.method === 'GET') {
          response.writeHead(200, { 'content-type': 'application/xml' }).end(listXml(['acme/a', 'acme/b']))
          return
        }
        response.writeHead(200, { 'content-type': 'application/xml' }).end(
          '<DeleteResult><Error><Key>acme/b</Key><Code>AccessDenied</Code><Message>Access Denied</Message></Error></DeleteResult>',
        )
      })
      const partial = await unavailable(() => store.deletePrefix('acme/'))
      assert.match(partial.message, /1 of 2 objects were refused \(acme\/b: AccessDenied\)/)

      server.reply((request, response) => {
        if (request.method === 'GET') {
          response.writeHead(200, { 'content-type': 'application/xml' }).end(listXml(['acme/a']))
          return
        }
        response.writeHead(500, errorXml('InternalError', 'no'))
      })
      await unavailable(() => store.deletePrefix('acme/'))
      assert.equal(server.requests.at(-1)?.method, 'POST', 'the batch after a refused one is not attempted')

      server.reply(respond(200, listXml([])))
      assert.equal(await store.deletePrefix('acme/'), 0, 'an empty prefix sends no delete at all')
    } finally {
      await server.close()
    }
  })

  await check('A14 virtual-host addressing puts the bucket in the host and not in the path', () => {
    const target = resolveS3Target(optionsFor('https://s3.example.com', { addressing: 'virtual-host' }))
    const signed = signS3Request(target, { method: 'GET', key: 'acme/t1/base.json', date: PINNED })
    assert.equal(signed.url, 'https://gotry-durable.s3.example.com/acme/t1/base.json')
    assert.equal(signed.headers.host, 'gotry-durable.s3.example.com')
    const list = signS3Request(target, { method: 'GET', query: { 'list-type': '2', prefix: 'acme/' }, date: PINNED })
    assert.equal(list.url, 'https://gotry-durable.s3.example.com/?list-type=2&prefix=acme%2F')
  })
}

// ---------------------------------------------------------------------------------------------------------------
// B  the binding over a real S3-compatible server
// ---------------------------------------------------------------------------------------------------------------

interface LiveConfig {
  readonly endpoint: string
  readonly bucket: string
  readonly region: string
  readonly credentials: S3Credentials
  readonly addressing: S3Addressing
  readonly server: string
}

/** The live configuration, or the reason it is refused. A refusal is a structured answer, never a stack trace. */
type LiveSetup = { readonly config: LiveConfig } | { readonly refusal: string }

function liveSetup(): LiveSetup | null {
  const endpoint = process.env.GOTRY_S3_TEST_ENDPOINT
  if (!endpoint) return null
  const addressing = process.env.GOTRY_S3_TEST_ADDRESSING ?? 'path'
  if (addressing !== 'path' && addressing !== 'virtual-host') {
    return { refusal: `GOTRY_S3_TEST_ADDRESSING is "path" or "virtual-host", got ${JSON.stringify(addressing)}` }
  }
  const sessionToken = process.env.GOTRY_S3_TEST_SESSION_TOKEN
  const config: LiveConfig = {
    endpoint,
    bucket: process.env.GOTRY_S3_TEST_BUCKET ?? 'gotry-s3-durable-test',
    region: process.env.GOTRY_S3_TEST_REGION ?? 'us-east-1',
    credentials: {
      accessKeyId: process.env.GOTRY_S3_TEST_ACCESS_KEY_ID ?? 'test',
      secretAccessKey: process.env.GOTRY_S3_TEST_SECRET_ACCESS_KEY ?? 'test',
      ...(sessionToken ? { sessionToken } : {}),
    },
    addressing,
    server: process.env.GOTRY_S3_TEST_SERVER ?? 'unspecified',
  }
  try {
    resolveS3Target(liveOptions(config))
  } catch (error) {
    if (!(error instanceof RangeError)) throw error
    const hint = addressing === 'virtual-host'
      ? '; name a host in GOTRY_S3_TEST_ENDPOINT (for example http://localhost:9000) or use path addressing'
      : ''
    return { refusal: `the live configuration is not one the binding can sign for: ${error.message}${hint}` }
  }
  return { config }
}

function liveOptions(config: LiveConfig, overrides: Partial<S3DurableStoreOptions> = {}): S3DurableStoreOptions {
  return { ...config, timeoutMs: 10_000, ...overrides }
}

/** A signed request the product never makes: bucket-level housekeeping belongs to the deployment. */
async function signedCall(target: S3Target, input: Omit<S3RequestInput, 'date'>): Promise<Response> {
  const signed = signS3Request(target, { ...input, date: new Date() })
  const response = await fetch(signed.url, {
    method: signed.method,
    headers: signed.headers,
    ...(input.body === undefined ? {} : { body: Buffer.from(input.body) }),
  })
  await response.arrayBuffer()
  return response
}

/** A binding that ignores the condition header: the same signer, an unconditional put. It must turn checks red. */
class UnconditionalS3Store implements DurableStore {
  constructor(private readonly inner: S3DurableStore, private readonly target: S3Target) {}

  async putIfAbsent(key: string, bytes: Uint8Array): Promise<boolean> {
    assertDurableKey(key)
    const signed = signS3Request(this.target, { method: 'PUT', key, body: bytes, date: new Date() })
    const response = await fetch(signed.url, { method: 'PUT', headers: signed.headers, body: Buffer.from(bytes) })
    await response.arrayBuffer()
    return response.status === 200 || response.status === 201
  }

  get(key: string): Promise<Uint8Array | null> {
    return this.inner.get(key)
  }

  list(prefix: string): Promise<string[]> {
    return this.inner.list(prefix)
  }

  deletePrefix(prefix: string): Promise<number> {
    return this.inner.deletePrefix(prefix)
  }
}

async function outageEvidence(config: LiveConfig): Promise<Record<string, number>> {
  const store = new S3DurableStore(liveOptions(config, { timeoutMs: 2_000 }))
  const elapsed: Record<string, number> = {}
  const operations: ReadonlyArray<readonly [string, () => Promise<unknown>]> = [
    ['put', () => store.putIfAbsent('acme/outage', Buffer.from('x'))],
    ['get', () => store.get('acme/outage')],
    ['list', () => store.list('acme/')],
    ['delete', () => store.deletePrefix('acme/')],
  ]
  for (const [name, run] of operations) {
    const started = Date.now()
    await unavailable(run)
    elapsed[name] = Date.now() - started
    assert.ok(elapsed[name] <= 2_000 + 1_000, `${name} settled after ${elapsed[name]} ms, past its 2000 ms deadline`)
  }
  return elapsed
}

/**
 * An outage probe against a loopback server. It reaches a loopback IP, and the binding refuses virtual-host
 * addressing on an IP host, so it always runs in `path`, whatever `GOTRY_S3_TEST_ADDRESSING` says. What it
 * proves is the deadline; the configured style is exercised by B1–B4, B6 and the missing-bucket probe of B5.
 */
function loopbackProbe(config: LiveConfig, endpoint: string): LiveConfig {
  return { ...config, endpoint, addressing: 'path' }
}

async function liveConformance(config: LiveConfig): Promise<Record<string, unknown>> {
  console.log('-- B the binding over a real S3-compatible server')
  const evidence: Record<string, unknown> = { server: config.server, endpoint: config.endpoint, bucket: config.bucket, addressing: config.addressing }
  const target = resolveS3Target(liveOptions(config))
  const store = new S3DurableStore(liveOptions(config))

  const created = await signedCall(target, { method: 'PUT' })
  if (created.status !== 200 && created.status !== 409) {
    throw new Error(`the suite could not create the bucket ${config.bucket}: HTTP ${created.status}`)
  }
  const probe = await signedCall(target, { method: 'GET', query: { 'list-type': '2', 'max-keys': '1' } })
  evidence.server_header = probe.headers.get('server') ?? 'none'

  // Objects are never overwritten, so a second run against the same bucket must not reuse the keys of the
  // first: every run owns a fresh namespace and removes it at the end.
  const run = `${Date.now().toString(36)}-${randomBytes(3).toString('hex')}`

  await check('B1 the binding passes every DurableStore conformance check over a real S3-compatible server', async () => {
    const failures = await runDurableStoreConformance(store, run)
    assert.deepEqual(failures, [])
    evidence.conformance_failures = failures.length
  })

  await check('B2 a second putIfAbsent of a key returns false and leaves the first bytes in place', async () => {
    const key = `${run}/once/ledger.db`
    const first = Buffer.from('the first owner wrote this')
    const second = Buffer.from('a second, later writer')
    assert.equal(await store.putIfAbsent(key, first), true)
    assert.equal(await store.putIfAbsent(key, second), false)
    const stored = await store.get(key)
    assert.ok(stored !== null && Buffer.compare(Buffer.from(stored), first) === 0, 'the bytes are still the first ones')
    assert.equal(await store.putIfAbsent(key, second), false, 'and it stays that way')
  })

  await check('B3 a list of more than 1000 objects comes back whole and sorted, and one prefix delete takes them all', async () => {
    const total = 1_005
    const prefix = `${run}/page/`
    for (let start = 0; start < total; start += 50) {
      await Promise.all(Array.from({ length: Math.min(50, total - start) }, (_, offset) => {
        const index = start + offset
        return store.putIfAbsent(`${prefix}obj-${String(index).padStart(4, '0')}`, Buffer.from(String(index)))
      }))
    }
    const listed = await store.list(prefix)
    assert.equal(listed.length, total, `the list followed its pages: ${listed.length} of ${total}`)
    assert.deepEqual(listed, [...listed].sort())
    evidence.listed_objects = listed.length
    assert.equal(await store.deletePrefix(prefix), total)
    assert.deepEqual(await store.list(prefix), [])
    evidence.deleted_objects = total
  })

  await check('B4 a prefix delete takes whole segments only: acme/ goes, acme2/ stays', async () => {
    await store.putIfAbsent(`${run}/acme/t1/base.json`, Buffer.from('1'))
    await store.putIfAbsent(`${run}/acme2/t9/base.json`, Buffer.from('2'))
    await assert.rejects(() => store.deletePrefix(`${run}/acme`), RangeError)
    assert.equal(await store.deletePrefix(`${run}/acme/`), 1)
    assert.deepEqual(await store.list(`${run}/acme/`), [])
    assert.deepEqual(await store.list(`${run}/acme2/`), [`${run}/acme2/t9/base.json`])
    assert.equal(Buffer.from((await store.get(`${run}/acme2/t9/base.json`)) as Uint8Array).toString(), '2')
  })

  await check('B5 an unreachable server, a silent server and a bucket that is not there are availability failures inside the deadline', async () => {
    const closed = await startLoopback()
    const origin = closed.origin
    await closed.close()
    const refused = await outageEvidence(loopbackProbe(config, origin))
    for (const [name, ms] of Object.entries(refused)) assert.ok(ms < 10_000, `${name} took ${ms} ms against a closed port`)
    evidence.closed_port_ms = refused
    evidence.outage_probe_addressing = 'path'

    const silent = await startLoopback()
    try {
      silent.reply(() => { /* never answers */ })
      const hung = await outageEvidence(loopbackProbe(config, silent.origin))
      for (const [name, ms] of Object.entries(hung)) {
        assert.ok(ms >= 1_900 && ms < 4_000, `${name} settled after ${ms} ms against a silent server`)
      }
      evidence.silent_server_ms = hung
    } finally {
      await silent.close()
    }

    const absent = `${config.bucket}-absent`
    const absentStore = new S3DurableStore(liveOptions(config, { bucket: absent }))
    await unavailable(() => absentStore.get(`${run}/x`))
    await unavailable(() => absentStore.list(`${run}/`))
    await unavailable(() => absentStore.putIfAbsent(`${run}/x`, Buffer.from('x')))
    await unavailable(() => absentStore.deletePrefix(`${run}/`))
    const stillAbsent = await signedCall(resolveS3Target(liveOptions(config, { bucket: absent })), { method: 'GET', query: { 'list-type': '2' } })
    assert.equal(stillAbsent.status, 404, 'the binding did not create the bucket')
    evidence.absent_bucket_status = stillAbsent.status
  })

  await check('B6 the checks are not green by construction: a binding that ignores the condition header turns named checks red', async () => {
    const failures = await runDurableStoreConformance(new UnconditionalS3Store(store, target), `${run}-unconditional`)
    const names = failures.map(failure => failure.check)
    assert.ok(names.includes('put creates an absent key and never overwrites an existing one'), names.join(' | '))
    assert.ok(names.includes('sixteen concurrent puts of one key create it exactly once with intact bytes'), names.join(' | '))
    evidence.unconditional_failures = names
  })

  const leftovers = await store.deletePrefix(`${run}/`)
  evidence.cleaned_up = leftovers
  return evidence
}

// ---------------------------------------------------------------------------------------------------------------

await offlineContract()
const offlineChecks = passed
const setup = liveSetup()

if (setup !== null && 'refusal' in setup) {
  console.log(`s3-durable-store-tests: ${passed} offline checks passed; the live half was refused`)
  console.log(JSON.stringify({ suite: SUITE, status: 'refused', reason: setup.refusal, offline_checks: offlineChecks, live_checks: 0 }))
  process.exitCode = 1
} else if (setup !== null && process.env.GOTRY_S3_TEST_EXPECT_UNAVAILABLE === '1') {
  const elapsed = await outageEvidence(setup.config)
  console.log(`s3-durable-store-tests: ${passed} checks passed (outage mode)`)
  console.log(JSON.stringify({ suite: SUITE, status: 'passed', mode: 'expect-unavailable', offline_checks: offlineChecks, elapsed_ms: elapsed }))
} else if (setup === null) {
  console.log(`s3-durable-store-tests: ${passed} offline checks passed`)
  console.log(JSON.stringify({
    suite: SUITE,
    status: 'skipped',
    reason: 'GOTRY_S3_TEST_ENDPOINT is not set; the live half needs an S3-compatible server',
    offline_checks: offlineChecks,
    live_checks: 0,
  }))
} else {
  const evidence = await liveConformance(setup.config)
  console.log(`s3-durable-store-tests: ${passed} checks passed`)
  console.log(JSON.stringify({ suite: SUITE, status: 'passed', offline_checks: offlineChecks, live_checks: passed - offlineChecks, ...evidence }))
}
