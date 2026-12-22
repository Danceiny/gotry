#!/usr/bin/env tsx
/**
 * Print the MySqlLeaseStore schema for a DBA or migration runner.
 *
 * This command opens no connection and reads no environment variable. The
 * statements come directly from the adapter, so the reviewed SQL cannot drift
 * from what its privileged `ensureSchema()` path executes. `DELIMITER` is a
 * mysql-client directive, not part of a trigger statement; it lets the
 * redirected file preserve the semicolons inside each trigger body.
 *
 * Run: cd ts && npx tsx scripts/print-mysql-lease-ddl.ts > gotry-mysql-lease.sql
 */

import { MYSQL_LEASE_SCHEMA_STATEMENTS, MYSQL_LEASE_TRIGGERS } from '../src/tenant-state/mysql-lease-store.ts'

for (const statement of MYSQL_LEASE_SCHEMA_STATEMENTS) {
  process.stdout.write(`${statement};\n\n`)
}
process.stdout.write('DELIMITER $$\n\n')
for (const trigger of MYSQL_LEASE_TRIGGERS) {
  process.stdout.write(`${trigger.statement}$$\n\n`)
}
process.stdout.write('DELIMITER ;\n')
