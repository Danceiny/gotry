/** Production executable proof for the standalone Booking Copilot server. */

import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { until, within } from './busy-machine-helper.ts'

const root = resolve(import.meta.dirname, '../..')
const packageJson = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'))
assert.equal(packageJson.bin?.['gotry-booking-copilot'], 'bin/gotry-booking-copilot.js')

const build = spawnSync(process.execPath, ['scripts/build-dist.mjs'], {
  cwd: root,
  encoding: 'utf8',
})
assert.equal(build.status, 0, build.stderr || build.stdout)

const bin = join(root, 'bin/gotry-booking-copilot.js')
const missingKey = spawnSync(process.execPath, [bin], {
  cwd: root,
  env: { PATH: process.env.PATH },
  encoding: 'utf8',
})
assert.equal(missingKey.status, 1)
assert.match(missingKey.stderr, /booking_copilot_api_key_required/)

// Whoever reads that a service listens may stop it at once, so it has to be able to stop in order by then. One SIGTERM comes
// while the service writes the line, which leaves no time in between on any machine, and one from a reader of the line.
const signalWhileAnnouncing = pathToFileURL(join(import.meta.dirname, 'fixtures/sigterm-while-announcing.mjs')).href
const bookingCopilot = /listening on http:\/\/127\.0\.0\.1:\d+\/a2a\/booking-copilot\/turn/
const backend = /listening on http:\/\/127\.0\.0\.1:\d+; modules=booking-copilot,/

async function proveOrderlyStop(entry: string, how: readonly string[], announcement: RegExp, moment: 'while it says that it listens' | 'after it said that it listens'): Promise<void> {
  const stateRoot = mkdtempSync(join(tmpdir(), 'gotry-booking-bin-'))
  const child = spawn(process.execPath, [...how, join(root, entry)], {
    cwd: root,
    env: {
      PATH: process.env.PATH,
      HOME: stateRoot,
      GOTRY_BOOKING_COPILOT_API_KEY: 'fixture-bff-key',
      GOTRY_BOOKING_COPILOT_STATE_ROOT: stateRoot,
      GOTRY_BOOKING_COPILOT_HOST: '127.0.0.1',
      GOTRY_BOOKING_COPILOT_PORT: '0',
      GOTRY_BACKEND_STATE_ROOT: stateRoot,
      GOTRY_BACKEND_EVIDENCE_DIR: join(stateRoot, 'evidence'),
      GOTRY_BACKEND_SESSION_API_KEY: 'fixture-session-key',
      GOTRY_BACKEND_BOOKING_API_KEY: 'fixture-booking-key',
      GOTRY_BACKEND_HOST: '127.0.0.1',
      GOTRY_BACKEND_PORT: '0',
      DEEPSEEK_API_KEY: 'fixture-model-key',
      ...(moment.startsWith('while') ? { NODE_OPTIONS: `--import=${signalWhileAnnouncing}` } : {}),
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  try {
    let stderr = ''
    child.stderr.setEncoding('utf8')
    child.stderr.on('data', (chunk: string) => { stderr += chunk })
    const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolveExit) => {
      child.once('exit', (code, signal) => resolveExit({ code, signal }))
    })
    if (moment.startsWith('after')) {
      await until(() => announcement.test(stderr) || child.exitCode !== null || child.signalCode !== null, `${entry} to listen`, 10_000)
      child.kill('SIGTERM')
    }
    const exit = await within(exited, `the end of ${entry}, sent SIGTERM ${moment}`)
    assert.deepEqual(exit, { code: 0, signal: null }, `${entry}: graceful shutdown failed, sent SIGTERM ${moment}: ${stderr}`)
    await until(() => announcement.test(stderr), `the line in which ${entry} says that it listens`)
    assert.ok(!/fixture-(bff|session|booking|model)-key/.test(stderr), `${entry} writes none of its keys`)
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL')
    rmSync(stateRoot, { recursive: true, force: true })
  }
}

await proveOrderlyStop('bin/gotry-booking-copilot.js', [], bookingCopilot, 'while it says that it listens')
await proveOrderlyStop('bin/gotry-booking-copilot.js', [], bookingCopilot, 'after it said that it listens')
await proveOrderlyStop('bin/gotry-backend.js', [], backend, 'while it says that it listens')
// The sources get the loader of this process: the `tsx` command would take the signal in their place.
await proveOrderlyStop('ts/src/booking-surface/startup.ts', process.execArgv, bookingCopilot, 'while it says that it listens')
await proveOrderlyStop('ts/src/gotry-backend.ts', process.execArgv, backend, 'while it says that it listens')

console.log('BOOKING COPILOT BIN PROOF: startup failure/listen/SIGTERM lifecycle OK, and the backend and both TypeScript entry points stop in order too')
