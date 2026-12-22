/**
 * MySQL binding of the lease store (AaaS decision Q3: hotel-be's MySQL, one row
 * per tenant, compare-and-set on the primary).
 *
 * The contract is the one of `lease-store.ts`: a linearizable compare-and-set
 * per key, an epoch that only grows, a record that is never deleted. This file
 * is a binding, not a second contract. It reuses the reference store's own
 * validators (`assertLeaseTtl`, `assertLeaseText`, `assertLeaseEpoch`) and its
 * error types, and it takes the same decisions in the same order, so a caller
 * cannot tell the two stores apart.
 *
 * Three choices are worth naming:
 *
 *   - The clock is the server's. Expiry is decided by `UNIX_TIMESTAMP(NOW(3))`
 *     read inside the transaction and after the row lock is held, so a
 *     transaction that waited for the lock does not judge expiry with a stale
 *     reading, and a caller's machine clock is never trusted. `nowMs()` reads
 *     the same scale as `leaseUntilMs`.
 *   - Every change is one transaction with a row lock (`SELECT ... FOR UPDATE`).
 *     The transaction runs at READ COMMITTED: at the default REPEATABLE READ a
 *     locking read of a missing row takes a gap lock, and two replicas that
 *     both find no row for a tenant deadlock on the insert. At READ COMMITTED
 *     the loser of that insert gets a duplicate-key error instead, retries, and
 *     then sees the winner's lease: exactly one holder, one epoch higher.
 *   - The schema is not created behind anyone's back. F-4 of the AaaS RFC was
 *     decided by the owner on 2026-12-22: a DBA or migration script owns the
 *     tables and invariant triggers, and calls `ensureSchema()` with a
 *     privileged role. The application role only reads and writes (`SELECT`,
 *     `INSERT`, `UPDATE`); it never calls schema initialization.
 *
 * With binary logging enabled, MySQL refuses to create a trigger for a role
 * without `SUPER` when `log_bin_trust_function_creators` is off
 * (`ER_BINLOG_CREATE_ROUTINE_NEED_SUPER`, errno 1419). The privileged schema
 * owner therefore supplies the DDL privileges; the application needs neither
 * `SUPER` nor a relaxation of that server variable. A DBA can obtain the exact
 * same statements without connecting by running
 * `ts/scripts/print-mysql-lease-ddl.ts`. The store itself never creates anything
 * on its own.
 *
 * The store reads no environment variable, opens no connection by itself and
 * never ends the pool it was given: the pool is injected, so the deployment
 * decides the credentials, the size and the lifetime. Only `mysql2/promise`
 * types are used here; the module has no runtime import of the driver, so the
 * plugin keeps working without a MySQL server in reach.
 */

import type { Pool, PoolConnection, RowDataPacket } from 'mysql2/promise'

import { LeaseHeldError, LeaseLostError, LeaseStoreUnavailableError, TenantStateError } from './errors.ts'
import {
  assertLeaseEpoch,
  assertLeaseText,
  assertLeaseTtl,
  type LeaseGrant,
  type LeaseHistoryEntry,
  type LeaseRecord,
  type LeaseStore,
} from './lease-store.ts'

/** One row per tenant. `key` is a reserved word in MySQL and is always quoted. */
interface LeaseRow {
  key: string
  owner: string
  epoch: number
  lease_until_ms: number
  forgotten_at_epoch: number
}

/**
 * The tables. `leases` holds the epoch floor of a tenant (one row, never
 * deleted); `lease_log` is the audit trail the suites read, not part of the
 * contract.
 *
 * The epoch column is a `BIGINT` and the clock columns are epoch milliseconds,
 * so the same numbers the reference store keeps in JavaScript are kept here.
 */
export const MYSQL_LEASE_SCHEMA_STATEMENTS: readonly string[] = [
  `CREATE TABLE IF NOT EXISTS leases (
     \`key\` VARCHAR(200) NOT NULL,
     owner VARCHAR(200) NOT NULL,
     epoch BIGINT NOT NULL,
     lease_until_ms BIGINT NOT NULL,
     forgotten_at_epoch BIGINT NOT NULL DEFAULT 0,
     PRIMARY KEY (\`key\`),
     CONSTRAINT leases_epoch_positive CHECK (epoch >= 1)
   ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`,
  `CREATE TABLE IF NOT EXISTS lease_log (
     id BIGINT NOT NULL AUTO_INCREMENT,
     \`key\` VARCHAR(200) NOT NULL,
     op VARCHAR(16) NOT NULL,
     owner VARCHAR(200) NOT NULL,
     epoch BIGINT NOT NULL,
     at_ms BIGINT NOT NULL,
     PRIMARY KEY (id),
     CONSTRAINT lease_log_op_known CHECK (op IN ('acquire', 'renew', 'release', 'forget'))
   ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`,
]

export interface MySqlLeaseTrigger {
  readonly name: string
  readonly statement: string
}

/**
 * The storage-level invariants, carried by the server instead of by the
 * caller: an epoch moves by exactly one, the forgotten floor never moves back,
 * and a lease row (the epoch floor of its tenant) is never deleted. A buggy or
 * hostile statement that breaks one of them is refused by the database, not by
 * a convention.
 */
export const MYSQL_LEASE_TRIGGERS: readonly MySqlLeaseTrigger[] = [
  {
    name: 'leases_epoch_forward_only',
    statement: `CREATE TRIGGER leases_epoch_forward_only
BEFORE UPDATE ON leases
FOR EACH ROW
BEGIN
  IF NEW.epoch <> OLD.epoch AND NEW.epoch <> OLD.epoch + 1 THEN
    SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'lease epoch moves forward by exactly one';
  END IF;
END`,
  },
  {
    name: 'leases_forgotten_floor_forward_only',
    statement: `CREATE TRIGGER leases_forgotten_floor_forward_only
BEFORE UPDATE ON leases
FOR EACH ROW
BEGIN
  IF NEW.forgotten_at_epoch < OLD.forgotten_at_epoch THEN
    SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'the forgotten floor never moves back';
  END IF;
END`,
  },
  {
    name: 'leases_never_deleted',
    statement: `CREATE TRIGGER leases_never_deleted
BEFORE DELETE ON leases
FOR EACH ROW
BEGIN
  SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'a lease row is the epoch floor of its tenant and is never deleted';
END`,
  },
]

/**
 * The failures that mean "the store could not be reached or could not answer
 * right now" rather than "the request was wrong". They are the availability
 * surface of the contract: the holder keeps its local deadline and fails closed
 * when the deadline passes, so a contended or unreachable store costs
 * availability, never integrity.
 */
export const MYSQL_LEASE_UNAVAILABLE_CODES: readonly string[] = [
  'ECONNREFUSED',
  'ECONNRESET',
  'EHOSTUNREACH',
  'ENETUNREACH',
  'ENOTFOUND',
  'EAI_AGAIN',
  'ETIMEDOUT',
  'EPIPE',
  'PROTOCOL_CONNECTION_LOST',
  'PROTOCOL_ENQUEUE_AFTER_FATAL_ERROR',
  'PROTOCOL_ENQUEUE_AFTER_QUIT',
  'ER_LOCK_DEADLOCK',
  'ER_LOCK_WAIT_TIMEOUT',
  'ER_CON_COUNT_ERROR',
  'ER_SERVER_SHUTDOWN',
  'ER_SERVER_LOST',
]

/** The same surface by number: the client-side codes mysql2 reports by `errno`. */
export const MYSQL_LEASE_UNAVAILABLE_ERRNOS: readonly number[] = [
  1040, // ER_CON_COUNT_ERROR
  1053, // ER_SERVER_SHUTDOWN
  1205, // ER_LOCK_WAIT_TIMEOUT
  1213, // ER_LOCK_DEADLOCK
  2002, // CR_CONN_HOST_ERROR
  2003, // CR_CONN_HOST_ERROR
  2005, // CR_UNKNOWN_HOST
  2006, // CR_SERVER_GONE_ERROR
  2013, // CR_SERVER_LOST
]

/**
 * Whether a driver error means the store was unavailable. A typed error of the
 * contract is never one of them: it is the answer to the request, not a fault
 * of the store.
 */
export function isMySqlLeaseUnavailableError(error: unknown): boolean {
  if (error instanceof TenantStateError) return false
  const code = (error as { code?: unknown } | null)?.code
  if (typeof code === 'string' && MYSQL_LEASE_UNAVAILABLE_CODES.includes(code)) return true
  const errno = (error as { errno?: unknown } | null)?.errno
  return typeof errno === 'number' && MYSQL_LEASE_UNAVAILABLE_ERRNOS.includes(errno)
}

/** A typed error of the contract passes through; a driver failure becomes an availability failure. */
function toLeaseError(error: unknown): unknown {
  if (error instanceof TenantStateError) return error
  if (isMySqlLeaseUnavailableError(error)) {
    return new LeaseStoreUnavailableError('the MySQL lease store is unavailable', { cause: error })
  }
  return error
}

function isDuplicateKeyError(error: unknown): boolean {
  return (error as { code?: unknown } | null)?.code === 'ER_DUP_ENTRY'
}

function isTriggerExistsError(error: unknown): boolean {
  return (error as { code?: unknown } | null)?.code === 'ER_TRG_ALREADY_EXISTS'
}

function toRecord(row: LeaseRow): LeaseRecord {
  return {
    key: row.key,
    owner: row.owner,
    epoch: Number(row.epoch),
    leaseUntilMs: Number(row.lease_until_ms),
    forgottenAtEpoch: Number(row.forgotten_at_epoch),
  }
}

export interface MySqlLeaseStoreOptions {
  /** A `mysql2/promise` pool. Every call takes a connection from it and gives it back. */
  readonly pool: Pool
  /** How many times a lost insert race is retried before the store reports it as unavailable. */
  readonly insertRetries?: number
}

export class MySqlLeaseStore implements LeaseStore {
  private readonly pool: Pool
  private readonly insertRetries: number

  constructor(options: MySqlLeaseStoreOptions) {
    this.pool = options.pool
    this.insertRetries = options.insertRetries ?? 5
  }

  /**
   * Creates the tables and the triggers if they are not there yet. Under the
   * owner's 2026-12-22 F-4 decision, only the privileged DBA or migration role
   * calls this method; the application role has only SELECT, INSERT and UPDATE
   * and uses the already-created schema. A store that created tables behind the
   * operator's back would answer "it works" for a database it never had
   * permission to change.
   *
   * It is idempotent, so two migration runners may call it at once. When binary
   * logging is on and `log_bin_trust_function_creators` is off, a role that
   * cannot create the triggers is refused with
   * `ER_BINLOG_CREATE_ROUTINE_NEED_SUPER`. That refusal is not hidden here: the
   * invariants must not be silently dropped.
   */
  async ensureSchema(): Promise<void> {
    const conn = await this.connect()
    try {
      for (const statement of MYSQL_LEASE_SCHEMA_STATEMENTS) await conn.query(statement)
      for (const trigger of MYSQL_LEASE_TRIGGERS) {
        if (await this.triggerExists(conn, trigger.name)) continue
        try {
          await conn.query(trigger.statement)
        } catch (error) {
          // Two replicas may create the same trigger at once; the loser only has to not fail.
          if (!isTriggerExistsError(error)) throw error
        }
      }
    } finally {
      this.giveBack(conn)
    }
  }

  /** The store's own clock, on the same scale as `leaseUntilMs`. */
  async nowMs(): Promise<number> {
    const conn = await this.connect()
    try {
      return await this.serverNow(conn)
    } finally {
      this.giveBack(conn)
    }
  }

  async read(key: string): Promise<LeaseRecord | null> {
    assertLeaseText('key', key)
    const conn = await this.connect()
    try {
      const row = await this.selectRow(conn, key)
      return row ? toRecord(row) : null
    } catch (error) {
      throw toLeaseError(error)
    } finally {
      this.giveBack(conn)
    }
  }

  async acquire(key: string, owner: string, ttlMs: number): Promise<LeaseGrant> {
    assertLeaseText('key', key)
    assertLeaseText('owner', owner)
    assertLeaseTtl(ttlMs)
    for (let attempt = 0; ; attempt += 1) {
      try {
        return await this.inTransaction(async (conn) => {
          const row = await this.lockRow(conn, key)
          const now = await this.serverNow(conn)
          if (row && Number(row.lease_until_ms) > now) throw new LeaseHeldError(toRecord(row))
          const epoch = row ? Number(row.epoch) + 1 : 1
          if (row) {
            await conn.execute(
              'UPDATE leases SET owner = ?, epoch = ?, lease_until_ms = ? WHERE `key` = ?',
              [owner, epoch, now + ttlMs, key],
            )
          } else {
            await conn.execute(
              'INSERT INTO leases (`key`, owner, epoch, lease_until_ms, forgotten_at_epoch) VALUES (?, ?, ?, ?, 0)',
              [key, owner, epoch, now + ttlMs],
            )
          }
          await this.log(conn, key, 'acquire', owner, epoch, now)
          return { record: await this.mustSelect(conn, key), ttlMs }
        })
      } catch (error) {
        // Two replicas found no row for the same tenant: one inserted it, the other lost the race
        // and retries the whole transaction, where it now finds the winner's lease.
        if (isDuplicateKeyError(error) && attempt < this.insertRetries) continue
        throw toLeaseError(error)
      }
    }
  }

  async renew(key: string, owner: string, epoch: number, ttlMs: number): Promise<LeaseGrant> {
    assertLeaseText('key', key)
    assertLeaseText('owner', owner)
    assertLeaseEpoch(epoch)
    assertLeaseTtl(ttlMs)
    return this.inTransaction(async (conn) => {
      const row = await this.lockRow(conn, key)
      const now = await this.serverNow(conn)
      this.requireHolder(row, key, owner, epoch, now)
      await conn.execute('UPDATE leases SET lease_until_ms = ? WHERE `key` = ?', [now + ttlMs, key])
      await this.log(conn, key, 'renew', owner, epoch, now)
      return { record: await this.mustSelect(conn, key), ttlMs }
    })
  }

  async release(key: string, owner: string, epoch: number): Promise<LeaseRecord> {
    assertLeaseText('key', key)
    assertLeaseText('owner', owner)
    assertLeaseEpoch(epoch)
    return this.inTransaction(async (conn) => {
      const row = await this.lockRow(conn, key)
      const now = await this.serverNow(conn)
      if (!row || row.owner !== owner || Number(row.epoch) !== epoch) {
        throw new LeaseLostError(`${key}: epoch ${epoch} is not held by ${owner}`)
      }
      await conn.execute('UPDATE leases SET lease_until_ms = ? WHERE `key` = ?', [
        Math.min(Number(row.lease_until_ms), now),
        key,
      ])
      await this.log(conn, key, 'release', owner, epoch, now)
      return this.mustSelect(conn, key)
    })
  }

  async markForgotten(key: string, owner: string, epoch: number): Promise<LeaseRecord> {
    assertLeaseText('key', key)
    assertLeaseText('owner', owner)
    assertLeaseEpoch(epoch)
    return this.inTransaction(async (conn) => {
      const row = await this.lockRow(conn, key)
      const now = await this.serverNow(conn)
      const holder = this.requireHolder(row, key, owner, epoch, now)
      await conn.execute('UPDATE leases SET forgotten_at_epoch = ? WHERE `key` = ?', [
        Math.max(Number(holder.forgotten_at_epoch), epoch),
        key,
      ])
      await this.log(conn, key, 'forget', owner, epoch, now)
      return this.mustSelect(conn, key)
    })
  }

  /** Audit trail for the suites: every granted operation in order. Not part of the LeaseStore contract. */
  async history(key?: string): Promise<LeaseHistoryEntry[]> {
    const conn = await this.connect()
    try {
      const rows = key === undefined
        ? (await conn.query<RowDataPacket[]>(
            'SELECT `key`, op, owner, epoch, at_ms FROM lease_log ORDER BY id',
          ))[0]
        : (await conn.execute<RowDataPacket[]>(
            'SELECT `key`, op, owner, epoch, at_ms FROM lease_log WHERE `key` = ? ORDER BY id',
            [key],
          ))[0]
      return rows.map((row) => ({
        key: String(row.key),
        op: String(row.op) as LeaseHistoryEntry['op'],
        owner: String(row.owner),
        epoch: Number(row.epoch),
        atMs: Number(row.at_ms),
      }))
    } catch (error) {
      throw toLeaseError(error)
    } finally {
      this.giveBack(conn)
    }
  }

  private requireHolder(row: LeaseRow | undefined, key: string, owner: string, epoch: number, now: number): LeaseRow {
    if (!row || row.owner !== owner || Number(row.epoch) !== epoch) {
      throw new LeaseLostError(`${key}: epoch ${epoch} is not held by ${owner}`)
    }
    if (Number(row.lease_until_ms) <= now) throw new LeaseLostError(`${key}: the lease of epoch ${epoch} expired`)
    return row
  }

  private async lockRow(conn: PoolConnection, key: string): Promise<LeaseRow | undefined> {
    const [rows] = await conn.execute<RowDataPacket[]>(
      'SELECT `key`, owner, epoch, lease_until_ms, forgotten_at_epoch FROM leases WHERE `key` = ? FOR UPDATE',
      [key],
    )
    return rows[0] as LeaseRow | undefined
  }

  private async selectRow(conn: PoolConnection, key: string): Promise<LeaseRow | undefined> {
    const [rows] = await conn.execute<RowDataPacket[]>(
      'SELECT `key`, owner, epoch, lease_until_ms, forgotten_at_epoch FROM leases WHERE `key` = ?',
      [key],
    )
    return rows[0] as LeaseRow | undefined
  }

  private async mustSelect(conn: PoolConnection, key: string): Promise<LeaseRecord> {
    const row = await this.selectRow(conn, key)
    if (!row) throw new LeaseStoreUnavailableError(`${key}: lease row vanished inside its transaction`)
    return toRecord(row)
  }

  /** The server's clock, read inside the transaction and after the row lock is held. */
  private async serverNow(conn: PoolConnection): Promise<number> {
    const [rows] = await conn.execute<RowDataPacket[]>(
      'SELECT CAST(UNIX_TIMESTAMP(NOW(3)) * 1000 AS SIGNED) AS now_ms',
      [],
    )
    const value = Number(rows[0]?.now_ms)
    if (!Number.isFinite(value)) throw new LeaseStoreUnavailableError('the MySQL server did not answer with a clock')
    return value
  }

  private async log(
    conn: PoolConnection,
    key: string,
    op: LeaseHistoryEntry['op'],
    owner: string,
    epoch: number,
    atMs: number,
  ): Promise<void> {
    await conn.execute('INSERT INTO lease_log (`key`, op, owner, epoch, at_ms) VALUES (?, ?, ?, ?, ?)', [
      key,
      op,
      owner,
      epoch,
      atMs,
    ])
  }

  private async triggerExists(conn: PoolConnection, name: string): Promise<boolean> {
    const [rows] = await conn.execute<RowDataPacket[]>(
      'SELECT TRIGGER_NAME AS name FROM information_schema.TRIGGERS WHERE TRIGGER_SCHEMA = DATABASE() AND TRIGGER_NAME = ?',
      [name],
    )
    return rows.length > 0
  }

  /** A connection the store did not get: the store is unavailable, whatever the driver says. */
  private async connect(): Promise<PoolConnection> {
    try {
      return await this.pool.getConnection()
    } catch (error) {
      throw new LeaseStoreUnavailableError('the MySQL lease store did not hand out a connection', { cause: error })
    }
  }

  private giveBack(conn: PoolConnection): void {
    try {
      conn.release()
    } catch {
      // A connection that cannot go back to the pool is dropped by the driver; nothing to do here.
    }
  }

  private async inTransaction<T>(body: (conn: PoolConnection) => Promise<T>): Promise<T> {
    const conn = await this.connect()
    try {
      try {
        // READ COMMITTED for the next transaction only: a locking read of a missing row
        // must not take a gap lock, or two replicas would deadlock on the insert.
        await conn.query('SET TRANSACTION ISOLATION LEVEL READ COMMITTED')
        await conn.beginTransaction()
        const result = await body(conn)
        await conn.commit()
        return result
      } catch (error) {
        try {
          await conn.rollback()
        } catch {
          // The connection is broken; the pool discards it.
        }
        throw toLeaseError(error)
      }
    } finally {
      this.giveBack(conn)
    }
  }
}
