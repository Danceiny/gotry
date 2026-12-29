// A worker for the managed port's JSON-lines protocol that misbehaves on request (AaaS threat S-17 drill).
// Every runaway mode bounds itself, so a governor that fails costs a red test and not a dead machine.
import { spawn } from 'node:child_process'
import { writeFileSync } from 'node:fs'
import { createInterface } from 'node:readline'

const MIB = 1024 * 1024

if (process.env.TENANT_FIXTURE_PID_FILE) writeFileSync(process.env.TENANT_FIXTURE_PID_FILE, String(process.pid))
// TENANT_FIXTURE_NO_LIFECYCLE=1: a worker that never says who it is, so nothing can attach a governor to it.
if (process.env.TENANT_FIXTURE_NO_LIFECYCLE !== '1') {
  // TENANT_FIXTURE_LIE_PID=1: it names a process that is not its own, so a sampler that trusts it would watch nothing.
  const reported = process.env.TENANT_FIXTURE_LIE_PID === '1' ? 2_147_000_000 : process.pid
  process.stdout.write(`${JSON.stringify({ lifecycle: 'worker_started', workerPid: reported, parentPid: process.ppid })}\n`)
}

/**
 * Off-heap memory: the V8 heap cap cannot see a Buffer, so only the process-tree sampler can stop this one. The sampler
 * sees what is resident, and a machine that is short of memory compresses or swaps out what is not used again, so every
 * page is used again on every turn. It stops growing at 640 MiB, and ends by itself after ten minutes: that is for a test
 * run that was itself killed, and so much later than any test waits that no test can take it for a kill.
 */
function leak() {
  setTimeout(() => process.exit(), 600_000)
  const blocks = []
  setInterval(() => {
    if (blocks.length < 40) blocks.push(Buffer.alloc(16 * 1024 * 1024, 1))
    for (const block of blocks) for (let at = 0; at < block.length; at += 4096) block[at] += 1
  }, 10)
}

const input = createInterface({ input: process.stdin, crlfDelay: Infinity })

function reply(value) {
  process.stdout.write(`${JSON.stringify(value)}\n`)
}

input.on('line', (line) => {
  const request = JSON.parse(line)
  // TENANT_FIXTURE_MODE lets a planner, which sends its own prompt text, drive the same behavior.
  const mode = process.env.TENANT_FIXTURE_MODE ?? request.prompt
  if (mode === 'ok') {
    reply({ id: request.id, ok: true, result: { finalResponse: 'ok', events: [{
      nodeOptions: process.env.NODE_OPTIONS ?? null,
      execArgv: process.execArgv,
      ambient: { LLM_BASE_URL: process.env.LLM_BASE_URL ?? null, LLM_API_KEY: process.env.LLM_API_KEY ?? null, DEEPSEEK_API_KEY: process.env.DEEPSEEK_API_KEY ?? null, DEEPSEEK_BASE_URL: process.env.DEEPSEEK_BASE_URL ?? null },
    }], notifications: [] } })
  } else if (mode === 'memory') {
    leak()
  } else if (mode === 'memory-in-child') {
    // The runaway is a descendant, not the worker: the tree is what is limited.
    const child = spawn(process.execPath, ['-e', `(${leak})()`], { stdio: 'ignore' })
    reply({ id: request.id, ok: true, result: { finalResponse: 'spawned', events: [{ childPid: child.pid }], notifications: [] } })
  } else if (mode === 'cpu') {
    // Blocks this thread's event loop; the check comes from outside. Gives up by itself after 30 s of CPU time, which is
    // what is limited: on a busy machine, 30 s on the clock can hold less of it than the limit.
    let used
    do used = process.cpuUsage(); while (used.user + used.system < 30_000_000)
  } else if (mode === 'heap') {
    // JS heap growth: the V8 ceiling in NODE_OPTIONS must end this long before the machine notices.
    const objects = []
    while (process.memoryUsage().heapUsed < 900 * MIB) objects.push({ filler: 'x'.repeat(1000) })
    reply({ id: request.id, ok: true, result: { finalResponse: 'heap-not-limited', events: [], notifications: [] } })
  } else if (mode === 'flood') {
    // One line that never ends, written as fast as the pipe takes it, up to 256 MiB.
    const chunk = 'x'.repeat(64 * 1024)
    let written = 0
    const write = () => {
      while (written < 256 * MIB) {
        written += chunk.length
        if (!process.stdout.write(chunk)) { process.stdout.once('drain', write); return }
      }
    }
    write()
  }
})

process.on('SIGTERM', () => process.exit(143))
setInterval(() => {}, 1_000)
