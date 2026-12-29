/**
 * How a test waits on a machine that other work keeps busy.
 *
 * The full regression decides whether a commit may be merged, and it runs where a process can take ten or fifty times
 * as long to start as it does on an idle machine. A number of milliseconds in a test then says as much about the
 * machine as about the product. So a test says which of three things it means:
 *
 *   it happens             `until`, `untilGone`, `untilFile`, `within`. The bound only ends a hang. A passing test never
 *                          sits it out, so it is long, and there is one of it; only a whole run of gotry gets more.
 *   it is prompt           `assertPrompt`. Under the stated time it is prompt whatever the machine does. Over it, the
 *                          same machine says how much slower than an idle one it is, and that much more is allowed.
 *                          All four of the above ask the same of what they waited for if they get such a time.
 *   the limit ends it, but `withGrowingLimit`. The test needs a limit of the product to be reached, only not before
 *   only once X is up      something else is up. A run in which the limit came first says nothing about X, and is repeated
 *                          with twice the limit. That a limit did not come early every run has to show: `assertNotEarly`.
 *
 * What a test can prove by the order of events it should prove that way, and use none of these.
 */
import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { once } from 'node:events'
import { readFileSync } from 'node:fs'
import { setTimeout as sleep } from 'node:timers/promises'

/** How long a test waits for something that must happen before it calls it a hang. Only a failing test waits this long. */
export const HANG_GUARD_MS = 120_000

/**
 * The same for a whole run of gotry, which starts a dozen programs one after another: 4 s on an idle machine, and more
 * than two minutes on one that compiled in nineteen places.
 */
export const WHOLE_RUN_GUARD_MS = 3 * HANG_GUARD_MS

/**
 * For a planner whose real runtime has to come up and go again in a test that is not about how long that takes. A
 * deployment gives a runtime 5 s to start, a run that says nothing 8 s, a turn 12 s, and a process tree 2 s to be gone
 * once it is closed, because a user is waiting. This regression's machine has needed 28 s for a start and more than 2 s
 * for an end while it was busy, so here these limits only end a hang. That a tree which outlives its deadline is reported
 * is proved by `managed-dsh-cleanup-diagnostic-proof.ts`, what a deployment gets by P8 and P9 of
 * `planner-boot-admission-tests.ts`, and that a real start and a real turn fit into it, where nothing is slow, by
 * `booking-copilot-dsh-core-proof-tests.ts`.
 */
export const UNHURRIED_PLANNER = { bootBudgetMs: HANG_GUARD_MS, stallSoftBudgetMs: HANG_GUARD_MS, turnTimeoutMs: HANG_GUARD_MS, cleanupDeadlineMs: HANG_GUARD_MS }

/**
 * The limits of a planner turn that is to end because its run says nothing: after `silenceMs`, since the rest of the turn
 * is too short for another run. With 1 s, the shortest that a planner takes by itself, it is what a turn of 1.5 s gets.
 */
export const silentTurnLimits = (silenceMs: number) => ({ stallSoftBudgetMs: silenceMs, turnTimeoutMs: silenceMs + 500 })

/** Waits until `condition` holds. */
export async function until(condition: () => boolean | Promise<boolean>, what: string, idleBoundMs = Infinity): Promise<void> {
  const started = performance.now()
  while (!(await condition())) {
    if (performance.now() - started >= HANG_GUARD_MS) throw new Error(`did not happen within ${HANG_GUARD_MS} ms: ${what}`)
    await sleep(20)
  }
  await assertPrompt(performance.now() - started, idleBoundMs, what)
}

/**
 * Waits until no process has this pid any more. Call it before anything that takes long: a busy machine gives the same
 * number to another process within a minute or two. The failure says which process has it.
 */
export async function untilGone(pid: number, what: string, idleBoundMs = Infinity): Promise<void> {
  // 0 and negative numbers address process groups, this one's included: a pid read from an empty file would never go.
  assert.ok(Number.isSafeInteger(pid) && pid > 0, `${what}: ${pid} is not a pid`)
  const started = performance.now()
  try {
    await until(() => { try { process.kill(pid, 0); return false } catch { return true } }, `${what} (pid ${pid}) to be gone`)
  } catch (error) {
    const { stdout } = spawnSync('ps', ['-o', 'pid=,ppid=,stat=,lstart=,command=', '-p', String(pid)], { encoding: 'utf8' })
    throw new Error(`${(error as Error).message}; now it is: ${stdout.trim()}`)
  }
  await assertPrompt(performance.now() - started, idleBoundMs, `${what} (pid ${pid}) to be gone`)
}

/**
 * Waits for a small file that another process writes, and returns its text; with `expected`, for that very text. A file
 * that is still empty is not there yet: the writer can be stopped between creating it and writing to it, for longer than
 * a reader needs to come by.
 */
export async function untilFile(path: string, what: string, idleBoundMs = Infinity, expected?: string): Promise<string> {
  let text = ''
  await until(() => {
    try { text = readFileSync(path, 'utf8') } catch { text = '' }
    return expected === undefined ? text !== '' : text === expected
  }, `${what} (${path})`, idleBoundMs)
  return text
}

/** Waits for a promise that has to settle. */
export async function within<T>(promise: Promise<T>, what: string, idleBoundMs = Infinity, guardMs = HANG_GUARD_MS): Promise<T> {
  const started = performance.now()
  let timer: NodeJS.Timeout | undefined
  try {
    const value = await Promise.race([promise, new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => reject(new Error(`did not settle within ${guardMs} ms: ${what}`)), guardMs)
    })])
    await assertPrompt(performance.now() - started, idleBoundMs, what)
    return value
  } finally {
    clearTimeout(timer)
  }
}

/** Starting a node process that does nothing takes 40 to 70 ms on an idle machine; up to this, a machine counts as idle. */
const IDLE_STEP_MS = 100

/**
 * How many times slower than an idle machine this one is right now: the slowest of a few neutral steps, and never less
 * than 1. It stops as soon as that is more than `enough`, because the test may have something to look at that does not wait.
 */
async function slowness(enough: number): Promise<number> {
  let slowestMs = 0
  for (let step = 0; step < 5 && slowestMs <= enough * IDLE_STEP_MS; step += 1) {
    const started = performance.now()
    await once(spawn(process.execPath, ['-e', '0'], { stdio: 'ignore', timeout: Math.ceil(enough * IDLE_STEP_MS) + 1, killSignal: 'SIGKILL' }), 'exit')
    slowestMs = Math.max(slowestMs, performance.now() - started)
  }
  return Math.max(1, slowestMs / IDLE_STEP_MS)
}

/** Asserts that something took no longer than `idleBoundMs`, or than that bound times the slowness of this machine right now. */
export async function assertPrompt(elapsedMs: number, idleBoundMs: number, what: string): Promise<void> {
  if (elapsedMs < idleBoundMs) return
  const times = await slowness(elapsedMs / idleBoundMs)
  assert.ok(elapsedMs < idleBoundMs * times, `${what}: ${Math.round(elapsedMs)} ms, allowed ${idleBoundMs} ms on an idle machine and ${Math.round(idleBoundMs * times)} ms on this one, which is no more than ${times.toFixed(1)} times slower right now`)
}

/**
 * Asserts that what a limit of `limitMs` is to end was not over sooner, which holds on a machine of any speed. A timer
 * counts whole milliseconds, so it can be up to one of them early.
 */
export function assertNotEarly(elapsedMs: number, limitMs: number, what: string): void {
  assert.ok(elapsedMs >= limitMs - 1, `${what}: over after ${Math.round(elapsedMs)} ms, before its limit of ${limitMs} ms`)
}

/** A longer limit would leave the hang guard around it too little time for everything else. */
const LONGEST_LIMIT_MS = 0.75 * HANG_GUARD_MS

/**
 * Runs `attempt` with a limit that it sets in the product, and again with twice that limit as long as it answers
 * `undefined`: the limit came before the thing it was to interrupt was there. In every run it is the limit that ends the
 * product, so no run may be over before it. Without that, a limit that comes early would only look like a slow machine.
 */
export async function withGrowingLimit<T>(firstLimitMs: number, what: string, attempt: (limitMs: number) => Promise<T | undefined>): Promise<T> {
  for (let limitMs = firstLimitMs; ; limitMs *= 2) {
    const started = performance.now()
    const result = await attempt(limitMs)
    assertNotEarly(performance.now() - started, limitMs, what)
    if (result !== undefined) return result
    if (2 * limitMs > LONGEST_LIMIT_MS) throw new Error(`the limit came first every time, with ${limitMs} ms at last: ${what}`)
  }
}
