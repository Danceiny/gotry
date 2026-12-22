/**
 * The MySQL binding of the lease store (AaaS decision Q3, #674, docs/rfc/aaas-rfc.md §4.2 and §8.1).
 *
 * Two halves:
 *
 *   A  the contract of the binding that needs no server: the schema text and the
 *      invariants it hands to the database, the parameter rules (refused before
 *      the store is touched), and the mapping of a driver failure onto an
 *      availability failure. It also runs the DBA DDL printer and proves that
 *      every adapter statement reaches both stdout and a redirected file. This
 *      half always runs.
 *   B  the binding over a real MySQL: the same conformance suite the reference
 *      SQLite store passes, with real sleeps instead of a fake clock; two
 *      independent pools contending for one tenant; release, renewal and forget
 *      seen from another connection; the server's own triggers refusing a rogue
 *      statement; an unreachable server; and three deliberately broken stores
 *      that turn named checks red, so the checks are not green by construction.
 *      In the two-role mode it also proves the DML-only grants, binary logging
 *      with trusted routine creation off, and a refused application DDL call.
 *
 * B needs a server and is skipped without one: set `GOTRY_MYSQL_TEST_URL` to a
 * mysql2 connection URI and the suite runs it for real. To exercise the decided
 * F-4 ownership boundary, also set `GOTRY_MYSQL_TEST_SCHEMA_URL` to a privileged
 * migration connection. That connection alone runs `ensureSchema()`; the normal
 * URL must identify a role with only SELECT, INSERT and UPDATE grants, and every
 * lease operation then runs through that role. Without the schema variable the
 * original single-role behaviour is unchanged. Neither variable is read by the
 * product runtime. A stock MySQL 8.0 or
 * 8.4 authenticates with `caching_sha2_password`, and over a connection without
 * TLS mysql2 refuses to fetch the server's RSA public key, so the handshake
 * fails with PUBLIC_KEY_RETRIEVAL_NOT_ALLOWED (the binding reports that as
 * LeaseStoreUnavailableError, which is the right answer: the store was not
 * reached). A local server without TLS therefore needs
 * `mysql://gotry:gotry@127.0.0.1:3306/gotry_lease_test?allowPublicKeyRetrieval=true`,
 * or a pinned `serverPublicKey`, or TLS. A production connection uses TLS and
 * never sets that flag: a public key fetched over a plain connection cannot be
 * verified, so anyone on the path could substitute their own and recover the
 * password. Without the variable the suite prints a structured skip and exits 0,
 * so CI stays green on a machine that has no MySQL. A lease row is never
 * deleted, so every run owns a fresh key namespace: a second run against the
 * same database touches no row of the first and can be repeated as often as
 * wanted.
 *
 * Run: cd ts && npx tsx scripts/mysql-lease-conformance-tests.ts
 */

import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { closeSync, mkdtempSync, openSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'

import { createPool, type Pool, type RowDataPacket } from 'mysql2/promise'

import { LeaseHeldError, LeaseLostError, LeaseStoreUnavailableError } from '../src/tenant-state/errors.ts'
import type { LeaseGrant, LeaseRecord, LeaseStore } from '../src/tenant-state/lease-store.ts'
import {
  MYSQL_LEASE_SCHEMA_STATEMENTS,
  MYSQL_LEASE_TRIGGERS,
  MySqlLeaseStore,
  isMySqlLeaseUnavailableError,
} from '../src/tenant-state/mysql-lease-store.ts'
import { runLeaseStoreConformance } from './tenant-state-lease-conformance.ts'

const SUITE = 'mysql-lease-conformance'
const TTL = 1_000

let passed = 0
async function check(label: string, body: () => void | Promise<void>): Promise<void> {
  await body()
  passed += 1
  console.log(`  ok - ${label}`)
}

/** A pool that must never be asked for a connection: the offline half touches no server. */
class RecordingPool {
  readonly calls: string[] = []

  async getConnection(): Promise<never> {
    this.calls.push('getConnection')
    throw new Error('the offline contract must not reach a server')
  }

  asPool(): Pool {
    return this as unknown as Pool
  }
}

function sampleRecord(): LeaseRecord {
  return { key: 'k', owner: 'a', epoch: 1, leaseUntilMs: 0, forgottenAtEpoch: 0 }
}

/** Delegates every call: the shape a deliberately broken store is built on. */
class DelegatingLeaseStore implements LeaseStore {
  constructor(protected readonly inner: LeaseStore) {}

  read(key: string): Promise<LeaseRecord | null> {
    return this.inner.read(key)
  }

  acquire(key: string, owner: string, ttlMs: number): Promise<LeaseGrant> {
    return this.inner.acquire(key, owner, ttlMs)
  }

  renew(key: string, owner: string, epoch: number, ttlMs: number): Promise<LeaseGrant> {
    return this.inner.renew(key, owner, epoch, ttlMs)
  }

  release(key: string, owner: string, epoch: number): Promise<LeaseRecord> {
    return this.inner.release(key, owner, epoch)
  }

  markForgotten(key: string, owner: string, epoch: number): Promise<LeaseRecord> {
    return this.inner.markForgotten(key, owner, epoch)
  }
}

/** The lease is evicted before every acquisition: no exclusivity at all. */
class EvictingLeaseStore extends DelegatingLeaseStore {
  override async acquire(key: string, owner: string, ttlMs: number): Promise<LeaseGrant> {
    const current = await this.inner.read(key)
    if (current) await this.inner.release(key, current.owner, current.epoch)
    return this.inner.acquire(key, owner, ttlMs)
  }
}

/** The epoch is no fencing token: every grant reports epoch 1. */
class FlatEpochLeaseStore extends DelegatingLeaseStore {
  override async acquire(key: string, owner: string, ttlMs: number): Promise<LeaseGrant> {
    const grant = await this.inner.acquire(key, owner, ttlMs)
    return { ...grant, record: { ...grant.record, epoch: 1 } }
  }
}

/** Renewal does not check who asks: a stale holder revives the current lease. */
class TokenBlindRenewLeaseStore extends DelegatingLeaseStore {
  override async renew(key: string, owner: string, epoch: number, ttlMs: number): Promise<LeaseGrant> {
    const current = await this.inner.read(key)
    if (!current) throw new LeaseLostError(`${key}: unknown`)
    return this.inner.renew(key, current.owner, current.epoch, ttlMs)
  }
}

async function offlineContract(): Promise<void> {
  console.log('-- A the contract of the binding (no server)')

  await check('A1 the schema is one row per tenant, with the epoch floor and the audit trail', () => {
    const text = MYSQL_LEASE_SCHEMA_STATEMENTS.join('\n')
    assert.match(text, /CREATE TABLE IF NOT EXISTS leases/)
    assert.match(text, /PRIMARY KEY \(`key`\)/)
    assert.match(text, /epoch BIGINT NOT NULL/)
    assert.match(text, /lease_until_ms BIGINT NOT NULL/)
    assert.match(text, /forgotten_at_epoch BIGINT NOT NULL DEFAULT 0/)
    assert.match(text, /CHECK \(epoch >= 1\)/)
    assert.match(text, /ENGINE=InnoDB/)
    assert.match(text, /CREATE TABLE IF NOT EXISTS lease_log/)
  })

  await check('A2 the reserved column name is quoted in every statement', () => {
    const statements = [...MYSQL_LEASE_SCHEMA_STATEMENTS, ...MYSQL_LEASE_TRIGGERS.map((trigger) => trigger.statement)]
    for (const statement of statements) {
      const bare = statement.replace(/`key`/g, '').replace(/PRIMARY KEY/gi, '')
      assert.ok(!/\bkey\b/i.test(bare), `an unquoted key in: ${statement.split('\n')[0]}`)
    }
  })

  await check('A3 the invariants are the server\'s: the epoch moves by one, the floor never back, the row never deleted', () => {
    assert.deepEqual(MYSQL_LEASE_TRIGGERS.map((trigger) => trigger.name), [
      'leases_epoch_forward_only',
      'leases_forgotten_floor_forward_only',
      'leases_never_deleted',
    ])
    const epoch = MYSQL_LEASE_TRIGGERS[0].statement
    assert.match(epoch, /NEW\.epoch <> OLD\.epoch \+ 1/)
    assert.match(epoch, /SIGNAL SQLSTATE '45000'/)
    assert.match(epoch, /lease epoch moves forward by exactly one/)
    const floor = MYSQL_LEASE_TRIGGERS[1].statement
    assert.match(floor, /NEW\.forgotten_at_epoch < OLD\.forgotten_at_epoch/)
    assert.match(floor, /the forgotten floor never moves back/)
    const never = MYSQL_LEASE_TRIGGERS[2].statement
    assert.match(never, /BEFORE DELETE ON leases/)
    assert.match(never, /is never deleted/)
  })

  await check('A4 the constructor opens nothing: the schema is an explicit call', () => {
    const pool = new RecordingPool()
    new MySqlLeaseStore({ pool: pool.asPool() })
    assert.equal(pool.calls.length, 0, 'constructing a store must not reach a server')
  })

  await check('A5 the parameter rules are refused before the store is touched', async () => {
    const pool = new RecordingPool()
    const store = new MySqlLeaseStore({ pool: pool.asPool() })
    await assert.rejects(() => store.acquire('', 'a', TTL), RangeError)
    await assert.rejects(() => store.acquire('k', '', TTL), RangeError)
    await assert.rejects(() => store.acquire('k', 'a', 1), RangeError)
    await assert.rejects(() => store.acquire('k', 'a', 24 * 3_600_000), RangeError)
    await assert.rejects(() => store.acquire('k', 'a', 1_000.5), RangeError)
    await assert.rejects(() => store.renew('k', 'a', 0, TTL), RangeError)
    await assert.rejects(() => store.release('k', 'a', 0), RangeError)
    await assert.rejects(() => store.markForgotten('k', 'a', 0), RangeError)
    assert.equal(pool.calls.length, 0, 'no connection was taken for a refused request')
  })

  await check('A6 a store that cannot be reached is an availability failure and a refused request is not', async () => {
    for (const code of ['ER_LOCK_DEADLOCK', 'ER_LOCK_WAIT_TIMEOUT', 'ECONNREFUSED', 'PROTOCOL_CONNECTION_LOST', 'ETIMEDOUT']) {
      assert.ok(isMySqlLeaseUnavailableError(Object.assign(new Error('driver'), { code })), code)
    }
    assert.ok(isMySqlLeaseUnavailableError(Object.assign(new Error('driver'), { errno: 1213 })))
    assert.ok(!isMySqlLeaseUnavailableError(Object.assign(new Error('driver'), { code: 'ER_DUP_ENTRY' })))
    assert.ok(!isMySqlLeaseUnavailableError(new RangeError('ttl')))
    assert.ok(!isMySqlLeaseUnavailableError(new LeaseHeldError(sampleRecord())))

    const dead = new MySqlLeaseStore({
      pool: {
        getConnection: async () => {
          throw Object.assign(new Error('connect ECONNREFUSED 127.0.0.1:3306'), { code: 'ECONNREFUSED' })
        },
      } as unknown as Pool,
    })
    await assert.rejects(() => dead.read('k'), LeaseStoreUnavailableError)
    await assert.rejects(() => dead.acquire('k', 'a', TTL), LeaseStoreUnavailableError)
  })

  await check('A7 the DBA DDL printer emits every adapter statement and its stdout redirects to a file', () => {
    const cwd = new URL('..', import.meta.url)
    const args = ['tsx', 'scripts/print-mysql-lease-ddl.ts']
    const direct = spawnSync('npx', args, { cwd, encoding: 'utf8' })
    if (direct.error) throw direct.error
    assert.equal(direct.status, 0, direct.stderr)
    assert.equal(direct.stderr, '')
    const statements = [...MYSQL_LEASE_SCHEMA_STATEMENTS, ...MYSQL_LEASE_TRIGGERS.map((trigger) => trigger.statement)]
    for (const statement of statements) {
      assert.ok(direct.stdout.includes(statement), `the printer omitted: ${statement.split('\n')[0]}`)
    }

    const temporary = mkdtempSync(join(tmpdir(), 'gotry-mysql-lease-ddl-'))
    try {
      const output = join(temporary, 'leases.sql')
      const descriptor = openSync(output, 'w')
      try {
        const redirected = spawnSync('npx', args, { cwd, encoding: 'utf8', stdio: ['ignore', descriptor, 'pipe'] })
        if (redirected.error) throw redirected.error
        assert.equal(redirected.status, 0, redirected.stderr)
        assert.equal(redirected.stderr, '')
      } finally {
        closeSync(descriptor)
      }
      assert.equal(readFileSync(output, 'utf8'), direct.stdout, 'the redirected file is byte-for-byte the stdout DDL')
    } finally {
      rmSync(temporary, { recursive: true, force: true })
    }
  })
}

async function liveConformance(url: string, schemaUrl: string | undefined): Promise<Record<string, string | string[]>> {
  console.log('-- B the binding over a real MySQL')
  const poolA = createPool(url)
  const poolB = createPool(url)
  const schemaPool = schemaUrl ? createPool(schemaUrl) : null
  const storeA = new MySqlLeaseStore({ pool: poolA })
  const storeB = new MySqlLeaseStore({ pool: poolB })
  const now = async (): Promise<number> => storeA.nowMs()
  const evidence: Record<string, string | string[]> = {
    schema_mode: schemaPool ? 'privileged-schema-dml-application' : 'application-also-owns-schema',
  }

  try {
    // With a schema URL the migration owner creates the tables and triggers;
    // without it the suite keeps its original single-role behaviour.
    if (schemaPool) await new MySqlLeaseStore({ pool: schemaPool }).ensureSchema()
    else await storeA.ensureSchema()

    // A lease row is never deleted (that is the contract), so a second run against the
    // same database must not reuse the keys of the first: every run owns a fresh namespace
    // and touches no row of another run.
    const run = `${Date.now().toString(36)}-${randomBytes(3).toString('hex')}`

    if (schemaPool) {
      await check('B0 the application role has DML only, binary logging is on and trigger creation is not trusted', async () => {
        const conn = await poolA.getConnection()
        try {
          const [serverRows] = await conn.query<RowDataPacket[]>(
            'SELECT VERSION() AS version, @@global.log_bin AS log_bin, @@global.log_bin_trust_function_creators AS trust',
          )
          const server = serverRows[0]
          assert.ok(server, 'the server answered its binary-logging settings')
          assert.equal(Number(server.log_bin), 1, 'binary logging must be on for this evidence')
          assert.equal(Number(server.trust), 0, 'log_bin_trust_function_creators must stay off')
          evidence.mysql_version = String(server.version)

          const [grantRows] = await conn.query<RowDataPacket[]>('SHOW GRANTS')
          const grants = grantRows.map((row) => String(Object.values(row)[0]))
          const dataGrants = grants.filter((grant) => !/^GRANT USAGE ON \*\.\*/i.test(grant))
          assert.ok(dataGrants.length > 0, `the application role has no table grants: ${grants.join(' | ')}`)
          const granted = new Set<string>()
          for (const grant of dataGrants) {
            const match = /^GRANT (.+?) ON /i.exec(grant)
            assert.ok(match, `unexpected grant shape: ${grant}`)
            for (const privilege of match[1].split(',').map((value) => value.trim().toUpperCase())) {
              granted.add(privilege)
            }
          }
          assert.deepEqual([...granted].sort(), ['INSERT', 'SELECT', 'UPDATE'], grants.join(' | '))
          evidence.application_grants = grants
          console.log(`     mysql ${server.version}; ${grants.join(' | ')}`)
        } finally {
          conn.release()
        }

        const [triggerRows] = await schemaPool.query<RowDataPacket[]>(
          'SELECT TRIGGER_NAME AS name FROM information_schema.TRIGGERS WHERE TRIGGER_SCHEMA = DATABASE() AND TRIGGER_NAME IN (?, ?, ?)',
          MYSQL_LEASE_TRIGGERS.map((trigger) => trigger.name),
        )
        assert.deepEqual(
          triggerRows.map((row) => String(row.name)).sort(),
          MYSQL_LEASE_TRIGGERS.map((trigger) => trigger.name).sort(),
          'the privileged schema owner created every invariant trigger',
        )
      })

      await check('B0b the application role cannot create a trigger while trigger creation is not trusted', async () => {
        const conn = await poolA.getConnection()
        const triggerName = `gotry_app_trigger_${run.replaceAll('-', '_')}`
        const statement = MYSQL_LEASE_TRIGGERS[0].statement.replace('leases_epoch_forward_only', triggerName)
        try {
          await assert.rejects(
            () => conn.query(statement),
            (error: unknown) => {
              const driver = error as { code?: string; errno?: number; message?: string }
              assert.equal(driver.code, 'ER_BINLOG_CREATE_ROUTINE_NEED_SUPER', driver.message)
              assert.equal(driver.errno, 1419, driver.message)
              return true
            },
          )
        } finally {
          conn.release()
        }
      })
    }

    // The suite's clock is the server's clock, sampled once; the host clock only
    // carries it forward, and every wait is a real sleep.
    const offset = (await now()) - Date.now()
    const subject = {
      store: storeA,
      advance: async (ms: number): Promise<void> => {
        await sleep(ms)
      },
      now: (): number => Date.now() + offset,
    }

    await check(schemaPool
      ? 'B1 the DML-only application role passes every LeaseStore conformance check (real sleep)'
      : 'B1 the MySQL binding passes every LeaseStore conformance check (real sleep)', async () => {
      const failures = await runLeaseStoreConformance(subject, `mysql-${run}`)
      assert.deepEqual(failures, [])
    })

    await check('B2 two independent pools contend for one tenant: one winner per round, the epoch strictly increases', async () => {
      const key = `${run}/contention`
      let previousEpoch = 0
      for (let round = 0; round < 5; round += 1) {
        const results = await Promise.allSettled([
          storeA.acquire(key, 'a', TTL),
          storeB.acquire(key, 'b', TTL),
        ])
        const winners = results.filter((result) => result.status === 'fulfilled')
        const losers = results.filter((result) => result.status === 'rejected')
        assert.equal(winners.length, 1, `round ${round}: ${winners.length} winners`)
        assert.equal(losers.length, 1, `round ${round}: ${losers.length} losers`)
        const loser = losers[0] as PromiseRejectedResult
        assert.ok(loser.reason instanceof LeaseHeldError, `the loser must be told who holds it: ${String(loser.reason)}`)
        const winner = (winners[0] as PromiseFulfilledResult<LeaseGrant>).value
        assert.equal(winner.record.epoch, previousEpoch + 1, `round ${round} moved the epoch to ${winner.record.epoch}`)
        previousEpoch = winner.record.epoch
        // Hand the lease back so the next round starts without waiting for an expiry.
        if (winner.record.owner === 'a') await storeA.release(key, 'a', winner.record.epoch)
        else await storeB.release(key, 'b', winner.record.epoch)
      }
    })

    await check('B3 a release, a renewal and a forget are seen from another connection, and a stale caller is refused', async () => {
      const key = `${run}/cross-connection`
      const grant = await storeA.acquire(key, 'a', 5_000)
      assert.deepEqual(await storeB.read(key), grant.record, 'the other connection reads the same record')
      await assert.rejects(() => storeB.renew(key, 'b', grant.record.epoch, 5_000), LeaseLostError)
      await assert.rejects(() => storeB.markForgotten(key, 'b', grant.record.epoch), LeaseLostError)

      const renewed = await storeB.renew(key, 'a', grant.record.epoch, 5_000)
      assert.equal(renewed.record.epoch, grant.record.epoch, 'a renewal keeps the epoch')
      assert.ok(renewed.record.leaseUntilMs > grant.record.leaseUntilMs, 'the lease end moved forward')

      const forgotten = await storeB.markForgotten(key, 'a', grant.record.epoch)
      assert.equal(forgotten.forgottenAtEpoch, grant.record.epoch, 'the holder raised the floor')

      await storeA.release(key, 'a', grant.record.epoch)
      const next = await storeB.acquire(key, 'b', 5_000)
      assert.equal(next.record.epoch, grant.record.epoch + 1)
      assert.equal(next.record.forgottenAtEpoch, grant.record.epoch, 'the floor survives the next acquisition')
      await assert.rejects(() => storeA.release(key, 'a', grant.record.epoch), LeaseLostError)
      await assert.rejects(() => storeA.renew(key, 'a', grant.record.epoch, 5_000), LeaseLostError)
    })

    await check('B4 the server refuses an epoch that goes back or skips, a lower forgotten floor, and a deleted row', async () => {
      const key = `${run}/triggers`
      await storeA.acquire(key, 'a', 5_000)
      await storeA.markForgotten(key, 'a', 1)
      const conn = await poolA.getConnection()
      try {
        await assert.rejects(
          () => conn.query('UPDATE leases SET epoch = epoch - 1 WHERE `key` = ?', [key]),
          /moves forward by exactly one/,
        )
        await assert.rejects(
          () => conn.query('UPDATE leases SET epoch = epoch + 2 WHERE `key` = ?', [key]),
          /moves forward by exactly one/,
        )
        await assert.rejects(
          () => conn.query('UPDATE leases SET forgotten_at_epoch = 0 WHERE `key` = ?', [key]),
          /never moves back/,
        )
        if (schemaPool) {
          // The application role has no DELETE grant. Separately prove that even
          // the privileged schema owner is stopped by the no-delete trigger.
          await assert.rejects(
            () => conn.query('DELETE FROM leases WHERE `key` = ?', [key]),
            (error: unknown) => {
              const driver = error as { code?: string; errno?: number; message?: string }
              assert.equal(driver.code, 'ER_TABLEACCESS_DENIED_ERROR', driver.message)
              assert.equal(driver.errno, 1142, driver.message)
              return true
            },
          )
          const schemaConn = await schemaPool.getConnection()
          try {
            await assert.rejects(() => schemaConn.query('DELETE FROM leases WHERE `key` = ?', [key]), /never deleted/)
          } finally {
            schemaConn.release()
          }
        } else {
          await assert.rejects(() => conn.query('DELETE FROM leases WHERE `key` = ?', [key]), /never deleted/)
        }
      } finally {
        conn.release()
      }
      const row = await storeA.read(key)
      assert.equal(row?.epoch, 1)
      assert.equal(row?.forgottenAtEpoch, 1, 'the refused statements left the row usable and intact')
    })

    await check('B5 a store that cannot be reached answers with an availability failure, not a crash', async () => {
      const unreachable = createPool('mysql://gotry:gotry@127.0.0.1:1/gotry_lease_test')
      const dead = new MySqlLeaseStore({ pool: unreachable })
      try {
        await assert.rejects(() => dead.read('k'), LeaseStoreUnavailableError)
        await assert.rejects(() => dead.acquire('k', 'a', TTL), LeaseStoreUnavailableError)
      } finally {
        await unreachable.end()
      }
      const closed = createPool(url)
      const closedStore = new MySqlLeaseStore({ pool: closed })
      await closed.end()
      await assert.rejects(() => closedStore.read('k'), LeaseStoreUnavailableError)
    })

    await check('B6 the checks are not green by construction: three broken stores turn named checks red', async () => {
      const broken = async (name: string, wrap: (inner: LeaseStore) => LeaseStore): Promise<string[]> => {
        const inner = new MySqlLeaseStore({ pool: poolB })
        const failures = await runLeaseStoreConformance(
          { store: wrap(inner), advance: async (ms: number) => { await sleep(ms) }, now: subject.now },
          name,
        )
        return failures.map((failure) => failure.check)
      }
      const evicting = await broken(`${run}-evicting`, (inner) => new EvictingLeaseStore(inner))
      assert.ok(evicting.includes('acquire is refused while another unexpired lease exists'), evicting.join(' | '))
      assert.ok(evicting.includes('acquire is refused for the current holder too'), evicting.join(' | '))
      const flat = await broken(`${run}-flat-epoch`, (inner) => new FlatEpochLeaseStore(inner))
      assert.ok(flat.includes('epochs strictly increase and never repeat'), flat.join(' | '))
      assert.ok(flat.includes('an expired lease is taken at epoch + 1 and the old holder is refused everywhere'), flat.join(' | '))
      const blind = await broken(`${run}-token-blind`, (inner) => new TokenBlindRenewLeaseStore(inner))
      assert.ok(blind.includes('renew by another owner or for another epoch is refused'), blind.join(' | '))
      assert.ok(blind.includes('an expired lease is taken at epoch + 1 and the old holder is refused everywhere'), blind.join(' | '))
    })
  } finally {
    await poolA.end()
    await poolB.end()
    if (schemaPool) await schemaPool.end()
  }
  return evidence
}

const url = process.env.GOTRY_MYSQL_TEST_URL
const schemaUrl = process.env.GOTRY_MYSQL_TEST_SCHEMA_URL
await offlineContract()
const offlineChecks = passed
if (!url) {
  console.log(`mysql-lease-conformance-tests: ${passed} offline checks passed`)
  console.log(
    JSON.stringify({
      suite: SUITE,
      status: 'skipped',
      reason: 'GOTRY_MYSQL_TEST_URL is not set; the live half needs a MySQL server',
      offline_checks: offlineChecks,
      live_checks: 0,
    }),
  )
} else {
  const evidence = await liveConformance(url, schemaUrl)
  console.log(`mysql-lease-conformance-tests: ${passed} checks passed`)
  console.log(JSON.stringify({
    suite: SUITE,
    status: 'passed',
    offline_checks: offlineChecks,
    live_checks: passed - offlineChecks,
    ...evidence,
  }))
}
