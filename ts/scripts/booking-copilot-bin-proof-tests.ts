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

// Whoever reads that the bin listens may stop it at once, so it has to be able to stop in order by then. One SIGTERM comes
// while the bin writes the line, which leaves no time in between on any machine, and one from a reader of the line.
const announcement = /listening on http:\/\/127\.0\.0\.1:\d+\/a2a\/booking-copilot\/turn/
const signalWhileAnnouncing = pathToFileURL(join(import.meta.dirname, 'fixtures/sigterm-while-announcing.mjs')).href
for (const moment of ['while it says that it listens', 'after it said that it listens']) {
  const stateRoot = mkdtempSync(join(tmpdir(), 'gotry-booking-bin-'))
  const child = spawn(process.execPath, [bin], {
    cwd: root,
    env: {
      PATH: process.env.PATH,
      GOTRY_BOOKING_COPILOT_API_KEY: 'fixture-bff-key',
      GOTRY_BOOKING_COPILOT_STATE_ROOT: stateRoot,
      GOTRY_BOOKING_COPILOT_HOST: '127.0.0.1',
      GOTRY_BOOKING_COPILOT_PORT: '0',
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
      await until(() => announcement.test(stderr) || child.exitCode !== null || child.signalCode !== null, 'the booking copilot bin to listen')
      child.kill('SIGTERM')
    }
    const exit = await within(exited, `the end of the booking copilot bin, sent SIGTERM ${moment}`)
    assert.deepEqual(exit, { code: 0, signal: null }, `graceful shutdown failed, sent SIGTERM ${moment}: ${stderr}`)
    await until(() => announcement.test(stderr), 'the line that says that the bin listens')
    assert.ok(!stderr.includes('fixture-bff-key'))
    assert.ok(!stderr.includes('fixture-model-key'))
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL')
    rmSync(stateRoot, { recursive: true, force: true })
  }
}

console.log('BOOKING COPILOT BIN PROOF: startup failure/listen/SIGTERM lifecycle OK')
