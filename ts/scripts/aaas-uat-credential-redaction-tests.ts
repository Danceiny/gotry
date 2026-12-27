/**
 * What the UAT drill tools print when something fails carries no credential (docs/ops/aaas-uat-drill.md).
 *
 * A failing `docker run` used to put its whole command line into the error message, `-e AAAS_UAT_MYSQL_PASSWORD=…`
 * included. The drivers now format every message through `aaas-uat-redaction.ts`; this suite holds that seam to
 * what it promises, on the real `DockerHostDriver` rather than on a copy of its formatting:
 *
 * - the command a driver formats itself (spawn failure, non-zero exit) names the variable and prints `<redacted>`;
 * - what a child process printed — the bare password, and a variable whose value the driver was never told — comes
 *   back from the driver redacted;
 * - an exception message, a precheck failure and a log line carry no secret either;
 * - what the driver parses instead of reporting (a probe's `true`, `healthy`, `linux/arm64`) is read as docker printed
 *   it, so a credential that happens to be one of those words cannot change what the driver decides;
 * - a replica log that carries a credential comes back from `readLog` redacted with every line still the JSON it
 *   was, and a log without one comes back byte for byte — the orchestrator drops a line it cannot parse, so only
 *   the string literals of a line may be rewritten;
 * - the ssh driver of PR #736 is not weakened by sharing the implementation: everything its own value rule removed
 *   is still removed, and the name rule removes what that rule could not. While that driver is not on this branch,
 *   the assertions run against the shared function with the ssh driver's own secret list, and the file is checked
 *   for the shared import as soon as it is here.
 *
 * Run: cd ts && npx tsx scripts/aaas-uat-credential-redaction-tests.ts
 *
 * Everything here is offline and needs neither Docker nor MySQL: a stand-in for `docker` on PATH of a temporary
 * directory answers with a canned failure that carries the fake passwords below. No cloud call, no request beyond
 * the loopback interface, no credential file, nothing written outside a temporary directory that is removed again.
 */

import assert from 'node:assert/strict'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { DockerHostDriver } from './aaas-uat-host-driver.ts'
import { REDACTED, isSecretName, redactSecrets, secretValuesOf } from './aaas-uat-redaction.ts'

const SCRIPTS_DIR = dirname(fileURLToPath(import.meta.url))
const RUN_ID = 'redaction-check'

// Fake credentials: nothing here is a real secret, and nothing here is read from anywhere.
const APP_PASSWORD = 'fake-app-pw-5e1f7c9a2b'
const ROOT_PASSWORD = 'fake-root-pw-9d4e1a6c8f'
const S3_SECRET = 'fake-s3-secret-0123456789abcdef'
const SESSION_TOKEN = 'fake-session-token-abcdef012345'
const ACCESS_KEY_ID = 'gotryuatfake0123456789'
const VENDOR_TOKEN = 'vendor-token-the-driver-never-saw'
const PER_CALL_KEY = 'per-call-key-only-this-call-was-given'
const EVERY_SECRET = [APP_PASSWORD, ROOT_PASSWORD, S3_SECRET, SESSION_TOKEN, ACCESS_KEY_ID, VENDOR_TOKEN, PER_CALL_KEY]

/** The stand-in for `docker`. It talks to no daemon; `FAKE_DOCKER_MODE` says which failure it answers with. */
const FAKE_DOCKER = `#!/bin/sh
if [ "$1" = "cp" ]; then
  if [ "$FAKE_DOCKER_MODE" = "log" ]; then
    for last; do :; done
    printf '%s' "$FAKE_DOCKER_LOG" > "$last"
    exit 0
  fi
  echo "Error: No such container" >&2
  exit 1
fi
if [ "$FAKE_DOCKER_MODE" = "probe" ]; then
  case "$1" in
    inspect)
      case "$*" in
        *State.Running*) echo true; exit 0 ;;
        *State.Health*) echo healthy; exit 0 ;;
      esac
      exit 1 ;;
    image)
      case "$*" in
        *--format*) echo "linux/arm64"; exit 0 ;;
      esac
      exit 1 ;;
    build)
      printf '%s\n' "$*" > "$FAKE_DOCKER_ARGS_FILE"
      exit 0 ;;
    compose) exit 0 ;;
    run) echo "schema: refused" >&2; exit 7 ;;
  esac
  exit 1
fi
case "$FAKE_DOCKER_MODE $1 $2" in
  "no-base-image image inspect") exit 1 ;;
  "build image inspect")
    case "$*" in
      *--format*) echo "linux/arm64"; exit 0 ;;
      *) exit 1 ;;
    esac ;;
esac
echo "docker: cannot start: $*"
echo "mysql: Access denied for user 'gotry_app' (using password: $FAKE_APP_PASSWORD)" >&2
echo "vendor: VENDOR_API_TOKEN=$FAKE_VENDOR_TOKEN" >&2
case "$1" in
  run) echo "helper: refused the key $FAKE_PER_CALL_KEY" >&2 ;;
esac
exit 7
`

const scratch = mkdtempSync(join(tmpdir(), 'aaas-uat-redaction-'))
const binDir = join(scratch, 'bin')
const emptyDir = join(scratch, 'empty')
const buildArgsFile = join(scratch, 'build-args')
const originalPath = process.env.PATH
const originalMode = process.env.FAKE_DOCKER_MODE

function driver(log: (line: string) => void = () => {}, runId: string = RUN_ID, image: string = 'aaas-uat-replica:local', credentials: { app?: string; root?: string; s3?: string } = {}): DockerHostDriver {
  const app = credentials.app ?? APP_PASSWORD
  const root = credentials.root ?? ROOT_PASSWORD
  const s3 = credentials.s3 ?? S3_SECRET
  return new DockerHostDriver({
    runId,
    repoRoot: join(SCRIPTS_DIR, '..', '..'),
    image,
    nodes: ['mysql', 'r1'],
    mysqlRootPassword: root,
    mysqlAppUser: 'gotry_app',
    mysqlAppPassword: app,
    mysqlDatabase: 'gotry_uat',
    environment: {
      AAAS_UAT_MYSQL_HOST: 'mysql',
      AAAS_UAT_MYSQL_USER: 'gotry_app',
      AAAS_UAT_MYSQL_PASSWORD: app,
      AAAS_UAT_MYSQL_DBA_PASSWORD: root,
      AAAS_UAT_DURABLE_KIND: 'dir',
      AAAS_UAT_DURABLE_BUCKET: RUN_ID,
      AAAS_UAT_DURABLE_ACCESS_KEY_ID: ACCESS_KEY_ID,
      AAAS_UAT_DURABLE_SECRET_ACCESS_KEY: s3,
      AAAS_UAT_DURABLE_SESSION_TOKEN: SESSION_TOKEN,
    },
    durableKind: 'dir',
    log,
  })
}

/** Runs with `docker` resolved through `path` only: the driver passes the environment of this process to its child. */
async function withDockerOn<T>(path: string, run: () => T | Promise<T>): Promise<T> {
  process.env.PATH = path
  try {
    return await run()
  } finally {
    process.env.PATH = originalPath
  }
}

async function thrownBy(run: () => unknown | Promise<unknown>): Promise<Error> {
  try {
    await run()
  } catch (error) {
    return error as Error
  }
  return assert.fail('the driver returned instead of failing')
}

/** A check that waits on the driver fails by name in seconds, instead of stalling until the driver's own deadline. */
async function within<T>(run: Promise<T>, ms: number, what: string): Promise<T> {
  let timer: NodeJS.Timeout | undefined
  try {
    return await Promise.race([run, new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error(`still waiting after ${ms} ms: ${what}`)), ms)
    })])
  } finally {
    if (timer !== undefined) clearTimeout(timer)
  }
}

function assertNoSecret(text: string, what: string): void {
  for (const secret of EVERY_SECRET) {
    assert.ok(!text.includes(secret), `${what} carries ${secret.slice(0, 12)}…: ${text.slice(0, 400)}`)
  }
}

const checks: Array<{ name: string; run: () => void | Promise<void> }> = [
  {
    name: 'command: a spawn failure prints the variables by name with <redacted>, and the rest of the command unchanged',
    run: async () => {
      const error = await withDockerOn(emptyDir, () => thrownBy(() => driver().helper(['probe'], { HELPER_API_KEY: PER_CALL_KEY })))
      assert.match(error.message, /could not run/, 'this is the spawn-failure path')
      assertNoSecret(error.message, 'the spawn-failure message')
      assertNoSecret(error.stack ?? '', 'the spawn-failure stack')
      for (const name of ['AAAS_UAT_MYSQL_PASSWORD', 'AAAS_UAT_MYSQL_DBA_PASSWORD', 'AAAS_UAT_DURABLE_SECRET_ACCESS_KEY', 'AAAS_UAT_DURABLE_ACCESS_KEY_ID', 'HELPER_API_KEY']) {
        assert.ok(error.message.includes(`-e ${name}=${REDACTED}`), `${name} is named and redacted: ${error.message}`)
      }
      // The rest of the command is what makes the failure diagnosable, and it is untouched.
      assert.ok(error.message.includes('-e AAAS_UAT_MYSQL_USER=gotry_app'), 'a variable that is no credential stays readable')
      assert.ok(error.message.includes(`--network ${RUN_ID}_uat`), 'the network stays readable')
      assert.ok(error.message.includes('/app/ts/scripts/aaas-uat-verifier.ts probe'), 'the helper and its argument stay readable')
    },
  },
  {
    name: 'child output: a bare password in stderr, and a variable the driver was never told, come back redacted',
    run: async () => {
      const result = await withDockerOn(binDir, () => driver().helper(['probe'], { HELPER_API_KEY: PER_CALL_KEY }))
      assert.equal(result.status, 7, 'the stand-in failed as it was written to')
      assertNoSecret(result.stdout, 'the stdout of the child')
      assertNoSecret(result.stderr, 'the stderr of the child')
      assert.ok(result.stderr.includes(`refused the key ${REDACTED}`), 'a value only this call was given is redacted where the child printed it bare')
      assert.ok(result.stdout.includes(`-e AAAS_UAT_MYSQL_PASSWORD=${REDACTED}`), 'the echoed command is redacted by name')
      assert.ok(result.stderr.includes(`using password: ${REDACTED}`), 'the bare password is redacted by value')
      assert.ok(result.stderr.includes(`VENDOR_API_TOKEN=${REDACTED}`), 'a variable the driver never held is redacted by name')
      assert.ok(result.stdout.includes(`--network ${RUN_ID}_uat`), 'the rest of the echoed command is untouched')
    },
  },
  {
    name: 'exception: a non-zero exit throws with the command and the stderr summary, and neither carries a secret',
    run: async () => {
      const error = await withDockerOn(binDir, () => thrownBy(() => driver().start('r1')))
      assert.match(error.message, new RegExp(`docker start ${RUN_ID}-r1 failed with exit 7`), 'this is the non-zero-exit path')
      assertNoSecret(error.message, 'the non-zero-exit message')
      assertNoSecret(error.stack ?? '', 'the non-zero-exit stack')
      assert.ok(error.message.includes(`using password: ${REDACTED}`), 'the stderr summary is redacted')
    },
  },
  {
    name: 'exception: a value the driver holds is redacted in a command it formats itself, not only in what a child printed',
    run: async () => {
      // The command is formatted by the driver, so nothing upstream has redacted it: a name of a container or of an
      // image that happens to carry a credential the driver holds still must not reach the message.
      const runId = `${RUN_ID}-${ROOT_PASSWORD}`
      const error = await withDockerOn(binDir, () => thrownBy(() => driver(undefined, runId).start('r1')))
      assert.match(error.message, /docker start .*-r1 failed with exit 7/, 'this is the non-zero-exit path, on the name the driver was given')
      assert.ok(error.message.includes(`${REDACTED}-r1 failed with exit 7`), `the container name is redacted: ${error.message}`)
      assert.ok(error.message.includes('docker start'), 'the rest of the command stays readable')
      assertNoSecret(error.message, 'the message of a command the driver formatted')
      assertNoSecret(error.stack ?? '', 'the stack of a command the driver formatted')

      // The same holds for what the driver says about itself: the build note names the image.
      const lines: string[] = []
      process.env.FAKE_DOCKER_MODE = 'build'
      const build = await withDockerOn(binDir, () => driver(line => lines.push(line), runId, `aaas-uat-replica:${ROOT_PASSWORD}`).up().then(() => null, (error: Error) => error))
      assert.ok(build instanceof Error, 'a failing build fails')
      assert.equal(lines.length, 1, 'the build was announced once')
      assert.match(lines[0], /building aaas-uat-replica:.* for linux\/arm64/, 'the log line is the driver\'s own')
      assert.ok(lines[0].includes(`aaas-uat-replica:${REDACTED}`), `the image name is redacted in the log line: ${lines[0]}`)
      assertNoSecret(lines.join('\n'), 'the log lines')
      assertNoSecret((build as Error).message, 'the build message')
    },
  },
  {
    name: 'precheck: a missing base image and a failed build fail without a secret, and so does every log line',
    run: async () => {
      const lines: string[] = []
      process.env.FAKE_DOCKER_MODE = 'no-base-image'
      const precheck = await withDockerOn(binDir, () => driver(line => lines.push(line)).up().then(() => null, (error: Error) => error))
      assert.ok(precheck instanceof Error, 'a host without the base image fails')
      assert.match((precheck as Error).message, /the base image node:24\.20\.0-bookworm is not on this host/, 'this is the precheck path')
      assertNoSecret((precheck as Error).message, 'the precheck message')
      assert.equal(lines.length, 0, 'nothing was logged before the precheck failed')

      process.env.FAKE_DOCKER_MODE = 'build'
      const build = await withDockerOn(binDir, () => driver(line => lines.push(line)).up().then(() => null, (error: Error) => error))
      assert.ok(build instanceof Error, 'a failing build fails')
      assert.match((build as Error).message, /docker build --platform linux\/arm64 -t aaas-uat-replica:local .* failed with exit 7/, 'this is the build path')
      assertNoSecret((build as Error).message, 'the build message')
      assert.equal(lines.length, 1, 'the build was announced once')
      assert.match(lines[0], /building aaas-uat-replica:local for linux\/arm64/, 'the log line is the driver\'s own')
      assertNoSecret(lines.join('\n'), 'the log lines')
    },
  },
  {
    name: 'parsed probes: credentials that are the very words a probe answers with do not change what the driver decides',
    run: async () => {
      // The driver acts on what a probe answers (`true`, `healthy`, `linux/arm64`) and never reports it. A credential
      // that happens to be one of those words must not turn a running container into a stopped one.
      const lines: string[] = []
      process.env.FAKE_DOCKER_MODE = 'probe'
      const colliding = driver(line => lines.push(line), RUN_ID, 'aaas-uat-replica:local', { app: 'true', root: 'healthy', s3: 'linux/arm64' })
      assert.equal(await withDockerOn(binDir, () => colliding.isRunning('r1')), true, 'isRunning still reads true')
      const failure = await withDockerOn(binDir, () => within(colliding.up().then(() => null, (error: Error) => error), 10_000, 'the driver has not got past the health check, which answers "healthy"'))
      assert.ok(failure instanceof Error, 'the run failed where the stand-in makes it fail')
      assert.match((failure as Error).message, /^applying the lease schema failed with exit 7: schema: refused$/, 'the driver got past the health check, which answers "healthy"')
      const buildArgs = readFileSync(buildArgsFile, 'utf8')
      assert.ok(buildArgs.includes('--platform linux/arm64'), `the platform it parsed reached the build: ${buildArgs}`)
      // The same value is redacted where it is reported.
      assert.equal(lines.length, 1, 'the build was announced once')
      assert.ok(lines[0].startsWith('building aaas-uat-replica:local for'), `the log line is the driver's own: ${lines[0]}`)
      assert.ok(!lines[0].includes('linux/arm64') && lines[0].includes(REDACTED), `a reported value is redacted even when a probe parsed it: ${lines[0]}`)
    },
  },
  {
    name: 'readLog: a replica log without a credential comes back byte for byte, and a copy that fails still gives nothing',
    run: async () => {
      // Escapes, a space after a colon, number shapes JSON.parse would normalize, an integer-like key, non-ASCII, a
      // CRLF and a torn last line: none of it is a credential, so none of it may move.
      const log = [
        '{"t":"start","pid":4242,"durableStore":"dir","boundary":"Single-host container topology: this run is NOT the acceptance evidence","replica":"redaction-check-r1","wall":1735300000000}',
        '{"t":"open","tenant":"a","epoch":1,"from":"fresh","replica":"redaction-check-r1","wall":1735300000100}',
        '{"t":"open-failed","tenant":"b","code":"quote \\" slash \\\\ newline \\n tab \\t u \\u00e9","replica":"redaction-check-r1","wall":1735300000200}',
        '{"t": "ack", "tenant": "a", "epoch": 1, "n": 2, "at": 1.0, "wall": 1e3, "big": 12345678901234567890, "replica": "redaction-check-r1"}',
        '{"0":"an integer-like key","t":"ack","note":"中文 · naïve","replica":"redaction-check-r1","wall":1735300000300}',
        '{"t":"refused","tenant":"b","epoch":2,"n":5,"code":"GOTRY_TENANT_FENCED","replica":"redaction-check-r1","wall":1735300000400}\r',
        '{"t":"snap-failed","tenant":"a","epoch":1,"code":"GOTRY_TENANT_DURABLE_STORE_UNAVAILABLE","replica":"redaction-check-r1","wall":1735300000500}',
        '{"t":"closed","failed":false,"replica":"redaction-check-r1","wall":1735300000600}',
        '{"t":"ack","tenant":"a","epoch":1,"n":9,"at":1735300000',
      ].join('\n')
      process.env.FAKE_DOCKER_MODE = 'log'
      process.env.FAKE_DOCKER_LOG = log
      const returned = await withDockerOn(binDir, () => driver().readLog('r1'))
      assert.equal(returned, log, 'the log is returned byte for byte')
      assert.equal(Buffer.compare(Buffer.from(returned, 'utf8'), Buffer.from(log, 'utf8')), 0, 'the bytes are the bytes')
      assert.equal(await withDockerOn(binDir, () => driver().readLog('mysql')), '', 'the lease store writes no log')
      process.env.FAKE_DOCKER_MODE = 'fail'
      assert.equal(await withDockerOn(binDir, () => driver().readLog('r1')), '', 'a copy that fails gives nothing, as before')
    },
  },
  {
    name: 'readLog: a log that carries a credential comes back redacted, every line is still the JSON it was, and the structure is never rewritten',
    run: async () => {
      const replica = `${RUN_ID}-r1`
      const base = { tenant: 'b', epoch: 0, replica, wall: 1735300000100 }
      const written = [
        { ...base, t: 'open-failed', code: `Error: Access denied for user 'gotry_app' (using password: ${APP_PASSWORD})` },
        { ...base, t: 'open-failed', code: 'AAAS_UAT_MYSQL_PASSWORD=hunter2-the-driver-was-never-told' },
        { ...base, t: 'snap-failed', code: `GOTRY_TENANT_DURABLE_STORE_UNAVAILABLE: s3 said ${S3_SECRET}` },
        { ...base, t: 'close-failed', code: `VENDOR_API_TOKEN=${VENDOR_TOKEN}` },
        { ...base, t: 'open-failed', code: `session ${SESSION_TOKEN} expired` },
        { ...base, t: 'open-failed', code: `key ${ACCESS_KEY_ID} refused` },
      ]
      const expected = [
        { ...base, t: 'open-failed', code: `Error: Access denied for user 'gotry_app' (using password: ${REDACTED})` },
        { ...base, t: 'open-failed', code: `AAAS_UAT_MYSQL_PASSWORD=${REDACTED}` },
        { ...base, t: 'snap-failed', code: `GOTRY_TENANT_DURABLE_STORE_UNAVAILABLE: s3 said ${REDACTED}` },
        { ...base, t: 'close-failed', code: `VENDOR_API_TOKEN=${REDACTED}` },
        { ...base, t: 'open-failed', code: `session ${REDACTED} expired` },
        { ...base, t: 'open-failed', code: `key ${REDACTED} refused` },
      ]
      const torn = `{"t":"open-failed","tenant":"b","epoch":0,"replica":"${replica}","code":"AAAS_UAT_MYSQL_PASSWORD=hunter2-torn`
      const log = `${written.map(entry => JSON.stringify(entry)).join('\n')}\n${torn}`
      process.env.FAKE_DOCKER_MODE = 'log'
      process.env.FAKE_DOCKER_LOG = log
      const returned = await withDockerOn(binDir, () => driver().readLog('r1'))
      assertNoSecret(returned, 'the log readLog returned')
      for (const unknown of ['hunter2-the-driver-was-never-told', 'hunter2-torn']) {
        assert.ok(!returned.includes(unknown), `a value only the name rule knows is gone: ${unknown}`)
      }
      const lines = returned.split('\n')
      assert.equal(lines.length, written.length + 1, 'no line was added or lost')
      lines.slice(0, written.length).forEach((line, index) => {
        assert.deepEqual(JSON.parse(line), expected[index], `line ${index} is the entry it was, with the credential redacted`)
      })
      // The torn last line was unparseable before and is unparseable still; it is redacted as text.
      assert.equal(lines[written.length], `${torn.slice(0, torn.indexOf('hunter2-torn'))}${REDACTED}`)
      assert.throws(() => JSON.parse(lines[written.length]), 'the torn line is still torn')

      // A credential that a JSON string escapes (it holds a quote) is redacted by the same value rule, once decoded.
      const quoted = 'fake-"quoted"-s3-secret'
      const escapedLine = JSON.stringify({ ...base, t: 'open-failed', code: `s3 said ${quoted}` })
      assert.ok(escapedLine.includes('fake-\\"quoted\\"-s3-secret'), 'the fixture holds the escaped form, not the value')
      process.env.FAKE_DOCKER_LOG = escapedLine
      const escapedBack = await withDockerOn(binDir, () => driver(undefined, RUN_ID, 'aaas-uat-replica:local', { s3: quoted }).readLog('r1'))
      assert.ok(!escapedBack.includes(quoted) && !escapedBack.includes('fake-\\"quoted\\"-s3-secret'), `the escaped form is gone too: ${escapedBack}`)
      assert.deepEqual(JSON.parse(escapedBack), { ...base, t: 'open-failed', code: `s3 said ${REDACTED}` })

      // The boundary: a credential that coincides with a number or with the structure of a line is not replaced.
      // Rewriting either would make the line unparseable, and the orchestrator drops a line it cannot parse.
      const numbers = '{"t":"ack","tenant":"a","epoch":1,"n":1,"at":1735300000100,"replica":"redaction-check-r1","wall":1735300000101}'
      process.env.FAKE_DOCKER_LOG = numbers
      const untouched = await withDockerOn(binDir, () => driver(undefined, RUN_ID, 'aaas-uat-replica:local', { app: '1735', root: ',' }).readLog('r1'))
      assert.equal(untouched, numbers, 'a credential that is a number or a structural token of a line is left as the log wrote it')
      assert.deepEqual(JSON.parse(untouched).wall, 1735300000101, 'the line still parses to what it was')
    },
  },
  {
    name: 'rules: names are matched whatever the case, values are matched wherever they are, and the rest is readable',
    run: async () => {
      for (const name of ['MYSQL_PASSWORD', 'db_secret', 'X_TOKEN', 'API_KEY', 'aws_credential', 'MyPassword']) {
        assert.ok(isSecretName(name), `${name} names a credential`)
      }
      for (const name of ['MYSQL_USER', 'AAAS_UAT_DURABLE_KIND', 'RUN_ID', 'REPLICA_IMAGE']) {
        assert.ok(!isSecretName(name), `${name} names no credential`)
      }
      // by name: bare, quoted, nested in another assignment, and a value the driver does not hold
      assert.equal(redactSecrets('AAAS_UAT_MYSQL_PASSWORD=hunter2', []), `AAAS_UAT_MYSQL_PASSWORD=${REDACTED}`)
      assert.equal(redactSecrets('db_secret="hunter 2"', []), `db_secret=${REDACTED}`)
      assert.equal(redactSecrets("TOKEN='a b'", []), `TOKEN=${REDACTED}`)
      assert.equal(redactSecrets('FOO=AAAS_UAT_MYSQL_PASSWORD=hunter2', []), `FOO=AAAS_UAT_MYSQL_PASSWORD=${REDACTED}`)
      assert.equal(redactSecrets('mysql://gotry_app@mysql:3306/gotry_uat', []), 'mysql://gotry_app@mysql:3306/gotry_uat')
      assert.equal(redactSecrets('AAAS_UAT_MYSQL_USER=gotry_app MYSQL_DATABASE=gotry_uat', []), 'AAAS_UAT_MYSQL_USER=gotry_app MYSQL_DATABASE=gotry_uat')
      assert.equal(redactSecrets('MYSQL_PASSWORD=', []), 'MYSQL_PASSWORD=', 'an empty value is nothing to hide')
      assert.equal(redactSecrets('MYSQL_PASSWORD= hunter2', []), `MYSQL_PASSWORD=${REDACTED}`, 'a space after the = is still the value')
      assert.equal(redactSecrets('MYSQL_PASSWORD=  "hunter 2" tail', []), `MYSQL_PASSWORD=${REDACTED} tail`, 'a quoted value after a space is the whole value')
      assert.equal(redactSecrets('MYSQL_PASSWORD=   ', []), 'MYSQL_PASSWORD=   ', 'nothing but spaces is no value')
      assert.equal(redactSecrets('X=hunter2 MYSQL_PASSWORD=hunter2', ['hunter2']), `X=${REDACTED} MYSQL_PASSWORD=${REDACTED}`, 'the value rule runs first, so no order of the two rules can leave a tail')
      // by value: a substring of four characters or more, a whole token below that, longest first
      assert.equal(redactSecrets('Access denied (using password: hunter2xyz)', ['hunter2xyz']), `Access denied (using password: ${REDACTED})`)
      assert.equal(redactSecrets('abcdef and abc', ['abc', 'abcdef']), `${REDACTED} and ${REDACTED}`, 'the longer value is not cut into a tail')
      assert.equal(redactSecrets('fake-pw-extended and fake-pw', ['fake-pw', 'fake-pw-extended']), `${REDACTED} and ${REDACTED}`, 'a longer value is replaced whole, whatever order the values come in')
      assert.equal(redactSecrets('fake-pw-extended', ['fake-pw-extended', 'fake-pw']), REDACTED, 'the order the values are given in does not matter')
      assert.equal(redactSecrets('xabcx abc', ['abc']), `xabcx ${REDACTED}`, 'a short value is only replaced where it stands alone')
      assert.equal(redactSecrets('x a+b*c y', ['a+b*c']), `x ${REDACTED} y`, 'a value is a literal, not a pattern')
      assert.equal(redactSecrets('a b', ['', ' ']), 'a b', 'a value that is no text is not replaced')
      // redacting what is redacted changes nothing
      const once = redactSecrets('AAAS_UAT_MYSQL_PASSWORD=hunter2xyz tail', ['hunter2xyz'])
      assert.equal(once, `AAAS_UAT_MYSQL_PASSWORD=${REDACTED} tail`)
      assert.equal(redactSecrets(once, ['hunter2xyz']), once)
      assert.equal(redactSecrets(once, ['red']), once, 'a secret that happens to be a word of the placeholder does not break it')
    },
  },
  {
    name: 'ssh driver: the shared function removes everything its own value rule removed, and what that rule could not',
    run: async () => {
      // The ssh driver's rule, as aaas-uat-ssh-host-driver.ts (PR #736) states it: these four variables, four
      // characters or longer, replaced in everything it prints.
      const sshVariables = ['AAAS_UAT_MYSQL_PASSWORD', 'AAAS_UAT_MYSQL_DBA_PASSWORD', 'AAAS_UAT_DURABLE_SECRET_ACCESS_KEY', 'AAAS_UAT_DURABLE_SESSION_TOKEN']
      const sshEnvironment: Record<string, string> = {
        AAAS_UAT_MYSQL_PASSWORD: APP_PASSWORD,
        AAAS_UAT_MYSQL_DBA_PASSWORD: ROOT_PASSWORD,
        AAAS_UAT_DURABLE_SECRET_ACCESS_KEY: S3_SECRET,
        AAAS_UAT_DURABLE_SESSION_TOKEN: SESSION_TOKEN,
        AAAS_UAT_DURABLE_ACCESS_KEY_ID: ACCESS_KEY_ID,
      }
      const sshSecrets = sshVariables.map(name => sshEnvironment[name]).filter(value => value.length >= 4)
      assert.equal(sshSecrets.length, 4, 'the ssh driver holds all four')
      // The shapes it redacts: a child's stdout and stderr verbatim, the tail of a detail, a log line, a command.
      const shapes = [
        `mysql: Access denied for user 'gotry_app' (using password: ${APP_PASSWORD})`,
        `... the last lines of a failed step with ${ROOT_PASSWORD} in them`,
        `starting the node with ${S3_SECRET}`,
        `docker run --rm -e AAAS_UAT_MYSQL_PASSWORD=${APP_PASSWORD} node`,
        `Error: the forwarder refused ${SESSION_TOKEN}`,
      ]
      for (const shape of shapes) {
        const bySshRule = redactSecrets(shape, sshSecrets)
        assertNoSecret(bySshRule, 'a shape of the ssh driver, through the shared function with its own list')
        assert.ok(bySshRule.includes(REDACTED), 'something was redacted')
        assertNoSecret(redactSecrets(shape, secretValuesOf(sshEnvironment)), 'the same shape through the list the shared rule derives')
      }
      // What a value rule alone cannot do: a value it was never given, and a value too short to be replaced blindly.
      assert.equal(redactSecrets(`VENDOR_API_TOKEN=${VENDOR_TOKEN}`, sshSecrets), `VENDOR_API_TOKEN=${REDACTED}`)
      assert.equal(redactSecrets('AAAS_UAT_MYSQL_PASSWORD=abc', sshSecrets), `AAAS_UAT_MYSQL_PASSWORD=${REDACTED}`)
      for (const name of sshVariables) {
        assert.ok(isSecretName(name), `${name} is named by the shared rule`)
      }
      // Once the ssh driver is on this branch, it has to go through the one implementation.
      const sshDriver = join(SCRIPTS_DIR, 'aaas-uat-ssh-host-driver.ts')
      if (existsSync(sshDriver)) {
        assert.match(readFileSync(sshDriver, 'utf8'), /from '\.\/aaas-uat-redaction\.ts'/, 'the ssh driver redacts through the shared module')
      } else {
        console.log('     note: aaas-uat-ssh-host-driver.ts is not on this branch (PR #736); the assertions above ran against the shared function with its secret list')
      }
    },
  },
]

let failed = 0
try {
  // `withDockerOn` points PATH at a directory of its own; the stand-in is the only thing in `binDir`.
  mkdirSync(binDir)
  mkdirSync(emptyDir)
  writeFileSync(join(binDir, 'docker'), FAKE_DOCKER, { mode: 0o755 })
  chmodSync(join(binDir, 'docker'), 0o755)
  process.env.FAKE_APP_PASSWORD = APP_PASSWORD
  process.env.FAKE_VENDOR_TOKEN = VENDOR_TOKEN
  process.env.FAKE_PER_CALL_KEY = PER_CALL_KEY
  process.env.FAKE_DOCKER_MODE = 'fail'
  process.env.FAKE_DOCKER_ARGS_FILE = buildArgsFile
  for (const check of checks) {
    try {
      await check.run()
      console.log(`ok   ${check.name}`)
    } catch (error) {
      failed += 1
      console.error(`FAIL ${check.name}\n     ${(error as Error).message.split('\n').join('\n     ')}`)
    }
  }
} finally {
  process.env.PATH = originalPath
  if (originalMode === undefined) delete process.env.FAKE_DOCKER_MODE
  else process.env.FAKE_DOCKER_MODE = originalMode
  delete process.env.FAKE_APP_PASSWORD
  delete process.env.FAKE_VENDOR_TOKEN
  delete process.env.FAKE_PER_CALL_KEY
  delete process.env.FAKE_DOCKER_ARGS_FILE
  delete process.env.FAKE_DOCKER_LOG
  rmSync(scratch, { recursive: true, force: true })
}
console.log(failed === 0 ? `CREDENTIAL REDACTION: ${checks.length} checks green` : `CREDENTIAL REDACTION: ${failed} of ${checks.length} checks failed`)
process.exitCode = failed === 0 ? 0 : 1
// A failed check may leave the driver's own wait running; the verdict is already printed, so it must not hold the exit.
if (failed > 0) process.exit(1)
