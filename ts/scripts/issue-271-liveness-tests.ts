/**
 * Maintained installed-dsh liveness proof for issue #271.
 *
 * Each case is an external bounded parent of a real Node24 dsh package child,
 * with a fresh private HOME/DSH_HOME/state directory. The dsh fixture starts a
 * real descendant so a direct-child-only cleanup cannot pass. No model,
 * provider, Chrome session, credential, or shared GoTry state is used.
 */
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { createRequire } from 'node:module'
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { Context } from '@deepseek-ai/cordis'
import { LocalSubprocessRuntime } from '@deepseek-ai/dsh-subprocess-local'
import { recordIncident, resolveIncidentsPath } from '../capabilities/incident-log.ts'
import {
  PROCESS_LIVENESS_BOUNDS,
  isOwnedProcessGroupEmpty,
  spawnOwnedChild,
  terminateOwnedChild,
} from '../../bin/gotry-process-liveness.js'
import { assertPrompt, HANG_GUARD_MS, until, untilFile, untilGone, within } from './busy-machine-helper.ts'

const require = createRequire(import.meta.url)
const dshBin = require.resolve('@deepseek-ai/dsh/lib/bin.js')
const dshVersion = JSON.parse(readFileSync(require.resolve('@deepseek-ai/dsh/package.json'), 'utf8')).version
const repoRoot = fileURLToPath(new URL('../../', import.meta.url))
const node24 = process.execPath
/** What a real dsh may take on an idle machine until it is where a case needs it. */
const START_MS = 8_000
/** What a real dsh may take to end on an idle machine once it is told to. */
const DSH_END_MS = 2_000
/** What a cleanup may take on an idle machine when everything it ends obeys TERM: it is over once that is gone. */
const OBEYED_CLEANUP_MS = 300
/** The same when a descendant has to be killed: the 5 s of TERM grace, the second in which the KILL is awaited, and the exits. */
const RESISTED_CLEANUP_MS = 7_000
/**
 * The bounds of the cleanups that this file asks for itself, all of them of processes that obey TERM. The grace outlasts
 * the hang guard, so a cleanup that sits it out, instead of ending once everything is gone, is a hang on any machine.
 */
const LONG_GRACE_BOUNDS = { ...PROCESS_LIVENESS_BOUNDS, termGraceMs: 2 * HANG_GUARD_MS }

assert.equal(dshVersion, '0.3.0-rc.4', 'proof must run against the lock-selected installed dsh package')

type CloseOutcome = { code: number | null; signal: NodeJS.Signals | null; at: number; error?: string }

function privateEnv(root: string): NodeJS.ProcessEnv {
  return {
    PATH: process.env.PATH,
    HOME: root,
    DSH_HOME: join(root, 'dsh-home'),
    TMPDIR: root,
    TEMP: root,
    TMP: root,
    NODE_OPTIONS: `--import=${pathToFileURL(join(repoRoot, 'scripts', 'doctor-test-isolation.mjs')).href}`,
    GOTRY_TEST_DOCTOR_PORT: '0',
  }
}

/**
 * How a child ends. To be called when it is started: a `close` that nobody listened for does not come again. If a case
 * fails before its child has ended, the child's group goes with this process: its grace is too long to end it.
 */
function closeOf(child: ReturnType<typeof spawn>): Promise<CloseOutcome> {
  process.once('exit', () => { if (!ended(child)) forceKillGroup(child.pid ?? null) })
  return new Promise((resolve) => {
    child.once('close', (code, signal) => resolve({ code, signal, at: Date.now() }))
    child.once('error', (error) => resolve({ code: null, signal: null, at: Date.now(), error: error instanceof Error ? error.message : String(error) }))
  })
}

function ended(child: ReturnType<typeof spawn>): boolean {
  return child.exitCode !== null || child.signalCode !== null
}

function pidAlive(pid: number): boolean {
  try { process.kill(pid, 0); return true } catch { return false }
}

function incidentLines(stateRoot: string): string[] {
  const path = resolveIncidentsPath(stateRoot)
  if (!existsSync(path)) return []
  return readFileSync(path, 'utf8').trim().split(/\r?\n/).filter(Boolean)
}

function writeFailureFixture(root: string, name: 'child-crash' | 'rejected-promise', marker: string, pidFile: string): string {
  const trigger = name === 'child-crash'
    ? "throw new Error('issue271-child-crash')"
    : "Promise.reject(new Error('issue271-rejected-promise'))"
  const plugin = join(root, `${name}.mjs`)
  writeFileSync(plugin, [
    "import { spawn } from 'node:child_process'",
    "import { writeFileSync } from 'node:fs'",
    `export const name = 'issue271-${name}'`,
    'export const inject = []',
    'export function apply() {',
    `  const descendant = spawn(process.execPath, ['-e', 'setInterval(() => {}, 60000)'], { stdio: 'ignore' })`,
    `  writeFileSync(${JSON.stringify(pidFile)}, String(descendant.pid))`,
    `  setTimeout(() => writeFileSync(${JSON.stringify(marker)}, 'unsafe-continuation'), 250)`,
    `  ${trigger}`,
    '}',
    '',
  ].join('\n'))
  const patch = join(root, `${name}.patch.yml`)
  writeFileSync(patch, `- insert:\n    - id: issue271-${name}\n      name: '${plugin}'\n`)
  return patch
}

async function runDshFailureCase(name: 'child-crash' | 'rejected-promise'): Promise<Record<string, unknown>> {
  const root = mkdtempSync(join(tmpdir(), `gotry-271-${name}-`))
  const marker = join(root, 'unsafe.marker')
  const pidFile = join(root, 'descendant.pid')
  const patch = writeFailureFixture(root, name, marker, pidFile)
  const owned = spawnOwnedChild(node24, [dshBin, '--profile', 'sdk-minimal', '--patch', patch], {
    cwd: root,
    env: privateEnv(root),
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  const closed = closeOf(owned.child)
  let stderr = ''
  owned.child.stderr?.setEncoding('utf8')
  owned.child.stderr?.on('data', (chunk: string | Buffer) => { stderr += chunk.toString() })
  // 0.2.0-rc.2 起可选插件 apply 失败是 fail-soft:宿主保持存活,错误留在 stderr
  // (`dsh: warning: N entry did not activate` + 插件错误栈),由宿主的监督者
  // (spawnOwnedChild 的进程组)负责清收;0.1.5-rc.1 是 fail-loud 自行 exit 1。
  // 两条路径都证明同一契约:错误有 stderr 证据 + 受控树被完整清收,不假设宿主必须自尽。
  const evidencePattern = new RegExp(`issue271-${name.replace('-', '[- ]')}`)
  let closeOutcome: CloseOutcome | undefined
  void closed.then((outcome) => { closeOutcome = outcome })
  await until(() => evidencePattern.test(stderr) || closeOutcome !== undefined, `${name} to leave its evidence on stderr or to exit`, START_MS)
  const selfExit = closeOutcome as CloseOutcome | undefined
  const sawEvidence = evidencePattern.test(stderr)
  const cleanup = await within(terminateOwnedChild({ child: owned.child, groupPid: owned.groupPid, ...LONG_GRACE_BOUNDS }), `${name}: the cleanup of the dsh child`, DSH_END_MS)
  const finalOutcome = await within(closed, `${name}: the close of the dsh child after its cleanup`, DSH_END_MS)
  const descendantPid = Number(await untilFile(pidFile, 'the pid of the descendant'))
  if (selfExit && !sawEvidence) {
    // fail-loud 自退路径必须仍是 exit 1 且未执行失败后续标记(0.1.5 行为回归栅栏)。
    assert.equal(selfExit.code, 1, `${name} dsh child must exit 1: ${JSON.stringify(selfExit)}`)
    assert.equal(selfExit.signal, null, `${name} dsh child must not report a signal: ${JSON.stringify(selfExit)}`)
    assert.equal(existsSync(marker), false, `${name} must not execute the post-failure marker`)
  }
  assert.match(stderr, evidencePattern, `${name} must preserve dsh stderr evidence`)
  await untilGone(descendantPid, `the ${name} descendant, after bounded cleanup`, 350)
  await until(() => isOwnedProcessGroupEmpty(owned.groupPid), `the ${name} process group to be empty`, 350)

  const stateRoot = join(root, 'state')
  assert.equal(recordIncident({
    ts: new Date().toISOString(),
    kind: 'plugin_error',
    message: `issue271 ${name}: child exit=${finalOutcome.code} signal=${finalOutcome.signal}`,
    source: 'issue-271-liveness-test',
  }, stateRoot), true)
  const lines = incidentLines(stateRoot)
  assert.equal(lines.length, 1, `${name} incident evidence must be append-only and single-line`)
  assert.match(lines[0]!, new RegExp(`"message":"issue271 ${name}: child exit=`))
  const result = { case: name, dshVersion, child: finalOutcome, failSoft: sawEvidence && !selfExit, stderr: stderr.slice(-4_000), incidentLines: lines, descendantPid, cleanup }
  rmSync(root, { recursive: true, force: true })
  return result
}

async function runSpawnErrorCase(): Promise<Record<string, unknown>> {
  const root = mkdtempSync(join(tmpdir(), 'gotry-271-spawn-error-'))
  const ctx = new Context()
  const fiber = ctx.plugin(LocalSubprocessRuntime)
  await fiber
  const stateRoot = join(root, 'state')
  try {
    const handle = ctx.subprocess.spawn({
      argv: [join(root, 'missing-executable')],
      cwd: root,
      stdio: { stdin: 'ignore', stdout: { maxBytes: 1_024 }, stderr: { maxBytes: 4_096 } },
      graceMs: 100,
    })
    let errorMessage = ''
    await within(assert.rejects(handle.done, (error: unknown) => {
      errorMessage = error instanceof Error ? error.message : String(error)
      return /ENOENT/.test(errorMessage)
    }, 'installed subprocess provider must preserve spawn ENOENT as a rejected done promise'), 'spawn-error done', START_MS)
    assert.equal(await within(handle.waitForExit(AbortSignal.timeout(HANG_GUARD_MS)), 'the managed range of a spawn error to be empty', START_MS), true, 'spawn-error managed range must be empty')
    assert.equal(recordIncident({
      ts: new Date().toISOString(),
      kind: 'plugin_error',
      message: `issue271 spawn-error: ${errorMessage}`,
      source: 'issue271-liveness-test',
    }, stateRoot), true)
    const lines = incidentLines(stateRoot)
    assert.equal(lines.length, 1)
    assert.match(lines[0]!, /issue271 spawn-error: spawn .* ENOENT/)
    const result = { case: 'spawn-error', dshVersion, child: { exitCode: null, signal: null, doneRejected: true }, stderr: errorMessage, incidentLines: lines, managedRangeEmpty: true }
    await within(ctx.fiber.dispose(), 'the end of the subprocess runtime')
    rmSync(root, { recursive: true, force: true })
    return result
  } catch (error) {
    await within(ctx.fiber.dispose(), 'the end of the subprocess runtime').catch(() => {})
    rmSync(root, { recursive: true, force: true })
    throw error
  }
}

function writeSignalHost(root: string, signal: 'SIGINT' | 'SIGTERM', marker: string, pidFile: string): string {
  const helperUrl = pathToFileURL(join(repoRoot, 'bin/gotry-process-liveness.js')).href
  const host = join(root, `signal-host-${signal}.mjs`)
  writeFileSync(host, [
    `import { spawnOwnedChild, terminateOwnedChild } from ${JSON.stringify(helperUrl)}`,
    "import { existsSync, writeFileSync } from 'node:fs'",
    `const dsh = spawnOwnedChild(process.execPath, [${JSON.stringify(dshBin)}, '--profile', 'sdk-minimal', '--patch', ${JSON.stringify(join(root, 'signal.patch.yml'))}], { cwd: ${JSON.stringify(root)}, env: process.env, stdio: ['pipe', 'ignore', 'pipe'] })`,
    "dsh.child.stderr?.resume()",
    `let stopping = false; const onSignal = () => { if (stopping) return; stopping = true; void (async () => { await terminateOwnedChild({ child: dsh.child, groupPid: dsh.groupPid, signal: ${JSON.stringify(signal)}, ...${JSON.stringify(LONG_GRACE_BOUNDS)} }); process.off(${JSON.stringify(signal)}, onSignal); process.kill(process.pid, ${JSON.stringify(signal)}) })() }; process.on(${JSON.stringify(signal)}, onSignal)`,
    `const deadline = Date.now() + ${HANG_GUARD_MS}`,
    `const ready = setInterval(() => { if (Date.now() > deadline) { clearInterval(ready); process.exit(124) }; try { if (existsSync(${JSON.stringify(pidFile)})) { clearInterval(ready); process.stdout.write('READY\\n'); setTimeout(() => writeFileSync(${JSON.stringify(marker)}, 'unsafe-continuation'), ${HANG_GUARD_MS}) } } catch {} }, 20)`,
    '',
  ].join('\n'))
  return host
}

async function runParentSignalCase(signal: 'SIGINT' | 'SIGTERM'): Promise<Record<string, unknown>> {
  const root = mkdtempSync(join(tmpdir(), `gotry-271-${signal}-`))
  const marker = join(root, 'unsafe.marker')
  const pidFile = join(root, 'descendant.pid')
  const plugin = join(root, 'signal-plugin.mjs')
  writeFileSync(plugin, [
    "import { spawn } from 'node:child_process'",
    "import { writeFileSync } from 'node:fs'",
    "export const name = 'issue271-parent-signal'",
    'export const inject = []',
    'export function apply() {',
    `  const descendant = spawn(process.execPath, ['-e', 'setInterval(() => {}, 60000)'], { stdio: 'ignore' })`,
    `  writeFileSync(${JSON.stringify(pidFile)}, String(descendant.pid))`,
    '}',
    '',
  ].join('\n'))
  writeFileSync(join(root, 'signal.patch.yml'), `- insert:\n    - id: issue271-parent-signal\n      name: '${plugin}'\n`)
  const host = writeSignalHost(root, signal, marker, pidFile)
  const parent = spawn(node24, [host], { cwd: root, env: privateEnv(root), stdio: ['ignore', 'pipe', 'pipe'] })
  const closed = closeOf(parent)
  let stdout = ''; let stderr = ''
  parent.stdout?.setEncoding('utf8'); parent.stdout?.on('data', (chunk) => { stdout += chunk })
  parent.stderr?.setEncoding('utf8'); parent.stderr?.on('data', (chunk) => { stderr += chunk })
  await until(() => stdout.includes('READY') || ended(parent), `${signal}: a ready real dsh child under the parent`, START_MS)
  const descendantPid = Number(await untilFile(pidFile, 'the pid of the descendant'))
  const signalled = Date.now()
  process.kill(parent.pid!, signal)
  const outcome = await within(closed, `${signal}: the end of the parent`)
  const cleanupMs = outcome.at - signalled
  await assertPrompt(cleanupMs, OBEYED_CLEANUP_MS, `${signal}: the parent cleans up and ends`)
  assert.equal(outcome.code, null, `${signal} parent must preserve signal termination: ${JSON.stringify(outcome)}`)
  assert.equal(outcome.signal, signal, `${signal} parent must report its original signal: ${JSON.stringify(outcome)}`)
  assert.match(stdout, /READY/, `${signal} case must observe a ready real dsh child`)
  assert.equal(existsSync(marker), false, `${signal} must not execute the post-failure marker`)
  await untilGone(descendantPid, `the ${signal} descendant`, 350)

  const stateRoot = join(root, 'state')
  assert.equal(recordIncident({
    ts: new Date().toISOString(),
    kind: 'plugin_error',
    message: `issue271 parent signal=${signal}; parent exit=${outcome.code} signal=${outcome.signal}`,
    source: 'issue271-liveness-test',
  }, stateRoot), true)
  const lines = incidentLines(stateRoot)
  assert.equal(lines.length, 1)
  assert.match(lines[0]!, new RegExp(`parent signal=${signal}`))
  const result = { case: signal, dshVersion, parent: outcome, cleanupMs, stdout, stderr: stderr.slice(-4_000), incidentLines: lines, descendantPid, processGroupEmpty: true }
  rmSync(root, { recursive: true, force: true })
  return result
}

/**
 * How long the product took to end after its leader. With a descendant that obeys TERM that is no time at all: a cleanup
 * that sat out its 5 s of grace would take many times what is allowed here. A descendant that ignores TERM lives until the
 * KILL, and that it did is also what shows that it was up and resisted.
 */
async function assertCleanupTime(name: string, leaderExit: string, endedAt: number, resistant: boolean): Promise<number> {
  const cleanupMs = endedAt - statSync(leaderExit).mtimeMs
  if (resistant) assert.ok(cleanupMs >= PROCESS_LIVENESS_BOUNDS.termGraceMs, `${name}: the product ended ${Math.round(cleanupMs)} ms after its leader, before a descendant that ignores TERM can have been killed`)
  await assertPrompt(cleanupMs, resistant ? RESISTED_CLEANUP_MS : OBEYED_CLEANUP_MS, `${name}: the cleanup after the end of the leader`)
  return Math.round(cleanupMs)
}

function forceKillGroup(pid: number | null): void {
  if (!pid || process.platform === 'win32') return
  try { process.kill(-pid, 'SIGKILL') } catch { /* already gone */ }
}

function writeProductFixture(root: string, options: { writeTerminalOutput: boolean; mode: 'web' | 'headless' } = { writeTerminalOutput: false, mode: 'web' }): { entrypoint: string; leaderPid: string; leaderExit: string; ready: string; descendantPid: string; marker: string; configPath?: string } {
  const binDir = join(root, 'bin')
  const tsSrcDir = join(root, 'ts', 'src')
  const tsCapabilitiesDir = join(root, 'ts', 'capabilities')
  const dshDir = join(root, 'node_modules', '@deepseek-ai', 'dsh')
  mkdirSync(binDir, { recursive: true })
  mkdirSync(tsSrcDir, { recursive: true })
  mkdirSync(tsCapabilitiesDir, { recursive: true })
  mkdirSync(join(dshDir, 'lib'), { recursive: true })
  // Resolve the newly mounted native presentation entry without loading tools
  // in this process-lifecycle-only fake DSH.
  const presentDir = join(root, 'node_modules', '@deepseek-ai', 'dsh-tool-present')
  mkdirSync(presentDir, { recursive: true })
  writeFileSync(join(presentDir, 'package.json'), JSON.stringify({ name: '@deepseek-ai/dsh-tool-present', main: 'index.js' }))
  writeFileSync(join(presentDir, 'index.js'), 'module.exports = {}\n')

  for (const file of ['gotry-inner.js', 'gotry-bootstrap.js', 'gotry-hbcli-release.js', 'gotry-flyai-verification.js', 'gotry-extension-status.js', 'gotry-runtime-resolution.js', 'gotry-process-liveness.js']) {
    copyFileSync(join(repoRoot, 'bin', file), join(binDir, file))
  }
  copyFileSync(join(repoRoot, 'ts', 'capabilities', 'incident-log.ts'), join(tsCapabilitiesDir, 'incident-log.ts'))
  copyFileSync(join(repoRoot, 'ts', 'src', 'tool-packet.ts'), join(tsSrcDir, 'tool-packet.ts'))
  copyFileSync(join(repoRoot, 'cordis.gotry-patch.yml'), join(root, 'cordis.gotry-patch.yml'))
  // Symlink dist so benchmark mode loads its bridge/diagnostic/conformance modules
  // without needing a tsx loader inside the fixture (gotry-inner spawns node directly).
  // The fixture is a fresh private stateRoot; only the read-only built JS is reused.
  try { symlinkSync(join(repoRoot, 'dist'), join(root, 'dist'), 'dir') } catch { /* dist already present or unsupported */ }
  writeFileSync(join(tsSrcDir, 'index.ts'), 'export {}\n')
  writeFileSync(join(root, 'package.json'), JSON.stringify({ name: 'gotry-issue271-fixture', type: 'module', version: '0.0.0' }) + '\n')
  writeFileSync(join(dshDir, 'package.json'), JSON.stringify({ name: '@deepseek-ai/dsh', type: 'module', version: dshVersion }) + '\n')

  let configPath: string | undefined
  if (options.writeTerminalOutput) {
    const lookupInputSchema = { type: 'object', properties: { city: { type: 'string', description: 'A city name' } }, required: ['city'], additionalProperties: false }
    const terminalBodySchema = { type: 'object', properties: { status: { type: 'string' }, payload: { type: 'string' } }, required: [], additionalProperties: false }
    const benchmarkConfig = {
      schema_version: 'gotry_benchmark_environment_bridge_v4',
      enabled: true,
      executable: process.execPath,
      cwd: root,
      argv_prefix: ['true'],
      tools: [{
        name: 'lookup',
        description: 'Stub lookup tool for inherited-pipe liveness proof',
        input_schema: lookupInputSchema,
        output_keys: ['marker', 'leaked'],
        domain_outcomes: [{ status: 'miss', code: 'NOT_FOUND', recovery: 'none' }],
      }],
      timeout_ms: 10_000,
      max_output_bytes: 4_096,
      terminal_output: { tag: 'benchmark_terminal', max_bytes: 4_096, body_schema: terminalBodySchema },
      isolation: { mode: 'host-enforced', writes: 'forbidden', network: 'denied' },
    }
    configPath = join(root, 'benchmark-env-config.json')
    writeFileSync(configPath, JSON.stringify(benchmarkConfig) + '\n')
  }

  const leaderPid = join(root, 'dsh-leader.pid')
  const leaderExit = join(root, 'dsh-leader.exit')
  const ready = join(root, 'fixture.ready')
  const descendantPid = join(root, 'descendant.pid')
  const descendantReady = join(root, 'descendant.ready')
  const marker = join(root, 'unsafe.marker')
  const descendantCode = [
    "import { writeFileSync } from 'node:fs'",
    `const marker = ${JSON.stringify(marker)}`,
    "if (process.env.GOTRY_271_RESIST_TERM === '1') { process.on('SIGTERM', () => {}); process.on('SIGINT', () => {}) }",
    `writeFileSync(${JSON.stringify(descendantReady)}, 'ready')`,
    `setTimeout(() => writeFileSync(marker, 'unsafe-continuation'), ${HANG_GUARD_MS})`,
    'setInterval(() => {}, 60_000)',
  ].join(';')
  writeFileSync(join(dshDir, 'lib', 'bin.js'), [
    "import { spawn } from 'node:child_process'",
    "import { existsSync, writeFileSync } from 'node:fs'",
    `const leaderPid = ${JSON.stringify(leaderPid)}`,
    `const leaderExit = ${JSON.stringify(leaderExit)}`,
    `const ready = ${JSON.stringify(ready)}`,
    `const descendantPid = ${JSON.stringify(descendantPid)}`,
    `const descendant = spawn(process.execPath, ['--input-type=module', '-e', ${JSON.stringify(descendantCode)}], { stdio: 'inherit', env: process.env })`,
    options.writeTerminalOutput
      ? "if (process.env.GOTRY_271_LEADER_TERMINAL === '1') process.stdout.write('<benchmark_terminal>{\\\"status\\\":\\\"succeeded\\\"}</benchmark_terminal>\\n')"
      : '',
    'writeFileSync(leaderPid, String(process.pid))',
    'writeFileSync(descendantPid, String(descendant.pid))',
    "process.on('exit', () => writeFileSync(leaderExit, 'exit'))",
    // The leader goes once its descendant is up: before that, a TERM ends the one that is to resist it like any other.
    `const up = setInterval(() => { if (!existsSync(${JSON.stringify(descendantReady)})) return; clearInterval(up); writeFileSync(ready, 'ready'); setTimeout(() => process.exit(Number(process.env.GOTRY_271_LEADER_EXIT ?? '1')), 60) }, 10)`,
    '',
  ].filter(Boolean).join('\n'))
  return { entrypoint: join(binDir, 'gotry-inner.js'), leaderPid, leaderExit, ready, descendantPid, marker, configPath }
}

async function runProductEntrypointCase(name: 'failure-inherited-pipe' | 'normal-zero-inherited-pipe' | 'term-resistant-inherited-pipe', exitCode: number, resistant: boolean): Promise<Record<string, unknown>> {
  const root = mkdtempSync(join(tmpdir(), `gotry-271-followup-${name}-`))
  const fixture = writeProductFixture(root)
  const parent = spawn(node24, [fixture.entrypoint, 'web', '--no-open'], {
    cwd: root,
    env: {
      ...privateEnv(root),
      GOTRY_ONBOARDING_SKIP: '1',
      GOTRY_SESSION_LIVE: '0',
      GOTRY_HBCLI_LIVE: '0',
      GOTRY_HOTELBYTE_SKILLS_LIVE: '0',
      GOTRY_271_LEADER_EXIT: String(exitCode),
      GOTRY_271_RESIST_TERM: resistant ? '1' : '0',
    },
    detached: process.platform !== 'win32',
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  const closed = closeOf(parent)
  let stdout = ''
  let stderr = ''
  parent.stdout?.setEncoding('utf8')
  parent.stdout?.on('data', (chunk) => { stdout += chunk })
  parent.stderr?.setEncoding('utf8')
  parent.stderr?.on('data', (chunk) => { stderr += chunk })

  const startedAt = Date.now()
  let before: Record<string, unknown> = {}
  try {
    await until(() => existsSync(fixture.leaderExit) || ended(parent), `${name}: the dsh leader to exit`, START_MS)
    assert.ok(existsSync(fixture.leaderExit), `${name}: the product ended without a dsh leader that exited: ${stderr.slice(-4_000)}`)
    const leader = Number(readFileSync(fixture.leaderPid, 'utf8'))
    const descendant = Number(readFileSync(fixture.descendantPid, 'utf8'))
    before = {
      leaderExitObserved: true,
      leaderPid: leader,
      descendantPid: descendant,
      descendantAlive: pidAlive(descendant),
      processGroupEmpty: isOwnedProcessGroupEmpty(leader),
      closeDelayedBoundary: pidAlive(descendant),
    }
    const outcome = await within(closed, `${name}: the end of the product`).catch((error: unknown) => {
      const snapshot = {
        case: name,
        before,
        marker: existsSync(fixture.marker),
        incidentLines: incidentLines(root),
        stderr: stderr.slice(-4_000),
      }
      throw new Error(`product entrypoint liveness regression: ${JSON.stringify(snapshot)}`, { cause: error })
    })
    const cleanupMs = await assertCleanupTime(name, fixture.leaderExit, outcome.at, resistant)
    await untilGone(descendant, `${name}: the inherited-pipe descendant`, 350)
    await until(() => isOwnedProcessGroupEmpty(leader), `${name}: the owned dsh group to be empty`, 350)
    const afterLeader = Number(readFileSync(fixture.leaderPid, 'utf8'))
    const afterDescendant = Number(readFileSync(fixture.descendantPid, 'utf8'))
    const lines = incidentLines(root)
    const after = {
      parentAlive: pidAlive(parent.pid ?? -1),
      leader: { code: exitCode, signal: null },
      descendantAlive: pidAlive(afterDescendant),
      processGroupEmpty: isOwnedProcessGroupEmpty(afterLeader),
      marker: existsSync(fixture.marker),
    }
    assert.equal(outcome.code, exitCode, `${name} product must preserve leader exit code: ${JSON.stringify(outcome)}`)
    assert.equal(outcome.signal, null, `${name} product must preserve a normal leader exit: ${JSON.stringify(outcome)}`)
    assert.equal(after.parentAlive, false, `${name} product parent must be gone when it has closed`)
    assert.equal(after.descendantAlive, false, `${name} must reap the inherited-pipe descendant`)
    assert.equal(after.processGroupEmpty, true, `${name} owned dsh group must be empty`)
    assert.equal(after.marker, false, `${name} must not run the post-failure marker`)
    if (exitCode !== 0) {
      assert.equal(lines.length, 1, `${name} product must append exactly one incident`)
      assert.match(lines[0]!, new RegExp(`gotry spawn exit: web code=${exitCode} signal=null`))
    } else {
      assert.equal(lines.length, 0, `${name} clean exit must not invent an incident`)
    }
    return {
      case: name,
      productEntrypoint: fixture.entrypoint,
      elapsedMs: Date.now() - startedAt,
      cleanupMs,
      parent: outcome,
      stderr: stderr.slice(-4_000),
      incidentLines: lines,
      before,
      after,
    }
  } finally {
    forceKillGroup(parent.pid ?? null)
    forceKillGroup(Number(existsSync(fixture.leaderPid) ? readFileSync(fixture.leaderPid, 'utf8') : 0))
    rmSync(root, { recursive: true, force: true })
  }
}

async function runBenchmarkSuccessCase(name: 'benchmark-inherited-pipe-resist-term', resistant: boolean): Promise<Record<string, unknown>> {
  const root = mkdtempSync(join(tmpdir(), `gotry-271-followup-${name}-`))
  const fixture = writeProductFixture(root, { writeTerminalOutput: true, mode: 'headless' })
  if (!fixture.configPath) throw new Error('benchmark fixture must produce a config path')
  const parent = spawn(node24, [fixture.entrypoint, 'bridge smoke'], {
    cwd: root,
    env: {
      ...privateEnv(root),
      GOTRY_BENCHMARK_ENV_CONFIG: fixture.configPath,
      GOTRY_271_LEADER_EXIT: '0',
      GOTRY_271_LEADER_TERMINAL: '1',
      GOTRY_271_RESIST_TERM: resistant ? '1' : '0',
    },
    detached: process.platform !== 'win32',
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  const closed = closeOf(parent)
  let stdout = ''
  let stderr = ''
  parent.stdout?.setEncoding('utf8')
  parent.stdout?.on('data', (chunk) => { stdout += chunk })
  parent.stderr?.setEncoding('utf8')
  parent.stderr?.on('data', (chunk) => { stderr += chunk })

  const startedAt = Date.now()
  let before: Record<string, unknown> = {}
  try {
    await until(() => existsSync(fixture.leaderExit) || ended(parent), `${name}: the dsh leader to exit`, START_MS)
    assert.ok(existsSync(fixture.leaderExit), `${name}: the product ended without a dsh leader that exited: ${stderr.slice(-4_000)}`)
    const leader = Number(readFileSync(fixture.leaderPid, 'utf8'))
    const descendant = Number(readFileSync(fixture.descendantPid, 'utf8'))
    before = {
      leaderExitObserved: true,
      leaderPid: leader,
      descendantPid: descendant,
      descendantAlive: pidAlive(descendant),
      processGroupEmpty: isOwnedProcessGroupEmpty(leader),
      closeDelayedBoundary: pidAlive(descendant),
    }
    const outcome = await within(closed, `${name}: the end of the product`).catch((error: unknown) => {
      const snapshot = {
        case: name,
        before,
        marker: existsSync(fixture.marker),
        stdoutTail: stdout.slice(-2_000),
        stderr: stderr.slice(-4_000),
      }
      throw new Error(`benchmark success liveness regression: ${JSON.stringify(snapshot)}`, { cause: error })
    })
    const cleanupMs = await assertCleanupTime(name, fixture.leaderExit, outcome.at, resistant)
    await untilGone(descendant, `${name}: the inherited-pipe descendant`, 350)
    await until(() => isOwnedProcessGroupEmpty(leader), `${name}: the owned dsh group to be empty`, 350)
    const afterLeader = Number(readFileSync(fixture.leaderPid, 'utf8'))
    const afterDescendant = Number(readFileSync(fixture.descendantPid, 'utf8'))
    const after = {
      parentAlive: pidAlive(parent.pid ?? -1),
      leader: { code: 0, signal: null },
      descendantAlive: pidAlive(afterDescendant),
      processGroupEmpty: isOwnedProcessGroupEmpty(afterLeader),
      marker: existsSync(fixture.marker),
    }
    assert.equal(outcome.code, 0, `${name} benchmark must preserve leader exit 0: ${JSON.stringify(outcome)}`)
    assert.equal(outcome.signal, null, `${name} benchmark must preserve a normal leader exit: ${JSON.stringify(outcome)}`)
    assert.equal(after.parentAlive, false, `${name} product parent must be gone when it has closed`)
    assert.equal(after.descendantAlive, false, `${name} must reap the inherited-pipe descendant`)
    assert.equal(after.processGroupEmpty, true, `${name} owned dsh group must be empty`)
    assert.equal(after.marker, false, `${name} must not run the post-failure marker`)
    assert.match(stdout, /<benchmark_terminal>/, `${name} must surface the captured terminal tag on parent stdout`)
    return {
      case: name,
      productEntrypoint: fixture.entrypoint,
      configPath: fixture.configPath,
      elapsedMs: Date.now() - startedAt,
      cleanupMs,
      parent: outcome,
      stdoutTail: stdout.slice(-2_000),
      stderr: stderr.slice(-4_000),
      before,
      after,
    }
  } finally {
    forceKillGroup(parent.pid ?? null)
    forceKillGroup(Number(existsSync(fixture.leaderPid) ? readFileSync(fixture.leaderPid, 'utf8') : 0))
    rmSync(root, { recursive: true, force: true })
  }
}

const results = [
  await runDshFailureCase('child-crash'),
  await runDshFailureCase('rejected-promise'),
  await runSpawnErrorCase(),
  await runParentSignalCase('SIGINT'),
  await runParentSignalCase('SIGTERM'),
  await runProductEntrypointCase('failure-inherited-pipe', 7, false),
  await runProductEntrypointCase('normal-zero-inherited-pipe', 0, false),
  await runProductEntrypointCase('term-resistant-inherited-pipe', 7, true),
  await runBenchmarkSuccessCase('benchmark-inherited-pipe-resist-term', true),
]
console.log(`ISSUE 271 LIVENESS: ${JSON.stringify(results)}`)
